// SPDX-License-Identifier: GPL-3.0-or-later
import { JSDOM } from "jsdom";
import { renderMarkdownPreview } from "../../../pages/tools/markdown/preview.js";
import { convertSnapshot } from "../../../pages/tools/markdown/serialize.js";

function assert(value, message = "断言失败") {
  if (!value) throw new Error(message);
}

Deno.test("预览只创建安全文字节点，图片保留占位且不激活链接", () => {
  const dom = new JSDOM("<div id='preview'></div>", { url: "https://extension.example/" });
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = document.getElementById("preview");
    renderMarkdownPreview(root, [
      {
        id: 1,
        parent: null,
        kind: "heading",
        level: 2,
        run: [{ kind: "text", text: "<script>不执行</script>" }],
      },
      {
        id: 2,
        parent: null,
        kind: "paragraph",
        run: [
          {
            kind: "image",
            text: "示意图",
            assetId: 2,
            href: "https://not-requested.example/a.png",
          },
          { kind: "link", text: "安全文本", href: "javascript:alert(1)" },
          { kind: "text", text: "强调", marks: ["bold"] },
        ],
      },
    ], { t: () => "图片占位" });
    assert(root.textContent.includes("<script>不执行</script>"));
    assert(root.textContent.includes("图片占位: 示意图"));
    assert(root.querySelector("strong")?.textContent === "强调");
    assert(
      !root.querySelector(
        "script, img, iframe, object, a, [src], [href], [srcset], [style*='url']",
      ),
    );
  } finally {
    globalThis.document = previous;
    dom.window.close();
  }
});

Deno.test("结构化选区只显示本机解析出的图片", () => {
  const dom = new JSDOM("<div id='preview'></div>", { url: "https://extension.example/" });
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = document.getElementById("preview");
    renderMarkdownPreview(root, [{
      id: 1,
      parent: null,
      kind: "paragraph",
      run: [
        { kind: "image", text: "原图", assetId: 1 },
        { kind: "image", text: "不可信图片", assetId: 2 },
      ],
    }], {
      t: () => "图片",
      resolveImage: (id) =>
        id === 1
          ? "blob:https://extension.example/local-image"
          : "https://tracker.example.com/image.png",
    });
    const image = root.querySelector("img");
    assert(image?.src.startsWith("blob:") && image.alt === "原图");
    assert(root.querySelectorAll("img").length === 1);
    assert(root.textContent.includes("图片: 不可信图片"));
  } finally {
    globalThis.document = previous;
    dom.window.close();
  }
});

Deno.test("结构化表格的本机图片与解析失败的占位保持各自单元格", () => {
  const dom = new JSDOM("<div id='preview'></div>", { url: "https://extension.example/" });
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = document.getElementById("preview");
    renderMarkdownPreview(root, [{
      id: 1,
      parent: null,
      kind: "table",
      rows: [[{
        header: true,
        run: [{ kind: "text", text: "表头" }],
      }], [{
        header: false,
        run: [
          { kind: "text", text: "前 " },
          { kind: "image", text: "成功", assetId: 1 },
          { kind: "text", text: " 中 " },
          { kind: "image", text: "失败", assetId: 2 },
          { kind: "text", text: " 后" },
        ],
      }]],
    }], {
      t: () => "图片",
      resolveImage: (id) => {
        if (id === 1) return "blob:https://extension.example/local-image";
        throw new Error("加载失败");
      },
    });
    const cell = root.querySelector("td");
    assert(root.querySelector("th")?.textContent === "表头");
    assert(cell?.querySelector("img")?.alt === "成功");
    assert(cell.textContent === "前  中 图片: 失败 后");
    assert(!root.querySelector("a, [href]") && root.querySelectorAll("img").length === 1);
  } finally {
    globalThis.document = previous;
    dom.window.close();
  }
});

Deno.test("结构化代码块只暴露合法语言标记", () => {
  const dom = new JSDOM("<div id='preview'></div>", { url: "https://extension.example/" });
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const root = document.getElementById("preview");
    renderMarkdownPreview(root, [
      { id: 1, parent: null, kind: "code", text: "const x = 1;", attrs: { language: "js" } },
      { id: 2, parent: null, kind: "code", text: "字面内容", attrs: { language: "<script>" } },
      { id: 3, parent: null, kind: "code", text: "无语言" },
    ]);
    const blocks = [...root.querySelectorAll("pre")];
    assert(
      JSON.stringify(blocks.map((block) => block.dataset.language)) ===
        JSON.stringify(["js", "", ""]),
    );
    assert(blocks[0].textContent === "const x = 1;" && !root.querySelector("script"));
  } finally {
    globalThis.document = previous;
    dom.window.close();
  }
});

Deno.test("结构化选区按父子关系显示编号、任务列表和引用", () => {
  const dom = new JSDOM("<div id='preview'></div>", { url: "https://extension.example/" });
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const snapshot = {
      version: 1,
      scope: "selection",
      warnings: [],
      assets: [{
        id: 1,
        kind: "image",
        label: "原图",
        access: "public",
        publicHref: "https://cdn.example.com/a.png",
      }],
      blocks: [
        { id: 1, parent: null, kind: "group" },
        { id: 2, parent: 1, kind: "list", attrs: { ordered: true, start: 3 } },
        { id: 3, parent: 2, kind: "item", attrs: { checked: true } },
        { id: 4, parent: 3, kind: "group" },
        {
          id: 5,
          parent: 4,
          kind: "paragraph",
          run: [{ kind: "text", text: "第一项" }, { kind: "image", text: "原图", assetId: 1 }],
        },
        { id: 6, parent: 3, kind: "list", attrs: { ordered: false } },
        { id: 7, parent: 6, kind: "item", attrs: { checked: false } },
        { id: 8, parent: 7, kind: "paragraph", run: [{ kind: "text", text: "子项" }] },
        { id: 9, parent: 2, kind: "item" },
        { id: 10, parent: 9, kind: "paragraph", run: [{ kind: "text", text: "第二项" }] },
        { id: 11, parent: 1, kind: "quote" },
        { id: 12, parent: 11, kind: "group" },
        { id: 13, parent: 12, kind: "paragraph", run: [{ kind: "text", text: "引用正文" }] },
      ],
    };
    const converted = convertSnapshot({ snapshot });
    const root = document.getElementById("preview");
    const view = renderMarkdownPreview(root, converted.previewBlocks, {
      resolveImage: () => "blob:https://extension.example/local-image",
    });
    const list = root.querySelector("ol");
    assert(list?.start === 3 && list.children.length === 2);
    assert([...list.children].every((child) => child.tagName === "LI"));
    const first = list.children[0];
    assert(first.querySelector("p")?.textContent === "☑ 第一项");
    assert(first.querySelector("img")?.alt === "原图");
    assert(first.querySelector("ul > li p")?.textContent === "☐ 子项");
    assert(list.children[1].textContent === "第二项");
    assert(root.querySelector("blockquote [data-block-id='13'] p")?.textContent === "引用正文");
    assert(!root.querySelector("button") && !view.focusBlock(999));
    const target = root.querySelector("[data-block-id='13']");
    let scrolled = false, cleanup;
    target.scrollIntoView = () => scrolled = true;
    const originalTimeout = globalThis.setTimeout;
    try {
      globalThis.setTimeout = (fn) => {
        cleanup = fn;
        return 1;
      };
      assert(view.focusBlock(13) && scrolled && target.classList.contains("is-located"));
      cleanup();
    } finally {
      globalThis.setTimeout = originalTimeout;
    }
  } finally {
    globalThis.document = previous;
    dom.window.close();
  }
});

Deno.test("指定区域可用键盘移动、选择、应用及取消", () => {
  const dom = new JSDOM("<div id='preview'></div>", { url: "https://extension.example/" });
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const picked = new Set();
    let current = null, applied = 0, cancelled = 0;
    const root = document.getElementById("preview");
    const view = renderMarkdownPreview(root, [
      { id: 1, parent: null, kind: "paragraph", run: [{ kind: "text", text: "第一段" }] },
      { id: 2, parent: null, kind: "paragraph", run: [{ kind: "text", text: "第二段" }] },
    ], {
      editable: true,
      t: (key) => key,
      selected: (id) => picked.has(id),
      onCurrent: (id) => current = id,
      onToggle: (id) => picked.has(id) ? picked.delete(id) : picked.add(id),
      onApply: () => applied++,
      onCancel: () => cancelled++,
    });
    const [first, second] = root.querySelectorAll("button");
    view.focusFirst();
    assert(document.activeElement === first && current === 1);
    first.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    assert(document.activeElement === second && current === 2);
    second.click();
    assert(picked.has(2) && second.getAttribute("aria-pressed") === "true");
    second.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    second.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert(applied === 1 && cancelled === 1);
  } finally {
    globalThis.document = previous;
    dom.window.close();
  }
});
