// SPDX-License-Identifier: GPL-3.0-or-later
// 弹窗原始来源上下文：在等待设置加载之前同步捕获并监听失效，与复制块/全文搜索块/抽屉解耦。
import { capturePopupSource, connectPopupFocusProof } from "../tab_full_text_search/popup_source.js";

function computeSourceReason(tab) {
  if (
    !Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId) ||
    typeof tab?.incognito !== "boolean" || tab?.active !== true || tab?.hidden === true
  ) return "Unknown";
  if (tab.status !== "complete" && tab.status !== "unloaded" || tab.pendingUrl) return "Loading";
  if (typeof tab.url !== "string" || !tab.url) return "NoUrl";
  if (!/^https?:\/\//i.test(tab.url)) return "Restricted";
  return "";
}

function sameSourceTab(tab, source) {
  return tab?.id === source.id && tab.windowId === source.windowId &&
    tab.incognito === source.incognito && tab.hidden !== true &&
    tab.url === source.url && !tab.pendingUrl &&
    (tab.status === "complete" || tab.status === "unloaded") &&
    tab.cookieStoreId === source.cookieStoreId;
}

export function createPopupContext({
  api = globalThis.chrome,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  onInvalidated = () => {},
  onTitleChanged = () => {},
  onTabCount = () => {},
} = {}) {
  const removals = [];
  const earlyChanged = new Set();
  const earlyActivations = [];
  const earlyFocusChanges = [];
  // 来源捕获状态机：capturing -> bound | invalidated | destroyed。
  // 只有在初始查询、tabs.get/windows.get 与文档身份捕获全部通过后才允许转入 bound，
  // 期间任何同地址重载、切页或失焦均立刻转入 invalidated，迟到异步结果不得覆盖。
  let lifecycleState = "capturing";
  let destroyed = false;
  let bound = false;
  let invalidated = false;
  let source = null;
  let reason = "Checking";
  let privacy = undefined;
  let placement = null;
  let placementEpoch = 0;
  let epoch = 0;
  let countEnabled = false;
  let countEpoch = 0;
  let countTimer = null;
  let lastCount = null;
  let fullTextSource = null;
  let fullTextSourceError = null;
  let fullTextFocusProof = null;
  let originBinding = Promise.resolve(null);
  let markdownBinding = Promise.resolve(null);
  let captureDone = null;
  let initialTab = null;

  const listen = (event, fn) => {
    if (!event?.addListener) return;
    event.addListener(fn);
    removals.push(() => event.removeListener?.(fn));
  };
  const listenDom = (node, event, fn) => {
    if (!node?.addEventListener) return;
    node.addEventListener(event, fn);
    removals.push(() => node.removeEventListener?.(event, fn));
  };

  const invalidate = () => {
    if (invalidated || destroyed) return;
    invalidated = true;
    lifecycleState = "invalidated";
    epoch += 1;
    if (source) {
      source.title = "";
      source.url = "";
      source = null;
    }
    reason = "Changed";
    fullTextFocusProof?.close?.();
    fullTextFocusProof = null;
    onInvalidated();
  };

  const markChanged = (tabId) => {
    if (lifecycleState === "capturing") earlyChanged.add(tabId);
    if (source?.id === tabId || (initialTab?.id === tabId && lifecycleState === "capturing")) {
      invalidate();
    }
    if (countEnabled) scheduleCount();
  };

  const handleTitleChanged = (tabId, title) => {
    if (!source || source.id !== tabId || typeof title !== "string" || invalidated) return;
    epoch += 1;
    source.title = title;
    onTitleChanged(title);
  };

  // 最外层同步订阅全部来源与窗口变化事件，避免等待配置期间漏掉切页或同地址重载。
  listen(api.tabs?.onUpdated, (id, change = {}) => {
    if (
      change.status === "loading" || typeof change.url === "string" ||
      typeof change.pendingUrl === "string" || change.hidden === true || change.discarded === true ||
      typeof change.incognito === "boolean" || Number.isInteger(change.windowId)
    ) {
      markChanged(id);
    } else {
      if (typeof change.title === "string") handleTitleChanged(id, change.title);
      if (Object.hasOwn(change, "hidden") && countEnabled) scheduleCount();
    }
  });
  listen(api.tabs?.onRemoved, markChanged);
  listen(api.tabs?.onDetached, markChanged);
  listen(api.tabs?.onAttached, markChanged);
  listen(api.tabs?.onCreated, () => {
    if (countEnabled) scheduleCount();
  });
  listen(api.tabs?.onReplaced, (_added, removed) => markChanged(removed));
  listen(api.tabs?.onActivated, ({ tabId, windowId }) => {
    if (lifecycleState === "capturing") {
      if (earlyActivations.length >= 128) invalidate();
      else earlyActivations.push({ tabId, windowId });
      if (initialTab && initialTab.windowId === windowId && initialTab.id !== tabId) invalidate();
    } else if (source && source.windowId === windowId && source.id !== tabId) {
      invalidate();
    }
    if (countEnabled) scheduleCount();
  });
  for (const eventName of [
    "onBeforeNavigate",
    "onCommitted",
    "onHistoryStateUpdated",
    "onReferenceFragmentUpdated",
  ]) {
    listen(api.webNavigation?.[eventName], (details) => {
      if (details?.frameId === 0) markChanged(details.tabId);
    });
  }
  listen(api.windows?.onCreated, () => {
    if (countEnabled) scheduleCount();
  });
  listen(api.windows?.onRemoved, (windowId) => {
    placementEpoch += 1;
    if (source?.windowId === windowId || initialTab?.windowId === windowId) invalidate();
    if (countEnabled) scheduleCount();
  });
  listen(api.windows?.onFocusChanged, (windowId) => {
    placementEpoch += 1;
    if (lifecycleState === "capturing") {
      if (earlyFocusChanges.length >= 128) invalidate();
      else earlyFocusChanges.push(windowId);
      if (initialTab && Number.isInteger(windowId) && windowId !== -1 && windowId !== initialTab.windowId) {
        invalidate();
      }
    } else if (source && Number.isInteger(windowId) && windowId !== -1 && windowId !== source.windowId) {
      invalidate();
    }
  });
  listenDom(windowRef, "pagehide", destroy);
  listenDom(documentRef, "visibilitychange", () => {
    if (documentRef?.visibilityState === "hidden" || documentRef?.hidden) invalidate();
  });

  // 立即并发起首次活动标签查询，绝不等待 settings 加载。
  const initialQueryPromise = api.tabs?.query
    ? api.tabs.query({ active: true, currentWindow: true }).catch(() => [])
    : Promise.resolve([]);

  function scheduleCount() {
    countEpoch += 1;
    clearTimeout(countTimer);
    if (!countEnabled || !bound || typeof privacy !== "boolean" || destroyed) return;
    countTimer = setTimeout(() => void updateCount(), 50);
  }

  async function updateCount() {
    const revision = countEpoch;
    if (!countEnabled || destroyed || typeof privacy !== "boolean" || !api.windows?.getAll) return;
    try {
      const windows = await api.windows.getAll({ populate: true, windowTypes: ["normal"] });
      if (destroyed || revision !== countEpoch || !Array.isArray(windows)) return;
      const ownList = api.runtime.getURL("pages/tab_list.html");
      const isChromium = ownList.startsWith("chrome-extension://");
      let windowCount = 0;
      let tabCount = 0;
      for (const win of windows) {
        if (
          win?.type !== "normal" || win.incognito !== privacy || !Number.isInteger(win.id) ||
          !Array.isArray(win.tabs)
        ) continue;
        let visible = 0;
        for (const tab of win.tabs) {
          if (
            !Number.isInteger(tab?.id) || tab.windowId !== win.id || tab.incognito !== privacy ||
            tab.hidden === true || (!isChromium && tab.hidden !== false)
          ) continue;
          if (typeof tab.url === "string" && tab.url.split(/[?#]/, 1)[0] === ownList) continue;
          visible += 1;
        }
        if (visible) windowCount += 1;
        tabCount += visible;
      }
      lastCount = { windows: windowCount, tabs: tabCount };
      onTabCount(lastCount);
    } catch (_) {
      if (revision === countEpoch) {
        lastCount = null;
        onTabCount(null);
      }
    }
  }

  function enableTabCount(enabled) {
    const next = Boolean(enabled);
    if (countEnabled === next) return;
    countEnabled = next;
    if (countEnabled) {
      if (lastCount) onTabCount(lastCount);
      scheduleCount();
    } else {
      clearTimeout(countTimer);
      countEpoch += 1;
    }
  }

  function beginCapture() {
    if (captureDone) return captureDone;
    captureDone = (async () => {
      const tabs = await initialQueryPromise;
      const tab = tabs[0] || null;
      initialTab = tab;
      if (destroyed || invalidated || lifecycleState !== "capturing") {
        return { tab, source: null, reason: reason || "Changed" };
      }
      const hadEarlyChange = Boolean(tab) && (
        earlyChanged.has(tab.id) ||
        earlyActivations.some((e) => e.windowId === tab.windowId && e.tabId !== tab.id) ||
        earlyFocusChanges.some((id) => Number.isInteger(id) && id !== -1 && id !== tab.windowId)
      );
      if (hadEarlyChange) {
        invalidate();
        return { tab, source: null, reason: "Changed" };
      }
      reason = computeSourceReason(tab);
      let current = null;
      const canIdentify = Number.isInteger(tab?.id) && Number.isInteger(tab?.windowId) &&
        typeof tab?.incognito === "boolean" && tab.active === true && tab.hidden !== true;
      // 并发复核窗口、标签和初始文档；绑定只等首份文档快照，不阻塞本地工具。
      const identifyPromise = canIdentify
        ? Promise.all([api.tabs.get(tab.id), api.windows.get(tab.windowId)]).catch(() => [null, null])
        : Promise.resolve([null, null]);
      const fullTextPromise = tab
        ? capturePopupSource(tab, api).catch(() => ({
          source: null,
          code: "DOCUMENT_ID_UNAVAILABLE",
        }))
        : Promise.resolve({ source: null, code: "DOCUMENT_ID_UNAVAILABLE" });
      if (canIdentify && api.runtime?.sendMessage) {
        originBinding = fullTextPromise.then(async ({ source: page }) => {
          if (invalidated || destroyed) return { ok: false, code: "SOURCE_CHANGED" };
          // 只提交打开时的身份供后台比对。缺少网页证明时仍可使用原有标签入口。
          const initialPage = page?.url && page.url === tab.url
            ? { windowId: page.windowId, documentId: page.documentId }
            : null;
          const binding = await api.runtime.sendMessage({
            handler: "browserToolbox.tabListOrigin",
            action: "bind",
            tabId: tab.id,
            ...(initialPage ? { initialPage } : {}),
          });
          // 导航事件也可能只被后台观察到，不能继续使用本地的旧来源。
          if (initialPage && binding?.code === "SOURCE_CHANGED") invalidate();
          return binding;
        }).catch(() => null);
      }
      markdownBinding = api.runtime?.sendMessage
        ? api.runtime.sendMessage({
          handler: "browserToolbox.markdownAction",
          action: "bind",
        }).catch(() => null)
        : Promise.resolve(null);

      const [[candidate, win], captured] = await Promise.all([identifyPromise, fullTextPromise]);
      if (destroyed) return { tab: null, source: null, reason: "Changed" };
      const lateEarlyChange = Boolean(tab) && (
        earlyChanged.has(tab.id) ||
        earlyActivations.some((e) => e.windowId === tab.windowId && e.tabId !== tab.id) ||
        earlyFocusChanges.some((id) => Number.isInteger(id) && id !== -1 && id !== tab.windowId)
      );
      if (invalidated || lifecycleState !== "capturing" || lateEarlyChange) {
        if (!invalidated) invalidate();
        return { tab, source: null, reason: "Changed", fullTextSource: null, fullTextSourceError: "SOURCE_CHANGED" };
      }

      if (
        canIdentify &&
        candidate?.id === tab.id && candidate.windowId === tab.windowId &&
        candidate.incognito === tab.incognito && candidate.active === true &&
        candidate.hidden !== true && candidate.url === tab.url &&
        candidate.cookieStoreId === tab.cookieStoreId && win?.id === tab.windowId &&
        win.type === "normal" && win.incognito === tab.incognito
      ) {
        privacy = tab.incognito;
        current = candidate;
        placement = { windowId: candidate.windowId, incognito: candidate.incognito };
      }

      // 网页顶层文档身份独立于弹窗自身 documentId；即使无复制块或无全文块也完整保存。
      fullTextSource = captured.source;
      fullTextSourceError = captured.code;
      fullTextFocusProof?.close?.();
      fullTextFocusProof = captured.source
        ? connectPopupFocusProof(captured.source, tab?.url || "", { api, documentRef, windowRef })
        : null;

      if (current && !invalidated && !reason && sameSourceTab(current, tab)) {
        source = {
          id: tab.id,
          windowId: tab.windowId,
          incognito: tab.incognito,
          cookieStoreId: tab.cookieStoreId,
          url: tab.url,
          title: typeof current.title === "string" ? current.title : "",
        };
      } else if (!reason && (invalidated || canIdentify)) {
        reason = "Changed";
      }
      // 仅在全部捕获校验完成且未失效后转入 bound。
      bound = true;
      lifecycleState = "bound";
      if (countEnabled) scheduleCount();
      return { tab, source, reason, fullTextSource, fullTextSourceError };
    })();
    return captureDone;
  }

  // 立即启动捕获链（仍在同步调用栈内启动初始查询与监听）。
  beginCapture();

  const hasValidSource = () => Boolean(source) && !reason && !invalidated && !destroyed;
  const bindingActive = (binding) =>
    binding?.ok === true && (binding.expires == null || Date.now() < binding.expires);

  async function whenOriginBindingReady() {
    // 调用可能早于第一次 tabs.query 回包，必须等待真实绑定，不能读取初始占位 Promise。
    await captureDone;
    const binding = await originBinding;
    if (
      !hasValidSource() || source.incognito !== false || !fullTextSource?.documentId ||
      fullTextSource.tabId !== source.id || fullTextSource.windowId !== source.windowId ||
      fullTextSource.url !== source.url || !bindingActive(binding)
    ) {
      return { ok: false, code: binding?.code || fullTextSourceError || "SOURCE_CHANGED" };
    }
    return binding;
  }

  function getOriginInfo() {
    const candidateUrl = source?.url || initialTab?.url || "";
    const matcher = globalThis.BrowserToolboxSiteRuleMatcher;
    if (matcher?.parseStrictHttpOrigin) {
      return matcher.parseStrictHttpOrigin(candidateUrl);
    }
    try {
      const parsed = new URL(candidateUrl);
      if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname ||
        parsed.hostname.includes("*") || parsed.username || parsed.password) return null;
      return {
        origin: parsed.origin,
        host: parsed.host,
        protocol: parsed.protocol,
        hostname: parsed.hostname,
      };
    } catch (_) {
      return null;
    }
  }

  async function revalidateSource() {
    const snapshot = source;
    if (!snapshot || reason || invalidated || destroyed) return null;
    const rev = epoch;
    try {
      const [tab, win] = await Promise.all([
        api.tabs.get(snapshot.id),
        api.windows.get(snapshot.windowId),
      ]);
      if (destroyed || invalidated || rev !== epoch || source !== snapshot) return null;
      if (
        !sameSourceTab(tab, snapshot) || win?.id !== snapshot.windowId || win.type !== "normal" ||
        win.incognito !== snapshot.incognito
      ) {
        invalidate();
        return null;
      }
      snapshot.title = typeof tab.title === "string" ? tab.title : "";
      return {
        id: snapshot.id,
        windowId: snapshot.windowId,
        title: snapshot.title,
        url: snapshot.url,
      };
    } catch (_) {
      if (!destroyed && rev === epoch && source === snapshot) invalidate();
      return null;
    }
  }

  async function openIndependentTabList() {
    const owner = placement;
    const revision = placementEpoch;
    if (
      !owner || destroyed || windowRef?.top !== windowRef ||
      documentRef.location?.href?.split(/[?#]/, 1)[0] !== api.runtime.getURL("pages/action.html") ||
      api.extension?.inIncognitoContext !== owner.incognito
    ) return false;
    try {
      const [win, last] = await Promise.all([
        api.windows.get(owner.windowId),
        api.windows.getLastFocused?.({ windowTypes: ["normal"] }) || Promise.resolve(null),
      ]);
      if (
        destroyed || placement !== owner || revision !== placementEpoch ||
        win?.id !== owner.windowId || win.type !== "normal" || win.incognito !== owner.incognito ||
        last && (last.id !== owner.windowId || last.type !== "normal" || last.incognito !== owner.incognito) ||
        win.focused !== true && (!last || documentRef.hasFocus?.() !== true)
      ) return false;
      await api.tabs.create({ url: api.runtime.getURL("pages/tab_list.html"), windowId: owner.windowId });
      return true;
    } catch (_) {
      return false;
    }
  }

  function ensureFocusProof() {
    if (fullTextSourceError) {
      throw Object.assign(new Error("SOURCE_UNAVAILABLE"), { code: fullTextSourceError });
    }
    if (fullTextFocusProof && !fullTextFocusProof.connected && !fullTextFocusProof.reconnectAllowed) {
      throw Object.assign(new Error("SOURCE_CHANGED"), { code: "SOURCE_CHANGED" });
    }
    if (fullTextSource && !fullTextFocusProof?.connected) {
      fullTextFocusProof?.close?.();
      fullTextFocusProof = connectPopupFocusProof(
        fullTextSource,
        fullTextSource.url || initialTab?.url || "",
        { api, documentRef, windowRef },
      );
    }
    return fullTextSource;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    lifecycleState = "destroyed";
    epoch += 1;
    countEpoch += 1;
    source = null;
    clearTimeout(countTimer);
    fullTextFocusProof?.close?.();
    fullTextFocusProof = null;
    for (const remove of removals.splice(0)) {
      try {
        remove();
      } catch (_) { /* 销毁阶段忽略重复移除。 */ }
    }
  }

  return {
    ready: captureDone,
    enableTabCount,
    revalidateSource,
    openIndependentTabList,
    ensureFocusProof,
    whenOriginBindingReady,
    getLifecycleState: () => lifecycleState,
    getOriginInfo,
    getOriginBinding: () => originBinding,
    getMarkdownBinding: () => markdownBinding,
    getInitialTab: () => initialTab,
    getSource: () => source,
    getReason: () => reason,
    getPrivacy: () => privacy,
    getLastCount: () => lastCount,
    getFullTextSource: () => fullTextSource,
    getFullTextSourceError: () => fullTextSourceError,
    hasFullTextSource: () =>
      Boolean(fullTextSource) && !fullTextSourceError && !invalidated && !destroyed,
    hasValidSource,
    readyForPageAction: async () => {
      const snapshot = source;
      if (!snapshot || reason || invalidated || destroyed || snapshot.incognito !== false) return false;
      return bindingActive(await originBinding) && source === snapshot && hasValidSource();
    },
    isDestroyed: () => destroyed,
    isInvalidated: () => invalidated,
    destroy,
  };
}
