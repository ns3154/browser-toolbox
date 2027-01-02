// SPDX-License-Identifier: GPL-3.0-or-later
// 虚构来源和内存中的端口，不连接浏览器或读取真实标签。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { MarkdownJobs } from "../../../background_scripts/browser_toolbox/markdown/markdown_jobs.js";
import { convertSnapshot } from "../../../pages/tools/markdown/serialize.js";

const runtime = {};
globalThis.BrowserToolboxToolRuntime = runtime;
const { mountMarkdown } = await import("../../../pages/tools/markdown_workspace.js");

function event() {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    emit: (...args) => listeners.forEach((listener) => listener(...args)),
  };
}

const sender = {
  id: "test",
  frameId: 0,
  documentId: "list-document",
  tab: { id: 80, windowId: 4, incognito: false },
  url: "chrome-extension://test/pages/tab_list.html",
};
const originalItems = () => [
  {
    tabId: 11,
    windowId: 4,
    incognito: false,
    title: "password=DEMOSECRET",
    url: "https://example.test/p?lang=zh",
  },
  {
    tabId: 12,
    windowId: 4,
    incognito: false,
    title: "业务文档",
    url: "https://example.test/doc?page=2&lang=zh",
  },
];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(check) {
  for (let i = 0; i < 50; i++) {
    if (check()) return;
    await tick();
  }
  throw new Error("等待测试状态超时");
}

function fixture() {
  const tabs = new Map(originalItems().map((item) => [item.tabId, { ...item }]));
  const reads = [];
  const api = {
    runtime: { id: "test", getURL: (path) => `chrome-extension://test/${path}` },
    tabs: {
      get: async (id) => ({ ...tabs.get(id) }),
      create: async () => ({ id: 42, incognito: false }),
      onUpdated: event(),
      onRemoved: event(),
      update: async () => {},
    },
    webNavigation: { onCommitted: event() },
    windows: { update: async () => {} },
  };
  const capture = {
    bind: async (id, expected) => {
      assert.equal(expected.url, tabs.get(id).url);
      return { tabId: id, url: expected.url };
    },
    verify: async (ref) => ({ ...tabs.get(ref.tabId) }),
    capture: async (ref, options) => {
      reads.push([ref.tabId, options.scope]);
      const tab = tabs.get(ref.tabId);
      return {
        snapshot: {
          version: 1,
          scope: "page",
          title: tab.title,
          source: tab.url,
          assets: [],
          warnings: [],
          blocks: [{
            id: 1,
            parent: null,
            kind: "paragraph",
            run: [{ kind: "text", text: `已授权正文 ${ref.tabId}` }],
          }],
        },
        targets: [],
        captureId: `capture-${ref.tabId}`,
        readerMarker: "reader",
        template: {},
        capturedRules: [],
      };
    },
    release: async () => {},
  };
  return { tabs, reads, api, capture, jobs: new MarkdownJobs({ api, capture }) };
}

function workspacePort() {
  const onMessage = event(), onDisconnect = event(), messages = [];
  return {
    name: "BrowserToolbox.markdown.v1",
    onMessage,
    onDisconnect,
    messages,
    sender: {
      id: "test",
      frameId: 0,
      documentId: "workspace-42",
      tab: { id: 42, incognito: false, windowId: 4 },
      url: "chrome-extension://test/pages/tools/index.html?tool=page.markdown&source=command",
    },
    postMessage: (message) => messages.push(message),
    disconnect: () => onDisconnect.emit(),
  };
}

async function checkWorkspace(ready, snapshot) {
  const dom = new JSDOM(
    `<!doctype html><main>
    <div class="workbench-breadcrumb"><h1></h1></div><div class="workbench-header-actions"></div>
    <div id="tool-controls"></div><div id="tool-workspace"><footer class="workbench-foot">
    <div id="tool-status"></div><div class="workbench-stats"></div></footer></div></main>`,
    { url: "https://extension.example/", pretendToBeVisual: true },
  );
  const { window } = dom, original = new Map();
  const replace = (name, value) => {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  for (const name of ["document", "navigator", "Event", "localStorage"]) {
    replace(name, window[name]);
  }
  for (const name of ["addEventListener", "removeEventListener"]) {
    replace(name, window[name].bind(window));
  }
  replace(
    "matchMedia",
    () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  );
  replace("BrowserToolboxI18n", { message: (key) => key, locale: () => "zh_CN" });
  replace("BrowserToolboxToolIcons", { createIcon: () => document.createElement("span") });
  let receive;
  const port = {
    postMessage() {},
    onMessage: { addListener: (listener) => receive = listener },
    onDisconnect: { addListener() {} },
    disconnect() {},
  };
  replace("chrome", { runtime: { connect: () => port, getURL: (path) => path } });
  replace(
    "Worker",
    class {
      postMessage(payload) {
        queueMicrotask(() => {
          try {
            this.onmessage({
              data: {
                type: "result",
                generation: payload.generation,
                result: convertSnapshot(payload),
              },
            });
          } catch (error) {
            this.onmessage({
              data: { type: "error", generation: payload.generation, code: error.code },
            });
          }
        });
      }
      terminate() {}
    },
  );
  runtime.downloadText = () => {};
  const ctx = {
    board: document.querySelector("#tool-workspace"),
    toolbar: document.querySelector("#tool-controls"),
    footer: document.querySelector("footer"),
    params: new URLSearchParams("source=command"),
    status(text) {
      document.querySelector("#tool-status").textContent = text;
    },
    stats() {},
    toast() {},
  };
  try {
    const view = mountMarkdown(ctx);
    await view.refresh();
    receive(ready);
    assert.equal(document.documentElement.outerHTML.includes("DEMOSECRET"), false);
    receive(snapshot);
    await waitFor(() =>
      document.querySelector("#markdown-source")?.value.includes("已授权正文 11")
    );
    assert.equal(document.documentElement.outerHTML.includes("DEMOSECRET"), false);
    assert.equal(document.querySelector("#markdown-source").value.includes("DEMOSECRET"), false);
    assert.equal(document.querySelector(".md-source-title").title.includes("DEMOSECRET"), false);
    assert.ok(
      document.querySelector(".md-batch-list .md-list-button").textContent.includes("example.test"),
    );
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    await tick();
    dom.window.close();
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

Deno.test("批量预览、工作台初始列表和采集后元数据安全，原始正文仍输出", async () => {
  const { jobs, reads } = fixture();
  const preview = await jobs.previewBatch(sender, originalItems(), "page");
  assert.equal(preview.ok, true);
  assert.equal(JSON.stringify(preview).includes("DEMOSECRET"), false);
  assert.deepEqual(preview.items.map((item) => item.title), ["example.test", "业务文档"]);
  assert.equal(preview.items[0].url, "https://example.test/p?lang=zh");
  const started = await jobs.startBatch(sender);
  assert.equal(started.ok, true);
  const port = workspacePort();
  jobs.connect(port);
  port.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
  const ready = port.messages.find((message) => message.type === "READY");
  assert.equal(JSON.stringify(ready).includes("DEMOSECRET"), false);
  port.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
  await waitFor(() => port.messages.some((message) => message.type === "SNAPSHOT"));
  const snapshot = port.messages.find((message) => message.type === "SNAPSHOT");
  assert.equal(JSON.stringify(snapshot).includes("DEMOSECRET"), false);
  assert.deepEqual(reads, [[11, "page"]]);
  const converted = convertSnapshot({
    snapshot: snapshot.snapshot,
    targets: snapshot.targets,
    locale: "zh_CN",
  });
  assert.ok(converted.markdown.includes("已授权正文 11"));
  assert.equal(converted.markdown.includes("DEMOSECRET"), false);
  port.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 1, generation: 1 });
  await waitFor(() =>
    port.messages.some((message) => message.type === "SNAPSHOT" && message.itemId === 1)
  );
  const normal = port.messages.find((message) =>
    message.type === "SNAPSHOT" && message.itemId === 1
  );
  assert.equal(normal.snapshot.title, "业务文档");
  assert.equal(normal.snapshot.source, "https://example.test/doc?page=2&lang=zh");
  assert.ok(
    convertSnapshot({ snapshot: normal.snapshot, targets: normal.targets, locale: "zh_CN" })
      .markdown.includes("已授权正文 12"),
  );
  assert.deepEqual(reads, [[11, "page"], [12, "page"]]);
  await checkWorkspace(ready, snapshot);
  port.disconnect();
});

Deno.test("批量启动仍比较原始标题，两个同样降级的风险标题不能混同", async () => {
  const { jobs, tabs } = fixture();
  assert.equal((await jobs.previewBatch(sender, originalItems(), "page")).ok, true);
  tabs.get(11).title = "password=ANOTHERSECRET";
  assert.equal((await jobs.startBatch(sender)).code, "SOURCE_CHANGED");
  assert.equal(jobs.jobs.size, 0);
});

Deno.test("批量预览及工作台快照不回显来源网址中的风险字段", async () => {
  const { jobs, tabs } = fixture();
  const items = originalItems();
  items[0].url = "https://example.test/p?password=DEMOSECRET&lang=zh";
  tabs.set(11, { ...items[0] });
  const preview = await jobs.previewBatch(sender, items, "page");
  assert.equal(JSON.stringify(preview).includes("DEMOSECRET"), false);
  assert.equal(preview.items[0].url, "https://example.test/p?lang=zh");
  assert.equal((await jobs.startBatch(sender)).ok, true);
  const port = workspacePort();
  jobs.connect(port);
  port.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
  const ready = port.messages.find((message) => message.type === "READY");
  port.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
  await waitFor(() => port.messages.some((message) => message.type === "SNAPSHOT"));
  const snapshot = port.messages.find((message) => message.type === "SNAPSHOT");
  assert.equal(JSON.stringify(snapshot).includes("DEMOSECRET"), false);
  assert.equal(snapshot.snapshot.source, "https://example.test/p?lang=zh");
  port.disconnect();
});

Deno.test("仅净化元数据，已授权正文即使含相同文本也保持原样", async () => {
  const { jobs, capture } = fixture();
  const read = capture.capture;
  capture.capture = async (...args) => {
    const data = await read(...args);
    data.snapshot.blocks[0].run[0].text = "已授权正文 password=DEMOSECRET";
    return data;
  };
  assert.equal((await jobs.previewBatch(sender, originalItems(), "page")).ok, true);
  assert.equal((await jobs.startBatch(sender)).ok, true);
  const port = workspacePort();
  jobs.connect(port);
  port.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
  const ready = port.messages.find((message) => message.type === "READY");
  port.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
  await waitFor(() => port.messages.some((message) => message.type === "SNAPSHOT"));
  const { snapshot, targets } = port.messages.find((message) => message.type === "SNAPSHOT");
  assert.equal(snapshot.title, "example.test");
  assert.equal(snapshot.blocks[0].run[0].text, "已授权正文 password=DEMOSECRET");
  assert.ok(
    convertSnapshot({ snapshot, targets, locale: "zh_CN" }).markdown.includes(
      "已授权正文 password=DEMOSECRET",
    ),
  );
  port.disconnect();
});

Deno.test("批量复核等待期间的标题或导航变化使整个预览失效", async () => {
  for (const kind of ["title", "navigation"]) {
    const { jobs, api, capture } = fixture();
    assert.equal((await jobs.previewBatch(sender, originalItems(), "page")).ok, true);
    const verify = capture.verify;
    let finish;
    capture.verify = async (ref) => {
      if (ref.tabId === 12) await new Promise((resolve) => finish = resolve);
      return verify(ref);
    };
    const starting = jobs.startBatch(sender);
    await waitFor(() => typeof finish === "function");
    if (kind === "title") api.tabs.onUpdated.emit(11, { title: "password=CHANGED" });
    else capture.onInvalidated(11);
    finish();
    assert.equal((await starting).code, "SOURCE_CHANGED", kind);
    assert.equal(jobs.jobs.size, 0);
  }
});

Deno.test("旧批量启动等待期间出现新预览，旧任务不能启动或消费新确认", async () => {
  const { jobs, capture } = fixture();
  const items = originalItems();
  assert.equal((await jobs.previewBatch(sender, items, "page")).ok, true);
  const verify = capture.verify;
  let finish;
  capture.verify = async (ref) => {
    if (ref.tabId === 12 && !finish) await new Promise((resolve) => finish = resolve);
    return verify(ref);
  };
  const oldStart = jobs.startBatch(sender);
  await waitFor(() => typeof finish === "function");
  assert.equal((await jobs.previewBatch(sender, [items[0]], "article")).ok, true);
  finish();
  assert.equal((await oldStart).code, "SOURCE_CHANGED");
  assert.equal((await jobs.startBatch(sender)).ok, true);
  const job = jobs.jobs.get(42);
  assert.equal(job.scope, "article");
  assert.equal(job.items.length, 1);
  jobs.dispose(job);
});

Deno.test("工作台创建期间来源短暂变化也不能领取旧批量正文", async () => {
  for (const kind of ["title", "navigation"]) {
    const { jobs, api, capture, reads } = fixture();
    assert.equal((await jobs.previewBatch(sender, originalItems(), "page")).ok, true);
    let finishCreate;
    api.tabs.create = () =>
      new Promise((resolve) => finishCreate = () => resolve({ id: 42, incognito: false }));
    const starting = jobs.startBatch(sender);
    await waitFor(() => typeof finishCreate === "function");
    if (kind === "title") api.tabs.onUpdated.emit(11, { title: "password=CHANGED" });
    else capture.onInvalidated(11);
    finishCreate();
    assert.equal((await starting).ok, true);
    const port = workspacePort();
    jobs.connect(port);
    port.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = port.messages.find((message) => message.type === "READY");
    assert.equal(ready.items[0].state, "failed", kind);
    assert.equal(ready.items[0].code, "SOURCE_CHANGED", kind);
    port.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
    await waitFor(() => port.messages.some((message) => message.type === "FAILED"));
    assert.equal(reads.length, 0, kind);
    port.disconnect();
  }
});

Deno.test("正文领取前的异步校验期间标题变化，不再发起正文读取", async () => {
  const { jobs, api, capture, reads } = fixture();
  assert.equal((await jobs.previewBatch(sender, originalItems(), "page")).ok, true);
  assert.equal((await jobs.startBatch(sender)).ok, true);
  const verify = capture.verify;
  let finish;
  capture.verify = async (ref) => {
    if (ref.tabId === 11) await new Promise((resolve) => finish = resolve);
    return verify(ref);
  };
  const port = workspacePort();
  jobs.connect(port);
  port.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
  const ready = port.messages.find((message) => message.type === "READY");
  port.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
  await waitFor(() => typeof finish === "function");
  api.tabs.onUpdated.emit(11, { title: "password=CHANGED" });
  finish();
  await tick();
  assert.ok(
    port.messages.some((message) => message.type === "FAILED" && message.code === "SOURCE_CHANGED"),
  );
  assert.equal(reads.length, 0);
  port.disconnect();
});

Deno.test("领取前及采集后都按原始标题复核，标题变化不能交付快照", async () => {
  for (const phase of ["before", "after"]) {
    const { jobs, tabs, capture, reads } = fixture();
    assert.equal((await jobs.previewBatch(sender, originalItems(), "page")).ok, true);
    assert.equal((await jobs.startBatch(sender)).ok, true);
    if (phase === "before") tabs.get(11).title = "password=ANOTHERSECRET";
    else {
      const read = capture.capture;
      capture.capture = async (...args) => {
        const data = await read(...args);
        tabs.get(11).title = "password=ANOTHERSECRET";
        return data;
      };
    }
    const port = workspacePort();
    jobs.connect(port);
    port.onMessage.emit({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    const ready = port.messages.find((message) => message.type === "READY");
    port.onMessage.emit({ type: "CLAIM", jobId: ready.jobId, itemId: 0, generation: 1 });
    await waitFor(() => port.messages.some((message) => message.type === "FAILED"));
    assert.equal(port.messages.some((message) => message.type === "SNAPSHOT"), false, phase);
    assert.equal(reads.length, phase === "before" ? 0 : 1, phase);
    port.disconnect();
  }
});

Deno.test("批量转稿保留 20 页上限且不会提前读取正文", async () => {
  const { jobs, tabs, reads } = fixture();
  const items = Array.from({ length: 21 }, (_, index) => ({
    tabId: 100 + index,
    windowId: 4,
    incognito: false,
    title: `普通文档 ${index}`,
    url: `https://example.test/document?page=${index}`,
  }));
  for (const item of items) tabs.set(item.tabId, { ...item });
  assert.equal((await jobs.previewBatch(sender, items, "page")).code, "INVALID_OPTIONS");
  assert.equal(reads.length, 0);
  assert.equal((await jobs.previewBatch(sender, items.slice(0, 20), "page")).ok, true);
  assert.equal((await jobs.startBatch(sender)).ok, true);
  const job = jobs.jobs.get(42);
  assert.deepEqual(
    job.items.map((item) => item.ref.tabId),
    items.slice(0, 20).map((item) => item.tabId),
  );
  assert.equal(reads.length, 0);
  jobs.dispose(job);
});
