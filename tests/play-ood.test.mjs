import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { options, playGame } from "../scripts/play-ood.mjs";

test("默认每局一轮，轮数和开关需明确有效", () => {
  assert.deepEqual(options([]), { turns: 1, autoTactics: false });
  assert.deepEqual(options(["--turns", "8", "--tactics"]), { turns: 8, autoTactics: true });
  for (const bad of ["", "0", "113", "-1", "1.5", "1e1", "all"]) {
    assert.throws(() => options(["--turns", bad]));
  }
  assert.throws(() => options(["--tactics", "--tactics"]));
  assert.throws(() => options(["--unknown"]));
});

test("后台棋手通过真实 HTTP 接口对战，达到上限、额度不足或中断时只结束自己的新局", async () => {
  const root = process.env.BUCKYOS_TOOL_ROOT || "/opt/buckyos/libexec/buckyos-tool";
  const server = spawn(root + "/runtime/deno", [
    "run", "--allow-read=app", "--allow-env", "--allow-net=127.0.0.1", "tests/serve.ts",
  ], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const [line] = await Promise.race([
      once(server.stdout, "data"),
      once(server, "exit").then(() => { throw Error("测试服务提前退出"); }),
    ]);
    const port = line.toString().trim().split(" ")[1];
    assert.match(port, /^\d+$/);
    const token = "test." + Buffer.from(JSON.stringify({
      principal_kind: "user", sub: "alice", exp: Math.floor(Date.now() / 1000) + 300,
    })).toString("base64url") + ".test";
    const api = async (path, data, abort) => {
      const response = await fetch("http://127.0.0.1:" + port + "/api/" + path, {
        method: data ? "POST" : "GET",
        headers: {
          "Content-Type": "application/json", "X-Gomoku": "1", Authorization: "Bearer " + token,
        },
        body: JSON.stringify(data),
        signal: abort ? AbortSignal.any([abort, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
      });
      assert.ok(response.ok, path + " " + response.status);
      return response.json();
    };
    const group = (await api("rooms/groups")).groups[0].id;
    const settings = { group, version: "test", ...options([]) };
    const existing = (await api("rooms", { opponent: "ai" })).state;
    for (const opponent of ["ai", "xllm"]) {
      let last;
      const report = await playGame(api, opponent, settings, (log) => last = structuredClone(log));
      assert.equal(last.moves.length, 2);
      assert.equal(last.moves[0], 112);
      assert.equal(last.winner, "ended");
      assert.equal(last.events[0].trace.ai.autoTactics, false);
      assert.equal(last.events[0].trace.ai.groupTag, group.slice(0, 8));
      assert.equal(report.decisions, 1);
      assert.equal(report.calls, opponent === "ai" ? 1 : 2);
      assert.equal(report.tools, opponent === "ai" ? 0 : 2);
      assert.equal(report.tokens, opponent === "ai" ? 128 : 233);
      assert.doesNotMatch(JSON.stringify(last), /private|encrypted|alice|Bearer|session_token/);
    }
    let final;
    await assert.rejects(
      playGame(api, "ai", { ...settings, turns: 3 }, (log) => final = log),
      /模型未正常选点/,
    );
    assert.equal(final.events.length, 2);
    assert.equal(final.events[1].trace.ai.reason, "quota_exhausted");
    assert.equal(final.winner, "ended");
    const stop = new AbortController();
    await assert.rejects(playGame(async (path, data, abort) => {
      const result = await api(path, data, abort);
      if (data?.type === "move") stop.abort();
      return result;
    }, "ai", settings, (log) => final = log, stop.signal), { name: "AbortError" });
    assert.equal(final.winner, "ended");
    assert.deepEqual((await api("rooms")).rooms.map((r) => r.id), [existing.id]);
    await assert.rejects(playGame(api, "friend", settings, () => {}), /测试参数/);
  } finally {
    if (server.exitCode === null) {
      server.kill("SIGTERM");
      await once(server, "exit");
    }
  }
});
