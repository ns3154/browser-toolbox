// SPDX-License-Identifier: GPL-3.0-or-later
import * as testHelper from "../../test_helper.js";
import { JSDOM } from "jsdom";
import { ActionPage } from "../../../../pages/popup/action.js";
import { createCommandPanel } from "../../../../pages/command_center/command_center.js";
import { capturePopupSource, connectPopupFocusProof } from "../../../../pages/tab_full_text_search/popup_source.js";

function chromeEvent() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    fire: (...args) => {
      for (const listener of [...listeners]) listener(...args);
    },
  };
}

function proofFixture({ extensionSource = false } = {}) {
  const sourceUrl = extensionSource
    ? "chrome-extension://test/pages/mouse_options.html#toolsOverview"
    : "https://example.test/page";
  const source = {
    tabId: 7,
    windowId: 3,
    documentId: "source-doc",
    incognito: false,
    ...(!extensionSource ? { url: sourceUrl } : {}),
  };
  const sourceIdentity = { tabId: 7, windowId: 3, documentId: "source-doc", incognito: false };
  const targetIdentity = { tabId: 8, windowId: 3, documentId: "result-doc", incognito: false };
  const state = {
    activeId: 7,
    focused: true,
    sourceUrl,
    sourceDocument: "source-doc",
    targetUrl: "chrome-extension://test/pages/tab_full_text_search.html",
    targetDocument: "result-doc",
  };
  const doc = new EventTarget();
  doc.visibilityState = "visible";
  doc.hidden = false;
  doc.hasFocus = () => state.focused;
  const win = new EventTarget();
  const posted = [], onMessage = chromeEvent(), onDisconnect = chromeEvent();
  const port = {
    onMessage,
    onDisconnect,
    postMessage: (message) => posted.push(message),
    disconnect() {
      this.disconnected = true;
      onDisconnect.fire();
    },
  };
  const tabs = {
    onActivated: chromeEvent(),
    onUpdated: chromeEvent(),
    onRemoved: chromeEvent(),
    onDetached: chromeEvent(),
    async get(id) {
      if (![7, 8].includes(id)) throw new Error("missing");
      return {
        id,
        windowId: 3,
        active: state.activeId === id,
        incognito: false,
        url: id === 7 ? state.sourceUrl : state.targetUrl,
      };
    },
    async query() {
      return [await this.get(state.activeId)];
    },
  };
  const api = {
    tabs,
    runtime: {
      connect: () => port,
      getURL: (path) => `chrome-extension://test/${path}`,
      getContexts: async ({ tabIds }) => {
        const id = tabIds[0];
        return [{
          contextType: "TAB",
          tabId: id,
          frameId: 0,
          windowId: 3,
          incognito: false,
          documentId: id === 7 ? state.sourceDocument : state.targetDocument,
          documentUrl: id === 7 ? state.sourceUrl : state.targetUrl,
        }];
      },
    },
    webNavigation: {
      getFrame: async ({ tabId }) =>
        tabId === 7 && !extensionSource
          ? { documentId: state.sourceDocument, url: state.sourceUrl, documentLifecycle: "active" }
          : null,
    },
  };
  return { source, sourceIdentity, targetIdentity, sourceUrl, state, doc, win, port, posted, api };
}

context("BrowserToolbox action popup V6 width constraints", () => {
  should("根文档与主体锁定 284px 首选宽度并保留根文档滚动", async () => {
    const css = await Deno.readTextFile(new URL("../../../../pages/popup/action.css", import.meta.url));
    const layoutCss = await Deno.readTextFile(new URL("../../../../pages/popup/popup_layout.css", import.meta.url));
    const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>");
    const style = dom.window.document.createElement("style");
    style.textContent = css + "\n" + layoutCss;
    dom.window.document.head.append(style);
    const rules = [...style.sheet.cssRules];
    const rule = (selector) => rules.find((item) => item.selectorText === selector)?.style;

    const root = rule("html");
    const body = rule("body.browser-toolbox-action-page");
    const surface = rule(".bt-popup-surface");
    const header = rule(".bt-popup-header");
    const blockBtn = rule(".bt-popup-block-btn");
    const footer = rule(".bt-popup-footer");

    assert.equal("284px", root.getPropertyValue("width"));
    assert.equal("hidden", root.getPropertyValue("overflow-x"));
    assert.equal("auto", root.getPropertyValue("overflow-y"));
    assert.equal("284px", body.getPropertyValue("width"));
    assert.equal("100%", body.getPropertyValue("max-width"));
    assert.equal("auto", body.getPropertyValue("height"));
    assert.equal("284px", surface.getPropertyValue("width"));
    assert.equal("40px", header.getPropertyValue("height"));
    assert.equal("33px", blockBtn.getPropertyValue("height"));
    assert.equal("34px", footer.getPropertyValue("height"));
    dom.window.close();
  });
});

context("BrowserToolbox action page V6", () => {
  let settings;
  let repository;
  let originalRepository;
  let originalClientEnabledDesc;
  let created;
  let sessionRequests;
  let requests;
  const flushEvents = () => new Promise((resolve) => setTimeout(resolve, 0));
  const msg = (key) => BrowserToolboxI18n.message(key);
  const pageActions = ["tables", "images", "highlight"];
  const pageButton = (name) => document.querySelector(`button[data-page-action="${name}"]`);
  const pageRequests = () => requests.filter((m) => m.handler === "browserToolbox.pageAction");
  const siteWrites = () => requests.filter((m) => m.action === "setPopupSiteEnabled");
  const siteToggle = () => document.querySelector("#bt-popup-site-toggle");
  const assertSiteReadOnly = () => {
    const toggle = siteToggle();
    if (toggle) assert.equal(true, toggle.disabled);
    else assert.equal(false, document.querySelector("button.bt-popup-manage-link").disabled);
    assert.equal(false, document.querySelector("#bt-popup-settings").disabled);
  };
  const openPopup = async () => {
    await ActionPage.init(ActionPage.startContextEarly());
    await flushEvents();
  };
  const intercept = (match, reply) => {
    const send = chrome.runtime.sendMessage;
    stub(chrome.runtime, "sendMessage", async (request) => {
      if (!match(request)) return await send(request);
      requests.push(request);
      return await reply(request);
    });
  };
  const switchAway = () => {
    chrome.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
    chrome.tabs.onActivated.fire({ tabId: 7, windowId: 3 });
  };

  setup(async () => {
    await testHelper.jsdomStub("pages/action.html");
    stub(document, "hasFocus", () => true);
    Object.defineProperty(document, "visibilityState", { value: "visible" });
    Object.defineProperty(document, "hidden", { value: false });
    stub(chrome.extension, "inIncognitoContext", false);
    // 键盘和主题各自也会读取配置。隔离它们，精确统计本站开关的读写。
    stub(BrowserToolboxVimiumSettingsAdapterInstance, "onLoaded", async () => {});
    originalRepository = globalThis.BrowserToolboxSettingsRepositoryInstance;
    settings = BrowserToolboxSettingsSchema.clone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
    settings.general.language = "en";
    created = [];
    sessionRequests = [];
    requests = [];
    const listeners = new Set();
    repository = {
      sessionOverrides: {},
      async ensureLoaded() {},
      async load() {},
      async getStoredLocale() {
        return settings.general.language;
      },
      async getStoredTheme() {
        return settings.general.theme;
      },
      getSettings() {
        return settings;
      },
      getEffectiveSettings(url) {
        return BrowserToolboxSettingsPolicy.withEffectiveSettings(settings, url, {
          sessionOverrides: this.sessionOverrides,
        });
      },
      addEventListener(listener) {
        listeners.add(listener);
      },
      removeEventListener(listener) {
        listeners.delete(listener);
      },
      emit() {
        for (const listener of listeners) listener(this.getSettings());
      },
    };
    globalThis.BrowserToolboxSettingsRepositoryInstance = repository;
    globalThis.BrowserToolboxI18n.setLocale("en");
    const clientProto = Object.getPrototypeOf(globalThis.BrowserToolboxConfigurationClientInstance);
    originalClientEnabledDesc = Object.getOwnPropertyDescriptor(clientProto, "enabled");
    Object.defineProperty(clientProto, "enabled", {
      configurable: true,
      get: () => true,
    });
    stub(chrome.tabs, "onActivated", chromeEvent());
    stub(chrome.tabs, "onUpdated", chromeEvent());
    stub(chrome.tabs, "query", async () => [{
      id: 7,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: "https://example.test/page",
      title: "Example Page",
    }]);
    stub(chrome.tabs, "get", async (id) => ({
      id,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: "https://example.test/page",
      title: "Example Page",
    }));
    stub(chrome.windows, "get", async (id) => ({ id, type: "normal", incognito: false, focused: true }));
    stub(chrome.tabs, "create", async (opts) => {
      created.push(opts);
      return { id: 99, ...opts };
    });
    stub(chrome.tabs, "sendMessage", async () => ({ ok: true }));
    stub(chrome, "webNavigation", {
      getFrame: async () => ({
        documentId: "source-doc",
        url: "https://example.test/page",
        documentLifecycle: "active",
      }),
      onBeforeNavigate: { addListener() {}, removeListener() {} },
      onCommitted: chromeEvent(),
      onHistoryStateUpdated: { addListener() {}, removeListener() {} },
      onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
    });
    stub(chrome.runtime, "sendMessage", async (message) => {
      requests.push(message);
      if (message?.handler === "browserToolbox.updateSession") {
        sessionRequests.push(message);
        return { ok: true };
      }
      if (message?.handler === "browserToolbox.tabListOrigin") return { ok: true };
      if (message?.handler === "browserToolbox.markdownAction") return { ok: true };
      if (message?.handler === "browserToolbox.configuration") {
        if (message.action === "read") {
          return { ok: true, value: { revision: 1, toolboxSource: { value: structuredClone(settings) } } };
        }
        if (message.action === "popupSiteState") {
          return {
            ok: true,
            value: {
              canPersistToggle: true,
              confirmRestoreRequired: false,
              revision: 1,
              origin: "https://example.test",
            },
          };
        }
      }
      return { ok: true };
    });
    stub(chrome.runtime, "getURL", (path) => `chrome-extension://test/${path}`);
    stub(globalThis, "close", () => {});
  });

  teardown(() => {
    ActionPage.destroy();
    if (originalClientEnabledDesc && globalThis.BrowserToolboxConfigurationClientInstance) {
      Object.defineProperty(
        Object.getPrototypeOf(globalThis.BrowserToolboxConfigurationClientInstance),
        "enabled",
        originalClientEnabledDesc,
      );
      originalClientEnabledDesc = null;
    }
    globalThis.BrowserToolboxSettingsRepositoryInstance = originalRepository;
    globalThis.BrowserToolboxI18n?.setLocale?.("auto");
  });

  should("默认开发者布局呈现 7+9 积木且每次打开抽屉默认收起", async () => {
    const ctx = ActionPage.startContextEarly();
    await ActionPage.init(ctx);
    const mainBlocks = document.querySelectorAll('[data-zone="main"] .bt-popup-cell[data-block-id]');
    const drawer = document.querySelector("#bt-popup-drawer");
    const drawerBlocks = drawer.querySelectorAll(".bt-popup-cell[data-block-id]");
    assert.equal(7, mainBlocks.length);
    assert.equal(9, drawerBlocks.length);
    assert.isTrue(drawer.hidden);
    const moreBtn = document.querySelector("#bt-popup-drawer-toggle");
    assert.equal("false", moreBtn.getAttribute("aria-expanded"));
    moreBtn.click();
    assert.isFalse(document.querySelector("#bt-popup-drawer").hidden);
    assert.equal("true", document.querySelector("#bt-popup-drawer-toggle").getAttribute("aria-expanded"));
    // 重新初始化弹窗必须重新收起抽屉。
    await ActionPage.init(ActionPage.startContextEarly());
    assert.isTrue(document.querySelector("#bt-popup-drawer").hidden);
  });

  should("主屏为空时显示添加常用操作入口，抽屉为空时底栏显示定制布局", async () => {
    settings.tools.popup = { preset: "custom", main: [], drawer: [] };
    await ActionPage.init(ActionPage.startContextEarly());
    const emptyMain = document.querySelector(".bt-popup-empty-main");
    assert.isTrue(Boolean(emptyMain));
    assert.isTrue(Boolean(document.querySelector("#bt-popup-footer-customize")));
    assert.equal(null, document.querySelector("#bt-popup-drawer-toggle"));
    emptyMain.click();
    await flushEvents();
    assert.equal("chrome-extension://test/pages/mouse_options.html#toolsOverview", created[0]?.url);
  });

  should("点击域名与管理规则使用 siteMode=review 只读入口且仅传 origin", async () => {
    settings.siteRules = [
      { id: "r1", matchType: "glob", pattern: "https://example.test/work/*", enabled: true, modules: {} },
    ];
    await ActionPage.init(ActionPage.startContextEarly());
    const manageBtn = document.querySelector(".bt-popup-manage-link");
    assert.isTrue(Boolean(manageBtn));
    manageBtn.click();
    await flushEvents();
    const opened = new URL(created[0].url);
    assert.equal("https://example.test", opened.searchParams.get("siteOrigin"));
    assert.equal("review", opened.searchParams.get("siteMode"));
    assert.equal("#siteRules", opened.hash);
    assert.equal(7, created[0].openerTabId);
  });

  should("会话暂停锁定模块开关，底栏恢复按钮清除全部临时覆盖", async () => {
    repository.sessionOverrides = { enabled: false };
    await ActionPage.init(ActionPage.startContextEarly());
    const toggle = document.querySelector("#bt-popup-drawer-toggle");
    toggle.click();
    for (const input of document.querySelectorAll('[data-module-key]')) {
      assert.isTrue(input.disabled);
    }
    const sessionBtn = document.querySelector("#bt-popup-session-toggle");
    sessionBtn.click();
    await flushEvents();
    assert.equal("restore", sessionRequests[0]?.action);
  });

  should("受限页面禁用页面动作但保留工具和设置入口", async () => {
    stub(chrome.tabs, "sendMessage", async () => {
      throw new Error("no content script");
    });
    stub(chrome.tabs, "query", async () => [{
      id: 7,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: "chrome://settings/",
      title: "Settings",
    }]);
    await ActionPage.init(ActionPage.startContextEarly());
    const banner = document.querySelector(".bt-popup-banner");
    assert.isTrue(Boolean(banner));
    const settingsBtn = document.querySelector("#bt-popup-settings");
    assert.isFalse(settingsBtn.disabled);
  });

  should("capturePopupSource 校验顶层原生文档身份与受限/无痕拒绝", async () => {
    const tab = {
      id: 7,
      windowId: 3,
      active: true,
      incognito: false,
      url: "chrome-extension://test/pages/mouse_options.html#toolsOverview",
    };
    const ctx = {
      contextType: "TAB",
      frameId: 0,
      tabId: 7,
      windowId: 3,
      incognito: false,
      documentId: "doc-extension",
      documentUrl: tab.url,
    };
    const api = {
      tabs: { get: async () => ({ ...tab }) },
      webNavigation: { getFrame: async () => null },
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        getContexts: async () => [ctx],
      },
    };
    const ok = await capturePopupSource(tab, api);
    assert.equal("doc-extension", ok.source?.documentId);
    const incog = await capturePopupSource({ ...tab, incognito: true }, api);
    assert.equal("INCOGNITO_UNAVAILABLE", incog.code);
    const restricted = await capturePopupSource({ ...tab, url: "chrome://settings/" }, api);
    assert.equal("RESTRICTED", restricted.code);
  });

  should("异步核验期间切换或刷新原标签会废弃焦点挑战", async () => {
    const f = proofFixture();
    const client = connectPopupFocusProof(f.source, f.sourceUrl, {
      api: f.api,
      documentRef: f.doc,
      windowRef: f.win,
    });
    f.port.onMessage.fire({ type: "ready" });
    let release;
    const query = f.api.tabs.query.bind(f.api.tabs);
    f.api.tabs.query = async () => {
      await new Promise((resolve) => release = resolve);
      return await query();
    };
    f.port.onMessage.fire({
      type: "challenge",
      id: "00000000-0000-4000-8000-000000000030",
      source: f.sourceIdentity,
    });
    await flushEvents();
    f.api.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
    release();
    await flushEvents();
    assert.equal([], f.posted);
    f.win.dispatchEvent(new Event("pagehide"));
    assert.isFalse(client.connected);
    assert.isTrue(f.port.disconnected);
  });

  // P1-3: 受限 HTTPS 页面（内容脚本无响应）必须锁定开关，禁止创建永久规则。
  should("P1-3: unresponsive HTTPS page disables site toggle and exposes settings entry", async () => {
    stub(chrome.tabs, "sendMessage", async () => {
      throw new Error("Could not establish connection");
    });
    stub(chrome.tabs, "query", async () => [{
      id: 7,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: "https://restricted.test/page",
      title: "Restricted HTTPS",
    }]);
    stub(chrome.tabs, "get", async (id) => ({
      id,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: "https://restricted.test/page",
      title: "Restricted HTTPS",
    }));
    await ActionPage.init(ActionPage.startContextEarly());
    await flushEvents();
    const toggle = document.querySelector("#bt-popup-site-toggle");
    assert.isTrue(Boolean(toggle));
    assert.isTrue(toggle.disabled);
    assert.isTrue(Boolean(document.querySelector(".bt-popup-banner")));
    assert.isFalse(document.querySelector("#bt-popup-settings").disabled);
  });

  // P1-4: 捕获期间发生同地址顶层重载（doc-1 -> doc-2）必须标记失效，不误绑新文档。
  should("P1-4: same-URL reload during tabs.get invalidates popup context", async () => {
    const onCommittedListeners = new Set();
    const releases = [];
    let gated = false;
    stub(chrome.tabs, "get", async (id) => {
      if (!gated) {
        gated = true;
        await new Promise((resolve) => { releases.push(resolve); });
      }
      return {
        id,
        windowId: 3,
        active: true,
        incognito: false,
        status: "complete",
        url: "https://example.test/page",
        title: "Example Page",
      };
    });
    stub(chrome, "webNavigation", {
      getFrame: async () => ({
        documentId: "doc-2",
        url: "https://example.test/page",
        documentLifecycle: "active",
      }),
      onBeforeNavigate: { addListener() {}, removeListener() {} },
      onCommitted: {
        addListener: (fn) => onCommittedListeners.add(fn),
        removeListener: (fn) => onCommittedListeners.delete(fn),
      },
      onHistoryStateUpdated: { addListener() {}, removeListener() {} },
      onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
    });
    const ctx = ActionPage.startContextEarly();
    try {
      await flushEvents();
      assert.equal("capturing", ctx.getLifecycleState());
      for (const fn of onCommittedListeners) fn({ tabId: 7, frameId: 0, url: "https://example.test/page" });
    } finally {
      for (const r of releases.splice(0)) r();
    }
    await ctx.ready;
    assert.isFalse(ctx.hasValidSource());
    assert.isTrue(ctx.isInvalidated());
    assert.equal("invalidated", ctx.getLifecycleState());
  });

  // P1-4: 延迟后台绑定时，refreshSiteBackendState 必须等待绑定完成后再查询 popupSiteState。
  should("P1-4: delays popupSiteState until origin binding resolves", async () => {
    let releaseBind;
    const calls = [];
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message?.handler === "browserToolbox.tabListOrigin") {
        calls.push("bind:start");
        await new Promise((resolve) => { releaseBind = resolve; });
        calls.push("bind:done");
        return { ok: true };
      }
      if (message?.handler === "browserToolbox.markdownAction") return { ok: true };
      if (message?.handler === "browserToolbox.configuration") {
        calls.push(`config:${message.action}`);
        if (message.action === "read") return { ok: true, value: { revision: 2 } };
        if (message.action === "popupSiteState") {
          return {
            ok: true,
            value: { canPersistToggle: true, revision: 2, origin: "https://example.test" },
          };
        }
      }
      return { ok: true };
    });
    await ActionPage.init(ActionPage.startContextEarly());
    // 此时本地工具已就绪渲染，而 popupSiteState 尚未抢跑发送。
    assert.isTrue(document.querySelectorAll('[data-zone="main"] [data-block-id]').length > 0);
    assert.isFalse(calls.includes("config:popupSiteState"));
    releaseBind();
    await flushEvents();
    await flushEvents();
    assert.isTrue(calls.includes("config:popupSiteState"));
    assert.isTrue(calls.indexOf("bind:done") < calls.indexOf("config:popupSiteState"));
    assert.equal(false, siteToggle().disabled);
  });

  should("来源绑定未完成时只允许本地入口，切走再返回后迟到的绑定不能读写本站", async () => {
    const binding = Promise.withResolvers();
    intercept((m) => m.handler === "browserToolbox.tabListOrigin", () => binding.promise);
    await openPopup();
    const tool = document.querySelector('button[data-tool-id="json.format"]');
    assert.equal(false, tool.disabled);
    assertSiteReadOnly();
    switchAway();
    binding.resolve({ ok: true });
    await flushEvents();
    await ActionPage.toggleSiteEnabled(false);
    assert.equal([], requests.filter((m) => m.handler === "browserToolbox.configuration"));
    assert.equal(true, siteToggle().disabled);
    assert.equal(true, document.querySelector("#bt-popup-module-keyboard").disabled);
    document.querySelector('button[data-tool-id="json.format"]').click();
    document.querySelector("#bt-popup-settings").click();
    await flushEvents();
    assert.equal("json.format", requests.find((m) => m.invocation)?.invocation.options.toolId);
    assert.equal("chrome-extension://test/pages/mouse_options.html", created[0]?.url);
  });

  should("后台拒绝或断开绑定时不读取可写态，也不允许绕过按钮提交", async () => {
    let reply;
    intercept((m) => m.handler === "browserToolbox.tabListOrigin", () => reply());
    for (reply of [() => ({ ok: false }), () => null, () => Promise.reject(new Error("断连"))]) {
      await openPopup();
      assertSiteReadOnly();
      assert.equal(false, document.querySelector("#bt-popup-customize").disabled);
      await ActionPage.toggleSiteEnabled(false);
    }
    assert.equal([], requests.filter((m) => m.handler === "browserToolbox.configuration"));
  });

  for (const action of ["read", "popupSiteState"]) {
    should(`顶层同址刷新后丢弃迟到的 ${action}，旧控件和再次刷新都不能写入`, async () => {
      await openPopup();
      const toggle = siteToggle();
      assert.equal(false, toggle.disabled);
      const delayed = Promise.withResolvers();
      intercept((m) => m.action === action, () => delayed.promise);
      const refreshing = ActionPage.refreshSiteBackendState();
      await flushEvents();
      assert.equal(2, requests.filter((m) => m.action === action).length);
      chrome.webNavigation.onCommitted.fire({ tabId: 7, frameId: 0, url: "https://example.test/page" });
      delayed.resolve({
        ok: true,
        value: { revision: 1, canPersistToggle: true, origin: "https://example.test" },
      });
      await refreshing;
      assert.equal(true, ActionPage.context.isInvalidated());
      assert.isFalse(ActionPage.siteBackendState?.canPersistToggle);
      assert.equal(true, siteToggle().disabled);
      assert.equal(msg("popupPageRestricted"), document.querySelector(".bt-popup-banner-text").textContent);
      toggle.click();
      await ActionPage.toggleSiteEnabled(false);
      await ActionPage.refreshSiteBackendState();
      assert.equal(2, requests.filter((m) => m.action === action).length);
      assert.equal([], siteWrites());
    });

    should(`并发刷新时新 ${action} 失败即锁定，旧成功不可回填，下一次有效读取可恢复`, async () => {
      await openPopup();
      assert.equal(false, siteToggle().disabled);
      const old = Promise.withResolvers();
      let next = () => old.promise;
      intercept((m) => m.action === action, () => next());
      const previous = ActionPage.refreshSiteBackendState();
      await flushEvents();
      next = () => ({ ok: false, code: "CONFIGURATION_UNAVAILABLE" });
      await ActionPage.refreshSiteBackendState();
      old.resolve({
        ok: true,
        value: { revision: 1, canPersistToggle: true, origin: "https://example.test" },
      });
      await previous;
      assertSiteReadOnly();
      await ActionPage.toggleSiteEnabled(false);
      assert.equal([], siteWrites());
      next = () => ({
        ok: true,
        value: { revision: 1, canPersistToggle: true, origin: "https://example.test" },
      });
      await ActionPage.refreshSiteBackendState();
      assert.equal(false, siteToggle().disabled);
    });
  }

  should("读取来源或版本与本站状态不一致时禁止提交，迟到的失败不能覆盖新结果", async () => {
    const base = { origin: "https://example.test", revision: 1, canPersistToggle: true };
    let value = { ...base, revision: 2 };
    intercept((m) => m.action === "popupSiteState", () => ({ ok: true, value }));
    await openPopup();
    assertSiteReadOnly();
    value = { ...base, origin: "https://different.test" };
    await ActionPage.refreshSiteBackendState();
    await ActionPage.toggleSiteEnabled(false);
    assert.equal([], siteWrites());
    const old = Promise.withResolvers();
    let delayed = true;
    intercept((m) => m.action === "read" && delayed, () => old.promise);
    const first = ActionPage.refreshSiteBackendState();
    await flushEvents();
    delayed = false;
    value = base;
    await ActionPage.refreshSiteBackendState();
    old.reject(new Error("旧读取失败"));
    await first;
    assert.equal(false, siteToggle().disabled);
  });

  should("绑定在读状态期间或点击前到期，即使定时器没有机会执行也不能写入", async () => {
    let now = Date.now();
    stub(Date, "now", () => now);
    const delayed = Promise.withResolvers();
    intercept((m) => m.handler === "browserToolbox.tabListOrigin", () => ({ ok: true, expires: now + 120000 }));
    intercept((m) => m.action === "popupSiteState", () => delayed.promise);
    await openPopup();
    assert.equal(1, requests.filter((m) => m.action === "popupSiteState").length);
    now += 120000;
    delayed.resolve({
      ok: true, value: { origin: "https://example.test", revision: 1, canPersistToggle: true },
    });
    await flushEvents();
    assertSiteReadOnly();
    assert.equal(null, ActionPage.settingsRevision);
    await openPopup();
    assert.equal(false, siteToggle().disabled);
    now += 120000;
    siteToggle().click();
    await flushEvents();
    assert.equal([], siteWrites());
    assertSiteReadOnly();
    assert.equal(null, ActionPage.settingsRevision);
    assert.equal(false, document.querySelector('button[data-tool-id="json.format"]').disabled);
  });

  should("快照与展示规则冲突时只读，仓库同步后才能重新启用本站", async () => {
    const stored = structuredClone(settings);
    stored.siteRules = [{
      id: "s1", matchType: "glob", pattern: "https://example.test/*", enabled: false, modules: {},
    }];
    intercept((m) => m.action === "read", () => ({
      ok: true, value: { revision: 1, toolboxSource: { value: structuredClone(stored) } },
    }));
    await openPopup();
    assertSiteReadOnly();
    await ActionPage.toggleSiteEnabled(false);
    assert.equal([], siteWrites());
    settings.siteRules = structuredClone(stored.siteRules);
    repository.emit();
    await flushEvents();
    assert.equal(false, siteToggle().checked);
    assert.equal(false, siteToggle().disabled);
  });

  should("本站停用与恢复只采用后台确认的版本，配额失败后重读且不自动重试", async () => {
    let revision = 4;
    const stored = structuredClone(settings);
    repository.load = async () => {
      settings = structuredClone(stored);
    };
    intercept((m) => m.handler === "browserToolbox.configuration", ({ action, input }) => {
      if (action === "read") {
        return { ok: true, value: { revision, toolboxSource: { value: structuredClone(stored) } } };
      }
      if (action === "popupSiteState") {
        return { ok: true, value: { origin: "https://example.test", revision, canPersistToggle: true } };
      }
      if (siteWrites().length === 1) return { ok: false, code: "browser-toolbox-sync-quota" };
      stored.siteRules = input.enabled ? [] : [{
        id: "s1", matchType: "glob", pattern: input.origin + "/*", enabled: false, modules: {},
      }];
      return { ok: true, value: { enabled: input.enabled, revision: ++revision } };
    });
    await openPopup();
    siteToggle().click();
    assert.equal(true, siteToggle().disabled);
    await flushEvents();
    assert.equal(1, siteWrites().length);
    assert.equal(msg("popupSyncQuotaFailed"), document.querySelector(".bt-popup-banner-text").textContent);
    assert.equal(true, siteToggle().checked);
    assert.equal(false, siteToggle().disabled);
    siteToggle().click();
    await flushEvents();
    assert.equal(msg("popupSiteDisabledBanner"), document.querySelector(".bt-popup-banner-text").textContent);
    assert.equal(false, siteToggle().checked);
    assert.equal(false, siteToggle().disabled);
    for (const name of pageActions) assert.equal(true, pageButton(name).disabled);
    siteToggle().click();
    await flushEvents();
    assert.equal(true, siteToggle().checked);
    assert.equal(null, document.querySelector(".bt-popup-banner"));
    for (const name of pageActions) assert.equal(false, pageButton(name).disabled);
    assert.equal([
      { origin: "https://example.test", enabled: false, expectedRevision: 4 },
      { origin: "https://example.test", enabled: false, expectedRevision: 4 },
      { origin: "https://example.test", enabled: true, expectedRevision: 5 },
    ], siteWrites().map((m) => m.input));
  });

  should("本站请求只提交一次，等待期间切页不再恢复可写状态或刷新新页面", async () => {
    const save = Promise.withResolvers();
    intercept((m) => m.action === "setPopupSiteEnabled", () => save.promise);
    await openPopup();
    siteToggle().click();
    await ActionPage.toggleSiteEnabled(false);
    assert.equal(true, siteToggle().disabled);
    assert.equal([{ origin: "https://example.test", enabled: false, expectedRevision: 1 }],
      siteWrites().map((m) => m.input));
    switchAway();
    save.resolve({ ok: true, value: { revision: 2 } });
    await flushEvents();
    assert.equal(1, requests.filter((m) => m.action === "popupSiteState").length);
    assert.equal(true, siteToggle().disabled);
    assert.isFalse(ActionPage.siteBackendState?.canPersistToggle);
    assert.isFalse(ActionPage.siteBusy);
  });

  should("后台写入确认来源已失效，后续设置通知和旧读取不能解锁原弹窗", async () => {
    const save = Promise.withResolvers();
    const read = Promise.withResolvers();
    intercept((m) => m.action === "setPopupSiteEnabled", () => save.promise);
    await openPopup();
    siteToggle().click();
    assert.equal(1, siteWrites().length);
    intercept((m) => m.action === "popupSiteState", () => read.promise);
    const pending = ActionPage.refreshSiteBackendState();
    await flushEvents();
    assert.equal(2, requests.filter((m) => m.action === "popupSiteState").length);
    save.resolve({ ok: false, code: "SOURCE_CHANGED" });
    await flushEvents();
    read.resolve({ ok: true, value: { origin: "https://example.test", revision: 1, canPersistToggle: true } });
    await pending;
    repository.emit();
    await flushEvents();
    await ActionPage.toggleSiteEnabled(false);
    assert.equal(1, siteWrites().length);
    assert.equal(2, requests.filter((m) => m.action === "popupSiteState").length);
    assert.equal(null, ActionPage.settingsRevision);
    assert.equal(true, siteToggle().disabled);
    assert.equal(msg("popupPageRestricted"), document.querySelector(".bt-popup-banner-text").textContent);
    assert.equal(false, document.querySelector('button[data-block-id="action:commandCenter"]').disabled);
  });

  // P2-5: Vimium 排除规则仅排除当前网站键盘时，弹窗键盘状态必须为关闭且不误关其他模块。
  should("P2-5: respects Vimium exclusionRules for keyboard without disabling site or other modules", async () => {
    const originalGetEffective = repository.getEffectiveSettings;
    repository.getEffectiveSettings = (url) =>
      BrowserToolboxSettingsPolicy.withEffectiveSettings(settings, url, {
        exclusionRules: [{ pattern: "https?://example\\.test/.*", passKeys: "" }],
        sessionOverrides: repository.sessionOverrides,
      });
    try {
      await ActionPage.init(ActionPage.startContextEarly());
      await flushEvents();
      await flushEvents();
      document.querySelector("#bt-popup-drawer-toggle").click();
      assert.isFalse(document.querySelector("#bt-popup-module-keyboard").checked);
      assert.isTrue(document.querySelector("#bt-popup-module-mouse").checked);
      assert.isTrue(document.querySelector("#bt-popup-module-superDrag").checked);
      assert.isTrue(document.querySelector("#bt-popup-module-wheel").checked);
      assert.isTrue(document.querySelector("#bt-popup-site-toggle").checked);
    } finally {
      repository.getEffectiveSettings = originalGetEffective;
    }
  });

  // P2-6: 工具箱自身扩展页的全文搜索入口必须可用，同时站点开关保持禁用。
  should("P2-6: enables full-text search on own extension page while keeping site toggle disabled", async () => {
    const ownUrl = "chrome-extension://test/pages/mouse_options.html#toolsOverview";
    stub(chrome.tabs, "query", async () => [{
      id: 7,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: ownUrl,
      title: "Options",
    }]);
    stub(chrome.tabs, "get", async (id) => ({
      id,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: ownUrl,
      title: "Options",
    }));
    stub(chrome.runtime, "getContexts", async () => [{
      contextType: "TAB",
      frameId: 0,
      tabId: 7,
      windowId: 3,
      incognito: false,
      documentId: "own-doc-1",
      documentUrl: ownUrl,
    }]);
    stub(chrome, "webNavigation", {
      getFrame: async () => null,
      onBeforeNavigate: { addListener() {}, removeListener() {} },
      onCommitted: { addListener() {}, removeListener() {} },
      onHistoryStateUpdated: { addListener() {}, removeListener() {} },
      onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
    });
    await ActionPage.init(ActionPage.startContextEarly());
    const fullTextBtn = document.querySelector('button[data-block-id="action:fullText"]');
    assert.equal(false, fullTextBtn.disabled);
    assert.equal(true, siteToggle().disabled);
    fullTextBtn.click();
    await flushEvents();
    const sent = requests.filter((m) => m.handler === "browserToolbox.tabFullTextSearchPopup");
    assert.equal(1, sent.length);
    assert.equal({ tabId: 7, windowId: 3, documentId: "own-doc-1", incognito: false }, sent[0].source);
    assert.equal([], siteWrites());
  });

  // P2-7: 抽屉展开和收起后键盘焦点必须保留在触发按钮，不得回落到 body。
  should("P2-7: preserves keyboard focus on drawer toggle across expand and collapse", async () => {
    await ActionPage.init(ActionPage.startContextEarly());
    const moreBtn = document.querySelector("#bt-popup-drawer-toggle");
    moreBtn.focus();
    moreBtn.click();
    assert.equal("bt-popup-drawer-toggle", document.activeElement?.id);
    assert.equal("true", document.activeElement.getAttribute("aria-expanded"));
    document.querySelector("#bt-popup-drawer-toggle").click();
    assert.equal("bt-popup-drawer-toggle", document.activeElement?.id);
    assert.equal("false", document.activeElement.getAttribute("aria-expanded"));
    assert.isTrue(document.querySelector("#bt-popup-drawer").hidden);
  });

  // T1 恢复保护：工具启动成功才关闭、失败就近提示与重试。
  should("T1: tool button closes only on success and displays inline retry error on failure", async () => {
    let closed = 0;
    let shouldFail = true;
    globalThis.close = () => { closed += 1; };
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message?.handler === "browserToolbox.invoke") {
        return shouldFail ? { ok: false, code: "FAILED" } : { ok: true };
      }
      if (message?.handler === "browserToolbox.tabListOrigin") return { ok: true };
      if (message?.handler === "browserToolbox.markdownAction") return { ok: true };
      if (message?.handler === "browserToolbox.configuration") {
        return message.action === "read"
          ? { ok: true, value: { revision: 1 } }
          : { ok: true, value: { canPersistToggle: true, confirmRestoreRequired: false } };
      }
      return { ok: true };
    });
    await ActionPage.init(ActionPage.startContextEarly());
    await flushEvents();
    document.querySelector('[data-block-id="tool:json.format"] button').click();
    await flushEvents();
    assert.equal(0, closed);
    assert.isTrue(Boolean(document.querySelector('.bt-popup-inline-error[data-error-for="tool:json.format"]')));
    shouldFail = false;
    document.querySelector('[data-block-id="tool:json.format"] button').click();
    await flushEvents();
    assert.equal(1, closed);
    assert.equal(null, document.querySelector('.bt-popup-inline-error[data-error-for="tool:json.format"]'));
  });

  should("两个工具先后失败，较早请求的迟到错误不能替换最后一次点击的提示", async () => {
    const first = Promise.withResolvers();
    intercept((m) => m.handler === "browserToolbox.invoke", (m) =>
      m.invocation.options.toolId === "json.format" ? first.promise : { ok: false });
    await openPopup();
    document.querySelector('button[data-tool-id="json.format"]').click();
    document.querySelector('button[data-tool-id="codec.transform"]').click();
    await flushEvents();
    const errorFor = () => [...document.querySelectorAll("[data-error-for]")].map((n) => n.dataset.errorFor);
    assert.equal(["tool:codec.transform"], errorFor());
    first.reject(new Error("迟到的工具错误"));
    await flushEvents();
    assert.equal(["tool:codec.transform"], errorFor());
  });

  should("布局移除后再加入同一工具，原请求的迟到错误不会显示在新控件下", async () => {
    const result = Promise.withResolvers();
    intercept((m) => m.handler === "browserToolbox.invoke", () => result.promise);
    await openPopup();
    const tool = () => document.querySelector('button[data-tool-id="json.format"]');
    tool().click();
    assert.equal(1, requests.filter((m) => m.invocation).length);
    settings.tools.popup = { preset: "custom", main: [], drawer: [] };
    repository.emit();
    assert.equal(null, tool());
    settings.tools.popup = { preset: "developer" };
    repository.emit();
    assert.equal(false, tool().disabled);
    result.resolve({ ok: false });
    await flushEvents();
    assert.equal(null, document.querySelector('[data-error-for="tool:json.format"]'));
  });

  should("模块失败后可重试，成功即清除错误，更早的失败也不能重新显示", async () => {
    const late = Promise.withResolvers();
    const pending = Promise.withResolvers();
    let attempt = 0;
    intercept((m) => m.handler === "browserToolbox.updateSession", (m) => {
      attempt++;
      if (attempt === 1) return { ok: false };
      if (attempt === 2) {
        pending.resolve();
        return late.promise;
      }
      repository.sessionOverrides = { ...repository.sessionOverrides, ...m.patch };
      repository.emit();
      return { ok: true };
    });
    await openPopup();
    document.querySelector("#bt-popup-drawer-toggle").click();
    const error = () => document.querySelector('[data-error-for="block:modules"]');
    const mouse = () => document.querySelector("#bt-popup-module-mouse");
    // 保留 DOM change 链，等待真实来源摘要及消息处理结束。
    const updates = [];
    const toggle = ActionPage.handleToggleModule.bind(ActionPage);
    stub(ActionPage, "handleToggleModule", (...args) => {
      const promise = toggle(...args);
      updates.push(promise);
      return promise;
    });
    mouse().click();
    await updates[0];
    assert.equal(msg("sessionUpdateFailed"), error().textContent);
    assert.equal(true, mouse().checked);
    document.querySelector("#bt-popup-module-keyboard").click();
    await pending.promise;
    mouse().click();
    await updates[2];
    assert.equal(3, attempt);
    assert.equal(false, mouse().checked);
    assert.equal(null, error());
    late.resolve({ ok: false });
    await updates[1];
    assert.equal(null, error());
    assert.equal(false, mouse().checked);
  });

  should("模块核对标签时发生同址刷新，禁止发送旧会话请求", async () => {
    await openPopup();
    const tab = await chrome.tabs.get(7);
    const gate = Promise.withResolvers();
    stub(chrome.tabs, "get", () => gate.promise);
    const updating = ActionPage.handleToggleModule("wheel", false);
    chrome.webNavigation.onCommitted.fire({ tabId: 7, frameId: 0, url: tab.url });
    gate.resolve(tab);
    await updating;
    assert.equal([], sessionRequests);
    assert.equal(true, document.querySelector("#bt-popup-module-wheel").disabled);
  });

  // T1 恢复保护：全文搜索失败提示、长站名完整保留于 title/aria-label、无痕与受限提示。
  should("T1: retains full origin in title/aria-label for long host and handles session restore failure", async () => {
    const longHost = "very-long-subdomain-name-for-layout-overflow-check.example.test:8443";
    const longUrl = `https://${longHost}/deep/path?q=secret`;
    stub(chrome.tabs, "query", async () => [{
      id: 7,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: longUrl,
      title: "Long",
    }]);
    stub(chrome.tabs, "get", async (id) => ({
      id,
      windowId: 3,
      active: true,
      incognito: false,
      status: "complete",
      url: longUrl,
      title: "Long",
    }));
    repository.sessionOverrides = { enabled: false };
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message?.handler === "browserToolbox.updateSession") return { ok: false };
      if (message?.handler === "browserToolbox.tabListOrigin") return { ok: true };
      if (message?.handler === "browserToolbox.markdownAction") return { ok: true };
      if (message?.handler === "browserToolbox.configuration") {
        return message.action === "read"
          ? { ok: true, value: { revision: 1 } }
          : { ok: true, value: { canPersistToggle: true, confirmRestoreRequired: false } };
      }
      return { ok: true };
    });
    await ActionPage.init(ActionPage.startContextEarly());
    const siteBtn = document.querySelector(".bt-popup-site-btn");
    assert.equal(longHost, siteBtn.textContent);
    assert.equal(`https://${longHost}`, siteBtn.title);
    assert.isTrue(siteBtn.getAttribute("aria-label").includes(`https://${longHost}`));
    document.querySelector("#bt-popup-session-toggle").click();
    await flushEvents();
    assert.isTrue(Boolean(ActionPage.siteError));
    assert.isFalse(document.querySelector("#bt-popup-session-toggle").disabled);
  });

  // T1 恢复保护：无复制块、无全文块、两者皆无时独立工作。
  should("T1: popup works cleanly without linkCopy or fullText blocks", async () => {
    settings.tools.popup = {
      preset: "custom",
      main: ["action:commandCenter", "action:tabs"],
      drawer: [],
    };
    const assigned = [];
    stub(globalThis, "location", { assign: (url) => assigned.push(String(url)) });
    await openPopup();
    assert.equal(null, document.querySelector('[data-block-id="block:linkCopy"]'));
    assert.equal(null, document.querySelector('[data-block-id="action:fullText"]'));
    assert.isTrue(Boolean(document.querySelector('[data-block-id="action:commandCenter"]')));
    assert.isTrue(Boolean(document.querySelector('[data-block-id="action:tabs"]')));
    assert.isTrue(Boolean(document.querySelector("#bt-popup-footer-customize")));
    assert.equal(null, document.querySelector("dialog.bt-link-copy"));
    assert.equal(false, siteToggle().disabled);
    document.querySelector('button[data-block-id="action:commandCenter"]').click();
    assert.equal(["chrome-extension://test/pages/command_center.html?popup=1&tabId=7"], assigned);
    document.querySelector('button[data-block-id="action:tabs"]').click();
    await flushEvents();
    assert.equal("BrowserToolbox.showTabList", requests.find((m) => m.invocation)?.invocation.commandName);
    switchAway();
    assert.equal(true, siteToggle().disabled);
  });

  // T1 恢复保护：全文搜索入口拒绝无痕、停用与来源变化并保留可操作状态。
  should("T1: fullText entry surfaces accurate errors without locking button permanently", async () => {
    let reply = { ok: false, code: "TOOLS_DISABLED" };
    const scrolled = [];
    stub(window.HTMLElement.prototype, "scrollIntoView", function () {
      scrolled.push(this.dataset.errorFor);
    });
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message?.handler === "browserToolbox.tabFullTextSearchPopup") return reply;
      if (message?.handler === "browserToolbox.tabListOrigin") return { ok: true };
      if (message?.handler === "browserToolbox.markdownAction") return { ok: true };
      if (message?.handler === "browserToolbox.configuration") {
        return message.action === "read"
          ? { ok: true, value: { revision: 1 } }
          : { ok: true, value: { canPersistToggle: true, confirmRestoreRequired: false } };
      }
      return { ok: true };
    });
    await ActionPage.init(ActionPage.startContextEarly());
    await flushEvents();
    document.querySelector('[data-block-id="action:fullText"] button').click();
    await flushEvents();
    const errNode = document.querySelector('.bt-popup-inline-error[data-error-for="action:fullText"]');
    assert.equal(msg("tabFullTextDisabled"), errNode.textContent);
    assert.equal(["action:fullText"], scrolled);
    assert.isFalse(document.querySelector('[data-block-id="action:fullText"] button').disabled);
    reply = { ok: false, code: "SOURCE_CHANGED" };
    document.querySelector('button[data-block-id="action:fullText"]').click();
    await flushEvents();
    assert.equal(msg("tabFullTextEntrySourceChanged"),
      document.querySelector('[data-error-for="action:fullText"]').textContent);
    assert.equal(["action:fullText", "action:fullText"], scrolled);
  });

  // T1 恢复保护：弹窗证明拒绝额外字段与无痕、失焦或断连后不回复旧挑战。
  should("T1: focus proof rejects extra fields, incognito, blur, and disconnect", async () => {
    const f = proofFixture();
    const client = connectPopupFocusProof(f.source, f.sourceUrl, {
      api: f.api,
      documentRef: f.doc,
      windowRef: f.win,
    });
    f.port.onMessage.fire({ type: "ready" });
    f.port.onMessage.fire({
      type: "challenge",
      id: "00000000-0000-4000-8000-000000000031",
      source: f.sourceIdentity,
      extra: true,
    });
    await flushEvents();
    assert.equal([], f.posted);
    f.win.dispatchEvent(new Event("blur"));
    assert.isFalse(client.connected);
    f.port.onMessage.fire({
      type: "challenge",
      id: "00000000-0000-4000-8000-000000000032",
      source: f.sourceIdentity,
    });
    await flushEvents();
    assert.equal([], f.posted);
  });

  // T1: 后台端口断连后仅允许原快照未失焦/未切页重连，失焦或切走再返回拒绝重连。
  should("T1: reconnectAllowed only when not blurred or switched after disconnect", async () => {
    const f1 = proofFixture();
    const c1 = connectPopupFocusProof(f1.source, f1.sourceUrl, {
      api: f1.api,
      documentRef: f1.doc,
      windowRef: f1.win,
    });
    f1.port.onDisconnect.fire();
    assert.isFalse(c1.connected);
    assert.isTrue(c1.reconnectAllowed);

    // 失焦后不得再允许重连。
    f1.win.dispatchEvent(new Event("blur"));
    assert.isFalse(c1.reconnectAllowed);

    // 切走再返回不得恢复重连资格。
    const f2 = proofFixture();
    const c2 = connectPopupFocusProof(f2.source, f2.sourceUrl, {
      api: f2.api,
      documentRef: f2.doc,
      windowRef: f2.win,
    });
    f2.port.onDisconnect.fire();
    assert.isTrue(c2.reconnectAllowed);
    f2.api.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
    f2.api.tabs.onActivated.fire({ tabId: 7, windowId: 3 });
    assert.isFalse(c2.reconnectAllowed);
  });

  // T1: 全局工具停用时禁用本地工具、页面动作与全文搜索，但仍保留设置与定制入口。
  should("T1: global tools disabled locks tools, page actions, and fullText", async () => {
    settings.tools.enabled = false;
    await ActionPage.init(ActionPage.startContextEarly());
    assert.isTrue(document.querySelector('[data-block-id="tool:json.format"] button').disabled);
    assert.isTrue(document.querySelector('[data-block-id="action:fullText"] button').disabled);
    document.querySelector("#bt-popup-drawer-toggle").click();
    assert.equal(3, document.querySelectorAll("#bt-popup-drawer button[data-page-action]").length);
    for (const name of pageActions) {
      assert.equal(true, pageButton(name).disabled);
      assert.isTrue(pageButton(name).title.includes(msg("popupToolsDisabledReason")));
    }
    assert.isFalse(document.querySelector("#bt-popup-customize").disabled);
    assert.isFalse(document.querySelector("#bt-popup-settings").disabled);
  });

  for (const [scope, banner] of [
    ["工具关闭", null],
    ["全局关闭", "popupGlobalDisabledBanner"],
    ["本站停用", "popupSiteDisabledBanner"],
    ["会话暂停", "popupAllSitesPaused"],
  ]) {
    should(`${scope}时三种页面动作均不得发送请求，恢复后仍用原文档`, async () => {
      await openPopup();
      document.querySelector("#bt-popup-drawer-toggle").click();
      if (scope === "工具关闭") settings.tools.enabled = false;
      if (scope === "全局关闭") settings.general.enabled = false;
      if (scope === "本站停用") {
        settings.siteRules = [{
          id: "site", matchType: "glob", pattern: "https://example.test/*", enabled: false, modules: {},
        }];
      }
      if (scope === "会话暂停") repository.sessionOverrides = { enabled: false };
      repository.emit();
      await flushEvents();
      if (banner) {
        assert.equal(msg(banner), document.querySelector(".bt-popup-banner-text").textContent);
      }
      if (scope === "全局关闭" || scope === "会话暂停") {
        assert.equal(true, siteToggle().disabled);
        await ActionPage.toggleSiteEnabled(false);
        assert.equal([], siteWrites());
      }
      if (scope === "全局关闭") {
        document.querySelector(".bt-popup-banner-action").click();
        await flushEvents();
        assert.equal("chrome-extension://test/pages/mouse_options.html", created[0].url);
      }
      if (scope === "本站停用") {
        assert.equal(false, siteToggle().disabled);
        assert.equal(false, siteToggle().checked);
      }
      for (const name of pageActions) {
        assert.equal(true, pageButton(name).disabled);
        pageButton(name).click();
        await ActionPage.handleBlockClick("page:" + name, { isTrusted: true });
      }
      assert.equal([], pageRequests());
      settings.tools.enabled = true;
      settings.general.enabled = true;
      settings.siteRules = [];
      repository.sessionOverrides = {};
      repository.emit();
      await flushEvents();
      for (const name of pageActions) {
        assert.equal(false, pageButton(name).disabled);
        await ActionPage.handleBlockClick("page:" + name, { isTrusted: true });
      }
      assert.equal(pageActions.map((action) => ({
        handler: "browserToolbox.pageAction", action, documentId: "source-doc",
      })), pageRequests());
    });
  }

  should("页面动作等待绑定时工具被关闭，不能沿用点击时的可用状态", async () => {
    const binding = Promise.withResolvers();
    intercept((m) => m.handler === "browserToolbox.tabListOrigin", () => binding.promise);
    await openPopup();
    const opening = ActionPage.handleBlockClick("page:images", { isTrusted: true });
    settings.tools.enabled = false;
    repository.emit();
    binding.resolve({ ok: true });
    await opening;
    assert.equal([], pageRequests());
    assert.equal(true, pageButton("images").disabled);
  });

  should("页面动作失败显示对应原因并滚入视口，切页后失效的动作不能重发", async () => {
    const scrolled = [];
    stub(window.HTMLElement.prototype, "scrollIntoView", function () {
      scrolled.push(this.dataset.errorFor);
    });
    intercept((m) => m.handler === "browserToolbox.pageAction",
      () => ({ ok: false, code: "PAGE_RELOAD_REQUIRED" }));
    await openPopup();
    document.querySelector("#bt-popup-drawer-toggle").click();
    await ActionPage.handleBlockClick("page:highlight", { isTrusted: true });
    assert.equal(msg("pageActionReload"), document.querySelector('[data-error-for="page:highlight"]').textContent);
    assert.equal("page:highlight", scrolled.at(-1));
    switchAway();
    for (const name of pageActions) {
      assert.equal(true, pageButton(name).disabled);
      await ActionPage.handleBlockClick("page:" + name, { isTrusted: true });
    }
    assert.equal(1, pageRequests().length);
  });

  // T1: 页面动作仅接受可信用户事件并传递初始顶层 documentId。
  should("T1: page action sends initial documentId and ignores untrusted click", async () => {
    const pageActions = [];
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message?.handler === "browserToolbox.pageAction") {
        pageActions.push(message);
        return { ok: true };
      }
      if (message?.handler === "browserToolbox.tabListOrigin") return { ok: true };
      if (message?.handler === "browserToolbox.markdownAction") return { ok: true };
      if (message?.handler === "browserToolbox.configuration") {
        return message.action === "read"
          ? { ok: true, value: { revision: 1 } }
          : { ok: true, value: { canPersistToggle: true, confirmRestoreRequired: false } };
      }
      return { ok: true };
    });
    settings.tools.popup = { preset: "clipper" };
    await ActionPage.init(ActionPage.startContextEarly());
    await flushEvents();
    await ActionPage.handleBlockClick("page:tables", { isTrusted: false });
    assert.equal(0, pageActions.length);
    await ActionPage.handleBlockClick("page:tables", { isTrusted: true });
    assert.equal(1, pageActions.length);
    assert.equal("tables", pageActions[0].action);
    assert.equal("source-doc", pageActions[0].documentId);
  });

  const formatKey = "browserToolboxLinkCopySingleFormat";
  const trackingKey = "browserToolboxLinkCopyStripTracking";
  const formatButton = (format) => document.querySelector(`button[data-link-format="${format}"]`);
  const copyButton = () => document.querySelector("#bt-popup-copy-link");
  const previewButton = () => document.querySelector("#bt-popup-preview-link");
  const dialog = () => document.querySelector("dialog.bt-link-copy");
  const linkFixture = (preferences = {}) => {
    const reads = [], writes = [], copied = [];
    const storage = globalThis.browser?.storage?.local || chrome.storage.local;
    stub(storage, "get", async (keys) => {
      reads.push(keys);
      return { ...preferences };
    });
    stub(storage, "set", async (patch) => {
      writes.push(patch);
      Object.assign(preferences, patch);
    });
    stub(navigator, "clipboard", { writeText: async (text) => copied.push(text) });
    return { reads, writes, copied, storage };
  };

  should("剪藏预设读取偏好并按网址、标题与网址、Markdown 复制，重置后重新打开沿用结果", async () => {
    const { reads, writes, copied } = linkFixture({ [formatKey]: "url", [trackingKey]: true });
    settings.tools.popup = { preset: "clipper" };
    await openPopup();
    assert.equal([[formatKey, trackingKey]], reads);
    assert.equal("true", formatButton("url").getAttribute("aria-pressed"));
    assert.equal(false, copyButton().disabled);
    copyButton().click();
    await flushEvents();
    assert.equal(["https://example.test/page"], copied);
    assert.isTrue(document.querySelector("#bt-popup-link-status").textContent.length > 0);
    formatButton("title").focus();
    formatButton("title").click();
    assert.equal("true", formatButton("title").getAttribute("aria-pressed"));
    assert.isTrue(document.activeElement === formatButton("title"));
    copyButton().click();
    await flushEvents();
    assert.equal("Example Page\nhttps://example.test/page", copied[1]);
    document.querySelector("#bt-popup-reset-link-prefs").focus();
    document.querySelector("#bt-popup-reset-link-prefs").click();
    await flushEvents();
    assert.equal([{ [formatKey]: "title" }, { [formatKey]: "markdown", [trackingKey]: false }], writes);
    assert.equal(true, document.querySelector("#bt-popup-reset-link-prefs").disabled);
    assert.isTrue(document.activeElement === formatButton("markdown"));
    await openPopup();
    assert.equal(1, document.querySelectorAll("dialog.bt-link-copy").length);
    assert.equal("true", formatButton("markdown").getAttribute("aria-pressed"));
    copyButton().click();
    await flushEvents();
    assert.equal("[Example Page](https://example.test/page)", copied[2]);
  });

  should("抽屉中的复制块用真实预览修改偏好，标题变化和切页立即清除旧输出", async () => {
    const { reads, copied, writes } = linkFixture();
    settings.tools.popup = { preset: "custom", main: ["action:tabs"], drawer: ["block:linkCopy"] };
    await openPopup();
    assert.equal(1, reads.length);
    assert.equal(true, previewButton().closest("#bt-popup-drawer").hidden);
    document.querySelector("#bt-popup-drawer-toggle").click();
    assert.equal(false, previewButton().closest("#bt-popup-drawer").hidden);
    previewButton().click();
    await flushEvents();
    const output = () => dialog().querySelector(".bt-link-copy__text").textContent;
    assert.equal(true, dialog().open);
    assert.equal("[Example Page](https://example.test/page)", output());
    assert.equal([], copied);
    dialog().querySelector('button[data-format="title"]').click();
    await flushEvents();
    assert.equal("Example Page\nhttps://example.test/page", output());
    assert.equal("true", formatButton("title").getAttribute("aria-pressed"));
    assert.equal([{ [formatKey]: "title" }], writes);
    chrome.tabs.onUpdated.fire(7, { title: "New Page" });
    assert.equal("", output());
    dialog().querySelector('[data-action="close"]').click();
    stub(chrome.tabs, "get", async () => ({
      ...ActionPage.context.getInitialTab(), title: "New Page",
    }));
    previewButton().click();
    await flushEvents();
    assert.equal("New Page\nhttps://example.test/page", output());
    switchAway();
    assert.equal("", output());
    assert.equal(true, dialog().querySelector('[data-action="copy"]').disabled);
    assert.equal(true, copyButton().disabled);
    assert.equal(true, previewButton().disabled);
    assert.equal(true, formatButton("url").disabled);
    assert.equal(true, document.querySelector("#bt-popup-reset-link-prefs").disabled);
    copyButton().click();
    await flushEvents();
    assert.equal([], copied);
  });

  should("复制失败走手动复制，切页清空手动文本且不可用旧来源重试", async () => {
    linkFixture();
    let attempts = 0;
    stub(navigator.clipboard, "writeText", async () => {
      attempts++;
      throw new Error("剪贴板拒绝");
    });
    settings.tools.popup = { preset: "clipper" };
    await openPopup();
    copyButton().click();
    await flushEvents();
    assert.equal(1, attempts);
    assert.equal(true, dialog().open);
    assert.equal(msg("linkCopyWriteFailed"), dialog().querySelector("h2").textContent);
    assert.equal("[Example Page](https://example.test/page)", dialog().querySelector("textarea").value);
    switchAway();
    assert.equal("", dialog().querySelector("textarea").value);
    await ActionPage.handleLinkCopyAction("copy");
    assert.equal(1, attempts);
  });

  should("配置实时装入和移除复制块，旧偏好读取不得覆盖新实例，移除后销毁预览和提示", async () => {
    const { storage, copied } = linkFixture();
    const gate = Promise.withResolvers();
    let loads = 0;
    stub(storage, "get", async () => ++loads === 1 ? await gate.promise : { [formatKey]: "title" });
    await openPopup();
    assert.equal(0, loads);
    assert.equal(null, dialog());
    settings.tools.popup = { preset: "clipper" };
    repository.emit();
    await flushEvents();
    const oldDialog = dialog();
    assert.equal(1, loads);
    assert.equal(true, copyButton().disabled);
    settings.tools.popup = { preset: "minimal" };
    repository.emit();
    assert.equal(false, oldDialog.isConnected);
    assert.equal(null, copyButton());
    settings.tools.popup = { preset: "custom", main: [], drawer: ["block:linkCopy"] };
    repository.emit();
    repository.emit();
    await flushEvents();
    assert.equal(2, loads);
    assert.equal(false, copyButton().disabled);
    gate.resolve({ [formatKey]: "url" });
    await flushEvents();
    assert.equal("true", formatButton("title").getAttribute("aria-pressed"));
    assert.equal(1, document.querySelectorAll("dialog.bt-link-copy").length);
    document.querySelector("#bt-popup-drawer-toggle").click();
    copyButton().click();
    await flushEvents();
    assert.equal(["Example Page\nhttps://example.test/page"], copied);
    previewButton().click();
    await flushEvents();
    assert.equal(true, dialog().open);
    settings.tools.popup = { preset: "developer" };
    repository.emit();
    assert.equal(null, dialog());
    assert.equal(null, document.querySelector(".bt-link-copy__toast"));
    assert.equal(null, ActionPage.linkCopy);
    ActionPage.destroy();
    settings.tools.popup = { preset: "clipper" };
    repository.emit();
    assert.equal(null, dialog());
  });

  should("复制复核还未完成时移除积木，不得写剪贴板或污染重新装入的状态", async () => {
    const { copied } = linkFixture();
    settings.tools.popup = { preset: "clipper" };
    await openPopup();
    const tab = await chrome.tabs.get(7);
    const gate = Promise.withResolvers();
    stub(chrome.tabs, "get", () => gate.promise);
    copyButton().click();
    settings.tools.popup = { preset: "minimal" };
    repository.emit();
    settings.tools.popup = { preset: "clipper" };
    repository.emit();
    gate.resolve(tab);
    await flushEvents();
    assert.equal([], copied);
    assert.equal(null, document.querySelector("#bt-popup-link-status"));
    assert.equal(false, copyButton().disabled);
  });

  should("弹窗与预览依次选择格式，较慢的首次保存不能覆盖最后选择", async () => {
    const { storage, writes } = linkFixture();
    const gate = Promise.withResolvers();
    const save = storage.set;
    stub(storage, "set", async (patch) => {
      if (patch[formatKey] === "title") await gate.promise;
      await save(patch);
    });
    settings.tools.popup = { preset: "clipper" };
    await openPopup();
    formatButton("title").click();
    await flushEvents();
    previewButton().click();
    await flushEvents();
    dialog().querySelector('button[data-format="url"]').click();
    await flushEvents();
    gate.resolve();
    await flushEvents();
    assert.equal([{ [formatKey]: "title" }, { [formatKey]: "url" }], writes);
    await openPopup();
    assert.equal("true", formatButton("url").getAttribute("aria-pressed"));
  });

  should("偏好保存失败有本地化提示，重试成功后不残留旧错误", async () => {
    const { storage } = linkFixture();
    let fail = true;
    stub(storage, "set", async () => {
      if (fail) throw new Error("偏好写入失败");
    });
    settings.tools.popup = { preset: "clipper" };
    await openPopup();
    formatButton("url").click();
    await flushEvents();
    assert.equal(msg("linkCopyPreferenceSaveFailed"),
      document.querySelector("#bt-popup-link-status.is-error").textContent);
    fail = false;
    formatButton("title").click();
    await flushEvents();
    assert.equal(null, document.querySelector("#bt-popup-link-status"));
  });

  should("隐私窗口不读写持久偏好且不开放本站写入", async () => {
    const { reads, writes } = linkFixture();
    const tab = { ...await chrome.tabs.get(7), incognito: true };
    stub(chrome.extension, "inIncognitoContext", true);
    stub(chrome.tabs, "query", async () => [tab]);
    stub(chrome.tabs, "get", async () => ({ ...tab }));
    stub(chrome.windows, "get", async () => ({ id: 3, type: "normal", incognito: true, focused: true }));
    settings.tools.popup = { preset: "clipper" };
    await openPopup();
    formatButton("url").click();
    await flushEvents();
    assert.equal("true", formatButton("url").getAttribute("aria-pressed"));
    assert.equal([], reads);
    assert.equal([], writes);
    await ActionPage.toggleSiteEnabled(false);
    assert.equal([], siteWrites());
    assert.equal(true, siteToggle().disabled);
  });

  // P2-2/P2-3/P2-4 单元回归：SiteRulesEditor viewKeyFor 与 PopupLayoutBuilder 校验/高亮/撤销。
  should("P2-2: SiteRulesEditor uses unique view keys for missing/duplicate IDs without mutating rule.id", async () => {
    await import("../../../../pages/settings/site_rules_editor.js");
    const rules = [
      { matchType: "glob", pattern: "https://noid.test/*", enabled: true, modules: {} },
      { id: "dup", matchType: "glob", pattern: "https://a.test/*", enabled: true, modules: {} },
      { id: "dup", matchType: "glob", pattern: "https://b.test/*", enabled: false, modules: {} },
      { id: "uniq", matchType: "glob", pattern: "https://u.test/*", enabled: true, modules: {} },
    ];
    const body = document.createElement("tbody");
    const editor = new BrowserToolboxSiteRulesEditor.SiteRulesEditor({
      body,
      getRules: () => rules,
      message: (k) => k,
      onChange: () => {},
      documentRef: document,
    });
    const keys = rules.map((r) => editor.viewKeyFor(r));
    assert.equal(4, new Set(keys).size);
    assert.equal("uniq", keys[3]);
    assert.isFalse(Object.hasOwn(rules[0], "id"));
    assert.equal("dup", rules[1].id);
    assert.equal("dup", rules[2].id);
  });

  should("P2-3 & P2-4 & UI-03: PopupLayoutBuilder blocks 25-codepoint/control-char labels, syncs table row highlight, and clears history on save", async () => {
    await import("../../../../lib/browser_toolbox/shared/popup_blocks.js");
    await import("../../../../pages/popup/popup_renderer.js");
    await import("../../../../pages/popup/popup_layout_builder.js");
    const host = document.createElement("div");
    document.body.append(host);
    const localSettings = BrowserToolboxSettingsSchema.clone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
    let dirtyCalls = 0;
    const builder = new BrowserToolboxPopupLayoutBuilder.PopupLayoutBuilder({
      container: host,
      documentRef: document,
      message: (k) => k,
      getSettings: () => localSettings,
      onDirty: () => { dirtyCalls += 1; },
    });
    builder.loadFromSettings(localSettings, { clearHistory: true });
    builder.setViewMode("table");
    // 先选中第 2 行，然后聚焦第 1 行输入框 -> 高亮必须同步切至第 1 行。
    const row2 = host.querySelector('[data-editor-row="tool:codec.transform"]');
    const input1 = host.querySelector('input[data-label-block-id="tool:json.format"]');
    builder.selectedBlockId = "tool:codec.transform";
    builder.render();
    const freshInput1 = host.querySelector('input[data-label-block-id="tool:json.format"]');
    freshInput1.dispatchEvent(new window.Event("focus"));
    assert.equal("tool:json.format", builder.selectedBlockId);
    assert.isTrue(host.querySelector('[data-editor-row="tool:json.format"]').classList.contains("is-selected"));
    assert.isFalse(host.querySelector('[data-editor-row="tool:codec.transform"]').classList.contains("is-selected"));
    void row2;
    void input1;

    // 24 码点（含 emoji）合法；25 码点拦截保存。
    const ok24 = "😀".repeat(24);
    builder.updateItemLabel("tool:json.format", ok24, { fromTable: true });
    assert.isTrue(builder.validateBeforeSave().ok);
    const bad25 = "😀".repeat(25);
    builder.updateItemLabel("tool:json.format", bad25, { fromTable: true });
    assert.isFalse(builder.validateBeforeSave().ok);
    assert.equal(bad25, builder.pendingInvalidInputs.get("tool:json.format"));
    // 控制字符拦截。
    builder.updateItemLabel("tool:json.format", "bad\u0007name", { fromTable: true });
    assert.isFalse(builder.validateBeforeSave().ok);
    // 纠正并保存（clearHistory: true）后撤销栈与移除缓存必须清空。
    builder.updateItemLabel("tool:json.format", "格式化", { fromTable: true });
    assert.isTrue(builder.validateBeforeSave().ok);
    builder.selectPreset("geekCompact");
    assert.isTrue(builder.undoStack.length > 0);
    assert.isTrue(dirtyCalls > 0);
    builder.applyToSettings(localSettings);
    builder.loadFromSettings(localSettings, { clearHistory: true });
    assert.equal(0, builder.undoStack.length);
    assert.equal(0, builder.removedCache.size);
    assert.equal("geekCompact", builder.draftState.preset);
    builder.destroy();
    host.remove();
  });
});

context("弹窗来源和命令中心", () => {
  const flushEvents = () => new Promise((resolve) => setTimeout(resolve, 0));

  should("原生弹窗只在可见聚焦且原网页身份仍有效时回复单次挑战", async () => {
    const f = proofFixture();
    const id = "00000000-0000-4000-8000-000000000001";
    let portName;
    const connect = f.api.runtime.connect;
    f.api.runtime.connect = (options) => {
      portName = options.name;
      return connect(options);
    };
    const client = connectPopupFocusProof(f.source, f.sourceUrl, {
      api: f.api,
      documentRef: f.doc,
      windowRef: f.win,
    });
    assert.equal("browser-toolbox.tab-full-text-search.popup-focus.v1", portName);
    f.port.onMessage.fire({ type: "challenge", id, source: f.sourceIdentity });
    await flushEvents();
    assert.equal([], f.posted);
    f.port.onMessage.fire({ type: "ready" });
    f.port.onMessage.fire({ type: "challenge", id, source: f.sourceIdentity });
    await flushEvents();
    assert.equal([{ type: "proof", id }], f.posted);
    f.port.onMessage.fire({ type: "challenge", id, source: f.sourceIdentity });
    await flushEvents();
    assert.equal(1, f.posted.length);
    assert.isTrue(client.connected);
    client.close();
    assert.isFalse(client.connected);
    assert.isTrue(f.port.disconnected);
  });

  should("弹窗证明拒绝额外字段、无痕及来源文档或标签变化", async () => {
    const f = proofFixture();
    const client = connectPopupFocusProof(f.source, f.sourceUrl, {
      api: f.api,
      documentRef: f.doc,
      windowRef: f.win,
    });
    f.port.onMessage.fire({ type: "ready" });
    const challenge = (n, changes = {}) => ({
      type: "challenge",
      id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      source: f.sourceIdentity,
      ...changes,
    });
    f.port.onMessage.fire(challenge(1, { extra: true }));
    f.port.onMessage.fire(challenge(2, { source: { ...f.sourceIdentity, url: f.sourceUrl } }));
    f.port.onMessage.fire(challenge(3, { source: { ...f.sourceIdentity, incognito: true } }));
    f.port.onMessage.fire(challenge(4, { source: { ...f.sourceIdentity, documentId: "other" } }));
    f.port.onMessage.fire(challenge(5, { id: "not-a-uuid" }));
    f.state.sourceDocument = "refreshed-doc";
    f.port.onMessage.fire(challenge(6));
    await flushEvents();
    f.state.sourceDocument = "source-doc";
    f.state.sourceUrl = "https://example.test/changed";
    f.port.onMessage.fire(challenge(7));
    await flushEvents();
    f.state.sourceUrl = f.sourceUrl;
    f.state.activeId = 8;
    f.port.onMessage.fire(challenge(8));
    await flushEvents();
    assert.equal([], f.posted);
    client.close();
  });

  should("失焦、隐藏或断连后不回复正在等待的旧挑战", async () => {
    for (const kind of ["blur", "hidden", "disconnect"]) {
      const f = proofFixture();
      const client = connectPopupFocusProof(f.source, f.sourceUrl, {
        api: f.api,
        documentRef: f.doc,
        windowRef: f.win,
      });
      f.port.onMessage.fire({ type: "ready" });
      let release;
      const query = f.api.tabs.query.bind(f.api.tabs);
      f.api.tabs.query = async () => {
        await new Promise((resolve) => release = resolve);
        return await query();
      };
      f.port.onMessage.fire({
        type: "challenge",
        id: "00000000-0000-4000-8000-000000000010",
        source: f.sourceIdentity,
      });
      await flushEvents();
      assert.isTrue(typeof release === "function");
      if (kind === "blur") {
        f.state.focused = false;
        f.win.dispatchEvent(new Event("blur"));
        f.state.focused = true;
      } else if (kind === "hidden") {
        f.doc.hidden = true;
        f.doc.visibilityState = "hidden";
        f.doc.dispatchEvent(new Event("visibilitychange"));
        f.doc.hidden = false;
        f.doc.visibilityState = "visible";
      } else {
        f.port.onDisconnect.fire();
      }
      assert.isFalse(client.connected);
      assert.equal(kind === "disconnect", client.reconnectAllowed);
      assert.equal(kind !== "disconnect", Boolean(f.port.disconnected));
      release();
      await flushEvents();
      assert.equal([], f.posted);
      f.port.onMessage.fire({
        type: "challenge",
        id: "00000000-0000-4000-8000-000000000011",
        source: f.sourceIdentity,
      });
      await flushEvents();
      assert.equal([], f.posted);
      client.close();
    }
  });

  should("受控结果页激活后只接受同窗、同文档的后台目标", async () => {
    for (const extensionSource of [false, true]) {
      const f = proofFixture({ extensionSource });
      const client = connectPopupFocusProof(f.source, f.sourceUrl, {
        api: f.api,
        documentRef: f.doc,
        windowRef: f.win,
      });
      f.port.onMessage.fire({ type: "ready" });
      f.state.activeId = 8;
      f.api.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
      const id = "00000000-0000-4000-8000-000000000020";
      f.port.onMessage.fire({
        type: "challenge",
        id,
        source: f.sourceIdentity,
        target: f.targetIdentity,
      });
      await flushEvents();
      assert.equal([{ type: "proof", id }], f.posted);
      f.state.targetDocument = "forged-doc";
      f.port.onMessage.fire({
        type: "challenge",
        id: "00000000-0000-4000-8000-000000000021",
        source: f.sourceIdentity,
        target: f.targetIdentity,
      });
      await flushEvents();
      f.state.targetDocument = "result-doc";
      f.state.targetUrl = "chrome-extension://test/pages/tab_list.html";
      f.port.onMessage.fire({
        type: "challenge",
        id: "00000000-0000-4000-8000-000000000022",
        source: f.sourceIdentity,
        target: f.targetIdentity,
      });
      await flushEvents();
      f.port.onMessage.fire({
        type: "challenge",
        id: "00000000-0000-4000-8000-000000000023",
        source: f.sourceIdentity,
        target: { ...f.targetIdentity, windowId: 4 },
      });
      await flushEvents();
      assert.equal(1, f.posted.length);
      client.close();
    }
  });

  should("本扩展页只能使用一致的顶层原生上下文，空 frame 可安全回退", async () => {
    const tab = {
      id: 7,
      windowId: 3,
      active: true,
      incognito: false,
      url: "chrome-extension://test/pages/mouse_options.html#toolsOverview",
    };
    const ctx = {
      contextType: "TAB",
      frameId: 0,
      tabId: 7,
      windowId: 3,
      incognito: false,
      documentId: "doc-extension",
      documentUrl: tab.url,
    };
    stub(chrome.runtime, "getURL", (path) => `chrome-extension://test/${path}`);
    let current = { ...tab }, frame = null, contexts = [{ ...ctx }], frameCalls = 0;
    stub(chrome.tabs, "get", async () => ({ ...current }));
    stub(chrome, "webNavigation", {
      getFrame: async () => {
        frameCalls++;
        return frame;
      },
    });
    stub(chrome.runtime, "getContexts", async (filter) => {
      assert.equal({ contextTypes: ["TAB"], tabIds: [7] }, filter);
      return contexts;
    });
    assert.equal({
      source: { tabId: 7, windowId: 3, documentId: "doc-extension", incognito: false },
      code: null,
    }, await capturePopupSource(tab));
    assert.isTrue(frameCalls > 0);

    for (
      const change of [
        { contextType: "POPUP" },
        { frameId: 1 },
        { tabId: 8 },
        { windowId: 4 },
        { incognito: true },
        { documentId: "" },
        { documentLifecycle: "cached" },
        { documentUrl: "chrome-extension://test/pages/mouse_options.html#other" },
        { documentUrl: "chrome-extension://other/pages/mouse_options.html#toolsOverview" },
      ]
    ) {
      contexts = [{ ...ctx, ...change }];
      assert.equal("DOCUMENT_ID_UNAVAILABLE", (await capturePopupSource(tab)).code);
    }
    contexts = [{ ...ctx }, { ...ctx }];
    assert.equal("DOCUMENT_ID_UNAVAILABLE", (await capturePopupSource(tab)).code);
    contexts = [{ ...ctx }];
    for (
      const change of [
        { documentId: "doc-other" },
        { documentLifecycle: "cached" },
        { url: "chrome-extension://test/pages/mouse_options.html#other" },
        { documentId: "" },
      ]
    ) {
      frame = { documentId: "doc-extension", documentLifecycle: "active", url: tab.url, ...change };
      assert.equal("SOURCE_CHANGED", (await capturePopupSource(tab)).code);
    }
    frame = null;
    current = { ...tab, active: false };
    assert.equal("SOURCE_CHANGED", (await capturePopupSource(tab)).code);
    current = { ...tab, url: "chrome-extension://test/pages/mouse_options.html#other" };
    assert.equal("SOURCE_CHANGED", (await capturePopupSource(tab)).code);
    current = { ...tab };
    let calls = 0;
    chrome.tabs.get = async () => ++calls === 1 ? { ...tab } : { ...tab, windowId: 4 };
    assert.equal("SOURCE_CHANGED", (await capturePopupSource(tab)).code);
    assert.equal(
      "INCOGNITO_UNAVAILABLE",
      (await capturePopupSource({ ...tab, incognito: true })).code,
    );
    assert.equal(
      "RESTRICTED",
      (await capturePopupSource({
        ...tab,
        url: "chrome-extension://other/pages/mouse_options.html",
      })).code,
    );
    assert.equal(
      "RESTRICTED",
      (await capturePopupSource({ ...tab, url: "chrome://settings/" })).code,
    );
  });

  should("弹窗命令中心在来源不可核验时显示对应提示且不发送执行请求", async () => {
    await testHelper.jsdomStub("pages/command_center.html");
    stub(globalThis, "BrowserToolboxTheme", { applyStoredTheme: async () => {}, watchTheme() {} });
    stub(chrome.tabs, "onUpdated", { addListener() {}, removeListener() {} });
    const messages = [];
    stub(chrome.runtime, "sendMessage", async (message) => {
      messages.push(message);
      if (message.action === "open") {
        return {
          ok: true,
          target: null,
          toolsEnabled: true,
          tabState: null,
          commands: [{
            name: "BrowserToolbox.openTabFullTextSearch",
            title: "Full text search",
            supportedInputs: ["ui"],
            exactSearchAliases: ["ft"],
            execution: "background",
          }],
        };
      }
      return { ok: false, code: "TOOLS_DISABLED" };
    });
    const panel = createCommandPanel(() => {});
    const choose = async () => {
      const input = document.querySelector("#command-center-search");
      input.value = "ft";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushEvents();
    };
    await panel.open({}, {}, { fullTextPopupSource: null, fullTextPopupSourceError: "RESTRICTED" });
    await choose();
    assert.equal(
      BrowserToolboxI18n.message("tabFullTextEntryRestricted"),
      document.querySelector("#command-center-status").textContent,
    );
    assert.equal(0, messages.filter((message) => message.action === "execute").length);
    assert.isFalse(Object.hasOwn(messages[0], "fullTextPopupSourceError"));
    await panel.open({}, {}, {
      fullTextPopupSource: {
        tabId: 7,
        windowId: 3,
        documentId: "doc-extension",
        incognito: false,
      },
    });
    await choose();
    assert.equal(1, messages.filter((message) => message.action === "execute").length);
    assert.equal(
      BrowserToolboxI18n.message("tabFullTextDisabled"),
      document.querySelector("#command-center-status").textContent,
    );
    panel.reset();
  });
});
