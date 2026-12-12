// 工具启动器：只根据静态注册表生成扩展内部 URL，不把输入内容放进 URL。
(function () {
  const registry = globalThis.BrowserToolboxToolRegistry;
  const invocationApi = globalThis.BrowserToolboxCommandInvocation;
  const tokenPattern = globalThis.BrowserToolboxToolInputTokenStore?.tokenPattern || /^[a-f0-9]{32}$/;

  function createToolUrl(toolId, { token = "", source = "action", notice = "" } = {}) {
    const descriptor = registry.get(toolId);
    if (!descriptor || !descriptor.allowedSources.includes(source)) return null;
    if (toolId === "page.markdown" && (token || notice)) return null;
    if (token && !tokenPattern.test(token)) return null;
    if (token && source !== "selection") return null;
    const url = new URL(chrome.runtime.getURL("pages/tools/index.html"));
    url.searchParams.set("tool", toolId);
    url.searchParams.set("source", source);
    if (token) url.searchParams.set("inputToken", token);
    if (["empty-selection", "selection-too-large"].includes(notice)) {
      url.searchParams.set("notice", notice);
    }
    return url.href;
  }

  function isUntouchedBlankTab(tab, target) {
    return Boolean(tab && target && Number.isInteger(target.tabId) && Number.isInteger(target.windowId) &&
      typeof target.incognito === "boolean" && tab.id === target.tabId && tab.windowId === target.windowId &&
      tab.incognito === target.incognito && tab.active === false && tab.url === "about:blank" &&
      (tab.pendingUrl == null || tab.pendingUrl === "about:blank") &&
      (!Number.isInteger(target.index) || tab.index === target.index));
  }

  class ToolLauncher {
    constructor({ tabs = chrome.tabs } = {}) {
      this.tabs = tabs;
    }

    async open(toolId, options = {}) {
      if (toolId === "page.markdown") {
        if (options.token || options.notice || !createToolUrl(toolId, options)) {
          return invocationApi.createResult(false, invocationApi.ERROR_CODES.INVALID_OPTIONS);
        }
        return globalThis.BrowserToolboxMarkdownJobsInstance.openSingle(options.markdownRef || null, {
          scope: "page", source: options.source || "action", tab: options.tab, requestId: options.requestId,
        });
      }
      const url = createToolUrl(toolId, options);
      if (!url) {
        return invocationApi.createResult(
          false,
          invocationApi.ERROR_CODES.INVALID_OPTIONS,
          "Unknown tool or source.",
        );
      }
      const settings = await globalThis.BrowserToolboxSettingsRepositoryInstance.ensureLoaded(
        globalThis.BrowserToolboxCommandRegistry,
      );
      if (settings.tools.enabled === false) {
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.PERMISSION_DENIED);
      }
      const tab = options.tab;
      if (options.token) {
        // 先绑定由浏览器创建的目标标签，再导航到工作台，避免新页面抢在授权记录前领取。
        const created = await this.tabs.create({
          url: "about:blank",
          active: false,
          windowId: tab?.windowId,
          index: tab?.index == null ? undefined : tab.index + 1,
        });
        const target = Object.freeze({ tabId: created.id, windowId: created.windowId,
          incognito: created.incognito === true, index: created.index });
        try {
          if (tab && (target.windowId !== tab.windowId || target.incognito !== (tab.incognito === true))) {
            throw new Error("TARGET_CHANGED");
          }
          if (!await globalThis.BrowserToolboxToolInputTokenStoreInstance.bindTarget(options.token, target)) {
            throw new Error("TARGET_BIND_FAILED");
          }
          await options.onBound?.(target);
          await options.beforeNavigate?.();
          // 用户可能在异步授权期间移动或接管空白标签；只有原地未使用的目标才能继续导航。
          const current = await this.tabs.get(created.id).catch(() => null);
          if (!isUntouchedBlankTab(current, target)) throw new Error("TARGET_CHANGED");
          await this.tabs.update(created.id, { url, active: options.active !== false });
        } catch (error) {
          await globalThis.BrowserToolboxToolInputTokenStoreInstance.discard(options.token);
          const current = await this.tabs.get(created.id).catch(() => null);
          if (isUntouchedBlankTab(current, target)) {
            await this.tabs.remove(created.id).catch(() => {});
          }
          throw error;
        }
        return invocationApi.createResult(true, invocationApi.ERROR_CODES.OK, undefined, {
          toolId,
          tabId: created.id,
        });
      }
      const created = await this.tabs.create({
        url,
        active: options.active !== false,
        windowId: tab?.windowId,
        index: tab?.index == null ? undefined : tab.index + 1,
      });
      return invocationApi.createResult(true, invocationApi.ERROR_CODES.OK, undefined, {
        toolId,
        tabId: created?.id,
      });
    }
  }

  globalThis.BrowserToolboxToolLauncher = Object.freeze({ ToolLauncher, createToolUrl, isUntouchedBlankTab });
  globalThis.BrowserToolboxToolLauncherInstance ||= new ToolLauncher();
})();
