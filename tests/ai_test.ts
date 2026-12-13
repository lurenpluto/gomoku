import assert from "node:assert/strict";
import { type Chat, decide, shortlist } from "../app/ai.ts";
import { computer, create, join, play, seat } from "../app/game.ts";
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

function installed(chat: Chat, onVerify?: () => void) {
  const { rooms, kernel } = development();
  const server = serve({
    rooms,
    kernel,
    platform: {
      owner: "alice",
      instance: "game@alice",
      zone: "test.invalid",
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
