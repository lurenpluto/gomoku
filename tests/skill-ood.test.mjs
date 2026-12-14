import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { installStaged, skillSetup } from "../scripts/skill-ood.mjs";
const digest = "sha256:f7a6fb62e19d1e613393a451b3bbe6613415f1f031c95d5e4c41eb6f7c33f608";
const id = "jarvis.example";
const choose = (ids) => {
  assert.deepEqual(ids, [id]);
  return id;
};
function fixture(existing) {
  let item = existing, names = ["ui_core"];
  const writes = [];
  const run = ([cmd, op, ...args]) => {
    if (cmd === "auth") return { principal: "lurenpluto", appid: "control-panel" };
    if (cmd === "agent") {
      return {
        agents: ["alice", "lurenpluto"].map((owner_user_id) => ({
          owner_user_id,
          agent_id: id,
          permission_mode: "read_write",
          install: { state: "ready" },
        })),
      };
    }
    assert.equal(cmd, "skill");
    assert.deepEqual(args.slice(-2), ["--agent", id]);
    if (op === "list" || op === "status") return { skills: item ? [item] : [] };
    if (op === "ui-list") return { names };
    writes.push(op);
    if (op === "install") {
      item = {
        name: "gomoku",
        scope: "ui",
        enabled: true,
        install: {
          pikg: { app_id: "gomoku-skill.lurenpluto.bns.did", version: "0.1.0", pikg_digest: digest },
        },
      };
    } else if (op === "ui-add") names.push("gomoku");
    else if (op === "ui-remove") names = names.filter((n) => n !== "gomoku");
    else if (op === "uninstall") item = null;
    else throw Error(op);
    return {};
  };
  return { run, writes };
}
test("手册只给指定 Agent 安装一次，回读、复用和定向移除", async () => {
  const { run, writes } = fixture();
  assert.equal((await skillSetup(run, choose, "status")).installed, false);
  assert.equal(
    (await skillSetup(
      run,
      choose,
      "install",
      (agent) => run(["skill", "install", "pkg", "--agent", agent]),
    )).inUi,
    true,
  );
  await skillSetup(
    run,
    choose,
    "install",
    (agent) => run(["skill", "install", "pkg", "--agent", agent]),
  );
  assert.deepEqual(writes, ["install", "ui-add"]);
  assert.equal((await skillSetup(run, choose, "remove")).installed, false);
  assert.deepEqual(writes, ["install", "ui-add", "ui-remove", "uninstall"]);
});
test("未选择、同名来源冲突和版本不匹配都不写入", async () => {
  const { run, writes } = fixture({ name: "gomoku" });
  await assert.rejects(
    skillSetup(run, () => "", "install", (agent) => run(["skill", "install", "pkg", "--agent", agent])),
    /取消/,
  );
  await assert.rejects(
    skillSetup(run, choose, "install", (agent) => run(["skill", "install", "pkg", "--agent", agent])),
    /其他来源/,
  );
  await assert.rejects(skillSetup(run, choose, "remove"), /其他来源/);
  assert.deepEqual(writes, []);
});

test("保留原始暂存对象，用指定手册的计划安装，失败也释放暂存", async () => {
  const bytes = await readFile("skill/dapp_dist/gomoku-skill-0.1.0.pikg");
  let object, calls = [], block = false, missingId = false;
  const control = {
    call: (method, params) => {
      calls.push(method);
      if (method === "apps.staging.release") return Promise.resolve({});
      assert.equal(params.source_obj_id, object);
      return { ...params, content_obj_id: missingId ? undefined : object, handle: "temporary" };
    },
  };
  const agent = {
    call: (method, p) => {
      calls.push(method);
      assert.equal(p.pikg.content_obj_id, object);
      if (method === "skills.install_plan") {
        return {
          skills: [{ name: "gomoku" }],
          pikg: { app_id: "gomoku-skill.lurenpluto.bns.did", pikg_digest: digest },
          plan_digest: "plan",
          blockers: block ? [{ code: "denied" }] : [],
        };
      }
      assert.equal(p.plan_digest, "plan");
      assert.equal(p.replace, false);
    },
  };
  const proxy = {
    putChunk: () => {},
    putObject: (p) => {
      object = p.obj_id;
    },
  };
  await installStaged(bytes, control, agent, proxy);
  assert.deepEqual(calls, [
    "apps.staging.finalize",
    "skills.install_plan",
    "skills.install",
    "apps.staging.release",
  ]);
  block = true;
  calls = [];
  await assert.rejects(installStaged(bytes, control, agent, proxy), /denied/);
  assert.deepEqual(calls, ["apps.staging.finalize", "skills.install_plan", "apps.staging.release"]);
  missingId = true;
  calls = [];
  await assert.rejects(installStaged(bytes, control, agent, proxy), /暂存的对象/);
  assert.deepEqual(calls, ["apps.staging.finalize", "apps.staging.release"]);
});
