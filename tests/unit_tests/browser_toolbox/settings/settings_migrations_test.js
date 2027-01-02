import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../../pages/settings/settings_change_summary.js";

context("Settings migrations", () => {
  should("migrate three schema generations sequentially", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 0,
      gestureBindings: [{ pattern: ["R"], commandName: "OpenKeyMouse.newWindow" }],
    });
    assert.equal(12, migrated.schemaVersion);
    assert.equal(["R"], migrated.mouse.bindings[0].pattern);
    assert.equal("BrowserToolbox.newWindow", migrated.mouse.bindings[0].commandName);
    assert.isFalse(migrated.privacy.telemetry);
    assert.equal("sage-mist", migrated.general.theme);
    assert.equal(
      BrowserToolboxSettingsSchema.DEFAULT_SITE_RULES,
      migrated.siteRules,
    );
    assert.equal({}, migrated.mouse.bindings[0].options);
  });

  should("keep immutable privacy flags disabled", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 2,
      privacy: { telemetry: true },
    });
    assert.equal(
      { telemetry: false, remoteConfig: false, backgroundNetwork: false },
      migrated.privacy,
    );
  });

  should("rewrite legacy command names to the BrowserToolbox namespace", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 3,
      siteRules: [{ pattern: "^https://example\\.com/", matchType: "regex" }],
      mouse: {
        bindings: [{ pattern: ["R"], commandName: "OpenKeyMouse.newWindow" }],
      },
      superDrag: {
        bindings: [{ pattern: ["R"], commandName: "OpenKeyMouse.openLinkForeground" }],
      },
    });
    assert.equal("BrowserToolbox.newWindow", migrated.mouse.bindings[0].commandName);
    assert.equal(
      "BrowserToolbox.openLinkForeground",
      migrated.superDrag.bindings[0].commandName,
    );
    assert.equal(12, migrated.schemaVersion);
    assert.equal("regex", migrated.siteRules[0].matchType);
    assert.isTrue(migrated.siteRules[0].enabled);
    assert.equal("browser-toolbox-settings", BrowserToolboxSettingsMigrations.EXPORT_FORMAT);
    assert.equal("open-key-mouse-settings", BrowserToolboxSettingsMigrations.LEGACY_EXPORT_FORMAT);
  });

  should("leave malformed bindings for validation instead of throwing", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 4,
      mouse: { bindings: [null, "invalid", { pattern: ["L"], commandName: "goBack" }] },
      wheel: { bindings: "invalid" },
    });
    assert.equal([null, "invalid"], migrated.mouse.bindings.slice(0, 2));
    assert.equal("invalid", migrated.wheel.bindings);
    assert.equal({}, migrated.mouse.bindings[2].options);
  });

  should("remove diagonal bindings when migrating to four-way gestures", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 5,
      mouse: {
        bindings: [
          { pattern: ["UR"], commandName: "goForward" },
          { pattern: ["R", "D"], commandName: "scrollToBottom" },
        ],
      },
      superDrag: {
        bindings: [{ pattern: ["DL"], commandName: "copySelection" }],
      },
    });
    assert.equal("4-way", migrated.mouse.directionMode);
    assert.equal([["R", "D"]], migrated.mouse.bindings.map((binding) => binding.pattern));
    assert.equal([], migrated.superDrag.bindings);
  });

  should("upgrade site profiles without dropping their explicit overrides", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 6,
      siteRules: [{
        pattern: "https://editor.example.com/*",
        profile: {
          preset: "editor",
          mouse: { enabled: false, activationDistancePx: 24 },
        },
      }],
    });
    assert.equal(12, migrated.schemaVersion);
    assert.equal({
      preset: "editor",
      mouse: { enabled: false, activationDistancePx: 24 },
    }, migrated.siteRules[0].profile);
  });

  should("add browser startup defaults while preserving explicit settings", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 7,
      browserStartup: { enabled: true, url: "https://example.com" },
    });
    assert.equal(12, migrated.schemaVersion);
    assert.equal(
      { enabled: true, url: "https://example.com", newTabEnabled: false },
      migrated.browserStartup,
    );

    const defaults = BrowserToolboxSettingsMigrations.migrate({ schemaVersion: 7 });
    assert.equal({ enabled: false, url: "", newTabEnabled: false }, defaults.browserStartup);
  });

  should("add the new-tab option while preserving an explicit choice", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 8,
      browserStartup: {
        enabled: false,
        url: "https://example.com",
        newTabEnabled: true,
      },
    });
    assert.equal(12, migrated.schemaVersion);
    assert.equal(true, migrated.browserStartup.newTabEnabled);
  });

  should("parse and migrate canonical and legacy export wrappers", () => {
    const migrations = globalThis.BrowserToolboxSettingsMigrations;
    const payload = migrations.createExportPayload({
      schemaVersion: 0,
      gestureBindings: [{ pattern: ["R"], commandName: "OpenKeyMouse.newWindow" }],
    }, {
      extensionVersion: "0.0.0",
      exportedAt: "2026-08-23T00:00:00.000Z",
    });
    const parsed = migrations.migrateExportPayload(payload);
    assert.isTrue(parsed.ok);
    assert.equal(12, parsed.settings.schemaVersion);
    assert.equal("BrowserToolbox.newWindow", parsed.settings.mouse.bindings[0].commandName);
    assert.equal([], payload.localAssets);

    const legacy = {
      format: migrations.LEGACY_EXPORT_FORMAT,
      settings: { schemaVersion: 4 },
    };
    assert.isTrue(migrations.parseExportPayload(legacy).ok);
    assert.equal(null, migrations.parseExportPayload({ format: "other", settings: {} }));
    assert.equal(
      "unsupported-format-version",
      migrations.parseExportPayload({
        format: migrations.EXPORT_FORMAT,
        formatVersion: 2,
        settings: {},
      }).code,
    );
    assert.equal(
      "invalid-settings",
      migrations.parseExportPayload({ format: migrations.EXPORT_FORMAT, settings: [] }).code,
    );
  });

  should("逻辑键盘配置与旧包装往返，分片和未知会话字段不导出", () => {
    const migrations = globalThis.BrowserToolboxSettingsMigrations;
    const keyboard = {
      keyMappings: "",
      searchEngines: "",
      exclusionRules: [],
      smoothScroll: false,
      userDefinedLinkHintCss: "中文 CSS",
      helpDialog_showAdvancedCommands: true,
      vimiumSecret: "合成秘密",
    };
    const exported = migrations.createExportPayload({ schemaVersion: 9 }, {
      keyboardSettings: keyboard,
    });
    assert.isFalse(JSON.stringify(exported).includes("合成秘密"));
    const parsed = migrations.migrateExportPayload(exported);
    assert.isTrue(parsed.ok);
    assert.equal("", parsed.keyboardSettings.keyMappings);
    assert.equal([], parsed.keyboardSettings.exclusionRules);
    assert.equal(false, parsed.keyboardSettings.smoothScroll);
    assert.equal(true, parsed.keyboardSettings.helpDialog_showAdvancedCommands);
    exported.keyboardSettings.values.futurePreference = true;
    assert.isTrue(
      migrations.parseExportPayload(exported).ignored.includes(
        "keyboardSettings.values.futurePreference",
      ),
    );
    exported.keyboardSettings.formatVersion = 2;
    assert.isFalse(migrations.parseExportPayload(exported).ok);
    assert.equal(
      undefined,
      migrations.parseExportPayload({ format: migrations.EXPORT_FORMAT, settings: {} })
        .keyboardSettings,
    );
  });

  should("report unknown export fields before the schema drops them", () => {
    const migrations = globalThis.BrowserToolboxSettingsMigrations;
    const parsed = migrations.parseExportPayload({
      format: migrations.EXPORT_FORMAT,
      formatVersion: 1,
      settings: {
        schemaVersion: 4,
        general: { enabled: true, futureGeneralOption: true },
        mouse: {
          bindings: [{
            pattern: ["L"],
            commandName: "goBack",
            options: {},
            futureBindingFlag: true,
          }],
        },
        futureSection: { enabled: true },
      },
      localAssets: [{ id: "cursor", data: "data:image/png;base64,AA==" }],
      futureWrapperField: "preserve-in-report",
    });
    assert.isTrue(parsed.ok);
    assert.equal(
      [
        "futureWrapperField",
        "settings.futureSection",
        "settings.general.futureGeneralOption",
        "settings.mouse.bindings[0].futureBindingFlag",
        "localAssets",
      ],
      parsed.unknown,
    );
    assert.equal(
      [
        "settings.futureSection",
        "settings.general.futureGeneralOption",
        "settings.mouse.bindings[0].futureBindingFlag",
      ],
      parsed.preserved,
    );
    assert.equal(["futureWrapperField", "localAssets"], parsed.ignored);
    const migrated = migrations.migrateExportPayload({
      format: migrations.EXPORT_FORMAT,
      formatVersion: 1,
      settings: { schemaVersion: 4, futureSection: { enabled: true } },
    });
    assert.equal(["settings.futureSection"], migrated.unknown);
    assert.equal(["settings.futureSection"], migrated.preserved);
    assert.isTrue(Object.hasOwn(migrated.settings, "futureSection"));
  });

  should("新旧配置导入仅忽略设置顶层的本机工作区键，并按路径报告", () => {
    const migrations = BrowserToolboxSettingsMigrations;
    const key = "browserToolboxTabWorkspacesV1";
    const path = `settings.${key}`;
    for (const format of migrations.EXPORT_FORMATS) {
      const payload = {
        format,
        settings: {
          schemaVersion: 9,
          [key]: [{ name: "仅在文件中" }],
          [`${key}Extra`]: true,
          futureSection: { enabled: true },
          general: { [key]: "嵌套字段" },
        },
      };
      const original = structuredClone(payload);
      const report = migrations.collectExportUnknownFields(payload);
      assert.equal([path], report.ignored);
      assert.equal(
        [`${path}Extra`, "settings.futureSection", `settings.general.${key}`],
        report.preserved,
      );
      assert.isTrue(report.unknown.includes(path));
      for (const parse of [migrations.parseExportPayload, migrations.migrateExportPayload]) {
        const result = parse(payload);
        assert.isTrue(result.ok);
        assert.equal(report.unknown, result.unknown);
        assert.equal(report.preserved, result.preserved);
        assert.equal(report.ignored, result.ignored);
        assert.isFalse(Object.hasOwn(result.settings, key));
        assert.isTrue(result.settings[`${key}Extra`]);
        assert.isTrue(result.settings.futureSection.enabled);
        assert.equal("嵌套字段", result.settings.general[key]);
        assert.isFalse(JSON.stringify(result).includes("仅在文件中"));
      }
      assert.equal(original, payload);
      assert.equal(original.settings[key], migrations.migrate(payload.settings)[key]);
    }
  });

  should("导入预览不把已有工作区同名字段误报为删除，其他字段照常比较", () => {
    const migrations = BrowserToolboxSettingsMigrations;
    const key = "browserToolboxTabWorkspacesV1";
    const current = structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
    current[key] = "已有值";
    current.obsolete = true;
    const file = migrations.createExportPayload(current);
    delete file.settings.obsolete;
    file.settings[key] = "文件值";
    file.settings.general.language = "ja";
    const parsed = migrations.migrateExportPayload(file);
    const result = BrowserToolboxSettingsValidator.assertValid(parsed.settings);
    const summary = BrowserToolboxSettingsChangeSummary.summarize(
      migrations.prepareImportedSettings(current),
      result,
    );
    assert.equal(["obsolete"], summary.removed);
    assert.equal(["general.language"], summary.changed);
    assert.equal("已有值", current[key]);
  });

  should("未知字段报告已满时仍剔除并报告值为空的本机工作区键", () => {
    const migrations = BrowserToolboxSettingsMigrations;
    const key = "browserToolboxTabWorkspacesV1";
    const extra = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`extra${i}`, i]));
    const result = migrations.parseExportPayload({
      ...extra,
      format: migrations.EXPORT_FORMAT,
      settings: { ...extra, [key]: null },
    });
    assert.isFalse(Object.hasOwn(result.settings, key));
    assert.isTrue(result.ignored.includes(`settings.${key}`));
    assert.isTrue(result.unknown.includes(`settings.${key}`));
    assert.isFalse(result.preserved.includes(`settings.${key}`));
    assert.equal(100, result.settings.extra100);
  });

  should("preserve every eligible context tool across reloads and export imports", () => {
    const migrations = BrowserToolboxSettingsMigrations;
    const toolIds = [
      "json.format",
      "text.diff",
      "codec.transform",
      "time.convert",
      "table.convert",
    ];
    for (
      const tools of [
        {
          contextMenu: {
            toolIds: [...toolIds, "json.format", "password.generate", "unknown.tool"],
          },
        },
        { contextMenuToolIds: toolIds },
        { contextMenu: { toolIds: [] } },
      ]
    ) {
      const expected = tools.contextMenu?.toolIds.length === 0 ? [] : toolIds;
      const migrated = migrations.migrate({ schemaVersion: 4, tools });
      assert.equal(expected, migrated.tools.contextMenu.toolIds);
      assert.equal(expected, migrations.migrate(migrated).tools.contextMenu.toolIds);
      const imported = migrations.migrateExportPayload(migrations.createExportPayload(migrated));
      assert.isTrue(imported.ok);
      assert.equal(expected, imported.settings.tools.contextMenu.toolIds);
    }
  });

  should("preserve unknown tool fields while normalizing known tool settings", () => {
    const migrated = BrowserToolboxSettingsMigrations.migrate({
      schemaVersion: 4,
      tools: {
        pinnedIds: [
          "json.format",
          "config.convert",
          "text.diff",
          "codec.transform",
          "time.convert",
          "id.generate",
          "password.generate",
        ],
        futureToolPolicy: { mode: "next" },
        contextMenu: { toolIds: ["json.format"], futureContextFlag: true },
        documentFormatter: {
          autoFormat: { json: false, futureFormat: true },
          json: { defaultSort: "descending", futureJsonOption: 7 },
          futureFormatterOption: "keep",
        },
      },
    });
    assert.equal([
      "json.format",
      "config.convert",
      "text.diff",
      "codec.transform",
      "time.convert",
      "id.generate",
      "password.generate",
    ], migrated.tools.pinnedIds);
    assert.equal({ mode: "next" }, migrated.tools.futureToolPolicy);
    assert.isTrue(migrated.tools.contextMenu.futureContextFlag);
    assert.isTrue(migrated.tools.documentFormatter.autoFormat.futureFormat);
    assert.equal(7, migrated.tools.documentFormatter.json.futureJsonOption);
    assert.equal("keep", migrated.tools.documentFormatter.futureFormatterOption);
    assert.isFalse(migrated.tools.documentFormatter.autoFormat.json);
    assert.equal("descending", migrated.tools.documentFormatter.json.defaultSort);
  });
  should("新默认菜单包含 Markdown，已有顺序、空列表和关闭状态保持不变", () => {
    const migrations = BrowserToolboxSettingsMigrations;
    const fallback = migrations.migrate({ schemaVersion: 9, tools: {} });
    assert.equal(["json.format", "text.diff", "codec.transform", "page.markdown"], fallback.tools.contextMenu.toolIds);
    for (const ids of [["codec.transform", "json.format"], [], ["page.markdown", "text.diff"]]) {
      const input = { schemaVersion: 9, tools: { contextMenu: { enabled: false, toolIds: ids } } };
      const result = migrations.migrate(input);
      assert.equal(ids, result.tools.contextMenu.toolIds);
      assert.isFalse(result.tools.contextMenu.enabled);
      assert.equal(ids, migrations.migrate(result).tools.contextMenu.toolIds);
    }
  });

});
