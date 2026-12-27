import "../lib/utils.js";
import "../lib/dom_utils.js";
import "../lib/browser_toolbox/configuration_client.js";
import "../lib/settings.js";
import "../lib/i18n.js";
import "../lib/browser_toolbox/value_utils.js";
import "../lib/browser_toolbox/tools/tool_contract.js";
import "../lib/browser_toolbox/tools/tool_registry.js";
import "../lib/browser_toolbox/tools/tool_registry_validator.js";
import "../lib/browser_toolbox/tools/tool_icons.js";
import "../lib/browser_toolbox/command_invocation.js";
import "../lib/browser_toolbox/message_protocol.js";
import "../lib/browser_toolbox/settings_schema.js";
import "../lib/browser_toolbox/theme.js";
import "../lib/browser_toolbox/regex_safety.js";
import "../lib/browser_toolbox/module_registry.js";
import "../lib/browser_toolbox/settings_validator.js";
import "../lib/browser_toolbox/site_rule_matcher.js";
import "../lib/browser_toolbox/settings_policy.js";
import "../background_scripts/browser_toolbox/settings_migrations.js";
import "../background_scripts/browser_toolbox/settings_storage.js";
import "../background_scripts/browser_toolbox/vimium_settings_adapter.js";
import "../background_scripts/browser_toolbox/settings_repository.js";
import { capturePopupSource, connectPopupFocusProof } from "./tab_full_text_search/popup_source.js";
import { createActionLinks } from "./action_links.js";

import * as bgUtils from "../background_scripts/bg_utils.js";

const vimiumSettings = globalThis.BrowserToolboxVimiumSettingsAdapterInstance;
const moduleRegistry = globalThis.BrowserToolboxModuleRegistry;
const toolRegistry = globalThis.BrowserToolboxToolRegistry;

export const ActionPage = {
  async init() {
    // 先监听来源变化并发起查询，避免等待设置时把新活动页当成打开弹窗的来源。
    this.actionLinks?.destroy();
    const running = document.querySelector(".browser-toolbox-running");
    if (running) running.hidden = true;
    this.actionLinks = createActionLinks({
      api: chrome, documentRef: document, windowRef: globalThis.window,
      onSourceInvalidated: () => {
        if (running) running.hidden = true;
        const group = document.getElementById("page-actions");
        if (group) group.hidden = true;
      },
    });
    const initialTabs = chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    await this.loadLocalePreference();
    await globalThis.BrowserToolboxTheme?.applyStoredTheme?.(document);
    globalThis.BrowserToolboxTheme?.watchTheme?.(document);
    BrowserToolboxI18n.apply(document);
    this.renderIcons();
    this.initScrollBoundaries();
    const tabs = await initialTabs;
    const activeTab = tabs[0];
    await this.actionLinks.bind(activeTab);
    this.tabUrl = activeTab?.url || "";
    const fullText = await this.captureFullTextSource(activeTab);
    this.fullTextSource = fullText.source;
    this.fullTextSourceError = fullText.code;
    this.fullTextFocusProof?.close();
    this.fullTextFocusProof = fullText.source
      ? connectPopupFocusProof(fullText.source, activeTab.url)
      : null;
    await chrome.runtime.sendMessage({
      handler: "browserToolbox.markdownAction", action: "bind",
    }).catch(() => null);
    this.setStaticPageLinks();
    this.initUtilityControls(activeTab);
    this.initPageActions();
    await this.initToolControls(activeTab);
    await this.initSessionControls();

    const hideUI = () => {
      document.querySelector("#browser-toolbox-controls").style.display = "none";
      document.querySelector("#browser-toolbox-enhancement-summary").style.display = "none";
      document.querySelector("#browser-toolbox-open-help").disabled = true;
      if (running) running.hidden = true;
    };

    // In Firefox, prompt the user if they haven't enabled the "all hosts" permission. Vimium needs
    // this permission to work correctly, and as of 2023-11-06, Firefox does not grant this
    // permission without user consent, and doesn't make it clear that the user needs to do
    // anything. See #4348 for discussion, and https://stackoverflow.com/q/76083327 for
    // implementation notes.
    const permission = { origins: ["<all_urls>"] };
    if (bgUtils.isFirefox()) {
      const hasAllHostsPermission = await browser.permissions.contains(permission);
      if (!hasAllHostsPermission) {
        hideUI();
        document.querySelector("#grant-hosts-permission").addEventListener("click", async (e) => {
          browser.permissions.request(permission);
          // We close the action page because if the user clicks on this button once, clicks "deny"
          // on the browser's permissions dialog, and then clicks on the button a second time, the
          // browser permissions dialog will now be shown *under* the action page!
          globalThis.close();
        });
        document.querySelector("#firefox-missing-permissions-error").style.display = "block";
        return;
      }
    }

    if (!activeTab || !await this.isVimiumInstalledInTab(activeTab.id)) {
      hideUI();
      document.querySelector("#not-enabled-error").style.display = "block";
      return;
    }

    await this.initBrowserToolboxControls(activeTab);
  },

  async loadLocalePreference() {
    try {
      const locale = await globalThis.BrowserToolboxSettingsRepositoryInstance.getStoredLocale();
      BrowserToolboxI18n.setLocale(locale);
    } catch (_) {
      // 存储不可用时继续使用浏览器界面语言，不影响动作页打开。
    }
  },

  setStaticPageLinks() {
    const link = document.querySelector("#browser-toolbox-settings-link");
    if (link) link.href = chrome.runtime.getURL("pages/mouse_options.html");
  },

  renderIcons() {
    const iconFactory = globalThis.BrowserToolboxToolIcons;
    if (!iconFactory?.createIcon) return;
    for (const slot of document.querySelectorAll("[data-toolbox-icon]")) {
      const icon = iconFactory.createIcon(slot.dataset.toolboxIcon, {
        className: "browser-toolbox-ui-icon",
      });
      slot.replaceChildren(icon);
    }
  },

  initScrollBoundaries() {
    const scroller = document.scrollingElement || document.documentElement;
    const header = document.querySelector(".browser-toolbox-action-brand");
    const footer = document.querySelector(".browser-toolbox-action-footer");
    const shell = document.querySelector(".browser-toolbox-action-shell");
    if (!scroller || !header || !footer || !shell) return;
    const update = () => {
      const canScroll = scroller.scrollHeight > scroller.clientHeight + 1;
      header.classList.toggle("has-scroll-top", canScroll && scroller.scrollTop > 1);
      footer.classList.toggle(
        "has-scroll-bottom",
        canScroll && scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1,
      );
    };
    document.addEventListener("scroll", update, { passive: true });
    document.defaultView?.addEventListener("resize", update, { passive: true });
    if (globalThis.ResizeObserver) {
      const observer = new ResizeObserver(update);
      observer.observe(scroller);
      observer.observe(shell);
    }
    update();
  },

  initUtilityControls(activeTab) {
    // 工具和命令中心在浏览器受限页面也可打开，不依赖内容脚本是否已注入。
    document.querySelector("#browser-toolbox-open-command-center")?.addEventListener(
      "click",
      () => {
        const url = new URL(chrome.runtime.getURL("pages/command_center.html"));
        url.searchParams.set("popup", "1");
        if (activeTab?.id != null) url.searchParams.set("tabId", activeTab.id);
        location.assign(url);
      },
    );
    document.querySelector("#browser-toolbox-all-tools")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      const status = document.getElementById("browser-toolbox-footer-status");
      if (button.hasAttribute("aria-busy")) return;
      button.setAttribute("aria-busy", "true");
      status.hidden = true;
      try {
        await chrome.tabs.create({
          url: chrome.runtime.getURL("pages/mouse_options.html#toolsOverview"),
        });
        globalThis.close();
      } catch {
        status.textContent = BrowserToolboxI18n.message("actionPopupDirectoryOpenFailed");
        status.hidden = false;
        status.scrollIntoView?.({ block: "nearest" });
      } finally {
        button.removeAttribute("aria-busy");
      }
    });
    document.querySelector("#browser-toolbox-open-full-text-search")?.addEventListener(
      "click",
      async (event) => {
        const button = event.currentTarget;
        const status = document.querySelector("#browser-toolbox-action-status");
        button.disabled = true;
        if (status) status.hidden = true;
        try {
          if (this.fullTextSourceError) {
            throw Object.assign(new Error("SOURCE_UNAVAILABLE"), { code: this.fullTextSourceError });
          }
          if (this.fullTextFocusProof && !this.fullTextFocusProof.connected &&
            !this.fullTextFocusProof.reconnectAllowed) {
            throw Object.assign(new Error("SOURCE_CHANGED"), { code: "SOURCE_CHANGED" });
          }
          if (this.fullTextSource && !this.fullTextFocusProof?.connected) {
            // 后台休眠导致断连时，只重连本次弹窗初始化绑定的原来源。
            this.fullTextFocusProof?.close();
            this.fullTextFocusProof = connectPopupFocusProof(this.fullTextSource, this.tabUrl);
          }
          const result = await chrome.runtime.sendMessage({
            handler: "browserToolbox.tabFullTextSearchPopup",
            source: this.fullTextSource,
          });
          if (!result?.ok) throw Object.assign(new Error("OPEN_FAILED"), { code: result?.code });
          globalThis.close();
        } catch (error) {
          if (status) {
            const key = {
              INCOGNITO_UNAVAILABLE: "tabFullTextIncognitoUnavailable",
              TOOLS_DISABLED: "tabFullTextDisabled",
              SOURCE_CHANGED: "tabFullTextEntrySourceChanged",
              RESTRICTED: "tabFullTextEntryRestricted",
              DOCUMENT_ID_UNAVAILABLE: "tabFullTextEntryRestricted",
            }[error?.code] || "tabFullTextOpenFailed";
            status.textContent = BrowserToolboxI18n.message(key);
            status.hidden = false;
            // 低高度弹窗不吸顶，提示超出可视区域时才滚动。
            const rect = status.getBoundingClientRect();
            if (rect.top < 0 || rect.bottom > document.defaultView.innerHeight) {
              status.scrollIntoView?.({ block: "nearest" });
            }
          }
        } finally {
          button.disabled = false;
        }
      },
    );
  },

  async captureFullTextSource(tab) {
    return await capturePopupSource(tab);
  },

  initPageActions() {
    // 复用弹窗首次绑定的顶层文档，点击时不重新挑选当前标签。
    const source = this.fullTextSource;
    const group = document.getElementById("page-actions");
    const status = document.getElementById("page-action-status");
    if (!group || !source?.url || !source.documentId || source.incognito !== false ||
        !this.actionLinks.hasValidSource()) return;
    group.hidden = false;
    const buttons = group.querySelectorAll("button");
    for (const button of buttons) {
      button.addEventListener("click", async (event) => {
        if (!event.isTrusted || button.disabled) return;
        status.hidden = true;
        for (const item of buttons) item.disabled = true;
        let result;
        try {
          if (await this.actionLinks.readyForPageAction()) {
            result = await chrome.runtime.sendMessage({
              handler: "browserToolbox.pageAction",
              action: button.dataset.pageAction,
              documentId: source.documentId,
            });
          }
          if (result?.ok) return globalThis.close();
        } catch (_) { /* 弹窗或页面在请求期间失效，不自动重试。 */ }
        status.textContent = BrowserToolboxI18n.message(
          result?.code === "TOOLS_DISABLED" ? "pageActionPaused" :
            result?.code === "PAGE_RELOAD_REQUIRED" ? "pageActionReload" : "pageActionRetry",
        );
        status.hidden = false;
        status.scrollIntoView?.({ block: "nearest" });
        for (const item of buttons) item.disabled = !this.actionLinks.hasValidSource();
      });
    }
  },

  async initSessionControls() {
    const repository = globalThis.BrowserToolboxSettingsRepositoryInstance;
    await repository.ensureLoaded();
    const panel = document.querySelector("#browser-toolbox-session-controls");
    const button = document.querySelector("#browser-toolbox-disable-session");
    const status = document.querySelector("#browser-toolbox-session-status");
    if (!panel || !button || !status) return;
    panel.style.display = "flex";
    button.removeAttribute("data-i18n");
    status.removeAttribute("data-i18n");
    let statusError = "";
    const render = () => {
      const paused = repository.sessionOverrides?.enabled === false;
      const overridden = Object.keys(repository.sessionOverrides || {}).length > 0;
      const busy = button.dataset.busy === "true";
      panel.classList.toggle("is-session-paused", paused);
      status.textContent = statusError || BrowserToolboxI18n.message(
        busy ? "sessionUpdating" : paused ? "sessionDisabled" : "sessionScopeHint",
      );
      status.hidden = !statusError && !overridden && !busy;
      button.disabled = busy;
      button.textContent = BrowserToolboxI18n.message(
        busy ? "sessionUpdating" : overridden ? "restoreSession" : "disableForSession",
      );
      button.setAttribute("aria-busy", String(busy));
    };
    render();
    repository.addEventListener(render);
    button.addEventListener("click", async () => {
      if (button.dataset.busy === "true") return;
      statusError = "";
      button.dataset.busy = "true";
      render();
      try {
        if (Object.keys(repository.sessionOverrides || {}).length > 0) {
          await this.updateSession("restore");
        } else {
          await this.updateSession("patch", { enabled: false });
        }
      } catch (_) {
        statusError = BrowserToolboxI18n.message("sessionUpdateFailed");
      } finally {
        delete button.dataset.busy;
        render();
      }
    });
  },

  async updateSession(action, patch, source) {
    if (source) {
      const tab = await chrome.tabs.get(source.id);
      if (!tab?.url || tab.pendingUrl || tab.url !== source.url || tab.windowId !== source.windowId) {
        throw new Error("SOURCE_CHANGED");
      }
    }
    const result = await chrome.runtime.sendMessage({
      handler: "browserToolbox.updateSession", action, patch,
      ...(source ? {
        enhancementTabId: source.id,
        enhancementWindowId: source.windowId,
        enhancementSourceKey: await BrowserToolboxSettingsPolicy.sessionSourceKey(source.url),
      } : {}),
    });
    if (!result?.ok) throw new Error("SESSION_UPDATE_FAILED");
  },

  initSiteShortcut(activeTab) {
    const button = document.querySelector("#browser-toolbox-manage-site");
    const siteTitle = document.querySelector("#browser-toolbox-current-site-title");
    if (!button) return;
    let origin;
    let hostname = "";
    try {
      const url = new URL(activeTab?.url || "");
      if (
        !["http:", "https:"].includes(url.protocol) || !url.hostname || url.hostname.includes("*")
      ) return;
      origin = url.origin;
      hostname = url.hostname;
    } catch (_) {
      return;
    }
    if (siteTitle && hostname) {
      // 仅展示主机名以直观标识当前规则作用站点，不带入路径、参数或凭证。
      siteTitle.removeAttribute("data-i18n");
      siteTitle.textContent = hostname;
      siteTitle.title = hostname;
    }
    button.hidden = false;
    button.addEventListener("click", async () => {
      // 只传站点来源，不把路径、搜索词或凭证带到设置页地址中。
      const url = new URL(chrome.runtime.getURL("pages/mouse_options.html"));
      url.searchParams.set("siteOrigin", origin);
      url.hash = "siteRules";
      await chrome.tabs.create({ url: url.href });
      globalThis.close();
    });
  },

  async initBrowserToolboxControls(activeTab) {
    const container = document.querySelector("#browser-toolbox-controls");
    if (!container || !activeTab) return;
    const repository = globalThis.BrowserToolboxSettingsRepositoryInstance;
    await repository.ensureLoaded();
    const settings = repository.getEffectiveSettings(activeTab.url || "");
    BrowserToolboxI18n.setLocale(settings.general.language);
    globalThis.BrowserToolboxTheme?.applyTheme?.(settings?.general?.theme, document);
    BrowserToolboxI18n.apply(document);
    container.style.display = "";
    document.querySelector("#browser-toolbox-enhancement-summary").style.display = "block";
    this.setStaticPageLinks();
    this.initSiteShortcut(activeTab);
    document.querySelector("#browser-toolbox-open-help")?.addEventListener(
      "click",
      async () => {
        try {
          const invocation = BrowserToolboxCommandInvocation.createInvocation("showHelp", {}, {
            type: "ui",
          }, { tabId: activeTab.id, sourceFrameId: 0 });
          await chrome.runtime.sendMessage({ handler: "browserToolbox.invoke", invocation });
        } finally {
          globalThis.close();
        }
      },
    );
    const status = document.querySelector("#browser-toolbox-site-status");
    const siteBadge = document.querySelector("#browser-toolbox-site-badge");
    const controls = [
      ["#browser-toolbox-toggle-keyboard", "keyboard"],
      ["#browser-toolbox-toggle-mouse", "mouse"],
      ["#browser-toolbox-toggle-drag", "superDrag"],
      ["#browser-toolbox-toggle-wheel", "wheel"],
    ];
    const savedSiteModules = (saved) => globalThis.BrowserToolboxSettingsPolicy.resolveEffectiveModules(
      saved, activeTab.url || "", { exclusionRules: [] },
    );
    const renderStatus = (effectiveSettings) => {
      const effectiveModules = effectiveSettings?.effectiveModules || {};
      // 只比较站点规则带来的差异，排除全局默认、键盘排除和临时会话覆盖。
      const saved = repository.getSettings();
      const policy = globalThis.BrowserToolboxSettingsPolicy;
      const baseline = policy.resolveEffectiveModules({ ...saved, siteRules: [] }, "", { exclusionRules: [] });
      const site = savedSiteModules(saved);
      const disabled = moduleRegistry.entries({ siteRule: true })
        .filter(({ id }) => site.enabled && baseline[id] && !site[id])
        .map((module) => BrowserToolboxI18n.message(module.labelKey));
      const pageEnabled = site.enabled && effectiveModules.enabled === true;
      if (status) {
        status.textContent = disabled.length > 0
          ? `${BrowserToolboxI18n.message("siteRuleDisabledModules")}: ${disabled.join(", ")}`
          : "";
      }
      if (siteBadge) {
        siteBadge.textContent = BrowserToolboxI18n.message(pageEnabled ? "active" : "inactive");
        siteBadge.classList.toggle("is-disabled", !pageEnabled);
      }
      container.classList.toggle("is-site-disabled", !pageEnabled);
      const enhancementSummary = document.querySelector("#browser-toolbox-enhancement-summary");
      const sessionPaused = repository.sessionOverrides?.enabled === false;
      const running = document.querySelector(".browser-toolbox-running");
      if (running) {
        running.hidden = effectiveModules.enabled !== true || sessionPaused ||
          !this.actionLinks?.hasValidSource?.();
      }
      if (enhancementSummary) {
        // 站点停用或会话暂停时置灰模块开关区，提示作用范围已接管。
        const pausedByScope = sessionPaused || !pageEnabled;
        enhancementSummary.classList.toggle("is-paused-by-scope", pausedByScope);
      }
      let enabledCount = 0;
      for (const [selector, moduleName] of controls) {
        const input = document.querySelector(selector);
        if (!input) continue;
        input.disabled = sessionPaused || !pageEnabled;
        const enabled = !input.disabled && (moduleName === "wheel"
          ? effectiveModules.wheel !== false && effectiveModules.rocker !== false
          : effectiveModules[moduleName] !== false);
        input.checked = enabled;
        if (enabled) enabledCount++;
        const statusLabel = input.closest(".browser-toolbox-enhancement-card")?.querySelector(
          ".browser-toolbox-module-status",
        );
        if (statusLabel) {
          statusLabel.textContent = BrowserToolboxI18n.message(enabled ? "enabled" : "disabled");
          statusLabel.classList.toggle("is-disabled", !enabled);
        }
      }
      const count = enhancementSummary?.querySelector(".browser-toolbox-section-count");
      if (count) {
        count.textContent = sessionPaused
          ? BrowserToolboxI18n.message("actionScopeSessionPaused")
          : !pageEnabled
          ? BrowserToolboxI18n.message("actionScopeSiteDisabled")
          : `${enabledCount}/${controls.length}`;
        count.classList.toggle("is-session-paused", sessionPaused);
        count.classList.toggle("is-site-disabled", !sessionPaused && !pageEnabled);
      }
    };
    renderStatus(settings);
    repository.addEventListener(() =>
      renderStatus(repository.getEffectiveSettings(activeTab.url || ""))
    );
    for (const [selector, moduleName] of controls) {
      const input = document.querySelector(selector);
      input.addEventListener("change", async () => {
        // 事件可能晚于规则切换，不能只依赖上一次渲染时的禁用属性。
        const latest = repository.getEffectiveSettings(activeTab.url || "");
        if (input.disabled || repository.sessionOverrides?.enabled === false ||
          latest.effectiveModules?.enabled !== true || !savedSiteModules(repository.getSettings()).enabled) {
          renderStatus(latest);
          return;
        }
        const patch = { [moduleName]: input.checked };
        if (moduleName === "wheel") patch.rocker = input.checked;
        try {
          await this.updateSession("patch", patch, activeTab);
          renderStatus(repository.getEffectiveSettings(activeTab.url || ""));
        } catch (_) {
          renderStatus(repository.getEffectiveSettings(activeTab.url || ""));
          if (status) status.textContent = BrowserToolboxI18n.message("sessionUpdateFailed");
        }
      });
    }
  },

  async initToolControls(activeTab) {
    const panel = document.querySelector("#browser-toolbox-tools");
    const buttons = document.querySelector("#browser-toolbox-tool-buttons");
    if (!panel || !buttons) return;
    const repository = globalThis.BrowserToolboxSettingsRepositoryInstance;
    let settings;
    try {
      await repository.ensureLoaded();
      settings = repository.getSettings();
    } catch (_) {
      settings = globalThis.BrowserToolboxSettingsSchema.DEFAULT_SETTINGS;
    }
    const configured = settings.tools?.enabled === false
      ? [] : settings.tools?.pinnedIds || toolRegistry.DEFAULT_ACTION_TOOL_IDS;
    const status = document.getElementById("browser-toolbox-tool-status");
    status.hidden = true;
    panel.append(status);
    buttons.replaceChildren();
    let latestButton = null;
    for (const toolId of configured) {
      const descriptor = toolRegistry.get(toolId);
      if (
        !descriptor || !descriptor.allowedSources.includes("action") || !descriptor.surfaces.popup
      ) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "browser-toolbox-tool-card";
      button.dataset.toolId = toolId;
      const icon = globalThis.BrowserToolboxToolIcons?.createIcon(descriptor.icon, {
        className: "browser-toolbox-tool-icon",
      });
      const copy = document.createElement("span");
      copy.className = "browser-toolbox-tool-card-copy";
      const title = document.createElement("strong");
      title.textContent = BrowserToolboxI18n.message(descriptor.titleKey);
      const description = document.createElement("small");
      description.textContent = BrowserToolboxI18n.message(descriptor.descriptionKey);
      copy.append(title, description);
      button.append(icon, copy);
      button.title = BrowserToolboxI18n.message(descriptor.descriptionKey);
      button.addEventListener("click", async () => {
        if (button.hasAttribute("aria-busy")) return;
        latestButton = button;
        button.setAttribute("aria-busy", "true");
        status.hidden = true;
        if (status.parentElement === buttons) panel.append(status);
        try {
          const invocation = BrowserToolboxCommandInvocation.createInvocation(
            "BrowserToolbox.openTool",
            { toolId, source: "action" },
            { type: "ui" },
            Object.assign(
              { pageUrl: activeTab?.url || "", topFrame: true },
              Number.isInteger(activeTab?.id) ? { tabId: activeTab.id } : {},
            ),
          );
          const result = await chrome.runtime.sendMessage({
            handler: "browserToolbox.invoke",
            invocation,
          });
          if (result?.ok !== true) throw new Error("OPEN_FAILED");
          globalThis.close();
        } catch {
          if (latestButton !== button || !button.isConnected) return;
          // 在出错工具所在行下方显示提示，避免挤乱固定顺序或回显后台错误内容。
          const next = button.nextElementSibling;
          const rowEnd = next?.hasAttribute("data-tool-id") && next.offsetTop === button.offsetTop &&
              next.offsetLeft !== button.offsetLeft
            ? next : button;
          rowEnd.after(status);
          status.textContent = BrowserToolboxI18n.message("actionPopupToolOpenFailed");
          status.hidden = false;
          status.scrollIntoView?.({ block: "nearest" });
        } finally {
          button.removeAttribute("aria-busy");
        }
      });
      buttons.append(button);
    }
    panel.style.display = buttons.children.length > 0 ? "block" : "none";
  },

  async isVimiumInstalledInTab(tabId) {
    try {
      // There is no handler in our content script for this message, but that's OK. We just want to
      // see if sending any message triggers an error.
      await chrome.tabs.sendMessage(tabId, { handler: "isVimiumInstalledInTab" });
      return true;
    } catch {
      // If there's no content script running in the activeTab, we'll get a connection error.
      return false;
    }
  },
};

globalThis.document?.addEventListener("DOMContentLoaded", async () => {
  await vimiumSettings.onLoaded();
  ActionPage.init();
});
