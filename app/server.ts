import {
  type Actor,
  awayBlack,
  agentSeat,
  type Command,
  computer,
  pine,
  create,
  isComputer,
  join,
  play,
  Problem,
  type Room,
  Rooms,
  type Seat,
  sameSecret,
  seat,
} from "./game.ts";
import { actor, callback, invite, type Platform } from "./platform.ts";
import {
  decide,
  type Decision,
  selection,
  shortlist,
  type Target,
} from "./ai.ts";
import type { Loop } from "./xllm.ts";
import { catalog, groupCatalog, modelInfo, type Routing } from "./models.ts";
import {
  type AgentResult,
  beginTurn,
  discover,
  instruction,
  listAgents,
  skillOwner,
  skillVersion,
  usesSkill,
} from "./agent.ts";
import { awayGame, importBoard, mirror } from "./away.ts";
import { watchMoves } from "./agent-watch.ts";
import { Coach } from "./coach.ts";
import type { Notifications } from "./kernel.ts";
import build from "./sdk/gomoku-build.json" with { type: "json" };

type Options =
  & { rooms: Rooms; kernel: Notifications }
  & (
    { platform: Platform; developer?: never } | {
      platform: null;
      developer: (r: Request) => Actor;
    }
  );
type Wake = { source: string; revision?: number };
type Waiter = {
  kernel: boolean;
  finish: (source: string, revision?: number) => void;
};
type ResumeWindow = {
  count: number;
  firstAfterMs: number;
  handlerMs: number;
  concurrent: boolean;
};
type Check = { id: string; start: number; window?: ResumeWindow };
type Verification = { authMs: number; resumeWindow?: ResumeWindow };
type MoveTrace = (Verification | { ai: Decision } | { agent: AgentResult }) & {
  traceId: string;
  revision: number;
  side: Seat;
  transport: "http" | "ws" | "ai" | "agent";
  action: Command["type"];
  receivedAt: string;
  commitMs: number;
  serverMs: number;
};
const ms = (duration: number) => Math.round(duration * 100) / 100;
type Player = { identity: Actor; auth: () => Promise<Actor>; room: string };
const files: Record<string, string> = {
  "index.html": "text/html;charset=utf-8",
  "game.js": "text/javascript;charset=utf-8",
  "away.js": "text/javascript;charset=utf-8",
  "agent.js": "text/javascript;charset=utf-8",
  "coach.js": "text/javascript;charset=utf-8",
  "diagnostics.js": "text/javascript;charset=utf-8",
  "turns.js": "text/javascript;charset=utf-8",
  "models.js": "text/javascript;charset=utf-8",
  "game.css": "text/css;charset=utf-8",
  "icon.svg": "image/svg+xml",
  "landscape.svg": "image/svg+xml",
  "grain.svg": "image/svg+xml",
};
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
const reply = (obj: unknown, status = 200) =>
  Response.json(obj, { status, headers });

async function body(req: Request) {
  if (
    !req.headers.get("content-type")?.toLowerCase().startsWith(
      "application/json",
    )
  ) throw new Problem(415, "需要 JSON");
  const chunks = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.length;
    if (size > 8192) throw new Problem(413, "请求过长");
    chunks.push(chunk);
  }
  const data = await new Response(new Blob(chunks)).json().catch(() => null);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Problem(400, "请求格式无效");
  }
  return data;
}

function wait(list: Set<Waiter>, kernel: boolean, signal: AbortSignal) {
  return new Promise<Wake>((resolve) => {
    const abort = () => finish("abort");
    function finish(source: string, revision?: number) {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
      list.delete(entry);
      resolve({ source, revision });
    }
    const timer = setTimeout(() => finish("timeout"), kernel ? 6000 : 15000);
    const entry = { kernel, finish };
    list.add(entry);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

async function within<T>(operation: Promise<T>, timeoutMs: number) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(Error("路由读取超时")),
    timeoutMs,
  );
  try {
    return await Promise.race([operation, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkGroup(routing: Routing, id: string, tools: boolean): Promise<Target> {
  const start = performance.now();
  const { entries } = await groupCatalog(routing);
  const entry = entries.get(id);
  if (!entry) throw new Problem(400, "策略组已变更或不可用，请刷新并重新选择");
  const planned = await routing.resolve(entry.group, tools);
  if (
    !modelInfo(planned)?.providerTag ||
    (entry.configured && entry.configured !== planned)
  ) {
    throw new Problem(
      400,
      "当前路由与策略组的对话模型不符，请检查 AI 中心或更换策略组",
    );
  }
  return {
    group: entry.group,
    tag: id.slice(0, 8),
    planned,
    routeMs: ms(performance.now() - start),
  };
}

export function makeApp(options: Options) {
  const { rooms, kernel, platform } = options;
  const bridge = platform?.agents;
  const coach = platform?.objectOrigin && bridge ? new Coach(rooms, platform) : undefined;
  const zone = platform?.zone;
  const frameHost = zone && /^[a-z0-9.-]+(?::\d+)?$/i.test(zone)
    ? zone
    : "'none'";
  const waiters = new Map<string, Set<Waiter>>();
  const tickets = new Map<string, Player & { until: number }>();
  const sockets = new Map<WebSocket, Player>();
  const latest = new Map<string, { trace: MoveTrace; committed: number }>();
  let closed = false;
  const thinking = new Map<
    string,
    { controller: AbortController; selection: ReturnType<typeof selection>; loop?: Loop }
  >();
  let allowed: ReturnType<typeof catalog> | undefined;
  let listing: Promise<ReturnType<typeof catalog>> | undefined;
  const checks = new Set<Check>();
  const purge = setInterval(() => {
    for (const [id, move] of latest) {
      if (performance.now() - move.committed > 600000) latest.delete(id);
    }
    const now = Date.now();
    for (const [key, ticket] of tickets) {
      if (ticket.until <= now) tickets.delete(key);
    }
    rooms.purge();
  }, 60000);

  async function verify(id: string, auth: Player["auth"]) {
    const check: Check = {
      id,
      start: performance.now(),
    };
    if (platform && id) checks.add(check);
    try {
      const identity = await auth();
      const verification: Verification = {
        authMs: ms(performance.now() - check.start),
        resumeWindow: identity.share ? check.window : undefined,
      };
      return { identity, verification };
    } finally {
      checks.delete(check);
    }
  }

  function observeResume(id: string, start: number) {
    const matches = [...checks].filter((c) => c.id === id && c.start <= start);
    const handlerMs = ms(performance.now() - start);
    for (const check of matches) {
      const sample = check.window ??= {
        count: 0,
        firstAfterMs: ms(start - check.start),
        handlerMs,
        concurrent: false,
      };
      sample.count++;
      sample.concurrent ||= matches.length > 1;
    }
  }

  function diagnostics(room: Room, live: boolean, identity: Actor) {
    const entry = latest.get(room.id);
    if (!entry || entry.trace.revision !== room.revision) return {};
    const sinceCommitMs = ms(performance.now() - entry.committed);
    const trace = { ...entry.trace };
    if (room.agent?.challenge && !identity.owner && "agent" in trace) {
      Reflect.deleteProperty(trace, "agent");
    }
    return {
      trace,
      notifyMs: live ? sinceCommitMs : undefined,
      sinceCommitMs: live ? undefined : sinceCommitMs,
    };
  }

  function send(
    socket: WebSocket,
    room: Room,
    player: Player,
    error?: string,
    initial = false,
  ) {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          state: rooms.state(room, player.identity),
          source: "ws",
          error,
          initial: initial || undefined,
          ...(!error && (!initial || isComputer(room) || room.agent) &&
            diagnostics(room, !initial, player.identity)),
        }),
      );
    }
  }
  function changed(room: Room) {
    for (const [socket, player] of sockets) {
      if (player.room === room.id) send(socket, room, player);
    }
    const list = waiters.get(room.id);
    if (!list?.size) return;
    const waiting = [...list];
    for (const item of waiting) {
      if (!item.kernel) item.finish("http", room.revision);
    }
    if (waiting.some((item) => item.kernel)) {
      void kernel.publish().catch(() => "fallback").then((source) => {
        for (const item of waiting) {
          if (item.kernel) item.finish(source, room.revision);
        }
      });
    }
  }
  async function respond(
    room: Room,
    recover = false,
    waitMs = 15000,
    target?: Target,
  ) {
    const { id, revision } = room;
    if (
      !isComputer(room) || room.winner || room.moves.length % 2 !== 1 ||
      thinking.has(id)
    ) return;
    const controller = new AbortController();
    const loop = room.guest === pine ? { calls: [], tools: [] } : undefined;
    thinking.set(id, { controller, selection: selection(target), loop });
    const expiry = setTimeout(
      () => controller.abort(),
      Math.max(0, room.expires - Date.now()),
    );
    try {
      const { point, ai } = await decide(
        room,
        recover ? undefined : platform?.chat,
        controller.signal,
        waitMs,
        (answer) => {
          if (!closed) {
            rooms.late(id, room.moves.length + 1, answer, revision + 1);
          }
        },
        target,
        loop,
      );
      if (controller.signal.aborted) return;
      if (recover && ai.source === "local") {
        ai.source = "fallback";
        ai.reason = "interrupted";
      }
      command(
        id,
        computer,
        { type: "move", point, revision },
        "ai",
        { ai },
        performance.now(),
      );
    } catch (e) {
      if (!(e instanceof Problem && [404, 409, 410].includes(e.status))) {
        console.warn("AI 落子失败", e instanceof Error ? e.name : "unknown");
      }
    } finally {
      clearTimeout(expiry);
      if (thinking.get(id)?.controller === controller) thinking.delete(id);
    }
  }
  function agentMove(room: Room, point: number, via: AgentResult["via"]) {
    const turn = room.agent!.pending!;
    const agent: AgentResult = {
      source: via === "takeover" ? "local" : "agent",
      via,
      attempt: turn.attempt,
      elapsedMs: Math.max(0, Date.now() - turn.started),
      deliveryMs: turn.sent ? Math.max(0, Date.now() - turn.sent) : undefined,
      reason: turn.error,
      ...(usesSkill(room) && via !== "takeover" && { skill: skillVersion }),
    };
    return command(
      room.id,
      agentSeat,
      { type: "move", point, revision: room.revision },
      "agent",
      { agent },
      performance.now(),
    );
  }
  for (const room of rooms.activeAgents()) {
    if (room.agent?.challenge && !room.guest && !room.invitation) {
      room.winner = "ended";
      rooms.save(room);
    }
  }
  const monitor = bridge &&
    watchMoves(bridge, rooms, kernel, changed, agentMove);

  async function preflight(id: string, identity: Actor, input: Command) {
    if (input?.aiGroup === undefined) return;
    const room = rooms.get(id);
    seat(room, identity);
    if (
      !identity.owner || !platform?.routing || !isComputer(room) ||
      input.type !== "move" || input.aiModel !== undefined ||
      typeof input.aiGroup !== "string" || !/^[a-f0-9]{64}$/.test(input.aiGroup)
    ) {
      throw new Problem(400, "请选择一个有效的 AI 策略组");
    }
    if (
      room.winner || room.revision !== input.revision ||
      room.moves.length % 2 !== 0
    ) {
      throw new Problem(409, "棋局已更新，请重新确认");
    }
    try {
      return await within(checkGroup(platform.routing, input.aiGroup, room.guest === pine), 5000);
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem(503, "无法核对策略组，请稍后重试或在设置中更换");
    }
  }

  function command(
    id: string,
    identity: Actor,
    action: Command | ((room: Room) => Command),
    transport: MoveTrace["transport"],
    verification: Verification | { ai: Decision } | { agent: AgentResult },
    start: number,
    target?: Target,
  ) {
    const commitStart = performance.now();
    const room = rooms.get(id);
    if (identity.expires && identity.expires <= Date.now()) {
      throw new Problem(401, "请刷新登录");
    }
    const input = typeof action === "function" ? action(room) : action;
    let waitMs;
    if (isComputer(room) && identity !== computer && input?.type === "move") {
      waitMs = input.aiWaitMs === undefined ? 15000 : input.aiWaitMs;
      if (![15000, 30000, 45000, 60000, 120000, 0].includes(waitMs)) {
        throw new Problem(400, "无效的 AI 等待上限");
      }
      if (input.aiModel !== undefined) {
        const exact = allowed?.entries.get(input.aiModel);
        if (!exact) {
          throw new Problem(400, "模型不可用，请在设置中刷新或选择跟随系统");
        }
        if (room.guest === pine && allowed?.models.find((m) => m.id === input.aiModel)?.tools === false) {
          throw new Problem(400, "该模型不支持工具调用，请切换模型或使用系统 AI");
        }
        target = { exact };
      }
    }
    play(room, identity, input);
    if (room.agent) {
      if ("agent" in verification) room.agent.results.push(verification.agent);
      room.agent.pending = !room.winner && room.moves.length % 2 === 1
        ? beginTurn()
        : undefined;
      room.agent.sequence++;
    }
    rooms.put(
      room,
      performance.timeOrigin + start,
      "ai" in verification ? verification.ai : undefined,
      waitMs,
    );
    const committed = performance.now();
    const trace: MoveTrace = {
      traceId: crypto.randomUUID(),
      revision: room.revision,
      side: seat(room, identity),
      action: input.type,
      transport,
      receivedAt: new Date(performance.timeOrigin + start).toISOString(),
      ...verification,
      commitMs: ms(committed - commitStart),
      serverMs: ms(committed - start),
    };
    latest.set(id, { committed, trace });
    if (room.agent) monitor?.stop(id);
    changed(room);
    if (room.winner || input.type === "undo") {
      thinking.get(id)?.controller.abort();
      thinking.delete(id);
    } else if (identity !== computer) void respond(room, false, waitMs, target);
    return room;
  }

  function socketFor(req: Request, id: string) {
    const key = req.headers.get("sec-websocket-protocol") ?? "";
    const player = tickets.get(key);
    if (
      !player || player.room !== id || player.until <= Date.now() ||
      req.headers.get("upgrade")?.toLowerCase() !== "websocket"
    ) {
      throw new Problem(403, "连接凭证已失效");
    }
    tickets.delete(key);
    const room = rooms.get(id);
    if (player.identity.expires && player.identity.expires <= Date.now()) {
      throw new Problem(401, "请刷新登录");
    }
    const { socket, response } = Deno.upgradeWebSocket(req, {
      protocol: key,
      idleTimeout: 60,
    });
    const expires = Math.min(room.expires, player.identity.expires ?? Infinity);
    const timer = setTimeout(
      () => socket.close(4001, "expired"),
      Math.max(0, expires - Date.now()),
    );
    socket.onopen = () => {
      sockets.set(socket, player);
      try {
        send(socket, rooms.get(id), player, undefined, true);
      } catch {
        socket.close(4001, "expired");
      }
    };
    socket.onclose = () => {
      sockets.delete(socket);
      clearTimeout(timer);
    };
    socket.onmessage = async (event) => {
      if (typeof event.data !== "string" || event.data.length > 512) {
        return socket.close(1009);
      }
      if (event.data === "ping") {
        socket.send("pong");
        return;
      }
      try {
        const start = performance.now();
        const { identity, verification } = await verify(id, player.auth);
        const input = JSON.parse(event.data);
        const target = await preflight(id, identity, input);
        if (socket.readyState === WebSocket.OPEN) {
          command(id, identity, input, "ws", verification, start, target);
        }
      } catch (e) {
        if (e instanceof Problem && [400, 409, 503].includes(e.status)) {
          send(socket, rooms.get(id), player, e.message);
        } else if (socket.readyState === WebSocket.OPEN) {
          socket.close(4001, "reconnect");
        }
      }
    };
    return response;
  }

  async function handle(req: Request) {
    const start = performance.now();
    const url = new URL(req.url);
    const path = url.pathname;
    const get = req.method === "GET";
    const post = req.method === "POST";
    if (get) {
      if (path.startsWith("/frame/") && build.browser.includes(path.slice(7))) {
        return new Response(
          await Deno.readFile(
            new URL("./sdk/" + path.slice(7), import.meta.url),
          ),
          {
            headers: {
              ...headers,
              "content-type": "text/javascript;charset=utf-8",
            },
          },
        );
      }
      const file = path === "/" || /^\/room\/[a-f0-9-]{36}$/.test(path)
        ? "index.html"
        : path.slice(1);
      if (Object.hasOwn(files, file)) {
        return new Response(
          await Deno.readFile(new URL("./web/" + file, import.meta.url)),
          {
            headers: {
              ...headers,
              "content-type": files[file],
              "content-security-policy":
                `default-src 'self'; frame-src ${frameHost}; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'`,
            },
          },
        );
      }
      if (path === "/api/config") {
        return reply({ zone: platform?.zone ?? null, version: build.version, coach: !!coach });
      }
    }
    if (
      platform && post && path === "/sdk/appservice/resource-share/callback"
    ) {
      const input = await body(req);
      const result = callback(platform, rooms, input, changed);
      if (input.operation === "resume" && result.ok) {
        observeResume(input.resource_id, start);
      }
      return reply(result);
    }
    const object = /^\/objects\/rooms\/([a-f0-9-]{36})(\/.*)?$/.exec(path);
    if (object && coach) {
      const { data, status } = await coach.handle(req, object[1], object[2] ?? "", () => body(req));
      return reply(data, status);
    }
    const match =
      /^\/api\/rooms\/([a-f0-9-]{36})(?:\/(ticket|join|socket|play|analysis|agent|sync|coach))?$/
        .exec(
          path,
        );
    const id = match?.[1] ?? "";
    const action = match?.[2];
    if (get && action === "socket") return socketFor(req, id);
    const models = get && path === "/api/rooms/models";
    const groups = get && path === "/api/rooms/groups";
    const agents = get && path === "/api/rooms/agents";
    const stats = get && path === "/api/rooms/stats";
    if (
      !match && !models && !groups && !stats && !agents && path !== "/api/rooms"
    ) {
      throw new Problem(404, "找不到资源");
    }
    if (req.headers.get("x-gomoku") !== "1") throw new Problem(403, "请求无效");
    const auth = async () =>
      platform ? await actor(req, platform) : options.developer(req);
    const { identity, verification } = await verify(id, auth);
    if (models || groups || stats || agents) {
      if (!platform || !identity.owner) {
        throw new Problem(403, "仅对安装账号开放");
      }
      if (groups) {
        if (platform.routing) {
          try {
            const result = await within(groupCatalog(platform.routing), 10000);
            return reply({ groups: result.groups });
          } catch {
            throw new Problem(503, "暂时无法读取策略组，请刷新重试");
          }
        }
        throw new Problem(503, "当前系统不支持策略组");
      }
      if (agents) {
        const list = await listAgents(bridge);
        const target = url.searchParams.get("skill");
        if (target === null) return reply({ agents: list });
        const selected = list.find((item) =>
          item.id === target && item.writable
        );
        if (!bridge || !selected) {
          throw new Problem(403, "请选择自己的就绪且可读写的 Agent");
        }
        skillOwner(bridge.bucketId);
        return reply({
          status: await discover(bridge, selected),
          version: skillVersion,
        });
      }
      if (stats) {
        return reply({
          stats: rooms.stats(identity.id, url.searchParams.get("room")),
        });
      }
      try {
        listing ??= within(platform.listModels(), 10000).then(catalog).finally(
          () => listing = undefined,
        );
        const result = await listing;
        allowed = result;
        return reply({ models: result.models });
      } catch {
        allowed = undefined;
        throw new Problem(503, "暂时无法读取模型，请刷新或使用跟随系统");
      }
    }
    if (!match && get) {
      const recent: { id: string; count: number; winner: Room["winner"] }[] = [];
      const active = rooms.active(identity, coach && identity.owner ? recent : undefined);
      return reply({
        canCreate: identity.owner,
        rooms: active,
        ...(recent.length && { recent }),
      });
    }
    if (!match && post) {
      if (!identity.owner) throw new Problem(403, "只有安装账号可以创建对局");
      const {
        did = "",
        opponent = "friend",
        agentId,
        sendLimit,
        origin,
        board,
        history = [],
        skill = false,
        waitMs = 120000,
        undoLimit,
      } = await body(req);
      if (typeof did !== "string") throw new Problem(400, "无效的 DID");
      const targetDid = did.trim();
      const challenge = opponent === "challenge";
      const away = opponent === "away" ? awayGame(origin, board, sendLimit) : undefined;
      if (opponent !== "friend" && opponent !== "ai" && opponent !== "xllm" && opponent !== "agent" && !challenge && !away) {
        throw new Problem(400, "无效的对手");
      }
      let room = create(identity.id, undoLimit);
      if (opponent === "agent" || challenge || away) {
        if (challenge && (!targetDid || ![10, 30, 60, 120].includes(sendLimit))) {
          throw new Problem(400, "请指定好友 DID 和本局发送上限");
        }
        if (
          !platform || !bridge || (!challenge && did) || typeof agentId !== "string" ||
          typeof skill !== "boolean" ||
          ![60000, 120000, 300000, 600000].includes(waitMs)
        ) throw new Problem(400, "无效的 Agent 对战参数");
        const selected = (await listAgents(bridge)).find((item) =>
          item.id === agentId
        );
        if (!selected?.writable) {
          throw new Problem(403, "请选择自己的就绪且可读写的 Agent");
        }
        if (skill) skillOwner(bridge.bucketId);
        const existing = rooms.activeAgents().find((game) =>
          game.host === identity.id && (game.agent?.opponent.id === selected.id ||
            (away && game.agent?.away?.origin === away.origin && game.agent.away.board === away.board))
        );
        if (existing) {
          const current = existing.agent?.challenge;
          const paired = existing.agent?.away;
          if (away && !current && !paired) {
            throw new Problem(409, "该棋手正在本区独立对局 " + existing.id.slice(0, 6) +
              "。请换棋手，或在本区「我的对局」结束该局后重试。请保留好友棋盘。");
          }
          if (
            !!away !== !!paired ||
            (away && (paired?.origin !== away.origin ||
              paired.board !== away.board || existing.agent?.opponent.id !== selected.id)) ||
            challenge !== !!current ||
            (current && (current.did !== targetDid || !existing.invitation))
          ) throw new Problem(409, "该棋手已有对局，请从“我的对局”继续或结束原局");
          if (paired && (paired.limit - paired.used > sendLimit ||
            waitMs !== existing.agent?.waitMs || !!existing.agent?.skill !== skill)) {
            throw new Problem(409, "已有应战的规则或授权不同，请在本区“我的对局”停止原应战后重试");
          }
          return reply({
            state: rooms.state(existing, identity),
            source: "resume",
          });
        }
        room.agent = {
          opponent: selected,
          ...(away && { away }),
          ...(challenge && { challenge: { did: targetDid, limit: sendLimit, used: 0 } }),
          waitMs,
          sequence: 0,
          results: [],
          ...(skill && { skill: skillVersion }),
        };
        if (challenge) room = await invite(platform, rooms, room, targetDid);
        else {
          join(room, agentSeat.id);
          if (away) importBoard(room, history);
          rooms.put(room);
        }
        coach?.release(selected.id);
      } else if (opponent === "ai" || opponent === "xllm") {
        if (opponent === "xllm" && !platform) throw new Problem(400, "松间棋手需要 BuckyOS AI 服务");
        if (did) throw new Problem(400, "AI 对局不接受好友 DID");
        join(room, opponent === "xllm" ? pine : computer.id);
        rooms.put(room);
      } else if (platform) {
        room = await invite(platform, rooms, room, targetDid);
      } else {
        if (did) throw new Problem(400, "本地试弈不支持 DID");
        room.invitation = `/room/${room.id}#invite=${room.secret}`;
        rooms.put(room);
      }
      return reply(
        { state: rooms.state(room, identity), source: "create" },
        201,
      );
    }
    if (!match) throw new Problem(405, "请求方式错误");
    if (post && action === "join" && !platform) {
      const { secret } = await body(req);
      const room = rooms.get(id);
      if (room.agent || isComputer(room) || !sameSecret(room.secret, secret)) {
        throw new Problem(403, "邀请链接无效");
      }
      if (join(room, identity.id)) {
        rooms.put(room);
        changed(room);
      }
      return reply({ state: rooms.state(room, identity), source: "join" });
    }
    const authorized = rooms.get(id);
    seat(authorized, identity);
    if (action === "coach") {
      if (!coach || !identity.owner) throw new Problem(403, "仅安装账号可使用私人教练");
      if (!get && !post) throw new Problem(405, "请求方式错误");
      return reply({ coach: await coach.manage(id, identity, post ? await body(req) : undefined) });
    }
    if (post && action === "sync") {
      if (!identity.owner || !authorized.agent?.away) {
        throw new Problem(403, "仅限应战的安装账号");
      }
      const snapshot = await body(req);
      const room = command(id, awayBlack, (current) => mirror(current, snapshot),
        "http", verification, start);
      return reply({ state: rooms.state(room, identity), source: "snapshot" });
    }
    if (action === "agent") {
      if (!post || !identity.owner || !bridge || !authorized.agent) {
        throw new Problem(403, "仅限本局房主");
      }
      const { op, request, revision, previousAttempt, previousLimit } = await body(req);
      const room = rooms.get(id);
      const game = room.agent;
      if (
        !game?.pending || room.winner || room.revision !== revision ||
        game.pending.request !== request || room.moves.length % 2 !== 1
      ) {
        throw new Problem(409, "该手已更新，请查看当前棋盘");
      }
      const challenge = game.challenge ?? game.away;
      if (op === "extend") {
        if (!challenge || challenge.used < challenge.limit || previousLimit !== challenge.limit) {
          throw new Problem(409, "本局发送额度已变化");
        }
        challenge.limit += 10;
        game.sequence++;
        rooms.save(room);
        changed(room);
        return reply({ state: rooms.state(room, identity), source: "snapshot" });
      }
      if (op === "local") {
        if (challenge) throw new Problem(403, "对战授权只接受所选 Agent 的回传");
        const moved = agentMove(
          room,
          shortlist(room.moves).choices[0],
          "takeover",
        );
        return reply({
          state: rooms.state(moved, identity),
          source: "submit",
          trace: latest.get(id)?.trace,
        });
      }
      if (op !== "retry" && op !== "claim") throw new Problem(400, "未知的 Agent 操作");
      if (op === "claim" && game.pending.sent) {
        return reply({
          state: rooms.state(room, identity),
          source: "snapshot",
        });
      }
      if (challenge && challenge.used >= challenge.limit) {
        throw new Problem(409, "本局发送次数已用完，请追加授权或结束对局");
      }
      if (op === "retry") {
        if (!game.pending.sent) throw new Problem(409, "尚未发送");
        game.pending = beginTurn(game.pending);
      }
      const message = instruction(room, bridge.bucketId, previousAttempt);
      if (challenge) challenge.used++;
      game.pending.sent = Date.now();
      game.sequence++;
      rooms.save(room);
      changed(room);
      monitor!.start(room);
      return reply({
        state: rooms.state(room, identity),
        source: "snapshot",
        ...message,
      });
    }
    if (get && action === "analysis") {
      if (!isComputer(authorized) || !identity.owner) {
        throw new Problem(403, "仅对自己的 AI 棋局开放");
      }
      const turns = rooms.analysis(authorized).map((entry) => ({
        ...entry,
        choices: shortlist(
          authorized.moves.slice(0, entry.ply - 1),
          entry.ai.source === "tactic",
        ).choices,
      }));
      const active = thinking.get(id);
      const current = active && !authorized.winner
        ? {
          ...shortlist(authorized.moves, authorized.autoTactics),
          autoTactics: authorized.autoTactics,
          ...active.selection,
          loop: active.loop,
        }
        : undefined;
      return reply({
        analysis: { revision: authorized.revision, turns, current },
      });
    }
    if (get || action === "ticket") void respond(authorized, true);
    if (post && action === "ticket") {
      const ticket = "gomoku." + crypto.randomUUID();
      tickets.set(ticket, {
        room: id,
        identity,
        auth,
        until: Date.now() + 15000,
      });
      return reply({ ticket });
    }
    if (post && action === "play") {
      const input = await body(req);
      const target = await preflight(id, identity, input);
      const room = command(
        id,
        identity,
        input,
        "http",
        verification,
        start,
        target,
      );
      return reply({
        state: rooms.state(room, identity),
        source: "submit",
        trace: latest.get(id)?.trace,
      });
    }
    if (!action && get) {
      const useKernel = url.searchParams.get("via") === "kernel";
      if (useKernel) {
        try {
          await kernel.start();
        } catch {
          throw new Problem(
            503,
            "内核通道不可用，检查 NodeGateway、kevent 和 kmsg",
          );
        }
      }
      const current = rooms.get(id);
      let source = "snapshot";
      let waitMs: number | undefined;
      let wakeRevision: number | undefined;
      if (
        url.searchParams.get("after") === String(current.revision) &&
        (!current.agent || !url.searchParams.has("seq") ||
          url.searchParams.get("seq") === String(current.agent.sequence)) &&
        !current.winner
      ) {
        const list = waiters.get(id) ?? new Set<Waiter>();
        waiters.set(id, list);
        const waiting = performance.now();
        const wake = await wait(list, useKernel, req.signal);
        source = wake.source;
        wakeRevision = wake.revision;
        waitMs = ms(performance.now() - waiting);
        if (!list.size) waiters.delete(id);
        if (identity.expires && Date.now() >= identity.expires) {
          throw new Problem(401, "请刷新登录");
        }
      }
      const room = rooms.get(id);
      if (source === "timeout" && room.revision !== current.revision) {
        source = "fallback";
      }
      if (wakeRevision !== undefined && wakeRevision !== room.revision) {
        source = "snapshot";
      }
      const advanced = url.searchParams.has("after") &&
        url.searchParams.get("after") !== String(room.revision);
      return reply({
        state: rooms.state(room, identity),
        source,
        poll: { ...verification, waitMs },
        ...((advanced ||
          ((isComputer(room) || room.agent) &&
            !url.searchParams.has("after"))) &&
          diagnostics(room, wakeRevision === room.revision, identity)),
      });
    }
    throw new Problem(405, "请求方式错误");
  }

  return {
    async fetch(req: Request) {
      try {
        return await handle(req);
      } catch (e) {
        if (e instanceof Problem) {
          return reply({ ok: false, error: e.message }, e.status);
        }
        console.warn("对局请求异常", e instanceof Error ? e.name : "unknown");
        return reply({ ok: false, error: "对局服务暂时不可用" }, 500);
      }
    },
    async close() {
      closed = true;
      monitor?.close();
      clearInterval(purge);
      for (const { controller } of thinking.values()) controller.abort();
      for (const socket of sockets.keys()) socket.close(1001);
      for (const list of waiters.values()) {
        for (const waiter of list) waiter.finish("abort");
      }
      await kernel.close();
      rooms.close();
    },
  };
}

export function listen(options: Options, hostname: string, port: number) {
  const app = makeApp(options);
  const server = Deno.serve({ hostname, port }, app.fetch);
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    const drain = server.shutdown();
    await app.close();
    await drain;
  }
  Deno.addSignalListener("SIGINT", stop);
  Deno.addSignalListener("SIGTERM", stop);
  return server;
}
