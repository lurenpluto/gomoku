import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const sources = {
  ws: "WebSocket",
  http: "HTTP 长轮询",
  "kevent+kmsg": "内核确认",
  kmsg: "kmsg 补读",
  fallback: "HTTP 回查",
  snapshot: "快照",
};

function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return "—";
  const median = (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2;
  return +median.toFixed(2) + " / " + sorted[Math.ceil(n * .95) - 1];
}

export function compareAI(log) {
  if (![2, 3].includes(log?.schemaVersion) || !Array.isArray(log.events)) {
    throw Error("请使用人机对战的 JSON 记录");
  }
  const moves = new Map();
  for (const { kind, revision, trace } of log.events) {
    if (
      kind === "update" && trace?.ai && trace.transport === "ai" &&
      trace.side === "white" && trace.action === "move" &&
      trace.revision === revision
    ) {
      moves.set(revision, trace.ai);
    }
  }
  if (!moves.size) throw Error("记录中没有可统计的 AI 落子");
  const samples = [...moves.values()].map((ai) =>
    ai.late ? { ...ai, ...ai.late, source: ai.source, reason: ai.reason } : ai
  );
  const observations = samples.flatMap((turn) => turn.loop
    ? turn.loop.calls.map((call, i) => ({
      ...call,
      autoTactics: turn.autoTactics,
      source: i + 1 === turn.loop.calls.length ? "xllm/" + turn.source : "xllm/tool",
      requested: turn.requested,
      requestedProvider: turn.requestedProvider,
      groupTag: turn.groupTag,
      planned: turn.planned,
      plannedProvider: turn.plannedProvider,
      routeMs: i === 0 ? turn.routeMs : undefined,
      late: i + 1 === turn.loop.calls.length && turn.late,
      reason: i + 1 === turn.loop.calls.length ? turn.reason : call.reason,
    }))
    : [turn]);
  const calls = observations.filter((a) => a.source.startsWith("xllm/") || Number.isFinite(a.callMs));
  const reported = calls.filter((a) => Number.isFinite(a.totalTokens));
  const groups = new Map();
  for (const ai of observations) {
    const key = [
      ai.source,
      ai.autoTactics !== false,
      ai.model,
      ai.providerTag,
      ai.requested,
      ai.requestedProvider,
      ai.groupTag,
      ai.planned,
      ai.plannedProvider,
      ai.reason,
    ].join("|");
    const group = groups.get(key) ?? [];
    group.push(ai);
    groups.set(key, group);
  }
  const rows = [...groups.values()].map((group) => ({
    "来源": group[0].source,
    "战术接管": group[0].autoTactics === false ? "关" : "开",
    "模型": group[0].model ?? "—",
    "服务编号": group[0].providerTag ?? "—",
    "指定模型": group[0].requested ??
      (group[0].groupTag ? "策略组 #" + group[0].groupTag : "跟随系统"),
    "预检模型": group[0].planned ?? "—",
    "预检中位数 / P95 (ms)": stats(group.map((a) => a.routeMs)),
    "原因": group[0].reason ?? "—",
    "手数": group.length,
    "调用中位数 / P95 (ms)": stats(group.map((a) => a.callMs)),
    "输入 Token 中位数 / P95": stats(group.map((a) => a.inputTokens)),
    "输出 Token 中位数 / P95": stats(group.map((a) => a.outputTokens)),
    "其中推理中位数 / P95": stats(group.map((a) => a.reasoningTokens)),
    "含迟到回复": group.filter((a) => a.late).length,
  }));
  return {
    rows,
    decisions: moves.size,
    calls: calls.length,
    selected: samples.filter((a) => a.source === "aicc").length,
    tools: samples.reduce((n, a) => n + (a.loop?.tools.length ?? 0), 0),
    reported: reported.length,
    tokens: reported.length
      ? reported.reduce((sum, a) => sum + a.totalTokens, 0)
      : undefined,
  };
}

export function compare(first, second) {
  const logs = [first, second];
  if (
    logs.some((log) => log?.schemaVersion !== 2 || !Array.isArray(log.events))
  ) {
    throw Error("请使用 0.1.2 或更新版本导出的结构化记录");
  }
  const challenge = logs.some((log) => log.seat === "host");
  const other = challenge ? "host" : "white";
  if (
    !first.game || first.game !== second.game ||
    !logs.some((log) => log.seat === "black") ||
    !logs.some((log) => log.seat === other)
  ) {
    throw Error("需要同一局黑方和白方或挑战房主各一份记录");
  }
  const moves = new Map();
  const groups = new Map();
  const versions = new Set();
  let fallbacks = 0;
  for (const log of logs) {
    for (const e of log.events) {
      if (e.kind === "fallback") fallbacks++;
      if (e.kind !== "update" || !e.trace?.traceId) continue;
      const { trace } = e;
      if (trace.revision !== e.revision || trace.action !== "move") continue;
      const pair = moves.get(trace.traceId) ?? {};
      pair[log.seat] ??= e;
      moves.set(trace.traceId, pair);
    }
  }
  for (const pair of moves.values()) {
    const black = pair.black, white = pair[other];
    if (
      !black || !white || black.revision !== white.revision ||
      black.trace.side !== white.trace.side
    ) continue;
    const [sent, peer] = black.trace.side === "black"
      ? [black, white]
      : [white, black];
    const source = challenge && sent === white
      ? "白 · Agent 回传"
      : (sent === black ? "黑" : "白") + " · " +
        (sent.trace.transport === "ws" ? "WS" : "HTTP");
    const name = source + " → " + (sources[peer.source] ?? "其他");
    const group = groups.get(name) ?? [];
    group.push({ sent, peer });
    groups.set(name, group);
    versions.add(sent.revision);
  }
  const rows = [...groups].map(([name, group]) => ({
    "提交方 · 发送 → 接收": name,
    "手数": group.length,
    "本端确认": stats(group.map((r) => r.sent.ackMs)),
    "提交鉴权": stats(group.map((r) => r.sent.trace.authMs)),
    ...(challenge && { "领取至回传": stats(group.map((r) => r.sent.trace.agent?.deliveryMs)) }),
    "棋局处理": stats(group.map((r) => r.sent.trace.commitMs)),
    "接收端通知就绪": stats(group.map((r) => r.peer.notifyMs)),
    "接收请求鉴权": stats(group.map((r) => r.peer.poll?.authMs)),
  }));
  return {
    rows,
    matched: versions.size,
    unmatched: moves.size - versions.size,
    fallbacks,
  };
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const files = process.argv.slice(2);
    if (files.length === 1) {
      const r = compareAI(JSON.parse(readFileSync(files[0], "utf8")));
      console.log(
        "白棋记录",
        r.decisions,
        "手 · AICC 选点",
        r.selected,
        "手 · 工具",
        r.tools,
        "次 · 模型请求",
        r.calls,
        "次 · 上报用量",
        r.reported,
        "次 · 合计",
        r.tokens ?? "—",
        "Token",
      );
      console.table(r.rows);
    } else if (files.length !== 2) {
      throw Error("请传入一份人机对战记录，或同一局黑方与白方或挑战房主各一份记录");
    } else {
      const result = compare(
        ...files.map((file) => JSON.parse(readFileSync(file, "utf8"))),
      );
      console.log(
        "已配对",
        result.matched,
        "手 · 单边或不匹配",
        result.unmatched,
        "手 · 切回 HTTP",
        result.fallbacks,
        "次",
      );
      console.log(
        "各列为中位数 / P95（毫秒）。只统计双方能配对的落子，忽略缺失值。",
      );
      console.table(result.rows);
    }
  } catch (e) {
    console.error(e instanceof SyntaxError ? "文件不是有效的 JSON" : e.message);
    process.exitCode = 1;
  }
}
