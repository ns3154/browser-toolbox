// SPDX-License-Identifier: GPL-3.0-or-later
// 串起弹窗上下文、实际后台消息入口、来源服务和配置写入器。仅替换浏览器接口与存储。
import assert from "node:assert/strict";
import "../../unit_tests/test_chrome_stubs.js";
import { TabListOrigin } from "../../../background_scripts/browser_toolbox/tabs/tab_list_origin.js";
import { createPopupContext } from "../../../pages/popup/popup_context.js";

globalThis.isUnitTests = true;
const listeners = [];
chrome.runtime.id = "test";
chrome.runtime.getURL = (path) => `chrome-extension://test/${path}`;
chrome.runtime.onMessage.addListener = (listener) => listeners.push(listener);
await import("../../../background_scripts/main.js");
await Settings.onLoaded();
await BrowserToolboxSettingsRepositoryInstance.ensureLoaded(BrowserToolboxCommandRegistry);

const origin = "https://popup-source.test";
const sender = {
  id: chrome.runtime.id,
  url: chrome.runtime.getURL("pages/action.html"),
  documentId: "popup-1",
  frameId: 0,
};
const dispatch = (request, from = sender) =>
  new Promise((resolve) => {
    assert(listeners.some((listen) => listen(request, from, resolve) === true));
  });
const config = (action, input = {}) =>
  dispatch({ handler: "browserToolbox.configuration", action, input });

function event() {
  const callbacks = new Set();
  return {
    addListener: (fn) => callbacks.add(fn),
    removeListener: (fn) => callbacks.delete(fn),
    fire: (...args) => callbacks.forEach((fn) => fn(...args)),
  };
}

function memoryArea(name, writes) {
  const data = {};
  return {
    async get(keys) {
      if (keys == null) return structuredClone(data);
      const names = Array.isArray(keys) ? keys : [keys];
      const entries = names.filter((key) => Object.hasOwn(data, key)).map((
        key,
      ) => [key, data[key]]);
      return structuredClone(Object.fromEntries(entries));
    },
    async set(values) {
      writes.push([name, "set", Object.keys(values)]);
      Object.assign(data, structuredClone(values));
    },
    async remove(keys) {
      writes.push([name, "remove", keys]);
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
  };
}

async function fixture({ delayBind = false, initialDoc = "doc-1" } = {}) {
  const writes = [], commits = [];
  const storage = { local: memoryArea("local", writes), sync: memoryArea("sync", writes) };
  const createWriter = () =>
    new BrowserToolboxConfigurationStore.ConfigurationWriter({
      storage,
      defaults: () => structuredClone(Settings.defaultOptions),
      migrateLegacy: (value) => Settings.migrateSettingsIfNecessary(value),
      migrateToolbox: (value) => BrowserToolboxSettingsMigrations.migrate(value),
      validateToolbox: (value) => BrowserToolboxSettingsValidator.assertValid(value),
      onCommit: (snapshot) => commits.push(snapshot.revision),
    });
  const writer = createWriter();
  const initial = await writer.read();
  const stored = () => Promise.all([storage.local.get(null), storage.sync.get(null)]);
  const before = await stored();
  writes.length = commits.length = 0;
  const input = { origin, enabled: false, expectedRevision: initial.revision };
  const bind = Promise.withResolvers();
  const state = {
    doc: initialDoc,
    popup: sender.documentId,
    permitted: true,
    active: true,
    focused: true,
    openedTabs: [],
    probes: 0,
    probe: null,
  };
  const tab = () => ({
    id: 7,
    windowId: 3,
    url: origin + "/article",
    active: state.active,
    incognito: false,
    status: "complete",
  });
  const win = () => ({ id: 3, type: "normal", incognito: false, focused: state.focused });
  const api = {
    runtime: {
      id: sender.id,
      getURL: chrome.runtime.getURL,
      getContexts: async () =>
        state.popup
          ? [{
            contextType: "POPUP",
            documentId: state.popup,
            documentUrl: sender.url,
            incognito: false,
          }]
          : [],
      async sendMessage(message) {
        if (message.handler === "browserToolbox.markdownAction") return { ok: true };
        if (delayBind && message.action === "bind") await bind.promise;
        return dispatch(message);
      },
    },
    tabs: {
      query: async () => [tab()],
      get: async () => tab(),
      async create(input) {
        state.openedTabs.push(input);
        return { ...input, id: 8, incognito: false };
      },
      onActivated: event(),
      async sendMessage(id, message, options) {
        assert.equal(id, tab().id);
        assert.equal(message.handler, "isVimiumInstalledInTab");
        assert.equal(options.frameId, 0);
        state.probes++;
        if (state.probe) await state.probe(state.probes);
        return { ok: true };
      },
    },
    windows: {
      get: async () => win(),
      getLastFocused: async () => state.focused ? win() : { ...win(), id: 4 },
      onFocusChanged: event(),
      onRemoved: event(),
    },
    webNavigation: {
      onCommitted: event(),
      getFrame: async () => ({
        documentId: state.doc,
        url: tab().url,
        documentLifecycle: "active",
      }),
    },
    permissions: { contains: async () => state.permitted, onRemoved: event() },
  };
  const service = new TabListOrigin(api);
  const previous = globalThis.BrowserToolboxTabListOrigin;
  const previousWriter = globalThis.BrowserToolboxConfigurationWriterInstance;
  globalThis.BrowserToolboxTabListOrigin = service;
  globalThis.BrowserToolboxConfigurationWriterInstance = writer;
  const ctx = createPopupContext({ api, documentRef: {}, windowRef: {} });
  return {
    api,
    ctx,
    state,
    service,
    writer,
    input,
    writes,
    commits,
    releaseBind: bind.resolve,
    write: (changes) => config("setPopupSiteEnabled", { ...input, ...changes }),
    async assertUnchanged() {
      assert.deepEqual(writes, []);
      assert.deepEqual(commits, []);
      assert.deepEqual(await stored(), before);
      const reread = await createWriter().read();
      assert.equal(reread.revision, initial.revision);
      assert.deepEqual(reread.toolboxSource.value.siteRules, initial.toolboxSource.value.siteRules);
      assert.deepEqual(commits, []);
    },
    close() {
      bind.resolve();
      ctx.destroy();
      for (const entry of service.popups.values()) clearTimeout(entry.timer);
      for (const entry of service.entries.values()) clearTimeout(entry.timer);
      globalThis.BrowserToolboxTabListOrigin = previous;
      if (previousWriter) globalThis.BrowserToolboxConfigurationWriterInstance = previousWriter;
      else delete globalThis.BrowserToolboxConfigurationWriterInstance;
    },
  };
}

for (const withEvent of [true, false]) {
  Deno.test(`P1-A 前端捕获后、后台收到绑定前同址刷新（${withEvent ? "有" : "无"}导航事件）`, async () => {
    const f = await fixture({ delayBind: true });
    try {
      const captured = await f.ctx.ready;
      assert.equal(captured.fullTextSource.documentId, "doc-1");
      assert.equal(f.service.popups.size, 0);
      f.state.doc = "doc-2";
      if (withEvent) {
        f.api.webNavigation.onCommitted.fire({ tabId: 7, frameId: 0, documentId: "doc-2" });
        assert(f.ctx.isInvalidated());
      }
      f.releaseBind();
      const result = await f.ctx.whenOriginBindingReady();
      // 即使前端绕过禁用状态直接发起写入，后台也不能把新文档当作打开时的来源。
      const write = await f.write();
      assert.equal(write.ok, false);
      assert.equal(write.code, "SOURCE_CHANGED");
      assert.equal(result?.ok, false);
      assert(f.ctx.isInvalidated());
      assert(!f.ctx.hasValidSource());
      assert.equal(f.service.popups.get(sender.documentId).invalid, true);
      const replay = await dispatch({
        handler: "browserToolbox.tabListOrigin",
        action: "bind",
        tabId: 7,
        initialPage: { windowId: 3, documentId: "doc-2" },
      });
      assert.equal(replay.ok, false);
      assert.equal((await config("popupSiteState")).value.canPersistToggle, false);
      await f.assertUnchanged();
    } finally {
      f.close();
    }
  });
}

Deno.test("兼容绑定可继续管理标签，缺少前端初始网页身份时不能写站点", async () => {
  const f = await fixture({ delayBind: true, initialDoc: null });
  try {
    await f.ctx.ready;
    assert.equal(f.ctx.hasFullTextSource(), false);
    f.state.doc = "doc-1";
    f.releaseBind();
    assert.equal((await f.ctx.getOriginBinding()).ok, true);
    assert.equal((await f.ctx.whenOriginBindingReady()).ok, false);
    assert.equal((await f.write()).code, "SOURCE_CHANGED");
    assert.equal((await config("popupSiteState")).value.canPersistToggle, false);
    assert.equal(f.state.probes, 0);
    assert.equal(f.service.popups.get(sender.documentId).invalid, false);
    assert.equal((await f.service.openPopup(sender)).ok, true);
    assert.deepEqual(f.state.openedTabs, [{
      url: chrome.runtime.getURL("pages/tab_list.html"),
      windowId: 3,
    }]);
    await f.assertUnchanged();
  } finally {
    f.close();
  }
});

Deno.test("后台拿不到顶层文档时不能用前端提供的文档号补绑", async () => {
  const f = await fixture({ delayBind: true });
  try {
    assert.equal((await f.ctx.ready).fullTextSource.documentId, "doc-1");
    f.state.doc = null;
    f.releaseBind();
    assert.equal((await f.ctx.whenOriginBindingReady()).ok, false);
    assert.equal((await f.write()).code, "SOURCE_CHANGED");
    assert.equal(f.state.probes, 0);
    await f.assertUnchanged();
  } finally {
    f.close();
  }
});

Deno.test("初始窗口与后台不符时拒绝绑定，文档号相同也不放行", async () => {
  const f = await fixture({ delayBind: true });
  try {
    await f.ctx.ready;
    const message = { handler: "browserToolbox.tabListOrigin", action: "bind", tabId: 7 };
    const initialPage = { windowId: 4, documentId: "doc-1" };
    const extra = await dispatch({ ...message, initialPage: { ...initialPage, url: origin } });
    assert.equal(extra.code, "INVALID_OPTIONS");
    assert.equal((await dispatch({ ...message, initialPage })).code, "SOURCE_CHANGED");
    f.releaseBind();
    assert.equal((await f.ctx.whenOriginBindingReady()).ok, false);
    assert.equal((await f.write()).code, "SOURCE_CHANGED");
    await f.assertUnchanged();
  } finally {
    f.close();
  }
});

Deno.test("过期绑定不能继续写入或启动页面动作，销毁后的前端也不复用绑定", async () => {
  const f = await fixture();
  const now = Date.now;
  try {
    const proof = await f.ctx.whenOriginBindingReady();
    assert.equal(proof.ok, true);
    assert(proof.expires > now());
    assert.equal(await f.ctx.readyForPageAction(), true);
    Date.now = () => proof.expires;
    assert.equal((await f.ctx.whenOriginBindingReady()).ok, false);
    assert.equal((await f.write()).code, "SOURCE_CHANGED");
    assert.equal(await f.ctx.readyForPageAction(), false);
    Date.now = now;
    f.ctx.destroy();
    assert.equal((await f.ctx.whenOriginBindingReady()).ok, false);
    await f.assertUnchanged();
  } finally {
    Date.now = now;
    f.close();
  }
});

Deno.test("读取设置时切走再切回，不能返回可写的过时站点状态", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.ctx.whenOriginBindingReady()).ok, true);
    const read = f.writer.read.bind(f.writer);
    f.writer.read = async (...args) => {
      const snapshot = await read(...args);
      f.api.tabs.onActivated.fire({ tabId: 8, windowId: 3 });
      f.api.tabs.onActivated.fire({ tabId: 7, windowId: 3 });
      return snapshot;
    };
    const state = await config("popupSiteState");
    assert.equal(state.value.canPersistToggle, false);
    assert.equal(state.value.code, "SOURCE_CHANGED");
    await f.assertUnchanged();
  } finally {
    f.close();
  }
});

const changes = [
  ["关闭原弹窗", (f) => f.state.popup = null],
  ["换成同地址的新弹窗", (f) => f.state.popup = "popup-2"],
  ["撤销主机权限", (f) => f.state.permitted = false, "RESTRICTED_PAGE"],
  ["无法查询主机权限", (f) => delete f.api.permissions.contains, "RESTRICTED_PAGE"],
  ["焦点离开原窗口", (f) => f.state.focused = false],
  ["标签不再活动", (f) => f.state.active = false],
  ["原窗口关闭", (f) => f.api.windows.onRemoved.fire(3)],
  ["顶层文档已替换", (f) => f.state.doc = "doc-2"],
  ["收到顶层导航事件", (f) => f.api.webNavigation.onCommitted.fire({ tabId: 7, frameId: 0 })],
  ["焦点离开又返回", (f) => {
    f.api.windows.onFocusChanged.fire(4);
    f.api.windows.onFocusChanged.fire(3);
  }],
  ["撤权后重新授权", (f) => {
    f.api.permissions.onRemoved.fire({ origins: [origin + "/*"] });
  }, "RESTRICTED_PAGE"],
  ["绑定已被领取", (f) => f.service.popups.get(sender.documentId).claimed = true],
  ["原绑定已被清理", (f) => {
    clearTimeout(f.service.popups.get(sender.documentId).timer);
    f.service.popups.delete(sender.documentId);
  }],
  ["绑定到期", (f) => f.service.popups.get(sender.documentId).expires = Date.now()],
];

for (const [name, change, code = "SOURCE_CHANGED"] of changes) {
  Deno.test(`P1-B 第二次页面探测等待期间${name}，零持久写入`, async () => {
    const f = await fixture();
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    try {
      await f.ctx.ready;
      assert.equal((await f.ctx.whenOriginBindingReady())?.ok, true);
      f.state.probe = async (n) => {
        if (n !== 2) return;
        entered.resolve();
        await resume.promise;
      };
      const writing = f.write();
      await Promise.race([entered.promise, writing]);
      assert.equal(f.state.probes, 2);
      change(f);
      resume.resolve();
      const result = await writing;
      assert.equal(result.ok, false);
      assert.equal(result.code, code);
      await f.assertUnchanged();
    } finally {
      resume.resolve();
      f.close();
    }
  });
}

Deno.test("慢绑定成功后仅允许三个写入字段，可停用并恢复，来源复核不消费标签凭据", async () => {
  const f = await fixture({ delayBind: true });
  try {
    const binding = f.ctx.whenOriginBindingReady();
    await f.ctx.ready;
    assert(f.ctx.hasValidSource());
    assert(f.ctx.hasFullTextSource());
    assert.deepEqual(await f.ctx.getMarkdownBinding(), { ok: true });
    assert.equal(f.service.popups.size, 0);
    f.releaseBind();
    assert.equal((await binding)?.ok, true);
    assert.equal((await config("popupSiteState")).value.canPersistToggle, true);
    for (const action of ["commit", "import", "restore-import-backup"]) {
      assert.equal((await config(action)).code, "PERMISSION_DENIED");
    }
    assert.equal((await f.write({ documentId: "doc-1" })).code, "INVALID_CONFIGURATION");
    assert.equal((await f.write({ tabId: 7 })).code, "INVALID_CONFIGURATION");
    const request = {
      handler: "browserToolbox.configuration",
      action: "setPopupSiteEnabled",
      input: f.input,
    };
    assert.equal(
      (await dispatch({ ...request, documentId: "doc-1" })).code,
      "INVALID_CONFIGURATION",
    );
    for (
      const fake of [
        { ...sender, frameId: 1 },
        { ...sender, tab: { id: 7 } },
        { ...sender, url: chrome.runtime.getURL("pages/mouse_options.html") },
      ]
    ) {
      assert.equal((await dispatch(request, fake)).code, "PERMISSION_DENIED");
    }
    await f.assertUnchanged();
    const readRules = async () => (await f.writer.read()).toolboxSource.value.siteRules;
    const before = await readRules();
    const disabled = await f.write();
    assert.equal(disabled.ok, true);
    assert.equal(disabled.value.enabled, false);
    assert.match(disabled.value.createdRuleId, /^popup-site-/);
    assert.deepEqual(await readRules(), [
      ...before,
      {
        id: disabled.value.createdRuleId,
        enabled: false,
        matchType: "glob",
        pattern: origin + "/*",
        modules: {},
      },
    ]);
    const restored = await f.write({ enabled: true, expectedRevision: disabled.value.revision });
    assert.equal(restored.ok, true);
    assert.equal(restored.value.removedRuleId, disabled.value.createdRuleId);
    assert.deepEqual(await readRules(), before);
    assert.deepEqual(f.commits, [f.input.expectedRevision + 1, f.input.expectedRevision + 2]);
    assert(!f.service.popups.get(sender.documentId).claimed);
  } finally {
    f.close();
  }
});
