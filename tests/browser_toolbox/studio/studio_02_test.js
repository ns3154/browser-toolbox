// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { detect, format, runFormat } from "../../../pages/tools/studio/code_format/format.js";
import { adapters, highlight } from "../../../pages/tools/studio/code_format/highlight.js";
import { placeholderOffsets, scanMysql } from "../../../pages/tools/studio/shared/mysql/index.js";
import { checkTarget, createDraft } from "../../../pages/tools/studio/code_format/draft.js";

const method = "// 计算订单合计\nint sum(int a,int b){return a+b;}";
const cases = {
  java: method,
  javascript: "function sum(a,b){const r=/a[}]/g;const t=\x60x\x24{a+b}\x60;return\na+b;}",
  css: ".x{--name: 'a b';background:url('a/b');width:calc(100% - 2px);}",
  xml:
    '<?xml version="1.0"?><root xmlns:x="urn:x"><x:b>中<b/>文</x:b><z><![CDATA[<b/>]]></z><!--x--></root>',
  sql: "select id,amount from orders where status='PAID' and amount>=120.00 limit 20;",
};
for (const [language, text] of Object.entries(cases)) {
  Deno.test("02 识别、幂等、词法高亮、下载内容回读 " + language, async () => {
    assert.equal(detect(text).language, language);
    for (const indent of ["2", "4", "8", "tab"]) {
      const { output } = format(text, { language, indent });
      assert.notEqual(output, text);
      assert.equal(format(output, { language, indent }).output, output);
      assert.equal(highlight(output, language).map((t) => t.text).join(""), output);
      assert.equal(await new Blob([output]).text(), output);
    }
  });
}
Deno.test("02 Java 局部方法、JS 行终止符、CSS 与 XML 混合正文不变", () => {
  assert.throws(() => adapters.adapterFor("java").format(method));
  assert.equal(
    format(method).output,
    "// 计算订单合计\nint sum(int a, int b) {\n    return a + b;\n}",
  );
  assert.equal(format(method, { indent: "tab" }).output.split("\n")[2], "\treturn a + b;");
  assert.equal(detect('map.put("a", 1)').uncertain, true);
  assert.equal(detect('map.put("a", 1)', { language: "javascript" }).uncertain, false);
  assert.equal(detect("f()", { filename: "main.js" }).language, "javascript");
  assert.match(format(cases.javascript).output, /return\n/);
  assert.match(format(cases.css).output, /calc\(100% - 2px\)/);
  assert.match(format(cases.xml).output, /中<b\/>文/);
  assert.equal(
    format('<a xml:space="preserve"><b/>  <c/></a>').output,
    '<a xml:space="preserve"><b/>  <c/></a>',
  );
  assert.equal(runFormat("import requests\nrequests.get('x')").error, "Invalid");
  assert.equal(runFormat("int a = (1;", { language: "java" }).error, "Invalid");
});
Deno.test("02 XML 标签位置与修复重算", () => {
  const xml = '<order id="1042">\n  <status>PAID</status>\n  <amount>120.00</order>';
  const e = runFormat(xml);
  assert.deepEqual([e.line, e.column, e.expected, e.actual], [3, 17, "amount", "order"]);
  assert.equal(xml.slice(e.offset), "</order>");
  assert.match(format(xml.replace("</order>", "</amount></order>")).output, /<\/amount>/);
  assert.equal(runFormat('<!DOCTYPE a SYSTEM "file:///no"><a/>').error, "Invalid");
});
Deno.test("02 与 13 共享正文问号、转义、注释和精确偏移", () => {
  const text =
    "select '?', 'O''?Neil', \"?\", \x60a\x60\x60?\x60, ? /* ? */ # ?\n, 'a\\'?', ? -- ?\n, ?";
  assert.equal(scanMysql(text).map((t) => t.text).join(""), text);
  assert.deepEqual(placeholderOffsets(text), [
    text.indexOf("? /*"),
    text.indexOf("? --"),
    text.length - 1,
  ]);
  assert.throws(() => scanMysql("select 'abc"), (e) => e.offset === 7);
  assert.throws(() => scanMysql("select /*"), (e) => e.offset === 7);
});
Deno.test("02 SQL 精度、命名、子查询和终止符", () => {
  const text = "select id from orders where status = 'PAID' and amount >= 120.00";
  assert.equal(
    format(text).output,
    "SELECT id\nFROM orders\nWHERE status = 'PAID'\n    AND amount >= 120.00",
  );
  for (
    const s of [
      "IN (1042, 1048, 1051)",
      "select * from orders where id in (1042,1048,1051)",
      "SELECT t.order, \x60group\x60 FROM t left join b on t.id=b.id where t.id in (select id from b) group by t.id order by t.id limit 1",
      "insert into t(a,b) values(1,?);update t set c=2;delete from t where c=3",
      "select 1 -- end",
    ]
  ) {
    for (const mode of ["keep", "lower", "upper"]) {
      const options = { language: "sql", terminate: true, mode };
      const a = format(s, options).output;
      assert.equal(format(a, options).output, a);
      assert.match(a, /;/);
    }
  }
  assert.equal(
    format("SeLeCt 'lower' as Label", { mode: "keep" }).output,
    "SeLeCt 'lower' as Label",
  );
  assert.equal(
    format("select * from T where id=?", { mode: "lower" }).output,
    "select *\nfrom T\nwhere id = ?",
  );
});
Deno.test("02 非空替换必须带确认编号与双版本，撤销恢复选段，粘贴与重做不丢 Python 来源", () => {
  const state = { occupied: true, revision: 4, selectionRevision: 7 };
  const options = {
    mode: "replace",
    transferId: crypto.randomUUID(),
    targetRevision: 4,
    selectionRevision: 7,
  };
  assert.equal(checkTarget(state, options), undefined);
  for (const field of Object.keys(options)) {
    assert.equal(checkTarget(state, { ...options, [field]: undefined }), "TARGET_DIRTY");
  }
  assert.equal(checkTarget(state, { ...options, targetRevision: 3 }), "TARGET_CHANGED");
  assert.equal(checkTarget(state, { ...options, selectionRevision: 6 }), "TARGET_CHANGED");
  const h = createDraft();
  h.push({ text: "原稿", start: 0, end: 1 });
  h.push({ text: "requests.get()", start: 1, end: 1 }, false, true);
  h.push({ text: "changed", start: 7, end: 7 });
  assert.equal(h.value.controlled, true);
  assert.equal(h.undo().controlled, true);
  assert.deepEqual(h.undo(), { text: "原稿", start: 0, end: 1, controlled: false });
  assert.equal(h.redo().controlled, true);
  assert.equal(h.redo().controlled, true);
});
Deno.test("02 CSS 自定义属性值逐字保留", () => {
  const text = "a{--x:  a   b ; color:var(--x);width:calc(100% - 2px);}";
  const output = format(text).output;
  assert.ok(output.includes("--x:  a   b ;"));
  assert.equal(format(output).output, output);
});
Deno.test("02 SQL 单词边界、负数、变量与命名参数保真，未知占位语法回退", () => {
  const sql =
    "select selectCount, 9select, t.order, :select, @order, -1.20e-3 from t where a=-12.00 and b=:from /* ? */; select ? # ?\n";
  const result = format(sql, { language: "sql" }).output;
  for (
    const value of [
      "selectCount",
      "9select",
      "t.order",
      ":select",
      "@order",
      "-1.20e-3",
      "-12.00",
      ":from",
      "/* ? */",
      "# ?",
    ]
  ) assert.ok(result.includes(value), value);
  assert.equal(format(result, { language: "sql" }).output, result);
  for (
    const text of [
      "select :id::text",
      "select %(id)s",
      "delimiter $$",
      "select {x}",
      "select 'unterminated",
    ]
  ) {
    assert.equal(runFormat(text, { language: "sql" }).error, "Invalid");
  }
});

import { generatePython, reflowPython } from "../../../pages/tools/studio/code_format/python.js";
Deno.test("02 Python 仅复排完全一致的占位符样例，保留有序重复参数和转义", () => {
  const request = {
    method: "POST",
    url: "https://example.invalid/",
    params: [["id", "1"], ["id", "2"]],
    headers: [["Authorization", "<REDACTED>"]],
    cookies: [["sid", "***"]],
    json: { token: "***", a: true, b: null, n: 42, msg: "a\nb" },
  };
  const code = generatePython(request);
  assert.ok(code.includes('("id", "1"),\n        ("id", "2")'));
  assert.ok(code.includes('"a": True') && code.includes('"b": None'));
  assert.ok(code.includes('"msg": "a\\nb"'));
  assert.match(reflowPython(request, code, "tab"), /\n\tmethod=/);
  assert.throws(() => reflowPython(request, code + "\nprint(1)", "4"));
  assert.throws(() => reflowPython({ ...request, method: "GET" }, code, "4"));
});
Deno.test("02 Python 深层数组逐段检查预算，超限停止访问后续值", () => {
  let body = Array(20000).fill(0);
  let touched = false;
  Object.defineProperty(body, 19999, {
    enumerable: true,
    get() {
      touched = true;
      return 1;
    },
  });
  for (let i = 0; i < 85; i++) body = [body];
  assert.throws(
    () =>
      generatePython({ method: "POST", url: "https://example.invalid/", json: body }, "        "),
    /size/,
  );
  assert.equal(touched, false);
  const quoted = "x".repeat(4095) + "😀";
  assert.ok(generatePython({ method: "GET", url: quoted }).includes(quoted));
});
Deno.test("02 XML 不接收未声明实体和损坏属性，Java 保留泛型注解与文本块", () => {
  for (const text of ['<a x="1" x="2"/>', "<a k=v/>", "<a>&external;</a>", "<a>bad & text</a>"]) {
    assert.equal(runFormat(text, { language: "xml" }).error, "Invalid");
  }
  const valid = '<x:a xmlns:x="urn:demo"><b v="&amp;"/><c>左 &lt; 右</c></x:a>';
  assert.match(format(valid).output, /左 &lt; 右/);
  const method = "@Override public List<String> f(List<String> a){return a;}";
  assert.match(format(method).output, /@Override public List<String> f\(List<String> a\)/);
  const block = 'String value="""\n    raw  contents\n    """;';
  assert.ok(format(block).output.includes(block.slice(block.indexOf('"""'), -1)));
});

Deno.test("02a 只标出同一方法实际新增的单个形参", async () => {
  const { addedParameter } = await import("../../../pages/tools/studio/code_format/options.js");
  assert.equal(addedParameter(method, "int sum(int a, int c, int b){return a+b+c;}"), "c");
  assert.equal(addedParameter("void f(){}", "void f(String title){}"), "title");
  for (
    const other of [
      "int add(int a,int b,int c){}",
      "int sum(int a,int b){}",
      "int sum(int a,int x,int y){}",
      "int sum(int a,int a,int b){}",
      "int sum(int a,int b,List<A,B> xs){}",
    ]
  ) {
    assert.equal(addedParameter(method, other), undefined);
  }
  assert.equal(detect("map.put(1,2)").alternative, "javascript");
  assert.equal(detect("map.put(1,2)", { language: "java" }).alternative, undefined);
});
