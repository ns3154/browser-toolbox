// SPDX-License-Identifier: GPL-3.0-or-later
// 同一套交互供页内浮层、工具栏弹窗和已打开的旧地址使用。
import "../../lib/i18n.js";
import "../../lib/browser_toolbox/shared/theme.js";
import "../../lib/browser_toolbox/shared/value_utils.js";
import "../../lib/browser_toolbox/tools/tool_contract.js";
import "../../lib/browser_toolbox/tools/tool_registry.js";
import "../../lib/browser_toolbox/tools/tool_registry_validator.js";
import "../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../lib/browser_toolbox/protocol/command_center.js";
import "../settings/settings_sections.js";
import { capturePopupSource } from "../tab_full_text_search/popup_source.js";

const api = globalThis.BrowserToolboxCommandCenter;
const tools = globalThis.BrowserToolboxToolRegistry;
const i18n = globalThis.BrowserToolboxI18n;
const msg = (key) => i18n.message(key);
const shortcutKeys = {
  mouse: ["commandCenterMouseSettings", "commandCenterMouseSettingsDescription"],
  siteRules: ["commandCenterSiteRules", "commandCenterSiteRulesDescription"],
  toolsOverview: ["commandCenterToolSettings", "commandCenterToolSettingsDescription"],
};
const rangePrompts = {
  closeTabsOnLeft: "commandCenterConfirmLeft",
  closeTabsOnRight: "commandCenterConfirmRight",
  closeOtherTabs: "commandCenterConfirmOther",
};

// 只在面板初始化时捕获候选；后台仍以原生 POPUP 文档及标签身份复核。
export async function captureFullTextPopupSource(api = chrome, expectedTabId = null, onCaptured = null) {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    // 地址里的标签号只能缩小范围，不能为来源提供授权。
    if (Number.isInteger(expectedTabId) && tab?.id !== expectedTabId) {
      return { source: null, code: "SOURCE_CHANGED" };
    }
    const result = await capturePopupSource(tab, api);
    if (result.source && onCaptured) onCaptured(result.source, tab.url);
    return result;
  } catch (_) {
    return { source: null, code: "DOCUMENT_ID_UNAVAILABLE" };
  }
}

function settingsEntries() {
  const { GROUPS, SECTIONS } = globalThis.BrowserToolboxSettingsSections;
  return SECTIONS.map(({ id, labelKey, group, searchKeys }) => {
    const [titleKey, descriptionKey] = shortcutKeys[id] ||
      [labelKey, GROUPS.find((item) => item.id === group).labelKey];
    return {
      id: id === "toolsOverview" ? "tools" : id,
      hash: `#${id}`,
      title: msg(titleKey),
      description: msg(descriptionKey),
      keywords: [id, msg(labelKey), ...searchKeys.map(msg)],
    };
  });
}

export function createCommandPanel(dismiss, onLayout = () => {}) {
  const byId = (name) => document.getElementById(`command-center-${name}`);
  const input = byId("search"), list = byId("results"), status = byId("status");
  const related = document.createElement("button");
  related.id = "command-center-related";
  related.type = "button";
  related.hidden = true;
  list.after(related);
  let expanded = false;
  related.addEventListener("click", () => {
    expanded = !expanded;
    render(filtered[index]?.id);
    input.focus();
  });
  const confirm = byId("confirm"), accept = byId("accept");
  let target, entries = [], filtered = [], index = 0, generation = 0;
  let commands, tabState, markdownBinding, smartSelectionInteractionId, smartSelectionAvailable;
  let pending, busy = false, composing = false, enabled = false, visible = false;
  let fullTextPopupSourceError = null;
  const send = (action, data = {}) =>
    chrome.runtime.sendMessage({
      handler: "browserToolbox.commandPanel",
      action,
      target,
      markdownBinding,
      smartSelectionInteractionId,
      smartSelectionAvailable,
      ...data,
    });
  const themeReady = BrowserToolboxTheme.applyStoredTheme(document);
  BrowserToolboxTheme.watchTheme(document);

  function select(next, scroll = false) {
    if (!filtered.length) return;
    const old = list.children[index];
    old?.classList.remove("selected");
    old?.setAttribute("aria-selected", "false");
    index = (next + filtered.length) % filtered.length;
    const item = list.children[index];
    item.setAttribute("aria-selected", "true");
    item.classList.add("selected");
    input.setAttribute("aria-activedescendant", item.id);
    if (scroll) {
      const box = item.getBoundingClientRect(), viewport = list.getBoundingClientRect();
      if (box.bottom > viewport.bottom) list.scrollTop += box.bottom - viewport.bottom;
      else if (box.top < viewport.top) list.scrollTop += box.top - viewport.top;
    }
  }

  function showStatus(message, show = false, error = false) {
    status.classList.toggle("browser-toolbox-visually-hidden", !show);
    status.classList.toggle("is-error", error);
    status.textContent = message;
  }

  function render(selectedId) {
    if (!visible) return;
    const available = enabled ? entries : entries.filter((item) => item.kind !== "tool");
    const sql = input.value.trim().toLowerCase() === "sql";
    const direct = api.searchEntries(available, input.value);
    const all = sql ? api.searchEntries(available, input.value, { includeRelated: true }) : direct;
    filtered = expanded ? all : direct;
    related.hidden = all.length === direct.length;
    related.textContent = msg("catalogRelated") + " " + (all.length - direct.length) + (expanded ? " ▴" : " ▾");
    related.setAttribute("aria-expanded", String(expanded));
    list.replaceChildren();
    list.scrollTop = 0;
    input.removeAttribute("aria-activedescendant");
    showStatus(filtered.length
      ? `${filtered.length} ${msg("commandCenterResultCount")}`
      : msg("commandCenterNoResults"), !filtered.length);
    const count = direct.filter((entry) => entry.kind === "tool").length;
    if (sql && (direct.length || all.length)) showStatus(msg("catalogToolCount").replace("{count}", String(count)), true);
    const query = input.value.trim();
    const match = query && new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    const items = document.createDocumentFragment();
    filtered.forEach((entry, i) => {
      const item = document.createElement("li");
      item.id = `command-center-option-${i}`;
      item.dataset.entryId = entry.id;
      item.dataset.entryIndex = String(i);
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", "false");
      const scope = document.createElement("span");
      scope.className = "source";
      scope.textContent = msg(sql && tools.SQL_PRIMARY.includes(entry.toolId)
        ? entry.toolId === "sql.restore" ? "catalogLogs" : "catalogWriting"
        : entry.scopeKey);
      if (sql && entry.kind === "tool") item.classList.add("bt-sql-tool");
      const title = document.createElement("span");
      title.className = "title";
      let offset = 0;
      for (const part of match ? entry.title.matchAll(match) : []) {
        const highlight = document.createElement("span");
        highlight.className = "match";
        highlight.textContent = part[0];
        title.append(entry.title.slice(offset, part.index), highlight);
        offset = part.index + part[0].length;
      }
      title.append(entry.title.slice(offset));
      const detail = document.createElement("span");
      detail.className = "bottom-half";
      detail.textContent = entry.description;
      item.title = [entry.title, entry.description].filter(Boolean).join("\n");
      item.append(scope, title, detail);
      items.append(item);
    });
    list.append(items);
    index = 0;
    select(Math.max(0, filtered.findIndex((entry) => entry.id === selectedId)));
    onLayout();
  }

  function confirmation(value) {
    pending = value;
    confirm.hidden = !value;
    list.hidden = Boolean(value);
    if (value) related.hidden = true;
    input.readOnly = Boolean(value);
    input.setAttribute("aria-expanded", String(!value));
    if (value) {
      input.removeAttribute("aria-activedescendant");
      const { entry, tabIds } = value;
      byId("prompt").textContent = tabIds
        ? msg(rangePrompts[entry.commandName]).replace("{count}", String(tabIds.length))
        : msg("commandCenterDangerousConfirm").replace("{command}", entry.title);
      accept.disabled = tabIds?.length === 0;
      (accept.disabled ? byId("cancel") : accept).focus({ preventScroll: true });
    } else {
      render(filtered[index]?.id);
      showStatus(`${filtered.length} ${msg("commandCenterResultCount")}`);
      input.focus({ preventScroll: true });
    }
    onLayout();
  }

  function fail(code, fullText = false) {
    const fullTextKey = {
      INCOGNITO_UNAVAILABLE: "tabFullTextIncognitoUnavailable",
      TOOLS_DISABLED: "tabFullTextDisabled",
      DISABLED: "tabFullTextDisabled",
      SOURCE_CHANGED: "tabFullTextEntrySourceChanged",
      RESTRICTED: "tabFullTextEntryRestricted",
      DOCUMENT_ID_UNAVAILABLE: "tabFullTextEntryRestricted",
      NO_SOURCE: "tabFullTextEntryRestricted",
    }[code];
    const key = fullText && fullTextKey ||
      (code === "NO_ACTIVE_TAB" || code === "STALE_DOCUMENT"
        ? "commandCenterTargetChanged" : "commandCenterExecuteFailed");
    showStatus(msg(key), true, true);
    onLayout();
  }

  async function run(entry, confirmed = false) {
    if (!entry || busy || !visible) return;
    const revision = generation;
    busy = true;
    try {
      if (entry.commandName === "BrowserToolbox.openTabFullTextSearch" && fullTextPopupSourceError) {
        return fail(fullTextPopupSourceError, true);
      }
      if (entry.dangerous && !confirmed) {
        let tabIds;
        if (rangePrompts[entry.commandName]) {
          const result = await send("preview", { commandName: entry.commandName });
          if (revision !== generation) return;
          if (!result?.ok) return fail(result?.code);
          tabIds = result.tabIds;
        }
        return confirmation({ entry, tabIds });
      }
      if (entry.kind === "setting") {
        const targetHash = entry.hash === "#toolsOverview"
          ? "?toolsTab=tools#toolsOverview"
          : entry.hash;
        await chrome.tabs.create({
          url: chrome.runtime.getURL(`pages/mouse_options.html${targetHash}`),
        });
      } else {
        const result = await send("execute", {
          commandName: entry.kind === "tool" ? "BrowserToolbox.openTool" : entry.commandName,
          toolId: entry.toolId,
          managementView: entry.managementView,
          desiredTabState: entry.desiredTabState,
          confirmedTabIds: confirmed ? pending?.tabIds : undefined,
        });
        if (revision !== generation) return;
        if (result?.code === "TAB_RANGE_CHANGED") {
          showStatus(msg("commandCenterScopeChanged"), true);
          return confirmation({ entry, tabIds: result.data.tabIds });
        }
        if (!result?.ok) {
          if (pending) confirmation(null);
          return fail(result?.message === "NO_ACTIVE_TAB" ? result.message : result?.code,
            entry.commandName === "BrowserToolbox.openTabFullTextSearch");
        }
      }
      if (revision === generation) close(entry.kind === "command" && !entry.interactive);
    } catch (_) {
      if (revision === generation) fail();
    } finally {
      if (revision === generation) busy = false;
    }
  }

  function reset() {
    chrome.tabs.onUpdated.removeListener(onTabUpdated);
    generation++;
    visible = busy = composing = false;
    pending = target = commands = tabState = markdownBinding = null;
    smartSelectionInteractionId = null;
    smartSelectionAvailable = false;
    fullTextPopupSourceError = null;
    expanded = false;
    related.hidden = true;
    entries = filtered = [];
    index = 0;
    input.value = "";
    input.readOnly = false;
    input.setAttribute("aria-expanded", "true");
    input.removeAttribute("aria-activedescendant");
    list.hidden = false;
    confirm.hidden = true;
    list.replaceChildren();
    byId("context").textContent = "";
    showStatus("");
  }

  function close(restore) {
    if (!visible) return;
    reset();
    dismiss(restore);
  }

  function updateEntries() {
    const selectedId = filtered[index]?.id;
    entries = api.createEntries({
      commands, tabState, tools: tools.list({ source: "command" }), settings: settingsEntries(), localize: msg,
    });
    if (!pending) render(selectedId);
  }

  function onTabUpdated(tabId, changes, tab) {
    if (tabId !== target?.tabId || !commands || !("pinned" in changes || "mutedInfo" in changes)) return;
    tabState = { pinned: tab.pinned, muted: tab.mutedInfo?.muted === true };
    updateEntries();
  }

  async function open(source, selection = {}, {
    fullTextPopupSource = null, fullTextPopupSourceError: captureError = null,
  } = {}) {
    reset();
    visible = true;
    fullTextPopupSourceError = fullTextPopupSource ? null : captureError;
    target = source;
    smartSelectionInteractionId = selection.interactionId || null;
    smartSelectionAvailable = selection.available === true;
    const revision = generation;
    input.focus({ preventScroll: true });
    try {
      const [result] = await Promise.all([
        send("open", { fullTextPopupSource }),
        i18n.applyStoredLocale(document),
        themeReady,
      ]);
      if (revision !== generation) return;
      i18n.apply(document);
      if (!result?.ok) return fail(result?.code);
      target = result.target;
      markdownBinding = result.markdownBinding || null;
      commands = result.commands;
      tabState = result.tabState;
      enabled = result.toolsEnabled;
      byId("context").textContent = result.title || msg("commandCenterNoTarget");
      if (target) {
        chrome.tabs.onUpdated.addListener(onTabUpdated);
        // 补读后台返回快照到挂上监听之间的变化。等待读取时到达的新事件优先。
        const initialState = tabState;
        const tab = await chrome.tabs.get(target.tabId).catch(() => null);
        if (revision !== generation) return;
        if (tab && tabState === initialState) tabState = { pinned: tab.pinned, muted: tab.mutedInfo?.muted === true };
      }
      updateEntries();
      // 从子页切到已缓存的 iframe 时，浏览器可能晚一拍才把焦点交给其文档。
      if (document.activeElement === document.body) input.focus({ preventScroll: true });
    } catch (_) {
      if (revision === generation) fail();
    }
  }

  input.addEventListener("input", () => { expanded = false; if (entries.length) render(); });
  input.addEventListener("compositionstart", () => composing = true);
  input.addEventListener("compositionend", () => composing = false);
  list.addEventListener("pointermove", (event) => {
    const item = event.target.closest("[data-entry-index]");
    if (item && (event.movementX || event.movementY)) select(Number(item.dataset.entryIndex));
  });
  list.addEventListener("mousedown", (event) => event.preventDefault());
  list.addEventListener("click", (event) => {
    const item = event.target.closest("[data-entry-index]");
    if (item) run(filtered[Number(item.dataset.entryIndex)]);
  });
  byId("close").addEventListener("click", () => close(true));
  byId("cancel").addEventListener("click", () => confirmation(null));
  accept.addEventListener("click", () => run(pending?.entry, true));
  document.addEventListener("keydown", (event) => {
    if (!visible || event.defaultPrevented || event.isComposing || composing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) pending ? confirmation(null) : close(true);
    } else if (!pending && event.target === input && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      select(index + (event.key === "ArrowDown" ? 1 : -1), true);
    } else if (event.key === "Enter" && (event.target === input || event.target === accept)) {
      event.preventDefault();
      if (!event.repeat) run(pending?.entry || filtered[index], Boolean(pending));
    }
  });
  globalThis.addEventListener("focus", async () => {
    if (!visible || pending) return;
    if (document.activeElement === document.body) input.focus({ preventScroll: true });
    if (!entries.length) return;
    const revision = generation;
    const result = await send("toolsEnabled").catch(() => null);
    if (revision !== generation || !result?.ok || enabled === result.enabled) return;
    enabled = result.enabled;
    render();
  });
  return { open, reset };
}
