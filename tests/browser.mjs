import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { compare, compareAI } from "../scripts/compare-logs.mjs";
const root = process.env.BUCKYOS_ROOT || "/opt/buckyos";
const { chromium } = await import(
  root +
    "/tools/store/ext-core/playwright/node_modules/playwright-core/index.mjs"
);
const server = spawn(process.env.BUCKYOS_TOOL_ROOT + "/runtime/deno", [
  "run",
  "--allow-read=app",
  "--allow-env",
  "--allow-net=127.0.0.1",
  "tests/serve.ts",
], { stdio: ["ignore", "pipe", "inherit"] });
const errors = [];
const version = JSON.parse(readFileSync("dapp_meta/app.json", "utf8")).version;
let browser;
async function checkBanner(page) {
  const label = page.locator("header #appVersion");
  await label.waitFor();
  assert.equal(await label.innerText(), "v" + version);
  assert.ok(await page.locator("header").evaluate((header) => {
    const brand = header.querySelector(".brand").getBoundingClientRect();
    const tools = header.querySelector(".tools").getBoundingClientRect();
    const box = header.getBoundingClientRect();
    return brand.right <= tools.left && tools.right <= innerWidth &&
      brand.top >= box.top && brand.bottom <= box.bottom;
  }), "版本号或标题与右侧按钮重叠或溢出");
}
async function markBoard(page) {
  await page.evaluate(() =>
    globalThis.testBoard = document.getElementById("cells")
  );
}
async function sameBoard(page) {
  assert.equal(
    await page.evaluate(() =>
      globalThis.testBoard === document.getElementById("cells")
    ),
    true,
  );
}
async function switchMode(page, mode) {
  await page.click("#diagnostic");
  await page.click("[data-mode=" + mode + "]");
  await page.click("#telemetry .close");
}
async function exportLog(page) {
  const pending = page.waitForEvent("download");
  await page.click("#export");
  const file = await pending;
  const body = readFileSync(await file.path(), "utf8");
  await file.delete();
  return JSON.parse(body);
}
try {
  const [port] = await Promise.race([
    once(server.stdout, "data"),
    once(server, "exit").then(() => {
      throw Error("server failed");
    }),
  ]);
  const [base, installed] = String(port).trim().split(" ").map((p) =>
    "http://127.0.0.1:" + p
  );
  browser = await chromium.launch({
    headless: true,
    executablePath: root + "/tools/bin/chromium",
  });
  mkdirSync("test-results", { recursive: true });
  for (const mode of ["ws", "http", "kernel"]) {
    const pages = await Promise.all(
      [{ width: 1440, height: 900 }, { width: 390, height: 844 }].map(
        async (viewport) => {
          const page = await browser.newPage({
            viewport,
            locale: "zh-CN",
            timezoneId: "Asia/Shanghai",
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(7000);
          page.on("pageerror", (e) => errors.push(e.message));
          page.on("console", (m) => {
            if (m.type() === "error") errors.push(m.text());
          });
          await page.addInitScript(
            (t) => localStorage.setItem("transport", t),
            mode,
          );
          return page;
        },
      ),
    );
    const [host, guest] = pages;
    await host.goto(base);
    await host.locator("#action:enabled").waitFor();
    if (mode === "ws") {
      await checkBanner(host);
      await host.screenshot({ path: "test-results/home.png" });
      await host.click("#rules");
      await host.locator("#help[open] .close").click();
      await host.click("#sound");
    }
    await host.click("#action");
    await host.locator("#invite:visible").waitFor();
    const link = await host.inputValue("#invite");
    assert.equal(new URL(link).origin, base);
    if (mode === "ws") {
      await host.getByRole("link", { name: "我的对局" }).click();
      await host.getByRole("button", { name: "新建对局" }).click();
      await host.getByRole("button", { name: "创建邀请" }).waitFor();
      await host.getByRole("link", { name: "我的对局" }).click();
      await host.getByRole("link", { name: /查看邀请/ }).click();
      await host.locator("#invite:visible").waitFor();
      assert.equal(await host.inputValue("#invite"), link);
    }
    await host.locator("#status.live").waitFor({ state: "attached" });
    await guest.goto(link);
    await guest.getByRole("button", { name: "接受邀请" }).click();
    await guest.locator("#status.live").waitFor({ state: "attached" });
    await host.locator("#cells button:enabled").first().waitFor();
    const positions = [112, 96, 113, 114, 97, 127, 82, 98, 67, 68, 52];
    for (const [i, p] of positions.entries()) {
      const current = pages[i % 2], other = pages[1 - i % 2];
      if (i === 1 || i === 2) {
        const room = current.url();
        await current.locator(".brand").click();
        await current.getByRole("heading", { name: "轮到你了" }).click();
        assert.equal(current.url(), room);
        if (i === 1) {
          await markBoard(current);
          await current.getByRole("link", { name: "我的对局" }).click();
        } else await current.goto(base);
        const resume = current.getByRole("link", { name: /继续对局/ });
        await resume.waitFor();
        if (i === 1) {
          await sameBoard(current);
          assert.equal(
            await current.locator("#cells .black, #cells .white").count(),
            0,
          );
          assert.equal(await current.locator("#events button").count(), 0);
        }
        assert.match(
          await resume.innerText(),
          i === 1 ? /执白 · 轮到你了/ : /执黑 · 轮到你了/,
        );
        assert.equal(await resume.getAttribute("href"), new URL(room).pathname);
        if (mode === "ws" && i === 1) {
          await current.screenshot({
            path: "test-results/resume-mobile.png",
            fullPage: true,
          });
          await current.reload();
        }
        await markBoard(current);
        await resume.click();
        await current.locator("#status.live").waitFor({ state: "attached" });
        assert.equal(current.url(), room);
        await sameBoard(current);
        assert.equal(
          await current.locator("#cells .black,#cells .white").count(),
          i,
        );
        assert.equal(
          await current.getByRole("link", { name: "我的对局" }).count(),
          1,
        );
      }
      if (mode === "ws" && i === 4) {
        await current.reload();
        await current.locator("#status.live").waitFor({ state: "attached" });
        assert.equal(
          await current.locator("#cells .black,#cells .white").count(),
          4,
        );
      }
      await current.locator("#cells button").nth(p).click();
      await other.locator(
        `#cells button:nth-child(${p + 1}).${i % 2 ? "white" : "black"}`,
      ).waitFor();
      if (i === 7 && mode === "ws") {
        await host.mouse.move(0, 0);
        await host.screenshot({ path: "test-results/game.png" });
        await guest.screenshot({
          path: "test-results/phone.png",
          fullPage: true,
        });
      }
    }
    for (const [i, page] of pages.entries()) {
      await page.locator("#cells .win").first().waitFor({ state: "attached" });
      assert.equal(await page.locator("#cells .win").count(), 5);
      assert.equal(
        await page.innerText("#title"),
        i === 0 ? "你赢了" : "好友获胜",
      );
      const trace = await page.locator("#events").textContent();
      assert.ok(
        trace.includes(
          {
            ws: "WebSocket 已连接",
            http: "HTTP 长轮询",
            kernel: "kevent + kmsg · 已确认",
          }[mode],
        ),
        trace,
      );
      assert.ok(!trace.includes("回退"), trace);
      assert.equal(
        await page.evaluate(() =>
          document.documentElement.scrollWidth > innerWidth
        ),
        false,
      );
    }
    const logs = [];
    let times;
    for (const [index, page] of pages.entries()) {
      assert.equal(await page.locator("#clocks .current").count(), 0);
      await page.click("#history");
      const rows = await page.locator("#moveTimes tr").allInnerTexts();
      assert.equal(rows.length, 11);
      if (times) assert.deepEqual(rows, times);
      times = rows;
      await page.click("#timeHistory .close");
      await page.click("#diagnostic");
      const dialog = page.locator("#telemetry[open]");
      assert.equal(
        await dialog.locator("#events button").count(),
        positions.length,
      );
      assert.match(await page.innerText("#turnTrace"), /v12 · 黑方落子/);
      assert.ok(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth));
      if (mode === "kernel") {
        await page.screenshot({
          path: index
            ? "test-results/diagnostic-mobile.png"
            : "test-results/diagnostic.png",
        });
      }
      await dialog.locator("#events button").nth(1).click();
      assert.match(await page.innerText("#turnTrace"), /v11 · 白方落子/);
      const data = await exportLog(page);
      const serialized = JSON.stringify(data);
      assert.equal(data.schemaVersion, 2);
      assert.equal(data.appVersion, version);
      assert.equal(data.seat, index ? "white" : "black");
      assert.equal(data.mode, mode);
      assert.equal(data.revision, 12);
      assert.equal(data.events.length, data.records.length);
      const loads = data.events.filter((r) => r.kind === "page").length;
      if (index === 1 && mode !== "ws") assert.equal(loads, 1);
      else assert.ok(loads >= 2, JSON.stringify({ mode, index, loads }));
      assert.ok(!serialized.includes(new URL(link).pathname.split("/").at(-1)));
      assert.ok(!serialized.includes(new URL(link).hash.slice(8)));
      assert.ok(
        !serialized.includes(
          await page.evaluate(() => sessionStorage.getItem("gomoku.player")),
        ),
      );
      assert.doesNotMatch(
        serialized,
        /did:|#invite=|\/room\/|bearer |session_token/i,
      );
      const moves = data.events.filter((r) => r.trace).reverse();
      assert.equal(moves.length, positions.length);
      logs.push({ ...data, moves });
      await dialog.locator(".close").click();
    }
    assert.equal(logs[0].game, logs[1].game);
    const paired = compare(...logs);
    assert.equal(paired.matched, positions.length);
    assert.equal(paired.unmatched, 0);
    assert.equal(paired.rows.length, 2);
    assert.throws(() => compare(logs[0], logs[0]), /同一局/);
    assert.throws(
      () => compare(logs[0], { ...logs[1], game: "different" }),
      /同一局/,
    );
    const partial = compare(logs[0], {
      ...logs[1],
      events: logs[1].events.filter((e) => e.revision !== 2),
    });
    assert.equal(partial.unmatched, 1);
    for (const i of positions.keys()) {
      const mine = logs[i % 2].moves[i];
      const other = logs[1 - i % 2].moves[i];
      assert.equal(mine.revision, i + 2);
      assert.equal(mine.trace.revision, mine.revision);
      assert.equal(mine.trace.transport, mode === "ws" ? "ws" : "http");
      assert.deepEqual(other.trace, mine.trace);
      assert.ok(
        mine.ackMs >= 0 && Number.isFinite(Date.parse(mine.submittedAt)),
      );
      assert.equal(other.ackMs, undefined);
      assert.equal(
        other.source,
        { ws: "ws", http: "http", kernel: "kevent+kmsg" }[mode],
      );
      assert.ok(other.notifyMs >= 0);
    }
    await switchMode(host, mode === "http" ? "ws" : "http");
    await host.click("#diagnostic");
    assert.equal((await exportLog(host)).events[0].kind, "preference");
    host.once("dialog", (d) => d.accept());
    await host.click("#clearLog");
    assert.equal((await exportLog(host)).events.length, 0);
    await host.reload();
    await host.getByText("你赢了", { exact: true }).waitFor();
    assert.equal(await host.locator("#events button").count(), 0);
    await guest.goto(base);
    await guest.getByRole("button", { name: "创建邀请" }).waitFor();
    assert.equal(
      await guest.getByRole("link", { name: /继续对局/ }).count(),
      0,
    );
    console.log(mode, "✓ 标题防误触、双方回局、11 手、终局从列表移除");
    for (const page of pages) await page.close();
  }

  const black = await browser.newPage({
    viewport: { width: 1280, height: 840 },
  });
  const white = await browser.newPage({
    viewport: { width: 360, height: 800 },
  });
  for (const page of [black, white]) {
    page.setDefaultTimeout(7000);
    page.on("pageerror", (e) => errors.push(e.message));
  }
  await black.goto(base);
  await markBoard(black);
  await black.click("#diagnostic");
  assert.equal(await black.inputValue("#undoLimit"), "2");
  await black.selectOption("#undoLimit", "1");
  await black.click("#telemetry .close");
  await black.click("#action");
  await black.locator("#invite:visible").waitFor();
  await black.click("#back");
  await black.click("#games button");
  await black.keyboard.press("Escape");
  await black.getByRole("link", { name: /查看邀请/ }).click();
  await black.click("#endGame:enabled");
  await black.click("#confirmCommand");
  await black.getByText("对局已结束", { exact: true }).waitFor();
  const previous = black.url();
  await black.click("#action");
  await black.getByRole("button", { name: "创建邀请" }).waitFor();
  await sameBoard(black);
  assert.equal(new URL(black.url()).pathname, "/");
  assert.equal(await black.inputValue("#invite"), "");
  assert.equal(await black.isVisible("#clocks"), false);
  await black.getByRole("button", { name: "创建邀请" }).click();
  await black.waitForURL((url) => url.pathname.startsWith("/room/"));
  assert.notEqual(black.url(), previous);
  await black.locator("#invite:visible").waitFor();
  await white.goto(await black.inputValue("#invite"));
  await white.click("#action");
  await white.locator("#endGame:enabled").waitFor();
  await white.click("#diagnostic");
  assert.equal(await white.inputValue("#undoLimit"), "1");
  assert.ok(await white.isDisabled("#undoLimit"));
  await white.click("#telemetry .close");
  await black.locator("#cells button:enabled").first().waitFor();
  assert.ok(await black.isDisabled("#undo"));
  await black.click("#back");
  await black.locator("#games a").waitFor();
  await black.locator("aside").screenshot({
    path: "test-results/end-list.png",
  });
  await black.getByRole("link", { name: /继续对局/ }).click();
  await switchMode(white, "http");
  await black.locator("#cells button").nth(112).click();
  await black.click("#undo:enabled");
  await white.locator("#cells button").nth(111).click();
  await black.locator("#cells .white").waitFor();
  await black.click("#confirmCommand");
  await black.getByText(/棋局状态已变化/).waitFor();
  await black.click("#undo");
  assert.match(await black.innerText("#confirmHint"), /对方的回应/);
  await black.click("#confirmCommand");
  await white.locator("#cells .black").waitFor({ state: "detached" });
  await black.reload();
  await black.locator("#cells button:enabled").first().waitFor();
  assert.match(await black.innerText("#undo"), /0 次/);
  assert.ok(await black.isDisabled("#undo"));
  await black.locator("#cells button").nth(112).click();
  await white.locator("#cells button").nth(111).click();
  await white.locator("#undo:enabled").waitFor();
  await white.locator("aside").screenshot({
    path: "test-results/undo-mobile.png",
  });
  await white.click("#undo");
  await white.click("#confirmCommand");
  await black.locator("#cells .white").waitFor({ state: "detached" });
  await white.click("#back");
  await white.click("#games button");
  await white.click("#confirmCommand");
  await black.getByText("对局已结束", { exact: true }).waitFor();
  await white.getByRole("button", { name: "创建邀请" }).waitFor();
  await white.reload();
  await white.getByRole("button", { name: "创建邀请" }).waitFor();
  await black.close();
  await white.close();
  console.log("撤销邀请、列表结束、双方悔棋、过期确认、额度刷新 ✓");

  const fallback = await browser.newPage({
    viewport: { width: 1280, height: 720 },
  });
  fallback.setDefaultTimeout(7000);
  fallback.on("pageerror", (e) => errors.push(e.message));
  await fallback.route(
    "**/ticket",
    (route) =>
      route.fulfill({ status: 503, json: { error: "模拟长连接不可用" } }),
  );
  await fallback.goto(base);
  await fallback.click("#action");
  await fallback.locator("[data-mode=http][aria-pressed=true]").waitFor({
    state: "attached",
  });
  await fallback.locator("#status.live").waitFor({ state: "attached" });
  assert.ok(
    (await fallback.locator("#events").textContent()).includes("回退至 HTTP"),
  );
  await fallback.unroute("**/ticket");
  await switchMode(fallback, "ws");
  await fallback.waitForFunction(() =>
    document.getElementById("status").textContent === "WebSocket 已连接"
  );
  const second = await browser.newPage();
  await second.goto(await fallback.inputValue("#invite"));
  await second.click("#action");
  await fallback.locator("#cells button:enabled").first().waitFor();
  await switchMode(fallback, "kernel");
  await fallback.locator("#status.live").waitFor({ state: "attached" });
  await fallback.locator("#cells button").nth(110).click();
  await second.locator("#cells button:enabled").first().waitFor();
  await second.click("#action");
  await second.locator("button[value=resign]").click();
  await fallback.getByText("你赢了", { exact: true }).waitFor();
  assert.equal(await fallback.locator("#cells .black").count(), 1);
  await fallback.click("#diagnostic");
  const mixed = (await exportLog(fallback)).events;
  assert.ok(
    mixed.some((r) =>
      r.kind === "fallback" && r.from === "ws" && r.mode === "http"
    ),
  );
  assert.ok(mixed.some((r) => r.kind === "switch" && r.mode === "kernel"));
  assert.ok(
    mixed.some((r) =>
      r.trace?.action === "resign" && r.trace.transport === "ws" &&
      r.mode === "kernel" && r.source === "kevent+kmsg"
    ),
  );
  await fallback.goto(base);
  await fallback.click("#computer");
  assert.match(await fallback.innerText("#aiInfo"), /不调用系统模型/);
  await fallback.click("#action");
  await fallback.locator("#cells button").nth(112).click();
  await fallback.locator("#cells .white").waitFor();
  assert.match(await fallback.innerText("#aiInfo"), /本地选点/);
  await fallback.click("#undo");
  await fallback.click("#confirmCommand");
  await fallback.locator("#cells .white").waitFor({ state: "detached" });
  assert.equal(await fallback.locator("#cells .black").count(), 0);
  await fallback.click("#showAI");
  for (const [i, p] of [112, 0, 224, 14].entries()) {
    await fallback.locator("#cells button").nth(p).click();
    await fallback.locator("#cells .white").nth(i).waitFor();
  }
  await fallback.getByText("制造双胜点 · 未调用模型").waitFor();
  assert.equal(await fallback.locator("#choices .chosen").count(), 1);
  assert.equal(await fallback.isVisible("#modelUsage"), false);
  await fallback.close();
  await second.close();
  console.log("回退、通道切换、跨通道认输 ✓");
  const ai = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
    locale: "zh-CN",
  });
  ai.setDefaultTimeout(7000);
  ai.on("pageerror", (e) => errors.push(e.message));
  await ai.context().addCookies([{
    name: "buckyos_session_token",
    url: installed,
    value: "test." +
      Buffer.from(
        JSON.stringify({
          principal_kind: "user",
          sub: "alice",
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      ).toString("base64url") + ".test",
  }]);
  await ai.goto(installed);
  await ai.locator("#did").waitFor();
  for (const width of [320, 360, 390, 540, 541, 660, 661, 940, 941, 1440]) {
    await ai.setViewportSize({ width, height: 900 });
    await checkBanner(ai);
  }
  console.log("五子棋版本与打包清单一致，手机至桌面 10 种宽度的标题和工具栏正常 ✓");
  await ai.click("#computer");
  assert.equal(await ai.isVisible("#target"), false);
  assert.match(await ai.innerText("#aiInfo"), /额度/);
  await ai.screenshot({ path: "test-results/ai-start.png" });
  await ai.click("#friend");
  await ai.locator("#did").waitFor();
  await ai.click("#computer");
  await ai.click("#action");
  await ai.locator("#status.live").waitFor({ state: "attached" });
  assert.equal(await ai.innerText("#white b"), "系统 AI");
  assert.equal(await ai.isVisible("#analysis"), false);
  assert.equal(await ai.isVisible("#channels"), false);
  await ai.click("#diagnostic");
  assert.equal(await ai.isChecked("#autoTactics"), true);
  assert.deepEqual(await ai.locator("#aiWait option").allTextContents(), [
    "15 秒",
    "30 秒",
    "45 秒",
    "1 分钟",
    "2 分钟",
    "不设限制",
  ]);
  await ai.selectOption("#aiWait", "45000");
  assert.equal(
    await ai.getAttribute("[data-route=system]", "aria-pressed"),
    "true",
  );
  await ai.click("[data-route=manual]");
  await ai.waitForFunction(() =>
    document.querySelector("#aiModel").options.length === 3
  );
  assert.equal(await ai.inputValue("#aiModel"), "");
  assert.equal(await ai.isDisabled("#aiEffort"), true);
  await ai.selectOption("#aiModel", { label: "local/stone-7b · ollama" });
  assert.equal(await ai.isDisabled("#aiEffort"), true);
  await ai.selectOption("#aiModel", { label: "test-model · openai" });
  assert.deepEqual(await ai.locator("#aiEffort option").allTextContents(), [
    "低",
    "中",
  ]);
  assert.equal(await ai.locator("#aiEffort option:checked").innerText(), "中");
  await ai.route(
    "**/api/rooms/models",
    (route) => route.fulfill({ status: 503, json: { error: "no models" } }),
    { times: 1 },
  );
  await ai.click("#refreshModels");
  await ai.locator("#modelHint").getByText(/无法读取/).waitFor();
  assert.equal(await ai.inputValue("#aiModel"), "missing");
  await ai.click("#refreshModels");
  await ai.locator("#modelHint").getByText(/可切换/).waitFor();
  assert.equal(await ai.locator("#aiEffort option:checked").innerText(), "中");
  await ai.click("[data-route=system]");
  await ai.click("#compareModels");
  await ai.getByText(/暂无模型调用记录/).waitFor();
  await ai.click("#modelReport .close");
  await ai.click("#telemetry .close");
  await ai.click("#showAI");
  await ai.locator("#analysisStatus").getByText(/落下第一枚/).waitFor();
  await ai.waitForFunction(() =>
    document.querySelector("#blackClock strong").textContent !== "00:00.0"
  );
  for (const [i, mode] of ["ws", "http", "kernel"].entries()) {
    if (i) {
      await switchMode(ai, mode);
      await ai.locator("#status.live").waitFor({ state: "attached" });
    }
    await ai.locator("#cells button").nth([112, 0, 224][i]).click();
    await ai.getByRole("heading", { name: "AI 思考中" }).waitFor();
    assert.equal(await ai.locator("#cells button:enabled").count(), 0);
    if (!i) {
      await ai.locator("#steps .waiting").waitFor();
      assert.match(await ai.innerText("#aiInfo"), /45 秒/);
    } else {
      assert.match(await ai.innerText("#aiInfo"), /本手不设等待上限/);
    }
    await ai.locator("#cells .white").nth(i).waitFor();
    await ai.getByRole("heading", { name: "轮到你了" }).waitFor();
    if (i === 0) {
      await ai.locator("#choices .chosen").waitFor();
      assert.match(await ai.innerText("#steps"), /reasoning-medium/);
      assert.equal(await ai.innerText("#analysisIntent"), "布局");
      assert.match(await ai.innerText("#usageNote"), /4 个推理/);
      assert.doesNotMatch(await ai.innerText("#analysis"), /private/);
      await ai.screenshot({
        path: "test-results/ai-detail.png",
        fullPage: true,
      });
      await ai.click("#hideAI");
      await ai.click("#diagnostic");
      await ai.selectOption("#aiWait", "0");
      await ai.click("[data-route=manual]");
      await ai.selectOption("#aiModel", { label: "test-model · openai" });
      await ai.selectOption("#aiEffort", { label: "低" });
      await ai.screenshot({ path: "test-results/model-settings.png" });
      await ai.click("#telemetry .close");
      await ai.click("#back");
      await ai.getByRole("link", { name: /系统 AI.*继续对局/ }).click();
      await ai.locator("#status.live").waitFor({ state: "attached" });
      await ai.setViewportSize({ width: 390, height: 844 });
    }
    assert.match(
      await ai.innerText("#aiInfo"),
      i === 1 ? /额度已用尽，本地接管/ : /AICC 选点/,
    );
  }
  await ai.screenshot({ path: "test-results/ai-mobile.png", fullPage: true });
  await ai.click("#history");
  assert.equal(await ai.locator("#moveTimes tr").count(), 6);
  await ai.screenshot({ path: "test-results/clocks-mobile.png" });
  await ai.click("#timeHistory .close");
  await ai.click("#showAI");
  await ai.locator("#choices .chosen").waitFor();
  await ai.click("#prevAI");
  assert.match(await ai.innerText("#steps"), /接管/);
  await ai.click("#nextAI");
  assert.match(await ai.innerText("#latestAI"), /第 6 手/);
  assert.match(await ai.innerText("#steps"), /指定模型.*reasoning-low/);
  await ai.screenshot({
    path: "test-results/ai-detail-mobile.png",
    fullPage: true,
  });
  assert.ok(
    await ai.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );
  await ai.click("#hideAI");
  await ai.click("#diagnostic");
  await ai.locator("#telemetry").evaluate((d) => d.scrollTop = 0);
  assert.equal(await ai.inputValue("#aiWait"), "0");
  assert.equal(await ai.locator("#aiEffort option:checked").innerText(), "低");
  await ai.screenshot({ path: "test-results/settings-mobile.png" });
  await ai.click("#compareModels");
  await ai.locator("#modelRows article").nth(2).waitFor();
  assert.match(await ai.innerText("#statsStatus"), /1 局 · 3 次模型调用/);
  assert.match(await ai.innerText("#modelRows"), /未确认实际模型/);
  assert.match(
    await ai.innerText("#modelRows .unconfirmed"),
    /额度已用尽 1 次/,
  );
  assert.doesNotMatch(await ai.innerText("#modelRows"), /private/);
  await ai.click("#allGames");
  await ai.locator("#modelRows article").nth(2).waitFor();
  assert.ok(
    await ai.locator("#modelReport").evaluate((d) =>
      d.scrollWidth <= d.clientWidth
    ),
  );
  await ai.screenshot({ path: "test-results/model-comparison-mobile.png" });
  await ai.click("#modelReport .close");
  const log = await exportLog(ai);
  const decisions = log.events.filter((e) => e.trace?.ai).reverse();
  const report = compareAI({ ...log, events: [...log.events, decisions[0]] });
  assert.equal(report.decisions, 3);
  assert.equal(report.calls, 3);
  assert.equal(report.selected, 2);
  assert.equal(report.reported, 2);
  assert.equal(report.tokens, 256);
  assert.equal(report.rows.length, 3);
  assert.equal(decisions[0].trace.ai.requested, undefined);
  assert.equal(decisions[1].trace.ai.requested, "test-model:reasoning-low");
  assert.equal(decisions[2].trace.ai.model, "test-model:reasoning-low");
  writeFileSync("test-results/ai-simulated.json", JSON.stringify(log, null, 2));
  assert.deepEqual(decisions.map((e) => e.source), [
    "ws",
    "http",
    "kevent+kmsg",
  ]);
  assert.deepEqual(decisions.map((e) => e.trace.ai.source), [
    "aicc",
    "fallback",
    "aicc",
  ]);
  assert.match(
    await ai.innerText("#aiSummary"),
    /2 \/ 3 次.*接管 1 手.*256 Token/,
  );
  assert.match(await ai.innerText("#timingNote"), /test-model.*输入 120/);
  assert.doesNotMatch(
    JSON.stringify(log),
    /private|alice|session_token|choices|moves|did:/,
  );
  assert.ok(
    await ai.locator("#telemetry").evaluate((d) =>
      d.scrollWidth <= d.clientWidth
    ),
  );
  await ai.screenshot({ path: "test-results/ai-diagnostics.png" });
  await ai.selectOption("#aiModel", { label: "local/stone-7b · ollama" });
  await ai.selectOption("#aiWait", "15000");
  await ai.click("#telemetry .close");
  await ai.setViewportSize({ width: 1366, height: 820 });
  await ai.click("#showAI");
  await ai.locator("#cells button").nth(125).click();
  await ai.locator("#steps .waiting").waitFor();
  await ai.screenshot({ path: "test-results/ai-wait.png", fullPage: true });
  await ai.getByText(/迟到回复 · 未采用/).waitFor({ timeout: 24000 });
  assert.match(await ai.innerText("#aiInfo"), /调用超时/);
  assert.equal(await ai.locator("#cells .white").count(), 4);
  assert.equal(
    await ai.innerText("#analysisPoint"),
    await ai.innerText("#choices .chosen"),
  );
  await ai.screenshot({ path: "test-results/ai-late.png", fullPage: true });
  await ai.click("#hideAI");
  await ai.click("#diagnostic");
  const lateLog = await exportLog(ai);
  const late = lateLog.events.find((e) => e.trace?.ai?.late).trace.ai;
  assert.equal(late.reason, "timeout");
  assert.equal(late.late.reasoningTokens, 4);
  assert.ok(late.late.callMs > 15000);
  assert.doesNotMatch(
    JSON.stringify(lateLog),
    /private|alice|session_token|choices|moves|point|did:/,
  );
  assert.equal(compareAI(lateLog).tokens, 384);
  assert.equal(compareAI(lateLog).selected, 2);
  assert.equal(late.requested, "local/stone-7b");
  assert.equal(late.late.model, late.requested);
  await ai.click("#compareModels");
  await ai.locator("#modelRows article").nth(3).waitFor();
  const delayed = ai.locator("#modelRows article").filter({
    hasText: "local/stone-7b",
  });
  assert.match(await delayed.innerText(), /超时 1 次 · 迟到 1 次/);
  await delayed.locator("summary").click();
  await ai.locator("#modelReport").evaluate((d) => d.scrollTop = 0);
  await ai.screenshot({ path: "test-results/model-comparison.png" });
  await ai.click("#modelReport .close");
  await ai.click("#telemetry .close");
  await ai.click("#action");
  await ai.locator("button[value=resign]").click();
  await ai.getByRole("heading", { name: "AI 获胜" }).waitFor();
  assert.equal(
    await ai.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
  );
  const oldUrl = ai.url();
  await markBoard(ai);
  await ai.click("#showAI");
  await ai.locator("#analysis:visible").waitFor();
  await ai.click("#action");
  await ai.waitForURL((url) =>
    url.href !== oldUrl && url.pathname.startsWith("/room/")
  );
  await ai.locator("#cells button:enabled").first().waitFor();
  await sameBoard(ai);
  assert.equal(await ai.innerText("#white b"), "系统 AI");
  assert.equal(await ai.isVisible("#analysis"), false);
  assert.equal(
    await ai.locator("#cells .white,#cells .black,#cells .win").count(),
    0,
  );
  assert.equal(await ai.isDisabled("#undo"), true);
  assert.equal(await ai.locator("#events button").count(), 0);
  await ai.click("#history");
  await ai.locator("#noMoves:visible").waitFor();
  await ai.click("#timeHistory .close");
  await ai.click("#diagnostic");
  const restarted = await exportLog(ai);
  assert.notEqual(restarted.game, lateLog.game);
  assert.equal(restarted.revision, 1);
  assert.equal(restarted.mode, lateLog.mode);
  assert.equal(restarted.agent, undefined);
  assert.equal(restarted.events.some((e) => e.trace), false);
  await ai.click("#telemetry .close");
  await ai.click("#back");
  await ai.getByRole("link", { name: /系统 AI.*继续对局/ }).click();
  await ai.locator("#cells button:enabled").first().waitFor();
  await sameBoard(ai);
  await ai.click("#diagnostic");
  await ai.click("[data-mode=ws]");
  await ai.click("[data-route=group]");
  await ai.getByText(/选择 AI 中心已有的策略组/).waitFor();
  const selectedRoute = ai.locator("#aiGroup option:checked");
  assert.equal(await ai.isVisible("#aiEffort"), false);
  await ai.selectOption("#aiGroup", { index: 2 });
  assert.match(await ai.innerText("#modelHint"), /沿用应用或个人/);
  await ai.selectOption("#aiGroup", { index: 1 });
  const groupLabel = await selectedRoute.innerText();
  assert.match(groupLabel, /快速对战 · #[0-9a-f]{8}/);
  assert.match(await ai.innerText("#modelHint"), /test-model · 低/);
  await ai.screenshot({ path: "test-results/strategy-settings.png" });
  await ai.click("#telemetry .close");
  await ai.reload();
  await ai.locator("#status.live").waitFor({ state: "attached" });
  await ai.setViewportSize({ width: 390, height: 844 });
  await ai.click("#diagnostic");
  await ai.locator("#modelHint").getByText(/test-model · 低/).waitFor();
  assert.equal(await selectedRoute.innerText(), groupLabel);
  await ai.screenshot({ path: "test-results/strategy-settings-mobile.png" });
  assert.ok(
    await ai.locator("#telemetry").evaluate((d) =>
      d.scrollWidth <= d.clientWidth
    ),
  );
  await ai.route(
    "**/api/rooms/groups",
    (r) => r.fulfill({ json: { groups: [] } }),
    { times: 1 },
  );
  await ai.click("#refreshModels");
  await ai.locator("#modelHint").getByText(/暂无可选策略组/).waitFor();
  await ai.click("#telemetry .close");
  await ai.locator("#cells button").nth(112).click();
  await ai.locator("#message").getByText(/请在设置中确认/).waitFor();
  assert.equal(await ai.locator("#cells .black").count(), 0);
  await ai.click("#diagnostic");
  await ai.locator("#modelHint").getByText(/test-model · 低/).waitFor();
  await ai.click("#telemetry .close");
  await ai.click("#showAI");
  await ai.locator("#cells button").nth(112).click();
  await ai.locator("#steps .waiting").waitFor();
  assert.match(
    await ai.innerText("#steps"),
    /请求策略组.*预检.*reasoning-low/s,
  );
  await ai.locator("#choices .chosen").waitFor();
  assert.match(await ai.innerText("#steps"), /实际 · test-model:reasoning-low/);
  await ai.screenshot({
    path: "test-results/strategy-detail-mobile.png",
    fullPage: true,
  });
  await ai.click("#hideAI");
  await ai.click("#diagnostic");
  const routeLog = await exportLog(ai);
  const turn = routeLog.events.find((e) => e.trace?.ai)?.trace.ai;
  assert.equal(turn.groupTag, groupLabel.split("#")[1]);
  assert.equal(turn.planned, turn.model);
  assert.ok(Number.isFinite(turn.routeMs));
  const routeStats = compareAI(routeLog).rows[0];
  assert.equal(routeStats["指定模型"], "策略组 #" + turn.groupTag);
  assert.equal(routeStats["预检模型"], turn.planned);
  assert.notEqual(routeStats["预检中位数 / P95 (ms)"], "—");
  assert.equal(turn.requested, undefined);
  assert.doesNotMatch(
    JSON.stringify(routeLog),
    /快速对战|private|route_group|group_id/,
  );
  const firstRouteRoom = new URL(ai.url()).pathname;
  await ai.click("#telemetry .close");
  await ai.click("#back");
  await ai.getByRole("button", { name: "新建对局" }).click();
  await ai.click("#computer");
  await ai.click("#action");
  await ai.locator("#status.live").waitFor({ state: "attached" });
  await ai.click("#diagnostic");
  await ai.click("[data-route=system]");
  await ai.click("#telemetry .close");
  assert.equal(await ai.evaluate(() => localStorage.getItem("aiModel")), "");
  await ai.click("#back");
  await ai.locator('#games a[href="' + firstRouteRoom + '"]').click();
  await ai.locator("#status.live").waitFor({ state: "attached" });
  await ai.click("#diagnostic");
  await ai.locator("#modelHint").getByText(/test-model · 低/).waitFor();
  assert.equal(await selectedRoute.innerText(), groupLabel);
  await ai.click("#telemetry .close");
  await ai.click("#showAI");
  await ai.locator("#steps").getByText(/请求策略组 · 快速对战/).waitFor();
  assert.doesNotMatch(
    await ai.evaluate(() => JSON.stringify(localStorage)),
    /快速对战|private-route/,
  );
  console.log(
    "策略组可按手选择、恢复和清除，目录为空时保留棋盘，预检与实际路由和日志已核对 ✓",
  );
  await ai.click("#hideAI");
  await ai.click("#back");
  await ai.getByRole("button", { name: "新建对局" }).click();
  await ai.click("#computer");
  assert.equal(await ai.getAttribute("#directAI", "aria-pressed"), "true");
  await ai.click("#pineAI");
  await checkBanner(ai);
  assert.match(await ai.innerText("#aiInfo"), /最多请求模型两次/);
  assert.equal(await ai.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await ai.screenshot({ path: "test-results/pine-mobile.png" });
  await ai.click("#diagnostic");
  await ai.uncheck("#autoTactics");
  assert.match(await ai.innerText("#tacticsHint"), /已关闭/);
  await ai.locator("#tacticsHint").scrollIntoViewIfNeeded();
  assert.equal(await ai.locator("#telemetry").evaluate((d) => d.scrollWidth <= d.clientWidth), true);
  await ai.screenshot({ path: "test-results/tactics-mobile.png" });
  await ai.click("#telemetry .close");
  await ai.click("#action");
  await ai.locator("#status.live").waitFor({ state: "attached" });
  assert.equal(await ai.innerText("#white b"), "松间棋手");
  await ai.setViewportSize({ width: 1480, height: 900 });
  await ai.click("#showAI");
  await ai.locator("#cells button").nth(112).click();
  await ai.locator("#steps").getByText(/比较候选点/).waitFor();
  await ai.locator("#steps .waiting").waitFor();
  assert.match(await ai.innerText("#steps"), /战术接管已关闭/);
  await ai.locator("#steps").getByText(/校验落子/).waitFor();
  assert.match(await ai.innerText("#steps"), /试走 · 白 H7 → 黑 G8/);
  assert.match(await ai.innerText("#usageNumbers"), /233/);
  assert.match(await ai.innerText("#aiInfo"), /松间棋手 · 2 次请求/);
  await ai.screenshot({ path: "test-results/pine-turn.png" });
  await ai.click("#hideAI");
  await ai.click("#diagnostic");
  const pineLog = await exportLog(ai);
  assert.equal(pineLog.engine, "xllm");
  assert.doesNotMatch(JSON.stringify(pineLog), /private|encrypted|alice|tool_use/);
  const pineReport = compareAI(pineLog);
  assert.equal(pineReport.decisions, 1);
  assert.equal(pineReport.selected, 1);
  assert.equal(pineReport.calls, 2);
  assert.equal(pineReport.tools, 2);
  assert.equal(pineReport.tokens, 233);
  assert.ok(pineReport.rows.every((row) => row["战术接管"] === "关"));
  await ai.click("#compareModels");
  await ai.locator("#statsStatus").getByText(/2 次模型调用/).waitFor();
  assert.match(await ai.innerText("#modelRows"), /松间棋手/);
  assert.match(await ai.innerText("#modelRows"), /战术接管关闭/);
  await ai.click("#modelReport .close");
  await ai.click("#telemetry .close");
  await ai.reload();
  await ai.locator("#status.live").waitFor({ state: "attached" });
  assert.equal(await ai.innerText("#white b"), "松间棋手");
  await checkBanner(ai);
  await ai.click("#diagnostic");
  assert.equal(await ai.isChecked("#autoTactics"), false);
  await ai.check("#autoTactics");
  await ai.click("#telemetry .close");
  await ai.click("#showAI");
  await ai.locator("#steps").getByText(/试走/).waitFor();
  assert.match(await ai.innerText("#steps"), /战术接管已关闭/);
  await ai.click("#hideAI");
  await ai.click("#action");
  await ai.locator("button[value=resign]").click();
  await ai.getByRole("heading", { name: "AI 获胜" }).waitFor();
  const previousPine = ai.url();
  await ai.click("#action");
  await ai.waitForURL((url) => url.href !== previousPine);
  assert.equal(await ai.innerText("#white b"), "松间棋手");
  await ai.click("#back");
  await ai.getByRole("link", { name: /松间棋手.*继续对局/ }).first().waitFor();
  console.log("松间棋手切换、工具进度、请求统计、导出、恢复和再来一局 ✓");
  await ai.close();
  console.log("好友列表、回局和 AI 再来一局复用原棋盘，旧记录和计时不串局 ✓");
  console.log(
    "模拟 AICC 桌面与手机对战、三通道、找回、指定模型与等级、对比、额度回退、Token 统计与脱敏导出 ✓",
  );
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
}
