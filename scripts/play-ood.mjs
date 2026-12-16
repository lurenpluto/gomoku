import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { shortlist } from "../app/tactics.ts";
import { compareAI } from "./compare-logs.mjs";
import { handleInterrupts, probe, root, signal, zone } from "./deploy-ood.mjs";
import { withGameSession } from "./routing-ood.mjs";

const usage = "node scripts/play-ood.mjs [--turns 1..112] [--tactics] 或 --check";
const waitMs = 120000;
const names = { ai: "系统 AI", xllm: "松间棋手" };
class PlayError extends Error {}
function check(condition, text) {
  if (!condition) throw new PlayError(text);
}

export function options(args) {
  const argsLeft = args.filter((x) => x !== "--tactics");
  const autoTactics = args.includes("--tactics");
  check(args.length === argsLeft.length + Number(autoTactics), usage);
  if (!argsLeft.length) return { autoTactics, turns: 1 };
  const [flag, n] = argsLeft;
  check(argsLeft.length === 2 && flag === "--turns" && /^[1-9]\d{0,2}$/.test(n) &&
    Number(n) <= 112, usage);
  return { autoTactics, turns: Number(n) };
}

function localApi(hostname, token) {
  return (path, input, abort) => new Promise((done, fail) => {
    const headers = { "X-Gomoku": "1", "Content-Type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    const timeout = AbortSignal.timeout(30000);
    const req = request({
      hostname, path: "/api/" + path, method: input ? "POST" : "GET", headers,
      family: 4, agent: false, rejectUnauthorized: true,
      lookup: (_, _options, cb) => cb(null, "127.0.0.1", 4),
      signal: abort ? AbortSignal.any([abort, timeout]) : timeout,
    }, (res) => {
      const chunks = [];
      res.on("error", fail);
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        if (![200, 201].includes(res.statusCode)) {
          fail(new PlayError("五子棋接口返回 HTTP " + res.statusCode));
          return;
        }
        try {
          done(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          fail(new PlayError("五子棋接口返回了无效数据"));
        }
      });
    });
    req.on("error", fail);
    req.end(input && JSON.stringify(input));
  });
}

function blackPoint(moves) {
  if (!moves.length) return 112;
  return shortlist(moves.map((_, i) => moves[i ^ 1])).choices[0];
}

export async function playGame(api, opponent, settings, save, abort = signal) {
  const { turns, autoTactics, group, version } = settings;
  check(Object.hasOwn(names, opponent) && /^[a-f0-9]{64}$/.test(group) &&
    Number.isInteger(turns) && turns > 0 && turns <= 112 && typeof autoTactics === "boolean",
    "测试参数错误");
  abort.throwIfAborted();
  const pine = opponent === "xllm";
  const created = await api("rooms", { opponent });
  let state = created.state;
  check(created.source === "create" && /^[a-f0-9-]{36}$/.test(state?.id) &&
    state.ai && !!state.xllm === pine && state.me === "black" && !state.winner &&
    state.turn === "black" && state.revision === 1 && state.moves.length === 0,
    "未确认新建的 AI 棋局，停止测试");
  const path = "rooms/" + state.id;
  const log = {
    schemaVersion: pine ? 3 : 2, engine: opponent, appVersion: version,
    game: state.id.slice(0, 8), started: new Date().toISOString(), groupTag: group.slice(0, 8),
    autoTactics, turns, waitMs, events: [],
  };
  function record() {
    return save({ ...log, revision: state.revision, moves: state.moves, winner: state.winner });
  }
  function advance(next, expected) {
    check(next?.id === state.id && next.revision === state.revision + 1 &&
      next.moves.length === expected.length && new Set(next.moves).size === expected.length &&
      expected.every((p, i) => Number.isInteger(p) && p >= 0 && p < 225 && p === next.moves[i]),
      "发现意外棋局变动，停止测试");
    state = next;
  }
  try {
    await record();
    for (let i = 0; i < turns && !state.winner; i++) {
      abort.throwIfAborted();
      check(state.turn === "black", "轮次不符");
      const point = blackPoint(state.moves);
      const post = await api(path + "/play", {
        type: "move", point, revision: state.revision, aiGroup: group, autoTactics, aiWaitMs: waitMs,
      });
      advance(post.state, [...state.moves, point]);
      if (state.winner) break;
      const deadline = AbortSignal.any([abort, AbortSignal.timeout(waitMs + 30000)]);
      const before = state.revision;
      while (state.revision === before) {
        deadline.throwIfAborted();
        const { state: next } = await api(path + "?after=" + before, undefined, deadline);
        check(next?.id === state.id, "等待期间棋局不一致");
        if (next.revision === before) continue;
        advance(next, [...state.moves, next.moves.at(-1)]);
      }
      const { analysis } = await api(path + "/analysis");
      const turn = analysis.turns.at(-1);
      check(analysis.revision === state.revision && turn?.ply === state.moves.length &&
        turn.revision === state.revision, "回合记录与棋盘不一致");
      const { ai, revision } = turn;
      log.events.push({
        kind: "update", revision, at: new Date().toISOString(),
        trace: { action: "move", side: "white", transport: "ai", revision, ai },
      });
      await record();
      check((ai.autoTactics !== false) === autoTactics, "服务端战术设置不一致");
      if (ai.source === "tactic" && autoTactics) continue;
      check(ai.source === "aicc", "模型未正常选点，已停止后续请求，请查看本机记录");
      check(ai.groupTag === log.groupTag && (pine
        ? ai.loop?.calls.length >= 1 && ai.loop.calls.length <= 2
        : !ai.loop), "策略组或调用次数不符合预期");
    }
  } finally {
    if (!state.winner) {
      try {
        const end = await api(path + "/play", { type: "end", revision: state.revision });
        advance(end.state, state.moves);
        check(state.winner === "ended", "未确认结束");
      } catch {
        console.error("请核对测试局是否已结束", log.game);
        process.exitCode = 1;
      }
    }
    await record();
  }
  return compareAI(log);
}

export async function choose(groups, config) {
  check(Array.isArray(groups) && groups.length, "没有可用策略组，未开局");
  groups.forEach(({ id, name, model }, index) =>
    console.log(index + 1, JSON.stringify(name), "#" + id.slice(0, 8), model ?? "按系统配置"));
  console.log("每批 H8 开局，两局各最多", config.turns, "轮，战术接管", config.autoTactics ? "开启" : "关闭",
    "，白棋每手等待 120 秒。合计最多", config.turns * 3, "次模型请求，可能消耗 AI 额度。");
  if (config.batches) {
    console.log("本机限时授权", config.minutes, "分钟，最多", config.batches, "批，共不超过",
      config.batches * config.turns * 3, "次模型请求。授权后等待本机触发，不会立即开局。");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr, historySize: 0 });
  const stop = new AbortController();
  prompt.once("SIGINT", () => stop.abort());
  prompt.once("close", () => stop.abort());
  try {
    const index = (await prompt.question("输入策略组序号确认" + (config.batches ? "授权" : "开局") + "，回车取消 ", {
      signal: AbortSignal.any([signal, stop.signal]),
    })).trim();
    if (!index) return;
    check(/^[1-9]\d*$/.test(index) && groups[Number(index) - 1], "无效的序号，已取消");
    return groups[Number(index) - 1].id;
  } finally {
    prompt.close();
  }
}

export async function gameEndpoint() {
  const host = new URL(await probe()).hostname;
  const info = await localApi(host)("config");
  const [major, minor, patch] = String(info.version).split(".").map(Number);
  check(info.zone === zone && (major > 0 || minor > 10 || minor === 10 && patch >= 1),
    "请确认五子棋 Zone，并先升级到 0.10.1 或更新版本");
  return { host, version: info.version };
}

export function playerApi(host, access, stop = signal) {
  return async (path, data, abort) => {
    const cleanup = data?.type === "end";
    if (!cleanup) stop.throwIfAborted();
    const token = await access();
    if (!cleanup) stop.throwIfAborted();
    return localApi(host, token)(path, data, abort);
  };
}

export async function runPair(api, settings, stop = signal) {
  const parent = join(root, ".local");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(parent, "ai-play-"));
  console.log("测试记录", dir);
  for (const opponent of ["ai", "xllm"]) {
    const file = join(dir, opponent + ".json");
    let previous = 0;
    const result = await playGame(api, opponent, settings, async (report) => {
      await writeFile(file + ".tmp", JSON.stringify(report, null, 2), { mode: 0o600 });
      await rename(file + ".tmp", file);
      if (report.events.length > previous) {
        previous = report.events.length;
        const { ai } = report.events.at(-1).trace;
        console.log(names[opponent], "第", previous, "轮", ai.model ?? ai.source,
          ai.callMs ?? "—", "ms", ai.totalTokens ?? "—", "Token");
      }
    }, stop);
    console.log(names[opponent], result.calls, "次模型请求", result.tools, "次工具调用",
      result.tokens ?? "—", "Token");
    if (process.exitCode) throw new PlayError("本批测试未正常结束");
  }
  return dir;
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  handleInterrupts();
  const dry = args.length === 1 && args[0] === "--check";
  const config = dry ? null : options(args);
  const { host, version } = await gameEndpoint();
  console.log("五子棋", version, "本机 HTTPS 和匿名访问检查通过");
  if (dry) return;
  console.log("只登录五子棋，选择策略组后自动执黑对战系统 AI 和松间棋手。未终局的测试局将提前结束。");
  await withGameSession(async (access) => {
    const api = playerApi(host, access);
    const { groups } = await api("rooms/groups");
    const group = await choose(groups, config);
    if (group) await runPair(api, { ...config, group, version });
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(signal.aborted || e.name === "AbortError" ? "已停止" : e instanceof PlayError ? e.message :
      "登录或请求失败，请检查本机登录、网络及测试记录。请勿发送密码或令牌。");
    process.exitCode = 1;
  });
}
