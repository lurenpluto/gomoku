import { preference } from "./diagnostics.js";

const $ = (id) => document.getElementById(id);
const turnLabels = {
  running: "Agent 正在处理消息",
  idle: "会话已就绪",
  answer: "请在对话中回答 Agent",
  interrupted: "推理已中断，请在对话中恢复",
  paused: "会话已暂停，请在对话中继续",
};
const errors = {
  denied: "会话或发送被拒绝，请检查登录账号",
  not_found: "找不到对话或 Agent，请重新连接",
  invalid_params: "会话参数无效",
  unavailable: "无法加载会话，请重新连接",
  timeout: "等待落子超时",
  skill: "未收到匹配的手册标记，可补全规则重发",
  writer: "回传身份与所选棋手不符",
  invalid: "落子文件格式、版本或候选点不符",
  access: "无法访问落子桶，请检查权限",
  missing: "未找到落子桶，请检查安装版本",
  storage: "多次读取落子桶失败",
};

export function setupAgent(api, accept, render, log) {
  const list = $("agentSelect");
  const wait = $("agentWait");
  const rules = $("agentRules");
  const skillNotes = {
    configured: "已加入新对话。旧对话可能未加载，缺失时可补全规则重发。",
    missing: "未发现 gomoku，请先为该棋手安装对战手册。",
    disabled: "手册已停用，请先在系统 Skills 页启用。",
    mismatch: "手册来源或版本不符，需要松间五子棋对战手册 0.1.0。",
    not_selected: "手册已安装，请先加入该棋手的 UI 对话集合。",
    unknown: "系统未能确认手册。仅在已为棋手配置时试用，失败可补全规则重发。",
    checking: "正在核对手册和新对话设置…",
  };
  const pane = $("chatPane");
  const saved = preference("agentWait");
  if ([...wait.options].some((option) => option.value === saved)) {
    wait.value = saved;
  }
  wait.onchange = () => preference("agentWait", wait.value);
  let items = [], loading = false;
  let state, ready = false, online = false, mode, session, origin;
  let embed, generation = 0, timer, busy = false, failure, attempted;
  let chat, lastSent, settling;
  const sessionKey = () => "gomoku.chat." + state.id;
  function saveChat() {
    if (!chat) return;
    try {
      sessionStorage.setItem(sessionKey(), chat);
    } catch {
      return;
    }
  }
  const rulesKey = () => "gomoku.rules.v2." + state.id;
  function remember(sent) {
    lastSent = sent;
    try {
      if (sent?.chat) sessionStorage.setItem(rulesKey(), JSON.stringify(sent));
      else sessionStorage.removeItem(rulesKey());
    } catch {
      return;
    }
  }
  let discovery = 0, status;
  const chosen = () =>
    items.find((item) => item.id === list.value && item.writable);
  const selected = () =>
    rules.value === "skill" && !["configured", "unknown"].includes(status)
      ? undefined
      : chosen();
  async function inspect() {
    const ticket = ++discovery;
    const item = chosen();
    if (!item || state) return;
    const note = $("agentNote");
    const consent = "以你的身份发送棋谱，可能消耗 AI 额度。";
    if (rules.value !== "skill") {
      status = undefined;
      note.textContent = consent +
        "首手附规则，兼容已加载的 Gomoku 手册。对话保留在消息中心，不读写长期记忆。";
      return render();
    }
    status = "checking";
    note.textContent = skillNotes.checking;
    render();
    let result;
    try {
      result = await api(
        "/api/rooms/agents?skill=" + encodeURIComponent(item.id),
      );
    } catch {
      result = { status: "unknown" };
    }
    if (ticket !== discovery || state) return;
    status = Object.hasOwn(skillNotes, result?.status)
      ? result.status
      : "unknown";
    note.textContent = skillNotes[status] + (selected() ? consent : "");
    render();
  }
  list.onchange = rules.onchange = inspect;

  async function load() {
    if (loading) return;
    loading = true;
    const version = generation;
    discovery++;
    const previous = list.value;
    items = [];
    list.replaceChildren(new Option("正在读取…", ""));
    list.disabled = $("reloadAgents").disabled = true;
    $("agentNote").textContent = "";
    render();
    try {
      const result = await api("/api/rooms/agents");
      if (version !== generation) return;
      items = result.agents;
      list.replaceChildren();
      for (const item of items) {
        const label = item.name + (item.main ? " · 主 Agent" : "") +
          (item.writable ? "" : " · 只读");
        const option = new Option(label, item.id);
        option.disabled = !item.writable;
        option.title = item.id;
        list.add(option);
      }
      const first = items.find((item) => item.writable);
      if (first) {
        list.disabled = false;
        list.value = items.some((item) => item.writable && item.id === previous)
          ? previous
          : first.id;
      } else if (!items.length) list.add(new Option("暂无就绪的棋手", ""));
      if (first) void inspect();
      else {$("agentNote").textContent =
          "请先在 BuckyOS 创建或启用有读写权限的 Agent，再刷新列表。";}
    } catch {
      if (version !== generation) return;
      list.replaceChildren(new Option("读取失败", ""));
      $("agentNote").textContent =
        "无法读取 Agent 列表，请检查控制面板后重试。";
      log("读取 Agent 列表失败", { kind: "agent", event: "list_failed" });
    } finally {
      if (version === generation) {
        $("reloadAgents").disabled = loading = false;
        render();
      }
    }
  }
  $("reloadAgents").onclick = load;

  function expand(show) {
    pane.hidden = !show;
    $("showChat").setAttribute("aria-expanded", show);
    document.querySelector(".frame").classList.toggle("chatOpen", show);
  }
  $("showChat").onclick = () => {
    expand(true);
    pane.scrollIntoView({ block: "nearest" });
  };
  $("hideChat").onclick = () => {
    expand(false);
    $("showChat").focus();
  };
  function event(code) {
    log(
      "Agent · " + (turnLabels[code] || errors[code] || ({
        ready: "会话连接成功",
        handshake: "等待 Zone 登录",
        request_failed: "请求未确认",
      })[code] || "对战状态变化"),
      { kind: "agent", event: code },
    );
  }
  function turnStatus({ pending, results, waitMs, challenge, away }) {
    challenge ??= away;
    if (pending && !pending.sent && challenge && challenge.used >= challenge.limit) {
      return "次数已用完，请追加授权或结束对局";
    }
    if (pending?.error) return errors[pending.error] + "，棋局已暂停";
    if (failure) return failure;
    if (pending?.sent) {
      const attempt = pending.attempt > 1
        ? " · 第 " + pending.attempt + " 次"
        : "";
      return "等待落子回传 · 上限 " + waitMs / 60000 + " 分钟" + attempt;
    }
    if (pending) {
      if (!ready) return "连接会话后自动发送棋谱";
      if (mode === "running") return "黑棋已落子，等对话空闲后自动发送棋谱";
      if (mode !== "idle") return turnLabels[mode] || "正在同步会话状态…";
      return "正在提交棋谱…";
    }
    if (settling) {
      return "白棋已落子，Agent 仍在处理对话" +
        (state.winner || challenge ? "" : "。你可以继续下棋");
    }
    const last = results.at(-1);
    if (!last) {
      if (state.winner) return "本局已结束";
      if (challenge) return "等待黑棋先手";
      return mode === "running"
        ? "上轮对话仍在处理，你可以先落黑棋"
        : "你先落黑棋，每手自动发送棋谱";
    }
    return (last.source === "local" ? "上手由本地代下" : "Agent 已交回落点") +
      " · " + (last.elapsedMs / 1000).toFixed(1) + " 秒";
  }
  function update() {
    if (!state?.agent) return;
    const { pending, challenge, away } = state.agent;
    const quota = challenge ?? away;
    const exhausted = quota && quota.used >= quota.limit;
    $("challengeUsage").hidden = !quota;
    if (quota) {
      $("challengeUsage").textContent = `发送授权 · 已用 ${quota.used} / ${quota.limit} 次`;
    }
    $("localAgent").hidden = !!quota;
    $("extendAgent").hidden = !exhausted;
    $("extendAgent").disabled = !online || busy;
    $("retryAgent").hidden = !!exhausted;
    $("chatStatus").textContent = failure ||
      (ready ? turnLabels[mode] || "正在同步会话状态…" : "正在连接系统会话…");
    const paused = pending?.error;
    $("agentControls").hidden = !pending;
    $("localAgent").disabled = !online || busy;
    $("retryAgent").disabled = !online || busy || !ready || mode !== "idle";
    $("retryAgent").textContent = pending?.sent ? "补全规则重发" : "发送棋谱";
    $("agentInfo").classList.toggle("warning", !!(paused || failure || exhausted));
    $("agentStatus").textContent = away && !online && pending
      ? "等待原棋盘同步，暂不发送"
      : (state.agent.skill ? "Skill · " : "") + turnStatus(state.agent);
    if (
      online && ready && mode === "idle" && !busy && pending && !pending.sent &&
      !exhausted && attempted !== pending.request
    ) {
      void act("claim");
    }
  }

  async function act(op) {
    const turn = state.agent.pending;
    if (!turn || busy || !online) return;
    const version = generation;
    const { id, revision } = state;
    const current = () => state?.id === id && version === generation;
    const targetChat = chat;
    const previousAttempt = op === "claim" && chat && lastSent?.chat === chat &&
        lastSent.revision === revision - 2
      ? lastSent.attempt
      : undefined;
    attempted = op === "extend" ? undefined : turn.request;
    busy = true;
    update();
    try {
      const result = await api("/api/rooms/" + state.id + "/agent", {
        op,
        revision,
        request: turn.request,
        previousAttempt,
        previousLimit: op === "extend" ? (state.agent.challenge ?? state.agent.away).limit : undefined,
      });
      if (!current()) return;
      accept(result);
      if (!result.prompt || state.agent.pending?.error) return;
      if (
        !ready || (state.agent.away && !online) || state.revision !== revision ||
        (targetChat && targetChat !== chat) ||
        state.agent.pending?.request !== result.state.agent.pending.request
      ) {
        if (state.revision === revision) {
          failure = "会话已变化，请确认后重新发送";
        }
        return;
      }
      embed.send({ text: result.prompt });
      remember({ chat, revision, attempt: result.state.agent.pending.attempt });
      failure = "";
      const promptChars = Array.from(result.prompt).length;
      const format = result.promptMode === "skill"
        ? "棋谱（Gomoku Skill）"
        : result.promptMode === "compact"
        ? "棋谱（沿用规则）"
        : "规则与棋谱";
      log(
        "Agent · " + (op === "retry" ? "重发" : "发送") + format + " · " +
          promptChars + " 字符",
        {
          kind: "agent",
          event: op === "retry" ? "retry" : "sent",
          promptMode: result.promptMode,
          promptChars,
        },
      );
    } catch {
      if (current() && revision === state.revision) {
        failure = op === "extend" ? "未确认追加授权，请检查剩余次数" : "未确认发送结果，请先查看会话再决定是否重试";
        event("request_failed");
        try {
          const snapshot = await api("/api/rooms/" + id);
          if (current()) accept(snapshot);
        } catch {
          if (current()) failure = "暂时无法读取棋局，请重新连接";
        }
      }
    } finally {
      if (current()) {
        busy = false;
        update();
      }
    }
  }
  $("extendAgent").onclick = () => {
    if (confirm("为本局追加 10 次发送授权？未发送的棋谱会在会话就绪后自动发送，可能消耗你的 AI 额度。")) {
      void act("extend");
    }
  };
  $("retryAgent").onclick = () => {
    if (!state.agent.pending?.sent) return act("claim");
    if (
      confirm(
        "重发会补上完整规则和命令，让上一次请求失效，可能再次消耗 AI 额度。确定重发本手？",
      )
    ) void act("retry");
  };
  $("localAgent").onclick = () => {
    if (
      confirm(
        "本地棋手只代下这一手。之后收到的本手回复将被忽略，Agent 可能仍在运行。",
      )
    ) void act("local");
  };

  async function attach(reconnect = false) {
    const version = ++generation;
    clearTimeout(timer);
    embed?.dispose();
    ready = busy = false;
    mode = settling = undefined;
    failure = "";
    const frame = document.createElement("iframe");
    frame.title = "BuckyOS Agent 对话";
    frame.allow = "clipboard-write " + new URL(origin).origin;
    $("conversation").replaceChildren(frame);
    let sessionId;
    chat = null;
    lastSent = null;
    if (reconnect) remember(null);
    try {
      if (!reconnect) {
        sessionId = sessionStorage.getItem(sessionKey());
        const saved = JSON.parse(sessionStorage.getItem(rulesKey()));
        if (sessionId && saved?.chat === sessionId) lastSent = saved;
      }
    } catch {
      sessionId = null;
    }
    const target = sessionId ? { kind: "session", sessionId } : {
      kind: "agent",
      agentDid: state.agent.opponent.did,
      memoryMode: "no_read_write",
    };
    const error = (code) => {
      if (version !== generation) return;
      clearTimeout(timer);
      ready = false;
      settling = undefined;
      failure = errors[code] || errors.unavailable;
      event(Object.hasOwn(errors, code) ? code : "unavailable");
      update();
    };
    update();
    try {
      const { ConversationEmbed } = await import("/frame/app-frame.mjs");
      if (version !== generation) return;
      embed = new ConversationEmbed({
        systemOrigin: origin,
        frame: () => frame,
        init: {
          target,
          theme: "dark",
          locale: "zh-CN",
          placeholder: "和棋手聊聊这一步…",
        },
        onError: error,
        onState(info) {
          if (version !== generation) return;
          if (info.status === "error") return error(info.error);
          if (info.status !== "ready") return;
          clearTimeout(timer);
          if (!ready) event("ready");
          ready = true;
          failure = "";
          if (info.sessionId) {
            if (chat && chat !== info.sessionId) settling = undefined;
            chat = info.sessionId;
            if (lastSent && !lastSent.chat) remember({ ...lastSent, chat });
            if (lastSent && lastSent.chat !== chat) remember(null);
            saveChat();
          }
          update();
        },
        onTurn(next) {
          if (version !== generation) return;
          if (settling && next === "idle") {
            const durationMs = Math.round(performance.now() - settling.at);
            log("Agent · 落子到会话空闲 " + durationMs + " ms", {
              kind: "agent",
              event: "move_to_idle",
              moveRevision: settling.revision,
              durationMs,
            });
          }
          if (next !== "running") settling = undefined;
          if (mode !== next) event(next);
          mode = next;
          update();
        },
      });
      timer = setTimeout(() => {
        failure = "请在对话中登录 Zone，或点击刷新重新连接";
        event("handshake");
        expand(true);
        update();
      }, 9000);
      frame.src = embed.url;
    } catch {
      error("unavailable");
    }
  }
  $("reloadChat").onclick = () => attach(true);
  return {
    load,
    selected,
    reset(next) {
      const reuse = ready && state?.winner && next?.agent &&
        !state.challenge && !next.challenge && !state.agent?.away && !next.agent.away &&
        !next.moves.length &&
        state.agent?.opponent.id === next.agent.opponent.id &&
        state.agent.opponent.did === next.agent.opponent.did;
      discovery++;
      busy = loading = online = false;
      attempted = lastSent = settling = undefined;
      failure = "";
      if (reuse) {
        state = next;
        session = next.id;
        saveChat();
        return;
      }
      generation++;
      clearTimeout(timer);
      embed?.dispose();
      embed = undefined;
      state = session = undefined;
      chat = mode = undefined;
      ready = false;
      $("conversation").replaceChildren();
      $("showChat").hidden = $("agentInfo").hidden = true;
      $("challengeUsage").textContent = "";
      expand(false);
    },
    options: () => ({
      opponent: "agent",
      agentId: list.value,
      skill: rules.value === "skill",
      waitMs: Number(wait.value),
    }),
    sync(next, connected, zone) {
      if (
        next.agent && state?.id === next.id && state.revision !== next.revision
      ) {
        if (
          next.moves.length < state.moves.length || next.resigned ||
          next.winner === "ended"
        ) {
          settling = undefined;
        } else if (
          ready && mode === "running" &&
          next.agent.results.length > state.agent.results.length &&
          next.agent.results.at(-1)?.source === "agent" &&
          next.moves.length % 2 === 0
        ) {
          settling = { at: performance.now(), revision: next.revision };
        }
      }
      state = next;
      online = connected;
      const active = !!state?.agent && !state.waiting &&
        (!state.challenge || !state.winner || session === state.id);
      $("showChat").hidden = $("agentInfo").hidden = !active;
      if (!active) return;
      if (session !== state.id) {
        session = state.id;
        origin = location.protocol + "//" + zone;
        $("chatName").textContent = state.agent.opponent.name;
        expand(true);
        void attach();
      }
      update();
    },
  };
}
