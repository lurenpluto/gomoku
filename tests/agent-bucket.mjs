import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { bucket } from "../app/sdk/node.mjs";
import { buckyos } from "../app/sdk.ts";
import { connect } from "../app/platform.ts";
import { Rooms } from "../app/game.ts";
import { makeApp } from "../app/server.ts";
import { shortlist } from "../app/ai.ts";

const tool = pathToFileURL(Deno.args[0] + "/cli/");
const { installHost } = await import(new URL("runtime/host.ts", tool).href);
const { createBucketModule } = await import(new URL("modules/bucket.ts", tool).href);
const put = createBucketModule().commands.find((c) => c.verb === "put");
const app = "gomoku.lurenpluto.bns.did", owner = Deno.args[1] || "alice", agent = "jarvis.zone.invalid";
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
    APP_DID: "did:bns:gomoku.lurenpluto",
    DATA_DIR: "/tmp",
    OWNER_USER_ID: owner,
    APP_INSTANCE_ID: instance,
    APP_TOKEN: token,
    HOST_GATEWAY: "gateway.invalid",
    ZONE_HOST: "zone.invalid",
  })
) Deno.env.set("BUCKYOS_" + name, value);

const id = bucket.userBucketId(app, owner, "moves");
const origin = "http://gateway.invalid:3180";
const prefix = origin + "/bucket/v1/" + id + "/";
const data = new Map(), files = new Map(), readers = new Set();
const agentDid = "did:bns:jarvis.example";
const entry = {
  owner_user_id: owner,
  agent_id: agent,
  agent_did: agentDid,
  display_name: "Jarvis",
  install: { state: "ready" },
  permission_mode: "read_write",
};
let share, returnPath;
async function shareCallback(operation) {
  const response = await game.fetch(new Request(
    "http://127.0.0.1/sdk/appservice/resource-share/callback",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...share, operation, did: "did:bns:bob" }),
    },
  ));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  return result;
}
let fault, wrongWriter = false, skillState = "missing";
const manual = Deno.readTextFileSync("skill/skills/cmd_skills/gomoku/SKILL.md");
globalThis.fetch = async (input, init) => {
  try {
    const url = String(input);
    const headers = new Headers(init.headers);
    if (init.method === "PUT") {
      assert.ok(url.startsWith(prefix));
      const key = url.slice(prefix.length);
      assert.equal(headers.get("authorization"), "Bearer fixture-agent");
      assert.equal(headers.get("if-none-match"), "*");
      assert.equal(headers.get("content-type"), "application/json");
      if (data.has(key)) return Response.json({ error: "precondition_failed" }, { status: 412 });
      const bytes = await init.body.bytes();
      const binding = {
        bucket_id: id,
        key,
        is_current: true,
        created_by: owner + "|" + (wrongWriter ? "different.agent" : agent),
        etag: "obj-" + key,
        version: data.size + 1,
        size: bytes.length,
      };
      data.set(key, { binding, bytes });
      if (data.size > 1) {
        for (const notify of readers) notify({ data: { event: "object_created", key } });
      }
      return Response.json({ created: true, version: binding.version });
    }
    if (url.startsWith(prefix)) {
      const [key, query] = url.slice(prefix.length).split("?");
      const { binding, bytes } = data.get(key);
      assert.equal(query, "version=" + binding.version);
      assert.equal(headers.get("authorization"), "Bearer " + token);
      return new Response(bytes, { headers: { "x-bucky-obj-id": binding.etag } });
    }
    const { method, params, sys } = JSON.parse(init.body);
    const ok = (result) => Response.json({ result, sys: [sys[0]] });
    if (method === "verify_token") {
      if (params.session_token.startsWith("coach.")) {
        assert.deepEqual(params.expected_target, { kind: "app", app_instance_id: agent + "@" + owner });
        return ok(true);
      }
      assert.deepEqual(params.expected_target, { kind: "app", app_instance_id: instance });
      return ok(params.session_token.startsWith("test."));
    }
    assert.equal(sys[1], token);
    if (url === origin + "/kapi/control-panel") {
      if (method === "resource.share.issue") {
        assert.deepEqual(params.audience, { kind: "directed", did: "did:bns:bob" });
        const { callback_secret, resource_id } = params;
        returnPath = params.return_path;
        assert.equal(returnPath, "/room/" + params.request_id);
        const challenge = resource_id === "challenge-did-" + params.request_id;
        assert.ok(challenge || resource_id === params.request_id);
        share = { callback_secret, resource_id, invite_id: "inv-bob" };
        const info = await shareCallback("inspect");
        assert.match(info.title, challenge ? /挑战好友/ : /双人对局/);
        assert.deepEqual(info.methods, { did_login: true, oauth: !challenge, password: !challenge });
        return ok({ invite_id: share.invite_id, url: "https://zone.invalid/sso/share/inv-bob" });
      }
      if (method === "user.main_agent.get") return ok({ agent_id: agent });
      assert.equal(method, "agent.list");
      return ok({
        agents: [{ ...entry, owner_user_id: "elsewhere" }, {
          ...entry,
          agent_id: "readonly",
          display_name: "只读助手",
          permission_mode: "read_only",
        }, entry],
      });
    }
    if (url === origin + "/kapi/" + agent) {
      if (method === "skills.ui_get") return ok({ names: ["ui_core", "gomoku"] });
      assert.equal(method, "skills.list");
      assert.equal(params.kind, "work");
      return ok(
        skillState === "missing" ? [] : [{
          kind: "work",
          name: "gomoku",
          enabled: true,
          scope: "ui",
          install: {
            pikg: {
              app_id: "gomoku-skill.lurenpluto.bns.did",
              version: "0.1.0",
              pikg_digest: "sha256:f7a6fb62e19d1e613393a451b3bbe6613415f1f031c95d5e4c41eb6f7c33f608",
            },
          },
        }],
      );
    }
    assert.equal(url, origin + "/kapi/nfs-server");
    assert.equal(method, "bucket.get");
    assert.equal(params.bucket_id, id);
    const saved = data.get(params.key);
    return saved
      ? ok(saved.binding)
      : Response.json({ error: "no_such_key: absent", code: "no_such_key", sys: [sys[0]] });
  } catch (error) {
    fault = error;
    throw error;
  }
};
installHost({ readFile: (name) => Promise.resolve(files.get(name)) });
const forms = [];
let rule;
async function submit(text) {
  const lines = text.split("\n");
  const { moves, choices, request, revision } = JSON.parse(lines[1]);
  const skill = lines[0].includes("按当前对话中的 gomoku 手册执行");
  const game = /^松间五子棋 \/ gomoku \/ ([a-f0-9]{8}) \/ 第 (\d+) 手/.exec(lines[0]);
  assert.ok(game);
  assert.equal(JSON.parse(lines[1]).owner, owner);
  assert.doesNotMatch(text, /pine-1/);
  assert.equal(Number(game[2]), moves.length + 1);
  assert.ok(Number.isInteger(revision) && revision >= moves.length + 1);
  const command = lines.find((line) => line.startsWith("buckyos bucket put "));
  let marker;
  if (skill) {
    assert.equal(lines.length, 2);
    assert.doesNotMatch(text, /bucket|15×15|--if-absent/);
  } else if (command) {
    assert.match(text, /未加载时只写/);
    assert.match(text, /15×15/);
    assert.match(text, /两处 UUID/);
    rule = { game: game[1], command, request };
  } else {
    assert.equal(lines.length, 2);
    assert.equal(rule?.game, game[1]);
    assert.doesNotMatch(text, /15×15|bucket|\.json/);
  }
  if (skill || skillState === "active") {
    const template = manual.split("\n").find((line) => line.startsWith("buckyos bucket put "));
    rule = { game: game[1], command: template.replace("OWNER", owner), request: "REQUEST" };
    if (skillState === "active") marker = JSON.parse(manual.match(/固定为 `("[^"]+")`/)[1]);
  }
  const key = "turns/" + request + ".json",
    file = request + ".json",
    target = bucket.bucketObjUrl(id, key);
  assert.deepEqual(choices, shortlist(moves).choices);
  assert.equal(
    rule.command.replaceAll(rule.request, request),
    "buckyos bucket put " + target + " " + file + " --content-type application/json --if-absent",
  );
  forms.push({
    game: game[1],
    mode: skill ? "skill" : command ? "full" : "compact",
    chars: Array.from(text).length,
    marked: !!marker,
  });
  assert.ok(!data.has(key), "重复提交棋谱");
  const point = choices[0];
  files.set(
    file,
    new TextEncoder().encode(JSON.stringify({ request, revision, point, skill: marker })),
  );
  const send = () =>
    put.handler({
      connection: { endpoint: origin + "/kapi" },
      session: { ensureValid: () => Promise.resolve({ token: "fixture-agent" }) },
    }, { target, file, content_type: "application/json", if_absent: true });
  assert.equal((await send()).created, true);
  await assert.rejects(send, { code: "BUCKET_PRECONDITION_FAILED" });
  return point;
}
const { platform, kernel } = await connect();
const rooms = new Rooms(":memory:", instance);
kernel.bucketReader = (bucketId, signal) => {
  assert.equal(bucketId, id);
  const pending = Promise.withResolvers();
  readers.add(pending.resolve);
  signal.addEventListener("abort", () => pending.resolve(null), { once: true });
  return Promise.resolve({
    pullEvent: () => pending.promise,
    close: () => {
      readers.delete(pending.resolve);
      return Promise.resolve();
    },
  });
};
const hostPage =
  `<!doctype html><meta charset="utf-8"><style>body{background:#102725;color:#fff;font:14px system-ui}</style>
<body>模拟 Jarvis<button id="change">更换会话</button><button id="message-copy">复制</button><script type="module">
import {ConversationEmbedHost} from "/frame/app-frame.mjs";
let session;
const host=new ConversationEmbedHost({
  accept:origin=>origin==="${owner === "bob" ? "http://localhost:" : "http://127.0.0.1:"}"+location.port,
  onInit:init=>{
    document.body.dataset.target=init.target.kind;
    if(init.target.kind==="agent" && (init.target.agentDid!=="${agentDid}"||init.target.memoryMode!=="no_read_write"))throw Error("wrong agent");
    session=init.target.sessionId || localStorage.getItem("latest");
    host.state(session ? {status:"ready",sessionId:session} : {status:"ready"});
    host.turn("idle");
  },
  async onSend({text}) {
    if(!session) change("trial-session");
    host.turn("running");
    if(text.startsWith("五子棋私人教练")) {
      const item=document.body.appendChild(document.createElement("p"));
      item.className="question";
      item.dataset.text=text;
      item.textContent="已收到教练问题";
      host.turn("idle");
      return;
    }
    const r=await fetch("/test-move",{method:"POST",body:text});
    if(!r.ok)throw Error("submission failed");
    if(window.waitForReply) await window.waitForReply;
    document.body.appendChild(document.createElement("p")).textContent="白棋 · "+await r.text();
    host.turn("idle");
  }
});
function change(id) {
  session=id;
  localStorage.setItem("latest",id);
  host.state({status:"ready",sessionId:id});
}
document.querySelector("#change").onclick=()=>change("trial-session-b");
document.querySelector("#message-copy").onclick=async event=>{
  const button=event.currentTarget;
  try{
    await navigator.clipboard.writeText("Gomoku browser test");
    button.dataset.result="copied";
  }catch(error){button.dataset.result=error.name;}
};
</script>`;
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
  const path = new URL(req.url).pathname;
  if (path === "/sso/share/inv-bob" && share) {
    await shareCallback("prepare");
    await shareCallback("commit");
    await shareCallback("resume");
    return Response.redirect(new URL(returnPath, req.url));
  }
  if (path === "/test-skill" && req.method === "POST") {
    skillState = await req.text();
    return new Response("ok");
  }
  if (path === "/test-writer" && req.method === "POST") {
    wrongWriter = await req.text() === "other";
    return new Response("ok");
  }
  if (path === "/embed/conversation") {
    return new Response(hostPage, { headers: { "content-type": "text/html;charset=utf-8" } });
  }
  if (path === "/test-move") {
    try {
      return new Response(String(await submit(await req.text())));
    } catch (e) {
      fault = e;
      console.error(e);
      return new Response("error", { status: 500 });
    }
  }
  if (path === "/test-status") return Response.json({ stored: data.size, failed: !!fault });
  if (path === "/test-forms") return Response.json(forms);
  return game.fetch(req);
});
platform.zone = (owner === "bob" ? "127.0.0.1:" : "localhost:") + server.addr.port;
platform.objectOrigin = "http://127.0.0.1:" + server.addr.port;
const game = makeApp({ rooms, kernel, platform });
Deno.addSignalListener("SIGTERM", async () => {
  buckyos.logout(false);
  await game.close();
  await server.shutdown();
});
console.log(server.addr.port);
