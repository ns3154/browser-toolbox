// SPDX-License-Identifier: GPL-3.0-or-later
// 使用独立无头浏览器验证真实 Range、只读采集与原页图片边界。
import puppeteer from "npm:puppeteer";

const readerSource = await Deno.readTextFile(
  new URL("../../content_scripts/browser_toolbox/markdown_reader.js", import.meta.url),
);
const imagesSource = await Deno.readTextFile(
  new URL("../../content_scripts/browser_toolbox/markdown_images.js", import.meta.url),
);
const contractSource = await Deno.readTextFile(
  new URL("../../lib/browser_toolbox/tools/markdown_contract.js", import.meta.url),
);
const assert = (value, message) => {
  if (!value) throw new Error(message);
};

Deno.test({
  name: "网页读取器在独立无头浏览器中保留边界、结构和资源限制",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const userDataDir = await Deno.makeTempDir({ prefix: "markdown-reader-headless-" });
    const browser = await puppeteer.launch({
      executablePath: Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath(),
      headless: true,
      userDataDir,
      args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
    });
    let requests = 0;
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      requests++;
      request.abort();
    });
    try {
      await page.setContent(
        `<!doctype html><title>示例</title><base href="https://example.com/docs/">
        <nav>导航</nav><article id="article" class="entry"><h1>标题</h1>
        <p id="first">边界外左 <a href="manual.pdf">前半选中后半</a> 边界外右</p>
        <p><b>粗体</b> <em>斜体</em> <a href="https://example.com/?token=secret">秘密链接</a> <a href="https://example.com/#x=1&amp;token=fragmentSecret">片段秘密</a></p>
        <pre><code class="language-js">  const x = \`\`\`;\n\n  x();\n</code></pre>
        <ol start="3"><li>一<ul><li>二</li></ul></li></ol>
        <table><tr><th>字段</th><th>编号</th></tr><tr><td rowspan="2">合并</td><td>001</td></tr><tr><td>002</td></tr></table>
        <p>注释<a href="#fn:1">[1]</a> 和 <math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math></p>
        <p id="fn:1">脚注原文</p><p hidden>隐藏秘密</p><input value="表单秘密">
        <details><summary>可见摘要</summary><p>折叠内容秘密</p></details>
        <table id="outer"><tr><td>外层前<table><tr><td>嵌套文字</td><td>另一格</td></tr></table>外层后</td><td>外层二</td></tr></table>
        <p><a download href="https://example.com/file.pdf?X-Amz-Signature=SYNTHETICSECRET&amp;X-Amz-Expires=60">https://example.com/file.pdf?X-Amz-<b>Signature=SYNTHETIC</b>SECRET&amp;X-Amz-Expires=60</a>
        <img alt="https://example.com/image.png?X-Amz-Signature=IMAGESECRET&amp;X-Amz-Expires=60" src="https://example.com/image.png?X-Amz-Signature=IMAGESECRET&amp;X-Amz-Expires=60">
        <a download href="https://example.com/other.pdf?X-Amz-Signature=INNERSECRET&amp;X-Amz-Expires=60"><img alt="INNERSECRET" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="></a></p>
        <pre><code>const url = "https://example.com/?token=KEEP_CODE";</code></pre>
        <img id="pixel" alt="像素" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
        <img width="1" height="1" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
        <iframe srcdoc="&lt;p&gt;框架内秘密&lt;/p&gt;"></iframe></article>`,
      );
      await page.addScriptTag({ content: contractSource });
      await page.addScriptTag({ content: readerSource });
      await page.addScriptTag({ content: imagesSource });
      await page.waitForFunction(() => document.querySelector("#pixel").complete);
      requests = 0;
      const full = await page.evaluate(async () => {
        const marker = BrowserToolboxMarkdownReader.documentMarker({ create: true });
        const result = await BrowserToolboxMarkdownReader.capture({
          scope: "page",
          expectedDocumentMarker: marker,
          rules: [{ id: "article", selector: "article.entry" }],
        });
        const validation = BrowserToolboxMarkdownContract.validateSnapshot(
          result.snapshot,
          result.targets,
        );
        const image = await BrowserToolboxMarkdownImages.capture({
          captureId: result.captureId,
          assetId: result.snapshot.assets.find((item) => item.label === "像素").id,
          expectedDocumentMarker: marker,
        });
        return { ...result, validation, image };
      });
      assert(full.validation.ok, `合法快照未通过：${JSON.stringify(full.validation.errors)}`);
      assert(
        full.snapshot.blocks.some((block) =>
          block.kind === "group" && block.attrs?.ruleIds === "article"
        ),
        "规则没有命中",
      );
      assert(
        full.snapshot.blocks.some((block) =>
          block.kind === "code" && block.text === "  const x = ```;\n\n  x();\n" &&
          block.attrs.language === "js"
        ),
        "代码空白或语言丢失",
      );
      assert(
        full.snapshot.blocks.some((block) =>
          block.kind === "list" && block.attrs?.ordered && block.attrs.start === 3
        ),
        "有序列表起始号丢失",
      );
      assert(
        full.snapshot.blocks.some((block) =>
          block.kind === "table" && block.rows[1][0].rowSpan === 2 &&
          block.rows[1][1].run[0].text === "001"
        ),
        "表格跨度或前导零丢失",
      );
      assert(
        full.snapshot.blocks.some((block) =>
          block.kind === "footnote" && block.attrs.label === "fn:1"
        ),
        "脚注正文缺失",
      );
      assert(JSON.stringify(full.snapshot.blocks).includes("x^2"), "公式源码缺失");
      assert(
        !JSON.stringify(full.snapshot).includes("隐藏秘密") &&
          !JSON.stringify(full.snapshot).includes("表单秘密") &&
          !JSON.stringify(full.snapshot).includes("token=secret") &&
          !JSON.stringify(full.snapshot).includes("fragmentSecret") &&
          !JSON.stringify(full.snapshot).includes("框架内秘密"),
        "隐藏、表单、子页面或秘密链接泄露",
      );
      assert(
        full.snapshot.warnings.some((warning) => warning.code === "TRACKING_PIXEL_SKIPPED"),
        "未跳过无说明的跟踪小图",
      );
      assert(
        full.image.width === 1 && full.image.height === 1 && full.image.static &&
          full.image.chunks.length > 0,
        "静态图片副本失败",
      );
      assert(requests === 0, `只读采集产生了 ${requests} 个网络请求`);
      const rulePreview = await page.evaluate(async (captureId) => {
        const marker = BrowserToolboxMarkdownReader.documentMarker({ create: false });
        return await BrowserToolboxMarkdownReader.previewRules({
          captureId,
          expectedDocumentMarker: marker,
          rules: [{ id: "article", selector: "article.entry" }, {
            id: "paragraphs",
            selector: "article > p",
          }],
          excludeRuleIds: ["paragraphs"],
        });
      }, full.captureId);
      assert(
        rulePreview.rules[0].count === 1 && rulePreview.rules[0].affectedBlocks > 0 &&
          rulePreview.rules[1].count >= 2 && rulePreview.excludedBlocks > 0,
        `规则试算不正确：${JSON.stringify(rulePreview)}`,
      );
      const staleRule = await page.evaluate(async (captureId) => {
        const article = document.querySelector("#article");
        article.classList.add("changed");
        try {
          await BrowserToolboxMarkdownReader.previewRules({
            captureId,
            expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: false }),
            rules: [{ id: "a", selector: "article" }],
          });
          return "OK";
        } catch (error) {
          return error.code;
        } finally {
          article.classList.remove("changed");
        }
      }, full.captureId);
      assert(staleRule === "SOURCE_CHANGED", `变化后的区域仍可试算：${staleRule}`);
      const selected = await page.evaluate(async () => {
        const anchor = document.querySelector("#first a").firstChild;
        const range = document.createRange();
        range.setStart(anchor, 2);
        range.setEnd(anchor, 4);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const marker = BrowserToolboxMarkdownReader.documentMarker({ create: false });
        const result = await BrowserToolboxMarkdownReader.capture({
          scope: "selection",
          expectedDocumentMarker: marker,
          selectionText: selection.toString(),
        });
        return {
          ...result,
          valid:
            BrowserToolboxMarkdownContract.validateSnapshot(result.snapshot, result.targets).ok,
        };
      });
      const selectedText = selected.snapshot.blocks.flatMap((block) => block.run || []).map((
        part,
      ) => part.text).join("");
      assert(selected.valid && selectedText === "选中", `选区越界：${selectedText}`);
      assert(!("title" in selected.snapshot) && !("source" in selected.snapshot), "选区意外带来源");
      assert(
        selected.snapshot.assets.length === 1 &&
          selected.snapshot.assets[0].kind === "attachment" &&
          selected.snapshot.assets[0].label === "选中",
        "选区内附件或裁剪后的名称未绑定",
      );
      const selectionPreview = await page.evaluate(async (captureId) => {
        try {
          await BrowserToolboxMarkdownReader.previewRules({
            captureId,
            expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: false }),
            rules: [],
          });
          return "OK";
        } catch (error) {
          return error.code;
        }
      }, selected.captureId);
      assert(selectionPreview === "INVALID_OPTIONS", `选区允许了模板试算：${selectionPreview}`);
      const failures = await page.evaluate(async () => {
        const marker = BrowserToolboxMarkdownReader.documentMarker({ create: false });
        const errorOf = async (options) => {
          try {
            await BrowserToolboxMarkdownReader.capture(options);
            return "OK";
          } catch (error) {
            return error.code;
          }
        };
        const selectedPage = await errorOf({
          scope: "page",
          expectedDocumentMarker: marker,
          rejectSelection: true,
        });
        const mismatch = await errorOf({
          scope: "selection",
          expectedDocumentMarker: marker,
          selectionText: "不同内容",
        });
        const wrongDocument = await errorOf({ scope: "page", expectedDocumentMarker: "wrong" });
        const invalidRule = await errorOf({
          scope: "page",
          expectedDocumentMarker: marker,
          rules: [{ id: "a", selector: "article:has(input)" }],
        });
        const range = document.createRange();
        range.setStart(document.querySelector("#first").firstChild, 0);
        range.setEndAfter(document.querySelector("input"));
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const protectedResult = await errorOf({
          scope: "selection",
          expectedDocumentMarker: marker,
          selectionText: selection.toString(),
        });
        return { selectedPage, mismatch, wrongDocument, invalidRule, protectedResult };
      });
      assert(
        failures.selectedPage === "SELECTION_LOST" && failures.mismatch === "SELECTION_LOST" &&
          failures.wrongDocument === "SOURCE_CHANGED" && failures.invalidRule === "INVALID_RULES" &&
          failures.protectedResult === "SELECTION_LOST",
        `未拒绝无效范围：${JSON.stringify(failures)}`,
      );
      const crossParagraph = await page.evaluate(async () => {
        const container = document.createElement("section");
        const first = document.createElement("p"), last = document.createElement("p");
        first.textContent = "外左开始";
        last.textContent = "结束外右";
        container.append(first, last);
        document.body.append(container);
        const range = document.createRange();
        range.setStart(first.firstChild, 2);
        range.setEnd(last.firstChild, 2);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const result = await BrowserToolboxMarkdownReader.capture({
          scope: "selection",
          expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: false }),
          selectionText: selection.toString(),
        });
        return result.snapshot.blocks.flatMap((block) => block.run || []).map((part) => part.text)
          .join("");
      });
      assert(crossParagraph === "开始结束", `跨段落选区包含范围外文字：${crossParagraph}`);
      const partialCode = await page.evaluate(async () => {
        const text = document.querySelector("pre code").firstChild;
        const range = document.createRange();
        range.setStart(text, 2);
        range.setEnd(text, 9);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const result = await BrowserToolboxMarkdownReader.capture({
          scope: "selection",
          expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: false }),
          selectionText: selection.toString(),
        });
        return result.snapshot.blocks.find((block) => block.kind === "code");
      });
      assert(
        partialCode?.text === "const x" && partialCode.attrs.language === "js",
        `代码内选区裁剪或语言错误：${JSON.stringify(partialCode)}`,
      );
      const forged = await page.evaluate(() => {
        const snapshot = {
          version: 1,
          scope: "page",
          blocks: [{ id: 1, parent: null, kind: "group" }],
          assets: [],
          warnings: [],
        };
        const badParent = structuredClone(snapshot);
        badParent.blocks[0].parent = 99;
        const badType = structuredClone(snapshot);
        badType.blocks[0].kind = "html";
        const hiddenField = structuredClone(snapshot);
        hiddenField.blocks[0].html = "<img src=x>";
        const selectionTitle = { ...snapshot, scope: "selection", title: "标题" };
        return [badParent, badType, hiddenField, selectionTitle].every((value) =>
          !BrowserToolboxMarkdownContract.validateSnapshot(value).ok
        );
      });
      assert(forged, "契约接受了伪造结构");
      const unrelatedMutation = await page.evaluate(async () => {
        const holder = document.createElement("section");
        for (let i = 0; i < 500; i++) {
          const span = document.createElement("span");
          span.textContent = "字";
          holder.append(span);
        }
        document.body.append(holder);
        const range = document.createRange();
        range.selectNodeContents(holder);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const pending = BrowserToolboxMarkdownReader.capture({
          scope: "selection",
          expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: false }),
          selectionText: selection.toString(),
        });
        setTimeout(() => {
          document.querySelector("nav").textContent = "其他区域的动态变化";
        }, 0);
        try {
          const result = await pending;
          return result.snapshot.blocks.flatMap((block) => block.run || []).map((part) => part.text)
            .join("").length;
        } catch (error) {
          return error.code;
        }
      });
      assert(unrelatedMutation === 500, `选区外动态变化不应使采集失败：${unrelatedMutation}`);
      const mutation = await page.evaluate(async () => {
        getSelection().removeAllRanges();
        const container = document.createElement("section");
        for (let i = 0; i < 1200; i++) {
          const p = document.createElement("p");
          p.textContent = String(i);
          container.append(p);
        }
        document.body.append(container);
        const marker = BrowserToolboxMarkdownReader.documentMarker({ create: false });
        const pending = BrowserToolboxMarkdownReader.capture({
          scope: "page",
          expectedDocumentMarker: marker,
        });
        setTimeout(() => container.append(document.createElement("span")), 0);
        try {
          await pending;
          return "OK";
        } catch (error) {
          return error.code;
        }
      });
      assert(mutation === "SOURCE_CHANGED", `读取期间变更未终止：${mutation}`);
      const deep = await page.evaluate(async () => {
        document.body.replaceChildren();
        let node = document.body;
        for (let i = 0; i < 102; i++) {
          const div = document.createElement("div");
          node.append(div);
          node = div;
        }
        node.textContent = "深层内容";
        try {
          await BrowserToolboxMarkdownReader.capture({
            scope: "page",
            expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: false }),
          });
          return "OK";
        } catch (error) {
          return error.code;
        }
      });
      assert(deep === "LIMIT_EXCEEDED", `深度超限未停止：${deep}`);
      const plain = await browser.newPage();
      try {
        await plain.goto("data:text/plain,synthetic%20document");
        await plain.addScriptTag({ content: readerSource });
        const code = await plain.evaluate(async () => {
          try {
            await BrowserToolboxMarkdownReader.capture({
              scope: "page",
              expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: true }),
            });
            return "OK";
          } catch (error) {
            return error.code;
          }
        });
        assert(code === "RESTRICTED_PAGE", `非 HTML 文档未拒绝：${code}`);
      } finally {
        await plain.close();
      }
    } finally {
      await page.close();
      await browser.close();
      await Deno.remove(userDataDir, { recursive: true });
    }
  },
});
