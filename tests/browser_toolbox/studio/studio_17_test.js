// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import "../../../content_scripts/browser_toolbox/page_actions/tool_page_source_read.js";
import "../../../content_scripts/browser_toolbox/page_actions/studio_outline.js";
import { readingInfo } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source.js";
import { crop, readDocument } from "../../../pages/tools/studio/page_read/snapshot.js";
import { launchOutline } from "../../../pages/tools/studio/page_outline/index.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { orders } from "../../e2e/studio/16/sample.js";
const outline = globalThis.BrowserToolboxStudioOutline;
const url = "https://docs.example.test/api/orders";
const tick = (n = 0) => new Promise((resolve) => setTimeout(resolve, n));
function test(name, body, run) {
  Deno.test("17 " + name, async () => {
    const errors = [], v = new VirtualConsole();
    v.on("jsdomError", (err) => errors.push(err));
    const { window: w } = new JSDOM(body, { url, virtualConsole: v, pretendToBeVisual: true });
    const fields = {
      window: w,
      document: w.document,
      location: w.location,
      getComputedStyle: w.getComputedStyle,
      MutationObserver: w.MutationObserver,
      AbortController: w.AbortController,
      innerWidth: 1440,
      innerHeight: 900,
      scrollX: 9,
      scrollY: 64,
      requestAnimationFrame: w.requestAnimationFrame,
      cancelAnimationFrame: w.cancelAnimationFrame,
    };
    const old = Object.keys(fields).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
    for (const [k, value] of Object.entries(fields)) {
      Object.defineProperty(globalThis, k, { value, configurable: true });
    }
    try {
      await run(w);
      await tick();
      assert.deepEqual(errors, []);
    } finally {
      w.close();
      for (const [k, d] of old) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
    }
  });
}
Deno.test("17 纯算法 搜索只展开命中祖先，不修改阅读项和折叠集合", () => {
  const parent = { name: "订单查询" },
    a = { name: "分页查询", parent },
    b = { name: "分页示例", parent: a },
    c = { name: "错误码" };
  const items = [parent, a, b, c];
  assert.deepEqual(outline.search(items, "分页"), { hits: [a, b], expand: new Set([parent, a]) });
  assert.deepEqual(outline.search(items, ""), { hits: [], expand: new Set() });
  assert.deepEqual(outline.search(items, "[.*").hits, []);
});
Deno.test("17 纯算法 替换序列和数字零逐字保留", () => {
  const name = "$& $' $1 $` $$ {name}";
  for (const key of ["Read", "Toggle", "Local", "Limit"]) {
    const m = { ["studio17" + key]: "甲{name}乙" };
    assert.equal(outline.label(m, key, name), "甲" + name + "乙");
    assert.equal(outline.label(m, key, 0), "甲0乙");
  }
});
test(
  "树、隐藏副本、同名、跳级、命名锚点、原查询与替换",
  `
<h1 id="a">根</h1><h5 id="same">分页<span hidden>秘密</span>查询</h5><p hidden id="same"></p>
<div role="heading" aria-level="3">分页查询</div><h6>子</h6>
<h2 id="分页">分页</h2><a name="foo"></a><h3>命名</h3>
<div hidden><h2>隐藏</h2></div><h5> </h5><div role="heading" aria-level="7">跳过</div>
<details><h1>不可见</h1></details><h2 contenteditable>编辑器</h2>`,
  (w) => {
    w.history.replaceState(null, "", "?region=cn&v=2#old");
    const model = outline.scan(), i = model.items;
    assert.deepEqual(i.map((v) => [v.name, v.rank, v.depth]), [
      ["根", 1, 0],
      ["分页查询", 5, 1],
      ["分页查询", 3, 1],
      ["子", 6, 2],
      ["分页", 2, 1],
      ["命名", 3, 2],
    ]);
    assert.equal(i[1].url, undefined);
    assert.equal(i[2].url, undefined);
    assert.equal(i[4].url, url + "?region=cn&v=2#" + encodeURIComponent("分页"));
    assert.equal(i[5].url, url + "?region=cn&v=2#foo");
    assert(outline.same(model, outline.scan()));
    i[1].el.replaceWith(i[1].el.cloneNode(true));
    assert(!outline.same(model, outline.scan()));
  },
);
test("标题预算上限和零条覆盖", "<h2>" + "长".repeat(8200) + "</h2>", () => {
  assert.deepEqual(outline.scan(), { limited: true, items: [] });
});
test("三千条上限", "<h2>一</h2>".repeat(3001), () => {
  const result = outline.scan();
  assert.equal(result.items.length, 3000);
  assert(result.limited);
});
test("位置回退的横竖坐标与失效反馈（滚动几何桩）", "<p>锚点</p>", (w) => {
  const target = document.querySelector("p");
  document.elementsFromPoint = () => [target];
  let calls;
  w.scrollTo = (value) => calls = value;
  const restore = outline.position();
  target.remove();
  assert.equal(restore(), false);
  assert.deepEqual(calls, { left: 9, top: 64, behavior: "instant" });
});
const messages = new Proxy({ languageTag: "zh-CN" }, { get: (obj, k) => obj[k] || k + " {name}" });
test(
  "真实影子树、拒绝合成操作、SPA 失效、断开与焦点",
  '<input><h1 id="a">A</h1><h3>B</h3>',
  async (w) => {
    let root, closed = 0, reads = 0;
    const attach = w.Element.prototype.attachShadow;
    w.Element.prototype.attachShadow = function (o) {
      root = attach.call(this, o);
      return root;
    };
    const input = document.querySelector("input");
    input.focus();
    const controller = new w.AbortController();
    outline.open({
      messages,
      signal: controller.signal,
      theme: "dark",
      onClose: () => closed++,
      onRead: () => reads++,
    });
    const host = document.querySelector("[data-studio-outline]");
    assert.equal(host.shadowRoot, null);
    assert(host.hasAttribute("data-dark"));
    assert.equal(root.querySelectorAll(".row").length, 2);
    root.querySelector(".read").click();
    assert.equal(reads, 0);
    document.querySelector("h1").replaceWith(document.querySelector("h1").cloneNode(true));
    await tick(280);
    assert(root.querySelector(".read").disabled);
    assert.match(root.querySelector(".note").textContent, /Changed/);
    controller.abort();
    assert(!host.isConnected);
    assert.equal(closed, 0);
    assert.equal(document.activeElement, input);
    assert.equal(document.body.getAttribute("style"), null);
    outline.open({
      messages,
      signal: new w.AbortController().signal,
      theme: "auto",
      onClose: () => closed++,
      onRead: () => reads++,
    });
    document.querySelector("[data-studio-outline]").remove();
    await tick();
    assert.equal(closed, 1);
  },
);
function result() {
  const el = outline.scan().items.find((x) => x.name === "分页查询").el;
  const chapter = globalThis.BrowserToolboxPageSourceRead.chapter(el, new Map());
  return {
    ...chapter,
    ...readingInfo(chapter, "outline", url),
    sourceId: "test",
    expiresAt: Date.now() + 10000,
  };
}
function launch(w, request) {
  const calls = [],
    status = [],
    controller = new w.AbortController(),
    board = document.createElement("div");
  let active = false, disposals = 0;
  const view = launchOutline({
    ...ui,
    t: (k) => k,
    board,
    isCurrent: () => !controller.signal.aborted,
    signal: controller.signal,
    canHandoff: (id) => id === "page.read",
    status: (value) => status.push(value),
    handoff: (id, slice) => {
      calls.push({ id, slice, active });
      return { ok: true };
    },
  }, {
    request,
    message: (e) => e.code,
    dispose: () => disposals++,
    withChapter: async (info, send) => {
      active = info;
      try {
        return await send();
      } finally {
        active = false;
      }
    },
  });
  return {
    view,
    calls,
    status,
    controller,
    board,
    open: () => board.querySelector("[data-s17=open]").click(),
    disposals: () => disposals,
  };
}
test("P3 真实章节与 16 范围，工作台交接桩仅收到快照", orders, async (w) => {
  const info = result(), app = launch(w, () => info);
  app.open();
  await tick();
  assert.equal(app.calls.length, 1);
  const { id, slice, active } = app.calls[0];
  assert.equal(active, info);
  assert.equal(id, "page.read");
  assert.deepEqual(Object.keys(slice), ["kind", "data"]);
  assert.equal(slice.data.scope, "selection");
  assert.equal(info.fullPage, false);
  assert.equal(info.chapterUrl, url + "#pagination");
  assert(!JSON.stringify(slice).includes("错误码"));
  assert(JSON.stringify(slice).includes("next_cursor"));
  const doc = readDocument(slice.data, "chapter", info);
  assert.throws(() => crop(doc, "full", {}));
  app.view.dispose();
});
test("工作台桩 取消、迟到、权限到期、异常与幂等释放", orders, async (w) => {
  const info = result();
  let resolve;
  const pending = new Promise((r) => resolve = r);
  const app = launch(w, () => pending);
  app.open();
  app.board.lastChild.lastChild.click();
  resolve(info);
  await tick();
  assert.equal(app.calls.length, 0);
  assert.equal(app.status.at(-1), "CANCELLED");
  app.controller.abort();
  app.view.dispose();
  assert.equal(app.disposals(), 1);
  for (
    const value of [
      { ...info, fullPage: true },
      { ...info, scope: "page" },
      { ...info, expiresAt: 0 },
      { ...info, snapshot: { ...info.snapshot, scope: "page" } },
      { ...info, blockId: 999 },
      {
        ...info,
        snapshot: { ...info.snapshot, blocks: [...info.snapshot.blocks, info.snapshot.blocks[0]] },
      },
    ]
  ) {
    const bad = launch(w, () => value);
    bad.open();
    await tick();
    assert.equal(bad.calls.length, 0);
    assert.equal(bad.status.at(-1), "SOURCE_CHANGED");
    bad.view.dispose();
  }
  const failed = launch(w, () => Promise.reject({ code: "TRANSFER_EXPIRED" }));
  failed.open();
  await tick();
  assert.equal(failed.status.at(-1), "TRANSFER_EXPIRED");
  failed.view.dispose();
});

test(
  "焦点交还仅限旧文档内存活节点，失效、移出或外页新焦点均不抢回",
  "<input id=old><input id=other><h2 id=a>章节</h2>",
  (w) => {
    const old = document.getElementById("old"), other = document.getElementById("other");
    function begin() {
      const control = new w.AbortController();
      old.focus();
      old.blur();
      outline.open({
        messages,
        signal: control.signal,
        theme: "auto",
        returnFocus: old,
        onRead() {},
        onClose() {},
      });
      assert(document.activeElement.hasAttribute("data-studio-outline"));
      return () => control.abort();
    }
    let end = begin();
    end();
    assert.equal(document.activeElement, old);
    end = begin();
    other.focus();
    end();
    assert.equal(document.activeElement, other);
    end = begin();
    w.history.pushState(null, "", "/different");
    end();
    assert.equal(document.activeElement, document.body);
    end = begin();
    old.remove();
    end();
    assert.equal(document.activeElement, document.body);
    document.body.append(old);
    end = begin();
    const foreign = document.implementation.createHTMLDocument();
    foreign.body.append(old);
    end();
    assert.equal(document.activeElement, document.body);
  },
);

test("真实 P 会话拒绝非可信确认，断开恢复原焦点", "<input id=old><h2>章节</h2>", async (w) => {
  const { runInContext } = await import("node:vm");
  const { createContext } = await import("node:vm");
  const context = createContext({
    document,
    location,
    scrollX,
    scrollY,
    AbortController,
    setTimeout,
    clearTimeout,
    addEventListener: w.addEventListener.bind(w),
    BrowserToolboxPageSourceRead: globalThis.BrowserToolboxPageSourceRead,
    BrowserToolboxStudioOutline: outline,
  });
  runInContext(
    await Deno.readTextFile(
      new URL("../../../content_scripts/browser_toolbox/page_actions/tool_page_source_session.js", import.meta.url),
    ),
    context,
  );
  const call = context.BrowserToolboxPageSourceSession;
  const original = document.querySelector("input");
  original.focus();
  let shadow;
  const attach = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (options) {
    shadow = attach.call(this, options);
    return shadow;
  };
  const key = "test17";
  try {
    const started = await call("begin", {
      key,
      scope: "outline",
      action: "Outline",
      url,
      until: Date.now() + 2000,
      messages,
      outline: messages,
    });
    assert.equal(started.ok, true);
    shadow.querySelector("button:last-child").click();
    assert.equal((await call("status", { key })).value.authorized, false);
    assert.equal((await call("outline", { key })).code, "RESTRICTED_PAGE");
  } finally {
    await call("close", { key });
  }
  assert.equal(document.activeElement, original);
});

test(
  "原页正文独立样式表与非零横竖偏移清理（布局、样式表桩）",
  "<style>body{position:static;display:block;direction:ltr;margin:0}</style><input><h1>章节</h1>",
  (w) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, "CSSStyleSheet");
    class Sheet {
      replaceSync(value) {
        this.value = value;
      }
    }
    Object.defineProperty(globalThis, "CSSStyleSheet", { value: Sheet, configurable: true });
    const siteSheet = {}, laterSheet = {}, body = document.body;
    Object.defineProperty(document, "adoptedStyleSheets", { value: [siteSheet], writable: true });
    body.getBoundingClientRect = () => ({
      left: 0,
      right: document.adoptedStyleSheets.some((s) => s instanceof Sheet) ? 1104 : 1440,
      width: 1440,
    });
    const scroll = [];
    w.scrollTo = ({ left, top }) => scroll.push([left, top]);
    try {
      for (const attr of [null, "", "color: blue;"]) {
        if (attr === null) body.removeAttribute("style");
        else body.setAttribute("style", attr);
        const c = new w.AbortController();
        outline.open({ signal: c.signal, messages, theme: "dark", onClose() {}, onRead() {} });
        assert.equal(body.getAttribute("style"), attr);
        assert.equal(document.adoptedStyleSheets.length, 2);
        assert(document.adoptedStyleSheets[1].value.includes("336px"));
        document.adoptedStyleSheets.push(laterSheet);
        if (attr) body.style.marginRight = "19px";
        const expected = body.getAttribute("style");
        c.abort();
        assert.deepEqual(document.adoptedStyleSheets, [siteSheet, laterSheet]);
        document.adoptedStyleSheets.pop();
        assert.equal(body.getAttribute("style"), expected);
        assert.deepEqual(scroll.at(-1), [9, 64]);
      }
    } finally {
      if (old) Object.defineProperty(globalThis, "CSSStyleSheet", old);
      else delete globalThis.CSSStyleSheet;
    }
  },
);
