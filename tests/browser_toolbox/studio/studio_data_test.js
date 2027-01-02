// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  columnSlice,
  compareDecimal,
  formatPath,
  getNode,
  isFormulaRisk,
  jsonBudget,
  jsonText,
  MISSING,
  nodeText,
  normalizeDecimal,
  parsePath,
  parseStrictJson,
  parseTable,
  queryPath,
  subtractDecimal,
  withinTolerance,
  writeCsv,
} from "../../../pages/tools/studio/shared/data/index.js";
import { LIMITS, MiB } from "../../../pages/tools/studio/shared/limits.js";

Deno.test("严格节点和路径保留原始数字、转义键、位置和危险键", () => {
  const text =
    ' \r\n{ "a.b": [\r {"__proto__":{"constructor":900719925474099312345}},false,null,0,[],{}, ""] }\n';
  const { root, lineStarts } = parseStrictJson(text);
  assert.deepEqual(lineStarts, [0, 3, 14, text.length]);
  const id = getNode(root, ["a.b", 0, "__proto__", "constructor"]);
  assert.equal(nodeText(id), "900719925474099312345");
  assert.equal(text.slice(id.start, id.end), id.raw);
  assert.equal(id.line, 3);
  assert.equal(id.column, id.start - 13);
  assert.equal(root.end, text.length - 1);
  assert.equal(queryPath(root, formatPath(id.path))[0], id);
  assert.equal(getNode(root, ["toString"]), MISSING);
  assert.deepEqual(queryPath(root, "$['a.b'][*]").map((n) => n.type), [
    "object",
    "boolean",
    "null",
    "number",
    "array",
    "object",
    "string",
  ]);
  assert.equal(
    jsonText(root),
    '{"a.b":[{"__proto__":{"constructor":900719925474099312345}},false,null,0,[],{},""]}',
  );
  const keys = ["", "1", "x.y", "[a]", "a'b", '"', "\\", "a\nb", "中文", 0, null];
  assert.deepEqual(parsePath(formatPath(keys)), keys);
  assert.deepEqual(parsePath("$['a\\'b']['\\u002e']"), ["a'b", "."]);
  assert.deepEqual(queryPath(root, '$["a.b"][99]'), []);
  assert.deepEqual(queryPath(root, '$["a.b"]["0"]'), []);
  for (const path of ["$..a", "$[?(@.id)]", "$[(x)]", "$[1:2]", "$.x()"]) {
    assert.throws(() => parsePath(path), { code: "UNSUPPORTED_PATH" });
  }
  assert.throws(() => parsePath("$.a["), { code: "INVALID_PATH", offset: 4 });
  assert.throws(() => parsePath('$["a\\q"]'), { code: "INVALID_PATH", offset: 4 });
});
Deno.test("重复键首个冲突按源码定位，非法输入不泄漏正文", () => {
  const text = '{"a":1,\r\n  "\\u0061":2}';
  assert.throws(() => parseStrictJson(text), {
    code: "DUPLICATE_KEY",
    key: "a",
    firstOffset: 1,
    offset: 11,
    line: 2,
    column: 3,
  });
  assert.throws(() => parseStrictJson('{"a":1,\r\n  }'), {
    code: "INVALID_JSON",
    offset: 11,
    line: 2,
    column: 3,
  });
  assert.throws(() => parseStrictJson("{x:1}"), { code: "INVALID_JSON" });
  assert.doesNotThrow(() => parseStrictJson('[{"a":1},{"a":2}]'));
});
Deno.test("金额容差、极端指数、负零、非数值和超长整数", () => {
  assert.equal(compareDecimal("120.00", "120"), 0);
  assert.equal(normalizeDecimal("-0.000"), "0");
  assert.equal(normalizeDecimal("1.02e-4"), "0.000102");
  assert.equal(subtractDecimal("900719925474099312345.10", "900719925474099312345.20"), "-0.1");
  assert.equal(withinTolerance("1.001", "1.002", "0.001"), true);
  assert.equal(withinTolerance("1.001", "1.002", "0.00099"), false);
  assert.throws(() => withinTolerance("1", "2", "-1"), { code: "INVALID_DECIMAL" });
  for (const text of ["", " ", "NaN", "Infinity", "0x3", "1.2.3", null]) {
    assert.throws(() => normalizeDecimal(text), { code: "INVALID_DECIMAL" });
  }
  for (const text of ["1e-1025", "1e9999999999999999999999999", "0".repeat(5000)]) {
    assert.throws(() => normalizeDecimal(text), { code: "DECIMAL_LIMIT" });
  }
  assert.equal(normalizeDecimal("1e1024").length, 1025);
});
Deno.test("引用换行、重复表头、物理行、BOM、空行与公式防护", () => {
  const table = parseTable('\uFEFFid,id,m\r\n001,"x\r\ny","a""b"\r2,b\n3,c,4');
  assert.deepEqual(table.rowNumbers, [2, 4, 5]);
  assert.equal(table.bom, true);
  const collision = parseTable("a,a,a [1]\n1,2,3").columns;
  assert.equal(new Set(collision.map((c) => c.label)).size, 3);
  assert.deepEqual(collision.map((c) => c.name), ["a", "a", "a [1]"]);
  assert.deepEqual(table.issues, [{ line: 4, expected: 3, actual: 2 }]);
  assert.deepEqual(table.rows[0], ["001", "x\r\ny", 'a"b']);
  assert.notEqual(table.columns[0].label, table.columns[1].label);
  assert.deepEqual(parseTable("a\tb\n1\t2", { delimiter: "\t", header: false }).rowNumbers, [1, 2]);
  assert.throws(() => parseTable('a,"x'), { code: "INVALID_CSV" });
  const rows = [["=a", "b"], ["+1", "\tfoo"], ["\u200b＠x", "a,b"], ['a"b', "x\ny"], [""]];
  const { text, riskCount } = writeCsv(rows, { bom: true });
  assert.equal(riskCount, 4);
  assert.equal(parseTable(text).headers[0], "'=a");
  assert.deepEqual(
    parseTable(writeCsv(rows, { protect: false }).text, { header: false }).rows,
    rows,
  );
  for (const prefix of ["-", "@", "＋", "＝", "－", "\r", "\n", "\u0000", "  =", "\ufeff="]) {
    assert.ok(isFormulaRisk(prefix + "x"));
  }
  assert.throws(() => writeCsv([Array(LIMITS.tableCells + 1)]), { code: "LIMIT_EXCEEDED" });
});
Deno.test("07a 列保留缺失、空字符串、null、零、布尔与超长数字", () => {
  const { root } = parseStrictJson('[120, null,0,"",false,900719925474099312345]');
  const nodes = [root.items[0], MISSING, ...root.items.slice(1)];
  const rowNumbers = [1, 2, 3, 4, 5, 6, 8];
  const slice = columnSlice(nodes, { rowNumbers, columnNumber: 2 });
  assert.deepEqual(slice, {
    kind: "column",
    data: ["120", "", "null", "0", "", "false", "900719925474099312345"],
    text: "120\n\nnull\n0\n\nfalse\n900719925474099312345",
    columnNumber: 2,
    rowNumbers,
    missing: [false, true, false, false, false, false, false],
    types: ["number", "missing", "null", "number", "string", "boolean", "number"],
  });
  assert.throws(() => columnSlice(nodes, { rowNumbers: [1, 1, 2, 3, 4, 5, 6] }), {
    code: "INVALID_COLUMN",
  });
});
Deno.test("工作台与旧解析器预算独立，深度和节点按实际入口限制", () => {
  const part = " ".repeat(512 * 1024);
  assert.equal(jsonBudget(part).manual, false);
  assert.equal(jsonBudget(part, "a").manual, true);
  assert.equal(jsonBudget(part.repeat(5), part.repeat(5)).confirm, false);
  assert.equal(jsonBudget(part.repeat(10), "a").confirm, true);
  assert.equal(jsonBudget(part.repeat(10), part.repeat(10)).bytes, 10 * MiB);
  assert.throws(() => jsonBudget(part.repeat(10), part.repeat(10), "字"), {
    code: "LIMIT_EXCEEDED",
  });
  const long = '"' + "1".repeat(2 * MiB) + '"';
  assert.throws(() => parseStrictJson(long, { studio: false }), { code: "LIMIT_EXCEEDED" });
  assert.equal(parseStrictJson(long).root.end, long.length);
  const nested = (n) => "[".repeat(n) + "0" + "]".repeat(n);
  assert.equal(parseStrictJson(nested(96)).metadata.maxDepth, 96);
  assert.throws(() => parseStrictJson(nested(97)), { code: "LIMIT_EXCEEDED" });
  const list = (n) => "[" + "0,".repeat(n - 2) + "0]";
  assert.equal(parseStrictJson(list(200000)).metadata.nodes, 200000);
  assert.throws(() => parseStrictJson(list(200001)), { code: "LIMIT_EXCEEDED" });
});

Deno.test("单项空列和含 CR、LF 的列保留原始值及类型", () => {
  const { root } = parseStrictJson(JSON.stringify(["", "甲\r乙", "丙\r\n丁", "戊\n己"]));
  const empty = columnSlice([root.items[0]]);
  const missing = columnSlice([MISSING]);
  assert.deepEqual(empty.data, [""]);
  assert.deepEqual(empty.missing, [false]);
  assert.deepEqual(missing.data, [""]);
  assert.deepEqual(missing.missing, [true]);
  assert.deepEqual(missing.types, ["missing"]);
  const all = columnSlice(root.items);
  assert.deepEqual(all.data, ["", "甲\r乙", "丙\r\n丁", "戊\n己"]);
  assert.equal(all.text, "\n甲\r乙\n丙\r\n丁\n戊\n己");
});
