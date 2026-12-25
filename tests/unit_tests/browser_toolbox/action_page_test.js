import * as testHelper from "../test_helper.js";
import { JSDOM } from "jsdom";
import { ActionPage } from "../../../pages/action.js";
import { createCommandPanel } from "../../../pages/command_center.js";
import { connectPopupFocusProof } from "../../../pages/tab_full_text_search/popup_source.js";

function proofFixture({ extensionSource = false } = {}) {
  const chromeEvent = () => {
    const listeners = new Set();
    return { addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
      fire: (...args) => { for (const listener of [...listeners]) listener(...args); } };
  };
  const sourceUrl = extensionSource
    ? "chrome-extension://test/pages/mouse_options.html#toolsOverview" : "https://example.test/page";
  const source = { tabId: 7, windowId: 3, documentId: "source-doc", incognito: false,
    ...(!extensionSource ? { url: sourceUrl } : {}) };
  const sourceIdentity = { tabId: 7, windowId: 3, documentId: "source-doc", incognito: false };
  const targetIdentity = { tabId: 8, windowId: 3, documentId: "result-doc", incognito: false };
  const state = { activeId: 7, focused: true, sourceUrl, sourceDocument: "source-doc",
    targetUrl: "chrome-extension://test/pages/tab_full_text_search.html", targetDocument: "result-doc" };
  const doc = new EventTarget();
  doc.visibilityState = "visible";
  doc.hidden = false;
  doc.hasFocus = () => state.focused;
  const win = new EventTarget();
  const posted = [], onMessage = chromeEvent(), onDisconnect = chromeEvent();
  const port = { onMessage, onDisconnect, postMessage: (message) => posted.push(message),
    disconnect() { this.disconnected = true; onDisconnect.fire(); } };
  const tabs = {
    onActivated: chromeEvent(), onUpdated: chromeEvent(), onRemoved: chromeEvent(), onDetached: chromeEvent(),
    async get(id) {
      if (![7, 8].includes(id)) throw new Error("missing");
      return { id, windowId: 3, active: state.activeId === id, incognito: false,
        url: id === 7 ? state.sourceUrl : state.targetUrl };
    },
    async query() { return [await this.get(state.activeId)]; },
  };
  const api = { tabs,
    runtime: { connect: () => port, getURL: (path) => `chrome-extension://test/${path}`,
      getContexts: async ({ tabIds }) => {
        const id = tabIds[0];
        return [{ contextType: "TAB", tabId: id, frameId: 0, windowId: 3, incognito: false,
          documentId: id === 7 ? state.sourceDocument : state.targetDocument,
          documentUrl: id === 7 ? state.sourceUrl : state.targetUrl }];
      } },
    webNavigation: { getFrame: async ({ tabId }) => tabId === 7 && !extensionSource
      ? { documentId: state.sourceDocument, url: state.sourceUrl, documentLifecycle: "active" } : null },
  };
  return { source, sourceIdentity, targetIdentity, sourceUrl, state, doc, win, port, posted, api };
}

context("BrowserToolbox action popup width constraints", () => {
  should("主体以可用内容宽度为上限，同时保留原生弹窗和极窄窗口约束", async () => {
    const css = await Deno.readTextFile(new URL("../../../pages/action.css", import.meta.url));
    const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>");
    const style = dom.window.document.createElement("style");
    style.textContent = css;
    dom.window.document.head.append(style);
    const rules = [...style.sheet.cssRules];
    const rule = (items, selector) => [...items].find((item) => item.selectorText === selector);
    const media = (condition) => rules.find((item) => item.media?.mediaText === condition);
    const body = rule(rules, "body.browser-toolbox-action-page").style;
    const root = rule(rules, "html").style;
    const scrollbar = rule(rules, "html::-webkit-scrollbar").style;

    // 百分比相对根内容区，避免把垂直滚动条包含进主体宽度。
    assert.equal("400px", body.getPropertyValue("width"));
    assert.equal("100%", body.getPropertyValue("max-width"));
    assert.equal("0", body.getPropertyValue("min-width"));
    assert.equal("auto", body.getPropertyValue("height"));
    assert.equal("border-box", body.getPropertyValue("box-sizing"));
    assert.equal("hidden", root.getPropertyValue("overflow-x"));
    assert.equal("auto", root.getPropertyValue("overflow-y"));
    assert.equal("5px", scrollbar.getPropertyValue("width"));
    const resetFooter = rule(rules,
      ".browser-toolbox-action-page:has(.browser-toolbox-link-reset:not([hidden])) .browser-toolbox-action-footer");
    assert.equal("static", resetFooter.style.getPropertyValue("position"));

    const nativeRules = media("(max-height: 600px)").cssRules;
    const nativeRoot = rule(nativeRules, "html").style;
    const nativeBody = rule(nativeRules, "body.browser-toolbox-action-page").style;
    const nativeRootWidth = nativeRoot.getPropertyValue("width");
    const nativeBodyWidth = nativeBody.getPropertyValue("width");
    assert.equal("400px", nativeRootWidth);
    assert.equal("border-box", nativeRoot.getPropertyValue("box-sizing"));
    assert.equal("0", nativeRoot.getPropertyValue("min-width"));
    assert.equal("100%", nativeRoot.getPropertyValue("max-width"));
    assert.equal(
      "max(0px, calc(5px - (100vw - 100%)))",
      nativeRoot.getPropertyValue("padding-right"),
    );
    assert.equal("395px", nativeBodyWidth);
    assert.equal("0", nativeBody.getPropertyValue("min-width"));
    assert.equal("100%", nativeBody.getPropertyValue("max-width"));
    const widthDifference = parseFloat(nativeRootWidth) - parseFloat(nativeBodyWidth);
    assert.equal(5, widthDifference);
    assert.equal(parseFloat(scrollbar.getPropertyValue("width")), widthDifference);

    const narrowRules = media("(max-width: 260px)").cssRules;
    assert.isFalse(Boolean(rule(narrowRules, "body.browser-toolbox-action-page")));
    assert.equal(
      "static",
      rule(narrowRules, ".browser-toolbox-action-page .browser-toolbox-action-brand").style
        .getPropertyValue("position"),
    );
    const compactRules = media("(max-width: 360px), (max-height: 420px)").cssRules;
    assert.equal(
      "static",
      rule(compactRules, ".browser-toolbox-action-page .browser-toolbox-action-footer").style
        .getPropertyValue("position"),
    );
    const lowRules = media("(max-height: 420px)").cssRules;
    assert.equal(
      "static",
      rule(lowRules, ".browser-toolbox-action-page .browser-toolbox-action-brand").style
        .getPropertyValue("position"),
    );
    dom.window.close();
  });
});

context("BrowserToolbox action page", () => {
  let repository;
  let settings;
  let created;
  const flushEvents = () => new Promise((resolve) => setTimeout(resolve, 0));

  setup(async () => {
    await testHelper.jsdomStub("pages/action.html");
    settings = BrowserToolboxSettingsSchema.clone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
    settings.general.language = "en";
    const listeners = new Set();
    repository = {
      sessionOverrides: {},
      async ensureLoaded() {},
      async getStoredLocale() {
        return "en";
      },
      getSettings() {
        return settings;
      },
      getEffectiveSettings(url) {
        return BrowserToolboxSettingsPolicy.withEffectiveSettings(settings, url, {
          sessionOverrides: this.sessionOverrides,
        });
      },
      async setSessionOverrides(overrides) {
        this.sessionOverrides = overrides;
        for (const listener of listeners) listener();
      },
      async clearSessionOverrides() {
        this.sessionOverrides = {};
        for (const listener of listeners) listener();
      },
      addEventListener(listener) {
        listeners.add(listener);
      },
    };
    created = [];
    stub(globalThis, "BrowserToolboxSettingsRepositoryInstance", repository);
    stub(globalThis, "close", () => {});
    stub(chrome.runtime, "getURL", (path) => `chrome-extension://test/${path}`);
    stub(chrome.tabs, "create", async (tab) => created.push(tab));
    stub(
      chrome.tabs,
      "query",
      async () => [{ id: 7, url: "https://example.com/private?secret=1" }],
    );
    stub(chrome.tabs, "sendMessage", async () => ({}));
    stub(chrome.runtime, "sendMessage", async ({ handler, action, patch }) => {
      if (handler !== "browserToolbox.updateSession") return;
      if (action === "restore") await repository.clearSessionOverrides();
      else await repository.setSessionOverrides({ ...repository.sessionOverrides, ...patch });
      return { ok: true };
    });
  });

  teardown(() => {
    ActionPage.fullTextFocusProof?.close();
    ActionPage.fullTextFocusProof = null;
    ActionPage.fullTextSource = null;
    ActionPage.fullTextSourceError = null;
    BrowserToolboxI18n.setLocale("auto");
  });

  should("站点、会话、增强和工具的键盘顺序与显示顺序一致", () => {
    const ids = [...document.querySelector(".browser-toolbox-action-shell").children]
      .map((node) => node.id)
      .filter((id) => ["browser-toolbox-controls", "browser-toolbox-session-controls",
        "browser-toolbox-enhancement-summary", "browser-toolbox-tools"].includes(id));
    assert.equal(["browser-toolbox-controls", "browser-toolbox-session-controls",
      "browser-toolbox-enhancement-summary", "browser-toolbox-tools"], ids);
    assert.equal(["browser-toolbox-toggle-mouse", "browser-toolbox-toggle-keyboard",
      "browser-toolbox-toggle-drag", "browser-toolbox-toggle-wheel"],
      [...document.querySelectorAll(".browser-toolbox-enhancement-grid input")].map((node) => node.id));
  });

  should("restore all session overrides and honor saved site rules after pausing", async () => {
    settings.siteRules.push({ pattern: "https://example.com/*", modules: { mouse: false } });
    await ActionPage.init();
    const button = document.querySelector("#browser-toolbox-disable-session");
    const scope = document.querySelector(".browser-toolbox-section-count");
    assert.equal("3/4", scope.textContent);
    button.click();
    await flushEvents();
    assert.equal({ enabled: false }, repository.sessionOverrides);
    assert.isFalse(
      repository.getEffectiveSettings("https://other.example/").effectiveModules.keyboard,
    );
    assert.isFalse(button.disabled);
    assert.isTrue(document.querySelector("#browser-toolbox-toggle-keyboard").disabled);
    assert.equal(BrowserToolboxI18n.message("actionScopeSessionPaused"), scope.textContent);
    assert.equal(BrowserToolboxI18n.message("inactive"), document.querySelector("#browser-toolbox-site-badge").textContent);
    button.click();
    await flushEvents();
    assert.equal({}, repository.sessionOverrides);
    assert.isTrue(repository.getEffectiveSettings("https://other.example/").effectiveModules.mouse);
    assert.isFalse(repository.getEffectiveSettings("https://example.com/").effectiveModules.mouse);
    assert.isFalse(document.querySelector("#browser-toolbox-toggle-keyboard").disabled);
    assert.isTrue(document.querySelector("#browser-toolbox-toggle-keyboard").checked);
    assert.equal("3/4", scope.textContent);
  });

  should("distinguish a saved disabled site from a paused session", async () => {
    settings.siteRules.push({ pattern: "https://example.com/*", modules: { enabled: false } });
    await ActionPage.init();
    const scope = document.querySelector(".browser-toolbox-section-count");
    assert.equal(BrowserToolboxI18n.message("actionScopeSiteDisabled"), scope.textContent);
    assert.isTrue(document.querySelector("#browser-toolbox-controls").classList.contains("is-site-disabled"));
    document.querySelector("#browser-toolbox-disable-session").click();
    await flushEvents();
    assert.equal(BrowserToolboxI18n.message("actionScopeSessionPaused"), scope.textContent);
    assert.equal(BrowserToolboxI18n.message("inactive"), document.querySelector("#browser-toolbox-site-badge").textContent);
  });

  should("只对已核实来源显示运行状态，并随暂停和站点规则变化", async () => {
    stub(ActionPage, "actionLinks", { hasValidSource: () => true });
    await ActionPage.initSessionControls();
    await ActionPage.initBrowserToolboxControls({ id: 7, url: "https://example.com/" });
    const running = document.querySelector(".browser-toolbox-running");
    const status = document.querySelector("#browser-toolbox-session-status");
    assert.isFalse(running.hidden);
    assert.isTrue(status.hidden);
    await repository.setSessionOverrides({ enabled: false });
    assert.isTrue(running.hidden);
    assert.isFalse(status.hidden);
    assert.equal(BrowserToolboxI18n.message("sessionDisabled"), status.textContent);
    await repository.clearSessionOverrides();
    assert.isFalse(running.hidden);
    assert.isTrue(status.hidden);
    settings.siteRules.push({ pattern: "https://example.com/*", modules: { enabled: false } });
    await repository.setSessionOverrides({});
    assert.isTrue(running.hidden);
    settings.siteRules.length = 0;
    ActionPage.actionLinks.hasValidSource = () => false;
    await repository.setSessionOverrides({});
    assert.isTrue(running.hidden);
    ActionPage.actionLinks.hasValidSource = () => true;
    const getEffectiveSettings = repository.getEffectiveSettings.bind(repository);
    repository.getEffectiveSettings = (url) => {
      const effective = getEffectiveSettings(url);
      delete effective.effectiveModules.enabled;
      return effective;
    };
    await repository.setSessionOverrides({});
    assert.isTrue(running.hidden);
  });

  should("restore a legacy pause from a restricted page and keep all tools working", async () => {
    repository.sessionOverrides = { enabled: false, mouse: false, keyboard: false, cursor: false };
    stub(chrome.tabs, "query", async () => [{ id: 7, url: "chrome://extensions/" }]);
    stub(chrome.tabs, "sendMessage", async () => {
      throw new Error("No receiver");
    });
    await ActionPage.init();
    assert.equal("block", document.querySelector("#not-enabled-error").style.display);
    assert.isTrue(document.querySelector(".browser-toolbox-running").hidden);
    assert.equal("flex", document.querySelector("#browser-toolbox-session-controls").style.display);
    assert.isTrue(document.querySelector("#browser-toolbox-open-help").disabled);
    document.querySelector("#browser-toolbox-all-tools").click();
    await flushEvents();
    assert.equal("chrome-extension://test/pages/mouse_options.html#toolsOverview", created[0].url);
    document.querySelector("#browser-toolbox-disable-session").click();
    await flushEvents();
    assert.equal({}, repository.sessionOverrides);
  });

  should("keep a failed restore actionable without losing session overrides", async () => {
    repository.sessionOverrides = { enabled: false };
    stub(repository, "clearSessionOverrides", async () => {
      throw new Error("Storage unavailable");
    });
    await ActionPage.initSessionControls();
    const button = document.querySelector("#browser-toolbox-disable-session");
    button.click();
    await flushEvents();
    assert.equal({ enabled: false }, repository.sessionOverrides);
    assert.isFalse(button.disabled);
    assert.equal(
      BrowserToolboxI18n.message("sessionUpdateFailed"),
      document.querySelector("#browser-toolbox-session-status").textContent,
    );
  });

  should("pass only the site origin to an unsaved site-rule shortcut", async () => {
    ActionPage.initSiteShortcut({
      url: "https://user:password@example.com:8443/private?q=secret#token",
    });
    const button = document.querySelector("#browser-toolbox-manage-site");
    assert.isFalse(button.hidden);
    button.click();
    await flushEvents();
    const url = new URL(created[0].url);
    assert.equal("https://example.com:8443", url.searchParams.get("siteOrigin"));
    assert.equal("#siteRules", url.hash);
    assert.isFalse(created[0].url.includes("private"));
    assert.isFalse(created[0].url.includes("password"));
    assert.isFalse(created[0].url.includes("secret"));
  });

  should("retain the complete hostname for a long site title", () => {
    const hostname = "console.cloud.enterprise-production.example.com";
    ActionPage.initSiteShortcut({ url: `https://${hostname}/path` });
    const title = document.querySelector("#browser-toolbox-current-site-title");
    assert.equal(hostname, title.textContent);
    assert.equal(hostname, title.title);
  });

  should("hide the site shortcut for unsupported or invalid URLs", () => {
    for (
      const url of ["chrome://settings/", "file:///tmp/test", "javascript:alert(1)", "invalid"]
    ) {
      ActionPage.initSiteShortcut({ url });
      assert.isTrue(document.querySelector("#browser-toolbox-manage-site").hidden);
    }
  });

  should("全文搜索弹窗只保留一致的原生标签与顶层文档身份", async () => {
    const tab = { id: 7, windowId: 3, active: true, incognito: false, url: "https://example.test/" };
    stub(chrome.tabs, "get", async () => ({ ...tab }));
    stub(chrome, "webNavigation", { getFrame: async () => ({
      documentId: "doc-a", documentLifecycle: "active", url: tab.url,
    }) });
    assert.equal({ source: { tabId: 7, windowId: 3, url: tab.url, incognito: false, documentId: "doc-a" }, code: null },
      await ActionPage.captureFullTextSource(tab));
    chrome.webNavigation.getFrame = async () => ({ documentId: "doc-b", url: "https://other.test/" });
    assert.equal("SOURCE_CHANGED", (await ActionPage.captureFullTextSource(tab)).code);
    stub(chrome.tabs, "get", async () => ({ ...tab, windowId: 4 }));
    assert.equal("SOURCE_CHANGED", (await ActionPage.captureFullTextSource(tab)).code);
  });

  should("全文搜索弹窗来源是本扩展页面时只传原生文档身份", async () => {
    const tab = {
      id: 7, windowId: 3, active: true, incognito: false,
      url: "chrome-extension://test/pages/mouse_options.html#toolsOverview",
    };
    stub(chrome.tabs, "get", async () => ({ ...tab }));
    stub(chrome, "webNavigation", { getFrame: async () => ({
      documentId: "doc-extension", documentLifecycle: "active", url: tab.url,
    }) });
    stub(chrome.runtime, "getContexts", async () => [{
      contextType: "TAB", frameId: 0, tabId: tab.id, windowId: tab.windowId,
      incognito: false, documentId: "doc-extension", documentUrl: tab.url,
    }]);
    assert.equal({ source: { tabId: 7, windowId: 3, documentId: "doc-extension", incognito: false }, code: null },
      await ActionPage.captureFullTextSource(tab));
  });

  should("原生弹窗只在可见聚焦且原网页身份仍有效时回复单次挑战", async () => {
    const f = proofFixture();
    const id = "00000000-0000-4000-8000-000000000001";
    let portName;
    const connect = f.api.runtime.connect;
    f.api.runtime.connect = (options) => { portName = options.name; return connect(options); };
    const client = connectPopupFocusProof(f.source, f.sourceUrl, {
      api: f.api, documentRef: f.doc, windowRef: f.win,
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
      api: f.api, documentRef: f.doc, windowRef: f.win,
    });
    f.port.onMessage.fire({ type: "ready" });
    const challenge = (n, changes = {}) => ({ type: "challenge",
      id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      source: f.sourceIdentity, ...changes });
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
        api: f.api, documentRef: f.doc, windowRef: f.win,
      });
      f.port.onMessage.fire({ type: "ready" });
      let release;
      const query = f.api.tabs.query.bind(f.api.tabs);
      f.api.tabs.query = async () => {
        await new Promise((resolve) => release = resolve);
        return await query();
      };
      f.port.onMessage.fire({ type: "challenge", id: "00000000-0000-4000-8000-000000000010", source: f.sourceIdentity });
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
      f.port.onMessage.fire({ type: "challenge", id: "00000000-0000-4000-8000-000000000011", source: f.sourceIdentity });
      await flushEvents();
      assert.equal([], f.posted);
      client.close();
    }
  });

  should("异步核验期间切换或刷新原标签会废弃该挑战", async () => {
    const f = proofFixture();
    const client = connectPopupFocusProof(f.source, f.sourceUrl, {
      api: f.api, documentRef: f.doc, windowRef: f.win,
    });
    f.port.onMessage.fire({ type: "ready" });
    let release;
    const query = f.api.tabs.query.bind(f.api.tabs);
    f.api.tabs.query = async () => { await new Promise((resolve) => release = resolve); return await query(); };
    f.port.onMessage.fire({ type: "challenge", id: "00000000-0000-4000-8000-000000000030", source: f.sourceIdentity });
    await flushEvents();
    f.api.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
    release();
    await flushEvents();
    assert.equal([], f.posted);
    f.port.onMessage.fire({ type: "challenge", id: "00000000-0000-4000-8000-000000000031", source: f.sourceIdentity });
    await flushEvents();
    f.api.tabs.onUpdated.fire(7, { status: "loading" });
    release();
    await flushEvents();
    assert.equal([], f.posted);
    f.win.dispatchEvent(new Event("pagehide"));
    assert.isFalse(client.connected);
    assert.isTrue(f.port.disconnected);
  });

  should("受控结果页激活后只接受同窗、同文档的后台目标", async () => {
    for (const extensionSource of [false, true]) {
      const f = proofFixture({ extensionSource });
      const client = connectPopupFocusProof(f.source, f.sourceUrl, {
        api: f.api, documentRef: f.doc, windowRef: f.win,
      });
      f.port.onMessage.fire({ type: "ready" });
      f.state.activeId = 8;
      f.api.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
      const id = "00000000-0000-4000-8000-000000000020";
      f.port.onMessage.fire({ type: "challenge", id, source: f.sourceIdentity, target: f.targetIdentity });
      await flushEvents();
      assert.equal([{ type: "proof", id }], f.posted);
      f.state.targetDocument = "forged-doc";
      f.port.onMessage.fire({ type: "challenge", id: "00000000-0000-4000-8000-000000000021",
        source: f.sourceIdentity, target: f.targetIdentity });
      await flushEvents();
      f.state.targetDocument = "result-doc";
      f.state.targetUrl = "chrome-extension://test/pages/tab_list.html";
      f.port.onMessage.fire({ type: "challenge", id: "00000000-0000-4000-8000-000000000022",
        source: f.sourceIdentity, target: f.targetIdentity });
      await flushEvents();
      f.port.onMessage.fire({ type: "challenge", id: "00000000-0000-4000-8000-000000000023",
        source: f.sourceIdentity, target: { ...f.targetIdentity, windowId: 4 } });
      await flushEvents();
      assert.equal(1, f.posted.length);
      client.close();
    }
  });

  should("本扩展页只能使用一致的顶层原生上下文，空 frame 可安全回退", async () => {
    const tab = {
      id: 7, windowId: 3, active: true, incognito: false,
      url: "chrome-extension://test/pages/mouse_options.html#toolsOverview",
    };
    const ctx = {
      contextType: "TAB", frameId: 0, tabId: 7, windowId: 3, incognito: false,
      documentId: "doc-extension", documentUrl: tab.url,
    };
    let current = { ...tab }, frame = null, contexts = [{ ...ctx }], frameCalls = 0;
    stub(chrome.tabs, "get", async () => ({ ...current }));
    stub(chrome, "webNavigation", { getFrame: async () => { frameCalls++; return frame; } });
    stub(chrome.runtime, "getContexts", async (filter) => {
      assert.equal({ contextTypes: ["TAB"], tabIds: [7] }, filter);
      return contexts;
    });
    assert.equal({ source: { tabId: 7, windowId: 3, documentId: "doc-extension", incognito: false }, code: null },
      await ActionPage.captureFullTextSource(tab));
    assert.isTrue(frameCalls > 0);

    for (const change of [
      { contextType: "POPUP" }, { frameId: 1 }, { tabId: 8 }, { windowId: 4 },
      { incognito: true }, { documentId: "" }, { documentLifecycle: "cached" },
      { documentUrl: "chrome-extension://test/pages/mouse_options.html#other" },
      { documentUrl: "chrome-extension://other/pages/mouse_options.html#toolsOverview" },
    ]) {
      contexts = [{ ...ctx, ...change }];
      assert.equal("DOCUMENT_ID_UNAVAILABLE", (await ActionPage.captureFullTextSource(tab)).code);
    }
    contexts = [{ ...ctx }, { ...ctx }];
    assert.equal("DOCUMENT_ID_UNAVAILABLE", (await ActionPage.captureFullTextSource(tab)).code);
    contexts = [{ ...ctx }];
    for (const change of [
      { documentId: "doc-other" }, { documentLifecycle: "cached" },
      { url: "chrome-extension://test/pages/mouse_options.html#other" },
      { documentId: "" },
    ]) {
      frame = { documentId: "doc-extension", documentLifecycle: "active", url: tab.url, ...change };
      assert.equal("SOURCE_CHANGED", (await ActionPage.captureFullTextSource(tab)).code);
    }
    frame = null;
    current = { ...tab, active: false };
    assert.equal("SOURCE_CHANGED", (await ActionPage.captureFullTextSource(tab)).code);
    current = { ...tab, url: "chrome-extension://test/pages/mouse_options.html#other" };
    assert.equal("SOURCE_CHANGED", (await ActionPage.captureFullTextSource(tab)).code);
    current = { ...tab };
    let calls = 0;
    chrome.tabs.get = async () => ++calls === 1 ? { ...tab } : { ...tab, windowId: 4 };
    assert.equal("SOURCE_CHANGED", (await ActionPage.captureFullTextSource(tab)).code);
    assert.equal("INCOGNITO_UNAVAILABLE", (await ActionPage.captureFullTextSource({ ...tab, incognito: true })).code);
    assert.equal("RESTRICTED", (await ActionPage.captureFullTextSource({ ...tab,
      url: "chrome-extension://other/pages/mouse_options.html" })).code);
    assert.equal("RESTRICTED", (await ActionPage.captureFullTextSource({ ...tab, url: "chrome://settings/" })).code);
  });

  should("入口采集失败时显示准确提示且不借用后来活动标签", async () => {
    let requests = 0;
    stub(chrome.runtime, "sendMessage", async () => { requests++; return { ok: true }; });
    ActionPage.fullTextSource = null;
    ActionPage.initUtilityControls(null);
    const button = document.querySelector("#browser-toolbox-open-full-text-search");
    const status = document.querySelector("#browser-toolbox-action-status");
    for (const [code, key] of [
      ["INCOGNITO_UNAVAILABLE", "tabFullTextIncognitoUnavailable"],
      ["DOCUMENT_ID_UNAVAILABLE", "tabFullTextEntryRestricted"],
      ["RESTRICTED", "tabFullTextEntryRestricted"],
      ["SOURCE_CHANGED", "tabFullTextEntrySourceChanged"],
    ]) {
      ActionPage.fullTextSourceError = code;
      button.click();
      await flushEvents();
      assert.equal(BrowserToolboxI18n.message(key), status.textContent);
      assert.isFalse(status.hidden);
      assert.isFalse(button.disabled);
    }
    assert.equal(0, requests);
  });

  should("全文搜索失败提示在视口外时滚入视口，已可见时不滚动", async () => {
    ActionPage.fullTextSource = null;
    ActionPage.fullTextSourceError = "SOURCE_CHANGED";
    ActionPage.initUtilityControls(null);
    const button = document.querySelector("#browser-toolbox-open-full-text-search");
    const status = document.querySelector("#browser-toolbox-action-status");
    let outside = true;
    let scrolls = 0;
    stub(status, "getBoundingClientRect", () => outside
      ? { top: window.innerHeight + 10, bottom: window.innerHeight + 30 }
      : { top: 20, bottom: 40 });
    stub(status, "scrollIntoView", (options) => {
      assert.equal({ block: "nearest" }, options);
      scrolls++;
    });
    button.click();
    await flushEvents();
    assert.equal(1, scrolls);
    outside = false;
    button.click();
    await flushEvents();
    assert.equal(1, scrolls);
    assert.isFalse(status.hidden);
  });

  should("原生弹窗点击只交接初始化时已捕获的扩展文档", async () => {
    const initial = {
      id: 7, windowId: 3, active: true, incognito: false,
      url: "chrome-extension://test/pages/tab_list.html",
    };
    let active = { ...initial }, queries = 0, request;
    stub(chrome.tabs, "query", async () => { queries++; return [{ ...active }]; });
    stub(chrome.tabs, "get", async () => ({ ...initial }));
    stub(chrome, "webNavigation", { getFrame: async () => null });
    stub(chrome.runtime, "getContexts", async () => [{
      contextType: "TAB", frameId: 0, tabId: 7, windowId: 3, incognito: false,
      documentId: "doc-initial", documentUrl: initial.url,
    }]);
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message.handler === "browserToolbox.tabFullTextSearchPopup") {
        request = message;
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      return { ok: true };
    });
    await ActionPage.init();
    const initialQueries = queries;
    active = { ...initial, id: 9, url: "https://later.example/" };
    document.querySelector("#browser-toolbox-open-full-text-search").click();
    await flushEvents();
    assert.equal(initialQueries, queries);
    assert.equal({ handler: "browserToolbox.tabFullTextSearchPopup", source: {
      tabId: 7, windowId: 3, documentId: "doc-initial", incognito: false,
    } }, request);
    assert.equal(BrowserToolboxI18n.message("tabFullTextEntrySourceChanged"),
      document.querySelector("#browser-toolbox-action-status").textContent);
  });

  should("后台端口断连后主动点击只以弹窗原快照重连", async () => {
    const f = proofFixture();
    const tab = await f.api.tabs.get(7);
    let queries = 0, request;
    const ports = [];
    stub(chrome.tabs, "query", async () => { queries++; return [tab]; });
    stub(chrome.tabs, "get", async () => ({ ...tab }));
    stub(chrome, "webNavigation", { getFrame: async () => ({
      documentId: "source-doc", documentLifecycle: "active", url: f.sourceUrl,
    }) });
    stub(chrome.runtime, "connect", () => {
      const next = proofFixture().port;
      ports.push(next);
      return next;
    });
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message.handler === "browserToolbox.tabFullTextSearchPopup") {
        request = message;
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      return { ok: true };
    });
    await ActionPage.init();
    assert.equal(1, ports.length);
    ports[0].onDisconnect.fire();
    const initialQueries = queries;
    document.querySelector("#browser-toolbox-open-full-text-search").click();
    await flushEvents();
    assert.equal(2, ports.length);
    assert.equal(initialQueries, queries);
    assert.equal({ handler: "browserToolbox.tabFullTextSearchPopup", source: {
      tabId: 7, windowId: 3, url: f.sourceUrl, incognito: false, documentId: "source-doc",
    } }, request);
    ActionPage.fullTextFocusProof.close();
  });

  should("后台断连后若弹窗又失焦，恢复焦点不能借原快照重连", async () => {
    const f = proofFixture();
    const tab = await f.api.tabs.get(7);
    let requests = 0;
    const ports = [];
    stub(chrome.tabs, "query", async () => [tab]);
    stub(chrome.tabs, "get", async () => ({ ...tab }));
    stub(chrome, "webNavigation", { getFrame: async () => ({
      documentId: "source-doc", documentLifecycle: "active", url: f.sourceUrl,
    }) });
    stub(chrome.runtime, "connect", () => {
      const next = proofFixture().port;
      ports.push(next);
      return next;
    });
    stub(chrome.runtime, "sendMessage", async (message) => {
      if (message.handler === "browserToolbox.tabFullTextSearchPopup") requests++;
      return { ok: true };
    });
    await ActionPage.init();
    ports[0].onDisconnect.fire();
    window.dispatchEvent(new window.Event("blur"));
    document.querySelector("#browser-toolbox-open-full-text-search").click();
    await flushEvents();
    assert.equal(1, ports.length);
    assert.equal(0, requests);
    assert.equal(BrowserToolboxI18n.message("tabFullTextEntrySourceChanged"),
      document.querySelector("#browser-toolbox-action-status").textContent);
  });

  should("后台断连后同窗切走再返回不能恢复重连资格", () => {
    const f = proofFixture();
    const client = connectPopupFocusProof(f.source, f.sourceUrl, {
      api: f.api, documentRef: f.doc, windowRef: f.win,
    });
    f.port.onDisconnect.fire();
    assert.isTrue(client.reconnectAllowed);
    f.api.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
    f.api.tabs.onActivated.fire({ tabId: 7, windowId: 3 });
    assert.isFalse(client.reconnectAllowed);
    assert.isFalse(client.connected);
  });

  should("弹窗命令中心在来源不可核验时显示对应提示且不发送执行请求", async () => {
    await testHelper.jsdomStub("pages/command_center.html");
    stub(globalThis, "BrowserToolboxTheme", { applyStoredTheme: async () => {}, watchTheme() {} });
    stub(chrome.tabs, "onUpdated", { addListener() {}, removeListener() {} });
    const messages = [];
    stub(chrome.runtime, "sendMessage", async (message) => {
      messages.push(message);
      if (message.action === "open") return {
        ok: true, target: null, toolsEnabled: true, tabState: null,
        commands: [{ name: "BrowserToolbox.openTabFullTextSearch", title: "Full text search",
          supportedInputs: ["ui"], exactSearchAliases: ["ft"], execution: "background" }],
      };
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
    assert.equal(BrowserToolboxI18n.message("tabFullTextEntryRestricted"),
      document.querySelector("#command-center-status").textContent);
    assert.equal(0, messages.filter((message) => message.action === "execute").length);
    assert.isFalse(Object.hasOwn(messages[0], "fullTextPopupSourceError"));
    await panel.open({}, {}, { fullTextPopupSource: {
      tabId: 7, windowId: 3, documentId: "doc-extension", incognito: false,
    } });
    await choose();
    assert.equal(1, messages.filter((message) => message.action === "execute").length);
    assert.equal(BrowserToolboxI18n.message("tabFullTextDisabled"),
      document.querySelector("#command-center-status").textContent);
    panel.reset();
  });

  should("全文搜索入口区分无痕、停用和来源变化，失败后仍可操作", async () => {
    let code = "INCOGNITO_UNAVAILABLE";
    let sent;
    ActionPage.fullTextSource = null;
    ActionPage.fullTextSourceError = null;
    stub(chrome.runtime, "sendMessage", async (message) => {
      sent = message;
      return { ok: false, code };
    });
    ActionPage.initUtilityControls(null);
    const button = document.querySelector("#browser-toolbox-open-full-text-search");
    const status = document.querySelector("#browser-toolbox-action-status");
    for (const [next, key] of [
      ["INCOGNITO_UNAVAILABLE", "tabFullTextIncognitoUnavailable"],
      ["TOOLS_DISABLED", "tabFullTextDisabled"],
      ["SOURCE_CHANGED", "tabFullTextEntrySourceChanged"],
      ["RESTRICTED", "tabFullTextEntryRestricted"],
      ["DOCUMENT_ID_UNAVAILABLE", "tabFullTextEntryRestricted"],
    ]) {
      code = next;
      button.click();
      await flushEvents();
      assert.equal(BrowserToolboxI18n.message(key), status.textContent);
      assert.isFalse(button.disabled);
      assert.equal({ handler: "browserToolbox.tabFullTextSearchPopup", source: null }, sent);
    }
  });
});
