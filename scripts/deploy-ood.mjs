import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buckyos, VerifyHubClient } from "/opt/buckyos/libexec/buckyos-tool/dist/node.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = "/opt/buckyos/bin/buckyos";
const owner = "lurenpluto", zone = "lurenpluto.web3.buckyos.ai";
const endpoint = "http://127.0.0.1:3180";
const did = "did:bns:gomoku." + owner;
const instance = `gomoku.${owner}.bns.did@${owner}`;
const scopes = ["sso/share/directed", "sso/share/open"];
const exec = promisify(execFile);
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const sha = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const cancelled = new AbortController();
const signal = cancelled.signal;
const usage = "node scripts/deploy-ood.mjs [--build] [--check] 或 node scripts/deploy-ood.mjs --probe";

export async function requestAdminSession(password, fetcher = fetch) {
  const nonce = Date.now();
  const rpc = new buckyos.kRPCClient(endpoint + "/kapi/verify-hub", null, nonce, {
    fetcher: (url, init) =>
      fetcher(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      }),
  });
  const result = await new VerifyHubClient(rpc).sudoByPassword({
    username: owner,
    password: buckyos.hashPassword(owner, password, nonce),
    target: { kind: "system", service_id: "control-panel" },
    login_nonce: nonce,
    expires_in_secs: 600,
  });
  if (!result.session_token) throw Error("认证未返回管理员会话");
  return result.session_token;
}

export async function readPassword() {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw Error("请在 233 的交互终端运行，密码只在本机隐藏输入");
  }
  const output = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const prompt = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  prompt.on("SIGINT", () => cancelled.abort());
  process.stderr.write("BuckyOS lurenpluto 登录密码（输入不显示） ");
  try {
    const value = await prompt.question("", { signal });
    if (!value) throw Error("密码不能为空");
    return value;
  } finally {
    prompt.close();
    process.stdin.pause();
    process.stderr.write("\n");
  }
}

async function runCli(args) {
  const result = await exec(cli, args, { cwd: root, signal, maxBuffer: 8 * 1024 * 1024 }).catch(
    (error) => {
      if (!error.stdout || signal.aborted) {
        throw Error(signal.aborted ? "已取消部署" : "CLI 执行失败，请检查本机 BuckyOS 工具");
      }
      return { stdout: error.stdout, failed: true };
    },
  );
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw Error("CLI 返回了无效的 JSON");
  }
  if (payload.ok !== true || result.failed) {
    const { code, message, details } = payload.error ?? {};
    const task = details?.task_id;
    throw Object.assign(
      Error(`${code ?? "CLI"} ${message ?? "执行失败"}${task ? "，任务 " + task : ""}`),
      { code, details },
    );
  }
  return payload.data;
}

function matchesDigest(actual, expected) {
  return /^sha256:[0-9a-f]{64}$/.test(expected) &&
    (actual === expected || actual === expected.slice("sha256:".length));
}

function checkScopes(permissions) {
  return permissions?.length === 2 &&
    scopes.every((scope) =>
      permissions.some((p) => p.scope_path === scope && !p.required && p.exp == null)
    );
}

export async function checkPackage(directory = root, dist = join(directory, "dapp_dist")) {
  const dir = join(directory, "dapp_meta");
  const manifest = await json(join(dir, "app.json"));
  const packaging = await json(join(dir, "pikg.json"));
  const { version } = manifest;
  if (
    !/^\d+\.\d+\.\d+$/.test(version) || manifest.did !== did ||
    packaging.pikg_file !== `gomoku-${version}.pikg`
  ) throw Error("应用身份或版本元数据不一致");
  const path = join(dist, packaging.pikg_file);
  const info = await runCli(["pikg", "info", path]);
  const { app, app_doc: doc } = info;
  const digest = sha(await readFile(path));
  if (
    !info.valid || !matchesDigest(info.pikg_digest, digest) || app?.did !== did ||
    app.owner !== "did:bns:" + owner ||
    app.app_type !== "dapp" || app.version !== version || !app.app_doc_object_id ||
    info.subpackages?.length !== 1 || info.subpackages[0].key !== "script" ||
    !checkScopes(doc.permissions)
  ) {
    throw Error("五子棋 PIKG 的应用、版本、内容摘要、权限或脚本子包不匹配");
  }
  const storage = doc.service_config_tips;
  const moves = storage?.buckets?.moves;
  if (
    (moves?.scope ?? "user") !== "user" || moves?.kind !== "data" ||
    moves.data_policy !== "temp" || moves.default_ttl_days !== 1 ||
    storage.storage_quota_mib !== manifest.service_config_tips.storage_quota_mib
  ) throw Error("五子棋 PIKG 缺少 Agent 落子临时桶或存储配置不匹配");
  const signature = info.signature_validation === "not-present" ? "未签名" : info.signature_validation;
  console.log(`松间五子棋 ${version} · 包签名状态 ${signature} · ${digest}`);
  return {
    version, path, digest, objectId: app.app_doc_object_id, permissions: doc.permissions,
    doc, signer: info.signature?.signer_did ?? null,
  };
}

async function build() {
  console.log("正在从当前源码构建并验证脚本子包…");
  await exec(join(root, "gomoku"), ["pack"], { cwd: root, signal, maxBuffer: 8 * 1024 * 1024 });
  return checkPackage();
}

export async function bump(directory, expected, rebuild) {
  const paths = ["app.json", "pikg.json"].map((name) => join(directory, "dapp_meta", name));
  const original = await Promise.all(paths.map((path) => readFile(path, "utf8")));
  const [app, pkg] = original.map((text) => JSON.parse(text));
  const m = /^(\d+\.\d+)\.(\d+)$/.exec(expected);
  if (
    !m || app.did !== did || app.version !== expected || pkg.pikg_file !== `gomoku-${expected}.pikg`
  ) throw Error("本地元数据已变动，停止升版");
  app.version = m[1] + "." + (BigInt(m[2]) + 1n);
  pkg.pikg_file = `gomoku-${app.version}.pikg`;
  try {
    for (const [i, value] of [app, pkg].entries()) {
      await writeFile(paths[i], JSON.stringify(value, null, 2) + "\n");
    }
    const result = await rebuild();
    if (result.version !== app.version) throw Error("重新打包后版本不一致");
    return result;
  } catch (error) {
    for (const [i, value] of original.entries()) await writeFile(paths[i], value);
    throw error;
  }
}

export async function install(run, candidate, planFile, rebuild) {
  const identity = await run(["auth", "whoami"]);
  if (identity.principal !== owner || identity.appid !== "control-panel") {
    throw Error("需要 lurenpluto 的 Control Panel 会话");
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const args = ["app", "install", candidate.path];
    let checked;
    try {
      checked = await run([...args, "--dry-run"]);
    } catch (error) {
      if (error.code !== "PLAN_REQUIRED" || attempt !== 0) throw error;
      await run(["app", "fetch", candidate.path, "--owner", owner, "--plan", planFile], {
        install_params: { permissions: candidate.permissions },
      });
      args.push("--plan", planFile);
      checked = await run([...args, "--dry-run"]);
    }
    const { plan, source } = checked;
    const kind = plan?.plan_use;
    const allowed = args.includes("--plan") ? ["FRESH_INSTALL"] : ["UPGRADE", "SATISFIED"];
    const mismatches = [];
    if (plan?.app?.did !== did) mismatches.push("plan.app.did");
    if (plan?.owner_user_id !== owner) mismatches.push("plan.owner_user_id");
    if (plan?.app_instance_id !== instance) mismatches.push("plan.app_instance_id");
    if (plan?.app?.version !== candidate.version) mismatches.push("plan.app.version");
    if (plan?.app?.object_id !== candidate.objectId) mismatches.push("plan.app.object_id");
    if (!matchesDigest(source?.pikg_digest, candidate.digest)) mismatches.push("source.pikg_digest");
    if (!allowed.includes(kind)) mismatches.push("plan.plan_use");
    if (mismatches.length) {
      throw Error(`预检字段 ${mismatches.join("、")} 不匹配，已停止提交`);
    }
    const permissions = plan.install_params?.permissions ?? [];
    if (kind === "FRESH_INSTALL" && !checkScopes(permissions)) {
      throw Error("首次安装未获得两项邀请权限，停止提交");
    }
    console.log(
      "预检",
      kind,
      plan.app.version,
      plan.owner_user_id,
      permissions.map((p) => p.scope_path),
      checked.status?.readiness ?? "",
    );
    if (kind === "SATISFIED") return { candidate, submitted: { action: "satisfied" } };
    try {
      const submitted = await run(args);
      return { candidate, submitted };
    } catch (error) {
      const refusal = error.details?.version_rejection;
      if (
        attempt !== 0 || kind !== "UPGRADE" || error.code !== "VERSION_REJECTED" ||
        refusal?.code !== "same_version_different_content" || refusal.version !== candidate.version
      ) throw error;
      console.log("同版本内容不同，递增一次补丁版本后重新预检");
      candidate = await rebuild(candidate.version);
    }
  }
}

async function localHttps(host, path, expected) {
  const { stdout } = await exec("/usr/bin/curl", [
    "-q",
    "--noproxy",
    "*",
    "--silent",
    "--show-error",
    "--max-time",
    "6",
    "--resolve",
    host + ":443:127.0.0.1",
    "-H",
    "X-Gomoku: 1",
    "-w",
    "\n%{http_code}",
    `https://${host}${path}`,
  ], { signal });
  const split = stdout.lastIndexOf("\n");
  if (Number(stdout.slice(split + 1)) !== expected) {
    throw Error(`${path} HTTP ${stdout.slice(split + 1)}，预期 ${expected}`);
  }
  return stdout.slice(0, split);
}

export async function probe() {
  const { app_info: apps } = await json("/opt/buckyos/etc/node_gateway_info.json");
  const label = Object.keys(apps).find((key) =>
    apps[key].app_instance_id === instance && !apps[key].service_id
  );
  if (!label || !/^[a-z0-9-]+$/.test(label)) throw Error("本机尚未登记五子棋的 Web 路由");
  const host = label + "." + zone;
  const config = JSON.parse(await localHttps(host, "/api/config", 200));
  if (config.zone !== zone) throw Error("应用返回的 Zone 不一致");
  if (!(await localHttps(host, "/", 200)).includes("松间五子棋")) throw Error("首页不是松间五子棋");
  await localHttps(host, "/api/rooms", 401);
  await localHttps(host, "/api/rooms/00000000-0000-0000-0000-000000000000", 401);
  return "https://" + host + "/";
}

export async function verifyDeployment(run, candidate, probeApp = probe, wait = delay) {
  let last = "";
  for (let i = 0; i < 24; i++) {
    if (i) await wait(4000, undefined, { signal });
    const status = await run(["app", "status", did]);
    if (status.app_instance_id !== instance || status.app_did !== did) {
      throw Error("应用实例与目标不符");
    }
    const state = status.deployment?.state;
    if (status.app_version !== candidate.version) {
      last = "等待目标版本生效（app_version）";
    } else if (!matchesDigest(status.desired_deployment?.pikg_digest, candidate.digest)) {
      last = "等待目标包摘要生效（desired_deployment.pikg_digest）";
    } else if (["start_failed", "deploy_failed", "stopped"].includes(state)) {
      throw Error("安装任务已完成，但应用状态为 " + state);
    } else if (state === "running") {
      const { details } = await run(["app", "get", did]);
      if (details?.app_instance_id !== instance || details?.summary?.version !== candidate.version) {
        throw Error("运行中应用与目标版本不符");
      }
      const grants = details.spec?.permission ?? [];
      console.log(
        "实例",
        instance,
        "运行状态",
        state,
        "版本",
        candidate.version,
        "权限",
        grants.map((p) => p.scope_path),
      );
      if (!checkScopes(grants)) console.warn("请在应用详情核对两项邀请权限，升级没有更改已批准的权限");
      try {
        return await probeApp();
      } catch (error) {
        last = error.message;
      }
    } else last = "等待应用就绪 " + (state ?? "unknown");
    if (i % 5 === 0) console.log(last);
  }
  throw Error("未确认应用已就绪，请查看应用状态，不要卸载重装。" + last);
}

export async function cliCommand(directory, args, input) {
  if (!input) return args;
  const path = join(directory, "install-input.json");
  await writeFile(path, JSON.stringify(input), { flag: "wx", mode: 0o600 });
  return ["--input", path, ...args];
}

export { did, endpoint, owner, root, runCli, sha, signal, zone };

export function handleInterrupts() {
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => cancelled.abort());
}

export async function withAdminSession(action) {
  const token = await requestAdminSession(await readPassword());
  const parent = join(root, ".local");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(parent, "gomoku-ood-"));
  try {
    const tokenFile = join(directory, "session-token");
    await writeFile(tokenFile, token, { flag: "wx", mode: 0o600 });
    const run = async (args, input) =>
      runCli([
        "--zone",
        zone,
        "--endpoint",
        endpoint,
        "--session-token-file",
        tokenFile,
        "--yes",
        "--non-interactive",
        "--timeout",
        "8m",
        ...await cliCommand(directory, args, input),
      ]);
    const snapshot = async (pkg) => {
      const bytes = await readFile(pkg.path);
      if (sha(bytes) !== pkg.digest) throw Error("等待认证时安装包发生变化，请重新核对");
      const path = join(directory, `gomoku-${pkg.version}.pikg`);
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      return { ...pkg, path };
    };
    return await action({ run, snapshot, sessionToken: () => readFile(tokenFile, "utf8"), directory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main(flags) {
  if (flags.length === 1 && flags[0] === "--help") return console.log(usage);
  if (flags.length === 1 && flags[0] === "--probe") {
    return console.log("本机 HTTPS、页面与匿名访问检查通过", await probe());
  }
  if (flags.some((x) => !["--check", "--build"].includes(x)) || new Set(flags).size !== flags.length) {
    throw Error(usage);
  }
  const candidate = flags.includes("--build") ? await build() : await checkPackage();
  if (flags.includes("--check")) return;
  console.log("部署到", zone, "首次安装授权定向与开放邀请，升级保留现有权限。");
  await withAdminSession(async ({ run, snapshot, directory }) => {
    const result = await install(
      run,
      await snapshot(candidate),
      join(directory, "plan.json"),
      async (v) => snapshot(await bump(root, v, build)),
    );
    console.log("操作", result.submitted.action, "任务", result.submitted.task_id ?? "无");
    console.log("OOD 验收通过", await verifyDeployment(run, result.candidate));
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  handleInterrupts();
  main(process.argv.slice(2)).catch((error) => {
    console.error(String(error.message).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]"));
    process.exitCode = 1;
  });
}
