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
function inspect(item, button) {
  selected?.removeAttribute("aria-current");
  selected = button;
  button.setAttribute("aria-current", "true");
  const { trace, poll } = item;
  const by = trace.side === "black" ? "黑" : "白";
  const via = trace.transport === "ws" ? "WebSocket" : "HTTP";
  $("turnTrace").textContent = "v" + trace.revision + " · " + by + "方" +
    (trace.action === "resign" ? "认输" : "落子") + " · " + via + " 提交";
  $("ackMs").textContent = duration(item.ackMs);
  $("authMs").textContent = duration(trace.authMs);
  $("commitMs").textContent = duration(trace.commitMs);
  $("notifyMs").textContent = duration(item.notifyMs);
  const notes = ["服务端提交共 " + trace.serverMs + " ms"];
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
  if (key && timer === undefined) timer = setTimeout(save, 0);
}

$("diagnostic").onclick = () => $("telemetry").showModal();
$("clearLog").onclick = () => {
  if (!confirm("清空此浏览器中的本局通信记录？棋局会保留。")) return;
  events.length = 0;
  selected = undefined;
  $("events").replaceChildren();
  $("timings").hidden = true;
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
