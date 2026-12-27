// SPDX-License-Identifier: GPL-3.0-or-later
import { matchesSnapshot, snapshot } from "./model.js";

// 只汇总列表已隔离的标签。管理页算作来源窗的保底页，但不计入界面的页数。
export function windowSummaries({ tabs, context }) {
  const entries = new Map();
  if (context) entries.set(context.windowId, { count: 0, active: null });
  for (const tab of tabs) {
    if (!entries.has(tab.windowId)) entries.set(tab.windowId, { count: 0, active: null });
    const entry = entries.get(tab.windowId);
    entry.count++;
    if (tab.active) entry.active = tab;
  }
  return entries;
}

export function duplicateReview(state, generation, protection) {
  const matching = new Set(state.matching.map((tab) => tab.id));
  const windows = windowSummaries(state);
  const groups = [], kept = new Set(), locked = new Map();
  for (const group of state.duplicates) {
    const members = group.filter((tab) => matching.has(tab.id));
    if (!members.length) continue;
    const protectedTabs = [];
    let latest = null;
    for (const tab of members) {
      const windowCount = windows.get(tab.windowId).count + Number(tab.windowId === state.context.windowId);
      const reason = protection(tab, { action: "closeDuplicates", windowCount,
        browserKind: state.browserKind, originId: state.originId });
      if (reason) {
        locked.set(tab.id, reason);
        protectedTabs.push(tab.id);
      }
      // 输入已经按当前窗口、窗口编号、标签栏位置排序，时间并列或都缺失时取靠前的一页。
      if (!latest || Number.isFinite(tab.lastAccessed) &&
          (!Number.isFinite(latest.lastAccessed) || tab.lastAccessed > latest.lastAccessed)) latest = tab;
    }
    const suggested = protectedTabs.length ? protectedTabs : [latest.id];
    for (const id of suggested) kept.add(id);
    groups.push({ members: members.map((tab) => snapshot(tab, generation(tab.id))),
      outside: group.length - members.length, suggested });
  }
  return { groups, kept, locked };
}

export function chooseDuplicate(review, id, keep) {
  const group = review.groups.find((group) => group.members.some((item) => item.tabId === id));
  if (!group || review.locked.has(id)) return false;
  if (keep) review.kept.add(id);
  else {
    if (!group.members.some((item) => item.tabId !== id && review.kept.has(item.tabId))) return false;
    review.kept.delete(id);
  }
  return true;
}

// 筛选外的成员既不能当作待关副本，也不能充当最后的保留项。只向后台发送有待关项的组。
export function duplicateRequest(review) {
  const items = [], keep = [];
  for (const group of review.groups) {
    const remaining = group.members.filter((item) => review.kept.has(item.tabId));
    if (!remaining.length || group.members.some((item) =>
      review.locked.has(item.tabId) && !review.kept.has(item.tabId))) return null;
    if (remaining.length === group.members.length) continue;
    keep.push(...remaining);
    items.push(...group.members.filter((item) => !review.kept.has(item.tabId)));
  }
  return { items, keep };
}

function groupCounts(tabs) {
  const groups = new Map();
  for (const tab of tabs) {
    if (!Number.isInteger(tab.groupId) || tab.groupId < 0) continue;
    const key = tab.windowId + "/" + tab.groupId;
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  return groups;
}

// 疑似视图的批选项仅供比较，连同筛选外项一起留在原选择中。未逐项放行之前，
// 只在本地展示保护原因，不把这些页交给后台生成待关清单。放行后仍由后台重新判定。
export function bulkCloseRows(items, state, protection) {
  const rows = new Map();
  if (state.view !== "similar") return rows;
  const windows = windowSummaries(state), groups = groupCounts(state.tabs);
  for (const { tabId, invalid } of items) {
    if (invalid || state.individuallySelected.has(state.selected.get(tabId))) continue;
    const tab = state.tabsById.get(tabId);
    if (!tab) continue;
    const reason = protection(tab, {
      action: "close", originId: state.originId, ownTabId: state.context.tabId,
      windowCount: windows.get(tab.windowId).count + Number(tab.windowId === state.context.windowId),
      groupCount: groups.get(tab.windowId + "/" + tab.groupId),
    });
    rows.set(tabId, reason ? {
      tabId, status: "protected", reason,
      canInclude: ["recent", "active", "playing", "group"].includes(reason),
    } : { tabId, status: "kept" });
  }
  return rows;
}

// 预览只在最初的页面、选择范围、保护状态及目标窗仍一致时可用。变更后不按网址找替身。
export function previewStamp(task, state, generation) {
  if (!state.context || task.owner !== state.context) return null;
  const exact = task.action === "closeDuplicates";
  if (exact && state.view !== "duplicates") return null;
  if (task.action === "close" && task.view !== state.view) return null;
  const matched = new Set(state.matching.map((tab) => tab.id));
  // 未选页也会影响窗口、原生组是否只剩最后一页。确认前必须重新核对这些计数。
  const moving = task.action === "move";
  const windows = moving || exact || task.action === "close" ? windowSummaries(state) : null;
  if (moving && task.targetWindowId !== "new" && !windows.has(task.targetWindowId)) return null;
  const groups = task.action === "close" ? groupCounts(state.tabs) : null;
  const rows = [];
  for (const item of task.items) {
    if (item.invalid) { rows.push([item.tabId, "invalid"]); continue; }
    const tab = state.tabsById.get(item.tabId);
    if (!matchesSnapshot(item, tab, generation(item.tabId)) || item.title !== (tab.title || "")) return null;
    if ((exact || !task.all) && !matched.has(item.tabId)) return null;
    if (!exact && state.selected.get(item.tabId)?.generation !== item.generation) return null;
    rows.push([tab.id, tab.active, tab.audible, tab.pinned, tab.groupId, tab.splitViewId, tab.discarded,
      tab.autoDiscardable, tab.mutedInfo?.muted, tab.id === state.originId, tab.index,
      tab.sharingState?.camera, tab.sharingState?.microphone, tab.sharingState?.screen,
      windows?.get(tab.windowId)?.count, groups?.get(tab.windowId + "/" + tab.groupId)]);
  }
  const selected = exact ? state.matching.map((tab) => tab.id) :
    [...state.selected.values()].map((item) => [item.tabId, item.generation, item.invalid,
      task.all || matched.has(item.tabId), task.action === "close" && state.individuallySelected.has(item)]);
  const destinations = moving ? [...windows].map(([id, { count, active }]) =>
    [id, count, active?.id, active?.title, active?.url]) : [];
  return JSON.stringify([rows, selected, destinations]);
}

// 在结果中保留手动排除项与强制保留项的原序号。不得把未执行或未确认计入成功。
export function displayRows(task, rows, phase = task.phase) {
  if (task.action === "undo") return rows;
  const results = new Map(rows.map((row) => [row.tabId, row]));
  return task.items.map(({ tabId }) => {
    const result = results.get(tabId);
    // 暂停时后台保留 ready 供用户跳过后继续，界面只展示尚未执行的事实，不改写后台回执。
    if (result?.status === "ready" && phase === "paused") return { ...result, status: "unexecuted" };
    if (result) return result;
    if (task.omit.has(tabId) && task.bulk?.has(tabId)) return task.bulk.get(tabId);
    const reason = task.review?.locked.get(tabId);
    if (reason) return { tabId, status: "protected", reason };
    if (task.review?.kept.has(tabId) || task.omit.has(tabId)) return { tabId, status: "kept" };
    return { tabId, status: "unexecuted" };
  });
}

export function countRows(rows) {
  const counts = { total: rows.length };
  for (const { status } of rows) counts[status] = (counts[status] || 0) + 1;
  return counts;
}

// 只有原普通窗口内、已结束且确实关过页的任务可提供浏览器恢复入口。
export function canRestoreRecent(task, state) {
  const { context, windows } = state;
  if (task.phase !== "done" || task.owner !== context || context?.incognito !== false ||
      !["close", "closeDuplicates"].includes(task.action)) return false;
  const win = windows.get(context.windowId);
  return win?.id === context.windowId && win.type === "normal" && win.incognito === false &&
    task.progress.rows.some((row) => row.status === "success");
}
