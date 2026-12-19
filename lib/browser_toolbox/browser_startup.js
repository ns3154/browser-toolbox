// 浏览器启动导航的纯校验与标签页打开逻辑。
(function () {
  const MAX_URL_LENGTH = 2048;
  const STARTUP_SETTLE_MS = 500;
  const STARTUP_MAX_WAIT_MS = 2000;
  const STARTUP_POLL_MS = 40;
  const STARTUP_SIGNAL_WAIT_MS = 100;
  const SESSION_SETTLED_KEY = "browserToolboxStartupSettled";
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
     * @param {number} [dependencies.localFastPathAfterMs] 自首个符合条件的原生新标签事件起算，无明确启动信号时启用内存态快路径的时长。
     * @param {Function} [dependencies.now] 单调时钟函数，便于隔离测试。
     * @param {Function} [dependencies.setTimeoutFn] 定时器函数，便于隔离测试。
     * @param {Function} [dependencies.clearTimeoutFn] 清除定时器函数，便于隔离测试。
     */
    constructor({
      tabsApi = globalThis.chrome?.tabs,
      windowsApi = globalThis.chrome?.windows,
      logger = () => {},
      startupSettleMs = STARTUP_SETTLE_MS,
      startupMaxWaitMs = STARTUP_MAX_WAIT_MS,
      startupSignalWaitMs = STARTUP_SIGNAL_WAIT_MS,
      localFastPathAfterMs,
      now = () => globalThis.performance?.now?.() ?? Date.now(),
      setTimeoutFn = (...args) => globalThis.setTimeout(...args),
      clearTimeoutFn = (id) => globalThis.clearTimeout(id),
    } = {}) {
      this.tabsApi = tabsApi;
      this.windowsApi = windowsApi;
      this.logger = logger;
      this.handled = false;
      this.redirectedTabIds = new Set();
      this.redirectedUrls = new Map();
      this.pendingRedirects = new Map();
      this.startupSuppressedTabIds = new Set();
      this.startupCandidates = new Map();
      this.startupBarrier = null;
      this.startupEpoch = 0;
      this.lastStartupDecision = null;
      this.startupSettleMs = Math.max(0, startupSettleMs);
      this.startupMaxWaitMs = Math.max(this.startupSettleMs, startupMaxWaitMs);
      this.startupSignalWaitMs = Math.max(0, startupSignalWaitMs);
      this.localFastPathAfterMs = Math.max(
        this.startupSettleMs,
        this.startupSignalWaitMs,
        localFastPathAfterMs === undefined ? STARTUP_MAX_WAIT_MS : localFastPathAfterMs,
      );
      this.now = typeof now === "function" ? now : () => globalThis.performance?.now?.() ?? Date.now();
      this.createdAt = this.now();
      this.setTimeoutFn = typeof setTimeoutFn === "function"
        ? setTimeoutFn
        : (...args) => globalThis.setTimeout(...args);
      this.clearTimeoutFn = typeof clearTimeoutFn === "function"
        ? clearTimeoutFn
        : (id) => globalThis.clearTimeout(id);
      this.startupSettled = false;
      this.coldStartOriginAt = null;
      this.observedExternalTakeover = false;
      this.tabSignalWaits = new Map();
      this.tabColdStartProtections = new Map();
      this.inFlightRedirects = new Map();
      this.ownExtensionUrl = globalThis.chrome?.runtime?.getURL?.("") || "";
    }

    /**
     * 结束单个标签页的冷启动信号等待并唤醒该标签页的并发等待方。
     * 状态转换：tab-waiting -> tab-timeout | removed | released。
     * @param {number} tabId 标签页 ID。
     * @param {{cancelled?: boolean}} [options] 是否因标签关闭而取消等待。
     */
    resolveTabSignalWait(tabId, { cancelled = false } = {}) {
      const wait = this.tabSignalWaits.get(tabId);
      if (!wait) return;
      this.tabSignalWaits.delete(tabId);
      if (wait.timer !== null) this.clearTimeoutFn(wait.timer);
      wait.resolve({ cancelled });
    }

    /**
     * 结束所有在途的冷启动信号等待；仅在明确确认会话已稳定时置位 startupSettled。
     * 状态转换：tab-waiting -> startup-barrier | settled。
     * @param {{markSettled?: boolean}} [options] 是否同时确认整个浏览器会话已越过启动窗口。
     */
    resolveAllStartupSignalWaits({ markSettled = false } = {}) {
      if (markSettled) this.startupSettled = true;
      if (this.tabSignalWaits.size === 0) return;
      const waits = [...this.tabSignalWaits.values()];
      this.tabSignalWaits.clear();
      for (const wait of waits) {
        if (wait.timer !== null) this.clearTimeoutFn(wait.timer);
        wait.resolve({ cancelled: false });
      }
    }

    /**
     * 冷启动且会话未确认稳定时，同一 tabId 的并发事件共享一次有限等待，
     * 不同 tabId 各自独立获得保护窗口；单标签等待超时仅放行自身，绝不直接将整个会话标记为启动完成。
     * 状态转换：idle -> tab-waiting -> tab-timeout | startup-barrier | settled | removed。
     * @param {number} tabId 标签页 ID。
     * @param {number} [waitMs] 本阶段等待毫秒数（默认 startupSignalWaitMs）。
     * @returns {Promise<{cancelled: boolean}>} 等待结束原因。
     */
    waitForStartupSignal(tabId, waitMs = this.startupSignalWaitMs) {
      const existing = this.tabSignalWaits.get(tabId);
      if (existing) return existing.promise;
      if (this.handled || this.startupBarrier || this.startupSettled) {
        return Promise.resolve({ cancelled: false });
      }
      const duration = Math.max(0, waitMs);
      if (duration <= 0) {
        return Promise.resolve({ cancelled: false });
      }
      let resolve;
      const promise = new Promise((done) => resolve = done);
      const wait = { promise, resolve, timer: null };
      this.tabSignalWaits.set(tabId, wait);
      wait.timer = this.setTimeoutFn(() => {
        if (this.tabSignalWaits.get(tabId) !== wait) return;
        this.tabSignalWaits.delete(tabId);
        // 仅结束当前 tabId 的本阶段等待，保持 startupSettled = false。
        resolve({ cancelled: false });
      }, duration);
      return promise;
    }

    /**
     * 仅在冷启动未确认期一阶段等待到期后检查普通窗口是否存在外部页或未解析页；
     * 已确认正常会话与仅启用新标签页跳转路径不调用此方法。
     * @param {string} url 已校验的目标配置网址。
     * @param {{removed: boolean}} flight 当前标签的导航记录。
     * @returns {Promise<{available: boolean, contended: boolean}>} 竞争检查结果。
     */
    async inspectColdStartWindow(url, flight) {
      if (!this.windowsApi?.getAll || !this.tabsApi?.query) {
        return { available: false, contended: false };
      }
      try {
        const snapshot = await this.startupSnapshot(url, () =>
          !flight.removed && !this.handled && !this.startupBarrier && !this.startupSettled &&
          this.now() < this.coldStartOriginAt + this.startupSettleMs
        );
        return {
          available: Boolean(snapshot.queryAvailable),
          contended: Boolean(snapshot.queryAvailable && (snapshot.existingPage || snapshot.unresolved)),
        };
      } catch (_) {
        // 查询失败时无法排除外部页，沿用原保护期的剩余时间，不重置计时。
        return { available: false, contended: true };
      }
    }

    /** 在后台读取配置前登记候选标签。同页创建、更新事件各自结束，最后一个离开时释放记录。 */
    trackStartupCandidate(tabId) {
      if ((this.handled && !this.startupBarrier) || !Number.isInteger(tabId)) return null;
      const candidate = this.startupCandidates.get(tabId) ?? { pending: 0 };
      candidate.pending++;
      this.startupCandidates.set(tabId, candidate);
      return () => {
        if (--candidate.pending === 0 && this.startupCandidates.get(tabId) === candidate) {
          this.startupCandidates.delete(tabId);
        }
      };
    }

    /** 只丢弃离开原生页之前的旧快照。同一标签再次进入原生页后，新快照仍参与启动去重。 */
    suppressStartupTabs(ids, revision) {
      const barrier = this.startupBarrier;
      if (!barrier) return;
      for (const id of ids) {
        if (barrier.closed.has(id) || barrier.leftAt.get(id) > revision) continue;
        this.startupSuppressedTabIds.add(id);
      }
    }

    /**
     * 启动期间先暂缓原生新标签页跳转，等浏览器恢复网页或外部链接的状态明确。
     * 状态转换：idle | tab-waiting -> startup-barrier。
     */
    beginStartup() {
      if (this.startupBarrier) return;
      let resolve;
      const promise = new Promise((finish) => resolve = finish);
      this.startupEpoch++;
      this.startupBarrier = { promise, resolve, revision: 0, leftAt: new Map(), closed: new Set() };
      // 收到明确启动信号后立即唤醒全部等待中的标签转入启动屏障，但不把会话标为已完成。
      this.resolveAllStartupSignalWaits({ markSettled: false });
    }

    /**
     * 结束启动协调并释放等待中的新标签页事件。
     * 状态转换：startup-barrier -> settled。
     * @param {boolean} [suppressNewTabs] 是否保留本次启动期间的原生新标签页。
     */
    finishStartup(suppressNewTabs = false) {
      this.resolveAllStartupSignalWaits({ markSettled: true });
      const barrier = this.startupBarrier;
      if (!barrier) return;
      if (suppressNewTabs) {
        // 快照可能读取失败，仍要让已在等待的标签及其迟到事件遵守同一次启动决定。
        this.suppressStartupTabs(this.startupCandidates.keys(), barrier.revision);
        for (const [id, flights] of this.inFlightRedirects) {
          if ([...flights].some((flight) => !flight.removed)) this.startupSuppressedTabIds.add(id);
        }
      }
      this.startupBarrier = null;
      const decision = { suppressNewTabs };
      this.lastStartupDecision = decision;
      barrier.resolve(decision);
    }

    /** 标记当前浏览器会话已越过冷启动协调窗口，后续新标签页无需再等待启动信号。 */
    markStartupSettled() {
      this.resolveAllStartupSignalWaits({ markSettled: true });
    }

    /** 判断当前导航器是否已确认整个浏览器会话越过冷启动协调窗口且无在途启动屏障。 */
    isStartupSettled() {
      return this.startupSettled === true && !this.startupBarrier;
    }

    /**
     * 判断当前后台对指定标签页（或全局）是否可启用仅限内存态的本地快速跳转路径。
     * 状态转换：
     * - 尚未收到任何符合条件的原生新标签事件（coldStartOriginAt === null）时始终为 false，
     *   避免后台被其他消息提前唤醒超过两秒后跳过首标签保护；
     * - 自首个原生新标签事件起算满 localFastPathAfterMs 后对后续新标签生效，不要求其他标签的等待队列清空，
     *   从而在持续高频开页下自动恢复速度且不反复延长期限；
     * - 正在经历冷启动保护的同一 tabId（仍在 tabSignalWaits 或 tabColdStartProtections 中）始终返回 false，
     *   防止同标签重复事件绕过已有保护；
     * - 绝不置位 startupSettled、绝不持久化会话标记、绝不取消任何在途等待标签；
     *   若后续收到 beginStartup()，因 startupBarrier/handled 变化立即失效并回到启动屏障。
     * @param {number} [tabId] 待判定的标签页 ID。
     * @returns {boolean} 是否允许直接走内存态快路径。
     */
    isLocalFastPathActive(tabId) {
      if (
        this.handled ||
        this.startupBarrier ||
        this.startupSettled ||
        this.coldStartOriginAt === null ||
        (this.now() - this.coldStartOriginAt) < this.localFastPathAfterMs
      ) {
        return false;
      }
      if (
        Number.isInteger(tabId) &&
        (this.tabSignalWaits.has(tabId) || this.tabColdStartProtections.has(tabId))
      ) {
        return false;
      }
      return true;
    }

    /**
     * 协调启动屏障与异步等待期间已完成的启动决策。
     * 状态转换：checking -> awaiting-barrier -> blocked | allowed。
     */
    async awaitStartupBarrier(startingEpoch, tabId) {
      let waited = false;
      while (true) {
        const barrier = this.startupBarrier;
        let decision = null;
        if (barrier) {
          waited = true;
          decision = await barrier.promise;
        } else if (this.startupEpoch > startingEpoch) {
          decision = this.lastStartupDecision;
        }
        if (decision?.suppressNewTabs || this.startupSuppressedTabIds.has(tabId)) {
          return { blocked: true, reason: "startup-existing-page", waited };
        }
        if (this.redirectedTabIds.has(tabId)) {
          return { blocked: true, reason: "already-redirected", waited };
        }
        if (!this.startupBarrier) {
          return { blocked: false, waited };
        }
      }
    }

    /** 只重查失败的窗口一次。启动信号前遵守原保护期限，收到信号后只在启动协调期间重试。 */
    async queryWindowTabs(windowId, canRetryQuery) {
      try {
        return await this.tabsApi.query({ windowId });
      } catch (error) {
        if (canRetryQuery ? !canRetryQuery() : !this.startupBarrier) throw error;
      }
      try {
        return await this.tabsApi.query({ windowId });
      } catch (error) {
        // 仅明确启动时兜底读取同一个窗口，避免所有标签事件都迟到时无法识别初始标签。
        if (canRetryQuery || !this.startupBarrier || !this.windowsApi?.get) throw error;
        const window = await this.windowsApi.get(windowId, { populate: true });
        if (window?.id !== windowId || window.incognito || !Array.isArray(window.tabs)) throw error;
        return window.tabs;
      }
    }

    async startupSnapshot(url, canRetryQuery) {
      const windows = await this.windowsApi.getAll({ populate: false });
      const normalWindows = (Array.isArray(windows) ? windows : []).filter((window) =>
        window && window.type === "normal" && window.incognito !== true &&
        Number.isInteger(window.id)
      );
      const targetWindow = normalWindows.find((window) => window.focused) || normalWindows[0];
      // 查询挂起期间若有标签离开，稍后返回的快照不能覆盖该事件。
      const revision = this.startupBarrier?.revision ?? 0;
      if (!this.tabsApi?.query) return { targetWindow, queryAvailable: false, revision };
      const groups = await Promise.all(normalWindows.map(async (window) => {
        const tabs = await this.queryWindowTabs(window.id, canRetryQuery);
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
      return { targetWindow, queryAvailable: true, existingPage, unresolved, hasNewTab, initialTabIds, revision };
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
      const tabs = await this.queryWindowTabs(targetWindow.id);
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
      if (!tab.active) {
        try {
          await this.tabsApi.update(tab.id, { active: true });
        } catch (error) {
          // 关闭通知可能晚于激活失败。仅异常时复核，区分标签关闭、移到其他窗口和读取失败。
          if (this.startupBarrier?.closed.has(tab.id)) return null;
          try {
            const current = await this.tabsApi.get?.(tab.id).catch(() => null);
            if (!current) {
              const remaining = await this.tabsApi.query({ windowId: targetWindow.id });
              if (Array.isArray(remaining) && !remaining.some((item) => item.id === tab.id || matches(item))) {
                return null;
              }
            }
          } catch (_) {
            // 无法确认关闭时保留已完成的导航，避免重复打开。
          }
          if (this.startupBarrier?.closed.has(tab.id)) return null;
          this.logger(`启动页已打开，激活标签页失败：${error?.message || error}`);
        }
      }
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
          this.suppressStartupTabs(snapshot.initialTabIds, snapshot.revision);
          return { opened: false, reason: "existing-page" };
        }
        if (
          snapshot.queryAvailable && (!targetWindow || snapshot.unresolved || !snapshot.hasNewTab)
        ) {
          suppressNewTabs = true;
          this.suppressStartupTabs(snapshot.initialTabIds, snapshot.revision);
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
            // 回退新建已负责打开目标网址，只保留启动快照中的原标签，不拦截之后新建的标签。
            this.suppressStartupTabs(snapshot.initialTabIds ?? [], snapshot.revision);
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

      const validation = validateUrl(settings.browserStartup.url);
      if (!validation.ok || !validation.url) {
        this.logger("browserStartup.url 校验失败，跳过新标签页导航。");
        return { redirected: false, reason: "invalid-url", tabId };
      }
      if (!this.tabsApi?.update) {
        this.logger("新标签页导航 API 不可用，跳过新标签页导航。");
        return { redirected: false, reason: "api-unavailable", tabId };
      }

      const flight = { removed: false };
      let flights = this.inFlightRedirects.get(tabId);
      if (!flights) {
        flights = new Set();
        this.inFlightRedirects.set(tabId, flights);
      }
      flights.add(flight);

      try {
        let startingEpoch = this.startupEpoch;
        if (!startupNavigation && settings?.browserStartup?.enabled === true) {
          // 同一 tabId 若已有在途冷启动保护（含跨阈值阶段与异步检查间隙），重复事件必须汇入等待，不得绕过。
          const existingProtection = this.tabColdStartProtections.get(tabId);
          if (existingProtection) {
            const blockedReason = await existingProtection.promise;
            if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
            if (blockedReason) return { redirected: false, reason: blockedReason, tabId };
          } else if (
            !this.handled &&
            !this.startupBarrier &&
            !this.startupSettled &&
            !this.isLocalFastPathActive(tabId)
          ) {
            // 仅在首个符合条件的原生新标签事件到达时锚定一次保护起点，后续新标签不得顺延该期限。
            if (this.coldStartOriginAt === null) {
              this.coldStartOriginAt = this.now();
            }
            let finishProtection;
            const protection = {
              promise: new Promise((resolve) => finishProtection = resolve),
              resolve: finishProtection,
            };
            this.tabColdStartProtections.set(tabId, protection);
            // 只有完整走完保护流程才放行等待者，提前退出时同页事件共享拦截原因。
            let blockedReason = "not-new-tab";
            try {
              // 一阶段：同一 tabId 共享等待，不同 tabId 各自独立保护 startupSignalWaitMs。
              const waitResult = await this.waitForStartupSignal(tabId, this.startupSignalWaitMs);
              if (waitResult?.cancelled || flight.removed) {
                return { redirected: false, reason: "not-new-tab", tabId };
              }
              const gateAfterFirst = await this.awaitStartupBarrier(startingEpoch, tabId);
              if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
              if (gateAfterFirst.blocked) {
                blockedReason = gateAfterFirst.reason;
                return { redirected: false, reason: blockedReason, tabId };
              }
              startingEpoch = this.startupEpoch;

              if (!this.handled && !this.startupBarrier && !this.startupSettled) {
                // 一阶段到期前若当前标签已转为外部网页，记为观测到外部接管，仅结束当前标签流程。
                if (this.tabsApi?.get) {
                  // 仅冷启动首次读取异常时重试一次，沿用原保护期限和后续窗口检查。
                  let current;
                  for (let attempt = 0; attempt < 2 && !flight.removed; attempt++) {
                    try {
                      current = await this.tabsApi.get(tabId);
                      break;
                    } catch (_) {
                      if (attempt === 1) return { redirected: false, reason: "not-new-tab", tabId };
                    }
                  }
                  if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
                  if (!isNewTabTab(current) || (current.pendingUrl && !isNewTabUrl(current.pendingUrl))) {
                    const candidateUrl = current?.pendingUrl || current?.url || "";
                    if (
                      candidateUrl &&
                      candidateUrl !== "about:blank" &&
                      !(this.ownExtensionUrl && candidateUrl.startsWith(this.ownExtensionUrl))
                    ) {
                      this.observedExternalTakeover = true;
                    }
                    return { redirected: false, reason: "not-new-tab", tabId };
                  }
                }
                if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
                if (
                  this.startupBarrier ||
                  this.startupEpoch > startingEpoch ||
                  this.startupSuppressedTabIds.has(tabId)
                ) {
                  const gate = await this.awaitStartupBarrier(startingEpoch, tabId);
                  if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
                  if (gate.blocked) {
                    blockedReason = gate.reason;
                    return { redirected: false, reason: blockedReason, tabId };
                  }
                  startingEpoch = this.startupEpoch;
                }

                if (!this.handled && !this.startupBarrier && !this.startupSettled) {
                  const snapshotInfo = await this.inspectColdStartWindow(validation.url, flight);
                  if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
                  if (
                    this.startupBarrier ||
                    this.startupEpoch > startingEpoch ||
                    this.startupSuppressedTabIds.has(tabId)
                  ) {
                    const gate = await this.awaitStartupBarrier(startingEpoch, tabId);
                    if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
                    if (gate.blocked) {
                      blockedReason = gate.reason;
                      return { redirected: false, reason: blockedReason, tabId };
                    }
                    startingEpoch = this.startupEpoch;
                  }

                  // 二阶段：若窗口存在外部页/未解析页或曾观测到外部接管，仅延长当前标签保护至 startupSettleMs 结束；
                  // 绝不修改全局 startupSettled，也绝不解除其他标签的独立保护。
                  if (
                    !this.handled &&
                    !this.startupBarrier &&
                    !this.startupSettled &&
                    (snapshotInfo.contended || (snapshotInfo.available && this.observedExternalTakeover))
                  ) {
                    const remainingGrace = Math.max(
                      0,
                      (this.coldStartOriginAt + this.startupSettleMs) - this.now(),
                    );
                    if (remainingGrace > 0) {
                      const graceResult = await this.waitForStartupSignal(tabId, remainingGrace);
                      if (graceResult?.cancelled || flight.removed) {
                        return { redirected: false, reason: "not-new-tab", tabId };
                      }
                    }
                  }
                }
              }
              blockedReason = null;
            } finally {
              if (this.tabColdStartProtections.get(tabId) === protection) {
                this.tabColdStartProtections.delete(tabId);
              }
              finishProtection(blockedReason);
            }
          }
        }
        if (!startupNavigation) {
          const gate = await this.awaitStartupBarrier(startingEpoch, tabId);
          if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
          if (gate.blocked) return { redirected: false, reason: gate.reason, tabId };
          startingEpoch = this.startupEpoch;
        }
        if (this.redirectedTabIds.has(tabId)) {
          return { redirected: false, reason: "already-redirected", tabId };
        }

        while (true) {
          if (this.tabsApi?.get) {
            // 事件快照可能过期；重新确认标签没有开始打开用户指定的链接。
            try {
              const current = await this.tabsApi.get(tabId);
              if (flight.removed || !isNewTabTab(current) || (current.pendingUrl && !isNewTabUrl(current.pendingUrl))) {
                return { redirected: false, reason: "not-new-tab", tabId };
              }
            } catch (_) {
              return { redirected: false, reason: "not-new-tab", tabId };
            }
          }
          if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
          if (
            !startupNavigation &&
            (this.startupBarrier || this.startupEpoch > startingEpoch ||
              this.startupSuppressedTabIds.has(tabId))
          ) {
            // 异步 tabs.get 返回前启动流程介入或结束，须立即服从启动决策。
            const gate = await this.awaitStartupBarrier(startingEpoch, tabId);
            if (flight.removed) return { redirected: false, reason: "not-new-tab", tabId };
            if (gate.blocked) return { redirected: false, reason: gate.reason, tabId };
            startingEpoch = this.startupEpoch;
            if (gate.waited && this.tabsApi?.get) continue;
          }
          break;
        }

        // 查询最新标签或等待启动决策时可能有另一个事件已经开始导航。
        if (this.redirectedTabIds.has(tabId)) {
          return { redirected: false, reason: "already-redirected", tabId };
        }

        this.resolveTabSignalWait(tabId, { cancelled: false });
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
      } finally {
        const currentFlights = this.inFlightRedirects.get(tabId);
        if (currentFlights) {
          currentFlights.delete(flight);
          if (currentFlights.size === 0) this.inFlightRedirects.delete(tabId);
        }
      }
    }

    /** 标签页离开原生新标签页后，后续再打开时按普通新标签页处理。 */
    clearStartupSuppression(tabId) {
      this.startupSuppressedTabIds.delete(tabId);
      this.startupCandidates.delete(tabId);
      if (this.startupBarrier) {
        this.startupBarrier.leftAt.set(tabId, ++this.startupBarrier.revision);
        // 取消离开前已在等待的旧事件，不影响之后同一标签重新进入原生页。
        for (const flight of this.inFlightRedirects.get(tabId) ?? []) flight.removed = true;
      }
    }

    /**
     * 标签页关闭后取消等待定时器并释放一次性跳转记录，避免长期占用内存和标签页 ID。
     * @param {number} tabId 已关闭的标签页 ID。
     */
    forgetNewTab(tabId) {
      this.resolveTabSignalWait(tabId, { cancelled: true });
      const flights = this.inFlightRedirects.get(tabId);
      if (flights) {
        for (const flight of flights) flight.removed = true;
        this.inFlightRedirects.delete(tabId);
      }
      const protection = this.tabColdStartProtections.get(tabId);
      if (protection) {
        this.tabColdStartProtections.delete(tabId);
        protection.resolve("not-new-tab");
      }
      this.clearStartupSuppression(tabId);
      this.startupBarrier?.closed.add(tabId);
      this.redirectedTabIds.delete(tabId);
      this.redirectedUrls.delete(tabId);
      this.pendingRedirects.delete(tabId);
    }
  }

  /**
   * 同步扩展会话存储中的启动完成标记：
   * - 首次探针一次性点查主标记与已知同会话唤醒证据键（非 get(null) 全量扫描）；
   *   若主标记缺失但前任 SW 已留下运行态键，则判定为同浏览器会话后台唤醒，立即置稳并异步补写主标记；
   * - 仅在读取成功返回或 canProbeWakeKeys() 变为 false（本轮即将写入键位缓存）后置 initialProbeCompleted = true；
   *   首次读取抛错且本轮尚未写入键位缓存时保留重试机会，避免暂时性读错永久报废唤醒探针；
   * - 探针挂起期间若已收到明确启动信号（handled 或 startupBarrier），绝不越权置位 startupSettled；
   * - 已稳定后 sync() 直接短路返回（0 次存储读取），读空或异常不锁死允许重试，写入失败不阻断且允许重试。
   */
  function createStartupSessionTracker({
    navigator,
    getStorage = () => globalThis.chrome?.storage?.session,
    key = SESSION_SETTLED_KEY,
    wakeSessionKeys = [],
    canProbeWakeKeys = () => true,
  } = {}) {
    const probeKeys = Array.isArray(wakeSessionKeys)
      ? [key, ...wakeSessionKeys.filter((item) => typeof item === "string" && item && item !== key)]
      : [key];
    let initialProbeCompleted = false;
    let persisted = false;
    let syncPromise = null;

    function hasWakeEvidence(stored) {
      if (!stored || typeof stored !== "object") return false;
      for (const wakeKey of probeKeys) {
        if (wakeKey === key) continue;
        const value = stored[wakeKey];
        if (value !== undefined && value !== null) return true;
      }
      return false;
    }

    function markSettled() {
      navigator?.markStartupSettled?.();
      if (persisted) return;
      Promise.resolve()
        .then(() => {
          const storage = getStorage();
          if (!storage?.set) return false;
          return Promise.resolve(storage.set({ [key]: true })).then(() => true);
        })
        .then((wrote) => {
          if (wrote) persisted = true;
        })
        .catch(() => {});
    }

    function sync() {
      if (persisted || navigator?.isStartupSettled?.()) return Promise.resolve();
      if (syncPromise) return syncPromise;
      const storage = getStorage();
      if (!storage?.get) return Promise.resolve();
      const wakeProbeAllowed = probeKeys.length > 1 && canProbeWakeKeys();
      if (!wakeProbeAllowed) initialProbeCompleted = true;
      const useInitialProbe = !initialProbeCompleted && wakeProbeAllowed;
      const request = useInitialProbe ? probeKeys : key;
      let readPromise;
      try {
        // 同步发起 storage.get，确保在 Chrome 会话存储队列中严格排在后续任何 set 之前。
        readPromise = Promise.resolve(storage.get(request));
      } catch (error) {
        readPromise = Promise.reject(error);
      }
      const promise = readPromise
        .then((stored) => {
          // 仅在真正成功读回快照后关闭唤醒探针，防止暂时性读取异常永久禁用探针。
          if (useInitialProbe) initialProbeCompleted = true;
          if (stored?.[key] === true) {
            persisted = true;
            if (!navigator?.handled && !navigator?.startupBarrier) {
              navigator?.markStartupSettled?.();
            }
          } else if (useInitialProbe && stored?.[key] === false) {
            // 整组清空后补写的键位仅供键盘使用。本轮保留冷启动保护，之后唤醒恢复正常探测。
            if (!navigator?.handled && !navigator?.startupBarrier && storage.remove) {
              Promise.resolve(storage.remove(key)).catch(() => {});
            }
          } else if (useInitialProbe && hasWakeEvidence(stored)) {
            // 仅在尚未进入启动协调流程时，用前任 SW 遗留的会话态确认同会话后台唤醒并补写主标记。
            if (!navigator?.handled && !navigator?.startupBarrier) {
              markSettled();
            }
          }
        })
        .catch(() => {
          // session storage 暂不可用时不阻塞新标签页跳转，保持保守等待；
          // 若本轮尚未开始写入键位缓存，后续 sync() 可安全重试唤醒探针。
        })
        .finally(() => {
          if (syncPromise === promise) syncPromise = null;
        });
      syncPromise = promise;
      return promise;
    }

    return { sync, markSettled };
  }

  globalThis.BrowserToolboxBrowserStartup = Object.freeze({
    MAX_URL_LENGTH,
    SESSION_SETTLED_KEY,
    isNewTabUrl,
    isNewTabTab,
    validateUrl,
    BrowserStartupNavigator,
    createStartupSessionTracker,
  });
})();
