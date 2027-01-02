// 原生右键菜单管理器：只负责 contextMenus 生命周期和一次性输入令牌，不参与页面指针手势。
import { loadLinkPreferences } from "../../../lib/browser_toolbox/links/link_preferences.js";

(function () {
  const registry = globalThis.BrowserToolboxToolRegistry;
  const tokenStore = globalThis.BrowserToolboxToolInputTokenStoreInstance;
  const launcher = globalThis.BrowserToolboxToolLauncherInstance;
  const sensitiveTools = new Set(["curl.convert", "log.view", "sql.restore", "data.mask"]);
  const ROOT_ID = "browser-toolbox.root";
  const ALL_TOOLS_ID = "browser-toolbox.all-tools";
  const MANAGE_ID = "browser-toolbox.manage-tools";
  const SMART_SELECTION_ID = "browser-toolbox.smart-selection";
  const SEPARATOR_ID = "browser-toolbox.separator.primary";
  const SMART_LINK_IDS = Object.freeze({
    link: "browser-toolbox.smart-link.link",
    linkPreview: "browser-toolbox.smart-link.link-preview",
    page: "browser-toolbox.smart-link.page",
    pagePreview: "browser-toolbox.smart-link.page-preview",
  });
  const toolIdForMenu = (toolId) => `browser-toolbox.tool.${toolId}`;
  const configuredToolIdForMenu = (toolId) => `browser-toolbox.configured-tool.${toolId}`;

  function menuProperties(overrides = {}) {
    return Object.assign({ contexts: ["all"] }, overrides);
  }

  function message(key, fallback) {
    const value = globalThis.BrowserToolboxI18n?.message?.(key);
    return value && value !== key ? value : fallback;
  }

  function linkHost(url) {
    try {
      const parsed = new URL(url);
      return ["http:", "https:"].includes(parsed.protocol) ? parsed.hostname : "";
    } catch (_) {
      return "";
    }
  }

  function usableLinkTitle(value, url) {
    if (typeof value !== "string" || !value || value.length > 300 ||
      /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) return "";
    const title = value.replace(/\s+/gu, " ").trim();
    return !title || title === url || /(?:https?:\/\/|www\.)/iu.test(title) ||
      /^[^\s/]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/iu.test(title) ? "" : title;
  }

  class ToolContextMenuManager {
    constructor({ contextMenus = chrome.contextMenus, settingsRepository, openSettings, isPaused = () => false } = {}) {
      this.contextMenus = contextMenus;
      this.settingsRepository = settingsRepository;
      this.isPaused = isPaused;
      this.openSettings = openSettings || (() =>
        chrome.tabs.create({
          url: chrome.runtime.getURL("pages/mouse_options.html"),
        }));
      this.listenerInstalled = false;
      this.currentIds = new Set();
      this.reconcilePromise = null;
      this.reconcileQueued = false;
      this.menuGeneration = 0;
      this.titleUpdates = Promise.resolve();
      this.installListener();
    }

    installListener() {
      if (this.listenerInstalled || !this.contextMenus?.onClicked?.addListener) return;
      this.contextMenus.onClicked.addListener((info, tab) => this.handleClick(info, tab));
      if (this.contextMenus.onShown?.addListener && this.contextMenus.onHidden?.addListener &&
        this.contextMenus.update && this.contextMenus.refresh) {
        this.contextMenus.onShown.addListener((_info, tab) => this.updateShownFormat(tab));
        this.contextMenus.onHidden.addListener(() => {
          this.menuGeneration++;
          this.queueSmartLinkTitles(null);
        });
      }
      this.listenerInstalled = true;
    }

    smartLinkTitle(isPage, format) {
      if (!format) return isPage
        ? message("smartLinkMenuPage", "Copy current page")
        : message("smartLinkMenuLink", "Copy link");
      const names = {
        url: message("smartLinkMenuFormatUrl", "URL"),
        title: message("smartLinkMenuFormatTitle", "title and URL"),
        markdown: "Markdown",
      };
      const template = isPage
        ? message("smartLinkMenuPageFormat", "Copy current page as {format}")
        : message("smartLinkMenuLinkFormat", "Copy link as {format}");
      return template.replace("{format}", names[format] || names.markdown);
    }

    queueSmartLinkTitles(format, generation) {
      this.titleUpdates = this.titleUpdates.catch(() => {}).then(async () => {
        if (generation != null && generation !== this.menuGeneration) return;
        for (const [id, page] of [[SMART_LINK_IDS.link, false], [SMART_LINK_IDS.page, true]]) {
          await new Promise((resolve) => {
            let finished = false;
            const done = () => { if (!finished) { finished = true; resolve(); } };
            try {
              const result = this.contextMenus.update(id, { title: this.smartLinkTitle(page, format) }, done);
              if (result?.then) result.then(done, done);
              else if (this.contextMenus.update.length < 3) done();
            } catch (_) { done(); }
          });
        }
        if (generation != null && generation === this.menuGeneration) {
          try { await this.contextMenus.refresh(); } catch (_) { /* 菜单已关闭时不重试。 */ }
        }
      });
      return this.titleUpdates;
    }

    async updateShownFormat(tab) {
      const generation = ++this.menuGeneration;
      // 未知和无痕环境不能读取普通窗口的本机偏好。
      try {
        const preferences = await loadLinkPreferences("single", tab?.incognito === false ? false : true);
        if (generation === this.menuGeneration) await this.queueSmartLinkTitles(preferences.format, generation);
      } catch (_) {
        if (generation === this.menuGeneration) await this.queueSmartLinkTitles(null, generation);
      }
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
      for (const entry of [
        { id: SMART_LINK_IDS.link, contexts: ["link"], title: this.smartLinkTitle(false) },
        { id: SMART_LINK_IDS.linkPreview, contexts: ["link"],
          title: message("smartLinkMenuLinkPreview", "More link formats and preview…") },
        { id: SMART_LINK_IDS.page, contexts: ["page", "selection"], title: this.smartLinkTitle(true) },
        { id: SMART_LINK_IDS.pagePreview, contexts: ["page", "selection"],
          title: message("smartLinkMenuPagePreview", "More page formats and preview…") },
      ]) {
        await this.create(menuProperties({ ...entry, parentId: ROOT_ID,
          documentUrlPatterns: ["http://*/*", "https://*/*"] }));
      }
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
        if (!registry.isActive(toolId)) continue;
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
          title: (globalThis.BrowserToolboxI18n?.message(descriptor.titleKey) || descriptor.id) +
            (sensitiveTools.has(descriptor.id) && !selected.includes(descriptor.id)
              ? " · " + message("studioHandoffBlank", "Open blank") : ""),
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
      if (Object.values(SMART_LINK_IDS).includes(info.menuItemId)) return this.handleSmartLink(info, tab);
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
      if (!registry.isActive(toolId) || !descriptor?.surfaces.contextMenu || descriptor.inputMode === "none" ||
        toolId === "page.markdown" || !descriptor.allowedSources.includes("selection")) return;
      const configured = prefix === prefixes[1];
      const input = typeof info.selectionText === "string" ? info.selectionText : "";
      let token = "", menu = null, guard, manual = false;
      let notice = input ? "" : "empty-selection";
      try {
        // 生产入口注入策略仓库。首读、绑定后及派发前均检查，标签切换后不借用新文档。
        if (this.settingsRepository) {
          if (info.frameId > 0 || info.pageUrl !== tab.url || info.frameUrl && info.frameUrl !== tab.url ||
            !/^https?:\/\//i.test(tab.url) || !Number.isInteger(tab.id)) throw new Error("SOURCE_CHANGED");
          const api = globalThis.BrowserToolboxToolLauncher;
          await this.settingsRepository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
          manual = !configured && sensitiveTools.has(toolId) &&
            !this.settingsRepository.getEffectiveSettings(tab.url).tools?.contextMenu?.toolIds?.includes(toolId);
          guard = api.menuSource(chrome, chrome.tabs, tab, () => this.checkPolicy(tab, toolId, configured, manual));
          const documentId = await guard.beforeNavigate();
          await api.requireSiteAccess(chrome, tab);
          menu = { configured, documentId };
        }
        if (manual) notice = "selection-manual";
        else if (input) {
          try {
            token = await tokenStore.put({ toolId, input, source: "selection", tabId: tab.id, menu });
          } catch (error) {
            notice = error.code === "LIMIT_EXCEEDED" ? "selection-too-large" : "selection-unavailable";
          }
        }
        await guard?.beforeNavigate();
        const result = await launcher.open(toolId, { token, notice, source: "selection", tab, menuInput: true, ...guard });
        if (!result?.ok && token) await tokenStore.discard(token);
        if (result?.code === "PERMISSION_DENIED") return this.disabledNotice(toolId, tab);
        return result;
      } catch (error) {
        if (token) await tokenStore.discard(token);
        if (error.message === "TOOLS_DISABLED") return this.disabledNotice(toolId, tab);
        return { ok: false, code: "SOURCE_CHANGED" };
      }
    }

    async disabledNotice(toolId, tab) {
      // 原生点击事件没有可显示的返回值。只开扩展自有的说明页，入口拒绝挂载和领取。
      const url = globalThis.BrowserToolboxToolLauncher.createToolUrl(toolId, {
        source: "selection", notice: "tools-disabled",
      });
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (url && current?.active && current.windowId === tab.windowId &&
        current.incognito === tab.incognito && current.url === tab.url && !current.pendingUrl) {
        await chrome.tabs.create({ url, windowId: tab.windowId });
      }
      return { ok: false, code: "TOOLS_DISABLED" };
    }

    checkPolicy(tab, toolId, configured, manual = false) {
      const settings = this.settingsRepository.getEffectiveSettings(tab.url);
      const menu = settings.tools?.contextMenu;
      const sensitive = sensitiveTools.has(toolId) && !manual;
      if (this.isPaused(tab.id) || this.settingsRepository.sessionOverrides?.enabled === false ||
        settings.tools?.enabled !== true || settings.effectiveModules?.enabled !== true ||
        menu?.enabled !== true || (configured || sensitive) && !menu.toolIds?.includes(toolId)) {
        throw new Error("TOOLS_DISABLED");
      }
    }

    async verifyMenu(value) {
      if (!value.menu) return true;
      try {
        const [tab, frame] = await Promise.all([
          chrome.tabs.get(value.tabId),
          chrome.webNavigation.getFrame({ tabId: value.tabId, frameId: 0 }),
          this.settingsRepository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry),
        ]);
        if (tab?.id !== value.tabId || tab.windowId !== value.target.windowId ||
          tab.incognito !== value.target.incognito || tab.pendingUrl || tab.discarded || tab.frozen ||
          tab.status === "loading" || !/^https?:\/\//i.test(tab.url) || frame?.url !== tab.url ||
          frame.documentId !== value.menu.documentId ||
          frame.documentLifecycle && frame.documentLifecycle !== "active") return false;
        await globalThis.BrowserToolboxToolLauncher.requireSiteAccess(chrome, tab);
        this.checkPolicy(tab, value.toolId, value.menu.configured);
        return true;
      } catch (_) { return false; }
    }

    async handleSmartLink(info, originalTab) {
      const isPage = [SMART_LINK_IDS.page, SMART_LINK_IDS.pagePreview].includes(info.menuItemId);
      const preview = [SMART_LINK_IDS.linkPreview, SMART_LINK_IDS.pagePreview].includes(info.menuItemId);
      if (!Number.isInteger(originalTab?.id) || !Number.isInteger(originalTab.windowId) ||
        typeof originalTab.incognito !== "boolean" || originalTab.active !== true || info.editable ||
        typeof info.pageUrl !== "string" || info.pageUrl !== originalTab.url ||
        !/^https?:\/\//i.test(info.pageUrl) ||
        info.frameId != null && (!Number.isInteger(info.frameId) || info.frameId < 0) ||
        info.frameId == null && info.frameUrl ||
        info.frameId === 0 && info.frameUrl && info.frameUrl !== info.pageUrl ||
        isPage && info.linkUrl || !isPage && (typeof info.linkUrl !== "string" || !info.linkUrl)) return;
      const api = globalThis.chrome;
      try {
        const snapshot = async () => {
          let childDocumentId = null;
          const [tab, top, win] = await Promise.all([
            api.tabs.get(originalTab.id),
            api.webNavigation.getFrame({ tabId: originalTab.id, frameId: 0 }),
            api.windows.get(originalTab.windowId),
          ]);
          if (!tab?.active || tab.id !== originalTab.id || tab.hidden === true || tab.discarded ||
            tab.status === "loading" || tab.pendingUrl ||
            tab.windowId !== originalTab.windowId || tab.incognito !== originalTab.incognito ||
            tab.url !== info.pageUrl ||
            !win?.focused || win.id !== tab.windowId || win.type !== "normal" ||
            win.incognito !== tab.incognito) return null;
          if (typeof top?.documentId !== "string" || !top.documentId) return null;
          if (top.url !== tab.url || top.documentLifecycle && top.documentLifecycle !== "active") return null;
          if (Number.isInteger(info.frameId) && info.frameId > 0) {
            const child = await api.webNavigation.getFrame({ tabId: tab.id, frameId: info.frameId });
            if (typeof child?.documentId !== "string" || !child.documentId) return null;
            if (child.documentLifecycle && child.documentLifecycle !== "active" ||
              !info.frameUrl || child.url !== info.frameUrl) return null;
            childDocumentId = child.documentId;
          }
          await this.settingsRepository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
          const settings = this.settingsRepository.getEffectiveSettings(tab.url);
          if (settings?.tools?.enabled !== true || settings?.tools?.contextMenu?.enabled !== true ||
            settings?.general?.enabled === false || settings?.effectiveModules?.enabled !== true) return null;
          return { tab, documentId: top.documentId, childDocumentId };
        };
        const first = await snapshot();
        if (!first) return await this.showSmartLinkUnavailable(originalTab);
        let title = "";
        if (!isPage && (info.frameId === 0 || info.frameId == null) && !info.srcUrl &&
          info.mediaType !== "image") {
          let candidate;
          try {
            let timer;
            try {
              candidate = await Promise.race([
                api.tabs.sendMessage(first.tab.id, {
                  handler: "browserToolbox.consumeSmartLinkContext", url: info.linkUrl,
                }, { documentId: first.documentId }),
                new Promise((resolve) => timer = setTimeout(() => resolve(null), 500)),
              ]);
            } finally { clearTimeout(timer); }
          } catch (_) { /* 无监听时只回退目标主机名。 */ }
          title = usableLinkTitle(info.linkText, info.linkUrl) || usableLinkTitle(candidate?.title, info.linkUrl);
        }
        const current = await snapshot();
        if (!current || current.documentId !== first.documentId ||
          current.childDocumentId !== first.childDocumentId) return await this.showSmartLinkUnavailable(originalTab);
        const item = isPage
          ? { title: current.tab.title || "", url: current.tab.url }
          : { title: title || linkHost(info.linkUrl), url: info.linkUrl };
        const result = await globalThis.BrowserToolboxLinkShare?.open?.({
          tab: current.tab, documentId: current.documentId, item, preview, isPage,
        });
        return result?.ok ? result : await this.showSmartLinkUnavailable(originalTab);
      } catch (_) {
        // 禁权、失焦、来源变化或后台不可用均停止，不转用其他标签。
        return await this.showSmartLinkUnavailable(originalTab);
      }
    }

    async showSmartLinkUnavailable(originalTab) {
      const api = globalThis.chrome;
      try {
        const [tab, win] = await Promise.all([
          api.tabs.get(originalTab.id),
          api.windows.get(originalTab.windowId),
        ]);
        if (tab?.id !== originalTab.id || tab.active !== true || tab.windowId !== originalTab.windowId ||
          tab.incognito !== originalTab.incognito || tab.url !== originalTab.url ||
          !win?.focused || win.id !== originalTab.windowId || win.type !== "normal" ||
          win.incognito !== originalTab.incognito) return { ok: false, code: "SOURCE_CHANGED" };
        // 新建扩展自有页面，不传来源或链接；没有领取数据时显示已有的来源失效提示。
        await api.tabs.create({ url: api.runtime.getURL("pages/link_share.html"), windowId: win.id });
        return { ok: false, code: "SOURCE_CHANGED", noticeOpened: true };
      } catch (_) {
        return { ok: false, code: "SOURCE_CHANGED" };
      }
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
    SMART_LINK_IDS,
    SEPARATOR_ID,
    toolIdForMenu,
    configuredToolIdForMenu,
    ToolContextMenuManager,
  });
})();
