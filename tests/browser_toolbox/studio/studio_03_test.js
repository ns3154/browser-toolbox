// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { calculate, defaults, occupied, receive } from "../../../pages/tools/studio/text_batch/model.js";
import {
  columnSlice,
  MISSING,
  parseStrictJson,
} from "../../../pages/tools/studio/shared/data/index.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
const calc = (a, b = "", o = {}) =>
  calculate({
    A: typeof a === "string" ? { text: a } : a,
    B: { text: b },
    o: { ...defaults, ...o },
  });
const column = (nodes, params) =>
  receive(
    { ...columnSlice(nodes, params), slot: "A", sourceTool: "json.extract" },
    { text: "" },
    "replace",
    defaults,
  );
Deno.test("03 双名单顺序、数量、原位置、频次和首次显示", () => {
  const a = "1042,1048,1042,1051", b = "1048,1053";
  for (
    const [op, expected] of Object.entries({
      ListA: "1042, 1048, 1051",
      Intersection: "1048",
      Union: "1042, 1048, 1051, 1053",
      OnlyA: "1042, 1051",
      OnlyB: "1053",
      Difference: "1042, 1051, 1053",
      ListB: "1048, 1053",
    })
  ) {
    const r = calc(a, b, { op });
    assert.equal(r.joined, expected);
    assert.equal(r.counts[op], r.rows.length);
    assert.equal(r.info.A.removed, 1);
    assert.deepEqual(r.duplicates, [{ index: 3, first: 1, slot: "A", start: 10, value: "1042" }]);
  }
  const v = calc("A\r\na\rB", "b,c,A", { ignore: true, op: "Union" });
  assert.deepEqual(v.rows.map((r) => [r.value, r.slot, r.start, r.count]), [["A", "A", 0, 2], [
    "B",
    "A",
    5,
    1,
  ], ["c", "B", 2, 1]]);
  assert.equal(calc(a, b, { unique: false }).rows.length, 4);
  assert.equal(calc(a, b, { op: "Union", unique: false }).rows.length, 4);
});
Deno.test("03a 拆分、去空、去重、筛选及精确 SQL", () => {
  const opts = { split: "Custom", delimiter: "|", sql: "String", scope: "ListA" };
  const a = "001042||O'Neil|001042";
  const r = calc(a, "", opts);
  assert.deepEqual(
    r.steps.filter((s) => ["Split", "Drop", "Unique"].includes(s.label)).map((s) => s.after),
    [4, 3, 2],
  );
  assert.equal(r.sql.text, "IN ('001042', 'O''Neil')");
  assert.equal(calc(a, "", { ...opts, filter: "Neil" }).sql.text, "IN ('O''Neil')");
  assert.equal(calc(a, "", { ...opts, sql: "Number" }).sql.issue, "InvalidNumber");
  assert.equal(
    calc("001,9223372036854775808123456,-0.0000000000000000000005").sql.text,
    "IN (001, 9223372036854775808123456, -0.0000000000000000000005)",
  );
  assert.equal(calc("001").sql.leading, true);
  for (const v of ["0x23", "NaN", "1e3", "1);drop", "１２", "Infinity", "--1"]) {
    assert.equal(calc(v).sql.text, "");
  }
  assert.equal(calc(" ,").sql.text, "");
  assert.equal(calc("a\\b", "", opts).sql.issue, "Ambiguous");
  assert.equal(
    calc("a\\b\n'c\t\0", "", { ...opts, escape: "MySQL" }).sql.text,
    "IN ('a\\\\b\\n''c\\t\\0')",
  );
  assert.equal(calc("a\\b", "", { ...opts, escape: "Literal" }).sql.text, "IN ('a\\b')");
  assert.equal(calc("a\x01", "", { ...opts, escape: "MySQL" }).sql.issue, "Control");
});
Deno.test("03 范围独立，替换按字面，排序与装饰不污染原子值", () => {
  for (
    const [scope, expected] of [["ListA", "A, b"], ["ListB", "a, B"], ["Both", "A, B"], [
      "Result",
      "A, B",
    ]]
  ) {
    assert.equal(calc("a", "b", { scope, casing: "Upper", op: "Union" }).joined, expected);
  }
  assert.equal(calc("x,b", "x,c", { op: "Difference", filter: "b", scope: "Result" }).joined, "b");
  const r = calc(" z\tX\tz ", "", {
    split: "Tab",
    find: "X",
    replacement: "$&",
    sort: "Asc",
    quote: "Double",
    suffix: "]",
    prefix: "[",
    join: "Custom",
    separator: "::",
    sql: "String",
  });
  assert.equal(r.joined, '["$&"]::["z"]');
  assert.equal(r.list, "$&\nz");
  assert.equal(r.sql.text, "IN ('$&', 'z')");
  assert.equal(
    calc("1.*3.*2", "", { split: "Custom", delimiter: ".*", sort: "Desc" }).joined,
    "3, 2, 1",
  );
});
Deno.test("03 使用 D 的原列记录，缺失、空、null、0、内嵌 CR/LF 与超长整数不混同", () => {
  const nodes = parseStrictJson('["",null,0,"a\\r\\nb,c",12345678901234567890,"null"]').root.items;
  const src = column([MISSING, ...nodes], {
    rowNumbers: [2, 4, 6, 8, 10, 12, 14],
    columnNumber: 3,
  });
  const r = calc(src, "", { drop: false });
  assert.deepEqual(r.rows.map((x) => [x.value, x.type, x.row, x.column]), [
    ["", "missing", 2, 3],
    ["", "string", 4, 3],
    ["null", "null", 6, 3],
    ["0", "number", 8, 3],
    ["a\r\nb,c", "string", 10, 3],
    ["12345678901234567890", "number", 12, 3],
    ["null", "string", 14, 3],
  ]);
  assert.equal(r.sql.issue, "NonValue");
  for (const value of [MISSING, nodes[0]]) {
    const s = column([value]);
    assert.equal(occupied(s), true);
    assert.equal(calc(s).info.A.before, 1);
    assert.equal(calc(s, "", { drop: false }).rows[0].type, value.type);
  }
  const good = { ...columnSlice(nodes), slot: "A", sourceTool: "json.extract" };
  for (
    const patch of [
      { data: [] },
      { types: [] },
      { missing: [true] },
      { rowNumbers: [2, 1, 3, 4, 5, 6] },
      { columnNumber: 0 },
      { text: "x" },
      { sourceTool: "curl.convert" },
      { count: 42 },
      { request: {} },
    ]
  ) {
    assert.throws(() => receive({ ...good, ...patch }, src, "replace", defaults));
  }
});
Deno.test("03 限额和空自定义分隔符不截取", () => {
  assert.throws(() => calc("abc", "", { split: "Custom", delimiter: "" }), { code: "Delimiter" });
  assert.equal(calc(",".repeat(LIMITS.listItems - 1)).info.A.before, LIMITS.listItems);
  for (
    const fn of [
      () => calc(",".repeat(LIMITS.listItems)),
      () => calc(",".repeat(LIMITS.listItems - 1), "b"),
      () => calc("a".repeat(LIMITS.textBytes), "b"),
      () => calc("a".repeat(10000), "", { find: "a", replacement: "b".repeat(1100) }),
      () => calc("a,b", "", { prefix: "!".repeat(LIMITS.textBytes / 2) }),
    ]
  ) assert.throws(fn, { code: "LIMIT_EXCEEDED" });
});

Deno.test("03 实际模块 Worker 在上限完成计算，超一项明确失败", async () => {
  const worker = new Worker(
    new URL("../../../pages/tools/studio/text_batch/worker.js", import.meta.url).href,
    { type: "module" },
  );
  const run = (text) =>
    new Promise((resolve, reject) => {
      worker.onmessage = (e) => resolve(e.data);
      worker.onerror = (e) => reject(new Error(e.message));
      worker.postMessage({ A: { text }, B: { text: "" }, o: defaults });
    });
  try {
    const values = Array.from({ length: LIMITS.listItems }, (_, i) => String(i % 1000)).join(",");
    const result = await run(values);
    assert.equal(result.size, 1000);
    assert.equal(result.info.A.before, LIMITS.listItems);
    assert.equal(result.info.A.removed, 99000);
    assert.equal((await run(values + ",1")).error, "LIMIT_EXCEEDED");
  } finally {
    worker.terminate();
  }
});

Deno.test("03 文本路由保留选区与 OCR 结果，拒绝越权栏位与无数据列", () => {
  const slice = { sourceTool: "image.ocr", kind: "text", text: "🍒\r\n20", slot: "B", count: 4 };
  const src = receive(slice, { text: "10" }, "append", defaults);
  assert.equal(src.text, "10\n🍒\r\n20");
  for (
    const patch of [{ slot: "input" }, { kind: "column" }, { sourceTool: "json.extract" }, {
      count: 5,
    }, { sourceTool: "regex.test", kind: "column" }]
  ) {
    assert.throws(() => receive({ ...slice, ...patch }, { text: "" }, "replace", defaults));
  }
});
