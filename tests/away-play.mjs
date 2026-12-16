import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos";
const tool = process.env.BUCKYOS_TOOL_ROOT;
const { chromium } = await import(
  root + "/tools/store/ext-core/playwright/node_modules/playwright-core/index.mjs"
);
const servers = [];
const errors = [];
async function zone(name) {
  const child = spawn(tool + "/runtime/deno", [
    "run", "--no-config", "--no-remote", "--allow-net=127.0.0.1", "--allow-env",
    "--allow-read=app,skill/skills," + tool + "/cli", "tests/agent-bucket.mjs", tool, name,
  ], { stdio: ["ignore", "pipe", "inherit"] });
  servers.push(child);
  const [port] = await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(() => { throw Error("server failed"); }),
  ]);
  return "http://" + (name === "alice" ? "127.0.0.1" : "localhost") + ":" + Number(String(port).trim());
}

const cookie = (url, sub, extra = {}) => ({
  name: "buckyos_session_token", url,
  value: "test." + Buffer.from(JSON.stringify({
    principal_kind: "user", sub, ...extra, exp: Math.floor(Date.now() / 1000) + 600,
  })).toString("base64url") + ".test",
});
const browser = await chromium.launch({ headless: true, executablePath: root + "/tools/bin/chromium" });
const api = (page) => page.evaluate(async () => {
  const res = await fetch("/api/rooms/" + location.pathname.split("/").pop(), {
    headers: { "x-gomoku": "1" },
  });
  return (await res.json()).state;
});
const plies = (page, n) => page.waitForFunction(
  (n) => document.querySelectorAll("#cells .black,#cells .white").length === n, n,
);
try {
  mkdirSync("test-results", { recursive: true });
  const [a, b] = await Promise.all([zone("alice"), zone("bob")]);
  const ctx = async (width) => {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 920 }, locale: "zh-CN", reducedMotion: "reduce",
    });
    context.setDefaultTimeout(11500);
    context.on("page", (page) => page.on("pageerror", (e) => errors.push(e.message)));
    return context;
  };
  const [aCtx, bCtx] = await Promise.all([ctx(1440), ctx(390)]);
  const [black, guest] = await Promise.all([aCtx.newPage(), bCtx.newPage()]);
  await aCtx.addCookies([cookie(a, "alice")]);
  await bCtx.addCookies([cookie(a, "bob", {
    restricted: true, resource_share: "inv-bob", resource_share_did: "did:bns:bob",
  }), cookie(b, "bob")]);
  const traffic = [];
  bCtx.on("request", (r) => {
    if (r.url().startsWith(a + "/api/")) traffic.push([new URL(r.url()).pathname, r.postData()]);
  });
  const prompts = async () => (await (await fetch(b.replace("localhost", "127.0.0.1") + "/test-forms")).json());
  await black.goto(a);
  await black.fill("#did", "did:bns:bob");
  await black.click("#action");
  await black.waitForSelector("#invite:visible");
  await guest.goto(a + new URL(await black.inputValue("#invite")).pathname);
  await guest.waitForSelector("#delegate:enabled");
  assert.equal(await black.isVisible("#delegate"), false);
  await black.locator("#cells button").nth(112).click();
  await guest.click("#delegate");
  assert.equal(await guest.inputValue("#awayAddress"), "https://gomoku.bob.web3.buckyos.ai");
  await guest.fill("#awayAddress", a);
  await guest.click("#openHome");
  await guest.waitForSelector("#pairError:not(:empty)");
  await guest.fill("#awayAddress", b);
  await bCtx.route(b + "/", (route) =>
    route.fulfill({ contentType: "text/html", body: "<meta charset=utf-8><h1>邀友对弈</h1>" }), { times: 1 });
  const oldPage = guest.waitForEvent("popup");
  await guest.click("#openHome");
  const legacy = await oldPage;
  await legacy.getByText("邀友对弈").waitFor();
  await guest.getByText("取消等待，自己下").waitFor();
  await guest.locator("#awayNote").filter({ hasText: "未收到应战页回应" }).waitFor({ timeout: 22000 });
  assert.match(await guest.innerText("#awayNote"), /邀友对弈.*0\.9\.0/);
  assert.equal((await prompts()).length, 0);
  guest.once("dialog", (dialog) => dialog.accept());
  await guest.click("#delegate");
  await guest.waitForSelector("#cells button:enabled");
  assert.deepEqual((await api(guest)).moves, [112]);
  await legacy.goto(b + "/?respond=1");
  await legacy.locator("#message").filter({ hasText: "应战信息已失效" }).waitFor();
  assert.equal(await legacy.isVisible("#opponents"), false);
  assert.equal(await legacy.isVisible("#target"), false);
  await legacy.close();
  console.log("双端 · 未收到回应提示检查版本、取消等待保留原局、回跳丢失配对时不显示新建入口");
  await guest.click("#delegate");
  await guest.fill("#awayAddress", b);
  await bCtx.route(b + "/api/config", (route) =>
    route.fulfill({ json: { zone: "bob.invalid", version: "0.9.0" } }), { times: 1 });
  await bCtx.route(b + "/api/rooms", (route) =>
    route.fulfill({ status: 401, json: { error: "请重新登录 BuckyOS" } }), { times: 1 });
  await bCtx.route("https://sys.bob.invalid/login**", (route) => {
    const redirect = new URL(route.request().url()).searchParams.get("redirect_url");
    assert.equal(redirect, b + "/?respond=1");
    return route.fulfill({ status: 302, headers: { location: redirect } });
  });
  const popup = guest.waitForEvent("popup");
  await guest.click("#openHome");
  const own = await popup;
  await own.getByText("受邀应战", { exact: true }).waitFor();
  await own.getByRole("button", { name: "登录 BuckyOS" }).click();
  await own.waitForSelector("#agentSelect:enabled");
  await own.waitForSelector("#action:enabled");
  await guest.locator("#awayNote").filter({ hasText: "应战页已连接" }).waitFor();
  await own.reload();
  await own.waitForSelector("#agentSelect:enabled");
  await own.waitForSelector("#action:enabled");
  assert.equal(await own.innerText("#title"), "受邀应战");
  assert.equal(await own.inputValue("#agentSelect"), "jarvis.zone.invalid");
  assert.equal(await own.isVisible("#challengerDid"), false);
  assert.equal((await prompts()).length, 0);
  assert.equal(await own.locator("#cells .black").count(), 1);
  assert.equal(await guest.locator("#cells button:enabled").count(), 0);
  await own.selectOption("#sendLimit", "10");
  await own.screenshot({ path: "test-results/away-consent.png", fullPage: true });
  await own.click("#action");
  await plies(black, 2);
  await plies(guest, 2);
  await plies(own, 2);
  const result = await api(black);
  assert.equal(result.agent, undefined);
  assert.equal(result.assisted, true);
  assert.deepEqual((await api(own)).moves, result.moves);
  assert.equal((await api(own)).agent.away.used, 1);
  assert.equal((await api(guest)).agent, undefined);
  assert.equal(await black.innerText("#white b"), "好友 · Agent");
  assert.equal(await own.isVisible("#localAgent"), false);
  assert.equal(await own.locator("#cells button:enabled").count(), 0);
  console.log("双端 · 验证个人授权、原棋盘执黑先走、移动端受邀、独立 Zone 的 Jarvis 回传");
  await guest.reload();
  await guest.getByText(/由你的 Agent 代下白棋/).waitFor();
  await own.reload();
  await own.getByText(/以原棋盘为准/).waitFor();
  assert.equal((await prompts()).length, 1);
  await black.locator("#cells button:enabled").first().click();
  await plies(black, 4);
  await plies(own, 4);
  assert.deepEqual((await api(black)).moves, (await api(own)).moves);
  await black.click("#undo");
  await black.click("#confirmCommand");
  await plies(black, 2);
  await plies(own, 2);
  await black.locator("#cells button:enabled").first().click();
  await plies(black, 4);
  await plies(guest, 4);
  assert.deepEqual((await api(black)).moves, (await api(own)).moves);
  assert.equal((await api(own)).agent.away.used, 3);
  assert.equal((await prompts()).length, 3);
  await guest.screenshot({ path: "test-results/away-guest.png", fullPage: true });
  await own.setViewportSize({ width: 1440, height: 940 });
  await own.screenshot({ path: "test-results/away-jarvis.png", fullPage: true });
  await own.click("#endGame:enabled");
  await own.click("#confirmCommand");
  await guest.getByText("用我的 Agent 应战", { exact: true }).waitFor();
  await black.locator("#cells button:enabled").first().click();
  await guest.locator("#cells button:enabled").first().click();
  await plies(black, 6);
  assert.equal((await api(black)).assisted, undefined);
  assert.equal((await prompts()).length, 3);
  await own.close();
  await guest.click("#delegate");
  await guest.fill("#awayAddress", b);
  const next = guest.waitForEvent("popup");
  await guest.click("#openHome");
  const resumed = await next;
  await resumed.waitForSelector("#action:enabled");
  await plies(resumed, 6);
  await resumed.click("#action");
  await resumed.waitForSelector("#endGame:enabled");
  assert.equal((await api(resumed)).agent.away.imported, 3);
  assert.equal((await prompts()).length, 3);
  for (let i = 0; i < 18 && await black.isVisible("#endGame"); i++) {
    const n = (await api(black)).moves.length;
    await black.locator("#cells button:enabled").first().click();
    await black.waitForFunction((n) => document.querySelectorAll("#cells .white").length > n / 2 ||
      document.querySelector("#endGame").hidden, n);
  }
  await guest.waitForSelector("#endGame", { state: "hidden" });
  await resumed.waitForSelector("#endGame", { state: "hidden" });
  const final = await api(black);
  assert.ok(final.winner);
  assert.deepEqual((await api(guest)).moves, final.moves);
  assert.deepEqual((await api(resumed)).moves, final.moves);
  assert.equal((await api(resumed)).winner, final.winner);
  await resumed.click("#diagnostic");
  const download = resumed.waitForEvent("download");
  await resumed.click("#export");
  const file = await download;
  const raw = readFileSync(await file.path(), "utf8");
  await file.delete();
  const report = JSON.parse(raw);
  assert.equal(report.agent.responding.game, final.id.replaceAll("-", "").slice(0, 16));
  assert.equal(report.agent.responding.imported, 3);
  assert.equal(report.agent.turns[0].ply, 8);
  assert.equal(report.agent.sends.used, report.agent.turns.length);
  assert.doesNotMatch(raw, /inv-bob|did:bns:|127\.0\.0\.1|jarvis\.zone|session_token|test\.eyJ/i);
  console.log("双端 · 真人下满三轮再派棋手，终局棋谱一致，脱敏导出通过，手数", final.moves.length);
  assert.ok(traffic.every(([path, body]) => !/\/(agent|agents|sync)$/.test(path) &&
    !/agentId|jarvis|previousAttempt|owner|bucket|prompt|token|away/i.test(body ?? "")));
  assert.deepEqual(errors, []);
  console.log("双端 · 两页刷新、黑方悔棋、额度不退、停止代下恢复真人、跨域信息隔离通过");
} catch (error) {
  console.error(errors);
  for (const page of browser.contexts().flatMap((c) => c.pages())) {
    console.error(page.url().split("#")[0], (await page.locator("body").innerText()).slice(-480));
  }
  throw error;
} finally {
  await browser.close();
  for (const server of servers) server.kill("SIGTERM");
}
