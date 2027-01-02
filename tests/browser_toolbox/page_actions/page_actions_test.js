// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/i18n.js";
import { openPageAction } from "../../../background_scripts/browser_toolbox/page_actions/page_actions.js";

function fixture() {
  const source = { id: 7, windowId: 8, url: "https://example.test/topic", incognito: false };
  const state = {
    ready: true,
    allowed: true,
    focused: true,
    executed: [],
    context: { documentId: "popup-a", incognito: false },
    request: { handler: "browserToolbox.pageAction", action: "tables", documentId: "tab-a" },
    tab: { ...source, active: true },
    frame: { documentId: "tab-a" },
    entry: { source, invalid: false, expires: Date.now() + 5000 },
  };
  const services = {
    origin: {
      popups: new Map([["popup-a", state.entry]]),
      popupContext: () => state.context,
      popupFocused: () => state.focused,
    },
    capture: {
      current: () => ({ tab: state.tab, frame: state.frame }),
      async execute(ref, input) {
        assert.deepEqual(ref, { tabId: 7, documentId: "tab-a" });
        state.executed.push(input);
        if (input.files) await state.afterFiles?.();
        return state.ready;
      },
    },
    repository: {
      getEffectiveSettings: () => ({
        tools: { enabled: state.allowed },
        effectiveModules: { enabled: state.session !== false },
        general: { language: "zh_TW", theme: "slate" },
      }),
    },
  };
  state.run = () => openPageAction(state.request, {}, services);
  return state;
}

Deno.test("三项网页工具严格选择各自的静态文件和语言，弹窗只能成功使用一次", async () => {
  for (const action of ["tables", "images", "highlight"]) {
    const f = fixture();
    f.request.action = action;
    assert.deepEqual(await f.run(), { ok: true });
    assert.equal(f.executed.length, 2);
    const [registration, call] = f.executed;
    assert.equal(
      registration.files.at(-1),
      "content_scripts/browser_toolbox/page_actions/page_" + action + ".js",
    );
    assert.equal(
      registration.files.includes("lib/browser_toolbox/tools/zip.js"),
      action === "images",
    );
    assert.equal(registration.files.includes("pages/tools/table_tool.js"), action === "tables");
    assert.equal(registration.files[0], "lib/browser_toolbox/shared/theme.js");
    assert.equal(
      registration.files.includes("content_scripts/browser_toolbox/page_actions/highlight_input.js"),
      action === "highlight",
    );
    assert.equal(call.args[1], action);
    assert.equal(call.args[2], "slate");
    assert.equal(call.args[3].pageActionTables, "擷取表格");
    assert.equal(call.args[3].languageTag, "zh-TW");
    assert.equal(call.args[3].toolJsonFormat, undefined);
    assert.equal((await f.run()).ok, false);
    assert.equal(f.executed.length, 2);
  }
});

Deno.test("非原生弹窗、隐私环境、会话暂停、伪造参数、过期来源和同址重载均不注入", async () => {
  for (
    const change of [
      (f) => f.context = null,
      (f) => f.context.incognito = true,
      (f) => f.context.documentId = "popup-b",
      (f) => f.focused = false,
      (f) => f.allowed = false,
      (f) => f.session = false,
      (f) => f.entry.expires = 0,
      (f) => f.request.action = "__proto__",
      (f) => f.request.action = "toString",
      (f) => f.request.files = [],
      (f) => f.request.tabId = 9,
      (f) => f.frame.documentId = "tab-b",
      (f) => f.tab.active = false,
      (f) => f.tab.incognito = true,
      (f) => f.tab.hidden = true,
      (f) => f.tab.pendingUrl = f.tab.url,
      (f) => f.tab.windowId = 9,
      (f) => f.tab.url += "#different",
    ]
  ) {
    const f = fixture();
    change(f);
    assert.equal((await f.run()).ok, false);
    assert.equal(f.executed.length, 0);
  }
});

Deno.test("模块载入期间重验权限、导航和焦点，同一弹窗并发点击只打开一次", async () => {
  for (
    const change of [
      (f) => f.entry.invalid = true,
      (f) => f.frame.documentId = "tab-b",
      (f) => f.allowed = false,
      (f) => f.focused = false,
      (f) => f.context = null,
    ]
  ) {
    const f = fixture();
    f.afterFiles = () => change(f);
    assert.equal((await f.run()).ok, false);
    assert.equal(f.executed.length, 1);
  }
  const f = fixture();
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(f.executed.length, 2);
});

Deno.test("封闭面板可重复切换，输入不交给 Vimium，Escape、站点禁用和页面离开释放会话", async () => {
  const dom = new JSDOM("<!doctype html><body><button id=previous>网页</button>", {
    url: "https://example.test/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window: w } = dom;
  const read = (file) => Deno.readTextFile(new URL("../../../" + file, import.meta.url));
  try {
    const listeners = new Set();
    w.chrome = {
      runtime: {
        onMessage: {
          addListener: (fn) => listeners.add(fn),
          removeListener: (fn) => listeners.delete(fn),
        },
      },
    };
    w.matchMedia = () => new w.EventTarget();
    for (
      const file of [
        "lib/handler_stack.js",
        "lib/browser_toolbox/shared/theme.js",
        "content_scripts/browser_toolbox/page_actions/page_actions.js",
      ]
    ) {
      const script = await read(file);
      const { Script } = await import("node:vm");
      new Script(script).runInContext(dom.getInternalVMContext());
    }
    const opened = [];
    w.BrowserToolboxPageHighlight = {
      open(ctx) {
        opened.push(ctx);
        ctx.root.append(w.document.createElement("input"));
      },
    };
    const previous = w.document.querySelector("#previous");
    const open = () =>
      w.BrowserToolboxPageActions.open("highlight", "slate", {
        pageActionHighlight: "高亮",
        close: "关闭",
        label: "共 {count} 处",
      });
    previous.focus();
    assert.equal(await open(), true);
    const first = opened[0];
    assert.equal(first.message("label", { count: 3 }), "共 3 处");
    assert.equal(first.host.shadowRoot, null);
    assert.equal(w.document.activeElement, first.host);
    assert.equal(w.handlerStack.stack.length, 1);
    const pass = w.handlerStack.stack[0].keydown;
    assert.equal(pass({ target: first.host }), w.handlerStack.passEventToPage);
    assert.equal(pass({ target: previous }), w.handlerStack.continueBubbling);
    assert.equal(await open(), true);
    assert.equal(first.signal.aborted, true);
    assert.equal(listeners.size, 1);
    const input = opened[1].root.querySelector("input");
    input.dispatchEvent(
      new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }),
    );
    assert.equal(opened[1].signal.aborted, false);
    input.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(opened[1].signal.aborted, true);
    assert.equal(w.document.activeElement, previous);
    assert.equal(w.handlerStack.stack.length, 0);
    assert.equal(listeners.size, 0);
    await open();
    for (const listener of listeners) listener({ type: "browserToolbox.settingsChanged" });
    assert.equal(opened[2].host.isConnected, false);
    await open();
    w.dispatchEvent(new w.Event("pagehide"));
    assert.equal(opened[3].signal.aborted, true);
    assert.equal(listeners.size, 0);
    // 没有自定义首选焦点的工具也不能在异步挂载后覆盖用户的选择。
    const other = w.document.createElement("input");
    w.document.body.append(other);
    previous.focus();
    const pending = open();
    other.focus();
    assert.equal(await pending, true);
    assert.equal(w.document.activeElement, other);
    opened[4].close();
    assert.equal(w.document.activeElement, other);
    // 即使可见性事件还没送达，工具返回时也要检查页面是否已隐藏。
    const hidden = open();
    Object.defineProperty(w.document, "hidden", { value: true, configurable: true });
    assert.equal(await hidden, false);
    assert.equal(opened[5].signal.aborted, true);
    assert.equal(listeners.size, 0);
    assert.equal(w.handlerStack.stack.length, 0);
  } finally {
    w.close();
  }
});
