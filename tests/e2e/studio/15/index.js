// SPDX-License-Identifier: GPL-3.0-or-later
import { external, markdownText, orders, origin } from "./fixture.js";

const selection = '.s15-scope [data-value="selection"]';
const externalFilter = '.s15-site [data-value="external"]';
const primary = "dialog[open] .studio-dialog-buttons .btn-primary";
const cancel = "dialog[open] .studio-dialog-buttons button:first-child";
const visible = (page, selector) => page.waitForSelector(selector, { visible: true });
const click = async (page, selector) => {
  await visible(page, selector);
  await page.click(selector);
};
const content = (page, selector) => page.$eval(selector, (e) => e.textContent);
async function choose(ctx, selector, url = origin) {
  if (selector) await click(ctx.page, selector);
  await visible(ctx.page, "dialog[open] button");
  const options = await ctx.page.$$("dialog[open] button");
  const matches = await Promise.all(
    options.map((el) => el.evaluate((e, u) => e.textContent.endsWith("\n" + u), url)),
  );
  ctx.equal(matches.filter(Boolean).length, 1, "精确匹配唯一来源 URL");
  await options[matches.indexOf(true)].click();
}

// 只读定位原页闭合根中的授权按钮，实际确认使用受信任鼠标输入，保留现有选区。
async function confirmSource(source) {
  await source.waitForFunction(() =>
    document.hasFocus() &&
    document.querySelector("html > div:last-child")?.style.zIndex === "2147483647"
  );
  const client = await source.createCDPSession();
  try {
    const { root } = await client.send("DOM.getDocument", { depth: 1, pierce: true });
    const host = await client.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "html > div:last-child",
    });
    const { node } = await client.send("DOM.describeNode", {
      nodeId: host.nodeId,
      depth: 1,
      pierce: true,
    });
    const shadow = node.shadowRoots[0];
    const nodeId = shadow.nodeId ||
      (await client.send("DOM.pushNodesByBackendIdsToFrontend", {
        backendNodeIds: [shadow.backendNodeId],
      })).nodeIds[0];
    const button = await client.send("DOM.querySelector", {
      nodeId,
      selector: '[role="dialog"] button:nth-of-type(2)',
    });
    const { model } = await client.send("DOM.getBoxModel", { nodeId: button.nodeId });
    const p = model.border;
    await source.mouse.click((p[0] + p[4]) / 2, (p[1] + p[5]) / 2);
  } finally {
    await client.detach();
  }
}
async function extract(ctx, source, selector = ".s15-read:enabled") {
  await choose(ctx, selector, source.url());
  await confirmSource(source);
  await visible(ctx.page, ".s15-read:enabled");
}
async function highlight(ctx, source) {
  await source.bringToFront();
  const [x, y, end] = await source.evaluate(() => {
    const a = document.querySelector("#part a").getBoundingClientRect();
    const b = document.querySelector("#part a:last-child").getBoundingClientRect();
    return [a.left - 4, (a.top + a.bottom) / 2, b.right + 4];
  });
  await source.mouse.move(x, y);
  await source.mouse.down();
  await source.mouse.move(end, y, { steps: 18 });
  await source.mouse.up();
  ctx.equal(
    await source.evaluate(() => getSelection().toString().trim()),
    "变更记录 v2 鉴权说明",
    "真实鼠标框选两条链接",
  );
  await ctx.page.bringToFront();
}
export async function selectExternal(ctx, source) {
  const { page } = ctx;
  await extract(ctx, source);
  ctx.equal(
    await page.$$eval(
      ".s15-site button",
      (els) => els.map((e) => e.textContent.match(/\d+$/)?.[0]),
    ),
    ["9", "6", "3"],
    "整页九项，站内六项、站外三项",
  );
  ctx.assert((await content(page, ".s15-summary")).includes("12"), "原出现十二处");
  await page.focus('.s15-site [data-value="all"]');
  await page.keyboard.press("End");
  await visible(page, externalFilter + '[aria-pressed="true"]');
  await click(page, ".s15-all:enabled");
  ctx.equal(
    await page.$$eval("tbody tr", (rows) =>
      rows.map((r) => [
        r.cells[1].textContent,
        r.cells[2].textContent,
        Number(r.cells[4].textContent.match(/\d+/)[0]),
      ])),
    external.map((entry, i) => [...entry, i === 0 ? 2 : 1]),
    "标题、补全网址与原出现次数一致",
  );
  ctx.equal(await content(page, ".s15-preview pre"), markdownText, "导出预览只有三条站外");
}
async function handoff(ctx, shot) {
  const { page } = ctx;
  const text = () => page.$eval(".s01-source", (e) => e.value);
  const match = async (expected) => {
    await page.waitForFunction(
      (v) => document.querySelector(".s01-source")?.value === v,
      {},
      expected,
    );
    ctx.equal(await text(), expected, "01 实际输入逐字核对");
  };
  const send = async (mode) => {
    await click(page, ".s15-send:enabled");
    await click(page, '[data-destination="' + mode + '"]');
  };
  const back = async () => {
    await click(page, ".studio-navigation .btn-ghost");
    await click(page, primary);
    await visible(page, ".s15-send:enabled");
    ctx.equal(await content(page, ".s15-preview pre"), markdownText, "返回保留筛选和已勾选的三条");
  };
  await send("new");
  await match(markdownText);
  await shot("15", "editor", "发送三条站外资料至新稿", "仅三个标题和对应地址");
  await page.focus(".s01-source");
  await page.keyboard.down("Control");
  try {
    await page.keyboard.press("a");
  } finally {
    await page.keyboard.up("Control");
  }
  const draft = "已有订单笔记";
  await page.keyboard.sendCharacter(draft);
  await match(draft);
  const download = await ctx.download(() => page.click("#s01-download"));
  ctx.equal(new TextDecoder().decode(download.bytes), draft, "原稿下载内容完整");
  ctx.assert(
    download.name.endsWith(".md") && download.mime.startsWith("text/markdown"),
    "原稿下载类型与后缀",
  );
  await back();
  async function offer(mode) {
    await send("local");
    await click(page, '.studio-card[data-choice="' + mode + '"]');
    ctx.equal(await text(), draft, "确认前已有稿件未变");
  }
  await offer("append");
  await page.click(cancel);
  await visible(page, ".s15-send:enabled");
  ctx.equal(await content(page, ".s15-preview pre"), markdownText, "取消不丢来源");
  await offer("append");
  await page.click(primary);
  await match(draft + "\n" + markdownText);
  await click(page, "#s01-undoinsert");
  await match(draft);
  await back();
  await offer("new");
  await page.click(primary);
  await match(markdownText);
  await click(page, ".studio-navigation button:last-child");
  await click(page, "dialog .studio-cards button:nth-child(3)");
  await click(page, primary);
  await match(draft);
  await back();
}
async function selectionFlow(ctx, source, shot) {
  const { page } = ctx;
  await highlight(ctx, source);
  await extract(ctx, source, selection);
  const expected = [["./changelog#v2", "https://docs.example.test/api/changelog#v2"], [
    "/guides/auth",
    "https://docs.example.test/guides/auth",
  ]];
  const compare = async () =>
    ctx.equal(
      await page.$$eval("tbody tr", (rows) =>
        rows.map((r) => [r.cells[2].textContent, r.cells[3].textContent])),
      expected,
      "两处原始 href 和解析地址",
    );
  await compare();
  await shot("15a", "relative", "选区内两处相对地址", "原 href 与完整地址并列");
  const clear = async () => {
    await source.bringToFront();
    await source.click("h1");
    ctx.assert(await source.evaluate(() => getSelection().isCollapsed), "已在原网页清除选区");
    await page.bringToFront();
    await choose(ctx, ".s15-read:enabled");
    await visible(page, ".s15-warning:not([hidden])");
    await compare();
    ctx.assert(!/\b12\b/.test(await content(page, ".s15-warning")), "失效提示不泄露整页数量");
    ctx.assert(await page.$eval(".s15-open", (b) => b.disabled), "等待决定时禁用打开");
  };
  await clear();
  await page.setViewport({ width: 1440, height: 555, deviceScaleFactor: 1 });
  await shot("15a", "lost", "原页清除选区后重新提取", "仅保留两条，提供三项恢复操作");
  await click(page, ".s15-keep");
  await compare();
  await shot("15a", "keep", "保留静态结果", "保留上一次范围");
  await clear();
  await click(page, ".s15-reselect");
  await source.waitForFunction(() => document.hasFocus());
  ctx.assert(
    await source.evaluate(() =>
      getSelection().isCollapsed && !document.querySelector("html > div:last-child")
    ),
    "只聚焦，没有自动抓取和确认层",
  );
  await highlight(ctx, source);
  await extract(ctx, source);
  await compare();
  await shot("15a", "reselected", "重选后再次确认", "仍为两条");
  await clear();
  await extract(ctx, source, ".s15-whole");
  ctx.equal(await page.$$eval("tbody tr", (rows) => rows.length), 9, "显式改整页才读取整页");
  await shot("15a", "whole", "显式按整页提取并确认", "恢复九个地址");
  await click(page, ".s15-undo");
  await compare();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
}
async function localOpen(ctx) {
  const { page, browser } = ctx;
  const target = await ctx.fixture(
    '<!doctype html><link rel="icon" href="data:,"><title>本地目标</title>',
  );
  const html =
    '<!doctype html><link rel="icon" href="data:,"><title>本地导航验证</title><a href="' + target +
    '">本地链接</a><a href="javascript:void(0)">非法</a>';
  const local = await ctx.newPage();
  await local.goto(await ctx.fixture(html));
  await page.bringToFront();
  // 只刷新本地夹具。换文档使刚才的候选失效，原页重选必须先让用户重新指定来源。
  await choose(ctx, ".s15-read:enabled", local.url());
  await visible(page, ".s15-warning:not([hidden])");
  await local.reload({ waitUntil: "load" });
  await page.bringToFront();
  await click(page, ".s15-reselect");
  await visible(page, "dialog[open] button");
  ctx.assert(await page.evaluate(() => document.hasFocus()), "旧候选失效时不激活同址新文档");
  await choose(ctx, null, local.url());
  await local.waitForFunction(() => document.hasFocus());
  await page.bringToFront();
  await visible(page, ".s15-read:enabled");
  ctx.equal(
    await page.$$eval("tbody tr", (rows) => rows.length),
    2,
    "重新聚焦后保留上次两条，没有自动读取",
  );
  ctx.equal(
    await page.$eval('.s15-scope [aria-pressed="true"]', (b) => b.dataset.value),
    "selection",
    "重选返回仍然只请求选区",
  );
  await choose(ctx, '.s15-scope [data-value="page"]', local.url());
  await local.waitForFunction(() =>
    document.hasFocus() && document.activeElement?.style.zIndex === "2147483647"
  );
  await local.keyboard.press("Escape");
  await visible(page, ".s15-read:enabled");
  ctx.equal(
    await page.$$eval("tbody tr", (rows) => rows.length),
    2,
    "原页取消整页确认不替换旧结果",
  );
  await extract(ctx, local, '.s15-scope [data-value="page"]');
  ctx.equal(await page.$$eval("tbody tr", (r) => r.length), 1, "排除脚本协议");
  await click(page, ".s15-all");
  await click(page, ".s15-open:enabled");
  await visible(page, "dialog.studio-guard[open]");
  ctx.assert((await content(page, "dialog .studio-preview")).includes(target), "打开前核对目标");
  await page.keyboard.press("Escape");
  await visible(page, ".s15-open:enabled");
  ctx.assert(!browser.targets().some((t) => t.url() === target), "取消时没有导航");
  await click(page, ".s15-open:enabled");
  await click(page, "dialog.studio-guard .btn-danger");
  const opened = await browser.waitForTarget((t) => t.url() === target);
  const result = await opened.page();
  await result.waitForFunction(() => document.title === "本地目标");
  ctx.equal(result.url(), target, "用户确认后只访问本地目标");
  await result.close();
}
export async function run(ctx) {
  const source = await ctx.docsFixture(orders);
  const { page } = ctx;
  ctx.equal(source.url(), origin, "固定来源地址");
  await page.bringToFront();
  await ctx.open("15");
  const shot = (id, state, action, expected) =>
    ctx.shot(id, state, { fixture: "订单接口接入指南", entry: "网页链接提取", action, expected });
  await shot("15", "empty", "打开工具", "自行指定来源与范围");
  await selectExternal(ctx, source);
  await shot("15", "external", "按完整地址合并并勾选三条站外资料", "原次数、预览、五项操作");
  ctx.equal(await ctx.clipboard(() => page.click(".s15-md")), markdownText, "实际剪贴板 Markdown");
  ctx.equal(
    await ctx.clipboard(() => page.click(".s15-urls")),
    external.map((r) => r[1]).join("\n"),
    "实际剪贴板网址",
  );
  const file = await ctx.download(() => page.click(".s15-csv"));
  ctx.equal(file.name, "links.csv", "CSV 文件名");
  ctx.assert(file.mime.startsWith("text/csv"), "CSV 类型");
  ctx.equal(
    new TextDecoder().decode(file.bytes),
    ["链接文字,完整目标地址", ...external.map((row) => row.join(","))].join("\r\n"),
    "CSV 只含三条标题和地址",
  );
  await page.select(".s15-domain", "www.iso.org");
  ctx.equal(
    await ctx.clipboard(() => page.click(".s15-urls")),
    external[1][1],
    "精确主机排除隐藏已选项",
  );
  await click(page, ".s15-include");
  ctx.equal(
    await ctx.clipboard(() => page.click(".s15-md")),
    markdownText,
    "用户勾选包含隐藏后恢复原文档顺序",
  );
  await page.select(".s15-domain", "");
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄屏根节点无横向溢出",
  );
  await shot("15", "narrow", "调至 720 像素宽", "所有输出可达");
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await handoff(ctx, shot);
  await selectionFlow(ctx, source, shot);
  await localOpen(ctx);
}
