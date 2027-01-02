// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

// 工作台模块在加载时保存运行时对象，测试期间只替换它的方法。
const runtime = {};
globalThis.BrowserToolboxToolRuntime = runtime;
const { mountMarkdown } = await import("../../../pages/tools/markdown_workspace.js");

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(check) {
  for (let i = 0; i < 50; i++) {
    if (check()) return;
    await settle();
  }
  throw new Error("等待工作台状态超时");
}

async function withWorkspace(run) {
  const dom = new JSDOM(
    `<!doctype html><main>
    <div class="workbench-breadcrumb"><h1></h1></div>
    <div class="workbench-header-actions"></div>
    <div id="tool-controls"></div>
    <div id="tool-workspace"><footer class="workbench-foot">
      <div id="tool-status"></div><div class="workbench-stats"></div>
    </footer></div>
  </main>`,
    { url: "https://extension.example/", pretendToBeVisual: true },
  );
  const { window } = dom;
  const original = new Map();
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
  const messages = [];
  let receive;
  const port = {
    postMessage: (message) => messages.push(message),
    onMessage: { addListener: (listener) => receive = listener },
    onDisconnect: { addListener() {} },
    disconnect() {},
  };
  replace("chrome", { runtime: { connect: () => port, getURL: (path) => path } });
  const workers = [];
  replace(
    "Worker",
    class {
      constructor() {
        workers.push(this);
      }
      postMessage(payload) {
        this.payload = payload;
      }
      terminate() {
        this.terminated = true;
      }
      finish(result) {
        this.onmessage({ data: { type: "result", generation: this.payload.generation, result } });
      }
      fail() {
        this.onmessage({ data: { type: "error", generation: this.payload.generation } });
      }
    },
  );
  const downloads = [];
  runtime.downloadText = (...args) => downloads.push(args);
  const footer = document.querySelector("footer");
  const ctx = {
    board: document.querySelector("#tool-workspace"),
    toolbar: document.querySelector("#tool-controls"),
    footer,
    params: new URLSearchParams("source=command"),
    status(text) {
      document.querySelector("#tool-status").textContent = text;
    },
    stats() {},
    toast() {},
  };
  const view = mountMarkdown(ctx);
  await view.refresh();
  const emit = (message) => receive(message);
  const ready = (count) =>
    emit({
      type: "READY",
      jobId: "job",
      scope: "page",
      total: count,
      mode: count > 1 ? "batch" : "single",
      items: Array.from({ length: count }, (_, itemId) => ({ itemId, generation: 1 })),
    });
  const snapshot = (itemId, assets = [], targets = [], options = {}) =>
    emit({
      type: "SNAPSHOT",
      jobId: "job",
      itemId,
      generation: 1,
      snapshot: {
        version: 1,
        scope: "page",
        title: `页面${itemId}`,
        source: "https://example.com/",
        assets,
        blocks: [],
      },
      targets,
      capturedRules: [],
      ...options,
    });
  const progress = (itemId) => emit({ type: "PROGRESS", itemId, generation: 1 });
  const done = () => emit({ type: "DONE" });
  const result = (markdown, parts = [markdown], usedAssetIds = []) => ({
    markdown,
    parts,
    usedAssetIds,
    warnings: [],
    outline: [],
    previewBlocks: [],
  });
  const edit = (value) => {
    const source = document.querySelector("#markdown-source");
    source.value = value;
    source.dispatchEvent(new window.Event("input", { bubbles: true }));
  };
  try {
    await run({
      document,
      window,
      messages,
      downloads,
      workers,
      ready,
      snapshot,
      progress,
      done,
      result,
      edit,
      emit,
    });
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    await settle();
    dom.window.close();
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

async function setupBatch(h) {
  h.ready(2);
  h.snapshot(0);
  await waitFor(() => h.workers.length === 1);
  h.workers[0].finish(h.result("甲原文"));
  await waitFor(() => h.messages.some((message) => message.type === "ACK" && message.itemId === 0));
  h.progress(0);
  h.snapshot(1);
  await waitFor(() => h.workers.length === 2);
  h.workers[1].finish(h.result("乙原文"));
  await waitFor(() => h.messages.some((message) => message.type === "ACK" && message.itemId === 1));
  h.progress(1);
  h.done();
}

Deno.test("批量恢复确认期间切换页面不会覆盖另一页草稿", async () => {
  await withWorkspace(async (h) => {
    await setupBatch(h);
    const rows = () => h.document.querySelectorAll(".md-batch-list .md-list-button");
    h.edit("甲修改");
    rows()[1].click();
    h.edit("乙修改");
    rows()[0].click();
    h.document.querySelector("#markdown-restore-original").click();
    assert.ok(h.document.querySelector(".md-confirm-dialog"));
    rows()[1].click();
    h.document.querySelector(".md-confirm-dialog .md-dialog-btn:last-child").click();
    await settle();
    assert.equal(h.document.querySelector("#markdown-source").value, "乙修改");
    rows()[0].click();
    assert.equal(h.document.querySelector("#markdown-source").value, "甲修改");
  });
});

Deno.test("确认弹窗用 Tab 循环焦点，不能跳到背后的编辑器", async () => {
  await withWorkspace(async (h) => {
    await setupBatch(h);
    h.edit("修改后内容");
    h.document.querySelector("#markdown-clear").click();
    const panel = h.document.querySelector(".md-confirm-dialog");
    const buttons = panel.querySelectorAll("button");
    assert.equal(h.document.activeElement, buttons[1]);
    const forward = new h.window.KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    buttons[1].dispatchEvent(forward);
    assert.equal(forward.defaultPrevented, true);
    assert.equal(h.document.activeElement, buttons[0]);
    const backward = new h.window.KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    buttons[0].dispatchEvent(backward);
    assert.equal(backward.defaultPrevented, true);
    assert.equal(h.document.activeElement, buttons[1]);
  });
});

Deno.test("清空确认期间草稿更新不会丢弃新增内容", async () => {
  await withWorkspace(async (h) => {
    await setupBatch(h);
    h.edit("先前内容");
    h.document.querySelector("#markdown-clear").click();
    h.edit("确认期间新增内容");
    h.document.querySelector(".md-confirm-dialog .md-dialog-btn:last-child").click();
    await settle();
    assert.equal(h.document.querySelector("#markdown-source").value, "确认期间新增内容");
  });
});

Deno.test("批量快照确认前和处理其他页面期间不请求原图", async () => {
  await withWorkspace(async (h) => {
    h.ready(2);
    const assets = [{ id: 1, kind: "image", access: "public" }];
    const targets = [{
      id: 1,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/a.png",
      loaded: true,
    }];
    const part = {
      type: "asset",
      kind: "image",
      access: "public",
      id: 1,
      label: "图",
      href: "https://cdn.example.com/a.png",
    };
    const text = "![图](https://cdn.example.com/a.png)";
    h.snapshot(0, assets, targets);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result(text, [part], [1]));
    await waitFor(() =>
      h.messages.some((message) => message.type === "ACK" && message.itemId === 0)
    );
    assert.equal(h.messages.filter((message) => message.type === "IMAGES").length, 0);
    h.progress(0);
    h.snapshot(1);
    await waitFor(() => h.workers.length === 2);
    assert.equal(h.messages.filter((message) => message.type === "IMAGES").length, 0);
    h.workers[1].finish(h.result("乙原文"));
    await waitFor(() =>
      h.messages.some((message) => message.type === "ACK" && message.itemId === 1)
    );
    h.progress(1);
    h.done();
    await waitFor(() => h.messages.some((message) => message.type === "IMAGES"));
    assert.equal(h.messages.filter((message) => message.type === "IMAGES").length, 1);
  });
});

Deno.test("标签页隐藏时暂停图片读取，恢复显示后重试", async () => {
  await withWorkspace(async (h) => {
    const assets = [{ id: 1, kind: "image", access: "public" }];
    const targets = [{
      id: 1,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/a.png",
      loaded: true,
    }];
    const part = {
      type: "asset",
      kind: "image",
      access: "public",
      id: 1,
      label: "图",
      href: "https://cdn.example.com/a.png",
    };
    const text = "![图](https://cdn.example.com/a.png)";
    Object.defineProperty(h.document, "hidden", { configurable: true, value: true });
    h.ready(1);
    h.snapshot(0, assets, targets);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result(text, [part], [1]));
    await waitFor(() => h.messages.some((message) => message.type === "ACK"));
    h.progress(0);
    h.done();
    await settle();
    assert.equal(h.messages.filter((message) => message.type === "IMAGES").length, 0);
    Object.defineProperty(h.document, "hidden", { configurable: true, value: false });
    h.document.dispatchEvent(new h.window.Event("visibilitychange"));
    await waitFor(() => h.messages.filter((message) => message.type === "IMAGES").length === 1);
    Object.defineProperty(h.document, "hidden", { configurable: true, value: true });
    h.document.dispatchEvent(new h.window.Event("visibilitychange"));
    await settle();
    Object.defineProperty(h.document, "hidden", { configurable: true, value: false });
    h.document.dispatchEvent(new h.window.Event("visibilitychange"));
    await waitFor(() => h.messages.filter((message) => message.type === "IMAGES").length === 2);
  });
});

Deno.test("切回预览时恢复原图网络提示", async () => {
  await withWorkspace(async (h) => {
    const assets = [{ id: 1, kind: "image", access: "public" }];
    const targets = [{
      id: 1,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/a.png",
      loaded: true,
    }];
    const part = {
      type: "asset",
      kind: "image",
      access: "public",
      id: 1,
      label: "图",
      href: "https://cdn.example.com/a.png",
    };
    h.ready(1);
    h.snapshot(0, assets, targets);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result("![图](https://cdn.example.com/a.png)", [part], [1]));
    await waitFor(() => h.document.querySelector("#markdown-source"));
    const notice = h.document.querySelector(".md-preview-image-notice");
    assert.equal(notice.hidden, false);
    h.document.querySelector('#markdown-view-tabs [data-value="source"]').click();
    assert.equal(notice.hidden, true);
    h.document.querySelector('#markdown-view-tabs [data-value="split"]').click();
    assert.equal(notice.hidden, false);
  });
});

Deno.test("附件清单只列当前转换和编辑后仍保留的来源附件", async () => {
  await withWorkspace(async (h) => {
    const assets = [{ id: 1, kind: "image", access: "public", label: "来源图" }];
    const targets = [{
      id: 1,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/a.png",
      loaded: true,
    }];
    const part = {
      type: "asset",
      kind: "image",
      access: "public",
      id: 1,
      label: "图",
      href: "https://cdn.example.com/a.png",
    };
    h.ready(1);
    h.snapshot(0, assets, targets);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result("![图](https://cdn.example.com/a.png)", [part], [1]));
    await waitFor(() => h.document.querySelector(".md-assets-panel .md-diff-entry"));
    h.edit("已经删除来源图片");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(h.document.querySelectorAll(".md-assets-panel .md-diff-entry").length, 0);
    h.document.querySelector('#markdown-scopes [data-value="article"]').click();
    await settle();
    h.document.querySelector(".md-confirm-dialog .md-dialog-btn:last-child").click();
    await waitFor(() => h.workers.length === 2);
    h.workers[1].finish(h.result("无图正文"));
    await waitFor(() => h.document.querySelector("#markdown-source").value === "无图正文");
    assert.equal(h.document.querySelectorAll(".md-assets-panel .md-diff-entry").length, 0);
  });
});

Deno.test("后台报告页面失效后，迟到的转换结果不能覆盖失败状态", async () => {
  await withWorkspace(async (h) => {
    h.ready(2);
    h.snapshot(0);
    await waitFor(() => h.workers.length === 1);
    h.emit({ type: "FAILED", itemId: 0, generation: 1, code: "JOB_EXPIRED", retryable: true });
    assert.equal(h.document.querySelector(".md-batch-row").dataset.status, "failed");
    h.workers[0].finish(h.result("过期结果"));
    await settle();
    assert.equal(h.document.querySelector(".md-batch-row").dataset.status, "failed");
    assert.equal(h.document.querySelector("#markdown-source").value, "");
    assert.equal(h.document.querySelector("#markdown-download").disabled, true);
  });
});

Deno.test("单页来源失效会取消仍在运行的转换", async () => {
  await withWorkspace(async (h) => {
    h.ready(1);
    h.snapshot(0);
    await waitFor(() => h.workers.length === 1);
    h.emit({ type: "FAILED", itemId: 0, generation: 1, code: "JOB_EXPIRED", retryable: true });
    assert.equal(h.workers[0].terminated, true);
    assert.equal(h.messages.some((message) => message.type === "ACK"), false);
    h.workers[0].finish(h.result("已失效的结果"));
    await settle();
    assert.equal(h.document.querySelector("#markdown-source").value, "");
    assert.equal(h.document.querySelector("#markdown-download").disabled, true);
    assert.equal(h.document.querySelector("#tool-status").textContent, "toolMarkdownSourceChanged");
  });
});

Deno.test("单页转换开始前失效不再使用旧快照", async () => {
  await withWorkspace(async (h) => {
    h.ready(1);
    h.snapshot(0);
    h.emit({ type: "FAILED", itemId: 0, generation: 1, code: "JOB_EXPIRED", retryable: true });
    await settle();
    assert.equal(h.workers.length, 0);
    assert.equal(h.messages.some((message) => message.type === "ACK"), false);
    assert.equal(h.document.querySelector("#tool-status").textContent, "toolMarkdownSourceChanged");
  });
});

Deno.test("单页转换完成才确认一次，错误代次不能中断当前转换", async () => {
  await withWorkspace(async (h) => {
    const acknowledgements = () => h.messages.filter((message) => message.type === "ACK");
    h.ready(1);
    h.snapshot(0);
    await waitFor(() => h.workers.length === 1);
    assert.equal(acknowledgements().length, 0);
    h.emit({ type: "FAILED", itemId: 0, generation: 2, code: "JOB_EXPIRED" });
    h.workers[0].finish(h.result("有效正文"));
    await settle();
    assert.deepEqual(acknowledgements(), [{ type: "ACK", jobId: "job", itemId: 0, generation: 1 }]);
    assert.equal(h.document.querySelector("#markdown-source").value, "有效正文");
  });
});

Deno.test("重试后的较新代次再次失败时不会停在等待状态", async () => {
  await withWorkspace((h) => {
    h.ready(2);
    h.emit({ type: "FAILED", itemId: 0, generation: 1, code: "TIMEOUT", retryable: true });
    h.emit({ type: "FAILED", itemId: 1, generation: 1, code: "TIMEOUT", retryable: true });
    h.done();
    h.document.querySelector("#markdown-retry-0").click();
    h.emit({ type: "ITEM_READY", itemId: 0, generation: 2 });
    h.emit({ type: "FAILED", itemId: 0, generation: 1, code: "TIMEOUT", retryable: true });
    assert.equal(h.document.querySelector(".md-batch-row").dataset.status, "pending");
    h.emit({ type: "FAILED", itemId: 0, generation: 2, code: "TIMEOUT", retryable: true });
    assert.equal(h.document.querySelector(".md-batch-row").dataset.status, "failed");
  });
});

Deno.test("同文本手写图不能抢占原图的预览位置", async () => {
  await withWorkspace(async (h) => {
    const assets = [{ id: 1, kind: "image", access: "public" }];
    const targets = [{
      id: 1,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/a.png",
      loaded: true,
    }];
    const part = {
      type: "asset",
      kind: "image",
      access: "public",
      id: 1,
      label: "图",
      href: "https://cdn.example.com/a.png",
    };
    const original = "![图](https://cdn.example.com/a.png)";
    h.ready(1);
    h.snapshot(0, assets, targets);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result(original, [part], [1]));
    await waitFor(() => h.document.querySelector("#markdown-source"));
    h.progress(0);
    h.done();
    await waitFor(() => h.messages.some((message) => message.type === "IMAGES"));
    const source = h.document.querySelector("#markdown-source");
    source.setSelectionRange(0, 0);
    source.dispatchEvent(
      new h.window.InputEvent("beforeinput", { bubbles: true, inputType: "insertText" }),
    );
    source.value = `${original}\n\n${original}`;
    source.dispatchEvent(new h.window.Event("input", { bubbles: true }));
    const request = h.messages.find((message) => message.type === "IMAGES");
    h.emit({
      type: "IMAGE",
      requestId: request.requestId,
      data: {
        static: true,
        mime: "image/png",
        width: 1,
        height: 1,
        chunks: [
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
        ],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    const nodes = h.document.querySelectorAll(
      "#markdown-preview .md-preview-image, #markdown-preview img.md-preview-rendered-image",
    );
    assert.equal(nodes.length, 2);
    assert.ok(nodes[0].classList.contains("md-preview-image"));
    assert.ok(nodes[1].classList.contains("md-preview-rendered-image"));
    assert.equal(
      h.document.querySelector("#markdown-preview").textContent.includes("BTBPREVIEW"),
      false,
    );
  });
});

Deno.test("转换失败后保留旧稿，并在导出前说明使用旧稿", async () => {
  await withWorkspace(async (h) => {
    h.ready(1);
    h.snapshot(0);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result("先前成功的内容"));
    await waitFor(() => h.document.querySelector("#markdown-source")?.value === "先前成功的内容");
    h.progress(0);
    h.done();
    h.document.querySelector('#markdown-scopes [data-value="article"]').click();
    await waitFor(() => h.workers.length === 2);
    h.workers[1].fail();
    await waitFor(() =>
      h.document.querySelector("#tool-status").textContent === "toolMarkdownFailed"
    );
    assert.equal(h.document.querySelector("#markdown-source").value, "先前成功的内容");
    h.document.querySelector("#markdown-download").click();
    assert.ok(h.document.querySelector(".md-confirm-message").textContent.includes("转换失败"));
    h.document.querySelector(".md-confirm-dialog .md-dialog-btn:first-child").click();
    await settle();
    assert.equal(h.downloads.length, 0);
    h.document.querySelector("#markdown-download").click();
    h.document.querySelector(".md-confirm-dialog .md-dialog-btn:last-child").click();
    await settle();
    assert.equal(h.downloads[0][0], "先前成功的内容");
  });
});

Deno.test("输入法组合中断的图片读取会在组合结束后重新尝试", async () => {
  await withWorkspace(async (h) => {
    const assets = [{ id: 1, kind: "image", access: "public" }];
    const targets = [{
      id: 1,
      kind: "image",
      access: "public",
      href: "https://cdn.example.com/a.png",
      loaded: true,
    }];
    const part = {
      type: "asset",
      kind: "image",
      access: "public",
      id: 1,
      label: "图",
      href: "https://cdn.example.com/a.png",
    };
    h.ready(1);
    h.snapshot(0, assets, targets);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result("![图](https://cdn.example.com/a.png)", [part], [1]));
    await waitFor(() => h.document.querySelector("#markdown-source"));
    h.progress(0);
    h.done();
    await waitFor(() => h.messages.filter((message) => message.type === "IMAGES").length === 1);
    const source = h.document.querySelector("#markdown-source");
    source.dispatchEvent(new h.window.Event("compositionstart", { bubbles: true }));
    source.dispatchEvent(new h.window.Event("compositionend", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await waitFor(() => h.messages.filter((message) => message.type === "IMAGES").length === 2);
  });
});

Deno.test("恢复原文后重新尝试之前因编辑而跳过的原图", async () => {
  await withWorkspace(async (h) => {
    const assets = [1, 2].map((id) => ({ id, kind: "image", access: "public" }));
    const targets = assets.map(({ id }) => ({
      id,
      kind: "image",
      access: "public",
      href: `https://cdn.example.com/${id}.png`,
      loaded: true,
    }));
    const parts = assets.map(({ id }) => ({
      type: "asset",
      kind: "image",
      access: "public",
      id,
      label: `图${id}`,
      href: `https://cdn.example.com/${id}.png`,
    }));
    const first = "![图1](https://cdn.example.com/1.png)";
    const second = "![图2](https://cdn.example.com/2.png)";
    h.ready(1);
    h.snapshot(0, assets, targets);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result(`${first}\n\n${second}`, [parts[0], "\n\n", parts[1]], [1, 2]));
    await waitFor(() => h.document.querySelector("#markdown-source"));
    h.progress(0);
    h.done();
    await waitFor(() => h.messages.some((message) => message.type === "IMAGES"));
    const source = h.document.querySelector("#markdown-source");
    source.setSelectionRange(first.length, source.value.length);
    source.dispatchEvent(
      new h.window.InputEvent("beforeinput", { bubbles: true, inputType: "deleteContentForward" }),
    );
    source.value = first;
    source.dispatchEvent(new h.window.Event("input", { bubbles: true }));
    const request = h.messages.find((message) => message.type === "IMAGES");
    h.emit({
      type: "IMAGE",
      requestId: request.requestId,
      data: {
        static: true,
        mime: "image/png",
        width: 1,
        height: 1,
        chunks: [
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
        ],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(h.messages.filter((message) => message.type === "IMAGES").length, 1);
    h.document.querySelector("#markdown-restore-original").click();
    h.document.querySelector(".md-confirm-dialog .md-dialog-btn:last-child").click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await waitFor(() => h.messages.filter((message) => message.type === "IMAGES").length === 2);
    assert.equal(h.messages.filter((message) => message.type === "IMAGES")[1].assetId, 2);
  });
});

Deno.test("新范围转换期间的编辑保留，恢复时使用新转换结果", async () => {
  await withWorkspace(async (h) => {
    h.ready(1);
    h.snapshot(0);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result("初稿"));
    await waitFor(() => h.document.querySelector("#markdown-source")?.value === "初稿");
    h.progress(0);
    h.done();
    h.document.querySelector('#markdown-scopes [data-value="article"]').click();
    await waitFor(() => h.workers.length === 2);
    h.edit("转换中输入的内容");
    h.workers[1].finish(h.result("正文转换结果"));
    await settle();
    assert.equal(h.document.querySelector("#markdown-source").value, "转换中输入的内容");
    h.document.querySelector("#markdown-restore-original").click();
    h.document.querySelector(".md-confirm-dialog .md-dialog-btn:last-child").click();
    await settle();
    assert.equal(h.document.querySelector("#markdown-source").value, "正文转换结果");
  });
});

Deno.test("自选范围预览不会预先移除模板自动排除的内容", async () => {
  await withWorkspace(async (h) => {
    const rules = [{ id: "exclude", selector: "nav" }];
    h.ready(1);
    h.snapshot(0, [], [], {
      capturedRules: rules,
      template: {
        rules,
        excludeRuleIds: ["exclude"],
        includeTitle: true,
        includeSource: true,
        codeFence: "backtick",
      },
    });
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result("初稿"));
    await waitFor(() => h.document.querySelector("#markdown-source")?.value === "初稿");
    h.progress(0);
    h.done();
    h.document.querySelector('#markdown-scopes [data-value="region"]').click();
    await waitFor(() => h.workers.length === 2);
    assert.deepEqual(h.workers[1].payload.template.rules, rules);
    assert.deepEqual(h.workers[1].payload.template.excludeRuleIds, []);
  });
});

Deno.test("代码块工具栏使用解析后的语言和本地化文案", async () => {
  await withWorkspace(async (h) => {
    const markdown = [
      "````js",
      "```伪围栏",
      "````",
      "",
      "```python",
      "print(1)",
      "```",
      "",
      "> ```shell",
      "> echo hi",
      "> ```",
    ].join("\n");
    h.ready(1);
    h.snapshot(0);
    await waitFor(() => h.workers.length === 1);
    h.workers[0].finish(h.result(markdown));
    await waitFor(() => h.document.querySelectorAll(".md-code-card").length === 3);
    assert.deepEqual(
      [...h.document.querySelectorAll(".md-code-lang")].map((node) => node.textContent),
      ["js", "python", "shell"],
    );
    assert.ok(
      [...h.document.querySelectorAll(".md-code-copy")].every((node) =>
        node.textContent === "toolMarkdownCopy"
      ),
    );
  });
});
