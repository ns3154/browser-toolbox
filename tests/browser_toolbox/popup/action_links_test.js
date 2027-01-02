// SPDX-License-Identifier: GPL-3.0-or-later
// 仅使用内存 DOM、合成标签和浏览器 API 替身，不启动浏览器或触碰剪贴板。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createActionLinks } from "../../../pages/popup/action_links.js";
import { createLinkCopy } from "../../../pages/popup/link_copy.js";
import { visibleTab } from "../../../pages/tab_list/model.js";

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (...args) => {
      for (const fn of [...listeners]) fn(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("模拟界面未到达预期状态");
}

async function fixture(
  { incognito = false, context = false, tabPatch = {}, windows, realCopy = false,
    popupUrl = "https://popup.invalid/", savedPreferences = {},
    extensionScheme = "chrome-extension" } = {},
) {
  // action_links 作为兼容模块独立测试，使用其所需的最小结构而不耦合新版弹窗外壳。
  const html = `<!DOCTYPE html><html><body>
    <section id="browser-toolbox-universal">
      <div class="browser-toolbox-current-page-row">
        <span id="browser-toolbox-current-page-badge" hidden></span>
        <p id="browser-toolbox-current-page-title"></p>
      </div>
      <div class="browser-toolbox-format-row">
        <button type="button" data-link-format="url" aria-pressed="false" disabled></button>
        <button type="button" data-link-format="title" aria-pressed="false" disabled></button>
        <button type="button" data-link-format="markdown" aria-pressed="true" disabled></button>
      </div>
      <div class="browser-toolbox-copy-row">
        <button id="browser-toolbox-copy-page" type="button" disabled></button>
        <button id="browser-toolbox-preview-link" type="button" disabled></button>
      </div>
      <button id="browser-toolbox-open-tab-management" type="button">
        <svg aria-hidden="true"></svg>
        <span id="browser-toolbox-tab-count"></span>
      </button>
      <button id="browser-toolbox-reset-link-preferences" type="button" hidden disabled></button>
      <p id="browser-toolbox-link-status" hidden></p>
    </section>
  </body></html>`;
  const dom = new JSDOM(html, { url: popupUrl, pretendToBeVisual: true });
  const doc = dom.window.document;
  const tab = {
    id: 7,
    windowId: 3,
    incognito,
    active: true,
    hidden: false,
    status: "complete",
    url: "https://example.test/a",
    title: "原始标题",
    ...tabPatch,
  };
  const calls = {
    reads: [],
    writes: [],
    gets: [],
    runs: [],
    invalidates: 0,
    invalidSources: 0,
    messages: [],
    closed: 0,
    clipboard: [],
    created: [],
  };
  const storage = { ...savedPreferences };
  const events = Object.fromEntries(
    ["onUpdated", "onRemoved", "onDetached", "onAttached", "onCreated", "onReplaced", "onActivated"]
      .map((name) => [name, event()]),
  );
  const navigation = Object.fromEntries(
    ["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated"].map((
      name,
    ) => [name, event()]),
  );
  const state = {
    tab,
    windows: windows || [{ id: 3, type: "normal", incognito, tabs: [{ ...tab }] }],
  };
  const api = {
    extension: context === undefined ? {} : { inIncognitoContext: context },
    tabs: {
      ...events,
      async get(id) {
        calls.gets.push(id);
        return { ...state.tab };
      },
      async create(value) { calls.created.push(value); },
    },
    windows: {
      onCreated: event(),
      onRemoved: event(),
      async get(id) {
        return { id, type: "normal", incognito, focused: true };
      },
      async getLastFocused() { return { id: 3, type: "normal", incognito, focused: true }; },
      async getAll() {
        return state.windows;
      },
    },
    webNavigation: navigation,
    storage: {
      local: {
        async get(keys) {
          calls.reads.push(keys);
          return { ...storage };
        },
        async set(patch) {
          calls.writes.push({ ...patch });
          Object.assign(storage, patch);
        },
      },
    },
    runtime: {
      getURL: (path) => `${extensionScheme}://test/${path}`,
      async sendMessage(request) {
        calls.messages.push(request);
        return { ok: true };
      },
    },
  };
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      async writeText(text) {
        calls.clipboard.push(text);
      },
    },
  });
  const original = Object.fromEntries(
    [
      "chrome",
      "BrowserToolboxI18n",
      "BrowserToolboxCommandInvocation",
      "document",
      "window",
      "navigator",
    ]
      .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const key of ["document", "window", "navigator"]) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === "window" ? dom.window : dom.window[key],
    });
  }
  Object.defineProperty(globalThis, "chrome", { configurable: true, writable: true, value: api });
  Object.defineProperty(globalThis, "BrowserToolboxI18n", {
    configurable: true,
    writable: true,
    value: {
      message: (key) =>
        ({
          actionLinksCopyAs: "Copy as {format}",
          actionLinksTabCount: "{windows} windows · {tabs} tabs",
        })[key] || key,
    },
  });
  Object.defineProperty(globalThis, "BrowserToolboxCommandInvocation", {
    configurable: true,
    writable: true,
    value: {
      createInvocation: (name, options, source, context) => ({ name, options, source, context }),
    },
  });
  let copyOptions;
  const popupWindow = { close: () => calls.closed++ };
  popupWindow.top = popupWindow;
  const controller = createActionLinks({
    api,
    documentRef: doc,
    windowRef: popupWindow,
    onSourceInvalidated: () => calls.invalidSources++,
    createCopy: (options) => {
      copyOptions = options;
      const component = realCopy ? createLinkCopy(options) : null;
      return {
        async run(args) {
          calls.runs.push(args);
          return await component?.run(args);
        },
        invalidate() {
          calls.invalidates++;
          component?.invalidate();
        },
        destroy() {
          component?.destroy();
        },
      };
    },
  });
  return {
    doc,
    dom,
    api,
    events,
    navigation,
    state,
    calls,
    controller,
    get copyOptions() {
      return copyOptions;
    },
    cleanup() {
      controller.destroy();
      dom.window.close();
      for (const [key, descriptor] of Object.entries(original)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

Deno.test("弹窗绑定期间导航，过期的成功回执不能重新启用当前页工具", async () => {
  const f = await fixture();
  try {
    const binding = Promise.withResolvers();
    f.api.runtime.sendMessage = () => binding.promise;
    await f.controller.bind({ ...f.state.tab });
    assert.equal(f.controller.hasValidSource(), true);
    const pending = f.controller.readyForPageAction();
    f.navigation.onBeforeNavigate.fire({ tabId: f.state.tab.id, frameId: 0 });
    assert.equal(f.controller.hasValidSource(), false);
    binding.resolve({ ok: true });
    assert.equal(await pending, false);
    assert.equal(await f.controller.readyForPageAction(), false);
  } finally {
    f.cleanup();
  }
});

Deno.test("工具栏单条格式、主动重置和预览偏好回调只保存各自负责的字段", async () => {
  const f = await fixture();
  try {
    await f.controller.bind({ ...f.state.tab });
    const select = (format) => f.doc.querySelector(`[data-link-format="${format}"]`);
    assert.equal(
      f.doc.querySelector("#browser-toolbox-current-page-title").textContent,
      "原始标题",
    );
    const badge = f.doc.querySelector("#browser-toolbox-current-page-badge");
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, "E");
    assert.equal(f.controller.hasValidSource(), true);
    const reset = f.doc.querySelector("#browser-toolbox-reset-link-preferences");
    assert.equal(reset.parentElement.id, "browser-toolbox-universal");
    assert.equal(f.doc.querySelector(".browser-toolbox-current-page-row").contains(reset), false);
    assert.equal(reset.hidden, true);
    assert.ok(f.doc.querySelector("#browser-toolbox-open-tab-management").compareDocumentPosition(
      reset,
    ) & f.dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(f.doc.querySelector(".browser-toolbox-format-row").compareDocumentPosition(
      f.doc.querySelector(".browser-toolbox-copy-row"),
    ) & f.dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(f.doc.querySelector("#browser-toolbox-open-tab-management svg[aria-hidden=true]"));
    assert.equal(select("markdown").getAttribute("aria-pressed"), "true");
    select("url").click();
    assert.equal(reset.hidden, false);
    await until(() => f.calls.writes.length === 1);
    assert.deepEqual(f.calls.writes[0], { browserToolboxLinkCopySingleFormat: "url" });
    assert.match(
      f.doc.querySelector("#browser-toolbox-copy-page").textContent,
      /actionLinksFormatUrl/,
    );
    f.copyOptions.onPreferences({ format: "title", stripTracking: true });
    await tick();
    assert.equal(f.calls.writes.length, 1);
    assert.equal(select("title").getAttribute("aria-pressed"), "true");
    // 仅去跟踪偏离默认时也要允许恢复；键盘激活后焦点回到默认格式。
    f.copyOptions.onPreferences({ format: "markdown", stripTracking: true });
    assert.equal(reset.hidden, false);
    reset.focus();
    assert.equal(f.doc.activeElement, reset);
    reset.click();
    assert.equal(reset.hidden, true);
    assert.equal(f.doc.activeElement, select("markdown"));
    await until(() => f.calls.writes.length === 2);
    assert.deepEqual(f.calls.writes[1], {
      browserToolboxLinkCopySingleFormat: "markdown",
      browserToolboxLinkCopyStripTracking: false,
    });
    f.doc.querySelector("#browser-toolbox-preview-link").click();
    await tick();
    assert.equal(f.calls.runs[0].preview, true);
    assert.equal(f.calls.runs[0].format, "markdown");
    assert.equal(f.calls.runs[0].stripTracking, false);
    assert.equal(f.calls.runs[0].items[0].id, 7);
  } finally {
    f.cleanup();
  }
});

Deno.test("单条已存偏好偏离默认时显示恢复入口，回调恢复默认后交还焦点", async () => {
  for (const savedPreferences of [
    { browserToolboxLinkCopySingleFormat: "title" },
    { browserToolboxLinkCopyStripTracking: true },
  ]) {
    const f = await fixture({ savedPreferences });
    try {
      const reset = f.doc.querySelector("#browser-toolbox-reset-link-preferences");
      assert.equal(reset.hidden, true);
      await f.controller.bind({ ...f.state.tab });
      assert.equal(reset.hidden, false);
      reset.focus();
      f.copyOptions.onPreferences({ format: "markdown", stripTracking: false });
      assert.equal(reset.hidden, true);
      assert.equal(f.doc.activeElement, f.doc.querySelector('[data-link-format="markdown"]'));
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("绑定原标签，标题更新废预览，重新校验不借用切换后的标签，同址刷新失效", async () => {
  const f = await fixture();
  try {
    await f.controller.bind({ ...f.state.tab });
    f.doc.querySelector("#browser-toolbox-copy-page").click();
    await tick();
    const run = f.calls.runs[0];
    f.events.onActivated.fire({ tabId: 8, windowId: 3 });
    const verified = await run.revalidate();
    assert.equal(verified[0].id, 7);
    assert.deepEqual(f.calls.gets, [7, 7]);
    f.state.tab.title = "技术文章";
    f.events.onUpdated.fire(7, { title: "技术文章" });
    assert.equal(
      f.doc.querySelector("#browser-toolbox-current-page-title").textContent,
      "技术文章",
    );
    assert.equal(f.calls.invalidates, 1);
    assert.equal((await run.revalidate())[0].title, "技术文章");
    f.navigation.onBeforeNavigate.fire({ tabId: 7, frameId: 0, url: f.state.tab.url });
    assert.equal(f.doc.querySelector("#browser-toolbox-copy-page").disabled, true);
    assert.equal(f.controller.hasValidSource(), false);
    assert.equal(f.calls.invalidSources, 1);
    assert.equal(f.doc.querySelector("#browser-toolbox-current-page-badge").hidden, true);
    assert.equal(f.doc.querySelector("#browser-toolbox-current-page-badge").textContent, "");
    assert.equal(
      f.doc.querySelector("#browser-toolbox-current-page-title").textContent,
      "actionLinksChanged",
    );
    assert.deepEqual(await run.revalidate(), [{ title: "", url: "", invalid: true }]);
    f.doc.querySelector("#browser-toolbox-open-tab-management").click();
    await tick();
    assert.deepEqual(f.calls.messages[0], {
      handler: "browserToolbox.tabListOrigin", action: "bind", tabId: 7,
    });
    assert.equal(f.calls.messages[1].invocation.name, "BrowserToolbox.showTabList");
    assert.deepEqual(f.calls.messages[1].invocation.context, {});
    assert.equal(f.calls.closed, 1);
  } finally {
    f.cleanup();
  }
});

Deno.test("初始化查询与原标签重载竞态会拒绝旧来源", async () => {
  const f = await fixture();
  try {
    let release;
    f.api.tabs.get = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const binding = f.controller.bind({ ...f.state.tab });
    f.events.onUpdated.fire(7, { status: "loading" });
    release({ ...f.state.tab });
    await binding;
    assert.equal(
      f.doc.querySelector("#browser-toolbox-current-page-title").textContent,
      "actionLinksChanged",
    );
    assert.equal(f.doc.querySelector("#browser-toolbox-copy-page").disabled, true);
    assert.equal(f.calls.reads.length, 0);
  } finally {
    f.cleanup();
  }
});

Deno.test("受限、缺网址、加载中分开说明，管理入口与注入状态独立", async () => {
  for (
    const [tabPatch, expected] of [
      [{ url: "chrome://settings/", title: "不应回显" }, "actionLinksRestricted"],
      [{ url: "" }, "actionLinksNoUrl"],
      [{ status: "loading", pendingUrl: "https://other.invalid" }, "actionLinksLoading"],
    ]
  ) {
    const f = await fixture({ tabPatch });
    try {
      await f.controller.bind({ ...f.state.tab });
      assert.equal(
        f.doc.querySelector("#browser-toolbox-current-page-title").textContent,
        expected,
      );
      assert.equal(f.doc.querySelector("#browser-toolbox-copy-page").disabled, true);
      assert.equal(f.doc.querySelector("#browser-toolbox-open-tab-management").disabled, false);
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("敏感标题和不可分享网址不回显，计数只含同环境普通窗口可展示项", async () => {
  const tab = {
    id: 7,
    windowId: 3,
    incognito: false,
    active: true,
    hidden: false,
    status: "complete",
    url: "https://example.test/a?session=secretvalue",
    title: "session=secretvalue",
  };
  const f = await fixture({
    tabPatch: tab,
    windows: [
      {
        id: 3,
        type: "normal",
        incognito: false,
        tabs: [tab, { id: 8, windowId: 3, incognito: false, hidden: true }, {
          id: 9,
          windowId: 3,
          incognito: true,
        }, {
          id: 10,
          windowId: 3,
          incognito: false,
          url: "chrome-extension://test/pages/tab_list.html",
        }],
      },
      {
        id: 4,
        type: "normal",
        incognito: false,
        tabs: [{ id: 11, windowId: 4, incognito: false }],
      },
      { id: 5, type: "normal", incognito: true, tabs: [{ id: 12, windowId: 5, incognito: true }] },
      { id: 6, type: "popup", incognito: false, tabs: [{ id: 13, windowId: 6, incognito: false }] },
    ],
  });
  try {
    await f.controller.bind({ ...f.state.tab });
    await until(() => f.doc.querySelector("#browser-toolbox-tab-count").textContent !== "");
    assert.equal(
      f.doc.querySelector("#browser-toolbox-tab-count").textContent,
      "2 windows · 2 tabs",
    );
    assert.doesNotMatch(
      f.doc.querySelector("#browser-toolbox-universal").textContent,
      /secretvalue/,
    );
    assert.equal(f.doc.querySelector("#browser-toolbox-current-page-badge").hidden, false);
    assert.equal(f.doc.querySelector("#browser-toolbox-current-page-badge").textContent, "E");
    f.events.onUpdated.fire(7, { hidden: true });
    assert.equal(f.doc.querySelector("#browser-toolbox-tab-count").textContent, "");
    assert.equal(f.doc.querySelector("#browser-toolbox-copy-page").disabled, true);
  } finally {
    f.cleanup();
  }
});

Deno.test("计数按平台和隐私环境处理隐藏状态，并与管理页资格一致", async () => {
  const platforms = [
    { scheme: "moz-extension", kind: "firefox", ids: [7, 15], count: "2 windows · 2 tabs" },
    { scheme: "chrome-extension", kind: "chromium", ids: [7, 9, 10, 14, 15], count: "3 windows · 5 tabs" },
    { scheme: "unknown-extension", kind: "unknown", ids: [7, 15], count: "2 windows · 2 tabs" },
  ];
  for (const incognito of [false, true]) {
    for (const platform of platforms) {
      const windows = [
        { id: 3, type: "normal", incognito, tabs: [
          { id: 7, windowId: 3, incognito, hidden: false },
          { id: 8, windowId: 3, incognito, hidden: true },
          { id: 9, windowId: 3, incognito, hidden: null },
          { id: 10, windowId: 3, incognito },
          { id: 11, windowId: 3, incognito: !incognito, hidden: false },
          { id: 12, windowId: 999, incognito, hidden: false },
          { id: 13, windowId: 3, incognito, hidden: false,
            url: `${platform.scheme}://test/pages/tab_list.html#fixture` },
        ] },
        { id: 4, type: "normal", incognito, tabs: [{ id: 14, windowId: 4, incognito }] },
        { id: 5, type: "normal", incognito, tabs: [
          { id: 15, windowId: 5, incognito, hidden: false },
        ] },
        { id: 6, type: "normal", incognito: !incognito, tabs: [
          { id: 16, windowId: 6, incognito: !incognito, hidden: false },
        ] },
        { id: 7, type: "popup", incognito, tabs: [
          { id: 17, windowId: 7, incognito, hidden: false },
        ] },
      ];
      const windowMap = new Map(windows.map((win) => [win.id, win]));
      const context = { incognito, tabId: 13, windowId: 3 };
      assert.deepEqual(
        windows.flatMap((win) => win.tabs)
          .filter((tab) => visibleTab(tab, context, windowMap, platform.kind))
          .map((tab) => tab.id),
        platform.ids,
      );
      const f = await fixture({ incognito, context: incognito, windows, extensionScheme: platform.scheme });
      try {
        await f.controller.bind({ ...f.state.tab });
        await until(() => f.doc.querySelector("#browser-toolbox-tab-count").textContent !== "");
        assert.equal(f.doc.querySelector("#browser-toolbox-tab-count").textContent, platform.count);
      } finally {
        f.cleanup();
      }
    }
  }
});

Deno.test("Firefox 隐藏状态变化后重新计算标签和窗口数量", async () => {
  for (const incognito of [false, true]) {
    const otherTab = { id: 8, windowId: 4, incognito };
    const f = await fixture({
      incognito,
      context: incognito,
      extensionScheme: "moz-extension",
      windows: [
        { id: 3, type: "normal", incognito, tabs: [
          { id: 7, windowId: 3, incognito, hidden: false },
        ] },
        { id: 4, type: "normal", incognito, tabs: [otherTab] },
      ],
    });
    try {
      await f.controller.bind({ ...f.state.tab });
      const count = f.doc.querySelector("#browser-toolbox-tab-count");
      await until(() => count.textContent !== "");
      assert.equal(count.textContent, "1 windows · 1 tabs");
      for (const [hidden, expected] of [
        [false, "2 windows · 2 tabs"],
        [true, "1 windows · 1 tabs"],
        [undefined, "1 windows · 1 tabs"],
      ]) {
        otherTab.hidden = hidden;
        f.events.onUpdated.fire(otherTab.id, { hidden });
        assert.equal(count.textContent, "");
        await until(() => count.textContent !== "");
        assert.equal(count.textContent, expected);
      }
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("被排除的链接不展示主机字母，也不回显原始标题", async () => {
  const f = await fixture({ tabPatch: {
    url: "https://example.test/download?X-Amz-Algorithm=FAKE-ALGORITHM&X-Amz-Signature=FAKE-SIGNATURE",
    title: "FAKE-SIGNATURE",
  } });
  try {
    await f.controller.bind({ ...f.state.tab });
    const badge = f.doc.querySelector("#browser-toolbox-current-page-badge");
    assert.equal(badge.hidden, true);
    assert.equal(badge.textContent, "");
    assert.doesNotMatch(f.doc.querySelector("#browser-toolbox-universal").textContent, /FAKE-SIGNATURE/);
  } finally {
    f.cleanup();
  }
});

Deno.test("无痕和弹窗隐私未知均不读写本机偏好", async () => {
  for (const options of [{ incognito: true, context: true }, { incognito: false, context: null }]) {
    const f = await fixture(options);
    try {
      await f.controller.bind({ ...f.state.tab });
      f.doc.querySelector('[data-link-format="url"]').click();
      f.doc.querySelector("#browser-toolbox-reset-link-preferences").click();
      await tick();
      assert.equal(f.copyOptions.incognito, true);
      assert.equal(f.calls.reads.length, 0);
      assert.equal(f.calls.writes.length, 0);
    } finally {
      f.cleanup();
    }
  }
});

Deno.test("缺少上下文认证时只在已核实的同隐私窗口打开独立管理", async () => {
  for (const incognito of [false, true]) {
    const f = await fixture({ incognito, context: incognito,
      popupUrl: "chrome-extension://test/pages/action.html" });
    try {
      f.api.runtime.sendMessage = async () => ({ ok: false, code: "CONTEXT_UNAVAILABLE" });
      await f.controller.bind({ ...f.state.tab });
      f.doc.querySelector("#browser-toolbox-open-tab-management").click();
      await until(() => f.calls.created.length === 1);
      assert.deepEqual(f.calls.created[0], {
        url: "chrome-extension://test/pages/tab_list.html", windowId: 3,
      });
      assert.equal(f.calls.closed, 1);
    } finally { f.cleanup(); }
  }
});

Deno.test("缺少上下文且隐私、窗口或焦点无法确认时不打开管理页", async () => {
  for (const reason of ["privacy", "window", "focus"]) {
    const f = await fixture({ context: reason === "privacy" ? null : false,
      popupUrl: "chrome-extension://test/pages/action.html" });
    try {
      f.api.runtime.sendMessage = async () => ({ ok: false, code: "CONTEXT_UNAVAILABLE" });
      await f.controller.bind({ ...f.state.tab });
      if (reason === "window") f.api.windows.getLastFocused = async () => ({
        id: 4, type: "normal", incognito: false, focused: true,
      });
      if (reason === "focus") {
        f.api.windows.get = async () => ({ id: 3, type: "normal", incognito: false, focused: false });
        f.doc.hasFocus = () => false;
      }
      f.doc.querySelector("#browser-toolbox-open-tab-management").click();
      await until(() => !f.doc.querySelector("#browser-toolbox-link-status").hidden);
      assert.deepEqual(f.calls.created, [], reason);
      assert.equal(f.calls.closed, 0, reason);
      assert.equal(f.doc.querySelector("#browser-toolbox-link-status").textContent, "actionLinksManageFailed");
    } finally { f.cleanup(); }
  }
});

Deno.test("真实复制组件与工具栏使用同一原来源，输出进入模拟剪贴板", async () => {
  const f = await fixture({ realCopy: true });
  try {
    await f.controller.bind({ ...f.state.tab });
    const button = f.doc.querySelector("#browser-toolbox-copy-page");
    button.focus();
    button.click();
    await until(() => f.calls.clipboard.length === 1);
    assert.deepEqual(f.calls.clipboard, ["[原始标题](https://example.test/a)"]);
    assert.deepEqual(f.calls.gets, [7, 7, 7]);
  } finally {
    f.cleanup();
  }
});

Deno.test("真实复制组件复核期间原页导航，不会向模拟剪贴板写入旧输出", async () => {
  const f = await fixture({ realCopy: true });
  try {
    await f.controller.bind({ ...f.state.tab });
    let release;
    f.api.tabs.get = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const button = f.doc.querySelector("#browser-toolbox-copy-page");
    button.focus();
    button.click();
    await until(() => Boolean(release));
    f.events.onUpdated.fire(7, { status: "loading" });
    release({ ...f.state.tab });
    await tick();
    assert.deepEqual(f.calls.clipboard, []);
    assert.equal(f.doc.querySelector("#browser-toolbox-copy-page").disabled, true);
    assert.equal(f.doc.querySelector(".bt-link-copy__text").textContent, "");
  } finally {
    f.cleanup();
  }
});
