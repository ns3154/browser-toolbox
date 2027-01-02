// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { calculate, extract } from "../../../pages/tools/studio/json_extract/extract.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
const text =
  '{"orders":[{"id":1042,"amount":120,"status":"PAID"},{"id":1048,"status":"PENDING"},{"id":1042,"amount":null,"status":"REFUND"},{"id":1051,"amount":0,"status":"PAID"}]}';
const paths = ["id", "amount", "status"].map((k) => "$.orders[*]." + k);
const run = (options = {}) => extract({ text, paths, ...options });
Deno.test("07 原序、重复标记、四行 CSV、整行与按键冲突预览", () => {
  const single = run({ paths: [paths[0]] });
  assert.equal(single.copy, "1042\n1048\n1042\n1051");
  assert.equal(single.duplicateCount, 1);
  const r = run({ mode: "key" });
  assert.deepEqual(r.hits, [4, 3, 4]);
  assert.equal(r.absent, 1);
  assert.deepEqual(r.conflicts, [[1, 3]]);
  assert.equal(r.pending, true);
  assert.equal(r.after, 3);
  assert.equal(
    r.csv.text,
    "id,amount,status\r\n1042,120,PAID\r\n1048,,PENDING\r\n1042,null,REFUND\r\n1051,0,PAID",
  );
  assert.equal(run({ mode: "row" }).csv.text, r.csv.text);
  assert.deepEqual(run({ mode: "key", choices: [3] }).slice.rowNumbers, [2, 3, 4]);
  assert.deepEqual(run({ mode: "key", choices: [1] }).slice.rowNumbers, [1, 2, 4]);
  assert.throws(() => run({ mode: "key", choices: [2] }), { code: "STALE_RESULT" });
});
Deno.test("07 占位和跳行不改变来源，当前列保留类型和换行", () => {
  const r = run({
    selected: 1,
    missing: "custom",
    placeholder: "NA",
    blankNull: true,
    format: "join",
    separator: "/",
  });
  assert.equal(r.copy, "120/NA//0");
  assert.deepEqual(r.slice, {
    kind: "column",
    columnNumber: 2,
    rowNumbers: [1, 2, 3, 4],
    types: ["number", "missing", "null", "number"],
    missing: [false, true, false, false],
    data: ["120", "NA", "null", "0"],
    text: "120\nNA\nnull\n0",
  });
  assert.deepEqual(run({ missing: "skip" }).slice.rowNumbers, [1, 3, 4]);
  for (
    const [source, type, value] of [["[{}]", "missing", ""], ['[{"v":""}]', "string", ""], [
      '[{"v":"x\\r\\ny"}]',
      "string",
      "x\r\ny",
    ]]
  ) {
    const { slice } = run({ text: source, paths: ["$[*].v"] });
    assert.deepEqual(slice.data, [value]);
    assert.equal(slice.text, value);
    assert.deepEqual(slice.types, [type]);
  }
});
Deno.test("07 嵌套显式展开保留父索引，独立数组拒绝，键名安全", () => {
  const data = {
    text: '{"a":[{"b":[{"x.y":1}]},{"b":[{"x.y":2}]}]}',
    paths: ['$.a[*].b[*]["x.y"]'],
  };
  assert.throws(() => run(data), { code: "EXPAND" });
  assert.deepEqual(run({ ...data, record: "$.a[*].b[*]" }).rows.map((r) => r.parent), [[0, 0], [
    1,
    0,
  ]]);
  assert.throws(() => run({ paths: [paths[0], "$.other[*].v"] }), { code: "UNALIGNED" });
  const r = run({
    text: '[{"__proto__":"ok","constructor":false}]',
    paths: ["$[*].__proto__", "$[*].constructor"],
    format: "json",
  });
  assert.equal(r.copy, '[{"__proto__":"ok","constructor":false}]');
  assert.equal(run({ paths: ["$.orders[2].status"] }).copy, "REFUND");
});
Deno.test("07 数字精确、类型隔离与 JSON 原值保留", () => {
  const data = {
    paths: ["$[*].id"],
    text:
      '[{"id":120.00},{"id":120},{"id":"120"},{"id":90071992547409931234},{},{"id":null},{"id":false},{"id":""},{"id":[]}]',
    mode: "row",
  };
  const r = run(data);
  assert.equal(r.rows.length, 8);
  assert.deepEqual(r.slice.data, [
    "120.00",
    "120",
    "90071992547409931234",
    "",
    "null",
    "false",
    "",
    "[]",
  ]);
  assert.equal(run({ ...data, format: "json" }).copy, data.text.replace('{"id":120},', ""));
});
Deno.test("07 路径首错、过滤脚本、零命中和重复键", () => {
  const bad = calculate({ text, paths: ["$.orders[*.id"] }).error;
  assert.equal(bad.column, 11);
  assert.equal(bad.code, "INVALID_PATH");
  assert.equal(calculate({ text, paths: ["$.orders[?(@.id)]"] }).error.code, "UNSUPPORTED_PATH");
  const zero = run({ paths: ["$.orders[*].coupon"] });
  assert.equal(zero.aligned, 4);
  assert.deepEqual(zero.hits, [0]);
  assert.throws(() => run({ text: '{\n"x":0,"x":1}' }), {
    code: "DUPLICATE_KEY",
    line: 2,
    column: 7,
  });
  assert.throws(() => run({ text: "{x:2}" }), { code: "INVALID_JSON" });
});
Deno.test("07 CSV 表头、控制字符、引号、原值与预算", () => {
  const data = {
    paths: ['$[*]["=x"]'],
    text: JSON.stringify([{ "=x": "\t=2" }, { "=x": 'a,"b"\n' }]),
  };
  const r = run(data);
  assert.equal(r.csv.riskCount, 2);
  assert.equal(r.csv.text, '\'=x\r\n\'\t=2\r\n"a,""b""\n"');
  assert.equal(run({ ...data, protect: false }).csv.text.startsWith("=x\r\n\t=2"), true);
  assert.equal(r.slice.data[0], "\t=2");
  assert.throws(() => run({ text: " ".repeat(LIMITS.textBytes + 1) }), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => run({ format: "join", separator: " ".repeat(4 * 1024 * 1024) }), {
    code: "LIMIT_EXCEEDED",
  });
});
Deno.test("07 到 03 真实收件模型保留单条空值、缺失、换行和去重后源行", async () => {
  const { receive } = await import("../../../pages/tools/studio/text_batch/model.js");
  const incoming = (r) =>
    receive(
      { ...r.slice, kind: "column", slot: "A", sourceTool: "json.extract", count: r.rows.length },
      { text: "" },
      "replace",
      {},
    ).cells;
  for (const [value, type] of [["", "string"], ["a\r\nb", "string"], [undefined, "missing"]]) {
    const result = run({ text: JSON.stringify([{ value }]), paths: ["$[*].value"] });
    assert.deepEqual(incoming(result), [{
      value: value ?? "",
      type,
      missing: type === "missing",
      row: 1,
      column: 1,
    }]);
  }
  assert.deepEqual(
    incoming(run({ mode: "key", keyColumn: 0, choices: [3], selected: 1 })).map(
      (c) => [c.value, c.row, c.column, c.type],
    ),
    [["", 2, 2, "missing"], ["null", 3, 2, "null"], ["0", 4, 2, "number"]],
  );
});
