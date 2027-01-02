// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { mountQr } from "../../../pages/tools/qr_workspace.js";

// 这里仅替代浏览器的画布、剪贴板及异步调度。真实编解码和 Worker 另有独立测试。
async function withWorkspace(run) {
  const dom = new JSDOM(
    '<main><div id="tool-controls"></div><div id="tool-workspace"><footer></footer></div></main>',
    { url: "https://extension.invalid/" },
  );
  const document = dom.window.document;
  const byId = (id) => document.getElementById(id);
  const old = new Map();
  function stub(key, value) {
    old.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const workers = [];
  const blobs = [];
  const saved = [];
  const copied = [];
  const messages = [];
  const session = new AbortController();
  class LocalWorker {
    constructor(url, options) {
      assert.equal(url.pathname.endsWith("/pages/tools/qr_worker.js"), true);
      assert.equal(options.type, "module");
      workers.push(this);
    }
    postMessage(request) {
      this.request = request;
    }
    terminate() {
      this.stopped = true;
    }
    async complete(text) {
      const result = {
        pixels: new Uint8ClampedArray(16),
        width: 2,
        height: 2,
        source: { width: 2, height: 2 },
        text,
      };
      this.onmessage({ data: { result } });
      await Promise.resolve();
    }
  }
  try {
    stub("document", document);
    stub("Worker", LocalWorker);
    stub("BrowserToolboxI18n", {
      message: (key) => key === "toolQrBudget" ? "UTF-8 {limit}" : key,
    });
    stub("BrowserToolboxToolIcons", { createIcon: () => document.createElement("span") });
    stub("BrowserToolboxToolRuntime", {
      downloadText: (...args) => saved.push(args),
      downloadBytes: (...args) => saved.push(args),
    });
    stub("navigator", { clipboard: { write: ([item]) => copied.push(item.data) } });
    stub(
      "ClipboardItem",
      class {
        constructor(values) {
          this.data = values["image/png"];
        }
      },
    );
    const canvas = dom.window.HTMLCanvasElement.prototype;
    canvas.getContext = () => ({ putImageData: (data) => assert.equal(data.width, 2) });
    canvas.toBlob = (callback, mime) => {
      assert.equal(mime, "image/png");
      blobs.push(callback);
    };
    const ctx = {
      signal: session.signal,
      toolbar: byId("tool-controls"),
      footer: document.querySelector("footer"),
      status: (text, state) => messages.push({ text, state }),
      stats() {},
      toast: (text) => messages.push({ text }),
      copy: (text) => copied.push(text),
    };
    assert.equal(globalThis.BrowserToolboxQrWorkspace.mount, mountQr);
    const view = mountQr(ctx);
    await view.refresh();
    const changeMode = (mode) => document.querySelector(`[data-value="${mode}"]`).click();
    const select = (type = "image/png") => {
      const file = byId("tool-file");
      Object.defineProperty(file, "files", {
        configurable: true,
        value: [new File(["模拟图片"], "test.png", { type })],
      });
      file.dispatchEvent(new dom.window.Event("change"));
    };
    await run({
      view,
      workers,
      blobs,
      saved,
      copied,
      messages,
      byId,
      changeMode,
      select,
      session,
      document,
    });
  } finally {
    session.abort();
    dom.window.close();
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

Deno.test("二维码工作台保留预填换行，用户主动复制和下载 PNG，编辑后立即丢弃旧结果", () =>
  withWorkspace(async ({ view, workers, blobs, saved, copied, byId, messages, document }) => {
    assert.equal(workers.length, 0);
    assert.equal(byId("qr-note").textContent, "UTF-8 2330");
    assert.equal(byId("tool-copy").disabled, true);
    const source = "中文\r\n链接";
    view.input.set(source);
    const pending = view.refresh();
    assert.deepEqual(workers[0].request, { mode: "generate", input: source });
    await workers[0].complete();
    const png = new Blob(["模拟 PNG"], { type: "image/png" });
    assert.equal(byId("tool-download").disabled, true);
    blobs.shift()(png);
    await pending;
    assert.equal(byId("qr-preview").hidden, false);
    assert.equal(byId("tool-copy").disabled, false);
    assert.deepEqual(copied, []);
    assert.deepEqual(saved, []);
    byId("tool-copy").click();
    byId("tool-download").click();
    assert.deepEqual(copied, [png]);
    assert.deepEqual(saved, [[png, "browser-toolbox-qr.png", "image/png"]]);
    const input = byId("tool-input");
    input.value = "码".repeat(777);
    input.dispatchEvent(new document.defaultView.Event("input"));
    assert.equal(byId("tool-copy").disabled, true);
    assert.equal(byId("qr-preview").width, 0);
    await view.refresh();
    assert.equal(workers.length, 1);
    assert.equal(input.getAttribute("aria-invalid"), "true");
    assert.equal(messages.at(-1).text, "toolQrTextLimit");
    byId("tool-input-clear").click();
    assert.equal(input.value, "");
    assert.equal(document.activeElement, input);
  }));

Deno.test("二维码工作台只显示纯文本，不创建活动链接或图片，换图、清空和撤销会丢弃识别结果", () =>
  withWorkspace(
    async ({ workers, byId, select, changeMode, saved, copied, messages, session, document }) => {
      changeMode("decode");
      assert.equal(byId("tool-file-trigger").hidden, false);
      assert.equal(byId("tool-input").hidden, true);
      select();
      select();
      assert.equal(workers[0].stopped, true);
      await workers[0].complete("旧结果");
      assert.equal(byId("tool-output").textContent, "");
      const text =
        'https://example.invalid/\n<img src="https://example.invalid/i"><script>1</script>';
      await workers[1].complete(text);
      assert.equal(byId("tool-output").textContent, text);
      assert.equal(byId("tool-output").tabIndex, 0);
      assert.equal(document.querySelector("a,img,script"), null);
      assert.equal(document.location.href, "https://extension.invalid/");
      assert.equal(byId("qr-source-preview").hidden, false);
      assert.deepEqual(copied, []);
      assert.deepEqual(saved, []);
      byId("tool-copy").click();
      byId("tool-download").click();
      assert.deepEqual(copied, [text]);
      assert.deepEqual(saved, [[text, "browser-toolbox-qr.txt"]]);
      select("image/svg+xml");
      assert.equal(workers.length, 2);
      assert.equal(messages.at(-1).text, "toolQrImageFormat");
      assert.equal(byId("tool-output").textContent, "");
      assert.equal(byId("tool-download").disabled, true);
      byId("tool-input-clear").click();
      assert.equal(document.activeElement, byId("tool-file-trigger"));
      select();
      session.abort();
      assert.equal(workers[2].stopped, true);
      await workers[2].complete("已撤销的结果");
      assert.equal(byId("tool-output").textContent, "");
      assert.equal(byId("tool-copy").disabled, true);
    },
  ));

Deno.test("二维码工作台切换到识别时，迟到的 PNG 序列化回调不能恢复复制和下载", () =>
  withWorkspace(async ({ view, workers, blobs, byId, changeMode }) => {
    view.input.set("旧内容");
    const pending = view.refresh();
    await workers[0].complete();
    changeMode("decode");
    blobs.shift()(new Blob(["旧内容"], { type: "image/png" }));
    await pending;
    assert.equal(byId("qr-preview").hidden, true);
    assert.equal(byId("tool-copy").disabled, true);
    assert.equal(byId("tool-download").disabled, true);
  }));
