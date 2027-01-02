// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { output, parameters, restore } from "../../../pages/tools/studio/sql_restore/restore.js";
import { documents, incoming } from "../../../pages/tools/studio/sql_restore/document.js";
import {
  ambiguous,
  complex,
  expected,
  mixed,
  pair,
  sql,
} from "../../e2e/studio/13/fixture.js";
import { lines } from "../../e2e/studio/12/fixture.js";
import { indexLog, selection } from "../../../pages/tools/studio/log_view/model.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";

const run = (a, b) => restore("Preparing: " + a + "\nParameters: " + b).groups[0];
Deno.test("13 共用词法，问号、转义、日期、布尔、空值及数字词法", () => {
  const g = restore(complex).confirmed[0];
  assert.equal(g.sql, expected);
  assert.equal(g.replaced, 5);
  assert.equal(g.param.values[0].raw, "O'Neil(String)");
  assert.equal(
    run(
      "select ?,?,?,?,?,?",
      "null(String), null, -12.3400(BigDecimal), 12345678901234567890123(Long), 3.20E+10(Double), false(Boolean)",
    ).sql,
    "select 'null',null,-12.3400,12345678901234567890123,3.20E+10,false",
  );
  for (const tail of ["-- ?", "# ?", "/* ?? */", '"?"', "`?`", "'a''?b'", "'a\\'?b'"]) {
    assert.equal(run("select ? " + tail, "O’Neil(String)").sql, "select 'O’Neil' " + tail);
  }
  assert.equal(run("select ?", "  a, b (c) (String)").sql, "select '  a, b (c) '");
  assert.equal(run("select 1", "").problem, "");
  assert.equal(run("select 'oops ?", "1(Long)").problem, "Syntax");
});
Deno.test("13 混合输出仅确认，待核对另行注释，未用与不安全参数不发送", () => {
  const r = restore(mixed);
  assert.equal(r.groups.length, 2);
  assert.equal(output(r), sql);
  assert.equal(r.groups[1].replaced, 1);
  assert.equal(r.groups[1].problem, "Missing");
  assert.equal(output(r, "待核对"), sql + "\n\n-- 待核对 [3, 4]\n-- " + sql.replace("120.00", "?"));
  assert.equal(run("select ?", "1(Long), 2(Long)").problem, "Extra");
  for (
    const arg of [
      "xxx",
      "1(Long),",
      "a\\b(String)",
      "ab(byte[])",
      "xx(Other)",
      "1 OR 2(Integer)",
      "x(null)",
      "x(Boolean)",
    ]
  ) {
    assert.equal(run("select ?", arg).problem, "Unsafe", arg);
  }
  assert.equal(parameters("abc, (a,b)(String), null, 2(Long)").length, 3);
});
Deno.test("13 无唯一证据暂停，手工确认、取消、不复用，乱序与跨段不强配", () => {
  const result = restore(ambiguous);
  assert.deepEqual(result.groups.map((g) => g.problem), ["Unpaired", "Orphan", "Orphan"]);
  assert.equal(result.groups[0].template.time, "10:15:02.110");
  const manual = restore(ambiguous, null, new Map([[42, 45]]));
  assert.equal(manual.confirmed[0].sql, "select id from orders where status = 'PAID'");
  assert.equal(manual.groups[1].param.line, 43);
  assert.equal(restore(ambiguous).confirmed.length, 0);
  for (
    const [a, b] of [["[exec-1]", "[exec-2]"], ["requestId=a", "requestId=b"], [
      "stmtId=3",
      "stmtId=4",
    ]]
  ) {
    assert.equal(restore(a + " Preparing: ?\n" + b + " Parameters: 2(Long)").confirmed.length, 0);
  }
  const overlap = "Preparing: ?\nPreparing: ?\nParameters: 1(Long)";
  assert.equal(restore(overlap).confirmed.length, 0);
  assert.equal(restore(overlap, null, new Map([[1, 3], [2, 3]])).confirmed.length, 1);
  assert.equal(
    restore("Parameters: 1(Long)\nPreparing: ?", null, new Map([[2, 1]])).confirmed.length,
    0,
  );
  assert.equal(restore(pair, [[14, 14], [18, 18]]).confirmed.length, 0);
  const both = restore([lines[13], lines[15], lines[16], lines[14]].join("\n"));
  assert.deepEqual(both.confirmed.map((g) => g.param.line), [4, 3]);
});
Deno.test("13 接收原段，严格校验范围、来源、版本、行数和输入上限", () => {
  const s = {
    sourceTool: "log.view",
    slot: "input",
    sourceRevision: 3,
    selectionRevision: 2,
    kind: "logLines",
    range: [[14, 15]],
    text: pair,
    count: 2,
  };
  const doc = incoming(s);
  const r = restore(doc.text, doc.range);
  assert.equal(output(r), sql);
  assert.equal(r.groups.length, 1);
  const g = r.groups[0];
  assert.deepEqual([g.template.line, g.param.line, g.template.thread, g.template.request], [
    14,
    15,
    "exec-3",
    "t-1042",
  ]);
  assert.equal(doc.text.slice(g.param.start + g.param.bodyAt), g.param.body);
  for (
    const override of [
      { count: 1 },
      { text: pair + "\n" },
      { sourceTool: "code.format" },
      { slot: "A" },
      { range: [[0, 1]] },
      { range: [[15, 15], [14, 14]] },
      { range: [[14, 14], [14, 14]] },
      { range: [[1, 1000001]] },
      { selectionRevision: -1 },
      { foo: 1 },
    ]
  ) assert.throws(() => incoming({ ...s, ...override }));
  assert.throws(() => restore("x".repeat(LIMITS.textBytes + 1)), { code: "LIMIT_EXCEEDED" });
  const h = documents();
  h.put({ ...doc, start: 4, end: 6 });
  h.put({ text: "x" });
  h.move(false);
  assert.deepEqual([h.state.range, h.state.start, h.state.end], [[[14, 15]], 4, 6]);
  h.move(true);
  assert.equal(h.state.text, "x");
});
Deno.test("13 直接使用 12 合成文件和索引，选区去重与两次分离", async () => {
  const file = new Blob([lines.join("\r\n")]), source = { file, index: await indexLog(file) };
  const first = await selection(source, [15, 14, 14], "sql.restore");
  const second = await selection(source, [12, 18, 19, 20, 21, 22], "data.mask");
  assert.deepEqual(first.range, [[14, 15]]);
  assert.equal(first.text, pair);
  assert.equal(output(restore(first.text, first.range)), sql);
  assert.deepEqual(second.range, [[12, 12], [18, 22]]);
  assert.equal(second.count, 6);
  assert.equal(restore(second.text, second.range).groups.length, 0);
  assert.equal(second.text.match(/lin@example.com/g).length, 2);
});
Deno.test("13 A B A参 C B参 C参，穿插无标识干扰行仍按身份且只使用后续行", () => {
  for (const key of ["requestId", "thread", "stmtId"]) {
    const text = [
      "A Preparing: select ?",
      "B Preparing: select ?",
      "A Parameters: a(String)",
      "C Preparing: select ?",
      "B Parameters: b(String)",
      "C Parameters: c(String)",
    ].map((x) => key + "=" + x);
    const go = (entries) =>
      restore(entries.join("\n")).confirmed.map((g) => [g.template.line, g.param.line, g.sql]);
    assert.deepEqual(go(text), [[1, 3, "select 'a'"], [2, 5, "select 'b'"], [4, 6, "select 'c'"]]);
    text.splice(2, 0, "Parameters: stolen(String)");
    text.splice(5, 0, "Preparing: select ?");
    assert.deepEqual(go(text), [[1, 4, "select 'a'"], [2, 7, "select 'b'"], [5, 8, "select 'c'"]]);
  }
});
Deno.test("13 类型尾标陷阱和裸值，校正前不放行，校正仍校验类型", () => {
  const args = ["a(String), b(String), 2(Long)", "a(String), b, c(String)", "bare, hello(String)"];
  for (const arg of args) {
    const text = "Preparing: select ?,?\nParameters: " + arg;
    const r = restore(text);
    assert.equal(output(r), "");
    const edited = restore(text, null, new Map(), new Map([[2, "a(String), b(String)\n2(Long)"]]));
    assert.equal(output(edited), "select 'a(String), b',2");
    assert.equal(edited.groups[0].param.raw, "Parameters: " + arg);
    assert.equal(
      output(restore(text, null, new Map(), new Map([[2, "x(String)\n1 OR 1(Integer)"]]))),
      "",
    );
  }
});
Deno.test("13 逗号内含空格的预览保留原字面值，明确边界后才允许导出", () => {
  const body = "  a, b (c) (String)", text = "Preparing: select ?\nParameters: " + body;
  const g = restore(text);
  assert.equal(g.groups[0].problem, "Ambiguous");
  assert.equal(g.groups[0].sql, "select '  a, b (c) '");
  assert.equal(output(g), "");
  assert.equal(
    output(restore(text, null, new Map(), new Map([[2, body]]))),
    "select '  a, b (c) '",
  );
});
Deno.test("13 逗号无空格、裸值并入正确尾标、CRLF 直接解析和空类型", () => {
  assert.equal(restore(pair.replace("\n", "\r\n")).confirmed[0].sql, sql);
  for (
    const arg of [
      "bare,hello(String)",
      "(null)",
      "null, hello(String), x(String)",
      "a(String), b(String), 1(Long)",
    ]
  ) {
    assert.ok(run("select ?", arg).problem, arg);
  }
});
