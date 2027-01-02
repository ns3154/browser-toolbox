// SPDX-License-Identifier: GPL-3.0-or-later
import { buildLinkOutput } from "../../lib/browser_toolbox/links/smart_links.js";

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

function isWebAddress(url) {
  if (!url) return false;
  try { return ["http:", "https:"].includes(new URL(url).protocol); } catch (_) { return false; }
}

export function selectableTab(tab) {
  return Boolean(tab && !tab.pendingUrl && tab.status !== "loading" && isWebAddress(tab.url));
}

// 查询可能先于导航通知。即使状态仍为完成，只要有待加载地址，就只留下位置和加载状态。
export function loadingPlaceholder(tab) {
  if (tab.status !== "loading" && !tab.pendingUrl) return null;
  const { id, windowId, index, incognito, hidden, active } = tab;
  return { id, windowId, index, incognito, hidden, active, status: "loading" };
}

// 顶层导航只有目标信息，不能把它并入标签快照。两路通知都只能复用没有文档内容的禁选占位行。
export function canKeepLoadingRow(known, { tab, navigation } = {}) {
  if (known?.status !== "loading" || known.url || known.pendingUrl || known.title || known.hidden) return false;
  if (navigation) {
    return navigation.tabId === known.id && navigation.frameId === 0 && !isWebAddress(navigation.url);
  }
  return Boolean(tab && tab.id === known.id && tab.windowId === known.windowId && tab.incognito === known.incognito &&
    tab.hidden !== true && !selectableTab(tab));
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

function containerFor(tab, browserKind) {
  if (typeof tab.cookieStoreId === "string" && tab.cookieStoreId) return tab.cookieStoreId;
  return browserKind === "chromium" ? "__chromium_default__" : null;
}

export function duplicateGroups(tabs, browserKind, safeFor, canSelect = selectableTab) {
  const groups = new Map();
  for (const tab of tabs) {
    const safe = safeFor(tab);
    if (!canSelect(tab) || safe.status !== "kept") continue;
    const container = containerFor(tab, browserKind);
    if (!container) continue;
    const key = JSON.stringify([tab.incognito, container, tab.url]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tab);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

// 只在用户切换到疑似同页时运行。沿用分享处理器的精确键表，不重写业务参数或编码。
// 仅识别带编号的常见章节锚点。未知片段、路由和需复核的地址都不参与比较。
export function similarGroups(tabs, exactIds, browserKind, safeFor, canSelect = selectableTab) {
  const candidates = tabs.filter((tab) => !exactIds.has(tab.id) && canSelect(tab) &&
    containerFor(tab, browserKind) && safeFor(tab).status === "kept");
  const { rows } = buildLinkOutput(candidates, {
    format: "url", stripTracking: true, includeReviewDetails: true,
  });
  const groups = new Map(), byId = new Map();
  for (const row of rows) {
    if (row.status !== "kept" && row.status !== "cleaned") continue;
    const tab = candidates[row.index], at = row.url.indexOf("#");
    const hash = at < 0 ? "" : row.url.slice(at);
    if (hash && !/^#(?:chapter|section|part|heading|ch|sec)[-_]?\d{1,6}(?:[.-]\d{1,6}){0,4}$/i.test(hash)) continue;
    const address = at < 0 ? row.url : row.url.slice(0, at);
    const key = JSON.stringify([tab.incognito, containerFor(tab, browserKind), address]);
    if (!groups.has(key)) groups.set(key, { id: tab.id, address, members: [] });
    // 差异标签只显示经过核验的参数名和章节编号，绝不高亮原始参数值。
    groups.get(key).members.push({ tab, differences: [...row.removedKeys, hash].filter(Boolean) });
  }
  for (const group of groups.values()) {
    if (group.members.length < 2) continue;
    for (const member of group.members) byId.set(member.tab.id, { group, differences: member.differences });
  }
  return byId;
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
