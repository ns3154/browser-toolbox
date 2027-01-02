// SPDX-License-Identifier: GPL-3.0-or-later
import { retainedOutline, revokeOutline } from "../../../browser_toolbox/studio/studio_17_focus.js";
import { openOutline } from "./source.js";

// 只读检查闭合影子树。操作始终由真实鼠标、键盘完成，不改变页面权限或原型。
async function inspect(source, ctx) {
  const c = await source.createCDPSession();
  ctx.cleanup(() => c.detach());
  async function node(selector) {
    const { root } = await c.send("DOM.getDocument", { depth: 1, pierce: true });
    const { nodeId } = await c.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "[data-studio-outline]",
    });
    if (!nodeId) return 0;
    const host = await c.send("DOM.describeNode", { nodeId, depth: 1, pierce: true });
    const shadow = host.node.shadowRoots[0];
    const id = shadow.nodeId ||
      (await c.send("DOM.pushNodesByBackendIdsToFrontend", {
        backendNodeIds: [shadow.backendNodeId],
      })).nodeIds[0];
    return (await c.send("DOM.querySelector", { nodeId: id, selector })).nodeId;
  }
  async function read(selector) {
    const id = await node(selector);
    if (!id) return null;
    const { node: n } = await c.send("DOM.describeNode", { nodeId: id, depth: -1 });
    const text = (x) => x.nodeValue + (x.children ?? []).map(text).join("");
    return text(n);
  }
  async function click(selector) {
    const nodeId = await node(selector);
    if (!nodeId) throw new Error("未找到目录操作 " + selector);
    const { model: { border: p } } = await c.send("DOM.getBoxModel", { nodeId });
    await source.mouse.click((p[0] + p[4]) / 2, (p[1] + p[5]) / 2);
  }
  async function wait(selector, text = "") {
    for (let n = 0; n < 80; n++) {
      if ((await read(selector))?.includes(text)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("未出现目录状态 " + selector + " " + text);
  }
  return { click, read, wait };
}
const fixture =
  `<!doctype html><meta charset=utf-8><title>订单接口接入指南</title><link rel=icon href="data:,">
<style>body{margin:0;font:15px/1.7 system-ui;color:#183225}header{position:sticky;top:0;background:white;border-bottom:1px solid #ccc;height:46px;padding-left:24px;line-height:46px}article{max-width:720px;margin:auto;padding:0 20px}h2,h3{margin:0;padding:12px 0}section{min-height:940px}td,th{text-align:left;padding:8px}table{width:100%}</style>
<header>订单接口接入指南 <input aria-label="示例"><button>操作示例</button></header><article>
<section><h2 id=setup>1. 接入准备</h2><p>准备测试环境</p></section>
<h2 id=query>2. 订单查询</h2><section><h3 id=pagination>分页查询</h3><p>支持通过 cursor 游标向后读取历史订单，单页默认 20 条。</p></section>
<h3 id=filter>筛选与排序</h3><p>状态筛选</p>
<section><h2 id=error-codes>3. 错误码</h2>
<table><tr><th>错误码</th><th>含义</th><th>处理建议</th></tr>
<tr><td>ORD_4001</td><td>游标已过期</td><td>重新发起首页查询</td></tr>
<tr><td>ORD_4040</td><td>订单不存在</td><td>核对订单编号</td></tr>
<tr><td>ORD_4290</td><td>请求频率超限</td><td>按 Retry-After 重试</td></tr></table>
<h3>调试建议</h3><p>使用 X-Trace-Id 追踪请求。</p></section></article>`;
export async function run(ctx) {
  const { page } = ctx, source = await ctx.newPage();
  const url = await ctx.fixture(fixture);
  let requests = 0;
  source.on("request", (r) => {
    if (r.url().startsWith("http")) requests++;
  });
  await source.goto(url);
  await source.click("input");
  await source.keyboard.type("keep");
  await page.bringToFront();
  await ctx.open("17");
  const { click, read, wait } = await inspect(source, ctx);
  const open = () => openOutline(ctx, source);
  const shot = (state, action, expected) =>
    ctx.shot("17", state, {
      page: source,
      fixture: "合成订单文档",
      entry: "网页目录",
      action,
      expected,
    });
  const close = async () => {
    await source.keyboard.press("Escape");
    await source.waitForSelector("[data-studio-outline]", { hidden: true });
    await page.waitForSelector("[data-s17=open]:enabled");
  };
  const size = (width, height = 900) => source.setViewport({ width, height, deviceScaleFactor: 1 });
  // 同页原生滚动条占用布局宽度。开启目录前记录各视口的正文和根元素宽度。
  const layout = () =>
    source.evaluate(() => [
      innerWidth,
      innerHeight,
      document.documentElement.clientWidth,
      document.body.clientWidth,
    ]);
  const baseline = async (width, height) => {
    await size(width, height);
    const measured = await layout();
    ctx.equal(measured.slice(0, 2), [width, height], "原页视口尺寸");
    ctx.equal(measured[3], measured[2], "原页正文占满可用宽度");
    return measured;
  };
  const short = await baseline(720, 830);
  const narrow = await baseline(720, 900);
  const wide = await baseline(1440, 900);
  const scroll = async (id) => {
    await source.evaluate(
      (id) =>
        globalThis.scrollTo(
          0,
          document.getElementById(id).getBoundingClientRect().top + scrollY - 46,
        ),
      id,
    );
    await wait(".current .jump", id === "error-codes" ? "错误码" : "分页查询");
  };
  await open();
  ctx.equal(await read(".hit"), null, "搜索前没有命中");
  ctx.equal(await read(".current .jump"), "1. 接入准备", "进入时识别首节");
  await shot("start", "确认来源", "可操作的原网页和标题树");
  await click(".toggle");
  await click(".refresh");
  ctx.equal(await read(".row:nth-child(2) .toggle"), "▸", "重新识别保留收起状态");
  await source.keyboard.sendCharacter("分页");
  await wait(".hit mark", "分页");
  ctx.equal(await read(".current .jump"), "1. 接入准备", "命中只展开祖先，不改阅读位置");
  ctx.equal(await read(".jump[aria-pressed=true]"), null, "输入搜索词不选中章节");
  await shot("search", "搜索分页", "命中标记、未选中、阅读位置不变");
  await source.keyboard.press("Enter");
  await wait(".current.hit .jump", "分页查询");
  const at = await source.evaluate(() => scrollY);
  ctx.assert(at > 900, "真实跳转避开固定页头");
  await scroll("error-codes");
  ctx.assert(
    (await read(".hit .jump[aria-pressed=true]")).includes("分页查询"),
    "滚动保留所选章节与搜索命中",
  );
  ctx.assert((await read(".read")).includes("分页查询"), "底栏指向选中项");
  await shot("reading", "滚到错误码", "阅读中、分页搜索和所选章节、可返回及无锚点说明");
  const copy = (selector) => ctx.clipboard(() => click(selector), { page: source });
  ctx.equal(await copy(".current .link"), url + "#error-codes", "阅读中项仍能复制原锚点");
  ctx.equal(await copy(".hit .link"), url + "#pagination", "复制实际命中锚点");
  ctx.equal(
    await copy(".copy"),
    "1. 接入准备\n2. 订单查询\n  分页查询\n  筛选与排序\n3. 错误码\n  调试建议",
    "目录保留完整缩进",
  );
  await click(".back");
  ctx.equal(await source.evaluate(() => scrollY), 0, "按栈返回搜索前");
  await click(".row:last-child .jump");
  ctx.equal(await read(".row:last-child button.link"), null, "无锚点只能页内跳转");
  ctx.assert((await read(".read")).includes("调试建议"), "无锚点可选择阅读");
  await shot("local", "点击调试建议", "可定位但无复制链接");
  await click(".back");
  await click(".clear");
  ctx.equal(await read(".hit"), null, "清空搜索移除命中");
  ctx.equal(await read(".row:nth-child(2) .toggle"), "▸", "清空搜索恢复展开集合");
  await size(720);
  await wait(".hide:not([hidden])");
  const position = () => source.evaluate(() => [scrollX, scrollY]);
  const beforeHide = await position();
  await click(".hide");
  await wait(".show:not([hidden])");
  ctx.equal(await layout(), narrow, "缩小恢复正文宽度");
  ctx.equal(await position(), beforeHide, "收起保留横竖阅读位置");
  await wait(".show:focus");
  await size(720, 830);
  ctx.equal(await layout(), short, "720 × 830 收起后恢复原页完整宽度");
  await wait(".show:focus");
  await size(720);
  ctx.equal(await layout(), narrow, "恢复原窄窗后正文宽度不变");
  await shot("collapsed", "窄窗收起", "页面正文可用");
  await click(".show");
  await wait("aside:not([hidden])");
  ctx.assert((await read(".read")).includes("调试建议"), "重新展开保留选择");
  await shot("narrow", "展开浮层", "保留所选章节");
  await size(1440);
  await scroll("error-codes");
  const previous = await source.evaluate(() => [scrollX, scrollY]);
  await close();
  ctx.equal(await source.evaluate(() => [scrollX, scrollY]), previous, "关闭保留横竖阅读位置");
  ctx.equal(
    await source.evaluate(
      () => [
        document.body.getAttribute("style"),
        document.body.clientWidth,
        document.querySelector("input").value,
        document.activeElement.tagName,
      ],
    ),
    [null, wide[3], "keep", "INPUT"],
    "原页没有残留样式，恢复焦点和表单值",
  );
  ctx.equal(await layout(), wide, "关闭后恢复原视口与完整正文宽度");
  await revokeOutline(ctx, source, open);
  await source.evaluate(() => document.body.setAttribute("style", ""));
  await open();
  await click(".row:first-child .jump");
  await source.evaluate(() => document.querySelector("article").replaceChildren());
  await wait(".note", "重新识别");
  ctx.assert(await read(".read:disabled") !== null, "SPA 替换拒绝旧标题");
  await click(".back");
  await wait(".note:last-of-type", "最近可用位置");
  await shot("changed", "替换正文", "提示重新识别");
  await click(".refresh");
  await wait(".empty", "没有识别到可用标题");
  await shot("empty", "重新识别无标题页面", "只在空页面出现异常提示");
  await close();
  ctx.equal(
    await source.evaluate(() => document.body.getAttribute("style")),
    "",
    "保留原空字符串样式",
  );
  await source.evaluate((html) => {
    const article = new DOMParser().parseFromString(html, "text/html").querySelector("article");
    document.querySelector("article").replaceWith(article);
  }, fixture);
  await open();
  await source.evaluate(() => {
    document.body.style.marginRight = "21px";
    document.querySelector("article").style.minWidth = "1800px";
    globalThis.scrollTo(88, 200);
  });
  await close();
  ctx.equal(
    await source.evaluate(() => [scrollX, scrollY]),
    [88, 200],
    "页面横向溢出时仍保留非零横竖坐标",
  );
  await source.evaluate(() => {
    document.querySelector("article").style.removeProperty("min-width");
    globalThis.scrollTo(0, 0);
  });
  ctx.equal(
    await source.evaluate(() => document.body.style.marginRight),
    "21px",
    "保留页面同期修改",
  );
  await source.bringToFront();
  await source.click("header input");
  await open();
  await source.keyboard.sendCharacter("分页");
  await source.keyboard.press("Enter");
  await scroll("error-codes");
  const send = async () => {
    await click(".box input");
    await source.keyboard.down("Control");
    try {
      await source.keyboard.press("Enter");
    } finally {
      await source.keyboard.up("Control");
    }
    await page.waitForSelector('dialog[open] [data-destination="new"]', { visible: true });
  };
  const work = async (sel) => {
    await page.waitForSelector(sel, { visible: true });
    await page.click(sel);
  };
  const back = () => work(".studio-navigation button:first-child");
  const paper = () => page.$eval(".s16-paper", (n) => n.innerText);
  await send();
  await retainedOutline(ctx, source);
  await work('[data-destination="new"]');
  await page.waitForSelector(".s16-paper");
  const original = await paper();
  ctx.assert(
    original.includes("cursor") && !original.includes("ORD_4001") &&
      !original.includes("筛选与排序"),
    "Ctrl+Enter 优先选中章节，不读当前或下一节",
  );
  await work("[data-s16=send]");
  ctx.assert(
    await page.$eval("[data-s16=full]", (n) => n.disabled || n.hidden),
    "章节不具有全文权限",
  );
  await work("[data-s16=send]");
  await back();
  async function existing() {
    await open();
    await scroll("error-codes");
    ctx.equal(await read(".jump[aria-pressed=true]"), null, "重开没有旧选择");
    await send();
    await work('[data-destination="local"]');
    await page.waitForSelector('[data-choice="replace"]');
    ctx.equal(await paper(), original, "确认前旧正文不变");
  }
  await existing();
  const download = await ctx.download(() => work("dialog[open] .btn-soft"));
  ctx.assert(
    download.name === "reader.txt" && new TextDecoder().decode(download.bytes).includes("cursor"),
    "下载原阅读稿",
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-s17=open]");
  await existing();
  await work('[data-choice="replace"]');
  await work("dialog[open] .btn-danger-outline");
  await page.waitForFunction(() =>
    document.querySelector(".s16-paper")?.innerText.includes("ORD_4001")
  );
  ctx.assert(!(await paper()).includes("cursor"), "无选中项时 Ctrl+Enter 使用当前章节");
  await work("[data-s16=more]");
  await work("[data-s16=undo]");
  ctx.equal(await paper(), original, "撤销恢复旧正文");
  await back();
  await existing();
  await work('[data-choice="new"]');
  await work("dialog[open] .btn-primary");
  await page.waitForFunction(() =>
    document.querySelector(".s16-paper")?.innerText.includes("ORD_4001") &&
    !document.querySelector("dialog[open]")
  );
  ctx.assert(await page.$eval("[data-s16=undo]", (n) => n.hidden), "另开新实例没有覆盖历史");
  ctx.equal(requests, 1, "没有重新请求原页");
}
