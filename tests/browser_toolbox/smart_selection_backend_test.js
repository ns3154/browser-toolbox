// SPDX-License-Identifier: GPL-3.0-or-later
import "../unit_tests/test_chrome_stubs.js";
import "../../lib/browser_toolbox/value_utils.js";
import "../../lib/browser_toolbox/tools/tool_contract.js";
import "../../lib/browser_toolbox/tools/tool_registry.js";
import "../../lib/browser_toolbox/command_invocation.js";
import "../../lib/browser_toolbox/tools/smart_selection.js";
import "../../lib/browser_toolbox/tools/selection_quote.js";
import "../../background_scripts/browser_toolbox/tool_input_token_store.js";
import "../../background_scripts/browser_toolbox/tool_launcher.js";
import { SmartSelectionCoordinator } from "../../background_scripts/browser_toolbox/smart_selection_coordinator.js";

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

function fixture() {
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
