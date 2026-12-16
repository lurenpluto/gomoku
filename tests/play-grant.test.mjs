import assert from "node:assert/strict";
import { mkdtemp, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { owner } from "../scripts/deploy-ood.mjs";
import { gameAccess, withGameSession } from "../scripts/routing-ood.mjs";
import { authorizePlan, control, serveGrant, settings } from "../scripts/play-grant.mjs";

const tag = "a".repeat(64);
const token = (exp, fields) => "test." + Buffer.from(JSON.stringify({
  principal_kind: "user", sub: owner, exp, ...fields,
})).toString("base64url") + ".test";

test("使用分发版 SDK 登录五子棋并连续轮换两次，失败退出时仅注销最新会话", async (t) => {
  const target = { kind: "app", app_instance_id: "gomoku." + owner + ".bns.did@" + owner };
  const calls = [];
  const exp = Math.floor(Date.now() / 1000) + 900;
  const pair = (n) => ({ session_token: token(exp + n), refresh_token: "fixture-" + n });
  let n = 0;
  t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:3180/kapi/verify-hub");
    assert.equal(init.redirect, "error");
    const { sys, method, params } = JSON.parse(init.body);
    const result = (data) => Promise.resolve(Response.json({ result: data, sys: [sys[0]] }));
    calls.push(method);
    if (method === "login_by_password") {
      assert.deepEqual(params.target, target);
      assert.notEqual(params.password, "fixture-password");
      return result({ ...pair(n), user_info: { user_id: owner } });
    }
    if (method === "verify_token") {
      assert.deepEqual(params.expected_target, target);
      assert.equal(params.session_token, pair(n).session_token);
      return result(true);
    }
    assert.equal(params.refresh_token, pair(n).refresh_token);
    if (method === "refresh_token") return result(pair(++n));
    assert.equal(method, "logout");
    return result(true);
  });
  await assert.rejects(withGameSession(async (access) => {
    assert.equal(await access(), pair(0).session_token);
    assert.equal(await access(true), pair(1).session_token);
    assert.equal(await access(true), pair(2).session_token);
    throw Error("test interrupted");
  }, () => "fixture-password"), /test interrupted/);
  assert.deepEqual(calls, [
    "login_by_password", "verify_token", "refresh_token", "verify_token",
    "refresh_token", "verify_token", "logout",
  ]);
});

test("续期按需轮换，合并并发请求，核对目标实例，清理使用最新令牌", async () => {
  let now = 100000, calls = 0;
  const sessions = ["test-0"];
  const access = gameAccess(token(200), sessions, {
    refreshToken(input) {
      assert.equal(input.refresh_token, "test-" + calls);
      calls++;
      return { session_token: token(200 + calls * 900), refresh_token: "test-" + calls };
    },
    verifyToken(input) {
      assert.deepEqual(input.expected_target, {
        kind: "app", app_instance_id: "gomoku." + owner + ".bns.did@" + owner,
      });
      return input.session_token === token(200 + calls * 900);
    },
  }, () => now);
  assert.equal(await access(), token(200));
  assert.equal(calls, 0);
  now = 150000;
  assert.deepEqual(await Promise.all([access(), access(), access(true)]), Array(3).fill(token(1100)));
  assert.equal(calls, 1);
  now += 901000;
  assert.equal(await access(), token(2000));
  assert.equal(await access(true), token(2900));
  assert.deepEqual(sessions, ["test-3"]);
});

test("身份变化或验证失效后拒绝续用，避免重复交换旧令牌", async () => {
  for (const fields of [{ sub: "other" }, { restricted: true }, { principal_kind: "app" }, { sudo: true }, {}]) {
    let calls = 0;
    const access = gameAccess(token(200), ["test"], {
      refreshToken() {
        calls++;
        return { session_token: token(1000, fields), refresh_token: "new" };
      },
      verifyToken: () => Object.keys(fields).length > 0,
    }, () => 100000);
    await assert.rejects(access(true), /invalid_login/);
    await assert.rejects(access(), /invalid_login/);
    assert.equal(calls, 1);
  }
});

test("默认不开局，超限、重复参数及无批数的轮数配置拒绝", () => {
  assert.deepEqual(settings([]), { minutes: 30, batches: 0, turns: 1, autoTactics: false });
  for (const args of [["--minutes", "0"], ["--minutes", "1441"], ["--turns", "2"],
    ["--batches", "1", "--batches", "2"], ["--batches", "1", "--turns", "113"]]) {
    assert.throws(() => settings(args));
  }
});

async function local(plan, action, testRun) {
  const dir = await mkdtemp(join(tmpdir(), "play-test-"));
  const file = join(dir, "test.sock");
  const parent = new AbortController();
  const ready = Promise.withResolvers();
  const task = serveGrant(file, plan, action, parent.signal, ready.resolve);
  task.catch(ready.reject);
  try {
    const status = await ready.promise;
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await testRun((cmd) => control(file, cmd), status, task);
  } finally {
    parent.abort();
    await task;
    await rm(dir, { recursive: true, force: true });
  }
}

test("只读窗口只执行检查，拒绝开局和参数注入，停止后入口关闭", async () => {
  const seen = [];
  await local(settings([]), (cmd) => {
    seen.push(cmd);
    return "ok";
  }, async (send, state, task) => {
    assert.equal(state.remaining, 0);
    assert.ok((await send("run")).error);
    assert.ok((await send("run 4")).error);
    assert.equal((await send("check")).result, "ok");
    assert.deepEqual(seen, ["check"]);
    assert.ok((await send("stop")).stopping);
    await task;
    await assert.rejects(send("status"));
  });
});

test("固定测试方案，串行扣减，最后一批结束即关闭，仅返回摘要", async () => {
  const plan = { ...settings(["--batches", "2", "--turns", "3"]), group: tag };
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let calls = 0, checks = 0;
  const run = authorizePlan(plan, (force) => {
    assert.equal(force, true);
    checks++;
    return "secret";
  }, "test", () => ({ host: "test", version: "1" }), () => (path) => {
    assert.equal(path, "rooms/groups");
    return { groups: [{ id: tag, name: "private" }] };
  }, async (_, settings) => {
    assert.equal(settings.group, tag);
    assert.equal(settings.turns, 3);
    calls++;
    entered.resolve();
    await finish.promise;
    return "result";
  });
  await local(plan, run, async (send, state, task) => {
    assert.equal(state.maxRequests, 18);
    assert.doesNotMatch(JSON.stringify(await send("check")), /private|secret/);
    const first = send("run");
    await entered.promise;
    try {
      assert.ok((await send("run")).error);
      const active = await send("status");
      assert.equal(active.maxRequests, 9);
      assert.equal(active.busy, true);
      assert.doesNotMatch(JSON.stringify(active), /secret|private|a{64}/);
    } finally {
      finish.resolve();
    }
    assert.equal((await first).remaining, 1);
    assert.equal((await send("run")).remaining, 0);
    await task;
    await assert.rejects(send("run"));
    assert.equal(calls, 2);
    assert.equal(checks, 3);
  });
});

test("策略失效停止授权，不回退默认策略，错误不回显私密信息", async () => {
  const plan = { ...settings(["--batches", "3"]), group: tag };
  const run = authorizePlan(plan, () => "secret", "test", () => ({ host: "test" }),
    () => () => ({ groups: [] }), () => assert.fail());
  await local(plan, run, async (send, _state, task) => {
    const reply = await send("run");
    assert.ok(reply.error);
    assert.doesNotMatch(JSON.stringify(reply), /secret/);
    await task;
    await assert.rejects(send("run"));
  });
});

test("结束授权会中止在途测试，超时后入口关闭", async () => {
  const entered = Promise.withResolvers();
  await local(settings(["--batches", "1"]), (_command, abort) =>
    new Promise((_, reject) => {
      abort.addEventListener("abort", () => reject(Error("private")));
      entered.resolve();
    }), async (send, _state, task) => {
      const running = send("run");
      await entered.promise;
      assert.equal((await send("stop")).stopping, true);
      assert.doesNotMatch(JSON.stringify(await running), /private/);
      await task;
    });
  await local({ ...settings([]), minutes: 0.002 }, () => assert.fail(), async (send, _state, task) => {
    await task;
    await assert.rejects(send("status"));
  });
});
