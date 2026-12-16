import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type Chat, decide, type Decision, shortlist } from "../app/ai.ts";
import { computer, create, join, pine, play, type Room, Rooms, seat } from "../app/game.ts";
import type { Routing } from "../app/models.ts";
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
  assert.equal(shortlist([12, 111, 13, 128, 14, 141, 15]).tactic, undefined);
  assert.equal(shortlist([12, 111, 13, 126, 14, 141, 15]).tactic, "fork");
  const crowded = Array.from({ length: 225 }, (_, i) => i).filter((p) =>
    p !== 217
  );
  assert.deepEqual(shortlist(crowded).choices, [217]);
});

function points(line: string) {
  return line.split(" ").map((p) => p.charCodeAt(0) - 65 + (Number(p.slice(1)) - 1) * 15);
}

const replay = points("H8 H7 G9 F10 I9 H9 G7 G8 H10 F6 J10 K11 I10 K10 I7 I8 J9 K9 K8 K12 K13");

Deno.test("AI 四向活三、跳三、边线和双四按不同胜点判断", () => {
  for (const d of [1, 14, 15, 16]) {
    const stones = [112 - d, 112, 112 + d];
    const ends = new Set([112 - 2 * d, 112 + 2 * d]);
    const threat = shortlist([stones[0], 0, stones[1], 14, stones[2]]);
    assert.equal(threat.tactic, "guard");
    assert.deepEqual(new Set(threat.choices), ends);
    const attack = shortlist([0, stones[0], 14, stones[1], 224, stones[2], 210]);
    assert.equal(attack.tactic, "fork");
    assert.deepEqual(new Set(attack.choices), ends);
  }
  assert.equal(shortlist(points("A1 O1 B1 O3 C1")).tactic, undefined);
  assert.deepEqual(shortlist(points("A1 E8 O15 G8 E1 H8 C14")), {
    tactic: "fork", choices: points("F8"),
  });
  assert.deepEqual(new Set(shortlist(points("G8 A1 I8 B3 J8")).choices), new Set(points("F8 H8 K8")));
  const cross = points("D8 E8 H4 F8 A1 G8 O1 H5 A15 H6 O15 H7 C3");
  assert.deepEqual(shortlist(cross), { tactic: "fork", choices: points("H8") });
});

Deno.test("复盘实战分支：防活三、防连续冲四、抢先成活四和延缓败局均不调用 AICC", async () => {
  const room = whiteTurn();
  let calls = 0;
  for (const [moves, reason, first] of [
    [replay.slice(0, 7), "guard", "F6"],
    [[...replay.slice(0, 16), ...points("F8")], "fork", "J9"],
    [replay.slice(0, 17), "guard_chain", "J6"],
    [replay, "delay", "H11"],
  ] as const) {
    room.moves = moves.slice();
    const result = await decide(room, () => {
      calls++;
      throw Error();
    });
    assert.deepEqual(result, { point: points(first)[0], ai: { source: "tactic", reason } });
    assert.deepEqual(room.moves, moves);
  }
  assert.equal(calls, 0);
  assert.deepEqual(shortlist(replay.slice(0, 7)).choices, points("F6 J10"));
  assert.ok(!shortlist(replay.slice(0, 17)).choices.includes(points("K9")[0]));
  assert.deepEqual(shortlist(replay).choices, points("H11 L7"));
  assert.deepEqual(shortlist(replay.slice(0, 19)).choices, points("K13 K12"));
});

Deno.test("AI 连续冲四只在逐次应对反冲后仍可制造两个胜点时接管", async () => {
  const room = whiteTurn();
  room.moves = [224, ...replay.slice(0, 18)];
  const counter = [...room.moves, ...points("A1 K3 C1 K4 E2 K6")];
  assert.deepEqual(shortlist(counter), { tactic: "guard", choices: points("K5") });
  assert.deepEqual(
    new Set(shortlist([...counter, ...points("J6 K5")]).choices),
    new Set(points("K2 K7")),
  );
  for (const [white, black] of [["J6", "K5"], ["J8", "J7"]]) {
    const move = await decide(room);
    assert.equal(move.ai.reason, "force");
    assert.equal(move.point, points(white)[0]);
    play(room, computer, { type: "move", revision: room.revision, point: move.point });
    play(room, { id: room.host, owner: true }, {
      type: "move", revision: room.revision, point: points(black)[0],
    });
  }
  const fork = await decide(room);
  assert.equal(fork.ai.reason, "fork");
  assert.equal(fork.point, points("K7")[0]);
  for (const [block, win] of [["G11", "L6"], ["L6", "G11"]]) {
    const branch = structuredClone(room);
    play(branch, computer, { type: "move", revision: branch.revision, point: fork.point });
    play(branch, { id: branch.host, owner: true }, {
      type: "move", revision: branch.revision, point: points(block)[0],
    });
    assert.ok(shortlist(branch.moves).choices.includes(points(win)[0]));
    play(branch, computer, { type: "move", revision: branch.revision, point: points(win)[0] });
    assert.equal(branch.winner, "white");
  }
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
  routing?: Routing,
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
      routing,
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

Deno.test("升级后回看旧模型选点保留原候选，新战术只展示筛选后的点", async () => {
  const { owner, rooms, close } = installed(() => {
    throw Error("读取详情不能调用模型");
  });
  try {
    for (const source of ["aicc", "tactic"] as const) {
      const room = whiteTurn();
      room.host = "alice";
      room.revision = 9;
      room.moves = [...replay.slice(0, 7), points(source === "aicc" ? "G8" : "F6")[0]];
      rooms.put(room, Date.now(), source === "aicc" ? { source, callMs: 19605 } : { source, reason: "guard" });
      const { analysis } = await owner("/" + room.id + "/analysis");
      const [turn] = analysis.turns;
      assert.equal(turn.ply, 8);
      assert.deepEqual(turn.choices, points(source === "aicc" ? "F6 J10 E5 K11 G8 G10 G6 G11" : "F6 J10"));
    }
  } finally {
    await close();
  }
});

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

const routeId = "private-route-1";
const routedModel = "small:reasoning-low@private-provider";
function routeEntry(version = 1) {
  return {
    group_id: routeId,
    name: "测试对话组",
    version,
    updated_at_ms: 123,
    usecases: { "llm.chat": { model: { value: routedModel } } },
    app_ids: ["private-app"],
  };
}

Deno.test("仅房主可选组，按手传递组而非精确模型，回局诊断保留预检与实际结果", async () => {
  const gate = Promise.withResolvers<Result>();
  const calls: Parameters<Chat>[0][] = [];
  const { owner, guest, close } = installed(
    (q) => {
      calls.push(q);
      return gate.promise;
    },
    undefined,
    undefined,
    {
      list: () =>
        Promise.resolve({
          groups: [routeEntry(), routeEntry(), {
            ...routeEntry(),
            name: "继承",
            group_id: "other",
            usecases: {},
          }],
        }),
      resolve: (id) => {
        assert.equal(id, routeId);
        return Promise.resolve(routedModel);
      },
    },
  );
  try {
    await guest("/groups", undefined, 403);
    const { groups } = await owner("/groups");
    assert.equal(groups.length, 2);
    const id = groups[0].id;
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.equal(groups[0].name, "测试对话组");
    assert.equal(groups[0].model, "small:reasoning-low");
    assert.equal(groups[1].model, undefined);
    assert.doesNotMatch(JSON.stringify(groups), /private|app_ids|group_id/);
    const path = "/" + (await owner("", { opponent: "ai" })).state.id;
    const input = { point: 112, type: "move", revision: 1, aiGroup: id };
    await guest(path + "/play", input, 403);
    await owner(path + "/play", input);
    const pending = (await owner(path + "/analysis")).analysis.current;
    assert.equal(pending.groupTag, id.slice(0, 8));
    assert.equal(pending.planned, "small:reasoning-low");
    assert.ok(Number.isFinite(pending.routeMs));
    assert.equal(calls.length, 1);
    const q = calls[0];
    assert.ok("logical_model" in q && q.logical_model === "llm.chat");
    assert.equal(q.route_group, routeId);
    assert.equal(q.requirements?.json_schema, true);
    assert.equal(q.disable?.web_search, true);
    assert.ok(!("exact_model" in q));
    assert.doesNotMatch(JSON.stringify(q.messages), /private|测试对话组/);
    gate.resolve(
      answer(JSON.stringify({ point: shortlist([112]).choices[0] })),
    );
    const { trace } = await owner(path + "?after=2");
    assert.equal(trace.ai.groupTag, pending.groupTag);
    assert.equal(trace.ai.planned, pending.planned);
    assert.equal(trace.ai.routeMs, pending.routeMs);
    assert.equal(trace.ai.model, "test-llm");
    assert.equal(trace.ai.requested, undefined);
    const data = await owner(path + "/analysis");
    assert.deepEqual(data.analysis.turns[0].ai, trace.ai);
    assert.doesNotMatch(
      JSON.stringify({ data, pending, trace }),
      /private|测试对话组|group_id/,
    );
    await owner(path + "/play", { point: 0, type: "move", revision: 3 });
    assert.equal(calls.length, 2);
    assert.ok(!("route_group" in calls[1]) && !("exact_model" in calls[1]));
  } finally {
    await close();
  }
});

Deno.test("策略组已删除、版本过期、预检偏离、目录故障或非法选择时不落子也不请求模型", async () => {
  let groups = [routeEntry()],
    model = routedModel,
    reads = 0,
    calls = 0,
    offline = false;
  const { owner, close } = installed(
    () => {
      calls++;
      throw Error("unexpected");
    },
    undefined,
    undefined,
    {
      list: () => {
        reads++;
        if (offline) throw Error("private");
        return Promise.resolve({ groups });
      },
      resolve: () => {
        if (!model) throw Error("private");
        return Promise.resolve(model);
      },
    },
  );
  try {
    const path = "/" + (await owner("", { opponent: "ai" })).state.id;
    const id = (await owner("/groups")).groups[0].id;
    const move = { type: "move", point: 112, revision: 1, aiGroup: id };
    for (const aiGroup of [routeId, [], null, 2, {}, ""]) {
      await owner(path + "/play", { ...move, aiGroup }, 400);
    }
    await owner(path + "/play", { ...move, aiModel: id }, 400);
    await owner(path + "/play", { ...move, type: "end" }, 400);
    assert.equal(reads, 1);
    await owner(path + "/play", { ...move, aiGroup: "f".repeat(64) }, 400);
    groups = [];
    await owner(path + "/play", move, 400);
    groups = [routeEntry(2)];
    await owner(path + "/play", move, 400);
    groups = [routeEntry()];
    model = "wrong@private";
    await owner(path + "/play", move, 400);
    model = "";
    const err = await owner(path + "/play", move, 503);
    assert.doesNotMatch(JSON.stringify(err), /private/);
    offline = true;
    await owner("/groups", undefined, 503);
    await owner(path + "/play", move, 503);
    assert.deepEqual((await owner(path)).state.moves, []);
    assert.equal(calls, 0);
  } finally {
    await close();
  }
});

Deno.test("预检在途时可结束对局，返回后重新核对版本", async () => {
  const started = Promise.withResolvers<void>(),
    done = Promise.withResolvers<string>();
  let calls = 0;
  const { owner, close } = installed(
    () => {
      calls++;
      throw Error("unexpected");
    },
    undefined,
    undefined,
    {
      list: () => Promise.resolve({ groups: [routeEntry()] }),
      resolve: () => {
        started.resolve();
        return done.promise;
      },
    },
  );
  try {
    const path = "/" + (await owner("", { opponent: "ai" })).state.id;
    const aiGroup = (await owner("/groups")).groups[0].id;
    const submit = owner(path + "/play", {
      aiGroup,
      point: 112,
      type: "move",
      revision: 1,
    }, 409);
    await started.promise;
    await owner(path + "/play", { type: "end", revision: 1 });
    done.resolve(routedModel);
    await submit;
    assert.equal(calls, 0);
    const { state } = await owner(path);
    assert.equal(state.winner, "ended");
    assert.deepEqual(state.moves, []);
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

function pineRoom() {
  const room = whiteTurn();
  room.guest = pine;
  return room;
}

function queryBoard(point = 97, reply = 111) {
  const result = answer("");
  result.message!.content = [
    {
      type: "tool_use",
      call_id: "private-compare",
      name: "compare_moves",
      args: { points: [point, 113] },
    },
    { type: "tool_use", call_id: "private-line", name: "simulate_reply", args: { point, reply } },
  ];
  return result;
}

const pineAnswer = () => answer(JSON.stringify({ point: 113, intent: "布局" }));

async function checkUpgrade(version: number) {
  const dir = await Deno.makeTempDir({ dir: "/tmp" });
  const file = dir + "/gomoku.sqlite";
  try {
    const direct = whiteTurn();
    const move = await decide(direct, () => Promise.resolve(pineAnswer()));
    play(direct, computer, { type: "move", revision: 2, point: move.point });
    const old = new DatabaseSync(file + ".v" + version + ".sqlite");
    try {
      old.exec(`CREATE TABLE rooms(instance TEXT,id TEXT,expires INTEGER,data TEXT);
        CREATE TABLE history(instance TEXT,id TEXT,expires INTEGER,ply INTEGER,arrived INTEGER,started INTEGER,wait_ms INTEGER,decision TEXT,late TEXT);
        PRAGMA user_version=${version}`);
      old.prepare("INSERT INTO rooms VALUES(?,?,?,?)")
        .run("s", direct.id, direct.expires, JSON.stringify(direct));
      old.prepare("INSERT INTO history VALUES(?,?,?,2,2000,2000,60000,?,NULL)")
        .run("s", direct.id, direct.expires, JSON.stringify(move.ai));
    } finally {
      old.close();
    }
    const game = pineRoom();
    game.autoTactics = false;
    let calls = 0;
    const reply = await decide(game, () =>
      Promise.resolve(++calls === 1 ? queryBoard() : pineAnswer())
    );
    assert.equal(reply.ai.source, "aicc");
    assert.equal(calls, 2);
    play(game, computer, { type: "move", revision: 2, point: reply.point });
    let rooms = new Rooms(file, "s");
    try {
      assert.deepEqual(rooms.get(direct.id).moves, game.moves);
      rooms.put(game, Date.now(), reply.ai);
    } finally {
      rooms.close();
    }
    rooms = new Rooms(file, "s");
    try {
      const stats = rooms.stats(direct.host, null);
      assert.equal(stats.games, 2);
      assert.equal(stats.calls, 3);
      assert.equal(stats.rows.length, 2);
      for (const row of stats.rows) {
        assert.equal(row.model, "test-llm");
        assert.equal(row.calls, row.xllm ? 2 : 1);
        assert.equal(row.adopted, 1);
        assert.equal(row.tokens, row.xllm ? 98 : 49);
      }
      assert.equal(rooms.analysis(rooms.get(game.id))[0].ai.loop?.tools.length, 2);
      assert.equal(rooms.analysis(rooms.get(game.id))[0].ai.autoTactics, false);
      assert.equal(rooms.get(game.id).autoTactics, undefined);
      assert.equal(rooms.analysis(rooms.get(direct.id))[0].ai.loop, undefined);
    } finally {
      rooms.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("0.9 升级后系统 AI 和松间棋手分开计量，重启不重复导入", () => checkUpgrade(5));
Deno.test("0.10.0 升级保留原 AI 记录，重启后保留每手战术模式", () => checkUpgrade(6));

Deno.test("复盘两局 33 个白方局面，关闭接管后 16 手战术也交给模型，启用仍走原规则", async () => {
  const games = [
    [computer.id, "H8 G7 G9 H7 I7 J6 J8 I8 I9 H9 H10 K7 K9 H6 I6 I5 H4 F8 E9 J4", 5],
    [pine, "H8 G8 G9 H9 G7 F7 E6 I10 J11 J10 H10 I11 F8 K9 L8 H12 G13 I9 I12 I7 I8 L9 J9 J8 H6 L10 M11 K10 M10 E9 E7 D6 E5 E4 F6 D4 I5 J4 G6 I6 F5 H7 G5 H5 D8 H4 C9", 11],
  ] as const;
  for (const [guest, line, expected] of games) {
    const moves = points(line);
    let tactics = 0, calls = 0;
    for (let i = 1; i < moves.length; i += 2) {
      const room = create("alice");
      join(room, guest);
      room.moves = moves.slice(0, i - 1);
      room.revision = i;
      play(room, { id: room.host, owner: true }, {
        type: "move", point: moves[i - 1], revision: i, autoTactics: false,
      });
      const baseline = shortlist(room.moves);
      if (baseline.tactic) {
        tactics++;
        const local = await decide({ ...room, autoTactics: undefined }, () => {
          throw Error("本地接管不应请求模型");
        });
        assert.equal(local.ai.source, "tactic");
        assert.equal(local.point, moves[i]);
      }
      const chosen = await decide(room, (q) => {
        calls++;
        const schema = q.response_format!.json_schema!.schema as {
          properties: { point: { enum: number[] } };
        };
        const choices = schema.properties.point.enum;
        assert.equal(new Set(choices).size, 8);
        assert.ok(choices.every((p) => !room.moves.includes(p)));
        assert.equal(Boolean(q.tools), guest === pine);
        return Promise.resolve(answer(JSON.stringify({ point: choices[1], intent: "进攻" })));
      });
      assert.equal(chosen.ai.source, "aicc");
      assert.equal(chosen.ai.autoTactics, false);
      assert.equal(chosen.point, shortlist(room.moves, false).choices[1]);
    }
    assert.equal(tactics, expected);
    assert.equal(calls, Math.floor(moves.length / 2));
  }
});

Deno.test("两种棋手的战术设置按黑棋落子生效，错误参数不落子，切换和悔棋不混计", async () => {
  const { owner, rooms, close } = installed(() => Promise.resolve(pineAnswer()));
  try {
    for (const opponent of ["ai", "xllm"]) {
      const { state } = await owner("", { opponent });
      const path = "/" + state.id;
      const move = { type: "move", point: 112, revision: 1 };
      for (const autoTactics of ["false", 0, null]) {
        await owner(path + "/play", { ...move, autoTactics }, 400);
      }
      await owner(path + "/play", { ...move, autoTactics: false });
      await owner(path + "?after=2");
      const first = (await owner(path + "/analysis")).analysis.turns[0];
      assert.equal(first.ai.autoTactics, false);
      await owner(path + "/play", { type: "undo", revision: 3 });
      await owner(path + "/play", { ...move, revision: 4, autoTactics: true });
      await owner(path + "?after=5");
      const again = (await owner(path + "/analysis")).analysis.turns[0];
      assert.equal(again.ai.autoTactics, undefined);
      const stats = rooms.stats("alice", state.id);
      assert.equal(stats.calls, 2);
      assert.equal(stats.rows.length, 2);
      assert.equal(stats.rows.filter((row) => row.autoTactics === false).length, 1);
    }
  } finally {
    await close();
  }
});

Deno.test("松间棋手 · 真实 xLLM 工具循环、逐请求路由、幂等、脱敏与计量", async () => {
  const requests: Parameters<Chat>[0][] = [];
  const ready = Promise.withResolvers<void>();
  const result = Promise.withResolvers<Result>();
  let preflight;
  const { owner, guest, close } = installed(
    (q) => {
      requests.push(q);
      if (requests.length === 1) return Promise.resolve(queryBoard());
      ready.resolve();
      return result.promise;
    },
    undefined,
    undefined,
    {
      list: () => Promise.resolve({ groups: [routeEntry()] }),
      resolve: (_, tools) => {
        preflight = tools;
        return Promise.resolve(routedModel);
      },
    },
  );
  try {
    await guest("", { opponent: "xllm" }, 403);
    await owner("", { opponent: "xllm", did: "did:bns:alice" }, 400);
    const { state } = await owner("", { opponent: "xllm" });
    const path = "/" + state.id;
    assert.equal(state.ai, true);
    assert.equal(state.xllm, true);
    assert.equal((await owner("")).rooms[0].xllm, true);
    await guest(path + "/analysis", undefined, 403);
    const aiGroup = (await owner("/groups")).groups[0].id;
    await owner(path + "/play", { type: "move", revision: 1, point: 112, aiGroup });
    const timeout = setTimeout(() => ready.reject(Error("未发起第二次模型请求")), 2000);
    try {
      await ready.promise;
    } finally {
      clearTimeout(timeout);
    }
    const snapshot = (await owner(path + "/analysis")).analysis;
    assert.equal(preflight, true);
    assert.equal(requests.length, 2, JSON.stringify(snapshot));
    const pending = snapshot.current;
    assert.equal(pending.loop.tools.length, 2);
    assert.equal(pending.loop.calls[0].totalTokens, 49);
    assert.equal(pending.loop.calls[1].callMs, undefined);
    assert.equal(pending.loop.tools[0].rows[0].block, 1);
    assert.equal(pending.loop.tools[1].reply, 111);
    assert.doesNotMatch(JSON.stringify(snapshot), /private|alice|encrypted/);
    assert.deepEqual(requests[0].tools?.map((t) => t.name).sort(), ["compare_moves", "simulate_reply"]);
    assert.equal(requests[1].tools, undefined);
    assert.equal(requests[1].messages.at(-1)?.role, "tool");
    assert.match(JSON.stringify(requests[1].messages.filter((m) => m.role === "tool")), /attack/);
    assert.match(JSON.stringify(requests[1].messages.filter((m) => m.role === "tool")), /choices/);
    for (const [i, q] of requests.entries()) {
      assert.ok("logical_model" in q);
      assert.equal(q.logical_model, "llm.chat");
      assert.equal(q.route_group, routeId);
      assert.equal(q.disable?.web_search, true);
      assert.equal(q.requirements?.json_schema, true);
      assert.equal(!!q.requirements?.tool_call, i === 0);
      assert.equal(q.response_format?.json_schema?.strict, true);
      assert.equal(q.max_output_tokens, 192);
      assert.match(q.idempotency_key!, /^[0-9a-f]{64}$/);
      assert.doesNotMatch(JSON.stringify(q.messages), /installation-owner|alice|did:bns|system:xllm/);
    }
    assert.notEqual(requests[0].idempotency_key, requests[1].idempotency_key);
    const reply = pineAnswer();
    reply.route_trace!.final_model = routedModel;
    reply.usage = { input_tokens: 83, output_tokens: 13, reasoning_tokens: 5 };
    result.resolve(reply);
    const update = await owner(path + "?after=2");
    assert.deepEqual(update.state.moves, [112, 113]);
    const { turns } = (await owner(path + "/analysis")).analysis;
    assert.equal(turns[0].ai.model, "small:reasoning-low");
    assert.equal(turns[0].ai.totalTokens, 145);
    assert.equal(turns[0].ai.reasoningTokens, 5);
    assert.deepEqual(turns[0].ai.loop.calls.map((c: Decision) => c.totalTokens), [49, 96]);
    await owner(path + "/play", { type: "undo", revision: 3 });
    const { stats } = await owner("/stats?room=" + state.id);
    assert.equal(stats.calls, 2);
    assert.equal(stats.rows.length, 2);
    assert.ok(stats.rows.every((r: { xllm: boolean }) => r.xllm));
    assert.equal(stats.rows.find((r: Decision) => r.model === "test-llm").adopted, 0);
    assert.equal(stats.rows.find((r: Decision) => r.model === "small:reasoning-low").adopted, 1);
    assert.doesNotMatch(JSON.stringify({ stats, turns }), /private|alice|encrypted/);
  } finally {
    result.resolve(pineAnswer());
    await close();
  }
});

Deno.test("松间棋手 · 单次直接回答、指定模型、明确战术免调用", async () => {
  const room = pineRoom();
  const calls: Parameters<Chat>[0][] = [];
  const chat: Chat = (q) => {
    calls.push(q);
    return Promise.resolve(pineAnswer());
  };
  const exact = "test-llm@private_provider";
  const { point, ai } = await decide(room, chat, undefined, 1000, undefined, { exact });
  assert.equal(point, 113, JSON.stringify(ai));
  assert.equal(ai.source, "aicc");
  assert.equal(ai.loop?.tools.length, 0);
  assert.equal(ai.loop?.calls.length, 1);
  assert.ok("exact_model" in calls[0]);
  assert.equal(calls[0].exact_model, exact);
  assert.equal(calls[0].web_search, false);
  assert.equal(ai.totalTokens, 49);
  room.moves = replay.slice(0, 7);
  assert.equal((await decide(room, chat)).ai.source, "tactic");
  assert.equal(calls.length, 1);
});

Deno.test("松间棋手 · 拒绝非法落点、虚构工具、占用点、超限和不受支持的模型", async () => {
  const unknown = queryBoard();
  unknown.message!.content = [{
    type: "tool_use",
    name: "shell",
    call_id: "secret",
    args: { text: "private" },
  }];
  const many = queryBoard();
  many.message!.content.push(...queryBoard().message!.content);
  for (
    const [first, limit] of [
      [answer('{"point":112,"intent":"进攻"}'), 1],
      [answer('{"point":113,"intent":"布局","extra":"private"}'), 1],
      [unknown, 1],
      [many, 1],
      [queryBoard(112), 1],
      [queryBoard(97, 112), 1],
      [queryBoard(), 2],
    ] as const
  ) {
    let n = 0;
    const decision = await decide(pineRoom(), () => {
      n++;
      return Promise.resolve(structuredClone(first));
    });
    assert.equal(decision.ai.source, "fallback", JSON.stringify(decision));
    assert.equal(decision.point, 97);
    assert.ok(n <= limit, JSON.stringify(decision));
    assert.ok((decision.ai.loop?.tools.length ?? 0) <= 2);
    assert.doesNotMatch(JSON.stringify(decision), /secret|shell|private/);
  }
  const unavailable = await decide(pineRoom(), () => Promise.reject({ code: "no_candidate_model" }));
  assert.equal(unavailable.ai.reason, "no_candidate_model");
  assert.equal(unavailable.ai.loop?.calls.length, 1);
});

Deno.test("松间棋手 · 首次请求超时后不再执行工具或续费，晚到用量单独保留", async () => {
  const delayed = Promise.withResolvers<Result>();
  const late = Promise.withResolvers<Decision>();
  let n = 0;
  const chosen = await decide(
    pineRoom(),
    () => {
      n++;
      return delayed.promise;
    },
    undefined,
    80,
    (item) => late.resolve(item.ai),
  );
  assert.equal(chosen.ai.reason, "timeout");
  assert.equal(chosen.ai.totalTokens, undefined);
  delayed.resolve(queryBoard());
  const updated = await late.promise;
  assert.equal(n, 1);
  assert.equal(updated.totalTokens, 49);
  assert.equal(updated.loop?.tools.length, 0);
  assert.equal(chosen.ai.loop?.calls[0].totalTokens, undefined);
});

Deno.test("松间棋手 · 工具后第二次请求超时，迟到用量只补一次且不改棋盘", async () => {
  const room = pineRoom();
  const { rooms } = development();
  const pending = Promise.withResolvers<Result>();
  const late = Promise.withResolvers<Awaited<ReturnType<typeof decide>>>();
  let calls = 0;
  try {
    const fallback = await decide(
      room,
      () => ++calls === 1 ? Promise.resolve(queryBoard()) : pending.promise,
      undefined,
      200,
      late.resolve,
    );
    assert.equal(calls, 2);
    assert.equal(fallback.ai.reason, "timeout");
    assert.equal(fallback.ai.totalTokens, 49);
    assert.equal(fallback.ai.loop?.tools.length, 2);
    play(room, computer, { type: "move", revision: 2, point: fallback.point });
    rooms.put(room, Date.now(), fallback.ai);
    pending.resolve(pineAnswer());
    const result = await late.promise;
    assert.equal(result.ai.totalTokens, 98);
    assert.equal(fallback.ai.totalTokens, 49);
    rooms.late(room.id, 2, result);
    rooms.late(room.id, 2, result);
    const stats = rooms.stats(room.host, room.id);
    assert.equal(stats.calls, 2);
    assert.equal(stats.rows.length, 1);
    assert.equal(stats.rows[0].tokens, 98);
    assert.equal(stats.rows[0].timeouts, 1);
    assert.equal(stats.rows[0].late, 1);
    assert.equal(stats.rows[0].adopted, 0);
    assert.deepEqual(rooms.get(room.id).moves, [112, 97]);
    assert.equal(calls, 2);
  } finally {
    pending.resolve(pineAnswer());
    rooms.close();
  }
});

Deno.test("松间棋手 · 整局模拟 AICC，工具、战术、逐手统计及终局一致", async () => {
  let requests = 0;
  const { owner, close } = installed((q) => {
    requests++;
    const options = (q.response_format!.json_schema!.schema as {
      properties: { point: { enum: number[] } };
    }).properties.point.enum;
    const result = answer(JSON.stringify({ point: options[0], intent: "进攻" }));
    if (q.tools) {
      result.message!.content = [{
        type: "tool_use",
        name: "compare_moves",
        call_id: "private-" + requests,
        args: { points: options },
      }];
    }
    return Promise.resolve(result);
  });
  try {
    let { state } = await owner("", { opponent: "xllm" });
    const path = "/" + state.id;
    for (let i = 0; i < 113 && !state.winner; i++) {
      const point = Array.from({ length: 225 }, (_, n) => (n * 43 + 112) % 225)
        .find((p) => !state.moves.includes(p));
      const before = state.revision;
      ({ state } = await owner(path + "/play", { type: "move", point, revision: before }));
      if (state.winner) break;
      ({ state } = await owner(path + "?after=" + (before + 1)));
      assert.equal(state.revision, before + 2);
      assert.equal(new Set(state.moves).size, state.moves.length);
    }
    assert.ok(state.winner);
    const { turns } = (await owner(path + "/analysis")).analysis;
    assert.equal(turns.length, Math.floor(state.moves.length / 2));
    for (const { ply, ai, choices } of turns) {
      assert.ok(choices.includes(state.moves[ply - 1]));
      if (ai.source === "tactic") continue;
      assert.equal(ai.source, "aicc");
      assert.equal(ai.loop.tools.length, 1);
      assert.equal(ai.loop.calls.length, 2);
      assert.equal(ai.totalTokens, 98);
    }
    const { stats } = await owner("/stats?room=" + state.id);
    assert.ok(stats.tactics > 0);
    assert.equal(stats.rows.length, 1);
    assert.equal(stats.calls, requests);
    assert.equal(stats.rows[0].adopted * 2, requests);
    assert.equal(stats.rows[0].tokens, 49 * requests);
    assert.equal(stats.rows[0].wins + stats.rows[0].losses + stats.rows[0].draws, 1);
    console.log(
      "松间棋手模拟终局",
      state.moves.length,
      "手，战术",
      stats.tactics,
      "手，模型请求",
      requests,
    );
  } finally {
    await close();
  }
});

Deno.test("松间棋手 · 无工具能力的指定模型在落黑前被拦截，悔棋与结束阻止后续模型请求", async () => {
  const gates = [Promise.withResolvers<Result>(), Promise.withResolvers<Result>()];
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let n = 0;
  const { owner, close } = installed(
    () => {
      started[n]?.resolve();
      return gates[n++]?.promise ?? Promise.resolve(pineAnswer());
    },
    undefined,
    () =>
      Promise.resolve({
        models: [{
          exact_model: "text@local",
          api_types: ["llm"],
          capabilities: { json_schema: true, tool_call: false },
        }],
      }),
  );
  try {
    const { state } = await owner("", { opponent: "xllm" });
    const path = "/" + state.id;
    const model = (await owner("/models")).models[0];
    assert.equal(model.tools, false);
    await owner(path + "/play", { type: "move", revision: 1, point: 112, aiModel: model.id }, 400);
    assert.equal((await owner(path)).state.revision, 1);
    assert.equal(n, 0);
    for (let i = 0; i < 2; i++) {
      await owner(path + "/play", { type: "move", point: 112, revision: 1 + i * 2 });
      await started[i].promise;
      await owner(path + "/play", { type: i ? "end" : "undo", revision: 2 + i * 2 });
      gates[i].resolve(queryBoard());
      await delay(15);
      assert.equal(n, i + 1);
      assert.deepEqual((await owner(path)).state.moves, i ? [112] : []);
      assert.equal((await owner(path + "/analysis")).analysis.turns.length, 0);
    }
  } finally {
    for (const gate of gates) gate.resolve(pineAnswer());
    await close();
  }
});
