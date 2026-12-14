import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos";
const template = resolve(
  process.env.GOMOKU_JARVIS_TEMPLATE || "../buckyos/src/apps/jarvis_agent/agent",
);
const work = mkdtempSync(join(tmpdir(), "gomoku-skill-"));
const agent = join(work, "agent");
const exec = (file, args) =>
  execFileSync(file, args, {
    cwd: work,
    timeout: 15000,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: work,
      BUCKYOS_ROOT: join(work, "buckyos"),
      OPENDAN_AGENT_ROOT: agent,
      OPENDAN_AGENT_DID: "did:bns:jarvis.gomokutest",
      LIBOPENDAN_WHO: "app:opendan@local",
      LIBOPENDAN_QUEUE_DIR: join(work, "queue"),
    },
  });
const x = (...args) => JSON.parse(exec(join(root, "bin/opendan/xagent"), args));
const list = (scope) =>
  x("skill", "list", "--kind", "work", "--scope", scope, "--json").find((m) => m.name === "gomoku");
function open(...names) {
  const { path } = x(
    "new",
    "--class",
    "ui",
    "--objective",
    "验证对战手册",
    "--no-run",
    ...names.flatMap((n) => ["--cmd-skill", n]),
  );
  return () =>
    JSON.parse(readFileSync(join(path, ".opendan_agent_session/session_config.json"), "utf8"))
      .prompt.frozen.cmd_skills?.find((s) => s.name === "gomoku")?.text;
}
try {
  cpSync(template, agent, { recursive: true });
  for (const sub of ["queue", "buckyos"]) mkdirSync(join(work, sub));
  assert.equal(list("ui"), undefined);
  const old = open();
  const dist = resolve("skill/dapp_dist");
  const archive = join(dist, "agent_skills.tar.gz");
  const file = "cmd_skills/gomoku/SKILL.md";
  const tar = exec("tar", ["-tzf", archive]).trim().split("\n").filter((p) => !p.endsWith("/"));
  assert.deepEqual(tar, [file]);
  exec("tar", ["-xzf", archive, "-C", agent]);
  const manual = readFileSync(join(agent, file), "utf8");
  assert.equal(manual, readFileSync(join("skill/skills", file), "utf8"));
  const body = (text) => text.split("\n---\n")[1].trim();
  assert.ok(body(manual).includes("松间五子棋 / gomoku /"));
  const item = list("ui");
  assert.equal(item.enabled, true);
  assert.equal(item.scope, "ui");
  assert.equal(list("work"), undefined);
  assert.equal(open()(), undefined);
  const named = open("ui_core", "gomoku");
  assert.equal(named()?.trim(), body(manual));
  const config = join(agent, "agent.toml");
  const t = readFileSync(config, "utf8");
  writeFileSync(
    config,
    t.replace(/(\[session\.ui\][^[]*default_cmd_skills\s*=\s*\["ui_core")\]/, '$1, "gomoku"]'),
  );
  const active = open();
  assert.equal(active()?.trim(), body(manual));
  assert.equal(old(), undefined);
  const edited = manual.replace("pine-1", "pine-test-next");
  assert.notEqual(edited, manual);
  writeFileSync(join(agent, file), edited);
  assert.equal(open()()?.trim(), body(edited));
  assert.equal(active()?.trim(), body(manual));
  assert.equal(named()?.trim(), body(manual));
  console.log(
    "xagent · UI 可发现，工作列表排除，安装后默认未注入，点名或模板选中后冻结，旧会话保留原文",
  );
  console.log(
    "UI 手册字节",
    item.size,
    "标准层附加命令数",
    item.commands?.length ?? 0,
    "sha256",
    createHash("sha256").update(manual).digest("hex"),
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
