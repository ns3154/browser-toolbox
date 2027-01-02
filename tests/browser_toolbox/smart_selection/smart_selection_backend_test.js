// SPDX-License-Identifier: GPL-3.0-or-later
import "../../unit_tests/test_chrome_stubs.js";
import "../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../lib/browser_toolbox/tools/smart_selection.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";
import "../../../background_scripts/browser_toolbox/tools/tool_input_token_store.js";
import "../../../background_scripts/browser_toolbox/tools/tool_launcher.js";
import { SmartSelectionCoordinator } from "../../../background_scripts/browser_toolbox/smart_selection/smart_selection_coordinator.js";

const assert = (value, message = "断言失败") => {
  if (!value) throw new Error(message);
};
const equal = (actual, expected) =>
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `预期 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`,
  );
const rejected = async (fn, code) => {
  try {
    await fn();
  } catch (error) {
    equal(error.code, code);
    return;
  }
  throw new Error(`应拒绝 ${code}`);
};

function fixture(installEvents) {
  const source = {
    id: 7,
    windowId: 3,
    incognito: false,
    url: "https://example.test/doc?token=hidden&view=1",
    title: "hidden",
    active: true,
    status: "complete",
    index: 0,
  };
  const sender = {
    id: "extension",
    tab: { ...source },
    frameId: 0,
    documentId: "source-doc",
    url: source.url,
  };
  const identity = { documentId: "source-doc", runtimeEpoch: 1, incognito: false };
  const tabs = new Map([[source.id, source]]);
  const searches = [];
  const updates = [];
  let focused = true;
  let settings = {
    tools: { enabled: true, smartSelection: { enabled: true } },
    effectiveModules: { enabled: true, smartSelection: true },
  };
  let frames = { 7: { documentId: "source-doc", url: source.url, documentLifecycle: "active" } };
  const api = {
    runtime: { id: "extension", getURL: (path) => `chrome-extension://extension/${path}` },
    windows: { get: async () => ({ focused }) },
    webNavigation: { getFrame: async ({ tabId }) => frames[tabId] || null },
    search: { query: async (query) => searches.push(query) },
    tabs: {
      get: async (id) => tabs.get(id),
      create: async (input) => {
        const item = {
          id: 42,
          windowId: input.windowId,
          incognito: false,
          url: input.url,
          active: false,
          index: input.index,
        };
        tabs.set(item.id, item);
        return item;
      },
      update: async (id, input) => {
        updates.push({ id, ...input });
        Object.assign(tabs.get(id), input);
      },
      remove: async (id) => tabs.delete(id),
    },
  };
  const authority = {
    role: (value) =>
      value.id === "extension" && value.url?.startsWith("https://") ? "content" : "untrusted",
    verify: async (id, value) => {
      if (
        id?.documentId !== value.documentId || id?.runtimeEpoch !== 1 ||
        id?.incognito !== value.tab.incognito
      ) {
        throw Object.assign(new Error("STALE_RUNTIME"), { code: "STALE_RUNTIME" });
      }
      return { frameId: 0 };
    },
    active: async (value) => {
      if (!value?.documentId || !tabs.has(value.tab?.id)) throw new Error("STALE_DOCUMENT");
      return { documentId: value.documentId };
    },
  };
  const storageValues = new Map();
  const storage = {
    get: async (key) =>
      key === null ? Object.fromEntries(storageValues) : { [key]: storageValues.get(key) },
    set: async (data) => {
      for (const [key, value] of Object.entries(data)) {
        storageValues.set(key, structuredClone(value));
      }
    },
    remove: async (key) => {
      for (const item of Array.isArray(key) ? key : [key]) storageValues.delete(item);
    },
  };
  const tokenStore = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage);
  const launcher = { open: async () => ({ ok: false, code: "PERMISSION_DENIED" }) };
  installEvents?.(api);
  const coordinator = new SmartSelectionCoordinator({
    api,
    authority,
    tokenStore,
    launcher,
    timeout: 30,
    repository: { ensureLoaded: async () => {}, getEffectiveSettings: () => settings },
  });
  const session = { alive: true, binding: null, seen: new Set(), committed: new Set() };
  const request = (action, extra = {}) => ({
    id: crypto.randomUUID(),
    action,
    selectionId: "selection",
    generation: 1,
    identity,
    text: "  123\n",
    ...extra,
  });
  return {
    coordinator,
    tokenStore,
    storageValues,
    session,
    sender,
    identity,
    source,
    tabs,
    searches,
    updates,
    api,
    authority,
    launcher,
    request,
    setSettings: (next) => settings = next,
    setFocused: (next) => focused = next,
    setFrames: (next) => frames = next,
  };
}

Deno.test("划词来源由浏览器身份和设置核验并清理敏感网址及标题", async () => {
  const f = fixture();
  const result = await f.coordinator.handle(f.session, f.sender, f.request("source"));
  assert(result.ok && result.title === "example.test");
  equal(result.url, "https://example.test/doc?view=1");
  equal(result.searchEngine, "browser-default");
  assert(result.changed && result.omitted === null);
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("source", { text: "其他" })),
    "STALE_SELECTION",
  );
  f.setSettings({
    tools: { enabled: false },
    effectiveModules: { enabled: true, smartSelection: true },
  });
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("source")),
    "TOOLS_DISABLED",
  );
});

Deno.test("划词搜索必须二次确认且只调用默认引擎，不改来源页面", async () => {
  const f = fixture();
  await f.coordinator.handle(f.session, f.sender, f.request("source"));
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("search")),
    "PERMISSION_DENIED",
  );
  equal(f.searches.length, 0);
  const prepared = await f.coordinator.handle(f.session, f.sender, f.request("prepareSearch"));
  equal(prepared.text, "  123\n");
  const searched = await f.coordinator.handle(
    f.session,
    f.sender,
    f.request("search", { confirmation: prepared.confirmation }),
  );
  equal(f.searches, [{ text: "  123\n", tabId: 42 }]);
  equal(f.updates.length, 0);
  await f.coordinator.activateSearch(searched.activation);
  equal(f.updates, [{ id: 42, active: true }]);
  equal(f.source.url, "https://example.test/doc?token=hidden&view=1");
  await rejected(
    () =>
      f.coordinator.handle(
        f.session,
        f.sender,
        f.request("search", { confirmation: prepared.confirmation }),
      ),
    "RESULT_UNKNOWN",
  );
});

Deno.test("搜索提交后切走来源不抢回窗口，也不删除已提交的结果页", async () => {
  const f = fixture();
  await f.coordinator.handle(f.session, f.sender, f.request("source"));
  const prepared = await f.coordinator.handle(f.session, f.sender, f.request("prepareSearch"));
  f.api.search.query = async (query) => {
    f.searches.push(query);
    f.source.active = false;
  };
  await rejected(
    () =>
      f.coordinator.handle(
        f.session,
        f.sender,
        f.request("search", { confirmation: prepared.confirmation }),
      ),
    "RESULT_UNKNOWN",
  );
  equal(f.searches.length, 1);
  assert(f.tabs.has(42));
  equal(f.updates.length, 0);
});

Deno.test("敏感内容和浏览器不支持搜索时不生成确认也不联网", async () => {
  const f = fixture();
  const text = "token=0123456789abcdef0123456789abcdef";
  const source = await f.coordinator.handle(f.session, f.sender, f.request("source", { text }));
  assert(source.sensitive && source.url === null);
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("prepareSearch", { text })),
    "PERMISSION_DENIED",
  );
  const another = fixture();
  delete another.api.search;
  await another.coordinator.handle(another.session, another.sender, another.request("source"));
  await rejected(
    () =>
      another.coordinator.handle(another.session, another.sender, another.request("prepareSearch")),
    "SEARCH_UNAVAILABLE",
  );
  equal(f.searches.length, 0);
});

Deno.test("过期代次、子框架、失焦、刷新和无痕串页均拒绝动作", async () => {
  const f = fixture();
  await f.coordinator.handle(f.session, f.sender, f.request("source"));
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("source", { generation: 2 })),
    "STALE_SELECTION",
  );
  await rejected(
    () => f.coordinator.handle(f.session, { ...f.sender, frameId: 1 }, f.request("source")),
    "PERMISSION_DENIED",
  );
  f.setFocused(false);
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("source")),
    "SOURCE_CHANGED",
  );
  f.setFocused(true);
  f.setFrames({ 7: { documentId: "new-doc", url: f.source.url } });
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("source")),
    "SOURCE_CHANGED",
  );
  f.setFrames({ 7: { documentId: "source-doc", url: f.source.url } });
  f.source.incognito = true;
  await rejected(
    () => f.coordinator.handle(f.session, f.sender, f.request("source")),
    "SOURCE_CHANGED",
  );
});

Deno.test("完整工具白名单、目标文档、回执及重复调用", async () => {
  const f = fixture();
  await f.coordinator.handle(f.session, f.sender, f.request("source"));
  await rejected(
    () =>
      f.coordinator.handle(f.session, f.sender, f.request("openTool", { toolId: "page.markdown" })),
    "INVALID_OPTIONS",
  );
  let receiver;
  let tokenValue;
  f.launcher.open = async (toolId, options) => {
    tokenValue = options.token;
    const target = { tabId: 42, windowId: 3, incognito: false };
    await f.tokenStore.bindTarget(tokenValue, target);
    options.onBound(target);
    await options.beforeNavigate();
    const url =
      `chrome-extension://extension/pages/tools/index.html?tool=${toolId}&source=selection&inputToken=${tokenValue}`;
    f.tabs.set(42, { id: 42, windowId: 3, incognito: false, url, active: false });
    receiver = {
      id: "extension",
      tab: { id: 42, windowId: 3, incognito: false },
      frameId: 0,
      documentId: "tool-doc",
      url,
    };
    const wrong = { ...receiver, tab: { ...receiver.tab, incognito: true } };
    const unauthorized = await f.tokenStore.consume(
      tokenValue,
      toolId,
      "selection",
      (v) => f.coordinator.authorizeInput(tokenValue, v, wrong),
    );
    equal(unauthorized, null);
    const consumed = await f.tokenStore.consume(
      tokenValue,
      toolId,
      "selection",
      (v) => f.coordinator.authorizeInput(tokenValue, v, receiver),
    );
    equal(consumed.input, "  123\n");
    f.coordinator.received(tokenValue, receiver);
    assert(await f.coordinator.acknowledge(tokenValue, receiver));
    return { ok: true };
  };
  const result = await f.coordinator.handle(
    f.session,
    f.sender,
    f.request("openTool", { toolId: "time.convert" }),
  );
  assert(result.ok && result.activation);
  equal(await f.tokenStore.consume(tokenValue, "time.convert", "selection"), null);
  await rejected(
    () =>
      f.coordinator.handle(f.session, f.sender, f.request("openTool", { toolId: "time.convert" })),
    "RESULT_UNKNOWN",
  );
  f.source.active = false;
  await rejected(() => f.coordinator.activateReceived(result.activation), "SOURCE_CHANGED");
  equal(f.updates.length, 0);
});

Deno.test("来源断连或后台重启后残留划词令牌无法领取", async () => {
  const f = fixture();
  const token = await f.tokenStore.put({
    toolId: "time.convert",
    input: "x",
    smartSelection: true,
  });
  await f.tokenStore.bindTarget(token, { tabId: 42, windowId: 3, incognito: false });
  const url =
    `chrome-extension://extension/pages/tools/index.html?tool=time.convert&source=selection&inputToken=${token}`;
  f.tabs.set(42, { id: 42, windowId: 3, incognito: false, url });
  const receiver = {
    id: "extension",
    tab: { id: 42, windowId: 3, incognito: false },
    frameId: 0,
    documentId: "d",
    url,
  };
  const consumed = await f.tokenStore.consume(
    token,
    "time.convert",
    "selection",
    (value) => f.coordinator.authorizeInput(token, value, receiver),
  );
  equal(consumed, null);
});

Deno.test("接收回执丢失时删除令牌并拒绝重新开页", async () => {
  const f = fixture();
  await f.coordinator.handle(f.session, f.sender, f.request("source"));
  let opens = 0;
  f.launcher.open = async (_toolId, options) => {
    opens++;
    const target = { tabId: 42, windowId: 3, incognito: false };
    await f.tokenStore.bindTarget(options.token, target);
    options.onBound(target);
    await options.beforeNavigate();
    return { ok: true };
  };
  await rejected(
    () =>
      f.coordinator.handle(f.session, f.sender, f.request("openTool", { toolId: "time.convert" })),
    "RESULT_UNKNOWN",
  );
  equal(f.storageValues.size, 0);
  await rejected(
    () =>
      f.coordinator.handle(f.session, f.sender, f.request("openTool", { toolId: "time.convert" })),
    "RESULT_UNKNOWN",
  );
  equal(opens, 1);
});

Deno.test("端口断连取消进行中的工作台授权，伪造组件不得连接", async () => {
  const f = fixture();
  let messageListener, disconnectListener, disconnected = false;
  const responses = [];
  const port = {
    name: "browser-toolbox.smart-selection.v1",
    sender: f.sender,
    onMessage: { addListener: (fn) => messageListener = fn },
    onDisconnect: { addListener: (fn) => disconnectListener = fn },
    postMessage: (value) => responses.push(value),
    disconnect: () => disconnected = true,
  };
  assert(f.coordinator.connect(port));
  messageListener(f.request("source"));
  for (let i = 0; i < 30 && !responses.length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert(responses[0]?.ok);
  let entered;
  const started = new Promise((resolve) => entered = resolve);
  let release;
  const paused = new Promise((resolve) => release = resolve);
  f.launcher.open = async (_toolId, options) => {
    entered();
    await paused;
    await options.beforeNavigate();
    return { ok: true };
  };
  messageListener(f.request("openTool", { toolId: "time.convert" }));
  await started;
  disconnectListener();
  release();
  await new Promise((resolve) => setTimeout(resolve, 5));
  equal(f.storageValues.size, 0);
  equal(responses.length, 1);
  f.coordinator.connect({
    ...port,
    sender: {
      ...f.sender,
      url: "chrome-extension://extension/pages/smart_selection_page.html",
      frameId: 2,
    },
  });
  assert(disconnected);
});

Deno.test("搜索提交前目标被移动、激活或导航时不发送也不删除", async () => {
  const changes = [
    { windowId: 4 },
    { index: 9 },
    { active: true },
    { incognito: true },
    { url: "https://example.test/user-page" },
    { pendingUrl: "https://example.test/pending" },
    { url: "https://example.test/user-page", pendingUrl: "about:blank" },
  ];
  for (const change of changes) {
    for (const sourceLost of [false, true]) {
      const f = fixture();
      await f.coordinator.handle(f.session, f.sender, f.request("source"));
      const prepared = await f.coordinator.handle(f.session, f.sender, f.request("prepareSearch"));
      const create = f.api.tabs.create;
      f.api.tabs.create = async (options) => {
        const created = await create(options);
        const original = { ...created };
        Object.assign(f.tabs.get(created.id), change);
        if (sourceLost) f.source.active = false;
        return original;
      };
      await rejected(
        () =>
          f.coordinator.handle(
            f.session,
            f.sender,
            f.request("search", { confirmation: prepared.confirmation }),
          ),
        "SOURCE_CHANGED",
      );
      equal(f.searches.length, 0);
      equal(f.updates.length, 0);
      assert(f.tabs.has(42), "用户接管的标签不能被回收");
    }
  }
});

Deno.test("搜索取消前目标仍是原地空白时允许回收", async () => {
  const f = fixture();
  await f.coordinator.handle(f.session, f.sender, f.request("source"));
  const prepared = await f.coordinator.handle(f.session, f.sender, f.request("prepareSearch"));
  const create = f.api.tabs.create;
  f.api.tabs.create = async (options) => {
    const created = await create(options);
    f.source.active = false;
    return { ...created };
  };
  await rejected(
    () =>
      f.coordinator.handle(
        f.session,
        f.sender,
        f.request("search", { confirmation: prepared.confirmation }),
      ),
    "SOURCE_CHANGED",
  );
  equal(f.searches.length, 0);
  assert(!f.tabs.has(42), "未使用的空白标签应回收");
});

Deno.test("工具导航前目标被移动、激活或导航时不覆盖也不删除", async () => {
  const oldGetURL = chrome.runtime.getURL;
  const oldRepository = globalThis.BrowserToolboxSettingsRepositoryInstance;
  const oldStore = globalThis.BrowserToolboxToolInputTokenStoreInstance;
  chrome.runtime.getURL = (file) => `chrome-extension://extension/${file}`;
  globalThis.BrowserToolboxSettingsRepositoryInstance = {
    ensureLoaded: async () => ({ tools: { enabled: true } }),
  };
  try {
    for (
      const change of [
        { windowId: 4 },
        { index: 9 },
        { active: true },
        { incognito: true },
        { url: "https://example.test/user-page" },
        { pendingUrl: "https://example.test/pending" },
        { url: "https://example.test/user-page", pendingUrl: "about:blank" },
      ]
    ) {
      const original = {
        id: 42,
        windowId: 3,
        index: 4,
        incognito: false,
        active: false,
        url: "about:blank",
      };
      const current = { ...original };
      const updated = [], removed = [], discarded = [];
      globalThis.BrowserToolboxToolInputTokenStoreInstance = {
        bindTarget: async () => true,
        discard: async (value) => discarded.push(value),
      };
      const tabs = {
        create: async () => ({ ...original }),
        get: async () => ({ ...current }),
        update: async (...args) => updated.push(args),
        remove: async (id) => removed.push(id),
      };
      const launcher = new BrowserToolboxToolLauncher.ToolLauncher({ tabs });
      let failed = false;
      try {
        await launcher.open("time.convert", {
          token: "a".repeat(32),
          source: "selection",
          tab: { id: 7, windowId: 3, incognito: false, index: 3 },
          beforeNavigate: async () => Object.assign(current, change),
        });
      } catch (error) {
        failed = error.message === "TARGET_CHANGED";
      }
      assert(failed, "被接管目标必须拒绝导航");
      equal(updated, []);
      equal(removed, []);
      equal(discarded.length, 1);
    }
  } finally {
    chrome.runtime.getURL = oldGetURL;
    globalThis.BrowserToolboxSettingsRepositoryInstance = oldRepository;
    globalThis.BrowserToolboxToolInputTokenStoreInstance = oldStore;
  }
});

Deno.test("普通工具和未接管的选区工具仍能正常打开", async () => {
  const oldGetURL = chrome.runtime.getURL;
  const oldRepository = globalThis.BrowserToolboxSettingsRepositoryInstance;
  const oldStore = globalThis.BrowserToolboxToolInputTokenStoreInstance;
  chrome.runtime.getURL = (file) => `chrome-extension://extension/${file}`;
  globalThis.BrowserToolboxSettingsRepositoryInstance = {
    ensureLoaded: async () => ({ tools: { enabled: true } }),
  };
  let bound = 0, discarded = 0;
  globalThis.BrowserToolboxToolInputTokenStoreInstance = {
    bindTarget: async () => {
      bound++;
      return true;
    },
    discard: async () => discarded++,
  };
  try {
    const blank = {
      id: 42,
      windowId: 3,
      index: 4,
      incognito: false,
      active: false,
      url: "about:blank",
    };
    const created = [], updated = [], removed = [];
    const tabs = {
      create: async (input) => {
        created.push(input);
        return { ...blank };
      },
      get: async () => ({ ...blank }),
      update: async (...args) => updated.push(args),
      remove: async (id) => removed.push(id),
    };
    const launcher = new BrowserToolboxToolLauncher.ToolLauncher({ tabs });
    const tab = { id: 7, windowId: 3, index: 3, incognito: false };
    assert((await launcher.open("time.convert", { source: "action", tab })).ok);
    assert(created[0].url.includes("tool=time.convert") && created[0].active);
    assert(
      (await launcher.open("time.convert", { source: "selection", token: "a".repeat(32), tab })).ok,
    );
    equal(bound, 1);
    equal(updated.length, 1);
    assert(updated[0][1].url.includes("tool=time.convert") && updated[0][1].active);
    equal(removed, []);
    equal(discarded, 0);
    let canceled = false;
    try {
      await launcher.open("time.convert", {
        source: "selection",
        token: "b".repeat(32),
        tab,
        beforeNavigate: async () => {
          throw new Error("CANCELLED");
        },
      });
    } catch (error) {
      canceled = error.message === "CANCELLED";
    }
    assert(canceled);
    equal(removed, [42]);
    equal(discarded, 1);
  } finally {
    chrome.runtime.getURL = oldGetURL;
    globalThis.BrowserToolboxSettingsRepositoryInstance = oldRepository;
    globalThis.BrowserToolboxToolInputTokenStoreInstance = oldStore;
  }
});

Deno.test("无痕工作台只返回当前私有会话的一次性授权，不创建标签或令牌", async () => {
  const f = fixture();
  f.source.incognito = true;
  f.sender.tab.incognito = true;
  f.identity.incognito = true;
  f.api.tabs.create = async () => { throw new Error("不能创建标签"); };
  f.tokenStore.put = async () => { throw new Error("不能持久化令牌"); };
  f.launcher.open = async () => { throw new Error("不能调用顶层工具启动器"); };
  await f.coordinator.handle(f.session, f.sender, f.request("source"));
  await rejected(() => f.coordinator.handle(f.session, f.sender,
    f.request("openTool", { toolId: "page.markdown" })), "INVALID_OPTIONS");
  const result = await f.coordinator.handle(f.session, f.sender,
    f.request("openTool", { toolId: "json.format" }));
  assert(result.ok && result.embedded === true && result.toolId === "json.format");
  assert(/^[a-f0-9-]{36}$/.test(result.receiptId));
  equal(f.storageValues.size, 0);
  equal(f.tabs.size, 1);
  await rejected(() => f.coordinator.handle(f.session, f.sender,
    f.request("openTool", { toolId: "json.format" })), "RESULT_UNKNOWN");
});

// 用真实协调器、启动器和令牌存储，只控制浏览器快照与事件到达顺序。
function delayedBlank() {
  const listeners = [];
  function event() {
    const set = new Set();
    listeners.push(set);
    return {
      addListener: (fn) => set.add(fn),
      removeListener: (fn) => set.delete(fn),
      fire: (...args) => [...set].forEach((fn) => fn(...args)),
    };
  }
  const f = fixture((api) => {
    for (const name of [
      "onActivated", "onUpdated", "onMoved", "onDetached", "onAttached", "onRemoved", "onReplaced",
      "onHighlighted",
    ]) api.tabs[name] = event();
    api.windows.onFocusChanged = event();
    api.permissions = { onRemoved: event() };
    api.webNavigation.onCommitted = event();
    api.webNavigation.onBeforeNavigate = event();
  });
  const { api } = f;
  const initial = listeners.map((set) => set.size);
  const blank = {
    id: 42, windowId: 3, incognito: false, index: 1, active: false, pinned: false,
    discarded: false, status: "loading", url: "", pendingUrl: "about:blank",
  };
  const calls = { created: 0, read: 0, removed: 0, verified: 0 };
  const verify = f.authority.verify;
  f.authority.verify = async (...args) => {
    calls.verified++;
    return await verify(...args);
  };
  api.tabs.create = async (options) => {
    equal(options, { url: "about:blank", active: false, windowId: 3, index: 1 });
    calls.created++;
    f.tabs.set(blank.id, blank);
    return { ...blank };
  };
  const firstRead = Promise.withResolvers();
  api.tabs.get = async (id) => {
    if (id === blank.id) {
      calls.read++;
      firstRead.resolve();
    }
    return { ...f.tabs.get(id) };
  };
  api.tabs.remove = async (id) => {
    equal(id, blank.id);
    calls.removed++;
    f.tabs.delete(id);
  };
  const commit = (documentId = "first") => {
    Object.assign(blank, { url: "about:blank", status: "complete" });
    delete blank.pendingUrl;
    api.webNavigation.onCommitted.fire({ tabId: blank.id, frameId: 0, url: blank.url, documentId });
    api.tabs.onUpdated.fire(blank.id, { status: "complete", url: blank.url }, { ...blank });
  };
  const search = async () => {
    const handle = (request) => f.coordinator.handle(f.session, f.sender, request);
    await handle(f.request("source"));
    const { confirmation } = await handle(f.request("prepareSearch"));
    return await handle(f.request("search", { confirmation }));
  };
  const released = () => listeners.every((set, i) => set.size === initial[i]);
  return { ...f, blank, calls, firstRead: firstRead.promise, commit, search, released };
}

async function withRealLauncher(f, run) {
  const oldGetURL = chrome.runtime.getURL;
  const oldRepository = globalThis.BrowserToolboxSettingsRepositoryInstance;
  const oldStore = globalThis.BrowserToolboxToolInputTokenStoreInstance;
  chrome.runtime.getURL = f.api.runtime.getURL;
  globalThis.BrowserToolboxSettingsRepositoryInstance = {
    ensureLoaded: async () => ({ tools: { enabled: true } }),
    getEffectiveSettings: f.coordinator.repository.getEffectiveSettings,
  };
  globalThis.BrowserToolboxToolInputTokenStoreInstance = f.tokenStore;
  try {
    const launcher = new BrowserToolboxToolLauncher.ToolLauncher({ tabs: f.api.tabs, api: f.api });
    f.coordinator.launcher = launcher;
    await run(launcher);
  } finally {
    chrome.runtime.getURL = oldGetURL;
    globalThis.BrowserToolboxSettingsRepositoryInstance = oldRepository;
    globalThis.BrowserToolboxToolInputTokenStoreInstance = oldStore;
  }
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

Deno.test("首次空白提交后复核来源，只发送一次已确认的搜索", async () => {
  const f = delayedBlank();
  const search = f.search().catch((error) => ({ code: error.code }));
  await f.firstRead;
  await nextTask();
  equal(f.searches.length, 0);
  const before = f.calls.verified;
  f.commit();
  const result = await search;
  assert(result.ok, "首次空白尚未提交导致搜索被拒");
  assert(f.calls.verified >= before + 2, "提交后、搜索前和搜索后均需重新核实来源");
  equal(f.searches, [{ text: "  123\n", tabId: 42 }]);
  equal([f.calls.created, f.calls.removed, f.updates.length], [1, 0, 0]);
  assert(f.released());
});

Deno.test("首次空白提交后工作台复核来源，只绑定及导航一次", async () => {
  const f = delayedBlank();
  await withRealLauncher(f, async (launcher) => {
    let bound = 0, verified = 0;
    const token = await f.tokenStore.put({ toolId: "text.diff", input: "" });
    const open = launcher.open("text.diff", {
      tab: f.source, token, source: "selection", active: false,
      onBound: () => bound++,
      beforeNavigate: () => verified++,
    }).catch(() => null);
    await f.firstRead;
    await nextTask();
    equal(f.updates.length, 0);
    const before = verified;
    f.commit();
    assert((await open)?.ok, "首次空白尚未提交导致工作台导航被拒");
    assert(verified > before);
    equal([bound, f.calls.created, f.calls.removed, f.updates.length], [1, 1, 0, 1]);
    assert(f.updates[0].active === false && f.updates[0].url.includes("tool=text.diff"));
    assert(f.released());
  });
});

Deno.test("首次空白提交前撤销工具交接，撤销令牌后只回收原地空白标签", async () => {
  const f = delayedBlank();
  await withRealLauncher(f, async (launcher) => {
    const token = await f.tokenStore.put({ toolId: "time.convert", input: "1" });
    const open = launcher.open("time.convert", {
      tab: f.source, token, source: "selection", active: false,
      beforeNavigate: () => { throw new Error("CANCELLED"); },
    }).catch((error) => error.message);
    await f.firstRead;
    await nextTask();
    equal(f.calls.removed, 0);
    equal(f.storageValues.size, 0);
    f.commit();
    equal(await open, "CANCELLED");
    await nextTask();
    equal([f.calls.created, f.calls.removed, f.updates.length], [1, 1, 0]);
    assert(f.released());
  });
});

Deno.test("跨页对比从两个来源端口走到真实启动器，首次提交后仍须复核两侧原文", async () => {
  for (const changed of [false, true]) {
    const f = delayedBlank();
    const original = { ...f.source, id: 8, index: 2, url: "https://original.test/" };
    f.tabs.set(original.id, original);
    const frames = {
      7: { documentId: f.sender.documentId, url: f.source.url },
      8: { documentId: "original", url: original.url },
    };
    f.setFrames(frames);
    function connect(tab, text) {
      const { documentId } = frames[tab.id];
      const sender = { ...f.sender, documentId, url: tab.url, tab: { ...tab } };
      let receive, close, reply;
      assert(f.coordinator.connect({
        name: "browser-toolbox.smart-selection.v1",
        sender,
        onMessage: { addListener: (fn) => receive = fn },
        onDisconnect: { addListener: (fn) => close = fn },
        disconnect: () => close(),
        postMessage(message) {
          if (message.type === "verifyLocalSelection") {
            receive({ type: "localSelectionVerified", nonce: message.nonce, ok: true });
          } else reply(message);
        },
      }));
      return (action, extra) => new Promise((resolve) => {
        reply = resolve;
        receive(f.request(action, { identity: { ...f.identity, documentId }, text, ...extra }));
      });
    }
    await withRealLauncher(f, async () => {
      f.source.active = false;
      const left = connect(original, "左侧");
      assert((await left("source")).ok && (await left("markOriginal")).ok);
      original.active = false;
      f.source.active = true;
      const right = connect(f.source, "右侧");
      const { markId } = await right("source");
      assert(markId);
      const update = f.api.tabs.update;
      let received, acknowledged;
      f.api.tabs.update = async (id, options) => {
        await update(id, options);
        if (!options.url) return;
        const token = new URL(options.url).searchParams.get("inputToken");
        const sender = { ...f.sender, documentId: "receiver", tab: { ...f.blank }, url: options.url };
        const consumed = await f.tokenStore.consume(token, "text.diff", "selection",
          (value) => f.coordinator.authorizeInput(token, value, sender));
        received = await f.coordinator.received(token, sender, consumed);
        acknowledged = await f.coordinator.acknowledge(token, sender);
      };
      const compare = right("compareOriginal", { markId });
      await f.firstRead;
      await nextTask();
      assert(!received && !f.updates.length && f.storageValues.size === 1);
      if (changed) frames[8].documentId = "replaced";
      f.commit();
      const result = await compare;
      await nextTask();
      if (changed) {
        assert(!result.ok && result.code === "SOURCE_CHANGED" && !received && !acknowledged);
        equal([f.calls.removed, f.updates.length], [1, 0]);
      } else {
        assert(result.ok && acknowledged && received?.input.left === "左侧" &&
          received?.input.right === "右侧");
        equal([f.calls.removed, f.updates.length], [0, 2]);
        assert(f.updates[0].active === false && f.updates[1].active === true);
      }
      assert(!f.coordinator.pending.size && !f.coordinator.originals.size && !f.storageValues.size);
      assert(f.calls.created === 1 && f.released());
    });
  }
});

Deno.test("等待首次提交时记录所有接管，移回、切回、取消导航或重新空白均不能恢复归属", async () => {
  const changed = [
    ({ tabs }) => tabs.onMoved.fire(42),
    ({ tabs }) => tabs.onDetached.fire(42),
    ({ tabs }) => tabs.onAttached.fire(42),
    ({ tabs }) => tabs.onHighlighted.fire({ tabIds: [7, 42] }),
    ({ tabs }) => tabs.onRemoved.fire(42),
    ({ tabs }) => tabs.onReplaced.fire(43, 42),
    ({ tabs }) => tabs.onActivated.fire({ tabId: 42, windowId: 3 }),
    ({ tabs }) => tabs.onUpdated.fire(42, { pinned: true }),
    ({ tabs }) => tabs.onUpdated.fire(42, { discarded: true }),
    ({ tabs }) => tabs.onUpdated.fire(42, { frozen: true }),
    ({ tabs }) => tabs.onUpdated.fire(42, {}, { windowId: 9 }),
    ({ tabs }) => tabs.onUpdated.fire(42, {}, { incognito: true }),
    ({ tabs }) => tabs.onUpdated.fire(42, { url: "https://other.invalid/" }),
    ({ tabs }) => tabs.onUpdated.fire(42, { status: "loading" }, { pendingUrl: "https://other.invalid/" }),
    ({ webNavigation }) => webNavigation.onBeforeNavigate.fire({
      tabId: 42, frameId: 0, url: "https://other.invalid/",
    }),
    ({ webNavigation }) => webNavigation.onCommitted.fire({
      tabId: 42, frameId: 0, url: "about:blank", documentId: "replaced",
    }),
  ];
  for (const intervene of changed) {
    for (const stage of ["create", "wait", "cleanup"]) {
      const f = delayedBlank();
      if (stage === "create") {
        const create = f.api.tabs.create;
        f.api.tabs.create = async (options) => {
          const target = await create(options);
          intervene(f.api);
          f.commit();
          return target;
        };
      }
      const result = rejected(f.search, "SOURCE_CHANGED");
      if (stage !== "create") {
        await f.firstRead;
        await nextTask();
        if (stage === "cleanup") {
          f.api.windows.onFocusChanged.fire(-1);
          await nextTask();
          assert(f.calls.read >= 2);
        }
        intervene(f.api);
        f.api.tabs.onActivated.fire({ tabId: f.source.id, windowId: 3 });
        f.commit();
      }
      await result;
      equal([f.calls.created, f.calls.removed, f.searches.length, f.updates.length], [1, 0, 0, 0]);
      assert(f.tabs.has(f.blank.id) && f.released());
    }
  }
});

Deno.test("只有原地、未被接管且确在加载首次空白的目标允许等待，异常快照立即拒绝", async () => {
  for (const change of [
    { id: 404 }, { windowId: 4 }, { index: 2 }, { index: undefined }, { active: true },
    { incognito: true }, { pinned: true }, { discarded: true }, { frozen: true }, { highlighted: true },
    { status: "complete" }, { pendingUrl: undefined }, { pendingUrl: "https://other.invalid/" },
    { url: "https://other.invalid/" }, { url: "about:blank" },
  ]) {
    const f = delayedBlank();
    const get = f.api.tabs.get;
    f.api.tabs.get = async (id) => {
      const tab = await get(id);
      return id === f.blank.id && f.calls.read === 1 ? { ...tab, ...change } : tab;
    };
    const result = rejected(f.search, "SOURCE_CHANGED");
    await f.firstRead;
    await nextTask();
    const ended = f.released();
    f.commit();
    await result;
    assert(ended, "异常占位状态不能等待变回空白");
    equal([f.calls.read, f.calls.removed, f.searches.length], [1, 0, 0]);
  }
});

Deno.test("来源切走又返回、权限撤销、身份或设置变化时不再搜索，只回收未被使用的空白页", async () => {
  for (const mode of ["focus", "switch", "permission", "document", "disabled", "moved", "disconnect"]) {
    const f = delayedBlank();
    f.session.portController = new AbortController();
    const expected = mode === "disabled" ? "TOOLS_DISABLED"
      : mode === "disconnect" ? "CANCELLED" : "SOURCE_CHANGED";
    const result = rejected(f.search, expected);
    await f.firstRead;
    await nextTask();
    if (mode === "focus") f.api.windows.onFocusChanged.fire(-1);
    if (mode === "switch") f.api.tabs.onActivated.fire({ tabId: 99, windowId: 3 });
    if (mode === "permission") f.api.permissions.onRemoved.fire({});
    if (mode === "document") f.setFrames({});
    if (mode === "disabled") f.setSettings({ tools: { enabled: false } });
    if (mode === "moved") f.api.tabs.onMoved.fire(f.source.id);
    if (mode === "disconnect") {
      f.session.alive = false;
      f.session.portController.abort();
    }
    f.api.windows.onFocusChanged.fire(3);
    f.api.tabs.onActivated.fire({ tabId: f.source.id, windowId: 3 });
    f.commit();
    await result;
    equal([f.calls.created, f.calls.removed, f.searches.length], [1, 1, 0]);
    assert(f.released());
  }
});

Deno.test("读取目标时收到首次提交仍能观察到，来源复核在途的接管不能被旧快照覆盖", async () => {
  for (const taken of [false, true]) {
    const f = delayedBlank();
    const get = f.api.tabs.get, verify = f.authority.verify;
    f.api.tabs.get = async (id) => {
      const tab = await get(id);
      if (id === f.blank.id && f.calls.read === 1) f.commit();
      return tab;
    };
    f.authority.verify = async (...args) => {
      if (taken && f.calls.read) f.api.tabs.onMoved.fire(f.blank.id);
      return await verify(...args);
    };
    if (taken) await rejected(f.search, "SOURCE_CHANGED");
    else assert((await f.search()).ok);
    equal([f.calls.created, f.calls.removed, f.searches.length], [1, 0, taken ? 0 : 1]);
    assert(f.released());
  }
});

Deno.test("等待和回收都有固定期限，过期后的空白提交不能触发任何调用", async () => {
  const f = delayedBlank();
  const original = globalThis.setTimeout;
  const deadlines = [];
  try {
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms > 0) {
        deadlines.push(ms);
        return original(fn, 1, ...args);
      }
      return original(fn, ms, ...args);
    };
    await rejected(f.search, "SOURCE_CHANGED");
    assert(f.released());
    f.commit();
    await nextTask();
    equal(deadlines, [2000, 1000]);
    equal([f.calls.created, f.calls.removed, f.searches.length], [1, 0, 0]);
  } finally {
    globalThis.setTimeout = original;
  }
});

Deno.test("已提交的空白页又开始导航或创建位置不明，不得当作首次空白继续等待", async () => {
  for (const mode of ["returned", "completed", "unknown", "negative", "missing-flag"]) {
    const f = delayedBlank();
    const create = f.api.tabs.create;
    f.api.tabs.create = async (options) => {
      const created = await create(options);
      if (mode === "returned") {
        Object.assign(created, { status: "complete", url: "about:blank" });
        delete created.pendingUrl;
      }
      if (mode === "completed") f.api.tabs.onUpdated.fire(created.id, { status: "complete" });
      if (mode === "unknown") delete created.index;
      if (mode === "negative") created.index = f.blank.index = -1;
      if (mode === "missing-flag") delete created.discarded;
      return created;
    };
    const result = f.search().catch((error) => ({ code: error.code }));
    await nextTask();
    const ended = f.released();
    f.commit();
    equal((await result).code, "SOURCE_CHANGED");
    assert(ended && f.released(), mode);
    equal([f.calls.created, f.calls.removed, f.searches.length], [1, 0, 0]);
  }
});

Deno.test("缺少观察能力时不等待，读取失败或迟到时不得另取快照恢复归属", async () => {
  for (const mode of ["onMoved", "onHighlighted", "onBeforeNavigate", "rejected", "late"]) {
    const f = delayedBlank();
    if (mode === "onBeforeNavigate") delete f.api.webNavigation[mode];
    else if (mode.startsWith("on")) delete f.api.tabs[mode];
    const late = Promise.withResolvers();
    const original = globalThis.setTimeout;
    try {
      globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 2000 ? 10 : ms, ...args);
      const get = f.api.tabs.get;
      f.api.tabs.get = async (id) => {
        const tab = await get(id);
        if (f.blank.id === id && f.calls.read === 1 && !mode.startsWith("on")) {
          f.commit();
          if (mode === "late") return await late.promise;
          throw new Error("读取失败");
        }
        return tab;
      };
      const result = f.search().catch((error) => ({ code: error.code }));
      if (mode.startsWith("on")) {
        await nextTask();
        f.commit();
      }
      equal((await result).code, "SOURCE_CHANGED");
      late.resolve({ ...f.blank });
      await nextTask();
      equal([f.calls.created, f.calls.removed, f.searches.length], [1, 0, 0]);
      assert(f.calls.read <= 1 && f.released(), mode);
    } finally {
      globalThis.setTimeout = original;
    }
  }
});

Deno.test("派发后即使回执丢失也不再次提交或删除目标", async () => {
  for (const mode of ["search", "tool"]) {
    const f = delayedBlank();
    await withRealLauncher(f, async (launcher) => {
      const lost = async () => { throw new Error("回执丢失"); };
      f.api.search.query = (query) => {
        f.searches.push(query);
        return lost();
      };
      f.api.tabs.update = (id) => {
        f.updates.push(id);
        return lost();
      };
      const result = mode === "search" ? rejected(f.search, "RESULT_UNKNOWN") :
        launcher.open("text.diff", {
          tab: f.source, source: "selection", active: false,
          token: await f.tokenStore.put({ toolId: "text.diff", input: "" }),
          beforeNavigate: () => {},
        }).catch((error) => equal(error.message, "回执丢失"));
      await f.firstRead;
      f.commit();
      await result;
      equal([f.calls.created, f.calls.removed, f.searches.length + f.updates.length], [1, 0, 1]);
      assert(f.tabs.has(f.blank.id) && f.released() && !f.storageValues.size);
    });
  }
});

Deno.test("最后一次空白快照在途时停用划词或暂停来源，不派发搜索或工作台导航", async () => {
  for (const action of ["search", "openTool"]) {
    for (const mode of ["disabled", "paused"]) {
      const f = delayedBlank();
      const read = Promise.withResolvers(), release = Promise.withResolvers();
      const get = f.api.tabs.get;
      f.api.tabs.get = async (id) => {
        const item = await get(id);
        if (id === f.blank.id && f.calls.read === 2) {
          read.resolve();
          await release.promise;
        }
        return item;
      };
      await withRealLauncher(f, async () => {
        const handle = (request) => f.coordinator.handle(f.session, f.sender, request);
        const open = async () => {
          await handle(f.request("source"));
          return await handle(f.request("openTool", { toolId: "time.convert" }));
        };
        const result = (action === "search" ? f.search() : open()).catch((error) => error.code);
        await f.firstRead;
        f.commit();
        await read.promise;
        if (mode === "disabled") f.setSettings({ tools: { enabled: false } });
        else f.coordinator.paused = () => true;
        release.resolve();
        equal(await result, mode === "disabled" ? "TOOLS_DISABLED" : "STALE_RUNTIME");
        equal([f.searches.length, f.updates.length, f.calls.removed], [0, 0, 1]);
        assert(!f.storageValues.size && f.released());
      });
    }
  }
});

Deno.test("已确认搜索首次核实来源时收到撤权事件，或站点授权不可确认，均不派发", async () => {
  for (const mode of ["revoked", "denied", "unavailable"]) {
    const f = delayedBlank();
    f.commit();
    const handle = (request) => f.coordinator.handle(f.session, f.sender, request);
    await handle(f.request("source"));
    const { confirmation } = await handle(f.request("prepareSearch"));
    f.api.permissions.contains = async ({ origins }) => {
      equal(origins, ["https://example.test/*"]);
      if (mode === "unavailable") throw new Error("不可读");
      return mode !== "denied";
    };
    const get = f.api.windows.get;
    f.api.windows.get = async (id) => {
      if (mode === "revoked") f.api.permissions.onRemoved.fire({ origins: ["https://example.test/*"] });
      return await get(id);
    };
    await rejected(() => handle(f.request("search", { confirmation })), "PERMISSION_DENIED");
    equal([f.searches.length, f.updates.length], [0, 0]);
    assert(f.released());
  }
});

Deno.test("搜索结果激活前复核来源时，移窗、移回、导航或暂时切走均不抢焦点", async () => {
  for (const mode of ["window", "moved", "navigate", "pending", "highlight", "switch", "disabled", "normal"]) {
    const f = delayedBlank();
    f.commit();
    const { activation } = await f.search();
    const { tabs } = f.api;
    const get = tabs.get;
    let checked = false, fired = false;
    tabs.get = async (id) => {
      const item = await get(id);
      if (id === f.blank.id) checked = true;
      else if (checked && !fired) {
        fired = true;
        if (mode === "window") {
          tabs.onDetached.fire(f.blank.id);
          f.blank.windowId++;
          tabs.onAttached.fire(f.blank.id);
        }
        if (mode === "moved") {
          tabs.onMoved.fire(f.blank.id);
          tabs.onMoved.fire(f.blank.id);
        }
        if (mode === "navigate") tabs.onUpdated.fire(f.blank.id, { url: "https://other.invalid/" });
        if (mode === "pending") f.api.webNavigation.onBeforeNavigate.fire({
          tabId: f.blank.id, frameId: 0, url: "https://other.invalid/",
        });
        if (mode === "highlight") tabs.onHighlighted.fire({ tabIds: [f.source.id, f.blank.id] });
        if (mode === "switch") {
          tabs.onActivated.fire({ tabId: 99, windowId: f.source.windowId });
          tabs.onActivated.fire({ tabId: f.source.id, windowId: f.source.windowId });
        }
        if (mode === "disabled") f.setSettings({ tools: { enabled: false } });
      }
      return item;
    };
    const activate = () => f.coordinator.activateSearch(activation);
    if (mode === "disabled") await rejected(activate, "TOOLS_DISABLED");
    else await activate();
    assert(fired && f.released() && !f.coordinator.activating.size);
    equal([f.searches.length, f.calls.removed, f.updates.length], [1, 0, mode === "normal" ? 1 : 0]);
  }
});

Deno.test("原生右键不传复核回调时也只等首次提交，需原文档、原窗口、原权限和工具设置", async () => {
  for (const mode of ["normal", "reloaded", "background", "blur", "disabled", "revoked", "denied", "taken"]) {
    const f = delayedBlank();
    await withRealLauncher(f, async (launcher) => {
      const token = await f.tokenStore.put({ toolId: "json.format", input: "1", tabId: f.source.id });
      const result = launcher.open("json.format", {
        tab: { ...f.source }, source: "selection", token, notice: "",
      }).catch(() => ({ ok: false }));
      await f.firstRead;
      await nextTask();
      assert(!f.updates.length);
      if (mode === "reloaded") f.setFrames({ 7: { documentId: "new", url: f.source.url } });
      if (mode === "background") f.source.active = false;
      if (mode === "blur") f.setFocused(false);
      if (mode === "disabled") f.setSettings({ tools: { enabled: false } });
      if (mode === "revoked") f.api.permissions.onRemoved.fire({});
      if (mode === "denied") f.api.permissions.contains = async () => false;
      if (mode === "taken") f.api.tabs.onMoved.fire(f.blank.id);
      f.commit();
      const ok = mode === "normal";
      equal((await result).ok, ok);
      assert(f.released());
      equal([f.calls.created, f.updates.length, f.calls.removed], [1, ok ? 1 : 0, ok || mode === "taken" ? 0 : 1]);
      if (ok) assert(f.updates[0].active && f.updates[0].url.includes("tool=json.format"));
      else assert(!f.storageValues.size);
    });
  }
});
