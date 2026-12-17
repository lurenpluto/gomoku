import assert from "node:assert/strict";
import { create, join, play, Rooms } from "../app/game.ts";
import { serve } from "./support.ts";
import type { Platform } from "../app/platform.ts";

const owner = "alice", instance = "gomoku.example.bns.did@alice";
const selected = {
  id: "jarvis.alice.bns.did",
  name: "Jarvis",
  did: "did:bns:jarvis.alice",
  writable: false,
  main: true,
};
const unneeded = (): never => {
  throw Error("不应写入或调用模型");
};
const token = (extra = {}) =>
  "test." + btoa(JSON.stringify({
    iss: "verify-hub",
    token_use: "session",
    target_kind: "app",
    principal_kind: "app",
    sub: owner,
    appid: selected.id,
    app_owner_user_id: owner,
    app_instance_id: selected.id + "@alice",
    exp: Math.floor(Date.now() / 1000) + 1800,
    ...extra,
  })).replaceAll("=", "") + ".test";
const player = { id: owner, owner: true };
const friend = { id: "did:bns:bob", owner: false, share: "inv-secret" };
const game = (rooms: Rooms) => {
  const room = create(owner);
  room.share = friend.share;
  room.invitation = "https://private.invalid/invite";
  join(room, friend.id);
  play(room, player, { type: "move", point: 112, revision: 1 });
  play(room, friend, { type: "move", point: 97, revision: 2 });
  rooms.put(room);
  return room;
};
function setup(verify: Platform["verify"] = () => Promise.resolve(true)) {
  const rooms = new Rooms(":memory:", instance);
  const server = serve({
    rooms,
    platform: {
      owner,
      instance,
      zone: "zone.invalid",
      objectOrigin: "https://gomoku.zone.invalid",
      listModels: unneeded,
      chat: unneeded,
      issue: unneeded,
      verify: (value, target) =>
        target ? verify(value, target) : Promise.resolve(true),
      agents: {
        bucketId: "",
        list: () =>
          Promise.resolve([selected, {
            ...selected,
            id: "other",
            writable: true,
          }]),
        read: unneeded,
      },
    },
    kernel: {
      start: () => Promise.resolve(),
      publish: () => Promise.resolve("kmsg"),
      close: () => Promise.resolve(),
    },
  });
  const black = server.client(token({ principal_kind: "user" }));
  const guest = server.client(
    token({
      principal_kind: "user",
      restricted: true,
      resource_share: friend.share,
      resource_share_did: friend.id,
    }),
  );
  const a = game(rooms), b = game(rooms);
  const grant = async (id = a.id) =>
    (await black("/" + id + "/coach", {
      op: "grant",
      agentId: selected.id,
      revision: 3,
    })).coach.grant;
  async function object(
    id: string,
    path = "",
    status = 200,
    auth = token(),
    body?: unknown,
  ) {
    const response = await fetch(server.base + "/objects/rooms/" + id + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        ...(auth && { authorization: "Bearer " + auth }),
        cookie: "buckyos_session_token=" + token(),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return data;
  }
  return { rooms, black, guest, a, b, grant, object, close: server.close };
}

Deno.test("教练只读当前授权棋局，不能用玩家、访客、其他实例或无效凭据读取", async () => {
  const bad = token({ jti: "invalid" });
  const s = setup((t, target) => {
    assert.equal(target, selected.id + "@alice");
    return Promise.resolve(t !== bad);
  });
  const { a, b, black, guest, object, grant } = s;
  const path = "/" + a.id + "/coach";
  try {
    await object(a.id, "", 403);
    await guest(path, undefined, 403);
    await guest(path, { op: "grant", agentId: selected.id, revision: 3 }, 403);
    await black(path, { op: "grant", agentId: "unknown", revision: 3 }, 403);
    await black(path, { op: "grant", agentId: selected.id, revision: 2 }, 409);
    const g = await grant();
    assert.ok(g.expires <= Date.now() + 900000);
    assert.equal(g.agent.writable, false);
    await object(a.id, "", 403, "");
    await object(a.id, "", 403, bad);
    await object(b.id, "", 403);
    for (
      const invalid of [
        { exp: 1 },
        { appid: "other" },
        { sub: "other" },
        { iss: "other" },
        { app_owner_user_id: "bob" },
        { app_instance_id: instance },
        { target_kind: "system" },
        { principal_kind: "user" },
        { restricted: true },
        { resource_share: "share" },
        { external: true },
        { principal_kind: "agent", sub: "did:bns:other" },
        { token_use: "refresh" },
      ]
    ) await object(a.id, "/props/position", 403, token(invalid));
    await s.black("/" + a.id, undefined, 200);
    const pos = await object(
      a.id,
      "/props/position",
      200,
      token({ principal_kind: "agent", sub: selected.did }),
    );
    assert.match(pos.rules, /15×15/);
    assert.deepEqual(pos, {
      rules: pos.rules,
      id: a.id,
      revision: 3,
      ply: 2,
      moves: [112, 97],
      last: "H7",
      turn: "black",
      winner: null,
      resigned: false,
      line: [],
    });
    const card = await object(a.id);
    assert.equal(
      card.service[0].serviceEndpoint,
      "https://gomoku.zone.invalid/objects/rooms/" + a.id,
    );
    const profile = await object(a.id, "?type=profile");
    assert.deepEqual(Object.keys(profile.actions), ["review"]);
    assert.equal(profile.actions.review["x-buckyos:risk"], "read_only");
    for (
      const key of [
        a.secret,
        a.invitation,
        friend.share!,
        friend.id,
        selected.id,
        token(),
        g.id,
      ]
    ) {
      assert.ok(!JSON.stringify([card, profile, pos]).includes(key));
    }
    await object(a.id, "/methods/play", 404, token(), { method: "play" });
    assert.equal(s.rooms.get(a.id).revision, 3);
    assert.deepEqual((await guest("/" + a.id)).state.moves, [112, 97]);
    assert.equal((await guest("")).recent, undefined);
    assert.ok((await black(path)).coach.grant.counts.denied >= 12);
  } finally {
    await s.close();
  }
});

Deno.test("复盘只返回指定前缀，悔棋和版本变化后不能照旧提问，已结束棋局仍可读", async () => {
  const { a, black, grant, object, close } = setup();
  const path = "/" + a.id;
  try {
    const g = await grant();
    const question = {
      grant: g.id,
      op: "ask",
      topic: "review",
      revision: 3,
      ply: 1,
    };
    const { coach } = await black(path + "/coach", question);
    assert.ok(coach.prompt.includes("/objects/rooms/" + a.id));
    assert.doesNotMatch(coach.prompt, /"moves"|112,97|secret|Bearer|alice/);
    const review = (params: unknown, code = 200, extra = {}) =>
      object(a.id, "/methods/review", code, token(), {
        method: "review",
        params,
        ...extra,
      });
    const result = (await review({ revision: 3, ply: 1 })).result;
    assert.deepEqual(result.moves, [112]);
    assert.equal(result.turn, "white");
    assert.equal(result.last, "H8");
    assert.deepEqual((await review({ revision: 3, ply: 0 })).result.moves, []);
    for (const ply of [-1, 3, 1.5, "1"]) {
      await review({ revision: 3, ply }, 400);
    }
    await review({ revision: 3, ply: 1, point: 50 }, 400);
    await review({ revision: 3, ply: 1 }, 400, { method: "play" });
    await review({ revision: 3, ply: 1 }, 400, { obj_did: "did:bns:other" });
    await black(path + "/play", { type: "undo", revision: 3 });
    await review({ revision: 3, ply: 0 }, 409);
    await review({ revision: 3, ply: 2 }, 409);
    await black(path + "/coach", question, 409);
    assert.deepEqual((await object(a.id, "/props/position")).moves, []);
    await black(path + "/play", { type: "move", revision: 4, point: 111 });
    await black(path + "/play", { type: "end", revision: 5 });
    const summary = (await black(path + "/coach", {
      ...question,
      topic: "summary",
      revision: 6,
    })).coach;
    assert.match(summary.prompt, /总结本局/);
    assert.deepEqual((await black("")).recent, [{
      id: a.id,
      count: 1,
      winner: "ended",
    }]);
    assert.equal((await object(a.id, "/props/position")).winner, "ended");
  } finally {
    await close();
  }
});

Deno.test("换局、过期、撤销和并发验证均不能沿用旧的教练权限", async () => {
  const started = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<boolean>();
  let paused = false;
  const s = setup(() => {
    if (paused) {
      started.resolve();
      return resume.promise;
    }
    return Promise.resolve(true);
  });
  const { a, b, black, grant, object } = s;
  const path = "/" + a.id + "/coach";
  const now = Date.now;
  try {
    const one = await grant();
    await grant(b.id);
    await object(a.id, "", 403);
    const two = await grant();
    await black(path, { op: "revoke", grant: one.id }, 409);
    await black(path, {
      op: "ask",
      grant: one.id,
      revision: 3,
      topic: "suggest",
    }, 409);
    await object(b.id, "", 403);
    paused = true;
    const read = object(a.id, "/props/position", 403);
    await started.promise;
    await black(path, { op: "revoke", grant: two.id });
    resume.resolve(true);
    await read;
    paused = false;
    const current = await grant();
    Date.now = () => current.expires;
    await object(a.id, "", 403);
    assert.equal((await black(path)).coach.grant, null);
  } finally {
    Date.now = now;
    resume.resolve(false);
    await s.close();
  }
});

Deno.test("棋手正在代下时不再充当教练，开局时释放同一 Agent 的原授权", async () => {
  const { a, black, object, close } = setup();
  const request = { op: "grant", agentId: "other", revision: 3 };
  try {
    await black("/" + a.id + "/coach", request);
    const result = await black("", { opponent: "agent", agentId: "other" });
    await object(a.id, "", 403);
    await black("/" + result.state.id + "/coach", undefined, 403);
    await black("/" + a.id + "/coach", request, 409);
  } finally {
    await close();
  }
});
