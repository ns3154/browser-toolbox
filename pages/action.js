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
      onSourceInvalidated: () => { if (running) running.hidden = true; },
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
    const settingsUrl = chrome.runtime.getURL("pages/mouse_options.html");
    const toolsUrl = chrome.runtime.getURL("pages/mouse_options.html#toolsOverview");
    for (
      const selector of ["#browser-toolbox-settings-link", "#browser-toolbox-settings-footer-link"]
    ) {
      const link = document.querySelector(selector);
      if (link) link.href = settingsUrl;
    }
    const toolSettingsLink = document.querySelector("#browser-toolbox-tool-settings-link");
    if (toolSettingsLink) toolSettingsLink.href = toolsUrl;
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
    document.querySelector("#browser-toolbox-all-tools")?.addEventListener("click", async () => {
      await chrome.tabs.create({
        url: chrome.runtime.getURL("pages/mouse_options.html#toolsOverview"),
      });
      globalThis.close();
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
            // 窄窗底栏随内容滚动时，仍让用户看到全文搜索的失败原因。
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

  async updateSession(action, patch) {
    const result = await chrome.runtime.sendMessage({ handler: "browserToolbox.updateSession", action, patch });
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
    globalThis.BrowserToolboxTheme?.applyTheme?.(document, settings?.general?.theme);
    BrowserToolboxI18n.apply(document);
    container.style.display = "block";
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
    const renderStatus = (effectiveSettings) => {
      const effectiveModules = effectiveSettings?.effectiveModules || {};
      const disabled = moduleRegistry.entries({ siteRule: true })
        .filter((module) => effectiveModules[module.id] === false)
        .map((module) => BrowserToolboxI18n.message(module.labelKey));
      const pageEnabled = effectiveModules.enabled !== false;
      if (status) {
        status.textContent = disabled.length > 0
          ? `${BrowserToolboxI18n.message("siteRuleDisabledModules")}: ${disabled.join(", ")}`
          : BrowserToolboxI18n.message("allModulesEnabled");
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
        input.disabled = repository.sessionOverrides?.enabled === false;
        const enabled = moduleName === "wheel"
          ? effectiveModules.wheel !== false && effectiveModules.rocker !== false
          : effectiveModules[moduleName] !== false;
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
        const patch = { [moduleName]: input.checked };
        if (moduleName === "wheel") patch.rocker = input.checked;
        try {
          await this.updateSession("patch", patch);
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
    if (settings.tools?.enabled === false) return;
    const configured = settings.tools?.pinnedIds || toolRegistry.DEFAULT_ACTION_TOOL_IDS;
    buttons.replaceChildren();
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
        if (result?.ok !== false) globalThis.close();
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
