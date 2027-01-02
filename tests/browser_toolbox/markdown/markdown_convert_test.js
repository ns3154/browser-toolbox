// SPDX-License-Identifier: GPL-3.0-or-later
import {
  convertSnapshot,
  formatLocalDate,
  renderParts,
  safeHref,
} from "../../../pages/tools/markdown/serialize.js";
import { parseDocument } from "../../../vendor/yaml.js";
import {
  matchTemplate,
  normalizeTemplate,
  templateRulePreview,
} from "../../../pages/tools/markdown/templates.js";
import { createMarkdownConverter } from "../../../pages/tools/markdown/worker_client.js";
import { JSDOM } from "jsdom";
import { renderEditedMarkdown } from "../../../pages/tools/markdown/editor_preview.js";
import {
  createEditedDraftTracker,
  prepareEditedDocument,
} from "../../../pages/tools/markdown/edited_archive.js";
const convert = (input) => convertSnapshot({ locale: "zh_CN", ...input });
function assert(value, message = "断言失败") {
  if (!value) throw new Error(message);
}
function eq(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`实际 ${JSON.stringify(actual)}，预期 ${JSON.stringify(expected)}`);
  }
}
function fails(fn, code) {
  try {
    fn();
  } catch (e) {
    eq(e.code, code);
    return;
  }
  throw new Error("未拒绝 " + code);
}
const t = (text) => ({ kind: "text", text });
function fixture() {
  return {
    version: 1,
    scope: "page",
    title: "示例",
    source: "https://docs.example/a?chapter=1",
    warnings: [],
    assets: [{
      id: 1,
      kind: "image",
      label: "图片",
      access: "public",
      publicHref: "https://cdn.example/img.png",
    }, {
      id: 2,
      kind: "attachment",
      label: "手册",
      access: "public",
      publicHref: "https://cdn.example/a.pdf",
    }, { id: 3, kind: "image", label: "临时", access: "temporary" }],
    blocks: [
      { id: 1, parent: null, kind: "group", attrs: { role: "group" } },
      { id: 2, parent: 1, kind: "group", attrs: { role: "nav" } },
      { id: 3, parent: 2, kind: "paragraph", run: [t("导航")] },
      { id: 4, parent: 1, kind: "group", attrs: { role: "article" } },
      { id: 5, parent: 4, kind: "heading", level: 1, run: [t("示例")] },
      {
        id: 6,
        parent: 4,
        kind: "paragraph",
        run: [
          t("图 "),
          { kind: "image", text: "图片", assetId: 1 },
          t(" 文档 "),
          { kind: "link", text: "手册", assetId: 2 },
          { kind: "link", text: "普通链接", href: "https://cdn.example/img.png" },
          { kind: "image", text: "临时", assetId: 3 },
          { kind: "noteRef", text: "[1]", href: "#n1" },
        ],
      },
      {
        id: 7,
        parent: 4,
        kind: "code",
        text: "  https://cdn.example/img.png\n```\n空行\n\n",
        attrs: { language: "js" },
      },
      { id: 8, parent: 4, kind: "list", attrs: { ordered: true, start: 3 } },
      { id: 9, parent: 8, kind: "item", attrs: { checked: true } },
      { id: 10, parent: 9, kind: "paragraph", run: [t("第一项")] },
      { id: 11, parent: 9, kind: "list", attrs: { ordered: false } },
      { id: 12, parent: 11, kind: "item" },
      { id: 13, parent: 12, kind: "paragraph", run: [t("子项")] },
      { id: 14, parent: 4, kind: "heading", level: 2, run: [t("参数")] },
      {
        id: 15,
        parent: 4,
        kind: "table",
        rows: [[{ header: true, rowSpan: 1, colSpan: 1, run: [t("字段")] }, {
          header: true,
          rowSpan: 1,
          colSpan: 1,
          run: [t("值")],
        }], [{ header: false, rowSpan: 1, colSpan: 1, run: [t("a|b")] }, {
          header: false,
          rowSpan: 1,
          colSpan: 1,
          run: [t("001")],
        }]],
      },
      { id: 16, parent: 4, kind: "footnote", run: [t("脚注")], attrs: { label: "n1" } },
      { id: 17, parent: 4, kind: "heading", level: 2, run: [t("其他")] },
      { id: 18, parent: 4, kind: "paragraph", run: [t("末尾")] },
    ],
  };
}
Deno.test("普通和 ZIP 按编号重绘，代码及普通链接不变", () => {
  const result = convert({
    snapshot: fixture(),
    selectionSpec: { kind: "page" },
    namespace: "p1",
  });
  assert(result.markdown.includes("![图片](https://cdn.example/img.png)"));
  assert(result.markdown.includes("[手册](https://cdn.example/a.pdf)"));
  assert(result.markdown.includes("[^p1-1]"));
  assert(result.markdown.includes("[^p1-1]: 脚注"));
  assert(result.markdown.includes("````js\n  https://cdn.example/img.png\n```\n空行\n\n````"));
  assert(result.markdown.includes("3. [x] 第一项"));
  assert(result.markdown.includes("- 子项"));
  assert(result.markdown.includes("| a\\|b | 001 |"));
  assert(!result.markdown.includes("token=secret"));
  assert(!safeHref("https://docs.example/a?session=secret"));
  const zip = renderParts(result.parts, {
    1: { status: "saved", path: "./assets/img-0001.png" },
    2: { status: "failed" },
    3: { status: "excluded" },
  });
  assert(zip.includes("![图片](./assets/img-0001.png)"));
  assert(zip.includes("[普通链接](https://cdn.example/img.png)"));
  assert(zip.includes("  https://cdn.example/img.png\n```"));
  assert(!zip.includes("![临时]"));
  assert(!zip.includes("(./assets/a.pdf)"));
  fails(
    () => renderParts(result.parts, { 1: { status: "saved", path: "../../secret" } }),
    "INVALID_ASSET_PATH",
  );
  assert(result.previewBlocks.every((b) => !(b.run || []).some((run) => run.href)));
});
Deno.test("章节、区域、单表和正文范围不带入其他内容", () => {
  const snapshot = fixture();
  const article = convert({ snapshot, selectionSpec: { kind: "article" } });
  assert(!article.markdown.includes("导航"));
  assert(article.diff.some((x) => x.blockId === 3) === false);
  const section = convert({ snapshot, selectionSpec: { kind: "section", blockId: 14 } });
  assert(section.markdown.includes("参数"));
  assert(!section.markdown.includes("末尾"));
  assert(!section.markdown.includes("图片不可外带"));
  assert(section.diff.some((x) => x.blockId === 7));
  assert(section.outline.some((x) => x.id === 17));
  const region = convert({
    snapshot,
    selectionSpec: { kind: "region", includeIds: [4], excludeIds: [7, 15] },
  });
  assert(!region.markdown.includes("```"));
  assert(!region.markdown.includes("a\\|b"));
  const table = convert({
    snapshot,
    selectionSpec: { kind: "table", blockId: 15 },
    template: { includeTitle: false, includeSource: false },
  });
  eq(table.tableData.csv, "字段,值\na|b,001");
  eq(table.tableData.tsv, "字段\t值\na|b\t001");
  assert(!table.markdown.includes("末尾"));
});
Deno.test("复杂及无表头数据保留原值且提示表格风险", () => {
  const s = {
    version: 1,
    scope: "selection",
    warnings: [],
    assets: [],
    blocks: [{
      id: 1,
      parent: null,
      kind: "table",
      rows: [[{ header: false, rowSpan: 1, colSpan: 1, run: [t("=1+1")] }, {
        header: false,
        rowSpan: 1,
        colSpan: 1,
        run: [t('"x,y"')],
      }], [{ header: false, rowSpan: 1, colSpan: 1, run: [t("001")] }, {
        header: false,
        rowSpan: 1,
        colSpan: 1,
        run: [t("两\n行")],
      }]],
    }],
  };
  const r = convert({ snapshot: s, selectionSpec: { kind: "table", blockId: 1 } });
  assert(r.markdown.includes("| 列 1 | 列 2 |"));
  eq(r.tableData.csv, '=1+1,"""x,y"""\n001,"两\n行"');
  assert(r.warnings.some((w) => w.code === "SPREADSHEET_FORMULA"));
  s.blocks[0].attrs = { nested: true };
  const complex = convert({ snapshot: s, selectionSpec: { kind: "table", blockId: 1 } });
  assert(complex.warnings.some((w) => w.code === "TABLE_SIMPLIFIED"));
  assert(complex.markdown.includes("行 1，列 1"));
});
Deno.test("模板严格拒绝越界规则并按主机与路径匹配", () => {
  const a = normalizeTemplate({
    id: "a",
    name: "模板",
    host: "docs.example",
    path: "/api",
    rules: [{ id: "main", selector: "article > .body" }],
    includeRuleIds: ["main"],
  });
  eq(matchTemplate([a], { host: "docs.example", path: "/api/a" }).id, "a");
  const s = fixture();
  s.blocks[3].attrs.ruleIds = "main";
  eq(templateRulePreview(s, a)[0].blockIds, [4]);
  for (
    const bad of [
      { unknown: true },
      { host: "docs.example:80" },
      { rules: [{ id: "x", selector: "div:has(a)" }] },
      { rules: [], includeRuleIds: ["x"] },
      { yamlFields: ["evil"] },
    ]
  ) fails(() => normalizeTemplate(bad), "INVALID_TEMPLATE");
});
Deno.test("无效快照与选区范围拒绝扩大", () => {
  const s = fixture();
  s.scope = "selection";
  delete s.title;
  delete s.source;
  fails(() => convert({ snapshot: s, selectionSpec: { kind: "page" } }), "INVALID_SCOPE");
  const bad = fixture();
  bad.blocks[4].parent = 999;
  fails(() => convert({ snapshot: bad }), "INVALID_SNAPSHOT");
});
Deno.test("Worker 转换可以多次调用，取消后不会输出", async () => {
  const converter = createMarkdownConverter();
  const input = { snapshot: fixture(), selectionSpec: { kind: "page" } };
  const first = await converter.convert(input);
  assert(first.markdown.includes("示例"));
  const second = await converter.convert(input);
  assert(second.markdown.includes("示例"));
  const pending = converter.convert(input);
  converter.cancel();
  let cancelled = false;
  try {
    await pending;
  } catch (e) {
    cancelled = e.code === "CANCELLED";
  }
  assert(cancelled);
  converter.dispose();
});
Deno.test("跨行跨列表格的 Markdown、CSV 和 TSV 保持列位置", () => {
  const cell = (text, header = false, rowSpan = 1, colSpan = 1) => ({
    header,
    rowSpan,
    colSpan,
    run: [t(text)],
  });
  const snapshot = {
    version: 1,
    scope: "selection",
    warnings: [],
    assets: [],
    blocks: [{
      id: 1,
      parent: null,
      kind: "table",
      rows: [
        [cell("组合", true, 1, 2), cell("其他", true, 2, 1)],
        [cell("一", true), cell("二", true)],
        [cell("A", false, 2, 1), cell("B"), cell("C")],
        [cell("D"), cell("E")],
      ],
    }],
  };
  const result = convert({ snapshot, selectionSpec: { kind: "table", blockId: 1 } });
  assert(result.markdown.includes("| 组合 / 一 | 组合 / 二 | 其他 |"));
  eq(result.tableData.csv, "组合,,其他\n一,二,\nA,B,C\n,D,E");
  eq(result.tableData.tsv, "组合\t\t其他\n一\t二\t\nA\tB\tC\n\tD\tE");
  assert(result.markdown.includes("行 3，列 1 (2×1)"));
});
Deno.test("HTML 缩进不造成空段和抢号，元数据与公式不会放出原始 HTML", () => {
  const s = {
    version: 1,
    scope: "page",
    title: "<script>标题</script>",
    warnings: [],
    assets: [],
    blocks: [
      { id: 1, parent: null, kind: "paragraph", run: [t("\n    ")] },
      {
        id: 2,
        parent: null,
        kind: "paragraph",
        run: [t("\n    开始  \n "), { kind: "text", text: " 词间 " }, {
          kind: "code",
          text: " a  b ",
        }, t("\n    结束 ")],
      },
      { id: 3, parent: null, kind: "list", attrs: { ordered: true, start: 4 } },
      { id: 4, parent: 3, kind: "paragraph", run: [t("\n  ")] },
      { id: 5, parent: 3, kind: "item" },
      { id: 6, parent: 5, kind: "paragraph", run: [t("真正项目")] },
      {
        id: 7,
        parent: null,
        kind: "math",
        text: "x < y <img src=x>",
        attrs: { source: true, display: true },
      },
    ],
  };
  const r = convert({ snapshot: s, template: { yamlFields: ["title"] } });
  assert(!r.markdown.includes("<script>"));
  assert(!r.markdown.includes("<img"));
  assert(r.markdown.includes("开始 词间 `  a  b  ` 结束"));
  assert(r.markdown.includes("4. 真正项目"));
  assert(!r.markdown.includes("\n    \n"));
});
Deno.test("排除所有块时不产生带标题的空文件", () => {
  const r = convert({
    snapshot: fixture(),
    selectionSpec: { kind: "region", includeIds: [4], excludeIds: [4] },
  });
  eq(r.markdown, "");
  assert(r.warnings.some((x) => x.code === "EMPTY_SCOPE"));
});
Deno.test("五语转换及 ZIP 失败占位沿用同一语言", () => {
  const snapshot = fixture();
  for (
    const [locale, marker] of [
      ["en", "Image not saved"],
      ["es", "Imagen no guardado"],
      ["ja", "画像 未保存"],
      ["zh_CN", "图片未保存"],
      ["zh_TW", "圖片未儲存"],
    ]
  ) {
    const result = convertSnapshot({ snapshot, selectionSpec: { kind: "page" }, locale });
    const rewritten = renderParts(result.parts, {
      1: { status: "failed" },
      2: { status: "excluded" },
      3: { status: "failed" },
    });
    assert(rewritten.includes(marker), locale + ": " + rewritten);
  }
});
Deno.test("HTTP 公网图片能用于单文件，本地地址与敏感片段不会外带", () => {
  const snapshot = fixture();
  snapshot.assets.push({
    id: 4,
    kind: "image",
    label: "公开 HTTP",
    access: "blocked",
    publicHref: "http://images.example.org/public.png",
  });
  snapshot.assets.push({
    id: 5,
    kind: "image",
    label: "本机",
    access: "blocked",
    publicHref: "http://127.0.0.1/private.png",
  });
  snapshot.blocks.push({
    id: 19,
    parent: 4,
    kind: "paragraph",
    run: [{ kind: "image", text: "公开 HTTP", assetId: 4 }, {
      kind: "image",
      text: "本机",
      assetId: 5,
    }],
  });
  const result = convert({ snapshot, selectionSpec: { kind: "page" } });
  assert(result.markdown.includes("![公开 HTTP](http://images.example.org/public.png)"));
  assert(!result.markdown.includes("![本机](http://127.0.0.1/private.png)"));
  assert(!safeHref("https://docs.example.org/#%74oken=secret"));
  const zip = renderParts(result.parts, {
    1: { status: "excluded" },
    2: { status: "excluded" },
    3: { status: "failed" },
    4: { status: "failed" },
    5: { status: "failed" },
  });
  assert(!zip.includes("![公开 HTTP](http://images.example.org/public.png)"));
});
Deno.test("模板标签按纯文本验证，YAML 数组安全往返且空标签不输出", () => {
  const tags = [" 文档 ", "a: b", '带"引号', "甲 & 乙", "x < y", "2026", "😀"];
  const normalized = normalizeTemplate({ tags, yamlFields: ["tags", "date"] });
  eq(normalized.tags, ["文档", "a: b", '带"引号', "甲 & 乙", "x < y", "2026", "😀"]);
  const output = convert({ snapshot: fixture(), template: normalized }).markdown;
  const header = output.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
  assert(header && !header.includes("<") && !header.includes("&"));
  const yaml = parseDocument(header);
  eq(yaml.errors.length, 0);
  const fields = yaml.toJS();
  eq(fields.tags, normalized.tags);
  eq(fields.date, formatLocalDate());
  assert(
    !convert({ snapshot: fixture(), template: { yamlFields: ["tags"] } }).markdown.startsWith(
      "---\n",
    ),
  );
  eq(normalizeTemplate({ tags: ["😀".repeat(64)] }).tags[0], "😀".repeat(64));
  for (
    const tags of [
      [""],
      [" \t "],
      ["a\nb"],
      ["a".repeat(65)],
      Array(21).fill("x"),
      [3],
      ["{{title}}"],
      ["${path}"],
      ["<script>"],
      {},
    ]
  ) {
    fails(() => normalizeTemplate({ tags }), "INVALID_TEMPLATE");
  }
});
Deno.test("导出日期使用所在时区的本地日历", async () => {
  const code =
    `import { formatLocalDate } from './pages/tools/markdown/serialize.js'; console.log(formatLocalDate(new Date('2026-12-31T12:30:00Z')));`;
  async function inZone(zone) {
    const result = await new Deno.Command(Deno.execPath(), {
      args: ["eval", code],
      env: { TZ: zone },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
  }
  eq(await inZone("Pacific/Kiritimati"), "2027-01-01");
  eq(await inZone("Pacific/Honolulu"), "2026-12-31");
});
Deno.test("拆分附件签名不进入 Markdown、ZIP、预览、目录、差异或 CSV，代码和正文保持原样", () => {
  const secret = "SYNTHETICSECRET";
  const target = `https://files.example.org/file.pdf?X-Amz-Signature=${secret}&X-Amz-Expires=60`;
  const splitAt = target.indexOf("Signature") + 4;
  const split = [target.slice(0, splitAt), target.slice(splitAt)];
  const imageAlt = `https://files.example.org/i.png?sig=${secret}&expires=60`;
  const snapshot = {
    version: 1,
    scope: "page",
    warnings: [],
    assets: [
      { id: 1, kind: "attachment", label: "下载", access: "temporary" },
      { id: 2, kind: "image", label: imageAlt, access: "temporary" },
    ],
    blocks: [
      { id: 1, parent: null, kind: "group", attrs: { role: "group" } },
      {
        id: 2,
        parent: 1,
        kind: "heading",
        level: 2,
        run: split.map((text) => ({ kind: "link", text, assetId: 1 })),
      },
      {
        id: 3,
        parent: 1,
        kind: "table",
        rows: [[{
          header: false,
          rowSpan: 1,
          colSpan: 1,
          run: split.map((text) => ({ kind: "link", text, assetId: 1 })),
        }], [{
          header: false,
          rowSpan: 1,
          colSpan: 1,
          run: [{ kind: "image", text: imageAlt, assetId: 2 }],
        }]],
      },
      { id: 4, parent: 1, kind: "code", text: target },
      {
        id: 5,
        parent: 1,
        kind: "paragraph",
        run: [{ kind: "text", text: "普通正文保留 " + target }],
      },
    ],
  };
  const result = convert({ snapshot, selectionSpec: { kind: "page" } });
  const assetParts = result.parts.filter((part) => typeof part !== "string");
  assert(assetParts.length > 0 && !JSON.stringify(assetParts).includes(secret));
  assert(
    !JSON.stringify(result.previewBlocks.filter((block) => [2, 3].includes(block.id))).includes(
      secret,
    ),
  );
  assert(!JSON.stringify(result.outline).includes(secret));
  assert(result.markdown.includes(target), "代码块的地址必须保持原样");
  assert(result.markdown.includes("普通正文保留"), "无关正文必须保留");
  assert(result.previewBlocks.find((block) => block.id === 4).text === target);
  const table = convert({ snapshot, selectionSpec: { kind: "table", blockId: 3 } });
  assert(!table.tableData.csv.includes(secret) && !table.tableData.tsv.includes(secret));
  assert(!JSON.stringify(table.diff.find((item) => item.blockId === 2)).includes(secret));
  assert(JSON.stringify(table.diff.find((item) => item.blockId === 4)).includes(secret));
  for (const status of ["saved", "failed", "excluded"]) {
    const rewrite = {
      1: { status, ...(status === "saved" ? { path: "./assets/file-0001.pdf" } : {}) },
    };
    const rawParts = split.map((label) => ({
      type: "asset",
      id: 1,
      kind: "attachment",
      label,
      access: "temporary",
    }));
    assert(!renderParts(rawParts, rewrite).includes(secret), "ZIP " + status + " 标签泄漏");
  }
  assert(!safeHref("https://files.example.org/#x=1&token=SYNTHETICSECRET"));
});

Deno.test("普通文本中的 Markdown 标记和跨节点编号保持原意", () => {
  const snapshot = {
    version: 1,
    scope: "selection",
    warnings: [],
    assets: [],
    blocks: [
      {
        id: 1,
        parent: null,
        kind: "paragraph",
        run: [t("~~普通文字~~ &copy; !"), {
          kind: "link",
          text: "链接",
          href: "https://docs.example.org/page",
        }],
      },
      { id: 2, parent: null, kind: "paragraph", run: [t("~~~ 不应成为代码围栏")] },
      { id: 3, parent: null, kind: "paragraph", run: [t("1"), t(". 不应成为列表")] },
    ],
  };
  const { markdown } = convert({ snapshot });
  const dom = new JSDOM("<div id='preview'></div>");
  try {
    const root = dom.window.document.querySelector("#preview");
    assert(renderEditedMarkdown(root, markdown).ok);
    eq(root.querySelectorAll("p").length, 3);
    eq(root.querySelectorAll("s, pre, ol, .md-preview-image").length, 0);
    eq(root.querySelector("p").textContent, "~~普通文字~~ &copy; !链接");
    assert(root.querySelector(".md-preview-link")?.textContent === "链接");
    assert(markdown.includes("1\\. 不应成为列表"));
  } finally {
    dom.window.close();
  }
});

Deno.test("纯空格行内代码和带边缘空格的粗体保持内容", () => {
  const snapshot = {
    version: 1,
    scope: "selection",
    warnings: [],
    assets: [],
    blocks: [{
      id: 1,
      parent: null,
      kind: "paragraph",
      run: [t("代码"), { kind: "code", text: "   " }, t("前 "), {
        kind: "text",
        text: " 粗体 ",
        marks: ["bold"],
      }, t("后")],
    }],
  };
  const { markdown } = convert({ snapshot });
  assert(markdown.includes("`   `"), markdown);
  assert(markdown.includes("前 **粗体** 后"), markdown);
  const dom = new JSDOM("<div id='preview'></div>");
  try {
    const root = dom.window.document.querySelector("#preview");
    assert(renderEditedMarkdown(root, markdown).ok);
    eq(root.querySelector("code")?.textContent, "   ");
    eq(root.querySelector("strong")?.textContent, "粗体");
  } finally {
    dom.window.close();
  }
});

Deno.test("含 Unicode 行分隔符或仅空格的强调文本不会丢失或报错", () => {
  const snapshot = {
    version: 1,
    scope: "selection",
    warnings: [],
    assets: [],
    blocks: [{
      id: 1,
      parent: null,
      kind: "paragraph",
      run: [
        { kind: "text", text: "多\u2028行\u2029文字", marks: ["bold"] },
        { kind: "text", text: " ", marks: ["italic"] },
        t("尾"),
      ],
    }],
  };
  eq(convert({ snapshot }).markdown, "**多\u2028行\u2029文字** 尾\n");
});

Deno.test("链接包住图片时分别保留外链和原图，失败时不生成嵌套链接", () => {
  const snapshot = {
    version: 1,
    scope: "selection",
    warnings: [],
    assets: [{
      id: 1,
      kind: "image",
      label: "图",
      access: "public",
      publicHref: "https://cdn.example.com/a.png",
    }],
    blocks: [{
      id: 1,
      parent: null,
      kind: "paragraph",
      run: [t("提示!"), {
        kind: "image",
        text: "图",
        assetId: 1,
        href: "https://docs.example.com/details",
      }],
    }],
  };
  const result = convert({ snapshot });
  eq(
    result.markdown,
    "提示\\![![图](https://cdn.example.com/a.png)](https://docs.example.com/details)\n",
  );
  eq(result.usedAssetIds, [1]);
  eq(result.parts.filter((part) => typeof part !== "string").length, 1);
  const saved = renderParts(result.parts, { 1: { status: "saved", path: "./assets/a.png" } });
  assert(saved.includes("[![图](./assets/a.png)](https://docs.example.com/details)"), saved);
  const failed = renderParts(result.parts, { 1: { status: "failed" } });
  assert(
    failed.includes(
      "[[图片未保存：图]](https://docs.example.com/details) ([原链接](https://cdn.example.com/a.png))",
    ),
    failed,
  );

  const tracker = createEditedDraftTracker(result, "page");
  const oldHref = "https://docs.example.com/details";
  const nextHref = "https://docs.example.com/other(review)";
  const start = result.markdown.indexOf(oldHref);
  tracker.beforeInput({
    start,
    end: start + oldHref.length,
    inputType: "insertReplacementText",
    value: result.markdown,
  });
  const draft = result.markdown.replace(oldHref, nextHref);
  tracker.input(draft);
  const prepared = prepareEditedDocument({
    itemId: "page",
    result,
    draft,
    draftProvenance: tracker.snapshot(),
  }, "zh_CN");
  eq(prepared.result.usedAssetIds, [1]);
  const editedFailure = renderParts(prepared.result.parts, { 1: { status: "failed" } });
  assert(editedFailure.includes(`](${nextHref}) ([原链接](`), editedFailure);
});

Deno.test("自选区域保留有序列表原来的起始号及不连续编号", () => {
  const snapshot = {
    version: 1,
    scope: "page",
    warnings: [],
    assets: [],
    blocks: [
      { id: 1, parent: null, kind: "list", attrs: { ordered: true, start: 1 } },
      { id: 2, parent: 1, kind: "item" },
      { id: 3, parent: 2, kind: "paragraph", run: [t("第一项")] },
      { id: 4, parent: 1, kind: "item" },
      { id: 5, parent: 4, kind: "paragraph", run: [t("第二项")] },
      { id: 6, parent: 1, kind: "item" },
      { id: 7, parent: 6, kind: "paragraph", run: [t("第三项")] },
      { id: 8, parent: 1, kind: "item" },
      { id: 9, parent: 8, kind: "paragraph", run: [t("第四项")] },
    ],
  };
  const region = (includeIds) =>
    convert({
      snapshot,
      selectionSpec: { kind: "region", includeIds },
    }).markdown;
  eq(region([4, 6]), "2. 第二项\n3. 第三项\n");
  eq(region([4, 8]), "2. 第二项\n4) 第四项\n");
  eq(convert({ snapshot }).markdown, "1. 第一项\n2. 第二项\n3. 第三项\n4. 第四项\n");

  snapshot.blocks[4].run = [t("  ")];
  eq(convert({ snapshot }).markdown, "1. 第一项\n2. 第三项\n3. 第四项\n");

  const wrapped = {
    ...snapshot,
    blocks: [
      { id: 1, parent: null, kind: "list", attrs: { ordered: true } },
      { id: 2, parent: 1, kind: "group", attrs: { role: "group", ruleIds: "r" } },
      { id: 3, parent: 2, kind: "item" },
      { id: 4, parent: 3, kind: "paragraph", run: [t("第一项")] },
      { id: 5, parent: 1, kind: "group", attrs: { role: "group", ruleIds: "r" } },
      { id: 6, parent: 5, kind: "item" },
      { id: 7, parent: 6, kind: "paragraph", run: [t("第二项")] },
    ],
  };
  eq(
    convert({
      snapshot: wrapped,
      selectionSpec: { kind: "region", includeIds: [6] },
    }).markdown,
    "2. 第二项\n",
  );
});
