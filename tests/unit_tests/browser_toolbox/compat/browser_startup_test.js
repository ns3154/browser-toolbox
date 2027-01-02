import "../../test_helper.js";
import "../../../../lib/browser_toolbox/runtime/browser_startup.js";

context("Browser startup navigation", () => {
  const api = () => globalThis.BrowserToolboxBrowserStartup;

  should("accept only bounded HTTP(S) URLs", () => {
    assert.isTrue(api().validateUrl("https://example.com/path").ok);
    assert.isTrue(api().validateUrl("http://localhost:3000/").ok);
    assert.isTrue(api().validateUrl("").ok);
    assert.isFalse(api().validateUrl("javascript:alert(1)").ok);
    assert.isFalse(api().validateUrl("file:///tmp/start.html").ok);
    assert.isFalse(api().validateUrl(" https://example.com").ok);
    assert.isFalse(api().validateUrl("https://example.com".repeat(200)).ok);
  });

  should("recognize ordinary browser new-tab URLs", () => {
    assert.isTrue(api().isNewTabUrl("chrome://newtab/"));
    assert.isTrue(api().isNewTabUrl("chrome://newtab"));
    assert.isTrue(api().isNewTabUrl("chrome://new-tab-page/"));
    assert.isTrue(api().isNewTabUrl("about:newtab"));
    assert.isFalse(api().isNewTabUrl("https://example.com"));
    assert.isTrue(api().isNewTabTab({ id: 7, url: "chrome://newtab/", incognito: false }));
    assert.isTrue(api().isNewTabTab({ id: 7, url: "chrome://new-tab-page/", incognito: false }));
    assert.isFalse(api().isNewTabTab({ id: 7, url: "chrome://newtab/", incognito: true }));
  });

  should("open one active tab in the focused normal window", async () => {
    const tabCalls = [];
    const windowCalls = [];
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async create(properties) {
          tabCalls.push(properties);
          return { id: 42 };
        },
      },
      windowsApi: {
        async getAll() {
          return [
            { id: 9, type: "normal", focused: true, incognito: false },
            { id: 10, type: "normal", focused: false, incognito: false },
            { id: 11, type: "normal", focused: true, incognito: true },
          ];
        },
        async create(properties) {
          windowCalls.push(properties);
          return { id: 12 };
        },
      },
    });

    const settings = { browserStartup: { enabled: true, url: "https://example.com" } };
    const result = await navigator.openConfiguredPage(settings);
    const repeated = await navigator.openConfiguredPage(settings);

    assert.equal({
      opened: true,
      mode: "tab",
      windowId: 9,
      tabId: 42,
      url: "https://example.com",
    }, result);
    assert.equal([{ windowId: 9, url: "https://example.com", active: true }], tabCalls);
    assert.equal([], windowCalls);
    assert.equal({ opened: false, reason: "already-handled" }, repeated);
  });

  should("create a normal window when no normal window is available", async () => {
    const created = [];
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async create() {
          throw new Error("不应打开标签页");
        },
      },
      windowsApi: {
        async getAll() {
          return [{ id: 3, type: "normal", focused: true, incognito: true }];
        },
        async create(properties) {
          created.push(properties);
          return { id: 4 };
        },
      },
    });

    const result = await navigator.openConfiguredPage({
      browserStartup: { enabled: true, url: "http://localhost:8080" },
    });

    assert.equal({
      opened: true,
      mode: "window",
      windowId: 4,
      url: "http://localhost:8080",
    }, result);
    assert.equal([{
      url: "http://localhost:8080",
      type: "normal",
      focused: true,
    }], created);
  });

  should("两个开关同时开启时复用启动窗口中的原生新标签页", async () => {
    const created = [], updated = [];
    const tab = { id: 7, windowId: 9, active: true, incognito: false, url: "chrome://newtab/" };
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { return [tab]; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update(id, properties) { updated.push({ id, properties }); Object.assign(tab, properties); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const result = await navigator.openConfiguredPage({
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" },
    });
    assert.isTrue(result.opened);
    assert.equal([], created);
    assert.equal([{ id: 7, properties: { url: "https://example.com" } }], updated);
  });

  should("新标签页已跳转后再启动时不创建第二个相同网址", async () => {
    const created = [], updated = [];
    const tab = { id: 7, windowId: 9, active: true, incognito: false, url: "chrome://newtab/" };
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { return [tab]; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update(id, properties) { updated.push({ id, properties }); Object.assign(tab, properties); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    await navigator.redirectNewTab(tab, settings);
    const result = await navigator.openConfiguredPage(settings);
    assert.isTrue(result.opened);
    assert.equal([], created);
    assert.equal(1, updated.length);
  });

  should("启动复用已恢复的相同网址并保留其他网页", async () => {
    const created = [], updated = [];
    const tabs = [
      { id: 7, windowId: 9, active: true, incognito: false, url: "https://example.com/" },
      { id: 8, windowId: 9, active: false, incognito: false, url: "https://example.org/keep" },
    ];
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { return tabs; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update(id, properties) { updated.push({ id, properties }); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    await navigator.openConfiguredPage({
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" },
    });
    assert.equal([], created);
    assert.equal([], updated);
    assert.equal("https://example.org/keep", tabs[1].url);
  });

  should("启动与新标签页跳转并发时等待同一次导航", async () => {
    const created = [];
    const tab = { id: 7, windowId: 9, active: true, incognito: false, url: "chrome://newtab/" };
    let finishUpdate;
    const pending = new Promise((resolve) => finishUpdate = resolve);
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { return [tab]; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update() { await pending; tab.url = "https://example.com"; },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    const redirect = navigator.redirectNewTab(tab, settings);
    const startup = navigator.openConfiguredPage(settings);
    await new Promise((resolve) => setTimeout(resolve, 0));
    finishUpdate();
    const [redirectResult, startupResult] = await Promise.all([redirect, startup]);
    assert.isTrue(redirectResult.redirected || redirectResult.reason === "already-redirected");
    assert.isTrue(startupResult.opened);
    assert.equal([], created);
  });

  should("启动时新标签页尚无网址，后续跳转不应产生重复页面", async () => {
    const created = [];
    const tab = { id: 7, windowId: 9, active: true, incognito: false, url: "" };
    let queried;
    const firstQuery = new Promise((resolve) => queried = resolve);
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { queried(); return [{ ...tab }]; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update(id, properties) { Object.assign(tab, properties); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    const startup = navigator.openConfiguredPage(settings);
    await firstQuery;
    await new Promise((resolve) => setTimeout(resolve, 0));
    tab.url = "chrome://newtab/";
    const redirect = navigator.redirectNewTab({ ...tab }, settings);
    const [startupResult, redirectResult] = await Promise.all([startup, redirect]);
    assert.isTrue(startupResult.opened);
    assert.isTrue(redirectResult.redirected || redirectResult.reason === "already-redirected");
    assert.equal([], created);
    assert.equal("https://example.com", tab.url);
  });

  should("恢复已有网页时不额外打开启动页，也不改变无痕页", async () => {
    const created = [], updated = [];
    const tabs = [
      { id: 7, windowId: 9, active: true, incognito: false, url: "https://example.org/keep" },
      { id: 8, windowId: 10, active: false, incognito: true, url: "https://example.com/" },
    ];
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { return tabs; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update(id, properties) { updated.push({ id, properties }); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const result = await navigator.openConfiguredPage({
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" },
    });
    assert.equal("existing-page", result.reason);
    assert.equal([], created);
    assert.equal([], updated);
    assert.equal("https://example.org/keep", tabs[0].url);
  });

  should("外部链接打开 Chrome 时保留链接，不额外打开启动页", async () => {
    for (const newTabEnabled of [false, true]) {
      const created = [], updated = [];
      const tab = {
        id: 7, windowId: 9, active: true, incognito: false,
        url: "", pendingUrl: "https://chat.example/link",
      };
      const navigator = new (api().BrowserStartupNavigator)({
        tabsApi: {
          async query() { return [tab]; },
          async create(properties) { created.push(properties); return { id: 42 }; },
          async update(id, properties) { updated.push({ id, properties }); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const result = await navigator.openConfiguredPage({
        browserStartup: { enabled: true, newTabEnabled, url: "https://example.com" },
      });
      assert.equal("existing-page", result.reason);
      assert.equal([], created);
      assert.equal([], updated);
      assert.equal("https://chat.example/link", tab.pendingUrl);
    }
  });

  should("外部网址稍后出现时等待它，不误开配置的启动页", async () => {
    const created = [];
    const tab = { id: 7, windowId: 9, active: true, incognito: false, url: "" };
    let queried;
    const firstQuery = new Promise((resolve) => queried = resolve);
    const navigator = new (api().BrowserStartupNavigator)({
      startupSettleMs: 80,
      startupMaxWaitMs: 250,
      tabsApi: {
        async query() { queried(); return [{ ...tab }]; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update(id, properties) { Object.assign(tab, properties); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    const startup = navigator.openConfiguredPage(settings);
    await firstQuery;
    await new Promise((resolve) => setTimeout(resolve, 10));
    tab.pendingUrl = "https://chat.example/link";
    const result = await startup;
    assert.equal("existing-page", result.reason);
    assert.equal([], created);
    assert.equal("https://chat.example/link", tab.pendingUrl);
  });

  should("恢复网页与初始新标签同时出现时，不把新标签跳到启动网址", async () => {
    const created = [], updated = [];
    const tab = { id: 8, windowId: 9, active: false, incognito: false, url: "chrome://newtab/" };
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() {
          return [tab, { id: 7, windowId: 9, active: true, incognito: false, url: "https://chat.example/link" }];
        },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update(id, properties) { updated.push({ id, properties }); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    navigator.beginStartup();
    const pendingRedirect = navigator.redirectNewTab(tab, settings);
    const startup = navigator.openConfiguredPage(settings);
    const [result, redirect] = await Promise.all([startup, pendingRedirect]);
    assert.equal("existing-page", result.reason);
    assert.equal("startup-existing-page", redirect.reason);
    assert.equal([], created);
    assert.equal([], updated);
  });

  should("新标签事件先于启动事件时，外部链接仍优先", async () => {
    const updated = [];
    const native = { id: 8, windowId: 9, active: false, incognito: false, url: "chrome://newtab/" };
    const navigator = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 100,
      tabsApi: {
        async query() {
          return [native, { id: 7, windowId: 9, active: true, incognito: false, url: "https://chat.example/link" }];
        },
        async create() { throw new Error("不应创建启动标签页"); },
        async update(id, properties) { updated.push({ id, properties }); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    const redirect = navigator.redirectNewTab(native, settings);
    await new Promise((resolve) => setTimeout(resolve, 10));
    navigator.beginStartup();
    const startup = await navigator.openConfiguredPage(settings);
    const outcome = await redirect;
    assert.equal("existing-page", startup.reason);
    assert.equal("startup-existing-page", outcome.reason);
    assert.equal([], updated);
  });

  should("跳过已有网页后，用户稍后新建的标签仍可跳转", async () => {
    const updated = [];
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() {
          return [{ id: 7, windowId: 9, active: true, incognito: false, url: "https://chat.example/link" }];
        },
        async create() { throw new Error("不应创建启动标签页"); },
        async update(id, properties) { updated.push({ id, properties }); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    assert.equal("existing-page", (await navigator.openConfiguredPage(settings)).reason);
    const next = await navigator.redirectNewTab({ id: 8, windowId: 9, url: "chrome://newtab/" }, settings);
    assert.isTrue(next.redirected);
    assert.equal([{ id: 8, properties: { url: "https://example.com" } }], updated);
  });

  should("启动判断后才收到初始新标签事件时仍保留原网页", async () => {
    const updated = [];
    const initial = { id: 8, windowId: 9, active: false, url: "chrome://newtab/" };
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() {
          return [initial, { id: 7, windowId: 9, active: true, url: "https://chat.example/link" }];
        },
        async create() { throw new Error("不应创建启动标签页"); },
        async update(id, properties) { updated.push({ id, properties }); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    assert.equal("existing-page", (await navigator.openConfiguredPage(settings)).reason);
    assert.equal("startup-existing-page", (await navigator.redirectNewTab(initial, settings)).reason);
    assert.isTrue((await navigator.redirectNewTab({ id: 10, url: "chrome://newtab/" }, settings)).redirected);
    navigator.clearStartupSuppression(initial.id);
    assert.isTrue((await navigator.redirectNewTab(initial, settings)).redirected);
    assert.equal([10, 8], updated.map(({ id }) => id));
  });

  should("启动快照查询失败时保留初始标签的迟到事件，后续新标签仍能跳转", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const persistent of [false, true]) {
      const initial = { id: 8, windowId: 9, url: "chrome://newtab/" };
      const updates = [];
      let queries = 0;
      const nav = new (api().BrowserStartupNavigator)({
        tabsApi: {
          async query() {
            if (++queries === 1 || persistent) throw new Error("启动快照查询失败");
            return [initial, { id: 7, windowId: 9, url: "https://chat.example/link" }];
          },
          async create() { throw new Error("不应另建启动页"); },
          async update(id) { updates.push(id); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应新建窗口"); },
        },
      });
      const first = nav.redirectNewTab(initial, settings);
      const decision = await nav.openConfiguredPage(settings).then(
        (result) => result.reason,
        (error) => error.message,
      );
      assert.equal("startup-existing-page", (await first).reason);
      assert.equal("startup-existing-page", (await nav.redirectNewTab(initial, settings)).reason);
      assert.equal(persistent ? "启动快照查询失败" : "existing-page", decision);
      assert.equal(2, queries);
      assert.isTrue((await nav.redirectNewTab({ ...initial, id: 11 }, settings)).redirected);
      assert.equal([11], updates);
      nav.forgetNewTab(initial.id);
      assert.isFalse(nav.startupSuppressedTabIds.has(initial.id));
    }
  });

  should("启动查询持续失败且所有标签事件迟到时，仅从失败窗口找回初始标签", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    const tab = { id: 8, windowId: 9, url: "chrome://newtab/" };
    const queries = [], populated = [];
    const nav = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query({ windowId }) {
          queries.push(windowId);
          if (windowId === 9) throw new Error("窗口查询失败");
          return [{ id: 7, windowId, url: "https://chat.example/link" }];
        },
        async create() { throw new Error("不应另建启动页"); },
        async update() {},
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal" }, { id: 10, type: "normal" }]; },
        async get(id, options) {
          populated.push([id, options]);
          return { id, type: "normal", tabs: [tab] };
        },
        async create() { throw new Error("不应新建窗口"); },
      },
    });
    assert.equal("existing-page", (await nav.openConfiguredPage(settings)).reason);
    assert.equal("startup-existing-page", (await nav.redirectNewTab(tab, settings)).reason);
    assert.isTrue((await nav.redirectNewTab({ ...tab, id: 11 }, settings)).redirected);
    assert.equal([9, 10, 9], queries);
    assert.equal([[9, { populate: true }]], populated);
  });

  should("复用查询失败时只打开一个目标页，回退新建后不再跳转原标签", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const persistent of [false, true]) {
      const initial = { id: 8, windowId: 9, url: "chrome://newtab/", active: true };
      const opened = [];
      let queries = 0;
      const nav = new (api().BrowserStartupNavigator)({
        startupSettleMs: 0,
        tabsApi: {
          async query() {
            if (++queries === 2 || (persistent && queries > 2)) throw new Error("复用查询失败");
            return [initial];
          },
          async get(id) { return { ...initial, id }; },
          async create({ url }) { opened.push([42, url]); return { id: 42 }; },
          async update(id, { url }) { opened.push([id, url]); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应新建窗口"); },
        },
      });
      nav.beginStartup();
      const waiting = nav.redirectNewTab(initial, settings);
      const result = await nav.openConfiguredPage(settings);
      await waiting;
      assert.isFalse((await nav.redirectNewTab(initial, settings)).redirected);
      assert.equal([[persistent ? 42 : 8, settings.browserStartup.url]], opened);
      assert.equal(persistent ? "tab" : "reused-tab", result.mode);
      assert.equal(3, queries);
      assert.isTrue((await nav.redirectNewTab({ ...initial, id: 11 }, settings)).redirected);
      assert.equal(2, opened.length);
      assert.equal(0, nav.inFlightRedirects.size);
    }
  });

  should("启动期间两种读取均失败时保留仍在加载配置的标签，独立释放重复事件", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    const initial = { id: 8, windowId: 9, url: "chrome://newtab/" };
    const fail = async () => { throw new Error("读取失败"); };
    const updates = [];
    const nav = new (api().BrowserStartupNavigator)({
      windowsApi: { getAll: async () => [{ id: 9, type: "normal" }], get: fail, create: fail },
      tabsApi: { query: fail, create: fail, async update(id) { updates.push(id); } },
    });
    // 即使前任后台留下了会话证据，随后到达的明确启动信号也应覆盖在途事件。
    nav.markStartupSettled();
    const first = nav.trackStartupCandidate(8);
    const second = nav.trackStartupCandidate(8);
    first();
    const removed = nav.trackStartupCandidate(10);
    nav.forgetNewTab(10);
    nav.beginStartup();
    const left = nav.trackStartupCandidate(12);
    nav.clearStartupSuppression(12);
    assert.equal("读取失败", await nav.openConfiguredPage(settings).catch((error) => error.message));
    second();
    removed();
    left();
    assert.equal([8], [...nav.startupSuppressedTabIds]);
    assert.equal(0, nav.startupCandidates.size);
    assert.equal("startup-existing-page", (await nav.redirectNewTab(initial, settings)).reason);
    assert.equal(null, nav.trackStartupCandidate(11));
    assert.isTrue((await nav.redirectNewTab({ ...initial, id: 11 }, settings)).redirected);
    assert.equal([11], updates);
  });

  should("整组缓存清空后，补回的键位仅在首次唤醒时排除，之后正常恢复快速路径", async () => {
    const key = api().SESSION_SETTLED_KEY;
    const data = { [key]: false, normalModeKeyStateMapping: { j: { command: "scrollDown" } } };
    const storage = {
      async get() { return { ...data }; },
      async set(values) { Object.assign(data, values); },
      async remove(key) { delete data[key]; },
    };
    for (const expected of [false, true]) {
      const navigator = new (api().BrowserStartupNavigator)();
      const tracker = api().createStartupSessionTracker({
        navigator, getStorage: () => storage, wakeSessionKeys: ["normalModeKeyStateMapping"],
      });
      await tracker.sync();
      await tracker.sync();
      assert.equal(expected, navigator.isStartupSettled());
    }
    assert.equal(true, data[key]);
  });

  should("复用查询期间离开原生页或关闭标签后，旧快照不再写回拦截记录", async () => {
    for (const action of ["clearStartupSuppression", "forgetNewTab"]) {
      const settings = {
        browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
      };
      const initial = { id: 8, windowId: 9, url: "chrome://newtab/" };
      let count = 0;
      const nav = new (api().BrowserStartupNavigator)({
        startupSettleMs: 0,
        windowsApi: { getAll: async () => [{ id: 9, type: "normal" }], async create() {} },
        tabsApi: {
          async query() {
            if (++count === 1) return [initial];
            nav[action](8);
            return [];
          },
          async create() { return { id: 42 }; },
          async update() {},
        },
      });
      const pending = nav.redirectNewTab(initial, settings);
      assert.equal("tab", (await nav.openConfiguredPage(settings)).mode);
      assert.isFalse((await pending).redirected);
      assert.isFalse(nav.startupSuppressedTabIds.has(8));
      if (action === "clearStartupSuppression") {
        assert.isTrue((await nav.redirectNewTab(initial, settings)).redirected);
      }
    }
  });

  should("普通网页在启动结束前进入原生页时，按最新快照处理迟到事件和复用回退", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const mode of ["external", "fallback", "unavailable"]) {
      const initial = { id: 8, windowId: 9, url: "chrome://newtab/" };
      const opened = [];
      let count = 0;
      const nav = new (api().BrowserStartupNavigator)({
        startupSettleMs: 0,
        windowsApi: { getAll: async () => [{ id: 9, type: "normal" }], async create() {} },
        tabsApi: {
          async query() {
            if (++count > 1 || mode === "unavailable") throw new Error("窗口不可读取");
            return mode === "external" ? [initial, { id: 7, url: "https://example.com/" }] : [initial];
          },
          async create() { opened.push(42); return { id: 42 }; },
          async update(id) { opened.push(id); },
        },
      });
      nav.beginStartup();
      nav.clearStartupSuppression(initial.id);
      const release = nav.trackStartupCandidate(initial.id);
      const decision = await nav.openConfiguredPage(settings).catch((error) => error.message);
      if (mode === "unavailable") assert.equal("窗口不可读取", decision);
      assert.equal("startup-existing-page", (await nav.redirectNewTab(initial, settings)).reason);
      release();
      assert.equal(mode === "fallback" ? [42] : [], opened);
      nav.clearStartupSuppression(initial.id);
      assert.isTrue((await nav.redirectNewTab(initial, settings)).redirected);
    }
  });

  should("激活失败且关闭事件迟到时只在确认标签消失后补开，查询异常不重复打开", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const mode of ["missing", "present", "unknown"]) {
      const initial = { id: 8, windowId: 9, active: false, url: "chrome://newtab/" };
      let activating = false, created = 0;
      const nav = new (api().BrowserStartupNavigator)({
        startupSettleMs: 0,
        windowsApi: { getAll: async () => [{ id: 9, type: "normal" }], async create() {} },
        tabsApi: {
          async query() {
            if (activating && mode === "unknown") throw new Error("无法确认标签状态");
            return activating && mode === "missing" ? [] : [initial];
          },
          async create() { created++; return { id: 42 }; },
          async update(id, options) {
            if (options.active) {
              activating = true;
              throw new Error("激活失败");
            }
          },
        },
      });
      const result = await nav.openConfiguredPage(settings);
      assert.equal(mode === "missing" ? "tab" : "reused-tab", result.mode);
      assert.equal(mode === "missing" ? 1 : 0, created);
    }
  });

  should("复用已完成导航后，单独的激活失败不会再新建目标页", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const closed of [false, true]) {
      const initial = { id: 8, windowId: 9, active: false, url: "chrome://newtab/" };
      const opened = [];
      const nav = new (api().BrowserStartupNavigator)({
        startupSettleMs: 0,
        windowsApi: { getAll: async () => [{ id: 9, type: "normal" }], async create() {} },
        tabsApi: {
          async query() { return [initial]; },
          async create() { opened.push(42); return { id: 42 }; },
          async update(id, options) {
            if (options.url) return opened.push(id);
            if (closed) nav.forgetNewTab(id);
            throw new Error("无法激活标签页");
          },
        },
      });
      const result = await nav.openConfiguredPage(settings);
      assert.equal(closed ? "tab" : "reused-tab", result.mode);
      assert.equal(closed ? [8, 42] : [8], opened);
    }
  });

  should("新标签正在打开外部链接时不覆盖目标网址", async () => {
    const updated = [];
    const initial = {
      id: 8, windowId: 9, active: true, url: "chrome://newtab/", pendingUrl: "https://chat.example/link",
    };
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { return [initial]; },
        async get() { return initial; },
        async create() { throw new Error("不应创建启动标签页"); },
        async update(id, properties) { updated.push({ id, properties }); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" } };
    assert.equal("existing-page", (await navigator.openConfiguredPage(settings)).reason);
    assert.equal("startup-existing-page", (await navigator.redirectNewTab(initial, settings)).reason);
    navigator.clearStartupSuppression(initial.id);
    const stale = { ...initial, pendingUrl: undefined };
    assert.equal("not-new-tab", (await navigator.redirectNewTab(stale, settings)).reason);
    assert.equal([], updated);
  });

  should("启动网址迟迟未知时保守跳过，避免覆盖待打开的链接", async () => {
    const created = [];
    const navigator = new (api().BrowserStartupNavigator)({
      startupSettleMs: 0,
      startupMaxWaitMs: 50,
      tabsApi: {
        async query() { return [{ id: 7, windowId: 9, active: true, incognito: false, url: "" }]; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update() { throw new Error("不应覆盖未知页面"); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const result = await navigator.openConfiguredPage({
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" },
    });
    assert.equal("startup-unresolved", result.reason);
    assert.equal([], created);
  });

  should("启动复用时新标签跳转失败，回退为新建启动页", async () => {
    const created = [];
    const tab = { id: 7, windowId: 9, active: true, incognito: false, url: "chrome://newtab/" };
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async query() { return [tab]; },
        async create(properties) { created.push(properties); return { id: 42 }; },
        async update() { throw new Error("标签页已关闭"); },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应创建窗口"); },
      },
    });
    const result = await navigator.openConfiguredPage({
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com" },
    });
    assert.equal("tab", result.mode);
    assert.equal([{ windowId: 9, url: "https://example.com", active: true }], created);
    assert.equal(0, navigator.redirectedTabIds.size);
  });

  should("redirect an enabled normal new tab only once", async () => {
    const updates = [];
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async update(tabId, properties) {
          updates.push({ tabId, properties });
        },
      },
    });
    const settings = {
      browserStartup: {
        enabled: false,
        newTabEnabled: true,
        url: "https://example.com/new-tab",
      },
    };

    const result = await navigator.redirectNewTab(
      { id: 7, url: "chrome://newtab/", incognito: false },
      settings,
    );
    const repeated = await navigator.redirectNewTab(
      { id: 7, url: "chrome://newtab/", incognito: false },
      settings,
    );

    assert.equal({ redirected: true, tabId: 7, url: "https://example.com/new-tab" }, result);
    assert.equal([{ tabId: 7, properties: { url: "https://example.com/new-tab" } }], updates);
    assert.equal({ redirected: false, reason: "already-redirected", tabId: 7 }, repeated);
  });

  should("keep disabled and incognito new tabs unchanged", async () => {
    const updates = [];
    const navigator = new (api().BrowserStartupNavigator)({
      tabsApi: {
        async update(tabId, properties) {
          updates.push({ tabId, properties });
        },
      },
    });
    const settings = {
      browserStartup: {
        enabled: false,
        newTabEnabled: false,
        url: "https://example.com/new-tab",
      },
    };

    assert.equal(
      { redirected: false, reason: "disabled", tabId: 8 },
      await navigator.redirectNewTab(
        { id: 8, url: "chrome://newtab/", incognito: false },
        settings,
      ),
    );
    assert.equal(
      { redirected: false, reason: "not-new-tab", tabId: 9 },
      await navigator.redirectNewTab(
        { id: 9, url: "chrome://newtab/", incognito: true },
        { browserStartup: { newTabEnabled: true, url: "https://example.com/new-tab" } },
      ),
    );
    assert.equal([], updates);
  });

  should("仅启用新标签页跳转时不等待启动信号窗口", async () => {
    const updates = [];
    const navigator = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 5000,
      tabsApi: {
        async update(tabId, properties) {
          updates.push({ tabId, properties });
        },
      },
    });
    const started = performance.now();
    const result = await navigator.redirectNewTab(
      { id: 11, url: "chrome://newtab/", incognito: false },
      { browserStartup: { enabled: false, newTabEnabled: true, url: "https://example.com/new-tab" } },
    );
    const elapsed = performance.now() - started;
    assert.isTrue(result.redirected);
    assert.isTrue(elapsed < 500, `不应等待启动信号窗口，实际耗时 ${elapsed}ms`);
    assert.equal([{ tabId: 11, properties: { url: "https://example.com/new-tab" } }], updates);
  });

  function createManualTimers() {
    let nextId = 1;
    let currentTime = 0;
    const entries = new Map();
    return {
      now() {
        return currentTime;
      },
      setTimeoutFn(callback, delay) {
        const id = nextId++;
        entries.set(id, { callback, delay, fireAt: currentTime + Math.max(0, delay) });
        return id;
      },
      clearTimeoutFn(id) {
        entries.delete(id);
      },
      pending() {
        return [...entries.values()];
      },
      async advanceBy(ms) {
        const flushMicrotasks = async () => {
          for (let i = 0; i < 16; i++) await Promise.resolve();
        };
        const target = currentTime + Math.max(0, ms);
        while (true) {
          let earliestId = null;
          let earliestEntry = null;
          for (const [id, entry] of entries.entries()) {
            if (entry.fireAt <= target && (!earliestEntry || entry.fireAt < earliestEntry.fireAt)) {
              earliestId = id;
              earliestEntry = entry;
            }
          }
          if (!earliestEntry) break;
          currentTime = earliestEntry.fireAt;
          entries.delete(earliestId);
          earliestEntry.callback();
          await flushMicrotasks();
        }
        currentTime = target;
        await flushMicrotasks();
      },
      flushAll() {
        const snapshot = [...entries.entries()].sort((a, b) => a[1].fireAt - b[1].fireAt);
        entries.clear();
        for (const [, entry] of snapshot) entry.callback();
      },
    };
  }

  should("会话已越过启动窗口时立即跳转，不凭实例存活时长跳过冷启动等待", async () => {
    const settledTimers = createManualTimers();
    const settledUpdates = [];
    const settled = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 5000,
      setTimeoutFn: settledTimers.setTimeoutFn,
      clearTimeoutFn: settledTimers.clearTimeoutFn,
      tabsApi: {
        async update(tabId, properties) { settledUpdates.push({ tabId, properties }); },
      },
    });
    settled.markStartupSettled();
    const settledResult = await settled.redirectNewTab(
      { id: 12, url: "chrome://newtab/", incognito: false },
      { browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com/settled" } },
    );
    assert.isTrue(settledResult.redirected);
    assert.equal(0, settledTimers.pending().length);
    assert.equal([{ tabId: 12, properties: { url: "https://example.com/settled" } }], settledUpdates);

    // 即使实例已创建很久且未收到会话稳定标记，首个冷启动事件仍应等待完整 startupSignalWaitMs。
    for (const advanceMs of [95, 115]) {
      let clock = 1000;
      const timers = createManualTimers();
      const updates = [];
      const initial = { id: 13, windowId: 9, url: "chrome://newtab/", incognito: false };
      const external = { id: 7, windowId: 9, url: "https://chat.example/link", active: true, incognito: false };
      const aged = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        now: () => clock,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return [initial, external]; },
          async get() { return { ...initial }; },
          async create() { throw new Error("不应创建启动标签页"); },
          async update(tabId, properties) { updates.push({ tabId, properties }); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      clock += advanceMs;
      const settings = {
        browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com/aged" },
      };
      const redirect = aged.redirectNewTab({ ...initial }, settings);
      assert.equal([100], timers.pending().map((entry) => entry.delay));
      aged.beginStartup();
      assert.equal(0, timers.pending().length);
      const startup = await aged.openConfiguredPage(settings);
      const outcome = await redirect;
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", outcome.reason);
      assert.equal([], updates);
    }
  });

  should("冷启动同页双事件共享等待，不同页并发各自独立保护，不提前跳转", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const mode of ["same-tab", "different-tabs"]) {
      const timers = createManualTimers();
      const updates = [];
      const first = { id: 8, windowId: 9, url: "chrome://newtab/", incognito: false };
      const second = mode === "same-tab" ? { ...first } : { ...first, id: 10 };
      const external = { id: 7, windowId: 9, url: "https://chat.example/link", active: true, incognito: false };
      const tabs = mode === "same-tab" ? [first, external] : [first, second, external];
      const navigator = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs; },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) { updates.push({ tabId, properties }); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const firstJob = navigator.redirectNewTab({ ...first }, settings);
      const secondJob = navigator.redirectNewTab({ ...second }, settings);
      assert.equal(
        mode === "same-tab" ? [100] : [100, 100],
        timers.pending().map((entry) => entry.delay),
      );
      assert.isFalse(navigator.isStartupSettled());
      navigator.beginStartup();
      assert.equal(0, timers.pending().length);
      const startup = await navigator.openConfiguredPage(settings);
      const [firstResult, secondResult] = await Promise.all([firstJob, secondJob]);
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", firstResult.reason);
      assert.equal("startup-existing-page", secondResult.reason);
      assert.equal([], updates);
      assert.equal(0, navigator.tabSignalWaits?.size ?? 0);
    }
  });

  should("冷启动同页双事件共享读取重试结果，失败时不得提前放行或覆盖外链", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const mode of ["startup", "timeout", "unreadable", "external", "closed"]) {
      const timers = createManualTimers();
      const tab = { id: 8, windowId: 9, url: "chrome://newtab/" };
      const external = { id: 7, windowId: 9, url: "https://chat.example/link" };
      const updates = [];
      let reads = 0;
      const nav = new (api().BrowserStartupNavigator)({
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async get() {
            reads++;
            if (reads === 1 && mode === "closed") nav.forgetNewTab(tab.id);
            if (reads === 1 || mode === "unreadable") throw new Error("标签状态暂不可读");
            if (reads === 2 && mode === "external") return { ...tab, pendingUrl: external.url };
            return tab;
          },
          async query() { return [tab, external]; },
          async update() { updates.push(timers.now()); },
          async create() { throw new Error("不应创建标签"); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const jobs = [nav.redirectNewTab(tab, settings), nav.redirectNewTab(tab, settings)];
      await timers.advanceBy(225);
      assert.equal([], updates, mode);
      if (mode === "startup") {
        nav.beginStartup();
        assert.equal("existing-page", (await nav.openConfiguredPage(settings)).reason);
      }
      await timers.advanceBy(275);
      const results = await Promise.all(jobs);
      assert.equal(mode === "timeout" ? [500] : [], updates, mode);
      if (mode === "timeout") {
        assert.equal(1, results.filter((result) => result.redirected).length);
      } else {
        const reason = mode === "startup" ? "startup-existing-page" : "not-new-tab";
        assert.equal([reason, reason], results.map((result) => result.reason), mode);
        assert.equal(mode === "closed" ? 1 : 2, reads, mode);
      }
      assert.equal(0, timers.pending().length);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.tabColdStartProtections.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }
  });

  should("冷启动只重查失败窗口，查询仍失败时同页双事件沿用原保护期限", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };
    for (const mode of ["startup", "clean", "timeout", "close", "external", "missing", "interrupted"]) {
      const timers = createManualTimers();
      const tab = { id: 8, windowId: 9, url: "chrome://newtab/" };
      const external = { id: 7, windowId: 10, url: "https://chat.example/link" };
      const updates = [];
      const queries = [];
      let attempts = 0;
      const nav = new (api().BrowserStartupNavigator)({
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async get() { return { ...tab }; },
          query: mode === "missing" ? undefined : ({ windowId }) => {
            queries.push(windowId);
            if (windowId === 9) return Promise.resolve([tab]);
            if (++attempts === 1) {
              if (mode === "interrupted") nav.beginStartup();
              throw new Error("第二个窗口查询异常");
            }
            if (mode === "clean") return Promise.resolve([]);
            if (mode === "startup" || mode === "interrupted") return Promise.resolve([external]);
            return Promise.reject(new Error("重查仍然失败"));
          },
          async update() { updates.push(timers.now()); },
          async create() { throw new Error("不应创建标签"); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal" }, { id: 10, type: "normal" }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const jobs = [nav.redirectNewTab(tab, settings), nav.redirectNewTab(tab, settings)];
      await timers.advanceBy(225);
      const immediate = mode === "clean" || mode === "missing";
      assert.equal(immediate ? [100] : [], updates, mode);
      const expectedQueries = mode === "interrupted" ? [9, 10] : [9, 10, 10];
      assert.equal(mode === "missing" ? [] : expectedQueries, queries, mode);
      if (mode === "startup" || mode === "interrupted") {
        if (mode === "startup") nav.beginStartup();
        assert.equal("existing-page", (await nav.openConfiguredPage(settings)).reason);
      }
      if (mode === "close") nav.forgetNewTab(tab.id);
      if (mode === "external") tab.pendingUrl = external.url;
      await timers.advanceBy(275);
      const results = await Promise.all(jobs);
      const expected = immediate ? [100] : mode === "timeout" ? [500] : [];
      assert.equal(expected, updates, mode);
      assert.equal(expected.length, results.filter((result) => result.redirected).length, mode);
      assert.equal(0, timers.pending().length);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.tabColdStartProtections.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }
  });

  should("异步 tabs.get 返回前启动开始或结束时服从启动决策，且复用不死锁", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 场景 A & B：tabs.get 期间分别发生“启动开始并等待”和“启动开始并已结束”，均不得跳转。
    for (const finishBeforeGet of [false, true]) {
      const updates = [];
      const initial = { id: 8, windowId: 9, url: "chrome://newtab/", incognito: false };
      const external = { id: 7, windowId: 9, url: "https://chat.example/link", active: true, incognito: false };
      let releaseGet;
      let getStarted;
      const getEntered = new Promise((resolve) => getStarted = resolve);
      const getGate = new Promise((resolve) => releaseGet = resolve);
      const navigator = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 0,
        tabsApi: {
          async query() { return [initial, external]; },
          async get() {
            getStarted();
            await getGate;
            return { ...initial };
          },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) { updates.push({ tabId, properties }); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const redirect = navigator.redirectNewTab({ ...initial }, settings);
      await getEntered;
      navigator.beginStartup();
      const startupPromise = navigator.openConfiguredPage(settings);
      if (finishBeforeGet) {
        const startup = await startupPromise;
        assert.equal("existing-page", startup.reason);
        releaseGet();
      } else {
        releaseGet();
        const startup = await startupPromise;
        assert.equal("existing-page", startup.reason);
      }
      const outcome = await redirect;
      assert.equal("startup-existing-page", outcome.reason);
      assert.equal([], updates);
    }

    // 场景 C：tabs.get 期间启动开始并复用该原生新标签，不死锁且仅更新一次。
    const reusedUpdates = [];
    const nativeTab = { id: 8, windowId: 9, active: true, url: "chrome://newtab/", incognito: false };
    let releaseFirstGet;
    let firstGetStarted;
    let getCalls = 0;
    const firstGetEntered = new Promise((resolve) => firstGetStarted = resolve);
    const firstGetGate = new Promise((resolve) => releaseFirstGet = resolve);
    const reuseNavigator = new (api().BrowserStartupNavigator)({
      startupSettleMs: 0,
      startupMaxWaitMs: 50,
      startupSignalWaitMs: 0,
      tabsApi: {
        async query() { return [{ ...nativeTab }]; },
        async get() {
          getCalls++;
          if (getCalls === 1) {
            firstGetStarted();
            await firstGetGate;
          }
          return { ...nativeTab };
        },
        async create() { throw new Error("不应新建标签"); },
        async update(tabId, properties) {
          reusedUpdates.push({ tabId, properties });
          Object.assign(nativeTab, properties);
        },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应新建窗口"); },
      },
    });
    const pendingRedirect = reuseNavigator.redirectNewTab({ ...nativeTab }, settings);
    await firstGetEntered;
    reuseNavigator.beginStartup();
    const startupPromise = reuseNavigator.openConfiguredPage(settings);
    releaseFirstGet();
    const [startupResult, redirectResult] = await Promise.all([startupPromise, pendingRedirect]);
    assert.equal("reused-tab", startupResult.mode);
    assert.equal("already-redirected", redirectResult.reason);
    assert.equal([{ tabId: 8, properties: { url: "https://home.example/" } }], reusedUpdates);
  });

  should("仅一个新标签且无外部网页时只跳转一次，启动后新标签立即跳转", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 分支 1：同页双事件后收到启动事件，复用只跳一次；启动结束后新标签零等待跳转。
    const timers1 = createManualTimers();
    const updates1 = [];
    const tab1 = { id: 8, windowId: 9, active: true, url: "chrome://newtab/", incognito: false };
    const nav1 = new (api().BrowserStartupNavigator)({
      startupSettleMs: 0,
      startupMaxWaitMs: 50,
      startupSignalWaitMs: 100,
      setTimeoutFn: timers1.setTimeoutFn,
      clearTimeoutFn: timers1.clearTimeoutFn,
      tabsApi: {
        async query() { return [{ ...tab1 }]; },
        async get(id) { return id === 8 ? { ...tab1 } : { id, url: "chrome://newtab/", incognito: false }; },
        async create() { throw new Error("不应新建标签"); },
        async update(tabId, properties) {
          updates1.push({ tabId, properties });
          if (tabId === 8) Object.assign(tab1, properties);
        },
      },
      windowsApi: {
        async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
        async create() { throw new Error("不应新建窗口"); },
      },
    });
    const job1a = nav1.redirectNewTab({ ...tab1 }, settings);
    const job1b = nav1.redirectNewTab({ ...tab1 }, settings);
    nav1.beginStartup();
    const startup1 = await nav1.openConfiguredPage(settings);
    const [res1a, res1b] = await Promise.all([job1a, job1b]);
    assert.equal("reused-tab", startup1.mode);
    assert.equal("already-redirected", res1a.reason);
    assert.equal("already-redirected", res1b.reason);
    assert.equal([{ tabId: 8, properties: { url: "https://home.example/" } }], updates1);

    const after1 = await nav1.redirectNewTab({ id: 19, url: "chrome://newtab/", incognito: false }, settings);
    assert.isTrue(after1.redirected);
    assert.equal(0, timers1.pending().length);
    assert.equal([8, 19], updates1.map((entry) => entry.tabId));

    // 分支 2：同页双事件期间未收到启动事件，单标签超时后只跳一次，但会话尚未确认稳定；
    // 另一个新标签仍受独立保护，直至显式确认启动完成后才零等待直通。
    const timers2 = createManualTimers();
    const updates2 = [];
    const tab2 = { id: 14, windowId: 9, active: true, url: "chrome://newtab/", incognito: false };
    const nav2 = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 100,
      setTimeoutFn: timers2.setTimeoutFn,
      clearTimeoutFn: timers2.clearTimeoutFn,
      tabsApi: {
        async get(id) { return id === 14 ? { ...tab2 } : { id, url: "chrome://newtab/", incognito: false }; },
        async update(tabId, properties) {
          updates2.push({ tabId, properties });
          if (tabId === 14) Object.assign(tab2, properties);
        },
      },
    });
    const job2a = nav2.redirectNewTab({ ...tab2 }, settings);
    const job2b = nav2.redirectNewTab({ ...tab2 }, settings);
    assert.equal(1, timers2.pending().length);
    timers2.flushAll();
    const [res2a, res2b] = await Promise.all([job2a, job2b]);
    assert.equal(1, [res2a, res2b].filter((item) => item.redirected).length);
    assert.equal(1, [res2a, res2b].filter((item) => item.reason === "already-redirected").length);
    assert.equal([{ tabId: 14, properties: { url: "https://home.example/" } }], updates2);
    assert.isFalse(nav2.isStartupSettled());

    // 未确认会话稳定时，新的 tabId 仍需独立等待完整信号窗口。
    const secondJob = nav2.redirectNewTab({ id: 15, url: "chrome://newtab/", incognito: false }, settings);
    assert.equal(1, timers2.pending().length);
    assert.equal([14], updates2.map((entry) => entry.tabId));
    timers2.flushAll();
    assert.isTrue((await secondJob).redirected);
    assert.equal([14, 15], updates2.map((entry) => entry.tabId));

    // 显式确认启动完成后，后续新标签零等待直通。
    nav2.markStartupSettled();
    assert.isTrue(nav2.isStartupSettled());
    const afterSettled = await nav2.redirectNewTab({ id: 16, url: "chrome://newtab/", incognito: false }, settings);
    assert.isTrue(afterSettled.redirected);
    assert.equal(0, timers2.pending().length);
    assert.equal([14, 15, 16], updates2.map((entry) => entry.tabId));
  });

  should("会话标记存在时直通，缺失或读取失败时保守等待，仅新标签快路径不提前置位", async () => {
    const dualSettings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com/session" },
    };

    // 1. 会话标记为 true 时直通不等待。
    const settledTimers = createManualTimers();
    const settledUpdates = [];
    const settledNav = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 5000,
      setTimeoutFn: settledTimers.setTimeoutFn,
      clearTimeoutFn: settledTimers.clearTimeoutFn,
      tabsApi: { async update(tabId, properties) { settledUpdates.push({ tabId, properties }); } },
    });
    const settledTracker = api().createStartupSessionTracker({
      navigator: settledNav,
      getStorage: () => ({
        async get() { return { [api().SESSION_SETTLED_KEY]: true }; },
        async set() {},
      }),
    });
    await settledTracker.sync();
    assert.isTrue(settledNav.isStartupSettled());
    assert.isTrue((await settledNav.redirectNewTab({ id: 21, url: "chrome://newtab/" }, dualSettings)).redirected);
    assert.equal(0, settledTimers.pending().length);
    assert.equal(1, settledUpdates.length);

    // 2. 会话标记缺失或 storage 不存在时均保持未稳定，必须等待启动信号。
    for (const getStorage of [() => undefined, () => ({ async get() { return {}; } })]) {
      const timers = createManualTimers();
      const updates = [];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: { async update(tabId, properties) { updates.push({ tabId, properties }); } },
      });
      const tracker = api().createStartupSessionTracker({ navigator: nav, getStorage });
      await tracker.sync();
      assert.isFalse(nav.isStartupSettled());
      const job = nav.redirectNewTab({ id: 22, url: "chrome://newtab/" }, dualSettings);
      assert.equal(1, timers.pending().length);
      assert.equal([], updates);
      timers.flushAll();
      assert.isTrue((await job).redirected);
      // 单标签等待超时不能将整个会话标记为已稳定。
      assert.isFalse(nav.isStartupSettled());
      assert.equal(1, updates.length);
    }

    // 3. storage.get 失败时不抛错且保持保守等待，恢复后可重试同步。
    let failGet = true;
    const retryTimers = createManualTimers();
    const retryNav = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 100,
      setTimeoutFn: retryTimers.setTimeoutFn,
      clearTimeoutFn: retryTimers.clearTimeoutFn,
      tabsApi: { async update() {} },
    });
    const retryTracker = api().createStartupSessionTracker({
      navigator: retryNav,
      getStorage: () => ({
        async get() {
          if (failGet) throw new Error("session unavailable");
          return { [api().SESSION_SETTLED_KEY]: true };
        },
        async set() { throw new Error("write unavailable"); },
      }),
    });
    await retryTracker.sync();
    assert.isFalse(retryNav.isStartupSettled());
    failGet = false;
    await retryTracker.sync();
    assert.isTrue(retryNav.isStartupSettled());
    retryTracker.markSettled(); // 写入失败不得抛出异常。

    // 4. 仅启用新标签页跳转的快路径不应把未确认启动状态的会话置为 settled。
    const newTabOnlyNav = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 5000,
      tabsApi: { async update() {} },
    });
    const fast = await newTabOnlyNav.redirectNewTab(
      { id: 23, url: "chrome://newtab/", incognito: false },
      { browserStartup: { enabled: false, newTabEnabled: true, url: "https://example.com/fast" } },
    );
    assert.isTrue(fast.redirected);
    assert.isFalse(newTabOnlyNav.isStartupSettled());
  });

  should("错峰创建的第二个新标签拥有独立保护窗口，不因首个标签超时提前跳转", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 场景 1 & 2：t2=65/signal=125 与 t2=120/signal=155，外部页与原生 B 均应保留。
    for (const { t2, signal } of [{ t2: 65, signal: 125 }, { t2: 120, signal: 155 }]) {
      const timers = createManualTimers();
      const updates = [];
      const tabA = { id: 8, windowId: 9, active: true, url: "chrome://newtab/", incognito: false };
      const tabB = { id: 10, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [tabA];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, properties, at: timers.now() });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      const jobA = nav.redirectNewTab({ ...tabA }, settings);
      await timers.advanceBy(20);
      tabA.url = "https://chat.example/link";

      let jobB;
      if (t2 < 100) {
        await timers.advanceBy(t2 - 20);
        tabs.push(tabB);
        jobB = nav.redirectNewTab({ ...tabB }, settings);
        await timers.advanceBy(100 - t2);
        assert.equal("not-new-tab", (await jobA).reason);
        assert.isFalse(nav.isStartupSettled());
        assert.equal([], updates);
        await timers.advanceBy(signal - 100);
      } else {
        await timers.advanceBy(100 - 20);
        assert.equal("not-new-tab", (await jobA).reason);
        assert.isFalse(nav.isStartupSettled());
        await timers.advanceBy(t2 - 100);
        tabs.push(tabB);
        jobB = nav.redirectNewTab({ ...tabB }, settings);
        await timers.advanceBy(signal - t2);
      }

      nav.beginStartup();
      assert.equal(0, timers.pending().length);
      const startup = await nav.openConfiguredPage(settings);
      const resultB = await jobB;
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", resultB.reason);
      assert.equal([], updates);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }

    // 场景 3（对照）：无启动信号时，B(t=65) 在 t=100 与 t=164 均不得提前跳转，直至 t=165 自身到期。
    const timers = createManualTimers();
    const updates = [];
    const tabA = { id: 8, windowId: 9, active: true, url: "chrome://newtab/", incognito: false };
    const tabB = { id: 10, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
    const tabs = [tabA];
    const nav = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 100,
      now: timers.now,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      tabsApi: {
        async get(id) { return { ...tabs.find((item) => item.id === id) }; },
        async update(tabId, properties) {
          updates.push({ tabId, at: timers.now(), url: properties.url });
          Object.assign(tabs.find((item) => item.id === tabId), properties);
        },
      },
    });
    const jobA = nav.redirectNewTab({ ...tabA }, settings);
    await timers.advanceBy(20);
    tabA.url = "https://chat.example/link";
    await timers.advanceBy(45);
    tabs.push(tabB);
    const jobB = nav.redirectNewTab({ ...tabB }, settings);
    await timers.advanceBy(35); // t = 100
    assert.equal("not-new-tab", (await jobA).reason);
    assert.isFalse(nav.isStartupSettled());
    assert.equal([], updates);
    await timers.advanceBy(64); // t = 164
    assert.equal([], updates);
    await timers.advanceBy(1); // t = 165
    assert.isTrue((await jobB).redirected);
    assert.equal([{ tabId: 10, at: 165, url: "https://home.example/" }], updates);
    assert.equal(0, nav.tabSignalWaits.size);
    assert.equal(0, nav.inFlightRedirects.size);
  });

  should("等待期间或异步 tabs.get 期间标签关闭时取消定时器且不泄漏记录", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 分支 A：在 signal 等待期间关闭标签（并发双事件同时取消）。
    const timersA = createManualTimers();
    const updatesA = [];
    const navA = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 100,
      setTimeoutFn: timersA.setTimeoutFn,
      clearTimeoutFn: timersA.clearTimeoutFn,
      tabsApi: {
        async get(id) { return { id, url: "chrome://newtab/", incognito: false }; },
        async update(tabId, properties) { updatesA.push({ tabId, properties }); },
      },
    });
    const wait1 = navA.redirectNewTab({ id: 31, url: "chrome://newtab/", incognito: false }, settings);
    const wait2 = navA.redirectNewTab({ id: 31, url: "chrome://newtab/", incognito: false }, settings);
    assert.equal(1, timersA.pending().length);
    navA.forgetNewTab(31);
    assert.equal(0, timersA.pending().length);
    const [res1, res2] = await Promise.all([wait1, wait2]);
    assert.equal("not-new-tab", res1.reason);
    assert.equal("not-new-tab", res2.reason);
    assert.equal([], updatesA);
    assert.equal(0, navA.tabSignalWaits.size);
    assert.equal(0, navA.inFlightRedirects.size);
    assert.equal(0, navA.redirectedTabIds.size);
    assert.equal(0, navA.redirectedUrls.size);
    assert.equal(0, navA.pendingRedirects.size);

    // 分支 B：在异步 tabs.get 挂起期间关闭标签，get 返回后不得跳转且无残留记录。
    const updatesB = [];
    let getEntered;
    let releaseGet;
    const getStarted = new Promise((resolve) => getEntered = resolve);
    const getGate = new Promise((resolve) => releaseGet = resolve);
    const navB = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 0,
      tabsApi: {
        async get(id) {
          getEntered();
          await getGate;
          return { id, url: "chrome://newtab/", incognito: false };
        },
        async update(tabId, properties) { updatesB.push({ tabId, properties }); },
      },
    });
    navB.markStartupSettled();
    const pendingB = navB.redirectNewTab({ id: 32, url: "chrome://newtab/", incognito: false }, settings);
    await getStarted;
    navB.forgetNewTab(32);
    releaseGet();
    const resultB = await pendingB;
    assert.equal("not-new-tab", resultB.reason);
    assert.equal([], updatesB);
    assert.equal(0, navB.tabSignalWaits.size);
    assert.equal(0, navB.inFlightRedirects.size);
    assert.equal(0, navB.redirectedTabIds.size);
    assert.equal(0, navB.redirectedUrls.size);
    assert.equal(0, navB.pendingRedirects.size);
  });

  should("后台休眠唤醒同步已有会话标记后零等待直通，且不重复写入 session storage", async () => {
    const dualSettings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://example.com/wake" },
    };
    const store = new Map([[api().SESSION_SETTLED_KEY, true]]);
    let setCalls = 0;
    const getStorage = () => ({
      async get(key) {
        return store.has(key) ? { [key]: store.get(key) } : {};
      },
      async set(values) {
        setCalls++;
        for (const [k, v] of Object.entries(values)) store.set(k, v);
      },
    });

    // 模拟 Service Worker 休眠后重建导航器与会话跟踪器。
    const timers = createManualTimers();
    const updates = [];
    const wokenNav = new (api().BrowserStartupNavigator)({
      startupSignalWaitMs: 5000,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      tabsApi: {
        async update(tabId, properties) { updates.push({ tabId, properties }); },
      },
    });
    const wokenTracker = api().createStartupSessionTracker({ navigator: wokenNav, getStorage });
    await wokenTracker.sync();
    assert.isTrue(wokenNav.isStartupSettled());
    const result = await wokenNav.redirectNewTab({ id: 41, url: "chrome://newtab/", incognito: false }, dualSettings);
    assert.isTrue(result.redirected);
    assert.equal(0, timers.pending().length);
    assert.equal([{ tabId: 41, properties: { url: "https://example.com/wake" } }], updates);
    wokenTracker.markSettled();
    await Promise.resolve();
    assert.equal(0, setCalls);

    // 写入失败时允许重试；成功后不再重复写入。
    let failSet = true;
    let retrySetCalls = 0;
    const retryStore = new Map();
    const retryNav = new (api().BrowserStartupNavigator)({ startupSignalWaitMs: 100 });
    const retryTracker = api().createStartupSessionTracker({
      navigator: retryNav,
      getStorage: () => ({
        async get(key) {
          return retryStore.has(key) ? { [key]: retryStore.get(key) } : {};
        },
        async set(values) {
          retrySetCalls++;
          if (failSet) throw new Error("transient write failure");
          for (const [k, v] of Object.entries(values)) retryStore.set(k, v);
        },
      }),
    });
    retryTracker.markSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(1, retrySetCalls);
    failSet = false;
    retryTracker.markSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(2, retrySetCalls);
    retryTracker.markSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(2, retrySetCalls);
  });

  should("极晚启动信号到达前二阶段竞争保护持续拦住新标签误跳", async () => {
    const settings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 场景 A & B：A@0 -> t=16 A 变外链 -> B@60 -> beginStartup@230 / @350。
    for (const signalAt of [230, 350]) {
      const timers = createManualTimers();
      const updates = [];
      const tabA = { id: 8, windowId: 9, active: true, url: "chrome://newtab/", incognito: false };
      const tabB = { id: 10, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [tabA];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      const jobA = nav.redirectNewTab({ ...tabA }, settings);
      await timers.advanceBy(16);
      tabA.url = "https://chat.example/link";
      await timers.advanceBy(44); // t = 60
      tabs.push(tabB);
      const jobB = nav.redirectNewTab({ ...tabB }, settings);
      await timers.advanceBy(40); // t = 100，A 到期离开
      assert.equal("not-new-tab", (await jobA).reason);
      assert.isFalse(nav.isStartupSettled());
      assert.equal([], updates);

      // t = 160，B 基础 100ms 到期后发现外部页接管/竞争，进入二阶段保护等待至 500ms（剩余 340ms）。
      await timers.advanceBy(60); // t = 160
      assert.equal([], updates);
      assert.equal(1, nav.tabSignalWaits.size);
      // 二阶段等待期间同 tabId 重复事件共享同一定时器。
      const dupB = nav.redirectNewTab({ ...tabB }, settings);
      assert.equal(1, timers.pending().length);

      await timers.advanceBy(signalAt - 160);
      assert.equal([], updates);
      nav.beginStartup();
      assert.equal(0, timers.pending().length);
      const startup = await nav.openConfiguredPage(settings);
      const [resB, resDupB] = await Promise.all([jobB, dupB]);
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", resB.reason);
      assert.equal("startup-existing-page", resDupB.reason);
      assert.equal([], updates);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }

    // 场景 C：窗口存在外部页但 A 始终停留在新标签页；B 在二阶段继续保护至 signal@230。
    {
      const timers = createManualTimers();
      const updates = [];
      const ext = { id: 7, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false };
      const tabB = { id: 10, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [ext, tabB];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) { updates.push({ tabId, at: timers.now(), url: properties.url }); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const jobB = nav.redirectNewTab({ ...tabB }, settings);
      await timers.advanceBy(230);
      assert.equal([], updates);
      nav.beginStartup();
      const startup = await nav.openConfiguredPage(settings);
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", (await jobB).reason);
      assert.equal([], updates);
      assert.equal(0, nav.tabSignalWaits.size);
    }

    // 场景 D：窗口含未解析标签（url=""），t=180 才出现外链，signal@250 到达仍零误跳。
    {
      const timers = createManualTimers();
      const updates = [];
      const unresolved = { id: 7, windowId: 9, active: true, url: "", incognito: false };
      const tabB = { id: 10, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [unresolved, tabB];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) { updates.push({ tabId, at: timers.now(), url: properties.url }); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const jobB = nav.redirectNewTab({ ...tabB }, settings);
      await timers.advanceBy(180);
      assert.equal([], updates);
      unresolved.pendingUrl = "https://chat.example/late-link";
      await timers.advanceBy(70); // t = 250
      assert.equal([], updates);
      nav.beginStartup();
      const startup = await nav.openConfiguredPage(settings);
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", (await jobB).reason);
      assert.equal([], updates);
      assert.equal(0, nav.tabSignalWaits.size);
    }

    // 场景 E：快速创建并关闭多个标签（含进入二阶段后关闭），所有定时器与集合立即归零。
    {
      const timers = createManualTimers();
      const updates = [];
      const ext = { id: 7, windowId: 9, active: true, url: "https://chat.example/keep", incognito: false };
      const tabs = [ext];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async update(tabId, properties) { updates.push({ tabId, properties }); },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      const jobs = [];
      for (const id of [51, 52, 53]) {
        const tab = { id, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
        tabs.push(tab);
        jobs.push(nav.redirectNewTab({ ...tab }, settings));
      }
      await timers.advanceBy(150); // 均进入二阶段保护
      assert.equal([], updates);
      assert.equal(3, nav.tabSignalWaits.size);
      for (const id of [51, 52, 53]) nav.forgetNewTab(id);
      assert.equal(0, timers.pending().length);
      const results = await Promise.all(jobs);
      assert.equal(["not-new-tab", "not-new-tab", "not-new-tab"], results.map((item) => item.reason));
      assert.equal([], updates);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }
  });

  should("单标签跳转或等待到期不宣布全局会话稳定，外部页迟到与窗口末尾新标签仍独立保护", async () => {
    const dualSettings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 问题一：起初只有扩展页和 A，A 在 100ms 跳转后不置全局稳定；
    // t=148 外部网页出现，t=180 创建 B，t=240 启动信号到达，B 零误跳。
    {
      const timers = createManualTimers();
      const updates = [];
      const ownTab = { id: 1, windowId: 9, active: true, url: "chrome-extension://ext/pages/mouse_options.html", incognito: false };
      const tabA = { id: 2, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const extTab = { id: 3, windowId: 9, active: false, url: "https://chat.example/late", incognito: false };
      const tabB = { id: 4, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [ownTab, tabA];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });
      nav.ownExtensionUrl = "chrome-extension://ext/";

      const jobA = nav.redirectNewTab({ ...tabA }, dualSettings);
      await timers.advanceBy(100);
      assert.isTrue((await jobA).redirected);
      // A 在干净窗口跳转成功，但未收到明确启动完成事件，绝不能宣布整个会话已稳定。
      assert.isFalse(nav.isStartupSettled());

      await timers.advanceBy(48); // t = 148，外部网页出现
      tabs.push(extTab);
      await timers.advanceBy(32); // t = 180，B 创建
      tabs.push(tabB);
      const jobB = nav.redirectNewTab({ ...tabB }, dualSettings);

      await timers.advanceBy(60); // t = 240，启动信号到达
      assert.isFalse(nav.isStartupSettled());
      assert.equal([2], updates.map((u) => u.tabId));
      nav.beginStartup();
      const startup = await nav.openConfiguredPage(dualSettings);
      const resB = await jobB;
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", resB.reason);
      assert.equal([2], updates.map((u) => u.tabId));
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }

    // 问题二：窗口已有外部页，A 在 t=500 到期跳转，B 在 t=450 创建、t=540 才收到启动信号；
    // A 的完成绝不能提前解除 B 的独立保护。
    {
      const timers = createManualTimers();
      const updates = [];
      const extTab = { id: 1, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false };
      const tabA = { id: 2, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabB = { id: 3, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [extTab, tabA];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      const jobA = nav.redirectNewTab({ ...tabA }, dualSettings);
      await timers.advanceBy(450); // t = 450，B 创建
      tabs.push(tabB);
      const jobB = nav.redirectNewTab({ ...tabB }, dualSettings);

      await timers.advanceBy(50); // t = 500，A 到期跳转
      assert.isTrue((await jobA).redirected);
      assert.isFalse(nav.isStartupSettled());
      assert.equal(1, nav.tabSignalWaits.size); // B 的等待必须保持 intact
      assert.equal([2], updates.map((u) => u.tabId));

      await timers.advanceBy(40); // t = 540，启动信号到达
      assert.equal([2], updates.map((u) => u.tabId));
      nav.beginStartup();
      const startup = await nav.openConfiguredPage(dualSettings);
      const resB = await jobB;
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", resB.reason);
      assert.equal([2], updates.map((u) => u.tabId));
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }

    // 3 标签并发错峰：A@0、B@180、C@460，signal@540；A 到期后 B、C 均保持受保护且互不取消。
    {
      const timers = createManualTimers();
      const updates = [];
      const extTab = { id: 1, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false };
      const tabA = { id: 2, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabB = { id: 3, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabC = { id: 4, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [extTab, tabA];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      const jobA = nav.redirectNewTab({ ...tabA }, dualSettings);
      await timers.advanceBy(180);
      tabs.push(tabB);
      const jobB = nav.redirectNewTab({ ...tabB }, dualSettings);
      await timers.advanceBy(280); // t = 460
      tabs.push(tabC);
      const jobC = nav.redirectNewTab({ ...tabC }, dualSettings);
      await timers.advanceBy(39); // t = 499，三个标签均受保护
      assert.equal([], updates);
      assert.equal(3, nav.tabSignalWaits.size);
      await timers.advanceBy(1); // t = 500，A 与 B 各自满 500ms 宽限到期，但 C 仍在一阶段（460+100=560）
      assert.isTrue((await jobA).redirected);
      assert.isTrue((await jobB).redirected);
      assert.isFalse(nav.isStartupSettled());
      assert.equal(1, nav.tabSignalWaits.size);
      assert.equal([2, 3], updates.map((u) => u.tabId).sort((a, b) => a - b));
      await timers.advanceBy(40); // t = 540，C 仍未跳转
      assert.equal([2, 3], updates.map((u) => u.tabId).sort((a, b) => a - b));
      nav.beginStartup();
      const startup = await nav.openConfiguredPage(dualSettings);
      const resC = await jobC;
      assert.equal("existing-page", startup.reason);
      assert.equal("startup-existing-page", resC.reason);
      assert.equal([2, 3], updates.map((u) => u.tabId).sort((a, b) => a - b));
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
    }

    // 正常会话已确认稳定后，窗口已有外部页时用户主动新建标签仍零等待跳转且不重复。
    {
      const timers = createManualTimers();
      const updates = [];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async get(id) { return { id, url: "chrome://newtab/", incognito: false }; },
          async update(tabId, properties) { updates.push({ tabId, properties }); },
        },
      });
      nav.markStartupSettled();
      for (const id of [91, 92, 93]) {
        const res = await nav.redirectNewTab({ id, url: "chrome://newtab/", incognito: false }, dualSettings);
        assert.isTrue(res.redirected);
        assert.equal(0, timers.pending().length);
      }
      assert.equal([91, 92, 93], updates.map((u) => u.tabId));
    }
  });

  should("同会话唤醒探针精准恢复并补写主标记，冷启动不假阳性，且覆盖四开关组合与故障重试", async () => {
    const dualSettings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 分支 A（问题三核心）：主标记丢失但前任 SW 已留下 normalModeKeyStateMapping，
    // 首次 sync() 立即识别为同会话后台唤醒、置位稳定并补写主标记，并发开 4 页全部零等待直通。
    {
      const sessionData = new Map([["normalModeKeyStateMapping", { j: { command: "scrollDown" } }]]);
      let getCalls = 0;
      let setCalls = 0;
      const timers = createManualTimers();
      const updates = [];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async get(id) { return { id, url: "chrome://newtab/", incognito: false }; },
          async update(tabId, properties) { updates.push({ tabId, properties }); },
        },
      });
      const tracker = api().createStartupSessionTracker({
        navigator: nav,
        wakeSessionKeys: ["normalModeKeyStateMapping", "commandToOptionsToKeys"],
        getStorage: () => ({
          async get(keys) {
            getCalls++;
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (sessionData.has(k)) out[k] = sessionData.get(k);
            return out;
          },
          async set(values) {
            setCalls++;
            for (const [k, v] of Object.entries(values)) sessionData.set(k, v);
          },
        }),
      });
      await tracker.sync();
      assert.isTrue(nav.isStartupSettled());
      assert.equal(1, getCalls);
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(true, sessionData.get(api().SESSION_SETTLED_KEY));
      assert.equal(1, setCalls);

      // 恢复期间并发打开 4 页全部 0 timer 直通。
      const results = await Promise.all(
        [101, 102, 103, 104].map((id) =>
          nav.redirectNewTab({ id, url: "chrome://newtab/", incognito: false }, dualSettings)
        ),
      );
      assert.isTrue(results.every((r) => r.redirected));
      assert.equal(0, timers.pending().length);
      assert.equal([101, 102, 103, 104], updates.map((u) => u.tabId));
      // 已稳定后不再重复读取或写入存储。
      await tracker.sync();
      assert.equal(1, getCalls);
      tracker.markSettled();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(1, setCalls);
    }

    // 分支 B（防冷启动假阳性）：首次探针读空后即使本轮 Commands.init() 写入 normalModeKeyStateMapping，
    // 后续重试 sync() 也只查主标记，绝不误判已稳定，直至外部写入主标记 true 才稳定。
    {
      const sessionData = new Map();
      const requestedKeys = [];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 5000,
        tabsApi: { async update() {} },
      });
      const tracker = api().createStartupSessionTracker({
        navigator: nav,
        wakeSessionKeys: ["normalModeKeyStateMapping", "commandToOptionsToKeys"],
        getStorage: () => ({
          async get(keys) {
            requestedKeys.push(keys);
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (sessionData.has(k)) out[k] = sessionData.get(k);
            return out;
          },
          async set(values) {
            for (const [k, v] of Object.entries(values)) sessionData.set(k, v);
          },
        }),
      });
      await tracker.sync();
      assert.isFalse(nav.isStartupSettled());
      assert.equal(
        [api().SESSION_SETTLED_KEY, "normalModeKeyStateMapping", "commandToOptionsToKeys"],
        requestedKeys[0],
      );
      sessionData.set("normalModeKeyStateMapping", { j: { command: "scrollDown" } });
      await tracker.sync();
      assert.isFalse(nav.isStartupSettled());
      assert.equal(api().SESSION_SETTLED_KEY, requestedKeys[1]);

      sessionData.set(api().SESSION_SETTLED_KEY, true);
      await tracker.sync();
      assert.isTrue(nav.isStartupSettled());
      assert.equal(api().SESSION_SETTLED_KEY, requestedKeys[2]);
    }

    // 分支 C：首次探针挂起期间若 beginStartup() 已介入，探针返回后绝不越权置位 startupSettled。
    {
      let releaseGet;
      let getStarted;
      const getEntered = new Promise((r) => getStarted = r);
      const getGate = new Promise((r) => releaseGet = r);
      const nav = new (api().BrowserStartupNavigator)({ startupSignalWaitMs: 100 });
      const tracker = api().createStartupSessionTracker({
        navigator: nav,
        wakeSessionKeys: ["normalModeKeyStateMapping"],
        getStorage: () => ({
          async get() {
            getStarted();
            await getGate;
            return { normalModeKeyStateMapping: { j: { command: "scrollDown" } } };
          },
          async set() {},
        }),
      });
      const pendingSync = tracker.sync();
      await getEntered;
      nav.beginStartup();
      releaseGet();
      await pendingSync;
      assert.isFalse(nav.isStartupSettled());
    }

    // 分支 D：读取暂时失败再恢复、写入失败不阻断且内存直通并允许重试。
    {
      const sessionData = new Map();
      let failGet = true;
      let failSet = true;
      let setCalls = 0;
      const nav = new (api().BrowserStartupNavigator)({ startupSignalWaitMs: 5000 });
      const tracker = api().createStartupSessionTracker({
        navigator: nav,
        wakeSessionKeys: ["normalModeKeyStateMapping"],
        getStorage: () => ({
          async get(keys) {
            if (failGet) throw new Error("transient read error");
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (sessionData.has(k)) out[k] = sessionData.get(k);
            return out;
          },
          async set(values) {
            setCalls++;
            if (failSet) throw new Error("transient write error");
            for (const [k, v] of Object.entries(values)) sessionData.set(k, v);
          },
        }),
      });
      await tracker.sync();
      assert.isFalse(nav.isStartupSettled());
      failGet = false;
      sessionData.set(api().SESSION_SETTLED_KEY, true);
      await tracker.sync();
      assert.isTrue(nav.isStartupSettled());

      // 另一实例测试写入失败不抛错、内存仍直通且下次可重试成功。
      const nav2 = new (api().BrowserStartupNavigator)({ startupSignalWaitMs: 5000 });
      const tracker2 = api().createStartupSessionTracker({
        navigator: nav2,
        getStorage: () => ({
          async get() { return {}; },
          async set(values) {
            setCalls++;
            if (failSet) throw new Error("transient write error");
            for (const [k, v] of Object.entries(values)) sessionData.set(k, v);
          },
        }),
      });
      tracker2.markSettled();
      assert.isTrue(nav2.isStartupSettled());
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(1, setCalls);
      failSet = false;
      tracker2.markSettled();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(2, setCalls);
      tracker2.markSettled();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(2, setCalls);
    }

    // 分支 E：两个开关（enabled × newTabEnabled）全部 4 种组合语义正确。
    for (const enabled of [false, true]) {
      for (const newTabEnabled of [false, true]) {
        const timers = createManualTimers();
        const updates = [];
        const nav = new (api().BrowserStartupNavigator)({
          startupSignalWaitMs: 100,
          setTimeoutFn: timers.setTimeoutFn,
          clearTimeoutFn: timers.clearTimeoutFn,
          tabsApi: {
            async get(id) { return { id, url: "chrome://newtab/", incognito: false }; },
            async update(tabId, properties) { updates.push({ tabId, properties }); },
          },
        });
        const job = nav.redirectNewTab(
          { id: 201, url: "chrome://newtab/", incognito: false },
          { browserStartup: { enabled, newTabEnabled, url: "https://home.example/" } },
        );
        if (!newTabEnabled) {
          assert.equal("disabled", (await job).reason);
          assert.equal(0, timers.pending().length);
          assert.equal([], updates);
        } else if (!enabled) {
          assert.isTrue((await job).redirected);
          assert.equal(0, timers.pending().length);
          assert.isFalse(nav.isStartupSettled());
          assert.equal(1, updates.length);
        } else {
          assert.equal(1, timers.pending().length);
          timers.flushAll();
          assert.isTrue((await job).redirected);
          assert.isFalse(nav.isStartupSettled());
          assert.equal(1, updates.length);
        }
      }
    }
  });

  should("首次读取失败在本地写入前可重试唤醒探针，写入开始后仅点查主标记防冷启动假阳性", async () => {
    const dualSettings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 场景 A（主标记始终缺失、键位缓存原本存在、本轮尚未写入键位缓存）：
    // 首次 sync() 读取抛错后不得耗尽探针机会，第 2 次 sync() 恢复正常后命中既有键位缓存并补写主标记，
    // 后续连续 5 个新标签全部 0 timer、0 全量窗口查询直通。
    {
      const sessionData = new Map([["normalModeKeyStateMapping", { j: { command: "scrollDown" } }]]);
      const calls = [];
      let failFirst = true;
      let queryCalls = 0;
      let getAllCalls = 0;
      let setCalls = 0;
      const timers = createManualTimers();
      const updates = [];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async get(id) { return { id, windowId: 7, url: "chrome://newtab/", incognito: false }; },
          async query() {
            queryCalls++;
            return [{ id: 66, windowId: 7, url: "https://chat.example/link", incognito: false }];
          },
          async update(tabId, properties) { updates.push({ tabId, properties }); },
        },
        windowsApi: {
          async getAll() {
            getAllCalls++;
            return [{ id: 7, type: "normal", focused: true }];
          },
        },
      });
      const wakeKeys = ["normalModeKeyStateMapping", "commandToOptionsToKeys"];
      const tracker = api().createStartupSessionTracker({
        navigator: nav,
        wakeSessionKeys: wakeKeys,
        canProbeWakeKeys: () => true,
        getStorage: () => ({
          async get(keys) {
            calls.push(keys);
            if (failFirst) {
              failFirst = false;
              throw new Error("transient read failure");
            }
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (sessionData.has(k)) out[k] = sessionData.get(k);
            return out;
          },
          async set(values) {
            setCalls++;
            for (const [k, v] of Object.entries(values)) sessionData.set(k, v);
          },
        }),
      });

      await tracker.sync();
      assert.isFalse(nav.isStartupSettled());
      assert.equal(1, calls.length);
      await tracker.sync();
      assert.isTrue(nav.isStartupSettled());
      assert.equal([api().SESSION_SETTLED_KEY, ...wakeKeys], calls[1]);
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(true, sessionData.get(api().SESSION_SETTLED_KEY));
      assert.equal(1, setCalls);

      for (const id of [1, 2, 3, 4, 5]) {
        await tracker.sync();
        const res = await nav.redirectNewTab({ id, windowId: 7, url: "chrome://newtab/", incognito: false }, dualSettings);
        assert.isTrue(res.redirected);
        assert.equal(0, timers.pending().length);
        nav.forgetNewTab(id);
      }
      assert.equal(0, queryCalls);
      assert.equal(0, getAllCalls);
      assert.equal([1, 2, 3, 4, 5], updates.map((u) => u.tabId));
    }

    // 场景 B（防冷启动假阳性）：首次 sync() 读取抛错后，本轮开始写入键位缓存（canProbeWakeKeys()=false），
    // 即使 storage.data 已出现 normalModeKeyStateMapping，后续重试也只查主标记，绝不误判稳定。
    {
      const sessionData = new Map();
      const calls = [];
      let failFirst = true;
      let keyWriteStarted = false;
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 5000,
        tabsApi: { async update() {} },
      });
      const tracker = api().createStartupSessionTracker({
        navigator: nav,
        wakeSessionKeys: ["normalModeKeyStateMapping", "commandToOptionsToKeys"],
        canProbeWakeKeys: () => !keyWriteStarted,
        getStorage: () => ({
          async get(keys) {
            calls.push(keys);
            if (failFirst) {
              failFirst = false;
              throw new Error("transient read failure");
            }
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (sessionData.has(k)) out[k] = sessionData.get(k);
            return out;
          },
          async set(values) {
            for (const [k, v] of Object.entries(values)) sessionData.set(k, v);
          },
        }),
      });

      await tracker.sync();
      assert.isFalse(nav.isStartupSettled());
      keyWriteStarted = true;
      sessionData.set("normalModeKeyStateMapping", { j: { command: "scrollDown" } });
      await tracker.sync();
      assert.isFalse(nav.isStartupSettled());
      assert.equal(api().SESSION_SETTLED_KEY, calls[1]);

      sessionData.set(api().SESSION_SETTLED_KEY, true);
      await tracker.sync();
      assert.isTrue(nav.isStartupSettled());
      assert.equal(api().SESSION_SETTLED_KEY, calls[2]);
    }

    // 场景 C：仅剩任一辅助键（含 mapKeyRegistry、passNextKeyKeys、useVimLikeEscape）均可唤醒恢复并补写主标记。
    for (const [auxKey, auxValue] of [
      ["mapKeyRegistry", {}],
      ["passNextKeyKeys", []],
      ["useVimLikeEscape", true],
    ]) {
      const sessionData = new Map([[auxKey, auxValue]]);
      const nav = new (api().BrowserStartupNavigator)({ startupSignalWaitMs: 100 });
      const tracker = api().createStartupSessionTracker({
        navigator: nav,
        wakeSessionKeys: [
          "normalModeKeyStateMapping",
          "commandToOptionsToKeys",
          "mapKeyRegistry",
          "passNextKeyKeys",
          "useVimLikeEscape",
        ],
        getStorage: () => ({
          async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of list) if (sessionData.has(k)) out[k] = sessionData.get(k);
            return out;
          },
          async set(values) {
            for (const [k, v] of Object.entries(values)) sessionData.set(k, v);
          },
        }),
      });
      await tracker.sync();
      assert.isTrue(nav.isStartupSettled());
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(true, sessionData.get(api().SESSION_SETTLED_KEY));
    }

    // 场景 D：全部会话缓存清空或存储不可用时的本地快路径：
    // 调整原因：原断言基于导航器 createdAt 且要求全局 tabSignalWaits.size === 0，
    // 会导致（1）后台存活超 2s 时首个原生新标签跳过保护，以及（2）连续高频开页队列无法清空而持续降速。
    // 现改为以首个符合条件的原生新标签事件（tab0@0）锚定有限保护期：
    // - t < 2000ms 仍执行 100ms 独立保护；
    // - t >= 2000ms 且 tabX 仍在途等待时，新标签 tabY 可独立走快路径，但绝不取消 tabX 且同 tabX 重复事件不可绕过；
    // - tabY 走快路径不置位 startupSettled、0 timer、0 窗口查询；
    // - 仍保留用户外链优先、无痕保护、单标签去重及迟来 beginStartup() 屏障语义。
    {
      const timers = createManualTimers();
      const updates = [];
      let queryCalls = 0;
      let getAllCalls = 0;
      const tabStates = new Map();
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        startupMaxWaitMs: 50,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async get(id) { return tabStates.get(id) || { id, windowId: 7, url: "chrome://newtab/", incognito: false }; },
          async query() {
            queryCalls++;
            return [{ id: 66, windowId: 7, url: "https://chat.example/existing", incognito: false }];
          },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            const existing = tabStates.get(tabId);
            if (existing) Object.assign(existing, properties);
          },
        },
        windowsApi: {
          async getAll() {
            getAllCalls++;
            return [{ id: 7, type: "normal", focused: true }];
          },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      // t = 0：首个符合条件的原生新标签 tab0 锚定 coldStartOriginAt = 0 并完成保护跳转。
      const tab0 = { id: 9, windowId: 7, url: "chrome://newtab/", incognito: false };
      tabStates.set(9, tab0);
      const job0 = nav.redirectNewTab({ ...tab0 }, dualSettings);
      await timers.advanceBy(500);
      assert.isTrue((await job0).redirected);
      assert.isFalse(nav.isStartupSettled());

      // t = 1950ms（未满 2000ms 默认阈值，即使 startupMaxWaitMs 设为 50 也不提前启用快路径）
      await timers.advanceBy(1450);
      const tabX = { id: 10, windowId: 7, url: "chrome://newtab/", incognito: false };
      tabStates.set(10, tabX);
      const jobX = nav.redirectNewTab({ ...tabX }, dualSettings);
      assert.equal(1, nav.tabSignalWaits.size);
      assert.equal(1, timers.pending().length);

      // t = 2010ms：已满 2000ms，tabX 仍在途等待；
      // 同 tabX 的重复事件不可绕过保护，但新标签 tabY 可独立走快路径且绝不取消 tabX 的等待。
      await timers.advanceBy(60);
      assert.isTrue(nav.tabSignalWaits.has(10));
      assert.isFalse(nav.isLocalFastPathActive(10));
      const dupJobX = nav.redirectNewTab({ ...tabX }, dualSettings);
      assert.equal(1, timers.pending().length);
      assert.isFalse(updates.some((u) => u.tabId === 10));

      const queryBeforeY = queryCalls;
      const getAllBeforeY = getAllCalls;
      const tabY = { id: 11, windowId: 7, url: "chrome://newtab/", incognito: false };
      tabStates.set(11, tabY);
      assert.isTrue(nav.isLocalFastPathActive(11));
      const resY = await nav.redirectNewTab({ ...tabY }, dualSettings);
      assert.isTrue(resY.redirected);
      assert.equal(queryBeforeY, queryCalls);
      assert.equal(getAllBeforeY, getAllCalls);
      assert.isTrue(nav.tabSignalWaits.has(10));
      assert.isFalse(updates.some((u) => u.tabId === 10));

      // 推进 X 完成并释放（含二阶段宽限）
      await timers.advanceBy(600);
      assert.isTrue((await jobX).redirected);
      assert.equal("already-redirected", (await dupJobX).reason);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
      assert.isFalse(nav.isStartupSettled());

      // t = 2610ms 且无在途等待：后续新标签直接快路径跳转，0 timer、0 全量窗口查询。
      const queryBefore = queryCalls;
      const getAllBefore = getAllCalls;
      const tabZ = { id: 12, windowId: 7, url: "chrome://newtab/", incognito: false };
      tabStates.set(12, tabZ);
      const resZ = await nav.redirectNewTab({ ...tabZ }, dualSettings);
      assert.isTrue(resZ.redirected);
      assert.equal(0, timers.pending().length);
      assert.equal(queryBefore, queryCalls);
      assert.equal(getAllBefore, getAllCalls);
      assert.isFalse(nav.isStartupSettled());

      // 单标签去重：重复事件不二次更新。
      const resZDup = await nav.redirectNewTab({ id: 12, windowId: 7, url: "chrome://newtab/", incognito: false }, dualSettings);
      assert.equal("already-redirected", resZDup.reason);

      // 外链优先：快路径下 tabs.get 显示已跳转外链则不覆盖。
      tabStates.set(13, { id: 13, windowId: 7, url: "https://chat.example/user-link", incognito: false });
      const resExt = await nav.redirectNewTab({ id: 13, windowId: 7, url: "chrome://newtab/", incognito: false }, dualSettings);
      assert.equal("not-new-tab", resExt.reason);

      // 无痕保护。
      const resIncog = await nav.redirectNewTab({ id: 14, windowId: 8, url: "chrome://newtab/", incognito: true }, dualSettings);
      assert.equal("not-new-tab", resIncog.reason);

      // 迟来 beginStartup() 立即解除本地快路径并进入启动屏障。
      nav.beginStartup();
      tabStates.set(15, { id: 15, windowId: 7, url: "chrome://newtab/", incognito: false });
      const jobLate = nav.redirectNewTab({ id: 15, windowId: 7, url: "chrome://newtab/", incognito: false }, dualSettings);
      assert.equal(0, timers.pending().length);
      nav.finishStartup(true);
      assert.equal("startup-existing-page", (await jobLate).reason);

      // 关闭清理后无残余记录。
      for (const id of [9, 10, 11, 12, 13, 14, 15]) nav.forgetNewTab(id);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
      assert.equal(0, nav.tabColdStartProtections.size);
      assert.equal(0, timers.pending().length);
    }
  });

  should("后台存活超过两秒的首个原生新标签仍受保护，且连续高频开页无需清空队列即可恢复快路径", async () => {
    const dualSettings = {
      browserStartup: { enabled: true, newTabEnabled: true, url: "https://home.example/" },
    };

    // 问题一（首标签保护）：无论后台存活多久，只要尚未收到过任何符合条件的原生新标签事件，
    // isLocalFastPathActive() 必须为 false；首个原生新标签必须进入冷启动保护窗口。
    for (const bgAge of [1750, 2150, 10000]) {
      const timers = createManualTimers();
      const updates = [];
      const extTab = { id: 1, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false };
      const firstTab = { id: 2, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [extTab];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      await timers.advanceBy(bgAge);
      assert.isFalse(nav.isLocalFastPathActive());
      assert.isFalse(nav.isLocalFastPathActive(firstTab.id));

      tabs.push(firstTab);
      const job = nav.redirectNewTab({ ...firstTab }, dualSettings);
      assert.equal(1, nav.tabSignalWaits.size);
      assert.equal([], updates);

      await timers.advanceBy(40);
      assert.equal([], updates);
      nav.beginStartup();
      const decision = await nav.openConfiguredPage(dualSettings);
      const res = await job;
      assert.equal("existing-page", decision.reason);
      assert.equal("startup-existing-page", res.reason);
      assert.equal([], updates);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
      assert.equal(0, nav.tabColdStartProtections?.size ?? 0);
    }

    // 问题一补充（始终无启动信号）：后台存活 2150ms 后打开首个原生新标签，
    // 在有限保护期到期后仍恰好跳转一次，不置位 startupSettled；
    // 且后续新标签在 coldStartOriginAt + 2000ms 前继续等待，到期后才走快路径。
    for (const hasExternal of [true, false]) {
      const timers = createManualTimers();
      const updates = [];
      let queryCalls = 0;
      let getAllCalls = 0;
      const tabs = hasExternal
        ? [{ id: 1, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false }]
        : [];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() {
            queryCalls++;
            return tabs.map((item) => ({ ...item }));
          },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() {
            getAllCalls++;
            return [{ id: 9, type: "normal", focused: true }];
          },
        },
      });

      await timers.advanceBy(2150);
      const firstTab = { id: 10, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      tabs.push(firstTab);
      const firstJob = nav.redirectNewTab({ ...firstTab }, dualSettings);
      assert.equal(1, nav.tabSignalWaits.size);

      const expectedWait = hasExternal ? 500 : 100;
      await timers.advanceBy(expectedWait - 1);
      assert.equal([], updates);
      await timers.advanceBy(1);
      assert.isTrue((await firstJob).redirected);
      assert.equal(1, updates.length);
      assert.equal(10, updates[0].tabId);
      assert.equal(2150 + expectedWait, updates[0].at);
      assert.isFalse(nav.isStartupSettled());
      assert.isFalse(nav.isLocalFastPathActive());

      // 未满 coldStartOriginAt + 2000ms 前的后续新标签仍进入保护等待。
      await timers.advanceBy(1900 - expectedWait); // 距首标签 1900ms
      const midTab = { id: 11, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      tabs.push(midTab);
      const midJob = nav.redirectNewTab({ ...midTab }, dualSettings);
      assert.equal(1, nav.tabSignalWaits.size);
      await timers.advanceBy(100); // 距首标签 2000ms，midTab 一阶段到期（干净窗口会立即完成，外部页窗口继续至 2000+）
      if (hasExternal) {
        assert.isTrue(nav.isLocalFastPathActive(12));
      } else {
        assert.isTrue((await midJob).redirected);
      }

      // 到达 coldStartOriginAt + 2000ms 后，新标签无需等待且不触发全量窗口查询。
      const qBefore = queryCalls;
      const gBefore = getAllCalls;
      const fastTab = { id: 12, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      tabs.push(fastTab);
      const fastRes = await nav.redirectNewTab({ ...fastTab }, dualSettings);
      assert.isTrue(fastRes.redirected);
      assert.equal(qBefore, queryCalls);
      assert.equal(gBefore, getAllCalls);
      assert.isFalse(nav.isStartupSettled());

      await timers.advanceBy(600);
      assert.isTrue((await midJob).redirected);
      assert.equal(3, updates.length);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
      assert.equal(0, nav.tabColdStartProtections?.size ?? 0);
    }

    // 问题二（连续高频开页自动恢复快路径 + 保护在途标签 + 同标签重复事件不可绕过）：
    // 每 60ms 创建一个新标签，共 70 个（t = 0 .. 4140ms），队列持续非空。
    {
      const timers = createManualTimers();
      const updates = [];
      let queryCalls = 0;
      let getAllCalls = 0;
      const extTab = { id: 1, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false };
      const tabs = [extTab];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() {
            queryCalls++;
            return tabs.map((item) => ({ ...item }));
          },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() {
            getAllCalls++;
            return [{ id: 9, type: "normal", focused: true }];
          },
        },
      });

      const jobs = [];
      let dupJob33 = null;
      const tabIds = [];
      for (let i = 0; i < 70; i++) {
        const t = i * 60;
        const tabId = 100 + i;
        tabIds.push(tabId);
        const tab = { id: tabId, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
        tabs.push(tab);

        if (i === 34) {
          // t = 2040ms：tab 33（t = 1980ms）仍在 tabSignalWaits 中等待（到期于 t = 2080ms）。
          assert.isTrue(nav.tabSignalWaits.has(133));
          assert.isFalse(nav.isLocalFastPathActive(133));
          const timersBeforeDup = timers.pending().length;
          dupJob33 = nav.redirectNewTab({ id: 133, windowId: 9, url: "chrome://newtab/", incognito: false }, dualSettings);
          assert.equal(timersBeforeDup, timers.pending().length);
          assert.isFalse(updates.some((u) => u.tabId === 133));

          // 新标签 34 必须立即识别为快路径，无需等待 tab 33 清空队列，且不取消 tab 33 的等待。
          assert.isTrue(nav.isLocalFastPathActive(tabId));
          const qBefore34 = queryCalls;
          const gBefore34 = getAllCalls;
          const job34 = nav.redirectNewTab({ ...tab }, dualSettings);
          jobs.push(job34);
          assert.isTrue((await job34).redirected);
          assert.isTrue(nav.tabSignalWaits.has(133));
          assert.equal(qBefore34, queryCalls);
          assert.equal(gBefore34, getAllCalls);
          assert.isFalse(updates.some((u) => u.tabId === 133));
        } else {
          const qBefore = queryCalls;
          const gBefore = getAllCalls;
          const job = nav.redirectNewTab({ ...tab }, dualSettings);
          jobs.push(job);
          if (i >= 35) {
            assert.isTrue((await job).redirected);
            assert.equal(qBefore, queryCalls);
            assert.equal(gBefore, getAllCalls);
          }
        }

        if (i === 33) {
          assert.equal(1980, t);
          assert.isTrue(nav.tabSignalWaits.has(tabId));
        }
        if (i < 69) await timers.advanceBy(60);
      }

      await timers.advanceBy(600);
      const results = await Promise.all(jobs);
      assert.isTrue(results.every((r) => r.redirected));
      assert.equal("already-redirected", (await dupJob33).reason);
      assert.equal(70, updates.length);
      assert.equal(70, new Set(updates.map((u) => u.tabId)).size);
      // t >= 2040ms 的所有新标签（i = 34..69）均在创建当刻完成跳转。
      for (let i = 34; i < 70; i++) {
        const u = updates.find((item) => item.tabId === 100 + i);
        assert.equal(i * 60, u.at);
      }
      assert.isFalse(nav.isStartupSettled());
      for (const id of tabIds) nav.forgetNewTab(id);
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
      assert.equal(0, nav.tabColdStartProtections?.size ?? 0);
    }

    // 跨阈值在途标签 + 同标签重复事件 + 迟来 beginStartup()：
    // tabY 在 t=2010 走快路径，但不得影响在途 tabX（含重复事件）在 t=2030 服从启动决策。
    {
      const timers = createManualTimers();
      const updates = [];
      const extTab = { id: 1, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false };
      const tab0 = { id: 2, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabX = { id: 50, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabY = { id: 51, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [extTab, tab0];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) { return { ...tabs.find((item) => item.id === id) }; },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      const job0 = nav.redirectNewTab({ ...tab0 }, dualSettings);
      await timers.advanceBy(500);
      assert.isTrue((await job0).redirected);

      await timers.advanceBy(1450); // t = 1950ms
      tabs.push(tabX);
      const jobX = nav.redirectNewTab({ ...tabX }, dualSettings);
      assert.isTrue(nav.tabSignalWaits.has(50));

      await timers.advanceBy(60); // t = 2010ms
      const dupX = nav.redirectNewTab({ ...tabX }, dualSettings);
      tabs.push(tabY);
      const jobY = nav.redirectNewTab({ ...tabY }, dualSettings);
      assert.isTrue((await jobY).redirected);
      assert.equal(2010, updates.find((u) => u.tabId === 51).at);
      assert.isFalse(updates.some((u) => u.tabId === 50));
      assert.isTrue(nav.tabSignalWaits.has(50));

      await timers.advanceBy(20); // t = 2030ms
      nav.beginStartup();
      const decision = await nav.openConfiguredPage(dualSettings);
      assert.equal("existing-page", decision.reason);
      assert.equal("startup-existing-page", (await jobX).reason);
      assert.equal("startup-existing-page", (await dupX).reason);
      assert.isFalse(updates.some((u) => u.tabId === 50));
      assert.equal(0, nav.tabSignalWaits.size);
      assert.equal(0, nav.inFlightRedirects.size);
      assert.equal(0, nav.tabColdStartProtections?.size ?? 0);
    }

    // 快路径异步 tabs.get 挂起期间收到迟来 beginStartup()，返回后必须服从启动屏障。
    {
      const timers = createManualTimers();
      const updates = [];
      let releaseGet;
      let getEntered;
      let holdNextGet = false;
      const entered = new Promise((r) => getEntered = r);
      const gate = new Promise((r) => releaseGet = r);
      const extTab = { id: 1, windowId: 9, active: true, url: "https://chat.example/existing", incognito: false };
      const tab0 = { id: 2, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabLate = { id: 60, windowId: 9, active: false, url: "chrome://newtab/", incognito: false };
      const tabs = [extTab, tab0];
      const nav = new (api().BrowserStartupNavigator)({
        startupSignalWaitMs: 100,
        startupSettleMs: 500,
        now: timers.now,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        tabsApi: {
          async query() { return tabs.map((item) => ({ ...item })); },
          async get(id) {
            if (holdNextGet && id === 60) {
              holdNextGet = false;
              getEntered();
              await gate;
            }
            return { ...tabs.find((item) => item.id === id) };
          },
          async create() { throw new Error("不应创建标签"); },
          async update(tabId, properties) {
            updates.push({ tabId, at: timers.now(), url: properties.url });
            Object.assign(tabs.find((item) => item.id === tabId), properties);
          },
        },
        windowsApi: {
          async getAll() { return [{ id: 9, type: "normal", focused: true }]; },
          async create() { throw new Error("不应创建窗口"); },
        },
      });

      const job0 = nav.redirectNewTab({ ...tab0 }, dualSettings);
      await timers.advanceBy(500);
      assert.isTrue((await job0).redirected);
      await timers.advanceBy(1500); // t = 2000ms
      assert.isTrue(nav.isLocalFastPathActive(60));

      tabs.push(tabLate);
      holdNextGet = true;
      const jobLate = nav.redirectNewTab({ ...tabLate }, dualSettings);
      await entered;
      nav.beginStartup();
      const decision = await nav.openConfiguredPage(dualSettings);
      releaseGet();
      assert.equal("existing-page", decision.reason);
      assert.equal("startup-existing-page", (await jobLate).reason);
      assert.isFalse(updates.some((u) => u.tabId === 60));
    }
  });
});
