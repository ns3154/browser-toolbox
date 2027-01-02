// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { compare, confirmedCsv, report } from "../../../pages/tools/studio/json_diff/compare.js";
const A =
  '\u007b\n  "orders": [\n    { "id": 1042, "amount": 120 },\n    { "id": 1048, "amount": 80 }\n  ]\n}';
const B =
  '{\n  "orders": [\n    { "amount": 90, "id": 1048 },\n    { "amount": 120, "id": 1042 }\n  ]\n}';
Deno.test("06 按位置和按字段给出不同统计及双侧原文位置", () => {
  const positional = compare({ A, B });
  assert.equal(positional.counts.value, 4);
  const result = compare({ A, B, field: "id" });
  const [item] = result.changes;
  assert.equal(result.changes.length, 1);
  assert.equal(item.path, "orders[id=1048].amount");
  assert.deepEqual([item.A.path, item.B.path], ["$.orders[1].amount", "$.orders[0].amount"]);
  assert.deepEqual([item.A.line, item.B.line], [4, 3]);
  assert.equal(A.slice(item.A.start, item.A.end), "80");
  assert.equal(B.slice(item.B.start, item.B.end), "90");
  assert.deepEqual(result.unchanged, ["orders[id=1042]"]);
  assert.deepEqual(JSON.parse(report(result)).moved, ["$.orders"]);
});
Deno.test("06 缺失、空值、空串、原型键和整棵子树", () => {
  const result = compare({
    A: '{"note":null,"legacy":null,"__proto__":false}',
    B: '{"note":"","memo":null,"x":{"a":[1,2]},"__proto__":0}',
  });
  assert.deepEqual(result.counts, { added: 2, removed: 1, type: 2, value: 0 });
  assert.equal(result.changes.find((v) => v.path === "x").B.raw, '{"a":[1,2]}');
});
Deno.test("06 重复组排除对侧唯一参照，缺失与非标量保留", () => {
  const result = compare({
    A,
    B: B.replace("1042 }", '1042 },{"id":1042},{},{"id":[]}'),
    field: "id",
  });
  assert.equal(result.changes.length, 1);
  assert.equal(result.groups.length, 3);
  assert.equal(result.pending, 4);
  const duplicate = result.groups.find((g) => g.kind === "duplicate");
  assert.equal(duplicate.B.length, 2);
  assert.equal(duplicate.reference.source.path, "$.orders[0]");
  assert.equal(JSON.parse(report(result)).groups.length, 3);
});
Deno.test("06 数值词法、类型键、路径转义与通配忽略", () => {
  const result = compare({
    A: '[{"id":1.0,"a.b":9007199254740993,"skip":1},{"id":"1","v":120.00}]',
    B: '[{"id":"1","v":120},{"id":1,"a.b":9007199254740992}]',
    field: "id",
    ignore: "$[*].skip",
  });
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].A.path, '$[0]["a.b"]');
  assert.equal(result.changes[0].A.raw, "9007199254740993");
  assert.throws(() => compare({ A, B, field: "id", ignore: "$.orders[*].id" }), {
    code: "KEY_IGNORED",
  });
  assert.throws(() => compare({ A, B, ignore: "$.orders[*.id" }));
  assert.throws(() => compare({ A: "1e9999999", B: "1" }), { code: "DECIMAL_LIMIT" });
});
Deno.test("06 两侧独立错误，缺逗号回到上一行尾", () => {
  const bad = B.replace("},", "}");
  const result = compare({ A: '{"x":1,"x":2}', B: bad });
  assert.equal(result.errors.A.code, "DUPLICATE_KEY");
  const { line, column, fix, previous } = result.errors.B;
  assert.deepEqual([line, column, previous], [4, 5, 3]);
  assert.equal(bad[fix - 1], "}");
  assert.throws(() => report(result));
});
Deno.test("06 忽略路径规范化、索引重排与键冲突", () => {
  const result = compare({ A, B, field: "id", ignore: '$.orders[1]\n$["orders"][1]' });
  assert.equal(result.changes.length, 0);
  assert.deepEqual(result.ignore, ["$.orders[1]"]);
  assert.equal(compare({ A, B, field: "id", ignore: "$.orders[*].amount" }).changes.length, 0);
  assert.throws(() => compare({ A, B, field: "id", ignore: '$["orders"][0]["id"]' }), {
    code: "KEY_IGNORED",
  });
  assert.equal(
    compare({ A: '{"a.b":"x","a":{"b":1}}', B: '{"a.b":"y","a":{"b":2}}', ignore: '$["a.b"]' })
      .changes[0].path,
    "a.b",
  );
});
Deno.test("06 标量类型不互转，数字按精确值判重，两侧重复均留原行", () => {
  const rows = [{ id: null }, { id: "null" }, { id: true }, { id: "true" }, { id: 0 }, {
    id: false,
  }, { id: "0" }];
  const result = compare({
    A: JSON.stringify(rows),
    B: JSON.stringify(rows.reverse()),
    field: "id",
  });
  assert.equal(result.groups.length, 0);
  assert.equal(result.changes.length, 0);
  const duplicates = compare({
    A: '[{"id":120.00},{"id":1.2e2}]',
    B: '[{"id":120},{"id":120.0}]',
    field: "id",
  });
  assert.equal(duplicates.groups.length, 1);
  assert.equal(duplicates.pending, 4);
  assert.equal(duplicates.groups[0].A[0].raw, '{"id":120.00}');
  assert.equal(duplicates.groups[0].reference, null);
});
Deno.test("06 CSV 仅含确认项，表头、前导控制字符与负数受保护，JSON 保真", () => {
  const data = compare({
    A: '[{"id":1,"n":-2},{"id":2}]',
    B: '[{"id":1,"n":0},{"id":2},{"id":2}]',
    field: "id",
  });
  const csv = confirmedCsv(data, {
    headers: ["=A", "\t@B", "C", "D", "E", "F"],
    value: "\u0001+X",
  });
  assert.equal(csv.riskCount, 4);
  assert.equal(csv.text.split("\r\n").length, 2);
  assert.match(csv.text, /^'=A,'\t@B,/);
  assert.match(csv.text, /,'-2,0$/);
  assert.equal(JSON.parse(report(data)).changes[0].A.raw, "-2");
});
