import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import * as sdk from "../app/sdk/app-frame.mjs";

const desktop = resolve(process.argv[2] || "../buckyos/src/frame/desktop");
const fromDesktop = createRequire(desktop + "/package.json");
const ts = fromDesktop("typescript");
const compiled = new Map();
function load(file, deps = {}) {
  if (!compiled.has(file)) {
    const txt = readFileSync(desktop + "/src/components/conversation/" + file, "utf8");
    compiled.set(
      file,
      ts.transpileModule(txt, {
        fileName: file,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          jsx: ts.JsxEmit.React,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText,
    );
  }
  const exports = {};
  vm.runInNewContext(compiled.get(file), { require: (key) => deps[key] ?? {}, exports, URL }, {
    filename: file,
    timeout: 1000,
  });
  return exports;
}
const rows = [], sent = [], marks = new Map();
const api = {
  viewerDid: () => "did:bns:alice",
  ensureReady: () => Promise.resolve(),
  addAgent: () => {},
  sessions: (who) => rows.filter((row) => row.who === who),
  session: (id) => rows.find((row) => row.id === id),
  createSession: (who, title, options) => {
    const row = { who, id: "session-" + (rows.length + 1), title, ...options };
    rows.unshift(row);
    return Promise.resolve(row);
  },
  listUiState: (sid) => Promise.resolve(marks.get(sid) ?? []),
  updateUiState: (sid, key, value) => marks.set(sid, [{ key, value }]),
  send: (id, q) => sent.push([id, q.text]),
};
const backend = { conversationBackend: () => api, loadConversationBackend: () => Promise.resolve(api) };
const system = "https://zone.invalid";
const game = "https://gomoku.zone.invalid";
function win(url) {
  return {
    location: new URL(url),
    addEventListener(k, fn) {
      this[k] = fn;
    },
    removeEventListener(k) {
      delete this[k];
    },
  };
}
async function mount(target, text) {
  const parent = win(game), states = [];
  let host;
  const previousWindow = globalThis.window;
  globalThis.window = parent;
  const embed = new sdk.ConversationEmbed({
    systemOrigin: system,
    frame: () => ({ contentWindow: child }),
    init: { target, theme: "light", locale: "zh-CN" },
    onState: (s) => states.push(s),
  });
  const child = win(embed.url);
  child.parent = parent;
  function send(from, to) {
    return (data, dest) => {
      assert.equal(dest, to.location.origin);
      queueMicrotask(() =>
        to.message?.({ data: structuredClone(data), source: from, origin: from.location.origin })
      );
    };
  }
  parent.postMessage = send(child, parent);
  child.postMessage = send(parent, child);
  globalThis.window = child;
  const sessions = load("agentSessions.ts", {
    "./backend": backend,
    "./sessionSources": load("sessionSources.ts"),
  });
  const handlers = {
    "zod": fromDesktop("zod"),
    "buckyos": { buckyos: { getZoneHostName: () => "zone.invalid" } },
    "buckyos/app-frame": {
      ...sdk,
      ConversationEmbedHost: class extends sdk.ConversationEmbedHost {
        constructor(opts) {
          super(opts);
          host = this;
        }
      },
    },
    "../../../runtime": { isMockRuntime: () => false },
    "../../../api/app_mgr": {
      fetchAppList: () => ({
        data: { apps: [{ web_hosts: ["gomoku"], app_id: "gomoku.example.bns.did" }] },
      }),
    },
    "../backend": backend,
    "../agentSessions": sessions,
    "../history/data-source": { InMemoryConversationMessageReader: { empty: () => ({}) } },
  };
  try {
    load("embed/ConversationEmbedApp.tsx", handlers);
    embed.send({ text });
    await new Promise((done) => setImmediate(done));
    return states.at(-1);
  } finally {
    host?.dispose();
    globalThis.window = parent;
    embed.dispose();
    if (previousWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
  }
}
const target = { kind: "agent", agentDid: "did:bns:jarvis.example", memoryMode: "no_read_write" };
const a = "obj://gomoku.example.bns.did/rooms/A", b = "obj://gomoku.example.bns.did/rooms/B";
const first = await mount(target, a);
assert.equal(first?.sessionId, "session-1");
const next = await mount(target, b);
assert.equal(next.sessionId, first.sessionId);
const reload = await mount({ kind: "session", sessionId: first.sessionId }, a);
assert.equal(reload.sessionId, first.sessionId);
assert.deepEqual(sent, [[first.sessionId, a], [first.sessionId, b], [first.sessionId, a]]);
assert.equal(rows.length, 1);
assert.equal(rows[0].title, "");
assert.equal(marks.get(first.sessionId)[0].key, "ui.source");
console.log(
  "嵌入会话 · A 局、B 局、指定原 ID 回 A 局",
  sent.map(([id]) => id),
  "新建会话数",
  rows.length,
);
for (const key of ["objectUrl", "conversationKey", "title", "forceNew"]) {
  const state = await mount({ ...target, [key]: key === "forceNew" ? true : a }, b);
  console.log("附加目标字段", key, state.error);
  assert.equal(state.error, "invalid_params");
}
assert.equal(sent.length, 3);
assert.equal((await mount({ kind: "session", sessionId: "missing" }, a)).error, "not_found");
const fresh = await mount({ ...target, memoryMode: "normal" }, b);
assert.equal(fresh.sessionId, "session-2");
const old = await mount(target, a);
assert.equal(old.sessionId, first.sessionId);
assert.equal(rows.length, 2);
assert.equal(
  (await mount({ kind: "session", sessionId: fresh.sessionId }, b)).sessionId,
  fresh.sessionId,
);
rows.unshift({ id: "private", who: target.agentDid, memoryMode: "no_read_write" });
assert.equal((await mount({ kind: "session", sessionId: "private" }, a)).error, "denied");
assert.equal((await mount(target, b)).sessionId, first.sessionId);
assert.equal(sent.length, 7);
console.log("对照 · 能按已有来源会话 ID 恢复，跳过私人聊天，记忆模式参与筛选");
const newer = { ...rows.find((row) => row.id === first.sessionId), id: "existing-B" };
rows.unshift(newer);
marks.set(newer.id, structuredClone(marks.get(first.sessionId)));
assert.equal((await mount(target, a)).sessionId, newer.id);
assert.equal(
  (await mount({ kind: "session", sessionId: first.sessionId }, a)).sessionId,
  first.sessionId,
);
assert.equal((await mount({ kind: "session", sessionId: newer.id }, b)).sessionId, newer.id);
assert.deepEqual(sent.slice(-3), [[newer.id, a], [first.sessionId, a], [newer.id, b]]);
console.log("预置同应用、同棋手、同记忆模式的两个历史会话 · 默认选最近，分别指定 ID 可独立恢复");
