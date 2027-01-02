// SPDX-License-Identifier: GPL-3.0-or-later
import "../../lib/i18n.js";
import "../../lib/browser_toolbox/shared/theme.js";
import { createLinkCopy } from "./link_copy.js";

const status = document.getElementById("status");
const review = document.getElementById("review");
const i18n = globalThis.BrowserToolboxI18n;
const listeners = [];
let copy = null, items = null, sourceTabId = null, expiresTimer = null;
let preferences = null, incognito = null, sourceWindowId = null, closed = false;

function listen(event, handler) {
  if (!event?.addListener) return;
  event.addListener(handler);
  listeners.push(() => event.removeListener(handler));
}

function stop(key) {
  if (closed) return;
  closed = true;
  clearTimeout(expiresTimer);
  for (const remove of listeners.splice(0)) remove();
  copy?.destroy();
  copy = null;
  items = null;
  review.hidden = true;
  status.textContent = i18n.message(key);
}

function invalidate() {
  copy?.invalidate();
}

async function revalidate() {
  try {
    const response = await chrome.runtime.sendMessage({
      handler: "browserToolbox.linkShare",
      action: "revalidate",
    });
    return response?.ok ? response.items : [{ title: "", url: "", invalid: true }];
  } catch (_) {
    return [{ title: "", url: "", invalid: true }];
  }
}

async function showReview() {
  if (!copy || !items || closed) return;
  await copy.run({ items, ...preferences, preview: true, revalidate });
}

async function start() {
  await Promise.all([
    i18n.applyStoredLocale(document),
    globalThis.BrowserToolboxTheme.applyStoredTheme(document),
  ]);
  globalThis.BrowserToolboxTheme.watchTheme(document);
  let result;
  try {
    result = await chrome.runtime.sendMessage({
      handler: "browserToolbox.linkShare",
      action: "claim",
    });
  } catch (_) { /* 后台不可用时不复用其他来源。 */ }
  if (
    !result?.ok || !Array.isArray(result.items) || result.items.length !== 1 ||
    !Number.isInteger(result.sourceTabId) || typeof result.incognito !== "boolean" ||
    !Number.isFinite(result.expires) || result.expires <= Date.now()
  ) {
    stop("linkShareUnavailable");
    return;
  }
  sourceTabId = result.sourceTabId;
  sourceWindowId = (await chrome.tabs.getCurrent())?.windowId;
  if (!Number.isInteger(sourceWindowId)) {
    stop("linkShareUnavailable");
    return;
  }
  items = result.items;
  preferences = result.preferences;
  incognito = result.incognito;
  copy = createLinkCopy({
    scope: "single",
    incognito,
    onStatus: (message) => {
      status.textContent = message;
    },
    onPreferences: (next) => {
      preferences = next;
    },
  });
  review.hidden = false;
  review.addEventListener("click", showReview);
  listen(chrome.tabs.onUpdated, (id, change) => {
    if (id !== sourceTabId) return;
    if (
      change.status === "loading" || change.url != null || change.pendingUrl != null ||
      change.hidden === true || change.incognito != null || change.windowId != null
    ) stop("linkShareUnavailable");
    else if (change.title != null) invalidate();
  });
  listen(chrome.tabs.onRemoved, (id) => {
    if (id === sourceTabId) stop("linkShareUnavailable");
  });
  listen(chrome.tabs.onDetached, (id) => {
    if (id === sourceTabId) stop("linkShareUnavailable");
  });
  listen(chrome.tabs.onReplaced, (_added, removed) => {
    if (removed === sourceTabId) stop("linkShareUnavailable");
  });
  listen(chrome.windows.onFocusChanged, (id) => {
    if (id !== sourceWindowId) stop("linkShareUnavailable");
  });
  for (
    const event of [
      chrome.webNavigation?.onBeforeNavigate,
      chrome.webNavigation?.onCommitted,
      chrome.webNavigation?.onHistoryStateUpdated,
      chrome.webNavigation?.onReferenceFragmentUpdated,
    ]
  ) {
    listen(event, (details) => {
      if (details.tabId === sourceTabId && details.frameId === 0) stop("linkShareUnavailable");
    });
  }
  expiresTimer = setTimeout(
    () => stop("linkShareExpired"),
    Math.max(0, result.expires - Date.now()),
  );
  await showReview();
}

window.addEventListener("pagehide", () => stop("linkShareUnavailable"), { once: true });
start().catch(() => stop("linkShareUnavailable"));
