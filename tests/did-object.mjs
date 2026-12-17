import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { beginTurn, InvalidReply, validateMove } from "../app/agent.ts";
import { agentSeat, create, join as sit, play, view } from "../app/game.ts";
import { actor } from "../app/platform.ts";
import { shortlist } from "../app/tactics.ts";

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos";
const sdk = process.env.BUCKYOS_TOOL_ROOT || join(root, "libexec/buckyos-tool");
const { DIDObjectClient } = await import(join(sdk, "dist/index.mjs"));
const controller = "did:bns:gomoku.example";
const authority = "gomoku.example.bns.did";
const context = "https://buckyos.org/ns/did-object/v1";
const black = { id: "alice", owner: true };
const coach = randomUUID(), player = randomUUID();

function move(room, point) {
  play(room, black, { type: "move", point, revision: room.revision });
  room.agent.pending = beginTurn();
}
function game(first) {
  const room = create(black.id);
  sit(room, agentSeat.id);
  room.agent = { results: [] };
  move(room, first);
  return room;
}

const a = game(112), b = game(96);
const object = (room) => "obj://" + authority + "/rooms/" + room.id;
const did = (room) => controller + ":rooms:" + room.id;
const path = (room) => "/kapi/" + authority + "/obj/rooms/" + room.id;
const web = (room) => "/objects/rooms/" + room.id;
const form = (href, op) => [{ href, op, contentType: "application/json" }];
const integer = { type: "integer" };
function action(room, name, description, fields, write = false) {
  return {
    description: description + "，必填参数 " + Object.keys(fields).join("、"),
    input: { type: "object", properties: fields, required: Object.keys(fields) },
    "x-buckyos:risk": write ? "write" : "read_only",
    "x-buckyos:action": { effect: write ? "write" : "read" },
    "x-buckyos:rbac": { resource: object(room), action: write ? "write" : "read" },
    forms: form("methods/" + name, "invokeaction"),
  };
}

function profile(room, writer, endpoint) {
  return {
    "@context": ["https://www.w3.org/2022/wot/td/v1.1", context],
    id: endpoint + "?type=profile",
    title: "松间五子棋 · " + room.id.slice(0, 8),
    "x-buckyos:kind": "gomoku.room",
    "x-buckyos:summary_props": ["position"],
    properties: {
      position: {
        type: "object",
        readOnly: true,
        description: "15×15 黑先，黑白交替，五连或长连胜。moves 从左上 0 逐行编号，先读最新 revision。",
        forms: form("props/position", "readproperty"),
      },
    },
    actions: {
      review: action(room, "review", "只读查看当前棋谱前 ply 手", { revision: integer, ply: integer }),
      ...(writer && room.agent.pending && !room.winner && {
        play: action(room, "play", "按原请求执白，从 choices 选一点提交一次", {
          revision: integer,
          request: { type: "string" },
          point: integer,
        }, true),
      }),
    },
    events: {},
  };
}

function position(room, writer) {
  const { id, revision, moves, turn, winner } = view(room, agentSeat);
  return {
    id,
    revision,
    moves,
    turn,
    winner,
    ...(writer && turn === "white" && room.agent.pending && {
      request: room.agent.pending.request,
      choices: shortlist(moves).choices,
    }),
  };
}

const api = createServer(async (req, res) => {
  function send(value, code = 200) {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(value));
  }
  const fail = (code, status) => send({ error: { code, message: code } }, status);
  const url = new URL(req.url, origin);
  const prefix = url.pathname.startsWith("/objects/") ? web : path;
  const room = [a, b].find((r) =>
    url.pathname === prefix(r) || url.pathname.startsWith(prefix(r) + "/")
  );
  if (!room) return fail("not_found", 404);
  const writer = req.headers.authorization === "Bearer " + player;
  if (!writer && (room !== a || req.headers.authorization !== "Bearer " + coach)) {
    return fail("denied", 403);
  }
  const endpoint = origin + prefix(room);
  const part = url.pathname.slice(prefix(room).length);
  if (req.method === "GET") {
    if (!part && url.search === "?type=profile") return send(profile(room, writer, endpoint));
    if (!part && !url.search) {
      return send({
        "@context": ["https://www.w3.org/ns/did/v1", context],
        id: did(room),
        controller,
        alsoKnownAs: [origin + web(room), object(room)],
        service: [{
          id: "#did-object",
          type: "DIDObjectService",
          serviceEndpoint: endpoint,
          profile: endpoint + "?type=profile",
          kind: "gomoku.room",
        }],
      });
    }
    if (part === "/props/position") return send(position(room, writer));
  }
  if (req.method !== "POST" || !["/methods/review", "/methods/play"].includes(part)) {
    return fail("not_found", 404);
  }
  if (!writer && part === "/methods/play") return fail("denied", 403);
  try {
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 4096) return fail("too_large", 413);
    }
    const { method, params, obj_did } = JSON.parse(text);
    if (part !== "/methods/" + method || (obj_did && obj_did !== did(room))) {
      return fail("bad_target", 400);
    }
    if (params?.revision !== room.revision) return fail("stale_revision", 409);
    if (method === "review") {
      const { ply } = params;
      if (!Number.isInteger(ply) || ply < 0 || ply > room.moves.length) return fail("bad_ply", 400);
      return send({
        result: { id: room.id, revision: room.revision, moves: room.moves.slice(0, ply) },
      });
    }
    if (!room.agent.pending || room.winner) return fail("inactive", 409);
    const point = validateMove(params, room);
    play(room, agentSeat, { type: "move", point, revision: room.revision });
    delete room.agent.pending;
    send({ result: { id: room.id, revision: room.revision, point } });
  } catch (e) {
    if (e instanceof InvalidReply) return fail("invalid_turn", 409);
    fail("bad_request", 400);
  }
});

const home = await mkdtemp("/tmp/gomoku-objects-");
await new Promise((resolve, reject) => api.once("error", reject).listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + api.address().port;
const client = (token) => new DIDObjectClient({ origin, sessionToken: () => token });
async function agent(token, ...args) {
  const { stdout } = await promisify(execFile)(join(root, "bin/opendan/agent_tool"), args, {
    cwd: home,
    timeout: 8000,
    env: {
      HOME: home,
      BUCKYOS_ROOT: home,
      BUCKYOS_TOOL_ENDPOINT: origin,
      BUCKYOS_APPCLIENT_SESSION_TOKEN: token,
    },
  });
  const response = JSON.parse(stdout);
  assert.equal(response.status, "success");
  return response.detail;
}
const read = async (room) =>
  JSON.parse((await agent(player, "read", "uri=" + object(room), "property=position")).content);
const invoke = async (token, room, method, params) =>
  (await agent(token, "xcall", object(room), method, "--params", JSON.stringify(params))).result;
const pick = ({ request, revision, choices }) => ({ request, revision, point: choices[0] });

async function checkOrigin() {
  const headers = [];
  const other = createServer((req, res) => {
    headers.push(req.headers.authorization === "Bearer " + coach);
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "denied", message: "denied" } }));
  });
  await new Promise((resolve, reject) => other.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + other.address().port + web(a);
    await assert.rejects(agent(coach, "read", "uri=" + url, "property=position"));
    assert.ok(headers.length > 0 && headers.every((present) => !present));
    headers.length = 0;
    await assert.rejects(client(coach).card(url), { status: 403 });
    assert.deepEqual(headers, [true]);
    console.log("异源回环 · agent_tool 未携带本区身份，SDK 会附带回调提供的测试凭据");
  } finally {
    other.close();
  }
}

try {
  const acting = (principal_kind) => {
    const body = { principal_kind, sub: black.id, exp: Math.floor(Date.now() / 1000) + 60 };
    const token = "test." + Buffer.from(JSON.stringify(body)).toString("base64url") + ".test";
    const req = new Request(origin, { headers: { authorization: "Bearer " + token } });
    return actor(req, { owner: black.id, verify: () => Promise.resolve(true) });
  };
  assert.equal((await acting("user")).owner, true);
  await assert.rejects(acting("agent"), { status: 401 });
  console.log("登录边界 · 即使模拟验证通过，原玩家接口也拒绝 Agent 身份");

  const viewer = client(coach), writer = client(player);
  assert.throws(() => viewer.endpoint("obj://gomoku/rooms/test"), { code: "bad_request" });
  assert.equal(viewer.endpoint(object(a)), origin + path(a));
  assert.equal((await viewer.card(object(a))).id, did(a));
  assert.deepEqual(Object.keys((await viewer.profile(object(a))).actions), ["review"]);
  await assert.rejects(client().card(object(a)), { status: 403 });
  await assert.rejects(viewer.card(object(b)), { status: 403 });
  const initial = await viewer.readProperty(object(a), "position");
  assert.deepEqual(initial, { id: a.id, revision: 2, moves: [112], turn: "white", winner: null });
  const summary = await agent(coach, "read", "uri=" + object(a));
  assert.equal(summary.object.object_did, did(a));
  assert.match(summary.content, /review: .*revision、ply.*effect: read/);
  assert.doesNotMatch(summary.content, /play:|request|secret|invitation/);
  const input = { revision: 2, ply: 1 };
  const reviewed = await invoke(coach, a, "review", input);
  assert.deepEqual(reviewed, { id: a.id, revision: 2, moves: [112] });
  assert.deepEqual(reviewed, await viewer.invoke(object(a), "review", input));
  const direct = origin + web(a);
  assert.equal((await viewer.card(direct)).id, did(a));
  const viaWeb = await agent(coach, "read", "uri=" + direct, "property=position");
  assert.deepEqual(JSON.parse(viaWeb.content), initial);
  const viaAction = await agent(coach, "xcall", direct, "review", "--params", JSON.stringify(input));
  assert.deepEqual(viaAction.result, reviewed);
  console.log("教练 · SDK 与 agent_tool 均能发现和复盘，未授权棋局不可读");
  await checkOrigin();

  const discovery = await agent(player, "read", "uri=" + object(a));
  assert.match(discovery.content, /play: .*revision、request、point.*effect: write/);
  const [one, two] = await Promise.all([read(a), read(b)]);
  assert.equal(one.revision, two.revision);
  assert.notEqual(one.request, two.request);
  assert.deepEqual(one.moves, [112]);
  assert.deepEqual(two.moves, [96]);
  const first = pick(one);
  await assert.rejects(viewer.invoke(object(a), "play", first), { status: 403 });
  await assert.rejects(writer.invoke(object(b), "play", first), { code: "invalid_turn" });
  await assert.rejects(writer.invoke(object(a), "play", { ...first, point: 112 }), {
    code: "invalid_turn",
  });
  const receipt = await invoke(player, a, "play", first);
  assert.deepEqual(receipt, { id: a.id, revision: 3, point: first.point });
  assert.deepEqual(a.moves, [112, first.point]);
  assert.deepEqual(b.moves, [96]);
  await assert.rejects(writer.invoke(object(a), "play", first), { code: "stale_revision" });
  assert.deepEqual(Object.keys((await writer.profile(object(a))).actions), ["review"]);
  await writer.invoke(object(b), "play", pick(two));
  assert.deepEqual((await read(b)).moves, [96, two.choices[0]]);
  assert.deepEqual((await read(a)).moves, [112, first.point]);
  console.log("棋手 · 同一模拟身份交替操作两盘，拒绝越权、串局、非法落点和重复提交");

  move(a, 110);
  const old = pick(await read(a));
  play(a, black, { type: "undo", revision: a.revision });
  delete a.agent.pending;
  move(a, 110);
  await assert.rejects(writer.invoke(object(a), "play", old), { code: "stale_revision" });
  const fresh = pick(await read(a));
  a.agent.pending = beginTurn(a.agent.pending);
  await assert.rejects(writer.invoke(object(a), "play", fresh), { code: "invalid_turn" });
  const last = pick(await read(a));
  play(a, black, { type: "end", revision: a.revision });
  await assert.rejects(writer.invoke(object(a), "play", last), { code: "stale_revision" });
  const final = await read(a);
  assert.equal(final.winner, "ended");
  assert.equal(final.request, undefined);
  assert.deepEqual(final.moves, [112, first.point, 110]);
  assert.deepEqual((await invoke(coach, a, "review", { revision: final.revision, ply: 1 })).moves, [
    112,
  ]);
  console.log("版本 · 悔棋、同版本重发、提前结束均拒绝旧请求，仍可按手数复盘");
} finally {
  api.close();
  await rm(home, { recursive: true, force: true });
}
