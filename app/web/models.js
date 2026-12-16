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
    group.variants.push({ id: item.id, level, tools: item.tools });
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

const groupLabels = new Map();
export function groupLabel(tag) {
  const name = groupLabels.get(tag);
  return (name ? name + " · " : "") + "#" + tag;
}

function roomChoice(room, fallback, replace = false) {
  let games;
  try {
    games = JSON.parse(preference("aiRoomChoices") || "[]").filter((item) =>
      item?.expires > Date.now() && typeof item.value === "string"
    );
  } catch {
    games = [];
  }
  const saved = games.find((item) => item.id === room.id);
  const value = replace || !saved ? fallback : saved.value;
  preference(
    "aiRoomChoices",
    JSON.stringify([
      { id: room.id, expires: room.expires, value },
      ...games.filter((item) => item.id !== room.id).slice(0, 63),
    ]),
  );
  return value;
}

export function setupModels(api, current) {
  const buttons = [...$("aiMode").children];
  const group = $("aiGroup"),
    model = $("aiModel"),
    effort = $("aiEffort"),
    hint = $("modelHint");
  let mode, selected;
  function decode(value) {
    mode = value.startsWith("group:") ? "group" : value ? "manual" : "system";
    selected = mode === "group"
      ? value.slice(6)
      : value === "manual:"
      ? ""
      : value;
  }
  function encode() {
    return mode === "group"
      ? "group:" + selected
      : mode === "manual"
      ? selected || "manual:"
      : "";
  }
  decode(preference("aiModel") || "");
  let families = [],
    routes = [],
    loading = false,
    loaded = false,
    failed = false,
    requestId = 0;
  function populate(select, items, label) {
    select.replaceChildren();
    const chosen = items.findIndex((item) => item.active);
    const missing = selected && chosen < 0;
    const placeholder = loading
      ? "正在读取…"
      : missing
      ? "上次选择暂不可用"
      : "请选择" + label;
    select.add(
      new Option(placeholder, missing ? "missing" : "", false, chosen < 0),
    );
    select.options[0].disabled = true;
    items.forEach((item, index) =>
      select.add(new Option(item.label, String(index), false, index === chosen))
    );
    select.disabled = loading || !items.length;
  }
  function configure() {
    for (const button of buttons) {
      button.setAttribute("aria-pressed", button.dataset.route === mode);
    }
    for (const field of [group, model, effort]) {
      field.hidden =
        field.labels[0].hidden =
          mode !== (field === group ? "group" : "manual");
    }
    $("modelSelect").hidden = mode === "system";
    $("refreshModels").disabled = loading;
    effort.replaceChildren();
    effort.disabled = true;
    if (mode === "system") {
      hint.textContent =
        "使用 AI 中心为五子棋设置的「对话」路由，未分配时沿用个人默认。";
      return;
    }
    const usingGroup = mode === "group";
    const label = usingGroup ? "策略组" : "模型";
    if (usingGroup) {
      populate(
        group,
        routes.map((r) => ({
          label: r.name + " · #" + r.id.slice(0, 8),
          active: r.id === selected,
        })),
        label,
      );
    } else {
      populate(
        model,
        families.map((family) => {
          const duplicate = families.some((other) =>
            other !== family && other.name === family.name &&
            other.profile === family.profile
          );
          return {
            label: [family.name, family.profile, duplicate && "#" + family.tag]
              .filter(Boolean).join(" · "),
            active: family.variants.some((v) => v.id === selected),
          };
        }),
        label,
      );
    }
    if (loading) hint.textContent = "正在读取" + label + "…";
    else if (failed) {
      hint.textContent = "无法读取" + label + "列表，请刷新或选择跟随系统。";
    } else if (usingGroup) {
      const item = routes[group.value];
      if (item?.model) {
        const { name, level } = parts(item.model);
        hint.textContent = "对话 · " + name + " · " + levels[level] +
          "。本局按组请求，系统绑定保持不变。";
      } else if (item) {
        hint.textContent = "这组未指定「对话」模型，将沿用应用或个人设置。";
      } else if (!routes.length) {
        hint.textContent =
          "暂无可选策略组。请在 AI 中心 → 路由管理中建组，设置「对话」模型后刷新。";
      } else {
        hint.textContent = selected
          ? "策略组已变更或删除，请重新选择。"
          : "选择 AI 中心已有的策略组，模型和推理级别由组内设置决定。";
      }
    } else {
      const family = families[model.value];
      if (family) {
        for (const { id, level } of family.variants) {
          effort.add(new Option(levels[level], id, false, id === selected));
        }
        effort.disabled = effort.options.length < 2;
        hint.textContent = "服务 #" + family.tag + " · " +
          (family.variants.length > 1 ? "可切换推理级别" : "仅提供当前级别");
        const tools = family.variants.find((v) => v.id === selected)?.tools;
        if (tools === false) hint.textContent += "。该档位不支持松间棋手的工具调用。";
        if (tools === undefined && current()?.xllm) hint.textContent += "。平台未标明工具能力。";
      } else {
        hint.textContent = selected
          ? "请重新选择模型，或改为跟随系统。"
          : families.length
          ? "高级选项，直接请求指定模型和推理级别。"
          : "没有可手选的结构化输出模型，仍可使用系统路由。";
      }
    }
  }
  function choose(id) {
    selected = id;
    const value = encode();
    preference("aiModel", value);
    if (current()?.ai) roomChoice(current(), value, true);
    configure();
  }
  group.onchange = () => choose(routes[group.value].id);
  model.onchange = () => {
    const variants = families[model.value]?.variants ?? [];
    const initial = variants.find((v) => v.level === "native") ??
      variants.find((v) => v.level === "medium") ?? variants[0];
    choose(initial?.id ?? "");
  };
  effort.onchange = () => choose(effort.value);
  async function load() {
    const serial = ++requestId;
    routes = [];
    families = [];
    loaded = failed = false;
    loading = mode !== "system";
    configure();
    if (!loading) return;
    try {
      const result = await api(
        mode === "group" ? "/api/rooms/groups" : "/api/rooms/models",
      );
      if (serial !== requestId) return;
      if (mode === "group") {
        routes = result.groups;
        groupLabels.clear();
        for (const route of routes) {
          groupLabels.set(route.id.slice(0, 8), route.name);
        }
      } else families = choices(result.models);
      loaded = true;
    } catch {
      if (serial === requestId) failed = true;
    } finally {
      if (serial === requestId) {
        loading = false;
        configure();
      }
    }
  }
  for (const button of buttons) {
    button.onclick = () => {
      if (mode === button.dataset.route) return;
      mode = button.dataset.route;
      choose("");
      void load();
    };
  }
  configure();
  $("diagnostic").addEventListener("click", () => {
    if (!$("waitSetting").hidden && !loading && (!loaded || mode === "group")) {
      void load();
    }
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
    restore(room) {
      const previous = encode();
      const value = roomChoice(room, previous);
      decode(value);
      if (
        previous !== value ||
        (mode !== "system" && !loading && (!loaded || mode === "group"))
      ) void load();
    },
    selection() {
      if (mode === "system") return {};
      if (!loaded || !selected || loading) return;
      if (mode === "group") {
        return routes[group.value]?.id === selected
          ? { aiGroup: selected }
          : undefined;
      }
      return effort.value === selected ? { aiModel: selected } : undefined;
    },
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
  const { name, level } = parts(
    row.model ?? row.requested ?? row.planned ?? "跟随系统",
  );
  if (!row.model) card.classList.add("unconfirmed");
  head.append(
    node(
      "strong",
      row.groupTag
        ? "策略组 · #" + row.groupTag
        : row.model
        ? name
        : "请求 · " + name,
    ),
    node(
      "span",
      row.groupTag
        ? "预检 · " + name
        : row.model || row.requested
        ? levels[level]
        : "系统路由",
    ),
  );
  const tag = row.providerTag ? " · #" + row.providerTag : "";
  const meta = row.model ? row.games + " 局" : "未确认实际模型";
  const total = row.wins + row.losses + row.draws;
  const record = total
    ? ` · 白棋 ${row.wins} 胜 ${row.losses} 负 ${row.draws} 和`
    : "";
  const tactics = row.autoTactics === false ? "战术接管关闭" : "战术接管开启";
  const player = row.xllm ? "松间棋手 · xLLM" : "系统 AI";
  card.append(head, node("small", [player, tactics, meta + tag + record].join(" · ")));
  const reasons = Object.entries(row.failures).map(([reason, count]) =>
    aiLabel({ source: "fallback", reason }).split("，")[0] + " " + count + " 次"
  );
  if (reasons.length) card.append(node("small", reasons.join(" · ")));
  for (
    const [label, value] of [
      [row.xllm ? "落子 / 请求" : "采用 / 调用", row.adopted + " / " + row.calls],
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
