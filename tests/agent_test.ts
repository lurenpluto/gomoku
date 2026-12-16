import assert from "node:assert/strict";
import {
  type AgentBridge,
  bucketError,
  directory,
  instruction,
  InvalidReply,
  skillMarker,
  skillOwner,
  skillStatus,
  skillVersion,
  validateMove,
} from "../app/agent.ts";
import { Rooms } from "../app/game.ts";
import { callback, type Platform } from "../app/platform.ts";
import { shortlist } from "../app/ai.ts";
import { delay, serve } from "./support.ts";

const owner = "alice", agentId = "jarvis.zone.invalid";
const entry = {
  agent_id: agentId,
  agent_did: "did:bns:jarvis.zone",
  owner_user_id: owner,
  install: { state: "ready" },
  permission_mode: "read_write",
};
const roster = directory(
  [
    { ...entry, agent_id: "readonly.zone.invalid", permission_mode: "read_only" },
    { ...entry, owner_user_id: "other" },
    { ...entry, install: { state: "starting" } },
    { ...entry, agent_did: "" },
    entry,
  ],
  owner,
  agentId,
);
const options = { opponent: "agent", agentId };
const ticket = (extra = {}) =>
  "test." + btoa(JSON.stringify({
    principal_kind: "user",
    sub: owner,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...extra,
  })).replaceAll("=", "") + ".test";
const unreachable = () => {
  throw Error("不应调用 AICC 或签发邀请");
};
function fixture(
  read: AgentBridge["read"],
  path = ":memory:",
  issue: Platform["issue"] = unreachable,
) {
  const instance = "gomoku@alice";
  const rooms = new Rooms(path, instance);
  const server = serve({
    rooms,
    platform: {
      owner,
      instance,
      zone: "zone.invalid",
      verify: () => Promise.resolve(true),
      chat: unreachable,
      listModels: unreachable,
      issue,
      agents: {
        bucketId: "user/gomoku.lurenpluto.bns.did/alice/moves",
        list: () => Promise.resolve(roster),
        read,
      },
    },
    kernel: {
      start: () => Promise.resolve(),
      publish: () => Promise.resolve("kmsg"),
      close: () => Promise.resolve(),
    },
  });
  return { ...server, rooms, black: server.client(ticket()) };
}

async function open(server: ReturnType<typeof fixture>, skill = false) {
  const { state: { id } } = await server.black("", { ...options, skill });
  const path = "/" + id;
  const { state } = await server.black(path + "/play", { type: "move", point: 112, revision: 1 });
  const request = state.agent.pending.request;
  const claim = { op: "claim", revision: 2, request };
  return { id, path, claim, valid: { revision: 2, request, point: shortlist([112]).choices[1] } };
}

Deno.test("Agent 只列出本人的就绪棋手，访客和只读棋手不能加入或取得棋谱", async () => {
  const server = fixture(unreachable);
  try {
    const { black } = server;
    const { agents } = await black("/agents");
    assert.equal(agents.length, 2);
    assert.ok(agents[0].main && agents[0].writable && !agents[1].writable);
    await black("", { ...options, agentId: agents[1].id }, 403);
    await black("", { ...options, agentId: "unknown" }, 403);
    await black("", { ...options, waitMs: 1 }, 400);
    const { id, path, claim, valid } = await open(server);
    assert.equal((await black("", options, 200)).state.id, id);
    const guest = server.client(
      ticket({ resource_share: "inv-1", resource_share_did: "system:agent", restricted: true }),
    );
    await guest("/agents", undefined, 403);
    await guest("/agents?skill=" + agentId, undefined, 403);
    await guest("", options, 403);
    await guest(path, undefined, 403);
    await guest(path + "/agent", claim, 403);
    const room = server.rooms.get(id);
    assert.equal(validateMove(valid, room), valid.point);
    for (
      const change of [{ point: 112 }, { point: 0 }, { point: "111" }, { extra: 1 }, {
        revision: 3,
      }, {
        request: "stale",
      }]
    ) {
      assert.throws(() => validateMove({ ...valid, ...change }, room), InvalidReply);
    }
    assert.equal(bucketError({ code: "no_such_key" }), null);
    assert.equal(bucketError({ message: "permission_denied" }), "access");
    assert.equal(bucketError({ code: "bucket_not_found" }), "missing");
  } finally {
    await server.close();
  }
});

Deno.test("Agent 仍由本人选点回传，发送和验收都只接受化解活三的候选", async () => {
  const server = fixture(unreachable);
  try {
    const { id, valid } = await open(server);
    const room = server.rooms.get(id);
    room.moves = [112, 97, 126, 140, 128, 127, 96];
    room.revision = 8;
    const { prompt } = instruction(room, "user/gomoku/alice/moves");
    const { choices } = JSON.parse(prompt.split("\n")[1]);
    assert.deepEqual(choices, [80, 144]);
    const turn = { request: valid.request, revision: room.revision };
    assert.throws(() => validateMove({ ...turn, point: 111 }, room), InvalidReply);
    assert.equal(validateMove({ ...turn, point: choices[1] }, room), choices[1]);
    assert.equal(room.moves.length, 7);
  } finally {
    await server.close();
  }
});

Deno.test("好友 Agent 预研：两个独立实例，好友手动转录棋谱，访客只提交白棋", async () => {
  const did = "did:bns:alice", share = "inv-friend";
  const rooms = new Rooms(":memory:", "gomoku@bob");
  let resource: Record<string, unknown>;
  const host: Platform = {
    owner: "bob",
    instance: "gomoku@bob",
    zone: "friend.invalid",
    chat: unreachable,
    listModels: unreachable,
    verify: () => Promise.resolve(true),
    issue(q) {
      assert.deepEqual(q.audience, { kind: "directed", did });
      resource = { resource_id: q.resource_id, callback_secret: q.callback_secret, invite_id: share };
      apply("inspect");
      return Promise.resolve({ invite_id: share, url: "https://friend.invalid/sso/share/" + share });
    },
  };
  function apply(operation: string) {
    return callback(host, rooms, { ...resource, operation, did }, () => {});
  }
  const match = serve({ platform: host, rooms, kernel: {
    start: () => Promise.resolve(),
    publish: () => Promise.resolve("kmsg"),
    close: () => Promise.resolve(),
  } });
  let reply = Promise.withResolvers<unknown>();
  const personal = fixture(() => reply.promise);
  try {
    const black = match.client(ticket({ sub: "bob" }));
    const guest = match.client(ticket({ restricted: true, resource_share: share, resource_share_did: did }));
    const game = "/" + (await black("", { did })).state.id;
    apply("prepare");
    apply("commit");
    assert.equal(apply("resume").ok, true);
    await guest("/agents", undefined, 403);
    await guest(game + "/agent", { op: "claim" }, 403);
    const local = personal.black;
    await local("", { ...options, did: "did:bns:bob" }, 400);
    const board = "/" + (await local("", options)).state.id;
    let revision = 1;
    for (const point of [112, 0, 224, 14]) {
      await black(game + "/play", { type: "move", point, revision });
      const remote = (await guest(game)).state;
      assert.equal(remote.me, "white");
      const { state } = await local(board + "/play", {
        type: "move", point: remote.moves.at(-1), revision,
      });
      assert.deepEqual(state.moves, remote.moves);
      reply = Promise.withResolvers<unknown>();
      const { prompt } = await local(board + "/agent", {
        op: "claim", request: state.agent.pending.request, revision: state.revision,
      });
      const turn = JSON.parse(prompt.split("\n")[1]);
      assert.deepEqual(turn.moves, remote.moves);
      assert.doesNotMatch(prompt, /inv-friend|friend\.invalid|did:bns:bob|fixture\./);
      reply.resolve({ request: turn.request, revision: turn.revision, point: turn.choices[0] });
      const moved = (await local(board + "?after=" + state.revision)).state;
      assert.equal(moved.agent.results.at(-1).source, "agent");
      const action = { type: "move", revision: remote.revision, point: moved.moves.at(-1) };
      const result = await guest(game + "/play", action);
      assert.deepEqual(result.state.moves, moved.moves);
      assert.equal(result.state.agent, undefined);
      assert.equal(result.trace.side, "white");
      assert.equal(result.trace.agent, undefined);
      await guest(game + "/play", action, 409);
      revision = result.state.revision;
    }
    assert.deepEqual((await black(game)).state.moves, (await local(board)).state.moves);
  } finally {
    await personal.close();
    await match.close();
  }
});

const invited = "did:bns:bob";
const away = {
  ...options, opponent: "away", origin: "https://gomoku.friend.invalid",
  board: crypto.randomUUID(), sendLimit: 10,
};
const snapshot = (moves: number[], revision: number) => ({
  origin: away.origin, board: away.board, moves, revision,
});

Deno.test("独立 Agent 局占用棋手时提示本区局号，结束该局后可以应战", async () => {
  const server = fixture(unreachable);
  try {
    const { state } = await server.black("", options);
    const conflict = await server.black("", away, 409);
    assert.match(conflict.error, /本区独立对局/);
    assert.ok(conflict.error.includes(state.id.slice(0, 6)));
    assert.equal((await server.black("")).rooms.length, 1);
    await server.black("/" + state.id + "/play", { type: "end", revision: state.revision });
    const response = await server.black("", away);
    assert.equal(response.state.agent.away.board, away.board);
    assert.equal(response.state.agent.away.used, 0);
  } finally {
    await server.close();
  }
});

Deno.test("应战绑定来源和原局，仅安装账号同步合法黑棋，禁止伪造、代下和重复领取", async () => {
  const reply = Promise.withResolvers<unknown>();
  const server = fixture(() => reply.promise);
  const owner = server.black;
  const guest = server.client(ticket({
    restricted: true, resource_share: "inv-external", resource_share_did: "did:bns:external",
  }));
  try {
    await guest("", away, 403);
    for (const patch of [
      { origin: "https://friend.invalid" }, { origin: "https://gomoku.friend.invalid/#foo" },
      { origin: "https://gomoku.friend.invalid@elsewhere" }, { origin: "http://gomoku.friend.invalid" },
      { board: "bad" }, { did: invited }, { sendLimit: 999 }, { history: [112] },
    ]) await owner("", { ...away, ...patch }, 400);
    await owner("", { ...away, agentId: "readonly.zone.invalid" }, 403);
    const { state } = await owner("", away);
    assert.equal(state.me, "host");
    assert.equal(state.agent.away.used, 0);
    const path = "/" + state.id;
    const sync = path + "/sync";
    const first = snapshot([112], 2);
    await guest(sync, first, 403);
    await owner("", options, 409);
    await owner("", { ...away, board: crypto.randomUUID() }, 409);
    await owner("", { ...away, skill: true }, 409);
    await owner(path + "/play", { type: "move", point: 112, revision: 1 }, 403);
    for (const patch of [
      { board: crypto.randomUUID() }, { origin: "https://gomoku.other.invalid" },
      { moves: ["112"] }, { moves: [225] }, { moves: [112, 112], revision: 3 },
      { prompt: "text" }, { revision: 1 }, { revision: 999 },
    ]) await owner(sync, { ...first, ...patch }, 400);
    await owner(sync, snapshot([112, 113, 110], 4), 409);
    const { state: accepted } = await owner(sync, first);
    await owner(sync, first, 409);
    const params = { op: "claim", request: accepted.agent.pending.request, revision: accepted.revision };
    await owner(path + "/agent", { ...params, op: "local" }, 403);
    const claimed = await owner(path + "/agent", params);
    assert.equal(claimed.state.agent.away.used, 1);
    assert.doesNotMatch(claimed.prompt, /friend\.invalid|inv-external/);
    assert.equal((await owner(path + "/agent", params)).prompt, undefined);
    assert.equal((await owner("", away, 200)).state.id, state.id);
    const { state: empty } = await owner(sync, snapshot([], 3));
    assert.equal(empty.agent.pending, undefined);
    assert.equal(empty.agent.away.used, 1);
    assert.deepEqual(empty.moves, []);
    reply.resolve({ request: params.request, point: 111, revision: 2 });
    await delay(45);
    assert.deepEqual((await owner(path)).state.moves, []);
    const next = await owner(sync, snapshot([112], 4));
    assert.notEqual(next.state.agent.pending.request, params.request);
    await owner(sync, snapshot([112], 2), 409);
    await owner(path + "/agent", params, 409);
    await owner(path + "/play", { type: "end", revision: next.state.revision });
    await owner(sync, snapshot([], 5), 409);
  } finally {
    reply.resolve(null);
    await server.close();
  }
});

Deno.test("应战可从已完成的回合接手，只计算新回传，重启后仍核对原局版本", async () => {
  const dir = await Deno.makeTempDir();
  const file = dir + "/pair.sqlite";
  const reply = Promise.withResolvers<unknown>();
  let server = fixture(() => reply.promise, file);
  try {
    const history = [112, 111, 110, 113];
    const { state } = await server.black("", { ...away, history });
    const path = "/" + state.id;
    assert.deepEqual(state.moves, history);
    assert.deepEqual(state.agent.results, []);
    assert.equal(state.agent.away.imported, 2);
    const sync = path + "/sync";
    await server.black(sync, snapshot([112, 111, 110, 20, 42], 6), 409);
    const remote = snapshot([...history, 42], 6);
    const { state: playing } = await server.black(sync, remote);
    const { prompt } = await server.black(path + "/agent", {
      op: "claim", request: playing.agent.pending.request, revision: playing.revision,
    });
    const turn = JSON.parse(prompt.split("\n")[1]);
    assert.deepEqual(turn.moves, remote.moves);
    assert.equal(turn.owner, owner);
    reply.resolve({ point: turn.choices[0], request: turn.request, revision: turn.revision });
    const { state: moved } = await server.black(path + "?after=" + playing.revision);
    assert.deepEqual(moved.moves, [...remote.moves, turn.choices[0]]);
    assert.equal(moved.agent.results.length, 1);
    await server.close();
    server = fixture(unreachable, file);
    await server.black(sync, remote, 409);
    assert.equal((await server.black(path)).state.agent.away.used, 1);
    const reset = await server.black(sync, snapshot(history, 8));
    assert.equal(reset.state.agent.results.length, 0);
    const previous = await server.black(sync, snapshot(history.slice(0, 2), 9));
    assert.equal(previous.state.agent.away.imported, 1);
    assert.equal(previous.state.agent.results.length, 0);
  } finally {
    reply.resolve(null);
    await server.close();
    await Deno.remove(dir, { recursive: true });
  }
});


const challenge = { opponent: "challenge", agentId, did: invited, sendLimit: 10 };
function visitor(server: ReturnType<typeof fixture>, share: string, did = invited) {
  return server.client(ticket({
    sub: "bob", resource_share: share, resource_share_did: did, restricted: true,
  }));
}

function challengeServer(read: AgentBridge["read"], path?: string, recipient = invited) {
  let resource: Record<string, unknown>, share = "";
  const server = fixture(read, path, async (q) => {
    assert.deepEqual(q.audience, { kind: "directed", did: recipient });
    assert.equal(q.resource_id, recipient === invited ? "challenge-did-" + q.request_id : q.request_id);
    assert.equal(q.return_path, "/room/" + q.request_id);
    share = "inv-" + q.request_id;
    resource = { resource_id: q.resource_id, callback_secret: q.callback_secret, invite_id: share };
    await apply("inspect");
    return { invite_id: share, url: "https://zone.invalid/sso/share/" + share };
  });
  async function apply(operation: string, did = recipient, expected = 200, overrides = {}) {
    const r = await fetch(server.base + "/sdk/appservice/resource-share/callback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...resource, did, operation, ...overrides }),
    });
    const result = await r.json();
    assert.equal(r.status, expected);
    return result;
  }
  async function join() {
    await apply("prepare");
    await apply("commit");
    return visitor(server, share, recipient);
  }
  return { ...server, host: server.black, apply, join };
}

function checkPublic(data: unknown) {
  assert.doesNotMatch(
    JSON.stringify(data),
    /"agent":|"request"|"prompt"|"opponent"|"results"|"pending"|"invitation"|did:bns:|jarvis|inv-|bucket|callback_secret/i,
  );
}

Deno.test("BNS 挑战只提供 DID 验证，旧邀请和其他类型保留签发时的登录方式", async () => {
  const all = { did_login: true, oauth: true, password: true };
  for (const did of [invited, "did:bns:bob.zone.invalid", "did:web:example.org:bob"]) {
    const server = challengeServer(unreachable, undefined, did);
    const { apply, host } = server;
    try {
      const { state: { id } } = await host("", { ...challenge, did });
      if (did === invited) {
        assert.deepEqual((await apply("inspect")).methods, { ...all, oauth: false, password: false });
      } else {
        await apply("inspect", did, 403, { resource_id: "challenge-did-" + id });
      }
      const plain = (operation: string) => apply(operation, did, 200, { resource_id: id });
      assert.deepEqual((await plain("inspect")).methods, all);
      await plain("prepare");
      await plain("commit");
      assert.equal((await plain("resume")).ok, true);
      const board = (await visitor(server, "inv-" + id, did)("/" + id)).state;
      assert.equal(board.me, "black");
    } finally {
      await server.close();
    }
  }
});

Deno.test("挑战只允许指定 DID 和邀请共同入座，房主、黑棋、Agent 的操作及数据分离", async () => {
  const reply = Promise.withResolvers<unknown>();
  const server = challengeServer(() => reply.promise);
  const { host, apply } = server;
  try {
    for (const did of ["", " ", "bob", "did:bns:*"]) await host("", { ...challenge, did }, 400);
    for (const sendLimit of [undefined, "10", 0, 1, 121]) {
      await host("", { ...challenge, sendLimit }, 400);
    }
    const { state } = await host("", challenge);
    const { id } = state, path = "/" + id, play = path + "/play", act = path + "/agent";
    assert.equal(state.me, "host");
    assert.ok(state.waiting && state.invitation);
    assert.equal(state.turn, null);
    assert.equal((await host("", challenge, 200)).state.id, id);
    await host("", options, 409);
    await host("", { ...challenge, did: "did:bns:cathy" }, 409);
    const other = "did:bns:cathy";
    for (const op of ["prepare", "commit", "resume"]) await apply(op, other, 403);
    await apply("commit", invited, 403);
    await apply("prepare");
    await visitor(server, "inv-" + id)(path, undefined, 403);
    const black = await server.join();
    assert.equal((await apply("resume")).ok, true);
    await visitor(server, "inv-" + id, other)(path, undefined, 403);
    await visitor(server, "inv-other")(path, undefined, 403);
    await black("", challenge, 403);
    for (const p of ["/agents", "/models", "/groups", path + "/analysis"]) {
      await black(p, undefined, 403);
    }
    assert.equal((await host("")).rooms[0].me, "host");
    checkPublic(await black(""));
    const snapshot = await black(path);
    assert.equal(snapshot.state.me, "black");
    assert.equal(snapshot.state.turn, "black");
    checkPublic(snapshot);
    for (const type of ["move", "undo", "resign"]) await host(play, { type, point: 112, revision: 1 }, 403);
    const move = { type: "move", revision: 1, point: 112 };
    await black(play, { ...move, prompt: "extra" }, 400);
    await black(play, { ...move, agentId }, 400);
    await black(play, { ...move, type: "end" }, 400);
    const waiting = await black(play, move);
    assert.equal(waiting.state.challenge.phase, "queued");
    checkPublic(waiting);
    const { pending, challenge: quota } = (await host(path)).state.agent;
    assert.ok(!pending.sent && quota.used === 0);
    const claim = { op: "claim", revision: 2, request: pending.request };
    for (const op of ["claim", "retry", "local", "extend"]) await black(act, { ...claim, op }, 403);
    await host(act, { ...claim, op: "local" }, 403);
    await host(play, { ...move, revision: 2, point: 111 }, 403);
    await black(play, { ...move, revision: 2, point: 111 }, 409);
    const pair = await Promise.all([host(act, claim), host(act, claim)]);
    const [sent] = pair.filter((r) => r.prompt);
    assert.equal(pair.filter((r) => r.prompt).length, 1);
    assert.doesNotMatch(sent.prompt, /inv-|did:bns:bob|fixture|pine-1/);
    assert.equal(sent.promptMode, "full");
    assert.ok(sent.prompt.startsWith("松间五子棋 / gomoku / "));
    assert.equal(JSON.parse(sent.prompt.split("\n")[1]).owner, owner);
    assert.equal(sent.state.agent.challenge.used, 1);
    const seen = await black(path + "?after=2&seq=" + waiting.state.challenge.sequence);
    checkPublic(seen);
    assert.equal(seen.state.challenge.phase, "thinking");
    const point = shortlist([112]).choices[0];
    reply.resolve({ point, request: pending.request, revision: 2 });
    const updated = await black(path + "?after=2");
    assert.deepEqual(updated.state.moves, [112, point]);
    checkPublic(updated);
    checkPublic(await black(path));
    assert.equal((await host(path)).trace.agent.source, "agent");
    assert.equal((await black(play, { type: "resign", revision: 3 })).state.winner, "white");
    assert.deepEqual((await host("")).rooms, []);
    assert.equal((await host("", options)).state.me, "black");
    await host("", challenge, 409);
  } finally {
    reply.resolve(null);
    await server.close();
  }
});

Deno.test("好友挑战使用 Skill 完整对局，双方棋谱同步，白方胜出后释放棋手", async () => {
  let reply = Promise.withResolvers<unknown>();
  const server = challengeServer(() => reply.promise);
  const { host } = server;
  try {
    const { state: { id } } = await host("", { ...challenge, skill: true });
    const path = "/" + id;
    const black = await server.join();
    let revision = 1;
    for (const point of [112, 111, 0, 1, 2]) {
      const moved = await black(path + "/play", { type: "move", point, revision });
      checkPublic(moved);
      revision++;
      const { state } = await host(path);
      const request = state.agent.pending.request;
      reply = Promise.withResolvers<unknown>();
      const { promptMode, prompt } = await host(path + "/agent", { op: "claim", revision, request });
      assert.equal(promptMode, "skill");
      const turn = JSON.parse(prompt.split("\n")[1]);
      assert.deepEqual(turn.moves, moved.state.moves);
      assert.doesNotMatch(prompt, /inv-|did:bns:bob/);
      const waiting = black(path + "?via=kernel&after=" + revision);
      await delay(5);
      reply.resolve({ point: turn.choices[0], revision, request, skill: skillMarker });
      const result = await waiting;
      checkPublic(result);
      assert.equal(result.state.revision, ++revision);
      assert.deepEqual(result.state.moves, (await host(path)).state.moves);
    }
    const final = (await host(path)).state;
    assert.equal(final.winner, "white");
    assert.equal(final.agent.challenge.used, 5);
    assert.equal(final.agent.pending, undefined);
    assert.equal((await black(path)).state.winner, "white");
    assert.deepEqual((await black("")).rooms, []);
    assert.equal(server.rooms.activeAgents().length, 0);
  } finally {
    reply.resolve(null);
    await server.close();
  }
});

Deno.test("挑战局重发计次，悔棋不退款，重启保留上限且只有房主能逐次追加", async () => {
  const dir = await Deno.makeTempDir(), file = dir + "/challenge.sqlite";
  const reply = Promise.withResolvers<unknown>();
  let server = challengeServer(() => reply.promise, file);
  try {
    const { state: { id } } = await server.host("", challenge);
    const path = "/" + id, play = path + "/play", act = path + "/agent";
    let black = await server.join();
    await black(play, { type: "move", point: 112, revision: 1 });
    let { request } = (await server.host(path)).state.agent.pending;
    for (let i = 1; i <= 10; i++) {
      const op = i === 1 ? "claim" : "retry";
      const turn = await server.host(act, { op, request, revision: 2 });
      assert.ok(turn.prompt);
      assert.equal(turn.state.agent.challenge.used, i);
      request = turn.state.agent.pending.request;
    }
    await server.host(act, { op: "retry", request, revision: 2 }, 409);
    await black(play, { type: "undo", revision: 2 });
    reply.resolve({ request, revision: 2, point: shortlist([112]).choices[0] });
    const blocked = await black(play, { type: "move", point: 111, revision: 3 });
    assert.equal(blocked.state.challenge.phase, "paused");
    await server.close();
    const late = Promise.withResolvers<unknown>();
    server = challengeServer(() => late.promise, file);
    black = visitor(server, "inv-" + id);
    const { host } = server;
    const { state } = await host(path);
    assert.deepEqual(state.moves, [111]);
    assert.equal(state.agent.challenge.used, 10);
    assert.equal((await black(path)).state.challenge.phase, "paused");
    const claim = { op: "claim", revision: 4, request: state.agent.pending.request };
    const extend = { ...claim, op: "extend", previousLimit: 10 };
    await host(act, claim, 409);
    await host(act, { ...extend, request }, 409);
    await black(act, extend, 403);
    const added = await host(act, extend);
    assert.equal(added.prompt, undefined);
    assert.equal(added.state.agent.challenge.limit, 20);
    await host(act, extend, 409);
    await host(act, { ...extend, previousLimit: 20 }, 409);
    const resumed = await host(act, claim);
    assert.ok(resumed.prompt);
    assert.equal(resumed.state.agent.challenge.used, 11);
    const ended = await host(play, { type: "end", revision: 4 });
    assert.equal(ended.state.winner, "ended");
    await host(act, claim, 409);
    late.resolve({ request: claim.request, revision: 4, point: shortlist([111]).choices[0] });
    const final = await black(path);
    checkPublic(final);
    assert.deepEqual(final.state.moves, [111]);
    assert.equal(final.state.winner, "ended");
  } finally {
    reply.resolve(null);
    await server.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("挑战邀请签发失败或撤销后不占用棋手，撤销后不可入座", async () => {
  const failure = fixture(unreachable);
  try {
    await failure.black("", challenge, 502);
    assert.deepEqual(failure.rooms.activeAgents(), []);
  } finally {
    await failure.close();
  }
  const server = challengeServer(unreachable);
  try {
    const { state } = await server.host("", challenge);
    await server.apply("prepare");
    await server.host("/" + state.id + "/play", { type: "end", revision: 0 });
    await server.apply("commit", invited, 403);
    assert.equal((await server.apply("resume")).ok, false);
    assert.notEqual((await server.host("", challenge)).state.id, state.id);
  } finally {
    await server.close();
  }
});

Deno.test("Skill 发现校验来源、版本与下一次 UI 对话设置", () => {
  const pikg = {
    app_id: "gomoku-skill.lurenpluto.bns.did",
    version: "0.1.0",
    pikg_digest: "sha256:f7a6fb62e19d1e613393a451b3bbe6613415f1f031c95d5e4c41eb6f7c33f608",
  };
  const installed = { name: "gomoku", kind: "work", enabled: true, scope: "ui", install: { pikg } };
  const ui = { names: ["ui_core", "gomoku"] };
  assert.equal(skillStatus(null, ui), "unknown");
  assert.equal(skillStatus([], ui), "missing");
  assert.equal(skillStatus([installed], null), "unknown");
  assert.equal(skillStatus([installed], { names: ["ui_core"] }), "not_selected");
  assert.equal(skillStatus([{ ...installed, enabled: false }], ui), "disabled");
  assert.equal(skillStatus([installed, installed], ui), "mismatch");
  for (const change of [{ app_id: "unknown" }, { version: "0.2.0" }, { pikg_digest: "other" }]) {
    assert.equal(
      skillStatus([{ ...installed, install: { pikg: { ...pikg, ...change } } }], ui),
      "mismatch",
    );
  }
  assert.equal(skillStatus([installed], ui), "configured");
  assert.throws(() => skillOwner("user/gomoku/alice/moves"));
  assert.throws(() => skillOwner("user/gomoku.lurenpluto.bns.did/a/b/moves"));
});

Deno.test("Skill 首次只发棋谱，缺少标记不采纳，补全重发与下一手分别验证", async () => {
  let response: unknown;
  const server = fixture(() => Promise.resolve(response));
  try {
    const { black } = server;
    await black("/agents?skill=elsewhere", undefined, 403);
    await black("/agents?skill=readonly.zone.invalid", undefined, 403);
    assert.equal((await black("/agents?skill=" + agentId)).status, "unknown");
    await black("", { ...options, skill: "true" }, 400);
    const { id, path, claim, valid } = await open(server, true);
    const act = path + "/agent";
    const room = server.rooms.get(id);
    assert.equal(room.agent!.skill, skillVersion);
    const marked = { ...valid, skill: skillMarker };
    assert.equal(validateMove(marked, room), valid.point);
    for (
      const change of [{ skill: "old" }, { request: "stale" }, { extra: 1 }, { point: 112 }, {
        revision: 1,
      }]
    ) {
      assert.throws(() => validateMove({ ...marked, ...change }, room), InvalidReply);
    }
    response = valid;
    const first = await black(act, claim);
    assert.equal(first.promptMode, "skill");
    const lines = first.prompt.split("\n");
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]).owner, owner);
    assert.doesNotMatch(first.prompt, /pine-1|bucket|15×15|--if-absent/);
    assert.equal((await black(path)).state.agent.pending.error, "skill");
    const retry = await black(act, { ...claim, op: "retry" });
    const request = retry.state.agent.pending.request;
    assert.notEqual(request, claim.request);
    assert.equal(retry.promptMode, "full");
    assert.match(retry.prompt, /buckyos bucket put/);
    assert.ok(retry.prompt.startsWith("松间五子棋 / gomoku / "));
    assert.equal(JSON.parse(retry.prompt.split("\n")[1]).owner, owner);
    assert.equal(validateMove({ ...marked, request }, server.rooms.get(id)), valid.point);
    assert.throws(() => validateMove({ ...marked, request, skill: "unknown" }, server.rooms.get(id)), InvalidReply);
    assert.equal(validateMove({ ...valid, request }, server.rooms.get(id)), valid.point);
    await black(act, { ...claim, op: "local", request });
    const { state } = await black(path + "/play", { type: "move", point: 0, revision: 3 });
    assert.equal(state.agent.results[0].skill, undefined);
    response = {
      point: shortlist(state.moves).choices[0],
      request: state.agent.pending.request,
      revision: 4,
      skill: skillMarker,
    };
    const next = await black(act, { ...claim, request: state.agent.pending.request, revision: 4 });
    assert.equal(next.promptMode, "skill");
    const result = (await black(path)).state;
    assert.equal(result.moves.length, 4);
    assert.equal(result.agent.results[1].skill, skillVersion);
  } finally {
    await server.close();
  }
});

Deno.test("双标签只领取一次，写入者错误暂停，重发令旧请求失效，本地代下后忽略迟到落点", async () => {
  const later = Promise.withResolvers<unknown>();
  let calls = 0;
  const server = fixture((_key, agent) => {
    assert.equal(agent, agentId);
    if (++calls === 1) return Promise.reject(new InvalidReply("writer"));
    return later.promise;
  });
  try {
    const { black } = server;
    const { path, claim, valid } = await open(server);
    const act = path + "/agent";
    const responses = await Promise.all([black(act, claim), black(act, claim)]);
    assert.equal(responses.filter((r) => r.prompt).length, 1);
    assert.equal((await black(path)).state.agent.pending.error, "writer");
    const retry = await black(act, { ...claim, op: "retry" });
    const request = retry.state.agent.pending.request;
    assert.notEqual(request, claim.request);
    await black(act, { ...claim, op: "retry" }, 409);
    const local = await black(act, { ...claim, op: "local", request });
    assert.equal(local.trace.agent.source, "local");
    assert.equal(local.trace.agent.attempt, 2);
    later.resolve({ ...valid, request });
    await delay(5);
    assert.deepEqual((await black(path)).state.moves, [112, shortlist([112]).choices[0]]);
    assert.equal(calls, 2);
    const next = await black(path + "/play", { type: "move", point: 0, revision: 3 });
    assert.equal(next.state.agent.pending.attempt, 1);
    assert.equal(next.state.agent.results.length, 1);
  } finally {
    later.resolve(null);
    await server.close();
  }
});

Deno.test("普通对战及超时重发兼容已加载的手册，仍校验账号、请求、棋局版本与合法落点", async () => {
  const answer = Promise.withResolvers<unknown>();
  const server = fixture(() => answer.promise);
  try {
    const { id, path, claim, valid } = await open(server);
    const { black, rooms } = server;
    const first = await black(path + "/agent", claim);
    const initial = rooms.get(id);
    const header = "松间五子棋 / gomoku / " + id.slice(0, 8) + " / 第 2 手";
    assert.ok(first.prompt.startsWith(header));
    assert.equal(JSON.parse(first.prompt.split("\n")[1]).owner, owner);
    assert.throws(() => instruction(initial, "user/gomoku.lurenpluto.bns.did/other/moves"), /房主账号/);
    assert.equal(validateMove(valid, initial), valid.point);
    assert.equal(validateMove({ ...valid, skill: skillMarker }, initial), valid.point);
    for (const extra of [
      { skill: null }, { skill: "other" }, { skill: skillMarker, owner },
      { skill: skillMarker, point: 112 }, { skill: skillMarker, revision: 1 },
      { skill: skillMarker, request: "old" },
    ]) assert.throws(() => validateMove({ ...valid, ...extra }, initial), InvalidReply);
    initial.agent!.pending!.error = "timeout";
    rooms.save(initial);
    const retry = await black(path + "/agent", { ...claim, op: "retry" });
    assert.equal(retry.promptMode, "full");
    assert.ok(retry.prompt.startsWith(header));
    assert.doesNotMatch(retry.prompt, /pine-1/);
    const turn = JSON.parse(retry.prompt.split("\n")[1]);
    assert.deepEqual(turn.moves, [112]);
    assert.equal(turn.owner, owner);
    assert.notEqual(turn.request, valid.request);
    assert.equal(turn.revision, valid.revision);
    assert.ok(!retry.prompt.includes(valid.request));
    answer.resolve({ ...valid, request: turn.request, skill: skillMarker });
    const { state } = await black(path + "?after=2");
    assert.deepEqual(state.moves, [112, valid.point]);
    assert.equal(state.agent.results[0].attempt, 2);
    assert.equal(state.agent.results[0].skill, undefined);
  } finally {
    answer.resolve(null);
    await server.close();
  }
});

Deno.test("Agent 仅在连续且上手已采纳时沿用规则，重发必带本手命令", async () => {
  let response: unknown;
  const server = fixture(() => Promise.resolve(response));
  try {
    const { id, path, claim, valid } = await open(server);
    const { black } = server;
    const act = path + "/agent";
    response = valid;
    const first = await black(act, { ...claim, previousAttempt: 1 });
    assert.equal(first.promptMode, "full");
    assert.ok(first.prompt.includes(claim.request + ".json"));
    assert.ok(!first.prompt.includes(id));
    const { state } = await black(path + "/play", { type: "move", revision: 3, point: 0 });
    const room = server.rooms.get(id);
    for (const prior of [undefined, null, "1", 0, 2]) {
      assert.equal(instruction(room, "user/gomoku/alice/moves", prior).promptMode, "full");
    }
    const next = {
      op: "claim",
      request: state.agent.pending.request,
      revision: 4,
      previousAttempt: 1,
    };
    const brief = await black(act, next);
    assert.equal(brief.promptMode, "compact");
    const [header, body, extra] = brief.prompt.split("\n");
    assert.ok(header.includes(id.slice(0, 8)));
    assert.equal(extra, undefined);
    assert.deepEqual(JSON.parse(body), {
      moves: [112, valid.point, 0],
      choices: shortlist(state.moves).choices,
      request: next.request,
      revision: 4,
      owner,
    });
    assert.ok(header.startsWith("松间五子棋 / gomoku / "));
    assert.equal((await black(path)).state.agent.pending.error, "invalid");
    const retry = await black(act, { ...next, op: "retry" });
    assert.equal(retry.promptMode, "full");
    assert.ok(retry.prompt.includes("buckyos bucket put"));
    assert.ok(retry.prompt.includes(retry.state.agent.pending.request + ".json"));
    assert.ok(!retry.prompt.includes(next.request));
    const moved = await black(act, {
      op: "local",
      revision: 4,
      request: retry.state.agent.pending.request,
    });
    const point = Array.from({ length: 225 }, (_, i) => i).find((i) => !moved.state.moves.includes(i));
    const after = await black(path + "/play", { type: "move", revision: 5, point });
    const recovered = await black(act, {
      op: "claim",
      revision: 6,
      request: after.state.agent.pending.request,
      previousAttempt: 2,
    });
    assert.equal(recovered.promptMode, "full");
  } finally {
    await server.close();
  }
});

Deno.test("认输后不接收在途 Agent 落子", async () => {
  const later = Promise.withResolvers<unknown>();
  const server = fixture(() => later.promise);
  try {
    const { path, claim, valid } = await open(server);
    await server.black(path + "/agent", claim);
    await server.black(path + "/play", { type: "resign", revision: 2 });
    later.resolve(valid);
    await delay(5);
    const { state } = await server.black(path);
    assert.equal(state.winner, "white");
    assert.deepEqual(state.moves, [112]);
    assert.equal(state.agent.pending, undefined);
  } finally {
    later.resolve(null);
    await server.close();
  }
});

for (const kind of ["standard", "skill", "timeout"]) {
  const timeout = kind === "timeout", skill = kind === "skill";
  Deno.test(
    "服务重启后 Agent " +
      (timeout ? "已超时不补发" : skill ? "保留 Skill 并从原请求恢复落子" : "从原请求恢复落子"),
    async () => {
      const dir = await Deno.makeTempDir();
      const file = dir + "/games.sqlite";
      let server = fixture(() => Promise.reject({ code: "no_such_key" }), file);
      try {
        const { id, path, claim, valid } = await open(server, skill);
        await server.black(path + "/agent", claim);
        if (timeout) {
          const room = server.rooms.get(id);
          room.agent!.pending!.sent = Date.now() - 120001;
          server.rooms.save(room);
        }
        await server.close();
        let reads = 0;
        server = fixture((key) => {
          reads++;
          assert.equal(key, "turns/" + claim.request + ".json");
          return Promise.resolve(skill ? { ...valid, skill: skillMarker } : valid);
        }, file);
        const { state } = await server.black(path);
        if (timeout) {
          assert.equal(state.agent.pending.error, "timeout");
          assert.equal((await server.black(path + "/agent", claim)).prompt, undefined);
          assert.equal(reads, 0);
        } else {
          assert.deepEqual(state.moves, [112, valid.point]);
          assert.equal(state.agent.results[0].source, "agent");
          assert.equal(state.agent.skill, skill ? skillVersion : undefined);
          assert.equal(state.agent.results[0].skill, state.agent.skill);
          assert.equal(reads, 1);
        }
      } finally {
        await server.close();
        await Deno.remove(dir, { recursive: true });
      }
    },
  );
}

Deno.test("悔棋和提前结束使待回传的 Agent 请求失效，允许再开同一棋手", async () => {
  const first = Promise.withResolvers<unknown>(), next = Promise.withResolvers<unknown>();
  let reply = first;
  const server = fixture(() => reply.promise);
  try {
    const { id, path, claim, valid } = await open(server);
    const { black } = server;
    const act = path + "/agent";
    await black(act, claim);
    const undone = await black(path + "/play", { type: "undo", revision: 2 });
    assert.equal(undone.state.agent.pending, undefined);
    await black(act, claim, 409);
    reply = next;
    const { state } = await black(path + "/play", { type: "move", point: 112, revision: 3 });
    const request = state.agent.pending.request;
    assert.notEqual(request, claim.request);
    const message = await black(act, { op: "claim", revision: 4, request, previousAttempt: 1 });
    assert.equal(message.promptMode, "full");
    first.resolve(valid);
    await delay(10);
    assert.equal((await black(path)).state.agent.pending.request, request);
    await black(path + "/play", { type: "end", revision: 4 });
    next.resolve({ ...valid, revision: 4, request });
    await delay(10);
    const ended = (await black(path)).state;
    assert.equal(ended.winner, "ended");
    assert.equal(ended.agent.pending, undefined);
    assert.deepEqual(ended.moves, [112]);
    assert.deepEqual(ended.agent.results, []);
    assert.notEqual((await black("", options)).state.id, id);
  } finally {
    first.resolve(null);
    next.resolve(null);
    await server.close();
  }
});
