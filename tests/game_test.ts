import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { create, join, play, Rooms, view } from "../app/game.ts";
import type { Platform } from "../app/platform.ts";
import { development } from "../dev.ts";
import { delay, players, serve } from "./support.ts";

const a = { id: "a", owner: true }, b = { id: "b", owner: false };
function run(points: number[]) {
  const room = create("a");
  join(room, "b");
  points.forEach((point, i) =>
    play(room, i % 2 ? b : a, { type: "move", revision: i + 1, point })
  );
  return room;
}

Deno.test("四向连五、长连、行尾不跨行、终局拒绝落子", () => {
  for (const step of [1, 15, 16, 14]) {
    const line = Array.from({ length: 5 }, (_, i) => 7 + i * step);
    const room = run([
      line[0],
      216,
      line[1],
      217,
      line[2],
      218,
      line[3],
      219,
      line[4],
    ]);
    assert.equal(room.winner, "black");
    assert.equal(join(room, b.id), false);
    assert.deepEqual(room.line, step === 14 ? line.reverse() : line);
    assert.throws(() =>
      play(room, b, { type: "move", revision: 10, point: 220 })
    );
  }
  assert.equal(run([12, 30, 13, 31, 14, 32, 15, 33, 16]).winner, null);
  assert.equal(run([0, 182, 1, 185, 3, 187, 4, 190, 5, 189, 2]).line.length, 6);
  assert.equal(run([0, 15, 4, 16, 8, 17, 12, 18, 21, 19]).winner, "white");
});

Deno.test("满盘和棋、空位和非整数坐标", () => {
  const stones = [...Array(225).keys()];
  const black = stones.filter((i) => (i % 15 + Math.floor(i / 15) * 2) % 4 < 2);
  const white = stones.filter((i) => !black.includes(i));
  assert.equal(
    run(black.flatMap((n, i) => i < white.length ? [n, white[i]] : [n])).winner,
    "draw",
  );
  const room = run([]);
  for (const point of [-1, 225, 0.1, NaN]) {
    assert.throws(() => play(room, a, { type: "move", point, revision: 1 }));
  }
  assert.equal(room.revision, 1);
});

Deno.test("SQLite 重开恢复、跨实例隔离、过期", async () => {
  const dir = await Deno.makeTempDir({ dir: "/tmp" });
  const file = dir + "/game.sqlite";
  try {
    const room = run([1, 7, 9]);
    let db = new Rooms(file, "s1");
    db.put(room);
    db.close();
    db = new Rooms(file, "s2");
    assert.throws(() => db.get(room.id));
    assert.deepEqual(db.active(b), []);
    db.close();
    db = new Rooms(file, "s1");
    assert.deepEqual(view(db.get(room.id), b).moves, [1, 7, 9]);
    assert.equal(db.active(b)[0].id, room.id);
    db.put({ ...room, expires: 0 });
    assert.deepEqual(db.active(b), []);
    assert.throws(() => db.get(room.id), /过期/);
    db.purge();
    assert.throws(() => db.get(room.id), /找不到/);
    db.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const version of [2, 3, 4, 5]) {
  Deno.test(`v${version} 规则、棋谱与计时只导入 v6 一次，旧库原样保留`, async () => {
    const dir = await Deno.makeTempDir();
    const file = dir + "/games.sqlite";
    try {
      const old = new DatabaseSync(file + `.v${version}.sqlite`);
      const room = run([10, 11, 12]);
      old.exec(
        "CREATE TABLE rooms(instance TEXT,id TEXT,expires INTEGER,data TEXT); CREATE TABLE history(instance TEXT,id TEXT,expires INTEGER,ply INTEGER,arrived INTEGER,started INTEGER,wait_ms INTEGER,decision TEXT,late TEXT); PRAGMA user_version=" + version,
      );
      old.prepare("INSERT INTO rooms VALUES(?,?,?,?)").run(
        "s",
        room.id,
        room.expires,
        JSON.stringify(room),
      );
      for (let i = 0; i <= 3; i++) {
        old.prepare("INSERT INTO history VALUES(?,?,?,?,?,?,NULL,NULL,NULL)").run(
          "s",
          room.id,
          room.expires,
          i,
          i * 1200,
          i * 1200,
        );
      }
      old.close();
      let db = new Rooms(file, "s");
      try {
        const game = db.get(room.id);
        assert.deepEqual(game, JSON.parse(JSON.stringify(room)));
        assert.deepEqual(db.state(game, a).clock.times, [1200, 1200, 1200]);
        play(game, b, { type: "undo", revision: 4 });
        db.put(game);
      } finally {
        db.close();
      }
      db = new Rooms(file, "s");
      try {
        assert.deepEqual(db.get(room.id).moves, [10]);
      } finally {
        db.close();
      }
      const original = new DatabaseSync(file + `.v${version}.sqlite`, { readOnly: true });
      assert.equal(
        original.prepare("SELECT data FROM rooms").get()!.data,
        JSON.stringify(room),
      );
      original.close();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("入座前不计时，双方逐手用时相同，重开与认输保留记录，旧局不补造时间", async () => {
  const dir = await Deno.makeTempDir({ dir: "/tmp" });
  const file = dir + "/game.sqlite";
  let db = new Rooms(file, "owner");
  try {
    const room = create(a.id);
    db.put(room);
    assert.equal(db.state(room, a).clock.activeMs, null);
    join(room, b.id);
    db.put(room);
    await delay(20);
    db.put(room);
    assert.ok(db.state(room, b).clock.activeMs! >= 15);
    const arrived = Date.now();
    await delay(45);
    play(room, a, { type: "move", point: 112, revision: 1 });
    db.put(room, arrived);
    const time = db.state(room, b).clock.times[0]!;
    assert.ok(time >= 15);
    const control = db.state(room, a).clock;
    assert.deepEqual(control.times, [time]);
    db.close();
    db = new Rooms(file, "owner");
    assert.deepEqual(db.state(db.get(room.id), b).clock.times, [time]);
    await delay(11);
    play(room, b, { type: "move", point: 111, revision: 2 });
    db.put(room);
    play(room, a, { type: "resign", revision: 3 });
    db.put(room);
    const ended = db.state(room, b).clock;
    assert.equal(ended.activeMs, null);
    assert.equal(ended.times.length, 2);
    assert.ok(ended.times[1]! >= 10);
    const old = run([0, 1, 2]);
    db.put(old);
    assert.deepEqual(db.state(old, a).clock.times, [null, null, null]);
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("单席邀请、HTTP 长轮询、抢座、越权、重复落子、认输", async () => {
  const server = serve();
  try {
    const { black, white, path, secret } = await players(server);
    const third = server.client("c");
    await third(path, undefined, 403);
    await third(path + "/join", { secret: "bad" }, 403);
    await black(path + "/join", { secret }, 403);
    await black(path + "/play", { type: "move", revision: 0, point: 4 }, 409);
    const watch = black(path + "?via=http&after=0");
    await delay(35);
    const entry = await white(path + "/join", { secret });
    assert.equal(entry.state.me, "white");
    assert.equal(entry.state.invitation, undefined);
    assert.equal((await watch).source, "http");
    await third(path + "/join", { secret }, 409);
    await third(path + "/play", { type: "move", revision: 1, point: 8 }, 403);
    await white(path + "/play", { type: "move", revision: 1, point: 8 }, 409);
    await black(path + "/play", { type: "move", revision: 1, point: 8 });
    await black(path + "/play", { type: "move", revision: 1, point: 8 }, 409);
    await white(path + "/play", { type: "move", revision: 2, point: 8 }, 409);
    const result = await white(path + "/play", { type: "resign", revision: 2 });
    assert.equal(result.state.winner, "black");
    assert.equal((await black(path)).state.revision, 3);
    await black(path + "/play", { type: "move", revision: 3, point: 9 }, 409);
  } finally {
    await server.close();
  }
});

Deno.test("找回对局仅含当前身份未结束的棋局，等待入座的邀请排在后面", async () => {
  const server = serve();
  try {
    const { black, white, path, secret } = await players(server);
    assert.deepEqual((await white("")).rooms, []);
    assert.equal((await black("")).rooms[0].waiting, true);
    const { state } = await white(path + "/join", { secret });
    await black(path + "/play", { type: "move", point: 16, revision: 1 });
    const waiting = (await black("", {})).state;
    assert.deepEqual(
      (await black("")).rooms.map((game: { id: string }) => game.id),
      [state.id, waiting.id],
    );
    const found = await white("");
    assert.deepEqual(found.rooms, [{
      id: state.id,
      revision: 2,
      me: "white",
      turn: "white",
      count: 1,
      waiting: false,
      expires: state.expires,
    }]);
    assert.deepEqual((await server.client("c")("")).rooms, []);
    assert.deepEqual((await white("/" + found.rooms[0].id)).state.moves, [16]);
    await white(path + "/play", { type: "resign", revision: 2 });
    assert.deepEqual((await white("")).rooms, []);
    assert.equal((await black("")).rooms.length, 1);
  } finally {
    await server.close();
  }
});

Deno.test("WebSocket 双向下棋、票据只能用一次、断线补齐", async () => {
  const server = serve();
  try {
    const { black, white, path, secret } = await players(server);
    await white(path + "/join", { secret });
    const { ticket } = await black(path + "/ticket", {});
    const url = server.base + "/api/rooms" + path + "/socket";
    const ws = new WebSocket(url.replace("http", "ws"), ticket);
    const next = () =>
      new Promise<MessageEvent>((resolve) => ws.onmessage = resolve).then((e) =>
        JSON.parse(e.data)
      );
    assert.equal((await next()).state.revision, 1);
    const bad = await fetch(url, {
      headers: { "sec-websocket-protocol": ticket },
    });
    await bad.text();
    assert.equal(bad.status, 403);
    ws.send(JSON.stringify({ type: "move", revision: 1, point: 110 }));
    const firstMove = await next();
    assert.deepEqual(firstMove.state.moves, [110]);
    assert.equal(firstMove.trace.transport, "ws");
    assert.equal(firstMove.trace.side, "black");
    assert.ok(firstMove.notifyMs >= 0);
    const opponent = next();
    const reply = await white(path + "/play", {
      type: "move",
      revision: 2,
      point: 111,
    });
    const delivered = await opponent;
    assert.deepEqual(delivered.state.moves, [110, 111]);
    assert.deepEqual(delivered.trace, reply.trace);
    assert.notEqual(delivered.trace.traceId, firstMove.trace.traceId);
    assert.equal(delivered.trace.side, "white");
    assert.equal(delivered.trace.transport, "http");
    assert.equal(delivered.source, "ws");
    const closed = new Promise((resolve) => ws.onclose = resolve);
    ws.close();
    await closed;
    await black(path + "/play", { type: "move", revision: 3, point: 112 });
    assert.deepEqual((await black(path)).state.moves, [110, 111, 112]);
  } finally {
    await server.close();
  }
});

function token(sub: string, extra: Record<string, unknown> = {}) {
  return "test." +
    btoa(
      JSON.stringify({
        principal_kind: "user",
        sub,
        exp: Math.floor(Date.now() / 1000) + 300,
        ...extra,
      }),
    ).replaceAll("=", "") + ".test";
}

Deno.test("模拟 Verify Hub 和 Control Panel，含四种回调、重放、邀请会话隔离", async () => {
  const dev = development();
  let base = "", room = "", secret = "";
  const share = "inv-demo";
  async function callback(
    operation: string,
    did = "did:bns:bob",
    key = secret,
    status = 200,
  ) {
    const r = await fetch(base + "/sdk/appservice/resource-share/callback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operation,
        did,
        resource_id: room,
        callback_secret: key,
        invite_id: share,
      }),
    });
    const data = await r.json();
    assert.equal(r.status, status);
    return data;
  }
  let simulateResume = false;
  const fake: Platform = {
    owner: "alice",
    instance: "gomoku.test@alice",
    zone: "test.invalid",
    listModels: () => {
      throw Error("好友对局不应读取模型");
    },
    chat: () => {
      throw Error("好友对局不应请求模型");
    },
    async verify(t) {
      if (simulateResume) {
        await delay(15);
        await callback("resume");
      }
      return t !== "invalid";
    },
    async issue(q) {
      room = String(q.resource_id);
      secret = String(q.callback_secret);
      assert.equal(q.return_path, "/room/" + room);
      assert.deepEqual(q.audience, { kind: "directed", did: "did:bns:bob" });
      const inspect = await callback("inspect");
      assert.equal(inspect.sharer, "alice");
      assert.deepEqual(inspect.methods, { did_login: true, oauth: true, password: true });
      return {
        invite_id: share,
        url: "https://test.invalid/sso/share/" + share,
      };
    },
  };
  const server = serve({
    rooms: dev.rooms,
    kernel: dev.kernel,
    platform: fake,
  });
  base = server.base;
  try {
    const owner = server.client(token("alice"));
    await server.client("invalid")("", {}, 401);
    await server.client(token("alice", { restricted: true }))("", {}, 403);
    await server.client(token("alice", { principal_kind: "app" }))("", {}, 401);
    await server.client(token("alice", { exp: 1 }))("", {}, 401);
    const res = await owner("", { did: "did:bns:bob" });
    assert.equal(
      res.state.invitation,
      "https://test.invalid/sso/share/inv-demo",
    );
    const guest = server.client(
      token("bob", {
        restricted: true,
        resource_share: share,
        resource_share_did: "did:bns:bob",
      }),
    );
    const path = "/" + room;
    await guest("", {}, 403);
    assert.deepEqual(await guest(""), { canCreate: false, rooms: [] });
    assert.equal((await owner("")).canCreate, true);
    await server.client("invalid")("", undefined, 401);
    await guest(path, undefined, 403);
    await guest(path + "/join", { secret }, 403);
    await callback("prepare", undefined, "0".repeat(72), 403);
    await callback("commit", undefined, secret, 403);
    await callback("prepare");
    assert.equal((await callback("resume")).ok, false);
    await callback("commit");
    await callback("commit");
    assert.equal((await callback("resume")).ok, true);
    await callback("prepare", "did:bns:eve", secret, 403);
    assert.equal((await guest(path)).state.me, "white");
    const list = await guest("");
    assert.equal(list.canCreate, false);
    assert.deepEqual(list.rooms, [{
      id: room,
      revision: 1,
      me: "white",
      turn: "black",
      count: 0,
      waiting: false,
      expires: res.state.expires,
    }]);
    for (
      const [id, did] of [["inv-other", "did:bns:bob"], [share, "did:bns:eve"]]
    ) {
      const outsider = server.client(
        token("bob", { resource_share: id, resource_share_did: did }),
      );
      assert.deepEqual(await outsider(""), { canCreate: false, rooms: [] });
    }
    await server.client(
      token("bob", {
        resource_share: "inv-other",
        resource_share_did: "did:bns:bob",
      }),
    )(path, undefined, 403);
    await owner(path + "/play", { type: "move", revision: 1, point: 5 });
    simulateResume = true;
    const { trace } = await guest(path + "/play", {
      type: "move",
      revision: 2,
      point: 6,
    });
    assert.equal(trace.revision, 3);
    assert.equal(trace.side, "white");
    assert.equal(trace.action, "move");
    assert.ok(trace.authMs >= 10 && trace.serverMs >= trace.authMs);
    assert.ok(trace.commitMs >= 0);
    assert.ok(Math.abs(Date.parse(trace.receivedAt) - Date.now()) < 5000);
    assert.equal(trace.resumeWindow.count, 1);
    assert.equal(trace.resumeWindow.concurrent, false);
    assert.ok(trace.resumeWindow.firstAfterMs >= 10);
    assert.ok(trace.resumeWindow.handlerMs >= 0);
    assert.ok(!JSON.stringify(trace).includes(secret));
    assert.doesNotMatch(JSON.stringify(trace), /did:|inv-demo|session|token/);
    simulateResume = false;
    const caughtUp = await owner(path + "?via=http&after=2");
    assert.deepEqual(caughtUp.trace, trace);
    assert.equal(caughtUp.source, "snapshot");
    assert.equal(caughtUp.notifyMs, undefined);
    assert.ok(caughtUp.sinceCommitMs >= 0);
    assert.ok(caughtUp.poll.authMs >= 0);
    const snapshot = await owner(path);
    assert.deepEqual(snapshot.state.moves, [5, 6]);
    assert.equal(snapshot.trace, undefined);
    assert.equal(snapshot.poll.resumeWindow, undefined);
    await guest(path + "/play", { type: "undo", revision: 3 });
    await owner(path + "/play", { type: "end", revision: 4 });
    assert.equal((await callback("resume")).ok, true);
    assert.equal((await guest(path)).state.winner, "ended");
    await callback("prepare", undefined, secret, 403);
    await callback("commit", undefined, secret, 403);
    await callback("inspect", undefined, secret, 403);
  } finally {
    await server.close();
  }
});

Deno.test("内核不可用时明确报告，不把 HTTP 回退算成内核成功", async () => {
  const server = serve(development(":memory:", "http://127.0.0.1:1/kapi"));
  try {
    const { black, path } = await players(server);
    await black(path + "?via=kernel", undefined, 503);
    assert.equal((await black(path)).source, "snapshot");
  } finally {
    await server.close();
  }
});
Deno.test("同时接受邀请，不允许较慢的请求覆盖已入座的白方", async () => {
  const server = serve();
  const unlock = Promise.withResolvers<void>();
  try {
    const { white, path, secret } = await players(server);
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"secret":"'));
        await unlock.promise;
        controller.enqueue(new TextEncoder().encode(secret + '"}'));
        controller.close();
      },
    });
    const slow = fetch(server.base + "/api/rooms" + path + "/join", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gomoku": "1",
        "x-player": "c".repeat(48),
      },
      body,
    });
    await delay(40);
    await white(path + "/join", { secret });
    unlock.resolve();
    const response = await slow;
    await response.text();
    assert.equal(response.status, 409);
    assert.equal((await white(path)).state.me, "white");
  } finally {
    unlock.resolve();
    await server.close();
  }
});

Deno.test("内核确认较晚时，新版快照不冒用上一步的通知来源", async () => {
  const sent = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();
  const server = serve({
    ...development(),
    kernel: {
      async start() {},
      async publish() {
        sent.resolve();
        await unlock.promise;
        return "kevent+kmsg" as const;
      },
      async close() {},
    },
  });
  try {
    const { black, white, path, secret } = await players(server);
    await white(path + "/join", { secret });
    const pending = white(path + "?via=kernel&after=1");
    await delay(30);
    await black(path + "/play", { type: "move", revision: 1, point: 0 });
    await sent.promise;
    const { trace } = await white(path + "/play", {
      type: "move",
      revision: 2,
      point: 1,
    });
    unlock.resolve();
    const update = await pending;
    assert.equal(update.state.revision, 3);
    assert.equal(update.source, "snapshot");
    assert.deepEqual(update.trace, trace);
    assert.equal(update.notifyMs, undefined);
    assert.ok(update.poll.waitMs >= 0);
  } finally {
    unlock.resolve();
    await server.close();
  }
});

Deno.test("未入座的邀请可以撤销，零手对局任一方可提前结束，双方列表同步移除", async () => {
  const server = serve();
  try {
    const { black, white, path, secret } = await players(server);
    const stranger = server.client("c");
    await stranger(path + "/play", { type: "end", revision: 0 }, 403);
    const cancelled = await black(path + "/play", { type: "end", revision: 0 });
    assert.equal(cancelled.state.winner, "ended");
    assert.equal(cancelled.state.invitation, undefined);
    assert.equal(cancelled.state.waiting, false);
    await white(path + "/join", { secret }, 409);
    assert.deepEqual((await black("")).rooms, []);
    const next = await players(server);
    await white(next.path + "/join", { secret: next.secret });
    await black(next.path + "/play", { type: "end", revision: 0 }, 409);
    const version = (await white("")).rooms[0].revision;
    const close = await white(next.path + "/play", {
      type: "end",
      revision: version,
    });
    assert.equal(close.trace.action, "end");
    assert.equal(close.state.resigned, false);
    assert.equal(close.state.clock.activeMs, null);
    assert.equal((await black(next.path)).state.winner, "ended");
    assert.deepEqual((await black("")).rooms, []);
    assert.deepEqual((await white("")).rooms, []);
    for (const type of ["move", "undo", "resign", "end"]) {
      await black(next.path + "/play", { type, revision: 2, point: 2 }, 409);
    }
  } finally {
    await server.close();
  }
});

Deno.test("1 至 3 次独立额度、悔棋回到自己落子前、未落子和过期版本不扣次数", async () => {
  const server = serve();
  try {
    const black = server.client("a"), white = server.client("b");
    for (const undoLimit of [0, 4, "2", null, 1.5]) {
      await black("", { undoLimit }, 400);
    }
    for (const limit of [1, 2, 3]) {
      const { state } = await black("", { undoLimit: limit });
      const path = "/" + state.id;
      const playPath = path + "/play";
      await white(path + "/join", { secret: state.invitation.split("=")[1] });
      await black(playPath, { type: "undo", revision: 1 }, 409);
      let rev = 1;
      for (let n = limit; n > 0; n--) {
        await black(playPath, { type: "move", point: 112, revision: rev++ });
        await white(playPath, { type: "undo", revision: rev }, 409);
        await white(playPath, { type: "move", point: 113, revision: rev++ });
        await black(playPath, { type: "undo", revision: rev - 1 }, 409);
        await server.client("c")(
          playPath,
          { type: "undo", revision: rev },
          403,
        );
        const undo = await white(playPath, { type: "undo", revision: rev++ });
        assert.deepEqual(undo.state.moves, [112]);
        assert.equal(undo.state.clock.times.length, 1);
        assert.equal(undo.state.turn, "white");
        assert.deepEqual(undo.state.undo, {
          limit,
          black: n,
          white: n - 1,
          count: 0,
        });
        await white(playPath, { type: "move", point: 114, revision: rev++ });
        assert.equal((await black(path)).state.undo.count, 2);
        const result = await black(playPath, { type: "undo", revision: rev++ });
        assert.deepEqual(result.state.moves, []);
        assert.deepEqual(result.state.clock.times, []);
        assert.equal(result.state.turn, "black");
        assert.equal(result.state.revision, rev);
        assert.deepEqual(result.state.undo, {
          limit,
          black: n - 1,
          white: n - 1,
          count: 0,
        });
      }
      await black(playPath, { type: "move", point: 112, revision: rev++ });
      await white(playPath, { type: "move", point: 113, revision: rev++ });
      await black(playPath, { type: "undo", revision: rev, undoLimit: 3 }, 409);
      await white(playPath, { type: "undo", revision: rev }, 409);
    }
  } finally {
    await server.close();
  }
});

Deno.test("0.5.1 原局、Agent 局和棋钟只导入一次，悔棋和提前结束重启后仍有效", async () => {
  const dir = await Deno.makeTempDir({ dir: "/tmp" });
  const file = dir + "/gomoku.sqlite";
  try {
    const room = run([10, 11, 12]);
    const oldAgent = {
      ...run([]),
      guest: "system:agent",
      agent: {
        opponent: { id: "jarvis" },
        sequence: 0,
        waitMs: 60000,
        results: [],
      },
    };
    for (
      const [suffix, game] of [["", room], [
        ".agents.sqlite",
        oldAgent,
      ]] as const
    ) {
      const old = new DatabaseSync(file + suffix);
      old.exec(
        "CREATE TABLE rooms(instance TEXT,id TEXT,expires INTEGER,data TEXT); PRAGMA user_version=1",
      );
      old.prepare("INSERT INTO rooms VALUES(?,?,?,?)").run(
        "s",
        game.id,
        game.expires,
        JSON.stringify({ ...game, rules: undefined }),
      );
      old.close();
    }
    const turns = new DatabaseSync(file + ".turns.sqlite");
    turns.exec(
      "CREATE TABLE history(instance TEXT,id TEXT,expires INTEGER,ply INTEGER,arrived INTEGER,started INTEGER,wait_ms INTEGER,decision TEXT,late TEXT); PRAGMA user_version=1",
    );
    for (let i = 0; i <= 3; i++) {
      turns.prepare("INSERT INTO history VALUES(?,?,?,?,?,?,NULL,NULL,NULL)")
        .run("s", room.id, room.expires, i, 1000 * i, 1000 * i);
    }
    turns.close();
    let db = new Rooms(file, "s");
    try {
      assert.equal(db.active(a).length, 2);
      const old = db.get(room.id);
      assert.deepEqual(db.state(old, a).clock.times, [1000, 1000, 1000]);
      assert.equal(db.activeAgents()[0].id, oldAgent.id);
      play(old, b, { type: "undo", revision: 4 });
      db.put(old);
      const agent = db.get(oldAgent.id);
      play(agent, a, { type: "end", revision: 1 });
      db.put(agent);
    } finally {
      db.close();
    }
    db = new Rooms(file, "s");
    try {
      assert.equal(db.activeAgents().length, 0);
      assert.equal(db.active(a).length, 1);
      const restored = db.get(room.id);
      assert.deepEqual(restored.moves, [10]);
      assert.deepEqual(view(restored, a).undo, {
        limit: 2,
        black: 2,
        white: 1,
        count: 1,
      });
      const clock = db.state(restored, b).clock;
      assert.deepEqual(clock.times, [1000]);
      assert.ok(clock.activeMs !== null && clock.activeMs < 5000);
      play(restored, b, { type: "move", point: 11, revision: 5 });
      db.put(restored);
      assert.ok(db.state(restored, b).clock.times[1]! < 5000);
    } finally {
      db.close();
    }
    const original = new DatabaseSync(file, { readOnly: true });
    assert.equal(
      original.prepare("PRAGMA user_version").get()?.user_version,
      1,
    );
    assert.deepEqual(
      JSON.parse(String(original.prepare("SELECT data FROM rooms").get()?.data))
        .moves,
      [10, 11, 12],
    );
    original.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
