// SPDX-License-Identifier: GPL-3.0-or-later
import { JSDOM } from "jsdom";
import { renderMarkdownPreview } from "../../pages/tools/markdown/preview.js";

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
