import assert from "node:assert/strict";
import { type Chat, decide, type Decision, shortlist } from "../app/ai.ts";
import { computer, create, join, play, type Room, seat } from "../app/game.ts";
import { development } from "../dev.ts";
import { delay, serve } from "./support.ts";

type Result = Awaited<ReturnType<Chat>>;
function answer(text: string): Result {
  return {
    task_id: "private_task_id",
    status: "succeeded",
    message: { role: "assistant", content: [{ type: "text", text }] },
    usage: { input_tokens: 41, output_tokens: 8 },
    route_trace: { attempts: [], final_model: "test-llm@private_provider" },
  };
}

function whiteTurn() {
  const room = create("installation-owner");
  join(room, computer.id);
  play(room, { id: room.host, owner: true }, {
    type: "move",
    revision: 1,
    point: 112,
  });
  return room;
}

Deno.test("AI 四向补缺、优先制胜、封堵黑棋且不跨行", async () => {
  for (const d of [1, 14, 15, 16]) {
    const line = [112 - 2 * d, 112 - d, 112 + d, 112 + 2 * d];
    const threat = [0, 1, 2, 3];
    const room = whiteTurn();
    room.moves = line.flatMap((p, i) => [threat[i], p]).concat(219);
    let calls = 0;
    const move = await decide(room, () => {
      calls++;
      throw Error();
    });
    assert.equal(move.point, 112);
    assert.equal(move.ai.reason, "win");
    assert.equal(calls, 0);
    room.moves = line.flatMap((p, i) => [p, i * 3]).slice(0, -1);
    assert.deepEqual(shortlist(room.moves), {
      choices: [112],
      tactic: "block",
    });
  }
  assert.equal(shortlist([12, 111, 13, 126, 14, 141, 15]).tactic, undefined);
  const crowded = Array.from({ length: 225 }, (_, i) => i).filter((p) =>
    p !== 217
  );
  assert.deepEqual(shortlist(crowded).choices, [217]);
});

Deno.test("AI 使用受限候选、幂等键和脱敏统计，保留模型选择的非首选位置", async () => {
  const room = whiteTurn();
  const { choices } = shortlist(room.moves);
  const inputs: Parameters<Chat>[0][] = [];
  const chat: Chat = (q) => {
    inputs.push(q);
    return Promise.resolve(answer(JSON.stringify({ point: choices[4] })));
  };
  const result = await decide(room, chat);
  assert.equal(result.point, choices[4]);
  assert.equal(result.ai.source, "aicc");
  assert.equal(result.ai.model, "test-llm");
  assert.equal(result.ai.totalTokens, 49);
  assert.ok(result.ai.callMs! >= 0);
  assert.ok(!JSON.stringify(result).includes("private"));
  await decide(room, chat);
  await decide(whiteTurn(), chat);
  assert.ok(inputs[0].idempotency_key);
  assert.equal(inputs[0].idempotency_key, inputs[1].idempotency_key);
  assert.notEqual(inputs[0].idempotency_key, inputs[2].idempotency_key);
  const wire = JSON.stringify(inputs[0]);
  for (const value of [room.host, room.secret, room.id]) {
    assert.ok(!wire.includes(value));
  }
  assert.equal(choices.length, 8);
  assert.ok(!choices.includes(112));
});

Deno.test("AI 处理非法回复、额度拒绝、超时和缺少用量，不暴露错误原文", async () => {
  const room = whiteTurn();
  const cases: [string, Chat][] = [
    ["invalid_json", () => Promise.resolve(answer("private"))],
    ...[
      '{"point":112}',
      '{"point":225}',
      '{"point":0}',
      '{"point":"111"}',
      '{"point":111,"extra":1}',
    ].map((
      t,
    ): [string, Chat] => ["invalid_move", () => Promise.resolve(answer(t))]),
    [
      "quota_exhausted",
      () =>
        Promise.reject({
          data: { code: "quota_exhausted", message: "private" },
        }),
    ],
    [
      "policy_denied",
      () =>
        Promise.resolve({
          task_id: "1",
          status: "failed",
          error: { code: "policy_denied", message: "private" },
        }),
    ],
    ["rpc_error", () => Promise.reject({ code: "private" })],
    [
      "unpriced",
      () =>
        Promise.reject({
          code: "resource_not_permitted",
          data: { details: { reason: "unpriced" } },
        }),
    ],
    ["running", () => Promise.resolve({ task_id: "1", status: "running" })],
    ["timeout", () => new Promise(() => {})],
  ];
  for (const [why, chat] of cases) {
    const { point, ai } = await decide(room, chat, undefined, 15);
    assert.equal(point, shortlist(room.moves).choices[0]);
    assert.equal(ai.source, "fallback");
    assert.equal(ai.reason, why);
    if (why === "timeout") assert.equal(ai.totalTokens, undefined);
    assert.ok(!JSON.stringify(ai).includes("private"));
  }
});

Deno.test("AI 不设上限时仍接受慢回复、响应取消和平台超时", async () => {
  const room = whiteTurn();
  const point = shortlist(room.moves).choices[1];
  const slow = await decide(
    room,
    async () => {
      await delay(25);
      return answer(JSON.stringify({ point }));
    },
    undefined,
    0,
  );
  assert.equal(slow.ai.source, "aicc");
  assert.equal(slow.point, point);
  const controller = new AbortController();
  const pending = decide(
    room,
    () => new Promise(() => {}),
    controller.signal,
    0,
  );
  controller.abort();
  assert.equal((await pending).ai.reason, "cancelled");
  const failed = await decide(
    room,
    () => Promise.reject({ code: "timeout" }),
    undefined,
    0,
  );
  assert.equal(failed.ai.source, "fallback");
  assert.equal(failed.ai.reason, "timeout");
});

function installed(
  chat: Chat,
  onVerify?: () => void,
  listModels: () => Promise<unknown> = () => Promise.resolve({ models: [] }),
) {
  const { rooms, kernel } = development();
  const server = serve({
    rooms,
    kernel,
    platform: {
      owner: "alice",
      instance: "game@alice",
      zone: "test.invalid",
      listModels,
      chat,
      verify: () => {
        onVerify?.();
        return Promise.resolve(true);
      },
      issue: () => {
        throw Error("AI 不应签发邀请");
      },
    },
  });
  const token = (claims: Record<string, unknown>) =>
    "test." + btoa(JSON.stringify({
      principal_kind: "user",
      sub: "alice",
      exp: Math.floor(Date.now() / 1000) + 300,
      ...claims,
    })).replaceAll("=", "") + ".test";
  return {
    ...server,
    rooms,
    owner: server.client(token({})),
    guest: server.client(
      token({
        sub: "bob",
        resource_share: "inv-x",
        resource_share_did: computer.id,
      }),
    ),
  };
}

Deno.test("手动模型仅限目录中支持结构化输出的选项，清单变更不提交错误的黑棋", async () => {
  const exact = "local/stone-7b:reasoning-low@private-device";
  const item = {
    exact_model: exact,
    api_types: ["llm"],
    capabilities: { json_schema: true },
  };
  const list = [
    item,
    item,
    { ...item, exact_model: "vision@private", api_types: ["image.txt2img"] },
    { ...item, exact_model: "locked@private", accessible: false },
    { ...item, exact_model: "unusable@private", usable: false },
    {
      ...item,
      exact_model: "unpriced@private",
      credit_price: { state: "unpriced" },
    },
    {
      ...item,
      exact_model: "plain@private",
      capabilities: { json_schema: false },
    },
    { ...item, exact_model: "invalid" },
    null,
  ];
  let readable = true, lists = 0;
  const calls: Parameters<Chat>[0][] = [];
  const wait = Promise.withResolvers<Result>();
  const { owner, guest, close } = installed(
    (q) => {
      calls.push(q);
      return wait.promise;
    },
    undefined,
    async () => {
      lists++;
      await delay(25);
      if (!readable) throw Error("private");
      return { models: list, catalog: { secret: 1 } };
    },
  );
  try {
    await guest("/models", undefined, 403);
    await guest("/stats", undefined, 403);
    assert.equal(lists, 0);
    const [{ models }] = await Promise.all([
      owner("/models"),
      owner("/models"),
    ]);
    assert.equal(lists, 1);
    assert.equal(models.length, 1);
    assert.equal(models[0].model, "local/stone-7b:reasoning-low");
    assert.doesNotMatch(JSON.stringify(models), /private|secret|catalog/);
    const { state } = await owner("", { opponent: "ai" });
    const path = "/" + state.id;
    const move = { type: "move", point: 112, revision: 1 };
    for (const aiModel of [exact, null, "", 1, {}, models[0].id + "x"]) {
      await owner(path + "/play", { ...move, aiModel }, 400);
    }
    list.length = 0;
    assert.deepEqual((await owner("/models")).models, []);
    await owner(path + "/play", { ...move, aiModel: models[0].id }, 400);
    assert.equal(calls.length, 0);
    assert.deepEqual((await owner(path)).state.moves, []);
    list.push(item);
    await owner("/models");
    await owner(path + "/play", { ...move, aiModel: models[0].id });
    assert.equal(calls.length, 1);
    assert.ok("exact_model" in calls[0] && calls[0].exact_model === exact);
    assert.equal(
      (await owner(path + "/analysis")).analysis.current.requested,
      models[0].model,
    );
    readable = false;
    const failure = await owner("/models", undefined, 503);
    assert.doesNotMatch(JSON.stringify(failure), /private/);
    const result = answer(
      JSON.stringify({ point: shortlist([112]).choices[2] }),
    );
    wait.resolve(result);
    const { trace } = await owner(path + "?after=2");
    assert.equal(trace.ai.requested, models[0].model);
    assert.equal(trace.ai.model, "test-llm");
    const { stats } = await owner("/stats?room=" + state.id);
    assert.equal(stats.rows[0].model, "test-llm");
    assert.equal(stats.rows[0].adopted, 1);
    assert.equal(stats.rows[0].tokens, 49);
    assert.doesNotMatch(
      JSON.stringify({ trace, stats }),
      /private|secret|task_id|alice/,
    );
    await owner(path + "/play", {
      ...move,
      revision: 3,
      point: 0,
      aiModel: models[0].id,
    }, 400);
    await owner(path + "/play", { ...move, revision: 3, point: 0 });
    assert.equal(calls.length, 2);
    assert.ok(
      "logical_model" in calls[1] && calls[1].logical_model === "llm.chat",
    );
  } finally {
    await close();
  }
});

Deno.test("模型对比按实际模型、级别与服务分组，按棋局去重并隔离过期及他人记录", () => {
  const { rooms } = development();
  const sample: Decision = {
    source: "aicc",
    model: "stone:reasoning-low",
    providerTag: "serviceA",
    callMs: 100,
    totalTokens: 45,
    inputTokens: 32,
    outputTokens: 13,
    reasoningTokens: 9,
  };
  function save(
    decisions: Decision[],
    winner: Room["winner"],
    host = "alice",
    expired = false,
    resigned = false,
  ) {
    const room = create(host);
    join(room, computer.id);
    if (expired) room.expires = Date.now() - 1;
    for (const ai of decisions) {
      room.moves.push(room.moves.length, room.moves.length + 1);
      rooms.put(room, Date.now(), ai);
    }
    room.winner = winner;
    room.resigned = resigned;
    rooms.put(room);
    return room.id;
  }
  try {
    const first = save([sample, { ...sample, callMs: 300 }, {
      source: "tactic",
      reason: "win",
    }], "white");
    save([sample, { ...sample, model: "stone:reasoning-high" }], "black");
    save([sample], "white", "alice", false, true);
    save([sample], "white", "other");
    save([sample], "white", "alice", true);
    save([{ ...sample, providerTag: "serviceB" }], "black");
    const timeout = save([{
      source: "fallback",
      callMs: 15000,
      reason: "timeout",
      requested: sample.model,
    }], "white");
    rooms.late(timeout, 2, { ai: { ...sample, callMs: 25000 }, point: 1 });
    const missing = save([{
      source: "fallback",
      callMs: 15000,
      reason: "timeout",
    }], null);
    const one = rooms.stats("alice", first);
    assert.equal(one.games, 1);
    assert.equal(one.rows[0].calls, 2);
    assert.equal(one.rows[0].medianMs, 200);
    assert.equal(one.rows[0].tokens, 90);
    assert.equal(one.rows[0].reasoning, 18);
    const all = rooms.stats("alice", null);
    assert.equal(all.games, 6);
    assert.equal(all.tactics, 1);
    assert.equal(all.rows.length, 4);
    const main = all.rows[0];
    assert.equal(main.calls, 5);
    assert.equal(main.games, 4);
    assert.equal(main.adopted, 4);
    assert.equal(main.timeouts, 1);
    assert.equal(main.late, 1);
    assert.equal(main.maxMs, 25000);
    assert.equal(main.meanMs, 5120);
    assert.equal(main.tokens, 225);
    assert.equal(main.wins, 1);
    assert.equal(main.losses, 0);
    assert.equal(all.rows.find((r) => r.providerTag === "serviceB")?.losses, 1);
    const absent = rooms.stats("alice", missing).rows[0];
    assert.equal(absent.meanMs, undefined);
    assert.equal(absent.tokens, undefined);
    assert.equal(absent.failures.timeout, 1);
  } finally {
    rooms.close();
  }
});

Deno.test("仅安装账号可以开 AI 局，HTTP 并发恢复只请求一次，认输后丢弃迟到的模型回复", async () => {
  const gate = Promise.withResolvers<Result>();
  let calls = 0;
  const { guest, owner, close, rooms } = installed(() => {
    calls++;
    return gate.promise;
  });
  try {
    await guest("", { opponent: "ai" }, 403);
    await owner("", { opponent: "ai", did: "did:bns:bob" }, 400);
    await owner("", { opponent: "unexpected" }, 400);
    const { state } = await owner("", { opponent: "ai" });
    assert.ok(state.ai && !state.invitation && !state.waiting);
    assert.throws(() => seat(rooms.get(state.id), { ...computer }));
    const path = "/" + state.id;
    assert.equal((await owner("")).rooms[0].ai, true);
    assert.equal((await guest("")).rooms.length, 0);
    await guest(path, undefined, 403);
    await guest(path + "/ticket", {}, 403);
    await guest(path + "/play", { type: "move", point: 9, revision: 1 }, 403);
    const move = { type: "move", point: 112, revision: 1 };
    const submitted = await owner(path + "/play", move);
    assert.equal(submitted.state.turn, "white");
    assert.equal(submitted.state.aiWaitMs, 15000);
    assert.equal(submitted.trace.transport, "http");
    await owner(path + "/play", move, 409);
    await owner(path + "/play", { ...move, revision: 2, point: 111 }, 409);
    await Promise.all([owner(path), owner(path + "/ticket", {}), owner(path)]);
    assert.equal(calls, 1);
    const final = await owner(path + "/play", { type: "resign", revision: 2 });
    assert.equal(final.state.winner, "white");
    gate.resolve(answer('{"point":111}'));
    await delay(15);
    assert.deepEqual((await owner(path)).state.moves, [112]);
    assert.equal((await owner("")).rooms.length, 0);
  } finally {
    await close();
  }
});

Deno.test("AI 长等待与不设上限按手保存，回局沿用该手设置", async () => {
  const { owner, close } = installed(() => new Promise(() => {}));
  try {
    for (const aiWaitMs of [60000, 120000, 0]) {
      const { state } = await owner("", { opponent: "ai" });
      const path = "/" + state.id;
      const move = { type: "move", point: 112, revision: 1, aiWaitMs };
      const posted = await owner(path + "/play", move);
      assert.equal(posted.state.aiWaitMs, aiWaitMs);
      await delay(15);
      const resumed = await owner(path);
      assert.equal(resumed.state.aiWaitMs, aiWaitMs);
      assert.equal(resumed.state.turn, "white");
      const end = await owner(path + "/play", { type: "resign", revision: 2 });
      assert.equal(end.state.winner, "white");
    }
  } finally {
    await close();
  }
});

Deno.test("仅房主可看 AI 详情，模型名保留推理档位，私有状态不进入记录", async () => {
  const { owner, guest, close } = installed((q) => {
    const part = q.messages[0].content[0];
    if (part.type !== "text") throw Error();
    const { choices } = JSON.parse(part.text.split("\n").at(-1)!);
    const response = answer(
      JSON.stringify({ point: choices[1], intent: "防守" }),
    );
    response.route_trace!.final_model =
      "test-model:reasoning-medium@private-instance";
    response.usage!.reasoning_tokens = 7;
    response.message!.content.push({
      type: "thinking",
      text: "private",
      provider_metadata: { encrypted_content: "secret" },
    });
    return Promise.resolve(response);
  });
  try {
    const { state } = await owner("", { opponent: "ai" });
    const path = "/" + state.id;
    await guest(path + "/analysis", undefined, 403);
    const move = { type: "move", point: 112, revision: 1 };
    for (const aiWaitMs of [-1, 1, 90000, "0", null, false]) {
      await owner(path + "/play", { ...move, aiWaitMs }, 400);
    }
    const posted = await owner(path + "/play", { ...move, aiWaitMs: 30000 });
    assert.equal(posted.state.aiWaitMs, 30000);
    const result = await owner(path + "?after=2");
    const { analysis } = await owner(path + "/analysis");
    assert.equal(analysis.turns.length, 1);
    const { ai, ply, choices } = analysis.turns[0];
    assert.equal(ply, 2);
    assert.equal(ai.model, "test-model:reasoning-medium");
    assert.equal(ai.intent, "防守");
    assert.equal(ai.reasoningTokens, 7);
    assert.equal(ai.totalTokens, 49);
    assert.equal(result.state.moves[1], choices[1]);
    assert.doesNotMatch(
      JSON.stringify(analysis),
      /secret|private|thinking|credential|session_token|task_id/,
    );
    assert.doesNotMatch(JSON.stringify(result.trace), /point|choices/);
  } finally {
    await close();
  }
});

Deno.test("AI 已提交黑棋后服务重开，恢复白方不重复计费", async () => {
  let calls = 0;
  const { owner, rooms, close } = installed(() => {
    calls++;
    throw Error();
  });
  try {
    const room = whiteTurn();
    room.host = "alice";
    rooms.put(room);
    const path = "/" + room.id;
    await owner(path);
    const result = await owner(path + "?after=2");
    assert.equal(result.state.turn, "black");
    assert.equal(result.trace.ai.reason, "interrupted");
    assert.equal(calls, 0);
  } finally {
    await close();
  }
});

Deno.test("模拟 AICC 完整对弈，白棋通过同一规则提交并长轮询通知", async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const { owner, close } = installed(async (q) => {
    calls++;
    const part = q.messages[0].content[0];
    if (part.type !== "text") throw Error();
    const { choices } = JSON.parse(part.text.split("\n").at(-1)!);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return answer(JSON.stringify({ point: choices[0] }));
  }, () => {
    if (release) setTimeout(release, 0);
    release = undefined;
  });
  try {
    let { state } = await owner("", { opponent: "ai" });
    const path = "/" + state.id;
    let accepted = 0;
    while (!state.winner) {
      const point = Array.from({ length: 225 }, (_, i) => i).find((p) =>
        !state.moves.includes(p)
      );
      const black = await owner(path + "/play", {
        type: "move",
        point,
        revision: state.revision,
      });
      state = black.state;
      if (state.winner) break;
      const white = await owner(path + "?after=" + state.revision);
      assert.equal(white.trace.transport, "ai");
      assert.equal(white.state.revision, state.revision + 1);
      if (white.trace.ai.source === "aicc") {
        assert.equal(white.trace.ai.totalTokens, 49);
        assert.equal(white.source, "http");
        accepted++;
      } else assert.equal(white.trace.ai.source, "tactic");
      state = white.state;
    }
    assert.ok(calls > 0);
    assert.equal(calls, accepted);
    assert.equal((await owner("")).rooms.length, 0);
  } finally {
    await close();
  }
});

Deno.test("悔棋或停局丢弃在途 AICC 回复，重下后仅接受新请求", async () => {
  const gates = Array.from(
    { length: 3 },
    () => Promise.withResolvers<Result>(),
  );
  let calls = 0;
  const { owner, close } = installed(() => gates[calls++].promise);
  try {
    const path = "/" + (await owner("", { opponent: "ai" })).state.id;
    const move = { type: "move", point: 112, aiWaitMs: 0 };
    await owner(path + "/play", { ...move, revision: 1 });
    await owner(path + "/play", { type: "undo", revision: 2 });
    await owner(path + "/play", { ...move, revision: 3 });
    const choices = shortlist([112]).choices;
    gates[0].resolve(answer(JSON.stringify({ point: choices[0] })));
    await delay(10);
    assert.deepEqual((await owner(path)).state.moves, [112]);
    gates[1].resolve(answer(JSON.stringify({ point: choices[1] })));
    const next = await owner(path + "?via=http&after=4");
    assert.deepEqual(next.state.moves, [112, choices[1]]);
    const report = await owner(path + "/analysis");
    assert.equal(report.analysis.turns.length, 1);
    assert.equal(report.analysis.turns[0].revision, 5);
    await owner(path + "/play", { type: "undo", revision: 5 });
    assert.deepEqual((await owner(path + "/analysis")).analysis.turns, []);
    await owner(path + "/play", { ...move, revision: 6 });
    await owner(path + "/play", { type: "end", revision: 7 });
    gates[2].resolve(answer(JSON.stringify({ point: choices[2] })));
    await delay(10);
    const result = (await owner(path)).state;
    assert.deepEqual(result.moves, [112]);
    assert.equal(result.winner, "ended");
    assert.equal(calls, 3);
  } finally {
    gates.forEach((gate) => gate.resolve(answer("{}")));
    await close();
  }
});

Deno.test("同一手重下后旧超时回复仅记录原调用成本，不影响新手和胜负", () => {
  const { rooms } = development();
  const room = whiteTurn();
  const black = { id: room.host, owner: true };
  const late = {
    source: "aicc" as const,
    model: "example",
    callMs: 16000,
    totalTokens: 42,
  };
  const timeout: Decision = {
    source: "fallback",
    reason: "timeout",
    callMs: 15000,
  };
  try {
    rooms.put(room);
    play(room, computer, { type: "move", revision: 2, point: 113 });
    rooms.put(room, Date.now(), timeout);
    play(room, black, { type: "undo", revision: 3 });
    rooms.put(room);
    play(room, black, { type: "move", revision: 4, point: 112 });
    rooms.put(room);
    play(room, computer, { type: "move", revision: 5, point: 114 });
    rooms.put(room, Date.now(), timeout);
    rooms.late(room.id, 2, { point: 111, ai: late }, 3);
    assert.equal(rooms.analysis(room)[0].late, undefined);
    rooms.late(room.id, 2, { point: 115, ai: late }, 6);
    const replay = rooms.get(room.id);
    assert.equal(rooms.analysis(replay)[0].revision, 6);
    assert.equal(rooms.analysis(replay)[0].late?.point, 115);
    play(replay, black, { type: "end", revision: 6 });
    rooms.put(replay);
    const stats = rooms.stats(room.host, room.id);
    assert.equal(stats.calls, 2);
    assert.equal(stats.rows[0].tokens, 84);
    assert.equal(stats.rows[0].draws, 0);
  } finally {
    rooms.close();
  }
});
