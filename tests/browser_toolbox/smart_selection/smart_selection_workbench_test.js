// SPDX-License-Identifier: GPL-3.0-or-later
// 合成扩展文档验证内嵌工作台，不启动浏览器或访问剪贴板。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

Deno.test("无痕内嵌工具加载完整原文、复用真实控件并在取消后释放资源", async () => {
  const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
  const dom = new JSDOM("<!doctype html><iframe></iframe>", {
    url: "https://example.test/",
    pretendToBeVisual: true,
  });
  const win = dom.window.document.querySelector("iframe").contentWindow;
  win.document.open();
  win.document.write(
    "<!doctype html><html lang=en><head><title>selection</title></head><body><main id=selection>preview</main></body></html>",
  );
  win.document.close();
  const saved = new Map();
  function replace(name, value) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  for (const name of ["window", "document", "navigator", "DOMParser", "Event"]) {
    replace(name, name === "window" ? win : win[name]);
  }
  replace("location", { href: "chrome-extension://test/pages/smart_selection_page.html" });
  replace("chrome", {
    runtime: {
      id: "test",
      getURL: (file) => `chrome-extension://test/${file}`,
      getManifest: () => ({ version: "0.0.0" }),
    },
    extension: { inIncognitoContext: true },
  });
  replace("BrowserToolboxUIAuthorization", { session: { component: "smartSelection" } });
  replace("BrowserToolboxI18n", { message: (key) => key, apply() {}, locale: () => "en" });
  const intervals = new Set(), mediaListeners = new Set(), pointerListeners = new Set();
  const addDocumentListener = document.addEventListener.bind(document);
  const removeDocumentListener = document.removeEventListener.bind(document);
  document.addEventListener = (type, listener, options) => {
    if (type === "pointerdown") pointerListeners.add(listener);
    addDocumentListener(type, listener, options);
  };
  document.removeEventListener = (type, listener, options) => {
    if (type === "pointerdown") pointerListeners.delete(listener);
    removeDocumentListener(type, listener, options);
  };
  const originalSetInterval = globalThis.setInterval,
    originalClearInterval = globalThis.clearInterval;
  replace("setInterval", (fn, ms, ...args) => {
    const timer = originalSetInterval(fn, ms, ...args);
    intervals.add(timer);
    return timer;
  });
  replace("clearInterval", (timer) => {
    intervals.delete(timer);
    originalClearInterval(timer);
  });
  replace(
    "matchMedia",
    () => ({
      matches: false,
      addEventListener: (_type, fn) => mediaListeners.add(fn),
      removeEventListener: (_type, fn) => mediaListeners.delete(fn),
    }),
  );
  replace("requestAnimationFrame", (fn) => setTimeout(() => fn(performance.now()), 0));
  replace("cancelAnimationFrame", (id) => clearTimeout(id));
  let rejectClipboard, clipboardCalls = 0, fallbackCalls = 0;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: () => {
        clipboardCalls++;
        return new Promise((_resolve, reject) => rejectClipboard = reject);
      },
    },
  });
  document.execCommand = () => {
    fallbackCalls++;
    return true;
  };
  win.HTMLElement.prototype.scrollTo = function () {};
  const append = document.head.append.bind(document.head);
  document.head.append = (...nodes) => {
    append(...nodes);
    for (const node of nodes) if (node.tagName === "LINK") queueMicrotask(() => node.onload?.());
  };
  const requests = [];
  let delayFetch = false, enteredFetch, resolveFetch;
  replace("fetch", async (url, options) => {
    requests.push({ url, signal: Boolean(options?.signal) });
    if (delayFetch) {
      enteredFetch?.();
      await new Promise((resolve) => resolveFetch = resolve);
    }
    return new Response(html, { status: 200 });
  });
  let module;
  try {
    module = await import("../../../pages/tools/index.js");
    const { mountSelectionWorkbench: mount, unmountSelectionWorkbench: unmount } = module;
    let live = true;
    BrowserToolboxUIAuthorization.session = null;
    assert.equal(
      await mount({ toolId: "json.format", input: "test", isCurrent: () => live }),
      false,
    );
    BrowserToolboxUIAuthorization.session = { component: "smartSelection" };
    assert.equal(
      await mount({ toolId: "page.markdown", input: "test", isCurrent: () => live }),
      false,
    );
    assert.equal(requests.length, 0);
    for (
      const [toolId, input, selector] of [
        ["json.format", '{"a":9007199254740993123,"a":1.0}', "#tool-input"],
        ["text.diff", "first\n<img src=x onerror=alert(1)>", "#tool-input"],
        ["codec.transform", "SGVsbG8=", "#tool-input"],
        ["time.convert", "1767225600", "#time-input"],
      ]
    ) {
      assert.equal(await mount({ toolId, input, isCurrent: () => live }), true, toolId);
      const root = document.querySelector(".smart-selection-workbench");
      assert.ok(root && !root.hidden);
      assert.equal(root.querySelector(selector)?.value, input);
      assert.equal(root.querySelector("img"), null);
      assert.equal(document.querySelector("#selection").textContent, "preview");
      if (toolId === "json.format") {
        assert.ok(root.querySelector("#json-result-tree"));
        const editor = root.querySelector(selector);
        editor.value = '{"edited":1}';
        editor.dispatchEvent(new win.Event("input", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 220));
        assert.ok(root.querySelector("#json-result-tree").textContent.includes("edited"));
        const copy = root.querySelector("#tool-copy");
        assert.equal(copy.disabled, false);
        copy.click();
        assert.equal(clipboardCalls, 1);
        const notification = root.querySelector(".workbench-toast");
        unmount();
        rejectClipboard(new Error("simulated delayed failure"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(fallbackCalls, 0);
        assert.equal(notification.textContent, "");
      }
      if (toolId === "time.convert") {
        assert.equal(intervals.size, 1);
        assert.equal(mediaListeners.size, 1);
        assert.equal(pointerListeners.size, 1);
      }
      unmount();
      assert.equal(document.querySelector(".smart-selection-workbench"), null);
      assert.equal(document.querySelectorAll("head link").length, 0);
      assert.equal(document.body.hasAttribute("data-tool-id"), false);
      assert.equal(document.title, "selection");
      assert.equal(intervals.size, 0);
      assert.equal(mediaListeners.size, 0);
      assert.equal(pointerListeners.size, 0);
    }
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(
      await BrowserToolboxToolRuntime.copyText("cancelled", { signal: aborted.signal }),
      false,
    );
    assert.equal(clipboardCalls, 1);
    const ordinaryCopy = BrowserToolboxToolRuntime.copyText("ordinary tool");
    assert.equal(clipboardCalls, 2);
    rejectClipboard(new Error("simulated ordinary failure"));
    assert.equal(await ordinaryCopy, true);
    assert.equal(fallbackCalls, 1);
    assert.ok(
      requests.every(({ url, signal }) =>
        url === "chrome-extension://test/pages/tools/index.html" && signal
      ),
    );
    const originalFocus = win.HTMLTextAreaElement.prototype.focus;
    win.HTMLTextAreaElement.prototype.focus = function (...args) {
      if (
        this.closest(".smart-selection-workbench") &&
        !this.closest(".smart-selection-workbench").hidden
      ) live = false;
      return originalFocus.apply(this, args);
    };
    assert.equal(
      await mount({ toolId: "json.format", input: '{"cancelled":true}', isCurrent: () => live }),
      false,
    );
    assert.equal(document.querySelector(".smart-selection-workbench"), null);
    win.HTMLTextAreaElement.prototype.focus = originalFocus;
    live = true;
    delayFetch = true;
    const entered = new Promise((resolve) => enteredFetch = resolve);
    const pending = mount({ toolId: "json.format", input: "cancelled", isCurrent: () => live });
    await entered;
    live = false;
    unmount();
    resolveFetch();
    assert.equal(await pending, false);
    assert.equal(document.querySelector(".smart-selection-workbench"), null);
    assert.equal(document.querySelector("#selection").textContent, "preview");
  } finally {
    module?.unmountSelectionWorkbench();
    for (const [name, descriptor] of [...saved].reverse()) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    dom.window.close();
  }
});
