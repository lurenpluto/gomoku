import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { buckyos } from "/opt/buckyos/libexec/buckyos-tool/dist/node.mjs";
import {
  bump,
  cliCommand,
  install,
  requestAdminSession,
  verifyDeployment,
} from "../scripts/deploy-ood.mjs";

const owner = "lurenpluto", did = "did:bns:gomoku." + owner;
const instance = "gomoku.lurenpluto.bns.did@lurenpluto";
const account = { principal: owner, appid: "control-panel" };
const permissions = ["sso/share/directed", "sso/share/open"].map((scope_path) => ({
  scope_path,
  required: false,
  exp: null,
}));
const pkg = {
  path: "gomoku-0.1.0.pikg",
  version: "0.1.0",
  digest: "sha256:" + "a".repeat(64),
  objectId: "appdoc:first",
  permissions,
};
const replacement = {
  ...pkg,
  path: "gomoku-0.1.1.pikg",
  version: "0.1.1",
  digest: "sha256:" + "b".repeat(64),
  objectId: "appdoc:next",
};
const refusal = (code, reason) =>
  Object.assign(Error(code), {
    code,
    details: { version_rejection: { code: reason, version: "0.1.0" } },
  });
function preflight(kind, candidate = pkg) {
  return {
    source: { pikg_digest: candidate.digest.slice("sha256:".length) },
    plan: {
      plan_use: kind,
      owner_user_id: owner,
      app_instance_id: instance,
      app: { did, version: candidate.version, object_id: candidate.objectId },
      install_params: { permissions },
    },
  };
}

test("只向本机 Verify Hub 申请 600 秒 Control Panel 会话，发送 nonce 散列", async () => {
  const answer = await requestAdminSession("test-only", (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:3180/kapi/verify-hub");
    assert.equal(init.redirect, "error");
    const { method, params, sys } = JSON.parse(init.body);
    assert.equal(method, "sudo_by_password");
    assert.equal(params.username, owner);
    assert.deepEqual(params.target, { kind: "system", service_id: "control-panel" });
    assert.equal(params.expires_in_secs, 600);
    assert.equal(params.password, buckyos.hashPassword(owner, "test-only", params.login_nonce));
    assert.ok(!init.body.includes("test-only"));
    return Response.json({ result: { session_token: "fixture" }, sys: [sys[0]] });
  });
  assert.equal(answer, "fixture");
});

test("首次安装新建计划并带上两项邀请权限", async () => {
  const calls = [];
  const result = await install(
    (args, input) => {
      calls.push(args);
      if (args[0] === "auth") return account;
      if (args[1] === "fetch") {
        assert.equal(args[args.indexOf("--owner") + 1], owner);
        assert.deepEqual(input, { install_params: { permissions } });
        return {};
      }
      if (!args.includes("--plan")) throw refusal("PLAN_REQUIRED");
      if (args.includes("--dry-run")) return preflight("FRESH_INSTALL");
      return { task_id: "test" };
    },
    pkg,
    "plan.json",
  );
  assert.equal(result.submitted.task_id, "test");
  assert.deepEqual(calls.map((a) => a[1]), ["whoami", "install", "fetch", "install", "install"]);
  assert.deepEqual(calls.at(-1), ["app", "install", pkg.path, "--plan", "plan.json"]);
});
test("真实 CLI 格式要求 --input 在命令前并指向 JSON 文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gomoku-args-"));
  try {
    const args = ["app", "fetch", pkg.path, "--plan", join(dir, "plan.json")];
    const input = { install_params: { permissions } };
    const built = await cliCommand(dir, args, input);
    assert.equal(built[0], "--input");
    assert.deepEqual(JSON.parse(await readFile(built[1], "utf8")), input);
    assert.deepEqual(built.slice(2), args);
    assert.deepEqual(await cliCommand(dir, ["app", "status", did]), ["app", "status", did]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("错误身份在预检前终止", async () => {
  for (const bad of [{ ...account, principal: "other" }, { ...account, appid: "buckycli" }]) {
    let n = 0;
    await assert.rejects(
      install(() => {
        n++;
        return bad;
      }, pkg),
      /Control Panel/,
    );
    assert.equal(n, 1);
  }
});
test("拒绝错包、错目标、错误计划和首次安装缺少权限", async () => {
  for (
    const change of [
      (p) => p.plan.app.did = "did:bns:binder.lurenpluto",
      (p) => p.plan.app_instance_id = "other",
      (p) => p.plan.app.object_id = "wrong",
      (p) => p.plan.owner_user_id = "other",
      (p) => p.source.pikg_digest = "bad",
      (p) => p.plan.plan_use = "UPGRADE",
      (p) => p.plan.install_params.permissions = permissions.slice(0, 1),
    ]
  ) {
    const checked = preflight("FRESH_INSTALL");
    change(checked);
    await assert.rejects(
      install(
        (args) => {
          if (args[0] === "auth") return account;
          if (args[1] === "fetch") return {};
          assert.ok(args.includes("--dry-run"));
          if (!args.includes("--plan")) throw refusal("PLAN_REQUIRED");
          return checked;
        },
        pkg,
        "example",
      ),
      /预检|邀请权限/,
    );
  }
});
test("预检只接受同一份完整 SHA-256 的裸值或带前缀值", async () => {
  const raw = pkg.digest.slice("sha256:".length);
  const different = raw.slice(0, -1) + "b";
  const inspect = (digest) =>
    install((args) => {
      if (args[0] === "auth") return account;
      assert.ok(args.includes("--dry-run"));
      const checked = preflight("SATISFIED");
      checked.source.pikg_digest = digest;
      return checked;
    }, pkg);
  for (const digest of [raw, pkg.digest]) {
    assert.equal((await inspect(digest)).submitted.action, "satisfied");
  }
  for (
    const digest of [
      different,
      "sha256:" + different,
      raw.slice(1),
      "sha1:" + raw,
      "sha256:" + pkg.digest,
      raw + " ",
      null,
      undefined,
      [raw],
    ]
  ) {
    await assert.rejects(inspect(digest), /source\.pikg_digest/);
  }
});

test("预检按字段报告错误，不输出计划内容", async () => {
  const checked = preflight("UPGRADE");
  checked.plan.app.object_id = "hidden";
  checked.plan.app_instance_id = "hidden";
  checked.plan.plan_use = "FRESH_INSTALL";
  await assert.rejects(
    install((args) => {
      if (args[0] === "auth") return account;
      assert.ok(args.includes("--dry-run"));
      return checked;
    }, pkg),
    (error) => {
      for (const field of ["plan.app.object_id", "plan.app_instance_id", "plan.plan_use"]) {
        assert.ok(error.message.includes(field), error.message);
      }
      assert.doesNotMatch(error.message, /hidden/);
      return true;
    },
  );
});

test("相同内容跳过提交，普通升级不重置权限", async () => {
  for (const kind of ["SATISFIED", "UPGRADE"]) {
    let writes = 0;
    await install((args) => {
      if (args[0] === "auth") return account;
      assert.equal(args[1], "install");
      assert.ok(!args.includes("--plan") && !args.includes("--grant-new-permissions"));
      if (args.includes("--dry-run")) return preflight(kind);
      writes++;
      return { action: "upgrade" };
    }, pkg);
    assert.equal(writes, kind === "SATISFIED" ? 0 : 1);
  }
});
test("只有同版本内容冲突才允许重新打包和再提交一次", async () => {
  for (
    const error of [
      refusal("TIMEOUT"),
      refusal("AUTH_REQUIRED"),
      refusal("VERSION_REJECTED", "downgrade"),
      refusal("VERSION_REJECTED", "same_version_different_content"),
    ]
  ) {
    let rebuilds = 0, submissions = 0;
    await assert.rejects(
      install(
        (args) => {
          if (args[0] === "auth") return account;
          if (args.includes("--dry-run")) return preflight("UPGRADE", rebuilds ? replacement : pkg);
          submissions++;
          throw error;
        },
        pkg,
        "unused",
        (version) => {
          assert.equal(version, pkg.version);
          rebuilds++;
          return replacement;
        },
      ),
      error,
    );
    assert.equal(
      rebuilds,
      error.details.version_rejection.code === "same_version_different_content" ? 1 : 0,
    );
    assert.equal(submissions, rebuilds + 1);
  }
});
test("元数据同步递增，构建失败恢复原文件", async () => {
  const temp = await mkdtemp(join(tmpdir(), "gomoku-check-"));
  try {
    const dir = join(temp, "dapp_meta");
    await mkdir(dir);
    const files = [join(dir, "app.json"), join(dir, "pikg.json")];
    const original = [
      JSON.stringify({ version: pkg.version, did }),
      JSON.stringify({ pikg_file: pkg.path }),
    ];
    for (const [i, file] of files.entries()) await writeFile(file, original[i]);
    const inspect = async () => {
      assert.equal(JSON.parse(await readFile(files[0], "utf8")).version, replacement.version);
      assert.equal(JSON.parse(await readFile(files[1], "utf8")).pikg_file, replacement.path);
    };
    await assert.rejects(
      bump(temp, pkg.version, async () => {
        await inspect();
        throw Error("build failed");
      }),
      /build failed/,
    );
    for (const [i, file] of files.entries()) assert.equal(await readFile(file, "utf8"), original[i]);
    await bump(temp, pkg.version, async () => {
      await inspect();
      return replacement;
    });
    await assert.rejects(bump(temp, pkg.version, () => assert.fail()), /元数据/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

const status = {
  app_instance_id: instance,
  app_did: did,
  app_version: pkg.version,
  desired_deployment: { pikg_digest: pkg.digest },
  deployment: { state: "running" },
};
const details = {
  app_instance_id: instance,
  summary: { version: pkg.version },
  spec: { permission: permissions },
};
test("任务成功后还要等摘要、运行状态和 HTTPS 路由就绪", async () => {
  let probes = 0;
  const states = [
    { ...status, desired_deployment: {} },
    { ...status, deployment: { state: "deployed" } },
    status,
    status,
  ];
  const result = await verifyDeployment(
    (args) => args[1] === "get" ? { details } : states.shift(),
    pkg,
    () => {
      if (!probes++) throw Error("route not ready");
      return "ready";
    },
    () => {},
  );
  assert.equal(result, "ready");
  assert.equal(probes, 2);
  assert.equal(states.length, 0);
});
test("运行验收识别裸摘要，错误摘要不能通过", async () => {
  const raw = pkg.digest.slice("sha256:".length);
  const verify = (pikg_digest) =>
    verifyDeployment(
      (args) => args[1] === "get" ? { details } : { ...status, desired_deployment: { pikg_digest } },
      pkg,
      () => "ready",
      () => {},
    );
  assert.equal(await verify(raw), "ready");
  await assert.rejects(verify(raw.slice(0, -1) + "b"), /desired_deployment\.pikg_digest/);
});

test("部署失败、版本未切换均不能报成功", async () => {
  for (const state of ["start_failed", "deploy_failed", "stopped"]) {
    await assert.rejects(
      verifyDeployment(() => ({ ...status, deployment: { state } }), pkg, () => assert.fail()),
      new RegExp(state),
    );
  }
  await assert.rejects(
    verifyDeployment(() => ({ ...status, app_version: "0.0.9" }), pkg, () => assert.fail(), () => {}),
    /未确认/,
  );
});
