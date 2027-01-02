// SPDX-License-Identifier: GPL-3.0-or-later
// 全部对象和事件均为内存替身，不打开浏览器、不读写系统剪贴板。
import assert from "node:assert/strict";
import "../../unit_tests/test_chrome_stubs.js";
import "../../../lib/utils.js";
import { LinkShare } from "../../../background_scripts/browser_toolbox/page_actions/link_share.js";
import { TabListOrigin } from "../../../background_scripts/browser_toolbox/tabs/tab_list_origin.js";
import "../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../lib/browser_toolbox/protocol/command_definitions.js";
import "../../../lib/browser_toolbox/protocol/command_center.js";
import "../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js";
import "../../../background_scripts/browser_toolbox/commands/browser_command_adapter.js";
import "../../../background_scripts/browser_toolbox/tools/tool_context_menu_manager.js";
import { handleCommandPanel } from "../../../background_scripts/browser_toolbox/commands/command_panel.js";
import { KeyMappingsParser } from "../../../background_scripts/commands.js";
import { loadLinkPreferences } from "../../../lib/browser_toolbox/links/link_preferences.js";

function event() {
  const listeners = [];
  return {
    addListener: (fn) => listeners.push(fn),
    fire: (...args) => listeners.forEach((fn) => fn(...args)),
    count: () => listeners.length,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("合成事件未到达预期状态");
}

function harness({ incognito = false } = {}) {
  const originUrl = "https://example.test/article";
  const root = "chrome-extension://test/";
  const tab = {
    id: 1,
    windowId: 3,
    incognito,
    url: originUrl,
    title: "原始标题",
    active: true,
    status: "complete",
    hidden: false,
    discarded: false,
  };
  const tabs = new Map([[1, tab]]), contexts = new Map();
  const events = {
    updated: event(),
    removed: event(),
    detached: event(),
    replaced: event(),
    activated: event(),
    before: event(),
    committed: event(),
    history: event(),
    fragment: event(),
    focus: event(),
  };
  const sent = [],
    created = [],
    frames = new Map([[1, { documentId: "source-doc", url: originUrl }]]);
  const control = {
    receipt: { ok: true },
    onCreate: null,
    contextsGate: null,
    sendGate: null,
    contextsCalls: 0,
    initialEvents: true,
    window: { id: 3, type: "normal", incognito, focused: true },
  };
  const api = {
    runtime: {
      id: "test",
      getURL: (path) => root + path,
      getContexts: async ({ documentIds, contextTypes }) => {
        control.contextsCalls++;
        if (control.contextsGate) await control.contextsGate.promise;
        if (documentIds) return documentIds.flatMap((id) => contexts.has(id) ? [contexts.get(id)] : []);
        return [...contexts.values()].filter((context) => contextTypes?.includes(context.contextType));
      },
      sendMessage: () => {
        throw new Error("不允许广播");
      },
    },
    tabs: {
      onUpdated: events.updated,
      onRemoved: events.removed,
      onDetached: events.detached,
      onReplaced: events.replaced,
      onActivated: events.activated,
      get: async (id) => {
        if (!tabs.has(id)) throw new Error("标签不存在");
        return { ...tabs.get(id) };
      },
      sendMessage: async (...args) => {
        sent.push(args);
        if (control.sendGate) await control.sendGate.promise;
        return control.receipt;
      },
      create: async ({ url, windowId }) => {
        const id = 100 + created.length;
        const next = { id, windowId, url, incognito: control.window.incognito, active: true, status: "complete" };
        tab.active = false;
        tabs.set(id, next);
        created.push({ ...next });
        const doc = `page-doc-${id}`;
        contexts.set(doc, {
          contextType: "TAB",
          tabId: id,
          frameId: 0,
          windowId,
          incognito: control.window.incognito,
          documentId: doc,
          documentUrl: url,
        });
        events.activated.fire({ tabId: id, windowId });
        if (control.initialEvents) {
          events.before.fire({ tabId: id, frameId: 0, url });
          events.updated.fire(id, { status: "loading", url }, next);
          events.committed.fire({ tabId: id, frameId: 0, url, documentId: doc });
        }
        if (control.onCreate) await control.onCreate(next, doc);
        return { ...next };
      },
    },
    windows: {
      onFocusChanged: events.focus,
      get: async (id) => id === control.window.id ? { ...control.window } : null,
      getLastFocused: async () => ({ ...control.window }),
    },
    webNavigation: {
      onBeforeNavigate: events.before,
      onCommitted: events.committed,
      onHistoryStateUpdated: events.history,
      onReferenceFragmentUpdated: events.fragment,
      getFrame: async ({ tabId }) => frames.get(tabId) || null,
    },
  };
  const sender = (id = 100) => ({
    id: "test",
    frameId: 0,
    documentId: `page-doc-${id}`,
    url: tabs.get(id).url,
    tab: { ...tabs.get(id) },
  });
  const options = {
    tab: { ...tab },
    documentId: "source-doc",
    item: { title: tab.title, url: tab.url },
    isPage: true,
  };
  const dependencies = {
    load: async () => ({ format: "markdown", stripTracking: false }),
    message: (key) => key === "linkShareCopied" ? "{format}/{removed}" : key,
  };
  return {
    api,
    tab,
    tabs,
    contexts,
    events,
    sent,
    created,
    frames,
    control,
    sender,
    options,
    dependencies,
  };
}

Deno.test("安全直拷限定来源文档并以真实回执判断成功，缺失回执只开一次预览", async () => {
  const h = harness(), service = new LinkShare(h.api, h.dependencies);
  assert.deepEqual(await service.open(h.options), { ok: true, code: "OK" });
  assert.equal(h.created.length, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0][0], 1);
  assert.equal(h.sent[0][1].handler, "browserToolbox.writeSmartLink");
  assert.equal(h.sent[0][1].text, "[原始标题](https://example.test/article)");
  assert.deepEqual(h.sent[0][2], { documentId: "source-doc" });
  assert.equal(service.sources.size, 0);

  h.control.receipt = { ok: false };
  const result = await service.open(h.options);
  assert.equal(result.code, "INTERACTION_OPENED");
  assert.equal(h.sent.length, 2);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].url, "chrome-extension://test/pages/link_share.html");
  assert.equal((await service.claim(h.sender())).ok, true);
  service.revoke(100);
  assert.equal(service.sources.size, 0);
});

function nativePopup(h, path = "pages/action.html", { documentId = true } = {}) {
  const url = h.api.runtime.getURL(path);
  h.contexts.set("popup-doc", {
    contextType: "POPUP", documentId: "popup-doc", documentUrl: url,
    incognito: h.tab.incognito,
  });
  return { id: "test", url, ...(documentId ? { documentId: "popup-doc", frameId: 0 } : {}) };
}

function installGlobals(h, origin, share = null) {
  const names = ["chrome", "BrowserToolboxTabListOrigin", "BrowserToolboxLinkShare",
    "BrowserToolboxTabFullTextSearchInstance"];
  const previous = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  globalThis.chrome = h.api;
  globalThis.BrowserToolboxTabListOrigin = origin;
  globalThis.BrowserToolboxLinkShare = share;
  delete globalThis.BrowserToolboxTabFullTextSearchInstance;
  return () => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

Deno.test("无任务时不注册监听；任务结束后空事件不处理且再次使用不重复注册", async () => {
  for (const kind of ["share", "origin"]) {
    const h = harness();
    const service = kind === "share"
      ? new LinkShare(h.api, h.dependencies)
      : new TabListOrigin(h.api);
    const counts = () => Object.values(h.events).map((event) => event.count());
    assert.deepEqual(counts(), Array(10).fill(0), kind);
    if (kind === "share") assert.equal((await service.open({})).ok, false);
    else assert.equal((await service.bindPopup(null, "bad-id")).ok, false);
    assert.deepEqual(counts(), Array(10).fill(0), kind);

    if (kind === "share") assert.equal((await service.open(h.options)).ok, true);
    else {
      assert.equal((await service.open({ ...h.tab })).ok, true);
      assert.equal((await service.claim(h.sender())).ok, true);
    }
    assert.deepEqual(counts(), Array(10).fill(1), kind);

    const getURL = h.api.runtime.getURL;
    h.api.runtime.getURL = () => {
      throw new Error("空路径不应构造目标地址");
    };
    service.targetEvent(99, "url", { url: "https://example.test/" });
    const targetEvent = service.targetEvent;
    service.targetEvent = () => {
      throw new Error("空路径不应分发目标事件");
    };
    h.events.updated.fire(99, { status: "loading", url: "https://example.test/" });
    h.events.removed.fire(99);
    h.events.detached.fire(99);
    h.events.replaced.fire(98, 99);
    h.events.before.fire({ tabId: 99, frameId: 0, url: "https://example.test/" });
    h.events.committed.fire({ tabId: 99, frameId: 0, url: "https://example.test/" });
    h.events.history.fire({ tabId: 99, frameId: 0, url: "https://example.test/" });
    h.events.fragment.fire({ tabId: 99, frameId: 0, url: "https://example.test/" });
    h.events.activated.fire({ tabId: 99, windowId: 3 });
    h.events.focus.fire(3);
    service.targetEvent = targetEvent;
    h.api.runtime.getURL = getURL;

    h.tab.active = true;
    if (kind === "share") assert.equal((await service.open(h.options)).ok, true);
    else {
      assert.equal((await service.open({ ...h.tab })).ok, true);
      assert.equal((await service.claim(h.sender(101))).ok, true);
    }
    assert.deepEqual(counts(), Array(10).fill(1), kind);
  }
});

Deno.test("仅有来源状态时，无关目标事件不构造扩展地址", async () => {
  for (const kind of ["share", "origin"]) {
    const h = harness(), gate = deferred();
    const service = kind === "share"
      ? new LinkShare(h.api, {
        ...h.dependencies,
        load: async () => {
          await gate.promise;
          return { format: "markdown", stripTracking: false };
        },
      })
      : new TabListOrigin(h.api);
    let pending;
    if (kind === "share") {
      pending = service.open(h.options);
      await until(() => service.sources.size === 1);
    } else {
      const popup = nativePopup(h);
      assert.equal((await service.bindPopup(popup, 1)).ok, true);
      pending = popup;
    }
    const getURL = h.api.runtime.getURL;
    let calls = 0;
    h.api.runtime.getURL = (path) => {
      calls++;
      return getURL(path);
    };
    h.events.before.fire({ tabId: 99, frameId: 0, url: "https://example.test/" });
    h.events.updated.fire(99, { status: "loading", url: "https://example.test/" });
    h.events.removed.fire(99);
    assert.equal(calls, 0, kind);
    h.api.runtime.getURL = getURL;
    if (kind === "share") {
      gate.resolve();
      assert.equal((await pending).ok, true);
    } else {
      assert.equal((await service.openPopup(pending)).ok, true);
      assert.equal((await service.claim(h.sender())).ok, true);
    }
  }
});

Deno.test("开始交接后首个异步检查期间的来源变化立即失效", async () => {
  for (const kind of ["share", "origin", "popup"]) {
    for (const change of ["navigation", "activation", "focus"]) {
      const h = harness();
      const service = kind === "share"
        ? new LinkShare(h.api, h.dependencies)
        : new TabListOrigin(h.api);
      const popup = kind === "popup" ? nativePopup(h) : null;
      const pending = kind === "share"
        ? service.open(h.options)
        : kind === "origin"
        ? service.open({ ...h.tab })
        : service.bindPopup(popup, 1);
      assert.equal(h.events.before.count(), 1, kind);
      if (change === "navigation") {
        h.events.before.fire({ tabId: 1, frameId: 0, url: h.tab.url });
      } else if (change === "activation") {
        h.events.activated.fire({ tabId: 2, windowId: 3 });
        h.events.activated.fire({ tabId: 1, windowId: 3 });
      } else h.events.focus.fire(8);
      const result = await pending;
      if (kind === "share") {
        assert.equal(result.ok, false, change);
        assert.equal(h.sent.length, 0, change);
        assert.equal(h.created.length, 0, change);
      } else {
        assert.equal(result.ok, true, change);
        if (kind === "popup") assert.equal((await service.openPopup(popup)).ok, true, change);
        assert.equal(service.entries.size, 0, change);
      }
    }
  }
});

Deno.test("接收页创建返回前发生同址刷新，暂存事件使交接失效", async () => {
  for (const kind of ["share", "origin"]) {
    const h = harness();
    const service = kind === "share"
      ? new LinkShare(h.api, h.dependencies)
      : new TabListOrigin(h.api);
    h.control.onCreate = (page) => {
      h.events.before.fire({ tabId: page.id, frameId: 0, url: page.url });
    };
    const result = kind === "share"
      ? await service.open({ ...h.options, preview: true })
      : await service.open({ ...h.tab });
    assert.equal(result.ok, kind === "origin", kind);
    assert.equal(service.entries.size, 0, kind);
    if (kind === "share") assert.equal(service.sources.size, 0);
  }
});

Deno.test("真实模块链：无 sender.tab 和文档号的原生弹窗绑定原页，忽略伪造请求 ID", async () => {
  const h = harness(), origin = new TabListOrigin(h.api), popup = nativePopup(h, undefined, { documentId: false });
  const restore = installGlobals(h, origin);
  try {
    assert.equal((await origin.bindPopup(popup, 1)).ok, true);
    const adapter = new BrowserToolboxBrowserCommandAdapter({});
    const invocation = BrowserToolboxCommandInvocation.createInvocation(
      "BrowserToolbox.showTabList", {}, { type: "ui" }, { tabId: 987654, sourceFrameId: 0 },
    );
    assert.equal((await adapter.execute(invocation, popup)).ok, true);
    assert.equal(h.created[0].windowId, 3);
    assert.deepEqual(await origin.claim(h.sender()), { ok: true, tabId: 1 });
    assert.equal((await adapter.execute(invocation, popup)).ok, false);
  } finally { restore(); }
});

Deno.test("原生弹窗拒绝其他窗口、不同隐私、伪造页面及不唯一上下文", async () => {
  for (const kind of ["other-window", "privacy", "tab", "frame", "ambiguous", "unfocused"]) {
    const h = harness(), origin = new TabListOrigin(h.api), popup = nativePopup(h, undefined, { documentId: false });
    let candidate = 1;
    if (kind === "other-window") {
      candidate = 2;
      h.tabs.set(2, { ...h.tab, id: 2, windowId: 4, active: true });
    }
    if (kind === "privacy") h.contexts.get("popup-doc").incognito = true;
    if (kind === "tab") popup.tab = { id: 99 };
    if (kind === "frame") popup.frameId = 2;
    if (kind === "ambiguous") h.contexts.set("other-popup", { ...h.contexts.get("popup-doc"), documentId: "other-popup" });
    if (kind === "unfocused") h.control.window.focused = false;
    assert.equal((await origin.bindPopup(popup, candidate)).ok, false, kind);
    assert.equal((await origin.openPopup(popup)).ok, false, kind);
    assert.equal(h.created.length, 0, kind);
    for (const entry of origin.popups.values()) clearTimeout(entry.timer);
  }
});

Deno.test("上下文接口缺失或抛错时返回明确降级，不猜来源", async () => {
  for (const kind of ["missing", "error"]) {
    const h = harness(), origin = new TabListOrigin(h.api), popup = nativePopup(h);
    if (kind === "missing") delete h.api.runtime.getContexts;
    else h.api.runtime.getContexts = async () => { throw new Error("模拟接口失败"); };
    assert.deepEqual(await origin.bindPopup(popup, 1), { ok: false, code: "CONTEXT_UNAVAILABLE" });
    assert.equal((await origin.openPopup(popup)).ok, false);
    assert.equal(h.created.length, 0);
  }
});

Deno.test("来源失效、切走再切回或绑定期间刷新，只打开同隐私窗口的独立管理页", async () => {
  for (const kind of ["removed", "navigate", "activate", "race", "no-source"]) {
    const h = harness(), origin = new TabListOrigin(h.api), popup = nativePopup(h);
    if (kind === "race") {
      const original = h.api.tabs.get;
      const gate = deferred();
      let calls = 0;
      h.api.tabs.get = async (id) => {
        if (id === 1 && ++calls === 2) await gate.promise;
        return original(id);
      };
      const binding = origin.bindPopup(popup, 1);
      await until(() => calls === 2);
      h.events.before.fire({ tabId: 1, frameId: 0, url: h.tab.url });
      gate.resolve();
      assert.equal((await binding).ok, true);
    } else assert.equal((await origin.bindPopup(popup, kind === "no-source" ? undefined : 1)).ok, true);
    if (kind === "removed") { h.tabs.delete(1); h.events.removed.fire(1); }
    if (kind === "navigate") h.events.before.fire({ tabId: 1, frameId: 0, url: h.tab.url });
    if (kind === "activate") {
      h.events.activated.fire({ tabId: 2, windowId: 3 });
      h.events.activated.fire({ tabId: 1, windowId: 3 });
    }
    assert.equal((await origin.openPopup(popup)).ok, true, kind);
    assert.equal(h.created[0].windowId, 3, kind);
    assert.equal(origin.entries.size, 0, kind);
  }
});

Deno.test("无痕来源只能绑定并打开无痕管理页，窗口隐私变化时停止", async () => {
  for (const altered of [false, true]) {
    const h = harness({ incognito: true }), origin = new TabListOrigin(h.api), popup = nativePopup(h);
    assert.equal((await origin.bindPopup(popup, 1)).ok, true);
    if (altered) h.control.window.incognito = false;
    const result = await origin.openPopup(popup);
    assert.equal(result.ok, !altered);
    if (altered) assert.equal(h.created.length, 0);
    else {
      assert.equal(h.created[0].incognito, true);
      assert.deepEqual(await origin.claim(h.sender()), { ok: true, tabId: 1 });
    }
  }
});

Deno.test("弹窗持有焦点时必须取得已有焦点证明，单靠最后聚焦窗口不可放行", async () => {
  const h = harness(), origin = new TabListOrigin(h.api), popup = nativePopup(h);
  const restore = installGlobals(h, origin);
  try {
    h.control.window.focused = false;
    let checks = 0;
    globalThis.BrowserToolboxTabFullTextSearchInstance = {
      async assertOpeningFocus(source, authority) {
        checks++;
        assert.equal(source.tabId, 1);
        assert.equal(source.documentId, "source-doc");
        assert.equal(authority.documentId, "popup-doc");
      },
    };
    assert.equal((await origin.bindPopup(popup, 1)).ok, true);
    h.control.onCreate = async () => { h.control.window.focused = true; };
    assert.equal((await origin.openPopup(popup)).ok, true);
    assert.equal(checks, 2);
    assert.deepEqual(await origin.claim(h.sender()), { ok: true, tabId: 1 });
  } finally { restore(); }
});

function panelDependencies(adapter) {
  return {
    component: { component: "commandPanel" },
    commands: () => BrowserToolboxCommandRegistry.listCommands(),
    settings: async () => true,
    dispatch: async (invocation, sender, verify) => {
      await verify();
      return adapter.execute(invocation, sender);
    },
  };
}

Deno.test("页内命令面板只复制所属标签与绑定文档，伪造 ID 或过期文档不得复制", async () => {
  const h = harness(), origin = new TabListOrigin(h.api), share = new LinkShare(h.api, h.dependencies);
  const restore = installGlobals(h, origin, share);
  try {
    const adapter = new BrowserToolboxBrowserCommandAdapter({});
    const panel = { id: "test", url: h.api.runtime.getURL("pages/command_panel_page.html"),
      frameId: 2, tab: { ...h.tab } };
    const target = { tabId: 1, frameId: 0, documentId: "source-doc", url: h.tab.url, tabUrl: h.tab.url };
    const request = { action: "execute", commandName: "BrowserToolbox.copyPageLink", target };
    assert.equal((await handleCommandPanel(request, panel, panelDependencies(adapter))).ok, true);
    assert.equal(h.sent[0][0], 1);
    assert.deepEqual(h.sent[0][2], { documentId: "source-doc" });
    for (const forged of [
      { ...target, tabId: 55 },
      { ...target, documentId: "old-doc" },
      { ...target, documentId: undefined },
      { ...target, tabUrl: "https://other.invalid/" },
    ]) {
      assert.equal((await handleCommandPanel({ ...request, target: forged }, panel, panelDependencies(adapter))).ok, false);
    }
    assert.equal(h.sent.length, 1);
  } finally { restore(); }
});

Deno.test("独立命令中心的伪造 ID 不构成复制授权；原生弹窗须持有原有绑定", async () => {
  const h = harness(), origin = new TabListOrigin(h.api), share = new LinkShare(h.api, h.dependencies);
  const restore = installGlobals(h, origin, share);
  try {
    const adapter = new BrowserToolboxBrowserCommandAdapter({});
    const target = { tabId: 1, frameId: 0, documentId: "source-doc", url: h.tab.url, tabUrl: h.tab.url };
    const request = { action: "execute", commandName: "BrowserToolbox.copyPageLink", target };
    const standalone = { id: "test", url: h.api.runtime.getURL("pages/command_center.html"),
      frameId: 0, tab: { id: 20, windowId: 3, incognito: false } };
    assert.equal((await handleCommandPanel(request, standalone, panelDependencies(adapter))).ok, false);
    const popup = nativePopup(h, "pages/command_center.html");
    assert.equal((await handleCommandPanel(request, popup, panelDependencies(adapter))).ok, false);
    globalThis.BrowserToolboxTabFullTextSearchInstance = {
      async bindPopupPanel() { return { ok: false }; },
      async takePopupPanel() { throw new Error("复制不得消费全文搜索授权"); },
    };
    const opened = await handleCommandPanel({ action: "open", target: { tabId: 1 } },
      popup, panelDependencies(adapter));
    assert.equal(opened.ok, true);
    assert.equal((await handleCommandPanel(request, popup, panelDependencies(adapter))).ok, true);
    assert.equal(h.sent.filter((item) => item[1].handler === "browserToolbox.writeSmartLink").length, 1);
    h.tabs.delete(1);
    assert.equal((await handleCommandPanel(request, popup, panelDependencies(adapter))).ok, false);
    assert.equal(h.sent.filter((item) => item[1].handler === "browserToolbox.writeSmartLink").length, 1);
  } finally { restore(); }
});

Deno.test("无痕命令弹窗使用独立来源授权，偏好不访问持久存储", async () => {
  const h = harness({ incognito: true }), origin = new TabListOrigin(h.api);
  let privacy, storageCalls = 0;
  h.api.storage = { local: { get: () => { storageCalls++; throw new Error("不得访问存储"); } } };
  const share = new LinkShare(h.api, {
    ...h.dependencies,
    load: async (_scope, incognito) => {
      privacy = incognito;
      return await loadLinkPreferences("single", incognito);
    },
  });
  const restore = installGlobals(h, origin, share);
  try {
    globalThis.BrowserToolboxTabFullTextSearchInstance = {
      async bindPopupPanel() { return { ok: false, code: "INCOGNITO_UNAVAILABLE" }; },
      async takePopupPanel() { throw new Error("不得复用全文搜索授权"); },
    };
    const popup = nativePopup(h, "pages/command_center.html"), adapter = new BrowserToolboxBrowserCommandAdapter({});
    const opened = await handleCommandPanel({ action: "open", target: { tabId: 1 } },
      popup, panelDependencies(adapter));
    const result = await handleCommandPanel({ action: "execute", commandName: "BrowserToolbox.copyPageLink",
      target: opened.target }, popup, panelDependencies(adapter));
    assert.equal(result.ok, true);
    assert.equal(privacy, true);
    assert.equal(storageCalls, 0);
    const writes = h.sent.filter((item) => item[1].handler === "browserToolbox.writeSmartLink");
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0], 1);
    assert.equal(writes[0][1].text, "[原始标题](https://example.test/article)");
  } finally { restore(); }
});

Deno.test("弹窗来源交给复制模块之前切走再回来，旧引用仍被拒绝", async () => {
  const h = harness(), origin = new TabListOrigin(h.api), share = new LinkShare(h.api, h.dependencies);
  const restore = installGlobals(h, origin, share);
  try {
    const popup = nativePopup(h, "pages/command_center.html"), adapter = new BrowserToolboxBrowserCommandAdapter({});
    const deps = panelDependencies(adapter);
    const opened = await handleCommandPanel({ action: "open", target: { tabId: 1 } }, popup, deps);
    deps.dispatch = async (invocation, sender, verify) => {
      await verify();
      h.events.activated.fire({ tabId: 2, windowId: 3 });
      h.events.activated.fire({ tabId: 1, windowId: 3 });
      return adapter.execute(invocation, sender);
    };
    const result = await handleCommandPanel({ action: "execute", commandName: "BrowserToolbox.copyPageLink",
      target: opened.target }, popup, deps);
    assert.equal(result.ok, false);
    assert.equal(h.sent.filter((item) => item[1].handler === "browserToolbox.writeSmartLink").length, 0);
    assert.equal(origin.popups.size, 0);
  } finally { restore(); }
});

Deno.test("真实菜单管理器接入真实分享模块，预览页能领取一次链接", async () => {
  const h = harness(), origin = new TabListOrigin(h.api), share = new LinkShare(h.api, h.dependencies);
  const restore = installGlobals(h, origin, share);
  try {
    h.api.tabs.sendMessage = async (_id, request) => request.handler === "browserToolbox.consumeSmartLinkContext"
      ? { title: "本次链接" } : { ok: false };
    const settings = { general: { enabled: true }, tools: { enabled: true, contextMenu: { enabled: true } },
      effectiveModules: { enabled: true } };
    const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
      contextMenus: null, settingsRepository: { ensureLoaded: async () => {}, getEffectiveSettings: () => settings },
    });
    const info = { menuItemId: "browser-toolbox.smart-link.link-preview", pageUrl: h.tab.url,
      frameId: 0, linkUrl: "https://target.test/document" };
    const result = await manager.handleClick(info, { ...h.tab });
    assert.equal(result.code, "INTERACTION_OPENED");
    const first = await share.claim(h.sender());
    assert.equal(first.ok, true);
    assert.equal(first.items[0].title, "本次链接");
    assert.equal(first.items[0].url, info.linkUrl);
    assert.equal((await share.claim(h.sender())).ok, false);
    share.revoke(100);
  } finally { restore(); }
});

Deno.test("页内管理命令仅绑定所属标签，伪造目标只保留独立管理", async () => {
  for (const forged of [false, true]) {
    const h = harness(), origin = new TabListOrigin(h.api), restore = installGlobals(h, origin);
    try {
      const adapter = new BrowserToolboxBrowserCommandAdapter({});
      const panel = { id: "test", url: h.api.runtime.getURL("pages/command_panel_page.html"),
        frameId: 2, tab: { ...h.tab } };
      const target = { tabId: forged ? 88 : 1, frameId: 0, documentId: "source-doc",
        url: h.tab.url, tabUrl: h.tab.url };
      const result = await handleCommandPanel({ action: "execute", commandName: "BrowserToolbox.showTabList", target },
        panel, panelDependencies(adapter));
      assert.equal(result.ok, true);
      assert.equal(h.created[0].windowId, 3);
      if (forged) assert.equal(origin.entries.size, 0);
      else assert.deepEqual(await origin.claim(h.sender()), { ok: true, tabId: 1 });
    } finally { restore(); }
  }
});

Deno.test("复制和管理命令仍可用自定义键映射", () => {
  const parsed = KeyMappingsParser.parse(
    "map z BrowserToolbox.copyPageLink\nmap Z BrowserToolbox.showTabList", false,
  );
  assert.deepEqual(parsed.validationErrors, []);
  assert.equal(parsed.keyToRegistryEntry.z.command, "BrowserToolbox.copyPageLink");
  assert.equal(parsed.keyToRegistryEntry.Z.command, "BrowserToolbox.showTabList");
});

Deno.test("复制期间切走又切回仍算来源失效，不会打开替代预览", async () => {
  const h = harness(), share = new LinkShare(h.api, h.dependencies);
  h.control.sendGate = deferred();
  const pending = share.open(h.options);
  await until(() => h.sent.length === 1);
  h.events.activated.fire({ tabId: 2, windowId: 3 });
  h.events.activated.fire({ tabId: 1, windowId: 3 });
  h.control.sendGate.resolve();
  assert.equal((await pending).ok, false);
  assert.equal(h.created.length, 0);
  assert.equal(share.sources.size, 0);
});

Deno.test("自身创建预览页暂失窗口焦点时等待归还，早到领取直到核验后才完成", async () => {
  const h = harness(), share = new LinkShare(h.api, h.dependencies);
  h.control.onCreate = async () => {
    h.control.window.focused = false;
    h.events.focus.fire(-1);
  };
  const opening = share.open({ ...h.options, preview: true });
  await until(() => share.entries.has(100));
  const claim = share.claim(h.sender());
  await until(() => share.entries.get(100)?.claimed === true);
  let finished = false;
  claim.then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(finished, false);
  // onActivated 迟到时仍必须指向本次创建的页面。
  h.events.activated.fire({ tabId: 100, windowId: 3 });
  h.control.window.focused = true;
  h.events.focus.fire(3);
  assert.equal((await opening).code, "INTERACTION_OPENED");
  assert.equal((await claim).ok, true);
  assert.equal((await share.claim(h.sender())).ok, false);
  share.revoke(100);
});

Deno.test("创建预览时焦点转到其他窗口或第三标签，不接受迟到恢复", async () => {
  for (const kind of ["window", "tab"]) {
    const h = harness(), share = new LinkShare(h.api, h.dependencies);
    h.control.onCreate = async () => {
      h.control.window.focused = false;
      h.events.focus.fire(-1);
      if (kind === "window") h.events.focus.fire(8);
      else h.events.activated.fire({ tabId: 222, windowId: 3 });
      h.control.window.focused = true;
      h.events.focus.fire(3);
    };
    assert.equal((await share.open({ ...h.options, preview: true })).ok, false, kind);
    assert.equal(share.entries.size, 0, kind);
    assert.equal(share.sources.size, 0, kind);
  }
});

Deno.test("预览页激活晚于 create 返回时等待指定目标，不另找标签", async () => {
  const h = harness(), share = new LinkShare(h.api, h.dependencies);
  h.control.onCreate = async () => { h.tabs.get(100).active = false; };
  const opening = share.open({ ...h.options, preview: true });
  await until(() => share.entries.has(100));
  const claim = share.claim(h.sender());
  h.tabs.get(100).active = true;
  h.events.activated.fire({ tabId: 100, windowId: 3 });
  assert.equal((await opening).ok, true);
  assert.equal((await claim).ok, true);
  share.revoke(100);
});

Deno.test("创建预览后焦点始终未归还时不交出来源", async () => {
  const h = harness(), share = new LinkShare(h.api, h.dependencies);
  h.control.onCreate = async () => {
    h.control.window.focused = false;
    h.events.focus.fire(-1);
  };
  const opening = share.open({ ...h.options, preview: true });
  await until(() => share.entries.has(100));
  const claim = share.claim(h.sender());
  assert.equal((await opening).ok, false);
  assert.equal((await claim).ok, false);
  assert.equal(share.sources.size, 0);
});

Deno.test("偏好读取失败先核对；发送期间标题变化不得报告成功", async () => {
  {
    const h = harness(),
      service = new LinkShare(h.api, {
        ...h.dependencies,
        load: async () => {
          throw new Error("模拟读取失败");
        },
      });
    assert.equal((await service.open(h.options)).code, "INTERACTION_OPENED");
    assert.equal(h.sent.length, 0);
    service.revoke(100);
  }
  {
    const h = harness(), service = new LinkShare(h.api, h.dependencies);
    h.control.sendGate = deferred();
    const opening = service.open(h.options);
    await until(() => h.sent.length === 1);
    h.tab.title = "新标题";
    h.events.updated.fire(1, { title: h.tab.title }, h.tab);
    h.control.sendGate.resolve();
    assert.equal((await opening).ok, false);
    assert.equal(h.created.length, 0);
    assert.equal(service.sources.size, 0);
    // 剪贴板请求已经发出，返回失败不声称它可以撤销。
    assert.equal(h.sent.length, 1);
  }
});

Deno.test("页面先到与并发领取：只有第一个调用可领取，扩展页面不需要 getFrame", async () => {
  const h = harness(), service = new LinkShare(h.api, h.dependencies), gate = deferred();
  let early;
  h.control.onCreate = async () => {
    early = service.claim(h.sender());
    await gate.promise;
  };
  const opening = service.open({ ...h.options, preview: true });
  await until(() => Boolean(early));
  const contextGate = deferred();
  h.control.contextsGate = contextGate;
  gate.resolve();
  assert.equal((await opening).ok, true);
  await until(() => service.entries.get(100)?.claimed === true && h.control.contextsCalls === 1);
  const second = await service.claim(h.sender());
  assert.equal(second.ok, false);
  contextGate.resolve();
  assert.equal((await early).ok, true);
  assert.equal((await service.claim(h.sender())).ok, false);
  service.revoke(100);
});

Deno.test("接收页的初始事件也可在 create 返回后到达", async () => {
  for (const kind of ["share", "origin"]) {
    const h = harness();
    h.control.initialEvents = false;
    const service = kind === "share"
      ? new LinkShare(h.api, h.dependencies)
      : new TabListOrigin(h.api);
    if (kind === "share") await service.open({ ...h.options, preview: true });
    else await service.open({ ...h.tab });
    const page = h.tabs.get(100);
    h.events.before.fire({ tabId: 100, frameId: 0, url: page.url });
    h.events.updated.fire(100, { status: "loading", url: page.url }, page);
    h.events.committed.fire({ tabId: 100, frameId: 0, url: page.url, documentId: "page-doc-100" });
    assert.equal((await service.claim(h.sender())).ok, true);
    if (kind === "share") service.revoke(100);
  }
});

Deno.test("接收页首个 loading 和 committed 合法，刷新、错页面、隐私环境变化均失效", async () => {
  for (const reason of ["reload", "context", "privacy"]) {
    const h = harness(), service = new LinkShare(h.api, h.dependencies);
    assert.equal((await service.open({ ...h.options, preview: true })).ok, true);
    assert.equal(service.entries.has(100), true, "首次导航不能撤销待领取页面");
    if (reason === "reload") {
      h.events.before.fire({ tabId: 100, frameId: 0, url: h.tabs.get(100).url });
      assert.equal(service.entries.has(100), false);
      assert.equal(service.sources.size, 0);
      continue;
    }
    if (reason === "context") h.contexts.get("page-doc-100").documentUrl += "?other";
    if (reason === "privacy") h.contexts.get("page-doc-100").incognito = true;
    assert.equal((await service.claim(h.sender())).ok, false);
    assert.equal(service.sources.size, 0);
  }
});

Deno.test("同址同名链接不借用网页新标题；只有显式当前页才更新标题", async () => {
  for (const isPage of [false, true]) {
    const h = harness(), service = new LinkShare(h.api, h.dependencies);
    assert.equal((await service.open({ ...h.options, isPage, preview: true })).ok, true);
    h.tab.title = "新网页标题";
    h.events.updated.fire(1, { title: h.tab.title }, h.tab);
    const result = await service.claim(h.sender());
    assert.equal(result.items[0].title, isPage ? "新网页标题" : "原始标题");
    service.revoke(100);
  }
});

Deno.test("来源导航、焦点丢失、过期和未知身份拒绝复制且不猜活动页", async () => {
  for (const reason of ["source", "focus", "expiry", "document"]) {
    const h = harness(), service = new LinkShare(h.api, h.dependencies);
    if (reason === "document") {
      assert.equal((await service.open({ ...h.options, documentId: "other" })).ok, false);
      assert.equal(h.created.length, 0);
      assert.equal(h.sent.length, 0);
      continue;
    }
    await service.open({ ...h.options, preview: true });
    if (reason === "source") {
      h.events.committed.fire({ tabId: 1, frameId: 0, url: h.tab.url, documentId: "new-doc" });
    }
    if (reason === "focus") h.events.focus.fire(7);
    if (reason === "expiry") service.entries.get(100).expires = Date.now() - 1;
    if (service.entries.has(100)) {
      assert.equal((await service.claim(h.sender())).ok, false);
      service.revoke(100);
    }
    assert.equal(service.sources.size, 0);
    assert.equal(h.sent.length, 0);
  }
});

Deno.test("刚才浏览绑定精确管理页，页面先到也只能领取一次", async () => {
  const h = harness(), origin = new TabListOrigin(h.api), gate = deferred();
  let early;
  h.control.onCreate = async () => {
    early = origin.claim(h.sender());
    await gate.promise;
  };
  const opening = origin.open({ ...h.tab });
  await until(() => Boolean(early));
  gate.resolve();
  assert.equal((await opening).ok, true);
  assert.deepEqual(await early, { ok: true, tabId: 1 });
  assert.equal(origin.entries.size, 0);
});

Deno.test("刚才浏览在刷新、失焦、跨隐私和来源变化后不回退", async () => {
  for (const reason of ["reload", "focus", "privacy", "source"]) {
    const h = harness(), origin = new TabListOrigin(h.api);
    await origin.open({ ...h.tab });
    assert.equal(origin.entries.has(100), true);
    if (reason === "reload") {
      h.events.before.fire({ tabId: 100, frameId: 0, url: h.tabs.get(100).url });
    }
    if (reason === "focus") h.events.focus.fire(-1);
    if (reason === "source") h.events.before.fire({ tabId: 1, frameId: 0, url: h.tab.url });
    if (reason === "privacy") {
      h.tabs.get(100).incognito = true;
      assert.equal((await origin.claim(h.sender())).ok, false);
    }
    assert.equal(origin.entries.size, 0);
  }
});

Deno.test("命令不添加默认键，保留 T、yy，精确别名不改变 cl 首项", async () => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { sessions: {} };
  const { allCommands } = await import("../../../background_scripts/all_commands.js");
  const { defaultKeyMappings } = await import("../../../background_scripts/commands.js");
  const definitions = globalThis.BrowserToolboxCommandDefinitions.listCommands();
  const copy = definitions.find((entry) => entry.name === "BrowserToolbox.copyPageLink");
  const list = definitions.find((entry) => entry.name === "BrowserToolbox.showTabList");
  assert.ok(copy && allCommands.some((entry) => entry.name === copy.name));
  assert.equal(defaultKeyMappings.T, "Vomnibar.activateTabSelection");
  assert.equal(defaultKeyMappings.yy, "copyCurrentUrl");
  assert.equal(Object.values(defaultKeyMappings).includes(copy.name), false);
  const center = globalThis.BrowserToolboxCommandCenter;
  const entries = center.createEntries({ commands: definitions, localize: (key) => key });
  assert.equal(center.searchEntries(entries, "tabs")[0].commandName, list.name);
  assert.equal(center.searchEntries(entries, "cpy")[0].commandName, copy.name);
  const original = entries.filter((entry) => entry.commandName !== copy.name);
  assert.equal(
    center.searchEntries(entries, "cl")[0].id,
    center.searchEntries(original, "cl")[0].id,
  );
  // 未同步语言包时使用五语合成标题，集成后自动改为验证实际语言包。
  const fallback = [
    "Copy current page link",
    "复制当前页链接",
    "複製目前頁面連結",
    "現在のページのリンクをコピー",
    "Copiar enlace de la página actual",
  ];
  for (const [index, locale] of ["en", "zh_CN", "zh_TW", "ja", "es"].entries()) {
    const catalog = JSON.parse(
      await Deno.readTextFile(
        new URL(`../../../_locales/${locale}/messages.json`, import.meta.url),
      ),
    );
    const localized = center.createEntries({
      commands: definitions,
      localize: (key) =>
        catalog[key]?.message ||
        (key === "command_BrowserToolbox_copyPageLink" ? fallback[index] : key),
    });
    assert.equal(center.searchEntries(localized, "tabs")[0].commandName, list.name, locale);
    assert.equal(center.searchEntries(localized, "cpy")[0].commandName, copy.name, locale);
    assert.deepEqual(
      center.searchEntries(localized, "cl").map((entry) => entry.id),
      center.searchEntries(localized.filter((entry) => entry.commandName !== copy.name), "cl")
        .map((entry) => entry.id),
      locale,
    );
  }
  globalThis.chrome = previousChrome;
});
