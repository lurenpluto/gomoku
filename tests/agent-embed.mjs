import assert from "node:assert/strict";
import { join } from "node:path";

const root = process.env.BUCKYOS_ROOT || "/opt/buckyos";
const tool = process.env.BUCKYOS_TOOL_ROOT || root + "/libexec/buckyos-tool";
const { chromium } = await import(
  root +
    "/tools/store/ext-core/playwright/node_modules/playwright-core/index.mjs"
);
const browser = await chromium.launch({
  headless: true,
  executablePath: root + "/tools/bin/chromium",
});
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(5000);
  const system = "https://zone.invalid";
  const game = "https://gomoku.zone.invalid";
  const visitor = "https://gomoku.friend.invalid";
  await page.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (![game, visitor, system].includes(origin)) return route.abort();
    if (pathname === "/" || pathname === "/embed/conversation") {
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><body>",
      });
    }
    if (!/^\/[a-zA-Z0-9_.-]+\.mjs$/.test(pathname)) return route.abort();
    return route.fulfill({
      path: join(tool, "dist", pathname),
      contentType: "text/javascript",
    });
  });
  const target = {
    kind: "agent",
    agentDid: "did:bns:jarvis.example",
    memoryMode: "no_read_write",
  };
  const text = JSON.stringify({
    moves: [112],
    choices: [113, 127],
    request: "test-turn",
  });
  for (const origin of [visitor, game]) {
    await page.goto(origin);
    await page.evaluate(async ({ system, target, text }) => {
      const { ConversationEmbed } = await import("/app-frame.mjs");
      const frame = document.createElement("iframe");
      globalThis.events = [];
      globalThis.embed = new ConversationEmbed({
        systemOrigin: system,
        frame: () => frame,
        init: { target, theme: "light", locale: "zh-CN" },
        onState: (state) => globalThis.events.push(state),
        onTurn: (turn) => globalThis.events.push(turn),
        onError: (code) => globalThis.events.push(code),
      });
      globalThis.embed.send({ text });
      frame.src = globalThis.embed.url;
      const loaded = new Promise((resolve) =>
        frame.addEventListener("load", resolve, { once: true })
      );
      document.body.append(frame);
      await loaded;
    }, { system, target, text });
    const frame = page.frames().find((f) =>
      f.url().startsWith(system + "/embed/conversation#")
    );
    assert.ok(frame);
    const accepted = await frame.evaluate(async () => {
      const { ConversationEmbedHost, originInZone } = await import(
        "/app-frame.mjs"
      );
      let accepted;
      globalThis.messages = [];
      globalThis.host = new ConversationEmbedHost({
        accept: (origin) => accepted = originInZone(origin, location.hostname),
        onInit: (init) => globalThis.target = init.target,
        onSend: (message) => {
          globalThis.messages.push(message);
          globalThis.host.state({
            status: "ready",
            sessionId: "game-chat",
            reply: "private",
          });
          globalThis.host.turn("running");
          globalThis.host.turn("idle");
        },
      });
      return accepted;
    });
    assert.equal(accepted, origin === game);
    if (accepted) {
      await page.waitForFunction(() => globalThis.events.includes("idle"));
    }
    await frame.evaluate(() => globalThis.host.dispose());
    assert.deepEqual(
      await frame.evaluate(() => globalThis.target),
      accepted ? target : undefined,
    );
    assert.deepEqual(
      await frame.evaluate(() => globalThis.messages),
      accepted ? [{ text }] : [],
    );
    const events = await page.evaluate(() => {
      globalThis.embed.dispose();
      return JSON.parse(JSON.stringify(globalThis.events));
    });
    assert.deepEqual(
      events,
      accepted
        ? [{ status: "ready", sessionId: "game-chat" }, "running", "idle"]
        : [],
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    "ConversationEmbed · 异 Zone 来源未握手，同 Zone 收到棋谱，状态未返回回复正文",
  );
} finally {
  await browser.close();
}
