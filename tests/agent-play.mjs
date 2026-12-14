import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { compare } from "../scripts/compare-logs.mjs";
import { mkdirSync, readFileSync } from "node:fs";

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos";
const tool = process.env.BUCKYOS_TOOL_ROOT;
const { chromium } = await import(
  root + "/tools/store/ext-core/playwright/node_modules/playwright-core/index.mjs"
);
const server = spawn(tool + "/runtime/deno", [
  "run",
  "--no-config",
  "--no-remote",
  "--allow-net=127.0.0.1",
  "--allow-env",
  "--allow-read=app,skill/skills," + tool + "/cli",
  "tests/agent-bucket.mjs",
  tool,
], { stdio: ["ignore", "pipe", "inherit"] });
let browser;
const errors = [];
try {
  const [port] = await Promise.race([
    once(server.stdout, "data"),
    once(server, "exit").then(() => {
      throw Error("server failed");
    }),
  ]);
  const base = "http://127.0.0.1:" + Number(String(port).trim());
  const prompts = async () => (await fetch(base + "/test-forms")).json();
  browser = await chromium.launch({ headless: true, executablePath: root + "/tools/bin/chromium" });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    reducedMotion: "reduce",
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text());
  });
  page.setDefaultTimeout(7500);
  await page.context().addCookies([{
    name: "buckyos_session_token",
    url: base,
    value: "test." +
      Buffer.from(
        JSON.stringify({
          principal_kind: "user",
          sub: "alice",
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      ).toString("base64url") + ".test",
  }]);
  mkdirSync("test-results", { recursive: true });
  await page.goto(base);
  await page.click("#myAgent");
  await page.waitForSelector("#agentSelect:enabled");
  assert.equal(await page.inputValue("#agentSelect"), "jarvis.zone.invalid");
  assert.equal(await page.locator("#agentSelect option").count(), 2);
  assert.equal(await page.locator("#agentSelect option:disabled").count(), 1);
  await page.screenshot({ path: "test-results/agent-start.png", fullPage: true });
  await page.click("#action");
  await page.getByText("会话已就绪", { exact: true }).waitFor();
  const cells = page.locator("#cells button");
  const occupied = page.locator("#cells .black,#cells .white");
  const round = async (point) => {
    const before = await occupied.count();
    await cells.nth(point).click();
    await page.waitForFunction(
      (n) =>
        document.querySelectorAll("#cells .black,#cells .white").length >= n + 2 ||
        document.querySelector("#action span").textContent === "再来一局",
      before,
    );
  };
  await cells.nth(112).click();
  await page.getByText("等待落子回传", { exact: false }).waitFor();
  await page.waitForFunction(async () => (await (await fetch("/test-status")).json()).stored === 1);
  await page.reload();
  await page.locator("#cells .white").waitFor();
  await page.frameLocator("#conversation iframe").locator('body[data-target="session"]').waitFor();
  const conversation = page.frameLocator("#conversation iframe").locator("body");
  const copy = conversation.locator("#message-copy");
  assert.equal(await conversation.evaluate(() => document.featurePolicy.allowsFeature("clipboard-read")), false);
  await copy.hover();
  await copy.click();
  await conversation.locator("#message-copy[data-result]").waitFor();
  assert.equal(await copy.getAttribute("data-result"), "copied");
  console.log("会话跨域复制成功，未授予剪贴板读取");
  await page.click("#hideChat");
  assert.equal(await page.isVisible("#chatPane"), false);
  await page.click("#showChat");
  const holdReply = () =>
    conversation.evaluate(() => {
      globalThis.waitForReply = new Promise((resolve) => {
        globalThis.finishReply = resolve;
      });
    });
  const releaseReply = () => conversation.evaluate(() => globalThis.finishReply());
  await holdReply();
  await round(111);
  await page.getByText(/白棋已落子，Agent 仍在处理对话/).waitFor();
  assert.equal(await page.innerText("#title"), "轮到你了");
  assert.equal((await prompts()).length, 2);
  await page.screenshot({ path: "test-results/agent-board.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/agent-mobile.png", fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.click("#diagnostic");
  await page.click("[data-mode=http]");
  await page.click("#telemetry .close");
  await page.locator("#cells .vacant").first().click();
  await page.getByText(/等对话空闲后自动发送棋谱/).waitFor();
  assert.equal((await prompts()).length, 2);
  await releaseReply();
  await page.locator("#cells .white").nth(2).waitFor();
  assert.equal((await prompts()).length, 3);
  for (let i = 0; i < 110 && await page.isVisible("#endGame"); i++) {
    const point = await page.locator("#cells .vacant").first().evaluate((el) =>
      [...el.parentElement.children].indexOf(el)
    );
    await round(point);
  }
  assert.equal(await page.innerText("#action span"), "再来一局");
  const count = await page.locator("#cells .white").count();
  assert.ok(count >= 4);
  assert.deepEqual(await (await fetch(base + "/test-status")).json(), {
    stored: count,
    failed: false,
  });
  await page.click("#diagnostic");
  const downloaded = page.waitForEvent("download");
  await page.click("#export");
  const file = await downloaded;
  const raw = readFileSync(await file.path(), "utf8");
  await file.delete();
  assert.doesNotMatch(raw, /jarvis\.zone|did:bns|fixture|trial-session|obj:\/\/bucket|move\.json/i);
  const report = JSON.parse(raw);
  const gap = report.events.filter((e) => e.event === "move_to_idle" && e.moveRevision === 5);
  assert.equal(gap.length, 1);
  assert.ok(gap[0].durationMs > 0);
  const sent = report.events.filter((e) => e.promptMode).toReversed();
  const first = await prompts();
  assert.equal(first.length, count);
  assert.ok(first.every((item) => !item.marked));
  assert.deepEqual(first.map((x) => x.mode), ["full", ...Array(count - 1).fill("compact")]);
  assert.equal(new Set(first.map((x) => x.game)).size, 1);
  assert.deepEqual(
    sent.map((e) => [e.promptMode, e.promptChars]),
    first.map((x) => [x.mode, x.chars]),
  );
  const records = report.events.filter((e) => e.trace?.agent);
  assert.equal(report.agent.waitMs, 120000);
  assert.equal(report.agent.pending, undefined);
  assert.deepEqual(
    report.agent.turns,
    records.toReversed().map((e, index) => ({
      ply: 2 * (index + 1),
      ...e.trace.agent,
    })),
  );
  assert.doesNotMatch(raw, /"request"|"opponent"|"choices"|"point"|buckyos bucket put|白棋 · 113/);
  assert.equal(records.length, count);
  assert.ok(records.every((e) => e.trace.agent.source === "agent"));
  assert.ok(records.some((e) => e.trace.agent.via === "kevent"));
  assert.ok(records.some((e) => e.trace.agent.via === "poll"));
  await page.click("#telemetry .close");
  await page.evaluate(() => {
    globalThis.board = document.getElementById("cells");
    globalThis.chatFrame = document.querySelector("#conversation iframe");
  });
  await conversation.evaluate(() => {
    globalThis.previousSession = true;
  });
  const oldUrl = page.url();
  await page.click("#action");
  await page.waitForURL((url) => url.href !== oldUrl && url.pathname.startsWith("/room/"));
  await page.locator("#cells button:enabled").first().waitFor();
  assert.equal(await occupied.count(), 0);
  assert.equal(
    await page.evaluate(() =>
      globalThis.board === document.getElementById("cells") &&
      globalThis.chatFrame === document.querySelector("#conversation iframe")
    ),
    true,
  );
  assert.equal(await conversation.evaluate(() => globalThis.previousSession), true);
  assert.equal(await page.locator("#events button").count(), 0);
  assert.equal(await page.locator("#conversation iframe").count(), 1);
  assert.equal((await prompts()).length, count);
  assert.equal(await page.inputValue("#undoLimit"), "2");
  await page.getByText("会话已就绪", { exact: true }).waitFor();
  const writer = (body) => fetch(base + "/test-writer", { method: "POST", body });
  await writer("other");
  await cells.nth(112).click();
  const rejected = page.getByText("回传身份与所选棋手不符", { exact: false });
  await rejected.waitFor();
  assert.equal(await occupied.count(), 1);
  await writer("owner");
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("#retryAgent");
  await page.locator("#cells .white").waitFor();
  assert.equal(await occupied.count(), 2);
  await writer("other");
  await cells.nth(111).click();
  await rejected.waitFor();
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("#localAgent");
  await page.getByText("上手由本地代下", { exact: false }).waitFor();
  assert.equal(await occupied.count(), 4);
  await page.reload();
  await page.click("#diagnostic");
  await page.getByText("本地代下 1 手", { exact: false }).waitFor();
  assert.deepEqual(await (await fetch(base + "/test-status")).json(), {
    stored: count + 3,
    failed: false,
  });
  await page.click("#telemetry .close");
  await writer("owner");
  await round(0);
  await page.frameLocator("#conversation iframe").locator("#change").click();
  await page.waitForFunction(() => Object.values(sessionStorage).includes("trial-session-b"));
  await round(1);
  await page.click("#undo:enabled");
  await page.click("#confirmCommand");
  await page.waitForFunction(() => document.querySelectorAll("#cells .white").length === 3);
  await round(1);
  await holdReply();
  await round(2);
  await page.getByText(/白棋已落子，Agent 仍在处理对话/).waitFor();
  const second = (await prompts()).slice(count);
  assert.notEqual(first[0].game, second[0].game);
  assert.deepEqual(second.map((x) => x.mode), [
    "full",
    "full",
    "compact",
    "full",
    "full",
    "full",
    "compact",
  ]);
  assert.equal((await (await fetch(base + "/test-status")).json()).failed, false);
  if (await page.isVisible("#endGame")) {
    await page.click("#endGame:enabled");
    await page.click("#confirmCommand");
    await page.getByText("对局已结束", { exact: true }).waitFor();
  }
  await page.click("#action");
  await page.getByText(/上轮对话仍在处理/).waitFor();
  await cells.nth(112).click();
  await page.getByText(/等对话空闲后自动发送棋谱/).waitFor();
  assert.equal((await prompts()).length, count + second.length);
  await releaseReply();
  await page.locator("#cells .white").waitFor();
  const third = (await prompts()).slice(count + second.length);
  assert.deepEqual(third.map((x) => x.mode), ["full"]);
  assert.notEqual(third[0].game, second[0].game);
  assert.equal(await page.locator("#events button").count(), 2);
  await page.click("#endGame:enabled");
  await page.click("#confirmCommand");
  await page.getByText("对局已结束", { exact: true }).waitFor();
  await page.click("#back");
  await page.locator("#myAgent:visible").waitFor();
  assert.equal(await page.locator("#conversation iframe").count(), 0);
  assert.equal(await page.isVisible("#chatPane"), false);
  assert.equal(await page.isVisible("#agentInfo"), false);
  const skill = (body) => fetch(base + "/test-skill", { method: "POST", body });
  const start = (await prompts()).length;
  await page.click("#myAgent");
  await page.waitForSelector("#agentSelect:enabled");
  await page.selectOption("#agentRules", "skill");
  await page.getByText(/未发现 gomoku/).waitFor();
  assert.ok(await page.isDisabled("#action"));
  await skill("old");
  await page.click("#reloadAgents");
  await page.getByText(/已加入新对话/).waitFor();
  assert.ok(await page.isEnabled("#action"));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: "test-results/agent-skill.png", fullPage: true });
  await page.click("#action");
  await page.locator("#agentStatus").filter({ hasText: /Skill ·/ }).waitFor();
  await page.getByText("会话已就绪", { exact: true }).waitFor();
  await cells.nth(112).click();
  await page.getByText(/未收到匹配的手册标记/).waitFor();
  assert.equal(await occupied.count(), 1);
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("#retryAgent:enabled");
  await page.locator("#cells .white").waitFor();
  await skill("active");
  await round(111);
  await page.reload();
  await page.locator("#cells .white").nth(1).waitFor();
  await round(0);
  await page.click("#diagnostic");
  await page.getByText(/标记匹配 2\/3/).waitFor();
  const downloadSkill = page.waitForEvent("download");
  await page.click("#export");
  const skillFile = await downloadSkill;
  const output = readFileSync(await skillFile.path(), "utf8");
  await skillFile.delete();
  assert.doesNotMatch(output, /pine-1|turns\/|buckyos bucket put|alice|jarvis\.zone/);
  const replay = JSON.parse(output).agent;
  assert.equal(replay.skill, "0.1.0");
  assert.deepEqual(replay.turns.map((t) => t.skill), [undefined, "0.1.0", "0.1.0"]);
  await page.click("#telemetry .close");
  await page.click("#endGame:enabled");
  await page.click("#confirmCommand");
  await page.getByText("对局已结束", { exact: true }).waitFor();
  await page.click("#action");
  await page.locator("#agentStatus").filter({ hasText: /Skill ·/ }).waitFor();
  await page.getByText("会话已就绪", { exact: true }).waitFor();
  await page.waitForFunction(() =>
    document.querySelectorAll("#cells .black,#cells .white").length === 0
  );
  await round(112);
  const sentSkill = (await prompts()).slice(start);
  assert.deepEqual(sentSkill.map((item) => item.mode), ["skill", "full", "skill", "skill", "skill"]);
  assert.ok(sentSkill[0].chars < sentSkill[1].chars);
  assert.equal((await (await fetch(base + "/test-status")).json()).failed, false);
  console.log(
    "Skill 发现、手册命令、旧格式拒绝、补全、刷新、导出和再来一局通过，首手字符数",
    sentSkill[0].chars,
    "补全",
    sentSkill[1].chars,
  );
  await page.click("#endGame:enabled");
  await page.click("#confirmCommand");
  await page.getByText("对局已结束", { exact: true }).waitFor();
  await page.click("#back");
  await page.click("#myAgent");
  await page.waitForSelector("#agentSelect:enabled");
  await page.selectOption("#agentRules", "standard");
  await page.selectOption("#agentMode", "challenge");
  await page.click("#action");
  await page.getByText("挑战局需要指定好友 DID").waitFor();
  await page.fill("#challengerDid", "did:bns:bob");
  await page.selectOption("#sendLimit", "10");
  await page.screenshot({ path: "test-results/challenge-start.png", fullPage: true });
  assert.equal(await page.isVisible("#message"), false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click("#action");
  await page.waitForSelector("#invite:visible");
  await page.getByText(/跨区好友在邀请页点 DID 下的「继续」/).waitFor();
  const invitation = await page.inputValue("#invite");
  assert.equal(invitation, "https://zone.invalid/sso/share/inv-bob");
  assert.equal(await page.locator("#conversation iframe").count(), 0);
  const before = (await prompts()).length;
  const guest = await browser.newPage({
    viewport: { width: 390, height: 844 }, locale: "zh-CN", reducedMotion: "reduce",
  });
  guest.on("pageerror", (e) => errors.push(e.message));
  guest.setDefaultTimeout(7500);
  await guest.context().addCookies([{
    url: base,
    name: "buckyos_session_token",
    value: "test." + Buffer.from(JSON.stringify({
      principal_kind: "user", sub: "bob", restricted: true,
      resource_share: "inv-bob", resource_share_did: "did:bns:bob",
      exp: Math.floor(Date.now() / 1000) + 600,
    })).toString("base64url") + ".test",
  }]);
  const visits = [];
  guest.on("request", (r) => visits.push(new URL(r.url()).pathname));
  await guest.goto(base + new URL(invitation).pathname);
  const black = guest.locator("#cells button");
  await guest.getByText("轮到你了", { exact: true }).waitFor();
  await page.getByText("会话已就绪", { exact: true }).waitFor();
  assert.equal(guest.url(), page.url());
  assert.equal(await page.locator("#cells button:enabled").count(), 0);
  assert.equal(await page.isVisible("#undo"), false);
  assert.equal(await page.isVisible("#action"), false);
  assert.equal(await guest.innerText("#black b"), "我");
  assert.equal(await guest.innerText("#white b"), "好友的 Agent");
  await page.click("#back");
  await page.waitForURL(base + "/");
  await black.nth(112).click();
  await guest.getByText("等待发送棋谱", { exact: true }).waitFor();
  assert.equal((await prompts()).length, before);
  await page.click("#games a");
  await guest.locator("#cells .white").waitFor();
  await page.getByText(/已用 1 \/ 10 次/).waitFor();
  assert.equal(await page.isVisible("#localAgent"), false);
  await page.screenshot({ path: "test-results/challenge-host.png", fullPage: true });
  await guest.screenshot({ path: "test-results/challenge-guest.png", fullPage: true });
  await guest.reload();
  await guest.locator("#cells .white").waitFor();
  assert.equal(await guest.isVisible("#agentInfo"), false);
  assert.equal(await guest.isVisible("#showChat"), false);
  assert.equal(await guest.locator("#conversation iframe").count(), 0);
  assert.ok(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await guest.click("#undo:enabled");
  await guest.click("#confirmCommand");
  await page.waitForFunction(() => !document.querySelector("#cells .white"));
  await writer("other");
  await black.nth(111).click();
  await rejected.waitFor();
  await guest.getByText("等待房主处理", { exact: true }).waitFor();
  assert.equal(await guest.isVisible("#retryAgent"), false);
  assert.equal(await page.isVisible("#localAgent"), false);
  await writer("owner");
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("#retryAgent:enabled");
  await guest.locator("#cells .white").waitFor();
  await page.getByText(/已用 3 \/ 10 次/).waitFor();
  assert.equal((await prompts()).length, before + 3);
  await writer("other");
  await guest.locator("#cells button:enabled").first().click();
  for (let used = 4; used <= 9; used++) {
    await page.getByText("发送授权 · 已用 " + used + " / 10 次").waitFor();
    await rejected.waitFor();
    if (used === 9) await writer("owner");
    page.once("dialog", (dialog) => dialog.accept());
    await page.click("#retryAgent:enabled");
  }
  await guest.locator("#cells .white").nth(1).waitFor();
  await guest.locator("#cells button:enabled").first().click();
  await page.getByText(/次数已用完/).waitFor();
  await guest.getByText("等待房主处理", { exact: true }).waitFor();
  assert.equal((await prompts()).length, before + 10);
  assert.equal(await page.isVisible("#retryAgent"), false);
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("#extendAgent:enabled");
  await guest.locator("#cells .white").nth(2).waitFor();
  await page.getByText(/已用 11 \/ 20 次/).waitFor();
  const challenged = (await prompts()).slice(before);
  assert.equal(challenged.length, 11);
  assert.ok(challenged.every((item) => item.marked && item.mode !== "skill"));
  assert.ok(challenged.some((item) => item.mode === "compact"));
  console.log("普通挑战遇到已加载手册，完整、精简、重发棋谱均通过手册校验");
  await page.click("#diagnostic");
  const downloadHost = page.waitForEvent("download");
  await page.click("#export");
  const reportHost = await downloadHost;
  const hostText = readFileSync(await reportHost.path(), "utf8");
  await reportHost.delete();
  assert.doesNotMatch(hostText, /"request"|"opponent"|turns\/|bucket put|did:bns:|jarvis\.zone|inv-bob/);
  const hostLog = JSON.parse(hostText);
  assert.equal(hostLog.seat, "host");
  assert.deepEqual(hostLog.agent.sends, { used: 11, limit: 20 });
  await page.click("#telemetry .close");
  await guest.click("#diagnostic");
  const downloadGuest = guest.waitForEvent("download");
  await guest.click("#export");
  const reportGuest = await downloadGuest;
  const guestText = readFileSync(await reportGuest.path(), "utf8");
  await reportGuest.delete();
  assert.doesNotMatch(guestText, /"request"|"opponent"|"agent":|turns\/|bucket put|did:bns:|jarvis\.zone|inv-bob/);
  const comparison = compare(hostLog, JSON.parse(guestText));
  assert.equal(comparison.matched, 8);
  assert.equal(comparison.unmatched, 0);
  assert.ok(comparison.rows.some((row) =>
    row["提交方 · 发送 → 接收"].startsWith("白 · Agent 回传") && row["领取至回传"] !== "—"
  ));
  await guest.click("#telemetry .close");
  await page.click("#endGame:enabled");
  await page.click("#confirmCommand");
  await guest.getByText("对局已结束", { exact: true }).waitFor();
  assert.equal(await guest.innerText("#action"), "返回首页");
  assert.equal(await page.innerText("#action"), "返回首页");
  await guest.click("#action");
  await guest.getByText("暂无进行中的对局").waitFor();
  assert.equal(visits.some((p) => /\/embed\/|\/agents?$/.test(p)), false);
  assert.equal((await (await fetch(base + "/test-status")).json()).failed, false);
  console.log("定向挑战 · 房主 HTTP 与好友移动端 WS，离开恢复、悔棋、错误暂停、重发、限额追加、记录隔离、双端配对与停局通过");
  assert.deepEqual(errors, []);
  console.log(
    "Agent 落子后延迟回复、黑棋先下且只发送一次、上一局回复延迟时保留会话开新局、离局释放通过",
  );
  console.log(
    "棋谱格式 · 首局",
    first.map((x) => x.mode).join(" / "),
    "· 新局、重试、接管、会话切换及悔棋",
    second.map((x) => x.mode).join(" / "),
  );
  console.log(
    "模拟 Jarvis 完整对局 · " + report.agent.turns.at(-1).ply + " 手，白方 " + count +
      " 手 · SDK、CLI、刷新、事件/补读、WS/HTTP、脱敏、错写拒绝、重发与接管通过",
  );
} catch (error) {
  console.error(errors);
  for (const page of browser?.contexts().flatMap((c) => c.pages()) ?? []) {
    console.error((await page.locator("body").innerText()).slice(-550));
  }
  throw error;
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
