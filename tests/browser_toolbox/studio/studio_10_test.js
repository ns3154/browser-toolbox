// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { changeRows, draft, edit, parse } from "../../../pages/tools/studio/url_parse/model.js";
const source =
  "https://example.com:8443/orders?tag=paid&tag=refund&q=%E8%AE%A2%E5%8D%95&empty=&utm_source=mail#today";
Deno.test("10 仅移除跟踪项，重名独立改值、改名、单项还原", () => {
  let s = draft(source);
  const m = parse(s);
  assert.deepEqual(m.matches, [5]);
  assert.equal(m.row(3).decoded, "订单");
  s = changeRows(s, [m.row(5)], "tracking");
  assert.equal(parse(s).url, source.replace("&utm_source=mail", ""));
  s = edit(s, m.row(2), { ...m.row(2), decoded: "partial_refund" });
  s = edit(s, m.row(3), { ...m.row(3), name: "keyword" });
  s = changeRows(s, [m.row(4)], "manual");
  assert.equal(
    parse(s).url,
    "https://example.com:8443/orders?tag=paid&tag=partial_refund&keyword=%E8%AE%A2%E5%8D%95#today",
  );
  assert.deepEqual(JSON.parse(parse(s).json()), [["tag", "paid"], ["tag", "partial_refund"], [
    "keyword",
    "订单",
  ]]);
  s = changeRows(s, [m.row(4)], "restore");
  s = changeRows(s, [m.row(1)], "manual");
  assert.equal(parse(s).row(2).occurrence, 2);
  assert.equal(parse(s).url.includes("empty=#today"), true);
  s = changeRows(s, [parse(s).row(2)], "reset");
  assert.equal(parse(s).row(2).decoded, "refund");
});
Deno.test("10 原端口和路径、裸键、空段、等号、片段和非法编码无损", () => {
  for (
    const raw of [
      "HTTPS://User:X@[::1]:443/a/../%2f?x&x=&&=y=a&%AF=%ZZ&#?#",
      "https://Example.COM:443/?#",
      "mailto:a@b?subject=x",
      "file:///a?#",
      "https://a/?&&#",
    ]
  ) {
    assert.equal(parse(draft(raw)).url, raw);
  }
  const m = parse(draft("https://[::1]:443/./x?bare&&empty=&%Q=%af#"));
  assert.deepEqual([m.hostname, m.port, m.path, m.hash], ["[::1]", "443", "/./x", "#"]);
  assert.deepEqual(m.range(0, 3).map((x) => [x.part, x.equals]), [["bare", false], ["", false], [
    "empty=",
    true,
  ]]);
  assert.ok(m.row(4).badName && m.row(4).badValue);
  for (
    const raw of ["//a", "https://a:65536/", "https:///a", "https://a\nb", "https://a/%\t", ""]
  ) assert.equal(parse(draft(raw)), null);
});
Deno.test("10 表单与网址语义、非法字段只改另一半、空查询新增", () => {
  const s = draft("https://a/?%61%0d=x+%2b%20%0A&%ZZ=%FA&X-Amz-Signature=aa");
  const m = parse(s);
  assert.ok(m.signed);
  assert.equal(m.row(1).decoded, "x++ \n");
  assert.equal(parse({ ...s, form: true }).row(1).decoded, "x + \n");
  assert.equal(parse(edit(s, m.row(1), { ...m.row(1), name: "b" })).row(1).part, "b=x+%2b%20%0A");
  assert.equal(
    parse(edit(s, m.row(2), { ...m.row(2), decoded: "a+b =&#" })).row(2).part,
    "%ZZ=a%2Bb%20%3D%26%23",
  );
  assert.equal(
    parse(
      edit({ ...draft("https://a/?#f"), form: true }, null, {
        name: "x",
        decoded: " +",
        equals: true,
      }),
    ).url,
    "https://a/?x=+%2B#f",
  );
});
Deno.test("10 256 KiB 边界、空段完整定位和大量跟踪项", () => {
  const prefix = "https://a/?";
  const raw = prefix + "&".repeat(262144 - prefix.length);
  const m = parse(draft(raw));
  assert.equal(m.length, 262144 - prefix.length + 1);
  assert.equal(m.row(m.length).occurrence, m.length);
  assert.equal(m.url, raw);
  assert.throws(() => parse(draft(raw + "x")), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => parse(draft(raw.slice(0, -1) + "中")), { code: "LIMIT_EXCEEDED" });
  const s = draft(prefix + "utm_x=1&".repeat(32000) + "x=%2b");
  const many = parse(s);
  assert.equal(many.matches.length, 32000);
  assert.equal(parse(changeRows(s, many.matches.map(many.row), "tracking")).url, prefix + "x=%2b");
});
