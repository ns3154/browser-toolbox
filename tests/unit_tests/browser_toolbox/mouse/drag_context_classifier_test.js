import "../../test_helper.js";
import * as jsdom from "jsdom";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../content_scripts/mouse/drag_context_classifier.js";

context("Drag context classifier", () => {
  setup(() => {
    const html =
      "<a id='link' href='https://example.com/a'><span>Example</span></a><img id='image' src='https://example.com/a.png'><input id='file' type='file'><div id='card' draggable='true'>card</div>";
    const doc = new jsdom.JSDOM(html).window.document;
    stub(globalThis, "document", doc);
  });

  should("classify nested link targets", () => {
    const result = BrowserToolboxDragContextClassifier.classify(
      document.querySelector("#link span"),
    );
    assert.equal("LINK", result.type);
    assert.equal("https://example.com/a", result.linkUrl);
  });

  should("protect file inputs and custom draggable widgets", () => {
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(document.querySelector("#file")).type,
    );
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(document.querySelector("#card")).type,
    );
  });

  should("protect editors, reject files, and classify shadow DOM links", () => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    document.body.appendChild(editor);
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(editor).type,
    );

    const link = document.createElement("a");
    link.href = "https://example.com/shadow";
    link.textContent = "Shadow link";
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.appendChild(link);
    document.body.appendChild(host);
    const result = BrowserToolboxDragContextClassifier.classify(link);
    assert.equal("LINK", result.type);
    assert.equal("https://example.com/shadow", result.linkUrl);
    const retargeted = BrowserToolboxDragContextClassifier.classify(host, "", null, [
      link,
      shadow,
      host,
    ]);
    assert.equal("LINK", retargeted.type);
    assert.equal("https://example.com/shadow", retargeted.linkUrl);

    const file = { files: [{ name: "local.txt" }] };
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(link, "", file).type,
    );
  });

  should("编辑器内的链接子节点、图片和选区均交给页面处理", () => {
    const { classify, isEditorTarget, isProtectedTarget } = BrowserToolboxDragContextClassifier;
    for (const marker of [
      "class='cm-editor'", "class='CodeMirror'", "class='monaco-editor'", "class='ace_editor'",
      "contenteditable='plaintext-only'", "contenteditable='true'", "contenteditable",
    ]) {
      const wrapper = document.createElement("div");
      wrapper.innerHTML = `<div ${marker}><a href="https://example.com/"><span>链接</span></a>
        <img src="https://example.com/image.png"><p>选区</p></div>`;
      assert.isTrue(isEditorTarget(wrapper.firstElementChild));
      for (const child of wrapper.querySelectorAll("span, img, p")) {
        assert.isTrue(isProtectedTarget(child));
        const result = classify(child, "选区");
        assert.equal("UNSUPPORTED_NATIVE_DRAG", result.type);
        assert.equal("protected-target", result.reason);
      }
    }
  });

  should("按实际事件路径识别插槽外层的编辑器，移除编辑器后恢复普通链接拖拽", () => {
    const { classify, isEditorTarget } = BrowserToolboxDragContextClassifier;
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = "<div class='cm-editor'><slot></slot></div>";
    const link = document.querySelector("#link");
    host.appendChild(link);
    document.body.appendChild(host);
    const paths = [];
    host.addEventListener("pointerdown", (event) => paths.push(event.composedPath()));
    const dispatch = () => link.dispatchEvent(
      new document.defaultView.MouseEvent("pointerdown", { bubbles: true, composed: true }),
    );
    dispatch();
    assert.isTrue(paths[0].includes(shadow.querySelector("slot")));
    assert.isTrue(paths[0].some(isEditorTarget));
    assert.equal("protected-target", classify(link, "", null, paths[0]).reason);
    shadow.firstElementChild.removeAttribute("class");
    dispatch();
    assert.isFalse(paths[1].some(isEditorTarget));
    assert.equal("LINK", classify(link, "", null, paths[1]).type);
  });

  should("逐节点识别表单编辑器，普通按钮、链接、画布和非元素不算编辑器", () => {
    const { isEditorTarget, isProtectedTarget } = BrowserToolboxDragContextClassifier;
    const wrapper = document.createElement("div");
    wrapper.innerHTML = `<input type="button"><button></button><canvas></canvas><webview></webview>
      <div contenteditable="false"></div>`;
    for (const node of [
      ...wrapper.children, document.querySelector("#link"), document, document.defaultView, null,
    ]) {
      assert.isFalse(isEditorTarget(node));
    }
    for (const node of wrapper.querySelectorAll("input, canvas, webview")) {
      assert.isTrue(isProtectedTarget(node));
    }
    for (const tag of ["input", "textarea", "select"]) {
      assert.isTrue(isEditorTarget(document.createElement(tag)));
    }
  });

  should("reject unsafe link and image schemes", () => {
    const doc = new jsdom.JSDOM(
      "<a id='bad-link' href='javascript:alert(1)'>bad</a><img id='bad-image' src='data:image/png;base64,AA=='>",
    ).window.document;
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(doc.querySelector("#bad-link")).type,
    );
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(doc.querySelector("#bad-image")).type,
    );
  });

  should("classify images and selected text while rejecting unsupported targets", () => {
    const image = document.querySelector("#image");
    assert.equal("IMAGE", BrowserToolboxDragContextClassifier.classify(image).type);
    assert.equal(
      "SELECTED_TEXT",
      BrowserToolboxDragContextClassifier.classify(
        document.body,
        "  selected text  ",
      ).type,
    );
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(
        document.body,
        "",
        null,
        null,
      ).type,
    );
    assert.equal(
      "UNSUPPORTED_NATIVE_DRAG",
      BrowserToolboxDragContextClassifier.classify(null).type,
    );
    assert.isFalse(BrowserToolboxDragContextClassifier.isProtectedTarget(document.body));
    assert.equal(null, BrowserToolboxDragContextClassifier.safeUrl("javascript:alert(1)"));
    assert.equal(null, BrowserToolboxDragContextClassifier.safeUrl("blob:https://example.com/id"));
  });

  should("only use selected text when the target intersects the selection", () => {
    const doc = new jsdom.JSDOM(
      "<p id='selected'><span>selected text</span></p><div id='other'>other</div>",
    ).window.document;
    const selected = doc.querySelector("#selected");
    const range = doc.createRange();
    range.selectNodeContents(selected.querySelector("span"));
    const selection = doc.defaultView.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const textAtTarget = BrowserToolboxDragContextClassifier.selectedTextAtTarget;
    assert.equal("selected text", textAtTarget(selection, selected));
    assert.equal("selected text", textAtTarget(selection, selected.querySelector("span")));
    assert.equal("", textAtTarget(selection, doc.querySelector("#other")));
    selection.removeAllRanges();
    assert.equal("", textAtTarget(selection, selected));
  });

  should("旧选区与按下位置同属一个段落时仍需命中实际文字片段", () => {
    const doc = new jsdom.JSDOM("<p>选中的文字<span>其他位置</span></p>").window.document;
    const paragraph = doc.querySelector("p");
    const range = doc.createRange();
    range.setStart(paragraph.firstChild, 0);
    range.setEnd(paragraph.firstChild, 5);
    range.getClientRects = () => [{ left: 10, right: 60, top: 10, bottom: 30 }];
    const selection = doc.defaultView.getSelection();
    selection.addRange(range);
    const classify = BrowserToolboxDragContextClassifier.selectedTextAtTarget;
    assert.equal("选中的文字", classify(selection, paragraph, [], { x: 25, y: 20 }));
    assert.equal("", classify(selection, paragraph, [], { x: 90, y: 20 }));
    assert.equal("", classify(selection, paragraph, [], { x: 25, y: 50 }));
  });

  should("detect zoomed or pannable images while keeping normal images draggable", () => {
    const dom = new jsdom.JSDOM(`
      <img id="normal" src="https://example.com/normal.png">
      <img id="zoom-in" src="https://example.com/thumb.png" style="cursor: zoom-in">
      <img id="zoom-out" src="https://example.com/full.png" style="cursor: zoom-out">
      <img id="grab-img" src="https://example.com/grab.png" style="cursor: grab">
      <img id="hover-img" src="https://example.com/hover.png" style="transform: scale(1.08)">
      <img id="rotated-img" src="https://example.com/rot.png" style="transform: matrix(0, 1, -1, 0, 0, 0)">
      <img id="scaled-img" src="https://example.com/scaled.png" style="transform: matrix(0, 1.5, -1.5, 0, 0, 0)">
      <img id="css-scale-img" src="https://example.com/css-scale.png" style="scale: 1.4">
      <img id="wide-img" src="https://example.com/wide.png">
      <img id="tall-article-img" src="https://example.com/tall.png">
      <div id="touch-wrap" style="touch-action: none">
        <img id="touch-img" src="https://example.com/touch.png">
      </div>
      <div id="scroll-strip" style="overflow-x: auto">
        <img id="strip-thumb" src="https://example.com/strip-thumb.png">
        <img id="strip-zoomed" src="https://example.com/strip-zoomed.png">
      </div>
      <div id="dialog-modal" role="dialog">
        <img id="modal-unzoomed" src="https://example.com/modal-1x.png">
        <img id="modal-slight-zoom" src="https://example.com/modal-zoom.png" style="transform: scale(1.08)">
        <img id="modal-overflow" src="https://example.com/modal-overflow.png">
      </div>
      <div id="clip-box" style="overflow: hidden">
        <img id="clip-pannable" src="https://example.com/clip.png" draggable="false">
      </div>
      <a id="grab-link" href="https://example.com/card" style="cursor: move">Card</a>
    `);
    const doc = dom.window.document;
    Object.defineProperty(dom.window, "innerWidth", { value: 1200, configurable: true });
    Object.defineProperty(dom.window, "innerHeight", { value: 800, configurable: true });

    const setRect = (selector, width, height) => {
      doc.querySelector(selector).getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: width,
        bottom: height,
        width,
        height,
      });
    };
    setRect("#normal", 300, 200);
    setRect("#zoom-in", 300, 200);
    setRect("#hover-img", 320, 216);
    setRect("#rotated-img", 300, 200);
    setRect("#wide-img", 1600, 900);
    setRect("#tall-article-img", 800, 2400);
    setRect("#scroll-strip", 600, 300);
    setRect("#strip-thumb", 180, 120);
    setRect("#strip-zoomed", 900, 600);
    setRect("#dialog-modal", 1000, 700);
    setRect("#modal-unzoomed", 600, 400);
    setRect("#modal-slight-zoom", 648, 432);
    setRect("#modal-overflow", 1100, 750);
    setRect("#clip-box", 500, 400);
    setRect("#clip-pannable", 700, 500);

    const isNative = BrowserToolboxDragContextClassifier.isNativeDragInteraction;
    // jsdom 的 cssstyle 不会解析 touch-action，针对 #touch-wrap 模拟真实浏览器的计算样式。
    const touchWrap = doc.querySelector("#touch-wrap");
    const baseGetComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    dom.window.getComputedStyle = (element) => {
      if (element === touchWrap) {
        return Object.assign(Object.create(baseGetComputedStyle(element)), { touchAction: "none" });
      }
      return baseGetComputedStyle(element);
    };
    // 常规图片、可点击放大的缩略图、普通悬停微放大、纯旋转、横向缩略图条与纵向长图仍允许超级拖拽。
    assert.isFalse(isNative({ target: doc.querySelector("#normal") }, "IMAGE"));
    assert.isFalse(isNative({ target: doc.querySelector("#zoom-in") }, "IMAGE"));
    assert.isFalse(isNative({ target: doc.querySelector("#hover-img") }, "IMAGE"));
    assert.isFalse(isNative({ target: doc.querySelector("#rotated-img") }, "IMAGE"));
    assert.isFalse(isNative({ target: doc.querySelector("#tall-article-img") }, "IMAGE"));
    assert.isFalse(isNative({ target: doc.querySelector("#strip-thumb") }, "IMAGE"));
    assert.isFalse(isNative({ target: doc.querySelector("#modal-unzoomed") }, "IMAGE"));

    // 已放大或可平移的图片与抓取/移动光标应退让给页面原生平移交互。
    assert.isTrue(isNative({ target: doc.querySelector("#zoom-out") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#grab-img") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#scaled-img") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#css-scale-img") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#wide-img") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#touch-img") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#strip-zoomed") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#modal-slight-zoom") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#modal-overflow") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#clip-pannable") }, "IMAGE"));
    assert.isTrue(isNative({ target: doc.querySelector("#grab-link") }, "LINK"));

    // 自定义指针覆盖时应临时读取站点原生光标并立即恢复自定义样式。
    const customCursorImg = doc.querySelector("#zoom-out");
    const customSheet = { disabled: false };
    const originalGetComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    dom.window.getComputedStyle = (element) => {
      if (element === customCursorImg && !customSheet.disabled) {
        return { cursor: "url(custom.png) 0 0, auto" };
      }
      return originalGetComputedStyle(element);
    };
    assert.isTrue(isNative({ target: customCursorImg }, "IMAGE", { sheet: customSheet }));
    assert.isFalse(customSheet.disabled);
  });
});
