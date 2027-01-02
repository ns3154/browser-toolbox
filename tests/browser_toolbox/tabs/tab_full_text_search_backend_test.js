// SPDX-License-Identifier: GPL-3.0-or-later
// 合成浏览器和端口用于验证调度、代次与资源限制；不访问真实网页。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { TabFullTextSearchCoordinator } from "../../../background_scripts/browser_toolbox/tabs/tab_full_text_search_coordinator.js";
import "../../../content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";
import {
  acceptPage,
  createSession,
  selectVisible,
} from "../../../pages/tab_full_text_search/state.js";

function event() {
  const listeners = [];
  return {
    addListener(fn) {
      listeners.push(fn);
    },
    fire(...args) {
      for (const fn of listeners) fn(...args);
    },
  };
}
function port(name, sender = {}) {
  const messages = [], onMessage = event(), onDisconnect = event();
  return {
    name,
    sender,
    messages,
    onMessage,
    onDisconnect,
    disconnected: false,
    postMessage(message) {
      messages.push(structuredClone(message));
    },
    disconnect() {
      if (!this.disconnected) {
        this.disconnected = true;
        onDisconnect.fire();
      }
    },
  };
}
async function waitFor(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("合成调度未到达预期状态");
}

Deno.test("新结果在文档完成并绑定前不激活，也不提前应答 init", async () => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: {} };
  await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
  const h = harness(1);
  h.coordinator.pages.clear();
  h.tabs.get(99).active = false;
  const calls = [];
  h.api.tabs.create = async ({ windowId }) => {
    const tab = {
      id: 200,
      windowId,
      index: 4,
      url: "about:blank",
      incognito: false,
      active: false,
      status: "complete",
    };
    h.tabs.set(tab.id, tab);
    return { ...tab };
  };
  h.api.tabs.update = async (id, changes) => {
    calls.push({ ...changes });
    const tab = h.tabs.get(id);
    if (changes.url) {
      Object.assign(tab, changes, { status: "loading" });
    } else if (changes.active) {
      h.tabs.get(1).active = false;
      tab.active = true;
    }
    return { ...tab };
  };
  try {
    const source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
    const opening = h.coordinator.openPage(source, null);
    await waitFor(() => calls.length > 0);
    assert.equal(calls[0].url, "chrome-extension://test/pages/tab_full_text_search.html");
    assert.notEqual(calls[0].active, true, "导航期间不能激活未完成的结果页");
    const tab = h.tabs.get(200),
      ui = port("browser-toolbox.tab-full-text-search.v1", {
        id: "test",
        tab: { ...tab },
        frameId: 0,
        documentId: "new-ui",
        url: tab.url,
      });
    h.frames.set(200, { documentId: "new-ui", url: tab.url, documentLifecycle: "active" });
    h.events.committed.fire({ tabId: 200, frameId: 0, documentId: "new-ui", url: tab.url });
    h.coordinator.connect(ui);
    ui.onMessage.fire({ id: "r1", action: "init" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 1, "document 未完成时不能激活");
    assert.equal(ui.messages.some((message) => message.id === "r1"), false);
    tab.status = "complete";
    h.events.updated.fire(200, { status: "complete" }, { ...tab });
    assert.equal((await opening).ok, true);
    await waitFor(() => ui.messages.some((message) => message.id === "r1" && message.ok));
    assert.deepEqual(calls, [
      { url: "chrome-extension://test/pages/tab_full_text_search.html" },
      { active: true },
    ]);
    h.coordinator.closePage(h.coordinator.pages.get(200), "CANCELLED");
  } finally {
    globalThis.chrome = previousChrome;
  }
});

Deno.test("原生弹窗独占焦点时，经独立挑战仍可认证来源", async () => {
  const h = harness(1);
  const source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
  const popupUrl = "chrome-extension://test/pages/action.html";
  const sender = { id: "test", frameId: 0, url: popupUrl };
  const native = {
    contextType: "POPUP",
    documentId: "popup-doc",
    incognito: false,
    documentUrl: popupUrl,
  };
  h.api.runtime.getContexts = async () => [native];
  h.api.windows.get = async (id) => ({ id, type: "normal", incognito: false, focused: false });
  h.api.windows.getLastFocused = async () => ({ id: 1, type: "normal", incognito: false });
  h.api.tabs.query = async ({ active, windowId }) =>
    [...h.tabs.values()].filter((tab) =>
      (!active || tab.active) && (windowId == null || tab.windowId === windowId)
    );
  h.tabs.get(99).active = false;
  h.coordinator.openPage = async () => ({ ok: true });
  const popup = port("browser-toolbox.tab-full-text-search.popup-focus.v1", sender);
  const post = popup.postMessage.bind(popup);
  popup.postMessage = (message) => {
    post(message);
    if (message.type === "challenge") {
      queueMicrotask(() => popup.onMessage.fire({ type: "proof", id: message.id }));
    }
  };
  h.coordinator.connect(popup);
  const result = await h.coordinator.openPopup({ sender, source });
  assert.equal(result.ok, true);
  assert.equal(popup.messages.some((message) => message.type === "challenge"), true);
  popup.disconnect();
  h.coordinator.closePage(h.page, "CANCELLED");
});
function harness(count = 6, options = {}) {
  const tabs = new Map(), frames = new Map(), created = [], scanners = [];
  for (let id = 1; id <= count; id++) {
    tabs.set(id, {
      id,
      windowId: 1,
      index: id - 1,
      url: `https://example.test/${id}`,
      title: `page ${id}`,
      status: "complete",
      discarded: false,
      incognito: false,
      active: id === 1,
    });
    frames.set(id, {
      documentId: `doc-${id}`,
      url: `https://example.test/${id}`,
      documentLifecycle: "active",
    });
  }
  const ui = {
    id: 99,
    windowId: 1,
    index: count,
    url: "chrome-extension://test/pages/tab_full_text_search.html",
    incognito: false,
    status: "complete",
    active: true,
  };
  tabs.set(99, ui);
  frames.set(99, { documentId: "ui-doc", url: ui.url, documentLifecycle: "active" });
  const events = {
    removed: event(),
    moved: event(),
    detached: event(),
    replaced: event(),
    updated: event(),
    activated: event(),
    focused: event(),
    committed: event(),
    revoked: event(),
  };
  const api = {
    runtime: {
      id: "test",
      getURL: (path) => `chrome-extension://test/${path}`,
      getContexts: async ({ documentIds }) =>
        documentIds.includes("ui-doc")
          ? [{ documentId: "ui-doc", tabId: 99, frameId: 0, incognito: false, documentUrl: ui.url }]
          : [],
    },
    permissions: { contains: async () => options.permitted !== false, onRemoved: events.revoked },
    i18n: { getMessage: (name) => name },
    windows: {
      get: async (id) => ({ id, incognito: false, focused: true, type: "normal" }),
      update: async () => {},
      onFocusChanged: events.focused,
    },
    tabs: {
      get: async (id) => {
        if (!tabs.has(id)) throw Error();
        return { ...tabs.get(id) };
      },
      query: async () => [...tabs.values()].map((tab) => ({ ...tab })),
      update: async (id, changes) => Object.assign(tabs.get(id), changes),
      onRemoved: events.removed,
      onMoved: events.moved,
      onDetached: events.detached,
      onReplaced: events.replaced,
      onUpdated: events.updated,
      onActivated: events.activated,
    },
    webNavigation: {
      getFrame: async ({ tabId }) => {
        if (options.hangId === tabId) return new Promise(() => {});
        return frames.get(tabId) || null;
      },
      onCommitted: events.committed,
    },
    scripting: {
      executeScript: async ({ target }) => {
        created.push({ tabId: target.tabId, documentId: target.documentIds[0] });
        const item = tabs.get(target.tabId),
          scanner = port("browser-toolbox.tab-full-text-search.scanner.v1", {
            id: "test",
            tab: { ...item },
            frameId: 0,
            documentId: target.documentIds[0],
            url: item.url,
          });
        scanners.push(scanner);
        coordinator.connect(scanner);
        if (options.hangInjection === target.tabId && !options.blocked) {
          options.blocked = true;
          await options.gate;
        }
        return [];
      },
    },
  };
  const repository = {
    ensureLoaded: async () => {},
    getStoredLocale: async () => "en",
    getEffectiveSettings: () => ({
      tools: { enabled: true, tabFullTextSearch: { enabled: true } },
      effectiveModules: { enabled: true, tabFullTextSearch: true },
    }),
  };
  const coordinator = new TabFullTextSearchCoordinator({
    api,
    repository,
    pageTimeout: options.pageTimeout || 1000,
    searchTimeout: options.searchTimeout || 10000,
    idleTimeout: 30000,
  });
  const uiPort = port("browser-toolbox.tab-full-text-search.v1", {
    id: "test",
    tab: ui,
    frameId: 0,
    documentId: "ui-doc",
    url: ui.url,
  });
  const page = {
    alive: true,
    tabId: 99,
    windowId: 1,
    sourceWindowId: 1,
    selected: null,
    port: uiPort,
    documentId: "ui-doc",
    sender: uiPort.sender,
    generation: 0,
    session: null,
    seen: new Set(),
  };
  coordinator.pages.set(99, page);
  return { coordinator, page, uiPort, api, tabs, frames, scanners, created, events };
}

async function openingFixture() {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: {} };
  await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
  const h = harness(1), calls = [], removed = [];
  h.coordinator.pages.clear();
  h.tabs.get(99).active = false;
  h.coordinator.openingTimeout = 200;
  h.coordinator.openingCleanupTimeout = 30;
  h.coordinator.lateOpeningTimeout = 80;
  h.api.tabs.query = async ({ active, windowId }) =>
    [...h.tabs.values()].filter((tab) =>
      (!active || tab.active) && (windowId == null || tab.windowId === windowId)
    );
  h.api.tabs.create = async ({ windowId }) => {
    const tab = {
      id: 200,
      windowId,
      index: 4,
      incognito: false,
      active: false,
      url: "about:blank",
      status: "complete",
    };
    h.tabs.set(tab.id, tab);
    return { ...tab };
  };
  h.api.tabs.update = async (id, changes) => {
    calls.push({
      id,
      changes: { ...changes },
      initSent: h.ui?.messages.some((item) => item.id === "r1"),
    });
    const tab = h.tabs.get(id);
    if (changes.url) Object.assign(tab, changes, { status: "loading" });
    if (changes.active) {
      for (const item of h.tabs.values()) if (item.windowId === tab.windowId) item.active = false;
      tab.active = true;
      h.events.activated.fire({ tabId: id, windowId: tab.windowId });
    }
    return { ...tab };
  };
  h.api.tabs.remove = async (id) => {
    removed.push(id);
    h.tabs.delete(id);
  };
  h.calls = calls;
  h.removed = removed;
  h.source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
  h.open = () => h.coordinator.openPage(h.source, null);
  h.commit = (documentId = "new-ui", url = h.tabs.get(200).url) => {
    h.frames.set(200, { documentId, url, documentLifecycle: "active" });
    h.events.committed.fire({ tabId: 200, frameId: 0, documentId, url });
  };
  h.connectUi = (documentId = "new-ui") => {
    const tab = h.tabs.get(200);
    h.ui = port("browser-toolbox.tab-full-text-search.v1", {
      id: "test",
      tab: { ...tab },
      frameId: 0,
      documentId,
      url: tab.url,
    });
    h.coordinator.connect(h.ui);
    h.ui.onMessage.fire({ id: "r1", action: "init" });
  };
  h.complete = () => {
    const tab = h.tabs.get(200);
    tab.status = "complete";
    h.events.updated.fire(200, { status: "complete" }, { ...tab });
  };
  h.finish = () => {
    h.coordinator.closePage(h.coordinator.pages.get(200), "CANCELLED");
    globalThis.chrome = previousChrome;
  };
  return h;
}

// 从真实续期入口初始化旧页，墙钟与单调钟同步推进，不手写内部时钟状态。
function startClipsClock(h) {
  let elapsed = 0;
  h.coordinator.now = () => 1700000000000 + elapsed;
  h.coordinator.monotonicNow = () => 5000 + elapsed;
  assert.equal(h.coordinator.touch(h.page), true);
  return (ms) => {
    elapsed += ms;
  };
}

Deno.test("命令定位摘录须等待新页认证、激活和 init 回执，打开中不重入", async () => {
  const h = await openingFixture();
  try {
    const tab = h.tabs.get(1);
    const request = {
      tab, sender: { id: "test", tab, frameId: 0, documentId: "doc-1", url: tab.url },
      showClips: true,
    };
    const opening = h.coordinator.openCommand(request);
    await waitFor(() => h.calls.some((call) => call.changes.url));
    h.commit();
    h.connectUi();
    assert.deepEqual(await h.coordinator.openCommand(request), { ok: false, code: "BUSY" });
    assert.equal(h.ui.messages.some((item) => item.type === "showClips"), false);
    assert.equal(h.tabs.get(200).active, false);
    h.complete();
    assert.deepEqual(await opening, { ok: true, reused: false });
    const init = h.ui.messages.findIndex((item) => item.id === "r1" && item.ok);
    const view = h.ui.messages.findIndex((item) => item.type === "showClips");
    assert.ok(init >= 0 && view > init && h.tabs.get(200).active);
    assert.deepEqual(h.ui.messages.filter((item) => item.type === "showClips"), [{ type: "showClips" }]);
    assert.equal(h.coordinator.pages.get(200).session, null);
    assert.equal(h.scanners.length, 0);
  } finally {
    h.finish();
  }
});

Deno.test("摘录管理只通知同窗有效旧页，拒绝未绑定、无痕或伪造来源", async () => {
  const h = await openingFixture();
  try {
    h.coordinator.pages.set(99, h.page);
    const tab = h.tabs.get(1);
    const sender = { id: "test", tab, frameId: 0, documentId: "doc-1", url: tab.url };
    const open = (source = tab, owner = sender) =>
      h.coordinator.openCommand({ tab: source, sender: owner, showClips: true });
    assert.equal((await open({ ...tab, incognito: true })).code, "INCOGNITO_UNAVAILABLE");
    assert.equal((await open(tab, { ...sender, documentId: "stale" })).code, "SOURCE_CHANGED");
    h.page.port = null;
    assert.equal((await open()).code, "BUSY");
    assert.equal(h.calls.length, 0);
    assert.equal(h.uiPort.messages.length, 0);
    h.page.port = h.uiPort;
    const advance = startClipsClock(h);
    const deadline = h.page.idleDeadline;
    advance(1000);
    assert.deepEqual(await open(), { ok: true, reused: true });
    assert.deepEqual(h.calls.map((call) => call.id), [99]);
    assert.deepEqual(h.uiPort.messages, [{ type: "showClips" }]);
    assert.equal(h.page.idleDeadline, deadline);
    assert.equal(h.page.session, null);
    assert.equal(h.scanners.length, 0);
  } finally {
    h.coordinator.closePage(h.page, "CANCELLED");
    h.finish();
  }
});

Deno.test("摘录管理在旧页最后一次标签读取返回时到期，不通知、不续期、不重放", async () => {
  const h = await openingFixture();
  try {
    h.coordinator.pages.set(99, h.page);
    const advance = startClipsClock(h);
    const deadline = h.page.idleDeadline;
    advance(h.coordinator.idleTimeout - 1);
    const verify = h.coordinator.verifyUi.bind(h.coordinator);
    const get = h.api.tabs.get;
    let verified = false, crossed = false;
    h.coordinator.verifyUi = async (page) => {
      const current = await verify(page);
      if (page === h.page && current.active) verified = true;
      return current;
    };
    h.api.tabs.get = async (id) => {
      const tab = await get(id);
      if (verified && id === h.page.tabId && !crossed) {
        assert.equal(h.coordinator.now(), deadline - 1);
        advance(1);
        crossed = true;
      }
      return tab;
    };
    const tab = h.tabs.get(1);
    const result = await h.coordinator.openCommand({
      tab, sender: { id: "test", tab, frameId: 0, documentId: "doc-1", url: tab.url },
      showClips: true,
    });
    assert.ok(crossed && h.coordinator.now() === deadline);
    assert.deepEqual(result, { ok: false, code: "SESSION_ENDED" });
    assert.deepEqual(h.uiPort.messages.map((message) => message.type), ["sessionEnded"]);
    assert.equal(h.uiPort.messages[0].reason, "TIMEOUT");
    assert.equal(h.uiPort.messages[0].restartAllowed, true);
    assert.equal(h.uiPort.disconnected, true);
    assert.equal(h.page.idleDeadline, deadline);
    assert.equal(h.page.session, null);
    assert.equal(h.scanners.length, 0);
    assert.deepEqual(h.calls.map((call) => call.id), [99]);
    assert.equal(h.tabs.has(200), false);
    assert.equal(h.coordinator.pages.size, 0);
    assert.equal(h.coordinator.opening.size, 0);
  } finally {
    h.coordinator.closePage(h.page, "CANCELLED");
    h.finish();
  }
});

Deno.test("摘录管理不能复活闲置过期的旧文档，只能定位新空页", async () => {
  const h = await openingFixture();
  try {
    h.coordinator.pages.set(99, h.page);
    const advance = startClipsClock(h);
    advance(h.coordinator.idleTimeout);
    const opening = h.coordinator.openPage(h.source, null, 1, undefined, null, null, true);
    await waitFor(() => h.calls.some((call) => call.changes.url));
    assert.equal(h.uiPort.disconnected, true);
    assert.equal(h.uiPort.messages.some((item) => item.type === "showClips"), false);
    assert.equal(h.calls.some((call) => call.id === 99), false);
    h.commit();
    h.connectUi();
    h.complete();
    assert.deepEqual(await opening, { ok: true, reused: false });
    assert.deepEqual(h.ui.messages.at(-1), { type: "showClips" });
    assert.equal(h.coordinator.pages.get(200).session, null);
    assert.equal(h.scanners.length, 0);
  } finally {
    h.finish();
  }
});

Deno.test("过期页只能一次性打开新文档，旧端口和旧搜索范围不能复活", async () => {
  const h = await openingFixture();
  const sender = h.uiPort.sender;
  try {
    h.tabs.get(1).active = false;
    h.tabs.get(99).active = true;
    h.coordinator.pages.set(99, h.page);
    assert.equal((await h.coordinator.restartExpired(sender)).ok, false);
    h.page.idleDeadline = h.coordinator.now() - 1;
    assert.equal(h.coordinator.expireIfIdle(h.page), true);
    assert.equal(h.uiPort.disconnected, true);
    const ended = h.uiPort.messages.find((item) => item.type === "sessionEnded");
    assert.equal(ended.reason, "TIMEOUT");
    assert.equal(ended.restartAllowed, true);
    const stale = port(h.uiPort.name, sender);
    h.coordinator.connect(stale);
    assert.equal(stale.disconnected, true);
    for (const change of [{ documentId: "other" }, { frameId: 1 }, { id: "other" }]) {
      assert.equal((await h.coordinator.restartExpired({ ...sender, ...change })).ok, false);
    }
    // 即使同窗另有无来源的结果页，也不能将其作为本次新搜索的目标。
    h.coordinator.pages.set(300, { alive: true, windowId: 1, tabId: 300, sourceWindowId: null });
    const opening = h.coordinator.restartExpired(sender);
    assert.equal((await h.coordinator.restartExpired(sender)).ok, false);
    await waitFor(() => h.calls.some((call) => call.changes.url));
    h.commit();
    h.connectUi();
    h.complete();
    assert.deepEqual(await opening, { ok: true, reused: false });
    assert.ok(h.coordinator.pages.has(300));
    assert.equal(h.coordinator.pages.has(99), false);
    assert.equal(h.coordinator.pages.get(200).session, null);
    const init = h.ui.messages.find((item) => item.id === "r1" && item.ok);
    assert.deepEqual(init.value.scopes, ["all"]);
    assert.equal(init.value.hasSelected, false);
    assert.equal(init.value.hasSourceWindow, false);
  } finally {
    h.finish();
  }
});

function expireForTabMove(h) {
  h.tabs.get(1).active = false;
  h.tabs.get(99).active = true;
  h.coordinator.pages.set(99, h.page);
  h.page.idleDeadline = h.coordinator.now() - 1;
  assert.equal(h.coordinator.expireIfIdle(h.page), true);
  assert.equal(h.uiPort.disconnected, true);
  const ended = h.uiPort.messages.find((item) => item.type === "sessionEnded");
  assert.equal(ended.reason, "TIMEOUT");
  assert.equal(ended.restartAllowed, true);
  assert.equal(h.coordinator.expiredDocuments.has(99), true);
  return h.uiPort.sender;
}

Deno.test("闲置过期后同窗重排仅可打开一次全新空白搜索", async () => {
  const h = await openingFixture();
  try {
    const sender = expireForTabMove(h);
    h.tabs.get(1).index = 1;
    h.tabs.get(99).index = 0;
    h.events.moved.fire(99, { windowId: 1, fromIndex: 1, toIndex: 0 });
    assert.equal(h.coordinator.pages.has(99), false);
    assert.equal(h.coordinator.expiredDocuments.has(99), true);
    const opening = h.coordinator.restartExpired(sender);
    await waitFor(() => h.calls.some((call) => call.changes.url));
    h.commit();
    h.connectUi();
    h.complete();
    assert.deepEqual(await opening, { ok: true, reused: false });
    const fresh = h.coordinator.pages.get(200);
    assert.equal(fresh.windowId, 1);
    assert.notEqual(fresh.documentId, sender.documentId);
    assert.equal(fresh.session, null);
    const init = h.ui.messages.find((item) => item.id === "r1" && item.ok);
    assert.deepEqual(init.value.scopes, ["all"]);
    assert.equal(init.value.hasSelected, false);
    assert.equal(init.value.hasSourceWindow, false);
    assert.equal(h.scanners.length, 0);
    // 恢复旧页焦点，避免因旧页不活跃而误判一次性入口已消费。
    await h.api.tabs.update(99, { active: true });
    assert.equal(h.coordinator.expiredDocuments.has(99), false);
    assert.equal((await h.coordinator.restartExpired(sender)).code, "PERMISSION_DENIED");
    assert.equal(h.coordinator.pages.has(99), false);
  } finally {
    h.finish();
  }
});

Deno.test("过期后窗口不明、跨窗、分离、替换、移除或同窗重排后撤权均拒绝重开", async () => {
  const move = { fromIndex: 1, toIndex: 0 };
  for (const [reason, invalidate] of [
    ["缺少窗口", (e) => e.moved.fire(99, { ...move })],
    ["跨窗", (e) => e.moved.fire(99, { ...move, windowId: 2 })],
    ["分离", (e) => e.detached.fire(99, { oldWindowId: 1, oldPosition: 1 })],
    ["替换", (e) => e.replaced.fire(101, 99)],
    ["移除", (e) => e.removed.fire(99, { windowId: 1, isWindowClosing: false })],
    ["重排后撤权", (e) => {
      e.moved.fire(99, { ...move, windowId: 1 });
      e.revoked.fire({ permissions: ["scripting"] });
    }],
  ]) {
    const h = await openingFixture();
    try {
      const sender = expireForTabMove(h);
      // 保留原标签快照，确保仅凭失效事件就能阻止旧文档重放。
      invalidate(h.events);
      assert.equal(h.coordinator.expiredDocuments.has(99), false, reason);
      assert.equal((await h.coordinator.restartExpired(sender)).code, "PERMISSION_DENIED", reason);
      assert.equal(h.tabs.has(200), false, reason);
      assert.equal(h.calls.length, 0, reason);
      assert.equal(h.scanners.length, 0, reason);
    } finally {
      h.finish();
    }
  }
});

Deno.test("旧页同址或异址导航均撤销一次性重开资格，禁止迟到初始化", async () => {
  for (const stage of ["sender", "event", "first", "second", "blank", "ready", "activated"]) {
    for (const same of [true, false]) {
      const h = await openingFixture();
      try {
        h.tabs.get(1).active = false;
        h.tabs.get(99).active = true;
        h.coordinator.pages.set(99, h.page);
        h.page.idleDeadline = h.coordinator.now() - 1;
        assert.equal(h.coordinator.expireIfIdle(h.page), true);
        const sender = h.uiPort.sender;
        const pendingUrl = same ? sender.url : "https://example.test/next";
        const get = h.api.tabs.get;
        let reads = 0;
        h.api.tabs.get = async (id) => {
          const tab = await get(id);
          if (stage === "blank" && id === 200 && tab.url === "about:blank") {
            h.tabs.get(99).pendingUrl = pendingUrl;
          }
          if (id === 99) {
            reads++;
            if (
              stage === "first" && reads === 1 || stage === "second" && reads === 2 ||
              stage === "activated" && h.tabs.get(200)?.active
            ) tab.pendingUrl = pendingUrl;
          }
          return tab;
        };
        if (stage === "event") h.events.updated.fire(99, { pendingUrl });
        const opening = h.coordinator.restartExpired(
          stage === "sender" ? { ...sender, tab: { ...sender.tab, pendingUrl } } : sender,
        );
        if (stage === "ready" || stage === "activated") {
          await waitFor(() => h.calls.some((call) => call.changes.url));
          h.commit();
          h.connectUi();
          if (stage === "ready") h.tabs.get(99).pendingUrl = pendingUrl;
          h.complete();
        }
        const denied = stage === "sender" || stage === "event";
        assert.equal((await opening).code, denied ? "PERMISSION_DENIED" : "SOURCE_CHANGED", stage);
        if (stage === "first" || stage === "second" || denied) assert.equal(h.tabs.has(200), false);
        if (stage === "blank") assert.equal(h.calls.some((call) => call.changes.url), false);
        if (stage !== "activated") assert.equal(h.calls.some((call) => call.changes.active), false);
        if (h.ui) assert.equal(h.ui.messages.some((item) => item.id === "r1" && item.ok), false);
        delete h.tabs.get(99).pendingUrl;
        assert.equal((await h.coordinator.restartExpired(sender)).code, "PERMISSION_DENIED");
      } finally {
        h.finish();
      }
    }
  }
});

Deno.test("断连、撤权或同址刷新不能沿用过期入口", async () => {
  for (const mode of ["disconnect", "revoke", "reload"]) {
    const h = harness(1);
    if (mode === "disconnect") h.coordinator.closePage(h.page, "SESSION_ENDED");
    else {
      h.page.idleDeadline = h.coordinator.now() - 1;
      h.coordinator.expireIfIdle(h.page);
      if (mode === "revoke") h.events.revoked.fire({ permissions: ["scripting"] });
      else h.events.updated.fire(99, { status: "loading" });
    }
    assert.equal((await h.coordinator.restartExpired(h.uiPort.sender)).code, "PERMISSION_DENIED");
  }
});

async function popupProofFixture(path = "action.html") {
  const h = await openingFixture();
  const popupUrl = `chrome-extension://test/pages/${path}`;
  h.sender = { id: "test", frameId: 0, url: popupUrl };
  h.nativePopup = {
    contextType: "POPUP",
    documentId: "popup-doc",
    incognito: false,
    documentUrl: popupUrl,
  };
  h.popupState = { focused: false, lastId: 1, answer: true };
  h.coordinator.popupProofTimeout = 30;
  h.api.runtime.getContexts = async () => h.nativePopup ? [h.nativePopup] : [];
  h.api.windows.get = async (id) => ({
    id,
    type: "normal",
    incognito: false,
    focused: h.popupState.focused,
  });
  h.api.windows.getLastFocused = async () => ({
    id: h.popupState.lastId,
    type: "normal",
    incognito: false,
  });
  h.popup = port("browser-toolbox.tab-full-text-search.popup-focus.v1", h.sender);
  const post = h.popup.postMessage.bind(h.popup);
  h.popup.postMessage = (message) => {
    post(message);
    if (message.type === "challenge" && h.popupState.answer) {
      queueMicrotask(() => h.popup.onMessage.fire({ type: "proof", id: message.id }));
    }
  };
  h.coordinator.connect(h.popup);
  await waitFor(() => h.popup.messages.some((message) => message.type === "ready"));
  h.authority = { documentId: "popup-doc", sender: h.sender };
  const finish = h.finish;
  h.finish = () => {
    h.popup.disconnect();
    finish();
  };
  return h;
}

Deno.test("原生弹窗持焦时新建与复用均按源和受控目标逐次挑战", async () => {
  for (const reuse of [false, true]) {
    const h = await popupProofFixture();
    try {
      if (reuse) h.coordinator.pages.set(99, h.page);
      const opening = h.coordinator.openPopup({ sender: h.sender, source: h.source });
      if (!reuse) {
        await waitFor(() => h.calls.some((call) => call.changes.url));
        h.commit();
        h.connectUi();
        h.complete();
      }
      const result = await opening;
      assert.equal(result.ok, true, `reuse=${reuse} code=${result.code}`);
      assert.equal(result.reused, reuse);
      const challenges = h.popup.messages.filter((message) => message.type === "challenge");
      assert.ok(challenges.length >= 2);
      const target = challenges.find((message) => message.target);
      assert.equal(target?.target.tabId, reuse ? 99 : 200);
      assert.deepEqual(Object.keys(target.source).sort(), [
        "documentId",
        "incognito",
        "tabId",
        "windowId",
      ]);
      assert.deepEqual(Object.keys(target.target).sort(), [
        "documentId",
        "incognito",
        "tabId",
        "windowId",
      ]);
      if (!reuse) {
        assert.equal(h.ui.messages.some((message) => message.id === "r1" && message.ok), true);
      } else h.coordinator.closePage(h.page, "CANCELLED");
    } finally {
      h.finish();
    }
  }
});

Deno.test("命令面板 popup 的 bind、take、ft 均只接受同一原生证明", async () => {
  const h = await popupProofFixture("command_center.html");
  try {
    assert.equal(
      (await h.coordinator.bindPopupPanel({ sender: h.sender, source: h.source })).ok,
      true,
    );
    const grant = await h.coordinator.takePopupPanel({ sender: h.sender });
    assert.equal(grant.kind, "http");
    let used = null;
    h.coordinator.openPage = async (...args) => {
      used = args;
      return { ok: true };
    };
    assert.equal(
      (await h.coordinator.openCommand({ sender: h.sender, tab: null, popupSource: grant })).ok,
      true,
    );
    assert.equal(used[4].documentId, "popup-doc");
    assert.equal(used[4].record?.alive, true);
    assert.equal(h.popup.messages.filter((item) => item.type === "challenge").length, 2);
    assert.equal(
      (await h.coordinator.openCommand({ sender: h.sender, tab: null, popupSource: grant })).code,
      "PERMISSION_DENIED",
    );
  } finally {
    h.finish();
  }
});

Deno.test("面板绑定只是短期引用，缺失焦点证明时取用失败且不阻塞绑定", async () => {
  for (const hasPort of [true, false]) {
    const h = await popupProofFixture("command_center.html");
    try {
      h.popupState.answer = false;
      if (!hasPort) h.popup.disconnect();
      assert.equal(
        (await h.coordinator.bindPopupPanel({ sender: h.sender, source: h.source })).ok,
        true,
      );
      assert.equal(h.popup.messages.some((item) => item.type === "challenge"), false);
      assert.equal(await h.coordinator.takePopupPanel({ sender: h.sender }), null);
      assert.equal(
        h.popup.messages.filter((item) => item.type === "challenge").length,
        hasPort ? 1 : 0,
      );
      assert.equal(h.calls.length, 0);
      h.popupState.lastId = 2;
      assert.equal(
        (await h.coordinator.bindPopupPanel({ sender: h.sender, source: h.source })).code,
        "SOURCE_CHANGED",
      );
    } finally {
      h.finish();
    }
  }
});

Deno.test("主窗原生聚焦时仍绑定 popup 端口，空白页回执前关闭立即撤销", async () => {
  const h = await popupProofFixture();
  h.popupState.focused = true;
  const create = h.api.tabs.create;
  let release, created = false;
  const gate = new Promise((resolve) => release = resolve);
  h.api.tabs.create = async (options) => {
    const tab = await create(options);
    created = true;
    await gate;
    return tab;
  };
  try {
    const opening = h.coordinator.openPopup({ sender: h.sender, source: h.source });
    await waitFor(() => created);
    assert.equal(h.popup.messages.some((item) => item.type === "challenge"), false);
    h.popup.disconnect();
    assert.equal((await opening).code, "SOURCE_CHANGED");
    release();
    await waitFor(() => h.removed.includes(200));
    assert.equal(h.calls.some((call) => call.changes.active), false);
  } finally {
    release();
    h.finish();
  }
});

Deno.test("本扩展顶层来源在 popup 持焦时使用四字段挑战并可新建结果", async () => {
  const h = await popupProofFixture();
  try {
    const url = "chrome-extension://test/pages/mouse_options.html#toolsOverview";
    h.tabs.get(1).url = url;
    h.frames.set(1, null);
    const nativeSource = {
      contextType: "TAB",
      documentId: "own-doc",
      tabId: 1,
      windowId: 1,
      frameId: 0,
      incognito: false,
      documentUrl: url,
    };
    h.api.runtime.getContexts = async (query) => {
      if (query.contextTypes?.includes("POPUP")) return [h.nativePopup];
      return query.documentIds?.includes("own-doc") ? [nativeSource] : [];
    };
    const source = { tabId: 1, windowId: 1, documentId: "own-doc", incognito: false };
    const opening = h.coordinator.openPopup({ sender: h.sender, source });
    await waitFor(() => h.calls.some((call) => call.changes.url));
    h.commit();
    h.connectUi();
    h.complete();
    assert.equal((await opening).ok, true);
    const challenges = h.popup.messages.filter((item) => item.type === "challenge");
    assert.ok(challenges.length >= 2);
    assert.ok(
      challenges.every((item) =>
        Object.keys(item.source).length === 4 && !Object.hasOwn(item.source, "url")
      ),
    );
  } finally {
    h.finish();
  }
});

Deno.test("popup 端口认证尚未完成时等待 ready，不提前降级或拒绝", async () => {
  const h = await openingFixture();
  let release, calls = 0;
  const gate = new Promise((resolve) => release = resolve);
  const url = "chrome-extension://test/pages/action.html";
  const sender = { id: "test", frameId: 0, url };
  const native = {
    contextType: "POPUP",
    documentId: "popup-doc",
    incognito: false,
    documentUrl: url,
  };
  h.coordinator.popupProofTimeout = 300;
  h.api.windows.get = async (id) => ({ id, type: "normal", incognito: false, focused: false });
  h.api.windows.getLastFocused = async () => ({ id: 1, type: "normal", incognito: false });
  h.api.runtime.getContexts = async () => {
    if (++calls === 1) await gate;
    return [native];
  };
  h.coordinator.openPage = async () => ({ ok: true });
  const popup = port("browser-toolbox.tab-full-text-search.popup-focus.v1", sender);
  const post = popup.postMessage.bind(popup);
  popup.postMessage = (message) => {
    post(message);
    if (message.type === "challenge") {
      queueMicrotask(() => popup.onMessage.fire({ type: "proof", id: message.id }));
    }
  };
  try {
    h.coordinator.connect(popup);
    const opening = h.coordinator.openPopup({ sender, source: h.source });
    await waitFor(() => calls >= 2);
    assert.equal(popup.messages.some((message) => message.type === "challenge"), false);
    release();
    assert.equal((await opening).ok, true);
    assert.equal(popup.messages[0].type, "ready");
    assert.equal(popup.messages.some((message) => message.type === "challenge"), true);
  } finally {
    release();
    popup.disconnect();
    h.finish();
  }
});

Deno.test("缺证明、冒充弹窗、文档变化和最近窗口不符都不能利用焦点例外", async () => {
  for (
    const scenario of [
      "missing",
      "wrong-last",
      "popup-document",
      "source-document",
      "source-pending",
      "extra-proof",
      "expired-proof",
    ]
  ) {
    const h = await popupProofFixture();
    try {
      if (scenario === "missing") h.popup.disconnect();
      if (scenario === "wrong-last") h.popupState.lastId = 2;
      if (scenario === "popup-document") h.nativePopup.documentId = "replacement-popup";
      if (scenario === "source-document") h.frames.get(1).documentId = "replacement-source";
      if (scenario === "source-pending") h.tabs.get(1).pendingUrl = "https://other.test/";
      if (scenario === "extra-proof" || scenario === "expired-proof") {
        h.popupState.answer = false;
        const post = h.popup.postMessage;
        h.popup.postMessage = (message) => {
          post(message);
          if (message.type === "challenge") {
            if (scenario === "extra-proof") {
              queueMicrotask(() =>
                h.popup.onMessage.fire({ type: "proof", id: message.id, extra: true })
              );
            } else setTimeout(() => h.popup.onMessage.fire({ type: "proof", id: message.id }), 50);
          }
        };
      }
      const result = await h.coordinator.openPopup({ sender: h.sender, source: h.source });
      assert.notEqual(result.ok, true, scenario);
      assert.equal(h.calls.length, 0, scenario);
    } finally {
      h.finish();
    }
  }
  {
    const h = await openingFixture();
    try {
      for (
        const sender of [
          { id: "test", url: "https://example.test/", tab: { id: 1 }, frameId: 0 },
          {
            id: "test",
            url: "chrome-extension://test/pages/action.html",
            tab: { id: 1 },
            frameId: 0,
          },
          { id: "test", url: "chrome-extension://test/pages/action.html", frameId: 2 },
          { id: "other", url: "chrome-extension://test/pages/action.html", frameId: 0 },
        ]
      ) {
        const forged = port("browser-toolbox.tab-full-text-search.popup-focus.v1", sender);
        h.coordinator.connect(forged);
        await waitFor(() => forged.disconnected);
        assert.equal(forged.messages.some((message) => message.type === "ready"), false);
      }
    } finally {
      h.finish();
    }
  }
});

Deno.test("源 popup 证明后断连或激活前窗口 NONE 均不得重用旧证明", async () => {
  for (const scenario of ["disconnect", "none"]) {
    const h = await popupProofFixture();
    try {
      const bound = await h.coordinator.popupSource(h.source, h.authority);
      assert.ok(h.authority.record?.alive);
      if (scenario === "disconnect") {
        h.popup.disconnect();
        h.popupState.focused = true;
        const result = await h.coordinator.openPage(
          bound,
          null,
          bound.windowId,
          undefined,
          h.authority,
        );
        assert.equal(result.code, "SOURCE_CHANGED");
        assert.equal(h.calls.length, 0);
      } else {
        const opening = h.coordinator.beginOpening(bound, null, 1, h.authority);
        h.events.focused.fire(-1);
        h.popupState.focused = true;
        let acted = false;
        await assert.rejects(
          opening.guard(async () => {
            acted = true;
          }),
          (error) => error.code === "SOURCE_CHANGED",
        );
        assert.equal(acted, false);
        clearTimeout(opening.timer);
        h.coordinator.openingAttempts.delete(opening);
      }
    } finally {
      h.finish();
    }
  }
});

Deno.test("目标已激活后 popup 证明中途断连，等待多次焦点事件直到原窗口恢复", async () => {
  const h = await popupProofFixture();
  try {
    const bound = await h.coordinator.popupSource(h.source, h.authority);
    h.coordinator.pages.set(99, h.page);
    h.tabs.get(1).active = false;
    h.tabs.get(99).active = true;
    const target = { tabId: 99, windowId: 1, documentId: "ui-doc", incognito: false };
    h.popupState.answer = false;
    const pending = h.coordinator.assertOpeningFocus(bound, h.authority, target);
    await waitFor(() =>
      h.popup.messages.filter((message) => message.type === "challenge").length >= 2
    );
    h.popup.disconnect();
    await waitFor(() => h.coordinator.focusWaiters.size > 0);
    h.events.focused.fire(-1);
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(h.coordinator.focusWaiters.size > 0);
    h.popupState.focused = true;
    h.events.focused.fire(1);
    assert.equal(await pending, "normal");
    h.coordinator.closePage(h.page, "CANCELLED");
  } finally {
    h.finish();
  }
});

Deno.test("目标挑战中 popup 自然关闭且窗口恢复时完成交接，切向其他窗口则拒绝", async () => {
  for (const scenario of ["restore", "other-window"]) {
    const h = await popupProofFixture();
    const post = h.popup.postMessage;
    h.popup.postMessage = (message) => {
      if (message.type === "challenge" && message.target) {
        h.popupState.answer = false;
        post(message);
        queueMicrotask(() => {
          h.popup.disconnect();
          h.events.focused.fire(-1);
          if (scenario === "restore") {
            h.popupState.focused = true;
            h.events.focused.fire(1);
          } else h.events.focused.fire(2);
        });
      } else post(message);
    };
    try {
      const opening = h.coordinator.openPopup({ sender: h.sender, source: h.source });
      await waitFor(() => h.calls.some((call) => call.changes.url));
      h.commit();
      h.connectUi();
      h.complete();
      const result = await opening;
      assert.equal(result.ok, scenario === "restore", scenario);
      assert.equal(
        h.ui.messages.some((message) => message.id === "r1" && message.ok),
        scenario === "restore",
      );
      assert.equal(h.calls.filter((call) => call.changes.active).length, 1);
    } finally {
      h.finish();
    }
  }
});

Deno.test("打开已撤销后迟到的端口 ready 不得发出旧挑战", async () => {
  const h = await openingFixture();
  const url = "chrome-extension://test/pages/action.html";
  const sender = { id: "test", frameId: 0, url };
  const native = {
    contextType: "POPUP",
    documentId: "popup-doc",
    incognito: false,
    documentUrl: url,
  };
  const authority = { documentId: "popup-doc", sender };
  h.coordinator.popupProofTimeout = 100;
  h.api.windows.get = async (id) => ({ id, type: "normal", incognito: false, focused: false });
  h.api.windows.getLastFocused = async () => ({ id: 1, type: "normal", incognito: false });
  h.api.runtime.getContexts = async () => [native];
  const popup = port("browser-toolbox.tab-full-text-search.popup-focus.v1", sender);
  try {
    const opening = h.coordinator.openPage(h.source, null, 1, undefined, authority);
    await waitFor(() => h.coordinator.popupFocusWaiters.size > 0);
    h.events.activated.fire({ tabId: 99, windowId: 1 });
    assert.equal((await opening).code, "SOURCE_CHANGED");
    h.coordinator.connect(popup);
    await waitFor(() => popup.messages.some((message) => message.type === "ready"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(popup.messages.some((message) => message.type === "challenge"), false);
  } finally {
    popup.disconnect();
    h.finish();
  }
});

Deno.test("占位页尚未提交时等待真实空白文档，期间接管或失焦均撤销", async () => {
  for (const mode of ["ready", "taken", "focus", "moved", "pending", "discarded"]) {
    const h = await openingFixture();
    const create = h.api.tabs.create;
    let observed = false;
    h.api.tabs.create = async (options) => {
      const created = await create(options);
      const tab = h.tabs.get(created.id);
      Object.assign(tab, { url: "", pendingUrl: "about:blank", status: "loading" });
      return { ...tab };
    };
    const get = h.api.tabs.get;
    h.api.tabs.get = async (id) => {
      const tab = await get(id);
      if (id === 200) observed = true;
      return { ...tab };
    };
    try {
      const opening = h.open();
      await waitFor(() => observed);
      assert.equal(h.calls.length, 0);
      const tab = h.tabs.get(200);
      tab.url = "about:blank";
      delete tab.pendingUrl;
      if (mode === "taken") h.events.activated.fire({ tabId: 200, windowId: 1 });
      if (mode === "focus") h.events.focused.fire(-1);
      if (mode === "moved") tab.index++;
      if (mode === "pending") tab.pendingUrl = "https://other.invalid/";
      if (mode === "discarded") tab.discarded = true;
      h.complete();
      if (mode === "ready") {
        await waitFor(() => h.calls.length > 0);
        h.commit();
        h.connectUi();
        h.complete();
        assert.equal((await opening).ok, true);
        assert.deepEqual(h.calls.map((call) => call.changes), [
          { url: "chrome-extension://test/pages/tab_full_text_search.html" },
          { active: true },
        ]);
      } else {
        assert.equal((await opening).code, "SOURCE_CHANGED", mode);
        assert.equal(h.calls.length, 0, mode);
      }
    } finally {
      h.finish();
    }
  }
});

Deno.test("占位页迟到提交后只回收未接管的后台空白标签", async () => {
  for (const mode of [
    "blur", "timeout", "activated", "moved", "redirected", "pinned", "discarded",
    "expired", "during-get", "late-create", "read-failed", "replaced-blank", "pending-taken",
  ]) {
    const h = await openingFixture();
    const create = h.api.tabs.create, get = h.api.tabs.get;
    let reads = 0, release;
    h.coordinator.openingCleanupTimeout = 80;
    if (mode === "timeout") h.coordinator.openingTimeout = 20;
    h.api.tabs.create = async (options) => {
      const { id } = await create(options);
      const tab = h.tabs.get(id);
      Object.assign(tab, { url: "", pendingUrl: "about:blank", status: "loading" });
      if (mode === "late-create") await new Promise((resolve) => release = resolve);
      return { ...tab };
    };
    const commitBlank = () => {
      const tab = h.tabs.get(200);
      tab.url = "about:blank";
      delete tab.pendingUrl;
      h.commit("first-blank");
      h.complete();
    };
    h.api.tabs.get = async (id) => {
      const snapshot = { ...await get(id) };
      if (id === 200) {
        reads++;
        if (mode === "during-get" && reads === 2) commitBlank();
        if (mode === "read-failed" && reads > 2) throw new Error("读取失败");
      }
      return snapshot;
    };
    let timer;
    try {
      const task = h.open();
      await waitFor(() => mode === "late-create" ? release : reads > 0);
      if (mode !== "timeout") h.events.focused.fire(-1);
      const result = await Promise.race([
        task,
        new Promise((_, reject) => timer = setTimeout(() => reject(Error(mode)), 500)),
      ]);
      assert.equal(result.code, mode === "timeout" ? "TIMEOUT" : "SOURCE_CHANGED", mode);
      if (release) {
        release();
        await waitFor(() => reads > 0);
      }
      if (mode === "activated") {
        h.events.activated.fire({ tabId: 200, windowId: 1 });
        h.events.activated.fire({ tabId: 1, windowId: 1 });
      }
      if (mode === "moved") h.events.moved.fire(200);
      if (mode === "redirected") h.events.updated.fire(200, { url: "https://other.invalid/" });
      if (mode === "pending-taken") {
        h.events.updated.fire(200, { status: "loading" }, {
          ...h.tabs.get(200), pendingUrl: "https://other.invalid/",
        });
      }
      if (mode === "pinned") h.tabs.get(200).pinned = true;
      if (mode === "discarded") h.tabs.get(200).discarded = true;
      if (mode === "expired") await waitFor(() => !h.coordinator.openingAttempts.size);
      if (mode !== "during-get") commitBlank();
      if (mode === "replaced-blank") h.commit("other-blank");
      await waitFor(() => !h.coordinator.openingAttempts.size);
      assert.deepEqual(h.removed, ["blur", "timeout", "during-get", "late-create"].includes(mode) ? [200] : [], mode);
      assert.deepEqual(h.calls, [], mode);
      assert.equal(h.coordinator.pages.size, 0);
      assert.equal(h.coordinator.opening.size, 0);
    } finally {
      clearTimeout(timer);
      release?.();
      h.finish();
    }
  }
});

Deno.test("结果端口、首文档提交和加载完成的先后不同都只激活一次", async () => {
  for (const order of ["port-first", "commit-first", "complete-first"]) {
    const h = await openingFixture();
    try {
      const opening = h.open();
      await waitFor(() => h.calls.some((call) => call.changes.url));
      // Chrome 的占位文档更新可能在导航命令发出后才送达。
      h.events.updated.fire(200, { status: "loading", url: "about:blank" });
      if (order === "port-first") {
        h.connectUi();
        h.commit();
        h.complete();
      } else if (order === "commit-first") {
        h.commit();
        h.connectUi();
        h.complete();
      } else {
        h.complete();
        h.commit();
        h.connectUi();
      }
      assert.equal(h.ui.messages.some((item) => item.id === "r1"), false, order);
      assert.equal((await opening).ok, true, order);
      const activations = h.calls.filter((call) => call.changes.active);
      assert.equal(activations.length, 1, order);
      assert.equal(activations[0].initSent, false, order);
      assert.equal(h.ui.messages.filter((item) => item.id === "r1" && item.ok).length, 1, order);
      assert.equal(h.tabs.get(1).active, false, order);
      assert.equal(h.tabs.get(200).active, true, order);
    } finally {
      h.finish();
    }
  }
});

Deno.test("等待结果文档期间切走、改址、撤权或断连均取消，迟到回包不能激活", async () => {
  const cases = [
    ["切换后返回", (h) => {
      h.tabs.get(1).active = false;
      h.events.activated.fire({ tabId: 99, windowId: 1 });
      h.tabs.get(1).active = true;
      h.events.activated.fire({ tabId: 1, windowId: 1 });
    }],
    ["失焦后返回", (h) => {
      h.events.focused.fire(-1);
      h.events.focused.fire(1);
    }],
    ["来源同址刷新", (h) =>
      h.events.committed.fire({
        tabId: 1,
        frameId: 0,
        documentId: "new-source",
        url: h.source.url,
      })],
    ["来源开始导航", (h) => h.events.updated.fire(1, { status: "loading" })],
    ["来源被替换", (h) => h.events.replaced.fire(300, 1)],
    ["目标被移动", (h) => h.events.moved.fire(200)],
    ["目标被替换", (h) => h.events.replaced.fire(300, 200)],
    ["目标改回空白", (h) => {
      h.tabs.get(200).url = "about:blank";
      h.events.updated.fire(200, { status: "loading", url: "about:blank" });
    }],
    ["目标同址刷新", (h) => h.commit("replacement-ui")],
    ["功能关闭", (h) => {
      h.coordinator.repository.getEffectiveSettings = () => ({
        tools: { enabled: false },
        effectiveModules: { enabled: false },
      });
      h.coordinator.policyChanged();
    }],
    ["结果端口断开", (h) => h.ui.disconnect()],
  ];
  for (const [name, change] of cases) {
    const h = await openingFixture();
    try {
      const opening = h.open();
      await waitFor(() => h.calls.some((call) => call.changes.url));
      h.commit();
      h.connectUi();
      change(h);
      const result = await opening;
      assert.equal(result.ok, false, name);
      assert.equal(h.calls.some((call) => call.changes.active), false, name);
      assert.equal(h.ui.messages.some((item) => item.id === "r1" && item.ok), false, name);
      if (h.tabs.has(200)) h.complete();
      await Promise.resolve();
      assert.equal(h.calls.some((call) => call.changes.active), false, name);
    } finally {
      h.finish();
    }
  }
});

Deno.test("激活在途时用户切回来源，不能发送首个 init 成功回执", async () => {
  const h = await openingFixture();
  let release;
  const gate = new Promise((resolve) => release = resolve);
  const update = h.api.tabs.update;
  h.api.tabs.update = async (id, changes) => {
    const tab = await update(id, changes);
    if (changes.active) await gate;
    return tab;
  };
  try {
    const opening = h.open();
    await waitFor(() => h.calls.some((call) => call.changes.url));
    h.commit();
    h.connectUi();
    h.complete();
    await waitFor(() => h.tabs.get(200).active);
    h.tabs.get(200).active = false;
    h.tabs.get(1).active = true;
    h.events.activated.fire({ tabId: 1, windowId: 1 });
    assert.equal((await opening).code, "SOURCE_CHANGED");
    release();
    await Promise.resolve();
    assert.equal(h.ui.messages.some((item) => item.id === "r1" && item.ok), false);
    assert.deepEqual(h.removed, []);
  } finally {
    release();
    h.finish();
  }
});

Deno.test("失效时只清除仍可验证且用户未接管的后台结果文档", async () => {
  for (const taken of [false, true]) {
    const h = await openingFixture();
    let release, checking = false;
    const gate = new Promise((resolve) => release = resolve),
      verify = h.coordinator.verifyUi.bind(h.coordinator);
    h.coordinator.verifyUi = async (page) => {
      if (page.tabId === 200) {
        checking = true;
        await gate;
      }
      return await verify(page);
    };
    try {
      const opening = h.open();
      await waitFor(() => h.calls.some((call) => call.changes.url));
      h.commit();
      h.connectUi();
      h.complete();
      await waitFor(() => checking);
      if (taken) {
        h.tabs.get(1).active = false;
        h.tabs.get(200).active = true;
        h.events.activated.fire({ tabId: 200, windowId: 1 });
        h.tabs.get(200).active = false;
        h.tabs.get(1).active = true;
        h.events.activated.fire({ tabId: 1, windowId: 1 });
      } else h.events.focused.fire(-1);
      assert.equal((await opening).code, "SOURCE_CHANGED");
      assert.deepEqual(h.removed, taken ? [] : [200]);
      assert.equal(h.calls.some((call) => call.changes.active), false);
    } finally {
      release();
      h.finish();
    }
  }
});

Deno.test("创建迟到时按已观察的接管状态回收空白页，观察失效后保留", async () => {
  for (const mode of ["untouched", "taken", "observation-expired"]) {
    const h = await openingFixture();
    let release, started = false;
    h.api.tabs.create = ({ windowId }) => {
      started = true;
      return new Promise((resolve) =>
        release = () => {
          const tab = {
            id: 200,
            windowId,
            index: 4,
            incognito: false,
            active: false,
            url: "about:blank",
            status: "complete",
          };
          h.tabs.set(200, tab);
          resolve({ ...tab });
        }
      );
    };
    try {
      const opening = h.open();
      await waitFor(() => started);
      h.events.focused.fire(-1);
      assert.equal((await opening).code, "SOURCE_CHANGED", mode);
      if (mode === "taken") {
        h.events.activated.fire({ tabId: 200, windowId: 1 });
        h.events.activated.fire({ tabId: 1, windowId: 1 });
      } else if (mode === "observation-expired") {
        await waitFor(() => h.coordinator.openingAttempts.size === 0);
      }
      release();
      await waitFor(() => h.coordinator.openingAttempts.size === 0);
      await Promise.resolve();
      assert.deepEqual(h.removed, mode === "untouched" ? [200] : [], mode);
      assert.equal(h.calls.some((call) => call.changes.active), false, mode);
    } finally {
      h.finish();
    }
  }
});

Deno.test("取消后原生清理挂起有界返回，迟到核验不得删除标签", async () => {
  const h = await openingFixture();
  let releaseVerify, releaseGet, checking = false, hanging = false;
  const verifyGate = new Promise((resolve) => releaseVerify = resolve);
  const getGate = new Promise((resolve) => releaseGet = resolve);
  const verify = h.coordinator.verifyUi.bind(h.coordinator), get = h.api.tabs.get;
  h.coordinator.verifyUi = async (page) => {
    checking = true;
    await verifyGate;
    return await verify(page);
  };
  h.api.tabs.get = async (id) => {
    if (id === 200 && hanging) await getGate;
    return await get(id);
  };
  try {
    const opening = h.open();
    await waitFor(() => h.calls.some((call) => call.changes.url));
    h.commit();
    h.connectUi();
    h.complete();
    await waitFor(() => checking);
    hanging = true;
    h.events.focused.fire(-1);
    assert.equal((await opening).code, "SOURCE_CHANGED");
    releaseGet();
    releaseVerify();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(h.removed, []);
  } finally {
    releaseGet();
    releaseVerify();
    h.finish();
  }
});

Deno.test("清理核验中目标同址重载，不能删除接管后的新文档", async () => {
  const h = await openingFixture();
  let releaseVerify, releaseGet, checking = false, cleanupStarted = false;
  const verifyGate = new Promise((resolve) => releaseVerify = resolve);
  const getGate = new Promise((resolve) => releaseGet = resolve);
  const verify = h.coordinator.verifyUi.bind(h.coordinator), get = h.api.tabs.get;
  h.coordinator.verifyUi = async (page) => {
    checking = true;
    await verifyGate;
    return await verify(page);
  };
  h.api.tabs.get = async (id) => {
    if (id === 200 && checking) {
      cleanupStarted = true;
      await getGate;
    }
    return await get(id);
  };
  try {
    const opening = h.open();
    await waitFor(() => h.calls.some((call) => call.changes.url));
    h.commit();
    h.connectUi();
    h.complete();
    await waitFor(() => checking);
    h.events.focused.fire(-1);
    await waitFor(() => cleanupStarted);
    h.commit("replacement-ui");
    releaseGet();
    assert.equal((await opening).code, "SOURCE_CHANGED");
    assert.deepEqual(h.removed, []);
  } finally {
    releaseGet();
    releaseVerify();
    h.finish();
  }
});

Deno.test("打开超时及同步取消后不触发迟到创建或激活", async () => {
  {
    const h = await openingFixture();
    h.coordinator.openingTimeout = 25;
    try {
      const opening = h.open();
      await waitFor(() => h.calls.some((call) => call.changes.url));
      h.commit();
      h.connectUi();
      const result = await Promise.race([
        opening,
        new Promise((_, reject) => setTimeout(() => reject(Error("打开等待未按时结束")), 300)),
      ]);
      assert.equal(result.code, "TIMEOUT");
      const ended = h.ui.messages.find((item) => item.type === "sessionEnded");
      assert.equal(ended.reason, "TIMEOUT");
      assert.equal(ended.restartAllowed, false);
      assert.equal((await h.coordinator.restartExpired(h.ui.sender)).code, "PERMISSION_DENIED");
      h.complete();
      assert.equal(h.calls.some((call) => call.changes.active), false);
      assert.equal(h.ui.messages.some((item) => item.id === "r1" && item.ok), false);
    } finally {
      h.finish();
    }
  }
  {
    const h = await openingFixture();
    let creates = 0;
    h.api.windows.get = async (id) => {
      h.events.focused.fire(-1);
      return { id, focused: true, incognito: false, type: "normal" };
    };
    h.api.tabs.create = async () => {
      creates++;
    };
    try {
      assert.equal((await h.open()).code, "SOURCE_CHANGED");
      assert.equal(creates, 0);
    } finally {
      h.finish();
    }
  }
});

Deno.test("入口设置读取期间用户切走再返回，旧打开意图不能继续", async () => {
  const h = await openingFixture();
  let release, checking = false;
  const gate = new Promise((resolve) => release = resolve);
  h.coordinator.repository.ensureLoaded = async () => {
    if (!checking) {
      checking = true;
      await gate;
    }
  };
  try {
    const opening = h.open();
    await waitFor(() => checking);
    h.events.focused.fire(-1);
    h.events.focused.fire(1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (h.calls.some((call) => call.changes.url)) {
      h.commit();
      h.connectUi();
      h.complete();
    }
    assert.equal((await opening).code, "SOURCE_CHANGED");
    assert.equal(h.calls.length, 0);
  } finally {
    release();
    h.finish();
  }
});

Deno.test("复用现有结果时设置读取被打断，保留已有会话和选择", async () => {
  const h = harness(1), source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
  let release, checking = false, activations = 0;
  const gate = new Promise((resolve) => release = resolve);
  const session = { query: "retained", pages: [], dead: false };
  h.page.session = session;
  h.page.proposedSelected = [{ tabId: 8 }];
  h.coordinator.repository.ensureLoaded = async () => {
    checking = true;
    await gate;
  };
  h.api.tabs.update = async () => {
    activations++;
  };
  try {
    const opening = h.coordinator.openPage(source, null);
    await waitFor(() => checking);
    h.events.focused.fire(-1);
    assert.equal((await opening).code, "SOURCE_CHANGED");
    assert.equal(activations, 0);
    assert.equal(h.page.alive, true);
    assert.equal(h.page.session, session);
    assert.deepEqual(h.page.proposedSelected, [{ tabId: 8 }]);
  } finally {
    release();
    h.page.session = null;
    h.coordinator.closePage(h.page, "CANCELLED");
  }
});

Deno.test("并发入口在设置读取前固定原任务，后到范围不能交给新一轮", async () => {
  for (const nextRound of [false, true]) {
    const h = await openingFixture();
    let releaseActivation, releaseSettings, settingsWaiting = false, activations = 0;
    const activationGate = new Promise((resolve) => releaseActivation = resolve);
    const settingsGate = new Promise((resolve) => releaseSettings = resolve);
    const update = h.api.tabs.update;
    h.api.tabs.update = async (id, changes) => {
      const tab = await update(id, changes);
      if (changes.active && activations++ === 0) await activationGate;
      return tab;
    };
    try {
      const first = h.open();
      await waitFor(() => h.calls.some((call) => call.changes.url));
      h.commit();
      h.connectUi();
      h.complete();
      await waitFor(() => activations === 1);
      let holdFirstSettings = true;
      h.coordinator.settings = async () => {
        if (holdFirstSettings) {
          holdFirstSettings = false;
          settingsWaiting = true;
          await settingsGate;
        }
        return true;
      };
      const selected = [{
        tabId: 1,
        windowId: 1,
        incognito: false,
        documentId: "doc-1",
        url: h.source.url,
      }];
      const follower = h.coordinator.openPage(h.source, selected);
      await waitFor(() => settingsWaiting);
      releaseActivation();
      assert.equal((await first).ok, true);
      assert.equal(h.coordinator.opening.size, 0);
      if (nextRound) {
        h.tabs.get(200).active = false;
        h.tabs.get(1).active = true;
        assert.equal((await h.open()).ok, true);
      }
      releaseSettings();
      const result = await follower;
      if (nextRound) {
        assert.equal(result.code, "SOURCE_CHANGED");
        assert.equal(h.coordinator.pages.get(200).proposedSelected, null);
      } else {
        assert.equal(result.ok, true);
        assert.deepEqual(h.coordinator.pages.get(200).proposedSelected, selected);
      }
    } finally {
      releaseActivation();
      releaseSettings();
      h.finish();
    }
  }
});

function scannerResult(h, index, { blockId = `block-${index}`, hitId = `hit-${index}` } = {}) {
  const scanner = h.scanners[index],
    start = scanner.messages.find((item) => item.action === "start");
  assert.ok(start);
  const tuple = {
    sessionId: start.sessionId,
    generation: start.generation,
    pageId: start.pageId,
    attemptId: start.attemptId,
  };
  scanner.onMessage.fire({
    action: "pageChunk",
    ...tuple,
    chunkId: `chunk-${index}`,
    blocks: [{
      blockId,
      hitIds: [hitId],
      snippets: [{ text: "test", spans: [{ start: 0, end: 1, hitId }] }],
    }],
  });
  scanner.onMessage.fire({
    action: "pageResult",
    ...tuple,
    status: "complete",
    reason: null,
    matchCount: 1,
  });
}

Deno.test("提交后才注入，最多并发四页，首个结果到达后派发下一页", async () => {
  const h = harness();
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  assert.equal(h.created.length, 0);
  assert.equal(response.value.pages.length, 6);
  response.after();
  await waitFor(() =>
    h.scanners.length === 4 &&
    h.scanners.every((item) => item.messages.some((m) => m.action === "start"))
  );
  assert.equal(h.page.session.running, 4);
  scannerResult(h, 0);
  await waitFor(() => h.scanners.length === 5);
  assert.ok(h.page.session.running <= 4);
  assert.ok(
    h.uiPort.messages.some((item) => item.type === "pageResult" && item.page.status === "complete"),
  );
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("取消会打断挂起的身份校验，停止后不派发，迟到结果不进入新代次", async () => {
  const h = harness(5, { hangId: 1, pageTimeout: 200 });
  let settled = 0;
  const run = h.coordinator.runPage.bind(h.coordinator);
  h.coordinator.runPage = (...args) => {
    const pending = run(...args);
    pending.then(() => settled++, () => settled++);
    return pending;
  };
  const first = await h.coordinator.start(h.page, {
    scope: "current",
    query: "one",
    matchCase: false,
  });
  first.after();
  await waitFor(() => h.scanners.length === 3);
  const old = h.page.session;
  h.coordinator.stop(old, "CANCELLED");
  await waitFor(() => settled === 4);
  const created = h.created.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.created.length, created);
  assert.equal(h.coordinator.counts(old).pending, 0);
  assert.ok(old.pages.every((row) => row.status === "cancelled"));
  const second = await h.coordinator.start(h.page, {
    scope: "current",
    query: "two",
    matchCase: false,
  });
  second.after();
  h.scanners[0].onMessage.fire({
    action: "pageResult",
    sessionId: old.id,
    generation: old.generation,
    pageId: old.pages[0]?.pageId,
    attemptId: 1,
    status: "complete",
    matchCount: 0,
  });
  assert.notEqual(h.page.session.id, old.id);
  assert.ok(h.page.session.pages.every((row) => row.status === "pending"));
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("同一网页同时服务独立结果会话，释放一个不关闭另一个", async () => {
  const h = harness(1);
  const secondPage = {
    ...h.page,
    tabId: 100,
    sourceWindowId: 2,
    port: port("ui"),
    session: null,
    generation: 0,
  };
  h.coordinator.pages.set(100, secondPage);
  const a = await h.coordinator.start(h.page, { scope: "all", query: "a", matchCase: false });
  const b = await h.coordinator.start(secondPage, { scope: "all", query: "b", matchCase: false });
  a.after();
  b.after();
  await waitFor(() =>
    h.scanners.length === 2 &&
    h.scanners.every((item) => item.messages.some((m) => m.action === "start"))
  );
  assert.notEqual(h.scanners[0], h.scanners[1]);
  h.coordinator.disposeSession(h.page.session);
  assert.equal(h.scanners[0].disconnected, true);
  assert.equal(h.scanners[1].disconnected, false);
  scannerResult(h, 1);
  assert.equal(secondPage.session.pages[0].status, "complete");
  h.coordinator.closePage(h.page, "CANCELLED");
  h.coordinator.closePage(secondPage, "CANCELLED");
});

Deno.test("同址刷新和浏览器替换撤销旧页、段落及旧尝试", async () => {
  const h = harness(1);
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() =>
    h.scanners.length === 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  scannerResult(h, 0);
  const row = h.page.session.pages[0], oldAttempt = row.attemptId;
  assert.equal(row.status, "complete");
  h.events.replaced.fire(2, 1);
  assert.equal(row.status, "failed");
  assert.equal(row.blocks.length, 0);
  assert.equal(h.scanners[0].disconnected, true);
  assert.ok(
    h.uiPort.messages.some((item) => item.type === "invalidated" && item.attemptId === oldAttempt),
  );
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("休眠页由用户唤醒后可重试，完成后不再保留整轮超时", async () => {
  const h = harness(1);
  h.tabs.get(1).discarded = true;
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  const row = h.page.session.pages[0];
  assert.equal(row.status, "skipped");
  assert.equal(row.reason, "UNLOADED");
  assert.equal(h.page.session.timer, null);
  h.tabs.get(1).discarded = false;
  const retry = await h.coordinator.retry(h.page, {
    sessionId: h.page.session.id,
    generation: h.page.session.generation,
    pageId: row.pageId,
  });
  assert.equal(retry.value.attemptId, 2);
  retry.after();
  await waitFor(() =>
    h.scanners.length === 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  scannerResult(h, 0);
  assert.equal(row.status, "complete");
  assert.equal(h.page.session.timer, null);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("全会话块编号不得重复，拒绝来自其他页的命中引用", async () => {
  const h = harness(2);
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() =>
    h.scanners.length === 2 &&
    h.scanners.every((item) => item.messages.some((m) => m.action === "start"))
  );
  scannerResult(h, 0, { blockId: "same", hitId: "hit-first" });
  const scanner = h.scanners[1], start = scanner.messages.find((item) => item.action === "start");
  scanner.onMessage.fire({
    action: "pageChunk",
    sessionId: start.sessionId,
    generation: start.generation,
    pageId: start.pageId,
    attemptId: start.attemptId,
    chunkId: "chunk-duplicate",
    blocks: [{
      blockId: "same",
      hitIds: ["hit-next"],
      snippets: [{ text: "test", spans: [{ start: 0, end: 1, hitId: "hit-first" }] }],
    }],
  });
  assert.equal(scanner.messages.at(-1).accepted, false);
  assert.equal(h.page.session.pages[1].status, "partial");
  assert.equal(h.page.session.pages[1].blocks.length, 0);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("拒绝重复或跨段引用时不保留分片的任何编号和字节", async () => {
  const block = (blockId, hitId, spanHit = hitId) => ({
    blockId,
    hitIds: [hitId],
    snippets: [{ text: "test", spans: [{ start: 0, end: 1, hitId: spanHit }] }],
  });
  const cases = [
    ["会话内重复段", block("saved-block", "other-hit")],
    ["会话内重复命中", block("other-block", "saved-hit")],
    ["分片内重复段", block("fresh-block", "other-hit")],
    ["分片内重复命中", block("other-block", "fresh-hit")],
    ["摘要引用另一段", block("other-block", "other-hit", "fresh-hit")],
  ];
  for (const [label, invalid] of cases) {
    const h = harness(3);
    try {
      const response = await h.coordinator.start(h.page, {
        scope: "current",
        query: "test",
        matchCase: false,
      });
      response.after();
      await waitFor(() =>
        h.scanners.length === 3 &&
        h.scanners.every((item) => item.messages.some((message) => message.action === "start"))
      );
      scannerResult(h, 0, { blockId: "saved-block", hitId: "saved-hit" });
      const session = h.page.session, bytes = session.bytes, count = session.blockCount;
      const scanner = h.scanners[1], start = scanner.messages.find((m) => m.action === "start");
      scanner.onMessage.fire({
        action: "pageChunk",
        sessionId: start.sessionId,
        generation: start.generation,
        pageId: start.pageId,
        attemptId: start.attemptId,
        chunkId: "invalid-chunk",
        blocks: [block("fresh-block", "fresh-hit"), invalid],
      });
      assert.equal(scanner.messages.at(-1).accepted, false, label);
      assert.equal(session.pages[1].status, "partial", label);
      assert.equal(session.pages[1].reason, "LIMIT", label);
      assert.equal(session.bytes, bytes, label);
      assert.equal(session.blockCount, count, label);
      assert.deepEqual([...session.blockIds], ["saved-block"], label);
      assert.deepEqual([...session.hitIds], ["saved-hit"], label);

      // 被拒绝片中看似合法的编号仍可由其他真实分片使用。
      scannerResult(h, 2, { blockId: "fresh-block", hitId: "fresh-hit" });
      assert.equal(session.pages[2].status, "complete", label);
      assert.equal(session.blockCount, count + 1, label);
      assert.ok(session.blockIds.has("fresh-block") && session.hitIds.has("fresh-hit"), label);
    } finally {
      h.coordinator.closePage(h.page, "CANCELLED");
    }
  }
});

Deno.test("每页一百个命中正常接收，下一片超限时保留已确认结果", async () => {
  const h = harness(1);
  try {
    const response = await h.coordinator.start(h.page, {
      scope: "current",
      query: "test",
      matchCase: false,
    });
    response.after();
    await waitFor(() => h.scanners[0]?.messages.some((message) => message.action === "start"));
    const scanner = h.scanners[0], start = scanner.messages.find((m) => m.action === "start");
    const tuple = {
      sessionId: start.sessionId,
      generation: start.generation,
      pageId: start.pageId,
      attemptId: start.attemptId,
    };
    const hitIds = Array.from({ length: 100 }, (_, index) => `hit-${index}`);
    scanner.onMessage.fire({
      action: "pageChunk",
      ...tuple,
      chunkId: "dense-chunk",
      blocks: [{
        blockId: "dense-block",
        hitIds,
        snippets: [{
          text: "x",
          spans: hitIds.map((hitId) => ({ start: 0, end: 1, hitId })),
        }],
      }],
    });
    const session = h.page.session, row = session.pages[0], bytes = session.bytes;
    assert.equal(scanner.messages.at(-1).accepted, true);
    assert.equal(row.matchCount, 100);
    scanner.onMessage.fire({
      action: "pageChunk",
      ...tuple,
      chunkId: "excess-chunk",
      blocks: [{ blockId: "excess-block", hitIds: ["excess-hit"], snippets: [] }],
    });
    assert.equal(scanner.messages.at(-1).accepted, false);
    assert.equal(row.status, "partial");
    assert.equal(row.reason, "LIMIT");
    assert.equal(row.matchCount, 100);
    assert.equal(session.bytes, bytes);
    assert.equal(session.blockCount, 1);
    assert.equal(session.blockIds.has("excess-block"), false);
    assert.equal(session.hitIds.has("excess-hit"), false);
  } finally {
    h.coordinator.closePage(h.page, "CANCELLED");
  }
});

Deno.test("长候选元数据和真实序列化分片共同计入含在途的 2 MiB 预算", async () => {
  const h = harness(500);
  for (const tab of h.tabs.values()) if (tab.id !== 99) tab.title = "synthetic title ".repeat(170);
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  const session = h.page.session, budget = 2 * 1024 * 1024;
  assert.ok(session.omittedLimit > 0);
  assert.ok(session.bytes <= budget - 64 * 1024);
  response.after();
  await waitFor(() =>
    h.scanners.length >= 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  const scanner = h.scanners[0], start = scanner.messages.find((item) => item.action === "start");
  const hits = Array.from({ length: 100 }, (_, i) => `hit-${i}-${"x".repeat(90)}`);
  const message = {
    action: "pageChunk",
    sessionId: start.sessionId,
    generation: start.generation,
    pageId: start.pageId,
    attemptId: start.attemptId,
    chunkId: "large-chunk",
    blocks: [{
      blockId: "large-block",
      hitIds: hits,
      snippets: [{
        text: "a".repeat(200),
        spans: hits.map((hitId) => ({ start: 0, end: 1, hitId })),
      }],
    }],
  };
  const serialized = new TextEncoder().encode(JSON.stringify(message)).byteLength;
  assert.ok(serialized > 20000 && serialized < 64 * 1024);
  scanner.onMessage.fire(message);
  assert.ok(session.bytes + session.reserved <= budget);
  assert.equal(scanner.messages.at(-1).accepted, false);
  assert.equal(session.pages[0].status, "partial");
  assert.equal(session.pages[0].reason, "LIMIT");
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("反向勾选后仍按窗口和标签原次序导航及摘录", async () => {
  const h = harness(2);
  const ref = (id) => ({
    tabId: id,
    windowId: 1,
    incognito: false,
    url: h.tabs.get(id).url,
    documentId: h.frames.get(id).documentId,
    index: h.tabs.get(id).index,
    title: h.tabs.get(id).title,
  });
  h.page.selected = [ref(2), ref(1)];
  const response = await h.coordinator.start(h.page, {
    scope: "selected",
    query: "test",
    matchCase: false,
  });
  assert.deepEqual(h.page.session.pages.map((row) => row.tabId), [1, 2]);
  response.after();
  await waitFor(() =>
    h.scanners.length === 2 &&
    h.scanners.every((item) => item.messages.some((m) => m.action === "start"))
  );
  scannerResult(h, 0);
  scannerResult(h, 1);
  assert.deepEqual(h.coordinator.orderedHits(h.page.session).map((item) => item.row.tabId), [1, 2]);
  for (const scanner of h.scanners) {
    const original = scanner.postMessage.bind(scanner);
    scanner.postMessage = (message) => {
      original(message);
      if (message.action === "extract") {
        queueMicrotask(() =>
          scanner.onMessage.fire({
            id: message.id,
            ok: true,
            value: {
              blocks: message.blockIds.map((blockId) => ({
                blockId,
                text: `source ${scanner.sender.tab.id}`,
              })),
              failures: [],
            },
          })
        );
      }
    };
  }
  const blocks = h.page.session.pages.flatMap((row) => row.blocks.map((block) => block.blockId));
  const result = await h.coordinator.gather(h.page.session, blocks.reverse());
  assert.ok(result.markdown.indexOf("source 1") < result.markdown.indexOf("source 2"));
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("伪造结果端口和未知动作拒绝，额外字段不能进入扫描", async () => {
  const h = harness(1);
  h.page.port = null;
  const fake = port("browser-toolbox.tab-full-text-search.v1", {
    id: "other",
    tab: { id: 99, windowId: 1 },
    documentId: "ui-doc",
    frameId: 0,
    url: h.tabs.get(99).url,
  });
  h.coordinator.connect(fake);
  assert.equal(fake.disconnected, true);
  h.page.port = h.uiPort;
  await h.coordinator.uiMessage(h.page, { id: "r1", action: "constructor" });
  await h.coordinator.uiMessage(h.page, {
    id: "r2",
    action: "start",
    scope: "current",
    query: "x",
    matchCase: false,
    tabId: 1,
  });
  assert.deepEqual(h.uiPort.messages.slice(-2).map((item) => item.code), [
    "INVALID_OPTIONS",
    "INVALID_OPTIONS",
  ]);
  assert.equal(h.created.length, 0);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("权限撤销清除已返回结果并使定位失效", async () => {
  const options = { permitted: true }, h = harness(1, options);
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() =>
    h.scanners.length === 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  scannerResult(h, 0);
  const row = h.page.session.pages[0];
  options.permitted = false;
  h.events.revoked.fire();
  await waitFor(() => row.status === "failed");
  assert.equal(row.reason, "PERMISSION_DENIED");
  assert.equal(row.blocks.length, 0);
  assert.equal(h.scanners[0].disconnected, true);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("超时重试的新代次不被旧注入的迟到完成干扰", async () => {
  let release;
  const gate = new Promise((resolve) => release = resolve);
  const h = harness(1, { hangInjection: 1, gate, pageTimeout: 30 });
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() => h.scanners.length === 1);
  const row = h.page.session.pages[0];
  await waitFor(() => row.status === "partial");
  const retry = await h.coordinator.retry(h.page, {
    sessionId: h.page.session.id,
    generation: h.page.session.generation,
    pageId: row.pageId,
  });
  retry.after();
  await waitFor(() =>
    h.scanners.length === 2 && h.scanners[1].messages.some((m) => m.action === "start")
  );
  release();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.scanners[0].messages.filter((m) => m.action === "start").length, 0);
  assert.equal(h.scanners[1].messages.filter((m) => m.action === "start").length, 1);
  assert.equal(row.attemptId, 2);
  scannerResult(h, 1);
  assert.equal(row.status, "complete");
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("冷启动先绑定再导航，重复入口不双开并保留后到范围", async () => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: {} };
  await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
  const h = harness(1);
  h.coordinator.pages.clear();
  h.tabs.get(99).active = false;
  let release, releaseNavigation, created = 0, connected = null;
  const gate = new Promise((resolve) => release = resolve);
  const navigationGate = new Promise((resolve) => releaseNavigation = resolve);
  h.api.tabs.query = async ({ active, windowId }) =>
    [...h.tabs.values()].filter((tab) =>
      (!active || tab.active) && (windowId == null || tab.windowId === windowId)
    );
  h.api.tabs.create = async (options) => {
    created++;
    await gate;
    const tab = {
      id: 200,
      windowId: options.windowId,
      index: 4,
      incognito: false,
      active: false,
      url: "about:blank",
      status: "complete",
    };
    h.tabs.set(tab.id, tab);
    return { ...tab };
  };
  h.api.tabs.update = async (id, changes) => {
    const tab = h.tabs.get(id);
    if (changes.active) {
      for (const item of h.tabs.values()) if (item.windowId === tab.windowId) item.active = false;
    }
    Object.assign(tab, changes);
    if (changes.url) {
      tab.status = "loading";
      h.frames.set(id, { documentId: "new-ui", url: tab.url, documentLifecycle: "active" });
      connected = port("browser-toolbox.tab-full-text-search.v1", {
        id: "test",
        tab: { ...tab },
        frameId: 0,
        documentId: "new-ui",
        url: tab.url,
      });
      h.coordinator.connect(connected);
      connected.onMessage.fire({ id: "r1", action: "init" });
      await navigationGate;
      tab.status = "complete";
      h.events.updated.fire(id, { status: "complete" }, { ...tab });
    }
    return { ...tab };
  };
  try {
    const source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
    const first = h.coordinator.openPage(source, null);
    await waitFor(() => created === 1);
    const selected = [{
      tabId: 1,
      windowId: 1,
      incognito: false,
      url: h.tabs.get(1).url,
      documentId: "doc-1",
    }];
    release();
    await waitFor(() => connected !== null);
    assert.equal(h.tabs.get(1).active, true);
    assert.equal(h.tabs.get(200).active, false);
    const second = h.coordinator.openPage(source, selected);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(connected.messages.length, 0);
    h.events.committed.fire({
      tabId: 200,
      frameId: 0,
      documentId: "new-ui",
      url: h.tabs.get(200).url,
    });
    assert.equal(connected.messages.length, 0);
    releaseNavigation();
    assert.equal((await first).ok, true);
    assert.equal((await second).ok, true);
    assert.equal(created, 1);
    assert.equal(connected.disconnected, false);
    const page = h.coordinator.pages.get(200);
    assert.deepEqual(page.proposedSelected, selected);
    await waitFor(() => connected.messages.some((message) => message.id === "r1" && message.ok));
    h.coordinator.closePage(page, "CANCELLED");
  } finally {
    globalThis.chrome = previousChrome;
  }
});

Deno.test("定位等待时用户切换窗口，迟到结果不激活任何页面", async () => {
  const h = harness(1);
  let focused = true, activations = 0, reply = null;
  h.api.windows.get = async (id) => ({ id, incognito: false, focused, type: "normal" });
  h.api.tabs.update = async (id, changes) => {
    activations++;
    return Object.assign(h.tabs.get(id), changes);
  };
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() =>
    h.scanners.length === 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  scannerResult(h, 0);
  const row = h.page.session.pages[0],
    scanner = h.scanners[0],
    original = scanner.postMessage.bind(scanner);
  scanner.postMessage = (message) => {
    original(message);
    if (message.action === "locate") {
      reply = () => scanner.onMessage.fire({ id: message.id, ok: true, value: { located: true } });
    }
    if (message.action === "clear") {
      queueMicrotask(() => scanner.onMessage.fire({ id: message.id, ok: true, value: {} }));
    }
  };
  const pending = h.coordinator.locate(h.page, {
    sessionId: h.page.session.id,
    generation: h.page.session.generation,
    pageId: row.pageId,
    attemptId: row.attemptId,
    hitId: row.blocks[0].hitIds[0],
  });
  await waitFor(() => reply !== null);
  focused = false;
  reply();
  await assert.rejects(pending, (error) => error.code === "CANCELLED");
  assert.equal(activations, 0);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("入口站点排除只阻止该目标读取，工具总开关关闭阻止入口", async () => {
  const h = harness(2);
  let toolsEnabled = true, bound = null;
  h.coordinator.repository.getEffectiveSettings = (url) => ({
    tools: { enabled: toolsEnabled, tabFullTextSearch: { enabled: true } },
    effectiveModules: {
      enabled: toolsEnabled,
      tabFullTextSearch: toolsEnabled && !url.endsWith("/1"),
    },
  });
  const realOpen = h.coordinator.openPage.bind(h.coordinator);
  h.coordinator.openPage = async (source) => {
    bound = source;
    return { ok: true };
  };
  const source = h.tabs.get(1),
    sender = { id: "test", tab: source, frameId: 0, documentId: "doc-1", url: source.url };
  assert.equal((await h.coordinator.openCommand({ tab: source, sender })).ok, true);
  assert.equal(bound.tabId, 1);
  h.coordinator.openPage = realOpen;
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() =>
    h.scanners.length === 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  assert.deepEqual(h.created.map((item) => item.tabId), [2]);
  assert.equal(h.page.session.pages[0].status, "skipped");
  assert.equal(h.page.session.pages[0].reason, "DISABLED");
  toolsEnabled = false;
  assert.equal((await h.coordinator.openCommand({ tab: source, sender })).code, "TOOLS_DISABLED");
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("弹窗来源仅绑定真实 popup 文档与同窗口活动标签", async () => {
  const h = harness(1), source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
  const popupUrl = "chrome-extension://test/pages/action.html";
  const popup = { id: "test", documentId: "popup-doc", frameId: 0, url: popupUrl };
  const contexts = new Map([["popup-doc", {
    documentId: "popup-doc",
    contextType: "POPUP",
    windowId: 999,
    incognito: false,
    documentUrl: popupUrl,
  }]]);
  h.api.runtime.getContexts = async ({ documentIds }) =>
    documentIds.map((id) => contexts.get(id)).filter(Boolean);
  h.api.tabs.query = async ({ active, windowId }) =>
    [...h.tabs.values()].filter((tab) =>
      (!active || tab.active) && (windowId == null || tab.windowId === windowId)
    );
  let captured;
  h.coordinator.openPage = async (ref, _selected, windowId) => {
    captured = { ref, windowId };
    return { ok: true };
  };
  assert.equal((await h.coordinator.openPopup({ sender: popup, source })).ok, true);
  assert.equal(captured.windowId, 1);
  assert.equal(captured.ref.documentId, "doc-1");
  assert.equal(
    (await h.coordinator.openPopup({ sender: popup, source: { ...source, windowId: 2 } })).code,
    "SOURCE_CHANGED",
  );
  const commandUrl = "chrome-extension://test/pages/command_center.html?popup=1";
  const command = { id: "test", documentId: "command-doc", frameId: 0, url: commandUrl };
  contexts.set("command-doc", {
    documentId: "command-doc",
    contextType: "POPUP",
    windowId: 999,
    incognito: false,
    documentUrl: commandUrl,
  });
  assert.equal((await h.coordinator.bindPopupPanel({ sender: command, source })).ok, true);
  assert.equal(
    await h.coordinator.takePopupPanel({ sender: { ...command, documentId: "other-doc" } }),
    null,
  );
  const grant = await h.coordinator.takePopupPanel({ sender: command });
  assert.equal(grant.kind, "http");
  assert.equal(grant.source.documentId, "doc-1");
  assert.equal(
    (await h.coordinator.openCommand({ tab: null, sender: command, popupSource: grant })).ok,
    true,
  );
  assert.equal(
    (await h.coordinator.openCommand({ tab: null, sender: command, popupSource: grant })).code,
    "PERMISSION_DENIED",
  );
  assert.equal(await h.coordinator.takePopupPanel({ sender: command }), null);
  contexts.get("popup-doc").incognito = true;
  assert.equal(
    (await h.coordinator.openPopup({ sender: popup, source })).code,
    "INCOGNITO_UNAVAILABLE",
  );
  h.coordinator.closePage(h.page, "CANCELLED");
});

// 只在首次等待前接管计时器，保存已取消的句柄以模拟迟到交付，不影响其他用例。
function withIdleTimers(check, idleTimeout) {
  const { coordinator, page, uiPort, events } = harness(1);
  const nativeSet = globalThis.setTimeout, nativeClear = globalThis.clearTimeout;
  let now = 0, ticks = 0;
  if (idleTimeout != null) coordinator.idleTimeout = idleTimeout;
  coordinator.now = () => now;
  coordinator.monotonicNow = () => ticks;
  function at(wall, monotonic = wall) {
    now = wall;
    ticks = monotonic;
  }
  page.port = null;
  page.firstDocumentId = page.documentId;
  coordinator.connect(uiPort);
  assert.equal(page.port, uiPort);
  page.session = { stopped: true, pages: [], query: "示例", preview: {}, locateSeq: 0 };
  try {
    globalThis.setTimeout = (fire, delay) => ({ fire, delay });
    globalThis.clearTimeout = (timer) => {
      if (timer) timer.cancelled = true;
    };
    assert.ok(coordinator.touch(page));
    assert.equal(page.timer.delay, coordinator.idleTimeout);
    return check({ coordinator, page, uiPort, events, at });
  } finally {
    globalThis.setTimeout = nativeSet;
    globalThis.clearTimeout = nativeClear;
  }
}

Deno.test("闲置回调提前时只等原期限的余量，恰到期清空且撤权后不重建资格", () => {
  withIdleTimers(({ coordinator, page, uiPort, events, at }) => {
    const due = page.idleDeadline, first = page.timer;
    at(due - 1);
    first.fire();
    assert.equal(page.alive, true);
    assert.equal(page.idleDeadline, due);
    assert.equal(page.timer.delay, 1);
    assert.equal(page.session.query, "示例");
    assert.equal(uiPort.messages.length, 0);
    assert.equal(coordinator.expiredDocuments.size, 0);
    at(due);
    const last = page.timer;
    last.fire();
    assert.equal(page.alive, false);
    assert.equal(page.session.query, "");
    assert.equal(page.session.preview, null);
    assert.equal(coordinator.pages.size, 0);
    assert.equal(uiPort.disconnected, true);
    assert.equal(uiPort.messages[0].reason, "TIMEOUT");
    assert.equal(uiPort.messages[0].restartAllowed, true);
    assert.deepEqual(coordinator.expiredDocuments.get(99), { documentId: "ui-doc", windowId: 1 });
    events.revoked.fire({ permissions: ["scripting"] });
    last.fire();
    assert.equal(coordinator.expiredDocuments.size, 0);
    assert.equal(uiPort.messages.length, 1);
  });
});

Deno.test("闲置回调在续期后不得误关，断连后不得恢复", () => {
  withIdleTimers(({ coordinator, page, uiPort, at }) => {
    const first = page.timer, due = page.idleDeadline;
    at(due - 1);
    assert.ok(coordinator.touch(page));
    const current = page.timer, renewed = page.idleDeadline;
    assert.equal(first.cancelled, true);
    assert.ok(renewed > due);
    at(due);
    first.fire();
    assert.equal(page.alive, true);
    assert.equal(page.timer, current);
    assert.equal(page.idleDeadline, renewed);
    assert.equal(uiPort.messages.length, 0);
    uiPort.disconnect();
    assert.equal(uiPort.messages[0].reason, "SESSION_ENDED");
    assert.equal(uiPort.messages[0].restartAllowed, false);
    at(renewed);
    current.fire();
    assert.equal(page.alive, false);
    assert.equal(coordinator.pages.size, 0);
    assert.equal(coordinator.expiredDocuments.size, 0);
    assert.equal(uiPort.messages.length, 1);
  });
});

Deno.test("单调时钟先到不提前关，重复早到仅等原墙钟期限的余量", () => {
  withIdleTimers(({ coordinator, page, uiPort, at }) => {
    const due = page.idleDeadline;
    assert.equal(due, 600000);
    for (const remaining of [22, 1]) {
      at(due - remaining, due + 22 - remaining);
      page.timer.fire();
      assert.equal(page.alive, true);
      assert.equal(page.idleDeadline, due);
      assert.equal(page.timer.delay, remaining);
      assert.equal(page.session.query, "示例");
      assert.equal(uiPort.messages.length, 0);
    }
    at(due, due + 22);
    page.timer.fire();
    assert.equal(page.session.query, "");
    assert.equal(page.session.preview, null);
    assert.equal(uiPort.messages[0].reason, "TIMEOUT");
    assert.equal(uiPort.messages[0].restartAllowed, true);
    assert.deepEqual(coordinator.expiredDocuments.get(99), { documentId: "ui-doc", windowId: 1 });
  }, 600000);
});

function assertClockClosed(coordinator, page, uiPort, first) {
  assert.equal(page.alive, false);
  assert.equal(page.timer, first);
  assert.equal(page.session.query, "");
  assert.equal(page.session.preview, null);
  assert.equal(coordinator.pages.size, 0);
  assert.equal(coordinator.expiredDocuments.size, 0);
  assert.equal(uiPort.disconnected, true);
  assert.equal(uiPort.messages[0].reason, "SESSION_ENDED");
  assert.equal(uiPort.messages[0].restartAllowed, false);
  first.fire();
  assert.equal(uiPort.messages.length, 1);
}

for (const rollback of [60000, 3600000]) {
  Deno.test(`墙钟回拨 ${rollback} 毫秒，当前计时器不重挂也不保留身份`, () => {
    withIdleTimers(({ coordinator, page, uiPort, at }) => {
      const first = page.timer;
      at(600000 - rollback, 600000);
      first.fire();
      assertClockClosed(coordinator, page, uiPort, first);
    }, 600000);
  });

  Deno.test(`墙钟回拨 ${rollback} 毫秒，先到的递增活动消息不得续期`, async () => {
    await withIdleTimers(async ({ coordinator, page, uiPort, at }) => {
      const first = page.timer;
      at(600000 - rollback, 600000);
      const reply = coordinator.uiMessage(page, { id: "r1", action: "heartbeat", activitySeq: 1 });
      assert.equal(page.activitySeq, undefined);
      assertClockClosed(coordinator, page, uiPort, first);
      await reply;
    }, 600000);
  });
}

Deno.test("墙钟明确倒走或累计停滞满一秒，不能靠反复重挂留住内容", () => {
  for (const [wall, ticks] of [[599977, 600001], [599978, 600978]]) {
    withIdleTimers(({ coordinator, page, uiPort, at }) => {
      at(599978, 600000);
      page.timer.fire();
      const next = page.timer;
      assert.equal(next.delay, 22);
      at(wall, ticks);
      next.fire();
      assertClockClosed(coordinator, page, uiPort, next);
    }, 600000);
  }
});

Deno.test("回拨一分钟后回调又迟到一分钟，墙钟显示到期仍不给重开资格", () => {
  withIdleTimers(({ coordinator, page, uiPort, at }) => {
    const first = page.timer;
    at(600000, 660000);
    first.fire();
    assertClockClosed(coordinator, page, uiPort, first);
  }, 600000);
});

Deno.test("唤醒后纯心跳不重置最大时差，累计落后整秒即拒绝续期", async () => {
  const { coordinator, page, uiPort } = harness(1);
  let wall = 0, ticks = 0;
  coordinator.now = () => wall;
  coordinator.monotonicNow = () => ticks;
  coordinator.idleTimeout = 600000;
  try {
    assert.ok(coordinator.touch(page));
    const first = page.timer;
    // 先模拟睡眠后墙钟走得更远，再让单调时钟多走 999 毫秒。
    for (const [id, now, elapsed] of [["r1", 120000, 100], ["r2", 180000, 61099]]) {
      wall = now;
      ticks = elapsed;
      await coordinator.uiMessage(page, { id, action: "heartbeat", activitySeq: 0 });
      assert.equal(uiPort.messages.at(-1).ok, true);
      assert.equal(uiPort.messages.at(-1).idleDeadline, 600000);
      assert.equal(page.timer, first);
    }
    wall = 180001;
    ticks = 61101;
    assert.equal(coordinator.touch(page), false);
    assert.equal(page.alive, false);
    assert.equal(uiPort.messages.at(-1).reason, "SESSION_ENDED");
    assert.equal(uiPort.messages.at(-1).restartAllowed, false);
    assert.equal(coordinator.expiredDocuments.size, 0);
  } finally {
    coordinator.closePage(page, "CANCELLED");
  }
});

Deno.test("睡眠期间单调时钟停走，唤醒后先到的活动消息不能续活到期页", async () => {
  await withIdleTimers(async ({ coordinator, page, uiPort, at }) => {
    const first = page.timer;
    at(600000, 100);
    const reply = coordinator.uiMessage(page, { id: "r1", action: "heartbeat", activitySeq: 1 });
    assert.equal(page.activitySeq, undefined);
    assert.equal(page.alive, false);
    assert.equal(page.session.query, "");
    assert.equal(page.session.preview, null);
    assert.equal(uiPort.messages[0].reason, "TIMEOUT");
    assert.equal(uiPort.messages[0].restartAllowed, true);
    assert.deepEqual(coordinator.expiredDocuments.get(99), { documentId: "ui-doc", windowId: 1 });
    first.fire();
    assert.equal(uiPort.messages.length, 1);
    await reply;
  }, 600000);
});

Deno.test("纯心跳不延长空闲期，活动序号可续期且重复请求不重放", async () => {
  const h = harness(1);
  h.coordinator.idleTimeout = 45;
  h.coordinator.touch(h.page);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await h.coordinator.uiMessage(h.page, { id: "r1", action: "heartbeat", activitySeq: 1 });
  const count = h.uiPort.messages.length;
  await h.coordinator.uiMessage(h.page, { id: "r1", action: "heartbeat", activitySeq: 2 });
  assert.equal(h.uiPort.messages.length, count);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.page.alive, true);
  await h.coordinator.uiMessage(h.page, { id: "r2", action: "heartbeat", activitySeq: 1 });
  await waitFor(() => h.page.alive === false);
  assert.ok(
    h.uiPort.messages.some((message) =>
      message.type === "sessionEnded" && message.reason === "TIMEOUT"
    ),
  );
});

Deno.test("第九分钟勾选延长来源和结果页寿命，之后重复心跳仍会空闲过期", async () => {
  const h = harness(1);
  const minute = 60000;
  h.coordinator.idleTimeout = 10 * minute;
  const dom = new JSDOM("<p>示例短语</p>", { url: h.tabs.get(1).url, pretendToBeVisual: true });
  const inject = h.api.scripting.executeScript;
  h.api.scripting.executeScript = async (...args) => {
    const result = await inject(...args);
    const source = h.scanners.at(-1);
    const scanner = globalThis.BrowserToolboxTabFullTextScanner.createSession(
      dom.window.document,
      (message) => source.onMessage.fire(structuredClone(message)),
      () => source.disconnect(),
    );
    source.postMessage = (message) => scanner.handle(structuredClone(message));
    return result;
  };
  // 仅推进两端的十分钟空闲定时器，扫描和端口仍按正常流程完成。
  const nativeSet = globalThis.setTimeout, nativeClear = globalThis.clearTimeout;
  const timers = new Map();
  let now = 0;
  // 让协调器核对期限时使用与下方 advance 相同的测试时间。
  h.coordinator.now = () => now;
  h.coordinator.monotonicNow = () => now;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms !== 10 * minute) return nativeSet(fn, ms, ...args);
    const handle = {};
    timers.set(handle, { due: now + ms, fn });
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (!timers.delete(handle)) nativeClear(handle);
  };
  function advance(time) {
    now = time;
    for (const [handle, { due, fn }] of timers) {
      if (due > now) continue;
      timers.delete(handle);
      fn();
    }
  }
  try {
    await h.coordinator.uiMessage(h.page, {
      id: "r1",
      action: "start",
      scope: "current",
      query: "短语",
      matchCase: false,
    });
    const ui = createSession(h.uiPort.messages.find((m) => m.id === "r1").value, {});
    await waitFor(() =>
      h.uiPort.messages.some((m) => m.type === "pageResult" && m.page.matchCount === 1)
    );
    for (const m of h.uiPort.messages) if (m.type === "pageResult") acceptPage(ui, m);
    advance(9 * minute);
    selectVisible(ui, true);
    assert.equal(ui.selected.size, 1);
    await h.coordinator.uiMessage(h.page, { id: "r2", action: "heartbeat", activitySeq: 1 });
    advance(10 * minute + 1);
    assert.equal(h.scanners[0].disconnected, false);
    assert.equal(h.uiPort.messages.some((m) => m.type === "invalidated"), false);
    assert.equal(h.page.session.pages[0].matchCount, 1);
    advance(18 * minute);
    await h.coordinator.uiMessage(h.page, { id: "r3", action: "heartbeat", activitySeq: 1 });
    assert.deepEqual([...timers.values()].map((timer) => timer.due), [19 * minute, 19 * minute]);
    advance(19 * minute + 1);
    assert.equal(h.page.alive, false);
    assert.equal(h.scanners[0].disconnected, true);
    assert.equal(timers.size, 0);
  } finally {
    h.coordinator.closePage(h.page, "CANCELLED");
    dom.window.close();
    globalThis.setTimeout = nativeSet;
    globalThis.clearTimeout = nativeClear;
  }
});

Deno.test("同址刷新可明确重试，换到其他网页后即使返回原址也须重新选范围", async () => {
  const h = harness(1);
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() =>
    h.scanners.length === 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  scannerResult(h, 0);
  const row = h.page.session.pages[0],
    request = {
      sessionId: h.page.session.id,
      generation: h.page.session.generation,
      pageId: row.pageId,
    };
  const url = h.tabs.get(1).url;
  h.frames.set(1, { documentId: "doc-reloaded", url, documentLifecycle: "active" });
  h.events.committed.fire({ tabId: 1, frameId: 0, documentId: "doc-reloaded", url });
  assert.equal(row.status, "failed");
  const retry = await h.coordinator.retry(h.page, request);
  assert.equal(retry.value.attemptId, 2);
  retry.after();
  await waitFor(() =>
    h.scanners.length === 2 && h.scanners[1].messages.some((m) => m.action === "start")
  );
  scannerResult(h, 1);
  h.events.updated.fire(1, { url: "https://example.test/other" });
  assert.equal(row.irrecoverable, true);
  await assert.rejects(
    h.coordinator.retry(h.page, request),
    (error) => error.code === "SOURCE_CHANGED",
  );
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("撤销一个站点权限同步清理该站，其他站点预览和端口保留", async () => {
  const h = harness(2);
  h.tabs.get(2).url = "https://other.test/2";
  h.frames.get(2).url = "https://other.test/2";
  const response = await h.coordinator.start(h.page, {
    scope: "current",
    query: "test",
    matchCase: false,
  });
  response.after();
  await waitFor(() =>
    h.scanners.length === 2 &&
    h.scanners.every((item) => item.messages.some((m) => m.action === "start"))
  );
  scannerResult(h, 0);
  scannerResult(h, 1);
  const [first, second] = h.page.session.pages;
  const preview = { id: "preview", blockIds: [second.blocks[0].blockId] };
  h.page.session.preview = preview;
  let cancelled = 0;
  h.coordinator.draft = { cancelSource: () => cancelled++ };
  h.events.revoked.fire({ origins: ["https://example.test/*"] });
  assert.equal(first.status, "failed");
  assert.equal(first.reason, "PERMISSION_DENIED");
  assert.equal(second.status, "complete");
  assert.equal(h.page.session.preview, preview);
  assert.equal(cancelled, 0);
  assert.equal(h.scanners[1].disconnected, false);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("候选枚举挂起时整轮超时仍会释放启动任务", async () => {
  const h = harness(1, { searchTimeout: 30 });
  h.api.tabs.query = () => new Promise(() => {});
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const pending = h.coordinator.start(h.page, {
      scope: "current",
      query: "test",
      matchCase: false,
    });
    const discarded = h.page.session;
    await assert.rejects(pending, (error) => error.code === "TIMEOUT");
    assert.equal(h.created.length, 0);
    assert.equal(h.page.session, null);
    assert.equal(discarded.dead, true);
    assert.equal(discarded.query, "");
  } finally {
    clearTimeout(keepAlive);
    h.coordinator.closePage(h.page, "CANCELLED");
  }
});

Deno.test("全部窗口不泄露无痕元数据，两个同址标签分别保留", async () => {
  const h = harness(2);
  const shared = "https://example.test/shared";
  h.tabs.get(1).url = shared;
  h.frames.get(1).url = shared;
  h.tabs.get(2).url = shared;
  h.tabs.get(2).windowId = 2;
  h.frames.get(2).url = shared;
  h.tabs.set(3, {
    id: 3,
    windowId: 3,
    index: 0,
    incognito: true,
    status: "complete",
    url: "https://private.test/private-synthetic",
    title: "private-synthetic",
  });
  const response = await h.coordinator.start(h.page, {
    scope: "all",
    query: "test",
    matchCase: false,
  });
  assert.equal(response.value.pages.length, 2);
  assert.deepEqual(h.page.session.pages.map((row) => row.tabId), [1, 2]);
  assert.equal(h.coordinator.counts(h.page.session).total, 2);
  assert.ok(!JSON.stringify(response.value).includes("private-synthetic"));
  assert.equal(
    (await h.coordinator.openCommand({ tab: h.tabs.get(3), sender: {} })).code,
    "INCOGNITO_UNAVAILABLE",
  );
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("popup 缺 sender 文档号时仅允许唯一匹配的原生普通上下文", async () => {
  const h = harness(1), source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
  const url = "chrome-extension://test/pages/action.html", sender = { id: "test", url };
  const context = {
    documentId: "native-popup",
    contextType: "POPUP",
    incognito: false,
    documentUrl: url,
    windowId: 999,
  };
  let contexts = [context];
  h.api.runtime.getContexts = async () => contexts;
  h.api.tabs.query = async ({ active, windowId }) =>
    [...h.tabs.values()].filter((tab) =>
      (!active || tab.active) && (windowId == null || tab.windowId === windowId)
    );
  h.coordinator.openPage = async () => ({ ok: true });
  assert.equal((await h.coordinator.openPopup({ sender, source })).ok, true);
  contexts = [];
  assert.equal((await h.coordinator.openPopup({ sender, source })).code, "INCOGNITO_UNAVAILABLE");
  contexts = [context, { ...context, documentId: "another-popup" }];
  assert.equal((await h.coordinator.openPopup({ sender, source })).code, "INCOGNITO_UNAVAILABLE");
  contexts = [{ ...context, documentUrl: "chrome-extension://test/pages/options.html" }];
  assert.equal((await h.coordinator.openPopup({ sender, source })).code, "INCOGNITO_UNAVAILABLE");
  contexts = [{ ...context, incognito: true }];
  assert.equal((await h.coordinator.openPopup({ sender, source })).code, "INCOGNITO_UNAVAILABLE");
  contexts = [context];
  assert.equal(
    (await h.coordinator.openPopup({ sender: { ...sender, documentId: "wrong" }, source })).code,
    "INCOGNITO_UNAVAILABLE",
  );
  assert.equal(
    (await h.coordinator.openPopup({ sender: { ...sender, documentId: "" }, source })).code,
    "INCOGNITO_UNAVAILABLE",
  );
  assert.equal(
    (await h.coordinator.openPopup({ sender: { ...sender, documentId: {} }, source })).code,
    "INCOGNITO_UNAVAILABLE",
  );
  assert.equal(
    (await h.coordinator.openPopup({ sender: { ...sender, frameId: 2 }, source })).code,
    "PERMISSION_DENIED",
  );
  assert.equal(
    (await h.coordinator.openPopup({ sender: { ...sender, tab: { id: 99 } }, source })).code,
    "PERMISSION_DENIED",
  );
  h.tabs.get(1).active = false;
  assert.equal((await h.coordinator.openPopup({ sender, source })).code, "SOURCE_CHANGED");
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("结果页端口早到时等待首个原生文档，后续同址文档不能冒领", () => {
  const h = harness(1), url = "chrome-extension://test/pages/tab_full_text_search.html";
  const page = {
    alive: true,
    tabId: 101,
    windowId: 1,
    sourceWindowId: 1,
    port: null,
    documentId: null,
    session: null,
    seen: new Set(),
    generation: 0,
  };
  h.coordinator.pages.set(101, page);
  const replacement = port("browser-toolbox.tab-full-text-search.v1", {
    id: "test",
    frameId: 0,
    documentId: "replacement",
    url,
    tab: { id: 101, windowId: 1, incognito: false },
  });
  h.coordinator.connect(replacement);
  replacement.onMessage.fire({ id: "r1", action: "init" });
  assert.equal(replacement.messages.length, 0);
  h.events.committed.fire({ tabId: 101, frameId: 0, documentId: "first-document", url });
  assert.equal(replacement.disconnected, true);
  assert.equal(h.coordinator.pages.has(101), false);
  assert.equal(replacement.messages.length, 0);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("身份核验挂起时启动可取消，旧取消不能中止后续查询", async () => {
  const h = harness(1), verify = h.coordinator.verifyUi.bind(h.coordinator);
  h.coordinator.verifyUi = () => new Promise(() => {});
  const first = h.coordinator.uiMessage(h.page, {
    id: "r1",
    action: "start",
    scope: "current",
    query: "one",
    matchCase: false,
  });
  await waitFor(() => h.page.pendingStart?.id === "r1");
  await h.coordinator.uiMessage(h.page, { id: "r2", action: "cancelStart", requestId: "r1" });
  await first;
  assert.ok(h.uiPort.messages.some((item) => item.id === "r2" && item.ok));
  assert.ok(h.uiPort.messages.some((item) => item.id === "r1" && item.code === "CANCELLED"));
  assert.equal(h.created.length, 0);
  h.coordinator.verifyUi = verify;
  await h.coordinator.uiMessage(h.page, {
    id: "r3",
    action: "start",
    scope: "current",
    query: "two",
    matchCase: false,
  });
  assert.ok(h.uiPort.messages.some((item) => item.id === "r3" && item.ok));
  await h.coordinator.uiMessage(h.page, { id: "r4", action: "cancelStart", requestId: "r1" });
  assert.equal(h.uiPort.messages.find((item) => item.id === "r4").code, "NOT_FOUND");
  assert.equal(h.page.session.stopped, false);
  assert.equal(h.page.session.query, "two");
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("候选枚举挂起时取消启动会退出且不注入", async () => {
  const h = harness(1);
  h.api.tabs.query = () => new Promise(() => {});
  const first = h.coordinator.uiMessage(h.page, {
    id: "r1",
    action: "start",
    scope: "current",
    query: "one",
    matchCase: false,
  });
  await waitFor(() => h.page.pendingStart?.session != null);
  const discarded = h.page.session;
  await h.coordinator.uiMessage(h.page, { id: "r2", action: "cancelStart", requestId: "r1" });
  await first;
  assert.ok(h.uiPort.messages.some((item) => item.id === "r2" && item.ok));
  assert.ok(h.uiPort.messages.some((item) => item.id === "r1" && item.code === "CANCELLED"));
  assert.equal(h.created.length, 0);
  assert.equal(h.page.session, null);
  assert.equal(discarded.dead, true);
  assert.equal(discarded.query, "");
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("替换启动在身份核验挂起时取消，旧查询立即清理且新查询不受旧取消影响", async () => {
  const h = harness(2);
  const oldResponse = await h.coordinator.start(h.page, {
    scope: "current",
    query: "old",
    matchCase: false,
  });
  oldResponse.after();
  await waitFor(() =>
    h.scanners.length === 2 &&
    h.scanners.every((item) => item.messages.some((m) => m.action === "start"))
  );
  const old = h.page.session, verify = h.coordinator.verifyUi.bind(h.coordinator);
  h.coordinator.verifyUi = () => new Promise(() => {});
  const replacement = h.coordinator.uiMessage(h.page, {
    id: "r1",
    action: "start",
    scope: "current",
    query: "new",
    matchCase: false,
  });
  await waitFor(() => h.page.pendingStart?.id === "r1");
  assert.equal(old.dead, true);
  assert.equal(old.query, "");
  assert.ok(h.scanners.every((item) => item.disconnected));
  await h.coordinator.uiMessage(h.page, { id: "r2", action: "cancelStart", requestId: "r1" });
  await replacement;
  assert.equal(h.page.session, null);
  assert.ok(h.uiPort.messages.some((item) => item.id === "r1" && item.code === "CANCELLED"));
  h.coordinator.verifyUi = verify;
  await h.coordinator.uiMessage(h.page, {
    id: "r3",
    action: "start",
    scope: "current",
    query: "later",
    matchCase: false,
  });
  await h.coordinator.uiMessage(h.page, { id: "r4", action: "cancelStart", requestId: "r1" });
  assert.equal(h.uiPort.messages.find((item) => item.id === "r4").code, "NOT_FOUND");
  assert.equal(h.page.session.query, "later");
  assert.equal(h.page.session.stopped, false);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("空范围与枚举失败不遗留查询或在途任务", async () => {
  const h = harness(1);
  h.api.tabs.query = async () => [];
  const empty = await h.coordinator.start(h.page, {
    scope: "current",
    query: "empty",
    matchCase: false,
  });
  assert.equal(empty.value.pages.length, 0);
  assert.equal(h.page.session.query, "");
  empty.after();
  assert.equal(h.page.session.timer, null);
  h.api.tabs.query = async () => {
    throw new Error("synthetic failure");
  };
  await assert.rejects(
    h.coordinator.start(h.page, { scope: "current", query: "failed", matchCase: false }),
    (error) => error.code === "FAILED",
  );
  assert.equal(h.page.session, null);
  assert.equal(h.created.length, 0);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("复用前来源失焦时不激活、不关闭已有结果，也不覆盖已保存选择", async () => {
  const h = harness(1), source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
  const oldSession = { id: "kept", dead: false, pages: [], query: "retained" };
  h.page.session = oldSession;
  h.page.proposedSelected = [{ tabId: 8 }];
  let updates = 0;
  h.api.tabs.update = async () => {
    updates++;
  };
  h.tabs.get(1).active = false;
  const result = await h.coordinator.openPage(source, [{ tabId: 1 }]);
  assert.equal(result.code, "SOURCE_CHANGED");
  assert.equal(updates, 0);
  assert.equal(h.page.alive, true);
  assert.equal(h.page.session, oldSession);
  assert.deepEqual(h.page.proposedSelected, [{ tabId: 8 }]);
  h.page.session = null;
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("创建期间来源失焦只回收未被用户接管的空白标签", async () => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: {} };
  await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
  try {
    for (const taken of [false, true]) {
      const h = harness(1), source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
      h.coordinator.pages.clear();
      const removed = [], updated = [];
      h.api.tabs.create = async () => {
        const tab = {
          id: 200,
          windowId: 1,
          index: 4,
          incognito: false,
          active: taken,
          url: "about:blank",
          status: "complete",
        };
        h.tabs.set(tab.id, tab);
        h.tabs.get(1).active = false;
        return { ...tab };
      };
      h.api.tabs.update = async (...args) => {
        updated.push(args);
      };
      h.api.tabs.remove = async (id) => {
        removed.push(id);
        h.tabs.delete(id);
      };
      const result = await h.coordinator.openPage(source, null);
      assert.equal(result.code, "SOURCE_CHANGED");
      assert.equal(updated.length, 0);
      assert.deepEqual(removed, taken ? [] : [200]);
    }
  } finally {
    globalThis.chrome = previousChrome;
  }
});

Deno.test("勾选列表枚举期间失焦，保留既有搜索页和已选范围", async () => {
  const h = harness(2), listUrl = "chrome-extension://test/pages/tab_list.html";
  const list = h.tabs.get(99);
  list.url = listUrl;
  list.active = true;
  h.frames.set(99, { documentId: "list-doc", url: listUrl, documentLifecycle: "active" });
  h.coordinator.pages.clear();
  const resultUrl = "chrome-extension://test/pages/tab_full_text_search.html";
  h.tabs.set(100, {
    id: 100,
    windowId: 1,
    index: 4,
    url: resultUrl,
    incognito: false,
    active: false,
  });
  h.frames.set(100, { documentId: "result-doc", url: resultUrl, documentLifecycle: "active" });
  const old = {
    alive: true,
    tabId: 100,
    windowId: 1,
    sourceWindowId: 1,
    documentId: "result-doc",
    port: port("ui"),
    session: null,
    proposedSelected: [{ tabId: 8 }],
  };
  h.coordinator.pages.set(100, old);
  const items = [1, 2].map((id) => ({
    tabId: id,
    windowId: 1,
    url: h.tabs.get(id).url,
    incognito: false,
    documentId: h.frames.get(id).documentId,
  }));
  const get = h.api.tabs.get;
  h.api.tabs.get = async (id) => {
    const value = await get(id);
    if (id === 2) list.active = false;
    return value;
  };
  let updates = 0;
  h.api.tabs.update = async () => {
    updates++;
  };
  const sender = { id: "test", frameId: 0, documentId: "list-doc", url: listUrl, tab: { ...list } };
  const result = await h.coordinator.openSelected({ sender, items });
  assert.equal(result.code, "SOURCE_CHANGED");
  assert.equal(updates, 0);
  assert.equal(h.coordinator.pages.get(100), old);
  assert.deepEqual(old.proposedSelected, [{ tabId: 8 }]);
  h.coordinator.closePage(old, "CANCELLED");
});

Deno.test("已确认替换但新范围失效时仍释放旧代次", async () => {
  const h = harness(1);
  const oldResponse = await h.coordinator.start(h.page, {
    scope: "current",
    query: "old",
    matchCase: false,
  });
  oldResponse.after();
  await waitFor(() =>
    h.scanners.length === 1 && h.scanners[0].messages.some((m) => m.action === "start")
  );
  const old = h.page.session;
  await h.coordinator.uiMessage(h.page, {
    id: "r1",
    action: "start",
    scope: "selected",
    query: "new",
    matchCase: false,
  });
  assert.equal(h.uiPort.messages.find((item) => item.id === "r1").code, "NO_SOURCE");
  assert.equal(old.dead, true);
  assert.equal(old.query, "");
  assert.equal(h.page.session, null);
  assert.equal(h.scanners[0].disconnected, true);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("后到范围等待期间用户切向第三页，不能交给结果页或抢回焦点", async () => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: {} };
  await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
  try {
    const h = harness(1);
    h.coordinator.pages.clear();
    h.tabs.get(99).active = false;
    h.tabs.set(3, {
      id: 3,
      windowId: 1,
      index: 2,
      url: "https://example.test/third",
      incognito: false,
      active: false,
      status: "complete",
    });
    const source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
    h.api.tabs.query = async ({ active, windowId }) =>
      [...h.tabs.values()].filter((tab) =>
        (!active || tab.active) && (windowId == null || tab.windowId === windowId)
      );
    let release;
    const gate = new Promise((resolve) => release = resolve);
    h.api.tabs.create = async () => {
      const tab = {
        id: 200,
        windowId: 1,
        index: 4,
        incognito: false,
        active: false,
        url: "about:blank",
        status: "complete",
      };
      h.tabs.set(200, tab);
      return { ...tab };
    };
    h.api.tabs.update = async (id, changes) => {
      const tab = h.tabs.get(id);
      if (changes.url) {
        Object.assign(tab, changes, { status: "loading" });
        h.frames.set(id, { documentId: "new-ui", url: tab.url, documentLifecycle: "active" });
        h.events.committed.fire({ tabId: id, frameId: 0, documentId: "new-ui", url: tab.url });
        const ui = port("browser-toolbox.tab-full-text-search.v1", {
          id: "test",
          tab: { ...tab },
          frameId: 0,
          documentId: "new-ui",
          url: tab.url,
        });
        h.coordinator.connect(ui);
        ui.onMessage.fire({ id: "r1", action: "init" });
        tab.status = "complete";
        h.events.updated.fire(id, { status: "complete" }, { ...tab });
        return { ...tab };
      }
      if (changes.active) {
        for (const item of h.tabs.values()) {
          if (item.windowId === tab.windowId) item.active = false;
        }
      }
      Object.assign(tab, changes);
      if (changes.active) await gate;
      return { ...tab };
    };
    const first = h.coordinator.openPage(source, null);
    await waitFor(() => h.tabs.get(200)?.active === true);
    assert.equal(h.tabs.get(1).active, false);
    const second = h.coordinator.openPage(source, [{ tabId: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    h.tabs.get(200).active = false;
    h.tabs.get(3).active = true;
    h.events.activated.fire({ tabId: 3, windowId: 1 });
    release();
    assert.equal((await first).code, "SOURCE_CHANGED");
    assert.equal((await second).code, "SOURCE_CHANGED");
    assert.equal(h.tabs.get(3).active, true);
    assert.equal(h.coordinator.pages.has(200), false);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

Deno.test("无端口的旧结果页已导航时不能按旧身份复用", async () => {
  const h = harness(1), source = h.coordinator.ref({ tab: h.tabs.get(1), documentId: "doc-1" });
  h.page.port = null;
  h.tabs.get(99).url = "https://example.test/user-page";
  let updates = 0;
  h.api.tabs.update = async () => {
    updates++;
  };
  const result = await h.coordinator.openPage(source, null);
  assert.equal(result.ok, false);
  assert.equal(h.page.alive, false);
  assert.equal(updates, 0);
  assert.equal(h.tabs.get(99).url, "https://example.test/user-page");
});

Deno.test("扩展设置页可作为原生弹窗入口且不带 URL", async () => {
  const h = harness(1), ownUrl = "chrome-extension://test/pages/mouse_options.html?section=tools";
  const tab = h.tabs.get(1);
  tab.url = ownUrl;
  h.frames.set(1, null);
  const popupUrl = "chrome-extension://test/pages/action.html";
  const popup = { id: "test", documentId: "popup-own", frameId: 0, url: popupUrl };
  const contexts = new Map([
    ["popup-own", {
      documentId: "popup-own",
      contextType: "POPUP",
      incognito: false,
      documentUrl: popupUrl,
      windowId: 999,
    }],
    ["own-doc", {
      documentId: "own-doc",
      contextType: "TAB",
      tabId: 1,
      frameId: 0,
      windowId: 1,
      incognito: false,
      documentUrl: ownUrl,
    }],
  ]);
  h.api.runtime.getContexts = async ({ documentIds }) =>
    documentIds.map((id) => contexts.get(id)).filter(Boolean);
  h.api.tabs.query = async ({ active, windowId }) =>
    [...h.tabs.values()].filter((item) =>
      (!active || item.active) && (windowId == null || item.windowId === windowId)
    );
  const source = { tabId: 1, windowId: 1, documentId: "own-doc", incognito: false };
  let captured;
  h.coordinator.openPage = async (ref) => {
    captured = ref;
    return { ok: true };
  };
  assert.equal((await h.coordinator.openPopup({ sender: popup, source })).ok, true);
  assert.equal(captured.windowId, 1);
  assert.equal(captured.entry.documentId, "own-doc");
  assert.equal(captured.entry.url, ownUrl);
  assert.equal(Object.hasOwn(source, "url"), false);
  delete popup.documentId;
  delete popup.frameId;
  h.api.runtime.getContexts = async ({ documentIds, contextTypes }) =>
    documentIds
      ? documentIds.map((id) => contexts.get(id)).filter(Boolean)
      : [...contexts.values()].filter((context) => contextTypes.includes(context.contextType));
  assert.equal((await h.coordinator.openPopup({ sender: popup, source })).ok, true);
  h.coordinator.closePage(h.page, "CANCELLED");
});

function ownPopupHarness(
  { tabId = 1, url = "chrome-extension://test/pages/mouse_options.html#toolsOverview" } = {},
) {
  const h = harness(1), tab = h.tabs.get(tabId);
  for (const item of h.tabs.values()) item.active = item.id === tabId;
  tab.url = url;
  const docId = tabId === 99 ? "ui-doc" : "own-doc";
  h.frames.set(tabId, null);
  const popupUrl = "chrome-extension://test/pages/action.html";
  const sender = { id: "test", documentId: "popup-own", frameId: 0, url: popupUrl };
  const native = {
    documentId: docId,
    contextType: "TAB",
    tabId,
    windowId: 1,
    frameId: 0,
    incognito: false,
    documentUrl: url,
  };
  const contexts = new Map([[docId, native], ["popup-own", {
    documentId: "popup-own",
    contextType: "POPUP",
    windowId: 999,
    incognito: false,
    documentUrl: popupUrl,
  }]]);
  const state = { focused: true };
  h.api.runtime.getContexts = async ({ documentIds, contextTypes }) =>
    documentIds
      ? documentIds.map((id) => contexts.get(id)).filter(Boolean)
      : [...contexts.values()].filter((context) => contextTypes.includes(context.contextType));
  h.api.tabs.query = async ({ active, windowId }) =>
    [...h.tabs.values()].filter((item) =>
      (!active || item.active) && (windowId == null || item.windowId === windowId)
    );
  h.api.windows.get = async (id) => ({
    id,
    incognito: false,
    focused: state.focused,
    type: "normal",
  });
  return {
    ...h,
    source: { tabId, windowId: 1, documentId: docId, incognito: false },
    sender,
    tab,
    native,
    contexts,
    state,
  };
}

async function attachOwnPopupPort(h) {
  const popup = port("browser-toolbox.tab-full-text-search.popup-focus.v1", h.sender);
  h.coordinator.connect(popup);
  await waitFor(() => popup.messages.some((message) => message.type === "ready"));
  return popup;
}

Deno.test("扩展来源必须为本扩展普通顶层 TAB 且浏览器文档信息完全一致", async () => {
  const h = ownPopupHarness();
  h.coordinator.openPage = async () => ({ ok: true });
  assert.equal((await h.coordinator.openPopup({ sender: h.sender, source: h.source })).ok, true);
  const cases = [
    ["错误 TAB 窗口", () => h.native.windowId = 2, () => h.native.windowId = 1],
    [
      "错误文档代次",
      () => h.native.documentId = "replacement-doc",
      () => h.native.documentId = "own-doc",
    ],
    ["错误 frame", () => h.native.frameId = 1, () => h.native.frameId = 0],
    ["错误类型", () => h.native.contextType = "POPUP", () => h.native.contextType = "TAB"],
    ["错误 URL", () => h.native.documentUrl += "-changed", () => h.native.documentUrl = h.tab.url],
    [
      "缓存文档",
      () => h.native.documentLifecycle = "cached",
      () => delete h.native.documentLifecycle,
    ],
    ["无痕上下文", () => h.native.incognito = true, () => h.native.incognito = false],
    ["无痕标签", () => h.tab.incognito = true, () => h.tab.incognito = false],
    ["加载中", () => h.tab.status = "loading", () => h.tab.status = "complete"],
    ["待导航", () => h.tab.pendingUrl = "https://else.test/", () => delete h.tab.pendingUrl],
    ["标签失焦", () => h.tab.active = false, () => h.tab.active = true],
    ["窗口失焦", () => h.state.focused = false, () => h.state.focused = true],
    [
      "原生 frame 不同",
      () => h.frames.set(1, { documentId: "other", url: h.tab.url, documentLifecycle: "active" }),
      () => h.frames.set(1, null),
    ],
    [
      "原生 frame 编号不同",
      () =>
        h.frames.set(1, {
          documentId: "own-doc",
          frameId: 2,
          url: h.tab.url,
          documentLifecycle: "active",
        }),
      () => h.frames.set(1, null),
    ],
    [
      "原生 frame 网址不同",
      () =>
        h.frames.set(1, {
          documentId: "own-doc",
          frameId: 0,
          url: "chrome-extension://test/other.html",
          documentLifecycle: "active",
        }),
      () => h.frames.set(1, null),
    ],
    [
      "原生 frame 未激活",
      () => h.frames.set(1, { documentId: "own-doc", url: h.tab.url, documentLifecycle: "cached" }),
      () => h.frames.set(1, null),
    ],
  ];
  for (const [name, change, restore] of cases) {
    change();
    assert.notEqual(
      (await h.coordinator.openPopup({ sender: h.sender, source: h.source })).ok,
      true,
      name,
    );
    restore();
  }
  for (
    const wrongUrl of [
      "https://example.test/fake",
      "chrome-extension://other/pages/settings.html",
      "chrome-extension://test.evil/pages/settings.html",
      "chrome://settings/",
    ]
  ) {
    const original = h.tab.url;
    h.tab.url = wrongUrl;
    h.native.documentUrl = wrongUrl;
    assert.notEqual(
      (await h.coordinator.openPopup({ sender: h.sender, source: h.source })).ok,
      true,
      wrongUrl,
    );
    h.tab.url = original;
    h.native.documentUrl = original;
  }
  assert.equal(
    (await h.coordinator.openPopup({ sender: h.sender, source: { ...h.source, url: h.tab.url } }))
      .ok,
    false,
  );
  assert.equal(
    (await h.coordinator.openPopup({ sender: h.sender, source: { ...h.source, url: undefined } }))
      .ok,
    false,
  );
  assert.equal(
    (await h.coordinator.openPopup({ sender: h.sender, source: { ...h.source, arbitrary: "x" } }))
      .ok,
    false,
  );
  const native = h.contexts.get("own-doc");
  h.contexts.delete("own-doc");
  assert.equal(
    (await h.coordinator.openPopup({ sender: h.sender, source: h.source })).code,
    "DOCUMENT_ID_UNAVAILABLE",
  );
  h.contexts.set("own-doc", native);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("弹窗命令中心只接收本人领取的一次性四字段授权，不能伪造或重放", async () => {
  const h = ownPopupHarness();
  const commandUrl = "chrome-extension://test/pages/command_center.html?popup=1";
  const command = { id: "test", url: commandUrl };
  h.contexts.delete("popup-own");
  h.contexts.set("command-doc", {
    documentId: "command-doc",
    contextType: "POPUP",
    windowId: 999,
    incognito: false,
    documentUrl: commandUrl,
  });
  let captured;
  h.coordinator.openPage = async (source) => {
    captured = source;
    return { ok: true };
  };
  assert.equal(
    (await h.coordinator.bindPopupPanel({ sender: command, source: h.source })).ok,
    true,
  );
  const grant = await h.coordinator.takePopupPanel({ sender: command });
  assert.equal(grant.kind, "extension");
  assert.deepEqual(Object.keys(grant.source).sort(), [
    "documentId",
    "incognito",
    "tabId",
    "windowId",
  ]);
  assert.equal(
    (await h.coordinator.openCommand({ tab: null, sender: command, popupSource: { ...grant } }))
      .code,
    "PERMISSION_DENIED",
  );
  assert.equal(
    (await h.coordinator.openCommand({ tab: null, sender: command, popupSource: grant })).ok,
    true,
  );
  assert.equal(captured.entry.url, h.tab.url);
  assert.equal(
    (await h.coordinator.openCommand({ tab: null, sender: command, popupSource: grant })).code,
    "PERMISSION_DENIED",
  );
  assert.notEqual(
    (await h.coordinator.openCommand({
      tab: { id: 1, windowId: 1, incognito: false, documentId: h.source.documentId },
      sender: { ...command, tab: h.tab },
    })).ok,
    true,
  );
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("扩展设置、标签列表和结果页均仅用原生四字段绑定", async () => {
  for (
    const path of [
      "pages/mouse_options.html#toolsOverview",
      "pages/tab_list.html",
      "pages/tab_full_text_search.html",
    ]
  ) {
    const h = ownPopupHarness({ url: `chrome-extension://test/${path}` });
    let captured;
    h.coordinator.openPage = async (source, selected) => {
      captured = { source, selected };
      return { ok: true };
    };
    assert.equal(
      (await h.coordinator.openPopup({ sender: h.sender, source: h.source })).ok,
      true,
      path,
    );
    assert.equal(captured.source.entry.url, h.tab.url);
    assert.equal(captured.source.entry.popupExtension, true);
    assert.equal(captured.selected, null);
    assert.equal(h.created.length, 0);
    h.coordinator.closePage(h.page, "CANCELLED");
  }
});

Deno.test("从当前已授权结果页重新打开只复用本人并完整保留状态", async () => {
  const h = ownPopupHarness({
    tabId: 99,
    url: "chrome-extension://test/pages/tab_full_text_search.html",
  });
  const popup = await attachOwnPopupPort(h);
  h.page.sourceWindowId = null;
  h.page.selected = [{ tabId: 1 }];
  h.page.proposedSelected = [{ tabId: 2 }];
  const response = await h.coordinator.start(h.page, {
    scope: "all",
    query: "synthetic retained",
    matchCase: false,
  });
  const retained = h.page.session;
  const other = {
    alive: true,
    tabId: 100,
    windowId: 1,
    sourceWindowId: 1,
    documentId: "other-doc",
    port: port("ui"),
    session: { sentinel: true },
  };
  h.coordinator.pages.delete(99);
  h.coordinator.pages.set(100, other);
  h.coordinator.pages.set(99, h.page);
  const activated = [];
  h.api.tabs.update = async (id, changes) => {
    activated.push(id);
    return Object.assign(h.tabs.get(id), changes);
  };
  assert.equal((await h.coordinator.openPopup({ sender: h.sender, source: h.source })).ok, true);
  assert.deepEqual(activated, [99]);
  assert.equal(h.page.session, retained);
  assert.equal(retained.query, "synthetic retained");
  assert.equal(retained.scope, "all");
  assert.equal(h.page.sourceWindowId, null);
  assert.deepEqual(h.page.selected, [{ tabId: 1 }]);
  assert.deepEqual(h.page.proposedSelected, [{ tabId: 2 }]);
  assert.equal(other.alive, true);
  assert.equal(other.session.sentinel, true);
  assert.equal(h.created.length, 0);
  assert.equal(response.value.pages.length, 1);
  h.coordinator.pages.delete(100);
  h.coordinator.closePage(h.page, "CANCELLED");
  popup.disconnect();
});

Deno.test("当前结果页无绑定或不可复用时新建，不得激活同窗其他结果", async () => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: {} };
  await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
  try {
    for (const mode of ["unbound", "no-port"]) {
      const h = ownPopupHarness({
        tabId: 99,
        url: "chrome-extension://test/pages/tab_full_text_search.html",
      });
      const popup = await attachOwnPopupPort(h);
      if (mode === "unbound") h.coordinator.pages.delete(99);
      else h.page.port = null;
      const other = {
        alive: true,
        tabId: 100,
        windowId: 1,
        sourceWindowId: 1,
        documentId: "other-doc",
        port: port("ui"),
        session: { sentinel: true, pages: [] },
      };
      h.coordinator.pages.set(100, other);
      const activated = [];
      h.api.tabs.create = async (options) => {
        const tab = {
          id: 200,
          windowId: options.windowId,
          index: 5,
          url: "about:blank",
          incognito: false,
          active: false,
          status: "complete",
        };
        h.tabs.set(200, tab);
        return { ...tab };
      };
      h.api.tabs.update = async (id, changes) => {
        const tab = h.tabs.get(id);
        if (changes.url) {
          Object.assign(tab, changes, { status: "loading" });
          h.frames.set(id, { documentId: "new-ui", url: tab.url, documentLifecycle: "active" });
          h.events.committed.fire({ tabId: id, frameId: 0, documentId: "new-ui", url: tab.url });
          const ui = port("browser-toolbox.tab-full-text-search.v1", {
            id: "test",
            tab: { ...tab },
            frameId: 0,
            documentId: "new-ui",
            url: tab.url,
          });
          h.coordinator.connect(ui);
          ui.onMessage.fire({ id: "r1", action: "init" });
          tab.status = "complete";
          h.events.updated.fire(id, { status: "complete" }, { ...tab });
          return { ...tab };
        }
        if (changes.active) {
          activated.push(id);
          for (const item of h.tabs.values()) {
            if (item.windowId === tab.windowId) item.active = false;
          }
        }
        return Object.assign(tab, changes);
      };
      const result = await h.coordinator.openPopup({ sender: h.sender, source: h.source });
      assert.equal(result.ok, true, `${mode}: ${result.code}`);
      assert.equal(result.reused, false, mode);
      assert.deepEqual(activated, [200], mode);
      assert.equal(other.alive, true, mode);
      assert.equal(other.session.sentinel, true, mode);
      assert.equal(h.coordinator.pages.get(200).sourceWindowId, 1);
      h.coordinator.pages.delete(100);
      if (mode === "no-port") h.coordinator.pages.delete(99);
      h.coordinator.closePage(h.coordinator.pages.get(200), "CANCELLED");
      popup.disconnect();
    }
  } finally {
    globalThis.chrome = previousChrome;
  }
});

Deno.test("扩展入口再次校验期间改址、换文档或失焦均保留已有结果", async () => {
  for (const change of ["url", "document", "focus"]) {
    const h = ownPopupHarness();
    const popup = await attachOwnPopupPort(h);
    const prior = { sentinel: true };
    h.page.session = prior;
    h.page.proposedSelected = [{ tabId: 7 }];
    let reads = 0, updates = 0;
    const get = h.api.tabs.get;
    h.api.tabs.get = async (id) => {
      if (id === h.source.tabId && ++reads === 2) {
        if (change === "url") {
          h.tab.url = "chrome-extension://test/pages/tab_list.html";
          h.native.documentUrl = h.tab.url;
        }
        if (change === "document") h.contexts.delete("own-doc");
        if (change === "focus") h.tab.active = false;
      }
      return get(id);
    };
    h.api.tabs.update = async () => {
      updates++;
    };
    const result = await h.coordinator.openPopup({ sender: h.sender, source: h.source });
    assert.notEqual(result.ok, true, change);
    assert.equal(updates, 0, change);
    assert.equal(h.page.alive, true, change);
    assert.equal(h.page.session, prior, change);
    assert.deepEqual(h.page.proposedSelected, [{ tabId: 7 }], change);
    h.page.session = null;
    h.coordinator.closePage(h.page, "CANCELLED");
    popup.disconnect();
  }
});

Deno.test("功能关闭时扩展来源不得打开或改动原结果", async () => {
  const h = ownPopupHarness();
  h.coordinator.repository.getEffectiveSettings = () => ({
    tools: { enabled: false, tabFullTextSearch: { enabled: true } },
    effectiveModules: { enabled: false, tabFullTextSearch: false },
  });
  let updates = 0;
  h.api.tabs.update = async () => {
    updates++;
  };
  const result = await h.coordinator.openPopup({ sender: h.sender, source: h.source });
  assert.equal(result.code, "TOOLS_DISABLED");
  assert.equal(updates, 0);
  assert.equal(h.page.alive, true);
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("普通网页、伪装四字段与其他扩展均不能伪造 popup 入口", async () => {
  const h = ownPopupHarness();
  const webpage = {
    id: "test",
    frameId: 0,
    documentId: "web-doc",
    url: "https://example.test/",
    tab: { id: 5, windowId: 1, incognito: false },
  };
  assert.equal(
    (await h.coordinator.openPopup({ sender: webpage, source: h.source })).code,
    "PERMISSION_DENIED",
  );
  assert.equal(
    (await h.coordinator.openCommand({
      tab: null,
      sender: webpage,
      popupSource: { kind: "extension", source: h.source },
    })).code,
    "PERMISSION_DENIED",
  );
  const duplicate = h.native;
  const getContexts = h.api.runtime.getContexts;
  h.api.runtime.getContexts = async (query) => {
    const values = await getContexts(query);
    return query.documentIds?.includes("own-doc") ? [duplicate, duplicate] : values;
  };
  assert.equal(
    (await h.coordinator.openPopup({ sender: h.sender, source: h.source })).code,
    "DOCUMENT_ID_UNAVAILABLE",
  );
  h.coordinator.closePage(h.page, "CANCELLED");
});

Deno.test("命令中心绑定期间或领取后改址均拒绝旧授权，过期不得重放", async () => {
  const h = ownPopupHarness(),
    commandUrl = "chrome-extension://test/pages/command_center.html?popup=1";
  const command = { id: "test", documentId: "command-doc", frameId: 0, url: commandUrl };
  h.contexts.set("command-doc", {
    documentId: "command-doc",
    contextType: "POPUP",
    windowId: 999,
    incognito: false,
    documentUrl: commandUrl,
  });
  let clock = 1000, opened = 0;
  h.coordinator.now = () => clock;
  h.coordinator.openPage = async () => {
    opened++;
    return { ok: true };
  };
  assert.equal(
    (await h.coordinator.bindPopupPanel({ sender: command, source: h.source })).ok,
    true,
  );
  const original = h.tab.url;
  h.tab.url = `${original}-changed`;
  h.native.documentUrl = h.tab.url;
  assert.equal(await h.coordinator.takePopupPanel({ sender: command }), null);
  h.tab.url = original;
  h.native.documentUrl = original;
  assert.equal(
    (await h.coordinator.bindPopupPanel({ sender: command, source: h.source })).ok,
    true,
  );
  const moved = await h.coordinator.takePopupPanel({ sender: command });
  h.tab.url = `${original}-changed`;
  h.native.documentUrl = h.tab.url;
  assert.equal(
    (await h.coordinator.openCommand({ tab: null, sender: command, popupSource: moved })).code,
    "SOURCE_CHANGED",
  );
  h.tab.url = original;
  h.native.documentUrl = original;
  assert.equal(
    (await h.coordinator.bindPopupPanel({ sender: command, source: h.source })).ok,
    true,
  );
  const expired = await h.coordinator.takePopupPanel({ sender: command });
  clock += 10001;
  assert.equal(
    (await h.coordinator.openCommand({ tab: null, sender: command, popupSource: expired })).code,
    "PERMISSION_DENIED",
  );
  assert.equal(opened, 0);
  h.coordinator.closePage(h.page, "CANCELLED");
});
