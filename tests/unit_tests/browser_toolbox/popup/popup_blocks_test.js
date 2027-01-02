// SPDX-License-Identifier: GPL-3.0-or-later
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../lib/browser_toolbox/tools/tool_registry_validator.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/shared/regex_safety.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../../background_scripts/browser_toolbox/settings/configuration_writer.js";
import "../../../../lib/browser_toolbox/shared/popup_blocks.js";
import assert from "node:assert/strict";

const blocks = globalThis.BrowserToolboxPopupBlocks;
const schema = globalThis.BrowserToolboxSettingsSchema;
const validator = globalThis.BrowserToolboxSettingsValidator;
const toolRegistry = globalThis.BrowserToolboxToolRegistry;
const migrations = globalThis.BrowserToolboxSettingsMigrations;
const matcher = globalThis.BrowserToolboxSiteRuleMatcher;
const store = globalThis.BrowserToolboxConfigurationStore;

context("BrowserToolbox popup blocks and layout", () => {
  should("40 个积木与 31 个注册工具完全一致，容量按真实集合计算", () => {
    assert.equal(blocks.CATALOG.length, 40);
    const ids = new Set(blocks.CATALOG.map((item) => item.id));
    assert.equal(ids.size, 40);
    assert.equal(schema.POPUP_LAYOUT_SPEC.BLOCK_IDS.length, 40);
    assert.equal(schema.POPUP_LAYOUT_SPEC.SHORT_NAME_ELIGIBLE_IDS.length, 8);
    // 所有 31 个工具必须同时支持 action 来源与 popup surface。
    const toolBlocks = blocks.CATALOG.filter((item) => item.kind === "tool");
    assert.equal(toolBlocks.length, 31);
    assert.deepEqual(ids, new Set(schema.POPUP_LAYOUT_SPEC.BLOCK_IDS));
    assert.equal(schema.POPUP_LAYOUT_SPEC.MAX_BLOCKS, ids.size);
    assert.deepEqual(
      new Set(toolBlocks.map((item) => item.toolId)),
      new Set(toolRegistry.TOOL_IDS),
    );
    assert.equal(schema.V12_ADDED_TOOLS.length, 21);
    for (const id of schema.V12_ADDED_TOOLS) {
      const item = blocks.CATALOG.find((block) => block.toolId === id);
      assert.deepEqual(item.allowedSizes, ["s", "m", "l"]);
      assert.equal(item.defaultSize, "m");
      assert.equal(item.defaultAlign, "center");
      assert.equal(item.shortEligible, false);
    }
    for (const item of toolBlocks) {
      const descriptor = toolRegistry.get(item.toolId);
      assert.ok(descriptor, `missing tool descriptor: ${item.toolId}`);
      assert.ok(descriptor.allowedSources.includes("action"), `${item.toolId} lacks action source`);
      assert.equal(descriptor.surfaces.popup, true, `${item.toolId} lacks popup surface`);
      const fallback = schema.TOOL_CAPABILITIES[item.toolId];
      for (const source of ["command", "action", "selection"]) {
        assert.equal(
          descriptor.allowedSources.includes(source),
          fallback.allowedSources.includes(source),
          item.toolId,
        );
      }
      for (const name of ["catalog", "settings", "contextMenu", "popup"]) {
        assert.equal(descriptor.surfaces[name], fallback.surfaces[name], item.toolId);
      }
    }
    assert.equal(Object.hasOwn(schema.DEFAULT_SETTINGS.tools, "popup"), false);
    assert.equal(schema.CURRENT_SCHEMA_VERSION, 12);
  });

  should("无注册表时 31 个工具均能保存，22 个右键来源逐个校验，40 个积木跨区禁止重复", () => {
    const registry = globalThis.BrowserToolboxToolRegistry;
    try {
      delete globalThis.BrowserToolboxToolRegistry;
      const box = schema.clone(schema.DEFAULT_SETTINGS);
      const all = [...schema.V11_POPUP_TOOLS, ...schema.V12_ADDED_TOOLS];
      const menu = all.filter((id, index) =>
        index < 24 && !["id.generate", "password.generate"].includes(id)
      );
      assert.equal(menu.length, 22);
      box.tools.contextMenu.toolIds = [...menu].reverse();
      box.tools.pinnedIds = [...all];
      box.tools.popup = {
        preset: "custom",
        main: all.map((id) => "tool:" + id),
        drawer: schema.POPUP_LAYOUT_SPEC.BLOCK_IDS.filter((id) => !id.startsWith("tool:")),
      };
      for (const id of all) {
        assert.equal(schema.supportsTool(id, "command", "catalog"), true);
        assert.equal(schema.supportsTool(id, "action", "settings"), true);
        assert.equal(schema.supportsTool(id, "selection", "contextMenu"), menu.includes(id));
      }
      const parsed = migrations.migrateExportPayload(migrations.createExportPayload(box));
      assert.deepEqual(parsed.settings, box);
      assert.equal(validator.validate(parsed.settings).ok, true);
      assert.deepEqual(
        blocks.serializePopupLayout(blocks.resolvePopupLayout(box.tools)),
        box.tools.popup,
      );
      box.tools.popup.drawer.push("tool:image.ocr");
      assert.equal(validator.validate(box).ok, false);
      assert.equal(blocks.resolvePopupLayout(box.tools).isCorrupt, true);
      box.tools.popup.drawer.pop();
      for (const id of all.slice(24)) {
        box.tools.contextMenu.toolIds = [id];
        assert.equal(validator.validate(box).ok, false);
        assert.throws(() => migrations.migrate(box));
      }
    } finally {
      globalThis.BrowserToolboxToolRegistry = registry;
    }
  });

  should("损坏的旧固定项只提供只读回退，不能清洗成另一份布局", () => {
    for (const pinnedIds of [null, false, ["unknown.tool"], ["code.format", "code.format"]]) {
      const state = blocks.resolvePopupLayout({ pinnedIds });
      assert.equal(state.isCorrupt, true);
      assert.deepEqual(state.corruptErrors, ["tools.pinnedIds"]);
    }
  });

  should("resolve the four frozen presets with exact counts and orders", () => {
    const expected = {
      developer: { main: 7, drawer: 9, rows: 5 },
      geekCompact: { main: 10, drawer: 4, rows: 5 },
      minimal: { main: 2, drawer: 4, rows: 2 },
      clipper: { main: 8, drawer: 1, rows: 6 },
    };
    for (const [presetId, spec] of Object.entries(expected)) {
      const state = blocks.resolvePopupLayout({ popup: { preset: presetId } });
      assert.equal(state.preset, presetId);
      assert.equal(state.isModified, false);
      assert.equal(state.isCorrupt, false);
      assert.equal(state.main.length, spec.main, `${presetId} main count`);
      assert.equal(state.drawer.length, spec.drawer, `${presetId} drawer count`);
      assert.equal(blocks.layoutRows(state.main).length, spec.rows, `${presetId} main rows`);
      const serialized = blocks.serializePopupLayout(state);
      assert.deepEqual(serialized, { preset: presetId });
    }
    // developer 抽屉的密码生成独占一行（L）。
    const dev = blocks.resolvePopupLayout({ popup: { preset: "developer" } });
    const pw = dev.drawer.find((item) => item.id === "tool:password.generate");
    assert.equal(pw.size, "l");
    // geekCompact 主屏行宽为 [6] [2,2,2] [2,2,2] [3,3] [6]。
    const geek = blocks.resolvePopupLayout({ popup: { preset: "geekCompact" } });
    const geekWidths = blocks.layoutRows(geek.main).map((row) => row.map((c) => c.actualCols));
    assert.deepEqual(geekWidths, [[6], [2, 2, 2], [2, 2, 2], [3, 3], [6]]);
    // clipper 主屏行宽为 [6] [6] [2,2,2] [6] [6] [6]。
    const clipper = blocks.resolvePopupLayout({ popup: { preset: "clipper" } });
    const clipperWidths = blocks.layoutRows(clipper.main).map((row) => row.map((c) => c.actualCols));
    assert.deepEqual(clipperWidths, [[6], [6], [2, 2, 2], [6], [6], [6]]);
  });

  should("satisfy layoutRows invariants across all 1093 S/M/L sequences up to length 6", () => {
    const sizes = ["s", "m", "l"];
    const mirrorSize = (s) => (s === "s" ? "m" : s === "m" ? "s" : "l");
    // 用任意允许 S/M/L 的 ID 构造测试项。
    const pool = [
      "tool:json.format",
      "tool:codec.transform",
      "tool:time.convert",
      "tool:text.diff",
      "tool:config.convert",
      "tool:id.generate",
    ];
    let tested = 0;
    const check = (seq) => {
      tested += 1;
      const items = seq.map((size, i) => ({ id: pool[i], size }));
      const snapshot = items.map((x) => `${x.id}:${x.size}`);
      const rows = blocks.layoutRows(items);
      assert.deepEqual(items.map((x) => `${x.id}:${x.size}`), snapshot, "input mutated");
      const flat = rows.flat();
      assert.equal(flat.length, items.length, "item count mismatch");
      assert.deepEqual(flat.map((c) => c.item.id), items.map((x) => x.id), "order changed");
      for (const row of rows) {
        assert.equal(row.reduce((sum, cell) => sum + cell.actualCols, 0), 6, "row width != 6");
      }
      // S/M 交换后，对于仅由 S+M 或 M+S 构成的两项行应互为镜像。
      if (seq.length === 2 && ((seq[0] === "s" && seq[1] === "m") || (seq[0] === "m" && seq[1] === "s"))) {
        const swapped = seq.map(mirrorSize).map((size, i) => ({ id: pool[i], size }));
        const origCols = rows[0].map((c) => c.actualCols);
        const swapCols = blocks.layoutRows(swapped)[0].map((c) => c.actualCols).reverse();
        assert.deepEqual(origCols, swapCols);
      }
    };
    const dfs = (seq) => {
      check(seq);
      if (seq.length === 6) return;
      for (const s of sizes) dfs([...seq, s]);
    };
    dfs([]);
    assert.equal(tested, 1093);
  });

  should("resolve legacy defaults, custom pinnedIds, empty array, and mismatch", () => {
    const defState = blocks.resolvePopupLayout({
      pinnedIds: [...schema.DEFAULT_ACTION_TOOL_IDS],
    });
    assert.equal(defState.preset, "developer");
    assert.equal(defState.isLegacyDerived, false);

    const custom = blocks.resolvePopupLayout({
      pinnedIds: ["qr.code", "text.diff"],
    });
    assert.equal(custom.isLegacyDerived, true);
    assert.deepEqual(
      custom.main.map((x) => x.id),
      ["tool:qr.code", "tool:text.diff", "action:tabs", "action:fullText", "action:commandCenter"],
    );
    assert.equal(custom.drawer.length, 8);
    assert.equal(custom.drawer.find((x) => x.id === "tool:password.generate")?.size, "l");

    const emptyLegacy = blocks.resolvePopupLayout({ pinnedIds: [] });
    assert.deepEqual(
      emptyLegacy.main.map((x) => x.id),
      ["action:tabs", "action:fullText", "action:commandCenter"],
    );

    const mismatch = blocks.resolvePopupLayout({
      popup: { preset: "developer" },
      pinnedIds: ["qr.code"],
    });
    assert.equal(mismatch.mismatchWithPinnedIds, true);
  });

  should("round-trip preset diffs, short names, custom layouts, and label validation", () => {
    // 极客预设仅改一项显示名只写差异。
    const state = blocks.resolvePopupLayout({
      popup: {
        preset: "geekCompact",
        overrides: { "tool:json.format": { label: "格式化" } },
      },
    });
    assert.equal(state.isModified, true);
    assert.deepEqual(blocks.serializePopupLayout(state), {
      preset: "geekCompact",
      overrides: { "tool:json.format": { label: "格式化" } },
    });

    // 短名随语言变化解析。
    const codec = state.main.find((x) => x.id === "tool:codec.transform");
    assert.equal(codec.short, true);
    const zhNames = blocks.resolveItemNames(codec, (key) => ({ popupShortCodec: "编解码", toolCodecTransform: "编码转换" }[key] || key));
    const enNames = blocks.resolveItemNames(codec, (key) => ({ popupShortCodec: "Codec", toolCodecTransform: "Codec Transform" }[key] || key));
    assert.equal(zhNames.display, "编解码");
    assert.equal(enNames.display, "Codec");

    // 24/25 码点与控制字符、双向覆盖字符校验。
    assert.equal(blocks.validatePopupLabel("一".repeat(24)).ok, true);
    assert.equal(blocks.validatePopupLabel("一".repeat(25)).ok, false);
    assert.equal(blocks.validatePopupLabel("abc\u0007").ok, false);
    assert.equal(blocks.validatePopupLabel("abc\u202Edef").ok, false);
    assert.equal(blocks.validatePopupLabel("   ").empty, true);

    // 独立自定义保留两区空数组。
    const emptyCustom = blocks.resolvePopupLayout({
      popup: { preset: "custom", main: [], drawer: [] },
    });
    assert.equal(emptyCustom.isCorrupt, false);
    assert.deepEqual(blocks.serializePopupLayout(emptyCustom), {
      preset: "custom",
      main: [],
      drawer: [],
    });
  });

  should("reject unsafe keys, invalid sizes, duplicate inherited IDs, and composite overrides", () => {
    const checkErrors = (popup) => {
      const candidate = schema.clone(schema.DEFAULT_SETTINGS);
      candidate.tools.popup = popup;
      return validator.validate(candidate);
    };
    assert.equal(checkErrors({ preset: "developer", main: ["tool:config.convert"] }).ok, false);
    assert.equal(checkErrors({ preset: "developer", overrides: { "block:modules": { size: "l" } } }).ok, false);
    assert.equal(checkErrors({ preset: "developer", overrides: { "action:tabs": { size: "s" } } }).ok, false);
    assert.equal(checkErrors({ preset: "developer", overrides: { "tool:json.format": { short: true } } }).ok, false);
    assert.equal(checkErrors({ preset: "developer", overrides: { "tool:codec.transform": { short: true, label: "编" } } }).ok, false);
    assert.equal(checkErrors({ preset: "unknownPreset" }).ok, false);

    // 危险自有键必须在合并前被拦截。
    const unsafe = JSON.parse('{"preset":"developer","__proto__":{"polluted":true}}');
    const unsafeResult = checkErrors(unsafe);
    assert.equal(unsafeResult.ok, false);
    assert.ok(unsafeResult.errors.some((e) => e.includes("unsafe key")));

    // 合法 popup 不得被 collectSettingsUnknownFields 误报。
    const clean = schema.clone(schema.DEFAULT_SETTINGS);
    clean.tools.popup = {
      preset: "geekCompact",
      overrides: { "tool:json.format": { label: "格式化" } },
    };
    assert.deepEqual(migrations.collectSettingsUnknownFields(clean), []);
  });

  should("keep sync quota size compact for preset diffs with 9 synthetic site rules", () => {
    if (!store?.itemBytes) return;
    const base = schema.clone(schema.DEFAULT_SETTINGS);
    base.tools.popup = {
      preset: "geekCompact",
      overrides: { "tool:json.format": { label: "格式化" } },
    };
    base.siteRules = Array.from({ length: 9 }, (_, i) => ({
      id: `popup-site-00000000-0000-4000-8000-00000000000${i}`,
      matchType: "glob",
      pattern: `https://sample-${i}.test/*`,
      enabled: false,
      modules: {},
    }));
    base.keyboard.keyMappings = "";
    base.searchEngines = "";
    base.exclusionRules = [];
    const bytes = store.itemBytes("browserToolboxSettings", base);
    assert.ok(bytes <= 8192, `expected <= 8192, got ${bytes}`);

    const bloated = schema.clone(schema.DEFAULT_SETTINGS);
    bloated.tools.popup = {
      preset: "custom",
      main: schema.POPUP_LAYOUT_SPEC.BLOCK_IDS.slice(),
      drawer: [],
      overrides: Object.fromEntries(
        schema.POPUP_LAYOUT_SPEC.BLOCK_IDS
          .filter((id) => !id.startsWith("block:"))
          .map((id) => [id, { label: "测".repeat(24) }]),
      ),
    };
    bloated.keyboard.keyMappings = "";
    bloated.searchEngines = "";
    bloated.exclusionRules = [];
    const bloatedBytes = store.itemBytes("browserToolboxSettings", bloated);
    assert.ok(bloatedBytes > 8192, `expected > 8192, got ${bloatedBytes}`);
  });

  should("detect same-origin exceptions, duplicates, and forged popup-site prefixes", () => {
    const origin = "https://example.test";
    const pathException = matcher.analyzeOriginRules([
      { id: "r1", matchType: "glob", pattern: "https://example.test/work/*", enabled: true, modules: {} },
    ], "https://example.test/home", origin);
    assert.equal(pathException.hasComplexRules, true);
    assert.equal(pathException.complexReason, "SAME_ORIGIN_EXCEPTION");

    const unrelatedRegex = matcher.analyzeOriginRules([
      { id: "r2", matchType: "regex", pattern: "^https://other\\.test/.*", enabled: false, modules: {} },
    ], "https://example.test/home", origin);
    assert.equal(unrelatedRegex.hasComplexRules, false);

    const dup = matcher.analyzeOriginRules([
      { id: "a", matchType: "glob", pattern: "https://example.test/*", enabled: true, modules: {} },
      { id: "b", matchType: "glob", pattern: "https://example.test/*", enabled: false, modules: {} },
    ], "https://example.test/", origin);
    assert.equal(dup.hasComplexRules, true);
    assert.equal(dup.complexReason, "DUPLICATE_EXACT");

    const modifiedPopup = matcher.analyzeOriginRules([
      {
        id: "popup-site-11111111-1111-4111-8111-111111111111",
        matchType: "glob",
        pattern: "https://example.test/*",
        enabled: false,
        modules: { mouse: false },
      },
    ], "https://example.test/", origin);
    assert.equal(modifiedPopup.hasComplexRules, true);
    assert.equal(modifiedPopup.complexReason, "POPUP_RULE_MODIFIED");
  });
});
