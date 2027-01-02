// SPDX-License-Identifier: GPL-3.0-or-later
// 弹窗乐高积木目录、四套冻结预设、六列排版引擎与配置展开/压缩（纯计算，无 DOM/浏览器/存储依赖）。
(function () {
  const schema = globalThis.BrowserToolboxSettingsSchema;
  const toolRegistry = globalThis.BrowserToolboxToolRegistry;
  const spec = schema?.POPUP_LAYOUT_SPEC;
  if (!spec) throw new Error("BrowserToolboxSettingsSchema.POPUP_LAYOUT_SPEC is required.");

  const FORBIDDEN_LABEL_CHARS = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
  const SIZE_TO_COLS = Object.freeze({ s: 2, m: 3, l: 6 });

  const SHORT_TITLE_KEYS = Object.freeze({
    "tool:codec.transform": "popupShortCodec",
    "tool:time.convert": "popupShortTime",
    "tool:text.diff": "popupShortDiff",
    "tool:config.convert": "popupShortConfig",
    "tool:id.generate": "popupShortId",
    "tool:qr.code": "popupShortQr",
    "action:tabs": "popupShortTabs",
    "action:fullText": "popupShortFullText",
  });

  const STATIC_METADATA = Object.freeze({
    "action:tabs": Object.freeze({
      kind: "action",
      titleKey: "actionLinksManageTabs",
      descriptionKey: "popupBlockTabsDesc",
      icon: "tabs",
      category: "workspace",
    }),
    "action:fullText": Object.freeze({
      kind: "action",
      titleKey: "tabFullTextSearch",
      descriptionKey: "popupBlockFullTextDesc",
      icon: "search",
      category: "workspace",
    }),
    "action:commandCenter": Object.freeze({
      kind: "action",
      titleKey: "commandCenter",
      descriptionKey: "popupBlockCommandCenterDesc",
      icon: "command",
      category: "workspace",
    }),
    "action:help": Object.freeze({
      kind: "action",
      titleKey: "popupBlockHelp",
      descriptionKey: "popupBlockHelpDesc",
      icon: "help",
      category: "workspace",
    }),
    "page:tables": Object.freeze({
      kind: "page",
      titleKey: "pageActionTables",
      descriptionKey: "popupBlockPageTablesDesc",
      icon: "table",
      category: "page",
    }),
    "page:images": Object.freeze({
      kind: "page",
      titleKey: "pageActionImages",
      descriptionKey: "popupBlockPageImagesDesc",
      icon: "image",
      category: "page",
    }),
    "page:highlight": Object.freeze({
      kind: "page",
      titleKey: "pageActionHighlight",
      descriptionKey: "popupBlockPageHighlightDesc",
      icon: "highlight",
      category: "page",
    }),
    "block:modules": Object.freeze({
      kind: "block",
      titleKey: "popupBlockModules",
      descriptionKey: "popupBlockModulesDesc",
      icon: "sliders",
      category: "composite",
    }),
    "block:linkCopy": Object.freeze({
      kind: "block",
      titleKey: "popupBlockLinkCopy",
      descriptionKey: "popupBlockLinkCopyDesc",
      icon: "copy",
      category: "composite",
    }),
  });

  const PRESET_LABELS = Object.freeze({
    developer: Object.freeze({ labelKey: "popupPresetDeveloper", badgeKey: "popupPresetRecommended" }),
    geekCompact: Object.freeze({ labelKey: "popupPresetGeekCompact", badgeKey: null }),
    minimal: Object.freeze({ labelKey: "popupPresetMinimal", badgeKey: null }),
    clipper: Object.freeze({ labelKey: "popupPresetClipper", badgeKey: null }),
  });

  const CATALOG = Object.freeze(
    spec.BLOCK_IDS.map((id) => {
      const blockSpec = spec.BLOCK_SPECS[id];
      if (id.startsWith("tool:")) {
        const toolId = id.slice(5);
        const descriptor = toolRegistry?.get?.(toolId) || null;
        return Object.freeze({
          id,
          kind: "tool",
          toolId,
          titleKey: descriptor?.titleKey || toolId,
          shortTitleKey: SHORT_TITLE_KEYS[id] || null,
          descriptionKey: descriptor?.descriptionKey || "",
          icon: descriptor?.icon || "braces",
          category: "tool",
          allowedSizes: blockSpec.allowedSizes,
          defaultSize: blockSpec.defaultSize,
          defaultAlign: blockSpec.defaultAlign,
          configurable: blockSpec.configurable,
          shortEligible: blockSpec.shortEligible,
        });
      }
      const meta = STATIC_METADATA[id];
      return Object.freeze({
        id,
        kind: meta.kind,
        toolId: null,
        titleKey: meta.titleKey,
        shortTitleKey: SHORT_TITLE_KEYS[id] || null,
        descriptionKey: meta.descriptionKey,
        icon: meta.icon,
        category: meta.category,
        allowedSizes: blockSpec.allowedSizes,
        defaultSize: blockSpec.defaultSize,
        defaultAlign: blockSpec.defaultAlign,
        configurable: blockSpec.configurable,
        shortEligible: blockSpec.shortEligible,
      });
    }),
  );

  const BY_ID = new Map(CATALOG.map((item) => [item.id, item]));

  function getBlock(id) {
    return BY_ID.get(id) || null;
  }

  function listBlocks() {
    return CATALOG.slice();
  }

  function equalArray(left, right) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, index) => item === right[index]);
  }

  function isPlainRecord(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  function validatePopupLabel(raw) {
    if (typeof raw !== "string") return { ok: false, code: "type" };
    if (FORBIDDEN_LABEL_CHARS.test(raw)) return { ok: false, code: "control-chars" };
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, empty: true, value: "" };
    const length = [...trimmed].length;
    if (length > spec.MAX_LABEL_CODEPOINTS) {
      return { ok: false, code: "too-long", length, max: spec.MAX_LABEL_CODEPOINTS };
    }
    return { ok: true, empty: false, value: trimmed, length };
  }

  function normalizeLegacyPinnedIds(ids) {
    if (!Array.isArray(ids)) return null;
    const result = [];
    const seen = new Set();
    for (const id of ids) {
      if (typeof id !== "string" || seen.has(id)) continue;
      const blockId = `tool:${id}`;
      const block = BY_ID.get(blockId);
      if (!block || block.kind !== "tool") continue;
      const descriptor = toolRegistry?.get?.(id);
      if (
        descriptor && (!descriptor.allowedSources.includes("action") || !descriptor.surfaces.popup)
      ) {
        continue;
      }
      seen.add(id);
      result.push(id);
    }
    return result;
  }

  function isLegacyDefaultPinnedIds(ids) {
    if (!Array.isArray(ids)) return true;
    return equalArray(ids, spec.LEGACY_DEFAULT_ACTION_TOOL_IDS);
  }

  function buildItemProps(id, baseOverrides = {}, patch = {}) {
    const meta = BY_ID.get(id);
    if (!meta) return null;
    if (!meta.configurable) {
      return {
        id,
        size: "l",
        align: null,
        short: false,
        label: null,
        nameMode: "default",
      };
    }
    const base = isPlainRecord(baseOverrides?.[id]) ? baseOverrides[id] : {};
    const override = isPlainRecord(patch) ? patch : {};
    const size = Object.hasOwn(override, "size")
      ? override.size
      : (Object.hasOwn(base, "size") ? base.size : meta.defaultSize);
    const align = Object.hasOwn(override, "align")
      ? override.align
      : (Object.hasOwn(base, "align") ? base.align : meta.defaultAlign);
    let label = null;
    let short = false;
    let nameMode = "default";
    if (Object.hasOwn(override, "label")) {
      label = override.label;
      short = false;
      nameMode = "label";
    } else if (Object.hasOwn(override, "short")) {
      short = Boolean(override.short);
      label = null;
      nameMode = short ? "short" : "default";
    } else if (Object.hasOwn(base, "label")) {
      label = base.label;
      short = false;
      nameMode = "label";
    } else if (Object.hasOwn(base, "short")) {
      short = Boolean(base.short);
      label = null;
      nameMode = short ? "short" : "default";
    }
    return {
      id,
      size: meta.allowedSizes.includes(size) ? size : meta.defaultSize,
      align: spec.ALLOWED_ALIGNS.includes(align) ? align : meta.defaultAlign,
      short: meta.shortEligible ? short : false,
      label: typeof label === "string" ? label : null,
      nameMode: label ? "label" : (meta.shortEligible && short ? "short" : "default"),
    };
  }

  function derivePinnedIds(mainItems = []) {
    const result = [];
    for (const item of mainItems) {
      const id = typeof item === "string" ? item : item?.id;
      if (typeof id === "string" && id.startsWith("tool:")) {
        result.push(id.slice(5));
      }
    }
    return result;
  }

  function buildLibrary(mainIds, drawerIds) {
    const assembled = new Set([...mainIds, ...drawerIds]);
    return CATALOG.filter((item) => !assembled.has(item.id)).map((item) => item.id);
  }

  // 验证原始 popup 结构（独立于完整 settings_validator，用于快速判定损坏降级）。
  function validateRawPopup(popup) {
    const validator = globalThis.BrowserToolboxSettingsValidator;
    // 与迁移和导入共用原始字段检查。校验器不可用时不对未知结构执行展开。
    return validator?.popupErrors?.(popup) ?? ["tools.popup"];
  }

  function buildPresetState(presetId, rawPopup = null) {
    const presetDef = spec.FROZEN_PRESETS[presetId];
    const mainIds = rawPopup && Object.hasOwn(rawPopup, "main")
      ? rawPopup.main.slice()
      : presetDef.main.slice();
    const drawerIds = rawPopup && Object.hasOwn(rawPopup, "drawer")
      ? rawPopup.drawer.slice()
      : presetDef.drawer.slice();
    const overrides = rawPopup && isPlainRecord(rawPopup.overrides) ? rawPopup.overrides : {};
    const main = mainIds.map((id) => buildItemProps(id, presetDef.overrides, overrides[id])).filter(Boolean);
    const drawer = drawerIds.map((id) => buildItemProps(id, presetDef.overrides, overrides[id])).filter(Boolean);
    const libraryIds = buildLibrary(mainIds, drawerIds);
    const hasMainDiff = !equalArray(mainIds, presetDef.main);
    const hasDrawerDiff = !equalArray(drawerIds, presetDef.drawer);
    const hasOverrideDiff = hasItemOverrideDiff(main, drawer, presetDef.overrides);
    return {
      preset: presetId,
      basePreset: presetId,
      isModified: hasMainDiff || hasDrawerDiff || hasOverrideDiff,
      isLegacyDerived: false,
      isCorrupt: false,
      corruptErrors: [],
      hasPopupField: Boolean(rawPopup),
      main,
      drawer,
      libraryIds,
      derivedPinnedIds: derivePinnedIds(main),
    };
  }

  function hasItemOverrideDiff(main, drawer, baseOverrides) {
    for (const item of [...main, ...drawer]) {
      const meta = BY_ID.get(item.id);
      if (!meta || !meta.configurable) continue;
      const base = buildItemProps(item.id, baseOverrides, {});
      if (
        item.size !== base.size ||
        item.align !== base.align ||
        item.label !== base.label ||
        item.short !== base.short
      ) return true;
    }
    return false;
  }

  function buildLegacyDerivedState(pinnedIds) {
    const normalized = normalizeLegacyPinnedIds(pinnedIds) || [];
    const mainIds = [
      ...normalized.map((id) => `tool:${id}`),
      "action:tabs",
      "action:fullText",
      "action:commandCenter",
    ];
    const mainSet = new Set(mainIds);
    const dev = spec.FROZEN_PRESETS.developer;
    const drawerIds = dev.drawer.filter((id) => !mainSet.has(id));
    const main = mainIds.map((id) => buildItemProps(id, {}, {})).filter(Boolean);
    // 抽屉中保留的密码生成仍沿用 developer 预设的 L 宽度。
    const drawer = drawerIds.map((id) => buildItemProps(id, dev.overrides, {})).filter(Boolean);
    return {
      preset: "custom",
      basePreset: null,
      isModified: false,
      isLegacyDerived: true,
      isCorrupt: false,
      corruptErrors: [],
      hasPopupField: false,
      main,
      drawer,
      libraryIds: buildLibrary(mainIds, drawerIds),
      derivedPinnedIds: derivePinnedIds(main),
    };
  }

  function resolvePopupLayout(toolsSettings = {}) {
    const tools = isPlainRecord(toolsSettings) ? toolsSettings : {};
    const hasPopup = Object.hasOwn(tools, "popup");
    const pinnedIds = Array.isArray(tools.pinnedIds) ? tools.pinnedIds : undefined;

    // 损坏的固定项不能经过去重或过滤后伪装成可保存的用户布局。
    if (
      Object.hasOwn(tools, "pinnedIds") &&
      (!pinnedIds || normalizeLegacyPinnedIds(pinnedIds).length !== pinnedIds.length)
    ) {
      return {
        ...buildPresetState("developer", null),
        isCorrupt: true,
        corruptErrors: ["tools.pinnedIds"],
        hasPopupField: hasPopup,
        mismatchWithPinnedIds: false,
      };
    }
    if (!hasPopup) {
      if (pinnedIds === undefined || isLegacyDefaultPinnedIds(pinnedIds)) {
        const state = buildPresetState("developer", null);
        state.mismatchWithPinnedIds = false;
        return state;
      }
      const state = buildLegacyDerivedState(pinnedIds);
      state.mismatchWithPinnedIds = false;
      return state;
    }

    const rawPopup = tools.popup;
    const errors = validateRawPopup(rawPopup);
    if (errors.length > 0) {
      const fallback = buildPresetState("developer", null);
      return {
        ...fallback,
        isCorrupt: true,
        corruptErrors: errors,
        hasPopupField: true,
        mismatchWithPinnedIds: false,
      };
    }

    let state;
    if (rawPopup.preset === "custom") {
      const mainIds = rawPopup.main.slice();
      const drawerIds = rawPopup.drawer.slice();
      const overrides = isPlainRecord(rawPopup.overrides) ? rawPopup.overrides : {};
      const main = mainIds.map((id) => buildItemProps(id, {}, overrides[id])).filter(Boolean);
      const drawer = drawerIds.map((id) => buildItemProps(id, {}, overrides[id])).filter(Boolean);
      state = {
        preset: "custom",
        basePreset: null,
        isModified: false,
        isLegacyDerived: false,
        isCorrupt: false,
        corruptErrors: [],
        hasPopupField: true,
        main,
        drawer,
        libraryIds: buildLibrary(mainIds, drawerIds),
        derivedPinnedIds: derivePinnedIds(main),
      };
    } else {
      state = buildPresetState(rawPopup.preset, rawPopup);
    }

    const currentPinned = Array.isArray(pinnedIds) ? pinnedIds : null;
    state.mismatchWithPinnedIds = currentPinned !== null &&
      !equalArray(currentPinned, state.derivedPinnedIds);
    return state;
  }

  function serializePopupLayout(state) {
    const mainItems = Array.isArray(state?.main) ? state.main : [];
    const drawerItems = Array.isArray(state?.drawer) ? state.drawer : [];
    const mainIds = mainItems.map((item) => item.id);
    const drawerIds = drawerItems.map((item) => item.id);
    const isPreset = typeof state?.preset === "string" &&
      Object.hasOwn(spec.FROZEN_PRESETS, state.preset);

    if (isPreset) {
      const presetDef = spec.FROZEN_PRESETS[state.preset];
      const output = { preset: state.preset };
      if (!equalArray(mainIds, presetDef.main)) output.main = mainIds;
      if (!equalArray(drawerIds, presetDef.drawer)) output.drawer = drawerIds;
      const overrides = {};
      for (const item of [...mainItems, ...drawerItems]) {
        const meta = BY_ID.get(item.id);
        if (!meta || !meta.configurable) continue;
        const base = buildItemProps(item.id, presetDef.overrides, {});
        const patch = {};
        if (item.size !== base.size) patch.size = item.size;
        if (item.align !== base.align) patch.align = item.align;
        const baseLabel = base.label || null;
        const nextLabel = item.label ? String(item.label).trim() : null;
        const baseShort = Boolean(base.short);
        const nextShort = meta.shortEligible ? Boolean(item.short) : false;
        if (nextLabel) {
          if (nextLabel !== baseLabel) patch.label = nextLabel;
        } else if (baseLabel) {
          // 基线含自定义 label 而目标恢复原名/短名时，仅当存在短名且启用时写 short:true，否则若需清除 label。
          if (meta.shortEligible && nextShort) patch.short = true;
        } else if (meta.shortEligible && nextShort !== baseShort) {
          patch.short = nextShort;
        }
        if (Object.keys(patch).length > 0) overrides[item.id] = patch;
      }
      if (Object.keys(overrides).length > 0) output.overrides = overrides;
      return output;
    }

    const overrides = {};
    for (const item of [...mainItems, ...drawerItems]) {
      const meta = BY_ID.get(item.id);
      if (!meta || !meta.configurable) continue;
      const patch = {};
      if (item.size !== meta.defaultSize) patch.size = item.size;
      if (item.align !== meta.defaultAlign) patch.align = item.align;
      const nextLabel = item.label ? String(item.label).trim() : null;
      if (nextLabel) patch.label = nextLabel;
      else if (meta.shortEligible && item.short) patch.short = true;
      if (Object.keys(patch).length > 0) overrides[item.id] = patch;
    }
    const output = { preset: "custom", main: mainIds, drawer: drawerIds };
    if (Object.keys(overrides).length > 0) output.overrides = overrides;
    return output;
  }

  function resolveItemNames(item, message = (key) => key) {
    const meta = BY_ID.get(item?.id);
    if (!meta) return { display: "", original: "", short: null, isCustom: false, isShort: false };
    const original = message(meta.titleKey) || meta.titleKey;
    const short = meta.shortTitleKey ? (message(meta.shortTitleKey) || original) : null;
    if (item.label) {
      return { display: item.label, original, short, isCustom: true, isShort: false };
    }
    if (meta.shortEligible && item.short && short) {
      return { display: short, original, short, isCustom: false, isShort: true };
    }
    return { display: original, original, short, isCustom: false, isShort: false };
  }

  // 六列排版纯函数：严格按顺序贪心分行，不回填、不重排、不修改输入数组。
  function layoutRows(items) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const rows = [];
    let current = [];
    let used = 0;

    const finalize = () => {
      if (current.length === 0) return;
      const actualCols = current.map((entry) => entry.requested);
      const deficit = 6 - used;
      if (deficit > 0) {
        if (current.length === 1) {
          actualCols[0] = 6;
        } else if (current.length === 2 && actualCols[0] === 2 && actualCols[1] === 2) {
          actualCols[0] = 3;
          actualCols[1] = 3;
        } else {
          // 例如 [2,3] 补到 [2,4]，[3,2] 补到 [4,2]，确保 S+M 与 M+S 严格镜像。
          const targetIndex = actualCols[0] >= actualCols[1] ? 0 : 1;
          actualCols[targetIndex] += deficit;
        }
      }
      rows.push(
        current.map((entry, idx) => ({
          item: entry.item,
          requestedCols: entry.requested,
          actualCols: actualCols[idx],
          expanded: actualCols[idx] > entry.requested,
        })),
      );
      current = [];
      used = 0;
    };

    for (const item of items) {
      const meta = BY_ID.get(typeof item === "string" ? item : item?.id);
      const size = (typeof item === "object" && item?.size) || meta?.defaultSize || "m";
      const requested = SIZE_TO_COLS[size] || 3;
      if (current.length > 0 && used + requested > 6) {
        finalize();
      }
      current.push({ item, requested });
      used += requested;
    }
    finalize();
    return rows;
  }

  function countModifiedItems(state) {
    if (!state || !Object.hasOwn(spec.FROZEN_PRESETS, state.preset)) return 0;
    const presetDef = spec.FROZEN_PRESETS[state.preset];
    let changes = 0;
    const allCurrent = [...(state.main || []), ...(state.drawer || [])];
    const baseMain = presetDef.main;
    const baseDrawer = presetDef.drawer;
    if (!equalArray(state.main.map((x) => x.id), baseMain)) changes += 1;
    if (!equalArray(state.drawer.map((x) => x.id), baseDrawer)) changes += 1;
    for (const item of allCurrent) {
      const meta = BY_ID.get(item.id);
      if (!meta || !meta.configurable) continue;
      const base = buildItemProps(item.id, presetDef.overrides, {});
      if (
        item.size !== base.size ||
        item.align !== base.align ||
        (item.label || null) !== (base.label || null) ||
        Boolean(item.short) !== Boolean(base.short)
      ) changes += 1;
    }
    return changes;
  }

  globalThis.BrowserToolboxPopupBlocks = Object.freeze({
    SPEC: spec,
    CATALOG,
    PRESET_LABELS,
    SHORT_TITLE_KEYS,
    SIZE_TO_COLS,
    getBlock,
    listBlocks,
    buildItemProps,
    buildPresetState,
    buildLegacyDerivedState,
    buildLibrary,
    derivePinnedIds,
    isLegacyDefaultPinnedIds,
    normalizeLegacyPinnedIds,
    resolvePopupLayout,
    serializePopupLayout,
    resolveItemNames,
    validatePopupLabel,
    layoutRows,
    countModifiedItems,
  });
})();
