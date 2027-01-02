// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  calculate,
  draft,
  exportRows,
  filterRows,
  fromPage,
  money,
  readBoth,
} from "../../../pages/tools/studio/table_compare/compare.js";
import { parseTable } from "../../../pages/tools/studio/shared/data/index.js";
import { byteLength, LIMITS } from "../../../pages/tools/studio/shared/limits.js";
const t = (k) => k;
const run = (a, b, mapping, options) =>
  calculate({ inputs: { A: draft(a), B: draft(b) }, mapping, options });
const fields = [{ A: 0, B: 0, type: "key" }, { A: 1, B: 1, type: "money", tolerance: "0.01" }];
Deno.test("09 原图四类与差额、单边三行、真实 CSV 回读", () => {
  const r = run(
    "订单号,金额\n1042,120\n1048,80\n1051,50",
    "order_no,amount\n1042,120.00\n1048,90\n1053,50",
  );
  assert.deepEqual(r.rows.map((x) => x.kind), ["Same", "Changed", "OnlyA", "OnlyB"]);
  assert.equal(r.rows[1].changes[0].delta, "+10.00");
  const csv = exportRows(r, filterRows(r.rows, "Diff"), t);
  assert.equal(parseTable(csv.text).rows.length, 3);
  assert.equal(csv.riskCount, 1);
  assert.equal(money("-0.012", true), "-0.012");
});
Deno.test("09 精确长数与容差边界、前导零、大小写和异常数值", () => {
  const r = run(
    "id,a\n01,1\n K ,9007199254740993123.01\nZ,0\nx,abc",
    "id,b\n1,1\nk,9007199254740993123.00\nz,0.011\nx,0",
    fields,
    { fold: true, trim: true },
  );
  assert.deepEqual(r.rows.map((x) => x.kind), [
    "OnlyA",
    "Same",
    "Changed",
    "OnlyB",
    "Review",
    "Review",
  ]);
  assert.equal(r.rows[1].changes[0].delta, "-0.01");
  assert.equal(r.rows[2].changes[0].delta, "+0.011");
  assert.equal(
    run("a,b", "c,d", [fields[0], { ...fields[1], tolerance: "-1" }]).error,
    "TOLERANCE",
  );
  assert.equal(run("a,b", "c,d", [fields[0], fields[0]]).error, "MAPPING");
});
Deno.test("09a 有序元组不碰撞，复合键重复整组保留候选及缺失行", () => {
  const mapping = [fields[0], { A: 1, B: 1, type: "key" }, {
    A: 2,
    B: 2,
    type: "money",
    tolerance: "0",
  }, { A: 3, B: 3, type: "text" }];
  const r = run(
    "s,id,n,t\na|b,c,1,x\na,b|c,2,y\nS,1,2,z\nS,1,3,k",
    "a,b,c,d\na,b|c,2,y\na|b,c,10,y\nS,1,3,k\nS,,0,z",
    mapping,
  );
  assert.deepEqual(r.rows.map((x) => x.reason), [
    "ChangedNote",
    "SameNote",
    "Duplicate",
    "Duplicate",
    "Candidate",
    "Missing",
  ]);
  assert.deepEqual(r.rows[0].changes.map((x) => x.different), [true, true]);
  const out = JSON.parse(exportRows(r, filterRows(r.rows, "Review"), t, "json").text);
  assert.equal(out.rows.length, 4);
  assert.equal(out.rows[2].B.line, 4);
});
Deno.test("09 网页保留多级表头、行列索引与缺失值，不混淆空字符串", () => {
  const data = {
    title: "表",
    headers: 2,
    values: [["甲", "乙"], ["列", "列"], ["1", ""]],
    rowNumbers: [1, 3, 9],
    columnNumbers: [2, 6],
    missing: [[false, false], [false, false], [false, true]],
  };
  const r = calculate({ inputs: { A: fromPage(data), B: draft("key,value\n1,") } });
  assert.equal(r.rows[0].A.line, 9);
  assert.equal(r.tables.A.columns[1].number, 6);
  assert.equal(r.rows[0].kind, "Changed");
  assert.equal(r.rows[0].changes[0].a, null);
  assert.equal(parseTable(exportRows(r, r.rows, t).text).rows[0][4], "6");
  for (
    const bad of [{ missing: null }, { rowNumbers: [1, 1, 2] }, { columnNumbers: [1, 0] }, {
      extra: true,
    }]
  ) assert.throws(() => fromPage({ ...data, ...bad }));
});
Deno.test("09 BOM、带引号换行、重复列、公式表头与控制字符、行宽", () => {
  const r = run('\uFEFF=id,名,名\r\n"1\r\nx",a,b\r\n@x,\t=1,c', "id,v\n2,x");
  assert.equal(r.rows[1].A.line, 4);
  assert.equal(r.tables.A.columns[2].label, "名 [3]");
  const csv = exportRows(r, r.rows, t);
  assert.equal(csv.riskCount, 3);
  assert.match(csv.text, /'=id/);
  assert.match(csv.text, /'\t=1/);
  assert.ok(!exportRows(r, r.rows, t, "raw").text.includes("'=id"));
  assert.throws(() => run('x,y\n"1\n2",z\n1', "x,y"), { code: "WIDTH", line: 4, side: "A" });
  assert.throws(() => run('a\n"x', "k"), { code: "INVALID_CSV" });
});
Deno.test("09 合计行、单元格、编码上限和导出边界", () => {
  assert.throws(() => readBoth({ A: draft("x\n".repeat(50000)), B: draft("y\n".repeat(50001)) }), {
    code: "LIMIT_EXCEEDED",
  });
  assert.throws(
    () =>
      readBoth({
        A: draft("a,b,c,d,e,f\n".repeat(42000)),
        B: draft("a,b,c,d,e,f\n".repeat(42000)),
      }),
    { code: "LIMIT_EXCEEDED" },
  );
  const r = run("id\nx", "id\ny");
  const single = [r.rows[0]], cell = single[0].A.values;
  const len = byteLength(exportRows(r, single, t).text);
  cell[0] = "x".repeat(LIMITS.textBytes - len + 1);
  assert.equal(byteLength(exportRows(r, single, t).text), LIMITS.textBytes);
  cell[0] += "x";
  assert.throws(() => exportRows(r, single, t), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => exportRows(r, Array(LIMITS.tableRows).fill(single[0]), t), {
    code: "LIMIT_EXCEEDED",
  });
});
