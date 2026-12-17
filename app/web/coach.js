import { coord } from "./turns.js";

const $ = (id) => document.getElementById(id);
const reasons = {
  missing_token: "请求未携带本区会话，请核对 Agent 访问地址",
  wrong_token: "未收到 Verify Hub 会话",
  wrong_instance: "令牌目标与所选教练实例不符",
  wrong_identity: "调用身份不符或权限受限",
  invalid_token: "本区验签未通过",
  verify_unavailable: "Verify Hub 暂时不可用",
  bad_params: "复盘参数不符",
  stale_revision: "棋局已更新，请按当前局面重新提问",
  unsupported: "仅支持读棋和复盘",
};
const titles = {
  card: "对象卡片",
  profile: "能力说明",
  position: "棋谱",
  review: "指定手",
};

export function setupCoach(api, log) {
  const panel = $("coachPane"),
    button = $("showCoach"),
    select = $("coachSelect");
  const topic = $("coachTopic"), ply = $("coachPly"), ask = $("askCoach");
  const conversation = $("coachConversation");
  let state, origin, generation = 0, grant, embed, timer, handshake;
  let ready, idle, busy, held, access, holdTimer;
  const status = (text) => $("coachStatus").textContent = text;
  const record = (event, text, fields = {}) =>
    log("教练 · " + text, { kind: "coach", event, ...fields });
  const endpoint = () => "/api/rooms/" + state.id + "/coach";
  function controls() {
    ask.disabled = busy || !ready || !idle || held || !grant;
    topic.disabled = ply.disabled = busy;
    $("grantCoach").disabled = busy || !select.value;
    $("revokeCoach").disabled = busy;
    $("reloadCoach").disabled = busy;
  }
  function topics() {
    const total = state.moves.length;
    const game = "局 " + state.id.slice(0, 8) + " · 版本 " + state.revision +
      " · " + total + " 手";
    $("coachBoard").textContent = game + (state.winner ? " · 已结束" : "");
    const moves = $("coachMoves");
    moves.replaceChildren();
    for (let i = Math.max(0, total - 3); i < total; i++) {
      const item = document.createElement("span");
      const stone = document.createElement("i");
      stone.className = "stone " + (i % 2 ? "white" : "black");
      item.append(stone, coord(state.moves[i]));
      moves.append(item);
    }
    topic.querySelector("[value=suggest]").disabled = !!state.winner;
    topic.querySelector("[value=summary]").disabled = !state.winner;
    topic.querySelector("[value=review]").disabled = !total;
    if (!topic.value || topic.selectedOptions[0].disabled) {
      topic.value = state.winner ? "summary" : "position";
    }
    const old = Number(ply.value);
    ply.replaceChildren();
    for (let i = total; i > 0; i--) {
      ply.add(new Option("第 " + i + " 手 · " + coord(state.moves[i - 1]), i));
    }
    if (old > 0 && old <= total) ply.value = String(old);
    ply.hidden = topic.value !== "review";
    $("coachScope").textContent = game + " · 收起仍保留授权";
  }
  topic.onchange = () => ply.hidden = topic.value !== "review";

  function disconnect() {
    generation++;
    clearTimeout(timer);
    clearTimeout(handshake);
    clearTimeout(holdTimer);
    embed?.dispose();
    embed = undefined;
    conversation.replaceChildren();
    busy = false;
    ready = false;
    idle = false;
    held = false;
  }
  function hide() {
    disconnect();
    panel.hidden = true;
    button.setAttribute("aria-expanded", false);
    document.querySelector(".frame").classList.remove("chatOpen");
  }
  function updateAccess(next) {
    grant = next;
    const { counts, last, lastDenied, verifiedAs } = grant;
    const at = new Date(grant.expires).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    $("coachIdentity").textContent = grant.agent.name + " · 只读至 " + at;
    const key = JSON.stringify([counts, last]);
    const stale = last?.revision !== undefined &&
      last.revision !== state.revision;
    const hint = !last ? "等待读取棋局" : reasons[last.event] ||
      "已读" + titles[last.event] + " v" + last.revision + " · " + last.ply +
        " 手";
    $("coachRead").textContent = "DID Object · " + hint +
      (stale ? " · 局面已变" : "");
    $("coachRead").classList.toggle("warning", stale || !!reasons[last?.event]);
    if (key === access) return;
    access = key;
    $("coachCounts").textContent = "卡片 " + counts.card + " · 描述 " +
      counts.profile +
      " · 棋谱 " + counts.position + " · 复盘 " + counts.review + " · 拒绝 " +
      counts.denied +
      (verifiedAs ? " · 已验 " + verifiedAs : "") +
      (lastDenied ? "。最近拒绝原因是" + reasons[lastDenied] + "。" : "");
    if (last) {
      record(last.event, hint, {
        counts,
        lastDenied,
        verifiedAs,
        objectRevision: last.revision,
        ply: last.ply,
      });
    }
  }
  function monitor(version) {
    if (version !== generation) return;
    timer = setTimeout(async () => {
      if (version !== generation) return;
      try {
        const { coach } = await api(endpoint());
        if (version !== generation) return;
        if (coach.grant?.id !== grant.id) return lost();
        updateAccess(coach.grant);
      } catch {
        if (version === generation) {
          access = undefined;
          $("coachRead").textContent = "授权状态暂时无法核对，正在重试";
        }
      }
      monitor(version);
    }, 4000);
  }
  function lost() {
    record("expired", "授权已过期、撤销或被替换");
    grant = undefined;
    void load("授权已失效，可重新选择教练。");
  }
  async function attach(next) {
    disconnect();
    const version = generation;
    $("coachIntro").hidden = true;
    $("coachTools").hidden = conversation.hidden = false;
    $("coachSession").textContent = "等待系统会话";
    $("coachAudit").open = false;
    updateAccess(next);
    topics();
    controls();
    monitor(version);
    status("正在连接系统对话…");
    let started = false;
    const failed = () => {
      if (generation !== version) return;
      clearTimeout(handshake);
      ready = false;
      status("会话或发送未确认。请核对登录和对话内容，再决定是否重试。");
      record("unavailable", "嵌入会话异常");
      controls();
    };
    try {
      const { ConversationEmbed } = await import("/frame/app-frame.mjs");
      if (version !== generation) return;
      const frame = document.createElement("iframe");
      frame.title = "BuckyOS 私人教练对话";
      frame.allow = "clipboard-write " + new URL(origin).origin;
      conversation.replaceChildren(frame);
      embed = new ConversationEmbed({
        systemOrigin: origin,
        frame: () => frame,
        init: {
          target: {
            kind: "agent",
            agentDid: grant.agent.did,
            memoryMode: "no_read_write",
          },
          theme: "dark",
          locale: "zh-CN",
          placeholder: "追问教练…",
        },
        onError: failed,
        onState(info) {
          if (generation !== version) return;
          if (info.status === "error") return failed();
          ready = info.status === "ready";
          if (ready) {
            clearTimeout(handshake);
            if (!started) {
              started = true;
              let shared = false;
              try {
                shared = !!info.sessionId &&
                  info.sessionId ===
                    sessionStorage.getItem("gomoku.chat." + state.id);
              } catch {
                shared = false;
              }
              const label = shared
                ? "复用本局棋手对话"
                : info.sessionId
                ? "复用已有对话"
                : "连接时未找到历史对话";
              $("coachSession").textContent = label + " · 不读写长期记忆";
              record(
                shared
                  ? "shared_chat"
                  : info.sessionId
                  ? "existing_chat"
                  : "empty_chat",
                label,
              );
            }
            if (!held && idle) status("请选择问题。提问会使用 AI 额度。");
          }
          controls();
        },
        onTurn(mode) {
          if (generation !== version) return;
          idle = mode === "idle";
          if (!idle) held = false;
          if (!held) {
            status(
              idle
                ? "可继续请教 · 提问会使用 AI 额度"
                : mode === "running"
                ? "教练正在处理消息…"
                : "请先在对话中处理上一条消息",
            );
          }
          controls();
        },
      });
      handshake = setTimeout(() => {
        if (generation === version) {
          status("请先在对话中登录本区，或重新连接。");
        }
      }, 9000);
      frame.src = embed.url;
    } catch {
      failed();
    }
  }

  async function load(note = "") {
    disconnect();
    const version = generation;
    grant = access = undefined;
    $("coachIntro").hidden = false;
    $("coachTools").hidden = conversation.hidden = true;
    select.replaceChildren(new Option("正在读取…", ""));
    topics();
    status(note);
    controls();
    try {
      const { coach } = await api(endpoint());
      if (version !== generation) return;
      if (coach.grant) return attach(coach.grant);
      const { agents } = await api("/api/rooms/agents");
      if (version !== generation) return;
      select.replaceChildren();
      for (const agent of agents) {
        select.add(
          new Option(agent.name + (agent.main ? " · 主 Agent" : ""), agent.id),
        );
        if (agent.main) select.value = agent.id;
      }
      if (!agents.length) select.add(new Option("暂无就绪的 Agent", ""));
      controls();
    } catch (e) {
      if (version !== generation) return;
      select.replaceChildren(new Option("暂时不可用", ""));
      status(e.message + "，请重新连接");
    }
  }
  async function action(op) {
    if (busy || panel.hidden) return;
    const version = generation, revision = state.revision;
    const choice = topic.value;
    busy = true;
    controls();
    try {
      const { coach } = await api(endpoint(), {
        op,
        revision,
        agentId: select.value,
        grant: grant?.id,
        topic: choice,
        ply: Number(ply.value),
      });
      if (version !== generation) return;
      if (op === "grant") {
        record("grant", "已授权只读本局");
        return attach(coach.grant);
      }
      if (op === "revoke") {
        record("revoke", "已撤销只读授权");
        return load("授权已撤销，之前的对话仍保留。");
      }
      if (
        !ready || !idle || revision !== state.revision ||
        grant.id !== coach.grant.id ||
        !coach.prompt
      ) {
        status("局面或对话有变化，本次未提问。");
        return;
      }
      embed.send({ text: coach.prompt });
      held = true;
      record("ask", "已提交提问至对话框", {
        topic: choice,
        promptChars: coach.prompt.length,
      });
      status("请在对话中核对发送结果，未收到确认时不会自动重发。");
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        if (version === generation && held) {
          held = false;
          status("未观察到处理状态，请先检查对话再决定是否重试。");
          controls();
        }
      }, 12000);
    } catch (error) {
      if (version !== generation) return;
      status(error.message + "，请核对后重试");
      record("failed", "请求未确认");
    } finally {
      if (version === generation) {
        busy = false;
        controls();
      }
    }
  }

  select.onchange = controls;
  $("grantCoach").onclick = () => action("grant");
  $("revokeCoach").onclick = () => action("revoke");
  ask.onclick = () => action("ask");
  $("reloadCoach").onclick = () => load();
  $("hideCoach").onclick = () => {
    hide();
    button.focus({ preventScroll: true });
  };
  for (const other of ["showChat", "showAI"]) {
    $(other).addEventListener("click", () => {
      if (!panel.hidden) hide();
    }, true);
  }
  button.onclick = () => {
    if (!panel.hidden) return hide();
    if (!$("analysis").hidden) $("hideAI").click();
    if (!$("chatPane").hidden) $("hideChat").click();
    document.querySelector(".frame").classList.add("chatOpen");
    button.setAttribute("aria-expanded", true);
    panel.hidden = false;
    topic.value = state.winner ? "summary" : "position";
    ply.replaceChildren();
    void load();
    panel.scrollIntoView({ block: "nearest" });
  };
  return {
    enable(zone) {
      origin = location.protocol + "//" + zone;
    },
    sync(next) {
      const changed = state?.revision !== next.revision;
      state = next;
      button.hidden = !origin || state.waiting || state.me === "white" ||
        !!state.agent?.away || !!(state.challenge && !state.agent) ||
        !!(state.agent && !state.winner);
      if (!panel.hidden && changed) {
        topics();
        if (grant) updateAccess(grant);
      }
    },
    reset() {
      if (!panel.hidden) hide();
      button.hidden = true;
      grant = state = undefined;
    },
  };
}
