// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { infer } from "../../../pages/tools/studio/json_entity/infer.js";
import { archive, generate, version } from "../../../pages/tools/studio/json_entity/generate.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
import { fixes, multi, sample, unusual } from "../../e2e/studio/08/fixtures.js";
function repaired(model) {
  return new Map(
    generate(model).pending.map((row) => {
      const [kind, nullable] = fixes[row.key];
      return [row.id, { version: version(row), confirmed: true, kind, nullable }];
    }),
  );
}
Deno.test("08 订单三文件、临时标记、人工确认、跨语言及 ZIP 原文", async () => {
  const one = generate(infer(sample));
  assert.deepEqual(one.files.map((f) => f.name), ["Order.java", "Buyer.java", "Item.java"]);
  assert.deepEqual(one.pending.map((r) => r.key), ["remark", "tags"]);
  for (const file of one.files) assert.match(file.text, /^\/\/ 待确认/);
  assert.match(one.all, /private Long orderId;/);
  assert.match(one.all, /List<Item> items/);
  const model = infer(multi), edits = repaired(model);
  assert.equal(edits.size, 4);
  for (const lang of ["java", "kt", "ts"]) {
    const data = generate(model, { edits, lang });
    assert.equal(data.pending.length, 0);
    assert.equal(data.files.length, 3);
    assert.match(
      data.all,
      lang === "ts"
        ? /coupon\?: string \| null/
        : lang === "kt"
        ? /coupon: String\? = null/
        : /BigDecimal amount/,
    );
    assert.match(
      data.all,
      lang === "ts"
        ? /tags: Array<string>/
        : lang === "kt"
        ? /tags: List<String>,/
        : /List<String> tags/,
    );
    if (lang !== "ts") assert.match(data.all, /JsonProperty\("order_id"\)/);
    const blob = archive(data.files);
    const view = new DataView(await blob.arrayBuffer());
    assert.equal(view.getUint16(view.byteLength - 12, true), 3);
    const zip = await blob.text();
    for (const file of data.files) {
      assert(zip.includes(file.name));
      assert(zip.includes(file.text));
    }
  }
  const single = generate(model, { edits, single: true });
  assert.equal(single.files.length, 1);
  assert.match(single.all, /public static class Item/);
  assert.deepEqual(
    generate(infer(multi.replace("120.50", "120.55")), { edits }).pending.map((r) => r.key),
    ["amount"],
  );
  assert.equal(generate(infer(multi.replace("P02", "P03")), { edits }).pending.length, 0);
});
Deno.test("08 原样数字、缺失与空值、数组元素、绝对路径与样例偏移", () => {
  const text =
    '{"orders":[{"a":null,"b":0,"negative":-2147483649,"id":9223372036854775808,"price":1.2300,"xs":[null,2]},{"a":"x","xs":null}]}';
  const model = infer(text, "$.orders");
  const java = generate(model),
    ts = generate(model, { lang: "ts" }),
    kt = generate(model, { lang: "kt" });
  assert.match(java.all, /BigInteger id/);
  assert.match(java.all, /Long negative/);
  assert.equal(java.rows.find((r) => r.key === "price").scale, 4);
  assert.equal(java.rows.find((r) => r.key === "id").max, "9223372036854775808");
  assert.match(ts.all, /a: string \| null;/);
  assert.match(ts.all, /b\?: number;/);
  assert(ts.precision);
  assert.match(kt.all, /xs: List<Int\?>\? = null/);
  assert.match(ts.all, /xs: Array<number \| null> \| null/);
  const raw = '{}\n{"a":1,"a":2}';
  assert.throws(
    () => infer(raw),
    (e) => e.code === "DUPLICATE_KEY" && e.offset === raw.lastIndexOf('"a"'),
  );
  assert.throws(() => infer('{"x":1e99999}'), (e) => e.code === "DECIMAL_LIMIT");
  assert.throws(() => infer("x".repeat(LIMITS.textBytes + 1)), (e) => e.code === "LIMIT_EXCEEDED");
  assert.throws(() => infer('{"x":1}\n[1]'), (e) => e.code === "OBJECT");
  assert.throws(() => infer('{"x":1} {}{}'), (e) => e.code === "INVALID_JSON");
  assert.equal(infer('{"x":"} \\" {"}\n{}').count, 2);
});
Deno.test("08 非法名称、转义、原型键、类名碰撞、拒绝任意类型", () => {
  const model = infer(unusual);
  for (const lang of ["java", "kt", "ts"]) {
    for (
      const root of [
        "_",
        " ",
        "typealias",
        "Class",
        "unknown",
        "symbol",
        "never",
        "../a",
        "CON",
        "x".repeat(81),
      ]
    ) assert.throws(() => generate(model, { lang, root }), /NAME/);
    const data = generate(model, { lang, camel: false, accessors: true });
    assert.equal(new Set(data.files.map((f) => f.name.toLowerCase())).size, data.files.length);
    assert(!data.all.includes("getClass()"));
    if (lang === "kt") {
      assert(data.all.includes("\\$" + "{name}"));
      assert(!data.all.includes("\\f"));
    }
    if (lang !== "ts") assert(!data.all.includes(" typealias:"));
  }
  const source = infer('{"__proto__":{"unsafe":1},"a.b":1,"a":{"b":2},"constructor":1}');
  const data = generate(source);
  assert.equal({}.unsafe, undefined);
  assert(data.rows.some((r) => r.id === '$["a.b"]'));
  assert(data.rows.some((r) => r.id === "$.a.b"));
  const f = source.fields[1];
  assert.throws(
    () =>
      generate(source, { edits: new Map([[f.id, { version: version(f), kind: "String; //" }]]) }),
    /TYPE/,
  );
});

Deno.test("08 固定样例十二种组合的声明与文件约束，仅纯生成", () => {
  for (const lang of ["java", "ts", "kt"]) {
    for (const root of ["export", "function", "await", "delete", "with", "debugger", "let"]) {
      assert.throws(() => generate(infer(sample), { lang, root }), /NAME/);
    }
    for (const text of [multi, unusual]) {
      for (const single of [false, true]) {
        const model = infer(text), camel = single || text === multi && lang !== "ts";
        const edits = new Map(
          generate(model, { lang, camel }).pending.map((row) => {
            const [kind, nullable] = Object.hasOwn(fixes, row.key)
              ? fixes[row.key]
              : [row.kind, row.nullable];
            return [row.id, {
              version: version(row),
              kind,
              nullable,
              confirmed: true,
              confirmedProposal: row.proposal,
            }];
          }),
        );
        const output = generate(model, { edits, lang, single, camel, accessors: true });
        assert.equal(output.pending.length, 0);
        assert.deepEqual(output.errors, []);
        for (const file of output.files) {
          assert.match(file.name, /^[A-Za-z0-9_]+\.(ts|java|kt)$/);
          assert(file.text.includes(file.name.split(".")[0]));
          assert(!file.text.includes(" getClass()"));
          if (lang === "kt") assert(!file.text.includes("val typealias:"));
        }
        if (lang === "java" && single && text === multi) {
          assert.match(output.all, /static class Buyer/);
        }
        if (lang === "kt" && text === unusual) {
          assert(output.all.includes("\\$" + "{name}"));
        }
      }
    }
  }
});
