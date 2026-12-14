import { createPublicKey, verify } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  checkPackage,
  did,
  endpoint,
  handleInterrupts,
  owner,
  root,
  sha,
  signal,
  withAdminSession,
  zone,
} from "./deploy-ood.mjs";
import { deliverPackage, sameFile } from "./share-pikg.mjs";

const appId = "gomoku." + owner + ".bns.did";
const origin = "https://share." + zone;
const device = "did:bns:ood1." + owner;
const resolver = "/1.0/identifiers/" + did + "?type=app";
const usage = "node scripts/publish-ood.mjs [--check | --verify]";
const json = async (path) => JSON.parse(await readFile(path, "utf8"));

async function release() {
  const { version } = await json(join(root, "dapp_meta/app.json"));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("版本无效");
  const candidate = await checkPackage(root, join(root, ".local/releases/trial-" + version));
  const bytes = await readFile(candidate.path);
  const pin = (await readFile(candidate.path + ".sha256", "utf8")).trim();
  if (
    sha(bytes) !== candidate.digest ||
    pin !== candidate.digest.slice(7) + "  " + basename(candidate.path)
  ) {
    throw Error("试用包与保留的 SHA-256 不符，停止发布");
  }
  return { ...candidate, bytes };
}

function checkEntry(entry, candidate) {
  if (
    entry?.app_id !== appId || entry.version !== candidate.version ||
    entry.published_by !== owner ||
    entry.app_doc_object_id !== candidate.objectId || entry.pikg_digest !== candidate.digest ||
    !/^cyfile:[0-9a-f]{64}$/.test(entry.content_id) ||
    (entry.signer_did ?? null) !== candidate.signer
  ) {
    throw Error("同版本货架记录与试用包或发布人不符，停止操作，不会覆盖");
  }
}

export async function publishShelf(run, candidate) {
  const session = await run(["auth", "whoami"]);
  if (session.principal !== owner || session.appid !== "control-panel") {
    throw Error("管理员会话不匹配");
  }
  async function find() {
    const { entries } = await run(["app", "published", "--all"]);
    if (!Array.isArray(entries)) throw Error("未收到货架清单");
    const hits = entries.filter((e) => e.app_id === appId && e.version === candidate.version);
    if (hits.length > 1) throw Error("货架上存在重复版本");
    if (hits.length) checkEntry(hits[0], candidate);
    return hits[0];
  }
  const existing = await find();
  if (existing?.did_current) return { entry: existing };
  const result = await run(["app", "publish", candidate.path]);
  checkEntry(result.entry, candidate);
  const entry = await find();
  if (
    !entry || entry.content_id !== result.entry.content_id ||
    (result.did && result.did.app_did !== did)
  ) {
    throw Error("上架结果和货架回读不一致，未创建分享");
  }
  return { entry, publication: result.did };
}

export function verifyAppDid(jwt, expected, identity) {
  const [header, body, sig, ...extra] = jwt.split(".");
  const decode = (value) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  const { alg, kid } = decode(header);
  const jwk = identity.verificationMethod?.find((k) => k.id === "#main_key")?.publicKeyJwk;
  if (
    identity.id !== device || kid !== device + "#main_key" || alg !== "EdDSA" ||
    jwk?.crv !== "Ed25519" || extra.length || !sig ||
    !verify(
      null,
      Buffer.from(header + "." + body),
      createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(sig, "base64url"),
    ) ||
    !isDeepStrictEqual(decode(body), expected) || expected.did !== did ||
    expected.owner !== "did:bns:" + owner ||
    !(expected.exp > Date.now() / 1000)
  ) throw Error("OOD 签名或 AppDoc 与试用包不符");
  return kid;
}

export async function resolveAppDid(doc, base = endpoint) {
  const response = await fetch(base + resolver, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  const envelope = await response.json();
  const state = envelope.didDocumentMetadata?.buckyos?.documentStatus;
  if (response.status === 404 && state === "missing") return { status: "missing" };
  if (!response.ok || state !== "active" || typeof envelope.didDocument !== "string") {
    throw Error("未获得有效的 OOD 签名文档，解析器返回 " + response.status);
  }
  const identity = await json("/opt/buckyos/local/identity/ood1." + owner + ".bns.did/did.json");
  return { status: "verified", kid: verifyAppDid(envelope.didDocument, doc, identity) };
}

function showDid(result) {
  if (result.status === "verified") console.log("App DID 已验签，文档与包一致", result.kid);
  else console.warn("App DID 暂未登记，无法确认 OOD 签名。");
}

async function publish(candidate, receipt) {
  console.log(
    "仅上架并分享本文件，持链接者均可下载，最长 7 天。支持的 OOD 还会登记 App DID，下架后登记仍保留。",
  );
  await withAdminSession(async ({ run, snapshot, sessionToken, directory }) => {
    const pkg = await snapshot(candidate);
    const { entry, publication } = await publishShelf(run, pkg);
    console.log("已核对货架对象", entry.content_id);
    const registration = await resolveAppDid(pkg.doc);
    if ((entry.did_current || publication?.published) && registration.status !== "verified") {
      throw Error("货架报告已登记但解析器未返回签名文档，未创建分享");
    }
    showDid(registration);
    if (publication?.reason) console.log("登记结果", publication.reason);
    const { link, reused } = await deliverPackage({
      endpoint,
      owner,
      origin,
      sessionToken,
      candidate: pkg,
      entry,
      createLink: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    });
    const data = {
      version: pkg.version,
      digest: pkg.digest,
      appDoc: pkg.objectId,
      signer: pkg.signer,
      shelf: entry.content_id,
      publication: publication?.published ?? null,
      reason: publication?.reason ?? null,
      registration,
      link,
    };
    const tmp = join(directory, "share.json");
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(tmp, receipt);
    console.log(reused ? "已复用链接并核对访客下载" : "已创建链接并核对访客下载");
    showLink(link);
  });
}

function showLink(link) {
  console.log("分享对象", link.object);
  console.log("分享页", link.url);
  console.log("安装包直链", link.download);
  console.log(
    "到期时间（北京时间）",
    new Date(link.expires * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }),
  );
}

async function verifyLink(candidate, receipt) {
  const { link, digest, appDoc } = await json(receipt);
  if (
    candidate.digest !== digest || appDoc !== candidate.objectId ||
    !link.url.startsWith(origin + "/s/") ||
    !/^\/s\/[A-Za-z0-9_-]+$/.test(link.url.slice(origin.length)) ||
    link.download !== link.url + "/d?download=1" || !(link.expires > Date.now() / 1000)
  ) throw Error("分享记录不匹配或已过期");
  const request = (url) =>
    fetch(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(30000) });
  const page = await request(link.url);
  await page.body?.cancel();
  if (page.status !== 200 || !await sameFile(await request(link.download), candidate)) {
    throw Error("访客分享页或下载校验失败");
  }
  showDid(await resolveAppDid(candidate.doc, "https://" + zone));
  console.log("分享页可用，访客下载内容一致");
  showLink(link);
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  if (args.length > 1 || (args.length && !["--check", "--verify"].includes(args[0]))) {
    throw Error(usage);
  }
  const candidate = await release();
  console.log("AppDoc", candidate.objectId);
  if (args[0] === "--check") return;
  const receipt = join(root, ".local", "share-" + candidate.version + ".json");
  if (args[0] === "--verify") return await verifyLink(candidate, receipt);
  await publish(candidate, receipt);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  handleInterrupts();
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      String(error.message).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]").replace(
        /\/s\/[\w-]+/g,
        "/s/[REDACTED]",
      ),
    );
    process.exitCode = 1;
  });
}
