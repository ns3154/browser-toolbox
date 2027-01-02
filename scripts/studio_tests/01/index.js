// SPDX-License-Identifier: GPL-3.0-or-later
import { checkBulk } from "./bulk.js";
import { corrections } from "../21/correction.js";
import { orderPage } from "../18/fixture.js";
import { ocr, order } from "./sample.js";

const source = ".s01-source", dirty = ".s01-name + .tag-warn:not([hidden])";
const task = 'input[data-line="10"]';
const controls = "dialog[open] .studio-dialog-buttons ";
const confirm = controls + ".btn-danger",
  cancel = controls + "button:first-child",
  save = controls + ".btn-soft",
  primary = controls + ".btn-primary";
const original = order.replace("- [x] 核对导出列", "- [ ] 核对导出列");
const fileName = "订单导出说明.md";
const end = order.indexOf("\n- [ ] 与财务");
const below = order.slice(0, end) + "\n" + ocr + order.slice(end);
const waitVisible = (page, selector) => page.waitForSelector(selector, { visible: true });
const value = (page, selector = source) => page.$eval(selector, (e) => e.value);
const match = (page, text) =>
  page.waitForFunction(
    (sel, text) => document.querySelector(sel)?.value === text,
    {},
    source,
    text,
  );
async function click(page, selector) {
  await waitVisible(page, selector);
  await page.click(selector);
}
async function checkDownload(ctx, selector, first = false) {
  const result = await ctx.download(() => ctx.page.click(selector));
  ctx.equal(new TextDecoder().decode(result.bytes), order, "核对下载的 Markdown 每个字符");
  ctx.assert(result.mime.startsWith("text/markdown"), "文件类型为 Markdown");
  if (first) ctx.equal(result.name, fileName, "保留原稿名称");
  else ctx.assert(result.name.endsWith(".md"), "下载保留扩展名");
}
async function chooseFile(page, path) {
  const [chooser] = await Promise.all([page.waitForFileChooser(), page.click("#s01-import")]);
  await chooser.accept([path]);
}
async function checkNative(ctx) {
  const { page } = ctx;
  const dialog = new Promise((resolve, reject) =>
    page.once("dialog", async (modal) => {
      try {
        ctx.equal(modal.type(), "beforeunload", "真实刷新触发浏览器离开提示");
        await modal.dismiss();
        resolve();
      } catch (error) {
        reject(error);
      }
    })
  );
  const session = await page.createCDPSession();
  try {
    await Promise.all([dialog, session.send("Page.reload")]);
    ctx.equal(await value(page), order, "取消原生导航后原稿仍在");
  } finally {
    await session.detach();
  }
}
async function handoff(ctx, shot) {
  const { page } = ctx;
  await click(page, '[data-catalog-id="image.ocr"] .bt-catalog-open');
  const root = 'main[data-tool-id="image.ocr"]';
  await waitVisible(page, root);
  const field = "#s21-text";
  // 从合成页面截取订单两行，真实识别后仅修正局部，不构造整篇识别结果。
  const receipt = await ctx.newPage();
  await receipt.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await receipt.goto(await ctx.fixture(orderPage));
  await receipt.evaluate(() => document.fonts.ready.then(() => true));
  const path = await ctx.file(
    "校正订单.png",
    await receipt.screenshot({ type: "png", clip: { x: 220, y: 296, width: 1000, height: 170 } }),
  );
  await receipt.close();
  await (await page.waitForSelector("#s21-file")).uploadFile(path);
  await waitVisible(page, "#s21-image");
  await click(page, "#s21-run:enabled");
  await page.waitForFunction(() => document.querySelector("#s21-text")?.value.length > 0);
  let current = await value(page, field);
  const edits = corrections(current, ocr);
  console.log("00b 合成订单真实识别", JSON.stringify({ current, edits }));
  ctx.assert(current.split("\n").length === 2 && edits.length <= 4, "识别为两行，至多四处局部差异");
  for (const { start, end, value: replacement } of edits) {
    ctx.assert(replacement !== "\n" && current.slice(start, end) !== "\n", "保留原始换行");
    await page.$eval(
      field,
      (el, a, b) => {
        el.focus();
        el.setSelectionRange(a, b);
      },
      start,
      end,
    );
    if (replacement) await page.keyboard.sendCharacter(replacement);
    else await page.keyboard.press("Backspace");
    current = current.slice(0, start) + replacement + current.slice(end);
    ctx.equal(await value(page, field), current, "仅改动本次选段");
  }
  await page.keyboard.press("End");
  ctx.equal(await value(page, field), ocr, "21 校正两行后保留换行、货币符号和金额精度");
  async function offer(mode, suffix = "") {
    await waitVisible(page, root);
    await page.waitForFunction(() => {
      const buttons = document.querySelectorAll(
        'main[data-tool-id="image.ocr"] button:not(:disabled)',
      );
      return [...buttons].some((b) =>
        b.offsetWidth && (b.id === "s21-markdown" || /markdown/i.test(b.textContent))
      );
    });
    const command = await page.evaluateHandle(() =>
      [...document.querySelectorAll('main[data-tool-id="image.ocr"] button:not(:disabled)')]
        .find((b) => b.offsetWidth && (b.id === "s21-markdown" || /markdown/i.test(b.textContent)))
    );
    await command.asElement().click();
    await command.dispose();
    await click(page, '[data-destination="local"]');
    const card = '.studio-card[data-choice="' + mode + '"]';
    await waitVisible(page, card);
    ctx.equal(await page.$$eval(".studio-card", (items) => items.map((i) => i.dataset.choice)), [
      "below",
      "cursor",
      "append",
      "new",
    ], "仅提供四个安全落点");
    ctx.equal(
      await page.$eval(".studio-preview", (e) => e.textContent),
      ocr,
      "确认框展示真实校正稿",
    );
    ctx.equal(await value(page), order, "确认前未改动已有笔记");
    if (mode !== "below") await page.click(card);
    ctx.equal(
      await page.$eval(card, (e) => e.getAttribute("aria-pressed")),
      "true",
      "确认落点选中",
    );
    await shot(
      "00b",
      "before-" + mode + suffix,
      "选择 " + mode,
      "显示已有文稿名、当前位置和待插入的两行",
    );
  }
  async function back() {
    await click(page, ".studio-navigation .btn-ghost");
    await click(page, primary);
    await waitVisible(page, field);
    ctx.equal(await value(page, field), ocr, "返回 21 保留校正文字");
  }
  await offer("below");
  await page.click(cancel);
  await waitVisible(page, field);
  ctx.equal(await value(page, field), ocr, "取消插入回到 OCR");
  await shot("00b", "cancel", "取消下插", "校正文字未丢失");
  await offer("cursor");
  await page.click(primary);
  await match(page, order.slice(0, end) + ocr + order.slice(end));
  await shot("00b", "cursor", "按光标插入", "不额外添加连接换行");
  await click(page, "#s01-undoinsert");
  await match(page, order);
  await back();
  await offer("below", "-confirm");
  await page.click(primary);
  await match(page, below);
  ctx.equal(
    await page.$eval(source, (e) => [e.value.split("\n").length, [...e.value].length]),
    [30, 400],
    "28 行 372 字符增加两行和连接换行",
  );
  ctx.equal(await page.$$eval(".s01-gutter .s01-added", (rows) => rows.map((x) => x.textContent)), [
    "11",
    "12",
  ], "精确标记新增第 11–12 行");
  ctx.equal((await value(page)).split("\n")[12], order.split("\n")[10], "原第 11 行移至 13");
  ctx.assert(
    await page.$eval(
      ".s01-done strong",
      (el) => ["11", "12", "13", "27"].every((n) => el.textContent.includes(n)),
    ),
    "完成条列出插入行号、27 字符和移至第 13 行的原待办",
  );
  await shot("00b", "inserted", "确认第 10 行下插", "显示完成条和原第 11 行的新位置");
  await page.click("#s01-undoinsert");
  await match(page, order);
  ctx.equal(
    await page.$eval(source, (e) => [e.selectionStart, e.selectionEnd]),
    [end, end],
    "撤销一次恢复原光标",
  );
  await waitVisible(page, dirty);
  ctx.equal(await page.$eval(source, (e) => [e.value.split("\n").length, [...e.value].length]), [
    28,
    372,
  ], "撤销后核对实际行数与码点数");
  await shot("00b", "undo", "撤销本次插入", "恢复 28 行、372 字符，仍未保存");
  await page.click("#s01-redo");
  await match(page, below);
  await shot("00b", "redo", "重做一次", "恢复 30 行、400 字符");
  await page.click("#s01-undo");
  await back();
  await offer("append");
  await page.click(primary);
  await match(page, order + "\n" + ocr);
  await shot("00b", "append", "末尾追加", "代码围栏完整，仅补一个 LF");
  await page.click("#s01-undo");
  await back();
  await offer("new");
  await page.click(primary);
  await match(page, ocr);
  await shot("00b", "new", "新建独立笔记", "新稿只含校正文本");
  await click(page, ".studio-navigation button:last-child");
  await waitVisible(page, "dialog .studio-cards");
  const old = await page.evaluateHandle(
    (name) =>
      [...document.querySelectorAll("dialog .studio-cards button")].find((b) =>
        b.textContent.includes(name)
      ),
    fileName,
  );
  await old.asElement().click();
  await old.dispose();
  await click(page, primary);
  await match(page, order);
  ctx.equal(await page.$eval(source, (e) => e.selectionStart), end, "另开保留原稿与光标");
  await shot("00b", "original", "切回原稿", "正文逐字不变");
}

export async function run(ctx) {
  const { page } = ctx;
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  const shot = (id, state, action, expected) =>
    ctx.shot(id, state, {
      fixture: id === "00b" ? "订单导出说明与 21 手动校正的订单文字" : fileName,
      entry: id === "00b" ? "21 → 01" : "Markdown 编辑器",
      action,
      expected,
    });
  await ctx.open("01");
  await waitVisible(page, source);
  ctx.equal(await value(page), "", "直接打开为空稿");
  await shot("01a", "blank", "打开编辑器", "双栏空白、无网页内容");
  const path = await ctx.file(fileName, original),
    another = await ctx.file("接口笔记.md", "# 接口笔记");
  const bad = await ctx.file("无效编码.md", new Uint8Array([255]));
  await chooseFile(page, bad);
  await page.waitForFunction(() => document.querySelector(".studio-toast")?.textContent.trim());
  ctx.equal(await value(page), "", "UTF-8 解码失败保留原稿");
  await chooseFile(page, path);
  await match(page, original);
  await waitVisible(page, task);
  ctx.assert(
    await page.$eval(
      ".studio-toast",
      (e) => !e.textContent.trim() && !e.classList.contains("is-error"),
    ),
    "合法文件移除旧错误",
  );
  const session = await page.createCDPSession();
  try {
    const { x, y } = await page.$eval(source, (e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x + 20, y: r.y + 20 };
    });
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await session.send("Input.dispatchDragEvent", {
        type,
        x,
        y,
        data: { items: [], files: [another], dragOperationsMask: 1 },
      });
    }
    await match(page, "# 接口笔记");
    await shot("01a", "dropped", "从本地拖入 Markdown 文件", "读取实际文件正文");
    await chooseFile(page, path);
    await match(page, original);
    await waitVisible(page, task);
  } finally {
    await session.detach();
  }

  await shot("01", "import", "导入本地文稿", "第十行未勾选，表格和代码同时存在");
  await page.click(task);
  ctx.equal(await value(page), order, "反写任务，不改相邻行");
  await waitVisible(page, dirty);
  await waitVisible(page, '#s01-task[aria-pressed="true"]');
  ctx.equal(await page.$$eval(".s01-doc tbody tr", (rows) => rows.length), 3, "字段表三行");
  await shot("01", "checked", "勾选第十行", "预览已更新，仍未保存");
  await page.click("#s01-undo");
  await match(page, original);
  await shot("01", "undo", "撤销任务", "原稿恢复");
  await page.click("#s01-redo");
  await match(page, order);
  await shot("01", "redo", "重做任务", "第十行恢复已勾选");
  await checkDownload(ctx, "#s01-download", true);
  ctx.equal(await ctx.clipboard(() => page.click("#s01-copysource")), order, "复制全文源码");
  await page.click('[data-value="source"]');
  await shot("01a", "source", "仅源码", "保留写作工具栏");
  await page.click('[data-value="preview"]');
  ctx.assert(await page.$eval("#tool-controls", (e) => e.hidden), "仅预览收起写作工具栏");
  ctx.equal(
    await ctx.clipboard(() => page.click(".s01-copy-code")),
    order.split("\n").slice(23, 27).join("\n"),
    "代码不含围栏、行号或高亮标记",
  );
  await shot("01a", "preview", "复制 SQL", "仅预览且单独复制成功");
  await page.click('[data-value="split"]');
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await page.$eval(".s01-preview", (el) => el.scrollTop = 0);
  await page.waitForFunction(() => matchMedia("(prefers-color-scheme: dark)").matches);
  await shot("01a", "dark", "切换暗色", "第七至十一行对齐且可读");
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 2 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "720 窄屏无页面横向溢出",
  );
  await shot("01a", "narrow", "缩至 720 像素", "纵向对照保留操作入口");
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await page.focus(".s01-handle");
  await page.keyboard.press("ArrowRight");
  ctx.equal(
    await page.$eval(".s01-handle", (el) => el.getAttribute("aria-valuenow")),
    "55",
    "键盘调整分栏",
  );
  await page.keyboard.press("ArrowLeft");
  await checkNative(ctx);
  for (
    const [kind, trigger] of [["replace", () => chooseFile(page, another)], [
      "clear",
      () => page.click("#s01-clear"),
    ], ["leave", () => page.click(".studio-catalog")]]
  ) {
    await trigger();
    await waitVisible(page, confirm);
    ctx.equal(
      await page.$eval(".studio-guard-current bdi", (e) => e.textContent),
      fileName,
      "保护原文件名",
    );
    ctx.assert(
      await page.$eval(".studio-guard-current strong", (e) => /28.*372/.test(e.textContent)),
      "保护稿行数与字符",
    );
    await waitVisible(page, ".studio-guard-note");
    if (kind === "replace") {
      ctx.assert(
        await page.$eval("dialog[open] h2", (e) => e.textContent.includes("接口笔记.md")),
        "导入标题",
      );
    }
    if (kind === "replace") await shot("01a", "replace", "尝试导入新文件", "提示保护旧稿");
    await shot("01b", kind, "触发 " + kind, "可取消、先下载或确认");
    await page.keyboard.press("Escape");
    await page.waitForSelector("dialog[open]", { hidden: true });
    ctx.equal(await value(page), order, "取消 " + kind + " 原稿完整");
    await shot("01b", kind + "-cancel", "取消 " + kind, "回到原文");
    await trigger();
    await waitVisible(page, save);
    await checkDownload(ctx, save);
    await waitVisible(page, confirm);
    await waitVisible(page, "dialog.studio-guard-retained .studio-guard-kept");
    ctx.assert(
      !await page.$(save) && await page.$eval(cancel, (e) => document.activeElement === e),
      "下载后移除下载入口，聚焦继续编辑",
    );
    ctx.equal(await value(page), order, "下载后未自动执行 " + kind);
    await shot("01b", kind + "-download", "先下载原稿", "明确确认前保留旧稿");
    await page.click(confirm);
    if (kind === "leave") {
      await waitVisible(page, "dialog.studio-directory");
      await shot("01b", "directory", "确认返回目录", "目录打开");
    } else if (kind === "replace") {
      await match(page, "# 接口笔记");
      await shot("01b", "replaced", "确认替换", "导入新稿");
      await chooseFile(page, path);
      await match(page, original);
      await click(page, task);
      await match(page, order);
    } else {
      await match(page, "");
      await shot("01b", "cleared", "确认清空", "源码为空");
      await page.click("#s01-undo");
      await match(page, order);
    }
  }
  await handoff(ctx, shot);
  await page.focus(source);
  await page.$eval(source, (e) => e.setSelectionRange(e.value.length, e.value.length));
  await page.keyboard.sendCharacter("\n".repeat(90) + ("\n\n" + order).repeat(12));
  await page.waitForFunction(() =>
    document.querySelectorAll(".s01-doc:not([aria-busy]) h1").length === 13
  );
  // 故意增加 90 个空行，整篇按百分比滚动将错过目标段落。
  for (const [index, reverse] of [[3, false], [7, true]]) {
    const point = await page.evaluate(({ index, reverse }) => {
      const left = document.querySelector(".s01-source"),
        right = document.querySelector(".s01-preview");
      const block = document.querySelectorAll(".s01-doc h1")[index].closest("section");
      const style = getComputedStyle(left);
      const x = parseFloat(style.paddingTop) +
        (Number(block.dataset.start) - 1) * parseFloat(style.lineHeight);
      const y = block.getBoundingClientRect().top - right.getBoundingClientRect().top +
        right.scrollTop;
      const linear = x / (left.scrollHeight - left.clientHeight) *
        (right.scrollHeight - right.clientHeight);
      if (reverse) right.scrollTop = y;
      else left.scrollTop = x;
      return { x, y, linear, line: block.dataset.start };
    }, { index, reverse });
    ctx.assert(
      Math.abs(point.y - point.linear) > 20,
      "非均匀段落锚点与百分比位置相差 " + Math.round(Math.abs(point.y - point.linear)) + " 像素",
    );
    await page.waitForFunction(
      ({ x, y }) =>
        Math.abs(document.querySelector(".s01-source").scrollTop - x) < 3 &&
        Math.abs(document.querySelector(".s01-preview").scrollTop - y) < 3,
      {},
      point,
    );
    const [a, b] = await page.evaluate(
      () => [
        document.querySelector(".s01-source").scrollTop,
        document.querySelector(".s01-preview").scrollTop,
      ],
    );
    ctx.assert(
      Math.abs(a - point.x) < 3 && Math.abs(b - point.y) < 3,
      "第 " + point.line + " 行，实际 " + a + " / " + b + "，期望 " + point.x + " / " + point.y,
    );
    await shot(
      "01",
      reverse ? "reverse" : "scroll",
      reverse ? "预览滚动到中段" : "长文滚动源码",
      "两侧同一标题对齐",
    );
  }
  await page.$eval(".s01-preview", (e) => e.scrollTop = e.scrollHeight);
  await page.waitForFunction(() => {
    const e = document.querySelector(".s01-source");
    return Math.abs(e.scrollHeight - e.clientHeight - e.scrollTop) < 2;
  });
  const [actual, expected] = await page.$eval(
    source,
    (e) => [e.scrollTop, e.scrollHeight - e.clientHeight],
  );
  ctx.assert(
    expected > 0 && Math.abs(actual - expected) < 2,
    "预览滚到底时源码位置 " + actual + "，末行 " + expected,
  );
  const requests = [];
  const watch = (req) => {
    if (/^https?:/.test(req.url())) requests.push(req.resourceType());
  };
  page.on("request", watch);
  await page.focus(source);
  await page.keyboard.sendCharacter(
    "\n\n![图](https://docs.example.test/never.png)\n\n<script>bad()</script>",
  );
  await page.waitForSelector(".s01-doc .md-preview-image");
  ctx.equal(
    await page.$$(".s01-doc img,.s01-doc script").then((list) => list.length),
    0,
    "手写图片无请求节点，HTML 仅为文本",
  );
  await shot("01a", "safe", "插入手写远程图与标签", "显示地址和替代文字，不发起请求");
  page.off("request", watch);
  ctx.equal(requests, [], "手写图片和标签在实际预览期间无 HTTP 或 HTTPS 请求");
  ctx.assert(
    await page.$eval(
      ".s01-doc .md-preview-image",
      (el) => el.textContent.includes("https://docs.example.test/never.png"),
    ),
    "显示手写远程地址",
  );
  await checkBulk(ctx, source);
}
