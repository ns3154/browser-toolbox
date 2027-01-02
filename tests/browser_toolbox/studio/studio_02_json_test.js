// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
const api = globalThis.BrowserToolboxDocumentFormatters;
const strict = api.parseStudioJsonDocument;
const MiB = 1024 ** 2;
const override = {
  maxBytes: Infinity,
  maxDepth: Infinity,
  maxNodes: Infinity,
  timeBudgetMs: Infinity,
  allowComments: true,
  allowTrailingCommas: true,
  studioFragment: true,
};
Deno.test("02 旧 JSON 入口固定 2 MiB，新工作台固定 10 MiB，按 UTF-8 字节计算", () => {
  const sample = (n) => '"😀' + "a".repeat(n - 6) + '"';
  assert.equal(api.parseJsonDocument(sample(2 * MiB)).metadata.bytes, 2 * MiB);
  for (
    const parse of [api.parseJsonDocument, api.adapterFor("json").parse, api.formatJsonDocument]
  ) {
    assert.throws(() => parse(sample(2 * MiB + 1), override), api.FormatterBudgetError);
  }
  const result = strict(sample(10 * MiB));
  assert.equal(result.metadata.bytes, 10 * MiB);
  assert.equal(result.metadata.stringCharacters, 10 * MiB - 5);
  assert.throws(() => strict(sample(10 * MiB + 1), override), api.FormatterBudgetError);
});
Deno.test("02 工作台严格解析禁止选项放宽语法、深度、节点和时间", () => {
  assert.throws(() => strict("/*x*/[1,]", override));
  const nest = (n) => "[".repeat(n) + "0" + "]".repeat(n);
  assert.equal(strict(nest(96)).metadata.maxDepth, 96);
  assert.throws(() => strict(nest(97), override), (e) => e.exceededBudget === true);
  assert.throws(
    () => strict("[" + "0,".repeat(199999) + "0]", override),
    (e) => e.exceededBudget === true,
  );
  assert.equal(api.DEFAULT_TIME_BUDGET_MS, 1200);
  const original = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let clock = 0;
  try {
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      value: { now: () => clock += 1201 },
    });
    assert.throws(() => strict("{}", override), (e) => e.exceededBudget === true);
  } finally {
    Object.defineProperty(globalThis, "performance", original);
  }
});
