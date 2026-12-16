const $ = (id) => document.getElementById(id);
const prefix = "gomoku.diagnostics.v1.";
const limit = 512;
const events = [];
let room, key, selected, timer;
const unavailable = "浏览器存储不可用，离开前请导出本页记录。";

export function preference(name, value) {
  try {
    if (value === undefined) return localStorage.getItem(name);
    localStorage.setItem(name, value);
  } catch {
    $("retention").textContent = unavailable;
  }
}

function prune() {
  try {
    const saved = [];
    for (const name of Object.keys(localStorage)) {
      if (!name.startsWith(prefix)) continue;
      try {
        const item = JSON.parse(localStorage.getItem(name));
        if (item.expires > Date.now() && Array.isArray(item.events)) {
          saved.push({ name, at: item.updated });
        } else localStorage.removeItem(name);
      } catch {
        localStorage.removeItem(name);
      }
    }
    saved.sort((a, b) => b.at - a.at);
    for (const item of saved.slice(4)) localStorage.removeItem(item.name);
  } catch {
    $("retention").textContent = unavailable;
  }
}
prune();

function save() {
  clearTimeout(timer);
  timer = undefined;
  if (!key) return;
  try {
    if (room.expires <= Date.now() || !events.length) {
      localStorage.removeItem(key);
      return;
    }
    const first = !localStorage.getItem(key);
    localStorage.setItem(
      key,
      JSON.stringify({
        expires: room.expires,
        updated: Date.now(),
        events,
      }),
    );
    if (first) prune();
  } catch {
    $("retention").textContent = unavailable;
  }
}
addEventListener("pagehide", () => {
  if (timer !== undefined) save();
});

export function closeLog() {
  if (timer !== undefined) save();
  key = room = undefined;
  selected = agentStats = undefined;
  events.length = 0;
  $("events").replaceChildren();
  $("timings").hidden = $("aiSummary").hidden = true;
  $("roomInfo").textContent = "";
}

export function openLog(state) {
  room = {
    xllm: state.xllm,
    game: state.id.replaceAll("-", "").slice(0, 16),
    seat: state.me,
    expires: state.expires,
  };
  key = prefix + room.game + "." + room.seat;
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved?.expires === state.expires && Array.isArray(saved.events)) {
      const earlier = saved.events.filter((e) =>
        typeof e?.text === "string" && typeof e.at === "string"
      );
      events.push(...earlier.slice(0, limit - events.length));
      $("events").replaceChildren();
      for (const item of events.slice().reverse()) addRow(item);
      return earlier.find((e) => e.kind === "update")?.revision;
    }
  } catch {
    $("retention").textContent = unavailable;
  }
}

const line = (item) => {
  const d = new Date(item.at);
  return d.toTimeString().slice(0, 8) + "." + item.at.slice(20, 23) + "  " +
    item.text;
};
const duration = (n) => Number.isFinite(n) ? String(n) : "—";
export function changedRoute(ai, result) {
  return !!(ai?.planned && result?.model && (ai.planned !== result.model ||
    result.providerTag && result.providerTag !== ai.plannedProvider));
}
export function aiLabel(ai) {
  const time = Number.isFinite(ai.callMs)
    ? " · " + Math.round(ai.callMs) + " ms"
    : "";
  if (ai.source === "aicc") {
    return (ai.loop ? "松间棋手 · " + ai.loop.calls.length + " 次请求" : "AICC 选点") + time +
      (changedRoute(ai, ai) ? " · 实际路由与预检不同" : "");
  }
  if (ai.source === "tactic") {
    return {
      win: "规则制胜",
      block: "规则防守",
      fork: "制造双胜点",
      force: "连续冲四",
      guard: "防活四或双四",
      guard_chain: "防连续冲四",
      delay: "延缓败局",
    }[ai.reason] ?? "规则防守";
  }
  if (ai.source === "local") return "本地选点";
  const why = {
    timeout: "调用超时",
    interrupted: "服务中断",
    invalid_json: "响应格式错误",
    invalid_move: "无效落点",
    loop_limit: "超出本手调用限制",
    invalid_tool: "无效的战术查询",
    loop_failed: "棋手未完成选点",
    running: "模型未完成",
    no_provider_available: "无可用服务",
    no_candidate_model: "无匹配模型",
    unsupported_operation: "模型不支持该请求",
    schema_validation_failed: "模型响应校验失败",
    NoPermission: "应用缺少权限",
    attribution_unavailable: "无法确认计费账号",
    transport: "连接 AICC 失败",
    quota_exhausted: "额度已用尽",
    credit_insufficient: "余额不足",
    budget_exceeded: "超出预算",
    resource_not_permitted: "模型未授权",
    unpriced: "模型尚未定价",
    policy_denied: "策略拒绝",
  }[ai.reason] || "调用失败";
  return why + "，本地接管" + time;
}

export function mergeLate(turns) {
  let updated = false;
  for (const { revision, late } of turns) {
    if (!late) continue;
    const item = events.find((e) =>
      e.trace?.ai?.reason === "timeout" && e.trace.revision === revision
    );
    if (item && !item.trace.ai.late) {
      item.trace.ai.late = late.ai;
      updated = true;
    }
  }
  if (updated) {
    save();
    summarizeAI();
    if (selected) selected.click();
  }
}

let agentStats;
export function syncAgentStats(agent) {
  if (!agent) return;
  const { results, waitMs, pending } = agent;
  const quota = agent.challenge ?? agent.away;
  agentStats = {
    ...(quota && { sends: { used: quota.used, limit: quota.limit } }),
    ...(agent.away && {
      responding: { game: agent.away.board.replaceAll("-", "").slice(0, 16), imported: agent.away.imported },
    }),
    skill: agent.skill,
    waitMs,
    pending: pending && {
      attempt: pending.attempt,
      claimed: !!pending.sent,
      error: pending.error,
    },
    turns: results.map((
      { source, via, attempt, elapsedMs, deliveryMs, reason, skill },
      index,
    ) => ({
      ply: 2 * (index + 1 + (agent.away?.imported ?? 0)),
      skill,
      source,
      via,
      attempt,
      elapsedMs,
      deliveryMs,
      reason,
    })),
  };
  if ($("telemetry").open) summarizeAI();
}

function summarizeAI() {
  if (agentStats) {
    const outcomes = agentStats.turns;
    const selected = outcomes.filter((o) => o.source === "agent");
    const notifications = selected.filter((o) => o.via === "kevent").length;
    const avg = selected.length
      ? (selected.reduce((total, o) => total + o.elapsedMs, 0) /
        selected.length / 1000).toFixed(1) + " 秒"
      : "—";
    const delay = events.find((e) => e.event === "move_to_idle");
    $("aiSummary").hidden = false;
    const skill = agentStats.skill
      ? "Skill " + agentStats.skill + " · 标记匹配 " +
        selected.filter((o) => o.skill === agentStats.skill).length + "/" +
        outcomes.length + " 手 · "
      : "";
    $("aiSummary").textContent = skill + "Agent 选点 " + selected.length +
      " 手 · 平均 " + avg +
      " · 桶事件 " + notifications + " 手 · 查桶 " +
      (selected.length - notifications) +
      " 手 · 本地代下 " + (outcomes.length - selected.length) +
      " 手 · Token 未知" +
      (delay
        ? " · 最近一次落子到会话空闲 " + (delay.durationMs / 1000).toFixed(1) +
          " 秒"
        : "");
    return;
  }
  const samples = events.filter((e) => e.trace?.ai).map((e) => e.trace.ai);
  $("aiSummary").hidden = !samples.length;
  if (!samples.length) return;
  const calls = samples.filter((a) => Number.isFinite(a.callMs));
  const requests = calls.flatMap((a) => (a.late ?? a).loop?.calls ?? [a.late ?? a]);
  const reported = requests.filter((a) =>
    Number.isFinite(a.totalTokens)
  );
  const tokens = reported.reduce((sum, a) => sum + a.totalTokens, 0);
  const count = (source) => samples.filter((a) => a.source === source).length;
  const notes = [
    calls.some((a) => a.loop)
      ? "松间棋手选点 " + count("aicc") + " 手 · " + requests.length + " 次模型请求"
      : "AICC 选点 " + count("aicc") + " / " + calls.length + " 次",
    "规则 " + count("tactic") + " 手",
    "接管 " + count("fallback") + " 手",
  ];
  const manual = samples.filter((a) => a.autoTactics === false).length;
  if (manual) notes.push("战术接管关闭 " + manual + " 手");
  if (count("local")) notes.push("本地 " + count("local") + " 手");
  if (calls.length) {
    notes.push(
      "已上报 " + (reported.length ? tokens : "—") + " Token（" +
        reported.length + " 次）",
    );
  }
  $("aiSummary").textContent = notes.join(" · ");
}
function inspect(item, button) {
  selected?.removeAttribute("aria-current");
  selected = button;
  button.setAttribute("aria-current", "true");
  const { trace, poll } = item;
  const by = trace.side === "host" ? "房主" : trace.side === "black" ? "黑方" : "白方";
  const via = trace.agent
    ? (trace.agent.source === "agent" ? "Agent" : "本地代下")
    : trace.ai
    ? "AI"
    : trace.transport === "agent"
    ? "Agent"
    : trace.transport === "ws"
    ? "WebSocket"
    : "HTTP";
  $("turnTrace").textContent = "v" + trace.revision + " · " + by +
    ({ resign: "认输", undo: "悔棋", end: "结束对局", move: "落子" })[
      trace.action
    ] + " · " + via + " 提交";
  $("ackMs").textContent = duration(item.ackMs);
  $("authMs").textContent = duration(trace.authMs);
  $("commitMs").textContent = duration(trace.commitMs);
  $("notifyMs").textContent = duration(item.notifyMs);
  const notes = ["服务端提交共 " + trace.serverMs + " ms"];
  if (trace.agent) {
    const a = trace.agent;
    if (a.skill) notes.push("Skill " + a.skill + " 回传标记匹配");
    if (a.source === "agent") {
      notes.unshift(
        (a.via === "kevent" ? "桶事件" : "定时查桶") + " · 回传 " +
          a.deliveryMs + " ms",
      );
    }
    notes.push("本手第 " + a.attempt + " 次请求");
    if (a.reason) notes.push("代下原因 " + a.reason);
  }
  if (Number.isFinite(item.turnMs)) {
    notes.unshift("本手用时 " + (item.turnMs / 1000).toFixed(2) + " 秒");
  }
  if (trace.ai) {
    const ai = trace.ai;
    notes.unshift(aiLabel(ai));
    const reply = ai.late ?? ai;
    if (ai.groupTag) {
      notes.push(
        "策略组 #" + ai.groupTag + " · 预检 " + ai.planned +
          (Number.isFinite(ai.routeMs) ? " · " + ai.routeMs + " ms" : ""),
      );
    }
    if ((ai.late || ai.source !== "aicc") && changedRoute(ai, reply)) {
      notes.push("实际路由与预检不同");
    }
    if (ai.requested && ai.requested !== reply.model) {
      notes.push("指定 " + ai.requested);
    }
    if (reply.model) {
      notes.push(
        (ai.requested === reply.model ? "指定 " : "实际 ") + reply.model,
      );
    }
    if (reply.loop) notes.push("xLLM · 模型 " + reply.loop.calls.length + " 次 · 工具 " + reply.loop.tools.length + " 次");
    if (ai.late) notes.push("迟到回复 " + reply.callMs + " ms，未采用");
    if (ai.source === "fallback") notes.push(ai.reason);
    if (Number.isFinite(ai.callMs)) {
      notes.push(
        "Token 输入 " + duration(reply.inputTokens) + " / 输出 " +
          duration(reply.outputTokens) + " / 合计 " +
          duration(reply.totalTokens),
      );
    }
  }
  if (trace.ai) {
    const value = (trace.ai.late ?? trace.ai).reasoningTokens;
    if (value !== undefined) notes.push("输出含推理 " + value);
  }
  if (poll) notes.push("接收请求鉴权 " + poll.authMs + " ms");
  if (item.sinceCommitMs !== undefined) {
    notes.push("快照距提交 " + item.sinceCommitMs + " ms");
  }
  if (trace.resumeWindow) {
    const w = trace.resumeWindow;
    notes.push(
      "鉴权期间见 " + w.count + " 次分享回调，首次在 " + w.firstAfterMs +
        " ms 后" + (w.concurrent ? "（有并发校验）" : ""),
    );
  }
  $("timingNote").textContent = notes.join(" · ");
  $("timings").hidden = false;
}

function addRow(item) {
  const li = document.createElement("li");
  if (item.trace) {
    const button = document.createElement("button");
    button.textContent = line(item);
    button.onclick = () => inspect(item, button);
    li.append(button);
    inspect(item, button);
  } else li.textContent = line(item);
  $("events").prepend(li);
  if ($("events").children.length > limit) $("events").lastChild.remove();
}

export function record(text, fields) {
  const item = { at: new Date().toISOString(), text, ...fields };
  events.unshift(item);
  if (events.length > limit) events.pop();
  addRow(item);
  if ($("telemetry").open) summarizeAI();
  if (key && timer === undefined) timer = setTimeout(save, 0);
}

$("diagnostic").onclick = () => {
  summarizeAI();
  $("telemetry").showModal();
  $("telemetry").scrollTop = 0;
};
$("clearLog").onclick = () => {
  if (!confirm("清空此浏览器中的本局通信记录？棋局会保留。")) return;
  events.length = 0;
  selected = undefined;
  $("events").replaceChildren();
  $("timings").hidden = true;
  summarizeAI();
  save();
};

export function downloadLog(environment, revision, mode, appVersion) {
  const data = {
    schemaVersion: room?.xllm ? 3 : 2,
    ...(room?.xllm && { engine: "xllm" }),
    appVersion,
    exportedAt: new Date().toISOString(),
    environment,
    game: room?.game,
    seat: room?.seat,
    revision,
    mode,
    agent: agentStats,
    records: events.map(line),
    events,
  };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  a.download = room
    ? "gomoku-" + room.game.slice(0, 8) + "-" + room.seat + "-v" + revision +
      ".json"
    : "gomoku-log.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
