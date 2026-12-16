const $ = (id) => document.getElementById(id);
const protocol = "gomoku.away.1";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const local = (url) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url);
function valid(origin) {
  if (typeof origin !== "string" || origin.length > 255 ||
    !URL.canParse(origin) || new URL(origin).origin !== origin || origin === location.origin) return false;
  return /^https:\/\/gomoku\.[a-z0-9.-]+(:\d+)?$/.test(origin) ||
    (local(location.origin) && local(origin));
}
function read(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key));
  } catch {
    return null;
  }
}
function write(key, value) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    return;
  }
}
function pairing(data) {
  return valid(data?.origin) && uuid.test(data.board) && uuid.test(data.key) ? data : null;
}
function post(peer, link, type, extra = {}) {
  if (link && peer && !peer.closed) {
    peer.postMessage({ protocol, key: link.key, board: link.board, type, ...extra }, link.origin);
  }
}
function matches(e, link) {
  return link && e.origin === link.origin && e.data?.protocol === protocol &&
    e.data.key === link.key && e.data.board === link.board;
}
function home(did) {
  const name = /^did:bns:([a-z0-9-]{1,63})$/.exec(did)?.[1];
  return name ? "https://gomoku." + name + ".web3.buckyos.ai" : "";
}

export function setupAway({ api, accept, render, submit, current, log }) {
  let link, tab, active = false, seen = 0, initial = "", lastSync = "";
  const claimKey = (id) => "gomoku.delegate." + id;
  const hostKey = (id) => "gomoku.respond." + id;
  let host, remote, approval, syncing = false, stopped = false, conflict = "";
  const live = () => Date.now() - seen < 20000 && !tab?.closed;
  const loginKey = "gomoku.respond.login";
  let checkAt = 0;
  const requested = () => new URLSearchParams(location.hash.slice(1)).has("respond") ||
    new URLSearchParams(location.search).get("respond") === "1";
  function invitation() {
    const hash = new URLSearchParams(location.hash.slice(1));
    return pairing({ origin: hash.get("respond"), key: hash.get("key"), board: hash.get("board") });
  }
  const eligible = (room) => !!room?.myDid && room.me === "white" && !room.challenge && !room.agent;
  function sendBoard() {
    const { state, connected } = current();
    if (!link || !live() || !eligible(state) || state.id !== link.board || (!connected && !state.winner)) return;
    post(tab, link, "board", {
      moves: state.moves, revision: state.revision, over: !!state.winner, limit: state.undo.limit,
    });
  }
  function detach() {
    post(tab, link, "stop");
    if (link) write(claimKey(link.board), null);
    tab = link = undefined;
    seen = 0;
    active = false;
    initial = "";
  }
  function connectionNote() {
    if (tab?.closed) return "应战页已关闭或失去联系。请先登录自己的五子棋，再从这里重新连接。";
    if (!seen) {
      return checkAt
        ? "请在新页面登录，确认显示「受邀应战」和局号 " + link.board.slice(0, 8) + "。"
        : "未收到应战页回应。若看到「邀友对弈」，请勿开新局。在新页「设置」核对版本，需 0.9.0 或更新版本。登录后可取消等待并重试。";
    }
    if (!live()) return "应战页已失联。请回到应战页，或停止代下后重新连接。";
    return active
      ? "由你的 Agent 代下白棋。请保持两个页面在线。"
      : "应战页已连接，请在「受邀应战」里选择棋手并授权。";
  }
  $("delegate").onclick = () => {
    const { state } = current();
    if (link) {
      if (!confirm(active
        ? "停止本页代下并恢复手动落子？已发出的请求可能仍会计费。"
        : "取消等待并恢复手动落子？原棋局会保留。")) return;
      detach();
      log("白棋 · 停止 Agent 应战", { kind: "away", event: "stop" });
      render();
      return;
    }
    $("awayAddress").value = home(state.myDid);
    $("pairError").textContent = "";
    $("pairAgent").showModal();
  };
  $("openHome").onclick = () => {
    const { state, connected, pending } = current();
    const origin = $("awayAddress").value.trim().replace(/\/$/, "");
    const error = $("pairError");
    if (!valid(origin)) {
      error.textContent = "请填写自己 Zone 的五子棋网址，例如 https://gomoku.你的域名";
      return;
    }
    if (!eligible(state) || !connected || pending || state.winner) {
      error.textContent = "棋局已变化，请关闭后重试。";
      return;
    }
    const key = crypto.randomUUID(), board = state.id;
    const hash = new URLSearchParams({ respond: location.origin, board, key });
    tab = globalThis.open(origin + "/#" + hash, "_blank");
    if (!tab) {
      error.textContent = "浏览器未打开新页面，请允许弹出窗口后重试。";
      return;
    }
    link = { origin, board, key };
    checkAt = Date.now() + 15000;
    write(claimKey(board), link);
    $("pairAgent").close();
    log("白棋 · 等待应战页连接", { kind: "away", event: "pair" });
    render();
  };

  function receiveMove(data) {
    const { state, connected, pending } = current();
    if (!active || !live() || !eligible(state) || !connected || pending || state.id !== link.board ||
      state.turn !== "white" || state.winner || data.revision !== state.revision ||
      !Number.isInteger(data.point) || data.point < 0 || data.point > 224 ||
      state.moves.includes(data.point)) return;
    log("白棋 · 收到本区 Agent 落点", { kind: "away", event: "point" });
    void submit("move", data.point, true);
  }

  function attached(state) {
    const away = state?.agent?.away;
    return !!(host && away && approval === state.id && host.board === away.board &&
      host.origin === away.origin && globalThis.opener && !globalThis.opener.closed);
  }
  function same(a, b) {
    return a.length === b.length && a.every((p, i) => p === b[i]);
  }
  function online(state) {
    return attached(state) && !stopped && live() && remote && !remote.over && !conflict &&
      remote.revision === state.agent.away.revision && same(remote.moves, state.moves);
  }
  function hello() {
    if (host && !stopped) post(globalThis.opener, host, "hello", { ready: !!approval });
  }
  async function reconcile() {
    const { state, connected } = current();
    if (!attached(state) || syncing || (conflict && !stopped && !remote?.over) ||
      !live() || (!connected && !state.winner)) return;
    const away = state.agent.away;
    const board = remote;
    const finalBlack = board?.over && !state.winner && board.moves.length % 2 === 1 &&
      board.moves.length === state.moves.length + 1 && same(state.moves, board.moves.slice(0, -1));
    if (stopped || (board?.over && !finalBlack) || state.winner === "ended") {
      post(globalThis.opener, host, "done");
      stopped = true;
      if (state.winner) return;
    } else {
      if (!board || board.revision < away.revision) return;
      if (same(board.moves, state.moves) && board.moves.length % 2 === 0) return;
      if (board.revision === away.revision) {
        if (board.moves.length % 2 && state.moves.length === board.moves.length + 1 &&
          same(board.moves, state.moves.slice(0, -1)) && state.agent.results.at(-1)?.source === "agent") {
          post(globalThis.opener, host, "move", { point: state.moves.at(-1), revision: board.revision });
        }
        return;
      }
      if (state.winner) return;
    }
    syncing = true;
    try {
      const path = "/api/rooms/" + state.id;
      const result = stopped
        ? await api(path + "/play", { type: "end", revision: state.revision })
        : await api(path + "/sync", {
          origin: host.origin, board: host.board, revision: board.revision, moves: board.moves,
        });
      if (current().state?.id === state.id) accept(result);
    } catch (error) {
      if (current().state?.id !== state.id) return;
      if (error.status === 409) {
        const result = await api("/api/rooms/" + state.id).catch(() => null);
        if (result && result.state.revision !== state.revision) accept(result);
        else conflict = "棋谱不一致，已暂停。请停止应战并回原棋盘核对。";
      } else if (error.status === 400) conflict = "好友棋谱无效，已暂停。";
      log("应战 · 同步未完成", { kind: "away", event: "sync_failed" });
    } finally {
      syncing = false;
      if (current().state?.id === state.id && conflict) render();
      if (finalBlack && current().state?.id === state.id && current().state.revision !== state.revision) void reconcile();
    }
  }
  addEventListener("message", (e) => {
    const data = e.data;
    if (matches(e, link) && e.source && (!tab || tab === e.source)) {
      tab = e.source;
      if (data.type === "hello") {
        if (!seen) log("白棋 · 应战页已连接", { kind: "away", event: "connected" });
        const changed = active !== data.ready || !live();
        seen = Date.now();
        active = data.ready === true;
        sendBoard();
        if (changed) render();
      } else if (data.type === "move") receiveMove(data);
      else if (data.type === "done") {
        detach();
        render();
      }
      return;
    }
    if (!matches(e, host) || !globalThis.opener || e.source !== globalThis.opener || stopped) return;
    if (data.type === "stop") {
      stopped = true;
      seen = Date.now();
      render();
      void reconcile();
      return;
    }
    if (data.type !== "board" || !Number.isSafeInteger(data.revision) ||
      data.revision < 1 || data.revision > 256 || data.revision < (remote?.revision ?? 0) ||
      ![1, 2, 3].includes(data.limit) || typeof data.over !== "boolean" ||
      !Array.isArray(data.moves) || data.moves.length > 225 || data.moves.length >= data.revision ||
      data.moves.some((p) => !Number.isInteger(p) || p < 0 || p > 224) ||
      new Set(data.moves).size !== data.moves.length) return;
    if (remote?.revision === data.revision &&
      (!same(remote.moves, data.moves) || remote.over !== data.over)) return;
    const changed = !live() || data.revision !== remote?.revision;
    seen = Date.now();
    remote = data;
    if (changed) render();
    void reconcile();
  });
  setInterval(() => {
    if (host && !stopped) {
      hello();
      if (!live() || globalThis.opener?.closed) render();
    }
    if (link && !live()) {
      if (!seen && checkAt && Date.now() >= checkAt && !tab?.closed) {
        checkAt = 0;
        log("白棋 · 仍未收到应战页回应", { kind: "away", event: "no_response" });
      }
      render();
    }
  }, 3000);

  return {
    requested,
    login() {
      if (!requested()) return;
      const request = invitation();
      if (request) write(loginKey, { request, until: Date.now() + 300000 });
      history.replaceState(null, "", "/?respond=1");
    },
    init({ id, canCreate }) {
      const pairedWindow = globalThis.top === globalThis && globalThis.opener && !globalThis.opener.closed;
      if (id) {
        if (!pairedWindow) return;
        host = pairing(read(hostKey(id)));
        if (host) approval = id;
        hello();
        return;
      }
      const login = read(loginKey);
      const saved = login?.until > Date.now() && pairing(login.request);
      if (!requested() && !saved) return;
      const request = location.hash ? invitation() : saved;
      if (!request) throw new Error("应战信息已失效，请回原棋盘取消等待后重试。");
      if (!canCreate) throw new Error("请先用自己 Zone 的五子棋安装账号登录，再从原棋盘发起应战。");
      if (!pairedWindow) throw new Error("未连接原棋盘，请先登录本区，再从原棋盘重新发起应战。");
      if (!requested()) history.replaceState(null, "", "/?respond=1");
      host = request;
      hello();
    },
    setup: () => !!host && !approval,
    available: () => !!host && !stopped && live() && !!remote && !remote.over,
    preview: () => remote?.moves ?? [],
    options: () => ({
      opponent: "away", board: host.board, origin: host.origin, undoLimit: remote.limit,
      sendLimit: Number($("sendLimit").value),
      history: remote.moves.slice(0, remote.moves.length - remote.moves.length % 2),
    }),
    approve(id) {
      approval = id;
      write(loginKey, null);
      write(hostKey(id), host);
      hello();
    },
    online,
    sync(state) {
      if (eligible(state) && initial !== state.id) {
        initial = state.id;
        link = pairing(read(claimKey(state.id)));
        checkAt = Date.now() + 15000;
      }
      const show = eligible(state) && !state.winner;
      $("delegate").hidden = !show;
      $("delegate").disabled = !link && (!current().connected || !!current().pending);
      $("delegate").querySelector("span").textContent = !link ? "用我的 Agent 应战" :
        active ? "停止代下，自己下" : "取消等待，自己下";
      const note = $("awayNote");
      if (link) {
        sendBoard();
        if (state?.winner) write(claimKey(state.id), null);
      }
      note.hidden = !(host || state?.agent?.away || (link && show));
      if (host && !state) {
        note.textContent = host.origin + " · 局 " + host.board.slice(0, 8) +
          (stopped || remote?.over ? " · 已取消或终局" : live() && remote
            ? " · " + remote.moves.length + " 手。请核对来源，只授权信任的棋局。"
            : " · 等待原棋盘连接，请保留两个页面。");
      } else if (state?.agent?.away) {
        note.textContent = conflict || (stopped || state.winner === "ended" ? "应战已停止，请回原棋盘。" :
          !attached(state) || !live() ? "应战暂停，请从原棋盘重新连接。已发送的请求仍可能计费。" :
          "原棋盘 " + state.agent.away.board.slice(0, 8) + " · 保持两页在线，以原棋盘为准。");
      } else if (link && show) {
        note.textContent = connectionNote();
      }
      if (state?.agent?.away && attached(state)) {
        const version = [state.id, state.revision, current().connected, stopped, remote?.over].join("/");
        if (version !== lastSync) {
          lastSync = version;
          queueMicrotask(reconcile);
        }
      }
      return !!link && show;
    },
    reset() {
      detach();
      write(loginKey, null);
      if (host) post(globalThis.opener, host, "done");
      host = remote = approval = undefined;
      stopped = false;
      lastSync = conflict = "";
    },
  };
}
