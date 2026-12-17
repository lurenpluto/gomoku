import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = Deno.args[0];
const app = "gomoku.lurenpluto.bns.did", instance = app + "@alice";
const target = { kind: "app", app_instance_id: instance };
const share = "inv-packed", did = "did:bns:bob";
const groupId = "fixture-routing-group", groupModel = "small:reasoning-low@private";
const fake = (claims) =>
  "fixture." +
  btoa(
    JSON.stringify({
      iss: "verify-hub",
      exp: Math.floor(Date.now() / 1000) + 7200,
      ...claims,
    }),
  ).replaceAll("=", "") + ".fixture";
const service = fake({
  principal_kind: "app",
  appid: app,
  app_instance_id: instance,
  app_owner_user_id: "alice",
  sub: "alice",
});
const owner = fake({ principal_kind: "user", sub: "alice" });
const guest = fake({
  principal_kind: "user",
  sub: did,
  restricted: true,
  resource_share: share,
  resource_share_did: did,
});
for (
  const [key, value] of Object.entries({
    APP_ID: app,
    APP_DID: "did:bns:gomoku.lurenpluto",
    APP_INSTANCE_ID: instance,
    APP_TOKEN: "fixture-device",
    SERVICE_PORT: "0",
    OWNER_USER_ID: "alice",
    HOST_GATEWAY: "test.invalid",
    ZONE_HOST: "zone.invalid",
    DATA_DIR: root,
  })
) Deno.env.set("BUCKYOS_" + key, value);

const local = Deno.serve;
let server, base, shareRequest;
Deno.serve = (spec, handler) => {
  assert.equal(spec.hostname, "0.0.0.0");
  server = local({ ...spec, hostname: "127.0.0.1", onListen() {} }, handler);
  base = "http://127.0.0.1:" + server.addr.port;
  return server;
};
const http = globalThis.fetch;
const observed = [];
const json = { "content-type": "application/json" };
async function callback(operation) {
  const { resource_id, callback_secret } = shareRequest;
  const response = await http(
    base + "/sdk/appservice/resource-share/callback",
    {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        operation,
        invite_id: share,
        resource_id,
        callback_secret,
        did,
      }),
    },
  );
  const data = await response.json();
  assert.equal(data.ok, true);
  return data;
}
let failure;
globalThis.fetch = async (input, init) => {
  try {
    const { method, params, sys } = JSON.parse(init.body);
    observed.push(method);
    const serviceName = [
        "helper.llm_chat",
        "models.list",
        "chat.completions.create",
        "routing.groups.list",
        "route.resolve",
      ].includes(
        method,
      )
      ? "aicc"
      : method === "resource.share.issue"
      ? "control-panel"
      : "verify-hub";
    assert.equal(String(input), "http://test.invalid:3180/kapi/" + serviceName);
    const response = (result) => Response.json({ result, sys: [sys[0]] });
    if (method === "login_by_jwt") {
      assert.deepEqual(params.target, target);
      assert.equal(params.jwt, "fixture-device");
      if (observed.length === 1) {
        return new Response("gateway starting", { status: 503 });
      }
      return response({ session_token: service, refresh_token: "fixture" });
    }
    assert.equal(sys[1], service);
    if (method === "routing.groups.list") {
      assert.deepEqual(params, {});
      return response({
        groups: [{
          group_id: groupId,
          version: 3,
          name: "快速对战",
          updated_at_ms: 321,
          usecases: { "llm.chat": { model: { value: groupModel } } },
          app_ids: ["private"],
        }],
      });
    }
    if (method === "route.resolve") {
      assert.deepEqual(params, {
        api_type: "llm",
        logical_model: "llm.chat",
        requirements: observed.filter((m) => m === method).length > 1 ? { json_schema: true, tool_call: true } : { json_schema: true },
        disable: { web_search: true },
        route_group: groupId,
        estimated_output_tokens: 192,
        execution_mode: "immediate",
      });
      return response({ selected_exact_model: groupModel });
    }
    if (method === "models.list") {
      assert.deepEqual(params, { view: "use" });
      return response({
        models: [{
          exact_model: "test-model:reasoning-low@private",
          api_types: ["llm"],
          capabilities: { json_schema: true },
        }],
      });
    }
    if (method === "helper.llm_chat" || method === "chat.completions.create") {
      if (method === "helper.llm_chat") {
        assert.equal(params.logical_model, "llm.chat");
        assert.equal(params.requirements.json_schema, true);
        assert.equal(params.disable.web_search, true);
        assert.ok(!("exact_model" in params));
        assert.equal(
          params.route_group,
          observed.filter((m) => m === method).length >= 3 ? groupId : undefined,
        );
      } else {
        assert.equal(params.exact_model, "test-model:reasoning-low@private");
        assert.equal(params.web_search, false);
        assert.ok(
          !("requirements" in params || "logical_model" in params || "route_group" in params ||
            "disable" in params),
        );
      }
      assert.equal(params.execution_mode, "immediate");
      assert.equal(params.response_format.type, "json_schema");
      assert.equal(params.response_format.json_schema.strict, true);
      assert.ok(
        params.response_format.json_schema.schema.properties.intent.enum
          .includes("布局"),
      );
      assert.match(params.idempotency_key, /^[0-9a-f]{64}$/);
      assert.doesNotMatch(
        JSON.stringify({ ...params, exact_model: undefined, route_group: undefined }),
        /alice|inv-packed|fixture|did:|private|快速对战/,
      );
      const choices = params.response_format.json_schema.schema.properties.point.enum;
      assert.equal(choices.length, 8);
      if (params.tools) {
        assert.deepEqual(params.tools.map((t) => t.name).sort(), ["compare_moves", "simulate_reply"]);
        assert.equal(params.requirements.tool_call, true);
        return response({
          status: "succeeded",
          task_id: "private",
          message: { role: "assistant", content: [{
            type: "tool_use", call_id: "first", name: "compare_moves", args: { points: choices },
          }] },
          usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 },
          route_trace: { attempts: [], final_model: groupModel },
        });
      }
      if (params.messages.at(-1)?.role === "tool") {
        assert.match(JSON.stringify(params.messages.at(-1)), /attack/);
        assert.equal(params.requirements.tool_call, undefined);
      }
      if (observed.filter((m) => m === method).length === 2) {
        return Response.json({
          error: "private",
          code: "quota_exhausted",
          data: { code: "quota_exhausted", message: "private" },
          sys: [sys[0]],
        });
      }
      return response({
        status: "succeeded",
        task_id: "private",
        message: {
          role: "assistant",
          content: [{
            type: "text",
            text: JSON.stringify({ point: choices[2], intent: "连接" }),
          }],
        },
        usage: { input_tokens: 101, output_tokens: 5, total_tokens: 106 },
        route_trace: {
          attempts: [],
          final_model: params.exact_model ?? (params.route_group ? groupModel : "test-model@private"),
        },
      });
    }
    if (method === "verify_token") {
      assert.deepEqual(params.expected_target, target);
      return response([owner, guest].includes(params.session_token));
    }
    assert.equal(method, "resource.share.issue");
    assert.deepEqual(params.audience, { kind: "open" });
    shareRequest = params;
    assert.equal((await callback("inspect")).sharer, "alice");
    return response({
      invite_id: share,
      url: "https://zone.invalid/sso/share/" + share,
    });
  } catch (error) {
    failure = error;
    throw error;
  }
};
try {
  await import(pathToFileURL(join(root, "main.ts")).href);
  const page = await http(base + "/");
  assert.ok((await page.text()).includes("松间五子棋"));
  assert.match(
    page.headers.get("content-security-policy"),
    /frame-src zone\.invalid;/,
  );
  assert.equal((await http(base + "/agent.js")).status, 200);
  assert.equal((await http(base + "/coach.js")).status, 200);
  assert.equal((await http(base + "/coach.ts")).status, 404);
  assert.equal((await http(base + "/away.js")).status, 200);
  assert.equal((await http(base + "/frame/app-frame.mjs")).status, 200);
  assert.equal((await http(base + "/frame/node.mjs")).status, 404);
  assert.equal((await http(base + "/frame/xllm.mjs")).status, 404);
  const config = await (await http(base + "/api/config")).json();
  assert.match(config.version, /^\d+\.\d+\.\d+$/);
  assert.equal(config.coach, true);
  assert.equal((await http(base + "/turns.js")).status, 200);
  assert.equal((await http(base + "/models.js")).status, 200);
  const ui = await http(base + "/diagnostics.js");
  assert.equal(ui.status, 200);
  assert.match(await ui.text(), /schemaVersion: room\?\.xllm \? 3 : 2/);
  const request = async (path, token, data, status = 200) => {
    const r = await http(base + "/api/rooms" + path, {
      method: data ? "POST" : "GET",
      headers: {
        ...json,
        "x-gomoku": "1",
        cookie: "buckyos_session_token=" + token,
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    const result = await r.json();
    if (failure) throw failure;
    assert.equal(r.status, status, JSON.stringify(result));
    if (path.endsWith("/play")) {
      assert.equal(result.trace.side, token === owner ? "black" : "white");
      assert.equal(result.trace.revision, result.state.revision);
      assert.equal(result.trace.transport, "http");
    }
    return result.state ?? result;
  };
  await request("", "invalid", {}, 401);
  await request("", "invalid", undefined, 401);
  assert.deepEqual(await request("", owner), { canCreate: true, rooms: [] });
  const initial = await request("", owner, { did: "" }, 201);
  const path = "/" + initial.id;
  assert.equal(initial.invitation, "https://zone.invalid/sso/share/" + share);
  await callback("prepare");
  await callback("commit");
  await callback("resume");
  assert.deepEqual(await request("", guest), {
    canCreate: false,
    rooms: [{
      id: initial.id,
      revision: 1,
      me: "white",
      turn: "black",
      count: 0,
      waiting: false,
      expires: initial.expires,
    }],
  });
  await request(path + "/play", owner, {
    type: "move",
    point: 112,
    revision: 1,
  });
  await request(path + "/play", guest, {
    type: "move",
    point: 113,
    revision: 2,
  });
  assert.deepEqual((await request(path, owner)).moves, [112, 113]);
  const undone = await request(path + "/play", owner, { type: "undo", revision: 3 });
  assert.deepEqual(undone.moves, []);
  assert.deepEqual(undone.undo, { limit: 2, black: 1, white: 2, count: 0 });
  const ended = await request(path + "/play", guest, { type: "end", revision: 4 });
  assert.equal(ended.winner, "ended");
  assert.deepEqual((await request("", owner)).rooms, []);
  await request("", guest, { opponent: "ai" }, 403);
  const aiRoom = await request("", owner, { opponent: "ai" }, 201);
  assert.ok(aiRoom.ai && !aiRoom.invitation);
  const aiPath = "/" + aiRoom.id;
  await request(aiPath, guest, undefined, 403);
  await request(aiPath + "/analysis", guest, undefined, 403);
  assert.equal(observed.filter((m) => m === "resource.share.issue").length, 1);
  await request("/models", guest, undefined, 403);
  await request("/stats", guest, undefined, 403);
  const { models } = await request("/models", owner);
  assert.equal(models.length, 1);
  assert.doesNotMatch(JSON.stringify(models), /private/);
  await request("/groups", guest, undefined, 403);
  const { groups } = await request("/groups", owner);
  assert.equal(groups[0].name, "快速对战");
  assert.doesNotMatch(JSON.stringify(groups), /fixture|private|group_id/);
  for (const revision of [1, 3, 5, 7]) {
    await request(aiPath + "/play", owner, {
      type: "move",
      point: [112, 0, 224, 81][(revision - 1) / 2],
      aiGroup: revision === 7 ? groups[0].id : undefined,
      aiModel: revision === 5 ? models[0].id : undefined,
      revision,
    });
    const response = await http(
      base + "/api/rooms" + aiPath + "?after=" + (revision + 1),
      {
        headers: { "x-gomoku": "1", authorization: "Bearer " + owner },
        signal: AbortSignal.timeout(4000),
      },
    );
    if (failure) throw failure;
    const update = await response.json();
    assert.equal(update.state.revision, revision + 2);
    assert.equal(update.trace.transport, "ai");
    assert.equal(update.trace.side, "white");
    assert.doesNotMatch(JSON.stringify(update), /private|fixture|alice/);
    if (revision === 1) {
      assert.equal(update.trace.ai.source, "aicc");
      assert.equal(update.trace.ai.totalTokens, 106);
      assert.equal(update.trace.ai.model, "test-model");
    } else if (revision === 7) {
      assert.equal(update.trace.ai.source, "aicc");
      assert.equal(update.trace.ai.groupTag, groups[0].id.slice(0, 8));
      assert.equal(update.trace.ai.planned, "small:reasoning-low");
      assert.equal(update.trace.ai.model, update.trace.ai.planned);
      assert.equal(update.trace.ai.requested, undefined);
    } else if (revision === 5) {
      assert.equal(update.trace.ai.source, "aicc");
      assert.equal(update.trace.ai.model, "test-model:reasoning-low");
      assert.equal(update.trace.ai.requested, update.trace.ai.model);
    } else {
      assert.equal(update.trace.ai.source, "fallback");
      assert.equal(update.trace.ai.reason, "quota_exhausted");
    }
  }
  const details = await request(aiPath + "/analysis", owner);
  assert.equal(details.analysis.turns.length, 4);
  assert.equal(details.analysis.turns[1].ai.reason, "quota_exhausted");
  assert.ok((await request(aiPath, owner)).clock.times.every(Number.isFinite));
  assert.equal(observed.filter((m) => m === "helper.llm_chat").length, 3);
  assert.equal(observed.filter((m) => m === "routing.groups.list").length, 2);
  assert.equal(observed.filter((m) => m === "route.resolve").length, 1);
  assert.equal(
    observed.filter((m) => m === "chat.completions.create").length,
    1,
  );
  const { stats } = await request("/stats", owner);
  assert.equal(stats.calls, 4);
  assert.equal(stats.rows.length, 4);
  assert.doesNotMatch(JSON.stringify(stats), /private|alice|fixture/);
  const again = await request(aiPath + "/play", owner, { type: "undo", revision: 9 });
  assert.equal(again.moves.length, 6);
  await request(aiPath + "/play", owner, { type: "move", point: 14, revision: again.revision });
  const tactical = await request(aiPath + "?after=" + (again.revision + 1), owner);
  assert.equal(tactical.moves.at(-1), 81);
  const last = (await request(aiPath + "/analysis", owner)).analysis.turns.at(-1);
  assert.deepEqual(last.ai, { source: "tactic", reason: "fork" });
  assert.deepEqual(last.choices, [81]);
  assert.equal(observed.filter((m) => m === "helper.llm_chat").length, 3);
  assert.equal((await request("/stats", owner)).stats.calls, 4);
  const pine = await request("", owner, { opponent: "xllm" }, 201);
  assert.equal(pine.xllm, true);
  const pinePath = "/" + pine.id;
  await request(pinePath + "/play", owner, {
    type: "move", point: 112, revision: 1, aiGroup: groups[0].id, autoTactics: false,
  });
  const played = await request(pinePath + "?after=2", owner);
  assert.equal(played.moves.length, 2);
  const summary = (await request(pinePath + "/analysis", owner)).analysis.turns[0].ai;
  assert.equal(summary.autoTactics, false);
  assert.equal(summary.source, "aicc", JSON.stringify(summary));
  assert.equal(summary.loop.calls.length, 2);
  assert.equal(summary.loop.tools[0].rows.length, 8);
  assert.equal(summary.totalTokens, 156);
  assert.doesNotMatch(JSON.stringify(summary), /private|fixture|alice/);
  assert.equal(observed.filter((m) => m === "helper.llm_chat").length, 5);
  console.log("PIKG / AppService SDK + mock kRPC", observed);
} finally {
  if (failure) console.error(failure);
  await server?.shutdown();
  globalThis.fetch = http;
}
Deno.exit(0);
