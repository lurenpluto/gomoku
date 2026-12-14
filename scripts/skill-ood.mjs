import { readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { buckyos, ndm_proxy, ndn } from "/opt/buckyos/libexec/buckyos-tool/dist/node.mjs";
import {
  endpoint,
  handleInterrupts,
  owner,
  root,
  runCli,
  sha,
  signal,
  withAdminSession,
} from "./deploy-ood.mjs";

const appId = "gomoku-skill.lurenpluto.bns.did";
const version = "0.1.0";
const digest = "sha256:f7a6fb62e19d1e613393a451b3bbe6613415f1f031c95d5e4c41eb6f7c33f608";
const usage = "node scripts/skill-ood.mjs [--check | --status | --remove]";

async function check() {
  const path = join(root, "skill/dapp_dist/gomoku-skill-" + version + ".pikg");
  const info = await runCli(["pikg", "info", path]);
  const bytes = await readFile(path);
  if (
    !info.valid || info.app?.app_type !== "agent_skills" || info.app.app_id !== appId ||
    info.app.owner !== "did:bns:" + owner || info.app.version !== version ||
    info.app_doc?.permissions?.length ||
    info.subpackages?.length !== 1 || info.subpackages[0].key !== "agent_skills" ||
    info.pikg_digest !== digest || sha(bytes) !== digest
  ) throw Error("手册包版本、身份或内容不匹配，未安装");
  console.log("Gomoku Skill", version, digest);
  return bytes;
}

function samePackage(s) {
  const p = s?.install?.pikg;
  return p?.app_id === appId && p.version === version && p.pikg_digest === digest;
}

export async function installStaged(bytes, control, agent, proxy) {
  if (sha(bytes) !== digest) throw Error("手册包已变更");
  const hash = digest.slice(7);
  const chunk = ndn.ChunkId.fromMix256Result(bytes.length, ndn.sha256Bytes(bytes)).toString();
  await proxy.putChunk(chunk, bytes);
  const file = new ndn.FileObject(hash + ".pikg", bytes.length, chunk);
  const [id, body] = file.genObjId();
  const object = id.toString();
  await proxy.putObject({ obj_id: object, obj_data: body });
  const source = { kind: "cli" };
  const metadata = await control.call("apps.staging.finalize", {
    source_obj_id: object,
    pikg_digest: hash,
    size: bytes.length,
    purpose: "inspect",
    source,
  });
  try {
    if (
      !metadata.handle || metadata.content_obj_id !== object ||
      metadata.size !== bytes.length || metadata.purpose !== "inspect" ||
      ![hash, digest].includes(metadata.pikg_digest)
    ) throw Error("暂存的对象、用途或摘要不匹配");
    console.log("Control Panel 原始响应包含 content_obj_id，已核对包摘要");
    const params = { pikg: { content_obj_id: object, pikg_digest: metadata.pikg_digest }, source };
    const plan = await agent.call("skills.install_plan", params);
    if (plan.blockers?.length) {
      throw Error("手册安装预检被拒绝 " + plan.blockers.map((b) => b.code).join(", "));
    }
    if (
      !plan.plan_digest || plan.pikg?.app_id !== appId || plan.pikg.pikg_digest !== digest ||
      plan.removes?.length || plan.skills?.length !== 1 || plan.skills[0].name !== "gomoku" ||
      plan.skills[0].replaces
    ) throw Error("预检包身份或手册范围不符，未安装");
    await agent.call("skills.install", { ...params, plan_digest: plan.plan_digest, replace: false });
  } finally {
    if (metadata.handle) {
      await control.call("apps.staging.release", { staging_handle: metadata.handle }).catch(() =>
        console.warn("未能确认暂存释放，请等临时租约到期")
      );
    }
  }
}

async function installPackage(bytes, id, token) {
  const fetcher = (url, init) =>
    fetch(typeof url === "string" ? url.replaceAll("%3A", ":") : url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    });
  const rpc = (name) => new buckyos.kRPCClient(endpoint + "/kapi/" + name, token, null, { fetcher });
  const proxy = ndm_proxy.createNdmProxyClient({ endpoint, sessionToken: token, fetcher });
  return await installStaged(bytes, rpc("control-panel"), rpc(id), proxy);
}

export async function skillSetup(run, choose, action, install) {
  const who = await run(["auth", "whoami"]);
  if (who.principal !== owner || who.appid !== "control-panel") {
    throw Error("请使用本 Zone 的管理员会话");
  }
  const { agents } = await run(["agent", "list"]);
  const available = agents.filter((a) =>
    a.owner_user_id === owner && a.install?.state === "ready" &&
    (action !== "install" || a.permission_mode === "read_write") &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(a.agent_id)
  );
  if (!available.length) throw Error("没有符合条件的就绪 Agent");
  const agent = await choose(available.map((a) => a.agent_id));
  if (!available.some((a) => a.agent_id === agent)) throw Error("已取消，未选择有效的自有 Agent");
  const call = (...args) => run(["skill", ...args, "--agent", agent]);
  async function view() {
    const { skills } = await call("list", "--all", "--kind", "work");
    const ui = await call("ui-list");
    if (!Array.isArray(skills) || !Array.isArray(ui.names)) throw Error("未能核对手册列表");
    const match = skills.filter((s) => s.name === "gomoku");
    if (match.length > 1 || (match.length && !samePackage(match[0]))) {
      throw Error("已有其他来源或不同版本的 gomoku，未覆盖");
    }
    const item = match[0];
    return {
      installed: !!item,
      enabled: item?.enabled === true && item.scope === "ui",
      ui: ui.names.includes("gomoku"),
      others: ui.names.filter((n) => n !== "gomoku"),
      bytes: ui.total_bytes,
      source: ui.source,
    };
  }
  const before = await view();
  if (action === "install") {
    if (!before.installed) {
      await install(agent);
    }
    const installed = await view();
    if (!installed.enabled) throw Error("未确认已启用的 UI 手册，请在 Skills 页检查，未更改会话集合");
    if (!installed.ui) await call("ui-add", "gomoku");
  } else if (action === "remove") {
    if (before.installed) {
      if (before.ui) await call("ui-remove", "gomoku");
      await call("uninstall", appId);
    }
  } else if (action !== "status") throw Error(usage);
  const after = await view();
  if (
    JSON.stringify(before.others) !== JSON.stringify(after.others) ||
    (action === "install" && (!after.ui || !after.enabled)) ||
    (action === "remove" && (after.ui || after.installed))
  ) {
    throw Error("操作未完整确认，请检查 Skills 页，勿重复提交");
  }
  let commandCheck = "unknown";
  if (after.installed) {
    try {
      const status = await call("status");
      const row = status.skills.find((s) => s.name === "gomoku");
      if (row) commandCheck = row.commands?.length ? "listed" : "no_extra_commands";
    } catch {
      commandCheck = "unavailable";
    }
  }
  return {
    action,
    agent,
    version,
    digest,
    installed: after.installed,
    enabled: after.enabled,
    inUi: after.ui,
    uiSource: after.source,
    uiBytes: after.bytes,
    commandCheck,
    at: new Date().toISOString(),
  };
}

async function main(args) {
  if (
    args.length > 1 || args.length && !["--check", "--status", "--remove", "--help"].includes(args[0])
  ) throw Error(usage);
  if (args[0] === "--help") return console.log(usage);
  const action = args[0]?.slice(2) ?? "install";
  const bytes = action === "install" || action === "check" ? await check() : undefined;
  if (action === "check") return;
  if (action === "install") {
    console.log(
      "仅安装本地未签名纯文本手册并加入所选 Agent 的所有新 UI 对话。不会修改权限、发消息、运行模型或安装游戏。",
    );
  }
  if (action === "remove") {
    console.log("将从所选 Agent 的对话集合移除 gomoku 并卸载此次手册包。已创建的会话可能仍保留正文。");
  }
  await withAdminSession(async ({ run, directory, sessionToken }) => {
    async function choose(ids) {
      console.log("可选 Agent（完整 ID）", ids.join("  "));
      const prompt = createInterface({ input: process.stdin, output: process.stderr, historySize: 0 });
      try {
        const verb = { install: "安装并启用", remove: "移除", status: "查询" }[action];
        return (await prompt.question("输入目标完整 ID 确认" + verb + "，回车取消 ", { signal }))
          .trim();
      } finally {
        prompt.close();
      }
    }
    const result = await skillSetup(
      run,
      choose,
      action,
      async (id) => installPackage(bytes, id, await sessionToken()),
    );
    const temp = join(directory, "skill-result.json");
    await writeFile(temp, JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, join(root, ".local/skill-result.json"));
    console.log("回读", result);
    if (result.inUi) console.log("已进入新对话集合。既有对话是否加载仍需用游戏验证。");
  });
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  handleInterrupts();
  main(process.argv.slice(2)).catch((e) => {
    console.error(String(e.message).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]"));
    process.exitCode = 1;
  });
}
