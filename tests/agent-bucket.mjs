import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { bucket } from "../app/sdk/node.mjs";
import { buckyos } from "../app/sdk.ts";
import { connect } from "../app/platform.ts";
import { create, join, play } from "../app/game.ts";
import { shortlist } from "../app/ai.ts";

const tool = pathToFileURL(Deno.args[0] + "/cli/");
const { installHost } = await import(new URL("runtime/host.ts", tool).href);
const { createBucketModule } = await import(new URL("modules/bucket.ts", tool).href);
const put = createBucketModule().commands.find((c) => c.verb === "put");
const app = "gomoku.example.bns.did", owner = "alice", agent = "jarvis.zone.invalid";
const instance = app + "@" + owner;
const token = "fixture." + btoa(JSON.stringify({
  iss: "verify-hub",
  exp: Math.floor(Date.now() / 1000) + 7200,
  principal_kind: "app",
  appid: app,
  app_instance_id: instance,
  app_owner_user_id: owner,
  sub: owner,
})) + ".fixture";
for (
  const [name, value] of Object.entries({
    APP_ID: app,
    APP_DID: "did:bns:gomoku.example",
    DATA_DIR: "/tmp",
    OWNER_USER_ID: owner,
    APP_INSTANCE_ID: instance,
    APP_TOKEN: token,
    HOST_GATEWAY: "gateway.invalid",
    ZONE_HOST: "zone.invalid",
  })
) Deno.env.set("BUCKYOS_" + name, value);

const room = create(owner);
const white = { id: "agent:" + agent, owner: false };
join(room, white.id);
play(room, { id: owner, owner: true }, { type: "move", point: 112, revision: 1 });
const { revision } = room, { choices } = shortlist(room.moves);
const request = crypto.randomUUID();
const id = bucket.userBucketId(app, owner, "moves"), key = "turns/" + request + ".json";
const point = choices[0];
const data = new TextEncoder().encode(JSON.stringify({ request, revision, point }));
const origin = "http://gateway.invalid:3180";
const path = origin + "/bucket/v1/" + id + "/" + key;
const binding = {
  bucket_id: id,
  key,
  created_by: owner + "|" + agent,
  version: 1,
  size: data.length,
};
let stored;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const headers = new Headers(init.headers);
  if (init.method === "PUT") {
    assert.equal(url, path);
    assert.equal(headers.get("authorization"), "Bearer fixture-agent");
    assert.equal(headers.get("if-none-match"), "*");
    assert.equal(headers.get("content-type"), "application/json");
    if (stored) return Response.json({ error: "precondition_failed" }, { status: 412 });
    stored = await init.body.bytes();
    return Response.json({ created: true, version: binding.version });
  }
  assert.ok(stored);
  if (url === origin + "/kapi/nfs-server") {
    const { method, params, sys } = JSON.parse(init.body);
    assert.equal(method, "bucket.get");
    assert.equal(sys[1], token);
    assert.deepEqual(params, { bucket_id: id, key });
    return Response.json({ result: binding, sys: [sys[0]] });
  }
  assert.equal(url, path + "?version=1");
  assert.equal(headers.get("authorization"), "Bearer " + token);
  return new Response(stored);
};

installHost({
  readFile: (file) => {
    assert.equal(file, "move.json");
    return Promise.resolve(data);
  },
});
const send = () =>
  put.handler({
    connection: { endpoint: origin + "/kapi" },
    session: { ensureValid: () => Promise.resolve({ token: "fixture-agent" }) },
  }, {
    target: bucket.bucketObjUrl(id, key),
    file: "move.json",
    content_type: "application/json",
    if_absent: true,
  });
await connect();
try {
  assert.equal((await send()).created, true);
  await assert.rejects(send, { code: "BUCKET_PRECONDITION_FAILED" });
  const client = buckyos.getBucketClient();
  const meta = await client.get(id, key);
  assert.deepEqual(meta, binding);
  const answer = await (await client.fetchObject(id, key, { version: meta.version })).json();
  assert.deepEqual(answer, { request, revision, point });
  const move = { type: "move", revision: answer.revision, point: answer.point };
  play(room, white, move);
  assert.throws(() => play(room, white, move), { status: 409 });
  assert.deepEqual(room.moves, [112, point]);
} finally {
  buckyos.logout(false);
}
console.log(
  "Bucket · 真实 CLI 处理函数和 AppService SDK 通过模拟网关完成白棋回传，重复写入和重复落子均被拒绝",
);
