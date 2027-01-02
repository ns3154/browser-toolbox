// SPDX-License-Identifier: GPL-3.0-or-later
// 与浏览器专项共用固定样例，直接验证源码处理器；不启动浏览器。
import assert from "node:assert/strict";
import { buildLinkOutput } from "../../../lib/browser_toolbox/links/smart_links.js";
import { linkCases } from "../../fixtures/tab-management/links.js";

for (
  const [index, [title, url, stripTracking, format, expected, reason, removed]] of linkCases
    .entries()
) {
  Deno.test(`标签管理链接样例 ${index + 1}`, () => {
    const result = buildLinkOutput([{ title, url }], { stripTracking, format, merge: false });
    const row = result.rows[0];
    const review = reason === "credentials" || reason === "session";
    const status = !expected ? "excluded" : review ? "review" : removed ? "cleaned" : "kept";
    assert.equal(result.text, expected);
    assert.equal(row.reason, reason);
    assert.equal(row.status, status);
    assert.equal(result.removed, removed);
    assert.equal(result.count, Number(Boolean(expected)));
    assert.equal(result.review, review);
    assert.equal(row.start, expected ? 0 : null);
    assert.equal(row.end, expected ? expected.length : null);
    assert.doesNotMatch(
      JSON.stringify(result),
      /FAKE-(?:CODE|SIGNATURE|ALGORITHM|KEY|TOKEN)|FAKE_USER|FAKE_PASSWORD/,
    );
  });
}

Deno.test("链接输出按 UTF-16 定位并在合并后计数", () => {
  const items = [
    { title: "😀 第一页", url: "https://example.test/first" },
    { title: "重复", url: "https://example.test/first" },
    { title: "第二页", url: "https://example.test/second" },
  ];
  const result = buildLinkOutput(items, { format: "title", merge: true });
  assert.equal(result.count, 2);
  assert.equal(result.merged, 1);
  assert.equal(result.rows[1].status, "merged");
  assert.equal(
    result.text.slice(result.rows[0].start, result.rows[0].end),
    "😀 第一页\nhttps://example.test/first",
  );
  assert.equal(
    result.text.slice(result.rows[2].start, result.rows[2].end),
    "第二页\nhttps://example.test/second",
  );
});

Deno.test("链接输出超过 1 MiB 标记超限", () => {
  const url = `https://example.test/?q=${"a".repeat(1024 * 1024)}`;
  const result = buildLinkOutput([{ title: "长地址", url }], { format: "url" });
  assert.equal(result.count, 1);
  assert.equal(result.tooLarge, true);
  assert.ok(new TextEncoder().encode(result.text).length > 1024 * 1024);
});
