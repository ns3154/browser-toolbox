// 浏览器级命令适配器。所有外部 URL 先经过统一协议校验，再调用 tabs/windows API。
import * as userSearchEngines from "../../user_search_engines.js";

/**
 * 浏览器标签页的最小命令上下文。
 * @typedef {Object} BrowserToolboxTabContext
 * @property {number} [id] 标签页 ID。
 * @property {number} [windowId] 窗口 ID。
 * @property {number} [index] 标签页位置。
 * @property {string} [url] 标签页 URL。
 */
(function () {
  const invocationApi = globalThis.BrowserToolboxCommandInvocation;
  const toolRegistry = globalThis.BrowserToolboxToolRegistry;
  const toolLauncher = globalThis.BrowserToolboxToolLauncherInstance;

  function isHttpUrl(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 8192) return false;
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol);
    } catch (_) {
      return false;
    }
  }

  function isHttpSearchTemplate(value) {
    if (typeof value !== "string") return false;
    return isHttpUrl(value.replace(/%[sS]/g, "browser-toolbox-query"));
  }

  function activeTabFromQuery(tabs) {
    return Array.isArray(tabs) && tabs.length > 0 ? tabs[0] : null;
  }

  class BrowserCommandAdapter {
    constructor(repository) {
      this.repository = repository;
    }

    isCommandCenterInvocation(invocation, sender) {
      return invocation.source?.type === "ui" && !sender?.frameId &&
        typeof sender?.url === "string" &&
        sender.url.split(/[?#]/, 1)[0] === chrome.runtime.getURL("pages/command_center.html");
    }

    async getTab(invocation, sender) {
      const tabId = invocation.context?.tabId;
      if (this.isCommandCenterInvocation(invocation, sender)) {
        // 命令中心处于另一个标签页。源标签已关闭时，不切换到发送方或其它活动标签页。
        return tabId == null ? null : chrome.tabs.get(tabId).catch(() => null);
      }
      if (sender?.tab) return sender.tab;
      if (tabId != null) return await chrome.tabs.get(tabId);
      return activeTabFromQuery(await chrome.tabs.query({ active: true, currentWindow: true }));
    }

    async openUrl(url, active, tab) {
      if (!invocationApi.isAllowedUrl(url)) {
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.BLOCKED_URL_SCHEME, url);
      }
      await chrome.tabs.create({
        url,
        active,
        windowId: tab?.windowId,
        index: tab?.index == null ? undefined : tab.index + 1,
      });
      return invocationApi.createResult(true);
    }

    /**
     * 执行一个浏览器级命令。
     * @param {BrowserToolboxCommandInvocation} invocation 经过校验的调用。
     * @param {Object} [sender] Runtime 发送方上下文。
     * @returns {Promise<BrowserToolboxCommandResult>} 执行结果。
     */
    async execute(invocation, sender) {
      if (invocation.commandName === "BrowserToolbox.showTabList") {
        // 来源只取已经认证的发送标签；独立入口没有来源时仍可打开管理页。
        const origin = globalThis.BrowserToolboxTabListOrigin;
        if (origin) {
          if (Object.hasOwn(sender || {}, "tabListPanelSender")) {
            const panel = sender.tabListPanelSender;
            return panel?.tab
              ? await origin.openPanelTab(panel.tab, sender.tabListPanelSource, sender.commandPanelView)
              : await origin.openPanelPopup(panel, sender.tabListPanelSource, sender.commandPanelView);
          }
          if (!sender?.tab && sender?.url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL("pages/action.html")) {
            return await origin.openPopup(sender);
          }
          if (this.isCommandCenterInvocation(invocation, sender)) {
            return sender?.tab ? await origin.openPanelTab(sender.tab) : await origin.openPanelPopup(sender);
          }
          return await origin.open(sender?.tab || null);
        }
        await chrome.tabs.create({ url: chrome.runtime.getURL("pages/tab_list.html"),
          windowId: sender?.tab?.windowId });
        return invocationApi.createResult(true);
      }
      if (invocation.commandName === "BrowserToolbox.copyPageLink") {
        const hasPanelSource = Object.hasOwn(sender || {}, "linkSharePanelSource");
        const panelSource = hasPanelSource ? sender.linkSharePanelSource : null;
        const panelPage = sender?.url?.split(/[?#]/, 1)[0] ===
          chrome.runtime.getURL("pages/command_panel_page.html");
        const tab = hasPanelSource ? panelSource?.tab
          : this.isCommandCenterInvocation(invocation, sender) || panelPage ? null : sender?.tab;
        try {
          // 面板只使用后台核验过的引用；其他入口必须由顶层文档直接发起，不能猜测来源。
          if (!tab || !globalThis.BrowserToolboxLinkShare ||
            (hasPanelSource ? invocation.source?.type !== "ui" : sender?.frameId !== 0)) {
            return invocationApi.createResult(false, invocationApi.ERROR_CODES.NO_ACTIVE_TAB);
          }
          const documentId = hasPanelSource ? panelSource?.documentId : sender?.documentId;
          if (typeof documentId !== "string" || !documentId) {
            return invocationApi.createResult(false, invocationApi.ERROR_CODES.NO_ACTIVE_TAB);
          }
          return await globalThis.BrowserToolboxLinkShare.open({
            tab, documentId, item: { title: tab.title || "", url: tab.url || "" }, isPage: true,
            sourceGuard: panelSource?.valid,
          });
        } finally {
          panelSource?.release?.();
        }
      }
      if (invocation.commandName === "BrowserToolbox.openTabFullTextSearch") {
        const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
        if (!coordinator?.openCommand) {
          return invocationApi.createResult(false, "COMMAND_UNAVAILABLE");
        }
        // 页内面板的来源由后台复核；独立中心不信任地址里的 tabId，也不猜活动页。
        const tab = Object.hasOwn(sender || {}, "fullTextPanelTab")
          ? sender.fullTextPanelTab
          : sender?.tab || null;
        const originalSender = sender?.fullTextPanelSender || sender;
        let popupSource = null;
        if (!tab && originalSender && !originalSender.tab && coordinator.takePopupPanel) {
          popupSource = await coordinator.takePopupPanel({ sender: originalSender });
        }
        return await coordinator.openCommand({
          tab, sender: originalSender, ...(popupSource ? { popupSource } : {}),
          ...(sender?.commandPanelView === "clips" ? { showClips: true } : {}),
        });
      }
      if (invocation.commandName === "BrowserToolbox.openTool" &&
        invocation.options?.toolId === "page.markdown") {
        if (invocation.options?.inputToken) {
          return invocationApi.createResult(false, invocationApi.ERROR_CODES.INVALID_OPTIONS);
        }
        // 该引用只能由后台绑定入口添加，调用消息中的 tabId 不构成授权。
        const ref = sender?.markdownSourceRef || null;
        const tab = ref ? await chrome.tabs.get(ref.tabId).catch(() => null) : sender?.markdownPlacementTab;
        return toolLauncher.open("page.markdown", { source: sender?.markdownEntrySource || "command",
          markdownRef: ref, tab, requestId: invocation.requestId });
      }
      const tab = await this.getTab(invocation, sender);
      if (
        !tab &&
        ![
          "BrowserToolbox.newWindow",
          "BrowserToolbox.openSettings",
          "BrowserToolbox.openTool",
          "BrowserToolbox.showTabList",
        ].includes(
          invocation.commandName,
        )
      ) {
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.NO_ACTIVE_TAB);
      }
      const context = invocation.context || {};
      switch (invocation.commandName) {
        case "BrowserToolbox.closeWindow":
          await chrome.windows.remove(tab.windowId);
          return invocationApi.createResult(true);
        case "BrowserToolbox.newWindow":
          await chrome.windows.create({
            url: context.linkUrl && invocationApi.isAllowedUrl(context.linkUrl)
              ? context.linkUrl
              : undefined,
          });
          return invocationApi.createResult(true);
        case "BrowserToolbox.toggleKeyboard":
          return this.toggleModule("keyboard", tab.url);
        case "BrowserToolbox.toggleMouseGestures":
          return this.toggleModule("mouse", tab.url);
        case "BrowserToolbox.toggleSuperDrag":
          return this.toggleModule("superDrag", tab.url);
        case "BrowserToolbox.openSettings":
          await chrome.tabs.create({ url: chrome.runtime.getURL("pages/mouse_options.html"), windowId: tab?.windowId });
          return invocationApi.createResult(true);
        case "BrowserToolbox.openCommandCenter": {
          const opened = await chrome.tabs.sendMessage(tab.id, {
            handler: "browserToolbox.showCommandPanel",
            sourceFrameId: sender?.frameId ?? 0,
            sourceDocumentId: sender?.documentId,
          }, { frameId: 0 }).catch(() => null);
          return invocationApi.createResult(opened?.ok === true,
            opened?.ok ? "OK" : invocationApi.ERROR_CODES.UNSUPPORTED_PAGE);
        }
        case "BrowserToolbox.openTool": {
          const toolId = invocation.options?.toolId;
          const source = invocation.options?.source ||
            (invocation.options?.inputToken ? "selection" : "action");
          if (!toolRegistry?.get?.(toolId)) {
            return invocationApi.createResult(
              false,
              invocationApi.ERROR_CODES.INVALID_OPTIONS,
              "Unknown tool.",
            );
          }
          return toolLauncher.open(toolId, {
            token: invocation.options?.inputToken || "",
            source,
            tab,
          });
        }
        case "BrowserToolbox.searchSelection":
          return this.searchSelection(
            context.selectedText,
            invocation.options?.disposition,
            tab,
            invocation.options?.keyword,
          );
        case "BrowserToolbox.openLinkForeground":
        case "BrowserToolbox.openImageForeground":
          return this.openUrl(context.linkUrl || context.imageUrl, true, tab);
        case "BrowserToolbox.openLinkBackground":
        case "BrowserToolbox.openImageBackground":
          return this.openUrl(context.linkUrl || context.imageUrl, false, tab);
        case "BrowserToolbox.toggleFullscreen":
          return this.toggleWindowState(tab, "fullscreen");
        case "BrowserToolbox.minimizeWindow":
          return this.toggleWindowState(tab, "minimized");
        case "BrowserToolbox.maximizeWindow":
          return this.toggleWindowState(tab, "maximized");
        default:
          return invocationApi.createResult(false, invocationApi.ERROR_CODES.UNKNOWN_COMMAND);
      }
    }

    async toggleModule(moduleName, url) {
      const overrides = await this.repository.updateSessionOverrides((current) => {
        const effective = this.repository.getEffectiveSettings(url, current).effectiveModules;
        return { ...current, [moduleName]: !effective[moduleName] };
      });
      const effective = this.repository.getEffectiveSettings(url, overrides).effectiveModules;
      return invocationApi.createResult(true, invocationApi.ERROR_CODES.OK, undefined, {
        enabled: effective[moduleName] !== false,
      });
    }

    async toggleWindowState(tab, state) {
      if (tab?.windowId == null) {
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.NO_ACTIVE_TAB);
      }
      let nextState = state;
      if (state === "fullscreen") {
        const window = await chrome.windows.get(tab.windowId);
        nextState = window?.state === "fullscreen" ? "normal" : "fullscreen";
      }
      await chrome.windows.update(tab.windowId, { state: nextState });
      return invocationApi.createResult(true);
    }

    /**
     * 将选中文本交给浏览器搜索或指定的本地搜索引擎。
     * @param {unknown} text 选中文本。
     * @param {string} [disposition] 打开位置。
     * @param {BrowserToolboxTabContext} [tab] 当前标签页。
     * @param {string} [keyword] 搜索引擎 keyword。
     * @returns {Promise<BrowserToolboxCommandResult>} 执行结果。
     */
    async searchSelection(text, disposition, tab, keyword) {
      if (typeof text !== "string" || text.trim().length === 0) {
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.NO_MATCHING_ELEMENT);
      }
      const query = text.trim();
      if (typeof keyword === "string" && keyword.trim().length > 0) {
        let config = "";
        try {
          config = await this.repository?.getSearchEngines?.();
        } catch (_) {
          // 配置仓库不可用时，下面的解析会安全拒绝未知 keyword。
        }
        if (typeof config !== "string") config = "";
        const engine = userSearchEngines.parseConfig(config).keywordToEngine[keyword.trim()];
        if (!engine || !isHttpSearchTemplate(engine.url)) {
          return invocationApi.createResult(
            false,
            invocationApi.ERROR_CODES.INVALID_OPTIONS,
            "Search engine keyword is unknown or unsafe.",
          );
        }
        const searchUrl = UrlUtils.createSearchUrl(query, engine.url);
        if (!isHttpUrl(searchUrl)) {
          return invocationApi.createResult(
            false,
            invocationApi.ERROR_CODES.BLOCKED_URL_SCHEME,
            searchUrl,
          );
        }
        return this.openUrl(searchUrl, disposition !== "background", tab);
      }
      if (chrome.search?.query) {
        if (disposition === "background") {
          const target = await chrome.tabs.create({
            url: "about:blank",
            active: false,
            windowId: tab.windowId,
            index: tab.index == null ? undefined : tab.index + 1,
          });
          try {
            await chrome.search.query({ text: query, tabId: target.id });
          } catch (error) {
            // 搜索失败时只回收本次创建且尚未被用户使用的空白标签。
            const current = await chrome.tabs.get(target.id).catch(() => null);
            if (current && !current.active && (current.pendingUrl || current.url) === "about:blank") {
              await chrome.tabs.remove(target.id).catch(() => {});
            }
            throw error;
          }
        } else {
          await chrome.search.query({ text: query, tabId: tab.id });
        }
        return invocationApi.createResult(true);
      }
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
      return this.openUrl(searchUrl, disposition !== "background", tab);
    }

    async executeExisting(
      commandName,
      invocation,
      sender,
      backgroundCommands,
      executionGuard = null,
    ) {
      const tab = await this.getTab(invocation, sender);
      if (!tab) return invocationApi.createResult(false, invocationApi.ERROR_CODES.NO_ACTIVE_TAB);
      const command = backgroundCommands?.[commandName];
      if (typeof command !== "function") {
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.UNKNOWN_COMMAND);
      }
      const registry = globalThis.BrowserToolboxCommandRegistry?.getCommand(commandName);
      // 注册表中的 options 是参数说明，不是本次调用的参数；UI 调用必须保留经过协议校验的实际值。
      const registryEntry = Object.assign({}, registry || {}, {
        command: commandName,
        options: invocation.options || {},
      });
      try {
        await command({
          count: invocation.count,
          tab,
          tabId: tab.id,
          commandCenterTabId: sender?.commandCenterTabId ??
            (this.isCommandCenterInvocation(invocation, sender) ? sender.tab?.id : undefined),
          registryEntry,
          url: invocation.context?.linkUrl,
          executionGuard,
          confirmedTabIds: sender?.commandPanelTabIds,
        }, sender || {});
        return invocationApi.createResult(true);
      } catch (error) {
        if (error.code === "TAB_RANGE_CHANGED") {
          return invocationApi.createResult(false, error.code, undefined, { tabIds: error.tabIds });
        }
        return invocationApi.createResult(
          false,
          invocation.protocolVersion === 2
            ? "RESULT_UNKNOWN"
            : invocationApi.ERROR_CODES.COMMAND_FAILED,
          invocation.protocolVersion === 2 ? undefined : error.message,
        );
      }
    }
  }

  globalThis.BrowserToolboxBrowserCommandAdapter = BrowserCommandAdapter;
})();
