// SPDX-License-Identifier: GPL-3.0-or-later
// 只用合成页面。JSDOM 不排版，不产生可信手势，分别向 Range 和入口监听器提供测试数据。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../content_scripts/browser_toolbox/page_actions/page_highlight.js";

const api = globalThis.BrowserToolboxPageHighlight;
const wait = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms));
async function nextFrame(view) {
  // 先让本轮的 DOM 变化通知排入重绘队列。
  await Promise.resolve();
  await new Promise((resolve) => view.requestAnimationFrame(resolve));
}
const rect = (left, top, width = 30, height = 14) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

function test(name, html, run) {
  Deno.test(name, async () => {
    const { window: view } = new JSDOM("<!doctype html><body>" + html + "</body>", {
      pretendToBeVisual: true,
      url: "https://example.test/",
    });
    const doc = view.document;
    const host = doc.createElement("div");
    const shadow = host.attachShadow({ mode: "closed" });
    const root = doc.createElement("main");
    shadow.append(root);
    doc.documentElement.append(host);
    const abort = new view.AbortController();
    const message = (key, values = {}) => {
      assert.match(key, /^pageHighlight/);
      if (key === "pageHighlightRefreshApply") return "重新高亮";
      return key + " " + Object.values(values).join(" ");
    };
    // 此处只测试查找与定位。跨来源编辑与事件隔离由独立浏览器专项核验。
    const editorFactory = {
      create: ({ input }) => ({
        node: input,
        focus: () => input.focus(),
        connect() {},
        invalid() {},
        clear() {},
      }),
    };
    const options = {
      root,
      host,
      message,
      signal: abort.signal,
      close: () => abort.abort(),
      editorFactory,
    };
    const reads = [];
    const original = view.Text.prototype.substringData;
    view.Text.prototype.substringData = function (...args) {
      const value = original.apply(this, args);
      reads.push(value);
      return value;
    };
    view.Range.prototype.getClientRects = function () {
      return [rect(10 + this.startOffset, 20)];
    };
    let click;
    const add = view.Element.prototype.addEventListener;
    view.Element.prototype.addEventListener = function (type, callback, ...args) {
      if (type === "click" && this.classList.contains("bt-highlight")) click = callback;
      return add.call(this, type, callback, ...args);
    };
    try {
      api.open(options);
      view.Element.prototype.addEventListener = add;
      const byId = (name) => root.querySelector("#bt-highlight-" + name);
      const input = byId("input");
      const status = byId("status");
      const layer = byId("layer");
      const terms = () => Array.from(root.querySelectorAll(".bt-highlight-term"));
      const counts = () => terms().map((term) => Number(term.dataset.count));
      const type = (text) => {
        input.value = text;
        input.dispatchEvent(new view.Event("input", { bubbles: true }));
      };
      const press = (name) =>
        click({ isTrusted: true, target: typeof name === "string" ? byId(name) : name });
      const search = async (text) => {
        type(text);
        press("apply");
        const end = Date.now() + 5000;
        while (status.dataset.state === "scanning" && Date.now() < end) await wait();
        assert.notEqual(status.dataset.state, "scanning");
      };
      await run({
        view,
        doc,
        host,
        root,
        shadow,
        options,
        reads,
        input,
        status,
        layer,
        terms,
        counts,
        byId,
        type,
        press,
        search,
      });
    } finally {
      abort.abort();
      view.close();
    }
  });
}

test(
  "重复挂载只有一套控件，未提交或伪造点击均不读正文，计数、定位与清空保持原页面",
  '<p>Alpha beta <b>AL</b>PHA</p><input value="beta"><div contenteditable>alpha</div>',
  async (
    {
      doc,
      root,
      options,
      host,
      shadow,
      input,
      status,
      layer,
      terms,
      counts,
      byId,
      reads,
      type,
      press,
      search,
    },
  ) => {
    assert.deepEqual(Object.keys(api), ["open"]);
    assert(Object.isFrozen(api));
    api.open(options);
    assert.equal(root.querySelectorAll("textarea").length, 1);
    assert.equal(host.shadowRoot, null);
    assert.equal(input.spellcheck, false);
    assert.equal(status.getAttribute("role"), "status");
    assert.equal(byId("apply").disabled, true);
    const source = doc.querySelector("p").firstChild;
    const before = doc.body.outerHTML;
    const field = doc.querySelector("input");
    field.setSelectionRange(1, 3);
    const selection = doc.getSelection();
    selection.setBaseAndExtent(source, 0, source, 5);
    type("alpha，beta");
    byId("apply").click();
    assert.deepEqual(reads, []);
    assert.equal(status.dataset.state, "idle");
    await search(" alpha，beta\nALPHA；,");
    assert.equal(status.dataset.state, "ready");
    assert.equal(status.dataset.total, "3");
    assert.equal(status.dataset.current, "1");
    assert.deepEqual(counts(), [2, 1]);
    assert.equal(terms()[0].getAttribute("aria-current"), "true");
    assert.equal(layer.children.length, 3);
    assert.equal(layer.querySelector("[data-current=true]").dataset.index, "0");
    assert.equal(new Set(terms().map((term) => term.style.getPropertyValue("--ink"))).size, 2);
    assert.equal(layer.getAttribute("aria-hidden"), "true");
    press("prev");
    assert.equal(status.dataset.current, "3");
    press("next");
    assert.equal(status.dataset.current, "1");
    press("next");
    assert.equal(status.dataset.current, "2");
    assert.equal(layer.querySelector("[data-current=true]").dataset.index, "1");
    press(terms()[0].querySelector("bdi"));
    assert.equal(status.dataset.current, "3");
    press(terms()[0]);
    assert.equal(status.dataset.current, "1");
    assert.equal(selection.toString(), "Alpha");
    assert.equal(doc.querySelector("p").firstChild, source);
    assert.equal(field.selectionStart, 1);
    assert.equal(field.selectionEnd, 3);
    press("clear");
    assert.equal(shadow.activeElement, input);
    assert.equal(input.value, "");
    assert.equal(status.dataset.state, "idle");
    assert.equal(layer.children.length, 0);
    assert.equal(terms().length, 0);
    assert.equal(byId("next").disabled, true);
    assert.equal(doc.body.outerHTML, before);
    assert.equal(doc.querySelectorAll("style,mark,.bt-highlight-mark").length, 0);
    options.close();
    assert.equal(root.children.length, 0);
    api.open(options);
    assert.equal(root.children.length, 0);
  },
);

test(
  "关键词按字面量匹配，跨行内节点、Unicode 与空白的起止偏移正确，词间允许重叠",
  "<p>🙂<i>甲</i>乙甲</p><p>foo<br>  BAR</p><p>.* [X]+ ^$ \\? &lt;img&gt;</p>",
  async ({ view, root, terms, search, counts, status, press }) => {
    const spans = new Set();
    view.Range.prototype.getClientRects = function () {
      spans.add(this.toString());
      return [rect(5, 20)];
    };
    await search("🙂甲、甲乙，甲;foo bar\n.*\n[x]+\n^$\n\\?");
    assert.deepEqual(counts(), [1, 1, 2, 1, 1, 1, 1, 1]);
    assert.deepEqual([...spans], ["🙂甲", "甲乙", "甲", "foo  BAR", ".*", "[X]+", "^$", "\\?"]);
    press(terms()[2]);
    assert.equal(status.dataset.current, "3");
    press(terms()[2]);
    assert.equal(status.dataset.current, "4");
    await search("<img>，缺失");
    assert.deepEqual(counts(), [1, 0]);
    assert.equal(root.querySelector("img"), null);
    assert.equal(terms()[0].querySelector("bdi").textContent, "<img>");
    assert.equal(terms()[1].disabled, true);
  },
);

test(
  "不读取输入控件、编辑器、隐藏区与组件内部，不跨保护区、段落或表格单元拼接",
  "<p>普通文字</p><p>普<span hidden>私密</span>通文字</p>" +
    '<p>普</p><p>通文字</p><p>普<span style="display:block">通文字</span></p>' +
    '<table><tr><td>普</td><td>通文字</td></tr></table><input value="私密">' +
    "<textarea>私密</textarea><select><option>私密</option></select><button>私密</button>" +
    '<article contenteditable="true"><b>私密</b></article><div role="textbox">私密</div>' +
    '<div role="searchbox">私密</div><div class="cm-editor">私密</div><div inert>私密</div>' +
    '<div style="visibility:hidden">私密</div><div style="opacity:0">私密</div>' +
    '<div style="overflow:hidden;height:0">私密</div>' +
    '<span aria-hidden="TRUE">私密</span><span style="display:none">私密</span>' +
    "<details><summary>摘要</summary><summary>私密</summary>私密</details>" +
    "<x-card>私密</x-card><script>私密</script><style>/*私密*/</style><svg><text>私密</text></svg>",
  async ({ doc, reads, counts, search }) => {
    doc.querySelector("x-card").attachShadow({ mode: "open" });
    await search("普通文字,私密,摘要");
    assert.deepEqual(counts(), [1, 0, 1]);
    assert.equal(reads.some((text) => text.includes("私密")), false);
    reads.length = 0;
    doc.designMode = "on";
    await search("普通文字");
    assert.deepEqual(counts(), [0]);
    assert.deepEqual(reads, []);
  },
);

test(
  "无匹配、输入限额及不可用的排版接口都有可读状态，修改输入立即撤下旧标记",
  "<p>abc</p>",
  async ({ view, input, status, layer, byId, counts, reads, type, search }) => {
    type(" ，\n；");
    assert.equal(byId("apply").disabled, true);
    await search("a,b,c,d,e,f,g,h,i");
    assert.match(status.textContent, /pageHighlightTooMany 8/);
    await search("猫".repeat(129));
    assert.match(status.textContent, /pageHighlightTooLong 128/);
    assert.equal(input.getAttribute("aria-invalid"), "true");
    const full = "a,".repeat(2048);
    assert.equal(input.maxLength, full.length + 1);
    await search(full + "a");
    assert.equal(status.dataset.state, "error");
    assert.equal(status.textContent, "pageHighlightInputTooLong 4096");
    assert.equal(input.getAttribute("aria-invalid"), "true");
    assert.deepEqual(reads, []);
    await search(full);
    assert.equal(status.dataset.state, "ready");
    assert.equal(input.hasAttribute("aria-invalid"), false);
    assert.deepEqual(counts(), [1]);
    await search("xyz");
    assert.equal(status.dataset.state, "empty");
    assert.equal(input.hasAttribute("aria-invalid"), false);
    assert.deepEqual(counts(), [0]);
    assert.equal(byId("prev").disabled, true);
    await search("abc");
    assert.equal(layer.children.length, 1);
    type("abc,xyz");
    assert.equal(layer.children.length, 0);
    assert.deepEqual(counts(), []);
    view.Range.prototype.getClientRects = () => {
      throw new Error("不应暴露原网页异常");
    };
    await search("abc");
    assert.equal(status.dataset.state, "error");
    assert.match(status.textContent, /^pageHighlightFailed\s*$/);
    assert.equal(layer.children.length, 0);
  },
);

test(
  "嵌套容器只滚动目标区域，裁剪出界矩形，重排时刷新，关闭后不再绘制",
  '<section style="overflow:auto">hit</section>',
  async ({ view, doc, host, root, layer, search, options, input }) => {
    const section = doc.querySelector("section");
    section.getBoundingClientRect = () => rect(20, 100, 90, 80);
    let y = 300, shifts = 0, reads = 0;
    section.scrollBy = (movement) => {
      assert.equal(movement.behavior, "instant");
      y -= movement.top;
      shifts++;
    };
    host.getBoundingClientRect = () =>
      root.querySelectorAll("style")[1].textContent ? rect(0, 600, 320, 130) : rect(0, 0, 320, 150);
    view.Range.prototype.getClientRects = () => {
      reads++;
      return [rect(30, y), rect(80, y + 10, 60), rect(30, y + 100)];
    };
    await search("hit");
    assert.equal(shifts, 1);
    assert.equal(layer.children.length, 2);
    assert.equal(layer.children[0].style.top, "133px");
    assert.equal(layer.children[1].style.width, "30px");
    const reused = layer.firstChild;
    assert.match(root.querySelectorAll("style")[1].textContent, /:host/);
    y = 0;
    section.dispatchEvent(new view.Event("scroll"));
    await new Promise((resolve) => view.requestAnimationFrame(resolve));
    assert.equal(layer.children.length, 1);
    assert.equal(layer.firstChild, reused);
    view.dispatchEvent(new view.Event("resize"));
    options.close();
    const closedReads = reads;
    view.dispatchEvent(new view.Event("scroll"));
    await wait(30);
    assert.equal(reads, closedReads);
    assert.equal(input.value, "");
    assert.equal(layer.children.length, 0);
    assert.equal(root.children.length, 0);
  },
);

test(
  "窄屏、滚动和布局变化只在能避开当前处时换边，不抢滚动也不反复播报",
  "<p>alpha</p><aside></aside>",
  async ({ view, host, doc, root, status, layer, search }) => {
    let y = 92, scrolls = 0, panelHeight = 300;
    const dock = root.querySelectorAll("style")[1];
    const bottom = () => dock.textContent.includes(":host");
    view.innerWidth = 1360;
    view.innerHeight = 640;
    view.scrollBy = () => scrolls++;
    host.getBoundingClientRect = () =>
      rect(
        Math.max(12, view.innerWidth - 398),
        bottom() ? view.innerHeight - 12 - panelHeight : 12,
        336,
        panelHeight,
      );
    view.Range.prototype.getClientRects = () => [rect(24, y, 45, 18)];
    const observed = new Set();
    let resize;
    view.ResizeObserver = class {
      constructor(callback) {
        resize = callback;
      }
      observe(node) {
        observed.add(node);
      }
      disconnect() {
        observed.clear();
      }
    };
    await search("alpha");
    assert.equal(bottom(), false);
    const firstReport = status.firstChild;
    view.innerWidth = 360;
    view.dispatchEvent(new view.Event("resize"));
    await nextFrame(view);
    assert.equal(bottom(), true);
    assert.equal(status.firstChild, firstReport);
    assert.doesNotMatch(status.textContent, /pageHighlightUnavailable/);
    y = 490;
    view.dispatchEvent(new view.Event("scroll"));
    await nextFrame(view);
    assert.equal(bottom(), false);
    assert.equal(layer.firstChild.style.top, "490px");
    assert.equal(status.firstChild, firstReport);

    y = 300;
    panelHeight = 370;
    assert(observed.has(host));
    resize([{ target: host }]);
    await nextFrame(view);
    assert.equal(bottom(), false);
    assert.match(status.textContent, /pageHighlightUnavailable/);
    const warning = status.firstChild;
    for (let i = 0; i < 2; i++) {
      view.dispatchEvent(new view.Event("scroll"));
      await nextFrame(view);
      assert.equal(bottom(), false);
      assert.equal(status.firstChild, warning);
    }
    y = 60;
    doc.querySelector("aside").style.height = "30px";
    await nextFrame(view);
    assert.equal(bottom(), true);
    assert.doesNotMatch(status.textContent, /pageHighlightUnavailable/);
    y = -100;
    view.dispatchEvent(new view.Event("scroll"));
    await nextFrame(view);
    assert.equal(bottom(), true);
    assert.equal(layer.children.length, 0);
    assert.match(status.textContent, /pageHighlightUnavailable/);
    assert.equal(scrolls, 0);
  },
);

test(
  "跨行命中的第二段被遮住也会换边，滚动容器裁掉的部分不参与判断",
  '<section style="overflow:auto">alpha</section>',
  async ({ view, host, doc, root, search, layer, status }) => {
    const dock = root.querySelectorAll("style")[1];
    const section = doc.querySelector("section");
    view.innerHeight = 640;
    section.getBoundingClientRect = () => rect(0, 0, 1000, 400);
    host.getBoundingClientRect = () => rect(640, dock.textContent ? 428 : 12, 360, 200);
    view.Range.prototype.getClientRects = () => [
      rect(580, 120),
      rect(680, 140),
      rect(680, 470),
    ];
    await search("alpha");
    assert.equal(layer.children.length, 2);
    assert.match(dock.textContent, /:host/);
    assert.doesNotMatch(status.textContent, /pageHighlightUnavailable/);
  },
);

test(
  "千处命中忽略无关改色，滚动只重测进入视口的文字，重排后找回原本屏外的命中",
  "<p>" + "x ".repeat(1000) + '</p><aside style="height:40px"></aside>',
  async ({ view, doc, layer, search, status }) => {
    const aside = doc.querySelector("aside");
    let reads = 0, last = 999000;
    view.Range.prototype.getClientRects = function () {
      reads++;
      const top = this.startOffset === 1998 ? last : this.startOffset * 500;
      return [rect(16, 20 + top - view.scrollY)];
    };
    await search("x");
    assert.equal(status.dataset.total, "1000");
    assert.equal(layer.children.length, 1);
    reads = 0;
    aside.style.color = "green";
    aside.style.color = "red";
    await nextFrame(view);
    assert.equal(reads, 0);
    view.scrollY = 500000;
    for (let i = 0; i < 5; i++) view.dispatchEvent(new view.Event("scroll"));
    await nextFrame(view);
    assert.equal(layer.children.length, 1);
    assert.equal(layer.firstChild.style.top, "20px");
    assert.equal(layer.firstChild.dataset.current, undefined);
    assert(reads <= 3, "一次滚动读取了 " + reads + " 处文字位置");
    last = 500090;
    aside.style.height = "10px";
    await nextFrame(view);
    assert.equal(layer.children.length, 2);
    assert.equal(layer.lastChild.style.top, "110px");
  },
);

test(
  "独立滚动区与粘滞元素分别移动后，屏外缓存不会漏掉新入屏的文字",
  '<p>x</p><section style="overflow:auto">x</section><div style="position:sticky">x</div>',
  async ({ view, doc, layer, search }) => {
    const section = doc.querySelector("section");
    const sticky = doc.body.querySelector("div");
    let stickyTop = 2000;
    section.getBoundingClientRect = () => rect(0, 100, 300, 150);
    sticky.getBoundingClientRect = () => rect(0, stickyTop, 300, 50);
    view.Range.prototype.getClientRects = function () {
      const parent = this.startContainer.parentElement;
      if (parent === section) return [rect(18, 1140 - section.scrollTop)];
      if (parent === sticky) return [rect(16, stickyTop + 10)];
      return [rect(10, 30)];
    };
    await search("x");
    const tops = () => Array.from(layer.children, (mark) => mark.style.top);
    assert.deepEqual(tops(), ["30px"]);
    section.scrollTop = 1000;
    section.dispatchEvent(new view.Event("scroll"));
    await nextFrame(view);
    assert.deepEqual(tops(), ["30px", "140px"]);
    stickyTop = 350;
    view.dispatchEvent(new view.Event("scroll"));
    await nextFrame(view);
    assert.deepEqual(tops(), ["30px", "140px", "360px"]);
  },
);

test(
  "超长段落按片让出，跨片短语、代理对和重叠词不会漏计或重复",
  "<p>" + "x".repeat(16383) + "🙂甲乙</p>" +
    "<p>" + "z".repeat(16381) + "foo" + " ".repeat(17000) + "bar</p>" +
    "<p>" + "z".repeat(16383) + "aaaaa</p>",
  async ({ view, search, counts, layer }) => {
    view.Range.prototype.getClientRects = () => [rect(10, 20), rect(10, 20)];
    await search("🙂甲,甲乙,foo bar,bar,aa,a");
    assert.deepEqual(counts(), [1, 1, 1, 1, 2, 6]);
    assert.equal(layer.children.length, 12);
  },
);

test(
  "当前命中被修改、移除或改为编辑区后不沿用旧位置，普通布局变更不清空",
  "<p>abc</p><aside>别处</aside>",
  async ({ doc, layer, search, status, input }) => {
    const source = doc.querySelector("p");
    await search("abc");
    doc.querySelector("aside").firstChild.data = "更新";
    await wait();
    assert.equal(status.dataset.state, "ready");
    source.firstChild.data = "def";
    await wait();
    assert.equal(status.dataset.state, "changed");
    assert.equal(input.value, "abc");
    assert.equal(layer.children.length, 0);
    await search("def");
    source.setAttribute("contenteditable", "true");
    await wait();
    assert.equal(status.dataset.state, "changed");
    source.removeAttribute("contenteditable");
    await search("def");
    source.remove();
    await wait();
    assert.equal(status.dataset.state, "changed");
  },
);

test(
  "命中失效只提示，父面板可信点击才按原词重查，编辑后恢复普通高亮",
  "<p>甲乙</p>",
  async ({ doc, byId, reads, search, press, status, input, counts, type }) => {
    const apply = byId("apply");
    const label = apply.textContent;
    const source = doc.querySelector("p").firstChild;
    await search("甲\n乙");
    assert.deepEqual(counts(), [1, 1]);
    const before = reads.length;
    source.data = "乙甲乙";
    await wait();
    assert.equal(status.dataset.state, "changed");
    assert.equal(apply.textContent, "重新高亮");
    assert.equal(apply.disabled, false);
    assert.equal(byId("next").disabled, true);
    assert.equal(byId("prev").disabled, true);
    apply.click();
    await wait();
    assert.equal(reads.length, before);
    assert.equal(status.dataset.state, "changed");
    press("apply");
    assert.equal(input.value, "甲\n乙");
    assert.equal(apply.textContent, label);
    assert.equal(status.dataset.state, "ready");
    assert.deepEqual(counts(), [1, 2]);
    source.data = "甲";
    await wait();
    assert.equal(status.dataset.state, "changed");
    type("乙");
    assert.equal(status.dataset.state, "idle");
    assert.equal(apply.textContent, label);
  },
);

test(
  "大页面切片时清空或关闭会立即取消扫描，旧任务不能复写界面",
  "<p>命中</p>".repeat(80),
  async ({ view, type, press, reads, status, options, layer, root }) => {
    let now = 0;
    view.performance.now = () => now += 10;
    type("命中");
    press("apply");
    assert.equal(status.dataset.state, "scanning");
    press("clear");
    const clearReads = reads.length;
    await wait(15);
    assert.equal(reads.length, clearReads);
    assert.equal(status.dataset.state, "idle");
    type("命中");
    press("apply");
    assert.equal(status.dataset.state, "scanning");
    options.close();
    const closeReads = reads.length;
    await wait(15);
    assert.equal(reads.length, closeReads);
    assert.equal(layer.children.length, 0);
    assert.equal(root.children.length, 0);
  },
);

test(
  "限制总命中数时保留文档顺序并提示结果不完整，视口外的命中仍可逐处定位",
  "<p>" + "ab".repeat(510) + "</p>",
  async ({ view, status, counts, search, press, layer }) => {
    let offset = 0;
    view.Range.prototype.getClientRects = function () {
      return [rect(10, 20 + this.startOffset * 100 - offset)];
    };
    view.scrollBy = ({ top }) => offset += top;
    await search("b,a");
    assert.deepEqual(counts(), [500, 500]);
    assert.equal(status.dataset.total, "1000");
    assert.match(status.textContent, /pageHighlightPartial/);
    assert.equal(layer.querySelector("[data-current=true]").dataset.index, "1");
    press("prev");
    assert.equal(status.dataset.current, "1000");
    assert(offset > 0);
    assert.equal(layer.querySelector("[data-current=true]").dataset.index, "0");
    assert.match(status.textContent, /pageHighlightPartial/);
  },
);
