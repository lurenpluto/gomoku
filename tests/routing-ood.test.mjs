import assert from "node:assert/strict";
import { test } from "node:test";
import { AiccClient } from "/opt/buckyos/libexec/buckyos-tool/dist/node.mjs";
import { probeRouting, routingChecks } from "../scripts/routing-ood.mjs";

const main = "test:reasoning-high@private";
const alt = "test:reasoning-low@private";
const game = "gomoku.lurenpluto.bns.did";
const agent = "jarvis.lurenpluto.bns.did";
function mock({ bound = false, locked = false, fail = false } = {}) {
  const assignments = new Map([[agent, "jarvis-original"]]), groups = new Map(), writes = [];
  if (bound) assignments.set(game, "existing");
  const model = (id) => groups.get(id)?.usecases["llm.chat"].model || main;
  const transport = (app) => ({
    call(method, args) {
      const { view = "self", group_id } = args;
      const group = view.startsWith("group:")
        ? view.slice(6)
        : view.startsWith("app:")
        ? assignments.get(view.slice(4))
        : undefined;
      const source = group ? "group:" + group : "default";
      switch (method) {
        case "models.list":
          return {
            models: [main, alt].map((exact_model) => ({
              exact_model,
              api_types: ["llm"],
              capabilities: { json_schema: true },
            })),
          };
        case "routing.usecases":
          return {
            rows: [{
              usecase: "llm.chat",
              model: model(group),
              model_source: source,
              model_locked: locked,
            }],
            revision: 1,
            can_edit: !view.startsWith("app:"),
          };
        case "routing.preview":
          return {
            entries: [{
              path: "llm.chat",
              selected_exact_model: model(group),
              trace: { usecase: { usecase_source: source } },
            }],
          };
        case "route.resolve": {
          assert.equal(args.logical_model, "llm.chat");
          assert.equal(args.requirements.json_schema, true);
          assert.deepEqual(args.disable, { web_search: true });
          if (fail && assignments.has(game)) throw Error("interrupted");
          const selected = model(args.route_group ?? assignments.get(app));
          return { selected_exact_model: selected, route_trace: { final_model: selected } };
        }
        case "routing.groups.list":
          return { groups: [...groups.values()] };
        case "routing.groups.create": {
          writes.push(method);
          const group = { ...args, group_id: "temp-" + groups.size, version: 1 };
          groups.set(group.group_id, group);
          return { group };
        }
        case "routing.bindings.list":
          return {
            bindings: [...assignments].map(([app_id, group_id]) => ({ app_id, group_id })),
            user_bindings: [],
          };
        case "routing.bindings.set":
          assert.equal(args.app_id, game);
          assert.ok(groups.has(group_id));
          assignments.set(game, group_id);
          writes.push(method);
          return { ok: true };
        case "routing.groups.delete":
          assert.equal(args.version, groups.get(group_id).version);
          assert.ok(groups.delete(group_id));
          for (const [app, id] of assignments) if (id === group_id) assignments.delete(app);
          writes.push(method);
          return { ok: true };
        default:
          throw Error(method);
      }
    },
  });
  return {
    clients: {
      panelRpc: transport("control-panel"),
      panel: new AiccClient(transport("control-panel")),
      app: new AiccClient(transport(game)),
      jarvis: new AiccClient(transport(agent)),
    },
    assignments,
    groups,
    writes,
  };
}
test("同一 SDK 用途请求按应用命中，单次策略组优先，用户与 Jarvis 保持原值", async () => {
  const { clients, assignments, groups } = mock();
  const report = { warnings: [] };
  await probeRouting(clients, () => true, report);
  assert.equal(report.bound, true);
  assert.equal(report.during.game, report.target);
  assert.equal(report.override, report.before.game);
  assert.equal(report.afterOverride, report.target);
  assert.equal(report.before.jarvis, report.during.jarvis);
  assert.equal(report.before.userTable.model, report.during.userTable.model);
  assert.equal(report.during.appDefault.model, report.before.game);
  assert.equal(report.during.appPreview.model, report.target);
  assert.deepEqual(report.warnings, []);
  assert.ok(report.cleanup.ok && report.cleanup.routesRestored);
  assert.deepEqual([...assignments], [[agent, "jarvis-original"]]);
  assert.equal(groups.size, 0);
  assert.doesNotMatch(JSON.stringify(report), /private|jarvis-original|temp-/);
});
test("已有应用绑定、管理员锁定或未确认时保持只读", async () => {
  for (const option of [{ bound: true }, { locked: true }, {}]) {
    const { clients, writes } = mock(option);
    const report = { warnings: [] };
    await probeRouting(clients, () => {
      assert.deepEqual(option, {});
      return false;
    }, report);
    assert.ok(report.skipped);
    assert.deepEqual(writes, []);
  }
});
test("绑定后解析失败也按原版本删除临时组，不影响 Jarvis", async () => {
  const { clients, assignments, groups } = mock({ fail: true });
  const report = { warnings: [] };
  await assert.rejects(probeRouting(clients, () => true, report), /interrupted/);
  assert.deepEqual([...assignments], [[agent, "jarvis-original"]]);
  assert.equal(groups.size, 0);
  assert.ok(report.cleanup.ok && report.cleanup.routesRestored);
});

test("确认期间已有新绑定时保留它，清理未使用的测试组", async () => {
  const { clients, assignments, groups, writes } = mock();
  const report = { warnings: [] };
  await probeRouting(clients, () => {
    assignments.set(game, "other");
    return true;
  }, report);
  assert.equal(assignments.get(game), "other");
  assert.equal(writes.includes("routing.bindings.set"), false);
  assert.equal(groups.size, 0);
  assert.ok(report.skipped);
});
test("只用回执检查结果，部分验证、预览不符、跨应用影响和恢复失败均不报通过", async () => {
  const { clients } = mock();
  const r = { warnings: [], sessionsClosed: true };
  const ok = (x) => Object.values(routingChecks(x)).every(Boolean);
  assert.equal(ok(r), false);
  await probeRouting(clients, () => true, r);
  assert.ok(ok(r));
  for (
    const change of [
      { sessionsClosed: false },
      { repeated: r.before.game },
      { afterOverride: r.before.game },
      { during: { ...r.during, jarvis: r.target } },
      { during: { ...r.during, appPreview: r.before.appPreview } },
      { after: { ...r.after, game: r.target } },
      { cleanup: { ...r.cleanup, bindingsRestored: false } },
    ]
  ) assert.equal(ok({ ...r, ...change }), false);
});
