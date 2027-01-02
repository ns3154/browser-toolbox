// SPDX-License-Identifier: GPL-3.0-or-later
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../lib/browser_toolbox/settings/settings_policy.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";

context("跨标签页全文搜索设置", () => {
  const schema = BrowserToolboxSettingsSchema;
  const migrations = BrowserToolboxSettingsMigrations;
  const policy = BrowserToolboxSettingsPolicy;

  should("版本 9 和 10 逐级升级并保留划词、绑定及未知字段，重复导入幂等", () => {
    for (const version of [9, 10]) {
      const old = schema.clone(schema.DEFAULT_SETTINGS);
      old.schemaVersion = version;
      delete old.tools.tabFullTextSearch;
      if (version === 9) delete old.tools.smartSelection;
      else old.tools.smartSelection = { enabled: false, contextMenu: false, future: "保留" };
      old.tools.futureSection = { marker: "保留" };
      old.superDrag.bindings = [];
      const before = schema.clone(old);
      const imported = migrations.migrateExportPayload(migrations.createExportPayload(old));
      assert.isTrue(imported.ok);
      assert.equal(12, imported.settings.schemaVersion);
      assert.equal({ enabled: true }, imported.settings.tools.tabFullTextSearch);
      assert.equal(version === 9 ? { enabled: true, contextMenu: true } : old.tools.smartSelection,
        imported.settings.tools.smartSelection);
      assert.equal([], imported.settings.superDrag.bindings);
      assert.equal(old.tools.futureSection, imported.settings.tools.futureSection);
      assert.equal(before, old);
      assert.equal(imported.settings, migrations.migrate(imported.settings));
      assert.equal(imported.settings,
        migrations.migrateExportPayload(migrations.createExportPayload(imported.settings)).settings);
    }
  });

  should("同名旧未知字段、站点规则和独立开关导入导出均不丢失", () => {
    const old = schema.clone(schema.DEFAULT_SETTINGS);
    old.schemaVersion = 10;
    old.tools.tabFullTextSearch = { enabled: false, futureFlag: "保留" };
    old.siteRules = [{ pattern: "https://example.test/*", modules: { tabFullTextSearch: false } }];
    const imported = migrations.migrateExportPayload(migrations.createExportPayload(old));
    assert.equal(old.tools.tabFullTextSearch, imported.settings.tools.tabFullTextSearch);
    assert.isFalse(imported.settings.siteRules[0].modules.tabFullTextSearch);
    assert.isTrue(migrations.collectSettingsUnknownFields(imported.settings)
      .includes("tools.tabFullTextSearch.futureFlag"));
    assert.isFalse(BrowserToolboxSettingsValidator.validate({
      tools: { tabFullTextSearch: { enabled: "yes" } },
    }).ok);
  });

  should("目标站点规则、工具总开关、模块开关和会话暂停独立生效", () => {
    const url = "https://example.test/path";
    const settings = schema.mergeSettings({
      keyboard: { enabled: false },
      siteRules: [{ pattern: "https://example.test/*", modules: { tabFullTextSearch: false } }],
    });
    assert.isFalse(policy.resolveEffectiveModules(settings, url).tabFullTextSearch);
    assert.isTrue(policy.resolveEffectiveModules(settings, "https://other.test/").tabFullTextSearch);
    settings.siteRules[0].modules.tabFullTextSearch = true;
    for (const field of ["tools", "module", "global", "pause"]) {
      const value = schema.clone(settings);
      if (field === "tools") value.tools.enabled = false;
      if (field === "module") value.tools.tabFullTextSearch.enabled = false;
      if (field === "global") value.general.enabled = false;
      const options = field === "pause" ? { sessionOverrides: { enabled: false } } : {};
      assert.isFalse(policy.resolveEffectiveModules(value, url, options).tabFullTextSearch);
    }
    assert.isTrue(policy.resolveEffectiveModules(settings, url, {
      sessionOverrides: { enabled: true, tabFullTextSearch: false },
    }).tabFullTextSearch);
  });
});
