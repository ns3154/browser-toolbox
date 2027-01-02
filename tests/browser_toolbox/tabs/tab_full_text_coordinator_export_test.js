// SPDX-License-Identifier: GPL-3.0-or-later
// 真实协调器与引文模块，浏览器文档和扫描器端口均为合成对象。
import assert from "node:assert/strict";
import { TabFullTextSearchCoordinator } from "../../../background_scripts/browser_toolbox/tabs/tab_full_text_search_coordinator.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";

const bytes = (value) => new TextEncoder().encode(value).byteLength;
const event = () => ({ addListener() {} });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function waitFor(test) {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("合成端口未到达预期状态");
}
function harness(values, options = {}) {
  const tab = {
    id: 7,
    windowId: 3,
    incognito: false,
    status: "complete",
    active: false,
    url: options.url || "https://example.test/page?token=synthetic&safe=1",
    title: "测试 [来源]",
  };
  const doc = {
    documentId: "doc-1",
    documentLifecycle: "active",
    get url() {
      return tab.url;
    },
  };
  const api = {
    runtime: { id: "test", getURL: (path) => `chrome-extension://test/${path}` },
    permissions: { contains: async () => true },
    tabs: {
      get: async (id) => id === tab.id ? { ...tab } : null,
      onRemoved: event(),
      onMoved: event(),
      onDetached: event(),
      onReplaced: event(),
      onUpdated: event(),
    },
    webNavigation: { onCommitted: event(), getFrame: async () => ({ ...doc }) },
  };
  const repository = {
    ensureLoaded: async () => {},
    getEffectiveSettings: () => ({
      tools: {
        enabled: true,
        tabFullTextSearch: { enabled: true },
      },
      effectiveModules: { enabled: true, tabFullTextSearch: true },
    }),
  };
  const coordinator = new TabFullTextSearchCoordinator({ api, repository, pageTimeout: 3000 });
  const contents = new Map(Object.entries(values)), failures = new Map();
  const expected = {
    tabId: tab.id,
    windowId: tab.windowId,
    incognito: false,
    url: tab.url,
    documentId: doc.documentId,
  };
  const row = {
    pageId: "page",
    attemptId: 1,
    tabId: tab.id,
    windowId: tab.windowId,
    expected,
    status: "complete",
    blocks: [...contents.keys()].map((blockId) => ({ blockId, hitIds: [`${blockId}-hit`] })),
    pendingRpc: new Map(),
    live: false,
    port: null,
  };
  const page = {
    tabId: 99,
    sender: { documentId: "ui-doc", tab: { id: 99 } },
    alive: true,
    session: null,
  };
  const session = { id: "session", generation: 1, dead: false, pages: [row], page, preview: null };
  page.session = session;
  let requestHook = null, count = 0;
  const port = {
    postMessage(message) {
      if (message.action !== "extract") return;
      count++;
      const reply = () => {
        const blocks = [], unavailable = [];
        for (const blockId of message.blockIds) {
          if (failures.has(blockId)) unavailable.push({ blockId, reason: failures.get(blockId) });
          else blocks.push({ blockId, text: contents.get(blockId) });
        }
        coordinator.scannerMessage(session, row, port, row.attemptId, {
          id: message.id,
          ok: true,
          value: { blocks, failures: unavailable },
        });
      };
      if (requestHook) requestHook(reply, message);
      else queueMicrotask(reply);
    },
    disconnect() {},
  };
  row.port = port;
  const ids = [...contents.keys()];
  const request = (extra = {}) => ({
    sessionId: session.id,
    generation: session.generation,
    ...extra,
  });
  return {
    coordinator,
    page,
    session,
    row,
    tab,
    doc,
    contents,
    failures,
    ids,
    request,
    hook(fn) {
      requestHook = fn;
    },
    calls: () => count,
  };
}

Deno.test("真实协调器保留段落顺序，100 段允许、101 段拒绝", async () => {
  const values = Object.fromEntries(
    Array.from({ length: 101 }, (_, index) => [`b${index}`, `段落 ${index}`]),
  );
  const h = harness(values);
  const first = h.ids.slice(0, 100);
  const result = await h.coordinator.gather(h.session, [...first].reverse());
  assert.deepEqual(result.validBlockIds, first, JSON.stringify(result.failures.slice(0, 2)));
  assert.equal(result.failures.length, 0);
  assert.match(result.markdown, /^> 段落 0/);
  assert(!result.markdown.includes("token=synthetic"));
  const before = h.calls();
  await assert.rejects(h.coordinator.gather(h.session, h.ids), { code: "INVALID_OPTIONS" });
  assert.equal(h.calls(), before);
});

Deno.test("16 KiB 单段和部分失败保留原因，须明确选择仅有效项", async () => {
  const h = harness({ valid: "a".repeat(16384), excessive: "界".repeat(5462), missing: "c" });
  assert(bytes(h.contents.get("excessive")) > 16384);
  h.failures.set("excessive", "LIMIT");
  h.failures.set("missing", "SOURCE_CHANGED");
  const preview = await h.coordinator.extract(h.page, h.request({ blockIds: h.ids }));
  assert.deepEqual(preview.validBlockIds, ["valid"]);
  assert.deepEqual(preview.failures, [
    { blockId: "excessive", reason: "LIMIT" },
    { blockId: "missing", reason: "SOURCE_CHANGED" },
  ]);
  assert(preview.markdown.includes("a".repeat(16384)));
  const args = h.request({ previewId: preview.previewId, acceptPartial: false });
  await assert.rejects(h.coordinator.confirmExtract(h.page, args), { code: "INVALID_OPTIONS" });
  const approved = await h.coordinator.confirmExtract(h.page, { ...args, acceptPartial: true });
  assert.equal(approved.markdown, preview.markdown);
});

Deno.test("512 KiB 预算包含转义、出处与分段，不截断且注明超限", async () => {
  const values = Object.fromEntries(
    Array.from({ length: 8 }, (_, index) => [`b${index}`, "&".repeat(16384)]),
  );
  const h = harness(values, { url: "https://example.test/token/synthetic-secret" });
  const result = await h.coordinator.gather(h.session, h.ids);
  assert(bytes(result.markdown) <= 512 * 1024);
  assert(result.validBlockIds.length > 0 && result.failures.length > 0);
  assert.equal(result.validBlockIds.length + result.failures.length, h.ids.length);
  assert(result.failures.every((item) => item.reason === "LIMIT"));
  assert(result.sourceOmitted);
  assert(!result.markdown.includes("synthetic-secret"));
  assert(result.markdown.includes("&amp;".repeat(16384)));
  assert.equal(
    result.markdown.split("&amp;".repeat(16384)).length - 1,
    result.validBlockIds.length,
  );
});

Deno.test("来源正文或文档变化后确认失败，在途不得使用旧预览", async () => {
  const h = harness({ first: "原有合成正文" });
  const preview = await h.coordinator.extract(h.page, h.request({ blockIds: h.ids }));
  const args = h.request({ previewId: preview.previewId, acceptPartial: false });
  h.contents.set("first", "新的合成正文");
  await assert.rejects(h.coordinator.confirmExtract(h.page, args), { code: "SOURCE_CHANGED" });
  h.contents.set("first", "原有合成正文");
  const gate = deferred();
  let release;
  h.hook((reply) => {
    release = reply;
    gate.resolve();
  });
  const confirmation = h.coordinator.confirmExtract(h.page, args);
  const rejected = assert.rejects(confirmation, { code: "SOURCE_CHANGED" });
  await gate.promise;
  h.tab.url = "https://example.test/reloaded";
  release();
  await rejected;
});

Deno.test("手工稿在途互斥，同一预览成功后可再次由用户主动新建", async () => {
  const h = harness({ first: "手工稿测试" });
  const preview = await h.coordinator.extract(h.page, h.request({ blockIds: h.ids }));
  const pending = deferred();
  let opens = 0;
  h.coordinator.draft = {
    cancelSource() {},
    open: async () => {
      opens++;
      return opens === 1 ? await pending.promise : { ok: true };
    },
  };
  const args = h.request({ previewId: preview.previewId, acceptPartial: false });
  const first = h.coordinator.openDraft(h.page, args);
  await waitFor(() => opens === 1);
  await assert.rejects(h.coordinator.openDraft(h.page, args), { code: "BUSY" });
  assert.equal(opens, 1);
  pending.resolve({ ok: true });
  await first;
  await h.coordinator.openDraft(h.page, args);
  assert.equal(opens, 2);
});

Deno.test("手工稿复核期间也保持互斥，不能并行创建", async () => {
  const h = harness({ first: "并发测试" });
  const preview = await h.coordinator.extract(h.page, h.request({ blockIds: h.ids }));
  const entered = deferred();
  let release, calls = 0, opens = 0;
  h.hook((reply) => {
    if (++calls === 1) {
      release = reply;
      entered.resolve();
    } else queueMicrotask(reply);
  });
  h.coordinator.draft = {
    cancelSource() {},
    open: async () => {
      opens++;
      return { ok: true };
    },
  };
  const args = h.request({ previewId: preview.previewId, acceptPartial: false });
  const first = h.coordinator.openDraft(h.page, args);
  await entered.promise;
  try {
    await assert.rejects(h.coordinator.openDraft(h.page, args), { code: "BUSY" });
    assert.equal(opens, 0);
  } finally {
    release();
    await first;
  }
  assert.equal(opens, 1);
});

Deno.test("手工稿接收结果未知时不能再次发送同一预览", async () => {
  const h = harness({ first: "接收未知测试" });
  const preview = await h.coordinator.extract(h.page, h.request({ blockIds: h.ids }));
  let opens = 0;
  h.coordinator.draft = {
    cancelSource() {},
    open: async () => {
      opens++;
      return { ok: false, code: "RESULT_UNKNOWN" };
    },
  };
  const args = h.request({ previewId: preview.previewId, acceptPartial: false });
  await assert.rejects(h.coordinator.openDraft(h.page, args), { code: "RESULT_UNKNOWN" });
  await assert.rejects(h.coordinator.openDraft(h.page, args), { code: "RESULT_UNKNOWN" });
  assert.equal(opens, 1);
});
