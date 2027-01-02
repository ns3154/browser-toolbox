// SPDX-License-Identifier: GPL-3.0-or-later
import { cancelExisting, flow, independent } from "../flows/ui.js";
import { readingViewport } from "../flows/reading.js";
import { openOutline, readPagination } from "../17/source.js";
import { orders } from "../16/sample.js";
import { chapter } from "../01/sample.js";
import { selectExternal } from "../15/index.js";
import { markdownText, orders as links } from "../15/fixture.js";

export async function run(ctx) {
  const { page, click, send, wait, value, fill, shot } = flow(
    ctx,
    "17 → 16 → 网页转 Markdown → 01",
    "订单接口接入指南，分页查询",
  );
  const diagram = await ctx.newPage();
  await diagram.goto(
    ctx.fixture(
      '<!doctype html><link rel="icon" href="data:,"><body style="background:#e4efe8;color:#14532d;font:12px monospace">首页 → next_cursor</body>',
    ),
  );
  const cursorPng = await diagram.screenshot({
    type: "png",
    clip: { x: 0, y: 0, width: 152, height: 34 },
  });
  await diagram.close();
  // 明确提供内嵌站点图标，避免浏览器对隔离来源发起默认图标探测。
  const icon = "data:image/png;base64," +
    btoa(Array.from(cursorPng, (b) => String.fromCharCode(b)).join(""));
  const withIcon = (html) => html.replace('href="data:,"', 'href="' + icon + '"');
  // 从文档入口开始，章节链接必须由目录命中的真实标题生成。
  const source = await ctx.docsFixture(withIcon(orders), { cursorPng });
  const original = source.url();
  await ctx.open("17");
  await openOutline(ctx, source);
  await shot("outline", "可选择分页查询", "在原页允许显示目录", source);
  await readPagination(ctx, source);
  ctx.equal(source.url(), original, "目录定位不额外导航原页");
  await click("[data-s16=send]:enabled");
  ctx.assert(
    await page.$eval("[data-s16=full]", (e) => e.disabled || e.hidden),
    "不允许越权发送全文",
  );
  await shot("chapter", "仅本节可用", "搜索分页并送阅读模式");
  await send("[data-s16=chapter]:enabled");
  await wait("#s01-send:enabled");
  ctx.equal(
    await value("#markdown-source"),
    chapter,
    "转换后的 28 行逐字保留来源、表格、图、引用、GET 与 JSON",
  );
  await shot("converted", "前后章节未混入", "仅转换本节");
  const { first, last } = await readingViewport(page, shot);
  await send("#s01-send:enabled");
  // 新编辑器先挂载空文本框，交接随后写入。首个非空值仍须逐字核对。
  await wait(".s01-source:not(:placeholder-shown)");
  ctx.equal(await value(".s01-source"), chapter, "编辑器逐行保留整节");
  const name = "订单接口笔记.md";
  await fill(".s01-name", name);
  await page.focus(".s01-source");
  await page.$eval(".s01-source", (e) => e.setSelectionRange(e.value.length, e.value.length));
  const tail = "\n\n### 我的接入笔记\n- [ ] 按 limit=100 分批导出\n- [ ] 游标过期时从首页重新查询";
  await page.keyboard.sendCharacter(tail);
  const note = await value(".s01-source");
  ctx.equal(note, chapter + tail, "只追加空行、标题和两条待办");
  ctx.equal([chapter, note].map((s) => s.split("\n").length), [28, 32], "章节和笔记行数");
  await shot("notes", "整节与新增待办", "在末尾添加接入笔记");
  const file = await ctx.download(() => click("#s01-download"));
  ctx.equal(file.name, name, "笔记文件名");
  ctx.equal(new TextDecoder().decode(file.bytes), note, "实际下载全文");
  await source.close();
  const web = await ctx.docsFixture(withIcon(links));
  const other = await independent(ctx, "link.extract");
  const route = flow(other, "15 → 01", "12 处链接，9 个地址");
  await selectExternal(other, web);
  await route.shot("external", "三条站外链接", "去重、筛选并勾选");
  await route.send(".s15-send:enabled");
  await route.wait(".s01-source:not(:placeholder-shown)");
  ctx.equal(await route.value(".s01-source"), markdownText, "只传三个标题和地址，不含整节");
  ctx.equal(await value(".s01-source"), note, "原笔记不变");
  await route.shot("links", "只含站外资料", "发送至新稿");
  await route.back(".s15-send:enabled");
  ctx.equal(await route.text(".s15-preview pre"), markdownText, "返回保留三项");
  await route.click(".s15-item:checked");
  const revised = markdownText.split("\n").slice(1).join("\n");
  ctx.equal(await route.text(".s15-preview pre"), revised, "改选仅余两项");
  await cancelExisting(
    other,
    ".s15-send:enabled",
    ".s01-source",
    markdownText,
    ".s15-send:enabled",
    "append",
  );
  ctx.equal(await route.text(".s15-preview pre"), revised, "取消保留两项");
  // 全部操作取证后再裁决，布局失败不遮蔽另一条链路。
  ctx.assert(
    first.visible.includes(1) && first.visible.length >= 2 && last.end &&
      last.visible.includes(28) && Math.abs(last.scroll - last.client - last.top) <= 1,
    "首屏至少两行完整可读，键盘可到底且第28行完整可见 " + JSON.stringify({ first, last }),
  );
}
