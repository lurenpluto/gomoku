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

export function compare(first, second) {
  const logs = [first, second];
  if (
    logs.some((log) => log?.schemaVersion !== 2 || !Array.isArray(log.events))
  ) {
    throw Error("请使用 0.1.2 或更新版本导出的结构化记录");
  }
  if (
    !first.game || first.game !== second.game ||
    !logs.some((log) => log.seat === "black") ||
    !logs.some((log) => log.seat === "white")
  ) {
    throw Error("需要同一局黑白双方各一份记录");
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
  for (const { black, white } of moves.values()) {
    if (
      !black || !white || black.revision !== white.revision ||
      black.trace.side !== white.trace.side
    ) continue;
    const [sent, peer] = black.trace.side === "black"
      ? [black, white]
      : [white, black];
    const name = (sent === black ? "黑" : "白") + " · " +
      (sent.trace.transport === "ws" ? "WS" : "HTTP") + " → " +
      (sources[peer.source] ?? "其他");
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
    if (files.length !== 2) {
      throw Error("用法 node scripts/compare-logs.mjs 黑方.json 白方.json");
    }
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
  } catch (e) {
    console.error(e instanceof SyntaxError ? "文件不是有效的 JSON" : e.message);
    process.exitCode = 1;
  }
}
