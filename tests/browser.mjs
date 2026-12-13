import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { compare } from "../scripts/compare-logs.mjs";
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
let browser;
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
  const base = "http://127.0.0.1:" + String(port).trim();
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
    await host.locator("#status.live").waitFor();
    await guest.goto(link);
    await guest.getByRole("button", { name: "接受邀请" }).click();
    await guest.locator("#status.live").waitFor();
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
          await current.getByRole("link", { name: "我的对局" }).click();
        } else await current.goto(base);
        const resume = current.getByRole("link", { name: /继续对局/ });
        await resume.waitFor();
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
        await resume.click();
        await current.locator("#status.live").waitFor();
        assert.equal(current.url(), room);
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
        await current.locator("#status.live").waitFor();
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
    for (const [index, page] of pages.entries()) {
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
      assert.equal(
        data.appVersion,
        JSON.parse(readFileSync("dapp_meta/app.json", "utf8")).version,
      );
      assert.equal(data.seat, index ? "white" : "black");
      assert.equal(data.mode, mode);
      assert.equal(data.revision, 12);
      assert.equal(data.events.length, data.records.length);
      assert.ok(data.events.filter((r) => r.kind === "page").length >= 2);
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
    await host.click("[data-mode=" + (mode === "http" ? "ws" : "http") + "]");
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
  await fallback.locator("[data-mode=http][aria-pressed=true]").waitFor();
  await fallback.locator("#status.live").waitFor();
  assert.ok(
    (await fallback.locator("#events").textContent()).includes("回退至 HTTP"),
  );
  await fallback.unroute("**/ticket");
  await fallback.click("[data-mode=ws]");
  await fallback.waitForFunction(() =>
    document.getElementById("status").textContent === "WebSocket 已连接"
  );
  const second = await browser.newPage();
  await second.goto(await fallback.inputValue("#invite"));
  await second.click("#action");
  await fallback.locator("#cells button:enabled").first().waitFor();
  await fallback.click("[data-mode=kernel]");
  await fallback.locator("#status.live").waitFor();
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
  await fallback.close();
  await second.close();
  console.log("回退、通道切换、跨通道认输 ✓");
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
}
