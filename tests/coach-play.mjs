import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos";
const tool = process.env.BUCKYOS_TOOL_ROOT;
const { DIDObjectClient } = await import(join(tool, "dist/index.mjs"));
const { chromium } = await import(
  root +
    "/tools/store/ext-core/playwright/node_modules/playwright-core/index.mjs"
);
const home = mkdtempSync("/tmp/gomoku-coach-");
const fixture = spawn(tool + "/runtime/deno", [
  "run",
  "--no-config",
  "--no-remote",
  "--allow-net=127.0.0.1",
  "--allow-env",
  "--allow-read=app,skill/skills," + tool + "/cli",
  "tests/agent-bucket.mjs",
  tool,
], { stdio: ["ignore", "pipe", "inherit"] });
const token = (prefix, data) =>
  prefix + "." + Buffer.from(JSON.stringify({
    iss: "verify-hub",
    exp: Math.floor(Date.now() / 1000) + 300,
    sub: "alice",
    ...data,
  })).toString("base64url") + ".fixture";
const owner = token("test", { principal_kind: "user" });
const coach = token("coach", {
  principal_kind: "app",
  appid: "jarvis.zone.invalid",
  token_use: "session",
  app_owner_user_id: "alice",
  target_kind: "app",
  app_instance_id: "jarvis.zone.invalid@alice",
});
let browser;
try {
  const [port] = await Promise.race([
    once(fixture.stdout, "data"),
    once(fixture, "exit").then(() => {
      throw Error("fixture failed");
    }),
  ]);
  const base = "http://127.0.0.1:" + Number(String(port).trim());
  const sdk = new DIDObjectClient({ origin: base, sessionToken: () => coach });
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(
      join(root, "bin/opendan/agent_tool"),
      args,
      {
        cwd: home,
        timeout: 8000,
        env: {
          HOME: home,
          BUCKYOS_ROOT: home,
          BUCKYOS_TOOL_ENDPOINT: base,
          BUCKYOS_APPCLIENT_SESSION_TOKEN: coach,
        },
      },
    );
    const result = JSON.parse(stdout);
    assert.equal(result.status, "success");
    return result.detail;
  };
  const errors = [];
  browser = await chromium.launch({
    headless: true,
    executablePath: root + "/tools/bin/chromium",
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    reducedMotion: "reduce",
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await page.context().addCookies([{
    name: "buckyos_session_token",
    url: base,
    value: owner,
  }]);
  mkdirSync("test-results", { recursive: true });
  const snap = (id) =>
    page.screenshot({
      path: "test-results/coach-" + id + ".png",
      fullPage: true,
    });
  const visible = (selector) =>
    page.locator(selector).waitFor({ state: "visible" });
  const width = async () =>
    assert.ok(
      await page.evaluate(() =>
        document.documentElement.scrollWidth <= innerWidth
      ),
    );
  await page.goto(base);
  await page.fill("#did", "did:bns:bob");
  await page.click("#action");
  await visible("#invite");
  assert.equal(await page.isVisible("#showCoach"), false);
  const accepted = await fetch(base + "/sso/share/inv-bob");
  await accepted.body.cancel();
  await visible("#showCoach");
  await page.locator("#cells button").nth(112).click();
  await visible("#cells .black");
  const id = page.url().split("/").at(-1);
  const address = base + "/objects/rooms/" + id;
  await assert.rejects(sdk.card(address), { status: 403 });
  await page.click("#showCoach");
  await visible("#grantCoach:enabled");
  assert.equal(await page.inputValue("#coachSelect"), "jarvis.zone.invalid");
  assert.equal(await page.locator("#coachSelect option:enabled").count(), 2);
  await width();
  await snap("grant");
  await page.click("#grantCoach");
  await visible("#askCoach:enabled");
  const prompts = () =>
    page.frameLocator("#coachConversation iframe").locator(".question");
  assert.equal(await prompts().count(), 0);
  await page.click("#askCoach");
  const question = await prompts().first().getAttribute("data-text");
  assert.ok(question.split("\n").includes(address));
  assert.doesNotMatch(
    question,
    /"moves"|H8|15×15|--if-absent|Bearer|inv-bob|alice|\.json/,
  );
  assert.match(question, /分析双方威胁/);
  const summary = await run("read", "uri=" + address);
  assert.match(summary.content, /review: .*revision.*ply.*effect: read/);
  assert.doesNotMatch(summary.content, /play:|secret|invitation|alice|request/);
  const position = JSON.parse(
    (await run("read", "uri=" + address, "property=position")).content,
  );
  assert.deepEqual(position.moves, [112]);
  assert.equal(position.last, "H8");
  assert.equal(position.turn, "white");
  assert.match(position.rules, /15×15/);
  assert.equal(position.id, id);
  assert.deepEqual(position, await sdk.readProperty(address, "position"));
  await page.selectOption("#coachTopic", "review");
  await page.click("#askCoach");
  const review = await prompts().nth(1).getAttribute("data-text");
  const params = { revision: position.revision, ply: 1 };
  assert.ok(review.includes(JSON.stringify(params)));
  const action = await run(
    "xcall",
    address,
    "review",
    "--params",
    JSON.stringify(params),
  );
  assert.deepEqual(action.result, position);
  assert.deepEqual(await sdk.invoke(address, "review", params), position);
  await page.locator("#coachRead").filter({ hasText: "已读指定手" }).waitFor();
  await page.click("#coachRead");
  assert.match(await page.innerText("#coachCounts"), /复盘 2 .*已验 app/);
  assert.match(await page.innerText("#coachSession"), /未找到历史对话/);
  await width();
  await snap("desktop");
  console.log(
    "已安装 agent_tool 和 SDK 读取新版应用，H8、只读 review、公示的访问记录均一致",
  );
  await page.reload();
  await page.click("#showCoach");
  await visible("#askCoach:enabled");
  assert.match(await page.textContent("#coachSession"), /复用已有对话/);
  assert.equal(await prompts().count(), 0);
  await page.selectOption("#coachTopic", "suggest");
  await page.click("#askCoach");
  assert.match(
    await prompts().first().getAttribute("data-text"),
    /推荐一个空位/,
  );
  await page.click("#endGame");
  await page.click("#confirmCommand");
  await page.waitForFunction(() =>
    document.querySelector("#coachTopic").value === "summary"
  );
  await assert.rejects(sdk.invoke(address, "review", params), {
    code: "stale_revision",
  });
  const done = await sdk.readProperty(address, "position");
  assert.equal(done.winner, "ended");
  await page.click("#askCoach");
  assert.match(await prompts().nth(1).getAttribute("data-text"), /总结本局/);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.selectOption("#coachTopic", "review");
  await page.click("#coachRead");
  await width();
  await snap("mobile");
  await page.click("#diagnostic");
  const download = page.waitForEvent("download");
  await page.click("#export");
  const exported = await (await download).path();
  const diagnostic = await (await import("node:fs/promises")).readFile(
    exported,
    "utf8",
  );
  assert.ok(
    JSON.parse(diagnostic).events.some((e) =>
      e.kind === "coach" && e.event === "review"
    ),
  );
  for (
    const field of [
      coach,
      owner,
      id,
      base,
      "trial-session",
      "jarvis.zone.invalid",
      "alice",
      question,
    ]
  ) {
    assert.ok(!diagnostic.includes(field));
  }
  await page.click("#telemetry .close");
  await page.click("#revokeCoach");
  await visible("#grantCoach:enabled");
  await assert.rejects(sdk.card(address), { status: 403 });
  await page.goto(base);
  await page.click("#recent summary");
  await page.click("#recent nav a");
  await page.click("#showCoach");
  await visible("#grantCoach:enabled");
  await width();
  assert.equal(await page.inputValue("#coachTopic"), "summary");
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const opponent of ["ai", "xllm", "agent"]) {
    const result = await page.request.post(base + "/api/rooms", {
      headers: { "x-gomoku": "1" },
      data: { opponent, agentId: "jarvis.zone.invalid" },
    });
    assert.equal(result.status(), 201);
    await page.goto(base + "/room/" + (await result.json()).state.id);
    await visible("#endGame:enabled");
    if (opponent === "agent") {
      assert.ok(!await page.isVisible("#showCoach"));
      await visible("#chatPane");
      await page.click("#endGame");
      await page.click("#confirmCommand");
    } else {
      await page.click("#showAI");
      await visible("#analysis");
    }
    await page.click("#showCoach");
    await visible("#grantCoach:enabled");
    assert.ok(
      !await page.isVisible("#analysis") && !await page.isVisible("#chatPane"),
    );
    await page.click("#grantCoach");
    await visible("#askCoach:enabled");
    if (opponent === "agent") {
      assert.match(await page.textContent("#coachSession"), /复用本局棋手对话/);
    }
    await width();
    await page.click(opponent === "agent" ? "#showChat" : "#showAI");
    await visible(opponent === "agent" ? "#chatPane" : "#analysis");
    assert.ok(!await page.isVisible("#coachPane"));
  }
  console.log(
    "系统 AI、xLLM 与已结束 Agent 棋局的面板切换、复用对战会话提示通过",
  );
  assert.deepEqual(await (await fetch(base + "/test-status")).json(), {
    stored: 0,
    failed: false,
  });
  assert.deepEqual(errors, []);
  console.log(
    "桌面与手机 · 四种提问、刷新不重发、结束后复盘、撤销、近期棋局与日志脱敏通过",
  );
} finally {
  await browser?.close();
  fixture.kill("SIGTERM");
  rmSync(home, { recursive: true, force: true });
}
