import "../../lib/browser_toolbox/shared/value_utils.js";
import "../../lib/browser_toolbox/tools/tool_contract.js";
import "../../lib/browser_toolbox/tools/tool_registry.js";
import "../../lib/browser_toolbox/tools/tool_registry_validator.js";
import "../../lib/browser_toolbox/settings/settings_schema.js";
import "../../lib/browser_toolbox/shared/regex_safety.js";
import "../../lib/browser_toolbox/runtime/module_registry.js";
import "../../lib/browser_toolbox/settings/settings_validator.js";
import "../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../lib/browser_toolbox/settings/settings_policy.js";
import "../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../lib/browser_toolbox/settings/settings_storage.js";
import "../../lib/browser_toolbox/settings/vimium_settings_adapter.js";
import "../../lib/browser_toolbox/settings/settings_repository.js";
import { buildLinkOutput, inspectDisplayLink } from "../../lib/browser_toolbox/links/smart_links.js";
import { loadLinkPreferences, saveLinkPreferences } from "../../lib/browser_toolbox/links/link_preferences.js";
import { createLinkCopy } from "../popup/link_copy.js";
import { canKeepLoadingRow, duplicateGroups, groupInDisplayOrder, invalidateSnapshot, loadingPlaceholder, matchesSnapshot, selectableTab, selectedScope, similarGroups, snapshot, updateSelection, visibleTab } from "./model.js";
import { mountWorkspace } from "./workspace.js";

// 旧搜索入口继续使用相同的模糊算法；界面只对已隔离和安全处理的字段调用它。
function fuzzyScoreNormalized(source, needle) {
  let index = 0;
  for (const char of needle) {
    index = source.indexOf(char, index);
    if (index < 0) return Number.NEGATIVE_INFINITY;
    index++;
  }
  return needle.length * 10 - index;
}
function fuzzyScore(text, query) {
  return fuzzyScoreNormalized(String(text).toLowerCase(), String(query).toLowerCase());
}
function searchFields(tab, parsedUrl) {
  const candidates = [], addressCandidates = [];
  let url = parsedUrl;
  if (url === undefined) {
    try { url = tab.url ? new URL(tab.url) : null; } catch (_) { url = null; }
  }
  const extension = url?.protocol.endsWith("-extension:");
  if (!extension || tab.title !== tab.url) candidates.push(tab.title || "");
  if (url) {
    if (!extension) {
      candidates.push(url.hostname);
      const path = url.pathname + url.search + url.hash;
      addressCandidates.push(url.href, url.host + path, path);
    }
    candidates.push(url.pathname, url.search, url.hash);
  } else if (tab.url) candidates.push(tab.url);
  return { candidates: candidates.map((text) => String(text).toLowerCase()),
    addressCandidates: addressCandidates.map((text) => String(text).toLowerCase()) };
}
function scoreFields(fields, needle, includeAddress) {
  let best = Number.NEGATIVE_INFINITY;
  for (const text of fields.candidates) best = Math.max(best, fuzzyScoreNormalized(text, needle));
  if (includeAddress) for (const text of fields.addressCandidates) best = Math.max(best, fuzzyScoreNormalized(text, needle));
  return best;
}
function score(tab, query, parsedUrl) {
  if (!query) return 0;
  return scoreFields(searchFields(tab, parsedUrl), String(query).toLowerCase(), /[/:?#]/.test(query));
}
function filterTabs(tabs, query) {
  const normalized = String(query || "").trim();
  return tabs.map((tab, order) => ({ tab, order, score: score(tab, normalized) }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => b.score - a.score || (a.tab.index ?? a.order) - (b.tab.index ?? b.order) || a.order - b.order)
    .map(({ tab }) => tab);
}
function selectedTabSnapshot(tab) {
  return { tabId: tab.id, windowId: tab.windowId, url: tab.url || "", title: tab.title || "", incognito: tab.incognito };
}
function eligibleTab(tab, incognito) {
  return typeof incognito === "boolean" && typeof tab?.incognito === "boolean" &&
    tab.incognito === incognito && selectableTab(tab);
}
async function selectedDocumentSnapshot(tab, incognito, api = chrome) {
  const [current, frame] = await Promise.all([
    api.tabs.get(tab.id), api.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }),
  ]);
  if (!current || !eligibleTab(current, incognito) || typeof tab.incognito !== "boolean" ||
      current.id !== tab.id || current.windowId !== tab.windowId || current.url !== tab.url ||
      !frame || typeof frame.documentId !== "string" || !frame.documentId || frame.url !== current.url ||
      frame.documentLifecycle && frame.documentLifecycle !== "active") return null;
  return { ...selectedTabSnapshot(tab), documentId: frame.documentId };
}
function cleanListUrl(raw) {
  const result = buildLinkOutput([{ url: raw, title: "" }], { format: "url", stripTracking: false, merge: false });
  if (result.excluded || result.review || !result.count) throw new Error("UNSAFE_LINK");
  return { url: result.rows[0].url, changed: result.cleaned > 0 };
}
function formatTabLinks(items) {
  const result = buildLinkOutput(items, { format: "title", stripTracking: false, merge: false });
  if (result.excluded || result.review || result.tooLarge) throw new Error("UNSAFE_LINK");
  return result.text;
}
globalThis.BrowserToolboxTabList = Object.freeze({ fuzzyScore, score, filterTabs, selectedTabSnapshot, selectedDocumentSnapshot, eligibleTab, cleanListUrl, formatTabLinks });

const message = (key, values = {}) => {
  let text = globalThis.BrowserToolboxI18n?.message(key) || key;
  for (const [name, value] of Object.entries(values)) text = text.replaceAll(`{${name}}`, String(value));
  return text;
};
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
// 标签只取已经过共享处理器检查的主机名，不请求站点图标。
function siteMark(host) {
  const parts = String(host || "").split(".").filter(Boolean);
  const name = parts.length > 1 && !parts.every((part) => /^\d+$/.test(part)) ? parts.at(-2) : parts[0];
  let hash = 0;
  for (const char of String(host || "")) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return { letter: name ? Array.from(name)[0].toLocaleUpperCase() : "–", tone: hash % 6 };
}
function compactMessage(key, values, fallback) {
  const translated = message(key, values);
  return translated === key ? fallback : translated;
}
const COPY_EXCLUSION_REASONS = new Set(["invalid", "restricted", "malformed", "credentials", "session", "signature", "callback", "path", "nested", "title", "tracking", "merged"]);
const SVG_NS = "http://www.w3.org/2000/svg";
function restrictedBrowserPage(tab) {
  if (!tab?.url || tab.pendingUrl || tab.status === "loading") return false;
  try { return !["http:", "https:"].includes(new URL(tab.url).protocol); } catch (_) { return false; }
}
// 图标只是本地通用符号，绝不请求或冒充网站图标。
function localIcon(name) {
  const shapes = {
    lock: "M5 10V7a4 4 0 0 1 8 0v3M4 10h10v7H4z",
    recent: "M9 2a7 7 0 1 0 0 14A7 7 0 0 0 9 2zm0 3v4l3 2",
    playing: "M5 3v12l9-6z", muted: "M2 7h3l4-3v10l-4-3H2zm10 0 4 4m0-4-4 4",
    pinned: "M6 2h6l-1 4 3 3v1H4V9l3-3zm3 8v6",
    sleeping: "M12 2a6 6 0 1 0 4 10A6 6 0 0 1 12 2z",
    grouped: "M2 4h6v5H2zm8 0h6v5h-6zM2 11h6v5H2zm8 0h6v5h-6z",
    duplicate: "M6 5h9v10H6zM3 12V2h9", loading: "M9 2a7 7 0 1 0 7 7",
    signature: "M9 2 17 16H1zm0 5v4m0 2v1", excluded: "M9 2 17 16H1zm0 5v4m0 2v1",
  };
  const pathData = shapes[name];
  if (!pathData) return null;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 18 18"); svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(SVG_NS, "path"); path.setAttribute("d", pathData); svg.append(path);
  return svg;
}

export function createPage(api, options = {}) {
  const $ = (selector) => document.querySelector(selector);
  const browserKind = options.browserKind || (/Firefox\//i.test(navigator.userAgent) ? "firefox" :
    /(?:Chrome|Chromium|Edg)\//i.test(navigator.userAgent) ? "chromium" : "unknown");
  const makeCopy = options.createLinkCopy || createLinkCopy;
  const selected = new Map(), generations = new Map(), safeCache = new Map(), eligibilityCache = new Map();
  // 手选只跟随这一次勾选的快照。重选、导航或换窗后，同一编号不能继承旧的手选记录。
  const individuallySelected = new WeakSet();
  const rowNodes = new Map(), groupNodes = new Map(), selectedNodes = new Map();
  const rowParts = new WeakMap(), searchFieldsCache = new WeakMap();
  const windowNumbers = new Map(), containers = new Map(), collapsed = new Set();
  const navigating = new Map(), titleRevisions = new Map(), closingWindows = new Set();
  let context = null, ownTabId = null, contextRevision = 0, tabs = [], tabsById = new Map(), windows = new Map(), activeByWindow = new Map();
  let revision = 0, titleRevision = 0, refreshSequence = 0, appliedRefresh = 0, timer = null, anchor = null, matching = [], visibleOrder = [];
  let snapshotRevision = -1;
  let grouping = "window", view = "all", activeFilters = new Set(), siteFilter = "all", originId = null, originAlive = true;
  let siteCandidate = "all", siteOptionsData = [], siteTypeahead = "", siteTypeaheadTimer = null;
  let preferences = { format: "title", stripTracking: false }, copy = null;
  let markdownRevision = 0, markdownItems = [], markdownGuard = null, scopeResolve = null, scopeGuard = null, scopeRefresh = null, searchResolve = null;
  let destroyed = false, activeCopy = null, copyInFlight = false, preferenceQueue = Promise.resolve();
  let scopedViewCache = null, windowViewCache = null, copySummaryCache = null, rowTemplate = null;
  const narrowLayout = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 800px)") : null;
  let panelCollapsed = false, panelFollowsViewport = true, hadSelection = false;
  let selectionPointerScroll = null;
  let organizer = null, workspace = null, loadingOrganizer = false;
  let pendingWorkspaceContext = null;
  const isNarrowLayout = () => narrowLayout ? narrowLayout.matches : window.innerWidth <= 800;
  function updateSelectedPanel() {
    const panel = $("#selected-panel"), toggle = $("#toggle-selected");
    const compact = panelCollapsed && isNarrowLayout();
    setControlProperty(panel.dataset, "collapsed", String(panelCollapsed));
    setControlProperty($("#selected-body"), "hidden", panelCollapsed);
    setControlAttribute(toggle, "aria-expanded", String(!panelCollapsed));
    setControlText(toggle, compact ? compactMessage("tabManageViewList", {}, "View list") : message(panelCollapsed ? "tabManageExpand" : "tabManageCollapse"));
    setControlText($("#selected-tabs-count"), compact ?
      compactMessage("tabManageSelectedCountCompact", { count: selected.size }, `Selected ${selected.size}`) :
      compactMessage("tabManagePageCountCompact", { count: selected.size }, String(selected.size)));
    updateCopySummary();
  }
  function updateCopySummary() {
    if (!copySummaryCache) return;
    const availability = $("#selected-copy-summary"), result = copySummaryCache.result;
    setControlProperty(availability, "hidden", result.excluded === 0);
    if (availability.hidden) { setControlText(availability, ""); return; }
    setControlText(availability, panelCollapsed && isNarrowLayout() ? compactMessage("tabManageCopyAvailabilityCompact", {
      count: result.count, excluded: result.excluded,
    }, `${result.count} copyable · ${result.excluded} excluded`) : compactMessage("tabManageCopyAvailability", {
      selected: copySummaryCache.selectedCount, count: result.count, excluded: result.excluded,
    }, `${copySummaryCache.selectedCount} selected · ${result.count} copyable · ${result.excluded} excluded`));
  }
  const generation = (id) => generations.get(id) || 0;
  const status = (text) => { $("#tab-list-status").textContent = text || ""; };
  const windowNumber = (id) => {
    if (!windowNumbers.has(id)) windowNumbers.set(id, windowNumbers.size + 1);
    return windowNumbers.get(id);
  };
  const windowLabel = (id) => id === context?.windowId ? message("tabManageCurrentWindow") :
    message("tabManageWindowNumber", { number: windowNumber(id) });
  const canSelect = (tab) => {
    const previous = eligibilityCache.get(tab.id);
    if (previous && previous.url === tab.url && previous.pendingUrl === tab.pendingUrl && previous.status === tab.status) return previous.value;
    const value = selectableTab(tab);
    eligibilityCache.set(tab.id, { url: tab.url, pendingUrl: tab.pendingUrl, status: tab.status, value, restricted: !value && restrictedBrowserPage(tab) });
    return value;
  };
  const restrictedFor = (tab) => { canSelect(tab); return eligibilityCache.get(tab.id)?.restricted === true; };
  const safeFor = (tab) => {
    if (!tab) return { title: message("tabManageChanged"), host: "", url: "", status: "excluded" };
    const previous = safeCache.get(tab.id);
    if (previous && previous.url === tab.url && previous.title === tab.title) return previous.safe;
    const row = inspectDisplayLink({ title: tab.title || "", url: tab.url || "" });
    // 只能采用共享处理器保证安全的字段；受限页不能回退到未经处理的原值。
    let host = "", parsedUrl = null;
    try { if (row.url) { parsedUrl = new URL(row.url); host = parsedUrl.hostname; } } catch (_) { /* 只使用可解析的安全地址。 */ }
    let title = row.title || "";
    if (!title) {
      try {
        const protocol = new URL(tab.url).protocol;
        if (!["http:", "https:"].includes(protocol) && tab.title && tab.title !== tab.url &&
            !tab.title.includes(tab.url) && !/(?:chrome|moz|edge)-extension:\/\//i.test(tab.title)) {
          const checked = buildLinkOutput([{ title: tab.title, url: "https://restricted.invalid/" }], { format: "url", stripTracking: false, merge: false }).rows?.[0];
          if (checked?.title && checked.title !== "restricted.invalid") title = checked.title;
        }
      } catch (_) { /* 没有可信地址时不回显未经处理的标题。 */ }
    }
    const safe = { title: title || message("untitledTab"), host, url: row.url || "", parsedUrl, status: row.status || "excluded", reason: row.reason || "" };
    safeCache.set(tab.id, { title: tab.title, url: tab.url, safe });
    return safe;
  };
  function invalidateOutput(invalidIds = null, reason = "invalid", guard = null) {
    copySummaryCache = null;
    if (invalidIds && scopeResolve) finishScope(null);
    if (activeCopy && (!guard || activeCopy.guard === guard)) {
      const invalidIndices = [];
      for (const [index, item] of activeCopy.items.entries()) {
        if (!invalidIds?.has(item.tabId)) continue;
        if (item.invalid && (reason === "invalid" || item.invalidReason === reason)) continue;
        invalidIndices.push(index);
        activeCopy.items[index] = invalidateSnapshot(item, reason);
        activeCopy.ids.delete(item.tabId);
      }
      if (!invalidIds || invalidIndices.length) copy?.[activeCopy.scope].invalidate(invalidIndices);
    }
    if (!guard || markdownGuard === guard) {
      markdownRevision++;
      const start = $("#markdown-batch-start");
      if (start) start.disabled = true;
      if ($("#markdown-batch-dialog")?.open) {
        $("#markdown-batch-preview").replaceChildren();
        $("#markdown-batch-status").textContent = message("tabManageChanged");
      }
    }
  }
  function invalidateTab(id, remove = false, reason = "invalid") {
    invalidateTabs(new Set([id]), remove, reason);
  }
  function invalidateTabs(ids, remove, reason = "invalid") {
    // 旧标签已失效。即使同一编号在别的窗口重新出现，也不能继承原来的连选起点。
    if (ids.has(anchor)) anchor = null;
    let affectsOutput = activeCopy?.items.some((item) => ids.has(item.tabId) &&
      (!item.invalid || reason !== "invalid" && item.invalidReason !== reason)) || markdownItems.some((item) => ids.has(item.tabId));
    for (const id of ids) {
      generations.set(id, generation(id) + 1);
      if (selected.has(id)) {
        affectsOutput = true;
        if (remove) selected.delete(id);
        else selected.set(id, invalidateSnapshot(selected.get(id), reason));
      }
      safeCache.delete(id);
      eligibilityCache.delete(id);
      if (originId === id) originId = null;
    }
    if (affectsOutput) invalidateOutput(ids, reason);
  }
  function clearDialogs({ keepCopy = false } = {}) {
    if (scopeResolve) finishScope(null);
    if (searchResolve) finishSearchConfirm(false);
    if ($("#markdown-batch-dialog")?.open) $("#markdown-batch-dialog").close();
    $("#markdown-batch-preview")?.replaceChildren();
    $("#markdown-batch-status").textContent = "";
    $("#search-unavailable-list")?.replaceChildren();
    $("#search-unavailable-summary").textContent = "";
    if (markdownGuard) { markdownGuard.changed = true; markdownGuard.cancel(); }
    markdownItems = []; markdownGuard = null; markdownRevision++;
    if (copy && !keepCopy) {
      const singlePreferences = copy.singlePreferences;
      copy.batch.destroy(); copy.single.destroy(); activeCopy = null;
      copy = context && !destroyed ? newCopyInstances(singlePreferences) : null;
    }
  }
  function pruneGroups(currentTabs) {
    const keys = new Set();
    for (const tab of currentTabs) {
      keys.add(`window:${tab.windowId}`);
      keys.add(`site:${safeFor(tab).host}`);
    }
    for (const key of groupNodes.keys()) if (!keys.has(key)) groupNodes.delete(key);
  }
  function rememberNavigation(id) {
    const tab = tabsById.get(id), previous = navigating.get(id);
    if (!tab && !previous) return;
    navigating.set(id, previous || { windowId: tab.windowId, site: siteFilter !== "all" && siteFilter === safeFor(tab).host ? siteFilter : "" });
  }
  function invalidateNavigation(id, reason, event) {
    const known = tabsById.get(id);
    rememberNavigation(id);
    if (selected.has(id) || !visible(known) || !canKeepLoadingRow(known, event)) {
      purgeTab(id, false, reason);
      return;
    }
    // 两路通知可能交错到达。立即撤销授权，只留下空占位行和菜单入口，等全量查询原位更新。
    invalidateTab(id, false, reason);
    titleRevisions.delete(id);
  }
  function redactUnavailableSite(host, remaining) {
    if (!host || siteFilter !== host || remaining.some((tab) => safeFor(tab).host === host)) return;
    // 已不可见的网站不能留在选择器；空筛选继续限制范围，直到用户主动更改。
    siteFilter = ""; siteCandidate = "";
  }
  function purgeTab(id, remove = true, reason = "invalid") {
    purgeTabs(new Set([id]), remove, reason);
  }
  function purgeTabs(ids, remove, reason) {
    if (remove && ([...ids].some((id) => selected.has(id) || activeCopy?.ids.has(id)) ||
        markdownItems.some((item) => ids.has(item.tabId)))) clearDialogs({ keepCopy: true });
    invalidateTabs(ids, remove, reason);
    for (const id of ids) {
      const removed = tabsById.get(id);
      if (removed && activeByWindow.get(removed.windowId)?.id === id) activeByWindow.delete(removed.windowId);
      tabsById.delete(id);
      rowNodes.delete(id);
      titleRevisions.delete(id);
    }
    tabs = tabs.filter((tab) => !ids.has(tab.id));
    pruneGroups(tabs);
    render();
  }
  function removeWindow(id) {
    if (id === context?.windowId) { loseContext(); return; }
    // 整窗关闭只清理一次。浏览器在逐页关闭期间仍可能返回这个窗口，等查询确认其消失。
    if (!context || destroyed || closingWindows.has(id)) return;
    closingWindows.add(id);
    if (!windows.delete(id)) return;
    const ids = new Set(tabs.filter((tab) => tab.windowId === id).map((tab) => tab.id));
    for (const [tabId, item] of navigating) if (item.windowId === id) {
      navigating.delete(tabId); ids.add(tabId);
    }
    scopedViewCache = null; windowViewCache = null;
    purgeTabs(ids, true, "closed");
    scheduleRefresh();
  }
  function clearPrivateState() {
    pendingWorkspaceContext = null;
    organizer?.reset();
    // 查询失败时也要立即撤下已打开的工作区。保留管理页身份供下一次成功查询重新挂载。
    workspace?.destroy();
    workspace = null;
    clearDialogs();
    if (scopeGuard) { scopeGuard.changed = true; scopeGuard.cancel(); scopeGuard = null; }
    scopeRefresh = null;
    tabs = []; tabsById.clear(); windows.clear(); activeByWindow.clear(); selected.clear(); safeCache.clear(); eligibilityCache.clear();
    navigating.clear(); titleRevisions.clear(); originId = null;
    scopedViewCache = null; windowViewCache = null; siteFilter = "all";
    if (!context || destroyed) {
      // 管理页移出原窗口时，旧搜索文本和分组状态不能带到新上下文。
      $("#query").value = ""; $("#site-filter-query").value = ""; $("#site-picker").open = false;
      siteCandidate = "all"; siteTypeahead = ""; clearTimeout(siteTypeaheadTimer);
      collapsed.clear(); containers.clear(); windowNumbers.clear(); closingWindows.clear();
    }
    anchor = null; selectionPointerScroll = null;
    rowNodes.clear(); groupNodes.clear(); selectedNodes.clear();
    invalidateOutput();
  }
  const visible = (tab, windowMap = windows) => visibleTab(tab, context, windowMap, browserKind);
  const currentSelection = () => [...selected.values()];
  function checkScopeGuard(onlyGuard = null) {
    if (!onlyGuard && (!scopeGuard || scopeGuard.changed) && (!activeCopy?.guard || activeCopy.guard.changed) &&
        (!markdownGuard || markdownGuard.changed)) return;
    const guards = onlyGuard ? [onlyGuard] : new Set([scopeGuard, activeCopy?.guard, markdownGuard]);
    const items = currentSelection(), ids = new Set(matching.map((tab) => tab.id));
    for (const guard of guards) {
      if (!guard || guard.changed) continue;
      const selectionChanged = scopeGuard === guard && (!guard.executing || guard.confirmed || guard.fixed) && (items.length !== guard.items.length ||
        items.some((item, index) => item !== guard.items[index]));
      const matchingChanged = !guard.all && guard.items.some((item) => selected.get(item.tabId) === item && !item.invalid &&
        ids.has(item.tabId) !== guard.matchingIds.has(item.tabId));
      if (!selectionChanged && !matchingChanged) continue;
      // 筛选范围一旦变化，旧预览不能通过重新核实恢复；用户须重新发起操作。
      guard.changed = true;
      guard.cancel();
      if (scopeGuard === guard && scopeResolve) finishScope(null);
      if (guard.executing) {
        invalidateOutput(null, "invalid", guard);
        if (scopeGuard === guard && searchResolve) finishSearchConfirm(false);
      }
      if (context && !destroyed) status(message("commandCenterScopeChanged"));
    }
  }
  async function scopeReady(guard) {
    if (!guard) return true;
    while (scopeRefresh && !guard.changed) await Promise.race([scopeRefresh, guard.stopped]);
    checkScopeGuard(guard);
    return !guard.changed && !destroyed && Boolean(context);
  }
  function scopeWait(promise, guard) {
    return guard ? Promise.race([promise, guard.stopped.then(() => null)]) : promise;
  }
  function sameSelection(items) {
    return items.every((item) => selected.get(item.tabId) === item &&
      matchesSnapshot(item, tabsById.get(item.tabId), generation(item.tabId)));
  }
  function sourceData(item) {
    if (item.invalid) return { invalid: true, invalidReason: item.invalidReason || "invalid" };
    return { title: item.title, url: item.url, contextLabel: contextLabel(item) };
  }
  function contextLabel(item) {
    if (item.invalid || !Number.isInteger(item.windowId)) return "";
    const groupKey = view === "similar" ? `similar:${scopedViewCache?.similar?.get(item.tabId)?.group.id}` :
      grouping === "site" ? `site:${safeLabel(item).host}` : `window:${item.windowId}`;
    return [windowLabel(item.windowId), collapsed.has(groupKey) ? message("tabManageGroupCollapsed") : ""].filter(Boolean).join(" · ");
  }
  function safeLabel(item) {
    if (item.invalid) return { title: message("tabManageChanged"), host: "", url: "", status: "excluded" };
    return safeFor({ id: item.tabId, title: item.title, url: item.url });
  }
  function updateSelectionTitle(tab) {
    const item = selected.get(tab.id);
    if (item && !item.invalid && item.title !== (tab.title || "")) {
      item.title = tab.title || "";
      invalidateOutput();
    }
  }
  async function refreshTabs(expected) {
    const request = ++refreshSequence, capturedTitles = titleRevision;
    try {
      const [foundTabs, foundWindows] = await Promise.all([api.tabs.query({}), api.windows.getAll({ windowTypes: ["normal"] })]);
      if (destroyed || expected !== revision || request < appliedRefresh) return;
      const nextWindows = new Map(foundWindows.map((item) => [item.id, item]));
      const ownWindow = nextWindows.get(context?.windowId);
      if (!context || !ownWindow || ownWindow.type !== "normal" || ownWindow.incognito !== context.incognito) {
        loseContext(); return;
      }
      appliedRefresh = request;
      for (const id of closingWindows) if (!nextWindows.delete(id)) closingWindows.delete(id);
      windows = nextWindows;
      const foundById = new Map(foundTabs.map((tab) => [tab.id, tab]));
      for (const [id, pending] of navigating) {
        const tab = foundById.get(id);
        if (!tab || !visible(tab, nextWindows)) {
          redactUnavailableSite(pending.site, foundTabs.filter((item) => visible(item, nextWindows) &&
            (!navigating.has(item.id) || item.status !== "loading" && !item.pendingUrl)));
          navigating.delete(id);
        } else if (tab.status !== "loading" && !tab.pendingUrl) navigating.delete(id);
      }
      const next = foundTabs.filter((tab) => visible(tab, nextWindows)).map((tab) => {
        const placeholder = loadingPlaceholder(tab);
        if (placeholder) {
          rememberNavigation(tab.id);
          return placeholder;
        }
        const known = tabsById.get(tab.id);
        if ((titleRevisions.get(tab.id) || 0) <= capturedTitles || !known || known.windowId !== tab.windowId ||
            known.incognito !== tab.incognito || known.url !== tab.url || known.pendingUrl !== tab.pendingUrl) return tab;
        return { ...tab, title: known.title, lastAccessed: known.lastAccessed ?? tab.lastAccessed };
      });
      if (siteFilter && siteFilter !== "all" && !next.some((tab) => safeFor(tab).host === siteFilter)) {
        const hidden = tabs.some((tab) => safeFor(tab).host === siteFilter && !navigating.has(tab.id) &&
          (!foundById.has(tab.id) || !visible(foundById.get(tab.id), nextWindows)));
        if (hidden) redactUnavailableSite(siteFilter, next);
      }
      for (const tab of next) windowNumber(tab.windowId);
      next.sort((a, b) => Number(a.windowId !== context.windowId) - Number(b.windowId !== context.windowId) ||
        windowNumber(a.windowId) - windowNumber(b.windowId) || a.index - b.index);
      const nextById = new Map(next.map((tab) => [tab.id, tab]));
      if (anchor != null) verifyAnchor(nextById.get(anchor));
      const nextIds = new Set(nextById.keys());
      if (tabs.some((tab) => !nextIds.has(tab.id))) pruneGroups(next);
      const missing = new Set([...selected.keys(), ...(activeCopy?.ids || [])].filter((id) => !nextIds.has(id)));
      if (missing.size) clearDialogs({ keepCopy: true });
      if (missing.size) invalidateTabs(missing, true);
      for (const [id, item] of selected) {
        const tab = nextById.get(id);
        if (!item.invalid && !matchesSnapshot(item, tab, generation(id))) invalidateTab(id);
        else updateSelectionTitle(tab);
      }
      for (const item of activeCopy?.items || []) {
        if (item.invalid) continue;
        const tab = nextById.get(item.tabId);
        if (!matchesSnapshot(item, tab, generation(item.tabId))) invalidateTab(item.tabId);
        else if (item.title !== (tab.title || "")) {
          item.title = tab.title || "";
          invalidateOutput();
        }
      }
      tabs = next; tabsById = nextById;
      activeByWindow = new Map(next.filter((tab) => tab.active).map((tab) => [tab.windowId, tab]));
      if (originId != null && !nextById.has(originId)) originId = null;
      for (const id of safeCache.keys()) if (!nextIds.has(id)) safeCache.delete(id);
      for (const id of eligibilityCache.keys()) if (!nextIds.has(id)) eligibilityCache.delete(id);
      for (const id of rowNodes.keys()) if (!nextIds.has(id)) rowNodes.delete(id);
      for (const [id, value] of titleRevisions) if (value <= capturedTitles || !nextIds.has(id)) titleRevisions.delete(id);
      if ($("#tab-list-status").textContent === message("tabManageContextUnavailable")) status("");
      render();
      snapshotRevision = expected;
      mountWorkspaces();
      // 过时的查询不消费入口。仅初始上下文的首份有效快照可以打开一次。
      if (pendingWorkspaceContext && pendingWorkspaceContext === context) {
        pendingWorkspaceContext = null;
        const own = foundById.get(context.tabId);
        if (context.incognito) status(message("tabWorkspacePrivate"));
        else if (own?.windowId === context.windowId && own.incognito === false && own.hidden !== true) {
          await workspace?.open();
        }
      }
    } catch (_) {
      if (destroyed || expected !== revision || request < appliedRefresh) return;
      appliedRefresh = request;
      clearPrivateState(); status(message("tabManageContextUnavailable")); render();
    }
  }
  function queueRefresh(immediate = false, titleOnly = false) {
    // 初始化和换窗都在就绪后主动获取新快照，提前到达的通知不能越过这一步。
    if (destroyed || !context || !copy) return;
    // 浏览器事件可能改变统计依据；下一次展示前重新取当前快照计算。
    scopedViewCache = null; windowViewCache = null;
    if (!titleOnly) revision++;
    const guarding = [scopeGuard, activeCopy?.guard, markdownGuard].some((guard) => guard && !guard.changed);
    if (!immediate && !scopeRefresh && !guarding) {
      // 合并事件时不推迟已安排的查询，持续事件也必须能开始刷新。
      if (timer == null) timer = setTimeout(() => { timer = null; void refreshTabs(revision); }, 50);
      return;
    }
    clearTimeout(timer); timer = null;
    // 无完整标签数据时先阻止确认，拿到新快照再比较范围；无关更新不取消弹窗。
    const pending = refreshTabs(revision);
    scopeRefresh = pending;
    if (scopeResolve) updateScopeContinue();
    void pending.finally(() => {
      if (scopeRefresh !== pending) return;
      scopeRefresh = null;
      if (scopeResolve) updateScopeContinue();
    });
  }
  function scheduleRefresh() { queueRefresh(); }
  // 取消普通勾选也能作为连选起点，不能只靠已选清单复核。快照可能先于移窗通知到达。
  function verifyAnchor(tab) {
    const previous = tabsById.get(anchor);
    const currentGeneration = generation(anchor);
    if (!previous || !matchesSnapshot(snapshot(previous, currentGeneration), tab, currentGeneration)) anchor = null;
  }
  function applyScopeTab(tab, renderNow) {
    if (tab.id === anchor) verifyAnchor(tab);
    const known = tabsById.get(tab.id);
    if (known) { Object.assign(known, tab); tab = known; }
    else {
      tabs.push(tab); tabsById.set(tab.id, tab);
      tabs.sort((a, b) => Number(a.windowId !== context.windowId) - Number(b.windowId !== context.windowId) ||
        windowNumber(a.windowId) - windowNumber(b.windowId) || a.index - b.index);
    }
    scopedViewCache = null; windowViewCache = null;
    const item = selected.get(tab.id);
    if (item && !item.invalid && !matchesSnapshot(item, tab, generation(tab.id))) {
      invalidateTab(tab.id);
      if (!renderNow) checkScopeGuard();
    }
    if (renderNow) render();
    else organizer?.sync();
  }
  function groupName(key, groupTabs) {
    if (grouping === "site") return key || message("tabManageRestricted");
    const id = Number(key), active = activeByWindow.get(id);
    const safeTitle = active ? safeFor(active).title : "";
    return `${windowLabel(id)}${safeTitle ? ` · ${safeTitle}` : ""}`;
  }
  function buildView() {
    const windowSelect = $("#window-scope");
    let scope = windowSelect.value || "all";
    if (scope !== "all") {
      const available = windowViewCache?.tabs === tabs ? windowViewCache.entries.has(Number(scope)) :
        tabs.some((tab) => String(tab.windowId) === scope) || [...navigating.values()].some((item) => String(item.windowId) === scope && windows.has(item.windowId));
      if (!available) scope = windowSelect.value = "all";
    }
    const sort = $("#sort-order").value;
    // 只有标签快照或窗口范围变化时，才重新计算与输入内容无关的统计。
    if (!scopedViewCache || scopedViewCache.tabs !== tabs || scopedViewCache.scope !== scope) {
      const within = scope === "all" ? tabs : tabs.filter((tab) => String(tab.windowId) === scope);
      const duplicates = duplicateGroups(within, browserKind, safeFor, canSelect);
      const duplicateIds = new Set(duplicates.flatMap((group) => group.map((tab) => tab.id)));
      const siteCounts = new Map(), statusCounts = { audible: 0, muted: 0, pinned: 0, discarded: 0, grouped: 0 };
      for (const tab of within) {
        const host = safeFor(tab).host; siteCounts.set(host, (siteCounts.get(host) || 0) + 1);
        if (tab.audible) statusCounts.audible++;
        if (tab.mutedInfo?.muted) statusCounts.muted++;
        if (tab.pinned) statusCounts.pinned++;
        if (tab.discarded) statusCounts.discarded++;
        if (Number.isInteger(tab.groupId) && tab.groupId >= 0) statusCounts.grouped++;
      }
      const siteEntries = [...siteCounts].filter(([host]) => host).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      scopedViewCache = { tabs, scope, within, duplicates, duplicateIds, siteCounts, siteEntries, statusCounts };
    }
    const { within, duplicates, duplicateIds, siteCounts, siteEntries, statusCounts } = scopedViewCache;
    if (view === "similar" && !scopedViewCache.similar) {
      scopedViewCache.similar = similarGroups(within, duplicateIds, browserKind, safeFor, canSelect);
    }
    const similar = view === "similar" ? scopedViewCache.similar : null;
    const site = siteFilter;
    let result = within.filter((tab) => {
      if (site !== "all" && (!site || safeFor(tab).host !== site)) return false;
      if (view === "duplicates" && !duplicateIds.has(tab.id)) return false;
      if (similar && !similar.has(tab.id)) return false;
      for (const key of activeFilters) {
        if (key === "muted" ? !tab.mutedInfo?.muted : key === "grouped" ? !(Number.isInteger(tab.groupId) && tab.groupId >= 0) : !tab[key]) return false;
      }
      return true;
    });
    const query = $("#query").value.trim();
    const scoreById = new Map();
    if (query) {
      const needle = query.toLowerCase(), includeAddress = /[/:?#]/.test(query);
      result = result.filter((tab) => {
        const safe = safeFor(tab);
        let fields = searchFieldsCache.get(safe);
        if (!fields) { fields = searchFields(safe, safe.parsedUrl); searchFieldsCache.set(safe, fields); }
        const value = scoreFields(fields, needle, includeAddress);
        if (!Number.isFinite(value)) return false;
        scoreById.set(tab.id, value); return true;
      });
    }
    const matchedSiteCounts = new Map();
    if (sort === "count") for (const tab of result) {
      const host = safeFor(tab).host; matchedSiteCounts.set(host, (matchedSiteCounts.get(host) || 0) + 1);
    }
    const tie = (a, b) => Number(a.windowId !== context?.windowId) - Number(b.windowId !== context?.windowId) ||
      windowNumber(a.windowId) - windowNumber(b.windowId) || a.index - b.index;
    // 默认无搜索时，刷新快照已经按同一窗口与位置规则排好序。
    if (query || sort !== "default") result.sort((a, b) => {
      if (sort === "count") return (matchedSiteCounts.get(safeFor(b).host) || 0) - (matchedSiteCounts.get(safeFor(a).host) || 0) || tie(a, b);
      if (sort === "recent" || sort === "oldest") {
        const av = Number.isFinite(a.lastAccessed) ? a.lastAccessed : null;
        const bv = Number.isFinite(b.lastAccessed) ? b.lastAccessed : null;
        if (av == null || bv == null) return av == null && bv == null ? tie(a, b) : av == null ? 1 : -1;
        return (sort === "recent" ? bv - av : av - bv) || tie(a, b);
      }
      return query ? scoreById.get(b.id) - scoreById.get(a.id) || tie(a, b) : tie(a, b);
    });
    return { within, result, duplicates, duplicateIds, siteCounts, siteEntries, statusCounts, similar };
  }
  function option(value, text, chosen) {
    const node = element("option", "", text); node.value = String(value); node.selected = String(value) === chosen; return node;
  }
  function updateOptions(select, options, chosen) {
    const existing = select.options;
    if (existing.length !== options.length || options.some((item, index) =>
      existing[index].value !== String(item[0]) || existing[index].textContent !== item[1])) {
      select.replaceChildren(...options.map(([value, text]) => option(value, text, chosen)));
    }
    if (select.value !== chosen) select.value = chosen;
  }
  // 每次直接核对控件当前值，避免输入时重复替换文本节点或写入相同状态。
  function setControlText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }
  function setControlProperty(node, key, value) {
    if (node[key] !== value) node[key] = value;
  }
  function setControlAttribute(node, name, value) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  function renderQueryCounts(data) {
    setControlProperty($("#clear-filters"), "hidden", !$("#query").value && ($("#window-scope").value || "all") === "all" && siteFilter === "all" &&
      $("#sort-order").value === "default" && view === "all" && activeFilters.size === 0);
    setControlText($("#tab-list-total"), `${data.result.length} / ${data.within.length}`);
  }
  function renderControls(data) {
    const windowSelect = $("#window-scope"), oldWindow = windowSelect.value || "all";
    if (!windowViewCache || windowViewCache.tabs !== tabs) {
      const entries = new Map();
      for (const tab of tabs) {
        let entry = entries.get(tab.windowId);
        if (!entry) { entry = { count: 0, active: null }; entries.set(tab.windowId, entry); }
        entry.count++;
        if (tab.active && !entry.active) entry.active = tab;
      }
      for (const item of navigating.values()) {
        if (windows.has(item.windowId) && !entries.has(item.windowId)) entries.set(item.windowId, { count: 0, active: null });
      }
      windowViewCache = { tabs, entries };
    }
    const availableWindow = oldWindow === "all" || [...windowViewCache.entries.keys()].some((id) => String(id) === oldWindow) ? oldWindow : "all";
    const windowOptions = [["all", message("tabManageAllWindows", { count: tabs.length })]];
    for (const [id, { count }] of windowViewCache.entries) {
      const pages = compactMessage("tabManagePageCountCompact", { count }, String(count));
      windowOptions.push([id, `${windowLabel(id)} · ${pages}`]);
    }
    updateOptions(windowSelect, windowOptions, availableWindow);
    setControlText($("#window-summary"), [...windowViewCache.entries].map(([id, entry]) =>
      `${windowLabel(id)} · ${compactMessage("tabManagePageCountCompact", { count: entry.count }, String(entry.count))}`).join("  ·  "));
    const availableSite = siteFilter;
    const siteOptions = [["all", compactMessage("tabManageSiteAll", {}, "All websites"), data.within.length]];
    for (const [host, count] of data.siteEntries) {
      siteOptions.push([host, host, count]);
    }
    if (availableSite !== "all" && !data.siteCounts.has(availableSite)) {
      siteOptions.push([availableSite, availableSite || compactMessage("tabManageChanged", {}, "Unavailable"), 0]);
    }
    if (!$("#site-picker").open) siteCandidate = availableSite;
    if (!siteOptions.some(([value]) => value === siteCandidate)) siteCandidate = availableSite;
    siteOptionsData = siteOptions;
    setControlText($("#site-filter-label"), availableSite === "all" ?
      compactMessage("tabManageFilterBySite", {}, message("tabManageWebsite")) : availableSite || compactMessage("tabManageChanged", {}, "Unavailable"));
    setControlProperty($("#site-filter-query"), "placeholder", compactMessage("tabManageFilterDomainPlaceholder", {}, message("search")));
    setControlText($("#site-filter-total"), compactMessage("tabManagePageCountCompact", { count: data.within.length }, String(data.within.length)));
    filterSiteOptions();
    for (const key of ["window", "site"]) {
      const group = $(`#group-${key}`);
      setControlProperty(group, "disabled", Boolean(data.similar));
      setControlAttribute(group, "aria-pressed", String(!data.similar && grouping === key));
    }
    setControlAttribute($("#view-all"), "aria-pressed", String(view === "all"));
    setControlAttribute($("#view-duplicates"), "aria-pressed", String(view === "duplicates"));
    setControlAttribute($("#view-similar"), "aria-pressed", String(view === "similar"));
    setControlProperty($("#duplicate-tools"), "hidden", view === "all");
    setControlProperty($("#review-duplicates"), "hidden", view !== "duplicates");
    if (view !== "all") {
      const matched = new Set(data.result.map((tab) => tab.id));
      const visibleGroups = data.similar ? [...new Set(data.result.map((tab) => data.similar.get(tab.id).group))] :
        data.duplicates.filter((group) => group.some((tab) => matched.has(tab.id)));
      const outside = visibleGroups.reduce((count, group) => count + (group.members || group).length, 0) - matched.size;
      setControlText($("#duplicate-hint"), [
        message(data.similar ? "tabOrganizeManualOnly" : "tabOrganizeExactHint"),
        message("tabManageDuplicateGroupCount", { count: visibleGroups.length }),
        message("tabManagePageCountCompact", { count: matched.size }),
        outside && message("tabManageOutsideCount", { count: outside }),
      ].filter(Boolean).join(" · "));
      setControlProperty($("#review-duplicates"), "disabled", !matched.size);
    }
    setControlText($("#view-all"), `${message("tabManageAll")} ${data.within.length}`);
    setControlText($("#view-duplicates"), `${message("tabManageDuplicates")} ${compactMessage("tabManageDuplicateGroupCount", { count: data.duplicates.length }, String(data.duplicates.length))}`);
    const statusKeys = { audible: "tabManagePlaying", muted: "tabManageMuted", pinned: "tabManagePinned", discarded: "tabManageSleeping", grouped: "tabManageGrouped" };
    for (const button of $("#status-filters").querySelectorAll("button")) {
      setControlAttribute(button, "aria-pressed", String(activeFilters.has(button.dataset.status)));
      setControlText(button, `${message(statusKeys[button.dataset.status])} ${data.statusCounts[button.dataset.status]}`);
    }
    const hasTime = data.within.some((tab) => Number.isFinite(tab.lastAccessed));
    for (const key of ["recent", "oldest"]) setControlProperty($("#sort-order").querySelector(`[value="${key}"]`), "hidden", !hasTime);
    if (!hasTime && ["recent", "oldest"].includes($("#sort-order").value)) $("#sort-order").value = "default";
    renderQueryCounts(data);
  }
  function filterSiteOptions() {
    const select = $("#site-filter"), query = $("#site-filter-query").value.trim().toLocaleLowerCase();
    const options = siteOptionsData.filter(([value, name]) => !query || value !== "all" && name.toLocaleLowerCase().includes(query));
    if (!options.some(([value]) => value === siteCandidate)) siteCandidate = options[0]?.[0] || "";
    const signature = JSON.stringify([options, siteCandidate, siteFilter]);
    if (select.dataset.signature !== signature) {
      const fragment = document.createDocumentFragment();
      options.forEach(([value, name, count], index) => {
        const row = element("div", "tab-list-site-option");
        row.id = `site-option-${index}`; row.dataset.value = value;
        row.setAttribute("role", "option"); row.setAttribute("aria-selected", String(value === siteCandidate));
        row.dataset.applied = String(value === siteFilter);
        const mark = element("span", "tab-site-mark site-option-mark"); mark.setAttribute("aria-hidden", "true");
        if (value && value !== "all") { const site = siteMark(value); mark.textContent = site.letter; mark.dataset.tone = String(site.tone); }
        else mark.hidden = true;
        row.append(mark, element("span", "site-option-name", name), element("span", "site-option-count", String(count)));
        fragment.append(row);
      });
      select.replaceChildren(fragment); select.dataset.signature = signature;
    }
    const active = select.querySelector('[aria-selected="true"]');
    if (active) setControlAttribute(select, "aria-activedescendant", active.id); else select.removeAttribute("aria-activedescendant");
    const empty = $("#site-filter-empty");
    setControlProperty(empty, "hidden", options.length !== 0);
    setControlText(empty, empty.hidden ? "" : compactMessage("tabManageSiteNoResults", {}, "No matching websites"));
  }
  function moveSiteCandidate(key) {
    const rows = [...$("#site-filter").querySelectorAll('[role="option"]')];
    if (!rows.length) return;
    const current = Math.max(0, rows.findIndex((row) => row.dataset.value === siteCandidate));
    const delta = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[key];
    const index = key === "Home" ? 0 : key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, current + delta));
    siteCandidate = rows[index].dataset.value; filterSiteOptions();
    $("#site-filter").querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }
  function createBadge([type, text]) {
    const badge = element("span", "tab-badge"); badge.dataset.type = type;
    const icon = localIcon(type === "restricted" ? "lock" : type);
    if (icon) badge.append(icon);
    badge.append(document.createTextNode(text)); return badge;
  }
  function createRowTemplate() {
    if (!rowTemplate) {
      const row = element("li", "tab-row");
      row.dataset.selected = "false"; row.dataset.grouping = "window"; row.dataset.restricted = "false";
      const check = element("input"); check.type = "checkbox";
      const main = element("div", "tab-row-main"), activate = element("button");
      activate.type = "button"; activate.dataset.action = "activate";
      const mark = element("span", "tab-site-mark"); mark.setAttribute("aria-hidden", "true");
      mark.dataset.restricted = "false";
      main.append(mark, activate, element("span", "tab-row-url"));
      const details = element("details"), summary = element("summary", "", "⋯");
      details.append(summary);
      const meta = element("div", "tab-row-meta");
      meta.dataset.signature = JSON.stringify([[], "", ""]);
      row.append(check, main, meta, details);
      rowTemplate = row;
    }
    return rowTemplate.cloneNode(true);
  }
  // 关闭的原生菜单不保留三个按钮；打开前同步创建，关闭后释放。
  function ensureRowMenu(row, tab) {
    const parts = rowParts.get(row);
    if (!parts || !tab || parts.menu) return;
    const menu = element("div", "tab-row-menu");
    for (const format of ["url", "title", "markdown"]) {
      const button = element("button", "", message({ url: "tabManageCopyUrl", title: "tabManageCopyTitle", markdown: "tabManageCopyMarkdown" }[format]));
      button.type = "button"; button.dataset.action = `copy-${format}`;
      button.dataset.tabId = String(tab.id); button.disabled = !canSelect(tab);
      menu.append(button);
    }
    parts.details.append(menu); parts.menu = menu;
  }
  function releaseRowMenu(parts) {
    if (!parts.menu) return;
    // 菜单关闭时若焦点还在其中，先回到本行入口，避免移除节点后丢失焦点。
    if (parts.details.isConnected && parts.menu.contains(parts.details.ownerDocument.activeElement)) parts.summary.focus({ preventScroll: true });
    parts.menu.remove(); parts.menu = null;
  }
  function renderRowTitle(parts, title, labels) {
    parts.check.setAttribute("aria-label", `${labels.select}: ${title}`);
    setControlText(parts.activate, title);
    parts.summary.setAttribute("aria-label", `${labels.actions}: ${title}`);
  }
  function updateRowTitle(tab, previous) {
    // 只提前展示已核快照中的普通行。结构变动、范围保护和跨行摘要仍由完整刷新提交。
    if (destroyed || !copy || !context || context.tabId !== ownTabId || snapshotRevision !== revision ||
        !visible(tab) || tab.windowId !== context.windowId || !Number.isInteger(tab.index) || tab.status !== "complete" || tab.pendingUrl ||
        tab.active === true || activeByWindow.get(tab.windowId)?.id === tab.id || selected.has(tab.id) ||
        scopeRefresh || scopeGuard || activeCopy || copyInFlight || markdownGuard || markdownItems.length || loadingOrganizer || organizer?.busy() ||
        view !== "all" || grouping !== "window" || activeFilters.size || siteFilter !== "all" ||
        $("#window-scope").value !== "all" || $("#sort-order").value !== "default" || $("#query").value.trim() ||
        !canSelect(tab) || previous.status !== "kept") return;
    const row = rowNodes.get(tab.id), parts = rowParts.get(row), id = String(tab.id);
    if (!parts?.signature || !row.isConnected || row.parentElement !== $("#tabs") ||
        row.dataset.tabId !== id || parts.check.dataset.tabId !== id || parts.activate.dataset.tabId !== id ||
        parts.check.checked || parts.check.disabled || parts.activate.disabled || parts.activate.dataset.action !== "activate" ||
        [parts.check, parts.activate, parts.summary].some((node) => !row.contains(node) || node.closest("[hidden]"))) return;
    const [title, url, host, status, reason, group, selectable, isSelected] = parts.signature;
    if (group !== "window" || !selectable || isSelected || title !== previous.title || url !== previous.url ||
        host !== previous.host || status !== previous.status || reason !== previous.reason) return;
    // 同址改名也可能改变安全状态和重复组。只能使用共享处理器确认过的展示值。
    const safe = safeFor(tab);
    if (safe.status !== status || safe.reason !== reason || safe.url !== url || safe.host !== host || safe.title === title) return;
    const labels = { select: message("markdownSelectTab"), actions: message("tabManageRowActions") };
    if (parts.activate.textContent !== title || parts.check.getAttribute("aria-label") !== `${labels.select}: ${title}` ||
        parts.summary.getAttribute("aria-label") !== `${labels.actions}: ${title}`) return;
    renderRowTitle(parts, safe.title, labels);
    // 与下方行签名首项同步，下一份权威快照即使恢复旧标题也不能误跳过。
    parts.signature[0] = safe.title;
  }
  function renderRow(tab, index, duplicateIds, labels) {
    const safe = safeFor(tab);
    let row = rowNodes.get(tab.id);
    if (!row) {
      row = createRowTemplate();
      const check = row.firstElementChild, main = check.nextElementSibling, meta = main.nextElementSibling, details = row.lastElementChild;
      const mark = main.firstElementChild, activate = mark.nextElementSibling, address = main.lastElementChild, summary = details.firstElementChild;
      const id = String(tab.id);
      row.dataset.tabId = id; check.dataset.tabId = id; activate.dataset.tabId = id;
      rowParts.set(row, { check, mark, activate, address, meta, details, summary, menu: null, signature: null });
      rowNodes.set(tab.id, row);
    }
    const parts = rowParts.get(row);
    if (parts.details.open) ensureRowMenu(row, tab);
    else releaseRowMenu(parts);
    const selectable = canSelect(tab), isSelected = selected.has(tab.id);
    const comparison = labels.similar?.get(tab.id);
    const displayGrouping = comparison ? "similar" : grouping;
    const windowText = displayGrouping !== "window" ? windowLabel(tab.windowId) : "";
    const restrictedPage = restrictedFor(tab), differences = comparison?.differences.join(" · ");
    // 对比实际呈现的字段。标签对象可能被就地更新，不能只比引用，也无需每次序列化标题和网址。
    const rowSignature = [safe.title, safe.url, safe.host, safe.status, safe.reason, displayGrouping, selectable, isSelected, windowText, index,
      tab.id === originId, tab.audible, tab.mutedInfo?.muted, tab.pinned, tab.discarded, tab.groupId,
      tab.splitViewId, tab.cookieStoreId, tab.status, duplicateIds.has(tab.id), restrictedPage, differences];
    if (parts.signature && rowSignature.every((value, i) => value === parts.signature[i])) return row;
    parts.signature = rowSignature;
    if (row.dataset.selected !== String(isSelected)) row.dataset.selected = String(isSelected);
    if (row.dataset.grouping !== displayGrouping) row.dataset.grouping = displayGrouping;
    if (row.dataset.restricted !== String(!selectable)) row.dataset.restricted = String(!selectable);
    const { check, mark, address, meta, menu } = parts;
    check.checked = isSelected; check.disabled = !selectable && !isSelected;
    renderRowTitle(parts, safe.title, labels);
    if (check.disabled) check.title = labels.restricted;
    else if (check.title) check.removeAttribute("title");
    let site = labels.sites.get(safe.host);
    if (!site) { site = siteMark(safe.host); labels.sites.set(safe.host, site); }
    if (mark.dataset.restricted !== String(restrictedPage)) mark.dataset.restricted = String(restrictedPage);
    if (restrictedPage) mark.replaceChildren(localIcon("lock"));
    else { mark.textContent = site.letter; mark.dataset.tone = String(site.tone); }
    const parsed = safe.parsedUrl;
    const addressText = displayGrouping === "site" && parsed
      ? `${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}${parsed.search}${parsed.hash}` : safe.url || safe.host;
    if (address.textContent !== addressText) address.textContent = addressText;
    const badges = [];
    if (tab.id === originId) badges.push(["recent", labels.recent]);
    if (tab.audible) badges.push(["playing", labels.playing]);
    if (tab.mutedInfo?.muted) badges.push(["muted", labels.muted]);
    if (tab.pinned) badges.push(["pinned", labels.pinned]);
    if (tab.discarded) badges.push(["sleeping", labels.sleeping]);
    if (Number.isInteger(tab.groupId) && tab.groupId >= 0) badges.push(["grouped", labels.grouped]);
    if (Number.isInteger(tab.splitViewId) && tab.splitViewId >= 0) badges.push(["split", labels.split]);
    if (typeof tab.cookieStoreId === "string" && tab.cookieStoreId) {
      if (!containers.has(tab.cookieStoreId)) containers.set(tab.cookieStoreId, containers.size + 1);
      badges.push(["container", message("tabManageContainer", { number: containers.get(tab.cookieStoreId) })]);
    }
    if (tab.status === "loading") badges.push(["loading", labels.loading]);
    if (!selectable) badges.push(["restricted", restrictedPage ? compactMessage("tabManageRestrictedBrowserPage", {}, "Restricted · browser page") : labels.restricted]);
    if (selectable && safe.status === "excluded") {
      const signature = safe.reason === "signature";
      badges.push([signature ? "signature" : "excluded", signature ? compactMessage("tabManageSignatureLink", {}, "Signed link") : compactMessage("tabManageUnshareableLink", {}, "Cannot copy")]);
    }
    if (duplicateIds.has(tab.id)) badges.push(["duplicate", labels.duplicate]);
    if (comparison) badges.push(["similar", differences || message("tabOrganizeNoDifference")]);
    const numberText = index != null ? `#${String(index + 1).padStart(2, "0")}` : "";
    const signature = JSON.stringify([badges, windowText, numberText]);
    if (meta.dataset.signature !== signature) {
      meta.replaceChildren(...badges.map(createBadge));
      if (windowText) meta.append(element("span", "", windowText));
      if (numberText) meta.append(element("span", "tab-number", numberText));
      meta.dataset.signature = signature;
    }
    if (menu) for (const button of menu.children) button.disabled = !selectable;
    return row;
  }
  // 同一标签、组和已选项保留原 DOM 节点，状态事件只改发生变化的内容。
  function reconcile(parent, nodes) {
    if (!parent.firstChild && nodes.length) {
      const fragment = document.createDocumentFragment();
      fragment.append(...nodes);
      parent.append(fragment);
      return;
    }
    const wanted = new Set(nodes);
    let child = parent.firstChild;
    while (child) {
      if (wanted.has(child)) { child = child.nextSibling; continue; }
      const first = child;
      do { child = child.nextSibling; } while (child && !wanted.has(child));
      if (first.nextSibling === child) first.remove();
      else {
        const range = document.createRange();
        range.setStartBefore(first);
        if (child) range.setEndBefore(child);
        else range.setEnd(parent, parent.childNodes.length);
        range.deleteContents();
      }
    }
    let cursor = parent.firstChild;
    for (let i = 0; i < nodes.length;) {
      const node = nodes[i];
      if (node === cursor) { cursor = cursor.nextSibling; i++; }
      else if (node.parentNode !== parent) {
        // 已筛掉的行仍保留原节点；成段插回时只触发一次 DOM 插入。
        const fragment = document.createDocumentFragment();
        do { fragment.append(nodes[i++]); } while (i < nodes.length && nodes[i].parentNode !== parent);
        parent.insertBefore(fragment, cursor);
      } else { parent.insertBefore(node, cursor); i++; }
    }
  }
  function render(queryOnly = false) {
    if (!document.querySelector("#tabs")) return;
    const list = $("#tabs"), selectionList = $("#selected-tabs"), active = document.activeElement;
    const inList = list.contains(active), inSelected = selectionList.contains(active);
    const oldRows = inList ? [...list.querySelectorAll('button[data-action="activate"]')] : [];
    const oldRow = inList ? active.closest(".tab-row")?.querySelector('button[data-action="activate"]') : null;
    const oldIndex = Math.max(0, oldRows.indexOf(oldRow));
    const oldRemove = inSelected ? [...selectionList.querySelectorAll("button[data-remove-tab-id]")] : [];
    const removeIndex = inSelected ? Math.max(0, oldRemove.indexOf(active)) : -1;
    const previousScope = scopedViewCache;
    const data = buildView();
    // 只有搜索词变化时，窗口、网站和状态总数仍属于同一快照。重复和疑似视图另有组内匹配统计。
    if (queryOnly === true && previousScope === scopedViewCache && view === "all") renderQueryCounts(data);
    else renderControls(data);
    const selection = currentSelection();
    const order = new Map(selection.map((item, index) => [item.tabId, index]));
    const displayGrouping = data.similar ? "similar" : grouping;
    const groups = groupInDisplayOrder(data.result, (tab) => data.similar ? data.similar.get(tab.id).group.id :
      grouping === "site" ? safeFor(tab).host : String(tab.windowId));
    matching = [...groups.values()].flat();
    checkScopeGuard();
    organizer?.sync();
    const matchingIds = new Set(matching.map((tab) => tab.id));
    const nodes = []; visibleOrder = [];
    const labels = {
      similar: data.similar, sites: new Map(), select: message("markdownSelectTab"), restricted: message("tabManageRestricted"),
      actions: message("tabManageRowActions"), recent: message("tabManageRecentOrigin"),
      playing: message("tabManagePlaying"), muted: message("tabManageMuted"), pinned: message("tabManagePinned"),
      sleeping: message("tabManageSleeping"), grouped: message("tabManageGrouped"), split: message("tabManageSplit"),
      loading: message("tabManageLoading"), duplicate: message("tabManageDuplicate"),
    };
    let eligibleCount = 0, chosen = 0;
    const collapsedSelected = new Set();
    for (const [key, groupTabs] of groups) {
      const groupKey = `${displayGrouping}:${key}`, isCollapsed = collapsed.has(groupKey);
      let heading = groupNodes.get(groupKey);
      if (!heading) {
        heading = element("li", "tab-group-header");
        const toggle = element("button"); toggle.type = "button"; toggle.dataset.action = "toggle-group"; toggle.dataset.groupKey = groupKey;
        const check = element("input"); check.type = "checkbox"; check.dataset.action = "select-group"; check.dataset.groupKey = groupKey;
        const mark = element("span", "tab-site-mark"); mark.setAttribute("aria-hidden", "true");
        const title = element("span", "tab-group-title");
        title.append(element("span", "tab-group-name"), element("span", "tab-group-subtitle"));
        heading.append(toggle, check, mark, title, element("span", "tab-group-count"), element("span", "tab-group-selected-order"));
        groupNodes.set(groupKey, heading);
      }
      const toggle = heading.querySelector('button[data-action="toggle-group"]'), check = heading.querySelector("input");
      setControlText(toggle, isCollapsed ? "▸" : "▾");
      const comparisonGroup = data.similar?.get(groupTabs[0].id)?.group;
      const name = comparisonGroup?.address || groupName(key, groupTabs);
      setControlAttribute(toggle, "aria-expanded", String(!isCollapsed)); setControlAttribute(toggle, "aria-label", name);
      const mark = heading.querySelector(".tab-site-mark"), site = siteMark(key);
      setControlProperty(mark, "hidden", displayGrouping !== "site"); setControlText(mark, site.letter);
      setControlProperty(mark.dataset, "tone", String(site.tone));
      setControlProperty(heading.dataset, "grouping", displayGrouping);
      let groupEligible = 0, groupChosen = 0, count = 0, restrictedCount = 0;
      const selectedNumbers = [];
      for (const tab of groupTabs) {
        const isSelected = selected.has(tab.id);
        if (canSelect(tab)) { groupEligible++; if (isSelected) groupChosen++; }
        if (grouping === "window" && restrictedFor(tab)) restrictedCount++;
        if (isSelected) {
          count++;
          if (isCollapsed) { collapsedSelected.add(tab.id); selectedNumbers.push(order.get(tab.id) + 1); }
        }
      }
      eligibleCount += groupEligible; chosen += groupChosen;
      setControlProperty(check, "checked", groupEligible > 0 && groupChosen === groupEligible);
      setControlProperty(check, "indeterminate", groupChosen > 0 && groupChosen < groupEligible);
      setControlProperty(check, "disabled", !groupEligible || Boolean(data.similar)); setControlProperty(check, "hidden", Boolean(data.similar));
      setControlAttribute(check, "aria-label", message("tabManageSelectGroup", { name }));
      const title = heading.querySelector(".tab-group-title"), counter = heading.querySelector(".tab-group-count");
      const titleName = displayGrouping !== "window" ? name : windowLabel(Number(key));
      const active = displayGrouping === "window" ? activeByWindow.get(Number(key)) : null;
      const subtitleParts = [];
      if (comparisonGroup && comparisonGroup.members.length > groupTabs.length) {
        subtitleParts.push(message("tabManageOutsideCount", { count: comparisonGroup.members.length - groupTabs.length }));
      }
      if (active) subtitleParts.push(compactMessage("tabManageWindowActiveSummary", { title: safeFor(active).title }, `Active tab: ${safeFor(active).title}`));
      if (restrictedCount) subtitleParts.push(compactMessage("tabManageWindowRestrictedCount", { count: restrictedCount }, `${restrictedCount} restricted pages`));
      const subtitle = subtitleParts.length ? ` · ${subtitleParts.join(" · ")}` : "";
      if (title.firstChild.textContent !== titleName) title.firstChild.textContent = titleName;
      if (title.lastChild.textContent !== subtitle) title.lastChild.textContent = subtitle;
      const totalText = compactMessage("tabManagePageCountCompact", { count: groupTabs.length }, String(groupTabs.length));
      const selectedText = count ? compactMessage("tabManageGroupSelectedPart", { count }, `${count} selected`) : "";
      const countText = count ? `${selectedText} / ${totalText}` : totalText;
      if (counter.textContent !== countText || count && !counter.querySelector(".tab-group-selected-count")) {
        if (count) counter.replaceChildren(element("span", "tab-group-selected-count", selectedText), document.createTextNode(` / ${totalText}`));
        else counter.textContent = countText;
      }
      const selectedOrder = heading.querySelector(".tab-group-selected-order");
      const numbers = selectedNumbers.sort((a, b) => a - b).map((number) => `#${String(number).padStart(2, "0")}`).join(" ");
      if (selectedOrder.textContent !== numbers) selectedOrder.textContent = numbers;
      setControlProperty(selectedOrder, "hidden", !numbers); setControlProperty(selectedOrder, "title", numbers);
      nodes.push(heading);
      if (!isCollapsed) for (const tab of groupTabs) {
        visibleOrder.push(tab); nodes.push(renderRow(tab, order.get(tab.id), data.duplicateIds, labels));
      }
    }
    reconcile(list, nodes);
    setControlProperty($("#empty-tabs"), "hidden", matching.length > 0 || !context);
    $("#select-all").checked = eligibleCount > 0 && chosen === eligibleCount;
    $("#select-all").indeterminate = chosen > 0 && chosen < eligibleCount;
    setControlProperty($("#select-all"), "disabled", !eligibleCount || Boolean(data.similar));
    setControlProperty($("#invert-selection"), "disabled", Boolean(data.similar));
    setControlText($("#matching-count"), String(eligibleCount));
    const eligibleLabel = $("#eligible-count");
    setControlProperty(eligibleLabel, "hidden", !context || !windows.has(context.windowId));
    setControlText(eligibleLabel, eligibleLabel.hidden ? "" :
      compactMessage("tabManageEligibleCount", { count: eligibleCount }, String(eligibleCount)));
    const outside = selection.filter((item) => !matchingIds.has(item.tabId)).length;
    const selectionSummary = !selected.size ? "" : outside ?
      message("tabManageSelectionSummary", { selected: selected.size, matching: selected.size - outside, outside }) :
      compactMessage("tabManageSelectedCountCompact", { count: selected.size }, `${message("markdownSelectedTabs")} ${selected.size}`);
    let foldedText = "";
    if (collapsedSelected.size) {
      const folded = compactMessage("tabManageCollapsedSelectionCount", { count: collapsedSelected.size },
        `${message("tabManageCollapse")} ${collapsedSelected.size}`);
      foldedText = `(${folded})`;
    }
    const summaryNode = $("#selection-summary"), fullSummary = selectionSummary + (foldedText ? ` · ${foldedText}` : "");
    if (summaryNode.textContent !== fullSummary) {
      if (foldedText) summaryNode.replaceChildren(document.createTextNode(`${selectionSummary} · `), element("span", "selection-folded", foldedText));
      else summaryNode.textContent = selectionSummary;
    }
    setControlProperty($("#selection-hint"), "hidden", selected.size > 0);
    const outsideSummary = $("#selected-outside-summary");
    setControlProperty(outsideSummary, "hidden", outside === 0);
    setControlText(outsideSummary, outside ? message("tabManageSelectionSummary", { selected: selection.length, matching: selection.length - outside, outside }) : "");
    const panel = $("#selected-panel"), hasSelection = selected.size > 0;
    // 新的一轮选择跟随窗口宽度；用户手动展开或收起后保留其选择。
    if (hasSelection && !hadSelection) { panelFollowsViewport = true; panelCollapsed = isNarrowLayout(); }
    hadSelection = hasSelection;
    setControlProperty(panel, "hidden", !hasSelection);
    setControlProperty($("#show-selected"), "hidden", !hasSelection);
    const scopedSelection = outside ? selection.filter((item) => matchingIds.has(item.tabId)) : selection;
    const summaryKey = JSON.stringify([preferences.format, preferences.stripTracking, selection.map((item) => item.tabId), scopedSelection.map((item) => item.tabId)]);
    if (!copySummaryCache || copySummaryCache.key !== summaryKey) {
      const options = { format: preferences.format, stripTracking: preferences.stripTracking, merge: false };
      const allResult = buildLinkOutput(selection.map(sourceData), options);
      const result = outside ? buildLinkOutput(scopedSelection.map(sourceData), options) : allResult;
      copySummaryCache = { key: summaryKey, allResult, result, selectedCount: scopedSelection.length, count: result.count, review: result.review || result.excluded > 0 || result.tooLarge };
    }
    // 本轮范围确定后再更新面板，避免先显示上一轮的复制摘要。
    updateSelectedPanel();
    const selectedChildren = [], selectedIds = new Set();
    for (const [i, item] of selection.entries()) {
      selectedIds.add(item.tabId);
      const safe = safeLabel(item);
      const resultRow = copySummaryCache.allResult.rows[i];
      const excluded = resultRow?.status === "excluded";
      let row = selectedNodes.get(item.tabId);
      if (!row) {
        row = element("li");
        const number = element("span", "selected-number");
        const label = element("div", "selected-copy"); label.append(element("strong"), element("small"), element("span", "selected-reason"));
        const remove = element("button", "", "×"); remove.type = "button"; remove.dataset.removeTabId = String(item.tabId);
        row.append(number, label, remove); selectedNodes.set(item.tabId, row);
      }
      const hidden = !matchingIds.has(item.tabId);
      const number = `#${String(i + 1).padStart(2, "0")}`;
      const title = excluded ? compactMessage("linkCopyUnavailableItem", {}, "Unavailable item") : safe.title;
      const groupState = hidden ? message("tabManageOutsideFilter") :
        collapsedSelected.has(item.tabId) ? compactMessage("tabManageGroupCollapsed", {}, message("tabManageCollapse")) : "";
      const detail = [excluded ? "" : safe.host || safe.url, item.windowId != null ? windowLabel(item.windowId) : "", groupState].filter(Boolean).join(" · ");
      const reasonCode = COPY_EXCLUSION_REASONS.has(resultRow?.reason) ? resultRow.reason : "invalid";
      const reasonKey = item.invalidReason === "closed" ? "tabManageSelectionClosed" : item.invalidReason === "navigated" ? "tabManageSelectionNavigated" : item.invalid ? "tabManageChanged" : `linkCopyReason${reasonCode[0].toUpperCase()}${reasonCode.slice(1)}`;
      const reason = excluded ? compactMessage(reasonKey, {}, "Unavailable or unsafe link") : "";
      const explanation = excluded ? compactMessage("tabManageSelectedExcluded", { reason }, `Excluded: ${reason}`) : "";
      row.dataset.excluded = String(excluded);
      if (row.querySelector(".selected-number").textContent !== number) row.querySelector(".selected-number").textContent = number;
      if (row.querySelector("strong").textContent !== title) row.querySelector("strong").textContent = title;
      if (row.querySelector("small").textContent !== detail) row.querySelector("small").textContent = detail;
      const explanationNode = row.querySelector(".selected-reason");
      explanationNode.hidden = !excluded;
      if (explanationNode.textContent !== explanation) explanationNode.textContent = explanation;
      const remove = row.querySelector("button");
      remove.setAttribute("aria-label", `${message("markdownRemoveSelected")}: ${title}`);
      selectedChildren.push(row);
    }
    reconcile(selectionList, selectedChildren);
    for (const id of selectedNodes.keys()) if (!selectedIds.has(id)) selectedNodes.delete(id);
    for (const button of $("#copy-formats").querySelectorAll("button")) setControlAttribute(button, "aria-pressed", String(button.dataset.format === preferences.format));
    $("#strip-tracking").checked = preferences.stripTracking;
    const formatLabel = preferences.format === "markdown" ? "Markdown" : message(preferences.format === "url" ? "tabManageFormatUrl" : "tabManageFormatTitle");
    const review = copySummaryCache.review;
    const copyKey = outside ? (review ? "tabManageReviewMatchingCountFormat" : "tabManageCopyMatchingCountFormat") :
      (review ? "tabManageReviewCountFormat" : "tabManageCopyCountFormat");
    setControlText($("#copy-tab-links"), compactMessage(copyKey, { count: copySummaryCache.count, format: formatLabel },
      `${message("tabManageCopy")} · ${copySummaryCache.count} · ${formatLabel}`));
    setControlProperty($("#copy-tab-links"), "disabled", selected.size === 0);
    setControlProperty($("#preview-tab-links"), "disabled", selected.size === 0);
    setControlProperty($("#convert-selected-tabs"), "disabled", selected.size === 0);
    setControlProperty($("#search-selected-tabs"), "disabled", selected.size === 0 || context?.incognito !== false);
    setControlAttribute($("#search-selected-tabs"), "title", context?.incognito === true ? message("tabFullTextIncognitoUnavailable") : "");
    if ((inList || inSelected) && (document.activeElement !== active || active.disabled)) {
      // 取消已失效的选择会禁用原复选框，浏览器可能尚未发出失焦事件。保留本行的键盘位置。
      if (active.isConnected && !active.disabled) active.focus({ preventScroll: true });
      else if (oldRow?.isConnected) oldRow.focus({ preventScroll: true });
      else if (inSelected && selectedChildren.length) selectedChildren[Math.min(removeIndex, selectedChildren.length - 1)].querySelector("button").focus({ preventScroll: true });
      else if (inList) {
        const rows = [...list.querySelectorAll('button[data-action="activate"]')];
        (rows[Math.min(oldIndex, rows.length - 1)] || list.querySelector('button[data-action="toggle-group"]') || $("#query")).focus({ preventScroll: true });
      } else $("#query").focus({ preventScroll: true });
    }
    if (!hasSelection && panel.contains(active) && !inSelected) $("#clear-selection").focus({ preventScroll: true });
  }
  function listScrollPositions() {
    return [document.scrollingElement || document.documentElement, $(".tab-list-main")]
      .filter(Boolean).map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft }));
  }
  function preserveListScroll(control, update) {
    const positions = selectionPointerScroll?.control === control ? selectionPointerScroll.positions : listScrollPositions();
    selectionPointerScroll = null;
    update();
    // 选择面板改变宽高时，保持操作前的文档和窄窗列表滚动位置。
    for (const { node, top, left } of positions) {
      if (node.scrollTop !== top) node.scrollTop = top;
      if (node.scrollLeft !== left) node.scrollLeft = left;
    }
  }
  function renderSelection(control) { preserveListScroll(control, render); }
  async function chooseScope(kind) {
    const items = currentSelection(), matchingIds = new Set(matching.map((tab) => tab.id));
    const inside = selectedScope(selected, matchingIds), outside = items.length - inside.length;
    if (!outside) return { items, all: false };
    const dialog = $("#scope-dialog");
    const titles = { copy: ["tabManageScopeCopyTitle", "Confirm which links to copy"], preview: ["tabManageScopePreviewTitle", "Confirm which links to preview"],
      organize: ["tabManageScopeTitle", "Confirm the action range"], workspace: ["tabManageScopeTitle", "Confirm the action range"],
      search: ["tabManageScopeSearchTitle", "Confirm which pages to search"], convert: ["tabManageScopeConvertTitle", "Confirm which pages to convert to Markdown"] };
    const [titleKey, titleFallback] = titles[kind] || titles.copy;
    $("#scope-dialog-title").textContent = compactMessage(titleKey, {}, titleFallback);
    $("#scope-summary").textContent = message("tabManageSelectionSummary", { selected: items.length, matching: inside.length, outside });
    $("#scope-matching").textContent = message("tabManageOnlyMatching", { count: inside.length });
    $("#scope-all").textContent = message("tabManageIncludeAll", { count: items.length });
    $("#scope-matching-detail").textContent = compactMessage("tabManageScopeMatchingDetail", {}, "Use selected pages matching the current filters; exclude selected pages outside them.");
    $("#scope-all-detail").textContent = compactMessage("tabManageScopeAllDetail", {}, "Also include selected pages outside the current filters.");
    const numbers = new Map(items.map((item, index) => [item.tabId, `#${String(index + 1).padStart(2, "0")}`]));
    const unknown = compactMessage("tabManageScopeSourceUnavailable", {}, "Source unavailable");
    const groups = [];
    for (const item of inside) {
      const source = item.invalid || !Number.isInteger(item.windowId) ? unknown : windowLabel(item.windowId);
      const last = groups.at(-1);
      if (last?.source === source) last.numbers.push(numbers.get(item.tabId));
      else groups.push({ source, numbers: [numbers.get(item.tabId)] });
    }
    const matchingText = groups.map(({ source, numbers: groupNumbers }) => compactMessage("tabManageScopeWindowEntries", {
      items: groupNumbers.join(", "), window: source,
    }, `${groupNumbers.join(", ")} · ${source}`)).join("; ");
    const extraText = items.filter((item) => !matchingIds.has(item.tabId)).map((item) => {
      const source = item.invalid ? unknown : [safeLabel(item).host, Number.isInteger(item.windowId) ? windowLabel(item.windowId) : ""].filter(Boolean).join(" · ") || unknown;
      const number = numbers.get(item.tabId);
      return compactMessage("tabManageScopeItemSource", { number, source }, `${number} (${source})`);
    }).join("; ");
    $("#scope-matching-items").textContent = compactMessage("tabManageScopeItems", { items: matchingText }, `Items: ${matchingText}`);
    $("#scope-all-items").textContent = compactMessage("tabManageScopeAdditionalItems", { items: extraText }, `Additionally included: ${extraText}`);
    $("#scope-no-matching").hidden = inside.length !== 0;
    $("#scope-no-matching").textContent = inside.length ? "" : compactMessage("tabManageScopeNoMatching", {}, "No selected pages match. Choose all or cancel.");
    const consequence = kind === "search" ? ["tabManageScopeSearchConsequence", "Page identity is checked before reading; no other pages are included."] :
      kind === "convert" ? ["tabManageScopeConvertConsequence", "Review the reading scope next; up to 20 pages."] :
      kind === "workspace" || kind === "organize" ? ["tabOrganizeScopeCheck", "The selected tabs will be checked again."] :
      ["tabManageScopeCopyConsequence", "Sources and copyable content will be checked again."];
    $("#scope-consequence").textContent = compactMessage(consequence[0], {}, consequence[1]);
    dialog.dataset.matchingCount = String(inside.length); dialog.dataset.allCount = String(items.length);
    dialog.querySelector('[value="matching"]').checked = true;
    updateScopeContinue();
    dialog.showModal();
    return await new Promise((resolve) => { scopeResolve = (choice) => resolve(choice === "all" ? { items, all: true } :
      choice === "matching" ? { items: inside, all: false } : null); });
  }
  function updateScopeContinue() {
    const dialog = $("#scope-dialog"), matchingChoice = dialog.querySelector(':checked')?.value !== "all";
    const count = Number(matchingChoice ? dialog.dataset.matchingCount : dialog.dataset.allCount) || 0;
    $("#scope-continue").disabled = count === 0 || Boolean(scopeRefresh);
    $("#scope-continue").textContent = compactMessage("tabManageContinueCount", { count }, `Continue (${count} pages)`);
  }
  function finishScope(choice) {
    if (!scopeResolve) return;
    if (scopeGuard && choice === "all") scopeGuard.all = true;
    const done = scopeResolve; scopeResolve = null; $("#scope-dialog").close();
    $("#scope-matching-items").textContent = ""; $("#scope-all-items").textContent = "";
    done(choice);
  }
  async function withScope(action, kind) {
    if (scopeGuard || destroyed || !context) return;
    const guard = { items: currentSelection(), matchingIds: new Set(matching.map((tab) => tab.id)), changed: false,
      fixed: kind === "organize" || kind === "workspace" };
    guard.confirmed = guard.items.some((item) => !guard.matchingIds.has(item.tabId));
    guard.stopped = new Promise((resolve) => { guard.cancel = resolve; });
    scopeGuard = guard;
    try {
      while (scopeRefresh && !guard.changed) await Promise.race([scopeRefresh, guard.stopped]);
      if (guard.changed || destroyed || !context) return;
      const choice = await chooseScope(kind);
      if (guard.changed || !choice?.items.length || destroyed || !context) return;
      while (scopeRefresh && !guard.changed) await Promise.race([scopeRefresh, guard.stopped]);
      checkScopeGuard();
      if (guard.changed || destroyed || !context) return;
      const { items } = choice;
      if (items.some((item) => selected.get(item.tabId) !== item)) { status(message("commandCenterScopeChanged")); return; }
      guard.all = choice.all;
      guard.executing = true;
      return await action(items, guard);
    } finally {
      if (scopeGuard === guard) scopeGuard = null;
    }
  }
  async function mapLimited(items, limit, callback) {
    const output = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) { const index = next++; output[index] = await callback(items[index], index); }
    }));
    return output;
  }
  function updateScopeFromTab(guard, tab) {
    if (!guard || guard.changed || guard.all) return;
    const known = tabsById.get(tab.id);
    if (!known) return;
    const grouped = (value) => Number.isInteger(value) && value >= 0;
    const filterChanged = [...activeFilters].some((key) => key === "muted" ?
      Boolean(known.mutedInfo?.muted) !== Boolean(tab.mutedInfo?.muted) :
      key === "grouped" ? grouped(known.groupId) !== grouped(tab.groupId) : Boolean(known[key]) !== Boolean(tab[key]));
    const searchChanged = Boolean($("#query").value.trim()) && known.title !== tab.title;
    const duplicateChanged = view !== "all" && (known.status !== tab.status || known.cookieStoreId !== tab.cookieStoreId);
    if (filterChanged || searchChanged || duplicateChanged) applyScopeTab(tab, true);
  }
  async function refreshActionScope(guard) {
    if (!guard || guard.changed) return !guard?.changed;
    if (guard.all || !guard.confirmed && view === "all") return true;
    // 只处理匹配项时，原先在范围外的已选页也可能变为匹配。重复关系还取决于未选页。
    queueRefresh(true);
    return await scopeReady(guard);
  }
  async function readSourceTab(item, latestWindows, requireSelected, guard) {
    const owner = context;
    const current = () => owner && owner === context && !destroyed && !guard?.changed &&
      !item.invalid && item.generation === generation(item.tabId) &&
      (!requireSelected || selected.get(item.tabId) === item);
    if (!current()) return null;
    let tab;
    try { tab = await api.tabs.get(item.tabId); } catch (_) { tab = null; }
    if (!current()) return null;
    const present = tab?.id === item.tabId && visible(tab, latestWindows);
    if (!present || !matchesSnapshot(item, tab, generation(item.tabId))) {
      // 通知可能晚于主动复核。先撤掉旧资料与授权，随后按浏览器最新状态恢复列表。
      const remove = !present || tab.windowId !== item.windowId || (tab.cookieStoreId || null) !== item.cookieStoreId;
      if (remove) {
        redactUnavailableSite(safeLabel(item).host, tabs.filter((other) => other.id !== item.tabId));
        navigating.delete(item.tabId);
      } else rememberNavigation(item.tabId);
      purgeTab(item.tabId, remove, present && tab.url !== item.url ? "navigated" : "invalid");
      scheduleRefresh();
      return null;
    }
    updateScopeFromTab(guard, tab);
    return tab;
  }
  async function revalidate(items, requireSelected, guard = null) {
    if (guard && !await refreshActionScope(guard)) return items.map(() => ({ invalid: true, invalidReason: "invalid" }));
    let latestWindows;
    try { latestWindows = new Map((await api.windows.getAll({ windowTypes: ["normal"] })).map((win) => [win.id, win])); }
    catch (_) { return items.map((item) => ({ invalid: true, invalidReason: item.invalidReason || "invalid" })); }
    return await mapLimited(items, 8, async (item) => {
      const tab = await readSourceTab(item, latestWindows, requireSelected, guard);
      if (!tab) {
        return { invalid: true, invalidReason: item.invalidReason || selected.get(item.tabId)?.invalidReason || "invalid" };
      }
      return { title: tab.title || "", url: tab.url, contextLabel: contextLabel(item) };
    });
  }
  async function getWorkspaceSelection() {
    if (!context || destroyed) return null;
    if (!selected.size) return [];
    return await withScope(async (items, guard) => {
      if (!await refreshActionScope(guard)) return null;
      let windowMap;
      try {
        windowMap = new Map((await api.windows.getAll({ windowTypes: ["normal"] })).map((win) => [win.id, win]));
      } catch (_) {
        if (context && !destroyed && !guard.changed) {
          clearPrivateState(); status(message("tabManageContextUnavailable")); render();
        }
        return null;
      }
      const own = windowMap.get(context?.windowId);
      if (!context || destroyed || guard.changed) return null;
      if (!own || own.type !== "normal" || own.incognito !== context.incognito) { loseContext(); return null; }
      const live = await scopeWait(mapLimited(items, 8, (item) =>
        readSourceTab(item, windowMap, true, guard)), guard);
      if (!live || !await scopeReady(guard) || live.some((tab) => !tab) || !sameSelection(items)) {
        if (context && !destroyed) status(message("tabManageChanged"));
        return null;
      }
      return live;
    }, "workspace") ?? null;
  }
  function mountWorkspaces() {
    if (workspace || !context || destroyed || !windows.has(context.windowId)) return;
    workspace = mountWorkspace({
      root: $("#workspace-actions"), getSelection: getWorkspaceSelection,
      isPrivate: () => destroyed || context?.incognito !== false || !windows.has(context.windowId), message,
    });
  }
  function organizeState() {
    return { context, tabs, tabsById, windows, selected, individuallySelected, matching, view, originId, browserKind,
      duplicates: scopedViewCache?.duplicates || [] };
  }
  async function refreshOrganizeState() {
    const owner = context;
    if (!owner || destroyed) return false;
    queueRefresh(true);
    while (scopeRefresh && context === owner && !destroyed) await scopeRefresh;
    return context === owner && !destroyed && windows.has(owner.windowId);
  }
  async function locateSource(item) {
    const current = await readSourceTab(item, windows, false);
    if (!current) return;
    const result = await api.tabs.update(current.id, { active: true });
    if (result?.windowId === current.windowId) await api.windows.update(current.windowId, { focused: true });
  }
  function finishOrganizing(items, rows) {
    const byId = new Map(items.map((item) => [item.tabId, item]));
    for (const row of rows) {
      if (row.status !== "success" && row.status !== "satisfied") continue;
      const item = byId.get(row.tabId), chosen = selected.get(row.tabId);
      // 移动、关闭可能已触发原生事件。只移除本次确实达标的原选择，不能误删重选的新代次。
      if (item && chosen && item.generation === chosen.generation) selected.delete(row.tabId);
    }
    anchor = null; invalidateOutput(); render(); scheduleRefresh();
  }
  async function organize(action) {
    if (destroyed || !context || loadingOrganizer || organizer?.busy()) return;
    const owner = context, sourceView = view;
    // 首次展示和普通筛选不加载批量写入客户端。异步加载期间仍绑定点击时的选择与筛选。
    const begin = async (items, guard) => {
      const initial = organizeState();
      if (!organizer) {
        loadingOrganizer = true;
        try {
          const { createOrganizer } = await import("./organize.js");
          if (owner !== context || destroyed || guard?.changed) return;
          organizer = createOrganizer({
            api, generation, message, windowLabel, safeFor, element, localIcon, organize, locateSource,
            state: organizeState, refresh: refreshOrganizeState, finish: finishOrganizing,
            createClient: options.createTabBatchClient,
          });
        } finally { loadingOrganizer = false; }
      }
      if (guard && !await scopeReady(guard)) return;
      if (action === "close" && view !== sourceView) {
        status(message("commandCenterScopeChanged")); return;
      }
      if (action === "closeDuplicates" && (initial.view !== "duplicates" || view !== "duplicates" ||
          matching.length !== initial.matching.length || matching.some((tab, i) => tab !== initial.matching[i]))) {
        status(message("commandCenterScopeChanged")); return;
      }
      // 范围已交给整理预览的独立快照。直接静音可能在 open 返回前完成，
      // 如仍保留旧范围监听，清理成功项会被错误地当作用户更改了选择。
      if (guard && scopeGuard === guard) scopeGuard = null;
      if ($("#tab-list-status").textContent === message("commandCenterScopeChanged")) status("");
      await organizer.open(action, items, guard?.all);
    };
    try {
      if (["closeDuplicates", "more", "undo"].includes(action)) await begin([]);
      else await withScope(begin, "organize");
    } catch (_) {
      if (context === owner && !destroyed) { organizer?.reset(); status(message("tabBatchReasonUnavailable")); }
    }
  }
  async function copyItems(items, forcedPreview, isSingle = false, format = preferences.format) {
    if (!copy || !items.length || copyInFlight) return;
    copyInFlight = true;
    const scope = isSingle ? "single" : "batch", instance = copy[scope];
    const prefs = isSingle ? copy.singlePreferences : preferences;
    if (isSingle && prefs.format !== format) void savePreferences("single", { format });
    const previous = activeCopy;
    const guard = isSingle ? null : scopeGuard;
    const operation = { scope, ids: new Set(items.map((item) => item.tabId)), items: [...items], guard };
    activeCopy = operation;
    try {
      const result = await instance.run({
        items: items.map(sourceData), format, stripTracking: prefs.stripTracking, preview: forcedPreview,
        onClose: () => {
          if (guard) { guard.changed = true; guard.cancel(); }
          if (activeCopy === operation) activeCopy = null;
        },
        revalidate: async () => {
          if (!await scopeReady(guard)) return null;
          const latest = await scopeWait(revalidate(operation.items, !isSingle, guard), guard);
          return latest && await scopeReady(guard) ? latest : null;
        },
      });
      if (activeCopy === operation && result?.status === "copied") activeCopy = null;
      else if (activeCopy === operation && result?.status === "busy") activeCopy = previous;
    } catch (_) {
      if (activeCopy === operation) activeCopy = null;
      status(message("markdownLinksCopyFailed"));
    } finally { copyInFlight = false; }
  }
  async function savePreferences(scope, patch, fromComponent = false) {
    const current = scope === "batch" ? preferences : copy.singlePreferences;
    Object.assign(current, patch);
    if (typeof patch.stripTracking === "boolean") {
      preferences.stripTracking = patch.stripTracking;
      if (copy) copy.singlePreferences.stripTracking = patch.stripTracking;
    }
    if (!fromComponent) invalidateOutput();
    render();
    if (fromComponent) return;
    const incognito = context?.incognito;
    preferenceQueue = preferenceQueue.then(() => saveLinkPreferences(scope, incognito, patch))
      .catch(() => { status(message("tabManagePreferenceSaveFailed")); });
    await preferenceQueue;
  }
  async function documentResults(items, guard) {
    if (!await refreshActionScope(guard)) return items.map((item) => ({ item, reason: "tabManageChanged" }));
    let latestWindows;
    try { latestWindows = new Map((await api.windows.getAll({ windowTypes: ["normal"] })).map((win) => [win.id, win])); }
    catch (_) { return items.map((item) => ({ item, reason: "tabManageChanged" })); }
    return mapLimited(items, 8, async (item) => {
      try {
        const current = await readSourceTab(item, latestWindows, true, guard);
        if (!current) return { item, reason: "tabManageChanged" };
        if (current.discarded || current.status !== "complete") return { item, reason: "tabManageSearchNotLoaded" };
        const frame = await api.webNavigation.getFrame({ tabId: item.tabId, frameId: 0 });
        const latest = await readSourceTab(item, latestWindows, true, guard);
        if (!latest) return { item, reason: "tabManageChanged" };
        if (latest.discarded || latest.status !== "complete") return { item, reason: "tabManageSearchNotLoaded" };
        if (!frame || typeof frame.documentId !== "string" || !frame.documentId || frame.url !== current.url ||
            frame.documentLifecycle && frame.documentLifecycle !== "active") return { item, reason: "tabManageSearchNoIdentity" };
        return { item, value: { tabId: current.id, windowId: current.windowId, url: current.url, incognito: current.incognito, documentId: frame.documentId } };
      } catch (_) { return { item, reason: "tabManageSearchNoIdentity" }; }
    });
  }
  async function confirmAvailable(results) {
    const failures = results.filter((entry) => !entry.value), available = results.filter((entry) => entry.value);
    if (!failures.length) return available;
    $("#search-unavailable-summary").textContent = message("tabManageSearchAvailableCount", { available: available.length, unavailable: failures.length });
    const fragment = document.createDocumentFragment();
    for (const { item, reason } of failures) {
      const label = selected.get(item.tabId) === item ? safeLabel(item).title : "";
      fragment.append(element("li", "", label ? `${label} — ${message(reason)}` : message(reason)));
    }
    $("#search-unavailable-list").replaceChildren(fragment);
    $("#search-unavailable-continue").disabled = available.length === 0;
    $("#search-unavailable-dialog").showModal();
    return await new Promise((resolve) => { searchResolve = (yes) => resolve(yes ? available : null); });
  }
  function finishSearchConfirm(yes) {
    if (!searchResolve) return;
    const done = searchResolve; searchResolve = null; $("#search-unavailable-dialog").close();
    $("#search-unavailable-list").replaceChildren(); $("#search-unavailable-summary").textContent = "";
    done(yes);
  }
  async function searchItems(items) {
    if (context?.incognito !== false) { status(message("tabFullTextIncognitoUnavailable")); return; }
    const guard = scopeGuard;
    const results = await scopeWait(documentResults(items, guard), guard);
    if (!results || !await scopeReady(guard)) return;
    const approved = await confirmAvailable(results);
    if (!approved?.length || !await scopeReady(guard)) return;
    const final = await scopeWait(documentResults(approved.map((entry) => entry.item), guard), guard);
    if (!final || !await scopeReady(guard)) return;
    // 用户确认的是第一次核实的文档。即使网址相同，也不能把确认沿用到刷新后的新文档。
    const replaced = final.filter((entry, index) => entry.value && entry.value.documentId !== approved[index].value.documentId);
    if (replaced.length) {
      // 主动核实比导航事件先发现换页时，后续重试也必须重新勾选。
      invalidateTabs(new Set(replaced.map(({ item }) => item.tabId)), false, "navigated");
      render();
    }
    if (replaced.length || final.some((entry) => !entry.value)) {
      status(message("tabManageChanged")); return;
    }
    try {
      const result = await scopeWait(api.runtime.sendMessage({ handler: "browserToolbox.tabFullTextSearchSelected", items: final.map((entry) => entry.value) }), guard);
      if (!await scopeReady(guard)) return;
      if (!result?.ok) throw Object.assign(new Error("OPEN_FAILED"), { code: result?.code });
      status("");
    } catch (error) {
      if (guard?.changed) return;
      status(message({ SOURCE_CHANGED: "tabFullTextSelectionChanged", INCOGNITO_UNAVAILABLE: "tabFullTextIncognitoUnavailable", TOOLS_DISABLED: "tabFullTextDisabled" }[error?.code] || "tabFullTextOpenFailed"));
    }
  }
  async function previewMarkdown() {
    const guard = markdownGuard, items = markdownItems;
    const localRevision = ++markdownRevision;
    $("#markdown-batch-start").disabled = true;
    $("#markdown-batch-preview").replaceChildren();
    if (!guard || guard.changed || !sameSelection(items)) { $("#markdown-batch-status").textContent = message("tabManageChanged"); return; }
    $("#markdown-batch-status").textContent = message("markdownBatchChecking");
    try {
      const latest = await scopeWait(revalidate(items, true, guard), guard);
      if (!latest || !await scopeReady(guard) || localRevision !== markdownRevision) return;
      if (latest.some((item) => item.invalid) || !sameSelection(items)) { $("#markdown-batch-status").textContent = message("tabManageChanged"); return; }
      const result = await scopeWait(api.runtime.sendMessage({
        handler: "browserToolbox.markdownBatch", action: "preview", scope: $("#markdown-batch-scope").value,
        items: items.map(({ tabId, windowId, url, title, incognito }) => ({ tabId, windowId, url, title, incognito })),
      }), guard);
      if (!await scopeReady(guard) || localRevision !== markdownRevision) return;
      if (!result?.ok || !Array.isArray(result.items) || result.items.length !== markdownItems.length || !sameSelection(markdownItems)) throw new Error("SOURCE_CHANGED");
      const fragment = document.createDocumentFragment();
      for (const [index, item] of result.items.entries()) {
        const safe = safeLabel(markdownItems[index]);
        const reason = item.code ? ` (${message(item.code === "SOURCE_CHANGED" ? "markdownSelectionChanged" : "markdownBatchUnavailable")})` : "";
        fragment.append(element("li", "", `${safe.title} — ${safe.host}${reason}`));
      }
      $("#markdown-batch-preview").replaceChildren(fragment);
      $("#markdown-batch-status").textContent = `${message("markdownSelectedCount")}: ${result.items.length}`;
      $("#markdown-batch-start").disabled = result.items.some((item) => item.code);
    } catch (_) {
      if (localRevision === markdownRevision) $("#markdown-batch-status").textContent = message("markdownBatchPreviewFailed");
    }
  }
  async function convertItems(items) {
    if (items.length > 20) { status(message("tabManageOverLimit", { count: items.length - 20 })); return; }
    if (!sameSelection(items)) { status(message("tabManageChanged")); return; }
    markdownItems = items; markdownGuard = scopeGuard;
    $("#markdown-batch-dialog").showModal();
    await previewMarkdown();
  }
  async function activate(tab) {
    try {
      const result = await api.tabs.update(tab.id, { active: true });
      if (result?.windowId != null) await api.windows.update(result.windowId, { focused: true });
      if (!selected.size) window.close();
    } catch (_) { scheduleRefresh(); }
  }
  function protectedTab(tab) {
    return Boolean(tab.pinned || tab.active || tab.audible || tab.id === originId ||
      Number.isInteger(tab.groupId) && tab.groupId >= 0 || Number.isInteger(tab.splitViewId) && tab.splitViewId >= 0);
  }
  function installInteractions() {
    const list = $("#tabs");
    list.addEventListener("click", (event) => {
      const summary = event.target.closest("summary"), details = summary?.parentElement, row = details?.parentElement;
      const parts = rowParts.get(row);
      if (parts?.summary === summary && !details.open) ensureRowMenu(row, tabsById.get(Number(row.dataset.tabId)));
    }, true);
    list.addEventListener("toggle", (event) => {
      const details = event.target, row = details.parentElement, parts = rowParts.get(row);
      if (!parts || parts.details !== details) return;
      if (!details.open) { releaseRowMenu(parts); return; }
      if (destroyed || globalThis.document !== list.ownerDocument) return;
      ensureRowMenu(row, tabsById.get(Number(row.dataset.tabId)));
      if (!parts.menu) return;
      // 仅在菜单真正展开时量一次可用空间，列表末尾向上展开，避开底栏和固定页头。
      const main = list.closest(".tab-list-main");
      const button = parts.summary.getBoundingClientRect();
      const below = main.getBoundingClientRect().bottom - button.bottom;
      const above = button.top - main.querySelector(".tab-list-header").getBoundingClientRect().bottom;
      parts.menu.toggleAttribute("data-above", below < parts.menu.getBoundingClientRect().height && above > below);
    }, true);
    document.addEventListener("pointerdown", (event) => {
      const control = event.target.closest('#tabs input[data-tab-id], #tabs input[data-action="select-group"], #select-all, #invert-selection, #clear-selection, #clear-selected-panel, #selected-tabs button[data-remove-tab-id], #toggle-selected, #show-selected');
      selectionPointerScroll = event.button === 0 && control ? { control, positions: listScrollPositions() } : null;
    });
    document.addEventListener("pointercancel", () => { selectionPointerScroll = null; });
    document.addEventListener("keydown", () => { selectionPointerScroll = null; });
    list.addEventListener("click", async (event) => {
      const control = event.target.closest("[data-action], input[data-tab-id]");
      if (!control || !list.contains(control)) return;
      const id = Number(control.dataset.tabId), tab = tabsById.get(id);
      if (control.type === "checkbox" && tab) {
        let range;
        if (view !== "similar" && event.shiftKey && anchor != null) {
          const start = visibleOrder.findIndex((item) => item.id === anchor), end = visibleOrder.findIndex((item) => item.id === id);
          if (start >= 0 && end >= 0) range = visibleOrder.slice(Math.min(start, end), Math.max(start, end) + 1);
        }
        if (range) {
          updateSelection(selected, range, control.checked, generation);
          // 范围批选跳过受限页。直接取消勾选失效的端点时，也要从已选清单移除它。
          if (!control.checked) selected.delete(id);
        } else if (control.checked) {
          updateSelection(selected, [tab], true, generation);
          const item = selected.get(id);
          if (item && !item.invalid) individuallySelected.add(item);
        } else selected.delete(id);
        anchor = canSelect(tab) ? id : null; invalidateOutput(); renderSelection(control); return;
      }
      if (control.dataset.action === "toggle-group") {
        const key = control.dataset.groupKey; collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key);
        render(); return;
      }
      if (!tab) return;
      if (control.dataset.action === "activate") { await activate(tab); return; }
      if (control.dataset.action?.startsWith("copy-")) {
        const details = control.closest("details");
        const item = snapshot(tab, generation(tab.id));
        await copyItems([item], false, true, control.dataset.action.slice(5));
        // 等待复制期间菜单可能已关闭并重开，旧按钮不能关闭新菜单。
        if (details && control.closest("details") === details) {
          const parts = rowParts.get(details.parentElement);
          // 面板或其他控件已取得焦点时，不从那里夺回；仍在菜单中才返回本行入口。
          if (parts?.menu?.contains(document.activeElement)) parts.summary.focus({ preventScroll: true });
          details.open = false;
        }
      }
    });
    list.addEventListener("change", (event) => {
      const input = event.target;
      if (input.dataset.action !== "select-group" || view === "similar") return;
      const [type, ...parts] = input.dataset.groupKey.split(":"); const key = parts.join(":");
      const groupTabs = matching.filter((tab) => (type === "window" ? String(tab.windowId) : safeFor(tab).host) === key);
      updateSelection(selected, groupTabs, input.checked, generation); anchor = null; invalidateOutput(); renderSelection(input);
    });
    list.addEventListener("auxclick", async (event) => {
      if (event.button !== 1) return;
      const control = event.target.closest('button[data-tab-id][data-action="activate"]');
      const tab = control && tabsById.get(Number(control.dataset.tabId));
      if (!tab) return;
      event.preventDefault();
      const expected = { id: tab.id, windowId: tab.windowId, incognito: tab.incognito, url: tab.url };
      let confirmed = false;
      if (protectedTab(tab)) {
        if (!window.confirm(message("tabManageConfirmSingleClose"))) return;
        confirmed = true;
      }
      const expectedGeneration = generation(tab.id);
      try {
        const sameTarget = (current) => generation(expected.id) === expectedGeneration && visible(current) &&
          current.id === expected.id && current.windowId === expected.windowId && current.incognito === expected.incognito && current.url === expected.url;
        let current = await api.tabs.get(expected.id);
        if (!sameTarget(current)) return;
        if (!confirmed && protectedTab(current)) {
          if (!window.confirm(message("tabManageConfirmSingleClose"))) return;
          current = await api.tabs.get(expected.id);
          if (!sameTarget(current)) return;
        }
        await api.tabs.remove(expected.id);
      } catch (_) { /* 目标已不可核实时不改找其他标签。 */ }
      scheduleRefresh();
    });
    list.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
        const details = event.target.closest("details"), parts = rowParts.get(details?.parentElement);
        if (parts?.details === details && details.open) {
          event.preventDefault(); event.stopPropagation();
          details.open = false; parts.summary.focus({ preventScroll: true }); releaseRowMenu(parts);
          return;
        }
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        if (view === "similar") { event.preventDefault(); return; }
        event.preventDefault(); updateSelection(selected, matching, true, generation); anchor = null; invalidateOutput(); renderSelection(null); return;
      }
      if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
      const control = event.target.closest('button[data-action="activate"], input[data-tab-id]');
      if (!control) return;
      const controls = [...list.querySelectorAll(control.type === "checkbox" ? "input[data-tab-id]:not(:disabled)" : 'button[data-action="activate"]')];
      const index = controls.indexOf(control), next = controls[index + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) { event.preventDefault(); next.focus(); }
    });
    $("#select-all").addEventListener("change", (event) => {
      if (view === "similar") return;
      updateSelection(selected, matching, event.target.checked, generation); anchor = null; invalidateOutput(); renderSelection(event.target);
    });
    $("#invert-selection").addEventListener("click", (event) => {
      if (view === "similar") return;
      const add = [], remove = [];
      for (const tab of matching) (selected.has(tab.id) ? remove : add).push(tab);
      updateSelection(selected, remove, false, generation); updateSelection(selected, add, true, generation);
      anchor = null; invalidateOutput(); renderSelection(event.currentTarget);
    });
    const clear = (event) => { selected.clear(); anchor = null; invalidateOutput(); renderSelection(event.currentTarget); };
    $("#clear-selection").addEventListener("click", clear); $("#clear-selected-panel").addEventListener("click", clear);
    $("#selected-tabs").addEventListener("click", (event) => {
      const id = event.target.dataset.removeTabId;
      if (id == null) return;
      if (anchor === Number(id)) anchor = null;
      selected.delete(Number(id)); invalidateOutput(); renderSelection(event.target);
    });
    $("#toggle-selected").addEventListener("click", (event) => {
      panelFollowsViewport = false; panelCollapsed = !panelCollapsed; preserveListScroll(event.currentTarget, updateSelectedPanel);
    });
    $("#show-selected").addEventListener("click", (event) => {
      panelFollowsViewport = false; panelCollapsed = false;
      preserveListScroll(event.currentTarget, () => { updateSelectedPanel(); $("#toggle-selected").focus({ preventScroll: true }); });
    });
    const updateLayout = () => {
      if (!hadSelection || !panelFollowsViewport) return;
      // 自动收起前将即将隐藏的焦点移到展开入口；主复制按钮在窄窗底栏仍可见。
      const narrow = isNarrowLayout(), focused = document.activeElement;
      if (narrow && ($("#selected-body").contains(focused) ||
          $(".tab-list-actions").contains(focused) && focused !== $("#copy-tab-links"))) {
        $("#toggle-selected").focus({ preventScroll: true });
      }
      panelCollapsed = narrow; updateSelectedPanel();
    };
    if (narrowLayout?.addEventListener) narrowLayout.addEventListener("change", updateLayout);
    else if (narrowLayout?.addListener) narrowLayout.addListener(updateLayout);
    else window.addEventListener("resize", updateLayout);
    const changeFilter = () => { anchor = null; render(); };
    $("#query").addEventListener("input", () => { anchor = null; render(true); });
    $("#window-scope").addEventListener("change", () => {
      const scope = $("#window-scope").value || "all";
      if (siteFilter !== "all" && (!siteFilter || !tabs.some((tab) =>
        (scope === "all" || String(tab.windowId) === scope) && safeFor(tab).host === siteFilter))) {
        siteFilter = "all"; siteCandidate = "all";
      }
      changeFilter();
    });
    $("#sort-order").addEventListener("change", changeFilter);
    const sitePicker = $("#site-picker"), siteQuery = $("#site-filter-query"), siteSelect = $("#site-filter");
    const finishSitePicker = (apply, restoreFocus) => {
      if (apply && siteCandidate) siteFilter = siteCandidate;
      else siteCandidate = siteFilter;
      sitePicker.open = false; siteQuery.value = "";
      if (apply) changeFilter(); else filterSiteOptions();
      if (restoreFocus) sitePicker.querySelector("summary").focus({ preventScroll: true });
    };
    sitePicker.addEventListener("toggle", () => {
      if (globalThis.document !== sitePicker.ownerDocument) return;
      if (sitePicker.open) {
        siteCandidate = siteFilter; filterSiteOptions();
        siteQuery.focus({ preventScroll: true });
      } else {
        siteCandidate = siteFilter; siteQuery.value = ""; filterSiteOptions();
      }
    });
    siteQuery.addEventListener("input", filterSiteOptions);
    siteQuery.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault(); siteSelect.focus({ preventScroll: true });
      } else if (event.key === "Enter" && siteCandidate) {
        event.preventDefault(); finishSitePicker(true, true);
      }
    });
    siteSelect.addEventListener("keydown", (event) => {
      if (!sitePicker.open || event.isComposing || event.keyCode === 229) return;
      if (["Enter", " "].includes(event.key) && siteCandidate) { event.preventDefault(); finishSitePicker(true, true); }
      else if (["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"].includes(event.key)) {
        event.preventDefault(); moveSiteCandidate(event.key);
      } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        siteTypeahead += event.key.toLocaleLowerCase();
        clearTimeout(siteTypeaheadTimer); siteTypeaheadTimer = setTimeout(() => { siteTypeahead = ""; }, 700);
        const match = [...siteSelect.querySelectorAll('[role="option"]')].find((row) => row.dataset.value.toLocaleLowerCase().startsWith(siteTypeahead));
        if (match) { siteCandidate = match.dataset.value; filterSiteOptions(); siteSelect.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" }); }
      }
    });
    sitePicker.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !sitePicker.open || event.isComposing || event.keyCode === 229) return;
      event.preventDefault(); finishSitePicker(false, true);
    });
    document.addEventListener("pointerdown", (event) => {
      if (sitePicker.open && !sitePicker.contains(event.target)) finishSitePicker(false, false);
    });
    sitePicker.addEventListener("focusout", () => {
      setTimeout(() => { if (globalThis.document === sitePicker.ownerDocument && sitePicker.open && !sitePicker.contains(document.activeElement)) finishSitePicker(false, false); }, 0);
    });
    siteSelect.addEventListener("click", (event) => {
      const option = event.target.closest('[role="option"]');
      if (!option || !siteSelect.contains(option)) return;
      siteCandidate = option.dataset.value; finishSitePicker(true, true);
    });
    for (const key of ["window", "site"]) $(`#group-${key}`).addEventListener("click", () => { grouping = key; changeFilter(); });
    for (const key of ["all", "duplicates", "similar"]) $(`#view-${key}`).addEventListener("click", () => { view = key; changeFilter(); });
    for (const button of document.querySelectorAll(".tab-list-organize-actions [data-organize]")) {
      button.addEventListener("click", () => organize(button.dataset.organize));
    }
    $("#review-duplicates").addEventListener("click", () => organize("closeDuplicates"));
    $("#undo-tab-mute").addEventListener("click", () => organize("undo"));
    $("#status-filters").addEventListener("click", (event) => {
      const key = event.target.dataset.status; if (!key) return;
      activeFilters.has(key) ? activeFilters.delete(key) : activeFilters.add(key); changeFilter();
    });
    $("#clear-filters").addEventListener("click", () => {
      $("#query").value = ""; $("#window-scope").value = "all"; siteFilter = "all"; siteCandidate = "all";
      $("#sort-order").value = "default"; view = "all"; activeFilters.clear(); changeFilter();
      $("#query").focus({ preventScroll: true });
    });
    $("#copy-formats").addEventListener("click", (event) => { if (event.target.dataset.format) savePreferences("batch", { format: event.target.dataset.format }); });
    $("#strip-tracking").addEventListener("change", (event) => savePreferences("batch", { stripTracking: event.target.checked }));
    $("#copy-tab-links").addEventListener("click", () => withScope((items) => copyItems(items, false), "copy"));
    $("#preview-tab-links").addEventListener("click", () => withScope((items) => copyItems(items, true), "preview"));
    $("#search-selected-tabs").addEventListener("click", () => withScope(searchItems, "search"));
    $("#convert-selected-tabs").addEventListener("click", () => withScope(convertItems, "convert"));
    $("#scope-dialog").addEventListener("change", updateScopeContinue);
    $("#scope-close").addEventListener("click", () => finishScope(null));
    $("#scope-cancel").addEventListener("click", () => finishScope(null));
    $("#scope-continue").addEventListener("click", () => {
      if (!scopeRefresh && !$("#scope-continue").disabled) finishScope($("#scope-dialog").querySelector(":checked").value);
    });
    $("#scope-dialog").addEventListener("cancel", (event) => { event.preventDefault(); finishScope(null); });
    $("#search-unavailable-cancel").addEventListener("click", () => finishSearchConfirm(false));
    $("#search-unavailable-continue").addEventListener("click", () => finishSearchConfirm(true));
    $("#search-unavailable-dialog").addEventListener("cancel", (event) => { event.preventDefault(); finishSearchConfirm(false); });
    $("#markdown-batch-scope").addEventListener("change", previewMarkdown);
    const clearMarkdown = () => {
      if (markdownGuard) { markdownGuard.changed = true; markdownGuard.cancel(); }
      markdownRevision++; markdownGuard = null; markdownItems = [];
      $("#markdown-batch-start").disabled = true;
      $("#markdown-batch-preview").replaceChildren();
    };
    $("#markdown-batch-cancel").addEventListener("click", () => { clearMarkdown(); $("#markdown-batch-dialog").close(); });
    $("#markdown-batch-dialog").addEventListener("cancel", clearMarkdown);
    $("#markdown-batch-start").addEventListener("click", async () => {
      const guard = markdownGuard, items = markdownItems, localRevision = markdownRevision;
      if (!guard || !$("#markdown-batch-dialog").open || $("#markdown-batch-start").disabled) return;
      $("#markdown-batch-start").disabled = true;
      try {
        const latest = await scopeWait(revalidate(items, true, guard), guard);
        if (!latest || !await scopeReady(guard) || localRevision !== markdownRevision) return;
        if (latest.some((item) => item.invalid) || !sameSelection(items)) { $("#markdown-batch-status").textContent = message("tabManageChanged"); return; }
        const result = await scopeWait(api.runtime.sendMessage({ handler: "browserToolbox.markdownBatch", action: "start" }), guard);
        if (!await scopeReady(guard) || localRevision !== markdownRevision) return;
        if (!result?.ok) throw new Error(result?.code || "BATCH_UNAVAILABLE");
        clearMarkdown(); $("#markdown-batch-dialog").close(); status(message("markdownBatchStarted"));
      } catch (error) { $("#markdown-batch-status").textContent = message(error.message === "SOURCE_CHANGED" ? "markdownSelectionChanged" : "markdownBatchStartFailed"); }
    });
  }
  function newCopyInstances(singlePreferences) {
    return {
      singlePreferences,
      batch: makeCopy({ scope: "batch", incognito: context.incognito, onPreferences: (patch) => savePreferences("batch", patch, true) }),
      single: makeCopy({ scope: "single", incognito: context.incognito, onPreferences: (patch) => savePreferences("single", patch, true) }),
    };
  }
  function loseContext() {
    contextRevision++; revision++; clearTimeout(timer); timer = null; context = null; originAlive = false;
    clearPrivateState(); status(message("tabManageContextUnavailable")); render();
  }
  async function restoreContext(windowId) {
    const expected = ++contextRevision;
    try {
      const current = await api.tabs.get(ownTabId);
      if (expected !== contextRevision || destroyed || current?.id !== ownTabId || current.hidden === true ||
          current.windowId !== windowId || typeof current.incognito !== "boolean") return;
      const [batch, single] = await Promise.all([
        loadLinkPreferences("batch", current.incognito), loadLinkPreferences("single", current.incognito),
      ]);
      if (expected !== contextRevision || destroyed) return;
      context = { tabId: current.id, windowId: current.windowId, incognito: current.incognito };
      preferences = batch; single.stripTracking = batch.stripTracking; copy = newCopyInstances(single); status("");
      await refreshTabs(++revision);
    } catch (_) { if (expected === contextRevision) { status(message("tabManageContextUnavailable")); render(); } }
  }
  function installBrowserEvents() {
    api.tabs.onCreated?.addListener((tab) => {
      if (view !== "all") {
        if (!tab || !visible(tab) || tab.pendingUrl || tab.status === "loading") { queueRefresh(true); return; }
        applyScopeTab(tab, true);
      }
      scheduleRefresh();
    });
    api.tabs.onMoved?.addListener(scheduleRefresh);
    api.tabs.onActivated?.addListener(scheduleRefresh);
    api.tabs.onRemoved?.addListener((id, info) => {
      if (id === ownTabId) loseContext();
      else if (info?.isWindowClosing && Number.isInteger(info.windowId)) removeWindow(info.windowId);
      else { navigating.delete(id); purgeTab(id, true, "closed"); scheduleRefresh(); }
    });
    api.tabs.onDetached?.addListener((id) => {
      if (id === ownTabId) loseContext();
      else {
        const host = navigating.get(id)?.site || (tabsById.has(id) ? safeFor(tabsById.get(id)).host : "");
        redactUnavailableSite(host, tabs.filter((tab) => tab.id !== id));
        navigating.delete(id); purgeTab(id); scheduleRefresh();
      }
    });
    api.tabs.onAttached?.addListener((id, info) => {
      if (id === ownTabId) { loseContext(); void restoreContext(info?.newWindowId); }
      else {
        const host = navigating.get(id)?.site || (tabsById.has(id) ? safeFor(tabsById.get(id)).host : "");
        redactUnavailableSite(host, tabs.filter((tab) => tab.id !== id));
        navigating.delete(id); purgeTab(id); if (view !== "all") queueRefresh(true); else scheduleRefresh();
      }
    });
    api.tabs.onReplaced?.addListener((added, removed) => {
      const host = navigating.get(removed)?.site || (tabsById.has(removed) ? safeFor(tabsById.get(removed)).host : "");
      redactUnavailableSite(host, tabs.filter((tab) => tab.id !== removed));
      navigating.delete(removed); purgeTab(removed); invalidateTab(added, true);
      if (view !== "all") queueRefresh(true); else scheduleRefresh();
    });
    api.tabs.onUpdated?.addListener((id, change, tab) => {
      if (id === ownTabId) {
        // 管理页自身不在列表内。只处理可能改变隐私边界的事件，忽略自身标题和加载进度。
        if ("windowId" in change || "incognito" in change || change.hidden === true || tab?.hidden === true ||
            context && (Number.isInteger(tab?.windowId) && tab.windowId !== context.windowId ||
              typeof tab?.incognito === "boolean" && tab.incognito !== context.incognito)) loseContext();
        return;
      }
      const known = tabsById.get(id), pending = navigating.get(id);
      const previousWindow = known?.windowId ?? pending?.windowId;
      if ((known || pending) && (change.hidden === true || typeof change.incognito === "boolean" && change.incognito !== context?.incognito ||
          Number.isInteger(change.windowId) && change.windowId !== previousWindow || tab && !visible(tab))) {
        const host = pending?.site || (known ? safeFor(known).host : "");
        redactUnavailableSite(host, tabs.filter((item) => item.id !== id));
        navigating.delete(id);
        purgeTab(id); scheduleRefresh(); return;
      }
      // 增量通知可能只提到标题，随附的完整快照却已经开始了导航。
      const loading = change.status === "loading" || tab?.status === "loading" || Boolean(tab?.pendingUrl);
      const navigationChanged = "url" in change || "pendingUrl" in change || change.status === "loading" ||
        (known && !pending && (loading || tab?.url != null && tab.url !== known.url));
      let previousDisplay;
      if (navigationChanged) {
        if (known || selected.has(id)) invalidateNavigation(id, "url" in change ? "navigated" : "invalid", { tab });
      } else if ("title" in change) {
        const previous = safeCache.get(id);
        if (known && previous && previous.title === known.title && previous.url === known.url &&
            known.splitViewId === tab?.splitViewId && known.lastAccessed === tab?.lastAccessed) previousDisplay = previous.safe;
        safeCache.delete(id);
        if (selected.has(id) || activeCopy?.ids.has(id) || markdownItems.some((item) => item.tabId === id)) invalidateOutput();
      }
      // 合入对象前核对原通知，避免展开快照后由回调编号和增量标题掩盖冲突。
      const justTitle = !navigationChanged && Object.keys(change).length === 1 && "title" in change;
      const titleOnly = justTitle &&
        (loading || known && tab && ["windowId", "incognito", "hidden", "url", "pendingUrl", "status", "cookieStoreId",
          "pinned", "audible", "discarded", "groupId", "active", "index"].every((field) => known[field] === tab[field]) &&
          known.mutedInfo?.muted === tab.mutedInfo?.muted);
      if (justTitle && !loading) {
        const moved = known && !pending && tab?.id === id &&
          (known.windowId !== tab.windowId || known.cookieStoreId !== tab.cookieStoreId);
        if (!tab || tab.id !== id || typeof change.title !== "string" || tab.title !== change.title || moved ||
            known && (known.id !== id || !pending && known.url !== tab.url)) {
          // 不采信冲突的标题。已知换窗或容器变化仍须撤销原授权并复核范围。
          if (moved) { invalidateTab(id); checkScopeGuard(); organizer?.sync(); }
          organizer?.invalidatePreviewTitle(id);
          queueRefresh(view !== "all" && !known && (!tab || !visible(tab)), titleOnly);
          return;
        }
      }
      if (navigating.has(id) && !loading && tab && visible(tab)) navigating.delete(id);
      if (titleOnly && !loading) titleRevisions.set(id, ++titleRevision);
      const fields = ["audible", "mutedInfo", "pinned", "discarded", "groupId", "title", "cookieStoreId", "status",
        "splitViewId", "autoDiscardable", "active", "sharingState"];
      // 导航先到时，后续完成通知可能只带状态。不可把随附的原始字段写回空占位行。
      if (!navigationChanged && !loading && known && known.status !== "loading" &&
          fields.some((field) => field in change) && tabsById.get(id) === known) {
        const current = { ...known, ...tab, ...change, id };
        const affectsFilter = ("title" in change && Boolean($("#query").value.trim())) ||
          [...activeFilters].some((key) => (key === "muted" ? "mutedInfo" : key === "grouped" ? "groupId" : key) in change) ||
          view !== "all" && ("cookieStoreId" in change || "status" in change);
        applyScopeTab(current, affectsFilter);
      } else if (!loading && !known && view !== "all" && tab && visible(tab)) {
        applyScopeTab(tab, true);
      }
      if (view !== "all" && (navigationChanged || !known && (!tab || !visible(tab)))) queueRefresh(true);
      else queueRefresh(false, titleOnly);
      if (titleOnly && !loading && !pending && previousDisplay && tabsById.get(id) === known) updateRowTitle(known, previousDisplay);
    });
    for (const name of ["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated"]) {
      api.webNavigation?.[name]?.addListener?.((details) => {
        if (details.frameId !== 0 || details.tabId === context?.tabId) return;
        if (tabsById.has(details.tabId) || selected.has(details.tabId) || activeCopy?.items.some((item) => item.tabId === details.tabId)) {
          invalidateNavigation(details.tabId, name === "onBeforeNavigate" ? "invalid" : "navigated", { navigation: details });
        }
        if (view !== "all") queueRefresh(true); else scheduleRefresh();
      });
    }
    api.webNavigation?.onErrorOccurred?.addListener?.((details) => {
      if (details.frameId === 0 && navigating.has(details.tabId)) scheduleRefresh();
    });
    api.windows?.onRemoved?.addListener?.(removeWindow);
    window.addEventListener("blur", () => { originAlive = false; if (originId != null) { originId = null; render(); } });
    window.addEventListener("pagehide", () => {
      destroyed = true; clearTimeout(timer); copy?.batch.destroy(); copy?.single.destroy(); clearPrivateState(); render();
    }, { once: true });
  }
  async function initialize(appearanceReady) {
    // 片段只决定初始视图，先消费再读取标签。刷新或后退不会重复打开工作区。
    const pageView = document.defaultView;
    const initialView = pageView.location?.hash;
    const management = initialView === "#duplicates" || initialView === "#workspace";
    if (management) pageView.history.replaceState(null, "", pageView.location.pathname + pageView.location.search);
    if (initialView === "#duplicates") view = "duplicates";
    installInteractions();
    installBrowserEvents();
    let current;
    try { current = await api.tabs.getCurrent(); } catch (_) { current = null; }
    if (destroyed) return;
    if (!Number.isInteger(current?.id) || !Number.isInteger(current?.windowId) || typeof current.incognito !== "boolean" || current.hidden === true) {
      await appearanceReady;
      status(message("tabManageContextUnavailable")); render(); return;
    }
    ownTabId = current.id;
    context = { tabId: current.id, windowId: current.windowId, incognito: current.incognito };
    const initialContextRevision = ++contextRevision;
    // 先确认本页隐私环境，再读取复制偏好。独立的语言和主题读取可以同时进行。
    const saved = await Promise.all([
      loadLinkPreferences("batch", context.incognito), loadLinkPreferences("single", context.incognito),
    ]).catch(() => null);
    await appearanceReady;
    if (initialContextRevision !== contextRevision || !context || destroyed) return;
    if (saved) {
      const [batch, single] = saved;
      preferences = batch;
      single.stripTracking = batch.stripTracking;
      copy = newCopyInstances(single);
    } else {
      copy = newCopyInstances({ format: "markdown", stripTracking: false });
      status(message("tabManagePreferenceSaveFailed"));
    }
    // 来源只从后台领取一次；失焦、来源变化或领取失败时不作推测。
    const originReceipt = management ? null :
      api.runtime.sendMessage({ handler: "browserToolbox.tabListOrigin" }).catch(() => null);
    if (initialView === "#workspace") pendingWorkspaceContext = context;
    await refreshTabs(++revision);
    const result = await originReceipt;
    if (result?.ok && Number.isInteger(result.tabId) && !destroyed && context && originAlive) {
      const tab = tabsById.get(result.tabId);
      if (tab && visible(tab) && tab.windowId === context.windowId && generation(tab.id) === 0) {
        originId = result.tabId; render();
      }
    }
  }
  return { initialize };
}

globalThis.BrowserToolboxTabListPage = Object.freeze({ filterTabs });
async function applyAppearance() {
  // 管理页只读取展示偏好，沿用存储适配层的本机与同步优先级，共用一次设置快照。
  const settings = await Promise.race([
    globalThis.BrowserToolboxSettingsStorageInstance.readSettings().catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 500)),
  ]);
  const general = settings?.value?.general;
  if (general?.language) BrowserToolboxI18n.setLocale(general.language);
  BrowserToolboxI18n.apply(document);
  if (settings) globalThis.BrowserToolboxTheme?.applyTheme?.(general?.theme, document);
  else await globalThis.BrowserToolboxTheme?.applyStoredTheme?.(document);
  globalThis.BrowserToolboxTheme?.watchTheme?.(document);
}
globalThis.document?.addEventListener?.("DOMContentLoaded", async () => {
  await createPage(chrome).initialize(applyAppearance());
});
