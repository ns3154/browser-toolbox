// SPDX-License-Identifier: GPL-3.0-or-later
// 用合成私有端口测试真实结果页，不启动浏览器，也不使用真实页面内容。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const html = await Deno.readTextFile(
  new URL("../../../pages/tab_full_text_search.html", import.meta.url),
);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let fixtureNumber = 0;
async function waitFor(test) {
  for (let i = 0; i < 300; i++) {
    if (test()) return;
    await tick();
  }
  throw new Error("交接状态未到达");
}

async function fixture({ scopes = ["current", "all", "selected"] } = {}) {
  const dom = new JSDOM(html, { url: "https://fixture.invalid/", pretendToBeVisual: true });
  const doc = dom.window.document;
  doc.elementFromPoint = () => null;
  let revealedQuery = 0;
  doc.querySelector("#search-label").scrollIntoView = () => revealedQuery++;
  for (const dialog of doc.querySelectorAll("dialog")) {
    dialog.showModal = () => dialog.open = true;
    dialog.close = () => dialog.open = false;
  }
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => {} },
  });
  const listeners = [], disconnects = [], calls = [], held = new Map();
  let disconnected = false, claimValue = null, holdAck = false, holdStart = false;
  const push = (message) => listeners.forEach((listener) => listener(message));
  const reply = (request, value = {}) =>
    queueMicrotask(() => push({ id: request.id, ok: true, value }));
  const page = {
    pageId: "page",
    attemptId: 1,
    windowOrder: 0,
    tabOrder: 0,
    title: "合成页",
    status: "pending",
    blocks: [],
    matchCount: 0,
  };
  const port = {
    onMessage: { addListener: (listener) => listeners.push(listener) },
    onDisconnect: { addListener: (listener) => disconnects.push(listener) },
    disconnect() {
      if (disconnected) return;
      disconnected = true;
      disconnects.forEach((listener) => listener());
    },
    postMessage(request) {
      calls.push(request);
      if (request.action === "init") return reply(request, { scopes, hasSourceWindow: true });
      if (request.action === "claimHandoff") return reply(request, claimValue);
      if (request.action === "ackHandoff" && holdAck) {
        held.set("ack", request);
        return;
      }
      if (request.action === "start") {
        const value = {
          sessionId: `s${calls.filter((item) => item.action === "start").length}`,
          generation: 1,
          pages: [page],
        };
        if (holdStart) held.set("start", { request, value });
        else reply(request, value);
        return;
      }
      if (request.action === "extract") {
        return reply(request, {
          previewId: "preview",
          markdown: "> 合成\n",
          validBlockIds: request.blockIds,
          failures: [],
        });
      }
      if (request.action === "confirmExtract") {
        return reply(request, { markdown: "> 合成\n", validBlockIds: ["block"], failures: [] });
      }
      reply(request);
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
  await import(`../../../pages/tab_full_text_search/tab_full_text_search.js?handoff-ui-${++fixtureNumber}`);
  await waitFor(() => calls.some((item) => item.action === "helloHandoff"));
  return {
    doc,
    dom,
    calls,
    held,
    push,
    port,
    query: doc.querySelector("#search-query"),
    scope: doc.querySelector("#search-scope"),
    banner: doc.querySelector("#handoff-offer"),
    async offer(query, { autoStart = true, requestId = "offer", ms = 20000 } = {}) {
      const expiresAt = Date.now() + ms;
      claimValue = { query, autoStart, expiresAt };
      push({ type: "handoffOffered", requestId, expiresAt });
      await tick();
    },
    setHoldAck(value) {
      holdAck = value;
    },
    claimedValue() {
      return claimValue;
    },
    queryRevealCount() {
      return revealedQuery;
    },
    setHoldStart(value) {
      holdStart = value;
    },
    releaseAck(ok = true) {
      const request = held.get("ack");
      assert(request);
      held.delete("ack");
      push(
        ok
          ? { id: request.id, ok: true, value: {} }
          : { id: request.id, ok: false, code: "RESULT_UNKNOWN" },
      );
    },
    releaseStart() {
      const item = held.get("start");
      assert(item);
      held.delete("start");
      push({ id: item.request.id, ok: true, value: item.value });
    },
    start(query, scope = "current") {
      doc.querySelector("#search-query").value = query;
      doc.querySelector("#search-scope").value = scope;
      doc.querySelector("#search-form").dispatchEvent(
        new dom.window.Event("submit", {
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    complete() {
      const count = calls.filter((item) => item.action === "start").length;
      push({
        type: "pageResult",
        sessionId: `s${count}`,
        generation: 1,
        page: {
          ...page,
          status: "complete",
          matchCount: 1,
          blocks: [{
            blockId: "block",
            hitIds: ["hit"],
            snippets: [{ text: "合成", spans: [{ start: 0, end: 2, hitId: "hit" }] }],
          }],
        },
      });
    },
    close() {
      dom.window.dispatchEvent(new dom.window.Event("pagehide"));
      port.disconnect();
      dom.window.close();
      for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

Deno.test("空结果冲突前先 ACK，旧全部范围不影响当前窗口自动搜索", async () => {
  const f = await fixture();
  try {
    assert(
      f.calls.findIndex((x) => x.action === "init") <
        f.calls.findIndex((x) => x.action === "helloHandoff"),
    );
    f.start("旧词", "all");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.body.dataset.sessionState === "complete");
    f.setHoldAck(true);
    await f.offer("新短语");
    await waitFor(() => f.held.has("ack"));
    assert.equal(f.query.value, "旧词");
    assert.equal(f.scope.value, "all");
    assert.equal(f.calls.filter((x) => x.action === "start").length, 1);
    assert.equal(f.banner.dataset.state, "receiving");
    f.releaseAck();
    await waitFor(() => f.calls.filter((x) => x.action === "start").length === 2);
    assert.equal(f.query.value, "新短语");
    assert.equal(f.scope.value, "current");
    assert.deepEqual(f.calls.filter((x) => x.action === "start").at(-1).scope, "current");
    assert.equal(f.calls.filter((x) => x.action === "claimHandoff").length, 1);
    assert.equal(f.calls.filter((x) => x.action === "ackHandoff").length, 1);
    const order = f.calls.map((x) => x.action);
    assert(order.indexOf("helloHandoff") < order.indexOf("claimHandoff"));
    assert(order.indexOf("claimHandoff") < order.indexOf("ackHandoff"));
    assert(order.indexOf("ackHandoff") < order.lastIndexOf("start"));
  } finally {
    f.close();
  }
});

Deno.test("已导出但仍勾选时保留原查询、范围、勾选和打开的预览", async () => {
  const f = await fixture();
  try {
    f.start("旧词", "all");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
    const check = f.doc.querySelector('[data-role="select-block"]');
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.doc.querySelector("#preview-excerpts").click();
    await waitFor(() => f.doc.querySelector("#extract-content").value);
    f.doc.querySelector('[data-action="copy-extract"]').click();
    await waitFor(() => f.doc.querySelector("#extract-status").textContent === "tabFullTextCopied");
    await f.offer("不应覆盖的新词");
    assert.equal(f.banner.parentElement, f.doc.querySelector("#extract-dialog"));
    assert.equal(f.banner.dataset.state, "offered");
    assert.equal(f.calls.filter((x) => x.action === "claimHandoff").length, 0);
    f.doc.querySelector('[data-action="keep-handoff"]').click();
    await waitFor(() => f.calls.some((x) => x.action === "rejectHandoff"));
    assert.equal(f.query.value, "旧词");
    assert.equal(f.scope.value, "all");
    assert.equal(check.checked, true);
    assert.equal(f.doc.querySelector("#extract-dialog").open, true);
    assert.equal(f.doc.querySelector("#extract-content").value, "> 合成\n");
    assert.equal(f.doc.querySelector("#matched-pages").querySelectorAll(".result-block").length, 1);
  } finally {
    f.close();
  }
});

Deno.test("正在搜索可明确替换，ACK 前不取消或启动", async () => {
  const f = await fixture();
  try {
    f.start("旧词");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.setHoldAck(true);
    await f.offer("新词");
    assert.equal(f.banner.dataset.state, "offered");
    assert.equal(f.doc.querySelector('[data-action="accept-handoff"]').disabled, false);
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.held.has("ack"));
    assert.equal(f.calls.filter((x) => x.action === "start").length, 1);
    assert.equal(f.calls.filter((x) => x.action === "cancel").length, 0);
    f.releaseAck();
    await waitFor(() => f.calls.filter((x) => x.action === "start").length === 2);
    assert.equal(f.calls.filter((x) => x.action === "start").at(-1).scope, "current");
  } finally {
    f.close();
  }
});

Deno.test("多行原文保留，组字 Enter 不搜索，确认后 Enter 才提交", async () => {
  const f = await fixture();
  try {
    const text = '{\r\n  "value": 1\r\n}';
    await f.offer(text, { autoStart: true });
    await waitFor(() => f.calls.some((x) => x.action === "ackHandoff"));
    await waitFor(() => f.banner.hidden);
    assert.equal(f.query.tagName, "TEXTAREA");
    assert.equal(f.query.getAttribute("role"), "searchbox");
    assert.equal(f.query.getAttribute("aria-multiline"), "true");
    assert.equal(f.query.labels[0]?.id, "search-label");
    assert(f.query.getAttribute("aria-describedby").includes("handoff-rules"));
    assert.equal(f.query.value, '{\n  "value": 1\n}');
    assert.equal(f.query.rows, 3);
    assert.equal(f.queryRevealCount(), 1);
    assert.equal(f.doc.querySelector("#handoff-rules").hidden, false);
    assert.equal(f.calls.filter((x) => x.action === "start").length, 0);
    const shifted = new f.dom.window.KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    f.query.dispatchEvent(shifted);
    assert.equal(shifted.defaultPrevented, false);
    f.query.dispatchEvent(new f.dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    f.query.dispatchEvent(
      new f.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    assert.equal(f.calls.filter((x) => x.action === "start").length, 0);
    f.query.dispatchEvent(new f.dom.window.CompositionEvent("compositionend", { bubbles: true }));
    f.query.dispatchEvent(
      new f.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await waitFor(() => f.calls.some((x) => x.action === "start"));
    assert.equal(f.calls.find((x) => x.action === "start").query, text);
    assert.equal(f.doc.querySelector("#handoff-rules").hidden, true);
    assert.equal(f.query.getAttribute("aria-describedby"), "search-message");
  } finally {
    f.close();
  }
});

Deno.test("分类复用共享规则：错误码自动搜索，网址与长文本等待手工确认", async () => {
  for (
    const [query, expectedAuto] of [
      ["[429]", true],
      ["https://example.org/a", false],
      ["abcdef ".repeat(20).trim(), false],
    ]
  ) {
    const f = await fixture();
    try {
      assert.equal(f.query.getAttribute("aria-describedby"), "search-message");
      await f.offer(query, { autoStart: true });
      await waitFor(() => f.calls.some((item) => item.action === "ackHandoff"));
      await waitFor(() => f.banner.hidden);
      if (expectedAuto) await waitFor(() => f.calls.some((item) => item.action === "start"));
      assert.equal(f.calls.some((item) => item.action === "start"), expectedAuto);
      assert.equal(f.doc.querySelector("#handoff-rules").hidden, expectedAuto);
      assert.equal(
        f.query.getAttribute("aria-describedby"),
        expectedAuto ? "search-message" : "search-message handoff-rules",
      );
      if (expectedAuto) {
        f.push({ type: "handoffOffered", requestId: "offer", expiresAt: Date.now() + 20000 });
        await tick();
        assert.equal(f.calls.filter((item) => item.action === "claimHandoff").length, 1);
        assert.equal(f.calls.filter((item) => item.action === "start").length, 1);
      } else {
        f.query.value = "普通搜索";
        f.query.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
        assert.equal(f.doc.querySelector("#handoff-rules").hidden, true);
        assert.equal(f.query.getAttribute("aria-describedby"), "search-message");
      }
    } finally {
      f.close();
    }
  }
});

Deno.test("复杂文本经明确替换后仍需手动搜索，旧勾选未变时不重复确认", async () => {
  const f = await fixture();
  try {
    f.start("旧词", "all");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
    const check = f.doc.querySelector('[data-role="select-block"]');
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    await f.offer("第一行\n第二行", { autoStart: false });
    assert.equal(f.banner.dataset.state, "offered");
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.banner.hidden);
    assert.equal(f.calls.filter((x) => x.action === "start").length, 1);
    assert.equal(f.doc.querySelector('[data-role="select-block"]').checked, true);
    f.doc.querySelector("#search-form").dispatchEvent(
      new f.dom.window.Event("submit", {
        bubbles: true,
        cancelable: true,
      }),
    );
    await waitFor(() => f.calls.filter((x) => x.action === "start").length === 2);
    assert.equal(f.doc.querySelector("#replace-dialog").open, false);
  } finally {
    f.close();
  }
});

Deno.test("复杂文本选中项变化后提交须重新确认，六行以后滚动", async () => {
  const f = await fixture();
  try {
    f.start("旧词");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
    const check = f.doc.querySelector('[data-role="select-block"]');
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    await f.offer("一\n二\n三\n四\n五\n六\n七", { autoStart: false });
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.banner.hidden);
    assert.equal(f.query.rows, 6);
    check.checked = false;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.doc.querySelector("#search-form").dispatchEvent(
      new f.dom.window.Event("submit", {
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.equal(f.doc.querySelector("#replace-dialog").open, true);
    assert.equal(f.calls.filter((x) => x.action === "start").length, 1);
  } finally {
    f.close();
  }
});

Deno.test("接收后编辑范围又改回，先前替换许可不再沿用", async () => {
  const f = await fixture();
  try {
    f.start("旧词");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
    const check = f.doc.querySelector('[data-role="select-block"]');
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    await f.offer("第一行\n第二行", { autoStart: false });
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.banner.hidden);
    f.scope.value = "all";
    f.scope.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.scope.value = "current";
    f.scope.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.doc.querySelector("#search-form").dispatchEvent(
      new f.dom.window.Event("submit", {
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.equal(f.doc.querySelector("#replace-dialog").open, true);
    assert.equal(f.calls.filter((item) => item.action === "start").length, 1);
  } finally {
    f.close();
  }
});

Deno.test("已导出勾选在交接后重新选择或编辑查询，仍需重新确认", async () => {
  for (const mode of ["selection", "query"]) {
    const f = await fixture();
    try {
      f.start("旧词");
      await waitFor(() => f.doc.body.dataset.sessionState === "searching");
      f.complete();
      await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
      const check = f.doc.querySelector('[data-role="select-block"]');
      check.checked = true;
      check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      f.doc.querySelector("#preview-excerpts").click();
      await waitFor(() => f.doc.querySelector("#extract-content").value);
      f.doc.querySelector('[data-action="copy-extract"]').click();
      await waitFor(() =>
        f.doc.querySelector("#extract-status").textContent === "tabFullTextCopied"
      );
      f.doc.querySelector('[data-action="close-extract"]').click();
      await f.offer("第一行\n第二行", { autoStart: false });
      f.doc.querySelector('[data-action="accept-handoff"]').click();
      await waitFor(() => f.banner.hidden);
      if (mode === "selection") {
        check.checked = false;
        check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
        check.checked = true;
        check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
      } else {
        f.query.value += "改";
        f.query.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
      }
      f.doc.querySelector("#search-form").dispatchEvent(
        new f.dom.window.Event("submit", {
          bubbles: true,
          cancelable: true,
        }),
      );
      assert.equal(f.doc.querySelector("#replace-dialog").open, true);
      assert.equal(
        f.doc.querySelector("#replace-warning").textContent,
        "tabFullTextHandoffReplaceWarning",
      );
      assert.equal(f.calls.filter((item) => item.action === "start").length, 1);
    } finally {
      f.close();
    }
  }
});

Deno.test("过期与不可用当前范围都拒绝交接，未确认提示可关闭", async () => {
  for (const mode of ["expired", "missing-current"]) {
    const f = await fixture({ scopes: mode === "missing-current" ? ["all"] : undefined });
    try {
      if (mode === "expired") f.setHoldAck(true);
      await f.offer("新词", { ms: mode === "expired" ? 60 : 20000 });
      await waitFor(() => f.banner.dataset.state === "unconfirmed");
      assert.equal(f.calls.filter((item) => item.action === "start").length, 0);
      assert.equal(f.query.value, "");
      f.doc.querySelector('[data-action="dismiss-handoff"]').click();
      assert.equal(f.banner.hidden, true);
      if (mode === "expired" && f.held.has("ack")) {
        f.releaseAck();
        await tick();
        assert.equal(f.calls.filter((item) => item.action === "start").length, 0);
      }
    } finally {
      f.close();
    }
  }
});

Deno.test("拒绝或遗失 ACK 恢复旧输入，迟到回执与重复 offer 不启动", async () => {
  const f = await fixture();
  try {
    f.query.value = "待编辑旧词";
    f.query.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    f.scope.value = "all";
    f.setHoldAck(true);
    await f.offer("新词");
    assert.equal(f.banner.dataset.state, "offered");
    f.push({ type: "handoffOffered", requestId: "other", expiresAt: Date.now() + 20000 });
    await waitFor(() =>
      f.calls.some((x) => x.action === "rejectHandoff" && x.requestId === "other")
    );
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.held.has("ack"));
    f.doc.querySelector('[data-action="keep-handoff"]').click();
    await waitFor(() =>
      f.calls.some((x) => x.action === "rejectHandoff" && x.requestId === "offer")
    );
    assert.equal(f.claimedValue().query, "");
    assert.equal(f.query.value, "待编辑旧词");
    assert.equal(f.scope.value, "all");
    f.releaseAck();
    assert.equal(f.query.readOnly, false);
    assert.equal(f.doc.querySelector("#search-results").inert, false);
    await tick();
    assert.equal(f.calls.filter((x) => x.action === "start").length, 0);
    assert.equal(f.calls.filter((x) => x.action === "claimHandoff").length, 1);
  } finally {
    f.close();
  }
});

Deno.test("确认失败或断连显示未确认，不能开始扫描", async () => {
  for (const mode of ["failure", "disconnect", "failed-push"]) {
    const f = await fixture();
    try {
      f.setHoldAck(true);
      await f.offer("新词");
      await waitFor(() => f.held.has("ack"));
      if (mode === "failure") f.releaseAck(false);
      else if (mode === "disconnect") f.port.disconnect();
      else f.push({ type: "handoffFailed", requestId: "offer", code: "SOURCE_CHANGED" });
      await waitFor(() => f.banner.dataset.state === "unconfirmed");
      assert.equal(
        f.doc.querySelector("#handoff-status").textContent,
        "tabFullTextHandoffUnconfirmed",
      );
      assert.equal(f.calls.filter((x) => x.action === "start").length, 0);
      if (mode !== "disconnect") assert.equal(f.query.value, "");
      assert.equal(f.claimedValue().query, "");
      assert.equal(f.query.readOnly, mode === "disconnect");
      if (mode === "failed-push") {
        f.releaseAck();
        await tick();
        assert.equal(f.calls.filter((x) => x.action === "start").length, 0);
      }
    } finally {
      f.close();
    }
  }
});

Deno.test("预览弹窗中的交接断连后，未确认提示回到可见结果页", async () => {
  const f = await fixture();
  try {
    f.start("旧词");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
    const check = f.doc.querySelector('[data-role="select-block"]');
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.doc.querySelector("#preview-excerpts").click();
    await waitFor(() => f.doc.querySelector("#extract-content").value);
    f.setHoldAck(true);
    await f.offer("新词");
    assert.equal(f.banner.parentElement, f.doc.querySelector("#extract-dialog"));
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.held.has("ack"));
    f.port.disconnect();
    assert.equal(f.banner.dataset.state, "unconfirmed");
    assert.equal(f.banner.parentElement, f.doc.querySelector("#handoff-slot"));
    assert.equal(f.doc.querySelector("#extract-dialog").open, false);
    assert.equal(f.doc.querySelector("#extract-content").value, "");
    assert.equal(f.query.value, "");
    assert.equal(f.claimedValue().query, "");
    assert.equal(f.calls.filter((item) => item.action === "start").length, 1);
  } finally {
    f.close();
  }
});

Deno.test("接收回执在途时锁定预览，旧勾选变化后迟到 ACK 不启动", async () => {
  const f = await fixture();
  try {
    f.start("旧词");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
    const check = f.doc.querySelector('[data-role="select-block"]');
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.doc.querySelector("#preview-excerpts").click();
    await waitFor(() => f.doc.querySelector("#extract-content").value);
    f.setHoldAck(true);
    await f.offer("新词");
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.held.has("ack"));
    assert.equal(f.doc.querySelector("#extract-content").inert, true);
    assert.equal(f.doc.querySelector("#search-results").inert, true);
    assert.equal(f.doc.querySelector('[data-action="keep-handoff"]').disabled, false);
    const dialog = f.doc.querySelector("#extract-dialog");
    const keep = f.banner.querySelector('[data-action="keep-handoff"]');
    assert.equal(f.banner.parentElement, dialog);
    assert.equal(dialog.querySelector(".dialog-head").inert, true);
    assert.equal(dialog.querySelector("#extract-body").inert, true);
    assert.equal(dialog.querySelector("#extract-content").readOnly, true);
    assert.equal(f.query.readOnly, true);
    assert.equal(f.scope.disabled, true);
    for (let node = keep; node; node = node.parentElement) {
      assert.equal(node.hidden, false);
      assert.notEqual(node.inert, true);
    }
    check.checked = false;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    f.releaseAck();
    await waitFor(() => f.banner.dataset.state === "unconfirmed");
    assert.equal(f.query.value, "旧词");
    assert.equal(f.calls.filter((item) => item.action === "start").length, 1);
    assert.equal(f.claimedValue().query, "");
    assert.equal(dialog.open, true);
    assert.equal(dialog.querySelector("#extract-body").inert, false);
    assert.equal(dialog.querySelector("#extract-content").inert, false);
    assert.equal(dialog.querySelector("#extract-content").value, "> 合成\n");
    assert.equal(f.doc.querySelector("#search-results").inert, false);
  } finally {
    f.close();
  }
});

Deno.test("接收回执在途时旧输入变化又恢复，迟到 ACK 不得替换或启动", async () => {
  const f = await fixture();
  try {
    f.query.value = "旧词";
    f.setHoldAck(true);
    await f.offer("新词");
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.held.has("ack"));
    assert.equal(f.query.readOnly, true);
    // 人工派发已排队的输入，验证即使最终文本相同也不能沿用旧确认。
    for (const value of ["编辑中", "旧词"]) {
      f.query.value = value;
      f.query.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
    }
    f.releaseAck();
    await waitFor(() => f.banner.dataset.state === "unconfirmed");
    assert.equal(f.query.value, "旧词");
    assert.equal(f.query.readOnly, false);
    assert.equal(f.claimedValue().query, "");
    assert.equal(f.calls.filter((item) => item.action === "start").length, 0);
  } finally {
    f.close();
  }
});

Deno.test("保留冲突时恢复先前键盘焦点，不改变结果页滚动", async () => {
  const f = await fixture();
  try {
    f.start("旧词");
    await waitFor(() => f.doc.body.dataset.sessionState === "searching");
    f.complete();
    await waitFor(() => f.doc.querySelector('[data-role="select-block"]'));
    const check = f.doc.querySelector('[data-role="select-block"]');
    check.checked = true;
    check.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
    check.focus();
    f.doc.documentElement.scrollTop = 850;
    await f.offer("新词");
    assert.equal(f.banner.hidden, false);
    assert.equal(f.doc.activeElement, f.doc.querySelector('[data-action="keep-handoff"]'));
    f.doc.querySelector('[data-action="keep-handoff"]').click();
    assert.equal(f.doc.activeElement, check);
    assert.equal(f.doc.documentElement.scrollTop, 850);
    assert.equal(check.checked, true);
  } finally {
    f.close();
  }
});

Deno.test("去重缓存过载后暂拒，过期清理后可接收且旧交接不重放", async () => {
  const f = await fixture();
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    f.query.value = "正在编辑的旧稿";
    await f.offer("第一份", { requestId: "first", ms: 5000 });
    const oldExpiry = now + 5000;
    for (let i = 0; i < 256; i++) {
      f.push({ type: "handoffOffered", requestId: `overflow-${i}`, expiresAt: oldExpiry });
    }
    await waitFor(() =>
      f.calls.some((item) => item.action === "rejectHandoff" && item.requestId === "overflow-255")
    );
    assert.equal(f.banner.dataset.state, "offered");
    f.doc.querySelector('[data-action="keep-handoff"]').click();
    now += 36000;
    f.push({ type: "handoffOffered", requestId: "first", expiresAt: oldExpiry });
    assert.equal(f.calls.filter((item) => item.action === "claimHandoff").length, 0);
    await f.offer("最终短语", { requestId: "fresh", ms: 5000 });
    assert.equal(f.banner.dataset.state, "offered");
    f.doc.querySelector('[data-action="accept-handoff"]').click();
    await waitFor(() => f.calls.some((item) => item.action === "start"));
    assert.equal(f.calls.filter((item) => item.action === "claimHandoff").length, 1);
    assert.equal(f.calls.find((item) => item.action === "start").query, "最终短语");
  } finally {
    Date.now = originalNow;
    f.close();
  }
});
