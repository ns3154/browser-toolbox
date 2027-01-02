// SPDX-License-Identifier: GPL-3.0-or-later
// 页面用同一套保护规则给出建议，真正的资格和执行清单仍由后台核定。
export const TAB_BATCH_PORT = "BrowserToolbox.tabBatch.v1";
export const TAB_BATCH_LIMIT = 100;
export const TAB_BATCH_ACTIONS = Object.freeze([
  "mute", "unmute", "pin", "unpin", "move", "discard", "close", "closeDuplicates",
]);

const reasonKeys = Object.freeze({
  busy: "tabBatchReasonBusy",
  invalid: "tabBatchReasonInvalid",
  limit: "tabBatchReasonLimit",
  changed: "tabBatchReasonChanged",
  unavailable: "tabBatchReasonUnavailable",
  disconnected: "tabBatchReasonDisconnected",
  expired: "tabBatchReasonExpired",
  undo: "tabBatchReasonUndo",
  pinned: "tabBatchReasonPinned",
  active: "tabBatchReasonActive",
  playing: "tabBatchReasonPlaying",
  recent: "tabBatchReasonRecent",
  group: "tabBatchReasonGroup",
  groupUnknown: "tabBatchReasonGroupUnknown",
  groupLast: "tabBatchReasonGroupLast",
  split: "tabBatchReasonSplit",
  splitUnknown: "tabBatchReasonSplitUnknown",
  unknown: "tabBatchReasonUnknown",
  protected: "tabBatchReasonProtected",
  last: "tabBatchReasonLast",
  target: "tabBatchReasonTarget",
  keep: "tabBatchReasonKeep",
  duplicate: "tabBatchReasonDuplicate",
  refused: "tabBatchReasonRefused",
  pending: "tabBatchReasonPending",
  inFlight: "tabBatchReasonInFlight",
  unconfirmed: "tabBatchReasonUnconfirmed",
  stopped: "tabBatchReasonStopped",
});

export function batchReasonKey(reason) {
  if (!reason) return "";
  return Object.hasOwn(reasonKeys, reason) ? reasonKeys[reason] : reasonKeys.unavailable;
}

export function batchError(code) {
  return { ok: false, code, reasonKey: batchReasonKey(code) };
}

export const validBatchId = (id) => Number.isSafeInteger(id) && id >= 0;
export const closing = (action) => action === "close" || action === "closeDuplicates";
export const muting = (action) => action === "mute" || action === "unmute" || action === "undo";

export function batchProtection(tab, {
  action, originId, windowCount, groupCount, browserKind, ownTabId,
} = {}) {
  if (!tab || tab.id === ownTabId || tab.hidden === true || tab.pendingUrl ||
      tab.status === "loading") return "changed";
  if (muting(action)) return typeof tab.mutedInfo?.muted === "boolean" ? "" : "unknown";
  if (typeof tab.pinned !== "boolean") return "unknown";
  if (tab.pinned && action !== "unpin" && action !== "pin") return "pinned";
  // 有的浏览器支持分屏却不报告成员关系。缺字段时无法排除连带操作。
  if (validBatchId(tab.splitViewId)) return "split";
  if (tab.splitViewId !== -1) return "splitUnknown";
  const grouped = validBatchId(tab.groupId);
  if (action !== "discard" && !grouped && tab.groupId !== -1) return "groupUnknown";
  if (grouped && action !== "discard" && !closing(action)) return "group";
  if (action === "pin" || action === "unpin") return "";
  if (action === "move" || closing(action)) {
    if (!Number.isInteger(windowCount) || windowCount < 2) return "last";
  }
  if (action === "move") return "";
  if (action === "closeDuplicates" && browserKind !== "chromium" && !tab.cookieStoreId) {
    return "duplicate";
  }
  if (action === "discard" && tab.autoDiscardable === false) return "protected";
  if (tab.sharingState?.camera || tab.sharingState?.microphone || tab.sharingState?.screen) {
    return "protected";
  }
  if (typeof tab.active !== "boolean" || typeof tab.audible !== "boolean") return "unknown";
  if (grouped && action === "close" && !(groupCount > 1)) return "groupLast";
  if (tab.id === originId) return "recent";
  if (tab.active) return "active";
  if (tab.audible) return "playing";
  if (grouped && closing(action)) return "group";
  return "";
}

// 快照只带核对所必需的字段，不传页面标题、可见文本或其它 Tab 属性。
export function batchSnapshot(item) {
  const { tabId, generation, windowId, incognito, url, cookieStoreId, invalid } = item;
  return invalid === true ? { tabId, invalid: true } :
    { tabId, generation, windowId, incognito, url, cookieStoreId: cookieStoreId ?? null };
}

export function batchRequestError({ action, items, keep = [], includeIds = [], originId, targetWindowId }) {
  if (!TAB_BATCH_ACTIONS.includes(action) || !Array.isArray(items) || !items.length ||
      !Array.isArray(keep) || !Array.isArray(includeIds) ||
      originId != null && !validBatchId(originId)) return "invalid";
  if (items.length > TAB_BATCH_LIMIT || keep.length > 1000 || includeIds.length > TAB_BATCH_LIMIT) {
    return "limit";
  }
  if (action === "move" && targetWindowId !== "new" && !validBatchId(targetWindowId)) return "target";
  if (action !== "move" && targetWindowId != null || action !== "close" && includeIds.length ||
      (action === "closeDuplicates") !== Boolean(keep.length)) return "invalid";
  const ids = new Set();
  let length = 0;
  for (const item of [...items, ...keep]) {
    if (!validBatchId(item?.tabId) || ids.has(item.tabId)) return "invalid";
    ids.add(item.tabId);
    if (item.invalid === true) continue;
    if (!validBatchId(item.generation) || !validBatchId(item.windowId) ||
        typeof item.incognito !== "boolean" || typeof item.url !== "string" ||
        item.cookieStoreId != null && (typeof item.cookieStoreId !== "string" ||
          !item.cookieStoreId || item.cookieStoreId.length > 256)) return "invalid";
    length += item.url.length;
    if (length > 2 * 1024 * 1024 || item.url.length > 65536) return "limit";
  }
  if (keep.some((item) => item.invalid)) return "keep";
  if (new Set(includeIds).size !== includeIds.length || includeIds.some((id) => !ids.has(id))) {
    return "invalid";
  }
  return "";
}
