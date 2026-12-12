// SPDX-License-Identifier: GPL-3.0-or-later
// 入口只保存浏览器核验过的文档身份；扩展页面不向后台传递自身地址。
const rejected = (code) => ({ source: null, code });
const validDocumentId = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

function extensionPath(value, root) {
  try {
    const url = new URL(value), own = new URL(root);
    if (url.protocol !== own.protocol || url.host !== own.host || url.username || url.password) {
      return null;
    }
    return url.pathname;
  } catch (_) {
    return null;
  }
}

function sameTab(current, original, requireActive) {
  return current?.id === original.id && typeof current.active === "boolean" &&
    current.active === original.active && (!requireActive || current.active === true) &&
    current.windowId === original.windowId && current.incognito === original.incognito &&
    current.url === original.url;
}

export async function capturePopupSource(tab, api = chrome, { requireActive = true } = {}) {
  if (tab?.incognito === true) return rejected("INCOGNITO_UNAVAILABLE");
  if (
    !Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId) ||
    tab.incognito !== false || typeof tab.active !== "boolean" || requireActive && !tab.active ||
    typeof tab.url !== "string"
  ) {
    return rejected("DOCUMENT_ID_UNAVAILABLE");
  }

  const http = /^https?:\/\//i.test(tab.url);
  let ownPath = null;
  try {
    if (api.runtime?.getURL) ownPath = extensionPath(tab.url, api.runtime.getURL(""));
  } catch (_) { /* 无法确认扩展来源时保持拒绝。 */ }
  if (!http && ownPath === null) return rejected("RESTRICTED");

  try {
    const current = await api.tabs.get(tab.id);
    if (!sameTab(current, tab, requireActive)) return rejected("SOURCE_CHANGED");

    let frame = null;
    try {
      frame = await api.webNavigation?.getFrame({ tabId: tab.id, frameId: 0 }) || null;
    } catch (_) { /* 扩展页面可能没有 webNavigation 顶层记录。 */ }

    let documentId;
    if (http) {
      if (!frame || !validDocumentId(frame.documentId)) return rejected("DOCUMENT_ID_UNAVAILABLE");
      if (
        frame.url !== current.url || frame.documentLifecycle && frame.documentLifecycle !== "active"
      ) {
        return rejected("SOURCE_CHANGED");
      }
      documentId = frame.documentId;
    } else {
      if (!api.runtime?.getContexts) return rejected("DOCUMENT_ID_UNAVAILABLE");
      const contexts = await api.runtime.getContexts({ contextTypes: ["TAB"], tabIds: [tab.id] });
      const matches = contexts.filter((context) =>
        context.contextType === "TAB" && context.tabId === tab.id && context.frameId === 0 &&
        context.windowId === tab.windowId && context.incognito === false &&
        (!context.documentLifecycle || context.documentLifecycle === "active") &&
        validDocumentId(context.documentId) &&
        context.documentUrl === current.url &&
        extensionPath(context.documentUrl, api.runtime.getURL("")) === ownPath
      );
      if (matches.length !== 1) return rejected("DOCUMENT_ID_UNAVAILABLE");
      documentId = matches[0].documentId;
      if (
        frame && (frame.documentLifecycle && frame.documentLifecycle !== "active" ||
          !validDocumentId(frame.documentId) || frame.documentId !== documentId ||
          frame.url !== current.url)
      ) {
        return rejected("SOURCE_CHANGED");
      }
    }

    // 快照期间若标签已切换或导航，不把新活动页补成原来的来源。
    if (!sameTab(await api.tabs.get(tab.id), tab, requireActive)) return rejected("SOURCE_CHANGED");
    const source = http
      ? { tabId: tab.id, windowId: tab.windowId, url: current.url, incognito: false, documentId }
      : { tabId: tab.id, windowId: tab.windowId, documentId, incognito: false };
    return { source, code: null };
  } catch (_) {
    return rejected("DOCUMENT_ID_UNAVAILABLE");
  }
}

const popupFocusPort = "browser-toolbox.tab-full-text-search.popup-focus.v1";
const challengeId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const identityKeys = ["documentId", "incognito", "tabId", "windowId"];

function validIdentity(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === identityKeys.join(",") &&
    Number.isInteger(value.tabId) && Number.isInteger(value.windowId) &&
    validDocumentId(value.documentId) && value.incognito === false;
}

function sameIdentity(left, right) {
  return validIdentity(left) && right && left.tabId === right.tabId &&
    left.windowId === right.windowId && left.documentId === right.documentId &&
    left.incognito === right.incognito;
}

// 原生弹窗用短期端口回应后台挑战；来源地址只在本地核验，绝不放入端口消息。
export function connectPopupFocusProof(source, sourceUrl, {
  api = chrome,
  documentRef = document,
  windowRef = window,
} = {}) {
  const initial = source && {
    tabId: source.tabId,
    windowId: source.windowId,
    documentId: source.documentId,
    incognito: source.incognito,
  };
  if (
    !validIdentity(initial) || typeof sourceUrl !== "string" ||
    Object.hasOwn(source, "url") && source.url !== sourceUrl ||
    typeof api.runtime?.connect !== "function"
  ) return null;
  let port;
  try {
    port = api.runtime.connect({ name: popupFocusPort });
    if (
      !port?.onMessage?.addListener || !port?.onDisconnect?.addListener ||
      typeof port.postMessage !== "function" || typeof port.disconnect !== "function"
    ) {
      port?.disconnect?.();
      return null;
    }
  } catch (_) {
    return null;
  }

  let closed = false, reconnectAllowed = false, ready = false, epoch = 0;
  const cleanups = [], portCleanups = [], seen = new Set(), targetChecks = new Map();
  const listen = (event, listener) => {
    if (!event?.addListener || !event?.removeListener) return;
    event.addListener(listener);
    cleanups.push(() => event.removeListener(listener));
  };
  const listenDom = (target, event, listener) => {
    target.addEventListener(event, listener);
    cleanups.push(() => target.removeEventListener(event, listener));
  };
  const close = (disconnect = true, retry = false) => {
    if (closed && retry) return;
    if (closed && !retry) reconnectAllowed = false;
    if (!closed) reconnectAllowed = retry;
    closed = true;
    epoch++;
    const removals = retry
      ? portCleanups.splice(0)
      : [...portCleanups.splice(0), ...cleanups.splice(0)];
    for (const remove of removals) {
      try {
        remove();
      } catch (_) { /* 页面销毁时监听器可能已经移除。 */ }
    }
    if (disconnect && !retry) {
      try {
        port.disconnect();
      } catch (_) { /* 断连已经完成。 */ }
    }
  };
  const focused = () =>
    documentRef.visibilityState === "visible" && !documentRef.hidden &&
    documentRef.hasFocus();
  const changed = () => {
    epoch++;
  };
  listenDom(windowRef, "blur", () => close());
  listenDom(documentRef, "visibilitychange", () => {
    if (documentRef.visibilityState !== "visible" || documentRef.hidden) close();
    else changed();
  });
  listenDom(windowRef, "pagehide", () => close());
  listenDom(windowRef, "unload", () => close());
  listen(api.tabs?.onActivated, ({ tabId, windowId }) => {
    if (windowId !== initial.windowId) return;
    // 后台已断连时，不允许切走再返回后重建旧弹窗的授权。
    if (closed && reconnectAllowed && tabId !== initial.tabId) close();
    else changed();
  });
  listen(api.tabs?.onUpdated, (tabId, change) => {
    if (tabId !== initial.tabId && !targetChecks.has(tabId)) return;
    if (change?.status === "loading" || typeof change?.url === "string" || change?.discarded) {
      if (tabId === initial.tabId) close();
      else changed();
    }
  });
  listen(api.tabs?.onRemoved, (tabId) => {
    if (tabId === initial.tabId) close();
    else if (targetChecks.has(tabId)) changed();
  });
  listen(api.tabs?.onDetached, (tabId) => {
    if (tabId === initial.tabId) close();
    else if (targetChecks.has(tabId)) changed();
  });
  listen(api.tabs?.onReplaced, (_added, removed) => {
    if (removed === initial.tabId) close();
  });

  async function respond(message) {
    if (
      closed || !ready || !focused() || !message || typeof message !== "object" ||
      message.type !== "challenge" || typeof message.id !== "string" ||
      !challengeId.test(message.id) ||
      Object.keys(message).some((key) => !["type", "id", "source", "target"].includes(key)) ||
      !sameIdentity(message.source, initial) || seen.has(message.id)
    ) return;
    const target = message.target;
    if (target !== undefined && (!validIdentity(target) || target.windowId !== initial.windowId)) {
      return;
    }
    if (seen.size >= 128) return;
    seen.add(message.id);
    if (target) targetChecks.set(target.tabId, (targetChecks.get(target.tabId) || 0) + 1);
    const revision = epoch;
    try {
      const [active] = await api.tabs.query({ active: true, currentWindow: true });
      if (
        !active || active.windowId !== initial.windowId || active.incognito !== false ||
        active.id !== (target?.tabId ?? initial.tabId)
      ) return;
      if (target) {
        if (active.url !== api.runtime.getURL("pages/tab_full_text_search.html")) return;
        const currentTarget = await capturePopupSource(active, api);
        if (!sameIdentity(target, currentTarget.source)) return;
      }
      const original = await api.tabs.get(initial.tabId);
      if (!original || original.url !== sourceUrl) return;
      const currentSource = await capturePopupSource(original, api, { requireActive: !target });
      if (
        !sameIdentity(initial, currentSource.source) ||
        Object.hasOwn(source, "url") && currentSource.source?.url !== sourceUrl
      ) return;
      const [stillActive] = await api.tabs.query({ active: true, currentWindow: true });
      if (
        closed || epoch !== revision || !focused() || !stillActive ||
        stillActive.id !== active.id || stillActive.windowId !== initial.windowId ||
        stillActive.incognito !== false || stillActive.url !== active.url
      ) return;
      port.postMessage({ type: "proof", id: message.id });
    } catch (_) {
      /* 任一来源或焦点无法验证时不提供证明。 */
    } finally {
      if (target) {
        const remaining = targetChecks.get(target.tabId) - 1;
        if (remaining) targetChecks.set(target.tabId, remaining);
        else targetChecks.delete(target.tabId);
      }
    }
  }
  const onMessage = (message) => {
    if (message?.type === "ready" && Object.keys(message).length === 1) ready = true;
    else respond(message).catch(() => {});
  };
  const onDisconnect = () => close(false, true);
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(onDisconnect);
  portCleanups.push(() => port.onMessage.removeListener?.(onMessage));
  portCleanups.push(() => port.onDisconnect.removeListener?.(onDisconnect));
  return {
    close,
    get connected() {
      return !closed;
    },
    get reconnectAllowed() {
      return reconnectAllowed;
    },
  };
}
