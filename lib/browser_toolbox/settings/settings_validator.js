// 配置边界校验。校验函数只返回结果，不直接写入 storage。
/**
 * 设置校验结果。
 * @typedef {Object} BrowserToolboxSettingsValidation
 * @property {boolean} ok 是否通过。
 * @property {Array<string>} errors 错误信息。
 * @property {Object} value 合并后的设置值。
 */
(function () {
  const schema = globalThis.BrowserToolboxSettingsSchema;
  const moduleRegistry = globalThis.BrowserToolboxModuleRegistry;
  const browserStartupApi = globalThis.BrowserToolboxBrowserStartup;
  // 普通网页内容脚本仅安装同步门面；首次调用校验器或访问常量表时再初始化规则集合与闭包。
  const isContentWebPage = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id) &&
    ["http:", "https:", "file:"].includes(globalThis.location?.protocol) &&
    !globalThis.isUnitTests && !globalThis.vimiumDomTestsAreRunning;

  // 延迟初始化状态机：null（未构建）-> 已冻结的完整校验器对象。
  let validatorInstance = null;

  function initializeValidator() {
    const browserStartupUrlMaxLength = browserStartupApi?.MAX_URL_LENGTH || 2048;
    const UNSAFE_OWN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
    // 拒绝 C0/C1 控制字符以及双向覆盖/隔离控制字符。
    const POPUP_FORBIDDEN_LABEL_CHARS = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
    const CURSOR_ASSET_PATTERN = /^browserToolboxCursor-[a-z0-9-]{8,80}$/;
    // 旧指针资源键只读兼容，避免升级后已有本地 PNG 失效；新上传始终使用新前缀。
    const LEGACY_CURSOR_ASSET_PATTERN = /^openKeyMouseCursor-[a-z0-9-]{8,80}$/;
    const SITE_RULE_MATCH_TYPES = Object.freeze(["glob", "regex"]);
    const NATIVE_BYPASS_MODIFIERS = Object.freeze(["Alt", "Control", "Meta", "Shift"]);
    const INPUT_SOURCES = Object.freeze({
      mouse: "mouseGesture",
      superDrag: "superDrag",
      wheel: "wheel",
      rocker: "rocker",
    });
    const SITE_RULE_MODULES = new Set(moduleRegistry.SITE_RULE_MODULE_IDS);
    const DOCUMENT_FORMATS = Object.freeze(["json", "xml", "css", "javascript", "java"]);
    const SITE_PROFILE_PRESETS = new Set(["balanced", "editor", "reading", "custom"]);
    const SITE_PROFILE_SECTION_KEYS = Object.freeze({
      mouse: new Set([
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
      ]),
      superDrag: new Set(["enabled", "nativeBypassModifier"]),
      wheel: new Set(["enabled", "threshold", "cooldownMs", "continuousTabSwitching"]),
      rocker: new Set(["enabled"]),
    });

    const ranges = {
      activationDistancePx: [1, 200],
      sampleDistancePx: [1, 100],
      minimumSegmentDistancePx: [2, 500],
      turnHysteresisDegrees: [0, 45],
      maxSegments: [1, 8],
      maxDurationMs: [100, 10000],
      threshold: [10, 2000],
      cooldownMs: [0, 5000],
    };

  function pattern(value) {
    return Array.isArray(value) && value.length > 0 && value.length <= 8 &&
      value.every((direction) => ["U", "D", "L", "R"].includes(direction));
  }

  function validateNumber(value, name, errors) {
    const [min, max] = ranges[name];
    if (!Number.isFinite(value) || value < min || value > max) {
      errors.push(`${name} must be between ${min} and ${max}.`);
    }
  }

  function isPlainData(value, depth = 0) {
    if (depth > 5) return false;
    if (value == null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (Array.isArray(value)) return value.every((item) => isPlainData(item, depth + 1));
    if (typeof value !== "object" || value.constructor !== Object) return false;
    return Object.values(value).every((item) => isPlainData(item, depth + 1));
  }

  function section(value, name, errors) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`${name} must be an object.`);
      return {};
    }
    return value;
  }

  function booleanField(value, name, errors) {
    if (typeof value !== "boolean") errors.push(`${name} must be a boolean.`);
  }

  function stringField(value, name, errors, maxLength = 4096) {
    if (typeof value !== "string" || value.length > maxLength) {
      errors.push(`${name} must be a bounded string.`);
    }
  }

  function validateBrowserStartupUrl(value) {
    if (browserStartupApi?.validateUrl) return browserStartupApi.validateUrl(value);
    if (typeof value !== "string") return { ok: false, code: "type" };
    if (value.length > browserStartupUrlMaxLength) return { ok: false, code: "too-long" };
    if (value === "") return { ok: true, url: "" };
    if (value !== value.trim()) return { ok: false, code: "whitespace" };
    try {
      const parsed = new URL(value);
      if (!new Set(["http:", "https:"]).has(parsed.protocol) || !parsed.hostname) {
        return { ok: false, code: "protocol" };
      }
    } catch (_) {
      return { ok: false, code: "invalid" };
    }
    return { ok: true, url: value };
  }

  function validateBrowserStartup(startup, errors) {
    booleanField(startup.enabled, "browserStartup.enabled", errors);
    booleanField(startup.newTabEnabled, "browserStartup.newTabEnabled", errors);
    const validation = validateBrowserStartupUrl(startup.url);
    const urlRequired = startup.enabled === true || startup.newTabEnabled === true;
    if (urlRequired && validation.ok && !validation.url) {
      errors.push("browserStartup.url is required.");
    } else if (!validation.ok) {
      errors.push(validation.code === "too-long"
        ? "browserStartup.url is too long."
        : "browserStartup.url must be a valid HTTP(S) URL.");
    }
  }

  function bindingPatternKey(value) {
    return Array.isArray(value) ? value.join(">") : "";
  }

  function validateToolIds(ids, name, max, source, surface, errors) {
    if (!Array.isArray(ids)) {
      errors.push(`${name} must be an array of tool IDs.`);
      return;
    }
    if (ids.length > max) {
      errors.push(`${name} must contain at most ${max} tool IDs.`);
      return;
    }
    const seen = new Set();
    for (const id of ids) {
      if (!schema.supportsTool(id, source, surface) || seen.has(id)) {
        errors.push(name + " 包含无效或重复的工具 ID。");
      }
      seen.add(id);
    }
  }

  function isPlainRecord(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  function hasUnsafeOwnKey(value) {
    if (!value || typeof value !== "object") return false;
    return Object.getOwnPropertyNames(value).some((key) => UNSAFE_OWN_KEYS.has(key));
  }

  function validatePopupLabel(value, path, errors, maxCodepoints) {
    if (typeof value !== "string") {
      errors.push(`${path} must be a string.`);
      return;
    }
    if (POPUP_FORBIDDEN_LABEL_CHARS.test(value)) {
      errors.push(`${path} contains forbidden control characters.`);
      return;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      errors.push(`${path} must not be empty.`);
      return;
    }
    if ([...trimmed].length > maxCodepoints) {
      errors.push(`${path} must be at most ${maxCodepoints} characters.`);
    }
  }

  function validatePopupLayout(rawPopup, errors) {
    const spec = schema.POPUP_LAYOUT_SPEC;
    if (!isPlainRecord(rawPopup)) {
      errors.push("tools.popup must be a plain object.");
      return;
    }
    if (hasUnsafeOwnKey(rawPopup)) {
      errors.push("tools.popup contains an unsafe key.");
      return;
    }
    const topAllowed = new Set(spec.TOP_LEVEL_KEYS);
    for (const key of Object.keys(rawPopup)) {
      if (!topAllowed.has(key)) errors.push(`tools.popup.${key} is not allowed.`);
    }
    const preset = rawPopup.preset;
    const isCustom = preset === "custom";
    const presetDef = !isCustom && typeof preset === "string" && Object.hasOwn(spec.FROZEN_PRESETS, preset)
      ? spec.FROZEN_PRESETS[preset]
      : null;
    if (!isCustom && !presetDef) {
      errors.push("tools.popup.preset is invalid.");
      return;
    }
    const hasMain = Object.hasOwn(rawPopup, "main");
    const hasDrawer = Object.hasOwn(rawPopup, "drawer");
    if (isCustom && (!hasMain || !hasDrawer)) {
      if (!hasMain) errors.push("tools.popup.main is required for custom layout.");
      if (!hasDrawer) errors.push("tools.popup.drawer is required for custom layout.");
    }
    const checkList = (list, zoneName, seenAll) => {
      if (!Array.isArray(list)) {
        errors.push(`tools.popup.${zoneName} must be an array.`);
        return null;
      }
      const zoneSeen = new Set();
      for (let i = 0; i < list.length; i += 1) {
        const id = list[i];
        if (typeof id !== "string" || !Object.hasOwn(spec.BLOCK_SPECS, id)) {
          errors.push(`tools.popup.${zoneName}[${i}] is an invalid block ID.`);
          continue;
        }
        if (zoneSeen.has(id) || seenAll.has(id)) {
          errors.push(`tools.popup.${zoneName}[${i}] duplicates block ID: ${id}.`);
          continue;
        }
        zoneSeen.add(id);
        seenAll.add(id);
      }
      return list;
    };
    const rawSeen = new Set();
    const rawMain = hasMain ? checkList(rawPopup.main, "main", rawSeen) : null;
    const rawDrawer = hasDrawer ? checkList(rawPopup.drawer, "drawer", rawSeen) : null;
    // 展开后再次检查跨区重复与总数上限，避免内置预设只修改单区时引入重复 ID。
    const effectiveMain = hasMain && Array.isArray(rawMain) ? rawMain : (presetDef ? [...presetDef.main] : []);
    const effectiveDrawer = hasDrawer && Array.isArray(rawDrawer) ? rawDrawer : (presetDef ? [...presetDef.drawer] : []);
    const effectiveSet = new Set();
    for (const [zoneName, list] of [["main", effectiveMain], ["drawer", effectiveDrawer]]) {
      for (let i = 0; i < list.length; i += 1) {
        const id = list[i];
        if (typeof id !== "string" || !Object.hasOwn(spec.BLOCK_SPECS, id)) continue;
        if (effectiveSet.has(id)) {
          if (!hasMain || !hasDrawer) {
            errors.push(`tools.popup.${zoneName}[${i}] duplicates an inherited block ID: ${id}.`);
          }
          continue;
        }
        effectiveSet.add(id);
      }
    }
    if (effectiveSet.size > spec.MAX_BLOCKS) {
      errors.push(`tools.popup must contain at most ${spec.MAX_BLOCKS} blocks.`);
    }
    if (Object.hasOwn(rawPopup, "overrides")) {
      const overrides = rawPopup.overrides;
      if (!isPlainRecord(overrides)) {
        errors.push("tools.popup.overrides must be a plain object.");
        return;
      }
      if (hasUnsafeOwnKey(overrides)) {
        errors.push("tools.popup.overrides contains an unsafe key.");
        return;
      }
      const allowedOverrideKeys = new Set(spec.OVERRIDE_KEYS);
      const allowedAligns = new Set(spec.ALLOWED_ALIGNS);
      for (const [blockId, patch] of Object.entries(overrides)) {
        const path = `tools.popup.overrides.${blockId}`;
        if (!Object.hasOwn(spec.BLOCK_SPECS, blockId)) {
          errors.push(`${path} references an unknown block ID.`);
          continue;
        }
        const blockSpec = spec.BLOCK_SPECS[blockId];
        if (!blockSpec.configurable) {
          errors.push(`${path} cannot override a fixed composite block.`);
          continue;
        }
        if (!effectiveSet.has(blockId)) {
          errors.push(`${path} references an unassembled block.`);
          continue;
        }
        if (!isPlainRecord(patch)) {
          errors.push(`${path} must be a plain object.`);
          continue;
        }
        if (hasUnsafeOwnKey(patch)) {
          errors.push(`${path} contains an unsafe key.`);
          continue;
        }
        for (const key of Object.keys(patch)) {
          if (!allowedOverrideKeys.has(key)) errors.push(`${path}.${key} is not allowed.`);
        }
        if (Object.hasOwn(patch, "size") && !blockSpec.allowedSizes.includes(patch.size)) {
          errors.push(`${path}.size is invalid.`);
        }
        if (Object.hasOwn(patch, "align") && !allowedAligns.has(patch.align)) {
          errors.push(`${path}.align is invalid.`);
        }
        const hasShort = Object.hasOwn(patch, "short");
        const hasLabel = Object.hasOwn(patch, "label");
        if (hasShort && hasLabel) {
          errors.push(`${path} cannot specify both short and label.`);
        }
        if (hasShort) {
          if (typeof patch.short !== "boolean" || !blockSpec.shortEligible) {
            errors.push(`${path}.short is invalid.`);
          }
        }
        if (hasLabel) {
          validatePopupLabel(patch.label, `${path}.label`, errors, spec.MAX_LABEL_CODEPOINTS);
        }
      }
    }
  }

  function validateTools(tools, errors, rawTools = undefined) {
    if (!tools || typeof tools !== "object" || Array.isArray(tools)) {
      section(tools, "tools", errors);
      return;
    }
    booleanField(tools.enabled, "tools.enabled", errors);
    validateToolIds(tools.pinnedIds, "tools.pinnedIds", Infinity, "action", "popup", errors);
    if (rawTools && typeof rawTools === "object" && Object.hasOwn(rawTools, "popup")) {
      validatePopupLayout(rawTools.popup, errors);
    } else if (Object.hasOwn(tools, "popup")) {
      validatePopupLayout(tools.popup, errors);
    }
    const contextMenu = section(tools.contextMenu, "tools.contextMenu", errors);
    booleanField(contextMenu.enabled, "tools.contextMenu.enabled", errors);
    validateToolIds(
      contextMenu.toolIds,
      "tools.contextMenu.toolIds",
      Infinity,
      "selection",
      "contextMenu",
      errors,
    );
    const smartSelection = section(tools.smartSelection, "tools.smartSelection", errors);
    booleanField(smartSelection.enabled, "tools.smartSelection.enabled", errors);
    booleanField(smartSelection.contextMenu, "tools.smartSelection.contextMenu", errors);
    const tabFullTextSearch = section(tools.tabFullTextSearch, "tools.tabFullTextSearch", errors);
    booleanField(tabFullTextSearch.enabled, "tools.tabFullTextSearch.enabled", errors);
    const documentFormatter = section(tools.documentFormatter, "tools.documentFormatter", errors);
    booleanField(documentFormatter.enabled, "tools.documentFormatter.enabled", errors);
    const autoFormat = section(
      documentFormatter.autoFormat,
      "tools.documentFormatter.autoFormat",
      errors,
    );
    for (const format of DOCUMENT_FORMATS) {
      booleanField(autoFormat[format], `tools.documentFormatter.autoFormat.${format}`, errors);
    }
    if (
      !Number.isInteger(documentFormatter.maxAutoBytes) ||
      documentFormatter.maxAutoBytes < 0 ||
      documentFormatter.maxAutoBytes > 10 * 1024 * 1024
    ) errors.push("tools.documentFormatter.maxAutoBytes is invalid.");
    const json = section(documentFormatter.json, "tools.documentFormatter.json", errors);
    if (![
      "original",
      "ascending",
      "descending",
    ].includes(json.defaultSort)) errors.push("tools.documentFormatter.json.defaultSort is invalid.");
    if (
      json.defaultCollapseDepth !== null &&
      (!Number.isInteger(json.defaultCollapseDepth) ||
        json.defaultCollapseDepth < 0 || json.defaultCollapseDepth > 96)
    ) errors.push("tools.documentFormatter.json.defaultCollapseDepth is invalid.");
  }

  function validateBindings(bindings, registry, errors, kind) {
    if (!Array.isArray(bindings)) {
      errors.push(`${kind}.bindings must be an array.`);
      return;
    }
    const seen = new Set();
    for (const binding of bindings) {
      if (!binding || typeof binding !== "object") {
        errors.push(`${kind} contains an invalid binding.`);
        continue;
      }
      if (binding.id != null) stringField(binding.id, `${kind}.binding.id`, errors, 128);
      stringField(binding.commandName, `${kind}.binding.commandName`, errors, 128);
      if (binding.enabled != null) booleanField(binding.enabled, `${kind}.binding.enabled`, errors);
      if (
        !Object.hasOwn(binding, "options") || binding.options == null ||
        !isPlainData(binding.options) || Array.isArray(binding.options)
      ) {
        errors.push(`${kind}.binding.options must be a plain object.`);
      }
      const key = `${binding.context || ""}:${binding.button || ""}:${binding.direction || ""}:${
        binding.sequence || ""
      }:${bindingPatternKey(binding.pattern)}`;
      if (binding.enabled !== false && seen.has(key)) {
        errors.push(`Duplicate ${kind} binding: ${key}`);
      }
      if (binding.enabled !== false) seen.add(key);
      if (kind !== "wheel" && kind !== "rocker" && !pattern(binding.pattern)) {
        errors.push(`${kind} binding has an invalid pattern.`);
      }
      if (
        kind === "wheel" &&
        (!["LEFT_BUTTON", "RIGHT_BUTTON", "MIDDLE_BUTTON"].includes(binding.button) ||
          !["UP", "DOWN"].includes(binding.direction))
      ) {
        errors.push("wheel binding has an invalid button or direction.");
      }
      if (
        kind === "rocker" &&
        !["HOLD_RIGHT_THEN_CLICK_LEFT", "HOLD_LEFT_THEN_CLICK_RIGHT"].includes(binding.sequence)
      ) {
        errors.push("rocker binding has an invalid sequence.");
      }
      if (kind === "superDrag" && !["LINK", "SELECTED_TEXT", "IMAGE"].includes(binding.context)) {
        errors.push("superDrag binding has an invalid context.");
      }
      if (registry?.validateBinding) {
        const commandResult = registry.validateBinding({
          ...binding,
          source: INPUT_SOURCES[kind],
        });
        if (!commandResult.ok) errors.push(commandResult.error);
      } else if (registry && !registry.getCommand?.(binding.commandName)) {
        errors.push(`Unknown command: ${binding.commandName}`);
      }
    }
  }

  function validateProfileNumber(value, name, path, errors) {
    const [min, max] = ranges[name];
    if (!Number.isFinite(value) || value < min || value > max) {
      errors.push(`${path} must be between ${min} and ${max}.`);
    }
    if (name === "maxSegments" && !Number.isInteger(value)) {
      errors.push(`${path} must be an integer.`);
    }
  }

  function validateProfileSection(value, sectionName, errors) {
    if (value == null) return;
    if (typeof value !== "object" || Array.isArray(value)) {
      errors.push(`siteRules.profile.${sectionName} must be an object.`);
      return;
    }
    const path = `siteRules.profile.${sectionName}`;
    if (Object.hasOwn(value, "enabled")) booleanField(value.enabled, `${path}.enabled`, errors);
    if (sectionName === "mouse") {
      if (Object.hasOwn(value, "triggerButton") &&
        (!Number.isInteger(value.triggerButton) || ![0, 1, 2].includes(value.triggerButton))) {
        errors.push(`${path}.triggerButton is invalid.`);
      }
      for (const name of [
        "activationDistancePx",
        "sampleDistancePx",
        "minimumSegmentDistancePx",
        "turnHysteresisDegrees",
        "maxSegments",
        "maxDurationMs",
      ]) {
        if (Object.hasOwn(value, name)) validateProfileNumber(value[name], name, `${path}.${name}`, errors);
      }
      for (const name of ["showTrail", "showCommandHud", "suppressContextMenuAfterActivation"]) {
        if (Object.hasOwn(value, name)) booleanField(value[name], `${path}.${name}`, errors);
      }
    }
    if (sectionName === "superDrag") {
      if (Object.hasOwn(value, "nativeBypassModifier") &&
        !NATIVE_BYPASS_MODIFIERS.includes(value.nativeBypassModifier)) {
        errors.push(`${path}.nativeBypassModifier is invalid.`);
      }
    }
    if (sectionName === "wheel") {
      for (const name of ["threshold", "cooldownMs"]) {
        if (Object.hasOwn(value, name)) validateProfileNumber(value[name], name, `${path}.${name}`, errors);
      }
      if (Object.hasOwn(value, "continuousTabSwitching")) {
        booleanField(value.continuousTabSwitching, `${path}.continuousTabSwitching`, errors);
      }
    }
  }

  function validateProfile(profile, errors) {
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      errors.push("A site rule profile must be an object.");
      return;
    }
    if (profile.name != null) stringField(profile.name, "siteRules.profile.name", errors, 80);
    if (profile.preset != null && !SITE_PROFILE_PRESETS.has(profile.preset)) {
      errors.push("siteRules.profile.preset is invalid.");
    }
    for (const sectionName of Object.keys(SITE_PROFILE_SECTION_KEYS)) {
      if (Object.hasOwn(profile, sectionName)) {
        validateProfileSection(profile[sectionName], sectionName, errors);
      }
    }
  }

  /**
   * 校验设置并返回不会被写入的独立结果。
   * @param {unknown} settings 待校验设置。
   * @param {Object} [registry] 命令注册表。
   * @returns {BrowserToolboxSettingsValidation} 校验结果。
   */
  function validate(settings, registry) {
    const errors = [];
    const value = schema.mergeSettings(settings);
    const general = section(value.general, "general", errors);
    const keyboard = section(value.keyboard, "keyboard", errors);
    const mouse = section(value.mouse, "mouse", errors);
    const superDrag = section(value.superDrag, "superDrag", errors);
    const wheel = section(value.wheel, "wheel", errors);
    const rocker = section(value.rocker, "rocker", errors);
    const cursor = section(value.cursor, "cursor", errors);
    const browserStartup = section(value.browserStartup, "browserStartup", errors);
    const tools = section(value.tools, "tools", errors);
    if (value.schemaVersion !== schema.CURRENT_SCHEMA_VERSION) {
      errors.push(`Unsupported schema version: ${value.schemaVersion}.`);
    }
    validateBrowserStartup(browserStartup, errors);
    validateTools(tools, errors, settings?.tools);
    booleanField(general.enabled, "general.enabled", errors);
    booleanField(general.showHud, "general.showHud", errors);
    booleanField(general.browserSyncEnabled, "general.browserSyncEnabled", errors);
    if (!schema.SUPPORTED_LANGUAGES.includes(general.language)) {
      errors.push("general.language is invalid.");
    }
    if (!schema.SUPPORTED_THEMES.includes(general.theme)) {
      errors.push("general.theme is invalid.");
    }
    booleanField(keyboard.enabled, "keyboard.enabled", errors);
    stringField(keyboard.keyMappings, "keyboard.keyMappings", errors, 256 * 1024);
    booleanField(mouse.enabled, "mouse.enabled", errors);
    if (!Number.isInteger(mouse.triggerButton) || ![0, 1, 2].includes(mouse.triggerButton)) {
      errors.push("mouse.triggerButton is invalid.");
    }
    if (mouse.directionMode !== "4-way") {
      errors.push("mouse.directionMode is invalid.");
    }
    for (
      const name of [
        "showTrail",
        "showCommandHud",
        "suppressContextMenuAfterActivation",
      ]
    ) booleanField(mouse[name], `mouse.${name}`, errors);
    booleanField(superDrag.enabled, "superDrag.enabled", errors);
    if (!NATIVE_BYPASS_MODIFIERS.includes(superDrag.nativeBypassModifier)) {
      errors.push("superDrag.nativeBypassModifier is invalid.");
    }
    booleanField(wheel.enabled, "wheel.enabled", errors);
    booleanField(wheel.continuousTabSwitching, "wheel.continuousTabSwitching", errors);
    booleanField(rocker.enabled, "rocker.enabled", errors);
    booleanField(cursor.enabled, "cursor.enabled", errors);
    for (const name of Object.keys(ranges)) {
      const target = name === "threshold" || name === "cooldownMs" ? wheel : mouse;
      validateNumber(target[name], name, errors);
    }
    validateBindings(mouse.bindings, registry, errors, "mouse");
    validateBindings(superDrag.bindings, registry, errors, "superDrag");
    validateBindings(wheel.bindings, registry, errors, "wheel");
    validateBindings(rocker.bindings, registry, errors, "rocker");
    if (
      cursor.localAssetId !== null &&
      (typeof cursor.localAssetId !== "string" ||
        !CURSOR_ASSET_PATTERN.test(cursor.localAssetId) &&
          !LEGACY_CURSOR_ASSET_PATTERN.test(cursor.localAssetId))
    ) {
      errors.push("cursor.localAssetId must reference a local BrowserToolbox PNG asset.");
    }
    for (const name of ["hotspotX", "hotspotY"]) {
      const coordinate = cursor[name];
      if (!Number.isInteger(coordinate) || coordinate < 0 || coordinate > 127) {
        errors.push(`cursor.${name} must be an integer between 0 and 127.`);
      }
    }
    if (!Array.isArray(value.siteRules)) {
      errors.push("siteRules must be an array.");
    } else {
      for (const rule of value.siteRules) {
        if (!rule?.pattern || typeof rule.pattern !== "string" || rule.pattern.length > 2048) {
          errors.push("A site rule has an invalid pattern.");
        }
        if (rule?.id != null) stringField(rule.id, "siteRules.id", errors, 128);
        if (rule?.notes != null) stringField(rule.notes, "siteRules.notes", errors, 4096);
        if (rule?.passKeys != null) stringField(rule.passKeys, "siteRules.passKeys", errors, 4096);
        if (Object.hasOwn(rule || {}, "profile")) validateProfile(rule.profile, errors);
        const matchType = rule?.matchType || "glob";
        if (!SITE_RULE_MATCH_TYPES.includes(matchType)) {
          errors.push("A site rule has an invalid match type.");
        } else if (matchType === "regex" && typeof rule?.pattern === "string") {
          const safety = globalThis.BrowserToolboxRegexSafety;
          const analysis = safety ? safety.analyze(rule.pattern) : (() => {
            try {
              new RegExp(rule.pattern, "i");
              return { ok: true, code: null };
            } catch (_) {
              return { ok: false, code: "invalid" };
            }
          })();
          if (!analysis.ok) {
            errors.push(
              analysis.code === "complexity"
                ? "A site rule regular expression is too complex."
                : "A site rule has an invalid regular expression.",
            );
          }
        }
        if (rule?.enabled != null && typeof rule.enabled !== "boolean") {
          errors.push("A site rule has an invalid enabled flag.");
        }
        if (
          rule?.modules && (typeof rule.modules !== "object" || Array.isArray(rule.modules) ||
            Object.values(rule.modules).some((enabled) => typeof enabled !== "boolean"))
        ) {
          errors.push("A site rule has invalid module flags.");
        }
        if (rule?.modules && typeof rule.modules === "object" && !Array.isArray(rule.modules)) {
          for (const name of Object.keys(rule.modules)) {
            if (!SITE_RULE_MODULES.has(name)) errors.push(`Unknown site rule module: ${name}.`);
          }
        }
      }
    }
    if (typeof value.searchEngines !== "string" || value.searchEngines.length > 256 * 1024) {
      errors.push("searchEngines must be a bounded string.");
    }
    if (
      !Array.isArray(value.exclusionRules) || value.exclusionRules.length > 1000 ||
      value.exclusionRules.some((rule) =>
        !rule || typeof rule.pattern !== "string" || rule.pattern.length > 2048 ||
        typeof rule.passKeys !== "string"
      )
    ) {
      errors.push("exclusionRules must contain bounded pattern and passKeys strings.");
    }
    const privacy = section(value.privacy, "privacy", errors);
    if (
      privacy.telemetry !== false || privacy.remoteConfig !== false ||
      privacy.backgroundNetwork !== false
    ) {
      errors.push("Privacy guarantees are immutable and must remain disabled.");
    }
    if (schema.omitsPinnedIds(settings)) delete value.tools.pinnedIds;
    return { ok: errors.length === 0, errors, value };
  }

  /**
   * 校验设置，失败时抛出可读错误。
   * @param {unknown} settings 待校验设置。
   * @param {Object} [registry] 命令注册表。
   * @returns {Object} 有效设置。
   */
  function assertValid(settings, registry) {
    const result = validate(settings, registry);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    return result.value;
  }

    return Object.freeze({
      ranges,
      SITE_RULE_MATCH_TYPES,
      SITE_PROFILE_PRESETS,
      SITE_PROFILE_SECTION_KEYS,
      NATIVE_BYPASS_MODIFIERS,
      SITE_RULE_MODULES,
      INPUT_SOURCES,
      CURSOR_ASSET_PATTERN,
      LEGACY_CURSOR_ASSET_PATTERN,
      pattern,
      popupErrors(popup) {
        const errors = [];
        validatePopupLayout(popup, errors);
        return errors;
      },
      validate,
      assertValid,
    });
  }

  function ensureValidator() {
    validatorInstance ||= initializeValidator();
    return validatorInstance;
  }

  globalThis.BrowserToolboxSettingsValidator = isContentWebPage
    ? Object.freeze({
      get ranges() { return ensureValidator().ranges; },
      get SITE_RULE_MATCH_TYPES() { return ensureValidator().SITE_RULE_MATCH_TYPES; },
      get SITE_PROFILE_PRESETS() { return ensureValidator().SITE_PROFILE_PRESETS; },
      get SITE_PROFILE_SECTION_KEYS() { return ensureValidator().SITE_PROFILE_SECTION_KEYS; },
      get NATIVE_BYPASS_MODIFIERS() { return ensureValidator().NATIVE_BYPASS_MODIFIERS; },
      get SITE_RULE_MODULES() { return ensureValidator().SITE_RULE_MODULES; },
      get INPUT_SOURCES() { return ensureValidator().INPUT_SOURCES; },
      get CURSOR_ASSET_PATTERN() { return ensureValidator().CURSOR_ASSET_PATTERN; },
      get LEGACY_CURSOR_ASSET_PATTERN() { return ensureValidator().LEGACY_CURSOR_ASSET_PATTERN; },
      pattern: (value) => ensureValidator().pattern(value),
      popupErrors: (popup) => ensureValidator().popupErrors(popup),
      validate: (settings, registry) => ensureValidator().validate(settings, registry),
      assertValid: (settings, registry) => ensureValidator().assertValid(settings, registry),
    })
    : ensureValidator();
})();
