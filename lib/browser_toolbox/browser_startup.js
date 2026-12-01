// 浏览器启动导航的纯校验与标签页打开逻辑。
(function () {
  const MAX_URL_LENGTH = 2048;
  const STARTUP_SETTLE_MS = 500;
  const STARTUP_MAX_WAIT_MS = 2000;
  const STARTUP_POLL_MS = 40;
  const STARTUP_SIGNAL_WAIT_MS = 100;
  const HTTP_PROTOCOLS = new Set(["http:", "https:"]);
  const NEW_TAB_URLS = new Set([
    "chrome://newtab",
    "chrome://newtab/",
    "chrome://new-tab-page",
    "chrome://new-tab-page/",
    "about:newtab",
  ]);

  function isNewTabUrl(value) {
    return typeof value === "string" && NEW_TAB_URLS.has(value);
  }

  function isNewTabTab(tab) {
    return tab?.incognito !== true && (isNewTabUrl(tab?.url) || isNewTabUrl(tab?.pendingUrl));
  }

  function sameUrl(left, right) {
    try {
      return new URL(left).href === new URL(right).href;
    } catch (_) {
      return false;
    }
  }

  /**
   * 校验启动网址。
   * @param {unknown} value 待校验的配置值。
   * @returns {{ok: boolean, code?: string, url?: string}} 校验结果。
   */
  function validateUrl(value) {
    if (typeof value !== "string") return { ok: false, code: "type" };
    if (value.length > MAX_URL_LENGTH) return { ok: false, code: "too-long" };
    if (value === "") return { ok: true, url: "" };
    if (value !== value.trim()) return { ok: false, code: "whitespace" };
    try {
      const parsed = new URL(value);
      if (!HTTP_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
        return { ok: false, code: "protocol" };
      }
    } catch (_) {
      return { ok: false, code: "invalid" };
    }
    return { ok: true, url: value };
  }

  class BrowserStartupNavigator {
    /**
     * 创建启动导航器。
     * @param {Object} [dependencies] 可替换的浏览器 API，便于隔离测试。
     * @param {Object} [dependencies.tabsApi] tabs API。
     * @param {Object} [dependencies.windowsApi] windows API。
     * @param {Function} [dependencies.logger] 诊断日志函数。
     * @param {number} [dependencies.startupSettleMs] 启动页面出现的等待时间。
     * @param {number} [dependencies.startupMaxWaitMs] 未知标签页的最长等待时间。
     * @param {number} [dependencies.startupSignalWaitMs] 首次新标签等待启动信号的时间。
     */
    constructor({
      tabsApi = globalThis.chrome?.tabs,
      windowsApi = globalThis.chrome?.windows,
      logger = () => {},
      startupSettleMs = STARTUP_SETTLE_MS,
      startupMaxWaitMs = STARTUP_MAX_WAIT_MS,
      startupSignalWaitMs = STARTUP_SIGNAL_WAIT_MS,
    } = {}) {
      this.tabsApi = tabsApi;
      this.windowsApi = windowsApi;
      this.logger = logger;
      this.handled = false;
      this.redirectedTabIds = new Set();
      this.redirectedUrls = new Map();
      this.pendingRedirects = new Map();
      this.startupSuppressedTabIds = new Set();
      this.startupBarrier = null;
      this.startupEpoch = 0;
      this.lastStartupDecision = null;
      this.startupSettleMs = Math.max(0, startupSettleMs);
      this.startupMaxWaitMs = Math.max(this.startupSettleMs, startupMaxWaitMs);
      this.startupSignalWaitMs = Math.max(0, startupSignalWaitMs);
      this.ownExtensionUrl = globalThis.chrome?.runtime?.getURL?.("") || "";
    }

    /**
     * 启动期间先暂缓原生新标签页跳转，等浏览器恢复网页或外部链接的状态明确。
     */
    beginStartup() {
      if (this.startupBarrier) return;
      let resolve;
      const promise = new Promise((finish) => resolve = finish);
      this.startupEpoch++;
      this.startupBarrier = { promise, resolve };
    }

    /**
     * 结束启动协调并释放等待中的新标签页事件。
     * @param {boolean} [suppressNewTabs] 是否保留本次启动期间的原生新标签页。
     */
    finishStartup(suppressNewTabs = false) {
      const barrier = this.startupBarrier;
      if (!barrier) return;
      this.startupBarrier = null;
      const decision = { suppressNewTabs };
      this.lastStartupDecision = decision;
      barrier.resolve(decision);
    }

    async startupSnapshot(url) {
      const windows = await this.windowsApi.getAll({ populate: false });
      const normalWindows = (Array.isArray(windows) ? windows : []).filter((window) =>
        window && window.type === "normal" && window.incognito !== true &&
        Number.isInteger(window.id)
      );
      const targetWindow = normalWindows.find((window) => window.focused) || normalWindows[0];
      if (!this.tabsApi?.query) return { targetWindow, queryAvailable: false };
      const groups = await Promise.all(normalWindows.map(async (window) => {
        const tabs = await this.tabsApi.query({ windowId: window.id });
        return (Array.isArray(tabs) ? tabs : []).filter((tab) =>
          Number.isInteger(tab?.id) && tab.incognito !== true &&
          (!Number.isInteger(tab.windowId) || tab.windowId === window.id)
        );
      }));
      let existingPage = false, unresolved = false, hasNewTab = false;
      const initialTabIds = [];
      for (const tab of groups.flat()) {
        const value = tab.pendingUrl || tab.url || "";
        if (this.ownExtensionUrl && value.startsWith(this.ownExtensionUrl)) continue;
        if (isNewTabTab(tab) || !value || value === "about:blank") initialTabIds.push(tab.id);
        if (!value || value === "about:blank") {
          unresolved = true;
        } else if (
          isNewTabUrl(value) ||
          (this.redirectedTabIds.has(tab.id) && sameUrl(this.redirectedUrls.get(tab.id), url))
        ) {
          hasNewTab = true;
        } else {
          existingPage = true;
        }
      }
      return { targetWindow, queryAvailable: true, existingPage, unresolved, hasNewTab, initialTabIds };
    }

    async waitForStartupSnapshot(url) {
      const started = globalThis.performance?.now?.() ?? Date.now();
      while (true) {
        const snapshot = await this.startupSnapshot(url);
        if (!snapshot.queryAvailable || snapshot.existingPage) return snapshot;
        const elapsed = (globalThis.performance?.now?.() ?? Date.now()) - started;
        if (snapshot.hasNewTab && !snapshot.unresolved && elapsed >= this.startupSettleMs) {
          return snapshot;
        }
        if (elapsed >= this.startupMaxWaitMs) return snapshot;
        await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_MS));
      }
    }

    /**
     * 两项开关同时启用时复用启动窗口里的目标页或原生新标签页。
     * @param {Object} targetWindow 选中的普通窗口。
     * @param {Object} settings BrowserToolbox 设置。
     * @param {string} url 已校验的启动网址。
     * @returns {Promise<Object|null>} 可复用的启动结果。
     */
    async reuseStartupTab(targetWindow, settings, url) {
      if (!this.tabsApi?.query || !this.tabsApi?.update) return null;
      const tabs = await this.tabsApi.query({ windowId: targetWindow.id });
      const candidates = (Array.isArray(tabs) ? tabs : []).filter((tab) =>
        Number.isInteger(tab?.id) && tab.incognito !== true &&
        (!Number.isInteger(tab.windowId) || tab.windowId === targetWindow.id)
      );
      const matches = (tab) => sameUrl(tab.url, url) || sameUrl(tab.pendingUrl, url);
      const redirected = (tab) =>
        this.redirectedTabIds.has(tab.id) &&
        sameUrl(this.redirectedUrls.get(tab.id), url);
      const pick = (predicate) =>
        candidates.find((tab) => tab.active && predicate(tab)) ||
        candidates.find(predicate);
      const tab = pick(matches) || pick(redirected) || pick((candidate) =>
        isNewTabTab(candidate) &&
        (!this.redirectedTabIds.has(candidate.id) || redirected(candidate))
      );
      if (!tab) return null;

      if (!matches(tab) && isNewTabTab(tab)) {
        const result = await this.redirectNewTab(tab, settings, { startupNavigation: true });
        if (!result.redirected && result.reason !== "already-redirected") return null;
      }
      // 事件可能已经接管新标签页，但导航尚未完成；启动逻辑需等待同一次操作。
      const pending = this.pendingRedirects.get(tab.id);
      if (pending) await pending;
      if (!tab.active) await this.tabsApi.update(tab.id, { active: true });
      return {
        opened: true,
        mode: "reused-tab",
        windowId: targetWindow.id,
        tabId: tab.id,
        url,
      };
    }

    /**
     * 在当前启动事件中打开配置网址至多一次。
     * @param {Object} settings BrowserToolbox 设置。
     * @returns {Promise<Object>} 打开结果。
     */
    async openConfiguredPage(settings) {
      if (this.handled) return { opened: false, reason: "already-handled" };
      this.handled = true;
      this.beginStartup();
      let suppressNewTabs = false;
      try {
        const startup = settings?.browserStartup;
        if (!startup?.enabled) return { opened: false, reason: "disabled" };
        const validation = validateUrl(startup.url);
        if (!validation.ok || !validation.url) {
          this.logger("browserStartup.url 校验失败，跳过启动导航。");
          return { opened: false, reason: "invalid-url" };
        }
        if (!this.tabsApi?.create || !this.windowsApi?.getAll || !this.windowsApi?.create) {
          this.logger("浏览器启动导航 API 不可用，跳过启动导航。");
          return { opened: false, reason: "api-unavailable" };
        }

        const snapshot = await this.waitForStartupSnapshot(validation.url);
        const targetWindow = snapshot.targetWindow;
        if (snapshot.existingPage) {
          suppressNewTabs = true;
          for (const id of snapshot.initialTabIds) this.startupSuppressedTabIds.add(id);
          return { opened: false, reason: "existing-page" };
        }
        if (
          snapshot.queryAvailable && (!targetWindow || snapshot.unresolved || !snapshot.hasNewTab)
        ) {
          suppressNewTabs = true;
          for (const id of snapshot.initialTabIds) this.startupSuppressedTabIds.add(id);
          return { opened: false, reason: "startup-unresolved" };
        }
        if (targetWindow) {
          if (startup.newTabEnabled) {
            try {
              const reused = await this.reuseStartupTab(targetWindow, settings, validation.url);
              if (reused) return reused;
            } catch (error) {
              this.logger(`复用启动标签页失败，将新建标签页：${error?.message || error}`);
            }
          }
          const tab = await this.tabsApi.create({
            windowId: targetWindow.id,
            url: validation.url,
            active: true,
          });
          return {
            opened: true,
            mode: "tab",
            windowId: targetWindow.id,
            tabId: tab?.id,
            url: validation.url,
          };
        }

        const window = await this.windowsApi.create({
          url: validation.url,
          type: "normal",
          focused: true,
        });
        return {
          opened: true,
          mode: "window",
          windowId: window?.id,
          url: validation.url,
        };
      } catch (error) {
        suppressNewTabs = true;
        throw error;
      } finally {
        this.finishStartup(suppressNewTabs);
      }
    }

    /**
     * 将新建的普通窗口原生新标签页跳转到配置网址。
     * @param {Object} tab Chrome 标签页对象或其最新快照。
     * @param {Object} settings BrowserToolbox 设置。
     * @returns {Promise<Object>} 跳转结果。
     */
    async redirectNewTab(tab, settings, { startupNavigation = false } = {}) {
      const tabId = tab?.id;
      if (!Number.isInteger(tabId)) return { redirected: false, reason: "invalid-tab" };
      if (!settings?.browserStartup?.newTabEnabled) {
        return { redirected: false, reason: "disabled", tabId };
      }
      if (!isNewTabTab(tab)) return { redirected: false, reason: "not-new-tab", tabId };
      if (!startupNavigation && this.startupSuppressedTabIds.has(tabId)) {
        return { redirected: false, reason: "startup-existing-page", tabId };
      }
      if (this.redirectedTabIds.has(tabId)) {
        return { redirected: false, reason: "already-redirected", tabId };
      }
      const startingEpoch = this.startupEpoch;
      if (!startupNavigation && !this.handled && !this.startupBarrier) {
        // 首次新标签事件可能早于启动事件，短暂等待以便一起判断是否有外部网址。
        await new Promise((resolve) => setTimeout(resolve, this.startupSignalWaitMs));
      }
      const barrier = this.startupBarrier;
      let decision;
      if (barrier && !startupNavigation) {
        decision = await barrier.promise;
      } else if (!startupNavigation && this.startupEpoch > startingEpoch) {
        decision = this.lastStartupDecision;
      }
      if (decision?.suppressNewTabs || (!startupNavigation && this.startupSuppressedTabIds.has(tabId))) {
        return { redirected: false, reason: "startup-existing-page", tabId };
      }
      if (this.redirectedTabIds.has(tabId)) {
        return { redirected: false, reason: "already-redirected", tabId };
      }

      const validation = validateUrl(settings.browserStartup.url);
      if (!validation.ok || !validation.url) {
        this.logger("browserStartup.url 校验失败，跳过新标签页导航。");
        return { redirected: false, reason: "invalid-url", tabId };
      }
      if (!this.tabsApi?.update) {
        this.logger("新标签页导航 API 不可用，跳过新标签页导航。");
        return { redirected: false, reason: "api-unavailable", tabId };
      }

      if (this.tabsApi?.get) {
        // 事件快照可能过期；重新确认标签没有开始打开用户指定的链接。
        try {
          const current = await this.tabsApi.get(tabId);
          if (!isNewTabTab(current) || (current.pendingUrl && !isNewTabUrl(current.pendingUrl))) {
            return { redirected: false, reason: "not-new-tab", tabId };
          }
        } catch (_) {
          return { redirected: false, reason: "not-new-tab", tabId };
        }
      }

      // 查询最新标签时可能有另一个事件已经开始导航。
      if (this.redirectedTabIds.has(tabId)) {
        return { redirected: false, reason: "already-redirected", tabId };
      }

      this.redirectedTabIds.add(tabId);
      this.redirectedUrls.set(tabId, validation.url);
      const navigation = Promise.resolve().then(() =>
        this.tabsApi.update(tabId, { url: validation.url })
      );
      this.pendingRedirects.set(tabId, navigation);
      try {
        await navigation;
        return { redirected: true, tabId, url: validation.url };
      } catch (error) {
        this.redirectedTabIds.delete(tabId);
        this.redirectedUrls.delete(tabId);
        throw error;
      } finally {
        if (this.pendingRedirects.get(tabId) === navigation) this.pendingRedirects.delete(tabId);
      }
    }

    /** 标签页离开原生新标签页后，后续再打开时按普通新标签页处理。 */
    clearStartupSuppression(tabId) {
      this.startupSuppressedTabIds.delete(tabId);
    }

    /**
     * 标签页关闭后释放一次性跳转记录，避免长期占用内存和标签页 ID。
     * @param {number} tabId 已关闭的标签页 ID。
     */
    forgetNewTab(tabId) {
      this.clearStartupSuppression(tabId);
      this.redirectedTabIds.delete(tabId);
      this.redirectedUrls.delete(tabId);
      this.pendingRedirects.delete(tabId);
    }
  }

  globalThis.BrowserToolboxBrowserStartup = Object.freeze({
    MAX_URL_LENGTH,
    isNewTabUrl,
    isNewTabTab,
    validateUrl,
    BrowserStartupNavigator,
  });
})();
