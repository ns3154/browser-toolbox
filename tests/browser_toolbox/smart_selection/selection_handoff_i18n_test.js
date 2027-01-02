// SPDX-License-Identifier: GPL-3.0-or-later
// 覆盖划词交接提示的五语目录与内容脚本所需的本地文案。
import assert from "node:assert/strict";
import "../../../lib/i18n.js";

const fullCatalog = globalThis.BrowserToolboxI18n;
await import("../../../lib/browser_toolbox/shared/content_i18n.js");
const contentCatalog = globalThis.BrowserToolboxI18n;
globalThis.BrowserToolboxI18n = fullCatalog;

const keys = [
  "smartSelectionLocalSearch",
  "smartSelectionLocalScope",
  "smartSelectionLocalConfirmHint",
  "smartSelectionLocalTrimHint",
  "smartSelectionLocalBlocked",
  "smartSelectionLocalPending",
  "smartSelectionLocalOutcomeUnknown",
  "smartSelectionLocalExpandOriginal",
  "tabFullTextHandoffConflict",
  "tabFullTextHandoffKeep",
  "tabFullTextHandoffAccept",
  "tabFullTextHandoffSearching",
  "tabFullTextHandoffReplaceWarning",
  "tabFullTextHandoffReceiving",
  "tabFullTextHandoffRules",
  "tabFullTextHandoffUnconfirmed",
];

Deno.test("划词交接文案在五语运行目录中完整且无未替换占位符", async () => {
  for (const locale of ["en", "es", "ja", "zh_CN", "zh_TW"]) {
    const source = JSON.parse(
      await Deno.readTextFile(
        new URL(`../../../_locales/${locale}/messages.json`, import.meta.url),
      ),
    );
    fullCatalog.setLocale(locale);
    contentCatalog.setLocale(locale);
    for (const key of keys) {
      assert.ok(source[key], `${locale} 缺少 ${key}`);
      assert.ok(source[key].message.trim(), `${locale} 的 ${key} 为空`);
      assert.doesNotMatch(source[key].message, /\$[A-Za-z0-9_]+\$|\{\w+\}/);
      assert.equal(fullCatalog.hasMessage(key), true, `${locale} 缺少运行文案 ${key}`);
      assert.equal(fullCatalog.message(key), source[key].message, `${locale} 的 ${key} 不一致`);
    }
    assert.equal(contentCatalog.hasMessage("smartSelectionLocalOutcomeUnknown"), true);
    assert.equal(
      contentCatalog.message("smartSelectionLocalOutcomeUnknown"),
      source.smartSelectionLocalOutcomeUnknown.message,
      `${locale} 的网页提示不一致`,
    );
  }
});

Deno.test("冲突动作说明替换正在进行的搜索，缺失文案不冒充有效消息", () => {
  fullCatalog.setLocale("zh_CN");
  assert.equal(fullCatalog.message("tabFullTextHandoffKeep"), "保留当前结果");
  assert.equal(fullCatalog.message("tabFullTextHandoffAccept"), "开始新搜索");
  assert.equal(
    fullCatalog.message("tabFullTextHandoffSearching"),
    "当前搜索正在进行，开始新搜索会替换当前搜索。",
  );
  assert.equal(
    fullCatalog.message("tabFullTextHandoffReplaceWarning"),
    "继续会清除当前结果和勾选。",
  );
  const missing = "browserToolboxMissingHandoffMessageForTest";
  assert.equal(fullCatalog.hasMessage(missing), false);
  assert.equal(contentCatalog.hasMessage(missing), false);
  assert.equal(contentCatalog.message(missing), missing);
});
