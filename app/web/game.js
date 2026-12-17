import {
  aiLabel,
  closeLog,
  downloadLog,
  openLog,
  preference,
  record,
  syncAgentStats,
} from "./diagnostics.js";
import { coord, refreshAnalysis, resetTurns, syncTurns } from "./turns.js";
import { setupModels } from "./models.js";
import { setupAway } from "./away.js";
import { setupAgent } from "./agent.js";
import { setupCoach } from "./coach.js";

const $ = (id) => document.getElementById(id);
const el = (parent, tag, cls = "") => {
  const node = document.createElement(tag);
  node.className = cls;
  parent.append(node);
  return node;
};

const cells = [];
for (let i = 0; i < 15; i++) {
  const pos = i * 100 / 14 + "%";
  el($("grid"), "i", "axis").style.top = pos;
  el($("grid"), "i", "axis column").style.left = pos;
  for (const side of ["-3.65%", "103.65%"]) {
    const x = el($("axes"), "span"), y = el($("axes"), "span");
    x.textContent = String.fromCharCode(65 + i);
    x.style.left = pos;
    x.style.top = side;
    y.textContent = i + 1;
    y.style.top = pos;
    y.style.left = side;
  }
}
for (const p of [48, 56, 112, 168, 176]) {
  const dot = el($("grid"), "i", "star");
  dot.style.left = p % 15 * 100 / 14 + "%";
  dot.style.top = Math.floor(p / 15) * 100 / 14 + "%";
}
for (let p = 0; p < 225; p++) {
  const cell = el($("cells"), "button");
  cell.disabled = true;
  cell.setAttribute("aria-label", coord(p));
  cell.onclick = () => submit("move", p);
  cell.onkeydown = (e) => {
    const offset =
      { ArrowLeft: -1, ArrowRight: 1, ArrowDown: 15, ArrowUp: -15 }[e.key];
    if (!offset) return;
    e.preventDefault();
    let next = p + offset;
    while (cells[next]?.disabled) next += offset;
    cells[next]?.focus();
  };
  cells.push(cell);
}

const descriptions = {
  ws: "WebSocket 双向长连接",
  http: "HTTP 长轮询",
  kernel: "kevent 唤醒 · kmsg 确认",
};
let pathId = location.pathname.match(/^\/room\/([a-f0-9-]{36})$/)?.[1];
const secret = new URLSearchParams(location.hash.slice(1)).get("invite");
const channels = [...$("channels").children];
let mode = preference("transport") || "ws";
if (!channels.some((btn) => btn.dataset.mode === mode)) mode = "ws";
let zone,
  appVersion,
  player,
  token,
  state,
  action,
  activeSocket,
  pending,
  refreshing;
let epoch = 0, connected = false, joining = false, abort, submitTimer;
let versusAI = false, versusAgent = false, lastAI;
let pine = false;
const opponent = (xllm) => xllm ? "松间棋手" : zone ? "系统 AI" : "本地棋手";
let sound = preference("sound") !== "off", audio;
const heading = (title, subtitle) => {
  $("title").textContent = title;
  $("subtitle").textContent = subtitle;
};
const message = (text) => {
  $("message").textContent = text;
  $("message").hidden = !text;
};
const icon = (button, id) =>
  $(button).querySelector("use").setAttribute("href", "#" + id);
const apiBase = () => "/api/rooms/" + state.id;
function log(text, fields = {}) {
  record(text, { mode, revision: state?.revision, ...fields });
}
const elapsed = (start) => Math.round((performance.now() - start) * 100) / 100;
function logFailure(label, error, duration) {
  const httpStatus = Number.isInteger(error.status) ? error.status : undefined;
  const closeCode = Number.isInteger(error.closeCode)
    ? error.closeCode
    : undefined;
  const reason = httpStatus
    ? "HTTP " + httpStatus
    : closeCode
    ? "WebSocket " + closeCode
    : error.name === "TimeoutError"
    ? "超时"
    : "连接或响应异常";
  log(label + " · " + reason, {
    kind: "error",
    httpStatus,
    closeCode,
    durationMs: duration,
  });
}
function status(text, kind = "") {
  $("status").textContent = text;
  $("status").className = kind;
  $("diagnostic").classList.toggle("warning", kind === "warning");
}
function ring() {
  if (!sound || !audio || audio.state !== "running") return;
  const oscillator = audio.createOscillator(),
    gain = audio.createGain(),
    now = audio.currentTime;
  oscillator.frequency.setValueAtTime(760, now);
  oscillator.frequency.exponentialRampToValueAtTime(360, now + .052);
  gain.gain.setValueAtTime(.15, now);
  gain.gain.exponentialRampToValueAtTime(.0001, now + .09);
  oscillator.connect(gain).connect(audio.destination);
  oscillator.start();
  oscillator.stop(now + .1);
}
document.addEventListener("pointerdown", () => {
  if (sound && globalThis.AudioContext) {
    audio ??= new AudioContext();
    if (audio.state === "suspended") void audio.resume();
  }
});
function soundIcon() {
  icon("sound", sound ? "audio" : "mute");
  $("sound").setAttribute("aria-label", sound ? "关闭声音" : "打开声音");
  $("sound").setAttribute("aria-pressed", sound);
}
soundIcon();
$("sound").onclick = () => {
  sound = !sound;
  preference("sound", sound ? "on" : "off");
  soundIcon();
};
$("rules").onclick = () => $("help").showModal();
for (const b of document.querySelectorAll(".close")) {
  b.onclick = () => b.closest("dialog").close();
}
$("export").onclick = async () => {
  const id = state?.id;
  await refreshAnalysis();
  if (id !== state?.id) return;
  downloadLog(zone ? "BuckyOS" : "local", state?.revision, mode, appVersion);
};
function restoreLimit() {
  const limit = preference("undoLimit");
  $("undoLimit").value = ["1", "2", "3"].includes(limit) ? limit : "2";
  $("undoLimit").disabled = false;
  $("undoHint").textContent = "由房主在创建时确定，双方各自计次。";
}
restoreLimit();
$("undoLimit").onchange = () => preference("undoLimit", $("undoLimit").value);
const savedWait = preference("aiWait");
const waitOptions = Array.from($("aiWait").options);
if (waitOptions.some((option) => option.value === savedWait)) {
  $("aiWait").value = savedWait;
}
$("aiWait").onchange = () => preference("aiWait", $("aiWait").value);
const autoTactics = $("autoTactics");
autoTactics.checked = preference("autoTactics") !== "false";
function showTacticsHint() {
  $("tacticsHint").textContent = autoTactics.checked
    ? "已开启。遇到必胜、必防等局面时直接落子，节省 AI 额度。"
    : "已关闭。下一次落黑棋起，每手都由模型从候选点中选择，可能增加等待和用量。调用失败时由本地兜底。";
}
autoTactics.onchange = () => {
  preference("autoTactics", String(autoTactics.checked));
  showTacticsHint();
};
showTacticsHint();
const models = setupModels(api, () => state);
const coach = setupCoach(api, log);
const agent = setupAgent(api, accept, render, log);
const away = setupAway({ api, accept, render, submit, log, current: () => ({ state, connected, pending }) });

function waitingMessage(ms = 15000) {
  const option = waitOptions.find((item) => Number(item.value) === ms);
  return "正在选择白棋落点，" +
    (ms === 0
      ? "本手不设等待上限"
      : "最多等待 " + (option?.label ?? ms / 1000 + " 秒"));
}
$("audience").onchange = () => $("did").hidden = $("audience").value === "open";

async function refresh() {
  const response = await fetch("/sso_refresh", {
    method: "POST",
    credentials: "include",
    cache: "no-store",
  });
  if (response.ok) token = (await response.json()).session_token;
  return Boolean(response.ok && token);
}
async function api(path, data, signal, retry = true) {
  const headers = { "x-gomoku": "1", "Content-Type": "application/json" };
  if (player) headers["x-player"] = player;
  if (token) headers.authorization = "Bearer " + token;
  const res = await fetch(path, {
    headers,
    method: data === undefined ? "GET" : "POST",
    body: JSON.stringify(data),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(23000)])
      : AbortSignal.timeout(20000),
    cache: "no-store",
  });
  if (res.status === 401 && zone && retry) {
    refreshing ??= refresh().finally(() => refreshing = undefined);
    if (await refreshing) {
      log("会话已刷新，重试请求", { kind: "refresh" });
      return api(path, data, signal, false);
    }
  }
  const result = await res.json().catch(() => ({}));
  if (
    !res.ok ||
    !(result.state || result.ticket || result.analysis || result.stats ||
      Array.isArray(result.models) || Array.isArray(result.groups) ||
      Array.isArray(result.agents) || result.coach ||
      Array.isArray(result.rooms) ||
      (path.startsWith("/api/rooms/agents?skill=") &&
        typeof result.status === "string"))
  ) {
    const err = new Error(result.error || `服务响应异常 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return result;
}

function button(name, label, symbol, disabled = false) {
  action = name;
  $("action").hidden = false;
  icon("action", symbol);
  $("action").querySelector("span").textContent = label;
  $("action").disabled = disabled;
  $("action").classList.toggle("quiet", name === "resign" || name === "new");
}
function challengeTurn(room) {
  if (room.turn === "black") return "等待好友落子";
  if (room.challenge.phase === "paused") {
    return room.me === "host" ? "等待你处理" : "等待房主处理";
  }
  if (room.challenge.phase === "queued") return "等待发送棋谱";
  return "等待 Agent 落子";
}
function showGames({ rooms, canCreate, recent = [] }) {
  const history = $("recent");
  history.hidden = !recent.length;
  history.open = false;
  const nav = history.querySelector("nav");
  nav.replaceChildren();
  for (const room of recent) {
    const link = el(nav, "a");
    link.href = "/room/" + room.id;
    link.onclick = (event) => follow(event, room.id);
    const result = { black: "黑胜", white: "白胜", draw: "和棋", ended: "提前结束" };
    el(link, "span").textContent = room.id.slice(0, 8) + " · " + room.count + " 手";
    el(link, "b").textContent = result[room.winner] + " ›";
  }
  const games = $("games");
  games.replaceChildren();
  games.hidden = true;
  $("undoSetting").hidden = !canCreate;
  $("waitSetting").hidden = !zone || !canCreate;
  if (!rooms.length && canCreate) return render();
  for (
    const id of [
      "seats",
      "action",
      "back",
      "opponents",
      "aiPlayers",
      "target",
      "aiInfo",
      "challengeInfo",
      "delegate",
      "awayNote",
      "agentSetup",
    ]
  ) {
    $(id).hidden = true;
  }
  if (!rooms.length) {
    heading("暂无进行中的对局", "其他对局请打开对应的邀请链接");
    return;
  }
  heading("我的对局", "离开棋盘不会结束对局");
  games.hidden = false;
  for (const room of rooms) {
    const row = el(games, "div", "gameRow");
    const link = el(row, "a");
    link.href = "/room/" + room.id;
    link.onclick = (event) => follow(event, room.id);
    const host = room.me === "host";
    el(link, "i", "stone " + (host ? "white" : room.me));
    const label = el(link, "span");
    const side = host
      ? (room.away ? "应战 · " : "管理 · ") + room.agent
      : room.challenge
      ? "挑战好友的 Agent"
      : room.agent || (room.ai ? opponent(room.xllm) : room.me === "black" ? "执黑" : "执白");
    const turn = room.waiting
      ? "等待好友入座"
      : room.away
      ? "管理应战"
      : room.turn === room.me
      ? "轮到你了"
      : room.challenge
      ? challengeTurn(room)
      : room.ai
      ? "AI 思考中"
      : room.agent
      ? "等待 Agent"
      : "等待好友落子";
    el(label, "b").textContent = side + " · " + turn;
    const time = new Date(room.expires).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    el(label, "small").textContent = `${room.count} 手 · ${time} 到期 · ${
      room.id.slice(0, 6)
    }`;
    el(link, "strong").textContent = room.waiting ? "查看邀请" : host ? "管理对局" : "继续对局";
    const end = el(row, "button");
    end.textContent = room.away ? "停止" : room.waiting ? "撤销" : "结束";
    end.setAttribute("aria-haspopup", "dialog");
    end.setAttribute(
      "aria-label",
      (room.waiting ? "撤销邀请 " : "结束对局 ") + room.id.slice(0, 6),
    );
    end.onclick = () => confirmAction("end", room);
  }
  if (canCreate) button("new", "新建对局", "plus");
}
function selectOpponent(ai, personal = false) {
  versusAI = ai;
  versusAgent = personal;
  $("friend").setAttribute("aria-pressed", !ai && !personal);
  $("computer").setAttribute("aria-pressed", ai);
  $("myAgent").setAttribute("aria-pressed", personal);
  message("");
  if (personal) return agent.load();
  render();
}
$("myAgent").onclick = () => selectOpponent(false, true);
$("friend").onclick = () => selectOpponent(false);
$("computer").onclick = () => selectOpponent(true);
$("directAI").onclick = () => { pine = false; render(); };
$("pineAI").onclick = () => { pine = true; render(); };
$("challengerDid").oninput = () => message("");
$("agentMode").onchange = () => {
  message("");
  render();
};
function render(pop = false) {
  const ai = state ? state.ai : versusAI;
  const personal = state ? !!state.agent : versusAgent;
  const challenge = state ? !!state.challenge : personal && $("agentMode").value === "challenge";
  const responding = state ? !!state.agent?.away : away.setup();
  const delegated = away.sync(state);
  const host = state ? state.me === "host" : challenge || responding;
  const chessPlayer = state?.agent?.opponent ?? (personal && agent.selected());
  $("waitSetting").hidden = !zone || personal || state && !ai;
  $("undoSetting").hidden = joining || responding;
  $("undoLimit").disabled = !!state;
  if (state) {
    $("undoLimit").value = String(state.undo.limit);
    $("undoHint").textContent = challenge
      ? `本局已固定 · 黑棋剩 ${state.undo.black} 次 · Agent 不悔棋`
      : `本局已固定 · 黑棋剩 ${state.undo.black} 次 · 白棋剩 ${state.undo.white} 次`;
  }
  $("myAgent").hidden = !zone;
  $("agentSetup").hidden = !personal || !!state;
  $("challengeSetup").hidden = !(challenge || responding) || !!state;
  for (const field of ["agentMode", "challengerDid"]) {
    $(field).hidden = document.querySelector('label[for="' + field + '"]').hidden = responding;
  }
  const note = $("challengeInfo");
  note.hidden = !state || !challenge || !!state.winner;
  if (!note.hidden) {
    note.textContent = host
      ? (state.waiting
        ? `仅限 ${state.agent.challenge.did} 入座，已授权 ${state.agent.challenge.limit} 次。` +
          "跨区好友在邀请页点 DID 下的「继续」，验证后返回接受邀请。"
        : "你是房主，负责管理本局。") +
        "请保持本页在线，好友落子后自动发送棋谱。"
      : state.challenge.phase === "paused"
      ? "本手已暂停，等待房主处理后继续。"
      : state.challenge.phase === "queued"
      ? "房主在线且会话就绪后，才会发送本手棋谱。"
      : "由好友的设备发送棋谱，你只需要落黑棋。";
  }
  $("games").hidden = true;
  $("seats").hidden = !!zone && !!ai && !state;
  $("aiPlayers").hidden = !zone || !ai || !!state || !!pathId;
  $("directAI").setAttribute("aria-pressed", !pine);
  $("pineAI").setAttribute("aria-pressed", pine);
  $("opponents").hidden = !!state || !!pathId || responding;
  $("target").hidden = ai || personal || !!state || !zone || !!pathId;
  $("invite").hidden = !state?.invitation;
  const info = $("aiInfo");
  info.hidden = !ai;
  info.classList.toggle(
    "warning",
    !!state && state.turn !== "white" && lastAI?.source === "fallback",
  );
  if (ai) {
    info.textContent = !state
      ? zone
        ? pine
          ? "比较候选点、试走两手。每手最多请求模型两次，消耗安装账号的 AI 额度。建议等待 45 秒以上。"
          : "可在设置中选 AI 策略组或模型。棋谱会交给模型选点，可能消耗安装账号的 AI 额度。超时或出错时由本地棋手接管该手。"
        : "开发版由本地棋手选点，不调用系统模型。"
      : state.turn === "white"
      ? zone ? waitingMessage(state.aiWaitMs) : "本地棋手正在选点"
      : lastAI
      ? "上一手白棋 · " + aiLabel(lastAI)
      : zone
      ? state.xllm ? "松间棋手 · 可在 AI 详情查看战术查询" : "由 BuckyOS AICC 提供模型"
      : "本地计算 · 不消耗 AI 额度";
  }
  $("back").hidden = state
    ? !!state.winner && (challenge || !ai && !personal)
    : !(responding || $("games").childElementCount || pathId);
  const mine = host ? "host" : state?.me ?? (joining ? "white" : "black");
  for (const color of ["black", "white"]) {
    const self = color === mine;
    $(color).querySelector("b").textContent = color === "white" && delegated
      ? "我的 Agent"
      : color === "white" && state?.assisted && !self
      ? "好友 · Agent"
      : color === "black" && responding
      ? "好友"
      : self
      ? "我"
      : challenge && color === "black"
      ? state?.waiting ? "待入座" : "好友"
      : challenge && !host
      ? "好友的 Agent"
      : personal
      ? chessPlayer?.name || "Agent"
      : ai
      ? opponent(state ? state.xllm : pine)
      : (state && !state.waiting || joining)
      ? "好友"
      : "待入座";
    $(color).classList.toggle("active", state?.turn === color);
  }
  if (!state) {
    if (joining) {
      heading("好友来邀", "接受邀请后，你将执白棋");
      button("join", "接受邀请", "check");
    } else if (responding) {
      drawBoard(away.preview());
      heading("受邀应战", "好友执黑，你的 Agent 执白");
      button("create", "授权我的 Agent 应战", "chatIcon", !chessPlayer || !away.available());
    } else if (challenge) {
      heading("好友挑战", "好友执黑，你的 Agent 执白");
      button("create", "授权并创建邀请", "link", !chessPlayer);
    } else if (personal) {
      heading("Agent 对战", "你执黑先手，每位棋手同时下一局");
      button("create", "开始 Agent 对战", "chatIcon", !chessPlayer);
    } else if (ai) {
      heading(
        "人机对战",
        "你执黑先手，" + opponent(pine) + "执白",
      );
      button("create", "开始人机对战", "spark");
    } else {
      heading("邀友对弈", zone ? "好友可自己执白，或派自己的 Agent 应战" : "黑棋先手，先连五子者胜");
      button("create", "创建邀请", "plus");
    }
    return;
  }
  agent.sync(state, connected && (!responding || !!away.online(state)), zone);
  $("recent").hidden = true;
  coach.sync(state);
  const { moves, winner, line, resigned, waiting, turn, me, revision } = state;
  $("endGame").hidden = !!winner;
  $("endGame").disabled = !!pending || !connected;
  $("endGame").textContent = responding ? "停止应战" : waiting ? "撤销邀请" : "结束对局";
  $("undo").hidden = waiting || !!winner || host || delegated;
  if (!host) $("undo").textContent = "悔棋 · " + state.undo[me] + " 次";
  $("undo").disabled = !state.undo.count || !!pending || !connected;
  const previous = moves.at(-1);
  const detail = moves.length
    ? `第 ${moves.length} 手 · ${moves.length % 2 ? "黑" : "白"}棋 ${
      coord(previous)
    }`
    : host ? "好友执黑先手，你可以观战或结束对局" : "黑棋先手，点击交叉点落子";
  $("roomInfo").textContent = `棋局 ${state.id.slice(0, 8)} · ${
    responding ? "本区应战" : host ? "房主管理" : me === "black" ? "执黑" : "执白"
  } · 版本 ${revision} · ${new Date(state.expires).toLocaleString()} 到期`;
  if (waiting) {
    heading("等待好友入座", host ? "将链接发给指定好友" : "把邀请链接发给一位好友");
    $("invite").value = new URL(state.invitation, location.origin).href;
    button("copy", "复制邀请链接", "link");
  } else if (winner) {
    heading(
      winner === "ended"
        ? "对局已结束"
        : winner === "draw"
        ? "和棋"
        : winner === me
        ? "你赢了"
        : host && winner === "black"
        ? "好友获胜"
        : personal || challenge
        ? "Agent 获胜"
        : ai
        ? "AI 获胜"
        : "好友获胜",
      winner === "ended"
        ? "提前结束 · 不计胜负 · 共 " + moves.length + " 手"
        : resigned
        ? "认输结束 · 共 " + moves.length + " 手"
        : detail,
    );
    button(
      !challenge && !responding && (ai || personal) ? "rematch" : "home",
      !challenge && (me === "black" || !zone) ? "再来一局" : "返回首页",
      "restart",
    );
  } else {
    heading(
      delegated && turn === "white"
        ? "等待本区应战"
        : responding && turn === "black"
        ? "等待好友落子"
        : me === turn
        ? "轮到你了"
        : challenge
        ? challengeTurn(state)
        : ai
        ? "AI 思考中"
        : personal
        ? state.agent.pending?.error ? "等待处理" : "等待 Agent"
        : "等待好友落子",
      detail,
    );
    if (host) {
      action = undefined;
      $("action").hidden = true;
    } else button("resign", "认输", "flag", !!pending || !connected);
  }
  drawBoard(moves, line, turn, me === turn && !pending && connected && !delegated, pop);
}
function drawBoard(moves = [], line = [], turn, canMove = false, pop = false) {
  const previous = moves.at(-1);
  $("cells").dataset.turn = turn || "";
  const board = Array(225).fill("");
  moves.forEach((p, i) => board[p] = i % 2 ? "white" : "black");
  cells.forEach((cell, p) => {
    const color = board[p];
    cell.disabled = !!color || !canMove;
    cell.className = color
      ? (color + (line.includes(p) ? " win" : p === previous ? " last" : "") +
        (pop && p === previous ? " pop" : ""))
      : canMove
      ? "vacant"
      : "";
    cell.setAttribute(
      "aria-label",
      coord(p) + (color === "black" ? " 黑棋" : color ? " 白棋" : ""),
    );
  });
}
function sequence(room) {
  return room?.agent?.sequence ?? room?.challenge?.sequence;
}
function accept(
  { state: next, source, error, trace, poll, notifyMs, sinceCommitMs, initial },
) {
  if (state && (next.id !== state.id || next.revision < state.revision)) return;
  if (sequence(next) < sequence(state)) return;
  const agentChanged = state && sequence(next) !== sequence(state);
  const previous = state?.revision ?? openLog(next);
  const undone = state && next.moves.length < state.moves.length;
  if (undone) lastAI = undefined;
  if (trace?.ai) lastAI = trace.ai;
  if (!state && (next.ai || next.agent) && previous === next.revision) {
    trace = undefined;
  }
  const moved = state && state.moves.length < next.moves.length;
  const fresh = !state || state.revision !== next.revision;
  const gap = previous === undefined
    ? 0
    : Math.max(0, next.revision - previous - 1);
  const settled = pending && (next.revision > pending.revision || error);
  const ack = settled && !error && next.revision === pending.revision + 1 &&
    (!trace || trace.side === next.me && trace.action === pending.action);
  const ackMs = ack ? elapsed(pending.t) : undefined;
  const submittedAt = ack ? pending.at : undefined;
  const timing = ack ? " · " + Math.round(ackMs) + " ms" : "";
  if (settled) {
    clearTimeout(submitTimer);
    pending = null;
  }
  if (!state && zone && next.ai) models.restore(next);
  state = next;
  if (next.agent && (agentChanged || fresh)) syncAgentStats(next.agent);
  syncTurns(next, () => api(apiBase() + "/analysis"));
  if (moved) ring();
  if (agentChanged && next.agent?.pending?.error) {
    log("Agent · 暂停 · " + next.agent.pending.error, {
      kind: "agent",
      event: next.agent.pending.error,
    });
  }
  if (agentChanged && !fresh && !error && !settled) render();
  if (fresh || error || settled) {
    const text = ({
      http: "HTTP 长轮询",
      ws: initial ? "WebSocket 首帧快照" : "WebSocket",
      snapshot: "快照回查",
      submit: "HTTP 提交",
      join: "受邀入座",
      create: next.challenge
        ? "创建好友挑战"
        : next.agent
        ? "开始 Agent 对战"
        : next.ai
        ? "开始人机对战"
        : "创建邀请",
      resume: "继续 Agent 对局",
      "kevent+kmsg": "kevent + kmsg · 已确认",
      kmsg: "kmsg 补读 · 已确认",
      fallback: "通知超时 · HTTP 回查",
    })[source] || source;
    const decision = trace?.action === "undo"
      ? (trace.side === next.me ? " · 我悔棋" : " · 对方悔棋")
      : trace?.action === "end"
      ? " · 提前结束"
      : trace?.ai
      ? " · " + aiLabel(trace.ai)
      : next.assisted && trace?.side === "white" && trace?.action === "move"
      ? " · 白方标记 Agent 代下"
      : trace?.agent
      ? (trace.agent.source === "agent" ? " · Agent 选点" : " · 本地代下")
      : "";
    log(
      `v${next.revision} · ${text}${timing}${decision}${
        error ? " · 提交被拒绝" : ""
      }`,
      {
        kind: error ? "rejected" : "update",
        source,
        initial,
        gap,
        submittedAt,
        ackMs,
        trace,
        turnMs: trace?.action === "move" ? next.clock.times.at(-1) : undefined,
        poll,
        notifyMs,
        sinceCommitMs,
      },
    );
    status(
      text + timing,
      ["fallback", "kmsg"].includes(source) ? "warning" : "live",
    );
    message(error || "");
    render(moved);
    if (undone && !next.winner) {
      const who = next.turn === next.me ? "你" : "对方";
      $("subtitle").textContent = who + "已悔棋 · 棋盘剩 " + next.moves.length +
        " 手";
    }
  }
  if (next.winner) disconnect();
}
function disconnect() {
  epoch++;
  abort?.abort();
  if (activeSocket) {
    activeSocket.close();
    activeSocket = null;
  }
  clearTimeout(submitTimer);
  connected = false;
  pending = null;
}
function showMode() {
  for (const button of channels) {
    button.setAttribute("aria-pressed", button.dataset.mode === mode);
  }
  status(descriptions[mode]);
}
function choose(next) {
  if (pending) return;
  mode = next;
  preference("transport", mode);
  showMode();
  const active = state && !state.winner;
  log((active ? "切换至 " : "下局偏好 · ") + descriptions[mode], {
    kind: active ? "switch" : "preference",
  });
  if (active) void connect();
  else if (state?.winner) status("本局已结束，选择将在下一局生效");
}
for (const btn of channels) btn.onclick = () => choose(btn.dataset.mode);

function socket(ticket, serial, start) {
  return new Promise((_, reject) => {
    const url = new URL(apiBase() + "/socket", location.origin);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = activeSocket = new WebSocket(url, ticket);
    const timer = setTimeout(() => ws.close(), 6500);
    let last = Date.now();
    const heartbeat = setInterval(() => {
      if (ws.readyState === 1) {
        if (Date.now() - last > 44000) ws.close();
        else ws.send("ping");
      }
    }, 18000);
    ws.onmessage = (e) => {
      if (serial !== epoch) return;
      last = Date.now();
      if (e.data === "pong") return;
      clearTimeout(timer);
      if (!connected) {
        connected = true;
        status("WebSocket 已连接", "live");
        log("WebSocket 已连接", { kind: "ready", readyMs: elapsed(start) });
        render();
      }
      accept(JSON.parse(e.data));
    };
    ws.onclose = (e) => {
      clearTimeout(timer);
      clearInterval(heartbeat);
      const error = new Error("WebSocket 断开 (" + e.code + ")");
      error.closeCode = e.code;
      reject(error);
    };
  });
}
async function connect(retries = 0) {
  disconnect();
  const serial = epoch;
  if (!state || state.winner) return;
  abort = new AbortController();
  const signal = abort.signal, start = performance.now();
  status("连接中…");
  render();
  try {
    if (mode === "ws") {
      const { ticket } = await api(apiBase() + "/ticket", {}, signal);
      if (serial !== epoch) return;
      await socket(ticket, serial, start);
    } else {
      while (serial === epoch) {
        const first = !connected;
        const path = apiBase() + "?via=" + mode +
          (first ? "" : "&after=" + state.revision +
            (sequence(state) === undefined ? "" : "&seq=" + sequence(state)));
        const data = await api(path, undefined, signal);
        if (serial !== epoch) return;
        if (first) {
          connected = true;
          status(descriptions[mode] + " · 就绪", "live");
          log(descriptions[mode] + " · 就绪", {
            kind: "ready",
            readyMs: elapsed(start),
            poll: data.poll,
          });
          render();
        }
        retries = 0;
        accept(data);
      }
    }
  } catch (e) {
    if (serial !== epoch) return;
    connected = false;
    render();
    if ([401, 403, 404, 410].includes(e.status)) return failure(e);
    logFailure("同步中断", e);
    if (
      navigator.onLine && mode !== "http" && (retries >= 1 || e.status === 503)
    ) {
      message(
        mode === "ws"
          ? "长连接不可用，已切至 HTTP"
          : e.message + "，已切至 HTTP",
      );
      const from = mode;
      mode = "http";
      showMode();
      log("回退至 HTTP 长轮询", { kind: "fallback", from });
      return connect();
    }
    status("连接中断，正在重连…", "warning");
    setTimeout(() => {
      if (serial === epoch) void connect(retries + 1);
    }, Math.min(5000, 700 * (retries + 1)));
  }
}
async function submit(type, point, assisted = false) {
  if (!state || !connected || pending || state.winner) return;
  if (type === "move" && state.turn !== state.me) return;
  const command = { type, point, revision: state.revision, ...(assisted && { assisted: true }) };
  if (state.ai && zone && type === "move") {
    command.aiWaitMs = Number($("aiWait").value);
    command.autoTactics = autoTactics.checked;
    const selection = models.selection();
    if (!selection) {
      return message("请在设置中确认策略组或模型，或选择跟随系统");
    }
    Object.assign(command, selection);
  }
  const serial = epoch;
  pending = {
    revision: state.revision,
    action: type,
    t: performance.now(),
    at: new Date().toISOString(),
  };
  render();
  submitTimer = setTimeout(() => {
    if (serial === epoch) {
      log("提交超时，重新读取棋局", {
        kind: "timeout",
        durationMs: elapsed(pending.t),
      });
      void connect();
    }
  }, 7500);
  try {
    if (mode === "ws") activeSocket.send(JSON.stringify(command));
    else {
      const data = await api(apiBase() + "/play", command);
      if (serial === epoch) accept(data);
    }
  } catch (e) {
    if (serial !== epoch) return;
    message(e.message);
    logFailure("提交失败", e, pending && elapsed(pending.t));
    void connect();
  }
}

function enterRoom(result) {
  pathId = result.state.id;
  history.replaceState(null, "", "/room/" + pathId);
  joining = false;
  accept(result);
  if (!state.winner) void connect();
}

function leaveRoom(next) {
  disconnect();
  if (state) closeLog();
  resetTurns();
  away.reset();
  coach.reset();
  agent.reset(next);
  state = lastAI = pathId = undefined;
  joining = false;
  $("undo").hidden = $("endGame").hidden = true;
  $("invite").value = $("did").value = $("challengerDid").value = "";
  $("agentMode").value = "self";
  $("sendLimit").value = "30";
  $("challengeInfo").textContent = "";
  $("audience").value = "directed";
  $("did").hidden = false;
  restoreLimit();
  showMode();
  message("");
}

async function navigate({ id, rematch, invite } = {}) {
  const frame = document.querySelector(".frame");
  if (frame.inert) return;
  frame.inert = true;
  try {
    const result = await api(id ? "/api/rooms/" + id : "/api/rooms", rematch);
    leaveRoom(result.source === "create" ? result.state : undefined);
    if (result.state) {
      enterRoom(result);
    } else {
      history.replaceState(null, "", "/");
      drawBoard();
      selectOpponent(false);
      showGames(result);
      if (invite && result.canCreate && result.rooms.length) render();
    }
  } catch (error) {
    message(error.message);
    logFailure("切换对局失败", error);
  } finally {
    frame.inert = false;
  }
}

function follow(event, id) {
  if (
    event.button || event.metaKey || event.ctrlKey || event.shiftKey ||
    event.altKey
  ) return;
  event.preventDefault();
  return navigate({ id });
}
$("back").onclick = (event) => follow(event);

function failure(error) {
  disconnect();
  message(error.message);
  logFailure("无法进入棋局", error);
  status("未连接", "warning");
  $("target").hidden = true;
  $("aiPlayers").hidden = $("opponents").hidden = true;
  $("aiInfo").hidden = $("challengeInfo").hidden = true;
  $("agentSetup").hidden = true;
  $("back").hidden = !pathId;
  if (!pathId && away.requested()) {
    heading("受邀应战", error.status === 401 ? "请用自己 Zone 的安装账号登录，返回后核对原棋谱" : "应战未连接，原棋局仍保留");
  } else heading(
    "暂时无法进入",
    zone ? "受邀者请重新打开原邀请链接" : "请检查账号或邀请链接",
  );
  if (error.status === 401 && zone) button("login", "登录 BuckyOS", "arrow");
  else button("reload", "重新加载", "restart");
}
function confirmAction(type, room) {
  const dialog = $("confirmAction");
  const undo = type === "undo";
  const responding = room.away || room.agent?.away;
  const verb = responding ? "停止应战" : undo ? "悔棋" : room.waiting ? "撤销邀请" : "结束对局";
  const impact = undo
    ? (room.undo.count === 2
      ? "撤回你的上一手和对方的回应"
      : "撤回你的上一手") +
      "，回到你落子前。使用后还剩 " + (room.undo[room.me] - 1) + " 次。"
    : room.waiting
    ? "撤销后邀请链接立即失效，棋局将从列表移除。"
    : responding
    ? "仅停止本区的 Agent，原棋盘仍可手动继续。"
    : "双方将立即停局，本局从列表移除，不计胜负。";
  const cost = room.challenge && undo
    ? "已使用的发送次数不会退回。"
    : (room.ai || room.agent) && zone
    ? "已发出的 AI 请求仍可能计费。"
    : "";
  $("confirmHeading").textContent = "确认" + verb + "？";
  $("confirmHint").textContent = "棋局 " + room.id.slice(0, 6) + " · " +
    impact + cost;
  $("confirmCommand").textContent = "确认" +
    (responding ? "停止" : undo ? "悔棋" : room.waiting ? "撤销" : "结束");
  dialog.returnValue = "";
  dialog.onclose = async () => {
    if (dialog.returnValue !== "confirm") return;
    if (state) {
      if (room.revision !== state.revision || !connected) {
        return message("棋局状态已变化，请重新确认");
      }
      return submit(type);
    }
    $("games").inert = true;
    $("action").disabled = true;
    message("");
    try {
      await api("/api/rooms/" + room.id + "/play", {
        type,
        revision: room.revision,
      });
    } catch (error) {
      message(error.message);
    } finally {
      try {
        showGames(await api("/api/rooms"));
      } catch (error) {
        failure(error);
      }
      $("games").inert = false;
    }
  };
  dialog.showModal();
}
$("endGame").onclick = () => confirmAction("end", state);
$("undo").onclick = () => confirmAction("undo", state);
$("giveUp").onclose = () => {
  if ($("giveUp").returnValue === "resign") void submit("resign");
};
$("invite").onclick = () => $("invite").select();
$("action").onclick = async () => {
  message("");
  if (action === "login") {
    away.login();
    const login = new URL("https://sys." + zone + "/login");
    login.searchParams.set("redirect_url", location.href);
    location.assign(login);
    return;
  }
  if (action === "reload") return location.reload();
  if (action === "home") return navigate({ invite: true });
  if (action === "rematch") {
    const rematch = state.agent
      ? {
        opponent: "agent",
        agentId: state.agent.opponent.id,
        waitMs: state.agent.waitMs,
        skill: !!state.agent.skill,
      }
      : { opponent: state.xllm ? "xllm" : "ai" };
    return navigate({ rematch: { ...rematch, undoLimit: state.undo.limit } });
  }
  if (action === "new") return render();
  if (action === "resign") {
    $("giveUp").returnValue = "";
    $("giveUp").showModal();
    return;
  }
  if (action === "copy") {
    const id = state.id;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText($("invite").value);
      } else {
        $("invite").select();
        if (!document.execCommand("copy")) throw new Error();
      }
      if (id !== state?.id || action !== "copy") return;
      button("copy", "链接已复制", "check");
      setTimeout(() => {
        if (state?.id === id && action === "copy") {
          button("copy", "复制邀请链接", "link");
        }
      }, 2000);
    } catch {
      $("invite").select();
      if (id === state?.id && action === "copy") {
        message("请手动复制选中的邀请链接");
      }
    }
    return;
  }
  if (action !== "create" && action !== "join") return;
  const responding = away.setup();
  if (responding && !away.available()) return message("请先连接原棋盘。");
  const challenge = !responding && versusAgent && $("agentMode").value === "challenge";
  const directed = !versusAI && !versusAgent && zone &&
    $("audience").value === "directed";
  const did = challenge ? $("challengerDid").value.trim() : directed ? $("did").value.trim() : "";
  if (challenge && !did) {
    $("challengerDid").focus();
    return message("挑战局需要指定好友 DID");
  }
  if (directed && !did) {
    $("did").focus();
    return message("请填写好友 DID，或选择持链接登录");
  }
  $("action").disabled = $("back").inert = true;
  $("friend").disabled = $("computer").disabled = $("myAgent").disabled = true;
  $("aiPlayers").inert = $("agentSetup").inert = true;
  try {
    const result = joining
      ? await api("/api/rooms/" + pathId + "/join", { secret })
      : await api(
        "/api/rooms",
        {
          ...(versusAgent
            ? agent.options()
            : versusAI
            ? { opponent: pine ? "xllm" : "ai" }
            : { did }),
          ...(challenge && { opponent: "challenge", did, sendLimit: Number($("sendLimit").value) }),
          undoLimit: Number($("undoLimit").value),
          ...(responding && away.options()),
        },
      );
    if (responding) away.approve(result.state.id);
    enterRoom(result);
    if (responding && result.source === "resume") {
      message("已恢复应战，沿用原棋手、规则和剩余授权。");
    }
    if (challenge && result.source === "resume") {
      message("已回到原挑战局，沿用原有规则和授权。");
    }
  } catch (e) {
    if (e.status === 401 || joining) failure(e);
    else {
      message(e.message);
      $("action").disabled = false;
      logFailure(
        versusAgent
          ? "创建 Agent 对战失败"
          : versusAI
          ? "创建人机对战失败"
          : "创建邀请失败",
        e,
      );
    }
  } finally {
    $("back").inert = false;
    $("friend").disabled =
      $("computer").disabled =
      $("myAgent").disabled =
        false;
    $("aiPlayers").inert = $("agentSetup").inert = false;
  }
};

addEventListener("online", () => {
  if (state && !state.winner) void connect();
});
addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  if (!state && !pathId && away.requested()) return location.reload();
  if (!state && !pathId) return navigate();
  if (state && !state.winner) void connect();
});
addEventListener("pagehide", disconnect);
showMode();
try {
  const config = await fetch("/api/config").then((r) => r.json());
  zone = config.zone;
  if (config.coach && zone) coach.enable(zone);
  appVersion = config.version;
  if (appVersion) {
    $("appVersion").textContent = "v" + appVersion;
    $("appVersion").hidden = false;
  }
  if (!zone) {
    const key = "gomoku.player";
    player = sessionStorage.getItem(key) ??
      Array.from(
        crypto.getRandomValues(new Uint8Array(24)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
    sessionStorage.setItem(key, player);
  }
  $("platform").textContent = zone ? "BuckyOS" : "本地试弈";
  $("environment").textContent = zone
    ? "BuckyOS 应用 · " + zone
    : "本地试弈 · 邀请不经过 BuckyOS 账号系统";
  $("helpMode").textContent = zone
    ? "通过 BuckyOS 资源分享邀请好友。指定 DID 时，仅受邀身份可以接受邀请。"
    : "本地试弈使用当前标签页的临时身份。请在另一浏览器窗口或设备上接受邀请，刷新页面可继续对局。";
  $("environment").textContent += " · v" + appVersion;
  log(zone ? "BuckyOS 应用" : "本地试弈", { kind: "page", appVersion });
  if (pathId && !zone && secret) {
    joining = true;
    render();
  } else if (pathId) {
    const result = await api("/api/rooms/" + pathId);
    if (result.state.agent?.away) away.init({ id: pathId });
    accept(result);
    if (!state.winner) void connect();
  } else {
    const result = await api("/api/rooms");
    away.init({ canCreate: !!zone && result.canCreate });
    if (away.setup()) await selectOpponent(false, true);
    else showGames(result);
  }
} catch (e) {
  failure(e);
}
