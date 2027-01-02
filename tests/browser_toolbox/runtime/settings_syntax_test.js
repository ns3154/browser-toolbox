// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../unit_tests/test_chrome_stubs.js";
import "../../../lib/utils.js";
import "../../../lib/i18n.js";
import * as engines from "../../../background_scripts/user_search_engines.js";
import "../../../pages/settings/settings_syntax.js";
import { applyOptionsLanguage, showValidationErrors } from "../../../pages/settings/options_form.js";

const { validate, originalIfUnchanged } = globalThis.BrowserToolboxSettingsSyntax;
const valid = { keyMappings: true, searchEngines: true };
const engine = "e: https://example.test/?q=%s Example";

Deno.test("设置语法沿用 Vimium 注释、续行、原生命令和工具箱命令，校验不切换引擎", () => {
  const original = engines.keywordToEngine;
  const mappings = [
    "# comment",
    "unmapAll",
    "mapKey a b",
    "map <c-j> scrollDown",
    "map x BrowserToolbox.openCommandCenter",
    "map z setZoom level=2",
    "unmap z",
  ].join("\n");
  assert.deepEqual(validate(mappings, '" comment\n' + engine), valid);
  assert.deepEqual(validate("map j scroll" + "\\" + "\nDown", ""), valid);
  assert.deepEqual(validate("", "  "), valid);
  assert.strictEqual(engines.keywordToEngine, original);
});

Deno.test("仅因多行控件换行归一的旧语法保持原串，编辑后仍按新输入校验", () => {
  const { window } = new JSDOM("<textarea></textarea>");
  try {
    const field = window.document.querySelector("textarea");
    for (const old of ["map a oldCommand\r\n# old\r", "missing-colon\r\n\r\n"]) {
      field.value = old;
      assert.notEqual(field.value, old);
      assert.equal(originalIfUnchanged(field.value, old), old);
      field.value += "invalid";
      const changed = originalIfUnchanged(field.value, old);
      assert.equal(changed, field.value);
      assert.deepEqual(validate(changed, changed), { keyMappings: false, searchEngines: false });
    }
  } finally {
    window.close();
  }
});

Deno.test("主设置页分别返回字段有效性，不回传包含用户输入的错误内容", () => {
  for (const mapping of ["map x unknownCommand", "map <q-x> scrollDown", "mapkey ab c"]) {
    assert.deepEqual(validate(mapping, engine), { ...valid, keyMappings: false });
  }
  for (const text of ["e https://example.test/", "e: invalid-url", "e:"]) {
    assert.deepEqual(validate("map j scrollDown", text), { ...valid, searchEngines: false });
  }
  assert.deepEqual(validate("invalid", "invalid"), { keyMappings: false, searchEngines: false });
  assert.deepEqual(validate(null, engine), { ...valid, keyMappings: false });
});

Deno.test("旧页英文主体与局部翻译共存，保存才聚焦错误，修正后解除错误关联", async () => {
  const html = await Deno.readTextFile(new URL("../../../pages/options.html", import.meta.url));
  const { window } = new JSDOM(html);
  const previous = globalThis.document;
  globalThis.document = window.document;
  try {
    for (const locale of ["en", "es", "ja", "zh_CN", "zh_TW"]) {
      BrowserToolboxI18n.setLocale(locale);
      BrowserToolboxI18n.apply(document);
      applyOptionsLanguage();
      const tag = locale.replace("_", "-");
      assert.equal(document.documentElement.lang, "en");
      assert.equal(document.querySelector('a[href="mouse_options.html"][data-i18n]').lang, tag);
      for (const key of ["Scope", "Exclusions", "NewTab", "Backup"]) {
        const hint = document.querySelector(`[data-i18n="settingsELegacy${key}"]`);
        assert.equal(hint.lang, tag);
        assert.ok(hint.textContent && hint.textContent !== hint.dataset.i18n);
      }
    }
    document.querySelector("[name=linkHintCharacters]").value = "abc";
    document.querySelector("[name=linkHintNumbers]").value = "123";
    const mappings = document.querySelector("[name=keyMappings]");
    const engines = document.querySelector("[name=searchEngines]");
    mappings.value = "bad-command";
    engines.value = "bad-engine";
    engines.focus();
    assert.equal(showValidationErrors(), true);
    assert.equal(document.activeElement, engines);
    assert.equal(showValidationErrors({ reveal: true }), true);
    assert.equal(document.activeElement, mappings);
    for (const input of [mappings, engines]) {
      assert.equal(input.labels.length, 1);
      assert.equal(input.getAttribute("aria-invalid"), "true");
      const error = document.getElementById(input.getAttribute("aria-describedby"));
      assert.ok(error.textContent.includes(input.value));
    }
    mappings.value = "map j scrollDown";
    engines.value = engine;
    assert.equal(showValidationErrors(), false);
    assert.equal(document.querySelector(".validation-message, [aria-invalid]"), null);
    assert.equal(mappings.hasAttribute("aria-describedby"), false);
    assert.equal(engines.hasAttribute("aria-describedby"), false);
  } finally {
    BrowserToolboxI18n.setLocale("auto");
    window.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});
