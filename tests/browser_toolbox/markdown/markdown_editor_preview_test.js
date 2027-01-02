// SPDX-License-Identifier: GPL-3.0-or-later
import { JSDOM, ResourceLoader } from "jsdom";
import puppeteer from "npm:puppeteer";
import { renderEditedMarkdown } from "../../../pages/tools/markdown/editor_preview.js";
import {
  createEditedDraftTracker,
  markPreviewImages,
  prepareEditedDocument,
} from "../../../pages/tools/markdown/edited_archive.js";
import { convertSnapshot, renderParts } from "../../../pages/tools/markdown/serialize.js";

function assert(value, message = "断言失败") {
  if (!value) throw new Error(message);
}
function withDocument(run) {
  const attempts = [];
  class Loader extends ResourceLoader {
    fetch(url) {
      attempts.push(url);
      return null;
    }
  }
  const dom = new JSDOM("<div id='preview'></div>", {
    url: "https://extension.example/",
    resources: new Loader(),
    runScripts: "dangerously",
  });
  try {
    return run(dom.window.document.getElementById("preview"), dom, attempts);
  } finally {
    dom.window.close();
  }
}

Deno.test("阅读预览仅在普通文本解码一次实体，保留代码与转义字面量", () =>
  withDocument((root, _dom, attempts) => {
    const markdown = [
      "> Sample ABC &amp; ABC &lt; XYZ &gt; 0",
      "",
      "**&quot;示例&#39;** [&#x4E2D;](https://example.com/)",
      "",
      "&amp;lt; \\&lt; &unknown; &#xD800; &#1114112; &amp",
      "",
      "&lt;img src=x&gt; &#42;&#42;仅文字&#42;&#42;",
      "",
      "`&lt; &amp;`",
      "",
      "```",
      "&gt; &#x41;",
      "```",
    ].join("\n");
    assert(renderEditedMarkdown(root, markdown).ok);
    assert(root.querySelector("blockquote p")?.textContent === "Sample ABC & ABC < XYZ > 0");
    assert(root.querySelector("strong")?.textContent === "\"示例'");
    assert(root.querySelector(".md-preview-link")?.textContent === "中");
    assert(root.textContent.includes("&lt; &lt; &unknown; &#xD800; &#1114112; &amp"));
    assert(root.textContent.includes("<img src=x> **仅文字**"));
    assert(root.querySelector("p code")?.textContent === "&lt; &amp;");
    assert(root.querySelector("pre code")?.textContent.trim() === "&gt; &#x41;");
    assert(!root.querySelector("img") && attempts.length === 0);
  }));

Deno.test("空草稿与常用结构可预览，代码保持字面内容", () =>
  withDocument((root) => {
    const statuses = [];
    const blank = renderEditedMarkdown(root, "", { onStatus: (value) => statuses.push(value) });
    assert(blank.ok && blank.blocks === 0 && root.childNodes.length === 0);
    const markdown = [
      "# 示例标题",
      "",
      "段落包含 **粗体**、*斜体*、***粗斜体***、~~删除线~~ 和 `![原样](https://x.test/a)`。",
      "",
      "> 引用一行",
      "> 第二行",
      "",
      "3. [x] 已完成",
      "   - 子项目",
      "   - [ ] 未完成",
      "4. 第二项",
      "",
      "| 字段 | 内容 |",
      "| --- | --- |",
      "| 前导零 | 001 |",
      "| 分隔符 | A\\|B |",
      "",
      "````js",
      "  const marker = '```';",
      "  ![不可解析](https://x.test/a)",
      "````",
    ].join("\n");
    const result = renderEditedMarkdown(root, markdown, {
      t: () => "图片",
      onStatus: (value) => statuses.push(value),
    });
    assert(result.ok && result.blocks > 0);
    assert(root.querySelector("h1")?.textContent === "示例标题");
    assert(root.querySelector("strong")?.textContent === "粗体");
    assert(root.querySelector("em")?.textContent === "斜体");
    assert(root.querySelector("strong > em")?.textContent === "粗斜体");
    assert(root.querySelector("s")?.textContent === "删除线");
    assert(root.querySelector("blockquote")?.textContent.includes("引用一行"));
    assert(root.querySelector("ol")?.start === 3);
    assert(root.querySelector("ol > li > ul > li")?.textContent.includes("子项目"));
    assert(root.textContent.includes("☑ 已完成") && root.textContent.includes("☐ 未完成"));
    assert(root.querySelector("table tbody tr:first-child td:nth-child(2)")?.textContent === "001");
    assert(
      root.querySelector("table tbody tr:nth-child(2) td:nth-child(2)")?.textContent === "A|B",
    );
    assert(root.querySelector("p code")?.textContent === "![原样](https://x.test/a)");
    assert(root.querySelector("pre code")?.textContent.includes("  ![不可解析](https://x.test/a)"));
    assert(statuses.length === 2 && statuses.every((status) => status.ok));
  }));

Deno.test("活动 HTML、图片和链接只作为文字展示，绝不创建资源属性", () =>
  withDocument((root, dom, attempts) => {
    const text = [
      "<script>globalThis.__ran = true</script>",
      '<img src="https://tracker.example/a" onerror="alert(1)">',
      '<iframe src="https://tracker.example/frame"></iframe>',
      "",
      '![<b>封面</b>](https://tracker.example/image.png "标题")',
      "![方括号\\]测试](https://tracker.example/image.png)",
      "[打开](javascript:alert(1)) 和 [引用链接][id] 和 ![引用图][id]",
      "",
      "[id]: https://tracker.example/destination",
    ].join("\n");
    const result = renderEditedMarkdown(root, text, {
      t: (key) => key === "toolMarkdownImage" ? "图片占位" : key,
    });
    assert(result.ok);
    assert(root.textContent.includes("<script>globalThis.__ran = true</script>"));
    assert(root.textContent.includes("图片占位: <b>封面</b>"));
    assert(root.textContent.includes("打开") && root.textContent.includes("引用链接"));
    assert(root.querySelectorAll(".md-preview-image").length === 3);
    assert(root.textContent.includes("图片占位: 方括号]测试"));
    assert(
      !root.querySelector(
        "script, img, iframe, object, embed, svg, a, [src], [href], [srcset], [onerror], [style*='url']",
      ),
    );
    assert(!dom.window.__ran && attempts.length === 0);
  }));

Deno.test("预览仅显示由工作台解析的本地图片，保持文字顺序并拒绝远程地址", () =>
  withDocument((root) => {
    const input =
      "前 ![原图](https://cdn.example.com/a.png) 后 [图片不可外带：内嵌图] 和 ![未授权](https://other.example.com/b.png)";
    const urls = new Map([
      ["![原图](https://cdn.example.com/a.png)", "blob:https://extension.example/local-image"],
      ["[图片不可外带：内嵌图]", "blob:https://extension.example/local-data"],
      ["![未授权](https://other.example.com/b.png)", "https://other.example.com/b.png"],
    ]);
    const result = renderEditedMarkdown(root, input, {
      t: () => "图片",
      resolveImage: (token) => urls.get(token),
    });
    const images = [...root.querySelectorAll("img")];
    assert(result.ok && images.length === 2);
    assert(images.every((image) => image.src.startsWith("blob:")));
    assert(images[0].alt === "原图");
    assert(root.textContent.startsWith("前 ") && root.textContent.includes(" 后 "));
    assert(root.textContent.includes("图片: 未授权"));
  }));

Deno.test("外链包裹的来源图片和临时图片可预览，手写图片仍保留占位", () =>
  withDocument((root, _dom, attempts) => {
    const token = renderParts([{
      type: "asset",
      id: 1,
      kind: "image",
      label: "原图[中]*_#\\",
      href: "https://cdn.example.com/a.png",
      access: "public",
      locale: "zh_CN",
    }]);
    const temporary = "![](btb-preview-1)";
    const input = `前 [${token}](https://link.example.com/a) 中 ` +
      `[${temporary}](https://link.example.com/b) ` +
      "[![手写\\*图](https://other.example.com/x.png)](https://other.example.com/) " +
      "[普通链接](https://other.example.com/) 后";
    const seen = [];
    const result = renderEditedMarkdown(root, input, {
      t: () => "图片",
      resolveImage: (value) => {
        seen.push(value);
        if (value === token) return "blob:https://extension.example/source";
        if (value === temporary) {
          return { src: "blob:https://extension.example/temporary", alt: "可信原图" };
        }
        return null;
      },
    });
    const images = [...root.querySelectorAll("img")];
    assert(result.ok && images.length === 2);
    assert(images[0].alt === "原图[中]*_#\\" && images[1].alt === "可信原图");
    assert(images.every((image) => image.closest(".md-preview-link")));
    assert(seen.includes(token) && seen.includes(temporary));
    assert(root.textContent.includes("图片: 手写*图") && root.textContent.includes("普通链接"));
    assert(root.textContent.startsWith("前 ") && root.textContent.endsWith(" 后"));
    assert(!root.querySelector("a, [href]") && attempts.length === 0);
  }));

Deno.test("网页转换出的链接图片与手写链接图片混排时只展示来源图片", () =>
  withDocument((root, _dom, attempts) => {
    const result = convertSnapshot({
      locale: "zh_CN",
      snapshot: {
        version: 1,
        scope: "selection",
        warnings: [],
        assets: [{
          id: 1,
          kind: "image",
          label: "原图[一]*",
          access: "public",
          publicHref: "https://cdn.example.com/a.png",
        }],
        blocks: [{
          id: 1,
          parent: null,
          kind: "paragraph",
          run: [{
            kind: "image",
            text: "原图[一]*",
            assetId: 1,
            href: "https://docs.example.com/details",
          }],
        }],
      },
    });
    const part = result.parts.find((value) => typeof value !== "string" && value.kind === "image");
    const token = renderParts([part]);
    assert(result.markdown.includes(`[${token}](https://docs.example.com/details)`));
    const text = result.markdown +
      "\n[![手写](https://hand.example.com/b.png)](https://hand.example.com/)";
    const rendered = renderEditedMarkdown(root, text, {
      t: () => "图片",
      resolveImage: (value) => value === token ? "blob:https://extension.example/source" : null,
    });
    assert(rendered.ok && root.querySelectorAll("img").length === 1);
    assert(root.querySelector(".md-preview-link img")?.alt === "原图[一]*");
    assert(root.textContent.includes("图片: 手写"));
    assert(!root.querySelector("a, [href]") && attempts.length === 0);

    const tracker = createEditedDraftTracker(result, 1);
    const inserted = result.markdown.trim() + "\n\n";
    tracker.beforeInput({ start: 0, end: 0, inputType: "insertText", value: result.markdown });
    const draft = inserted + result.markdown;
    tracker.input(draft);
    const prepared = prepareEditedDocument({
      result,
      itemId: 1,
      draft,
      draftProvenance: tracker.snapshot(),
    }, "zh_CN");
    const marked = markPreviewImages(
      prepared,
      new Map([[1, "blob:https://extension.example/source"]]),
    );
    assert(
      renderEditedMarkdown(root, marked.text, {
        t: () => "图片",
        resolveImage: marked.resolveImage,
      }).ok,
    );
    const blocks = root.querySelectorAll(".md-preview-block");
    assert(blocks.length === 2 && blocks[0].querySelector(".md-preview-image"));
    assert(blocks[1].querySelector(".md-preview-link img")?.alt === "原图[一]*");
    assert(root.querySelectorAll("img").length === 1 && !marked.hasMarker(root.textContent));
    assert(!root.querySelector("a, [href]") && attempts.length === 0);
  }));

Deno.test("表格中的行内代码正确还原转换器转义的竖线和反斜杠", () =>
  withDocument((root) => {
    const cell = (kind, text, header = false) => ({
      header,
      rowSpan: 1,
      colSpan: 1,
      run: [{ kind, text }],
    });
    const snapshot = {
      version: 1,
      scope: "page",
      title: "示例",
      source: "https://docs.example/a",
      warnings: [],
      assets: [],
      blocks: [{
        id: 1,
        parent: null,
        kind: "table",
        rows: [
          [cell("text", "标题", true)],
          [cell("code", "a|b")],
          [cell("code", "c\\|d")],
        ],
      }],
    };
    const converted = convertSnapshot({
      snapshot,
      selectionSpec: { kind: "page" },
      template: { includeTitle: false, includeSource: false },
    });
    assert(renderEditedMarkdown(root, converted.markdown).ok);
    const values = [...root.querySelectorAll("table code")].map((code) => code.textContent);
    assert(JSON.stringify(values) === JSON.stringify(["a|b", "c\\|d"]));
    assert(renderEditedMarkdown(root, "| 表头 |\n| --- |\n| **`a\\|b`** |\n\n`c\\|d`").ok);
    assert(root.querySelector("table strong code")?.textContent === "a|b");
    assert(root.querySelector("p code")?.textContent === "c\\|d");
  }));

Deno.test("表格末尾的转义分隔符和反斜杠不会产生多余列", () =>
  withDocument((root) => {
    const cases = [
      { line: "| 末\\\\|", text: "末\\" },
      { line: "| 末\\|", text: "末|" },
      { line: "| 一 | 多余 |", text: "一" },
    ];
    for (const { line, text } of cases) {
      assert(renderEditedMarkdown(root, `| 标题 |\n| --- |\n${line}`).ok);
      const cells = root.querySelectorAll("tbody td");
      assert(cells.length === 1 && cells[0].textContent === text);
    }
  }));

Deno.test("行末成对反斜杠与真正的硬换行分别呈现", () =>
  withDocument((root) => {
    assert(renderEditedMarkdown(root, "尾" + "\\".repeat(2) + "\n后").ok);
    assert(!root.querySelector("br") && root.querySelector("p")?.textContent === "尾\\ 后");
    assert(renderEditedMarkdown(root, "尾" + "\\".repeat(3) + "\n后").ok);
    assert(root.querySelectorAll("br").length === 1);
    assert(root.querySelector("p")?.textContent === "尾\\后");
    assert(renderEditedMarkdown(root, "前  \n后").ok && root.querySelectorAll("br").length === 1);
    assert(renderEditedMarkdown(root, "末尾\\").ok);
    assert(root.querySelector("p")?.textContent === "末尾\\");
    assert(renderEditedMarkdown(root, "末尾\\\n").ok && root.querySelectorAll("br").length === 1);
  }));

Deno.test("带空格的分隔线优先于列表，普通列表仍可显示", () =>
  withDocument((root) => {
    assert(renderEditedMarkdown(root, "* * *\n\n- - -\n\n_ _ _\n\n* 甲\n* 乙").ok);
    assert(root.querySelectorAll("hr").length === 3);
    assert(root.querySelectorAll("ul > li").length === 2);
    assert(renderEditedMarkdown(root, "* 甲\n* * *\n* 乙").ok);
    assert(root.querySelectorAll("hr").length === 1);
    assert(root.querySelectorAll("ul").length === 2);
  }));

Deno.test("不同列表分隔符保留独立序号，连续序号仍归为同一列表", () =>
  withDocument((root) => {
    const markdown = "3. 三\n4. 四\n9) 九\n10) 十\n13. 十三\n\n- 甲\n+ 乙";
    assert(renderEditedMarkdown(root, markdown).ok);
    const ordered = [...root.querySelectorAll("ol")];
    assert(JSON.stringify(ordered.map((list) => list.start)) === JSON.stringify([3, 9, 13]));
    assert(
      JSON.stringify(ordered.map((list) => list.children.length)) ===
        JSON.stringify([2, 2, 1]),
    );
    assert(root.querySelectorAll("ul").length === 2);

    const snapshot = {
      version: 1,
      scope: "page",
      warnings: [],
      assets: [],
      blocks: [
        { id: 1, parent: null, kind: "list", attrs: { ordered: true, start: 1 } },
        { id: 2, parent: 1, kind: "item" },
        { id: 3, parent: 2, kind: "paragraph", run: [{ kind: "text", text: "第一项" }] },
        { id: 4, parent: 1, kind: "item" },
        { id: 5, parent: 4, kind: "paragraph", run: [{ kind: "text", text: "第二项" }] },
        { id: 6, parent: 1, kind: "item" },
        { id: 7, parent: 6, kind: "paragraph", run: [{ kind: "text", text: "第三项" }] },
        { id: 8, parent: 1, kind: "item" },
        { id: 9, parent: 8, kind: "paragraph", run: [{ kind: "text", text: "第四项" }] },
      ],
    };
    const converted = convertSnapshot({
      snapshot,
      selectionSpec: { kind: "region", includeIds: [4, 8] },
    });
    assert(renderEditedMarkdown(root, converted.markdown).ok);
    const selected = [...root.querySelectorAll("ol")];
    assert(JSON.stringify(selected.map((list) => list.start)) === JSON.stringify([2, 4]));
    assert(
      JSON.stringify(selected.map((list) => list.textContent)) ===
        JSON.stringify(["第二项", "第四项"]),
    );
  }));

Deno.test("代码块语言来自实际围栏，不受内部短围栏或引用影响", () =>
  withDocument((root) => {
    const markdown = [
      "````js 标题",
      "```伪围栏",
      "内容",
      "````",
      "",
      "```python",
      "print(1)",
      "```",
      "",
      "> ```shell",
      "> echo hi",
      "> ```",
      "",
      "~~~C++",
      "示例",
      "~~~",
      "",
      "```<script>",
      "字面内容",
      "```",
      "",
      "```" + "x".repeat(33),
      "过长标记",
      "```",
    ].join("\n");
    assert(renderEditedMarkdown(root, markdown).ok);
    const code = [...root.querySelectorAll("pre")];
    assert(
      JSON.stringify(code.map((pre) => pre.dataset.language)) ===
        JSON.stringify(["js", "python", "shell", "C++", "", ""]),
    );
    assert(code[0].textContent.includes("```伪围栏"));
    assert(code[2].closest("blockquote") && !root.querySelector("script"));
  }));

Deno.test("超限与异常输入不会留下旧预览，编辑器可以读取明确状态", () =>
  withDocument((root) => {
    const statuses = [];
    assert(renderEditedMarkdown(root, "# 旧内容").ok);
    const oversize = renderEditedMarkdown(root, "中".repeat(700000), {
      onStatus: (value) => statuses.push(value),
    });
    assert(!oversize.ok && oversize.code === "LIMIT_EXCEEDED" && root.childNodes.length === 0);
    const manyLines = renderEditedMarkdown(root, "a\n".repeat(20001), {
      onStatus: (value) => statuses.push(value),
    });
    assert(!manyLines.ok && manyLines.code === "LIMIT_EXCEEDED" && root.childNodes.length === 0);
    const invalid = renderEditedMarkdown(root, null, { onStatus: (value) => statuses.push(value) });
    assert(!invalid.ok && invalid.code === "INVALID_INPUT");
    assert(statuses.length === 3 && statuses[0].blocks === 0);
    assert(renderEditedMarkdown(root, "# 恢复").ok && root.textContent.includes("恢复"));
  }));

Deno.test("恶意未闭合标记按复杂度预算停止，不产生半份预览", () =>
  withDocument((root) => {
    const started = performance.now();
    const result = renderEditedMarkdown(root, "[".repeat(10000));
    assert(!result.ok && result.code === "LIMIT_EXCEEDED");
    assert(root.childNodes.length === 0 && performance.now() - started < 3000);
  }));

Deno.test({
  name: "真实无头浏览器预览编辑草稿不加载图片、链接或原始 HTML",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const source = await Deno.readTextFile("pages/tools/markdown/editor_preview.js");
    const profile = await Deno.makeTempDir({ prefix: "markdown-editor-preview-" });
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/editor_preview.js") {
        return new Response(source, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      }
      return new Response("<!doctype html><meta charset='utf-8'><main id='preview'></main>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });
    const origin = `http://127.0.0.1:${server.addr.port}`;
    const blocked = [];
    let browser;
    try {
      browser = await puppeteer.launch({
        executablePath: Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath(),
        headless: true,
        userDataDir: profile,
        args: [
          "--disable-background-networking",
          "--disable-component-update",
          "--no-proxy-server",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ],
      });
      const page = await browser.newPage();
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        if (request.url().startsWith(origin + "/")) void request.continue();
        else {
          blocked.push(request.url());
          void request.abort();
        }
      });
      await page.goto(origin + "/");
      const state = await page.evaluate(async () => {
        const { renderEditedMarkdown } = await import("/editor_preview.js");
        const text =
          "# 标题\n\n![远图](https://tracker.example.com/x.png) [链接](https://tracker.example.com/y)\n\n<img src='https://tracker.example.com/z' onerror='globalThis.failed=true'>\n\n```\n![代码](https://tracker.example.com/code.png)\n```";
        const root = document.getElementById("preview");
        const result = renderEditedMarkdown(root, text, { t: () => "图片" });
        await new Promise((resolve) => setTimeout(resolve, 100));
        return {
          result,
          text: root.textContent,
          dangerous:
            root.querySelectorAll("img, iframe, object, a, [src], [href], [onerror]").length,
          ran: globalThis.failed === true,
        };
      });
      assert(
        state.result.ok && state.text.includes("图片: 远图") && state.text.includes("![代码]"),
      );
      assert(state.dangerous === 0 && !state.ran && blocked.length === 0);
    } finally {
      await browser?.close().catch(() => {});
      await server.shutdown();
      await Deno.remove(profile, { recursive: true }).catch(() => {});
    }
  },
});
