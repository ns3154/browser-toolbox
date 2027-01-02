// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import { runInContext } from "node:vm";
import {
  csv,
  filterLinks,
  markdown,
  navigate,
  readLinks,
} from "../../../pages/tools/studio/link_extract/links.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import { prepareTransfer, summarize } from "../../../pages/tools/studio/shared/handoff/slice.js";
import { parseTable } from "../../../pages/tools/studio/shared/data/index.js";
import { external, markdownText, orders, origin } from "../../e2e/studio/15/fixture.js";

function source(html, check) {
  const errors = [], virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM(html, {
    url: origin,
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole,
  });
  const w = dom.window;
  try {
    w.TextEncoder = TextEncoder;
    runInContext(
      Deno.readTextFileSync("content_scripts/browser_toolbox/page_actions/tool_page_source_read.js"),
      dom.getInternalVMContext(),
    );
    check(w, w.BrowserToolboxPageSourceRead);
    assert.deepEqual(errors, []);
  } finally {
    w.close();
  }
}
function filtered(data, options = {}) {
  return filterLinks(data, {
    site: "all",
    dedupe: true,
    anchors: true,
    keyword: "",
    selected: new Set(data.rows.map((r) => r.id)),
    ...options,
  });
}
Deno.test("15 真实 P 提取 12 处，D 写入三条站外，B 校验实际发送范围", () => {
  source(orders, (_, reader) => {
    const data = readLinks(reader.links(), "page", "无标题");
    assert.deepEqual([data.rows.length, data.unique.length], [12, 9]);
    const { counts, visible, hidden, output } = filtered(data, { site: "external" });
    assert.deepEqual(counts, { all: 9, external: 3, internal: 6 });
    assert.equal(hidden, 6);
    assert.deepEqual(visible.map((r) => r.count), [2, 1, 1]);
    assert.equal(markdown(output), markdownText);
    assert.deepEqual(parseTable(csv(output, ["标题", "网址"]).text).rows, external);
    const payload = {
      kind: "markdown",
      text: markdown(output),
      count: 3,
      unit: "items",
      sourceRevision: 1,
      selectionRevision: 2,
    };
    const send = () => prepareTransfer("link.extract", "markdown.edit", payload);
    const registry = globalThis.BrowserToolboxToolRegistry;
    const summary = summarize(
      { ...payload, sourceTool: "link.extract", slot: "input" },
      "markdown.edit",
    );
    assert.deepEqual([summary.count, summary.unit, summary.preview], [3, "items", ""]);
    if (registry.isActive("link.extract") && registry.isActive("markdown.edit")) {
      const slice = send();
      assert.equal(slice.text, markdownText);
      assert.equal(slice.data, undefined);
    } else assert.throws(send, { code: "UNSUPPORTED_TYPE" });
    assert.deepEqual(filtered(data, { site: "external", include: true }).output, data.unique);
    const selected = new Set(["12"]);
    assert.equal(filtered(data, { selected }).output[0].title, external[0][0]);
    assert.deepEqual(filtered(data, { selected, dedupe: false }).output.map((r) => r.title), [
      "规范副本",
    ]);
  });
});
Deno.test("15a 真实 Range 仅两条，清除、替换原节点、空选区拒绝，整页须独立读取", () => {
  source(orders, (w, reader) => {
    assert.throws(() => reader.selection(), { code: "SELECTION_LOST" });
    const root = w.document.querySelector("#part");
    const select = () => {
      const r = w.document.createRange();
      r.selectNodeContents(root);
      w.getSelection().addRange(r);
      return reader.selection();
    };
    const saved = select();
    const data = readLinks(reader.links(saved), "selection", "无标题");
    assert.deepEqual(data.rows.map((r) => [r.href, r.url]), [
      ["./changelog#v2", "https://docs.example.test/api/changelog#v2"],
      ["/guides/auth", "https://docs.example.test/guides/auth"],
    ]);
    w.getSelection().removeAllRanges();
    assert.throws(() => reader.links(saved), { code: "SELECTION_LOST" });
    const next = select();
    root.replaceWith(root.cloneNode(true));
    assert.throws(() => reader.links(next), { code: "SELECTION_LOST" });
    assert.equal(reader.links().scanned, 12);
    assert.equal(data.rows.length, 2);
  });
});
Deno.test("15 精确主机、路径后缀、基址、查询片段、锚点与原始位置", () => {
  source(
    '<base href="/base/"><body>' + [
      "a.PDF?x=.zip#v1",
      "a.PDF?x=.zip#v2",
      "a.PDF?x=2#v2",
      origin + "#part",
      "https://one.docs.example.test/x",
      "https://two.docs.example.test/x",
      "https://docs.example.net/x",
      "https://docs.example.test.evil.test/?docs.example.test",
      "https://user@docs.example.test/x",
      "javascript:void(0)",
      "data:,x",
      "",
      "https://DOCS.example.test:443/x",
    ].map((url) => '<a href="' + url + '">docs.example.test</a>').join("") +
      '<a href="/image"><img alt="说明"></a><a hidden href="/hidden">隐藏</a><a href="/empty"></a>',
    (_, reader) => {
      const data = readLinks(reader.links(), "page", "无标题");
      assert.equal(data.excluded, 4);
      assert.equal(data.rows.at(-1).title, "无标题");
      assert.equal(data.rows.at(-2).title, "说明");
      assert.equal(data.rows.at(-3).position, 13);
      assert.equal(data.rows[0].url, "https://docs.example.test/base/a.PDF?x=.zip#v1");
      const filter = (options) => filtered(data, options).output.map((r) => r.position);
      assert.deepEqual(filter({ domain: "docs.example.test" }), [1, 2, 3, 13, 14, 15]);
      assert.deepEqual(filter({ site: "internal", anchors: false }), [1, 2, 3, 4, 13, 14, 15]);
      assert.deepEqual(filter({ site: "external" }), [5, 6, 7, 8]);
      assert.deepEqual(filter({ domain: "one.docs.example.test" }), [5]);
      assert.deepEqual(filter({ domain: "docs.example.net" }), [7]);
      assert.deepEqual(filter({ domain: "docs.example.test.evil.test" }), [8]);
      assert.deepEqual(filter({ type: "pdf" }), [1, 2, 3]);
      assert.deepEqual(filter({ type: "zip" }), []);
      assert.deepEqual(filter({ keyword: "x=2" }), [3]);
    },
  );
});
Deno.test("15 表头与前导控制字符保护，可逆原值，Markdown 转义及非法载荷", () => {
  const rows = [{ title: "\t=1,2", url: origin }, { title: '"x"\nfoo', url: origin }];
  const file = csv(rows, ["\u200b+1", "URL"]);
  assert.equal(file.riskCount, 2);
  assert.ok(file.text.startsWith("'\u200b+1,URL\r\n\"'\t=1,2\""));
  assert.deepEqual(
    parseTable(csv(rows, ["标题", "URL"], false).text).rows,
    rows.map((r) => [r.title, r.url]),
  );
  assert.equal(
    markdown([{ title: "[x]\n<img>", url: origin + "(a)?x=1&y=2" }]),
    "- [\\[x\\] \\<img\\>](" + origin + "\\(a\\)?x=1\\&y=2)",
  );
  const data = {
    url: origin,
    scanned: 1,
    excluded: 0,
    links: [{ id: "a", text: "标题", position: 1, href: "/a", url: origin }],
  };
  assert.equal(readLinks(data, "page").rows.length, 0);
  assert.throws(() => readLinks({ ...data, scanned: 10001 }, "page"));
  assert.throws(() =>
    readLinks({ ...data, scanned: 2, links: [...data.links, ...data.links] }, "selection")
  );
});
Deno.test("15 导航仅 HTTP(S)，停止或失效后不继续创建", async () => {
  const created = [];
  const rows = [{ url: origin }, { url: origin + "?2" }, { url: "javascript:x" }];
  assert.equal(await navigate(rows, () => !created.length, (opts) => created.push(opts)), 1);
  assert.deepEqual(created, [{ url: origin, active: false }]);
  assert.equal(await navigate(rows, () => true, (opts) => created.push(opts)), 2);
  assert.equal(await navigate(rows, () => true, () => Promise.reject(Error())), 0);
});
Deno.test("15 扫描上限一万处，原始标题与长参数保真，超限拒绝", () => {
  const links = Array.from({ length: 10000 }, (_, i) => {
    const href = "/a?ref=" + String(i) + "#part";
    return {
      id: String(i + 1),
      position: i + 1,
      text: "900719925474099312345",
      href,
      url: new URL(href, origin).href,
    };
  });
  const packet = { links, scanned: 10000, excluded: 0, url: origin, complete: false };
  const source = readLinks(packet, "page");
  assert.equal(source.complete, false);
  assert.equal(source.unique.length, 10000);
  assert.equal(filtered(source).output.at(-1).title, "900719925474099312345");
  assert.throws(() => readLinks({ ...packet, scanned: 10001, excluded: 1 }, "page"));
});
