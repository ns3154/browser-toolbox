// SPDX-License-Identifier: GPL-3.0-or-later
// 使用独立无头浏览器验证真实 Range、只读采集与原页图片边界。
import puppeteer from "npm:puppeteer";
import { JSDOM } from "jsdom";
import { convertSnapshot } from "../../../pages/tools/markdown/serialize.js";

const readerSource = await Deno.readTextFile(
  new URL("../../../content_scripts/browser_toolbox/markdown/markdown_reader.js", import.meta.url),
);
const imagesSource = await Deno.readTextFile(
  new URL("../../../content_scripts/browser_toolbox/markdown/markdown_images.js", import.meta.url),
);
const contractSource = await Deno.readTextFile(
  new URL("../../../lib/browser_toolbox/tools/markdown_contract.js", import.meta.url),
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
        <table><tr><td>式前<math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math>式后</td></tr></table>
        <p>段前<math display="block" alttext="y^2"><mi>y</mi></math>段后</p>
        <p><a href="https://example.com/details"><img alt="可点图" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="></a></p>
        <ol id="numbered" start="3"><li>列表甲</li><li>列表乙</li><li>列表丙</li></ol>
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
      const markdown = convertSnapshot({ snapshot: full.snapshot, locale: "zh_CN" }).markdown;
      assert(
        markdown.includes("式前$x^2$式后") && markdown.includes("段前$y^2$段后"),
        `公式重复或顺序错误：${markdown}`,
      );
      const linkedImage = full.snapshot.blocks.flatMap((block) => block.run || []).find((part) =>
        part.kind === "image" && part.text === "可点图"
      );
      assert(linkedImage?.href === "https://example.com/details", "图片外层链接丢失");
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
      const selectedList = await page.evaluate(async () => {
        const items = document.querySelectorAll("#numbered li");
        const range = document.createRange();
        range.setStart(items[0].firstChild, items[0].textContent.length);
        range.setEnd(items[1].firstChild, items[1].textContent.length);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return await BrowserToolboxMarkdownReader.capture({
          scope: "selection",
          expectedDocumentMarker: BrowserToolboxMarkdownReader.documentMarker({ create: false }),
          selectionText: selection.toString(),
        });
      });
      assert(
        convertSnapshot({ snapshot: selectedList.snapshot, locale: "zh_CN" }).markdown.includes(
          "4. 列表乙",
        ),
        "真实选区从上一项末尾开始时列表编号错误",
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

// 使用 DOM 模拟器验证读取器和转换器的纯逻辑，浏览器行为另由上面的专项覆盖。
async function withDomReader(html, run) {
  const dom = new JSDOM(html, { url: "https://docs.example.com/" });
  const values = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: (element) =>
      element.style ? dom.window.getComputedStyle(element) : { display: "", visibility: "" },
    getSelection: dom.window.getSelection.bind(dom.window),
    BrowserToolboxMarkdownReader: undefined,
  };
  const previous = new Map(
    Object.keys(values).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  try {
    for (const [key, value] of Object.entries(values)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const url = new URL(
      "../../../content_scripts/browser_toolbox/markdown/markdown_reader.js",
      import.meta.url,
    );
    url.searchParams.set("test", crypto.randomUUID());
    await import(url.href);
    const reader = globalThis.BrowserToolboxMarkdownReader;
    const marker = reader.documentMarker({ create: true });
    return await run(
      dom.window,
      (options = {}) =>
        reader.capture({ scope: "page", expectedDocumentMarker: marker, ...options }),
      reader,
      marker,
    );
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
}

Deno.test("网页读取器 DOM 单元：表格公式保留源码且不重复", async () => {
  await withDomReader(
    `<table><tr><td>前<math display="block"><semantics><mi>x</mi>
    <annotation encoding="application/x-tex">x^2</annotation></semantics></math>后</td></tr></table>`,
    async (_window, capture) => {
      const { snapshot } = await capture();
      const table = snapshot.blocks.find((block) => block.kind === "table");
      const run = table.rows[0][0].run;
      assert(
        run.length === 3 && run[0].text === "前" && run[1].kind === "math" &&
          run[1].text === "x^2" && run[1].source && run[2].text === "后",
        `表格公式内容错误：${JSON.stringify(run)}`,
      );
      const result = convertSnapshot({ snapshot, locale: "zh_CN" });
      assert(result.markdown.includes("前$x^2$后"), `表格公式输出错误：${result.markdown}`);
    },
  );
});

Deno.test("网页读取器 DOM 单元：跨行只占用同行组里的可见行", async () => {
  await withDomReader(
    `<table><thead><tr><th>区域</th><th>库存</th></tr></thead>
    <tbody><tr><td rowspan="0">东</td><td>10</td></tr><tr><td>20</td></tr></tbody>
    <tbody><tr><td rowspan="3">西</td><td>30</td></tr><tr><td>40</td></tr></tbody>
    <tbody><tr><td rowspan="2">南</td><td>50</td></tr><tr hidden><td>隐藏</td></tr>
    <tr><td>北</td><td>60</td></tr></tbody></table>`,
    async (_window, capture) => {
      const { snapshot } = await capture();
      const table = snapshot.blocks.find((block) => block.kind === "table");
      const { tableData, markdown } = convertSnapshot({
        snapshot,
        locale: "zh_CN",
        selectionSpec: { kind: "table", blockId: table.id },
      });
      const csv = "区域,库存\n东,10\n,20\n西,30\n,40\n南,50\n北,60";
      assert(tableData.csv === csv, `CSV 跨行错位：${tableData.csv}`);
      assert(tableData.tsv === csv.replaceAll(",", "\t"), `TSV 跨行错位：${tableData.tsv}`);
      assert(
        markdown.includes("|  | 20 |") && markdown.includes("|  | 40 |") &&
          markdown.includes("| 北 | 60 |"),
        `Markdown 跨行错位：${markdown}`,
      );
    },
  );
});

Deno.test("网页读取器 DOM 单元：延伸至行组末尾仍受展开单元格上限约束", async () => {
  await withDomReader(
    '<table><tr><td rowspan="0" colspan="1000">值</td></tr>' + "<tr></tr>".repeat(50) +
      "</table>",
    async (_window, capture) => {
      const code = await capture().then(() => "", (error) => error.code);
      assert(code === "LIMIT_EXCEEDED", `展开后的表格未触发上限：${code}`);
    },
  );
});

Deno.test("网页读取器 DOM 单元：单元格分段保留换行且不拆分行内数字", async () => {
  await withDomReader(
    `<table><tr><td>
    <p>10</p><p>20</p>
    </td><td>3<span>0</span><div>40<br></div>50</td>
    <td><ul><li>60</li><li>70</li></ul></td></tr></table>`,
    async (_window, capture) => {
      const { snapshot } = await capture();
      const table = snapshot.blocks.find((block) => block.kind === "table");
      const { tableData, markdown } = convertSnapshot({
        snapshot,
        locale: "zh_CN",
        selectionSpec: { kind: "table", blockId: table.id },
      });
      const csv = '"10\n20","30\n40\n50","60\n70"';
      assert(tableData.csv === csv, `CSV 单元格分段错误：${tableData.csv}`);
      assert(tableData.tsv === csv.replaceAll(",", "\t"), `TSV 单元格分段错误：${tableData.tsv}`);
      assert(markdown.includes("10  \n20"), `Markdown 段落数字误拼：${markdown}`);
    },
  );
});

Deno.test("网页读取器 DOM 单元：规则试算不把行内匹配误报为整段排除", async () => {
  await withDomReader(
    `<article><p>前<span class="ad">广告</span>后</p><aside class="ad"><p>侧栏</p></aside></article>`,
    async (_window, capture, reader, marker) => {
      const { captureId } = await capture();
      const preview = await reader.previewRules({
        captureId,
        expectedDocumentMarker: marker,
        rules: [{ id: "inline", selector: "span.ad" }, { id: "block", selector: "aside.ad" }],
        excludeRuleIds: ["inline"],
      });
      assert(
        preview.rules[0].count === 1 && preview.rules[0].affectedBlocks === 0 &&
          preview.excludedBlocks === 0 && preview.rules[1].count === 1 &&
          preview.rules[1].affectedBlocks > 0,
        `规则试算影响范围不正确：${JSON.stringify(preview)}`,
      );
    },
  );
});

Deno.test("网页读取器 DOM 单元：段落中的独立公式保持前后顺序", async () => {
  await withDomReader(
    `<p>前<math display="block" alttext="x^2"><mi>x</mi></math>后</p>`,
    async (_window, capture) => {
      const { snapshot } = await capture();
      const result = convertSnapshot({ snapshot, locale: "zh_CN" });
      assert(result.markdown.includes("前$x^2$后"), `段落公式错位：${result.markdown}`);
    },
  );
});

Deno.test("网页读取器 DOM 单元：选中有序列表中间项目保留编号", async () => {
  await withDomReader(
    `<ol start="3"><li>第一项</li><li>第二项</li><li>第三项</li></ol>`,
    async (window, capture) => {
      const items = window.document.querySelectorAll("li");
      const range = window.document.createRange();
      range.setStart(items[1].firstChild, 0);
      range.setEnd(items[2].firstChild, items[2].textContent.length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const { snapshot } = await capture({
        scope: "selection",
        selectionText: selection.toString(),
      });
      const result = convertSnapshot({ snapshot, locale: "zh_CN" });
      assert(
        result.markdown.includes("4. 第二项\n5. 第三项") &&
          !result.markdown.includes("第一项"),
        `选区编号或边界错误：${result.markdown}`,
      );
      range.setStart(items[0].firstChild, items[0].textContent.length);
      range.setEnd(items[1].firstChild, items[1].textContent.length);
      selection.removeAllRanges();
      selection.addRange(range);
      const boundary = await capture({
        scope: "selection",
        selectionText: selection.toString(),
      });
      const boundaryResult = convertSnapshot({ snapshot: boundary.snapshot, locale: "zh_CN" });
      assert(
        boundaryResult.markdown.includes("4. 第二项") &&
          !boundaryResult.markdown.includes("第一项"),
        `列表项末尾的选区边界导致编号错误：${boundaryResult.markdown}`,
      );
    },
  );
});

Deno.test("网页读取器 DOM 单元：清理来源及资源的私人参数，保留普通章节和图片参数", async () => {
  await withDomReader(
    `<title>文章 sample-private</title><article><p>测试内容</p>
    <img src="https://cdn.example.com/a.png?accessToken=sample-private" alt="插图 sample-private">
    <img src="https://cdn.example.com/b.png?sessionId=sample-private" alt="头像">
    <img src="https://cdn.example.com/c.png?width=320" alt="可见">
    <a href="/#/session/sample-private">账户</a>
    <a href="/#/chapter/1">章节</a></article>`,
    async (win, capture) => {
      win.history.replaceState(
        {},
        "",
        "/read?width=320&sessionId=sample-private#/session/sample-private",
      );
      for (const img of win.document.images) {
        Object.defineProperties(img, {
          complete: { value: true },
          naturalWidth: { value: 100 },
          naturalHeight: { value: 100 },
        });
      }
      const { snapshot, targets } = await capture();
      assert(snapshot.source === "https://docs.example.com/read?width=320", "来源未清理");
      assert(targets.length === 1 && targets[0].href.endsWith("?width=320"), "候选地址错误");
      assert(!JSON.stringify(snapshot).includes("sample-private"), "私人参数进入快照");
      assert(globalThis.BrowserToolboxMarkdownContract.validateSnapshot(snapshot, targets).ok);
      const { markdown } = convertSnapshot({ snapshot, locale: "zh_CN" });
      assert(!markdown.includes("sample-private") && markdown.includes("/#/chapter/1"));
      assert(markdown.includes("c.png?width=320"));
    },
  );
});

Deno.test("网页读取器 DOM 单元：网址私密参数回显时清理标题、链接文字和图片说明", async () => {
  await withDomReader(
    `<title>https://docs.example.com/?accessToken=pageSample</title>
    <article><p>普通正文</p>
    <a href="/#/session/linkSample">https://docs.example.com/#/session/<b>link</b>Sample</a>
    <a href="/#/session/privateSample">我的资料</a>
    <a href="/#/session/linkAlt"><img src="/public.png" alt="linkAlt"></a>
    <img src="/private.png#/session/imageSample" alt="图片 #/session/imageSample">
    <pre><code>const url = "?accessToken=KEEP_CODE";</code></pre></article>`,
    async (win, capture) => {
      win.history.replaceState({}, "", "/?accessToken=pageSample");
      const { snapshot } = await capture();
      const { markdown } = convertSnapshot({ snapshot, locale: "zh_CN" });
      for (const result of [JSON.stringify(snapshot), markdown]) {
        assert(!/pageSample|linkAlt|imageSample|linkSample|session\//.test(result), "参数回显");
        assert(result.includes("我的资料") && result.includes("普通正文"), "普通文字被删");
        assert(result.includes("KEEP_CODE"), "代码被改写");
      }
      win.document.title = "正常标题";
      assert((await capture()).snapshot.title === "正常标题", "正常标题被替换");
      win.history.replaceState({}, "", "/read");
      win.document.title = "https://docs.example.com/?accessToken=pageSample";
      assert(!(await capture()).snapshot.title.includes("pageSample"), "标题单独回显地址");
      win.document.title = "https://docs.example.com/session/pageSample";
      assert(!(await capture()).snapshot.title.includes("pageSample"), "标题单独回显私密路径");
      win.document.title = "https://docs.example.com/claude-code/issues/1";
      assert((await capture()).snapshot.title === win.document.title, "正常地址标题被替换");
      for (
        const title of [
          "?accessToken=pageSample",
          "文档 ?sessionId=pageSample",
          "%3FaccessToken%3DpageSample",
          "读图 ?Policy=pageSample",
        ]
      ) {
        win.document.title = title;
        const { snapshot } = await capture();
        assert(snapshot.title === win.location.host, "标题回显独立参数");
        const { markdown } = convertSnapshot({ snapshot, locale: "zh_CN" });
        assert(!markdown.includes("pageSample") && markdown.includes("KEEP_CODE"));
      }
      win.document.title = "文档 ?width=320";
      assert((await capture()).snapshot.title === win.document.title, "普通参数标题被替换");
    },
  );
});

Deno.test("网页读取器 DOM 单元：签名配套字段须同时具备签名和过期参数", async () => {
  await withDomReader(
    `<article><img src="/a.png?Expires=30&amp;Signature=demo&amp;Key-Pair-Id=sample">
    <img src="/b.png?Expires=30&amp;Key-Pair-Id=sample">
    <img src="/c.png?Signature=demo&amp;Key-Pair-Id=sample">
    <img src="/d.png?Expires=30&amp;Signature=demo&amp;Key-Pair-Id=sample&amp;accessToken=private">
    <img src="/e.png?Expires=30&amp;Signature=&amp;Key-Pair-Id=sample">
    <img src="/session-notes/diagram.png"><a href="/claude-code/issues/1">公开问题</a>
    <img src="/f.png?Policy=samplePolicy">
    <img src="/g.png?Expires=30&amp;Policy=samplePolicy&amp;Signature=demo"></article>`,
    async (_win, capture) => {
      const { snapshot, targets } = await capture();
      assert(snapshot.assets[0].access === "temporary", "完整临时签名资源被阻断");
      assert(snapshot.assets.slice(1, 5).every((item) => item.access === "blocked"));
      assert(snapshot.assets[6].access === "blocked", "单独的签名策略不能作为公开地址");
      assert(targets.length === 3 && targets[0].access === "temporary");
      assert(targets[2].access === "temporary" && targets[2].href.includes("Policy="));
      assert(
        targets[1].access === "public" && targets[1].href.endsWith("/session-notes/diagram.png"),
      );
      assert(globalThis.BrowserToolboxMarkdownContract.validateSnapshot(snapshot, targets).ok);
      const { markdown } = convertSnapshot({ snapshot, locale: "zh_CN" });
      assert(
        markdown.includes("/claude-code/issues/1") &&
          !/Key-Pair-Id|Signature|private|samplePolicy/.test(markdown),
      );
    },
  );
});

Deno.test("网页读取器 DOM 单元：图片外层普通链接保留并限制目标", async () => {
  await withDomReader(
    `<p><a href="https://docs.example.com/details"><img alt="图" src="https://cdn.example.com/a.png"></a>
    <a href="https://docs.example.com/?token=secret"><img alt="受限" src="https://cdn.example.com/b.png"></a>
    <a download href="https://docs.example.com/file.pdf"><img alt="附件" src="https://cdn.example.com/c.png"></a>
    <a href="#fn:1"><img alt="脚注" src="https://cdn.example.com/d.png"></a></p>`,
    async (_window, capture) => {
      const { snapshot, targets } = await capture();
      const images = snapshot.blocks.flatMap((block) => block.run || []).filter((part) =>
        part.kind === "image"
      );
      assert(images.length === 4, `图片丢失：${JSON.stringify(images)}`);
      assert(
        images[0].href === "https://docs.example.com/details" &&
          images.slice(1).every((image) => image.href === undefined),
        `图片外层链接有误：${JSON.stringify(images)}`,
      );
      assert(
        !targets.some((target) => target.href === "https://docs.example.com/details"),
        "普通链接不得成为附件请求目标",
      );
      const forged = structuredClone(snapshot);
      forged.blocks.flatMap((block) => block.run || []).find((part) => part.kind === "image").href =
        "javascript:alert(1)";
      assert(
        !globalThis.BrowserToolboxMarkdownContract.validateSnapshot(forged, targets).ok,
        "图片外层链接不得绕过协议校验",
      );
      const result = convertSnapshot({ snapshot, locale: "zh_CN" });
      assert(
        result.markdown.includes(
          "[![图](https://cdn.example.com/a.png)](https://docs.example.com/details)",
        ) &&
          !result.markdown.includes("token=secret"),
        `带链接图片输出有误：${result.markdown}`,
      );
    },
  );
});

Deno.test("网页读取器 DOM 单元：只能读取采集时已加载的原页图片", async () => {
  await withDomReader(
    `<p><img id="late" alt="稍后加载" src="https://localhost/late.png">
    <img id="ready" alt="已加载" src="https://localhost/ready.png">
    <img id="remote" alt="公开图片" src="https://cdn.example.com/remote.png"></p>`,
    async (window, capture, reader, marker) => {
      const late = window.document.querySelector("#late");
      const ready = window.document.querySelector("#ready");
      const setLoaded = (image, loaded) => {
        Object.defineProperties(image, {
          complete: { configurable: true, value: loaded },
          naturalWidth: { configurable: true, value: loaded ? 100 : 0 },
          naturalHeight: { configurable: true, value: loaded ? 100 : 0 },
        });
      };
      setLoaded(late, false);
      setLoaded(ready, true);
      const { snapshot, targets, captureId } = await capture();
      const lateAsset = snapshot.assets.find((asset) => asset.label === "稍后加载");
      const readyAsset = snapshot.assets.find((asset) => asset.label === "已加载");
      const remoteAsset = snapshot.assets.find((asset) => asset.label === "公开图片");
      assert(
        lateAsset.access === "blocked" && readyAsset.access === "blocked" &&
          !targets.some((target) => target.id === lateAsset.id || target.id === readyAsset.id),
        "边界样例不能获得附件请求目标",
      );
      assert(
        targets.some((target) =>
          target.id === remoteAsset.id && target.access === "public" && !target.loaded
        ),
        "未加载的公开图片仍需保留供显式下载使用的目标信息",
      );
      setLoaded(late, true);
      let error;
      try {
        reader.imageElement({ captureId, assetId: lateAsset.id, expectedDocumentMarker: marker });
      } catch (caught) {
        error = caught;
      }
      assert(error?.code === "IMAGE_UNAVAILABLE", "后加载的图片不应使用旧会话读取像素");
      assert(
        reader.imageElement({
          captureId,
          assetId: readyAsset.id,
          expectedDocumentMarker: marker,
        }) ===
          ready,
        "采集时已加载的图片应保持可读",
      );
    },
  );
});
