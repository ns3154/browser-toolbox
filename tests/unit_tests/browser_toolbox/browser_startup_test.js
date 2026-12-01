import "../test_helper.js";
import "../../../lib/browser_toolbox/browser_startup.js";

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
});
