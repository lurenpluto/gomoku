import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  AiccClient, buckyos, parseSessionTokenClaims, VerifyHubClient,
} from "/opt/buckyos/libexec/buckyos-tool/dist/node.mjs";
import { catalog, modelInfo } from "../app/models.ts";
import { endpoint, handleInterrupts, owner, readPassword, root, signal } from "./deploy-ood.mjs";

const game = "gomoku." + owner + ".bns.did";
const agent = "jarvis." + owner + ".bns.did";
const chat = "llm.chat";
const requirements = { json_schema: true };
const request = { api_type: "llm", logical_model: chat, requirements, disable: { web_search: true } };
const label = (exact) => {
  const item = modelInfo(exact);
  return item && item.providerTag ? item.model + "@" + item.providerTag : null;
};
const source = (value) => value?.startsWith("group:") ? "group" : value;
function code(error) {
  const value = error?.code ||
    ([
        "missing_usecase",
        "invalid_resolution",
        "invalid_login",
        "invalid_group",
        "concurrent_group_use",
        "binding_not_observed",
      ].includes(error?.message)
      ? error.message
      : "rpc_failed");
  return typeof value === "string" && /^[a-z_][a-z0-9_]{0,60}$/i.test(value) ? value : "rpc_failed";
}
async function optional(report, name, action) {
  try {
    return await action();
  } catch (e) {
    report.warnings.push(name + " " + code(e));
  }
}
const binding = (state, id) => state.bindings.find((x) => x.app_id === id)?.group_id;
async function row(client, view) {
  const table = await client.getRoutingUsecases(view ? { view } : {});
  const item = table.rows.find((x) => x.usecase === chat);
  if (!item) throw Error("missing_usecase");
  return {
    model: label(item.model),
    source: source(item.model_source),
    locked: !!item.model_locked,
    editable: table.can_edit,
    revision: table.revision,
  };
}
async function preview({ panel, panelRpc }, view, report) {
  const args = { view, paths: [chat], explain: true, requirements };
  let result;
  try {
    result = await panel.previewRouting(args);
    report.previewVia = "SDK";
  } catch (error) {
    if (error.message !== "unknown field `view`") throw error;
    report.previewVia = "kRPC (SDK rejects view)";
    result = await panelRpc.call("routing.preview", args);
  }
  const entry = result.entries.find((x) => x.path === chat);
  return {
    model: label(entry?.selected_exact_model),
    source: source(entry?.trace?.usecase?.usecase_source),
  };
}
async function resolveChat(client, group) {
  const result = await client.routeResolve(group ? { ...request, route_group: group } : request);
  if (
    !label(result.selected_exact_model) ||
    result.route_trace?.final_model !== result.selected_exact_model
  ) throw Error("invalid_resolution");
  return result.selected_exact_model;
}
async function snapshot(clients, report, name) {
  const { panel, app, jarvis } = clients;
  const query = (key, fn) => optional(report, name + "." + key, fn);
  const sample = report[name] = {};
  sample.game = label(await resolveChat(app));
  sample.gameTable = await row(panel, "app:" + game);
  sample.userTable = await row(panel, "self");
  sample.jarvisTable = await row(panel, "app:" + agent);
  if (jarvis) sample.jarvis = label(await query("jarvis", () => resolveChat(jarvis)));
  sample.appDefault = await query("appDefault", () => row(app));
  sample.appPreview = await query("appPreview", () => preview(clients, "app:" + game, report));
  sample.jarvisPreview = await query("jarvisPreview", () => preview(clients, "app:" + agent, report));
  return sample;
}
async function choices(panel, app, base) {
  const visible = catalog(await panel.listModels({ view: "use" })).entries;
  const supported = catalog(await app.listModels({ view: "use" })).entries;
  const models = [...visible].filter(([key]) => supported.has(key)).map(([, value]) => value);
  const score = (v) =>
    Number(!v.includes(":reasoning-low@")) * 2 +
    Number(modelInfo(v).providerTag !== modelInfo(base).providerTag);
  const different = models.filter((m) => m !== base).sort((a, b) => score(a) - score(b));
  return { selected: different[0], override: models.includes(base) ? base : different[1] };
}
export async function probeRouting(clients, confirm, report) {
  const { panel, app } = clients;
  const start = await panel.listRoutingBindings();
  const before = await snapshot(clients, report, "before");
  const base = await resolveChat(app);
  if (binding(start, game) || before.gameTable.locked || before.game !== label(base)) {
    report.skipped = "已有绑定、管理员锁定或基线不稳定，未改设置";
    return;
  }
  const { selected, override } = await choices(panel, app, base);
  if (!selected) {
    report.skipped = "没有可对照的另一款 JSON Schema 模型";
    return;
  }
  report.target = label(selected);
  if (!await confirm(before, report.target)) {
    report.skipped = "仅查看";
    return;
  }
  const groups = [];
  const prefix = "gomoku-check-" + randomUUID().slice(0, 12);
  const make = async (model) => {
    signal.throwIfAborted();
    const name = prefix + "-" + groups.length;
    const { group } = await panel.createRoutingGroup({ name, usecases: { [chat]: { model } } });
    if (!group?.group_id || group.name !== name || !Number.isSafeInteger(group.version)) {
      throw Error("invalid_group");
    }
    groups.push(group);
    return group.group_id;
  };
  report.cleanup = { checkPrefix: prefix };
  try {
    const group = await make(selected);
    report.groupTable = await row(panel, "group:" + group);
    report.unbound = label(await resolveChat(app));
    report.byRequest = label(await resolveChat(app, group));
    if (
      report.byRequest !== report.target || report.unbound !== before.game ||
      report.groupTable.model !== report.target
    ) {
      report.skipped = "临时组预览或请求级解析与预期不一致，未绑定";
      return;
    }
    const other = override ? await make(override) : undefined;
    signal.throwIfAborted();
    const current = await panel.listRoutingBindings();
    if (binding(current, game)) {
      report.skipped = "检测到新绑定，未覆盖";
      return;
    }
    signal.throwIfAborted();
    await panel.setRoutingBinding(game, group);
    const bound = await panel.listRoutingBindings();
    report.bound = binding(bound, game) === group;
    if (!report.bound) throw Error("binding_not_observed");
    await snapshot(clients, report, "during");
    report.repeated = label(await resolveChat(app));
    if (other) {
      report.overrideExpected = label(override);
      report.override = label(await resolveChat(app, other));
      report.afterOverride = label(await resolveChat(app));
    }
  } finally {
    for (const group of groups) {
      await optional(report, "cleanup", async () => {
        const state = await panel.listRoutingBindings();
        const extra = state.bindings.some((b) => b.group_id === group.group_id && b.app_id !== game) ||
          state.user_bindings.some((b) => b.group_id === group.group_id);
        if (extra) throw Error("concurrent_group_use");
        await panel.deleteRoutingGroup(group.group_id, group.version);
      });
    }
    const left = await panel.listRoutingGroups();
    const bindings = await panel.listRoutingBindings();
    report.cleanup.groupsRemoved = !left.groups.some((g) => g.name.startsWith(prefix + "-"));
    report.cleanup.bindingsRestored = [game, agent].every((id) =>
      binding(bindings, id) === binding(start, id)
    );
    report.cleanup.ok = report.cleanup.groupsRemoved && report.cleanup.bindingsRestored;
    if (report.cleanup.groupsRemoved) delete report.cleanup.checkPrefix;
    if (report.cleanup.ok) {
      const after = await snapshot(clients, report, "after");
      report.cleanup.routesRestored = after.game === before.game &&
        after.gameTable.model === before.gameTable.model &&
        after.userTable.model === before.userTable.model &&
        after.jarvisTable.model === before.jarvisTable.model &&
        after.jarvis === before.jarvis;
    }
  }
}

const receipt = join(root, ".local", "routing-result.json");

export function routingChecks(r) {
  const { before, during, after, target, cleanup } = r;
  if (r.error || r.skipped || !before?.game || !during?.game || !after?.game || !target) {
    return { 完整实机对照: false };
  }
  const samples = [before, during, after];
  return {
    创建策略组不改变默认路由: target !== before.game && r.unbound === before.game &&
      r.groupTable?.model === target,
    绑定前按请求选组: r.byRequest === target,
    应用绑定连续命中: r.bound === true && during.game === target && r.repeated === target,
    单次覆盖后恢复应用组: !!r.overrideExpected && r.overrideExpected !== target &&
      r.override === r.overrideExpected && r.afterOverride === target,
    应用视图和预览与路由一致: during.gameTable?.source === "group" &&
      during.appPreview?.source === "group" &&
      samples.every((x) => x.gameTable?.model === x.game && x.appPreview?.model === x.game),
    个人用途表保持原值: !!before.userTable?.model &&
      samples.every((x) =>
        x.userTable?.model === before.userTable.model && x.appDefault?.model === x.userTable.model
      ),
    Jarvis保持原值: !!before.jarvis && samples.every((x) =>
      x.jarvis === before.jarvis &&
      x.jarvisTable?.model === x.jarvis && x.jarvisPreview?.model === x.jarvis
    ),
    清理临时组并恢复绑定和路由: cleanup?.groupsRemoved === true && cleanup.bindingsRestored === true &&
      cleanup.routesRestored === true && after.game === before.game,
    临时会话已注销: r.sessionsClosed === true,
    未出现其他警告: r.warnings?.length === 0,
  };
}
function checkReceipt(report) {
  const checks = routingChecks(report);
  console.log("路由回执", report.at, report.previewVia ?? "", checks);
  if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
}

const rpc = (name, token) =>
  new buckyos.kRPCClient(endpoint + "/kapi/" + name, token, null, {
    fetcher: (url, init) =>
      fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20000) }),
  });
async function loginUser(password, appId, sessions) {
  const target = appId
    ? { kind: "app", app_instance_id: appId + "@" + owner }
    : { kind: "system", service_id: "control-panel" };
  const verify = new VerifyHubClient(rpc("verify-hub", null));
  const nonce = Date.now();
  verify.setSeq(nonce);
  const result = await verify.loginByPassword({
    username: owner,
    password: buckyos.hashPassword(owner, password, nonce),
    target,
    login_nonce: nonce,
  });
  if (result.refresh_token) sessions.push(result.refresh_token);
  if (
    !result.session_token || !result.refresh_token || result.user_info?.user_id !== owner ||
    !await verify.verifyToken({ session_token: result.session_token, expected_target: target })
  ) throw Error("invalid_login");
  return result.session_token;
}
async function login(password, appId, sessions) {
  return rpc("aicc", await loginUser(password, appId, sessions));
}
const logout = (refresh_token) => rpc("verify-hub", null).call("logout", { refresh_token });

function expires(token) {
  const user = parseSessionTokenClaims(token);
  if (user?.principal_kind !== "user" || user.sub !== owner || user.restricted || user.external ||
    user.resource_share || user.sudo || !Number.isSafeInteger(user.exp)) throw Error("invalid_login");
  return user.exp * 1000;
}

export function gameAccess(token, sessions, hub, now = Date.now) {
  const target = { kind: "app", app_instance_id: game + "@" + owner };
  let until = expires(token);
  let pending;
  async function rotate() {
    const pair = await hub.refreshToken({ refresh_token: sessions[0] });
    if (!pair.refresh_token) throw Error("invalid_login");
    sessions[0] = pair.refresh_token;
    if (!pair.session_token ||
      !await hub.verifyToken({ session_token: pair.session_token, expected_target: target })) {
      throw Error("invalid_login");
    }
    const next = expires(pair.session_token);
    if (next <= now() + 60000) throw Error("invalid_login");
    until = next;
    token = pair.session_token;
    return token;
  }
  return (force = false) => {
    if (pending) return pending;
    if (!force && until > now() + 60000) return Promise.resolve(token);
    pending = rotate().then((fresh) => {
      pending = undefined;
      return fresh;
    });
    return pending;
  };
}

export async function withGameSession(action, prompt = readPassword) {
  const sessions = [];
  try {
    const token = await loginUser(await prompt(), game, sessions);
    const access = gameAccess(token, sessions, new VerifyHubClient(rpc("verify-hub", null)));
    return await action(access);
  } finally {
    for (const token of sessions) {
      if (!await logout(token).catch(() => false)) {
        console.error("未能确认五子棋临时会话已注销，请在本机核对登录状态");
        process.exitCode = 1;
      }
    }
  }
}
async function consent(before, model) {
  console.log("五子棋当前", before.game, "临时目标", model);
  const prompt = createInterface({ input: process.stdin, output: process.stderr, historySize: 0 });
  try {
    return (await prompt.question("只临时绑定五子棋，结束即删测试组。输入 gomoku 继续，回车仅查看 ", {
      signal,
    })).trim() === "gomoku";
  } finally {
    prompt.close();
  }
}
async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--check") {
    return checkReceipt(JSON.parse(await readFile(receipt, "utf8")));
  }
  if (process.argv.length !== 2) {
    console.error("node scripts/routing-ood.mjs [--check]");
    process.exitCode = 1;
    return;
  }
  handleInterrupts();
  console.log(
    "通过本机网关创建用户会话，分别面向控制面板、五子棋和 Jarvis。只解析路由，不发消息、不调用模型、不改 Jarvis。",
  );
  const report = { at: new Date().toISOString(), warnings: [] }, sessions = [];
  let stage = "登录";
  try {
    let password = await readPassword();
    const panelRpc = await login(password, null, sessions);
    const panel = new AiccClient(panelRpc);
    stage = "五子棋登录";
    const app = new AiccClient(await login(password, game, sessions));
    const jarvisRpc = await optional(report, "jarvisLogin", () => login(password, agent, sessions));
    const jarvis = jarvisRpc && new AiccClient(jarvisRpc);
    password = "";
    stage = "策略组验证";
    await probeRouting({ panelRpc, panel, app, jarvis }, consent, report);
  } catch (e) {
    report.error = stage + " " + code(e);
    process.exitCode = 1;
  } finally {
    let loggedOut = 0;
    for (const refresh_token of sessions) {
      if (
        await optional(
          report,
          "logout",
          () => logout(refresh_token),
        )
      ) loggedOut++;
    }
    report.sessionsClosed = loggedOut === sessions.length;
    const dir = join(root, ".local");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, "routing-" + randomUUID() + ".json");
    await writeFile(temp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, receipt);
    console.log("回读", report);
    if (report.cleanup) checkReceipt(report);
    if (!report.sessionsClosed) process.exitCode = 1;
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    console.error("未能读写路由回执");
    process.exitCode = 1;
  });
}
