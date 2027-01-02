// BrowserToolbox 配置的默认值。Vimium 原有设置仍由 lib/settings.js 管理，这里只管理新增模块。
/**
 * BrowserToolbox 设置对象。具体业务字段由默认值和校验器共同约束。
 * @typedef {Object} BrowserToolboxSettings
 * @property {string|number} settingsVersion 配置格式版本。
 * @property {number} schemaVersion 逐级迁移版本。
 * @property {Object} general 常规设置。
 * @property {Object} browserStartup 浏览器配置文件启动导航和新标签页设置。
 * @property {Object} keyboard 键盘设置副本。
 * @property {Object} mouse 鼠标轨迹设置。
 * @property {Object} superDrag 超级拖拽设置。
 * @property {Object} wheel 滚轮设置。
 * @property {Object} rocker 摇杆设置。
 * @property {Object} cursor 自定义指针设置。
 * @property {Array<Object>} siteRules 站点规则。
 * @property {Object} siteRules[].profile 站点配置档，可覆盖输入模块的局部设置。
 * @property {Array<Object>} exclusionRules Vimium 排除规则副本。
 * @property {string} searchEngines 搜索引擎配置副本。
 * @property {Object} privacy 不可开启的隐私保证。
 * @property {Object} tools 工具页和原生菜单配置。
 */
(function () {
  const clone = globalThis.BrowserToolboxValueUtils.clone;
  const toolRegistry = globalThis.BrowserToolboxToolRegistry;
  const SUPPORTED_LANGUAGES = Object.freeze(["auto", "en", "zh_CN", "zh_TW", "ja", "es"]);
  const SUPPORTED_THEMES = Object.freeze(["sage-mist", "cobalt", "paper-ink", "slate"]);
  const DEFAULT_ACTION_TOOL_IDS = Object.freeze(
    (toolRegistry?.DEFAULT_ACTION_TOOL_IDS || [
      "json.format",
      "text.diff",
      "codec.transform",
      "time.convert",
      "id.generate",
      "password.generate",
    ]).slice(),
  );
  const DEFAULT_CONTEXT_MENU_TOOL_IDS = Object.freeze(
    (toolRegistry?.DEFAULT_CONTEXT_MENU_TOOL_IDS || [
      "json.format",
      "text.diff",
      "codec.transform",
      "page.markdown",
    ]).slice(),
  );
  // 普通网页内容脚本延迟构建默认设置、预设与弹窗积木表，避免 document_start 承担冗余分配与冻结。
  const isContentWebPage = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id) &&
    ["http:", "https:", "file:"].includes(globalThis.location?.protocol) &&
    !globalThis.isUnitTests && !globalThis.vimiumDomTestsAreRunning;

  // 分域延迟初始化状态机：null（未构建）-> 已缓存对象；三个域与危险键集合互不触发，按需初始化。
  let unsafeKeys = isContentWebPage ? null : new Set(["__proto__", "prototype", "constructor"]);
  let defaultsState = null;
  let sitePresetsState = null;
  let popupSpecState = null;

  function buildSiteProfilePresets() {
    // 配置档只包含本地静态预设；用户选择后会复制到对应站点规则中，运行时不会加载远程配置。
    return Object.freeze({
    balanced: Object.freeze({
      labelKey: "siteProfileBalanced",
      descriptionKey: "siteProfileBalancedDescription",
      profile: Object.freeze({
        preset: "balanced",
        mouse: Object.freeze({
          enabled: true,
          activationDistancePx: 10,
          minimumSegmentDistancePx: 18,
          showTrail: true,
          showCommandHud: true,
        }),
        superDrag: Object.freeze({ enabled: true, nativeBypassModifier: "Alt" }),
        wheel: Object.freeze({ enabled: true, threshold: 80, cooldownMs: 180 }),
        rocker: Object.freeze({ enabled: true }),
      }),
    }),
    editor: Object.freeze({
      labelKey: "siteProfileEditor",
      descriptionKey: "siteProfileEditorDescription",
      profile: Object.freeze({
        preset: "editor",
        mouse: Object.freeze({
          enabled: false,
          activationDistancePx: 18,
          minimumSegmentDistancePx: 24,
          showTrail: false,
          showCommandHud: false,
        }),
        superDrag: Object.freeze({ enabled: false, nativeBypassModifier: "Alt" }),
        wheel: Object.freeze({ enabled: false, threshold: 120, cooldownMs: 220 }),
        rocker: Object.freeze({ enabled: false }),
      }),
    }),
    reading: Object.freeze({
      labelKey: "siteProfileReading",
      descriptionKey: "siteProfileReadingDescription",
      profile: Object.freeze({
        preset: "reading",
        mouse: Object.freeze({
          enabled: true,
          activationDistancePx: 14,
          minimumSegmentDistancePx: 24,
          showTrail: false,
          showCommandHud: true,
        }),
        superDrag: Object.freeze({ enabled: true, nativeBypassModifier: "Alt" }),
        wheel: Object.freeze({ enabled: true, threshold: 120, cooldownMs: 220 }),
        rocker: Object.freeze({ enabled: true }),
      }),
    }),
    });
  }

  function ensureSitePresets() {
    sitePresetsState ||= buildSiteProfilePresets();
    return sitePresetsState;
  }

  function buildDefaults() {
    const HIGH_CONFLICT_MODULES = Object.freeze({
      mouse: false,
      superDrag: false,
      wheel: false,
      rocker: false,
      cursor: false,
    });

    function defaultSiteRule(id, pattern) {
      return Object.freeze({
        id,
        matchType: "glob",
        pattern,
        enabled: true,
        modules: HIGH_CONFLICT_MODULES,
      });
    }

    // 编辑器类网站默认关闭容易误触的鼠标输入模块；用户可以修改或删除这些规则。
    const DEFAULT_SITE_RULES = Object.freeze([
      defaultSiteRule("builtin-google-docs", "https://docs.google.com/*"),
      defaultSiteRule("builtin-notion", "https://*.notion.so/*"),
      defaultSiteRule("builtin-stackblitz", "https://stackblitz.com/*"),
      defaultSiteRule("builtin-codesandbox", "https://codesandbox.io/*"),
      defaultSiteRule("builtin-codepen", "https://codepen.io/*"),
    ]);

    const defaultSettings = {
    settingsVersion: "0.1.0",
    schemaVersion: 12,
    general: {
      enabled: true,
      showHud: true,
      language: "auto",
      theme: "sage-mist",
      browserSyncEnabled: true,
    },
    browserStartup: {
      enabled: false,
      url: "",
      newTabEnabled: false,
    },
    keyboard: { enabled: true, keyMappings: "# Insert your preferred key mappings here." },
    mouse: {
      enabled: true,
      triggerButton: 2,
      directionMode: "4-way",
      activationDistancePx: 10,
      sampleDistancePx: 4,
      minimumSegmentDistancePx: 18,
      turnHysteresisDegrees: 18,
      maxSegments: 8,
      maxDurationMs: 2500,
      showTrail: true,
      showCommandHud: true,
      suppressContextMenuAfterActivation: true,
      bindings: [
        { id: "mouse-back", enabled: true, pattern: ["L"], commandName: "goBack", options: {} },
        {
          id: "mouse-forward",
          enabled: true,
          pattern: ["R"],
          commandName: "goForward",
          options: {},
        },
        {
          id: "mouse-page-up",
          enabled: true,
          pattern: ["U"],
          commandName: "scrollFullPageUp",
          options: {},
        },
        {
          id: "mouse-page-down",
          enabled: true,
          pattern: ["D"],
          commandName: "scrollFullPageDown",
          options: {},
        },
        {
          id: "mouse-close-tab",
          enabled: true,
          pattern: ["D", "R"],
          commandName: "removeTab",
          options: {},
        },
        {
          id: "mouse-restore-tab",
          enabled: true,
          pattern: ["L", "U"],
          commandName: "restoreTab",
          options: {},
        },
        {
          id: "mouse-bottom",
          enabled: true,
          pattern: ["R", "D"],
          commandName: "scrollToBottom",
          options: {},
        },
        {
          id: "mouse-top",
          enabled: true,
          pattern: ["R", "U"],
          commandName: "scrollToTop",
          options: {},
        },
        {
          id: "mouse-reload",
          enabled: true,
          pattern: ["U", "D"],
          commandName: "reload",
          options: {},
        },
        {
          id: "mouse-hard-reload",
          enabled: true,
          pattern: ["U", "D", "U"],
          commandName: "reload",
          options: { hard: true },
        },
        {
          id: "mouse-previous-tab",
          enabled: true,
          pattern: ["U", "L"],
          commandName: "previousTab",
          options: {},
        },
        {
          id: "mouse-next-tab",
          enabled: true,
          pattern: ["U", "R"],
          commandName: "nextTab",
          options: {},
        },
        {
          id: "mouse-new-window",
          enabled: true,
          pattern: ["D", "R", "U"],
          commandName: "BrowserToolbox.newWindow",
          options: {},
        },
        {
          id: "mouse-close-window",
          enabled: true,
          pattern: ["U", "R", "D"],
          commandName: "BrowserToolbox.closeWindow",
          options: {},
        },
        {
          id: "mouse-open-settings",
          enabled: true,
          pattern: ["R", "D", "L", "U"],
          commandName: "BrowserToolbox.openSettings",
          options: {},
        },
      ],
    },
    superDrag: {
      enabled: true,
      nativeBypassModifier: "Alt",
      bindings: [
        {
          id: "drag-link-foreground",
          enabled: true,
          context: "LINK",
          pattern: ["R"],
          commandName: "BrowserToolbox.openLinkForeground",
          options: {},
        },
        {
          id: "drag-link-background",
          enabled: true,
          context: "LINK",
          pattern: ["L"],
          commandName: "BrowserToolbox.openLinkBackground",
          options: {},
        },
        {
          id: "drag-link-copy-text",
          enabled: true,
          context: "LINK",
          pattern: ["L", "D", "R"],
          commandName: "BrowserToolbox.copyLinkText",
          options: {},
        },
        {
          id: "drag-link-copy-url",
          enabled: true,
          context: "LINK",
          pattern: ["R", "D", "L"],
          commandName: "BrowserToolbox.copyLinkUrl",
          options: {},
        },
        {
          id: "drag-text-foreground",
          enabled: true,
          context: "SELECTED_TEXT",
          pattern: ["R"],
          commandName: "BrowserToolbox.searchSelection",
          options: { disposition: "foreground" },
        },
        {
          id: "drag-text-background",
          enabled: true,
          context: "SELECTED_TEXT",
          pattern: ["L"],
          commandName: "BrowserToolbox.searchSelection",
          options: { disposition: "background" },
        },
        {
          id: "drag-text-copy",
          enabled: true,
          context: "SELECTED_TEXT",
          pattern: ["D"],
          commandName: "BrowserToolbox.copySelection",
          options: {},
        },
        {
          id: "drag-image-foreground",
          enabled: true,
          context: "IMAGE",
          pattern: ["R"],
          commandName: "BrowserToolbox.openImageForeground",
          options: {},
        },
        {
          id: "drag-image-background",
          enabled: true,
          context: "IMAGE",
          pattern: ["L"],
          commandName: "BrowserToolbox.openImageBackground",
          options: {},
        },
        {
          id: "drag-image-copy",
          enabled: true,
          context: "IMAGE",
          pattern: ["D"],
          commandName: "BrowserToolbox.copyImageUrl",
          options: {},
        },
        {
          id: "drag-image-download",
          enabled: true,
          context: "IMAGE",
          pattern: ["D", "R"],
          commandName: "BrowserToolbox.downloadImage",
          options: {},
        },
      ],
    },
    wheel: {
      enabled: true,
      threshold: 80,
      cooldownMs: 180,
      continuousTabSwitching: false,
      bindings: [
        {
          id: "wheel-right-up",
          enabled: true,
          button: "RIGHT_BUTTON",
          direction: "UP",
          commandName: "scrollToTop",
          options: {},
        },
        {
          id: "wheel-right-down",
          enabled: true,
          button: "RIGHT_BUTTON",
          direction: "DOWN",
          commandName: "scrollToBottom",
          options: {},
        },
        {
          id: "wheel-left-up",
          enabled: true,
          button: "LEFT_BUTTON",
          direction: "UP",
          commandName: "previousTab",
          options: {},
        },
        {
          id: "wheel-left-down",
          enabled: true,
          button: "LEFT_BUTTON",
          direction: "DOWN",
          commandName: "nextTab",
          options: {},
        },
      ],
    },
    rocker: {
      enabled: true,
      bindings: [
        {
          id: "rocker-right-left",
          enabled: true,
          sequence: "HOLD_RIGHT_THEN_CLICK_LEFT",
          commandName: "goBack",
          options: {},
        },
        {
          id: "rocker-left-right",
          enabled: true,
          sequence: "HOLD_LEFT_THEN_CLICK_RIGHT",
          commandName: "goForward",
          options: {},
        },
      ],
    },
    cursor: { enabled: false, localAssetId: null, hotspotX: 0, hotspotY: 0 },
    siteRules: DEFAULT_SITE_RULES,
    exclusionRules: [],
    searchEngines: "",
    privacy: { telemetry: false, remoteConfig: false, backgroundNetwork: false },
    tools: {
      enabled: true,
      pinnedIds: DEFAULT_ACTION_TOOL_IDS,
      contextMenu: {
        enabled: true,
        toolIds: DEFAULT_CONTEXT_MENU_TOOL_IDS,
      },
      smartSelection: {
        enabled: true,
        contextMenu: true,
      },
      tabFullTextSearch: {
        enabled: true,
      },
      documentFormatter: {
        enabled: true,
        autoFormat: {
          json: true,
          xml: true,
          css: true,
          javascript: true,
          java: true,
        },
        maxAutoBytes: 5 * 1024 * 1024,
        json: {
          defaultSort: "original",
          defaultCollapseDepth: null,
        },
      },
    },
    };
    return { DEFAULT_SITE_RULES, DEFAULT_SETTINGS: defaultSettings };
  }

  function ensureDefaults() {
    defaultsState ||= buildDefaults();
    return defaultsState;
  }

  /**
   * 从默认配置和输入值合并出独立设置对象。
   * @param {...unknown} values 待合并配置。
   * @returns {BrowserToolboxSettings} 合并后的设置。
   */
  function mergeSettings(...values) {
    const result = clone(ensureDefaults().DEFAULT_SETTINGS);
    for (const value of values) mergeInto(result, value);
    return result;
  }

  function mergeInto(target, source) {
    if (!source || typeof source !== "object") return target;
    unsafeKeys ||= new Set(["__proto__", "prototype", "constructor"]);
    for (const [key, value] of Object.entries(source)) {
      // 设置导入来自用户 JSON，禁止这些键改变配置对象原型或构造器。
      if (unsafeKeys.has(key)) continue;
      if (
        value && typeof value === "object" && !Array.isArray(value) && target[key] &&
        typeof target[key] === "object"
      ) {
        mergeInto(target[key], value);
      } else {
        target[key] = clone(value);
      }
    }
    return target;
  }

  function buildPopupSpec() {
    // 弹窗乐高积木的轻量静态约束与冻结预设：供校验器、无注册表环境及展示目录共用，不依赖 UI/DOM/文案。
    const POPUP_TOOL_ALLOWED_SIZES = Object.freeze(["s", "m", "l"]);
    const POPUP_WIDE_ALLOWED_SIZES = Object.freeze(["m", "l"]);
    const POPUP_BLOCK_ONLY_L = Object.freeze(["l"]);
    // 这是配置可表达的能力上限，也供后台尚未加载工具注册表时使用。
    // 旧十项沿用 V6 候选顺序。版本 12 的网页和图像入口不接收普通选中文字。
    const V11_POPUP_TOOLS = Object.freeze([
    "json.format",
    "codec.transform",
    "time.convert",
    "text.diff",
    "config.convert",
    "id.generate",
    "table.convert",
    "qr.code",
    "password.generate",
    "page.markdown",
  ]);
    const V12_SELECTION_TOOLS = Object.freeze([
    "markdown.edit",
    "code.format",
    "text.batch",
    "regex.test",
    "cron.expression",
    "json.diff",
    "json.extract",
    "json.entity",
    "table.compare",
    "url.parse",
    "curl.convert",
    "log.view",
    "sql.restore",
    "data.mask",
  ]);
    const V12_ADDED_TOOLS = Object.freeze([
    ...V12_SELECTION_TOOLS,
    "link.extract",
    "page.read",
    "page.outline",
    "page.capture",
    "color.pick",
    "image.compress",
    "image.ocr",
  ]);
    const popupTools = [...V11_POPUP_TOOLS, ...V12_ADDED_TOOLS];
    const shortTools = new Set([
    "codec.transform",
    "time.convert",
    "text.diff",
    "config.convert",
    "id.generate",
    "qr.code",
  ]);
    const TOOL_CAPABILITIES = Object.freeze(Object.fromEntries(popupTools.map((id) => {
      const menu = V12_ADDED_TOOLS.includes(id)
        ? V12_SELECTION_TOOLS.includes(id)
        : id !== "id.generate" && id !== "password.generate";
      const sources = ["action", "command"];
      if (menu) sources.push("selection");
      if (id === "json.format" || id === "page.markdown") sources.push("page");
      return [
        id,
        Object.freeze({
          allowedSources: Object.freeze(sources),
          surfaces: Object.freeze({ catalog: true, settings: true, popup: true, contextMenu: menu }),
        }),
      ];
    })));

    const POPUP_BLOCK_SPECS = Object.freeze({
    ...Object.fromEntries(popupTools.map((id) => [
      "tool:" + id,
      Object.freeze({
        kind: "tool",
        allowedSizes: POPUP_TOOL_ALLOWED_SIZES,
        defaultSize: "m",
        defaultAlign: "center",
        configurable: true,
        shortEligible: shortTools.has(id),
      }),
    ])),
    "action:tabs": Object.freeze({ kind: "action", allowedSizes: POPUP_WIDE_ALLOWED_SIZES, defaultSize: "l", defaultAlign: "left", configurable: true, shortEligible: true }),
    "action:fullText": Object.freeze({ kind: "action", allowedSizes: POPUP_WIDE_ALLOWED_SIZES, defaultSize: "l", defaultAlign: "left", configurable: true, shortEligible: true }),
    "action:commandCenter": Object.freeze({ kind: "action", allowedSizes: POPUP_TOOL_ALLOWED_SIZES, defaultSize: "l", defaultAlign: "left", configurable: true, shortEligible: false }),
    "action:help": Object.freeze({ kind: "action", allowedSizes: POPUP_TOOL_ALLOWED_SIZES, defaultSize: "l", defaultAlign: "left", configurable: true, shortEligible: false }),
    "page:tables": Object.freeze({ kind: "page", allowedSizes: POPUP_TOOL_ALLOWED_SIZES, defaultSize: "s", defaultAlign: "center", configurable: true, shortEligible: false }),
    "page:images": Object.freeze({ kind: "page", allowedSizes: POPUP_TOOL_ALLOWED_SIZES, defaultSize: "s", defaultAlign: "center", configurable: true, shortEligible: false }),
    "page:highlight": Object.freeze({ kind: "page", allowedSizes: POPUP_TOOL_ALLOWED_SIZES, defaultSize: "s", defaultAlign: "center", configurable: true, shortEligible: false }),
    "block:modules": Object.freeze({ kind: "block", allowedSizes: POPUP_BLOCK_ONLY_L, defaultSize: "l", defaultAlign: null, configurable: false, shortEligible: false }),
    "block:linkCopy": Object.freeze({ kind: "block", allowedSizes: POPUP_BLOCK_ONLY_L, defaultSize: "l", defaultAlign: null, configurable: false, shortEligible: false }),
    });
    const POPUP_FROZEN_PRESETS = Object.freeze({
    developer: Object.freeze({
      main: Object.freeze([
        "tool:json.format",
        "tool:codec.transform",
        "tool:time.convert",
        "tool:text.diff",
        "action:tabs",
        "action:fullText",
        "action:commandCenter",
      ]),
      drawer: Object.freeze([
        "tool:config.convert",
        "tool:id.generate",
        "tool:table.convert",
        "tool:qr.code",
        "tool:password.generate",
        "page:tables",
        "page:images",
        "page:highlight",
        "block:modules",
      ]),
      overrides: Object.freeze({
        "tool:password.generate": Object.freeze({ size: "l" }),
      }),
    }),
    geekCompact: Object.freeze({
      main: Object.freeze([
        "tool:json.format",
        "tool:codec.transform",
        "tool:time.convert",
        "tool:text.diff",
        "tool:config.convert",
        "tool:id.generate",
        "tool:qr.code",
        "action:tabs",
        "action:fullText",
        "action:commandCenter",
      ]),
      drawer: Object.freeze([
        "block:modules",
        "page:tables",
        "page:images",
        "page:highlight",
      ]),
      overrides: Object.freeze({
        "tool:json.format": Object.freeze({ size: "l", align: "left" }),
        "tool:codec.transform": Object.freeze({ size: "s", align: "center", short: true }),
        "tool:time.convert": Object.freeze({ size: "s", align: "center", short: true }),
        "tool:text.diff": Object.freeze({ size: "s", align: "center", short: true }),
        "tool:config.convert": Object.freeze({ size: "s", align: "center", short: true }),
        "tool:id.generate": Object.freeze({ size: "s", align: "center", short: true }),
        "tool:qr.code": Object.freeze({ size: "s", align: "center", short: true }),
        "action:tabs": Object.freeze({ size: "m", align: "left", short: true }),
        "action:fullText": Object.freeze({ size: "m", align: "right", short: true }),
      }),
    }),
    minimal: Object.freeze({
      main: Object.freeze([
        "action:commandCenter",
        "action:tabs",
      ]),
      drawer: Object.freeze([
        "block:modules",
        "page:tables",
        "page:images",
        "page:highlight",
      ]),
      overrides: Object.freeze({}),
    }),
    clipper: Object.freeze({
      main: Object.freeze([
        "block:linkCopy",
        "tool:page.markdown",
        "page:tables",
        "page:images",
        "page:highlight",
        "action:tabs",
        "action:fullText",
        "action:commandCenter",
      ]),
      drawer: Object.freeze([
        "block:modules",
      ]),
      overrides: Object.freeze({
        "tool:page.markdown": Object.freeze({ size: "l", align: "left" }),
      }),
    }),
    });
    const POPUP_LAYOUT_SPEC = Object.freeze({
    TOP_LEVEL_KEYS: Object.freeze(["preset", "main", "drawer", "overrides"]),
    OVERRIDE_KEYS: Object.freeze(["size", "align", "short", "label"]),
    PRESET_IDS: Object.freeze(["developer", "geekCompact", "minimal", "clipper"]),
    ALLOWED_ALIGNS: Object.freeze(["left", "center", "right"]),
    MAX_BLOCKS: Object.keys(POPUP_BLOCK_SPECS).length,
    MAX_LABEL_CODEPOINTS: 24,
    LEGACY_DEFAULT_ACTION_TOOL_IDS: Object.freeze([
      "json.format",
      "text.diff",
      "codec.transform",
      "time.convert",
      "id.generate",
      "password.generate",
    ]),
    BLOCK_IDS: Object.freeze(Object.keys(POPUP_BLOCK_SPECS)),
    SHORT_NAME_ELIGIBLE_IDS: Object.freeze(
      Object.entries(POPUP_BLOCK_SPECS).filter(([, spec]) => spec.shortEligible).map(([id]) => id),
    ),
    BLOCK_SPECS: POPUP_BLOCK_SPECS,
    FROZEN_PRESETS: POPUP_FROZEN_PRESETS,
    });
    return { V11_POPUP_TOOLS, V12_ADDED_TOOLS, TOOL_CAPABILITIES, POPUP_LAYOUT_SPEC };
  }

  function ensurePopupSpec() {
    popupSpecState ||= buildPopupSpec();
    return popupSpecState;
  }

  function supportsTool(id, source, surface) {
    const { TOOL_CAPABILITIES } = ensurePopupSpec();
    if (typeof id !== "string" || !Object.hasOwn(TOOL_CAPABILITIES, id)) return false;
    const descriptor = globalThis.BrowserToolboxToolRegistry?.get?.(id) || TOOL_CAPABILITIES[id];
    return descriptor.allowedSources.includes(source) && descriptor.surfaces?.[surface] === true;
  }

  // 旧档可独立缺少固定项，即使已有弹窗布局也不能把缺失改成六项。
  function omitsPinnedIds(settings) {
    const tools = settings?.tools;
    return settings?.schemaVersion >= 11 && tools && typeof tools === "object" &&
      !Array.isArray(tools) &&
      !Object.hasOwn(tools, "pinnedIds") && !Object.hasOwn(tools, "actionToolIds");
  }

  if (isContentWebPage) {
    // 冻结导出对象上的可枚举访问器保持 API 100% 兼容，仅在首次读取时构建对应子域。
    globalThis.BrowserToolboxSettingsSchema = Object.freeze({
      CURRENT_SCHEMA_VERSION: 12,
      SUPPORTED_LANGUAGES,
      SUPPORTED_THEMES,
      get DEFAULT_SETTINGS() { return ensureDefaults().DEFAULT_SETTINGS; },
      get DEFAULT_SITE_RULES() { return ensureDefaults().DEFAULT_SITE_RULES; },
      get SITE_PROFILE_PRESETS() { return ensureSitePresets(); },
      get POPUP_LAYOUT_SPEC() { return ensurePopupSpec().POPUP_LAYOUT_SPEC; },
      get TOOL_CAPABILITIES() { return ensurePopupSpec().TOOL_CAPABILITIES; },
      get V11_POPUP_TOOLS() { return ensurePopupSpec().V11_POPUP_TOOLS; },
      get V12_ADDED_TOOLS() { return ensurePopupSpec().V12_ADDED_TOOLS; },
      supportsTool,
      omitsPinnedIds,
      DEFAULT_ACTION_TOOL_IDS,
      DEFAULT_CONTEXT_MENU_TOOL_IDS,
      clone,
      mergeSettings,
    });
  } else {
    const defaults = ensureDefaults();
    const popupSpec = ensurePopupSpec();
    globalThis.BrowserToolboxSettingsSchema = Object.freeze({
      CURRENT_SCHEMA_VERSION: 12,
      SUPPORTED_LANGUAGES,
      SUPPORTED_THEMES,
      DEFAULT_SETTINGS: defaults.DEFAULT_SETTINGS,
      DEFAULT_SITE_RULES: defaults.DEFAULT_SITE_RULES,
      SITE_PROFILE_PRESETS: ensureSitePresets(),
      POPUP_LAYOUT_SPEC: popupSpec.POPUP_LAYOUT_SPEC,
      TOOL_CAPABILITIES: popupSpec.TOOL_CAPABILITIES,
      V11_POPUP_TOOLS: popupSpec.V11_POPUP_TOOLS,
      V12_ADDED_TOOLS: popupSpec.V12_ADDED_TOOLS,
      supportsTool,
      omitsPinnedIds,
      DEFAULT_ACTION_TOOL_IDS,
      DEFAULT_CONTEXT_MENU_TOOL_IDS,
      clone,
      mergeSettings,
    });
  }
})();
