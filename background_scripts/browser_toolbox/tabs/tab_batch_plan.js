// SPDX-License-Identifier: GPL-3.0-or-later
import {
  batchProtection, batchReasonKey, batchSnapshot, closing, muting, validBatchId,
} from "../../../lib/browser_toolbox/tabs/tab_batch.js";
import { inspectDisplayLink } from "../../../lib/browser_toolbox/links/smart_links.js";

export function normalWindow(win, id, incognito) {
  return validBatchId(id) && win?.id === id && win.type === "normal" && win.incognito === incognito;
}

function visible(tab, incognito, kind) {
  return validBatchId(tab?.id) && tab.incognito === incognito && tab.hidden !== true &&
    (kind === "chromium" || tab.hidden === false);
}

export function matchesTab(item, tab, kind, { id = item.tabId, windowId = item.windowId } = {}) {
  if (item.invalid || !visible(tab, item.incognito, kind) || tab.id !== id ||
      tab.windowId !== windowId || tab.url !== item.url || tab.pendingUrl ||
      tab.status === "loading" || (tab.cookieStoreId || null) !== item.cookieStoreId) return false;
  try {
    return ["http:", "https:"].includes(new URL(tab.url).protocol);
  } catch {
    return false;
  }
}

// 只在预览时取全量元数据。执行中只复核来源、目的地和本组保留项所在的窗口。
export async function inventory(session, ids = null) {
  const { api, source: { incognito }, kind, pending } = session;
  const [windows, tabs] = ids === null
    ? await Promise.all([api.windows.getAll({ windowTypes: ["normal"] }), api.tabs.query({ windowType: "normal" })])
    : await Promise.all([
      Promise.all(ids.map((id) => api.windows.get(id).catch(() => null))),
      Promise.all(ids.map((windowId) => api.tabs.query({ windowId }).catch(() => []))).then((lists) => lists.flat()),
    ]);
  const normal = new Set();
  for (const win of windows) {
    if (normalWindow(win, win?.id, incognito)) normal.add(win.id);
  }
  const byId = new Map(), counts = new Map(), groups = new Map();
  for (const tab of tabs) {
    if (!normal.has(tab?.windowId) || !visible(tab, incognito, kind)) continue;
    // 分窗查询并非原子操作。两份清单出现同一编号时，两边都不能拿它保底。
    byId.set(tab.id, byId.has(tab.id) ? null : tab);
  }
  for (const tab of byId.values()) {
    if (!tab) continue;
    // 即使已经停止、跳过或换了管理页，未决页也不能为同窗、同组的其他页保底。
    if (pending.has(tab.id)) {
      pending.seen(tab.id);
      continue;
    }
    counts.set(tab.windowId, (counts.get(tab.windowId) || 0) + 1);
    if (validBatchId(tab.groupId)) {
      const key = groupKey(tab);
      groups.set(key, (groups.get(key) || 0) + 1);
    }
  }
  return { normal, byId, counts, groups };
}

const groupKey = (tab) => `${tab.windowId}/${tab.groupId}`;
const duplicateKey = (item) => JSON.stringify([item.incognito, item.cookieStoreId, item.url]);

export function muteStamp(tab) {
  const info = tab.mutedInfo;
  return JSON.stringify([info?.muted, info?.reason, info?.extensionId]);
}

function safeDuplicate(item, tab, kind) {
  return matchesTab(item, tab, kind) && (kind === "chromium" || Boolean(tab.cookieStoreId)) &&
    inspectDisplayLink(tab).status === "kept";
}

function makeRow(item) {
  return { item, status: "ready", reason: "", canInclude: false, included: false };
}

export function mark(row, status, reason = "") {
  row.status = status;
  row.reason = reason;
}

export function createPlan(request, token) {
  const keep = new Map();
  for (const original of request.keep || []) {
    const item = batchSnapshot(original);
    const key = duplicateKey(item);
    if (!keep.has(key)) keep.set(key, []);
    keep.get(key).push(item);
  }
  const rows = request.items.map((original) => {
    const item = request.action === "undo" ? original : batchSnapshot(original);
    const row = makeRow(item);
    row.keep = keep.get(duplicateKey(item)) || [];
    return row;
  });
  return {
    action: request.action, token, rows, incognito: request.incognito,
    originId: request.originId ?? null, targetWindowId: request.targetWindowId ?? null,
    include: new Set(request.includeIds), stopped: false, paused: null, phase: "preview",
    watched: new Map([...rows.map((row) => row.item), ...[...keep.values()].flat()].map((item) => [item.tabId, item])),
  };
}

function available(api, action, target) {
  if (closing(action)) return Boolean(api.tabs.remove && api.tabs.onRemoved?.addListener);
  if (action === "discard") return Boolean(api.tabs.discard);
  if (action === "move") return Boolean(api.tabs.move && (target !== "new" || api.windows.create));
  return Boolean(api.tabs.update);
}

export function desiredState(action, item) {
  if (action === "undo") return item.restoreMuted;
  return action === "mute" || action === "pin";
}

export function satisfied(plan, item, tab) {
  if (muting(plan.action)) return tab.mutedInfo?.muted === desiredState(plan.action, item);
  if (plan.action === "pin" || plan.action === "unpin") return tab.pinned === desiredState(plan.action, item);
  if (plan.action === "move") return tab.windowId === plan.targetWindowId;
  return plan.action === "discard" && tab.discarded === true;
}

// 纳入权限只覆盖该页预览时实际出现的保护条件，不能借一次勾选越过后来的新风险。
function closeRisks(plan, tab) {
  return JSON.stringify([tab.id === plan.originId, tab.active, tab.audible, tab.groupId]);
}

export function reviewRow(plan, row, catalog, tab, session) {
  const { action, targetWindowId, originId } = plan;
  const { kind, api, source, pending } = session, { item } = row;
  const listed = catalog.byId.get(item.tabId);
  if (item.tabId === source.id || item.incognito !== source.incognito ||
      !catalog.normal.has(item.windowId) || !matchesTab(item, tab, kind) ||
      !matchesTab(item, listed, kind)) {
    return mark(row, "invalid", "changed");
  }
  if (action === "undo" && (item.muteChanged || muteStamp(tab) !== item.muteStamp)) {
    return mark(row, "invalid", "changed");
  }
  if (pending.has(item.tabId)) return mark(row, "protected", "inFlight");
  if (satisfied(plan, item, tab)) return mark(row, "satisfied");
  if (row.status === "satisfied") return mark(row, "invalid", "changed");
  if (!available(api, action, targetWindowId)) return mark(row, "protected", "unavailable");

  if (action === "closeDuplicates") {
    if (!safeDuplicate(item, tab, kind)) return mark(row, "protected", "duplicate");
    if (!row.keep.length || row.keep.some((kept) =>
      !safeDuplicate(kept, catalog.byId.get(kept.tabId), kind)
    )) return mark(row, "invalid", "keep");
    if (row.keep.some((kept) => pending.has(kept.tabId))) return mark(row, "invalid", "inFlight");
  }
  const group = groupKey(tab);
  const policy = {
    action, originId, browserKind: kind, windowCount: catalog.counts.get(tab.windowId),
    groupCount: catalog.groups.get(group), ownTabId: source.id,
  };
  const reason = batchProtection(tab, policy);
  // 单页和窗口查询可在不同时间取样，事件也可能迟到。两份读数都必须允许本次操作。
  if (listed !== tab && (batchProtection(listed, policy) !== reason ||
      closing(action) && closeRisks(plan, listed) !== closeRisks(plan, tab))) {
    return mark(row, "invalid", "changed");
  }
  const canInclude = action === "close" && ["recent", "active", "playing", "group"].includes(reason);
  if (plan.phase === "preview") {
    row.canInclude = canInclude;
    row.included = canInclude && plan.include.has(item.tabId);
    row.risks = closeRisks(plan, tab);
  }
  if (reason && !(canInclude && row.included && row.risks === closeRisks(plan, tab))) {
    return mark(row, "protected", reason);
  }
  mark(row, "ready", reason);
  // 预览依勾选顺序扣减，确保多选一整个窗口或组时仍留有最后一页。
  if (plan.phase === "preview" && (closing(action) || action === "move")) {
    catalog.counts.set(tab.windowId, catalog.counts.get(tab.windowId) - 1);
    if (validBatchId(tab.groupId)) catalog.groups.set(group, catalog.groups.get(group) - 1);
  }
}

export function publicState(plan, undo) {
  const counts = {
    total: plan.rows.length, ready: 0, satisfied: 0, protected: 0, invalid: 0,
    success: 0, failed: 0, unconfirmed: 0, unexecuted: 0,
  };
  const rows = plan.rows.map(({ item, status, reason, canInclude, included }) => {
    counts[status]++;
    return { tabId: item.tabId, status, reason, reasonKey: batchReasonKey(reason), canInclude, included };
  });
  return {
    ok: true, action: plan.action, phase: plan.phase, token: plan.token, rows, counts,
    pausedTabId: plan.paused?.item.tabId ?? null, stopped: plan.stopped,
    canUndo: Boolean(undo), undoToken: undo?.token ?? null, targetWindowId: plan.targetWindowId,
  };
}
