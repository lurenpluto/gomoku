import { strict as assert } from "node:assert";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const sdkPath = process.env.GOMOKU_SDK_PATH ?? "/opt/buckyos/libexec/buckyos-tool/dist/node.mjs";
const binary = process.env.GOMOKU_NFS_BIN ?? "/opt/buckyos/bin/nfs-server/nfs_server";
const { bucket, buckyos } = await import(pathToFileURL(sdkPath).href);
const root = await mkdtemp(join(tmpdir(), "gomoku-skill-"));
const appId = "gomoku.lurenpluto.bns.did";
const id = bucket.userBucketId(appId, "alice", "moves");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const claims = {
  sub: "alice",
  iss: "verify-hub",
  exp: Math.floor(Date.now() / 1000) + 3600,
  appid: "control-panel",
  target_kind: "system",
  principal_kind: "user",
  token_use: "session",
  sudo: false,
};
function ticket(claims) {
  const input = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode(claims)}`;
  return `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
}
const session = ticket(claims);
let server;
let logs = "";

try {
  const port = await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.on("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
  });
  const endpoint = `http://127.0.0.1:${port}`;
  await mkdir(join(root, "files"));
  await writeFile(
    join(root, "specs.json"),
    JSON.stringify({
      [appId]: {
        storage_quota_mib: 64,
        buckets: {
          moves: { kind: "data", data_policy: "temp", default_ttl_days: 1 },
        },
      },
    }),
  );
  await writeFile(
    join(root, "auth.json"),
    JSON.stringify({
      public_key: publicKey.export({ format: "jwk" }).x,
      zone_owner: "alice",
    }),
  );
  server = spawn(binary, [
    "--data-dir",
    join(root, "state"),
    "--export",
    `home=${join(root, "files")}`,
    "--named-store",
    join(root, "objects"),
    "--bucket-specs",
    join(root, "specs.json"),
    "--auth-test-config",
    join(root, "auth.json"),
    "--debug-api",
    "--listen",
    `127.0.0.1:${port}`,
    "--log-level",
    "warn",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  server.on("error", (error) => {
    logs += error.message;
  });
  for (const stream of [server.stdout, server.stderr]) {
    stream.on("data", (data) => {
      logs = (logs + data).slice(-8000);
    });
  }
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (server.exitCode !== null || !server.pid) throw new Error(`Test server exited: ${logs}`);
    try {
      await fetch(endpoint);
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert(ready, "Test server did not start");
  const client = new bucket.BucketClient(
    new buckyos.kRPCClient(`${endpoint}/kapi/nfs-server`, session),
    {
      dataPlaneBase: endpoint,
      sessionTokenProvider: () => session,
    },
  );
  const agentId = "jarvis.lab";
  const scoped = ticket({
    ...claims,
    target_kind: "app",
    appid: agentId,
    app_instance_id: agentId + "@alice",
    app_owner_user_id: "alice",
  });
  const put = async (cap, token) => {
    assert.match(cap.path, /^\/(?!\/)/);
    const response = await fetch(endpoint + cap.path, {
      method: "PUT",
      redirect: "error",
      headers: {
        "if-none-match": "*",
        "content-type": "application/json",
        ...(token && { authorization: "Bearer " + token }),
      },
      body: '{"point":113}',
    });
    await response.body?.cancel();
    return response.status;
  };
  for (const bound of [false, true]) {
    const key = bound ? "turns/bound.json" : "turns/one.json";
    const cap = await client.createAccessToken(id, {
      key,
      actions: ["create"],
      max_uses: 1,
      expires_at: Date.now() + 60000,
      ...(bound && { bind_user_id: "alice", bind_app_id: agentId }),
    });
    try {
      const first = await put(cap);
      console.log(bound ? "指定身份，匿名提交" : "一次性授权，匿名提交", first);
      assert.equal(first, bound ? 403 : 201);
      if (bound) {
        const valid = await put(cap, scoped);
        console.log("匹配应用身份提交", valid);
        assert.equal(valid, 201);
      }
      const second = await put(cap, bound ? scoped : undefined);
      const binding = await client.get(id, key);
      console.log("再次提交", second, "是否标记为目标应用", binding.created_by === "alice|" + agentId);
      assert.equal(second, 401);
      assert.equal(binding.created_by === "alice|" + agentId, bound);
    } finally {
      await client.revokeAccessToken(cap.token_id);
    }
  }
} finally {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    const timeout = setTimeout(() => server.kill("SIGKILL"), 3000);
    try {
      await stopped;
    } finally {
      clearTimeout(timeout);
    }
  }
  await rm(root, { recursive: true, force: true });
}
