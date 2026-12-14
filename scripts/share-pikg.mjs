import { createHash } from "node:crypto";
import { NfspClient } from "/opt/buckyos/libexec/buckyos-tool/dist/node.mjs";

const week = 7 * 86400;
const digest = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

async function putPackage(client, parent, name, entry, candidate) {
  const opts = { overwrite: false };
  let result;
  try {
    result = await client.commitObject(parent, name, entry.content_id, opts);
  } catch (error) {
    if (!["NEED_PULL", "UNSUPPORTED", "NOT_FOUND", "PERMISSION_DENIED"].includes(error.code)) {
      throw error;
    }
    result = await client.uploadFile(parent, name, candidate.bytes, opts);
  }
  if (
    (result.name && result.name !== name) || "sha256:" + result.obj?.sha256 !== candidate.digest
  ) {
    throw new Error("文档中的文件名或摘要不符，已停止分享");
  }
  return result.obj_id ? "已从货架对象导入" : "已通过文件服务上传";
}

export async function sameFile(response, candidate) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    return false;
  }

  let size = 0;
  const hash = createHash("sha256");
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > candidate.bytes.length) return false;
    hash.update(bytes);
  }
  return size === candidate.bytes.length && "sha256:" + hash.digest("hex") === candidate.digest;
}

async function checkedLink(client, item, expected, candidate, signal) {
  const share = await client.shareGet(item.share_id);
  const now = Math.floor(Date.now() / 1000);
  if (
    share.owner_user_id !== expected.owner || share.kind !== "link" || share.status !== "active" ||
    share.obj_id !== item.obj_id || !/^cyfile:[0-9a-f]{64}$/.test(share.obj_id) ||
    share.item_count !== 1 || share.source_path !== expected.path || share.name !== expected.name ||
    share.access !== "holder" || !share.allow_download || !share.retained || share.has_password ||
    share.hidden ||
    !Number.isSafeInteger(share.expires_at) || share.expires_at <= now ||
    share.expires_at > now + week ||
    !share.url?.startsWith(expected.origin + "/s/") ||
    !/^\/s\/[A-Za-z0-9_-]+$/.test(share.url.slice(expected.origin.length))
  ) {
    throw new Error("分享范围、期限、对象或网址未通过核对");
  }
  const download = share.url + "/d?download=1";

  const response = await fetch(download, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  });
  if (!await sameFile(response, candidate)) throw new Error("访客下载内容与上架包不一致");
  return {
    url: share.url,
    download,
    id: share.share_id,
    object: share.obj_id,
    expires: share.expires_at,
  };
}

export async function deliverPackage(
  { endpoint, sessionToken, owner, origin, candidate, entry, createLink, signal },
) {
  if (
    entry.published_by !== owner || entry.version !== candidate.version ||
    entry.pikg_digest !== candidate.digest ||
    entry.app_doc_object_id !== candidate.objectId ||
    !/^cyfile:[0-9a-f]{64}$/.test(entry.content_id) ||
    !/^\d+\.\d+\.\d+$/.test(candidate.version) || digest(candidate.bytes) !== candidate.digest
  ) {
    throw new Error("上架记录与本地五子棋包不符");
  }
  const client = new NfspClient({
    baseUrl: endpoint,
    sessionToken,
    fetch: (url, init) => fetch(url, { ...init, signal, redirect: "error" }),
  });
  const dir = "/home/" + owner + "/Documents/Gomoku";
  const name = "gomoku-" + candidate.version + ".pikg";
  const path = dir + "/" + name;
  const expected = { owner, origin, path: "cyfs://" + path, name };
  const title = "松间五子棋 " + candidate.version + " 试用包";
  try {
    const hello = await client.hello();
    if (hello.identity?.user_id !== owner) throw new Error("文件服务返回的用户与发布者不符");
    if (
      createLink &&
      (!client.features.includes("share") ||
        (await client.shareCapabilities()).share_base_url !== origin)
    ) {
      throw new Error("文件服务未启用本 Zone 的分享域名，请在文件中检查分享服务");
    }
    const parent = await client.mkdir(dir);
    let method = "已复用文档中的同名包";
    let node;
    try {
      node = await client.stat(path);
    } catch (error) {
      if (error.code !== "NOT_FOUND") throw error;
      method = await putPackage(client, parent.ref, name, entry, candidate);
      node = await client.stat(path);
    }
    if (
      node.kind !== "file" || node.ref?.type !== "live" || node.size !== candidate.bytes.length ||
      !await sameFile(await client.readFile(node.ref.node_id), candidate)
    ) {
      throw new Error("同名文件与上架包不符，不会覆盖或分享。请检查 " + path);
    }
    const file = { path, method };
    if (!createLink) return file;
    const plan = await client.sharePlan(path);
    if (
      !plan.plan_fingerprint || plan.source.path !== expected.path || plan.source.kind !== "file" ||
      plan.estimate.total_size !== candidate.bytes.length || plan.source_public.public_acl ||
      plan.source_public.in_publish_dir
    ) {
      throw new Error("文件或权限已变化，请在 BuckyOS 文件中检查后重试");
    }
    const links = plan.existing.filter((s) => s.kind === "link" && s.status === "active");
    if (links.length) {
      if (links.length !== 1 || links[0].title !== title || links[0].hidden) {
        throw new Error("该文件已有其他有效链接，请在“我的内容”管理，不会另建分享");
      }
      try {
        return {
          ...file,
          reused: true,
          link: await checkedLink(client, links[0], expected, candidate, signal),
        };
      } catch {
        throw new Error("已有分享未通过下载或权限核对，请在“我的内容”中检查，未创建新链接");
      }
    }
    let result;
    try {
      const operation = await client.shareCreate(path, {
        access: "holder",
        allow_download: true,
        expires_at: Math.floor(Date.now() / 1000) + week,
      }, { title, sourceHint: "cli", planFingerprint: plan.plan_fingerprint });
      result = await client.waitShareOperation(operation, { signal });
    } catch (error) {
      throw new Error("分享请求未确认，请先到“我的内容”检查。" + (error.code ?? error.name));
    }
    if (result.state !== "completed" || !result.share) {
      throw new Error("未确认分享完成，请到“我的内容”中检查 " + result.operation_id);
    }
    try {
      if (result.source_changed) throw new Error("生成快照时文件发生了变化");
      return {
        ...file,
        reused: false,
        link: await checkedLink(client, result.share, expected, candidate, signal),
      };
    } catch (error) {
      try {
        await client.shareStop(
          result.share.share_id,
          result.share.revision,
          "Binder package verification failed",
        );
      } catch {
        throw new Error("未能确认下载或停止分享，请在“我的内容”检查 " + result.share.share_id);
      }
      throw new Error(
        "已停止本次分享。" +
          (error.name === "Error" ? error.message : "未能从分享域名下载，请检查网络和分享域名"),
      );
    }
  } finally {
    await client.bye().catch(() => {});
  }
}
