import { aiLabel, preference } from "./diagnostics.js";

const $ = (id) => document.getElementById(id);
const levels = {
  native: "模型默认",
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
  thinking: "开启",
};

function parts(model) {
  const match = /^(.+):reasoning-([a-z]+)$/.exec(model);
  if (match && Object.hasOwn(levels, match[2])) {
    return { name: match[1], level: match[2] };
  }
  return { name: model, level: "native" };
}

function choices(models) {
  const groups = new Map();
  for (const item of models) {
    const { name, level } = parts(item.model);
    const key = name + "@" + item.providerTag;
    const group = groups.get(key) ??
      { name, tag: item.providerTag, profile: item.profile, variants: [] };
    group.variants.push({ id: item.id, level });
    groups.set(key, group);
  }
  const order = Object.keys(levels);
  for (const group of groups.values()) {
    group.variants.sort((a, b) =>
      order.indexOf(a.level) - order.indexOf(b.level)
    );
  }
  return [...groups.values()].sort((a, b) =>
    a.name.localeCompare(b.name, "zh-CN", { numeric: true })
  );
}

export function setupModels(api, current) {
  const model = $("aiModel"), effort = $("aiEffort"), hint = $("modelHint");
  let selected = preference("aiModel") || "";
  let groups = [], loading = false, loaded = false;
  function configure() {
    model.replaceChildren(new Option("跟随系统 · llm.chat", ""));
    for (const [index, group] of groups.entries()) {
      const duplicate = groups.some((other) =>
        other !== group &&
        other.name === group.name && other.profile === group.profile
      );
      const label = [group.name, group.profile, duplicate && "#" + group.tag]
        .filter(Boolean);
      model.add(new Option(label.join(" · "), String(index)));
      if (group.variants.some((v) => v.id === selected)) {
        model.value = String(index);
      }
    }
    if (selected && !model.value) {
      const missing = new Option("上次选择暂不可用", "missing", false, true);
      missing.disabled = true;
      model.add(missing);
    }
    const group = groups[model.value];
    effort.replaceChildren();
    if (group) {
      for (const { id, level } of group.variants) {
        effort.add(new Option(levels[level], id, false, id === selected));
      }
    } else {
      effort.add(new Option(selected ? "暂无可用级别" : "跟随系统", ""));
    }
    effort.disabled = effort.options.length < 2;
    hint.textContent = group
      ? "服务 #" + group.tag + " · " +
        (group.variants.length > 1 ? "可切换推理级别" : "仅提供当前级别")
      : selected
      ? "请重新选择模型，或改为跟随系统。"
      : groups.length
      ? "由系统路由选点。可手动选择支持 JSON Schema 的模型。"
      : "没有可手选的结构化输出模型，仍可使用系统路由。";
  }
  function choose(id) {
    selected = id;
    preference("aiModel", selected);
    configure();
  }
  model.onchange = () => {
    const variants = groups[model.value]?.variants ?? [];
    const initial = variants.find((v) => v.level === "native") ??
      variants.find((v) => v.level === "medium") ?? variants[0];
    choose(initial?.id ?? "");
  };
  effort.onchange = () => choose(effort.value);
  async function load() {
    if (loading) return;
    loading = true;
    $("refreshModels").disabled = true;
    hint.textContent = "正在读取可用模型…";
    try {
      groups = choices((await api("/api/rooms/models")).models);
      loaded = true;
      configure();
    } catch {
      groups = [];
      loaded = false;
      configure();
      hint.textContent = "无法读取模型列表，请刷新或选择跟随系统。";
    } finally {
      loading = false;
      $("refreshModels").disabled = false;
    }
  }
  $("diagnostic").addEventListener("click", () => {
    if (!$("waitSetting").hidden && !loaded) void load();
  });
  $("refreshModels").onclick = load;
  const report = $("modelReport");
  let serial = 0;
  async function compare(single) {
    const room = single && current()?.ai ? current().id : "";
    const request = ++serial;
    $("currentGame").disabled = !current()?.ai;
    $("currentGame").setAttribute("aria-pressed", !!room);
    $("allGames").setAttribute("aria-pressed", !room);
    $("statsStatus").textContent = "正在读取对局记录…";
    $("modelRows").replaceChildren();
    if (!report.open) report.showModal();
    report.scrollTop = 0;
    try {
      const { stats } = await api(
        "/api/rooms/stats" + (room ? "?room=" + room : ""),
      );
      if (request !== serial) return;
      $("statsStatus").textContent = stats.calls
        ? `${stats.games} 局 · ${stats.calls} 次模型调用 · ${stats.tactics} 手规则落子`
        : "暂无模型调用记录。落子后可在这里查看耗时和用量。";
      for (const row of stats.rows) renderRow(row);
    } catch {
      if (request === serial) {
        $("statsStatus").textContent = "暂时无法读取统计，请刷新重试。";
      }
    }
  }
  $("compareModels").onclick = $("currentGame").onclick = () => compare(true);
  $("allGames").onclick = () => compare(false);
  $("refreshStats").onclick = () =>
    compare($("currentGame").getAttribute("aria-pressed") === "true");
  return {
    restore() {
      if (selected && !loaded) void load();
    },
    selected: () => selected,
    blocked: () =>
      selected && (loading || !loaded || model.value === "missing"),
  };
}

const tokens = (value) => value == null ? "—" : value.toLocaleString("zh-CN");
const seconds = (value) =>
  value == null ? "—" : (value / 1000).toFixed(2) + " 秒";
function renderRow(row) {
  const node = (tag, text) => {
    const child = document.createElement(tag);
    if (text !== undefined) child.textContent = text;
    return child;
  };
  const card = node("article"), head = node("div"), numbers = node("dl");
  const { name, level } = parts(row.model ?? row.requested ?? "跟随系统");
  if (!row.model) card.classList.add("unconfirmed");
  head.append(
    node("strong", row.model ? name : "请求 · " + name),
    node("span", row.model || row.requested ? levels[level] : "系统路由"),
  );
  const tag = row.providerTag ? " · #" + row.providerTag : "";
  const meta = row.model ? row.games + " 局" : "未确认实际模型";
  const total = row.wins + row.losses + row.draws;
  const record = total
    ? ` · 白棋 ${row.wins} 胜 ${row.losses} 负 ${row.draws} 和`
    : "";
  card.append(head, node("small", meta + tag + record));
  const reasons = Object.entries(row.failures).map(([reason, count]) =>
    aiLabel({ source: "fallback", reason }).split("，")[0] + " " + count + " 次"
  );
  if (reasons.length) card.append(node("small", reasons.join(" · ")));
  for (
    const [label, value] of [
      ["采用 / 调用", row.adopted + " / " + row.calls],
      ["平均响应", seconds(row.meanMs)],
      [
        "平均 Token",
        row.usage ? tokens(Math.round(row.tokens / row.usage)) : "—",
      ],
      ["总 Token", tokens(row.tokens)],
    ]
  ) {
    const item = node("div");
    item.append(node("dt", label), node("dd", value));
    numbers.append(item);
  }
  const details = node("details");
  details.append(
    node(
      "summary",
      `超时 ${row.timeouts} 次 · 迟到 ${row.late} 次 · 用量上报 ${row.usage}/${row.calls}`,
    ),
    node(
      "p",
      `响应样本 ${row.responses} 次 · 中位 ${seconds(row.medianMs)} · 最慢 ${
        seconds(row.maxMs)
      }`,
    ),
    node(
      "p",
      `输入 ${tokens(row.input)} · 输出 ${tokens(row.output)} · 其中推理 ${
        tokens(row.reasoning)
      }`,
    ),
  );
  card.append(numbers, details);
  $("modelRows").append(card);
}
