// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { analyze, receive, renderOutput } from "../../../pages/tools/studio/data_mask/model.js";
import { lines } from "../../e2e/studio/12/fixture.js";
import { INPUT_BYTES } from "../../../pages/tools/studio/shared/limits.js";

const numbers = [12, 18, 19, 20, 21, 22], text = numbers.map((n) => lines[n - 1]).join("\n");
const slice = {
  kind: "logLines",
  slot: "input",
  sourceTool: "log.view",
  range: [[12, 12], [18, 22]],
  count: 6,
  sourceRevision: 2,
  selectionRevision: 3,
  text,
};
const options = {
  slot: "input",
  mode: "replace",
  transferId: crypto.randomUUID(),
  targetRevision: 1,
  selectionRevision: 2,
};
const target = { revision: 1, selectionRevision: 2 };
Deno.test("14 六行闭区间、两处同值、例外只改第一处，拒绝伪来源和过期范围", async () => {
  const accepted = receive(slice, options, target);
  assert.deepEqual(accepted.numbers, numbers);
  const plan = await analyze(text, accepted);
  assert.deepEqual(plan.hits.map((h) => [h.line, h.group]), [[12, 1], [18, 1]]);
  assert.equal(renderOutput(plan).output, text.replaceAll("lin@", "l***@"));
  assert.equal(renderOutput(plan, new Set([0])).output, text.replace("(user=lin@", "(user=l***@"));
  assert.equal(renderOutput(plan, new Set([0, 1])).output, text);
  for (
    const change of [
      { sourceTool: "log.viewer" },
      { range: [[12, 12], [12, 16]] },
      { range: [[0, 5]] },
      { count: 7 },
      { text: text + "\n" },
      { selectionRevision: -1 },
    ]
  ) {
    assert.throws(() => receive({ ...slice, ...change }, options, target));
  }
  for (
    const change of [{ transferId: "" }, { targetRevision: 0 }, { selectionRevision: 0 }, {
      mode: "append",
    }]
  ) assert.throws(() => receive(slice, { ...options, ...change }, target));
});
Deno.test("14 严格 JSON、原文转义、长整数、凭证整值、嵌套路径与类型变更", async () => {
  const json =
    '{"id":900719925474099312345,"trace_id":"t-2088","email":"li\\u006e@example.com","backup_email":"lin@example.com","phone":"13800000000","cookie":"SID=demo; key=demo","authorization":"Bearer demo","customer_note":"联系老王核对地址","items":[{"cost":1.200}]}';
  const plan = await analyze(json, {
    format: "Json",
    fields: "customer_note,$.items[*].cost",
    strategy: "Alias",
  });
  const result = renderOutput(plan).output;
  assert.ok(result.startsWith('{"id":900719925474099312345,'));
  assert.deepEqual({ ...JSON.parse(result), id: null }, {
    id: null,
    trace_id: "t-2088",
    email: "EMAIL_1",
    backup_email: "EMAIL_1",
    phone: "138****0000",
    cookie: "[REDACTED_COOKIE]",
    authorization: "[REDACTED_TOKEN]",
    customer_note: "[MASKED_FIELD]",
    items: [{ cost: "[MASKED_FIELD]" }],
  });
  assert.ok(renderOutput(plan, new Set([0])).output.includes("li\\u006e@"));
  assert.equal(plan.hits.at(-1).path, "$.items[0].cost");
  for (const invalid of ['{"a":1,"a":2}', "{非 JSON}"]) {
    await assert.rejects(analyze(invalid, { format: "Json" }));
  }
});
Deno.test("14 请求头和正文分开处理，不回退损坏 JSON，文本重叠与策略", async () => {
  const header =
    "POST /test HTTP/1.1\r\nCookie: abc=x; sid=y\r\nAuthorization: Bearer demo\r\nContent-Type: application/json\r\n\r\n";
  const p = await analyze(header + '{"note":"a@example.com"}', { format: "Request" });
  assert.equal(
    renderOutput(p).output,
    header.replace("abc=x; sid=y", "[REDACTED_COOKIE]").replace("Bearer demo", "[REDACTED_TOKEN]") +
      '{"note":"a***@example.com"}',
  );
  await assert.rejects(analyze(header + "{", { format: "Request" }));
  const plan = await analyze(
    "Cookie: sid=lin@example.com\ncard=4111 1111 1111 1111\nid=11010119900307221X",
    { strategy: "Whole" },
  );
  assert.equal(plan.hits.length, 3);
  assert.ok(plan.hits[0].conflict);
  assert.equal(
    renderOutput(plan).output,
    "Cookie: [REDACTED_COOKIE]\ncard=[REDACTED_CARD]\nid=[REDACTED_CARD]",
  );
});
Deno.test("14 表头、控制字符、带引号多行字段、CSV 保护与明文范围", async () => {
  const p = await analyze('=A,customer_note,email\n"\t@x","abc""d\ne","lin@example.com"', {
    format: "Csv",
    fields: "customer_note",
  });
  const { output, marks, riskCount } = renderOutput(p, new Set([1]));
  assert.equal(riskCount, 2);
  assert.equal(output, "'=A,customer_note,email\r\n'\t@x,[MASKED_FIELD],lin@example.com");
  assert.equal(output.slice(marks[1].start, marks[1].end), "lin@example.com");
  assert.equal(p.hits[1].line, 3);
  assert.ok(renderOutput(p, new Set(), false).output.startsWith("=A,"));
  assert.equal(
    renderOutput(await analyze("email\tid\nlin@example.com\t001", { format: "Tsv" })).output,
    "email\tid\r\nl***@example.com\t001",
  );
  await assert.rejects(analyze("a,b\n1", { format: "Csv" }));
});
Deno.test("14 真实 04 线程，表达式、语法错误、取消与截断拒绝", async () => {
  const p = await analyze("a123b", { pattern: "[0-9]+" });
  assert.equal(renderOutput(p).output, "a[MASKED_FIELD]b");
  await assert.rejects(analyze("x", { pattern: "(" }), { code: "SYNTAX" });
  await assert.rejects(analyze("x", { pattern: "x", signal: AbortSignal.abort() }), {
    code: "CANCELLED",
  });
  await assert.rejects(analyze("x".repeat(10001), { pattern: "x" }), { code: "LIMIT_EXCEEDED" });
});
Deno.test("14 输入和输出分别按 UTF-8 限制，不截取", async () => {
  const size = INPUT_BYTES["data.mask"];
  await assert.rejects(analyze("中".repeat(Math.ceil(size / 3))), { code: "LIMIT_EXCEEDED" });
  const p = await analyze(" ".repeat(size - 6) + "a@b.co");
  assert.throws(() => renderOutput(p), { code: "LIMIT_EXCEEDED" });
});
Deno.test("14 文本与日志双引号内转义及空格、同名凭证、未闭合绝不泄漏后缀", async () => {
  for (const format of ["Text", "Log"]) {
    const input =
      'token="abc\\" def tail" trace=ok token="123\\\\xyz" cookie="a=\\"b\\"; end=tail" x=ok\npassword="bad\\" tail';
    const plan = await analyze(input, { format });
    assert.equal(
      renderOutput(plan).output,
      'token="[REDACTED_TOKEN]" trace=ok token="[REDACTED_TOKEN]" cookie="[REDACTED_COOKIE]" x=ok\npassword="[REDACTED_TOKEN]',
    );
  }
  const header =
    "Authorization: Basic demo\r\nCookie: a=abc; b=def\r\nAuthorization: Bearer demo2\r\nCookie: sid=q\r\n\r\n";
  const p = await analyze(
    header +
      '{"nested":[{"authorization":"Bearer abc","cookie":"sid=abc","customer_note":"地址"}]}',
    { format: "Request", fields: "customer_note", substitute: '已核"对' },
  );
  assert.equal(
    renderOutput(p).output,
    'Authorization: [REDACTED_TOKEN]\r\nCookie: [REDACTED_COOKIE]\r\nAuthorization: [REDACTED_TOKEN]\r\nCookie: [REDACTED_COOKIE]\r\n\r\n{"nested":[{"authorization":"[REDACTED_TOKEN]","cookie":"[REDACTED_COOKIE]","customer_note":"已核\\"对"}]}',
  );
  const c = await analyze('note,x\r\n"one\r\ntwo",1\r\n"one\r\ntwo",2', {
    format: "Csv",
    fields: "note",
    substitute: "已删",
  });
  assert.equal(renderOutput(c, new Set([0])).output, 'note,x\r\n"one\r\ntwo",1\r\n已删,2');
  assert.deepEqual(c.hits.map((h) => h.line), [2, 4]);
});
import { calculate } from "../../../pages/tools/studio/data_mask/task.js";
import { parseTable } from "../../../pages/tools/studio/shared/data/index.js";
Deno.test("14 真实隔离线程重编码 CSV 和 TSV 合法替代值、双引号和制表符、主动中止", async () => {
  for (const [format, delimiter] of [["Csv", ","], ["Tsv", "\t"]]) {
    const substitute = 'a,"b"\tc';
    const request = {
      text: ["note", "email"].join(delimiter) + "\r\n" + ["abc", "lin@example.com"].join(delimiter),
      options: { format, fields: "note", substitute },
      protect: true,
      exceptions: new Set([1]),
    };
    const { output: { output, marks } } = await calculate(request, new AbortController().signal);
    assert.deepEqual(parseTable(output, { delimiter }).rows, [[substitute, "lin@example.com"]]);
    assert.equal(output.slice(marks[1].start, marks[1].end), "lin@example.com");
  }
  const ctrl = new AbortController();
  const job = calculate(
    { text: "[1" + ",2".repeat(50000) + "]", options: { format: "Json" } },
    ctrl.signal,
  );
  ctrl.abort();
  await assert.rejects(job, { code: "CANCELLED" });
  const custom = await calculate(
    { text: "mask42", options: { pattern: "[0-9]+" } },
    new AbortController().signal,
  );
  assert.equal(custom.output.output, "mask[MASKED_FIELD]");
});
Deno.test("14 结构化路径与例外跨行真实偏移，危险键名和重复键错误位置", async () => {
  const json =
    '{\n  "__proto__": {"a.b": "secret"}, "constructor": 120.00,\n  "list": [{"key":"abc"},{"key":"abc"}]\n}';
  const p = await analyze(json, { format: "Json", fields: '$.__proto__["a.b"],$.list[*].key' });
  assert.deepEqual(p.hits.map((h) => h.line), [2, 3, 3]);
  assert.equal(
    renderOutput(p, new Set([1])).output,
    json.replace("secret", "[MASKED_FIELD]").replace('abc"}]', '[MASKED_FIELD]"}]'),
  );
  await assert.rejects(analyze('{\n"a":1,\n"a":2}', { format: "Json" }), {
    code: "DUPLICATE_KEY",
    line: 3,
    column: 1,
  });
});
