import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../background_scripts/browser_toolbox/tools/tool_input_token_store.js";
import "../../../../background_scripts/browser_toolbox/tools/tool_launcher.js";
import "../../../../background_scripts/browser_toolbox/tools/tool_context_menu_manager.js";

context("BrowserToolbox context menu manager", () => {
  should("rebuild stable configured and all-tool menu branches", async () => {
    const created = [];
    let clicked;
    const contextMenus = {
      create(properties) {
        created.push(properties);
      },
      removeAll(callback) {
        created.length = 0;
        callback();
      },
      onClicked: {
        addListener(listener) {
          clicked = listener;
        },
      },
    };
    const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
      contextMenus,
      settingsRepository: {
        getSettings: () => ({
          tools: {
            enabled: true,
            smartSelection: { enabled: true, contextMenu: true },
            contextMenu: {
              enabled: true,
              toolIds: ["json.format", "text.diff", "codec.transform"],
            },
          },
        }),
      },
      openSettings: () => {},
    });
    assert.isTrue(await manager.reconcile());
    assert.isTrue(typeof clicked === "function");
    const ids = created.map((item) => item.id);
    assert.equal(ids.length, new Set(ids).size);
    assert.isTrue(ids.includes("browser-toolbox.root"));
    assert.isTrue(ids.includes("browser-toolbox.all-tools"));
    assert.isTrue(ids.includes("browser-toolbox.manage-tools"));
    assert.isTrue(ids.includes("browser-toolbox.configured-tool.json.format"));
    assert.isTrue(ids.includes("browser-toolbox.tool.table.convert"));
    const smartLinkEntries = [
      ["browser-toolbox.smart-link.link", ["link"]],
      ["browser-toolbox.smart-link.link-preview", ["link"]],
      ["browser-toolbox.smart-link.page", ["page", "selection"]],
      ["browser-toolbox.smart-link.page-preview", ["page", "selection"]],
    ];
    const smartLinkIds = new Set(smartLinkEntries.map(([id]) => id));
    assert.equal(4, created.filter((item) => smartLinkIds.has(item.id)).length);
    for (const [id, contexts] of smartLinkEntries) {
      const item = created.find((entry) => entry.id === id);
      assert.equal("browser-toolbox.root", item.parentId);
      assert.equal(contexts, item.contexts);
      assert.equal(["http://*/*", "https://*/*"], item.documentUrlPatterns);
      assert.isTrue(typeof item.title === "string" && item.title.length > 0);
    }
    assert.equal(5, created.filter((item) =>
      item.parentId === "browser-toolbox.root" && !smartLinkIds.has(item.id)
    ).length - 2);
    assert.equal(["selection"], created.find((item) => item.id === "browser-toolbox.smart-selection").contexts);
    assert.isTrue(
      created
        .filter((item) =>
          item.parentId === "browser-toolbox.root" && item.id.includes("configured-tool")
        )
        .every((item) => item.contexts.includes("all")),
    );
    assert.isTrue(
      created
        .filter((item) => item.parentId === "browser-toolbox.all-tools")
        .filter((item) => !item.id.includes("page.markdown."))
        .every((item) => item.contexts.includes("all")),
    );
    assert.equal(["page", "selection"], created
      .filter((item) => item.parentId === "browser-toolbox.all-tools" && item.id.includes("page.markdown."))
      .map((item) => item.contexts[0]));
    const toolIds = BrowserToolboxToolRegistry.list({ source: "selection", surface: "contextMenu" })
      .map((descriptor) => descriptor.id);
    await manager.reconcile({ tools: { contextMenu: { enabled: true, toolIds } } });
    assert.equal(
      toolIds.flatMap((id) => id === "page.markdown"
        ? ["browser-toolbox.configured-tool.page.markdown.page", "browser-toolbox.configured-tool.page.markdown.selection"]
        : [BrowserToolboxToolContextMenuManager.configuredToolIdForMenu(id)]),
      created.filter((item) => item.id.includes("configured-tool")).map((item) => item.id),
    );
    await manager.reconcile({ tools: { contextMenu: { enabled: true, toolIds: [] } } });
    assert.equal(0, created.filter((item) => item.id.includes("configured-tool")).length);
    assert.isTrue(created.some((item) => item.id === "browser-toolbox.all-tools"));
  });

  should("serialize overlapping reconciliations", async () => {
    const created = [];
    let activeCreates = 0;
    let maxActiveCreates = 0;
    const contextMenus = {
      create(properties, callback) {
        activeCreates++;
        maxActiveCreates = Math.max(maxActiveCreates, activeCreates);
        created.push(properties);
        queueMicrotask(() => {
          activeCreates--;
          callback?.();
        });
      },
      removeAll(callback) {
        created.length = 0;
        queueMicrotask(callback);
      },
      onClicked: { addListener() {} },
    };
    const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
      contextMenus,
      settingsRepository: {
        getSettings: () => ({
          tools: {
            enabled: true,
            contextMenu: { enabled: true, toolIds: ["json.format"] },
          },
        }),
      },
    });
    await Promise.all([manager.reconcile(), manager.reconcile()]);
    assert.equal(1, maxActiveCreates);
    assert.equal(created.length, new Set(created.map((item) => item.id)).size);
  });

  should("preserve selected input and open an empty tool page without selection", async () => {
    const originalGetURL = chrome.runtime.getURL;
    const originalCreateTab = chrome.tabs.create;
    const originalGetTab = chrome.tabs.get;
    const originalUpdateTab = chrome.tabs.update;
    const originalRepository = globalThis.BrowserToolboxSettingsRepositoryInstance;
    globalThis.BrowserToolboxSettingsRepositoryInstance = { ensureLoaded: async () => ({ tools: { enabled: true } }) };
    const source = {
      id: 7, index: 2, windowId: 3, incognito: false, active: true,
      url: "https://example.test/doc", status: "complete",
    };
    const menu = {
      menuItemId: "browser-toolbox.tool.json.format", pageUrl: source.url, editable: false,
    };
    const input = '{"ok":true}';
    const opened = [];
    chrome.runtime.getURL = (path) => `chrome-extension://test/${path}`;
    let created = 0;
    let blank;
    chrome.tabs.create = async (properties) => {
      // 模拟首次空白导航已提交，创建回执和后续读取分别返回同一标签的独立快照。
      const tab = {
        id: 42 + created++, incognito: source.incognito, status: "complete",
        pinned: false, discarded: false, highlighted: properties.active, ...properties,
      };
      if (tab.url === "about:blank") blank = tab;
      else opened.push(tab);
      return { ...tab };
    };
    chrome.tabs.get = async (id) => {
      if (id === source.id) return { ...source };
      assert.equal(blank.id, id);
      return { ...blank };
    };
    chrome.tabs.update = async (id, properties) => {
      assert.equal(blank.id, id);
      const tab = { ...blank, ...properties, highlighted: properties.active };
      opened.push(tab);
      return { ...tab };
    };
    const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
      contextMenus: {},
      openSettings: () => {},
    });
    try {
      await manager.handleClick({ ...menu, selectionText: input }, source);
      assert.equal(1, opened.length);
      assert.isFalse(blank.active);
      const selectedUrl = new URL(opened[0].url);
      assert.equal("json.format", selectedUrl.searchParams.get("tool"));
      assert.equal(selectedUrl.searchParams.get("source"), "selection");
      assert.isTrue(Boolean(selectedUrl.searchParams.get("inputToken")));
      assert.equal(opened[0].index, 3);
      assert.equal(["inputToken", "source", "tool"], [...selectedUrl.searchParams.keys()].sort());
      assert.isTrue(opened[0].active);
      const token = selectedUrl.searchParams.get("inputToken");
      const store = BrowserToolboxToolInputTokenStoreInstance;
      const consumed = await store.consume(token, "json.format", "selection", (record) => {
        const target = record?.target;
        return target?.tabId === opened[0].id && target.windowId === source.windowId &&
          target.incognito === source.incognito && target.index === opened[0].index;
      });
      assert.isTrue(Boolean(consumed));
      assert.equal(input, consumed.input);
      assert.equal(source.id, consumed.tabId);
      assert.equal(null, await store.consume(token, "json.format", "selection"));

      // 无选区时原生菜单可以省略 selectionText，也保留显式空字符串的覆盖。
      for (const info of [{ ...menu, selectionText: "" }, menu]) {
        const before = opened.length;
        await manager.handleClick(info, source);
        assert.equal(before + 1, opened.length);
        const emptyUrl = new URL(opened[before].url);
        assert.equal(emptyUrl.searchParams.get("source"), "selection");
        assert.equal(emptyUrl.searchParams.get("inputToken"), null);
        assert.equal(emptyUrl.searchParams.get("notice"), "empty-selection");
      }
      assert.equal(3, created);
    } finally {
      chrome.runtime.getURL = originalGetURL;
      chrome.tabs.create = originalCreateTab;
      chrome.tabs.get = originalGetTab;
      chrome.tabs.update = originalUpdateTab;
      globalThis.BrowserToolboxSettingsRepositoryInstance = originalRepository;
    }
  });

  should("register immediately and use menu identity to preserve the selected scope", async () => {
    const originalJobs = globalThis.BrowserToolboxMarkdownJobsInstance;
    const originalCapture = globalThis.BrowserToolboxMarkdownCaptureInstance;
    const opened = [];
    let listeners = 0;
    let configured = true;
    globalThis.BrowserToolboxMarkdownJobsInstance = { openSingle: async (ref, options) => opened.push({ ref, options }) };
    globalThis.BrowserToolboxMarkdownCaptureInstance = { bind: async (id) => ({ tabId: id }) };
    const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
      contextMenus: { onClicked: { addListener: () => listeners++ } },
      settingsRepository: { ensureLoaded: async () => ({ tools: { enabled: true,
        contextMenu: { enabled: true, toolIds: configured ? ["page.markdown"] : [] } } }) },
    });
    const tab = { id: 7, windowId: 3, url: "https://example.test/doc", incognito: false };
    try {
      manager.installListener();
      assert.equal(1, listeners);
      await manager.handleClick({ menuItemId: "browser-toolbox.configured-tool.page.markdown.page",
        pageUrl: tab.url, selectionText: "stale" }, tab);
      await manager.handleClick({ menuItemId: "browser-toolbox.tool.page.markdown.selection",
        pageUrl: tab.url, selectionText: "selected" }, tab);
      assert.equal(["page", "selection"], opened.map((item) => item.options.scope));
      assert.isTrue(opened[0].options.rejectSelection);
      assert.equal("selected", opened[1].options.selectionText);
      await manager.handleClick({ menuItemId: "browser-toolbox.tool.page.markdown.page",
        pageUrl: tab.url, editable: true }, tab);
      await manager.handleClick({ menuItemId: "browser-toolbox.tool.page.markdown.page",
        pageUrl: tab.url, frameId: 2 }, tab);
      configured = false;
      await manager.handleClick({ menuItemId: "browser-toolbox.configured-tool.page.markdown.selection",
        pageUrl: tab.url, selectionText: "selected" }, tab);
      assert.equal(2, opened.length);
    } finally {
      globalThis.BrowserToolboxMarkdownJobsInstance = originalJobs;
      globalThis.BrowserToolboxMarkdownCaptureInstance = originalCapture;
    }
  });

  should("send only a current top-document selection and report oversized selections without text", async () => {
    const oldTabs = chrome.tabs;
    const oldWindows = chrome.windows;
    const oldNavigation = chrome.webNavigation;
    const sent = [];
    let settings = { tools: { enabled: true, contextMenu: { enabled: true },
      smartSelection: { enabled: true, contextMenu: true } },
      effectiveModules: { enabled: true, smartSelection: true } };
    const tab = { id: 7, windowId: 3, incognito: false, url: "https://example.test/", active: true, status: "complete" };
    chrome.tabs = { get: async () => tab, sendMessage: async (...args) => sent.push(args) };
    chrome.windows = { get: async () => ({ focused: true }) };
    chrome.webNavigation = { getFrame: async () => ({ documentId: "doc", url: tab.url, documentLifecycle: "active" }) };
    const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({ contextMenus: {},
      settingsRepository: { ensureLoaded: async () => {}, getEffectiveSettings: () => settings } });
    const click = (extra = {}) => manager.handleClick({ menuItemId: "browser-toolbox.smart-selection",
      selectionText: " 例子\n", pageUrl: tab.url, ...extra }, tab);
    try {
      await click();
      assert.equal(" 例子\n", sent[0][1].selectionText);
      assert.equal({ documentId: "doc" }, sent[0][2]);
      await click({ selectionText: "x".repeat(65537) });
      assert.isTrue(sent[1][1].selectionTooLarge);
      assert.isFalse("selectionText" in sent[1][1]);
      await click({ frameId: 1 });
      await click({ editable: true });
      settings = { ...settings, effectiveModules: { enabled: true, smartSelection: false } };
      await click();
      assert.equal(2, sent.length);
    } finally {
      chrome.tabs = oldTabs;
      chrome.windows = oldWindows;
      chrome.webNavigation = oldNavigation;
    }
  });
});

context("工具菜单来源和策略复验", () => {
  should("撤销单项、站点、会话或更换文档后拒绝原票据", async () => {
    const originalGet = chrome.tabs.get;
    const originalFrame = chrome.webNavigation.getFrame;
    const source = { id: 7, windowId: 2, incognito: false, url: "https://example.test/" };
    const settings = { effectiveModules: { enabled: true },
      tools: { enabled: true, contextMenu: { enabled: true, toolIds: ["json.format"] } } };
    const repository = { ensureLoaded: () => Promise.resolve(settings), getEffectiveSettings: () => settings,
      sessionOverrides: {} };
    const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
      settingsRepository: repository, contextMenus: {},
    });
    let documentId = "before";
    const record = { tabId: 7, toolId: "json.format", target: { windowId: 2, incognito: false },
      menu: { configured: true, documentId } };
    try {
      chrome.tabs.get = () => Promise.resolve(source);
      chrome.webNavigation.getFrame = () => Promise.try(() => ({ documentId, url: source.url }));
      assert.isTrue(await manager.verifyMenu(record));
      for (const item of [settings.tools, settings.tools.contextMenu, settings.effectiveModules,
        repository.sessionOverrides]) {
        item.enabled = false;
        assert.isFalse(await manager.verifyMenu(record));
        item.enabled = true;
      }
      settings.tools.contextMenu.toolIds = [];
      assert.isFalse(await manager.verifyMenu(record));
      record.menu.configured = false;
      assert.isTrue(await manager.verifyMenu(record));
      documentId = "after";
      assert.isFalse(await manager.verifyMenu(record));
      assert.equal(null, BrowserToolboxToolLauncher.createToolUrl("page.markdown", {
        token: "0".repeat(32), source: "selection",
      }));
    } finally {
      chrome.tabs.get = originalGet;
      chrome.webNavigation.getFrame = originalFrame;
    }
  });
});
