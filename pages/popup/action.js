// SPDX-License-Identifier: GPL-3.0-or-later
import "../../lib/utils.js";
import "../../lib/dom_utils.js";
import "../../lib/browser_toolbox/settings/configuration_client.js";
import "../../lib/settings.js";
import "../../lib/i18n.js";
import "../../lib/browser_toolbox/shared/value_utils.js";
import "../../lib/browser_toolbox/tools/tool_contract.js";
import "../../lib/browser_toolbox/tools/tool_registry.js";
import "../../lib/browser_toolbox/tools/tool_registry_validator.js";
import "../../lib/browser_toolbox/tools/tool_icons.js";
import "../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../lib/browser_toolbox/protocol/message_protocol.js";
import "../../lib/browser_toolbox/settings/settings_schema.js";
import "../../lib/browser_toolbox/shared/popup_blocks.js";
import "../../lib/browser_toolbox/shared/theme.js";
import "../../lib/browser_toolbox/shared/regex_safety.js";
import "../../lib/browser_toolbox/runtime/module_registry.js";
import "../../lib/browser_toolbox/settings/settings_validator.js";
import "../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../lib/browser_toolbox/settings/settings_policy.js";
import "../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../lib/browser_toolbox/settings/settings_storage.js";
import "../../lib/browser_toolbox/settings/vimium_settings_adapter.js";
import "../../lib/browser_toolbox/settings/settings_repository.js";
import "./popup_renderer.js";
import { createPopupContext } from "./popup_context.js";
import { loadLinkPreferences, saveLinkPreferences } from "../../lib/browser_toolbox/links/link_preferences.js";
import { createLinkCopy } from "./link_copy.js";
import * as bgUtils from "../../background_scripts/bg_utils.js";

const vimiumSettings = globalThis.BrowserToolboxVimiumSettingsAdapterInstance;
const getRepository = () => globalThis.BrowserToolboxSettingsRepositoryInstance;
const blocksApi = globalThis.BrowserToolboxPopupBlocks;
const rendererApi = globalThis.BrowserToolboxPopupRenderer;
const matcherApi = globalThis.BrowserToolboxSiteRuleMatcher;
const policyApi = globalThis.BrowserToolboxSettingsPolicy;
const configClient = globalThis.BrowserToolboxConfigurationClientInstance;
const message = (key) => globalThis.BrowserToolboxI18n?.message?.(key) || key;
const sourceRejections = new Set([
  "SOURCE_CHANGED", "RESTRICTED_PAGE", "INVALID_ORIGIN", "ORIGIN_MISMATCH",
  "PERMISSION_DENIED", "INCOGNITO_UNAVAILABLE",
]);

function sameTabId(tab) {
  return Number.isInteger(tab?.id) ? tab.id : undefined;
}

function emptyLinkCopyState() {
  return {
    format: "markdown",
    stripTracking: false,
    ready: false,
    canCopy: false,
    statusText: "",
    statusError: false,
  };
}

function privatePreferences(ctx) {
  return ctx.getPrivacy() !== false || chrome.extension?.inIncognitoContext !== false;
}

export const ActionPage = {
  context: null,
  drawerOpen: false,
  bannerExpanded: false,
  sessionBusy: false,
  siteBusy: false,
  siteError: null,
  siteBackendState: null,
  siteReadId: 0,
  siteSourceRejected: false,
  siteBindingExpires: null,
  siteExpiryTimer: null,
  inlineErrors: {},
  inlineRequest: null,
  tabCount: null,
  linkCopy: null,
  linkCopyState: emptyLinkCopyState(),
  linkSaveQueue: Promise.resolve(),
  vimiumInstalled: false,
  firefoxPermissionMissing: false,
  settingsRevision: null,
  lastLayoutState: null,

  isCurrent(ctx) {
    return Boolean(ctx && this.context === ctx && !ctx.isDestroyed());
  },

  clearSiteAuthority() {
    // 开始新读取或来源失效时同步撤销写入资格，之前的读取即使成功也不能恢复它。
    this.siteReadId++;
    clearTimeout(this.siteExpiryTimer);
    this.siteExpiryTimer = null;
    this.siteBindingExpires = null;
    this.siteBackendState = null;
    this.settingsRevision = null;
  },

  rejectSiteSource() {
    this.clearSiteAuthority();
    this.siteSourceRejected = true;
    this.render();
  },

  siteBindingExpired() {
    return this.siteBindingExpires != null && Date.now() >= this.siteBindingExpires;
  },

  siteOrigin(ctx) {
    if (
      !this.isCurrent(ctx) || ctx.isInvalidated() || !ctx.hasValidSource() ||
      this.siteSourceRejected || this.firefoxPermissionMissing || !this.vimiumInstalled
    ) return null;
    // getOriginInfo 可回退到初始化时的地址，只适合展示。写入必须来自仍有效的原文档。
    const source = ctx.getSource();
    const doc = ctx.getFullTextSource();
    if (
      source?.incognito !== false || !doc?.documentId || doc.incognito !== false ||
      doc.tabId !== source.id || doc.windowId !== source.windowId || doc.url !== source.url
    ) return null;
    return matcherApi.parseStrictHttpOrigin(source.url)?.origin || null;
  },

  startContextEarly() {
    this.destroy();
    const ctx = createPopupContext({
      api: chrome,
      documentRef: document,
      windowRef: globalThis.window,
      onInvalidated: () => {
        if (!this.isCurrent(ctx)) return;
        this.clearSiteAuthority();
        this.siteBusy = false;
        this.siteError = null;
        this.inlineRequest = null;
        this.inlineErrors = {};
        this.linkCopy?.invalidate([0]);
        this.linkCopyState = emptyLinkCopyState();
        this.render();
      },
      onTitleChanged: () => {
        if (!this.isCurrent(ctx) || !this.linkCopy) return;
        this.linkCopy.invalidate();
        this.linkCopyState = { ...this.linkCopyState, statusText: "", statusError: false };
        this.render();
      },
      onTabCount: (count) => {
        if (!this.isCurrent(ctx)) return;
        this.tabCount = count;
        this.render();
      },
    });
    this.context = ctx;
    return ctx;
  },

  async init(prestartedContext = null) {
    const ctx = prestartedContext || this.startContextEarly();
    if (!this.isCurrent(ctx)) return;
    // 每次打开弹窗强制收起抽屉，遵守 V6 生命周期约定。
    this.drawerOpen = false;
    this.bannerExpanded = false;
    this.inlineErrors = {};
    this.siteError = null;
    const loadLocale = getRepository().getStoredLocale()
      .then((locale) => BrowserToolboxI18n.setLocale(locale))
      .catch(() => {});
    const loadTheme = globalThis.BrowserToolboxTheme?.applyStoredTheme?.(document)?.catch?.(() => {});
    this._unwatchTheme?.();
    this._unwatchTheme = globalThis.BrowserToolboxTheme?.watchTheme?.(document);

    // 等待配置/语言/主题加载及初始捕获完成，先渲染本地工具与命令中心（不被慢绑定阻塞）。
    await Promise.all([
      loadLocale,
      loadTheme,
      vimiumSettings.onLoaded().catch(() => {}),
      getRepository().ensureLoaded().catch(() => {}),
      ctx.ready,
    ]);
    if (!this.isCurrent(ctx)) return;

    const settings = getRepository().getSettings();
    if (settings?.general?.language) BrowserToolboxI18n.setLocale(settings.general.language);
    if (settings?.general?.theme) {
      globalThis.BrowserToolboxTheme?.applyTheme?.(settings.general.theme, document);
    }
    BrowserToolboxI18n.apply(document);

    const activeTab = ctx.getInitialTab();
    if (bgUtils.isFirefox()) {
      const hasAllHosts = await browser.permissions.contains({ origins: ["<all_urls>"] }).catch(() => false);
      if (!this.isCurrent(ctx)) return;
      this.firefoxPermissionMissing = !hasAllHosts;
    }

    if (!this.firefoxPermissionMissing && activeTab?.id != null) {
      const installed = await this.isVimiumInstalledInTab(activeTab.id);
      if (!this.isCurrent(ctx)) return;
      this.vimiumInstalled = installed;
    }

    // 防止重渲染或重复初始化导致仓库监听器泄漏。
    if (this._repoListener) {
      getRepository().removeEventListener?.(this._repoListener);
    }
    this._repoListener = () => {
      if (!this.isCurrent(ctx)) return;
      this.syncLayout(ctx);
      if (this.siteBusy || this.sessionBusy) this.render();
      else void this.refreshSiteBackendState(ctx);
    };
    getRepository().addEventListener(this._repoListener);
    this._repoListener();
  },

  syncLayout(ctx) {
    const layout = blocksApi.resolvePopupLayout(getRepository().getSettings()?.tools || {});
    // 只过滤本次显示，不改写其他设备保存的积木。
    for (const zone of ["main", "drawer"]) {
      layout[zone] = layout[zone].filter(({ id }) =>
        !id.startsWith("tool:") || globalThis.BrowserToolboxToolRegistry.isActive(id.slice(5))
      );
    }
    this.lastLayoutState = layout;
    if (!layout.drawer.length) this.drawerOpen = false;
    // 抽屉收起不影响装配。只有积木真正离开布局时才销毁控制器和外部对话框。
    const ids = new Set([...layout.main, ...layout.drawer].map((item) => item.id));
    if (this.inlineRequest && !ids.has(this.inlineRequest.blockId)) {
      this.inlineRequest = null;
      this.inlineErrors = {};
    }
    ctx.enableTabCount(ids.has("action:tabs"));
    if (ids.has("block:linkCopy")) {
      if (!this.linkCopy) this.mountLinkCopy(ctx);
    } else if (this.linkCopy) {
      this.unmountLinkCopy();
    }
  },

  async refreshSiteBackendState(ctx = this.context) {
    if (!this.isCurrent(ctx)) return;
    this.clearSiteAuthority();
    this.render();
    const origin = this.siteOrigin(ctx);
    if (!origin || !configClient?.enabled) return;
    const readId = this.siteReadId;
    const current = () => readId === this.siteReadId && this.siteOrigin(ctx) === origin;
    try {
      const binding = await ctx.whenOriginBindingReady();
      if (!current() || binding?.ok !== true) return;
      if (binding.expires != null) {
        if (!Number.isSafeInteger(binding.expires)) return;
        this.siteBindingExpires = binding.expires;
        if (this.siteBindingExpired()) return this.rejectSiteSource();
        // 空闲时按期收起开关。弹窗从挂起中恢复时，读取回包和点击可能先于定时器执行。
        this.siteExpiryTimer = setTimeout(() => {
          if (current()) this.rejectSiteSource();
        }, binding.expires - Date.now());
      }
      const [snapshot, state] = await Promise.all([
        configClient.read(),
        configClient.popupSiteState(),
      ]);
      if (!current() || !state) return;
      if (this.siteBindingExpired() || state.restricted || sourceRejections.has(state.code)) {
        return this.rejectSiteSource();
      }
      // 两个读取可能跨越一次设置提交。只采纳同一来源、同一版本且与展示规则一致的一对结果。
      const revision = snapshot?.revision;
      const stored = snapshot?.toolboxSource?.value;
      const displayed = getRepository().getSettings();
      if (
        state.code || !Number.isSafeInteger(revision) || revision < 0 || state.revision !== revision ||
        state.origin !== origin ||
        stored && (stored.general?.enabled !== displayed.general?.enabled ||
          !BrowserToolboxValueUtils.equalValues(stored.siteRules, displayed.siteRules))
      ) return;
      this.settingsRevision = revision;
      this.siteBackendState = state;
    } catch (error) {
      if (!current()) return;
      if (sourceRejections.has(error?.code)) return this.rejectSiteSource();
    }
    this.render();
  },

  unmountLinkCopy() {
    this.linkCopy?.destroy();
    this.linkCopy = null;
    this.linkCopyState = emptyLinkCopyState();
  },

  isCurrentLinkCopy(ctx, controller) {
    return Boolean(controller && this.linkCopy === controller && this.isCurrent(ctx) && !ctx.isInvalidated());
  },

  changeLinkPreferences(patch) {
    const ctx = this.context;
    const controller = this.linkCopy;
    const selected = { ...this.linkCopyState, ...patch, statusText: "", statusError: false };
    this.linkCopyState = selected;
    // 预览与工具栏共用一条保存队列。移除后取消尚未开始的保存，已发出的失败不能污染新实例。
    this.linkSaveQueue = this.linkSaveQueue
      .then(() => {
        if (this.isCurrentLinkCopy(ctx, controller)) {
          return saveLinkPreferences("single", privatePreferences(ctx), patch);
        }
      })
      .catch(() => {
        if (!this.isCurrentLinkCopy(ctx, controller) || this.linkCopyState !== selected) return;
        this.linkCopyState = {
          ...selected,
          statusText: message("linkCopyPreferenceSaveFailed"),
          statusError: true,
        };
        this.render();
      });
    this.render();
  },

  mountLinkCopy(ctx) {
    const prefPrivacy = privatePreferences(ctx);
    const current = () => this.isCurrentLinkCopy(ctx, controller);
    const controller = createLinkCopy({
      scope: "single",
      // 不向预览组件单独开放持久化，统一在宿主按隐私环境和选择顺序保存。
      onStatus: (text) => {
        if (!current()) return;
        this.linkCopyState = {
          ...this.linkCopyState,
          statusText: text || "",
          statusError: text === message("linkCopyPreferenceSaveFailed"),
        };
        this.render();
      },
      onPreferences: (next) => {
        if (!current() || !next?.format || typeof next.stripTracking !== "boolean") return;
        const patch = {};
        if (next.format !== this.linkCopyState.format) patch.format = next.format;
        if (next.stripTracking !== this.linkCopyState.stripTracking) patch.stripTracking = next.stripTracking;
        if (Object.keys(patch).length) this.changeLinkPreferences(patch);
      },
    });
    this.linkCopy = controller;
    this.linkSaveQueue
      .then(() => current() ? loadLinkPreferences("single", prefPrivacy) : null)
      .catch(() => null)
      .then((loaded) => {
        if (!current()) return;
        this.linkCopyState = {
          ...this.linkCopyState,
          format: loaded?.format || "markdown",
          stripTracking: Boolean(loaded?.stripTracking),
          ready: true,
        };
        this.render();
      });
  },

  computeSiteAndBanner() {
    const ctx = this.context;
    const settings = getRepository().getSettings();
    const activeTab = ctx.getInitialTab();
    const originInfo = ctx.getOriginInfo();
    const sessionOverrides = getRepository().sessionOverrides || {};
    const hasSessionOverrides = Object.keys(sessionOverrides).length > 0;
    const sessionPaused = sessionOverrides.enabled === false;
    const globalEnabled = settings?.general?.enabled !== false;

    // 使用与仓库一致的有效配置计算（合并 Vimium 排除规则），避免仅排除键盘时状态失真。
    const effective = getRepository().getEffectiveSettings(activeTab?.url || "", sessionOverrides);
    const effectiveModules = effective.effectiveModules || {};
    const savedSiteModules = policyApi.resolveEffectiveModules(settings, activeTab?.url || "", {
      exclusionRules: [],
    });
    const siteBaseEnabled = savedSiteModules.enabled !== false;
    const restricted = !originInfo || !ctx.hasValidSource() || ctx.isInvalidated() ||
      ctx.getPrivacy() !== false || this.firefoxPermissionMissing || !this.vimiumInstalled ||
      this.siteSourceRejected || this.siteBindingExpired();

    const siteInfo = {
      host: originInfo?.host || message("popupRestrictedHostLabel"),
      origin: originInfo?.origin || null,
      mode: "toggle",
      enabled: false,
      toggleDisabled: true,
      busy: this.siteBusy,
    };

    let banner = null;
    let analysis = null;
    if (originInfo && !restricted) {
      analysis = matcherApi.analyzeOriginRules(
        settings?.siteRules || [],
        activeTab?.url || "",
        originInfo.origin,
      );
      const confirmRestoreRequired = Boolean(this.siteBackendState?.confirmRestoreRequired);
      const canPersistToggle = configClient?.enabled && this.siteBackendState?.canPersistToggle === true &&
        this.siteBackendState.origin === this.siteOrigin(ctx) &&
        this.siteBackendState.revision === this.settingsRevision &&
        !this.siteBackendState.hasComplexRules && !analysis.hasComplexRules && !confirmRestoreRequired;
      const onlyExact = analysis.exactSiteRules.length === 1 ? analysis.exactSiteRules[0].rule : null;
      siteInfo.mode = canPersistToggle ? "toggle" : "manage";
      siteInfo.enabled = onlyExact?.enabled !== false;
      siteInfo.toggleDisabled = !canPersistToggle || !globalEnabled || sessionPaused || this.sessionBusy;
    }

    // 全局关闭也会使有效站点状态为关闭，必须先说明全局原因。
    if (this.siteError) {
      banner = {
        tone: "warning",
        icon: "info",
        text: this.siteError,
        actionLabel: message("popupSettingsShort"),
        actionType: "openSettings",
      };
    } else if (restricted) {
      banner = {
        tone: "neutral",
        icon: "info",
        text: message("popupPageRestricted"),
        actionLabel: message("popupSettingsShort"),
        actionType: "openSettings",
      };
    } else if (!globalEnabled) {
      banner = {
        tone: "neutral",
        icon: "info",
        text: message("popupGlobalDisabledBanner"),
        actionLabel: message("popupSettingsShort"),
        actionType: "openSettings",
      };
    } else if (sessionPaused) {
      banner = {
        tone: "warning",
        icon: "pause",
        text: message("popupAllSitesPaused"),
      };
    } else if (this.siteBackendState?.confirmRestoreRequired) {
      banner = {
        tone: "warning",
        icon: "info",
        text: message("popupConfirmRestoreRequired"),
      };
    } else if (analysis?.hasComplexRules) {
      const matched = analysis.matchedRules || [];
      const matchedIdx = new Set(matched.map((item) => item.index));
      const candidates = (analysis.sameOriginExceptions || []).filter((item) => !matchedIdx.has(item.index));
      banner = {
        tone: "warning",
        icon: "info",
        text: message("popupSeparateRulesExist"),
        actionLabel: this.bannerExpanded ? message("toolCollapse") : message("popupViewDetails"),
        actionType: "toggleDetails",
        details: { matched, candidates },
      };
    } else if (!siteBaseEnabled) {
      banner = {
        tone: "neutral",
        icon: "info",
        text: message("popupSiteDisabledBanner"),
        actionLabel: message("popupManageRules"),
        actionType: "manageSite",
      };
    } else if (hasSessionOverrides) {
      banner = {
        tone: "accent",
        icon: "info",
        text: message("popupPartialSessionBanner"),
        actionLabel: message("popupViewAdjustments"),
        actionType: "viewAdjustments",
      };
    }

    const modulesDisabled = restricted || sessionPaused || !globalEnabled || !siteBaseEnabled ||
      effectiveModules.enabled === false;
    const toolsGlobalEnabled = settings?.tools?.enabled !== false;
    const fullTextEnabled = toolsGlobalEnabled && settings?.tools?.tabFullTextSearch?.enabled !== false;
    const pageDisabledReason = !toolsGlobalEnabled
      ? "popupToolsDisabledReason"
      : restricted || !ctx.getFullTextSource()?.documentId
      ? "popupPageRestricted"
      : !globalEnabled
      ? "popupGlobalDisabledBanner"
      : modulesDisabled
      ? "pageActionPaused"
      : null;

    const disabledBlocks = {};
    const layoutState = this.lastLayoutState || blocksApi.resolvePopupLayout(settings?.tools || {});
    for (const item of [...(layoutState.main || []), ...(layoutState.drawer || [])]) {
      const meta = blocksApi.getBlock(item.id);
      if (!meta) continue;
      if (meta.kind === "tool" && !toolsGlobalEnabled) {
        disabledBlocks[item.id] = { disabled: true, reason: message("popupToolsDisabledReason") };
      } else if (item.id === "action:fullText" && (!fullTextEnabled || !ctx.hasFullTextSource())) {
        disabledBlocks[item.id] = {
          disabled: true,
          reason: !fullTextEnabled ? message("tabFullTextDisabled") : message("popupPageRestricted"),
        };
      } else if (item.id === "action:help" && restricted) {
        disabledBlocks[item.id] = { disabled: true, reason: message("popupPageRestricted") };
      } else if (meta.kind === "page" && pageDisabledReason) {
        disabledBlocks[item.id] = { disabled: true, reason: message(pageDisabledReason) };
      }
    }

    const moduleState = {
      mouse: effectiveModules.mouse !== false,
      keyboard: effectiveModules.keyboard !== false,
      superDrag: effectiveModules.superDrag !== false,
      wheel: effectiveModules.wheel !== false && effectiveModules.rocker !== false,
    };

    return {
      layoutState,
      siteInfo,
      banner,
      hasSessionOverrides,
      modulesDisabled,
      moduleState,
      disabledBlocks,
      restricted,
    };
  },

  render() {
    const mount = document.getElementById("bt-popup-root");
    if (!mount || !this.isCurrent(this.context) || !this.lastLayoutState) return;
    const model = this.computeSiteAndBanner();
    this.linkCopyState.canCopy = Boolean(this.linkCopy && this.linkCopyState.ready &&
      this.context.hasValidSource() && !this.context.isInvalidated());
    rendererApi.renderPopupSurface(mount, {
      mode: "native",
      idPrefix: "bt-popup-",
      documentRef: document,
      message,
      layoutState: model.layoutState,
      drawerOpen: this.drawerOpen,
      siteInfo: model.siteInfo,
      banner: model.banner,
      bannerExpanded: this.bannerExpanded,
      hasSessionOverrides: model.hasSessionOverrides,
      sessionBusy: this.sessionBusy,
      firefoxPermissionMissing: this.firefoxPermissionMissing,
      tabCount: this.tabCount,
      moduleState: model.moduleState,
      modulesDisabled: model.modulesDisabled,
      disabledBlocks: model.disabledBlocks,
      linkCopyState: this.linkCopyState,
      inlineErrors: this.inlineErrors,
      callbacks: {
        onOpenSiteReview: (origin) => this.openSiteReview(origin),
        onToggleSite: (enabled) => this.toggleSiteEnabled(enabled),
        onCustomize: () => this.openUrl("pages/mouse_options.html#toolsOverview"),
        onOpenSettings: () => this.openUrl("pages/mouse_options.html"),
        onBannerAction: (type) => this.handleBannerAction(type, model.siteInfo.origin),
        onGrantHostsPermission: () => {
          browser.permissions.request({ origins: ["<all_urls>"] });
          globalThis.close();
        },
        onBlockClick: (blockId, event) => this.handleBlockClick(blockId, event),
        onToggleModule: (moduleKey, checked) => this.handleToggleModule(moduleKey, checked),
        onLinkCopyAction: (action, value) => this.handleLinkCopyAction(action, value),
        onToggleSession: () => this.handleToggleSession(),
        onToggleDrawer: (open) => {
          this.drawerOpen = open;
          this.render();
          // 键盘焦点由 renderPopupSurface 统一在 DOM 替换后恢复到新触发按钮，避免落到 body。
          if (open) {
            const firstBtn = document.querySelector("#bt-popup-drawer button, #bt-popup-drawer input");
            firstBtn?.scrollIntoView?.({ block: "nearest" });
          }
        },
      },
    });
  },

  async openUrl(relativePath) {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL(relativePath) });
      globalThis.close();
    } catch (_) {
      this.siteError = message("actionPopupDirectoryOpenFailed");
      this.render();
    }
  },

  async openSiteReview(origin) {
    if (!origin) return this.openUrl("pages/mouse_options.html#siteRules");
    const url = new URL(chrome.runtime.getURL("pages/mouse_options.html"));
    url.searchParams.set("siteOrigin", origin);
    url.searchParams.set("siteMode", "review");
    url.hash = "siteRules";
    const sourceTab = this.context.getInitialTab();
    try {
      const options = { url: url.href };
      if (Number.isInteger(sourceTab?.id) && sourceTab.incognito === false) {
        options.openerTabId = sourceTab.id;
      }
      await chrome.tabs.create(options);
    } catch (_) {
      await chrome.tabs.create({ url: url.href }).catch(() => {});
    }
    globalThis.close();
  },

  handleBannerAction(type, origin) {
    if (type === "openSettings") return this.openUrl("pages/mouse_options.html");
    if (type === "manageSite") return this.openSiteReview(origin);
    if (type === "toggleDetails") {
      this.bannerExpanded = !this.bannerExpanded;
      this.render();
      return;
    }
    if (type === "viewAdjustments") {
      const inDrawer = (this.lastLayoutState?.drawer || []).some((item) => item.id === "block:modules");
      if (inDrawer && !this.drawerOpen) {
        this.drawerOpen = true;
        this.render();
      }
      document.querySelector('[data-block-id="block:modules"]')?.scrollIntoView?.({ block: "nearest" });
    }
  },

  async toggleSiteEnabled(targetEnabled) {
    const ctx = this.context;
    if (this.siteBindingExpired()) return this.rejectSiteSource();
    const origin = this.siteOrigin(ctx);
    if (
      !origin || this.siteBusy || typeof targetEnabled !== "boolean" ||
      this.computeSiteAndBanner().siteInfo.toggleDisabled
    ) return;
    const stillValid = () => this.siteOrigin(ctx) === origin;
    this.siteBusy = true;
    this.siteError = null;
    this.render();
    try {
      await configClient.setPopupSiteEnabled({
        origin,
        enabled: targetEnabled,
        expectedRevision: this.settingsRevision,
      });
    } catch (error) {
      if (!stillValid()) return;
      if (sourceRejections.has(error?.code)) {
        this.rejectSiteSource();
      } else if (error?.code === "browser-toolbox-sync-quota") {
        this.siteError = message("popupSyncQuotaFailed");
      } else if (error?.code === "MANAGE_REQUIRED") {
        this.siteError = message(
          error.reason === "CONFIRM_RESTORE_REQUIRED"
            ? "popupConfirmRestoreRequired"
            : "popupSeparateRulesExist",
        );
      } else if (error?.code === "browser-toolbox-settings-conflict") {
        this.siteError = message("popupSiteConflictReload");
      } else if (error?.code === "LOCKED_BY_SCOPE") {
        this.siteError = message(getRepository().getSettings().general.enabled === false
          ? "popupGlobalDisabledBanner"
          : "popupAllSitesPaused");
      } else {
        this.siteError = message("popupSiteSaveFailed");
      }
    } finally {
      // 无论成功或结果不明，只重读已确认的值，不重发写请求。
      try {
        if (stillValid()) {
          await getRepository().load();
          if (stillValid()) {
            this.syncLayout(ctx);
            await this.refreshSiteBackendState(ctx);
          }
        }
      } catch (_) {
        if (stillValid()) {
          this.clearSiteAuthority();
          this.siteError ||= message("popupSiteSaveFailed");
        }
      } finally {
        if (this.isCurrent(ctx)) {
          this.siteBusy = false;
          this.render();
        }
      }
    }
  },

  beginInlineRequest(blockId) {
    // 同一行只能展示一条提示。新操作立即撤下旧提示，迟到的响应不能抢回显示位置。
    const request = { blockId, ctx: this.context };
    this.inlineRequest = request;
    if (Object.keys(this.inlineErrors).length) {
      this.inlineErrors = {};
      this.render();
    }
    return request;
  },

  showInlineError(request, key) {
    if (this.inlineRequest !== request || !this.isCurrent(request.ctx)) return;
    this.inlineErrors = { [request.blockId]: message(key) };
    this.render();
    document.querySelector(`[data-error-for="${request.blockId}"]`)?.scrollIntoView?.({ block: "nearest" });
  },

  blockAvailable(blockId, ctx) {
    if (!this.isCurrent(ctx)) return false;
    const { layoutState, disabledBlocks, modulesDisabled } = this.computeSiteAndBanner();
    if (blockId === "block:modules" && modulesDisabled) return false;
    return !disabledBlocks[blockId]?.disabled &&
      [...layoutState.main, ...layoutState.drawer].some((item) => item.id === blockId);
  },

  async handleBlockClick(blockId, event) {
    if (blockId === "__customize__") {
      return this.openUrl("pages/mouse_options.html#toolsOverview");
    }
    const meta = blocksApi.getBlock(blockId);
    const ctx = this.context;
    if (!meta || meta.kind === "page" && event?.isTrusted !== true || !this.blockAvailable(blockId, ctx)) return;
    if (meta.kind === "tool" && !globalThis.BrowserToolboxToolRegistry.isActive(meta.toolId)) return;
    const activeTab = ctx.getInitialTab();
    const request = this.beginInlineRequest(blockId);

    if (meta.kind === "tool") {
      try {
        const invocation = BrowserToolboxCommandInvocation.createInvocation(
          "BrowserToolbox.openTool",
          { toolId: meta.toolId, source: "action" },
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
      } catch (_) {
        this.showInlineError(request, "actionPopupToolOpenFailed");
      }
      return;
    }

    if (blockId === "action:commandCenter") {
      const url = new URL(chrome.runtime.getURL("pages/command_center.html"));
      url.searchParams.set("popup", "1");
      if (sameTabId(activeTab) != null) url.searchParams.set("tabId", String(activeTab.id));
      location.assign(url);
      return;
    }

    if (blockId === "action:tabs") {
      try {
        const binding = await ctx.getOriginBinding();
        if (!binding || binding.code === "CONTEXT_UNAVAILABLE") {
          if (!await ctx.openIndependentTabList()) throw new Error("OPEN_FAILED");
          globalThis.close();
          return;
        }
        const source = ctx.getSource();
        const context = source ? { tabId: source.id, sourceFrameId: 0 } : {};
        const invocation = BrowserToolboxCommandInvocation.createInvocation(
          "BrowserToolbox.showTabList",
          {},
          { type: "ui" },
          context,
        );
        const result = await chrome.runtime.sendMessage({
          handler: "browserToolbox.invoke",
          invocation,
        });
        if (!result?.ok && !(result?.code === "SOURCE_CHANGED" && await ctx.openIndependentTabList())) {
          throw new Error("OPEN_FAILED");
        }
        globalThis.close();
      } catch (_) {
        this.showInlineError(request, "actionLinksManageFailed");
      }
      return;
    }

    if (blockId === "action:fullText") {
      try {
        const source = ctx.ensureFocusProof();
        const result = await chrome.runtime.sendMessage({
          handler: "browserToolbox.tabFullTextSearchPopup",
          source,
        });
        if (!result?.ok) throw Object.assign(new Error("OPEN_FAILED"), { code: result?.code });
        globalThis.close();
      } catch (error) {
        const key = {
          INCOGNITO_UNAVAILABLE: "tabFullTextIncognitoUnavailable",
          TOOLS_DISABLED: "tabFullTextDisabled",
          SOURCE_CHANGED: "tabFullTextEntrySourceChanged",
          RESTRICTED: "tabFullTextEntryRestricted",
          DOCUMENT_ID_UNAVAILABLE: "tabFullTextEntryRestricted",
        }[error?.code] || "tabFullTextOpenFailed";
        this.showInlineError(request, key);
      }
      return;
    }

    if (blockId === "action:help") {
      if (!activeTab?.id) return;
      try {
        const invocation = BrowserToolboxCommandInvocation.createInvocation("showHelp", {}, {
          type: "ui",
        }, { tabId: activeTab.id, sourceFrameId: 0 });
        await chrome.runtime.sendMessage({ handler: "browserToolbox.invoke", invocation });
      } finally {
        globalThis.close();
      }
      return;
    }

    if (meta.kind === "page") {
      const source = ctx.getFullTextSource();
      let result;
      try {
        if (source?.documentId && await ctx.readyForPageAction()) {
          // 等待绑定期间可能已暂停、关闭工具或切换网页，发送前再检查一次。
          if (!this.blockAvailable(blockId, ctx)) return;
          result = await chrome.runtime.sendMessage({
            handler: "browserToolbox.pageAction",
            action: blockId.slice(5),
            documentId: source.documentId,
          });
        }
        if (result?.ok) return globalThis.close();
      } catch (_) { /* 来源或页面失效时不重试。 */ }
      this.showInlineError(request,
        result?.code === "TOOLS_DISABLED"
          ? "pageActionPaused"
          : result?.code === "PAGE_RELOAD_REQUIRED"
            ? "pageActionReload"
            : "pageActionRetry",
      );
    }
  },

  async handleToggleModule(moduleKey, checked) {
    const ctx = this.context;
    const source = ctx?.getSource();
    if (!source || !this.blockAvailable("block:modules", ctx)) return;
    const request = this.beginInlineRequest("block:modules");
    const patch = { [moduleKey]: checked };
    if (moduleKey === "wheel") patch.rocker = checked;
    try {
      await this.updateSession("patch", patch, source, ctx);
    } catch (_) {
      this.showInlineError(request, "sessionUpdateFailed");
      return;
    }
    if (this.inlineRequest === request) this.render();
  },

  async handleToggleSession() {
    const ctx = this.context;
    if (this.sessionBusy || !this.isCurrent(ctx)) return;
    this.inlineRequest = null;
    this.inlineErrors = {};
    this.sessionBusy = true;
    this.siteError = null;
    this.render();
    try {
      if (Object.keys(getRepository().sessionOverrides || {}).length > 0) {
        await this.updateSession("restore");
      } else {
        await this.updateSession("patch", { enabled: false });
      }
      if (this.isCurrent(ctx)) await this.refreshSiteBackendState(ctx);
    } catch (_) {
      if (this.isCurrent(ctx)) this.siteError = message("sessionUpdateFailed");
    } finally {
      if (this.isCurrent(ctx)) {
        this.sessionBusy = false;
        this.render();
      }
    }
  },

  async updateSession(action, patch, source, ctx = this.context) {
    let enhancementSourceKey;
    if (source) {
      const [tab, key] = await Promise.all([chrome.tabs.get(source.id), policyApi.sessionSourceKey(source.url)]);
      if (
        !this.isCurrent(ctx) || ctx.isInvalidated() || !ctx.hasValidSource() ||
        ctx.getSource() !== source || !this.blockAvailable("block:modules", ctx) ||
        tab?.id !== source.id || !tab.active || tab.hidden || tab.incognito !== source.incognito ||
        !tab.url || tab.pendingUrl || tab.url !== source.url || tab.windowId !== source.windowId
      ) {
        throw new Error("SOURCE_CHANGED");
      }
      enhancementSourceKey = key;
    }
    const result = await chrome.runtime.sendMessage({
      handler: "browserToolbox.updateSession",
      action,
      patch,
      ...(source ? {
        enhancementTabId: source.id,
        enhancementWindowId: source.windowId,
        enhancementSourceKey,
      } : {}),
    });
    if (!result?.ok) throw new Error("SESSION_UPDATE_FAILED");
  },

  async handleLinkCopyAction(action, value) {
    const ctx = this.context;
    const controller = this.linkCopy;
    if (!this.isCurrentLinkCopy(ctx, controller) || !this.linkCopyState.ready) return;
    if (action === "format") {
      if (value === this.linkCopyState.format) return;
      controller.invalidate();
      this.changeLinkPreferences({ format: value });
      return;
    }
    if (action === "reset") {
      controller.invalidate();
      this.changeLinkPreferences({ format: "markdown", stripTracking: false });
      return;
    }
    if ((action === "copy" || action === "preview") && ctx.hasValidSource()) {
      const source = ctx.getSource();
      await controller.run({
        items: [{ id: source.id, windowId: source.windowId, title: source.title, url: source.url }],
        format: this.linkCopyState.format,
        stripTracking: this.linkCopyState.stripTracking,
        preview: action === "preview",
        revalidate: async () => {
          const item = await ctx.revalidateSource();
          return this.isCurrentLinkCopy(ctx, controller) && item ? [item] : [{ title: "", url: "", invalid: true }];
        },
      });
    }
  },

  async isVimiumInstalledInTab(tabId) {
    try {
      await chrome.tabs.sendMessage(tabId, { handler: "isVimiumInstalledInTab" }, { frameId: 0 });
      return true;
    } catch {
      return false;
    }
  },

  destroy() {
    if (this._repoListener) {
      getRepository().removeEventListener?.(this._repoListener);
      this._repoListener = null;
    }
    this._unwatchTheme?.();
    this._unwatchTheme = null;
    this.unmountLinkCopy();
    this.clearSiteAuthority();
    this.siteSourceRejected = false;
    this.siteBusy = false;
    this.sessionBusy = false;
    this.inlineRequest = null;
    this.tabCount = null;
    this.lastLayoutState = null;
    this.vimiumInstalled = false;
    this.firefoxPermissionMissing = false;
    this.context?.destroy?.();
    this.context = null;
  },
};

// 最外层立即启动来源捕获与失效监听，不等待 vimiumSettings.onLoaded()。
globalThis.document?.addEventListener("DOMContentLoaded", () => {
  const prestarted = ActionPage.startContextEarly();
  ActionPage.init(prestarted);
});
globalThis.addEventListener?.("pagehide", () => {
  ActionPage.destroy();
});
