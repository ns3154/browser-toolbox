// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../pages/tools/json_tool.js";
import {
  indexJsonTree,
  jsonFieldPath,
  jsonRawValue,
  jsonTreePage,
  searchJsonTree,
} from "../../../pages/tools/json_tree.js";

const tool = globalThis.BrowserToolboxJsonTool;
const index = (source, options) =>
  indexJsonTree(tool.run(source, options).root, options?.sortOrder);
const paths = (rows, query, scope) =>
  searchJsonTree(rows, query, scope).matches.map((item) => jsonFieldPath(item));

Deno.test("JSON 树按数组下标和对象键分别生成字段路径和 JSONPath", () => {
  const rows = index('{rows:[{"a.b":{"":{"0":1}}}],"$x":true,"__proto__":null}');
  assert.deepEqual(rows.map((item) => jsonFieldPath(item)), [
    "$",
    "rows",
    "rows[0]",
    'rows[0]["a.b"]',
    'rows[0]["a.b"][""]',
    'rows[0]["a.b"][""]["0"]',
    '["$x"]',
    "__proto__",
  ]);
  assert.equal(jsonFieldPath(rows[5], true), '$.rows[0]["a.b"][""]["0"]');
  assert.equal(jsonFieldPath(rows[6], true), '$["$x"]');
  assert.equal(jsonFieldPath(rows[7], true), "$.__proto__");
  assert.equal(jsonFieldPath(index("[[{x:1}]]").at(-1), true), "$[0][0].x");
  assert.equal(jsonFieldPath(index('"root"')[0], true), "$");
  for (
    const name of [
      "",
      " ",
      "a[b]",
      "'",
      'a"b',
      "a\\b",
      "line\n\t\u0000",
      "中文😀",
      "[]",
      "0",
      "a-b",
      "$",
      "*",
      "...",
      "x.y",
      "x?(@.id)",
      "0x",
      "1e+2",
    ]
  ) {
    const field = index(JSON.stringify({ [name]: 0 }))[1];
    assert.equal(jsonFieldPath(field, true), "$[" + JSON.stringify(name) + "]");
    assert.equal(JSON.parse(jsonFieldPath(field).slice(1, -1)), name);
  }
  const invalid = index('{"\\ud800":{"x":0}}').at(-1);
  assert.equal(jsonFieldPath(invalid, true), null);
  assert.equal(jsonFieldPath(invalid), '["\\ud800"].x');
});

Deno.test("JSON 树原始值保留数字词法、重复键和输入顺序，只有字符串去引号解转义", () => {
  const source =
    "// 注释\n{z:9007199254740993,a:-0,a:1.230e+40,\\\n s:'x\\n\"y\"',empty:'',x:[true,false,null,{},[],],}";
  const rows = index(source, { sortOrder: "ascending" });
  assert.equal(
    jsonRawValue(rows[0].value),
    '{"z":9007199254740993,"a":-0,"a":1.230e+40,"s":"x\\n\\"y\\"","empty":"","x":[true,false,null,{},[]]}',
  );
  assert.deepEqual(rows.slice(1).map((r) => jsonRawValue(r.value)), [
    "-0",
    "1.230e+40",
    "",
    'x\n"y"',
    "[true,false,null,{},[]]",
    "true",
    "false",
    "null",
    "{}",
    "[]",
    "9007199254740993",
  ]);
  assert.deepEqual(paths(rows, "9007199254740993"), ["z"]);
  assert.deepEqual(paths(rows, "e+40", "values"), ["a"]);
  assert.deepEqual(paths(rows, "NULL"), ["x[2]"]);
  assert.deepEqual(paths(rows, "{}", "values"), ["x[3]"]);
  assert.deepEqual(paths(rows, "[]", "values"), ["x[4]"]);
  assert.deepEqual(paths(rows, '""', "values"), ["empty"]);
  assert.throws(() => tool.run(source, { operation: "validate" }));
});

Deno.test("JSON 树按显示顺序查找且不丢重复键，键和值同一行只定位一次", () => {
  const source = '{"z":{"Hit":"hit hit"},"a":{"hit":1},"a":{"other":"HIT"},"hit":false}';
  const original = index(source);
  const ascending = index(source, { sortOrder: "ascending" });
  const descending = index(source, { sortOrder: "descending" });
  assert.deepEqual(paths(original, "hit"), ["z.Hit", "a.hit", "a.other", "hit"]);
  assert.deepEqual(paths(ascending, "hit"), ["a.hit", "a.other", "hit", "z.Hit"]);
  assert.deepEqual(paths(descending, "hit"), ["z.Hit", "hit", "a.hit", "a.other"]);
  assert.deepEqual(paths(original, "HIT", "keys"), ["z.Hit", "a.hit", "hit"]);
  assert.deepEqual(paths(original, "HIT", "values"), ["z.Hit", "a.other"]);
  assert.deepEqual(paths(original, ""), []);
  assert.deepEqual(paths(original, "0", "keys"), []);
  assert.deepEqual(ascending.filter((r) => r.id).map((r) => r.id), [
    "root",
    "root.1",
    "root.2",
    "root.0",
  ]);
  const hit = searchJsonTree(original, "hit");
  assert.deepEqual([...hit.open].map((row) => row.id).sort(), [
    "root",
    "root.0",
    "root.1",
    "root.2",
  ]);
  const target = hit.matches[0];
  assert.deepEqual(hit.ranges(target.value), [[1, 4], [5, 8]]);
  assert.deepEqual(hit.ranges(target.entry.key, target.entry.keyValue), [[1, 4]]);
});

Deno.test("JSON 树按字面查找特殊字符、空键和 Unicode，命中范围准确覆盖原始转义", () => {
  const source = '{"":{"a\\u002eb":"\\uD83D\\uDE00\\n\\\\x\\"y\\u4e2d😀"},"$.*+?^{}()|[]\\\\":" "}';
  const rows = index(source);
  assert.deepEqual(paths(rows, '""', "keys"), ['[""]']);
  assert.deepEqual(paths(rows, "$.*+?^{}()|[]\\", "keys"), ['["$.*+?^{}()|[]\\\\"]']);
  assert.deepEqual(paths(rows, " ", "values"), ['["$.*+?^{}()|[]\\\\"]']);
  assert.equal(paths(rows, "$").length, 1);
  assert.equal(paths(rows, ".").length, 2);
  assert.equal(paths(rows, "[").length, 1);
  assert.equal(paths(rows, "u002e").length, 0);
  const target = rows[2];
  const check = (query, expected, key = false) => {
    const hit = searchJsonTree(rows, query);
    assert.ok(hit.matches.includes(target));
    const token = key ? target.entry.key : target.value;
    const ranges = hit.ranges(token, key ? target.entry.keyValue : undefined);
    assert.deepEqual(ranges.map(([start, end]) => token.raw.slice(start, end)), expected);
  };
  check("a.b", ["a\\u002eb"], true);
  check("😀", ["\\uD83D\\uDE00", "😀"]);
  check('x"y中', ['x\\"y\\u4e2d']);
  check("中😀", ["\\u4e2d😀"]);
  check("\\n", ["\\n"]);
  check("\n\\x", ["\\n\\\\x"]);
});

Deno.test("JSON 树以当前展开结果为准，搜索与原始输入和严格校验互不影响", () => {
  const source = JSON.stringify({ x: '{"v":1,"v":2}' });
  const closed = index(source);
  const expanded = index(source, { expandEscaped: true });
  assert.deepEqual(paths(closed, "v", "keys"), []);
  assert.deepEqual(paths(closed, "v", "values"), ["x"]);
  assert.deepEqual(paths(expanded, "v", "keys"), ["x.v", "x.v"]);
  assert.deepEqual(paths(expanded, "v", "values"), []);
  assert.equal(jsonRawValue(expanded[1].value), '{"v":1,"v":2}');
  assert.equal(jsonRawValue(closed[0].value), source);
  assert.deepEqual(paths(index('"A"'), "a"), ["$"]);
  assert.deepEqual(paths(index("false"), "false", "keys"), []);
  assert.deepEqual(paths(index("false"), "false", "values"), ["$"]);
});

Deno.test("JSON 树搜索越过预览上限，显示窗口保留命中节点与上级，超长重复文本限制着色数", () => {
  const source = JSON.stringify({
    head: [1, 2],
    items: [...Array(5500).fill("ok"), { deep: [{ needle: "x".repeat(100000) }] }],
  });
  const rows = index(source);
  const start = jsonTreePage(rows, () => false);
  assert.equal(start.limited, true);
  assert.equal(start.page.length, 3001);
  assert.ok(!start.page.includes(rows.at(-1)));
  const hit = searchJsonTree(rows, "needle");
  assert.equal(hit.matches.length, 1);
  const target = hit.matches[0];
  const tail = jsonTreePage(rows, () => false, target, 501);
  assert.ok(tail.page.length <= 501 && tail.limited);
  for (let item = target; item; item = item.parent) assert.ok(tail.page.includes(item));
  assert.equal(jsonFieldPath(target, true), "$.items[5500].deep[0].needle");
  assert.deepEqual(jsonTreePage(rows, () => true).page, [rows[0]]);
  const many = searchJsonTree(rows, "ok");
  assert.equal(many.matches.length, 5500);
  for (const position of [0, 499, 500, 501, 1499, 2999, 3000, 5499]) {
    const row = many.matches[position];
    const page = jsonTreePage(rows, () => false, row, 501).page;
    assert.ok(page.includes(row));
    assert.ok(page.length <= 501);
  }
  const repeated = searchJsonTree(rows, "x", "values");
  assert.equal(repeated.matches.length, 1);
  assert.equal(repeated.ranges(target.value).length, 1);
});
