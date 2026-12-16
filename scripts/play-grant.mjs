import { once } from "node:events";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { handleInterrupts, root, signal } from "./deploy-ood.mjs";
import { choose, gameEndpoint, options, playerApi, runPair } from "./play-ood.mjs";
import { withGameSession } from "./routing-ood.mjs";

const file = join(root, ".local", "play-grant.sock");
const commands = ["status", "check", "run", "stop"];
const usage = "node scripts/play-grant.mjs open [--minutes 1..1440] [--batches N [--turns 1..112] [--tactics]] 或 " + commands.join(" | ");
export function settings(args) {
  const rest = [...args];
  function take(flag, fallback) {
    const i = rest.indexOf(flag);
    if (i < 0) return fallback;
    const [, value] = rest.splice(i, 2);
    if (!/^[1-9]\d{0,3}$/.test(value)) throw Error(usage);
    return Number(value);
  }
  const minutes = take("--minutes", 30);
  const batches = take("--batches", 0);
  if (minutes > 1440 || (!batches && rest.length)) throw Error(usage);
  return { minutes, batches, ...options(rest) };
}

export function control(path, command) {
  return new Promise((done, fail) => {
    const socket = createConnection(path, () => socket.end(command));
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (part) => text += part);
    socket.on("error", fail);
    socket.on("end", () => {
      try {
        done(JSON.parse(text));
      } catch {
        fail(Error("未收到本机回执"));
      }
    });
  });
}

export async function serveGrant(path, plan, actions, parent, ready) {
  const folder = dirname(path);
  await mkdir(folder, { mode: 0o700, recursive: true });
  const stat = await lstat(folder);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw Error("需要当前用户独占的测试目录");
  }
  const session = new AbortController();
  const stop = session.signal;
  const duration = plan.minutes * 60000;
  const expires = Date.now() + duration;
  let remaining = plan.batches;
  let active;
  const finish = () => session.abort();
  const status = () => ({
    expires: new Date(expires).toISOString(),
    remaining, busy: !!active, group: plan.group?.slice(0, 8),
    turns: plan.turns, autoTactics: plan.autoTactics, maxRequests: remaining * plan.turns * 3,
  });
  async function dispatch(command) {
    if (!commands.includes(command)) return { error: "无效命令" };
    if (command === "stop") {
      finish();
      return { stopping: true };
    }
    if (Date.now() >= expires) finish();
    if (stop.aborted) return { error: "授权已结束" };
    if (command === "status") return status();
    if (active) return { error: "正在执行其他测试或检查" };
    if (command === "run" && !remaining) return { error: "当前授权不允许开局" };
    if (command === "run") remaining--;
    try {
      active = actions(command, stop, expires);
      const result = await active;
      if (command === "run" && !remaining) finish();
      return { result, remaining };
    } catch {
      finish();
      return { error: "检查或测试未完成，已停止授权，请核对本机回执" };
    } finally {
      active = undefined;
    }
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (part) => {
      text += part;
      if (text.length > 12) socket.destroy();
    });
    socket.on("end", async () => {
      if (socket.destroyed) return;
      socket.setTimeout(0);
      const result = await dispatch(text);
      socket.end(JSON.stringify(result));
    });
  });
  server.listen(path);
  await once(server, "listening");
  const timer = setTimeout(finish, duration);
  parent.addEventListener("abort", finish);
  try {
    await chmod(path, 0o600);
    parent.throwIfAborted();
    const stopped = once(stop, "abort");
    ready(status());
    await stopped;
  } finally {
    finish();
    clearTimeout(timer);
    parent.removeEventListener("abort", finish);
    await new Promise((done) => server.close(done));
    await active?.catch(() => {});
  }
}

export function authorizePlan(plan, access, host, endpoint = gameEndpoint, apiFor = playerApi, run = runPair) {
  return async (command, stop, expires) => {
    await access(true);
    const target = await endpoint();
    if (host !== target.host) throw Error("应用地址已变更");
    const api = apiFor(host, access, stop);
    const { groups } = await api("rooms/groups");
    if (plan.group && !groups.some((g) => g.id === plan.group)) throw Error("策略组已变更");
    const version = target.version;
    if (command === "check") return { version, refreshed: true, groups: groups.length };
    if (command !== "run" || !plan.batches || !plan.group) throw Error("未获对战授权");
    const guarded = (path, data, abort) => {
      if (data?.type !== "end" && Date.now() >= expires) throw Error("已过期");
      return api(path, data, abort);
    };
    return await run(guarded, { ...plan, version }, stop);
  };
}

async function main([command, ...args]) {
  if (command === "--help") return console.log(usage);
  if (commands.includes(command) && !args.length) {
    const reply = await control(file, command);
    console.log(reply);
    if (reply.error) process.exitCode = 1;
    return;
  }
  if (command !== "open") throw Error(usage);
  const plan = settings(args);
  handleInterrupts();
  const { host } = await gameEndpoint();
  console.log("仅在本进程保存五子棋普通用户会话。同一 Linux 账号的进程可调用已授权的固定命令。");
  console.log(plan.batches ? "选择策略组后允许后台按批执行，可能消耗 AI 额度。" :
    "仅验证续期和策略组读取，不开局，不请求模型。");
  await withGameSession(async (access) => {
    if (plan.batches) {
      const { groups } = await playerApi(host, access)("rooms/groups");
      plan.group = await choose(groups, plan);
      if (!plan.group) return;
    }
    await serveGrant(file, plan, authorizePlan(plan, access, host), signal, (state) => {
      console.log("本机授权就绪，Ctrl+C 或 stop 提前结束", state);
    });
  });
  if (!process.exitCode) console.log("五子棋临时会话已注销");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((e) => {
    if (e.code === "EADDRINUSE") console.error("本机已有授权入口，请先用 status 检查。");
    else if (["ENOENT", "ECONNREFUSED"].includes(e.code)) console.error("本机没有运行中的测试授权。");
    else if (e.message === usage || e.message?.startsWith("node scripts/play-ood.mjs")) console.error(usage);
    else console.error("本机授权未完成，请检查登录、应用版本及 .local 目录权限。请勿发送凭据。");
    process.exitCode = 1;
  });
}
