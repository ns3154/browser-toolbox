// SPDX-License-Identifier: GPL-3.0-or-later

// 未能确认窗口、隐私或隐藏状态时，不把条目送入任何展示和计数。
export function visibleTab(tab, context, windows, browserKind) {
  if (!context || typeof context.incognito !== "boolean" || !Number.isInteger(context.tabId) ||
      !Number.isInteger(context.windowId) || !Number.isInteger(tab?.id) ||
      !Number.isInteger(tab.windowId) || tab.id === context.tabId ||
      typeof tab.incognito !== "boolean" || tab.incognito !== context.incognito) return false;
  const window = windows.get(tab.windowId);
  if (!window || window.type !== "normal" || typeof window.incognito !== "boolean" ||
      window.incognito !== context.incognito) return false;
  if (tab.hidden === true || (browserKind !== "chromium" && tab.hidden !== false)) return false;
  return true;
}

export function selectableTab(tab) {
  if (!tab || tab.pendingUrl || tab.status === "loading" || !tab.url) return false;
  try { return ["http:", "https:"].includes(new URL(tab.url).protocol); } catch (_) { return false; }
}

export function snapshot(tab, generation) {
  return {
    tabId: tab.id, windowId: tab.windowId, incognito: tab.incognito,
    url: tab.url || "", title: tab.title || "", generation,
    cookieStoreId: typeof tab.cookieStoreId === "string" && tab.cookieStoreId ? tab.cookieStoreId : null,
    invalid: false,
  };
}

export function matchesSnapshot(item, tab, generation) {
  return Boolean(item && !item.invalid && tab && selectableTab(tab) &&
    item.tabId === tab.id && item.windowId === tab.windowId &&
    item.incognito === tab.incognito && item.url === tab.url && item.generation === generation &&
    (item.cookieStoreId ?? null) === (typeof tab.cookieStoreId === "string" && tab.cookieStoreId || null));
}

// 失效快照仍保留序号，但不保留可能已不允许展示的旧标题与地址。
export function invalidateSnapshot(item, reason = "invalid") {
  const allowed = ["closed", "navigated", "invalid"];
  const previous = allowed.includes(item.invalidReason) ? item.invalidReason : "invalid";
  const next = allowed.includes(reason) ? reason : "invalid";
  return { tabId: item.tabId, generation: item.generation, invalid: true,
    invalidReason: next === "invalid" ? previous : next };
}

export function duplicateGroups(tabs, browserKind, safeFor, canSelect = selectableTab) {
  const groups = new Map();
  for (const tab of tabs) {
    const safe = safeFor(tab);
    if (!canSelect(tab) || safe.status !== "kept") continue;
    const container = typeof tab.cookieStoreId === "string" && tab.cookieStoreId
      ? tab.cookieStoreId : browserKind === "chromium" ? "__chromium_default__" : null;
    if (!container) continue;
    const key = JSON.stringify([tab.incognito, container, tab.url]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tab);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

// Set 的插入顺序就是用户勾选或按展示顺序批量加入的顺序。
export function updateSelection(selected, orderedTabs, checked, generationFor) {
  for (const tab of orderedTabs) {
    if (!selectableTab(tab)) continue;
    if (checked) {
      if (!selected.has(tab.id)) selected.set(tab.id, snapshot(tab, generationFor(tab.id)));
    } else selected.delete(tab.id);
  }
}

export function selectedScope(selected, matchingIds, all = false) {
  return [...selected.values()].filter((item) => all || matchingIds.has(item.tabId));
}

// 排序后的组按首次出现顺序展示；折叠不会改变批量选择的顺序。
export function groupInDisplayOrder(tabs, groupFor) {
  const groups = new Map();
  for (const tab of tabs) {
    const key = groupFor(tab);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tab);
  }
  return groups;
}
