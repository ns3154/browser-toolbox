// BrowserToolbox 配置逐级迁移。每一步只增加或转换已知结构，不静默删除未知字段。
/**
 * 导出文件解析结果。
 * @typedef {Object} BrowserToolboxExportParseResult
 * @property {boolean} ok 是否通过格式检查。
 * @property {Object} [settings] 导入设置。
 * @property {Array<string>} [unknown] 未识别字段路径。
 * @property {Array<string>} [preserved] 被保留的未知设置字段路径。
 * @property {Array<string>} [ignored] 未导入字段路径。
 * @property {string} [code] 失败代码。
 */
(function () {
  const schema = globalThis.BrowserToolboxSettingsSchema;
  // 普通网页内容脚本仅安装同步门面；首次调用迁移或导出函数时再初始化 30 个 Set 键表与迁移函数。
  const isContentWebPage = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id) &&
    ["http:", "https:", "file:"].includes(globalThis.location?.protocol) &&
    !globalThis.isUnitTests && !globalThis.vimiumDomTestsAreRunning;

  // 延迟初始化状态机：null（未构建）-> 已冻结的完整迁移器对象。
  let migrationsInstance = null;

  function initializeMigrations() {
    const COMMAND_PREFIX = "BrowserToolbox.";
    const LEGACY_COMMAND_PREFIX = "OpenKeyMouse.";
    const EXPORT_FORMAT = "browser-toolbox-settings";
    const LEGACY_EXPORT_FORMAT = "open-key-mouse-settings";
    const CURRENT_EXPORT_FORMAT_VERSION = 1;
    const EXPORT_FORMATS = Object.freeze([EXPORT_FORMAT, LEGACY_EXPORT_FORMAT]);
    const KEYBOARD_EXPORT_FIELDS = Object.freeze([
    "scrollStepSize",
    "smoothScroll",
    "keyMappings",
    "linkHintCharacters",
    "linkHintNumbers",
    "filterLinkHints",
    "hideHud",
    "userDefinedLinkHintCss",
    "exclusionRules",
    "previousPatterns",
    "nextPatterns",
    "searchUrl",
    "searchEngines",
    "newTabDestination",
    "newTabCustomUrl",
    "openVomnibarOnNewTabPage",
    "grabBackFocus",
    "regexFindMode",
    "waitForEnterForFilteredHints",
    "helpDialog_showAdvancedCommands",
    "ignoreKeyboardLayout",
  ]);
    const MAX_UNKNOWN_FIELDS = 100;
    const WORKSPACE_KEY = "browserToolboxTabWorkspacesV1";
    const CARDINAL_DIRECTIONS = new Set(["U", "D", "L", "R"]);

    const ROOT_SETTING_KEYS = new Set([
    "settingsVersion",
    "schemaVersion",
    "general",
    "browserStartup",
    "keyboard",
    "mouse",
    "superDrag",
    "wheel",
    "rocker",
    "cursor",
    "siteRules",
    "exclusionRules",
    "searchEngines",
    "privacy",
    "tools",
    // 这是 schemaVersion=0 的迁移入口，不能在报告中误判为未知字段。
    "gestureBindings",
  ]);
  const SECTION_KEYS = Object.freeze({
    general: new Set(["enabled", "showHud", "language", "theme", "browserSyncEnabled"]),
    keyboard: new Set(["enabled", "keyMappings"]),
    mouse: new Set([
      "enabled",
      "triggerButton",
      "directionMode",
      "activationDistancePx",
      "sampleDistancePx",
      "minimumSegmentDistancePx",
      "turnHysteresisDegrees",
      "maxSegments",
      "maxDurationMs",
      "showTrail",
      "showCommandHud",
      "suppressContextMenuAfterActivation",
      "bindings",
    ]),
    superDrag: new Set(["enabled", "nativeBypassModifier", "bindings"]),
    wheel: new Set(["enabled", "threshold", "cooldownMs", "continuousTabSwitching", "bindings"]),
    rocker: new Set(["enabled", "bindings"]),
    cursor: new Set(["enabled", "localAssetId", "hotspotX", "hotspotY"]),
    privacy: new Set(["telemetry", "remoteConfig", "backgroundNetwork"]),
    tools: new Set([
      "enabled",
      "pinnedIds",
      "popup",
      "contextMenu",
      "documentFormatter",
      "smartSelection",
      "tabFullTextSearch",
      // 早期开发快照中的平铺字段只作为兼容输入读取，迁移后不会继续写回。
      "actionToolIds",
      "contextMenuToolIds",
    ]),
  });
  const TOOL_POPUP_KEYS = new Set(["preset", "main", "drawer", "overrides"]);
  const TOOL_POPUP_OVERRIDE_KEYS = new Set(["size", "align", "short", "label"]);
  const BROWSER_STARTUP_KEYS = new Set(["enabled", "url", "newTabEnabled"]);
  const TOOL_CONTEXT_MENU_KEYS = new Set(["enabled", "toolIds"]);
  const TOOL_SMART_SELECTION_KEYS = new Set(["enabled", "contextMenu"]);
  const TOOL_TAB_FULL_TEXT_SEARCH_KEYS = new Set(["enabled"]);
  const TOOL_DOCUMENT_FORMATTER_KEYS = new Set([
    "enabled",
    "autoFormat",
    "maxAutoBytes",
    "json",
  ]);
  const TOOL_DOCUMENT_FORMAT_KEYS = new Set(["json", "xml", "css", "javascript", "java"]);
  const TOOL_DOCUMENT_JSON_KEYS = new Set(["defaultSort", "defaultCollapseDepth"]);
  const BINDING_KEYS = new Set([
    "id",
    "enabled",
    "pattern",
    "commandName",
    "options",
    "context",
    "button",
    "direction",
    "sequence",
  ]);
  const SITE_RULE_KEYS = new Set([
    "id",
    "matchType",
    "pattern",
    "enabled",
    "modules",
    "passKeys",
    "notes",
    "profile",
  ]);
  const SITE_PROFILE_KEYS = new Set([
    "preset",
    "name",
    "mouse",
    "superDrag",
    "wheel",
    "rocker",
  ]);
  const SITE_PROFILE_MOUSE_KEYS = new Set([
    "enabled",
    "triggerButton",
    "activationDistancePx",
    "sampleDistancePx",
    "minimumSegmentDistancePx",
    "turnHysteresisDegrees",
    "maxSegments",
    "maxDurationMs",
    "showTrail",
    "showCommandHud",
    "suppressContextMenuAfterActivation",
  ]);
  const SITE_PROFILE_SUPER_DRAG_KEYS = new Set(["enabled", "nativeBypassModifier"]);
  const SITE_PROFILE_WHEEL_KEYS = new Set([
    "enabled",
    "threshold",
    "cooldownMs",
    "continuousTabSwitching",
  ]);
  const SITE_PROFILE_ROCKER_KEYS = new Set(["enabled"]);
  const SITE_RULE_MODULE_KEYS = new Set([
    "keyboard",
    "mouse",
    "superDrag",
    "wheel",
    "rocker",
    "cursor",
    "documentFormatter",
    "smartSelection",
    "tabFullTextSearch",
  ]);
  const EXCLUSION_RULE_KEYS = new Set(["pattern", "passKeys"]);
  const EXPORT_WRAPPER_KEYS = new Set([
    "keyboardSettings",
    "format",
    "formatVersion",
    "exportedAt",
    "extensionVersion",
    "source",
    "settings",
    "localAssets",
  ]);

  function migrateCommandName(commandName) {
    if (typeof commandName !== "string") return commandName;
    return commandName.startsWith(LEGACY_COMMAND_PREFIX)
      ? `${COMMAND_PREFIX}${commandName.slice(LEGACY_COMMAND_PREFIX.length)}`
      : commandName;
  }

  function migrateCommandNamespaces(input) {
    const next = schema.mergeSettings(input);
    for (const section of ["mouse", "superDrag", "wheel", "rocker"]) {
      // 结构不完整时先原样交给校验器，迁移层不能因为坏数据抛出 TypeError。
      if (!Array.isArray(next[section]?.bindings)) continue;
      next[section].bindings = next[section].bindings.map((binding) => {
        if (!binding || typeof binding !== "object" || Array.isArray(binding)) return binding;
        // 早期配置没有 options 字段；迁移时补齐空对象，仍让显式非法值交给校验器拒绝。
        return {
          ...binding,
          ...(Object.hasOwn(binding, "options") ? {} : { options: {} }),
          commandName: migrateCommandName(binding.commandName),
        };
      });
    }
    return next;
  }

  function migrate0To1(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 1;
    if (Array.isArray(input?.gestureBindings) && !input.mouse?.bindings) {
      next.mouse.bindings = input.gestureBindings;
    }
    delete next.gestureBindings;
    return next;
  }

  function migrate1To2(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 2;
    next.general ||= {};
    next.general.language ||= "auto";
    next.superDrag ||= schema.clone(schema.DEFAULT_SETTINGS.superDrag);
    next.wheel ||= schema.clone(schema.DEFAULT_SETTINGS.wheel);
    next.rocker ||= schema.clone(schema.DEFAULT_SETTINGS.rocker);
    return next;
  }

  function migrate2To3(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 3;
    next.privacy = { telemetry: false, remoteConfig: false, backgroundNetwork: false };
    next.cursor ||= schema.clone(schema.DEFAULT_SETTINGS.cursor);
    return next;
  }

  function migrate3To4(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 4;
    if (!Array.isArray(next.siteRules)) return next;
    next.siteRules = next.siteRules.map((rule) => {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) return rule;
      return {
        ...rule,
        matchType: rule.matchType == null ? "glob" : rule.matchType,
        enabled: rule.enabled == null ? true : rule.enabled,
      };
    });
    return next;
  }

  function migrate4To5(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 5;
    normalizeToolSettings(next, input?.tools);
    return next;
  }

  function migrate5To6(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 6;
    next.mouse.directionMode = "4-way";
    // 斜向不再是可识别的单段方向；移除旧的斜向绑定，避免迁移后出现空轨迹或失效绑定。
    for (const sectionName of ["mouse", "superDrag"]) {
      const bindings = next[sectionName]?.bindings;
      if (!Array.isArray(bindings)) continue;
      next[sectionName].bindings = bindings.filter((binding) =>
        !Array.isArray(binding?.pattern) ||
        binding.pattern.every((direction) => CARDINAL_DIRECTIONS.has(direction))
      );
    }
    return next;
  }

  function migrate6To7(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 7;
    // 站点配置档是可选字段；旧设置无需补写 profile，继续继承全局配置即可。
    return next;
  }

  function migrate7To8(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 8;
    next.browserStartup ||= schema.clone(schema.DEFAULT_SETTINGS.browserStartup);
    return next;
  }

  function migrate8To9(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 9;
    next.browserStartup ||= schema.clone(schema.DEFAULT_SETTINGS.browserStartup);
    return next;
  }

  function migrate9To10(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 10;
    return next;
  }

  function migrate10To11(input) {
    const next = schema.mergeSettings(input);
    next.schemaVersion = 11;
    return next;
  }

  // 历史资格和当前显示能力分开核验。覆盖项即使只剩标题，也不能跳过旧版检查。
  function toolEntryConflicts(tools, popupAllowed, menuAllowed) {
    const conflicts = [];
    const popup = tools?.popup;
    const unsupported = (id) => typeof id !== "string" ||
      (id.startsWith("tool:") && !popupAllowed(id.slice(5)));
    for (const zone of ["main", "drawer"]) {
      if (Array.isArray(popup?.[zone]) && popup[zone].some(unsupported)) {
        conflicts.push("tools.popup." + zone);
      }
    }
    if (Object.keys(popup?.overrides || {}).some(unsupported)) conflicts.push("tools.popup.overrides");
    for (const [path, ids, allowed] of [
      ["pinnedIds", tools?.pinnedIds, popupAllowed],
      ["contextMenu.toolIds", tools?.contextMenu?.toolIds, menuAllowed],
      ["actionToolIds", tools?.actionToolIds, popupAllowed],
      ["contextMenuToolIds", tools?.contextMenuToolIds, menuAllowed],
    ]) {
      if (Array.isArray(ids) && ids.some((id) => !allowed(id))) conflicts.push("tools." + path);
    }
    return conflicts;
  }

  function unsupportedFields(conflicts) {
    throw Object.assign(new Error("UNSUPPORTED_CONFIGURATION_FIELDS"), {
      code: "UNSUPPORTED_CONFIGURATION_FIELDS", conflicts,
    });
  }

  // 在克隆、合并或早期快照的 ID 过滤之前检查；旧档不能借新版注册表宣称新入口有效。
  function assertRawSettings(input, version) {
    if (!isRecord(input) || !Number.isSafeInteger(version) || version < 0) {
      unsupportedFields(["schemaVersion"]);
    }
    if (version > schema.CURRENT_SCHEMA_VERSION) return;
    const tools = input.tools;
    if (tools === undefined) return;
    if (version >= 9 && !isRecord(tools)) unsupportedFields(["tools"]);
    if (!isRecord(tools)) return;
    const modern = version >= 9;
    const allowed = (id, menu) => {
      if (!modern) return !schema.V12_ADDED_TOOLS.includes(id);
      if (version < 12 && !schema.V11_POPUP_TOOLS.includes(id)) return false;
      // 9、10 没有二维码，表格转换当时仅支持目录和选区。
      if (version <= 10 && (id === "qr.code" || (!menu && id === "table.convert"))) return false;
      return menu
        ? schema.supportsTool(id, "selection", "contextMenu")
        : schema.supportsTool(id, "action", "popup");
    };
    const conflicts = toolEntryConflicts(tools, (id) => allowed(id, false), (id) => allowed(id, true));
    if (conflicts.length) unsupportedFields(conflicts);
    if (Object.hasOwn(tools, "popup")) {
      // 结构校验必须看到原对象，否则危险自有键可能已被防御性合并丢弃。
      const errors = globalThis.BrowserToolboxSettingsValidator?.popupErrors?.(tools.popup);
      if (!errors || errors.length) unsupportedFields(["tools.popup"]);
    }
    if (!modern) return;
    for (const [owner, name, path] of [
      [tools, "pinnedIds", "tools.pinnedIds"],
      [tools.contextMenu, "toolIds", "tools.contextMenu.toolIds"],
      [tools, "actionToolIds", "tools.actionToolIds"],
      [tools, "contextMenuToolIds", "tools.contextMenuToolIds"],
    ]) {
      if (owner && Object.hasOwn(owner, name) &&
        (!Array.isArray(owner[name]) || new Set(owner[name]).size !== owner[name].length)) {
        unsupportedFields([path]);
      }
    }
  }

  // 只改变可写标识集合。缺失、空数组和自定义布局都不在这里重建。
  function migrate11To12(input) {
    assertRawSettings(input, 11);
    return { ...schema.clone(input), schemaVersion: 12 };
  }

  function isVersionOnlyUpgrade(raw, migrated) {
    if (raw?.schemaVersion !== 11 || migrated?.schemaVersion !== 12) return false;
    try {
      assertRawSettings(raw, 11);
    } catch {
      return false;
    }
    return globalThis.BrowserToolboxValueUtils.equalValues({ ...raw, schemaVersion: 12 }, migrated);
  }

  function normalizeToolIds(ids, defaults, max, source, surface) {
    if (!Array.isArray(ids)) return [...defaults];
    const result = [];
    const seen = new Set();
    for (const id of ids) {
      if (!schema.supportsTool(id, source, surface) || seen.has(id)) continue;
      seen.add(id);
      result.push(id);
      if (result.length === max) break;
    }
    return result;
  }

  function normalizeToolSettings(next, inputTools = {}) {
    const defaults = schema.DEFAULT_SETTINGS.tools;
    const source = inputTools && typeof inputTools === "object" && !Array.isArray(inputTools)
      ? inputTools
      : {};
    const legacyPinned = Array.isArray(source.actionToolIds) ? source.actionToolIds : null;
    const legacyContext = Array.isArray(source.contextMenuToolIds)
      ? source.contextMenuToolIds
      : null;
    const contextSource = source.contextMenu && typeof source.contextMenu === "object" &&
        !Array.isArray(source.contextMenu)
      ? source.contextMenu
      : {};
    // 先把未知字段带入新结构，再只规范化已知字段；这样未来版本字段不会在迁移时静默丢失。
    const mergedTools = schema.mergeSettings({ tools: defaults }, { tools: source }).tools;
    next.tools = mergedTools && typeof mergedTools === "object" && !Array.isArray(mergedTools)
      ? mergedTools
      : schema.clone(defaults);
    // 无 popup 时绝不补写；存在 popup 时保留原值（含损坏形态），由校验器或界面降级处理。
    if (Object.hasOwn(source, "popup")) {
      next.tools.popup = schema.clone(source.popup);
    } else {
      delete next.tools.popup;
    }
    next.tools.enabled = typeof source.enabled === "boolean" ? source.enabled : defaults.enabled;
    next.tools.pinnedIds = normalizeToolIds(
      Array.isArray(source.pinnedIds) ? source.pinnedIds : legacyPinned,
      defaults.pinnedIds,
      Infinity,
      "action",
      "popup",
    );
    if (
      !next.tools.contextMenu || typeof next.tools.contextMenu !== "object" ||
      Array.isArray(next.tools.contextMenu)
    ) {
      next.tools.contextMenu = schema.clone(defaults.contextMenu);
    }
    next.tools.contextMenu.enabled = typeof contextSource.enabled === "boolean"
      ? contextSource.enabled
      : defaults.contextMenu.enabled;
    next.tools.contextMenu.toolIds = normalizeToolIds(
      Array.isArray(contextSource.toolIds) ? contextSource.toolIds : legacyContext,
      defaults.contextMenu.toolIds,
      Infinity,
      "selection",
      "contextMenu",
    );
    if (!isRecord(next.tools.smartSelection)) {
      next.tools.smartSelection = schema.clone(defaults.smartSelection);
    }
    if (!isRecord(next.tools.tabFullTextSearch)) {
      next.tools.tabFullTextSearch = schema.clone(defaults.tabFullTextSearch);
    }
    const documentFormatter = source.documentFormatter;
    if (
      !next.tools.documentFormatter || typeof next.tools.documentFormatter !== "object" ||
      Array.isArray(next.tools.documentFormatter)
    ) {
      next.tools.documentFormatter = schema.clone(defaults.documentFormatter);
    }
    if (
      documentFormatter && typeof documentFormatter === "object" &&
      !Array.isArray(documentFormatter)
    ) {
      if (typeof documentFormatter.enabled === "boolean") {
        next.tools.documentFormatter.enabled = documentFormatter.enabled;
      }
      if (
        documentFormatter.autoFormat && typeof documentFormatter.autoFormat === "object" &&
        !Array.isArray(documentFormatter.autoFormat)
      ) {
        if (
          !next.tools.documentFormatter.autoFormat ||
          typeof next.tools.documentFormatter.autoFormat !== "object" ||
          Array.isArray(next.tools.documentFormatter.autoFormat)
        ) {
          next.tools.documentFormatter.autoFormat = schema.clone(
            defaults.documentFormatter.autoFormat,
          );
        }
        for (const format of Object.keys(next.tools.documentFormatter.autoFormat)) {
          if (typeof documentFormatter.autoFormat[format] === "boolean") {
            next.tools.documentFormatter.autoFormat[format] = documentFormatter.autoFormat[format];
          }
        }
      }
      if (
        Number.isInteger(documentFormatter.maxAutoBytes) &&
        documentFormatter.maxAutoBytes >= 0 &&
        documentFormatter.maxAutoBytes <= 10 * 1024 * 1024
      ) {
        next.tools.documentFormatter.maxAutoBytes = documentFormatter.maxAutoBytes;
      }
      if (
        documentFormatter.json && typeof documentFormatter.json === "object" &&
        !Array.isArray(documentFormatter.json)
      ) {
        if (
          !next.tools.documentFormatter.json ||
          typeof next.tools.documentFormatter.json !== "object" ||
          Array.isArray(next.tools.documentFormatter.json)
        ) {
          next.tools.documentFormatter.json = schema.clone(defaults.documentFormatter.json);
        }
        if (["original", "ascending", "descending"].includes(documentFormatter.json.defaultSort)) {
          next.tools.documentFormatter.json.defaultSort = documentFormatter.json.defaultSort;
        }
        if (
          documentFormatter.json.defaultCollapseDepth === null ||
          (Number.isInteger(documentFormatter.json.defaultCollapseDepth) &&
            documentFormatter.json.defaultCollapseDepth >= 0 &&
            documentFormatter.json.defaultCollapseDepth <= 96)
        ) {
          next.tools.documentFormatter.json.defaultCollapseDepth =
            documentFormatter.json.defaultCollapseDepth;
        }
      }
    }
    delete next.tools.actionToolIds;
    delete next.tools.contextMenuToolIds;
    return next;
  }

  function isRecord(value) {
    return value != null && typeof value === "object" && !Array.isArray(value);
  }

  function addUnknownField(output, path) {
    if (!path || output.length >= MAX_UNKNOWN_FIELDS || output.includes(path)) return;
    output.push(path);
  }

  function collectObjectUnknownFields(value, allowedKeys, path, output) {
    if (!isRecord(value)) return;
    for (const key of Object.keys(value)) {
      if (!allowedKeys.has(key)) addUnknownField(output, path ? `${path}.${key}` : key);
    }
  }

  function collectBindingUnknownFields(bindings, path, output) {
    if (!Array.isArray(bindings)) return;
    for (const [index, binding] of bindings.entries()) {
      collectObjectUnknownFields(binding, BINDING_KEYS, `${path}[${index}]`, output);
      // options 是命令注册表定义的开放数据对象，不能把每个命令选项误报成未知字段。
    }
  }

  /**
   * 收集设置对象中无法由当前元数据识别的字段路径。
   * @param {unknown} settings 设置对象。
   * @returns {Array<string>} 未知字段路径。
   */
  function collectSettingsUnknownFields(settings) {
    const output = [];
    if (!isRecord(settings)) {
      addUnknownField(output, "settings");
      return output;
    }
    collectObjectUnknownFields(settings, ROOT_SETTING_KEYS, "", output);
    for (const [sectionName, keys] of Object.entries(SECTION_KEYS)) {
      const section = settings[sectionName];
      collectObjectUnknownFields(section, keys, sectionName, output);
      if (
        sectionName !== "general" && sectionName !== "keyboard" && sectionName !== "cursor" &&
        sectionName !== "privacy"
      ) {
        collectBindingUnknownFields(section?.bindings, `${sectionName}.bindings`, output);
      }
    }
    collectObjectUnknownFields(
      settings.browserStartup,
      BROWSER_STARTUP_KEYS,
      "browserStartup",
      output,
    );
    const contextMenu = settings.tools?.contextMenu;
    collectObjectUnknownFields(contextMenu, TOOL_CONTEXT_MENU_KEYS, "tools.contextMenu", output);
    if (settings.tools && Object.hasOwn(settings.tools, "popup")) {
      const popup = settings.tools.popup;
      collectObjectUnknownFields(popup, TOOL_POPUP_KEYS, "tools.popup", output);
      if (isRecord(popup?.overrides)) {
        for (const [blockId, overrideValue] of Object.entries(popup.overrides)) {
          collectObjectUnknownFields(
            overrideValue,
            TOOL_POPUP_OVERRIDE_KEYS,
            `tools.popup.overrides.${blockId}`,
            output,
          );
        }
      }
    }
    collectObjectUnknownFields(
      settings.tools?.smartSelection,
      TOOL_SMART_SELECTION_KEYS,
      "tools.smartSelection",
      output,
    );
    collectObjectUnknownFields(
      settings.tools?.tabFullTextSearch,
      TOOL_TAB_FULL_TEXT_SEARCH_KEYS,
      "tools.tabFullTextSearch",
      output,
    );
    const documentFormatter = settings.tools?.documentFormatter;
    collectObjectUnknownFields(
      documentFormatter,
      TOOL_DOCUMENT_FORMATTER_KEYS,
      "tools.documentFormatter",
      output,
    );
    collectObjectUnknownFields(
      documentFormatter?.autoFormat,
      TOOL_DOCUMENT_FORMAT_KEYS,
      "tools.documentFormatter.autoFormat",
      output,
    );
    collectObjectUnknownFields(
      documentFormatter?.json,
      TOOL_DOCUMENT_JSON_KEYS,
      "tools.documentFormatter.json",
      output,
    );
    collectBindingUnknownFields(settings.gestureBindings, "gestureBindings", output);
    if (Array.isArray(settings.siteRules)) {
      for (const [index, rule] of settings.siteRules.entries()) {
        const path = `siteRules[${index}]`;
        collectObjectUnknownFields(rule, SITE_RULE_KEYS, path, output);
        collectObjectUnknownFields(rule?.modules, SITE_RULE_MODULE_KEYS, `${path}.modules`, output);
        const profilePath = `${path}.profile`;
        collectObjectUnknownFields(rule?.profile, SITE_PROFILE_KEYS, profilePath, output);
        collectObjectUnknownFields(
          rule?.profile?.mouse,
          SITE_PROFILE_MOUSE_KEYS,
          `${profilePath}.mouse`,
          output,
        );
        collectObjectUnknownFields(
          rule?.profile?.superDrag,
          SITE_PROFILE_SUPER_DRAG_KEYS,
          `${profilePath}.superDrag`,
          output,
        );
        collectObjectUnknownFields(
          rule?.profile?.wheel,
          SITE_PROFILE_WHEEL_KEYS,
          `${profilePath}.wheel`,
          output,
        );
        collectObjectUnknownFields(
          rule?.profile?.rocker,
          SITE_PROFILE_ROCKER_KEYS,
          `${profilePath}.rocker`,
          output,
        );
      }
    }
    if (Array.isArray(settings.exclusionRules)) {
      for (const [index, rule] of settings.exclusionRules.entries()) {
        collectObjectUnknownFields(rule, EXCLUSION_RULE_KEYS, `exclusionRules[${index}]`, output);
      }
    }
    return output;
  }

  // 工作区独立保存在本机。只在导入文件时排除这个顶层键，常规迁移仍能读取存量配置。
  function prepareImportedSettings(settings, current = {}) {
    assertRawSettings(settings, Object.hasOwn(settings, "schemaVersion") ? settings.schemaVersion : 0);
    const next = { ...settings };
    if (Object.hasOwn(current, WORKSPACE_KEY)) next[WORKSPACE_KEY] = current[WORKSPACE_KEY];
    else delete next[WORKSPACE_KEY];
    return schema.clone(next);
  }

  /**
   * 收集导出包装层和设置层的未知字段，并区分是否会被保留。
   * @param {Object} payload 导出文件对象。
   * @returns {{unknown: Array<string>, preserved: Array<string>, ignored: Array<string>}} 字段报告。
   */
  function collectExportUnknownFields(payload) {
    const ignored = [];
    // 优先报告保留键，避免大量未知字段占满报告名额。
    if (isRecord(payload.settings) && Object.hasOwn(payload.settings, WORKSPACE_KEY)) {
      addUnknownField(ignored, `settings.${WORKSPACE_KEY}`);
    }
    collectObjectUnknownFields(payload, EXPORT_WRAPPER_KEYS, "", ignored);
    const preserved = collectSettingsUnknownFields(payload.settings)
      .filter((path) => path !== WORKSPACE_KEY)
      .map((path) => `settings.${path}`);
    const unknown = [...ignored, ...preserved];
    // 本地资源刻意不跨设备导入；有内容时要明确列出，而不是静默忽略。
    if (
      ignored.length < MAX_UNKNOWN_FIELDS && Object.hasOwn(payload, "localAssets") &&
      (!Array.isArray(payload.localAssets) || payload.localAssets.length > 0)
    ) {
      ignored.push("localAssets");
      unknown.push("localAssets");
    }
    return {
      unknown,
      preserved,
      ignored,
    };
  }

  /**
   * 创建稳定的规范导出对象。
   * @param {Object} settings 待导出的设置。
   * @param {Object} [options] 导出元数据。
   * @returns {Object} 导出对象。
   */
  function createExportPayload(
    settings,
    { extensionVersion = "", exportedAt, keyboardSettings } = {},
  ) {
    const payload = {
      format: EXPORT_FORMAT,
      formatVersion: CURRENT_EXPORT_FORMAT_VERSION,
      exportedAt: exportedAt || new Date().toISOString(),
      extensionVersion,
      source: "BrowserToolbox",
      settings: schema.clone(settings),
      // 本地指针二进制资源不进入导出文件，避免悬空引用和意外跨设备传播。
      localAssets: [],
    };
    if (keyboardSettings) {
      // 逻辑字段跨版本导出；索引、分片、迁移记录、Mark 和 session 均不进入文件。
      payload.keyboardSettings = {
        formatVersion: 1,
        values: Object.fromEntries(
          KEYBOARD_EXPORT_FIELDS.filter((key) => Object.hasOwn(keyboardSettings, key))
            .map((key) => [key, schema.clone(keyboardSettings[key])]),
        ),
      };
    }
    return payload;
  }

  /**
   * 解析当前或兼容旧版的导出包装。
   * @param {unknown} payload 导出对象。
   * @returns {BrowserToolboxExportParseResult|null} 解析结果或非本项目格式。
   */
  function parseExportPayload(payload) {
    if (!isRecord(payload) || !EXPORT_FORMATS.includes(payload.format)) return null;
    if (!isRecord(payload.settings)) return { ok: false, code: "invalid-settings" };
    const formatVersion = payload.formatVersion == null ? 1 : payload.formatVersion;
    if (formatVersion !== CURRENT_EXPORT_FORMAT_VERSION) {
      return { ok: false, code: "unsupported-format-version" };
    }
    if (
      payload.keyboardSettings !== undefined &&
      (payload.keyboardSettings?.formatVersion !== 1 || !isRecord(payload.keyboardSettings.values))
    ) {
      return { ok: false, code: "unsupported-keyboard-format" };
    }
    const report = collectExportUnknownFields(payload);
    let settings;
    try {
      settings = prepareImportedSettings(payload.settings);
    } catch (failure) {
      if (failure.code !== "UNSUPPORTED_CONFIGURATION_FIELDS") throw failure;
      return { ok: false, code: "invalid-settings", ...report };
    }
    const keyboardSettings = payload.keyboardSettings
      ? Object.fromEntries(
        KEYBOARD_EXPORT_FIELDS.filter((key) => Object.hasOwn(payload.keyboardSettings.values, key))
          .map((key) => [key, schema.clone(payload.keyboardSettings.values[key])]),
      )
      : undefined;
    for (const key of Object.keys(payload.keyboardSettings?.values || {})) {
      if (!KEYBOARD_EXPORT_FIELDS.includes(key)) {
        report.ignored.push(`keyboardSettings.values.${key}`);
      }
    }
    return {
      ok: true,
      format: payload.format,
      formatVersion,
      settings,
      ...report,
      keyboardSettings,
    };
  }

  /**
   * 将设置从旧 schema 逐级迁移到当前版本。
   * @param {Object} input 旧设置。
   * @returns {Object} 当前 schema 设置。
   */
  function migrate(input = {}) {
    // 先保留旧版本原始字段，避免默认配置提前补齐后遮蔽 gestureBindings 等迁移入口。
    let version = input && Object.hasOwn(input, "schemaVersion") ? input.schemaVersion : 0;
    assertRawSettings(input, version);
    let current = schema.clone(input);
    if (version > schema.CURRENT_SCHEMA_VERSION) return current;
    const modern = version >= 9;
    while (version < schema.CURRENT_SCHEMA_VERSION) {
      if (version === 0) current = migrate0To1(current);
      else if (version === 1) current = migrate1To2(current);
      else if (version === 2) current = migrate2To3(current);
      else if (version === 3) current = migrate3To4(current);
      else if (version === 4) current = migrate4To5(current);
      else if (version === 5) current = migrate5To6(current);
      else if (version === 6) current = migrate6To7(current);
      else if (version === 7) current = migrate7To8(current);
      else if (version === 8) current = migrate8To9(current);
      else if (version === 9) current = migrate9To10(current);
      else if (version === 10) current = migrate10To11(current);
      else if (version === 11) current = migrate11To12(current);
      else throw new Error(`Unsupported settings schema: ${version}`);
      version = current.schemaVersion;
    }
    // 现代档保留显式非法类型交给校验器拒绝，只有早期格式需要过滤、去重和补值。
    if (modern) {
      const tools = current.tools;
      if (isRecord(tools)) {
        if (Object.hasOwn(tools, "actionToolIds")) {
          if (!Object.hasOwn(tools, "pinnedIds")) tools.pinnedIds = tools.actionToolIds;
          delete tools.actionToolIds;
        }
        if (Object.hasOwn(tools, "contextMenuToolIds")) {
          if (!Object.hasOwn(tools, "contextMenu")) tools.contextMenu = {};
          if (isRecord(tools.contextMenu) && !Object.hasOwn(tools.contextMenu, "toolIds")) {
            tools.contextMenu.toolIds = tools.contextMenuToolIds;
          }
          delete tools.contextMenuToolIds;
        }
      }
    } else {
      normalizeToolSettings(current, current.tools);
    }
    const result = migrateCommandNamespaces(current);
    if (schema.omitsPinnedIds(input)) delete result.tools.pinnedIds;
    return result;
  }

  /**
   * 解析并迁移导出文件中的设置。
   * @param {unknown} payload 导出对象。
   * @returns {BrowserToolboxExportParseResult|null} 迁移结果。
   */
  function migrateExportPayload(payload) {
    const parsed = parseExportPayload(payload);
    if (!parsed || !parsed.ok) return parsed;
    if (parsed.settings.schemaVersion > schema.CURRENT_SCHEMA_VERSION) {
      return { ok: false, code: "invalid-settings" };
    }
    return { ...parsed, settings: migrate(parsed.settings) };
  }

    return Object.freeze({
      COMMAND_PREFIX,
      LEGACY_COMMAND_PREFIX,
      EXPORT_FORMAT,
      LEGACY_EXPORT_FORMAT,
      CURRENT_EXPORT_FORMAT_VERSION,
      EXPORT_FORMATS,
      KEYBOARD_EXPORT_FIELDS,
      migrate0To1,
      migrate1To2,
      migrate2To3,
      migrate3To4,
      migrate4To5,
      migrate5To6,
      migrate6To7,
      migrate7To8,
      migrate8To9,
      migrate9To10,
      migrate10To11,
      migrate11To12,
      toolEntryConflicts,
      isVersionOnlyUpgrade,
      normalizeToolSettings,
      migrateCommandName,
      migrateCommandNamespaces,
      collectSettingsUnknownFields,
      collectExportUnknownFields,
      prepareImportedSettings,
      migrate,
      createExportPayload,
      parseExportPayload,
      migrateExportPayload,
    });
  }

  function ensureMigrations() {
    migrationsInstance ||= initializeMigrations();
    return migrationsInstance;
  }

  globalThis.BrowserToolboxSettingsMigrations = isContentWebPage
    ? Object.freeze({
      get COMMAND_PREFIX() { return ensureMigrations().COMMAND_PREFIX; },
      get LEGACY_COMMAND_PREFIX() { return ensureMigrations().LEGACY_COMMAND_PREFIX; },
      get EXPORT_FORMAT() { return ensureMigrations().EXPORT_FORMAT; },
      get LEGACY_EXPORT_FORMAT() { return ensureMigrations().LEGACY_EXPORT_FORMAT; },
      get CURRENT_EXPORT_FORMAT_VERSION() { return ensureMigrations().CURRENT_EXPORT_FORMAT_VERSION; },
      get EXPORT_FORMATS() { return ensureMigrations().EXPORT_FORMATS; },
      get KEYBOARD_EXPORT_FIELDS() { return ensureMigrations().KEYBOARD_EXPORT_FIELDS; },
      migrate0To1: (input) => ensureMigrations().migrate0To1(input),
      migrate1To2: (input) => ensureMigrations().migrate1To2(input),
      migrate2To3: (input) => ensureMigrations().migrate2To3(input),
      migrate3To4: (input) => ensureMigrations().migrate3To4(input),
      migrate4To5: (input) => ensureMigrations().migrate4To5(input),
      migrate5To6: (input) => ensureMigrations().migrate5To6(input),
      migrate6To7: (input) => ensureMigrations().migrate6To7(input),
      migrate7To8: (input) => ensureMigrations().migrate7To8(input),
      migrate8To9: (input) => ensureMigrations().migrate8To9(input),
      migrate9To10: (input) => ensureMigrations().migrate9To10(input),
      migrate10To11: (input) => ensureMigrations().migrate10To11(input),
      migrate11To12: (input) => ensureMigrations().migrate11To12(input),
      toolEntryConflicts: (...args) => ensureMigrations().toolEntryConflicts(...args),
      isVersionOnlyUpgrade: (raw, migrated) => ensureMigrations().isVersionOnlyUpgrade(raw, migrated),
      normalizeToolSettings: (next, inputTools) => ensureMigrations().normalizeToolSettings(next, inputTools),
      migrateCommandName: (commandName) => ensureMigrations().migrateCommandName(commandName),
      migrateCommandNamespaces: (input) => ensureMigrations().migrateCommandNamespaces(input),
      collectSettingsUnknownFields: (settings) => ensureMigrations().collectSettingsUnknownFields(settings),
      collectExportUnknownFields: (payload) => ensureMigrations().collectExportUnknownFields(payload),
      prepareImportedSettings: (settings, current) => ensureMigrations().prepareImportedSettings(settings, current),
      migrate: (input) => ensureMigrations().migrate(input),
      createExportPayload: (settings, options) => ensureMigrations().createExportPayload(settings, options),
      parseExportPayload: (payload) => ensureMigrations().parseExportPayload(payload),
      migrateExportPayload: (payload) => ensureMigrations().migrateExportPayload(payload),
    })
    : ensureMigrations();
})();
