// SPDX-License-Identifier: GPL-3.0-or-later
// 使用合成浏览器身份测试一次性手工稿，禁止读取真实页面或剪贴板。
import assert from "node:assert/strict";
import { TabFullTextDraft } from "../../background_scripts/browser_toolbox/tab_full_text_draft.js";
import { connectTabFullTextDraft } from "../../pages/tools/markdown/tab_full_text_draft_client.js";

function event() {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    emit: (value) => listeners.forEach((fn) => fn(value)),
  };
}

function harness() {
  const root = "chrome-extension://test/";
  const sourceUrl = `${root}pages/tab_full_text_search.html`;
  const onCommitted = event(), onRemoved = event();
  const tabs = new Map([[1, { id: 1, windowId: 7, incognito: false, url: sourceUrl }]]);
  const frames = new Map([[1, {
    documentId: "source-doc",
    url: sourceUrl,
    documentLifecycle: "active",
  }]]);
  let nextId = 20, current = true, clock = 1000, targetRead = null;
  const updates = [];
  const api = {
    runtime: {
      id: "test",
      getURL: (name) => `${root}${name}`,
      getContexts: async ({ documentIds }) =>
        documentIds.map((documentId) => ({
          documentId,
          tabId: 20,
          frameId: 0,
          incognito: false,
          documentUrl: tabs.get(20)?.url,
        })),
    },
    tabs: {
      onRemoved,
      async get(id) {
        if (id !== 1 && targetRead) targetRead(tabs.get(id));
        return tabs.get(id) ? { ...tabs.get(id) } : null;
      },
      async create(options) {
        const tab = {
          id: nextId++,
          windowId: options.windowId,
          incognito: false,
          url: "about:blank",
        };
        tabs.set(tab.id, tab);
        frames.set(tab.id, {
          documentId: "blank-doc",
          url: "about:blank",
          documentLifecycle: "active",
        });
        return { ...tab };
      },
      async update(id, options) {
        updates.push({ id, ...options });
        const tab = tabs.get(id);
        tab.url = options.url;
        frames.set(id, {
          documentId: `target-${id}`,
          url: options.url,
          documentLifecycle: "active",
        });
        onCommitted.emit({ tabId: id, frameId: 0, documentId: `target-${id}`, url: options.url });
        return { ...tab };
      },
    },
    webNavigation: { onCommitted, getFrame: async ({ tabId }) => frames.get(tabId) || null },
  };
  const service = new TabFullTextDraft({ api, now: () => clock, isCurrent: async () => current });
  const source = {
    id: "test",
    frameId: 0,
    documentId: "source-doc",
    url: sourceUrl,
    tab: tabs.get(1),
  };
  const open = () =>
    service.open({
      sender: source,
      markdown: "> synthetic",
      sessionId: "s",
      generation: 1,
      previewId: "p",
    });
  function port(entry, changes = {}) {
    const onMessage = event(), onDisconnect = event(), sent = [];
    return {
      name: "BrowserToolbox.tabFullTextDraft.v1",
      sender: {
        id: "test",
        frameId: 0,
        documentId: entry.documentId,
        url: service.workspaceUrl(),
        tab: { ...tabs.get(entry.tabId) },
        ...changes,
      },
      onMessage,
      onDisconnect,
      sent,
      postMessage: (message) => sent.push(message),
      disconnect() {
        this.disconnected = true;
        onDisconnect.emit();
      },
    };
  }
  return {
    api,
    tabs,
    frames,
    service,
    source,
    open,
    port,
    onCommitted,
    updates,
    setCurrent: (value) => current = value,
    setClock: (value) => clock = value,
    onTargetRead: (fn) => targetRead = fn,
  };
}

async function waitFor(test) {
  for (let i = 0; i < 100; i++) {
    const value = test();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("测试状态未到达");
}

Deno.test("手工稿只发给新工作台首个顶层文档一次，确认后清除", async () => {
  const h = harness();
  const result = h.open();
  const entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  const bad = h.port(entry, { frameId: 1 });
  assert.equal(h.service.connect(bad), true);
  assert.equal(bad.disconnected, true);
  assert.equal(entry.markdown, "> synthetic");
  const good = h.port(entry);
  h.service.connect(good);
  good.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => good.sent.length);
  assert.deepEqual(good.sent, [{ type: "DRAFT", markdown: "> synthetic" }]);
  assert.equal(entry.markdown, null);
  good.onMessage.emit({ type: "ACK" });
  assert.deepEqual(await result, { ok: true, code: "OK" });
  assert.equal(h.service.pending.size, 0);
  assert.equal(h.service.targets.size, 0);
});

Deno.test("用户接管空白标签时不导航、不关闭，刷新目标不能领取", async () => {
  const h = harness();
  h.onTargetRead((tab) => tab.pendingUrl = "https://example.test/user-navigation");
  const rejected = await h.open();
  assert.equal(rejected.code, "SOURCE_CHANGED");
  assert.equal(h.updates.length, 0);
  assert.equal(h.tabs.has(20), true);
  h.onTargetRead(null);
  const pending = h.open();
  const entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  h.onCommitted.emit({
    tabId: entry.tabId,
    frameId: 0,
    documentId: "refreshed",
    url: h.service.workspaceUrl(),
  });
  assert.equal((await pending).code, "DRAFT_UNAVAILABLE");
  const late = h.port(entry);
  h.service.connect(late);
  assert.equal(late.disconnected, true);
});

Deno.test("来源、代次、期限或原生文档失效时不能传递或确认", async () => {
  const h = harness();
  let pending = h.open();
  let entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  h.frames.set(entry.tabId, {
    documentId: "other",
    url: h.service.workspaceUrl(),
    documentLifecycle: "active",
  });
  let receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  assert.equal((await pending).code, "DRAFT_UNAVAILABLE");
  assert.equal(receiver.sent.length, 0);

  pending = h.open();
  entry = await waitFor(() => [...h.service.pending][0]?.documentId && [...h.service.pending][0]);
  h.setClock(32001);
  receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  assert.equal((await pending).ok, false);
  assert.equal(receiver.sent.length, 0);

  h.setClock(1000);
  pending = h.open();
  entry = await waitFor(() => [...h.service.pending][0]?.documentId && [...h.service.pending][0]);
  receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  h.setCurrent(false);
  receiver.onMessage.emit({ type: "ACK" });
  assert.equal((await pending).code, "RESULT_UNKNOWN");
});

Deno.test("工作台编辑冲突只拒绝交接，且不重复应用", () => {
  const onMessage = event(), onDisconnect = event(), sent = [];
  const port = {
    onMessage,
    onDisconnect,
    postMessage: (value) => sent.push(value),
    disconnect() {},
  };
  let existing = "edited", failures = 0;
  connectTabFullTextDraft({
    runtime: { connect: () => port },
    apply: (markdown) => {
      if (existing) return false;
      existing = markdown;
      return true;
    },
    onFailure: () => failures++,
  });
  onMessage.emit({ type: "DRAFT", markdown: "incoming" });
  onMessage.emit({ type: "DRAFT", markdown: "incoming" });
  assert.equal(existing, "edited");
  assert.equal(failures, 1);
  assert.deepEqual(sent, [{ type: "HELLO", version: 1 }, { type: "REJECT" }]);
});

Deno.test("手工稿分别新建目标，明确拒绝与接收不明有不同结果", async () => {
  const h = harness();
  const first = h.open();
  let entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  const firstId = entry.tabId;
  let receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  receiver.onMessage.emit({ type: "REJECT" });
  assert.equal((await first).code, "DRAFT_REJECTED");

  const second = h.open();
  entry = await waitFor(() => [...h.service.pending][0]?.documentId && [...h.service.pending][0]);
  assert.notEqual(entry.tabId, firstId);
  receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  receiver.onDisconnect.emit();
  assert.equal((await second).code, "RESULT_UNKNOWN");
  assert.equal(h.tabs.has(firstId), true);
});

Deno.test("工作台写入异常时反馈结果不明而不是声称未写入", () => {
  const onMessage = event(), onDisconnect = event(), sent = [];
  const port = {
    onMessage,
    onDisconnect,
    postMessage: (value) => sent.push(value),
    disconnect() {},
  };
  connectTabFullTextDraft({
    runtime: { connect: () => port },
    apply: () => {
      throw new Error("synthetic");
    },
  });
  onMessage.emit({ type: "DRAFT", markdown: "synthetic" });
  assert.deepEqual(sent, [{ type: "HELLO", version: 1 }, { type: "UNKNOWN" }]);
});

Deno.test("手工稿限制以 UTF-8 字节计量，超限前不创建标签", async () => {
  const h = harness();
  const invalid = await h.service.open({
    sender: h.source,
    markdown: "中".repeat(174763),
    sessionId: "s",
    generation: 1,
    previewId: "p",
  });
  assert.equal(invalid.code, "INVALID_OPTIONS");
  assert.equal(h.tabs.size, 1);
  const pending = h.service.open({
    sender: h.source,
    markdown: "x".repeat(512 * 1024),
    sessionId: "s",
    generation: 1,
    previewId: "p",
  });
  await waitFor(() => h.service.pending.size === 1);
  h.service.cancelSource(h.source.tab.id);
  assert.equal((await pending).ok, false);
});
