import { aiLabel, changedRoute, mergeLate } from "./diagnostics.js";
import { groupLabel } from "./models.js";

const $ = (id) => document.getElementById(id);
export const coord = (p) =>
  String.fromCharCode(65 + p % 15) + (1 + Math.floor(p / 15));
const panel = $("analysis");
let state,
  anchor,
  ticking,
  fetchReport,
  entries = [],
  selected,
  poll,
  request,
  expires;
let totals = [], last = [];
const pad = (n) => String(n).padStart(2, "0");
function time(ms) {
  if (!Number.isFinite(ms)) return "—";
  const t = Math.floor(ms / 100);
  return (t >= 36000 ? Math.floor(t / 36000) + ":" : "") +
    pad(Math.floor(t / 600) % 60) + ":" + pad(Math.floor(t / 10) % 60) + "." +
    t % 10;
}
function tick() {
  const elapsed = state.clock.activeMs === null
    ? null
    : state.clock.activeMs + performance.now() - anchor;
  for (const [index, side] of ["black", "white"].entries()) {
    const el = $(side + "Clock"), active = state.turn === side;
    el.classList.toggle("current", active);
    el.querySelector("span").textContent = active ? "本手" : "上手";
    el.querySelector("strong").textContent = time(
      active ? elapsed : last[index],
    );
    el.querySelector("small").textContent = "累计 " +
      time(
        totals[index] === null ? null : totals[index] + (active ? elapsed : 0),
      );
  }
  if (!panel.hidden && entries.at(-1)?.pending && !selected) {
    $("analysisPoint").textContent = time(elapsed);
  }
  if (Date.now() >= state.expires) clearInterval(ticking);
}
function renderTimes() {
  const body = $("moveTimes");
  body.replaceChildren();
  $("noMoves").hidden = !!state.moves.length;
  for (let i = state.moves.length - 1; i >= 0; i--) {
    const tr = body.insertRow();
    for (
      const part of [
        i + 1,
        i % 2 ? "白棋" : "黑棋",
        coord(state.moves[i]),
        time(state.clock.times[i]),
      ]
    ) {
      tr.insertCell().textContent = part;
    }
  }
}
$("history").onclick = () => {
  renderTimes();
  $("timeHistory").showModal();
};

export function resetTurns() {
  clearInterval(ticking);
  clearTimeout(poll);
  state = selected = undefined;
  fetchReport = request = undefined;
  entries = [];
  panel.hidden = $("analysisBody").hidden = true;
  $("showAI").setAttribute("aria-expanded", false);
  document.querySelector(".frame").classList.remove("expanded");
  $("clocks").hidden = $("inspectActions").hidden = true;
  $("moveTimes").replaceChildren();
}

export function syncTurns(next, load) {
  const fresh = state?.revision !== next.revision;
  state = next;
  fetchReport = load;
  anchor = performance.now();
  totals = [0, 0];
  last = [null, null];
  state.clock.times.forEach((t, i) => {
    const k = i % 2;
    last[k] = t;
    totals[k] = totals[k] === null || t === null ? null : totals[k] + t;
  });
  $("clocks").hidden = $("inspectActions").hidden = state.waiting;
  $("showAI").hidden = !state.ai;
  clearInterval(ticking);
  if (state.turn) ticking = setInterval(tick, 100);
  tick();
  if (fresh && $("timeHistory").open) renderTimes();
  if (fresh && state.ai) {
    selected = undefined;
    entries = [];
    if (!panel.hidden || $("telemetry").open) {
      expires = Date.now() + 90000;
      if (!panel.hidden) {
        $("analysisBody").hidden = true;
        $("analysisStatus").textContent = "读取本手记录…";
      }
      void refreshAnalysis();
    }
  }
}

function explain(ply) {
  const p = state.moves[ply - 1];
  const stones = new Map(
    state.moves.slice(0, ply - 1).map((m, i) => [m, i % 2]),
  );
  const x = p % 15, y = Math.floor(p / 15);
  let strongest = 0, detail = "";
  for (
    const [dx, dy, axis] of [[1, 0, "横向"], [0, 1, "纵向"], [
      1,
      1,
      "左上至右下",
    ], [1, -1, "左下至右上"]]
  ) {
    for (const color of [1, 0]) {
      let n = 1;
      for (const sign of [-1, 1]) {
        let a = x + dx * sign, b = y + dy * sign;
        while (
          a >= 0 && a < 15 && b >= 0 && b < 15 &&
          stones.get(b * 15 + a) === color
        ) {
          n++;
          a += dx * sign;
          b += dy * sign;
        }
      }
      const score = 2 * n + color;
      if (score > strongest) {
        strongest = score;
        detail = color
          ? axis + "连成 " + n + " 枚白子。"
          : "守住" + axis + "的空位，阻止黑棋连成 " + n + " 子。";
      }
    }
  }
  if (strongest < 4) return "此处暂未与相邻棋子连成一线。";
  if (strongest === 4) return "贴近黑棋，限制相邻方向的延伸。";
  return detail;
}

function renderReport() {
  const entry = entries.find((e) => e.ply === selected) ?? entries.at(-1);
  const index = entries.indexOf(entry);
  $("prevAI").disabled = index <= 0;
  $("nextAI").disabled = index === entries.length - 1;
  $("latestAI").textContent = entry ? "第 " + entry.ply + " 手 · 白棋" : "白棋";
  $("analysisBody").hidden = !entry;
  $("analysisStatus").textContent = entry
    ? ""
    : state.moves.length
    ? "这局还没有可用的白棋记录。"
    : "落下第一枚黑棋后，在这里查看白棋的候选点、模型选择和用量。";
  if (!entry) return;
  const { ai, choices, ply, late, pending } = entry;
  const outcome = late?.ai ?? ai;
  const placed = state.moves[ply - 1];
  const called = pending || Number.isFinite(ai?.callMs);
  const steps = $("steps");
  steps.replaceChildren();
  function step(label, detail, waiting = false) {
    const li = document.createElement("li");
    const title = document.createElement("b");
    title.textContent = label;
    const value = document.createElement("span");
    value.textContent = detail;
    li.append(title, value);
    if (waiting) li.className = "waiting";
    steps.append(li);
  }
  step("规则筛选", "检查攻防，保留 " + choices.length + " 个候选点");
  if (ai?.source === "tactic") {
    step("本地战术", aiLabel(ai) + " · 未调用模型");
  }
  if (called) {
    const requested = entry.requested ?? ai?.requested;
    const route = pending ? entry : ai;
    if (route?.groupTag) {
      step(
        "请求策略组 · " + groupLabel(route.groupTag),
        "预检 · " + route.planned + (Number.isFinite(route.routeMs)
          ? " · " + route.routeMs + " ms"
          : "") +
          (changedRoute(route, outcome) ? " · 实际路由与预检不同" : ""),
      );
    }
    step(
      requested ? "指定模型 · " + requested : "AICC · llm.chat",
      outcome?.model
        ? "实际 · " + outcome.model
        : pending
        ? "正在等待模型返回"
        : "未收到模型名称",
      pending,
    );
  }
  $("analysisIntent").textContent = pending
    ? "等待作答"
    : ai.intent ?? aiLabel(ai).split(" · ")[0];
  $("commentary").textContent = pending
    ? "系统正在从下方候选点中选择白棋落点。"
    : "棋盘解读 · " + explain(ply);
  if (pending) tick();
  else {
    $("analysisPoint").textContent = coord(placed);
    if (ai.source === "aicc") {
      step(
        "模型返回",
        coord(placed) + (ai.intent ? " · " + ai.intent : "") + " · " +
          ai.callMs + " ms",
      );
    }
    if (ai.source === "fallback") {
      step(
        "本地接管",
        aiLabel(ai).replace("，本地接管", "") + " · " + ai.reason,
      );
    }
    step(
      "校验落子",
      coord(placed) + " · 本手 " + time(state.clock.times[ply - 1]),
    );
    if (late) {
      step(
        "迟到回复 · 未采用",
        (late.ai.source === "aicc"
          ? coord(late.point) + (late.ai.intent ? " · " + late.ai.intent : "")
          : late.ai.reason) + " · " + late.ai.callMs + " ms",
      );
    }
  }
  $("choices").replaceChildren();
  for (const point of choices) {
    const chip = document.createElement("span");
    chip.textContent = coord(point);
    if (point === placed) chip.className = "chosen";
    $("choices").append(chip);
  }
  $("modelUsage").hidden = !called;
  $("usageNumbers").replaceChildren();
  for (
    const [label, value] of [["输入", outcome?.inputTokens], [
      "输出",
      outcome?.outputTokens,
    ], ["合计", outcome?.totalTokens]]
  ) {
    const el = document.createElement("div");
    const n = document.createElement("strong");
    n.textContent = value ?? "—";
    el.append(label, n);
    $("usageNumbers").append(el);
  }
  $("usageNote").textContent = outcome?.reasoningTokens !== undefined
    ? "输出中含 " + outcome.reasoningTokens + " 个推理 Token。"
    : ai?.reason === "timeout" && !late
    ? "等待已结束，模型仍可能产生用量。"
    : "未上报的数值显示为横线。";
}

export function refreshAnalysis() {
  if (!state?.ai) return;
  if (request?.revision === state.revision) return request.promise;
  clearTimeout(poll);
  const revision = state.revision;
  const promise = fetchReport().then(({ analysis }) => {
    if (
      request?.promise !== promise || analysis.revision !== revision ||
      revision !== state?.revision
    ) {
      return;
    }
    entries = analysis.turns;
    mergeLate(entries);
    if (analysis.current) {
      entries.push({
        ply: state.moves.length + 1,
        pending: true,
        requested: analysis.current.requested,
        groupTag: analysis.current.groupTag,
        routeMs: analysis.current.routeMs,
        planned: analysis.current.planned,
        choices: analysis.current.choices,
      });
    }
    if (!panel.hidden) renderReport();
    if (
      (!panel.hidden || $("telemetry").open) && Date.now() < expires &&
      entries.some((e) => e.ai?.reason === "timeout" && !e.late)
    ) {
      poll = setTimeout(() => {
        if (!panel.hidden || $("telemetry").open) void refreshAnalysis();
      }, 4000);
    }
  }).catch(() => {
    if (request?.promise !== promise || revision !== state?.revision) return;
    $("analysisStatus").textContent = "暂时无法读取详情，请收起后重试。";
  }).finally(() => {
    if (request?.promise === promise) request = undefined;
  });
  request = { revision, promise };
  return promise;
}
function toggle(open) {
  panel.hidden = !open;
  $("showAI").setAttribute("aria-expanded", open);
  document.querySelector(".frame").classList.toggle("expanded", open);
  if (open) {
    expires = Date.now() + 90000;
    selected = undefined;
    $("analysisStatus").textContent = "读取本局记录…";
    $("analysisBody").hidden = true;
    $("hideAI").focus({ preventScroll: true });
    void refreshAnalysis();
  } else {
    clearTimeout(poll);
    $("showAI").focus({ preventScroll: true });
  }
}
$("showAI").onclick = () => toggle(panel.hidden);
$("hideAI").onclick = () => toggle(false);
$("prevAI").onclick = () => {
  selected = entries[
    entries.findIndex((e) => e.ply === (selected ?? entries.at(-1).ply)) - 1
  ]?.ply;
  renderReport();
};
$("nextAI").onclick = () => {
  const next = entries[entries.findIndex((e) => e.ply === selected) + 1];
  selected = next === entries.at(-1) ? undefined : next?.ply;
  renderReport();
};
$("latestAI").onclick = () => {
  selected = undefined;
  renderReport();
};
$("diagnostic").addEventListener("click", () => {
  expires = Date.now() + 90000;
  void refreshAnalysis();
});
document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" && !panel.hidden &&
    !document.querySelector("dialog[open]")
  ) toggle(false);
});
