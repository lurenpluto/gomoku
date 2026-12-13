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

export function openLog(state) {
  room = {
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
export function aiLabel(ai) {
  const time = Number.isFinite(ai.callMs)
    ? " · " + Math.round(ai.callMs) + " ms"
    : "";
  if (ai.source === "aicc") return "AICC 选点" + time;
  if (ai.source === "tactic") {
    return ai.reason === "win" ? "规则制胜" : "规则防守";
  }
  if (ai.source === "local") return "本地选点";
  const why = {
    timeout: "调用超时",
    interrupted: "服务中断",
    invalid_json: "响应格式错误",
    invalid_move: "无效落点",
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
  for (const { ply, late } of turns) {
    if (!late) continue;
    const item = events.find((e) =>
      e.trace?.ai?.reason === "timeout" && e.trace.revision === ply + 1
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

function summarizeAI() {
  const samples = events.filter((e) => e.trace?.ai).map((e) => e.trace.ai);
  $("aiSummary").hidden = !samples.length;
  if (!samples.length) return;
  const calls = samples.filter((a) => Number.isFinite(a.callMs));
  const reported = calls.map((a) => a.late ?? a).filter((a) =>
    Number.isFinite(a.totalTokens)
  );
  const tokens = reported.reduce((sum, a) => sum + a.totalTokens, 0);
  const count = (source) => samples.filter((a) => a.source === source).length;
  const notes = [
    "AICC 选点 " + count("aicc") + " / " + calls.length + " 次",
    "规则 " + count("tactic") + " 手",
    "接管 " + count("fallback") + " 手",
  ];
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
  const by = trace.side === "black" ? "黑" : "白";
  const via = trace.ai ? "AI" : trace.transport === "ws" ? "WebSocket" : "HTTP";
  $("turnTrace").textContent = "v" + trace.revision + " · " + by + "方" +
    (trace.action === "resign" ? "认输" : "落子") + " · " + via + " 提交";
  $("ackMs").textContent = duration(item.ackMs);
  $("authMs").textContent = duration(trace.authMs);
  $("commitMs").textContent = duration(trace.commitMs);
  $("notifyMs").textContent = duration(item.notifyMs);
  const notes = ["服务端提交共 " + trace.serverMs + " ms"];
  if (Number.isFinite(item.turnMs)) {
    notes.unshift("本手用时 " + (item.turnMs / 1000).toFixed(2) + " 秒");
  }
  if (trace.ai) {
    const ai = trace.ai;
    notes.unshift(aiLabel(ai));
    const reply = ai.late ?? ai;
    if (ai.requested && ai.requested !== reply.model) {
      notes.push("指定 " + ai.requested);
    }
    if (reply.model) {
      notes.push(
        (ai.requested === reply.model ? "指定 " : "实际 ") + reply.model,
      );
    }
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
    schemaVersion: 2,
    appVersion,
    exportedAt: new Date().toISOString(),
    environment,
    game: room?.game,
    seat: room?.seat,
    revision,
    mode,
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
