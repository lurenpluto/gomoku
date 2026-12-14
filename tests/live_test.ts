import assert from "node:assert/strict";
import { delay, players, serve } from "./support.ts";
import { development } from "../dev.ts";
import { Kernel } from "../app/kernel.ts";

Deno.test("本机 NodeGateway 真实 kevent 唤醒和 kmsg 消费后才返回对局", async () => {
  const options = development();
  const server = serve(options);
  try {
    const { black, white, path, secret } = await players(server);
    await black(path + "?via=kernel");
    const times = [];
    for (let i = 0; i < 10; i++) {
      const waiting = i % 2 === 0 ? black : white;
      const by = i % 2 === 0 ? white : black;
      const response = waiting(path + "?via=kernel&after=" + i);
      await delay(45);
      const t = performance.now();
      const submitted = !i
        ? await by(path + "/join", { secret })
        : await by(path + "/play", {
          type: "move",
          revision: i,
          point: (i % 2 ? 105 : 120) + Math.floor((i - 1) / 2),
        });
      const update = await response;
      assert.equal(update.state.revision, i + 1);
      assert.equal(update.source, "kevent+kmsg");
      if (i) {
        assert.deepEqual(update.trace, submitted.trace);
        assert.equal(update.trace.revision, update.state.revision);
        assert.ok(
          update.notifyMs >= 0 && update.poll.waitMs >= update.notifyMs,
        );
        assert.equal(submitted.notifyMs, undefined);
      }
      times.push(Math.round(performance.now() - t));
    }
    assert.equal((await white(path)).state.winner, "black");
    console.log("从提交到另一端收到快照，ms", times);
  } finally {
    await server.close();
  }
});

Deno.test("本机 kmsg 在 kevent 发布丢失时补读并确认", async () => {
  const api = "http://127.0.0.1:3180/kapi";
  const kernel = new Kernel("gomoku.local", "gomokutest", api);
  const original = globalThis.fetch;
  try {
    await kernel.start();
    globalThis.fetch = (req, init) =>
      String(req) === api + "/kevent/publish"
        ? Promise.reject(Error("drop"))
        : original(req, init);
    assert.equal(await kernel.publish(), "kmsg");
  } finally {
    globalThis.fetch = original;
    await kernel.close();
  }
});

Deno.test("内核事件按新版本通知悔棋和提前结束，双方落子数可以回退", async () => {
  const server = serve();
  try {
    const { black, white, path, secret } = await players(server);
    await white(path + "/join", { secret });
    await black(path + "/play", { type: "move", point: 112, revision: 1 });
    await white(path + "/play", { type: "move", point: 111, revision: 2 });
    for (const [revision, type] of [[3, "undo"], [4, "end"]] as const) {
      const pending = white(path + "?via=kernel&after=" + revision);
      await delay(60);
      await black(path + "/play", { type, revision });
      const update = await pending;
      assert.equal(update.source, "kevent+kmsg");
      assert.equal(update.trace.action, type);
      assert.equal(update.state.revision, revision + 1);
      assert.deepEqual(update.state.moves, []);
      assert.equal(update.state.undo.black, 1);
      assert.equal(update.state.winner, type === "end" ? "ended" : null);
    }
  } finally {
    await server.close();
  }
});
