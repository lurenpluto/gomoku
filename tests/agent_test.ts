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
function fixture(read: AgentBridge["read"], path = ":memory:") {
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
      issue: unreachable,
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
    assert.throws(() => validateMove({ ...marked, request }, server.rooms.get(id)), InvalidReply);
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
    });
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
