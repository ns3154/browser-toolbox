/**
 * 网站规则编辑器的单元测试。
 * 测试输入为 glob、正则和模块规则，输出为校验及行操作断言。
 */
import "../../test_helper.js";
import * as testHelper from "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/shared/regex_safety.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../pages/settings/site_rules_editor.js";

context("Site rules editor", () => {
  let editor;
  let rules;

  should("validate shortcut origins without accepting paths, credentials, or wildcards", () => {
    const parse = BrowserToolboxSiteRulesEditor.parseSiteOrigin;
    assert.equal("https://example.com", parse("https://example.com"));
    assert.equal("http://localhost:8080", parse("http://localhost:8080"));
    assert.equal("http://[::1]:8080", parse("http://[::1]:8080"));
    for (
      const input of [
        "https://example.com/private",
        "https://example.com?secret=1",
        "https://example.com#secret",
        "https://user:pass@example.com",
        "chrome://settings",
        "file:///tmp/test",
        "https://*.example.com",
        "https://example.com/*",
        "invalid",
        null,
      ]
    ) assert.equal(null, parse(input));
  });

  should(
    "prepare an origin rule without changing existing rules or duplicating an exact match",
    () => {
      const api = BrowserToolboxSiteRulesEditor;
      const currentRules = [{
        id: "wildcard",
        pattern: "https://*.example.com/*",
        modules: { mouse: false },
      }];
      const prepared = api.prepareSiteRuleDraft(currentRules, "https://www.example.com");
      assert.isTrue(prepared.created);
      assert.equal("https://www.example.com/*", prepared.rule.pattern);
      assert.equal(2, currentRules.length);
      assert.equal({ mouse: false }, currentRules[0].modules);
      prepared.rule.modules.keyboard = false;
      const existing = api.prepareSiteRuleDraft(currentRules, "https://www.example.com");
      assert.isFalse(existing.created);
      assert.equal(prepared.rule.id, existing.rule.id);
      assert.equal({ keyboard: false }, existing.rule.modules);
      assert.equal(2, currentRules.length);
      assert.equal(null, api.prepareSiteRuleDraft(currentRules, "https://example.com/private"));
      assert.equal(2, currentRules.length);
    },
  );

  setup(async () => {
    await testHelper.jsdomStub("pages/mouse_options.html");
    rules = [{
      id: "rule-test",
      matchType: "regex",
      pattern: "^(a+)+$",
      enabled: true,
      modules: {},
    }];
    editor = new BrowserToolboxSiteRulesEditor.SiteRulesEditor({
      body: document.querySelector("#site-rules"),
      getRules: () => rules,
      message: (key) => key,
      onChange: () => {},
      documentRef: document,
    });
  });

  const rows = () => [...document.querySelectorAll("#site-rules tr[data-rule-id]")];
  const keys = () => rows().map((row) => row.dataset.ruleId);
  const click = (row, action) => row.querySelector(`[data-action="${action}"]`).click();
  const editPattern = (row, value) => {
    const input = row.querySelector("[data-field=pattern]");
    input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
  };

  should("真实 ID 形似临时键时，展开、编辑、移动、复制与删除只操作目标行", () => {
    rules = [
      { pattern: "https://a.example/*", enabled: true },
      { id: "bt-view-rule-1", pattern: "https://b.example/*", enabled: true },
    ];
    const first = structuredClone(rules[0]);
    editor.render();
    const second = rows()[1];
    click(second, "toggleRuleDetails");
    editPattern(second, "https://b.example/docs/*");
    assert.equal(first, rules[0]);
    assert.equal("https://b.example/docs/*", rules[1].pattern);
    assert.equal("bt-view-rule-1", rules[1].id);
    assert.equal(["false", "true"], rows().map((row) => row.dataset.expanded));
    const original = keys();
    assert.equal(2, new Set(original).size);
    assert.equal(rules[1].id, original[1]);
    click(second, "moveUp");
    assert.equal([original[1], original[0]], keys());
    click(rows()[0], "duplicateRule");
    assert.equal(rules[0].pattern, rules[1].pattern);
    assert.equal(3, new Set(keys()).size);
    click(rows()[0], "removeRule");
    assert.equal(first, rules[1]);
    assert.equal(original[0], keys()[1]);
    assert.equal("false", rows()[1].dataset.expanded);
  });

  should("缺失、空白和重复 ID 的行跨重排保持独立，编辑后不会错绑事件或错误提示", () => {
    rules = [undefined, "", " \t ", "重复", "重复", "真实 标识", "bt-view-rule-2"].map(
      (id, index) => ({
        ...(id === undefined ? {} : { id }),
        pattern: `https://site${index}.example/*`,
      }),
    );
    const original = structuredClone(rules);
    editor.render();
    const previousKeys = keys();
    assert.equal(rules.length, new Set(previousKeys).size);
    for (const row of rows()) {
      click(row, "toggleRuleDetails");
      const pattern = row.querySelector("[data-field=pattern]");
      for (const id of pattern.getAttribute("aria-describedby").split(" ")) {
        assert.isTrue(row.contains(document.getElementById(id)));
      }
    }
    rules.reverse();
    editor.render();
    assert.equal(previousKeys.toReversed(), keys());
    assert.equal(original.toReversed(), rules);
    const before = structuredClone(rules);
    for (const [index, row] of rows().entries()) {
      const modified = `https://edited${index}.example/*`;
      editPattern(row, modified);
      row.querySelector("[data-module=mouse]").click();
      const field = row.querySelector("[data-profile-field=name]");
      field.value = String(index);
      field.dispatchEvent(new window.Event("change", { bubbles: true }));
      assert.equal(modified, rules[index].pattern);
      assert.isFalse(rules[index].modules.mouse);
      assert.equal(String(index), rules[index].profile.name);
      assert.isTrue(Boolean(rules[index].id.trim()));
      assert.equal(before.slice(index + 1), rules.slice(index + 1));
    }
    const after = structuredClone(rules);
    editor.render();
    assert.equal(after, rules);
    assert.equal(rules.length, new Set(keys()).size);
    assert.isTrue(rows().every((row) => row.dataset.expanded === "true"));
  });

  should("后加入的真实 ID、重复转唯一和同名替换不会继承其他行的展开或事件", () => {
    rules = [
      { pattern: "https://old.example/*" },
      { id: "same", pattern: "https://b.example/*" },
      { id: "same", pattern: "https://c.example/*" },
    ];
    editor.render();
    const oldKey = keys()[0];
    click(rows()[0], "toggleRuleDetails");
    click(rows()[2], "toggleRuleDetails");
    rules.push({ id: oldKey, pattern: "https://new.example/*" });
    editor.render();
    assert.equal(4, new Set(keys()).size);
    assert.equal(oldKey, keys()[3]);
    assert.equal("false", rows()[3].dataset.expanded);
    click(rows()[1], "removeRule");
    assert.equal(["true", "true", "false"], rows().map((row) => row.dataset.expanded));
    const stale = rows()[2];
    rules[2] = { id: oldKey, pattern: "https://replacement.example/*" };
    editPattern(stale, "https://wrong.example/*");
    assert.equal("https://replacement.example/*", rules[2].pattern);
    editor.render();
    assert.equal(3, new Set(keys()).size);
    assert.equal("false", rows()[2].dataset.expanded);
    assert.isFalse(Object.hasOwn(rules[0], "id"));
  });

  should("带配置档的规则默认收起，移动另一行保留手动展开和收起状态", () => {
    rules = [
      { id: "a", pattern: "https://a.example/*", profile: { preset: "custom" }, modules: {} },
      { id: "b", pattern: "https://b.example/*", modules: {} },
    ];
    editor.render();
    const row = (id) => document.querySelector('#site-rules [data-rule-id="' + id + '"]');
    const click = (id, action) => row(id).querySelector('[data-action="' + action + '"]').click();
    const check = (id, expanded) => {
      assert.equal(String(expanded), row(id).dataset.expanded);
      const toggle = row(id).querySelector(".browser-toolbox-rule-toggle");
      assert.equal(String(expanded), toggle.getAttribute("aria-expanded"));
      for (const part of toggle.getAttribute("aria-controls").split(" ")) {
        assert.isTrue(row(id).contains(document.getElementById(part)));
      }
    };
    check("a", false);
    click("a", "toggleRuleDetails");
    click("b", "moveUp");
    check("a", true);
    click("a", "toggleRuleDetails");
    click("b", "moveDown");
    check("a", false);
    click("b", "duplicateRule");
    check(rules[2].id, true);
    check("a", false);
  });

  should("按键覆盖可逐项恢复继承，左键的零值不会被当作继承", () => {
    editor.render();
    const choose = (field, value) => {
      field.value = value;
      field.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    const trigger = document.querySelector("[data-profile-field=triggerButton]");
    const bypass = document.querySelector("[data-profile-field=nativeBypassModifier]");
    for (const field of [trigger, bypass, document.querySelector("[data-profile-field=preset]")]) {
      assert.equal("settingsEProfileInherit", field.selectedOptions[0].textContent);
      assert.equal(1, field.querySelectorAll('option[value=""]').length);
    }
    choose(trigger, "0");
    choose(bypass, "Shift");
    assert.equal(0, rules[0].profile.mouse.triggerButton);
    choose(trigger, "");
    assert.isFalse(Object.hasOwn(rules[0].profile.mouse, "triggerButton"));
    assert.equal("Shift", rules[0].profile.superDrag.nativeBypassModifier);
    choose(bypass, "");
    assert.isFalse(Object.hasOwn(rules[0].profile.superDrag, "nativeBypassModifier"));
  });

  should("摘要实时反映网址、类型和停用模块，保留纯文本", () => {
    editor.render();
    const row = document.querySelector("#site-rules tr");
    row.querySelector(".browser-toolbox-rule-toggle").click();
    const pattern = row.querySelector("[data-field=pattern]");
    pattern.value = "https://example.com/<img>/*";
    pattern.dispatchEvent(new window.Event("input", { bubbles: true }));
    const type = row.querySelector("[data-field=matchType]");
    type.value = "glob";
    type.dispatchEvent(new window.Event("change", { bubbles: true }));
    const mouse = row.querySelector("[data-module=mouse]");
    mouse.click();
    const summary = row.querySelector(".browser-toolbox-rule-overview");
    assert.isTrue(summary.textContent.includes(pattern.value));
    assert.equal(null, summary.querySelector("img"));
    assert.isTrue(summary.textContent.includes("siteRuleGlob"));
    assert.isTrue(summary.textContent.includes("siteRuleDisabledModules"));
    mouse.click();
    assert.isFalse(summary.textContent.includes("siteRuleDisabledModules"));
  });

  should("show a localized complexity error while editing an unsafe regex", () => {
    editor.render();
    const input = document.querySelector("#site-rules input[data-field='pattern']");
    const error = document.querySelector(".browser-toolbox-site-rule-error");
    assert.equal("true", input.getAttribute("aria-invalid"));
    assert.equal("validationRegexComplexity", error.textContent);
    assert.isFalse(error.hidden);
  });

  should("clear the row error immediately after the pattern becomes valid", () => {
    editor.render();
    const input = document.querySelector("#site-rules input[data-field='pattern']");
    const error = document.querySelector(".browser-toolbox-site-rule-error");
    input.value = "^https://example\\.com/";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal("^https://example\\.com/", rules[0].pattern);
    assert.isFalse(input.hasAttribute("aria-invalid"));
    assert.isTrue(error.hidden);
    assert.equal("", error.textContent);
  });

  should("validate patterns through the same matcher and safety modules as saving", () => {
    const api = BrowserToolboxSiteRulesEditor;
    assert.equal(
      null,
      api.validatePattern({
        pattern: "https://*.example.com/*",
        matchType: "glob",
      }),
    );
    assert.equal(
      { key: "validationInvalidRegex", code: "invalid" },
      api.validatePattern({ pattern: "[", matchType: "regex" }),
    );
  });

  should("render a disable toggle for every registered input module", () => {
    rules = [{
      id: "all-modules",
      pattern: "https://example.com/*",
      matchType: "glob",
      enabled: true,
      modules: {},
    }];
    editor.render();
    assert.equal(
      BrowserToolboxModuleRegistry.ids({ siteRule: true }),
      [...document.querySelectorAll("#site-rules [data-module]")]
        .map((element) => element.dataset.module),
    );
  });

  should("show a non-blocking warning for duplicate matching patterns", () => {
    rules = [
      { id: "first", pattern: "https://*.example.com/*", matchType: "glob", modules: {} },
      { id: "second", pattern: "https://*.example.com/*", matchType: "glob", modules: {} },
    ];
    editor.render();
    const warnings = Array.from(
      document.querySelectorAll(".browser-toolbox-site-rule-warning"),
    );
    assert.equal(2, warnings.length);
    assert.isTrue(warnings.every((warning) => !warning.hidden));
    assert.equal("siteRuleDuplicateWarning", warnings[0].textContent);
  });

  should("refresh duplicate warnings without replacing the edited input", () => {
    rules = [
      { id: "first", pattern: "https://first.example/*", matchType: "glob", modules: {} },
      { id: "second", pattern: "https://second.example/*", matchType: "glob", modules: {} },
    ];
    editor.render();
    const input = document.querySelector("tr[data-rule-id='second'] input[data-field='pattern']");
    input.value = "https://first.example/*";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(
      input,
      document.querySelector("tr[data-rule-id='second'] input[data-field='pattern']"),
    );
    assert.isTrue(
      Array.from(document.querySelectorAll(".browser-toolbox-site-rule-warning"))
        .every((warning) => !warning.hidden),
    );
  });

  should("按匹配优先级返回通配规则原对象，已有精确规则时不再提供选择", () => {
    const { matchingAlternatives } = BrowserToolboxSiteRulesEditor;
    const origin = "https://docs.example.com";
    const broad = { pattern: "https://*/*" };
    const first = { pattern: "https://*.example.com/*", enabled: false };
    const later = { pattern: first.pattern, matchType: "glob" };
    const entries = [
      broad,
      first,
      { pattern: "^https://.*", matchType: "regex" },
      later,
      { pattern: "https://docs.example.com/private/*" },
      { pattern: "https://docs.example.com/" },
    ];
    const before = JSON.stringify(entries);
    const result = matchingAlternatives(entries, origin);
    assert.equal(3, result.length);
    assert.isTrue(result[0] === later && result[1] === first && result[2] === broad);
    assert.equal([], matchingAlternatives(entries, origin + "/private"));
    assert.equal(before, JSON.stringify(entries));
    entries.push({ pattern: origin + "/*", enabled: false });
    assert.equal([], matchingAlternatives(entries, origin));
  });

  should("重复整站规则按原匹配顺序列出，保留暂停规则和更宽规则的编辑路径", () => {
    const { matchingAlternatives, prepareSiteRuleDraft } = BrowserToolboxSiteRulesEditor;
    const origin = "https://docs.example.com";
    const entries = [
      { id: "wide", pattern: "https://*.example.com/*", enabled: false },
      { id: "first", pattern: origin + "/*", enabled: false },
      { id: "last", pattern: origin + "/*", enabled: false },
    ];
    const before = JSON.stringify(entries);
    assert.equal(["last", "first", "wide"], matchingAlternatives(entries, origin).map((r) => r.id));
    assert.equal("last", prepareSiteRuleDraft(entries, origin).rule.id);
    assert.equal(before, JSON.stringify(entries));
  });

  should("配置档的每个布尔字段都可以在继承、开和关之间切换并保留显式关闭", () => {
    rules = [{ id: "profile", pattern: "*", modules: { mouse: false } }];
    editor.render();
    const fields = [...document.querySelectorAll("#site-rules select[data-profile-boolean]")];
    assert.equal(8, fields.length);
    for (const field of fields) {
      const { profileSection: section, profileField: name } = field.dataset;
      assert.equal("", field.value);
      assert.equal(["", "true", "false"], [...field.options].map((option) => option.value));
      for (const value of ["true", "false", "", "false"]) {
        field.value = value;
        field.dispatchEvent(new field.ownerDocument.defaultView.Event("change", { bubbles: true }));
        const profile = rules[0].profile[section];
        if (value === "") assert.isFalse(Object.hasOwn(profile, name));
        else assert.equal(value === "true", profile[name]);
      }
    }
    assert.equal({ mouse: false }, rules[0].modules);
    assert.equal("custom", document.querySelector("#site-rules [data-profile-field=preset]").value);
    editor.render();
    const restored = [...document.querySelectorAll("#site-rules select[data-profile-boolean]")];
    assert.equal(8, restored.length);
    assert.isTrue(restored.every((field) => field.value === "false"));
  });

  should("逐字段解释继承、显式关闭和零值，规则文本不能生成元素", () => {
    const { renderFieldSources } = BrowserToolboxSiteRulesEditor;
    const url = "https://docs.example.com/";
    rules = [
      { pattern: "*", profile: { mouse: { enabled: true }, wheel: { cooldownMs: 0 } } },
      { pattern: url + "*", profile: { mouse: { enabled: false } } },
    ];
    const container = document.createElement("div");
    const render = () => {
      const explanation = BrowserToolboxSiteRuleMatcher.explain(rules, url);
      const effective = { mouse: { showTrail: true, ...explanation.effectiveProfile.mouse } };
      renderFieldSources(container, explanation, effective, (key) => key);
    };
    const source = (key) => container.querySelector(`[data-profile-source="${key}"]`).textContent;
    render();
    assert.isTrue(source("mouse.enabled").includes("settingsEProfileOff — siteRuleOrder 2"));
    assert.isTrue(source("mouse.enabled").includes(url + "*"));
    assert.isTrue(source("wheel.cooldownMs").includes("0 — siteRuleOrder 1"));
    assert.isTrue(source("mouse.showTrail").includes("settingsEProfileOn — settingsEProfileGlobal"));
    delete rules[1].profile.mouse.enabled;
    rules[0].matchType = "regex";
    rules[0].pattern = "^https://|<img>";
    render();
    assert.isTrue(source("mouse.enabled").includes("settingsEProfileOn — siteRuleOrder 1"));
    assert.isTrue(source("mouse.enabled").includes("<img>"));
    assert.equal(null, container.querySelector("img"));
    assert.equal(3, container.querySelectorAll("[data-profile-source]").length);
  });

  should("render and persist a built-in site profile preset", () => {
    rules = [{
      id: "profile-rule",
      pattern: "https://editor.example.com/*",
      matchType: "glob",
      modules: {},
    }];
    editor.render();
    const preset = document.querySelector(
      "#site-rules [data-profile-section='meta'][data-profile-field='preset']",
    );
    assert.isTrue(Boolean(preset));
    assert.equal(
      ["", "balanced", "editor", "reading", "custom"],
      [...preset.options].map((option) => option.value),
    );
    preset.value = "editor";
    preset.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal("editor", rules[0].profile.preset);
    assert.isFalse(rules[0].profile.mouse.enabled);
    assert.isFalse(rules[0].profile.superDrag.enabled);
    const enabled = document.querySelector(
      "#site-rules [data-profile-section='mouse'][data-profile-field='enabled']",
    );
    assert.equal("false", enabled.value);
    assert.equal(
      "editor",
      document.querySelector("#site-rules [data-profile-field='preset']").value,
    );

    enabled.value = "";
    enabled.dispatchEvent(new enabled.ownerDocument.defaultView.Event("input", { bubbles: true }));
    assert.isFalse(Object.hasOwn(rules[0].profile.mouse, "enabled"));
    assert.isFalse(rules[0].profile.superDrag.enabled);
    assert.equal("custom", rules[0].profile.preset);
    assert.isFalse(BrowserToolboxSettingsSchema.SITE_PROFILE_PRESETS.editor.profile.mouse.enabled);
    const triggerButton = document.querySelector(
      "#site-rules [data-profile-section='mouse'][data-profile-field='triggerButton']",
    );
    triggerButton.value = "1";
    triggerButton.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal(1, rules[0].profile.mouse.triggerButton);
  });
});
