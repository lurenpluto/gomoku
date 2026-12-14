import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { did, owner, sha } from "../scripts/deploy-ood.mjs";
import { publishShelf, verifyAppDid } from "../scripts/publish-ood.mjs";
import { sameFile } from "../scripts/share-pikg.mjs";

const bytes = Buffer.from("gomoku");
const candidate = {
  bytes,
  version: "0.5.3",
  path: "gomoku.pikg",
  digest: sha(bytes),
  objectId: "appdoc:test",
  signer: null,
};
const entry = {
  app_id: "gomoku.lurenpluto.bns.did",
  version: candidate.version,
  published_by: owner,
  app_doc_object_id: candidate.objectId,
  pikg_digest: candidate.digest,
  content_id: "cyfile:" + "3".repeat(64),
};

function shelf(before, after = entry, published = { entry }) {
  const commands = [];
  let written = false;
  const run = (args) => {
    commands.push(args.join(" "));
    if (args[0] === "auth") return { principal: owner, appid: "control-panel" };
    if (args[1] === "published") return { entries: [written ? after : before].filter(Boolean) };
    assert.deepEqual(args, ["app", "publish", candidate.path]);
    written = true;
    return published;
  };
  return { run, commands };
}

test("旧版货架上架后必须回读相同内容，不推断已发布 App DID", async () => {
  const { run, commands } = shelf();
  const result = await publishShelf(run, candidate);
  assert.equal(result.entry.content_id, entry.content_id);
  assert.equal(result.publication, undefined);
  assert.deepEqual(commands, [
    "auth whoami",
    "app published --all",
    "app publish gomoku.pikg",
    "app published --all",
  ]);
});

test("未登记时允许用同一包补登记，已登记时复用", async () => {
  const current = { ...entry, did_current: true };
  const registration = { app_did: did, published: true };
  const first = shelf(entry, current, { entry, did: registration });
  assert.equal((await publishShelf(first.run, candidate)).publication, registration);
  const next = shelf(current);
  assert.equal((await publishShelf(next.run, candidate)).entry, current);
  assert.equal(next.commands.length, 2);
});

test("会话或已有版本不符时不会发起上架", async () => {
  await assert.rejects(
    publishShelf(() => ({ principal: "another", appid: "control-panel" }), candidate),
    /会话/,
  );
  for (
    const changed of [{ published_by: "other" }, { pikg_digest: "different" }, {
      app_doc_object_id: "appdoc:other",
    }, { signer_did: "did:bns:other" }]
  ) {
    const { run, commands } = shelf({ ...entry, ...changed });
    await assert.rejects(publishShelf(run, candidate), /不符/);
    assert.equal(commands.length, 2);
  }
});

test("拒绝上架后丢失、对象变化或登记了另一应用", async () => {
  for (
    const store of [
      shelf(null, null),
      shelf(null, { ...entry, content_id: "cyfile:" + "4".repeat(64) }),
      shelf(null, entry, { entry, did: { app_did: "did:bns:other" } }),
    ]
  ) {
    await assert.rejects(publishShelf(store.run, candidate), /不一致/);
  }
});

test("仅接受对应 OOD 主公钥签署的相同且未过期的 AppDoc", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const identity = {
    id: "did:bns:ood1.lurenpluto",
    verificationMethod: [{ id: "#main_key", publicKeyJwk: publicKey.export({ format: "jwk" }) }],
  };
  const doc = {
    did,
    owner: "did:bns:" + owner,
    version: candidate.version,
    exp: Math.floor(Date.now() / 1000) + 600,
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const kid = identity.id + "#main_key";
  const jwt = (payload, signer = kid, key = privateKey) => {
    const input = encode({ alg: "EdDSA", kid: signer }) + "." + encode(payload);
    return input + "." + sign(null, Buffer.from(input), key).toString("base64url");
  };
  assert.equal(verifyAppDid(jwt(doc), doc, identity), kid);
  const expired = { ...doc, exp: 1 };
  for (
    const [token, expected] of [
      [jwt(expired), expired],
      [jwt(doc, "did:bns:other#main_key"), doc],
      [jwt(doc), { ...doc, version: "0.5.4" }],
      [jwt(doc, kid, generateKeyPairSync("ed25519").privateKey), doc],
    ]
  ) {
    assert.throws(() => verifyAppDid(token, expected, identity), /签名/);
  }
});

test("校验访客收到的完整字节，拒绝截断、替换、附加或非成功状态", async () => {
  assert.equal(await sameFile(new Response(bytes), candidate), true);
  for (
    const r of [
      new Response("gomok"),
      new Response("gomokx"),
      new Response("gomoku!"),
      new Response(bytes, { status: 404 }),
    ]
  ) {
    assert.equal(await sameFile(r, candidate), false);
  }
});
