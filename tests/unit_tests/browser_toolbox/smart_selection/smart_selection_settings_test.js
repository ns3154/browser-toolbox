// SPDX-License-Identifier: GPL-3.0-or-later
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../lib/browser_toolbox/settings/settings_policy.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../../content_scripts/mouse/direction_quantizer.js";
import "../../../../pages/settings/binding_editor.js";

context("智能划词设置与主动绑定", () => {
  const schema = BrowserToolboxSettingsSchema;
  const migrations = BrowserToolboxSettingsMigrations;

  should("旧配置升级和重复导入保留用户绑定、关闭项和未知字段", () => {
    const old = schema.clone(schema.DEFAULT_SETTINGS);
    old.schemaVersion = 9;
    delete old.tools.smartSelection;
    old.superDrag.bindings = [{
      id: "user-up",
      enabled: false,
      context: "SELECTED_TEXT",
      pattern: ["U", "R"],
      commandName: "BrowserToolbox.copySelection",
      options: {},
    }];
    old.tools.enabled = false;
    old.tools.contextMenu.enabled = false;
    old.tools.futurePolicy = { enabled: false };
    old.futureSection = { futureField: "keep" };
    const before = schema.clone(old);
    const payload = migrations.createExportPayload(old);
    const imported = migrations.migrateExportPayload(payload);
    assert.isTrue(imported.ok);
    assert.equal(12, imported.settings.schemaVersion);
    assert.equal({ enabled: true, contextMenu: true }, imported.settings.tools.smartSelection);
    assert.equal(before.superDrag.bindings, imported.settings.superDrag.bindings);
    assert.isFalse(imported.settings.tools.enabled);
    assert.isFalse(imported.settings.tools.contextMenu.enabled);
    assert.equal({ enabled: false }, imported.settings.tools.futurePolicy);
    assert.equal({ futureField: "keep" }, imported.settings.futureSection);
    assert.isTrue(imported.preserved.includes("settings.tools.futurePolicy"));
    assert.isTrue(imported.preserved.includes("settings.futureSection"));
    assert.equal(before, old);
    assert.equal(imported.settings, migrations.migrate(imported.settings));
    const repeated = migrations.migrateExportPayload(
      migrations.createExportPayload(imported.settings),
    );
    assert.equal(imported.settings, repeated.settings);
    old.superDrag.bindings = [];
    assert.equal([], migrations.migrate(old).superDrag.bindings);

    // 旧版无法识别但已存在的同名字段也必须原样保留，不能用默认值覆盖。
    old.tools.smartSelection = { enabled: false, contextMenu: false, futureOption: "keep" };
    const retained = migrations.migrate(old);
    assert.equal(old.tools.smartSelection, retained.tools.smartSelection);
    assert.equal([], retained.superDrag.bindings);
  });

  should("新字段参与校验、未知字段报告和导出往返", () => {
    const input = schema.mergeSettings({
      tools: { smartSelection: { enabled: false, contextMenu: false, futureOption: 7 } },
      siteRules: [{ pattern: "https://example.test/*", modules: { smartSelection: false } }],
    });
    const unknown = migrations.collectSettingsUnknownFields(input);
    assert.equal(["tools.smartSelection.futureOption"], unknown);
    const imported = migrations.migrateExportPayload(migrations.createExportPayload(input));
    assert.isFalse(imported.settings.tools.smartSelection.enabled);
    assert.isFalse(imported.settings.tools.smartSelection.contextMenu);
    assert.equal(7, imported.settings.tools.smartSelection.futureOption);
    assert.isFalse(imported.settings.siteRules[0].modules.smartSelection);
    assert.isFalse(
      BrowserToolboxSettingsValidator.validate({
        tools: { smartSelection: { enabled: "yes", contextMenu: true } },
      }).ok,
    );
    assert.isFalse(
      BrowserToolboxSettingsValidator.validate({
        tools: { smartSelection: { enabled: true, contextMenu: 1 } },
      }).ok,
    );
  });

  should("工具总开关、站点和会话暂停按顺序限制划词", () => {
    const policy = BrowserToolboxSettingsPolicy;
    const url = "https://example.test/page";
    const rule = { pattern: "https://example.test/*", modules: { smartSelection: false } };
    const settings = schema.mergeSettings({ siteRules: [rule] });
    assert.isFalse(policy.resolveEffectiveModules(settings, url).smartSelection);
    assert.isFalse(
      policy.resolveEffectiveModules(settings, url, {
        sessionOverrides: { enabled: true, smartSelection: true },
      }).smartSelection,
    );
    assert.throwsError(() =>
      policy.validateSessionOverrides({ smartSelection: true }, { strict: true })
    );
    settings.siteRules[0].modules.smartSelection = true;
    assert.isTrue(policy.resolveEffectiveModules(settings, url).smartSelection);
    assert.isFalse(
      policy.resolveEffectiveModules(settings, url, {
        sessionOverrides: { enabled: false },
      }).smartSelection,
    );
    for (const field of ["enabled", "smartSelection"]) {
      const copy = schema.clone(settings);
      if (field === "enabled") copy.tools.enabled = false;
      else copy.tools.smartSelection.enabled = false;
      assert.isFalse(
        policy.resolveEffectiveModules(copy, url, {
          sessionOverrides: { enabled: true, smartSelection: true },
        }).smartSelection,
      );
    }
    settings.keyboard.enabled = false;
    settings.superDrag.enabled = false;
    settings.tools.contextMenu.enabled = false;
    assert.isTrue(policy.resolveEffectiveModules(settings, url).smartSelection);
  });

  should("仅显式一键添加，重复操作和其他上下文不覆盖旧绑定", () => {
    const settings = schema.clone(schema.DEFAULT_SETTINGS);
    const initial = schema.clone(settings.superDrag.bindings);
    settings.superDrag.bindings.push({
      id: "link-up",
      context: "LINK",
      pattern: ["U"],
      enabled: true,
      commandName: "goBack",
    });
    const result = BrowserToolboxBindingEditor.bindSmartSelectionUp(settings, () => "new-drag");
    assert.equal("added", result.code);
    assert.equal(initial, settings.superDrag.bindings.slice(0, initial.length));
    assert.equal({
      id: "new-drag",
      enabled: true,
      context: "SELECTED_TEXT",
      pattern: ["U"],
      commandName: "BrowserToolbox.smartSelectionFromDrag",
      options: {},
    }, settings.superDrag.bindings.at(-1));
    const before = schema.clone(settings);
    assert.equal(
      "already",
      BrowserToolboxBindingEditor.bindSmartSelectionUp(settings, () => "again").code,
    );
    assert.equal(before, settings);
  });

  should("同向、前缀、已禁用及左键占用均返回具体冲突且不修改", () => {
    for (
      const [pattern, enabled, type] of [
        [["U"], true, "same"],
        [["U"], false, "same"],
        [["U", "R"], true, "prefix"],
        [["U", "D"], false, "prefix"],
      ]
    ) {
      const settings = schema.clone(schema.DEFAULT_SETTINGS);
      settings.superDrag.bindings.push({
        id: "existing",
        context: "SELECTED_TEXT",
        pattern,
        enabled,
        commandName: "BrowserToolbox.copySelection",
        options: {},
      });
      const before = schema.clone(settings);
      const result = BrowserToolboxBindingEditor.bindSmartSelectionUp(settings, () => "new");
      assert.equal("conflict", result.code);
      assert.equal(type, result.conflicts[0].type);
      assert.equal(enabled, result.conflicts[0].binding.enabled);
      assert.equal(pattern, result.conflicts[0].pattern);
      assert.equal(before, settings);
    }
    const settings = schema.clone(schema.DEFAULT_SETTINGS);
    settings.mouse.triggerButton = 0;
    settings.superDrag.enabled = false;
    const result = BrowserToolboxBindingEditor.bindSmartSelectionUp(settings, () => "new");
    assert.equal(["superDragDisabled", "mouseLeft"], result.conflicts.map((item) => item.type));
    settings.mouse.triggerButton = 2;
    settings.superDrag.enabled = true;
    settings.siteRules = [{
      pattern: "https://editor.example/*",
      profile: { mouse: { triggerButton: 0 } },
    }];
    const warning = BrowserToolboxBindingEditor.bindSmartSelectionUp(settings, () => "new");
    assert.equal("added", warning.code);
    assert.equal(
      [{ type: "siteMouseLeft", pattern: "https://editor.example/*" }],
      warning.warnings,
    );
  });
});
