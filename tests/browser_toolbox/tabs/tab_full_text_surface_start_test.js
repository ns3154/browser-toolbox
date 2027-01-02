// SPDX-License-Identifier: GPL-3.0-or-later
// 不启动浏览器，以合成私有端口验证真实页面启动、取消和旧代次清理。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const html = await Deno.readTextFile(
  new URL("../../../pages/tab_full_text_search.html", import.meta.url),
);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(test) {
  for (let index = 0; index < 200; index++) {
    if (test()) return;
    await tick();
  }
  throw new Error("合成端口状态未到达");
}

Deno.test("启动中可停止，迟到回复不影响新启动，失败不复活旧结果", async () => {
  const dom = new JSDOM(html, {
    url: "https://fixture.invalid/pages/tab_full_text_search.html",
    pretendToBeVisual: true,
  });
  const doc = dom.window.document;
  doc.elementFromPoint = () => null;
  const listeners = [], calls = [], oldValues = new Map();
  let mode = "hold", deferredAck = null, oldStart = null;
  const push = (message) => listeners.forEach((listener) => listener(message));
  const page = {
    pageId: "p",
    attemptId: 1,
    windowOrder: 0,
    tabOrder: 0,
    title: "合成页",
    status: "pending",
    blocks: [],
    matchCount: 0,
  };
  const started = { sessionId: "s1", generation: 1, pages: [page] };
  const port = {
    onMessage: { addListener: (listener) => listeners.push(listener) },
    onDisconnect: { addListener() {} },
    disconnect() {},
    postMessage(request) {
      calls.push(request);
      if (request.action === "init") {
        return queueMicrotask(() =>
          push({
            id: request.id,
            ok: true,
            value: { scopes: ["current"], hasSourceWindow: true, hasSelected: false },
          })
        );
      }
      if (request.action === "start") {
        if (mode === "fail") {
          return queueMicrotask(() => push({ id: request.id, ok: false, code: "DISABLED" }));
        }
        if (mode === "immediate") {
          return queueMicrotask(() => push({ id: request.id, ok: true, value: started }));
        }
        oldValues.set(request.id, started);
        return;
      }
      if (request.action === "cancelStart") {
        if (mode === "hold") {
          oldStart = request.requestId;
          deferredAck = request.id;
          return queueMicrotask(() =>
            push({ id: request.requestId, ok: false, code: "CANCELLED" })
          );
        }
        if (mode === "ack-first") {
          return queueMicrotask(() => push({ id: request.id, ok: true, value: {} }));
        }
        if (mode === "race") {
          return queueMicrotask(() => {
            push({ id: request.requestId, ok: true, value: started });
            push({ id: request.id, ok: false, code: "NOT_FOUND" });
          });
        }
      }
      queueMicrotask(() => push({ id: request.id, ok: true, value: {} }));
    },
  };
  const globals = {
    window: dom.window,
    document: doc,
    chrome: { extension: { inIncognitoContext: false }, runtime: { connect: () => port } },
    BrowserToolboxI18n: { message: (key) => key, applyStoredLocale: async () => {} },
    BrowserToolboxTheme: { applyStoredTheme: async () => {}, watchTheme() {} },
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  };
  const original = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const submit = () =>
    doc.querySelector("#search-form").dispatchEvent(
      new dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  try {
    await import("../../../pages/tab_full_text_search/tab_full_text_search.js?surface-start-test");
    await waitFor(() =>
      calls.some((item) => item.action === "init") &&
      doc.querySelector("#search-scope").value === "current" &&
      !doc.querySelector("#search-submit").disabled
    );
    doc.querySelector("#search-query").value = "synthetic";
    submit();
    await waitFor(() => calls.some((item) => item.action === "start"));
    const firstId = calls.find((item) => item.action === "start").id;
    assert.equal(doc.body.dataset.sessionState, "starting");
    assert.equal(doc.querySelector("#search-stop").hidden, false);
    assert.equal(doc.querySelector("#search-stop").disabled, false);
    doc.querySelector("#search-stop").click();
    await waitFor(() => doc.body.dataset.sessionState === "stopped");
    assert(calls.some((item) => item.action === "cancelStart" && item.requestId === firstId));
    assert.equal(doc.querySelector("#matched-pages").children.length, 0);

    // 上一次取消回执仍在路上，新启动的停止不能被它禁用。
    mode = "race";
    submit();
    await waitFor(() => calls.filter((item) => item.action === "start").length === 2);
    const secondId = calls.filter((item) => item.action === "start")[1].id;
    assert.notEqual(firstId, secondId);
    assert.equal(doc.querySelector("#search-stop").disabled, false);
    doc.querySelector("#search-stop").click();
    await waitFor(() => calls.some((item) => item.action === "cancel" && item.sessionId === "s1"));
    await waitFor(() =>
      doc.body.dataset.sessionState === "stopped" && !doc.querySelector("#search-submit").disabled
    );
    push({ id: deferredAck, ok: true, value: {} });
    push({ id: oldStart, ok: true, value: oldValues.get(oldStart) });
    await tick();
    assert.equal(doc.body.dataset.sessionState, "stopped");
    assert.equal(doc.querySelector("#matched-pages").children.length, 0);

    // 旧结果曾经可见，但确认开始新搜索后，枚举失败也不能显示旧内容。
    mode = "immediate";
    submit();
    await waitFor(() => doc.body.dataset.sessionState === "searching");
    push({
      type: "pageResult",
      sessionId: "s1",
      generation: 1,
      page: {
        ...page,
        status: "complete",
        matchCount: 1,
        blocks: [{
          blockId: "b",
          hitIds: ["h"],
          snippets: [{ text: "synthetic", spans: [{ start: 0, end: 4, hitId: "h" }] }],
        }],
      },
    });
    assert.equal(doc.querySelectorAll(".result-block").length, 1);
    mode = "fail";
    submit();
    await waitFor(() => doc.body.dataset.sessionState === "idle");
    assert.equal(doc.querySelectorAll(".result-block").length, 0);
    assert.equal(doc.querySelector("#preview-excerpts").disabled, true);
    assert.equal(doc.querySelector("#search-message").textContent, "tabFullTextReasonDisabled");

    // 取消回执先到、启动回执仍未到时，不能重复发送取消。
    mode = "ack-first";
    submit();
    await waitFor(() => doc.body.dataset.sessionState === "starting");
    const latestStart = calls.filter((item) => item.action === "start").at(-1).id;
    doc.querySelector("#search-stop").click();
    await tick();
    const cancelCount = calls.filter((item) => item.action === "cancelStart").length;
    assert.equal(doc.querySelector("#search-stop").disabled, true);
    doc.querySelector("#search-stop").click();
    assert.equal(calls.filter((item) => item.action === "cancelStart").length, cancelCount);
    push({ id: latestStart, ok: false, code: "CANCELLED" });
    await waitFor(() => doc.body.dataset.sessionState === "stopped");
  } finally {
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    dom.window.close();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

// 可控制页面的可见性、原生焦点和认证回复，不接触真实浏览器会话。
async function focusFixture(name, { focused = true, visible = true, delayed = false } = {}) {
  const dom = new JSDOM(html, {
    url: "https://fixture.invalid/pages/tab_full_text_search.html",
    pretendToBeVisual: true,
  });
  const doc = dom.window.document, listeners = [], calls = [];
  let hasFocus = focused, visibility = visible ? "visible" : "hidden", respondInit, disconnect;
  let clipboardReads = 0, nativeWindowFocusCalls = 0;
  doc.hasFocus = () => hasFocus;
  doc.elementFromPoint = () => null;
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      readText() {
        clipboardReads++;
        return Promise.resolve("");
      },
      writeText() {
        return Promise.resolve();
      },
    },
  });
  dom.window.focus = () => {
    nativeWindowFocusCalls++;
  };
  const push = (message) => listeners.forEach((listener) => listener(message));
  const port = {
    onMessage: { addListener: (listener) => listeners.push(listener) },
    onDisconnect: {
      addListener: (listener) => {
        disconnect = listener;
      },
    },
    disconnect() {},
    postMessage(request) {
      calls.push(request);
      if (request.action === "init") {
        respondInit = () =>
          push({
            id: request.id,
            ok: true,
            value: { scopes: ["current"], hasSourceWindow: true, hasSelected: false },
          });
        if (!delayed) queueMicrotask(respondInit);
      } else queueMicrotask(() => push({ id: request.id, ok: true, value: {} }));
    },
  };
  const globals = {
    window: dom.window,
    document: doc,
    navigator: dom.window.navigator,
    chrome: { extension: { inIncognitoContext: false }, runtime: { connect: () => port } },
    BrowserToolboxI18n: { message: (key) => key, applyStoredLocale: async () => {} },
    BrowserToolboxTheme: { applyStoredTheme: async () => {}, watchTheme() {} },
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  };
  const original = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  await import(`../../../pages/tab_full_text_search/tab_full_text_search.js?focus-test-${name}`);
  await waitFor(() => Boolean(respondInit));
  return {
    doc,
    dom,
    calls,
    push,
    release: () => respondInit(),
    disconnect: () => disconnect(),
    state({ focus = hasFocus, visible: shown = visibility === "visible" } = {}) {
      hasFocus = focus;
      visibility = shown ? "visible" : "hidden";
    },
    assertNoSideEffects() {
      assert.equal(calls.some((item) => item.action === "start"), false, "未提交时不能搜索");
      assert.equal(clipboardReads, 0, "不能读取剪贴板");
      assert.equal(nativeWindowFocusCalls, 0, "不能强制激活窗口");
    },
    close() {
      dom.window.dispatchEvent(new dom.window.Event("pagehide"));
      dom.window.close();
      for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

Deno.test("新建可用结果页聚焦空查询且复用不夺走已有焦点", async () => {
  const h = await focusFixture("first");
  try {
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    const query = h.doc.querySelector("#search-query"),
      scope = h.doc.querySelector("#search-scope");
    assert.equal(query.value, "");
    assert.equal(h.doc.activeElement, query, "首次就绪应聚焦查询框");
    query.value = "合成查询";
    scope.focus();
    h.push({ type: "selectionOffered", count: 2 });
    h.dom.window.dispatchEvent(new h.dom.window.Event("focus"));
    assert.equal(h.doc.activeElement, scope, "复用和回到页面不得重置焦点");
    assert.equal(query.value, "合成查询", "复用不得重置查询");
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
});

Deno.test("后台加载不提前取消，成功就绪后等待可见及真实焦点", async () => {
  let h = await focusFixture("staged", { focused: false, visible: false, delayed: true });
  try {
    h.doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
    h.dom.window.dispatchEvent(new h.dom.window.Event("blur"));
    h.state({ focus: true, visible: true });
    h.release();
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    assert.equal(
      h.doc.activeElement,
      h.doc.querySelector("#search-query"),
      "后台加载不能取消新页首次机会",
    );
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
  h = await focusFixture("deferred", { focused: false, visible: false });
  try {
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    assert.notEqual(h.doc.activeElement, h.doc.querySelector("#search-query"));
    h.state({ focus: false, visible: true });
    h.doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
    assert.notEqual(
      h.doc.activeElement,
      h.doc.querySelector("#search-query"),
      "尚无真实焦点时不能聚焦",
    );
    h.state({ focus: true });
    h.dom.window.dispatchEvent(new h.dom.window.Event("focus"));
    assert.equal(h.doc.activeElement, h.doc.querySelector("#search-query"), "短期焦点到达后应聚焦");
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
});

Deno.test("已有焦点、用户切离及断连后不夺取焦点", async () => {
  let h = await focusFixture("existing", { delayed: true });
  try {
    const scope = h.doc.querySelector("#search-scope");
    scope.focus();
    h.release();
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    assert.equal(h.doc.activeElement, scope, "初始化期间已有焦点应保留");
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
  h = await focusFixture("previous-focus", { delayed: true });
  try {
    const scope = h.doc.querySelector("#search-scope");
    scope.focus();
    scope.blur();
    h.release();
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    assert.notEqual(
      h.doc.activeElement,
      h.doc.querySelector("#search-query"),
      "已经切过焦点不能补抢",
    );
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
  h = await focusFixture("blur", { focused: false });
  try {
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    h.dom.window.dispatchEvent(new h.dom.window.Event("blur"));
    h.state({ focus: true });
    h.dom.window.dispatchEvent(new h.dom.window.Event("focus"));
    assert.notEqual(
      h.doc.activeElement,
      h.doc.querySelector("#search-query"),
      "切离后不能重新聚焦",
    );
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
  h = await focusFixture("disconnected", { focused: false });
  try {
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    h.disconnect();
    h.state({ focus: true });
    h.dom.window.dispatchEvent(new h.dom.window.Event("focus"));
    assert.notEqual(
      h.doc.activeElement,
      h.doc.querySelector("#search-query"),
      "断连后不能重新聚焦",
    );
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
});

Deno.test("后台页超过首次短期窗口后激活不能补抢焦点", async () => {
  const h = await focusFixture("background", { focused: false, visible: false });
  try {
    await waitFor(() => !h.doc.querySelector("#search-submit").disabled);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    h.state({ focus: true, visible: true });
    h.doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
    h.dom.window.dispatchEvent(new h.dom.window.Event("focus"));
    assert.notEqual(h.doc.activeElement, h.doc.querySelector("#search-query"));
    h.assertNoSideEffects();
  } finally {
    h.close();
  }
});
