// 工具启动器：只根据静态注册表生成扩展内部 URL，不把输入内容放进 URL。
(function () {
  const registry = globalThis.BrowserToolboxToolRegistry;
  const invocationApi = globalThis.BrowserToolboxCommandInvocation;
  const tokenPattern = globalThis.BrowserToolboxToolInputTokenStore?.tokenPattern || /^[a-f0-9]{32}$/;

  function createToolUrl(toolId, { token = "", source = "action", notice = "" } = {}) {
    const descriptor = registry.get(toolId);
    if (!descriptor || !registry.isActive(toolId) || !descriptor.allowedSources.includes(source)) return null;
    if ((token || notice) && (toolId === "page.markdown" || descriptor.inputMode === "none" ||
      !descriptor.surfaces.contextMenu || source !== "selection")) return null;
    const codecNotice = toolId === "codec.transform" && source === "selection" && notice === "empty-selection";
    if (notice && (token && !codecNotice || !["empty-selection", "selection-too-large", "selection-manual",
      "selection-unavailable", "tools-disabled"].includes(notice))) return null;
    if (token && !tokenPattern.test(token)) return null;

    const url = new URL(chrome.runtime.getURL("pages/tools/index.html"));
    url.searchParams.set("tool", toolId);
    url.searchParams.set("source", source);
    if (token) url.searchParams.set("inputToken", token);
    if (notice) {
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

  // 空地址只代表首次导航可能尚未提交，永远不能凭它发起搜索、导航或删除标签。
  function isPendingBlank(tab, target) {
    return tab?.id === target.tabId && tab.windowId === target.windowId &&
      tab.incognito === target.incognito && Number.isInteger(target.index) && target.index >= 0 &&
      tab.index === target.index && tab.active === false && tab.pinned === false &&
      tab.discarded === false && !tab.frozen && !tab.highlighted && tab.status === "loading" &&
      tab.url === "" && tab.pendingUrl === "about:blank";
  }

  function isReadyBlank(tab, target) {
    return isUntouchedBlankTab(tab, target) && !tab.pendingUrl && !tab.pinned &&
      !tab.discarded && !tab.frozen && !tab.highlighted;
  }

  async function requireSiteAccess(api, source) {
    if (!api.permissions?.contains || !/^https?:\/\//i.test(source?.url)) return;
    let granted = false;
    try {
      const url = new URL(source.url);
      granted = await api.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] });
    } catch (_) { /* 无法读取授权状态也不能继续。 */ }
    if (!granted) throw Object.assign(new Error("PERMISSION_DENIED"), { code: "PERMISSION_DENIED" });
  }

  // 原生右键没有划词端口。发生首次空白等待时，绑定来源顶层文档，每次唤醒重新核实。
  function menuSource(api, tabs, source, validate = null) {
    let documentId;
    const checkBeforeSubmit = () => {
      if (validate) return validate();
      const settings = globalThis.BrowserToolboxSettingsRepositoryInstance.getEffectiveSettings(source.url);
      if (settings?.tools?.enabled !== true || settings.tools.contextMenu?.enabled === false ||
        settings.effectiveModules?.enabled === false) throw new Error("TOOLS_DISABLED");
    };
    const beforeNavigate = async () => {
      const [tab, frame, win] = await Promise.all([
        tabs.get(source.id),
        api.webNavigation.getFrame({ tabId: source.id, frameId: 0 }),
        api.windows.get(source.windowId),
      ]);
      if (source.active !== true || !source.url || source.discarded || source.frozen ||
        source.pendingUrl || source.status === "loading" || tab?.id !== source.id || tab.active !== true ||
        tab.windowId !== source.windowId || tab.incognito !== source.incognito || tab.url !== source.url ||
        tab.hidden || tab.discarded || tab.frozen || tab.pendingUrl || tab.status === "loading" ||
        !win?.focused || win.id != null && win.id !== source.windowId ||
        win.incognito != null && win.incognito !== source.incognito ||
        typeof frame?.documentId !== "string" || !frame.documentId ||
        frame.url !== source.url || frame.documentLifecycle && frame.documentLifecycle !== "active" ||
        documentId && frame.documentId !== documentId) throw new Error("SOURCE_CHANGED");
      documentId = frame.documentId;
      checkBeforeSubmit();
      return documentId;
    };
    return { beforeNavigate, checkBeforeSubmit };
  }

  // 先监听再创建。创建回执可能晚于用户操作，即使随后移回、切回或取消导航也不再接管。
  function observeBlank(api, tabs, source, signal) {
    const history = new Map(), disposers = [];
    let id, index, wake, lost = false, unknown = false, observable = true;
    const listen = (event, fn) => {
      if (!event?.addListener || !event.removeListener) {
        observable = false;
        return;
      }
      event.addListener(fn);
      disposers.push(() => event.removeListener(fn));
    };
    const lose = () => {
      lost = true;
      wake?.();
    };
    const record = (tabId) => {
      if (tabId === source?.id || id != null && tabId !== id) return;
      if (!history.has(tabId)) {
        if (history.size >= 256) {
          unknown = true;
          wake?.();
          return;
        }
        history.set(tabId, {});
      }
      if (id === tabId) wake?.();
      return history.get(tabId);
    };
    const touched = (tabId) => {
      if (tabId === source?.id) return lose();
      const entry = record(tabId);
      if (entry) entry.taken = true;
    };
    const stop = () => {
      for (const dispose of disposers.splice(0)) dispose();
      signal?.removeEventListener("abort", lose);
      history.clear();
      wake = null;
    };
    try {
      for (const event of [tabs.onRemoved, tabs.onDetached, tabs.onAttached, tabs.onMoved]) {
        listen(event, touched);
      }
      listen(tabs.onReplaced, (added, removed) => {
        touched(added);
        touched(removed);
      });
      listen(tabs.onActivated, ({ tabId, windowId }) => {
        if (tabId === source?.id) return;
        if (windowId === source?.windowId) lose();
        touched(tabId);
      });
      listen(tabs.onHighlighted, ({ tabIds }) => {
        for (const tabId of tabIds) if (tabId !== source?.id) touched(tabId);
      });
      listen(api.windows?.onFocusChanged, (windowId) => {
        if (windowId !== source?.windowId) lose();
      });
      listen(api.permissions?.onRemoved, lose);
      listen(tabs.onUpdated, (tabId, change, tab) => {
        if (tabId === source?.id) {
          if (change.url || change.pendingUrl || change.status === "loading" ||
            change.discarded || change.frozen || tab?.pendingUrl) lose();
          return;
        }
        const entry = record(tabId);
        if (!entry) return;
        if (
          change.pinned || change.discarded || change.frozen || tab?.pinned || tab?.discarded ||
          tab?.frozen || tab?.active || tab?.highlighted ||
          tab?.windowId != null && source && tab.windowId !== source.windowId ||
          tab?.incognito != null && source && tab.incognito !== source.incognito ||
          index != null && tab?.index != null && tab.index !== index ||
          [change.url, tab?.url, change.pendingUrl, tab?.pendingUrl].some((url) => url && url !== "about:blank") ||
          entry.complete && change.status === "loading"
        ) entry.taken = true;
        if (change.status === "complete") entry.complete = true;
      });
      listen(api.webNavigation?.onBeforeNavigate, ({ tabId, frameId, url }) => {
        if (frameId !== 0) return;
        if (tabId === source?.id) return lose();
        const entry = record(tabId);
        if (!entry) return;
        if (url !== "about:blank" || entry.started || entry.committed || entry.complete) entry.taken = true;
        entry.started = true;
      });
      listen(api.webNavigation?.onCommitted, ({ tabId, frameId, url, documentLifecycle }) => {
        if (frameId !== 0) return;
        if (tabId === source?.id) return lose();
        const entry = record(tabId);
        if (!entry) return;
        if (url !== "about:blank" || entry.committed ||
          documentLifecycle && documentLifecycle !== "active") entry.taken = true;
        entry.committed = true;
      });
      signal?.addEventListener("abort", lose);
    } catch (error) {
      stop();
      throw error;
    }
    return {
      stop,
      bind(target, created) {
        id = target.tabId;
        index = target.index;
        const entry = record(id);
        if (entry && created.url === "about:blank" && !created.pendingUrl) entry.complete = true;
      },
      get complete() {
        return history.get(id)?.complete;
      },
      get taken() {
        return unknown || history.get(id)?.taken;
      },
      get cancelled() {
        return lost || signal?.aborted;
      },
      get observable() {
        return observable;
      },
      change() {
        return new Promise((resolve) => wake = resolve);
      },
    };
  }

  // 读快照前就登记唤醒。仅重读同一标签并复核来源，不重发创建、令牌绑定或业务动作。
  async function useBlankTab(api, source, {
    tabs = api.tabs, signal, bind, beforeNavigate, checkBeforeSubmit, submit, discard,
  }) {
    const watch = observeBlank(api, tabs, source, signal);
    const changed = () => new Error("TARGET_CHANGED");
    let target, submitted = false, unsafe = false;
    const owned = () => target && !unsafe && !watch.taken;
    async function ready(cleaning) {
      let timer;
      const budget = cleaning ? 1000 : 2000;
      const expires = performance.now() + budget;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(changed()), budget);
      });
      try {
        while (owned() && (cleaning || !watch.cancelled)) {
          if (performance.now() >= expires) throw changed();
          // 已完整见过空白页，就不能把后来的空地址当成首次加载。读取途中才完成则按事件再读。
          const complete = watch.complete, update = watch.change();
          let tab;
          try {
            tab = await Promise.race([tabs.get(target.tabId), deadline]);
            if (performance.now() >= expires) throw changed();
          } catch (_) {
            // 读取失败或迟到后归属已不可证，不能进入清理分支再碰这个标签。
            unsafe = true;
            throw changed();
          }
          if (!owned()) return false;
          if (isReadyBlank(tab, target)) return true;
          if (complete || !watch.observable || !beforeNavigate || !isPendingBlank(tab, target)) {
            unsafe = true;
            return false;
          }
          if (!cleaning && watch.cancelled) return false;
          await Promise.race([update, deadline]);
          if (!cleaning && owned() && !watch.cancelled) {
            await Promise.race([Promise.all([beforeNavigate(), requireSiteAccess(api, source)]), deadline]);
          }
        }
        return false;
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      await requireSiteAccess(api, source);
      if (watch.cancelled) throw changed();
      const created = await tabs.create({
        url: "about:blank",
        active: false,
        windowId: source?.windowId,
        index: source?.index == null ? undefined : source.index + 1,
      });
      if (!Number.isInteger(created?.id) || created.id < 0 ||
        !Number.isInteger(created.windowId) || created.windowId < 0 ||
        !Number.isInteger(created.index) || created.index < 0 ||
        typeof created.incognito !== "boolean" || created.id === source?.id ||
        source && (created.windowId !== source.windowId || created.incognito !== source.incognito)) {
        throw changed();
      }
      const candidate = Object.freeze({
        tabId: created.id, windowId: created.windowId, incognito: created.incognito, index: created.index,
      });
      const pending = isPendingBlank(created, candidate);
      if (pending ? !watch.observable || !Number.isInteger(source?.id) || source.id < 0
        : !isReadyBlank(created, candidate)) throw changed();
      target = candidate;
      watch.bind(target, created);
      if (!beforeNavigate && pending) {
        ({ beforeNavigate, checkBeforeSubmit } = menuSource(api, tabs, source));
      }
      if (!owned() || watch.cancelled) throw changed();
      await bind?.(target);
      await beforeNavigate?.();
      if (!await ready(false) || !owned() || watch.cancelled) throw changed();
      checkBeforeSubmit?.();
      // 从这里起动作可能已经抵达浏览器，即使派发回执丢失也不能再次处理目标。
      submitted = true;
      watch.stop();
      await submit(target);
      return target;
    } catch (error) {
      await discard?.();
      if (!submitted && owned()) {
        try {
          if (await ready(true) && owned()) await tabs.remove(target.tabId);
        } catch (_) { /* 超时或无法确认归属时保留标签。 */ }
      }
      throw error;
    } finally {
      watch.stop();
    }
  }

  class ToolLauncher {
    constructor({ api = chrome, tabs = api.tabs } = {}) {
      this.api = api;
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
      let url = createToolUrl(toolId, options);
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
        const store = globalThis.BrowserToolboxToolInputTokenStoreInstance;
        const target = await useBlankTab(this.api, tab, {
          tabs: this.tabs,
          signal: options.signal,
          bind: async (target) => {
            try {
              if (!await store.bindTarget(options.token, target)) throw new Error("TARGET_BIND_FAILED");
            } catch (error) {
              // 加入目标身份后可能才超过会话上限。只复用刚创建且仍受监控的空白页。
              if (!options.menuInput || options.onBound) throw error;
              await store.discard(options.token);
              url = createToolUrl(toolId, { source: "selection", notice:
                error.code === "LIMIT_EXCEEDED" ? "selection-too-large" : "selection-unavailable" });
              return;
            }
            await options.onBound?.(target);
          },
          beforeNavigate: options.beforeNavigate,
          checkBeforeSubmit: options.checkBeforeSubmit,
          submit: ({ tabId }) => this.tabs.update(tabId, { url, active: options.active !== false }),
          discard: () => store.discard(options.token),
        });
        return invocationApi.createResult(true, invocationApi.ERROR_CODES.OK, undefined, {
          toolId,
          tabId: target.tabId,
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

  globalThis.BrowserToolboxToolLauncher = Object.freeze({
    ToolLauncher, createToolUrl, isUntouchedBlankTab, useBlankTab, menuSource, requireSiteAccess,
  });
  globalThis.BrowserToolboxToolLauncherInstance ||= new ToolLauncher();
})();
