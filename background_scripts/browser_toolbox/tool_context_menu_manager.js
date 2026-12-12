// 原生右键菜单管理器：只负责 contextMenus 生命周期和一次性输入令牌，不参与页面指针手势。
(function () {
  const registry = globalThis.BrowserToolboxToolRegistry;
  const tokenStore = globalThis.BrowserToolboxToolInputTokenStoreInstance;
  const launcher = globalThis.BrowserToolboxToolLauncherInstance;
  const ROOT_ID = "browser-toolbox.root";
  const ALL_TOOLS_ID = "browser-toolbox.all-tools";
  const MANAGE_ID = "browser-toolbox.manage-tools";
  const SMART_SELECTION_ID = "browser-toolbox.smart-selection";
  const SEPARATOR_ID = "browser-toolbox.separator.primary";
  const toolIdForMenu = (toolId) => `browser-toolbox.tool.${toolId}`;
  const configuredToolIdForMenu = (toolId) => `browser-toolbox.configured-tool.${toolId}`;

  function menuProperties(overrides = {}) {
    return Object.assign({ contexts: ["all"] }, overrides);
  }

  class ToolContextMenuManager {
    constructor({ contextMenus = chrome.contextMenus, settingsRepository, openSettings } = {}) {
      this.contextMenus = contextMenus;
      this.settingsRepository = settingsRepository;
      this.openSettings = openSettings || (() =>
        chrome.tabs.create({
          url: chrome.runtime.getURL("pages/mouse_options.html"),
        }));
      this.listenerInstalled = false;
      this.currentIds = new Set();
      this.reconcilePromise = null;
      this.reconcileQueued = false;
      this.installListener();
    }

    installListener() {
      if (this.listenerInstalled || !this.contextMenus?.onClicked?.addListener) return;
      this.contextMenus.onClicked.addListener((info, tab) => this.handleClick(info, tab));
      this.listenerInstalled = true;
    }

    async createMarkdownEntries(parentId, prefix, title) {
      for (const scope of ["page", "selection"]) {
        await this.create(menuProperties({ id: `${prefix}page.markdown.${scope}`, parentId, title,
          contexts: [scope], documentUrlPatterns: ["http", "https"].map((scheme) => `${scheme}://*/*`) }));
      }
    }

    reconcile(settings = this.settingsRepository?.getSettings?.()) {
      this.pendingSettings = settings;
      this.reconcileQueued = true;
      if (this.reconcilePromise) return this.reconcilePromise;
      const run = (async () => {
        let result = false;
        while (this.reconcileQueued) {
          this.reconcileQueued = false;
          const nextSettings = this.pendingSettings;
          this.pendingSettings = undefined;
          result = await this.reconcileOnce(nextSettings);
        }
        return result;
      })();
      const promise = run.finally(() => {
        if (this.reconcilePromise === promise) this.reconcilePromise = null;
      });
      this.reconcilePromise = promise;
      return promise;
    }

    async reconcileOnce(settings) {
      if (!this.contextMenus?.removeAll || !this.contextMenus?.create) return false;
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          if (error) reject(error);
          else resolve();
        };
        try {
          const result = this.contextMenus.removeAll(finish);
          if (result?.then) result.then(() => finish(), finish);
        } catch (error) {
          finish(error);
        }
      });
      this.currentIds = new Set();
      if (settings?.tools?.enabled === false || settings?.tools?.contextMenu?.enabled === false) {
        return true;
      }
      globalThis.BrowserToolboxI18n?.setLocale?.(settings?.general?.language || "auto");
      const selected = registry.validateToolIds(settings?.tools?.contextMenu?.toolIds, {
          source: "selection",
          surface: "contextMenu",
        })
        ? settings.tools.contextMenu.toolIds
        : registry.DEFAULT_CONTEXT_MENU_TOOL_IDS;
      await this.create(menuProperties({
        id: ROOT_ID,
        title: globalThis.BrowserToolboxI18n?.message("browserToolbox") || "Browser Toolbox",
        contexts: ["all"],
      }));
      if (settings?.tools?.enabled === true && settings?.tools?.contextMenu?.enabled === true &&
        settings?.tools?.smartSelection?.enabled === true && settings?.tools?.smartSelection?.contextMenu === true) {
        await this.create(menuProperties({
          id: SMART_SELECTION_ID,
          parentId: ROOT_ID,
          title: globalThis.BrowserToolboxI18n?.message("smartSelectionMenu") || "Smart selection",
          contexts: ["selection"],
          documentUrlPatterns: ["http://*/*", "https://*/*"],
        }));
      }
      for (const toolId of selected) {
        if (toolId === "page.markdown") {
          await this.createMarkdownEntries(ROOT_ID, "browser-toolbox.configured-tool.",
            globalThis.BrowserToolboxI18n?.message(registry.get(toolId).titleKey) || toolId);
          continue;
        }
        await this.create(menuProperties({
          id: configuredToolIdForMenu(toolId),
          parentId: ROOT_ID,
          title: globalThis.BrowserToolboxI18n?.message(registry.get(toolId).titleKey) || toolId,
          // 工具页既支持接收选中文本，也支持从空白输入开始使用。
          contexts: ["all"],
        }));
      }
      await this.create(menuProperties({ id: SEPARATOR_ID, parentId: ROOT_ID, type: "separator" }));
      await this.create(menuProperties({
        id: ALL_TOOLS_ID,
        parentId: ROOT_ID,
        title: globalThis.BrowserToolboxI18n?.message("allTools") || "All tools",
        contexts: ["all"],
      }));
      for (const descriptor of registry.list({ source: "selection", surface: "contextMenu" })) {
        if (descriptor.id === "page.markdown") {
          await this.createMarkdownEntries(ALL_TOOLS_ID, "browser-toolbox.tool.",
            globalThis.BrowserToolboxI18n?.message(descriptor.titleKey) || descriptor.id);
          continue;
        }
        await this.create(menuProperties({
          id: toolIdForMenu(descriptor.id),
          parentId: ALL_TOOLS_ID,
          title: globalThis.BrowserToolboxI18n?.message(descriptor.titleKey) || descriptor.id,
          // 没有选中文本时仍保留入口，点击后打开空白工具页。
          contexts: ["all"],
        }));
      }
      await this.create(menuProperties({
        id: MANAGE_ID,
        parentId: ROOT_ID,
        title: globalThis.BrowserToolboxI18n?.message("manageTools") || "Manage tools",
        contexts: ["all"],
      }));
      return true;
    }

    async create(properties) {
      this.currentIds.add(properties.id);
      try {
        await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (error) => {
            if (settled) return;
            settled = true;
            if (error) reject(error);
            else resolve();
          };
          try {
            const result = this.contextMenus.create(properties, () => {
              const lastError = globalThis.chrome?.runtime?.lastError;
              finish(lastError ? new Error(lastError.message) : null);
            });
            if (result?.then) result.then(() => finish(), finish);
            else if (this.contextMenus.create.length < 2) finish();
          } catch (error) {
            finish(error);
          }
        });
      } catch (_) {
        // 浏览器在扩展重载期间可能短暂返回重复 ID；下一次 reconcile 会完整重建。
      }
    }

    async handleClick(info = {}, tab = {}) {
      if (info.menuItemId === SMART_SELECTION_ID) return this.handleSmartSelection(info, tab);
      const match = /^browser-toolbox\.(configured-tool|tool)\.page\.markdown\.(page|selection)$/.exec(
        typeof info.menuItemId === "string" ? info.menuItemId : "",
      );
      if (match) return this.handleMarkdown(info, tab, match[1], match[2]);
      if (info.menuItemId === MANAGE_ID) return this.openSettings();
      const prefixes = ["browser-toolbox.tool.", "browser-toolbox.configured-tool."];
      const prefix = prefixes.find((value) =>
        typeof info.menuItemId === "string" && info.menuItemId.startsWith(value)
      );
      if (!prefix) return;
      const toolId = info.menuItemId.slice(prefix.length);
      const descriptor = registry.get(toolId);
      if (!descriptor || !descriptor.allowedSources.includes("selection")) return;
      const input = typeof info.selectionText === "string" ? info.selectionText : "";
      let token = "";
      let notice = input ? "" : "empty-selection";
      if (descriptor.inputMode !== "none" && input.length > 0) {
        try {
          token = await tokenStore.put({
            toolId,
            input,
            source: "selection",
            tabId: tab?.id,
          });
        } catch (_) {
          // 超出一次性令牌上限时仍打开空白工具页，让用户可以手工粘贴或导入本地文件。
          notice = "selection-too-large";
        }
      }
      return launcher.open(toolId, { token, notice, source: "selection", tab });
    }

    async handleSmartSelection(info, originalTab) {
      if (!Number.isInteger(originalTab?.id) || info.frameId > 0 || info.editable ||
        typeof info.selectionText !== "string" || !info.selectionText) return;
      const api = globalThis.chrome;
      try {
        const [tab, frame] = await Promise.all([
          api.tabs.get(originalTab.id),
          api.webNavigation.getFrame({ tabId: originalTab.id, frameId: 0 }),
        ]);
        if (!tab?.active || tab.discarded || tab.status === "loading" || !frame?.documentId ||
          frame.documentLifecycle && frame.documentLifecycle !== "active" ||
          tab.windowId !== originalTab.windowId || Boolean(tab.incognito) !== Boolean(originalTab.incognito) ||
          !/^https?:\/\//i.test(tab.url || "") || frame.url !== tab.url ||
          info.pageUrl && info.pageUrl !== tab.url || info.frameUrl && info.frameUrl !== tab.url) return;
        const window = await api.windows.get(tab.windowId);
        if (!window?.focused) return;
        await this.settingsRepository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
        const settings = this.settingsRepository.getEffectiveSettings(tab.url);
        if (settings?.tools?.enabled !== true || settings?.tools?.contextMenu?.enabled !== true ||
          settings?.tools?.smartSelection?.enabled !== true || settings?.tools?.smartSelection?.contextMenu !== true ||
          settings?.effectiveModules?.enabled !== true || settings?.effectiveModules?.smartSelection !== true) return;
        const tooLarge = info.selectionText.length > 64 * 1024 ||
          new TextEncoder().encode(info.selectionText).byteLength > 64 * 1024;
        await api.tabs.sendMessage(tab.id, {
          handler: "browserToolbox.openSmartSelection", trigger: "contextMenu",
          ...(tooLarge ? { selectionTooLarge: true } : { selectionText: info.selectionText }),
        }, { documentId: frame.documentId });
      } catch (_) {
        // 失焦、导航、禁权或内容脚本不可用时不转而读取其他标签。
      }
    }

    async handleMarkdown(info, tab, branch, scope) {
      const jobs = globalThis.BrowserToolboxMarkdownJobsInstance;
      const capture = globalThis.BrowserToolboxMarkdownCaptureInstance;
      if (!jobs || !capture) return;
      const settings = await this.settingsRepository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
      if (settings?.tools?.enabled === false || settings?.tools?.contextMenu?.enabled === false ||
        branch === "configured-tool" && !settings?.tools?.contextMenu?.toolIds?.includes("page.markdown")) return;
      if (!Number.isInteger(tab?.id) || info.frameId > 0 || info.editable || info.mediaType || info.srcUrl ||
        info.frameUrl && info.frameUrl !== info.pageUrl || scope === "page" && info.linkUrl) return;
      let ref;
      let failure;
      try {
        ref = await capture.bind(tab.id, { url: info.pageUrl || tab.url, windowId: tab.windowId,
          incognito: Boolean(tab.incognito), selectionText: scope === "selection" ? info.selectionText : undefined });
      } catch (error) { failure = error.code || "SOURCE_CHANGED"; }
      return jobs.openSingle(ref, { tab, source: scope, scope,
        selectionText: scope === "selection" ? info.selectionText : undefined,
        rejectSelection: scope === "page", failure });
    }
  }

  globalThis.BrowserToolboxToolContextMenuManager = Object.freeze({
    ROOT_ID,
    ALL_TOOLS_ID,
    MANAGE_ID,
    SMART_SELECTION_ID,
    SEPARATOR_ID,
    toolIdForMenu,
    configuredToolIdForMenu,
    ToolContextMenuManager,
  });
})();
