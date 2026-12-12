import "../lib/browser_toolbox/value_utils.js";
import "../lib/browser_toolbox/tools/tool_contract.js";
import "../lib/browser_toolbox/tools/tool_registry.js";
import "../lib/browser_toolbox/tools/tool_registry_validator.js";
import "../lib/browser_toolbox/settings_schema.js";
import "../lib/browser_toolbox/regex_safety.js";
import "../lib/browser_toolbox/module_registry.js";
import "../lib/browser_toolbox/settings_validator.js";
import "../lib/browser_toolbox/site_rule_matcher.js";
import "../lib/browser_toolbox/settings_policy.js";
import "../background_scripts/browser_toolbox/settings_migrations.js";
import "../background_scripts/browser_toolbox/settings_storage.js";
import "../background_scripts/browser_toolbox/vimium_settings_adapter.js";
import "../background_scripts/browser_toolbox/settings_repository.js";

// 标签页列表只使用 tabs API，不申请 management 权限，也不保存标签历史。
(function () {
  const LOCALE_READ_TIMEOUT_MS = 500;
  const TAB_REFRESH_DELAY_MS = 50;
  let tabs = [];
  let refreshRevision = 0;
  let refreshTimer;
  let currentContextIncognito = null;
  const selected = new Map();
  const message = (key) => globalThis.BrowserToolboxI18n?.message(key) || key;

  function fuzzyScore(text, query) {
    const normalizedText = text.toLowerCase();
    const normalizedQuery = query.toLowerCase();
    let index = 0;
    for (const char of normalizedQuery) {
      index = normalizedText.indexOf(char, index);
      if (index < 0) return Number.NEGATIVE_INFINITY;
      index++;
    }
    return normalizedQuery.length * 10 - index;
  }

  function score(tab, query) {
    if (!query) return 0;
    const candidates = [];
    let parsedUrl;
    try {
      parsedUrl = tab.url ? new URL(tab.url) : null;
    } catch (_) {
      parsedUrl = null;
    }
    const isExtensionUrl = parsedUrl?.protocol.endsWith("-extension:");
    // 某些浏览器会把扩展 URL 临时暴露为标题，不能把其中的随机 ID当作搜索文本。
    if (!isExtensionUrl || tab.title !== tab.url) candidates.push(tab.title || "");
    if (parsedUrl) {
      const url = parsedUrl;
      // 扩展 ID 是随机值，不应参与用户搜索；普通网页再按 URL 组件分别匹配。
      if (!isExtensionUrl) {
        candidates.push(url.hostname);
        if (/[/:?#]/.test(query)) {
          const path = url.pathname + url.search + url.hash;
          candidates.push(url.href, url.host + path, path);
        }
      }
      candidates.push(url.pathname, url.search, url.hash);
    } else if (tab.url) {
      candidates.push(tab.url);
    }
    return Math.max(...candidates.map((text) => fuzzyScore(text, query)));
  }

  function filterTabs(value, query) {
    const normalizedQuery = String(query || "").trim();
    return value.map((tab) => ({ tab, score: score(tab, normalizedQuery) }))
      .filter((item) => Number.isFinite(item.score))
      .sort((a, b) => b.score - a.score || a.tab.index - b.tab.index)
      .map(({ tab }) => tab);
  }

  // 标签页搜索算法独立暴露给性能回归和页面测试；真实标签数据仍只来自 tabs API。
  function selectedTabSnapshot(tab) {
    return { tabId: tab.id, windowId: tab.windowId, url: tab.url || "", title: tab.title || "", incognito: tab.incognito === true };
  }

  function eligibleTab(tab, incognito) {
    if (typeof incognito !== "boolean" || Boolean(tab.incognito) !== incognito) return false;
    try { return ["http:", "https:"].includes(new URL(tab.url).protocol); } catch (_) { return false; }
  }

  // 链接清单保留普通参数；识别出的凭据、会话及签名不会进入剪贴板。
  function cleanListUrl(raw) {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("RESTRICTED_PAGE");
    let changed = Boolean(url.username || url.password);
    url.username = ""; url.password = "";
    const sensitive = /(?:^|[-_])(?:token|secret|password|passwd|authorization|auth|api[-_]?key|access[-_]?key|private[-_]?key|credential|signature|sig|session|jwt|code|state|key|sid)(?:$|[-_])/i;
    const opaque = (value) => /(?:^|\.)eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+/.test(value) ||
      /^[A-Za-z0-9_~+=-]{48,}$/.test(value);
    for (const [key, value] of [...url.searchParams]) {
      if (sensitive.test(key) || opaque(value)) { url.searchParams.delete(key); changed = true; }
    }
    const fragment = url.hash.slice(1);
    const fragmentParams = new URLSearchParams(fragment.includes("?") ? fragment.split("?").slice(1).join("?") : fragment);
    if (fragment && (sensitive.test(fragment.split(/[=&]/)[0]) || opaque(fragment) ||
      [...fragmentParams].some(([key, value]) => sensitive.test(key) || opaque(value)))) {
      url.hash = ""; changed = true;
    }
    if (url.pathname.split("/").some((part) => opaque(part))) throw new Error("SENSITIVE_PATH");
    return { url: url.href, changed };
  }

  function formatTabLinks(items) {
    return items.map((item) => {
      const safe = cleanListUrl(item.url);
      const title = (item.title || safe.url).split(item.url).join(safe.url);
      return `${title}\n${safe.url}`;
    }).join("\n\n");
  }

  const tabListApi = Object.freeze({ fuzzyScore, score, filterTabs, selectedTabSnapshot, eligibleTab, cleanListUrl, formatTabLinks });
  globalThis.BrowserToolboxTabList = tabListApi;

  function render() {
    const query = document.querySelector("#query");
    const list = document.querySelector("#tabs");
    const active = document.activeElement;
    const focusedId = list.contains(active) ? active.dataset.tabId : undefined;
    const focusedKind = active?.type === "checkbox" ? "checkbox" : "button";
    const rows = document.createDocumentFragment();
    let focusedControl;
    const visibleTabs = filterTabs(tabs, query.value);
    for (const tab of visibleTabs) {
      const item = document.createElement("li");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.tabId = String(tab.id);
      checkbox.checked = selected.has(tab.id);
      checkbox.disabled = !eligibleTab(tab, currentContextIncognito);
      if (checkbox.disabled) checkbox.title = message("markdownTabNotSelectable");
      checkbox.setAttribute("aria-label", `${message("markdownSelectTab")}: ${tab.title || tab.url || message("untitledTab")}`);
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.tabId = String(tab.id);
      button.textContent = (tab.pinned ? "📌 " : "") +
        (tab.title || tab.url || message("untitledTab"));
      if (button.dataset.tabId === focusedId) focusedControl = focusedKind === "checkbox" ? checkbox : button;
      item.append(checkbox, button);
      rows.appendChild(item);
    }
    list.replaceChildren(rows);
    if (focusedId != null) (focusedControl || query).focus({ preventScroll: true });
    const selectedList = document.querySelector("#selected-tabs");
    selectedList.replaceChildren();
    for (const item of selected.values()) {
      const row = document.createElement("li");
      const label = document.createElement("span");
      const actual = tabs.find((tab) => tab.id === item.tabId);
      const changed = !actual || actual.url !== item.url || actual.title !== item.title ||
        actual.windowId !== item.windowId || Boolean(actual.incognito) !== item.incognito;
      label.textContent = `${item.title || message("untitledTab")} — ${item.url}${changed ? ` (${message("markdownSelectionChanged")})` : ""}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.dataset.removeTabId = String(item.tabId);
      remove.textContent = message("markdownRemoveSelected");
      remove.setAttribute("aria-label", `${message("markdownRemoveSelected")}: ${item.title || item.url}`);
      row.append(label, remove);
      selectedList.append(row);
    }
    const visibleIds = new Set(visibleTabs.map((tab) => tab.id));
    const hidden = [...selected.keys()].filter((id) => !visibleIds.has(id)).length;
    document.querySelector("#selected-tabs-count").textContent =
      `${message("markdownSelectedCount")}: ${selected.size} · ${message("markdownHiddenSelected")}: ${hidden}`;
    document.querySelector("#copy-tab-links").disabled = selected.size === 0;
    document.querySelector("#convert-selected-tabs").disabled = selected.size === 0 || selected.size > 20;
  }

  function installBatchInteractions(list) {
    const status = document.querySelector("#tab-list-status");
    const dialog = document.querySelector("#markdown-batch-dialog");
    const scope = document.querySelector("#markdown-batch-scope");
    const previewList = document.querySelector("#markdown-batch-preview");
    const dialogStatus = document.querySelector("#markdown-batch-status");
    const start = document.querySelector("#markdown-batch-start");
    let previewRevision = 0;
    list.addEventListener("change", (event) => {
      const input = event.target;
      if (input?.type !== "checkbox" || !input.dataset.tabId) return;
      const tab = tabs.find((item) => String(item.id) === input.dataset.tabId);
      if (!tab || !eligibleTab(tab, currentContextIncognito)) { input.checked = false; return; }
      if (input.checked) selected.set(tab.id, selectedTabSnapshot(tab));
      else selected.delete(tab.id);
      status.textContent = selected.size > 20 ? message("markdownBatchLimit") : "";
      render();
    });
    document.querySelector("#selected-tabs").addEventListener("click", (event) => {
      const id = event.target?.dataset?.removeTabId;
      if (id == null) return;
      selected.delete(Number(id));
      status.textContent = "";
      render();
    });
    document.querySelector("#copy-tab-links").addEventListener("click", async () => {
      try {
        const items = [...selected.values()];
        const redacted = items.some((item) => cleanListUrl(item.url).changed);
        await navigator.clipboard.writeText(formatTabLinks(items));
        status.textContent = message(redacted ? "markdownLinksRedacted" : "markdownLinksCopied");
      } catch (failure) {
        status.textContent = message(failure?.message === "SENSITIVE_PATH"
          ? "markdownSensitiveLinkBlocked" : "markdownLinksCopyFailed");
      }
    });
    const preview = async () => {
      const revision = ++previewRevision;
      start.disabled = true;
      dialogStatus.textContent = message("markdownBatchChecking");
      previewList.replaceChildren();
      try {
        const result = await chrome.runtime.sendMessage({
          handler: "browserToolbox.markdownBatch", action: "preview",
          items: [...selected.values()], scope: scope.value,
        });
        if (revision !== previewRevision) return;
        if (!result?.ok || !Array.isArray(result.items)) throw new Error(result?.code || "BATCH_UNAVAILABLE");
        for (const item of result.items) {
          const row = document.createElement("li");
          let host = "";
          try { host = new URL(item.url).host; } catch (_) { /* 无效来源会由后台拒绝。 */ }
          const reason = item.code === "SOURCE_CHANGED" ? message("markdownSelectionChanged")
            : item.code ? message("markdownBatchUnavailable") : "";
          row.textContent = `${item.title || item.url} — ${host || item.url}${reason ? ` (${reason})` : ""}`;
          previewList.append(row);
        }
        dialogStatus.textContent = `${message("markdownSelectedCount")}: ${result.items.length}`;
        start.disabled = result.items.length === 0 || result.items.length > 20 ||
          result.items.some((item) => item.code === "SOURCE_CHANGED");
      } catch (_) {
        if (revision !== previewRevision) return;
        dialogStatus.textContent = message("markdownBatchPreviewFailed");
      }
    };
    document.querySelector("#convert-selected-tabs").addEventListener("click", () => {
      dialog.showModal();
      preview();
    });
    scope.addEventListener("change", preview);
    document.querySelector("#markdown-batch-cancel").addEventListener("click", () => {
      previewRevision++;
      dialog.close();
    });
    dialog.addEventListener("cancel", () => { previewRevision++; });
    start.addEventListener("click", async () => {
      start.disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({ handler: "browserToolbox.markdownBatch", action: "start" });
        if (!result?.ok) throw new Error(result?.code || "BATCH_UNAVAILABLE");
        dialog.close();
        status.textContent = message("markdownBatchStarted");
      } catch (failure) {
        dialogStatus.textContent = message(failure?.message === "SOURCE_CHANGED"
          ? "markdownSelectionChanged" : "markdownBatchStartFailed");
      }
    });
  }

  async function refreshTabs(revision) {
    const updated = await chrome.tabs.query({}).catch(() => null);
    // 浏览器事件可能在查询期间到达，只用最新一轮的结果更新列表。
    if (updated && revision === refreshRevision) {
      tabs = updated;
      render();
    }
  }

  function scheduleRefresh() {
    const revision = ++refreshRevision;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => refreshTabs(revision), TAB_REFRESH_DELAY_MS);
  }

  function tabFromEvent(event, list) {
    const button = event.target?.closest?.("button[data-tab-id]");
    if (!button || !list.contains(button)) return null;
    return tabs.find((tab) => String(tab.id) === button.dataset.tabId) || null;
  }

  function installListInteractions(list) {
    // 列表使用事件委托，避免标签数量增长时为每个按钮创建长期闭包监听器。
    list.addEventListener("click", async (event) => {
      const tab = tabFromEvent(event, list);
      if (!tab) return;
      try {
        const active = await chrome.tabs.update(tab.id, { active: true });
        if (active?.windowId != null) await chrome.windows.update(active.windowId, { focused: true });
        window.close();
      } catch (_) {
        scheduleRefresh();
      }
    });
    list.addEventListener("auxclick", async (event) => {
      if (event.button !== 1) return;
      const tab = tabFromEvent(event, list);
      if (!tab) return;
      event.preventDefault();
      // 标签可能在点击前被其它窗口关闭，仍刷新一次列表。
      await chrome.tabs.remove(tab.id).catch(() => {});
      scheduleRefresh();
    });
  }

  globalThis.BrowserToolboxTabListPage = Object.freeze({ filterTabs, installListInteractions });

  globalThis.document?.addEventListener?.("DOMContentLoaded", async () => {
    const locale = await Promise.race([
      globalThis.BrowserToolboxSettingsRepositoryInstance.getStoredLocale().catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), LOCALE_READ_TIMEOUT_MS)),
    ]);
    // 语言偏好只是显示增强项；存储事件竞争或浏览器暂时变慢时，不能阻塞标签页列表。
    if (locale) BrowserToolboxI18n.setLocale(locale);
    BrowserToolboxI18n.apply(document);
    const currentTab = await chrome.tabs.getCurrent().catch(() => null);
    currentContextIncognito = typeof currentTab?.incognito === "boolean" ? currentTab.incognito : null;
    const list = document.querySelector("#tabs");
    installListInteractions(list);
    installBatchInteractions(list);
    document.querySelector("#query").addEventListener("input", render);
    for (const event of [
      chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onMoved,
      chrome.tabs.onAttached, chrome.tabs.onDetached, chrome.tabs.onReplaced,
    ]) event?.addListener(scheduleRefresh);
    chrome.tabs.onUpdated?.addListener((_id, change) => {
      if ("title" in change || "url" in change || "pinned" in change) scheduleRefresh();
    });
    await refreshTabs(++refreshRevision);
  });
})();
