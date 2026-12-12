// SPDX-License-Identifier: GPL-3.0-or-later
import { JSDOM, ResourceLoader } from "jsdom";
import puppeteer from "npm:puppeteer";
import { renderEditedMarkdown } from "../../pages/tools/markdown/editor_preview.js";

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
