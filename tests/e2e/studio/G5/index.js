// SPDX-License-Identifier: GPL-3.0-or-later
import { flow } from "../flows/ui.js";
import { capture } from "../20/capture.js";
import { checkOrder } from "../18/pixels.js";
import { corrections } from "../21/correction.js";
import { ocr, order } from "../01/sample.js";

export async function run(ctx) {
  const { page, wait, click, send, back, shot, value, text, fill } = flow(
    ctx,
    "01 草稿 → 18 → 20 → 18 → 21 → 01",
    "1120 × 680 订单与未保存的订单导出说明",
  );
  const editor = ".s01-source", field = "#s21-text";
  const end = order.indexOf("\n- [ ] 与财务");
  const inserted = order.slice(0, end) + "\n" + ocr + order.slice(end);
  async function verifyNote(expected, counts) {
    await wait(".s01-name + .tag-warn:not([hidden])");
    const actual = await value(editor);
    ctx.equal(actual, expected, "逐字核对正文、任务、表格及 SQL");
    ctx.equal([actual.split("\n").length, [...actual].length], counts, "未保存文稿行数及字符数");
  }
  await ctx.open("01");
  const path = await ctx.file(
    "订单导出说明.md",
    order.replace("- [x] 核对导出列", "- [ ] 核对导出列"),
  );
  const [chooser] = await Promise.all([page.waitForFileChooser(), click("#s01-import")]);
  await chooser.accept([path]);
  await click('input[data-line="10"]');
  await verifyNote(order, [28, 372]);
  await page.focus(editor);
  await page.$eval(editor, (e, n) => e.setSelectionRange(n, n), end);
  await shot("draft", "未保存的第十行已完成", "勾选导出列");
  // 复用真实区域截图，目录切换保留当前工作台内的原稿。
  let source;
  const compress = await capture({
    ...ctx,
    async open(key) {
      ctx.equal(key, "18", "从文稿目录切到网页截图");
      await click(".studio-catalog");
      // 01 先保护未保存文稿，确认本次离开才会打开同一工作台的目录。
      const guard = "dialog.studio-guard[open]";
      await wait(guard);
      ctx.equal(
        await text(guard + " .studio-guard-current bdi"),
        "订单导出说明.md",
        "离开保护对应原稿",
      );
      ctx.equal(await value(editor), order, "确认离开前原稿完整");
      await click(guard + " .studio-dialog-buttons .btn-danger");
      await click(
        'dialog.studio-directory[open] [data-catalog-id="page.capture"] .bt-catalog-open',
      );
      await wait("[data-s18=region]");
      return page;
    },
    async newPage() {
      source = await ctx.newPage();
      return source;
    },
  });
  const original = await source.screenshot({
    type: "png",
    clip: { x: 160, y: 110, width: 1120, height: 680 },
  });
  await page.bringToFront();
  const merged = await ctx.download(() => click("[data-s18=save]:enabled"));
  await checkOrder(ctx, original, merged.bytes);
  await shot("masked", "原尺寸两处不透明黑块", "遮盖地址和电话并下载合并图");
  await compress("new");
  await wait("[data-s20=download]:enabled");
  ctx.equal(
    await page.$$eval(".s20-row", (els) => els.map((e) => [e.dataset.source, e.dataset.state])),
    [["page.capture", "ready"]],
    "仅有合并副本",
  );
  await wait(".s20-before canvas");
  const png = await page.$eval(".s20-before canvas", (c) => c.toDataURL().split(",")[1]);
  await checkOrder(ctx, original, merged.bytes, Uint8Array.from(atob(png), (c) => c.charCodeAt(0)));
  const webp = await ctx.download(() => click("[data-s20=download]"));
  ctx.equal(webp.mime, "image/webp", "真实下载 WebP");
  const decoded = await page.evaluate(async (bytes) => {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const canvas = new OffscreenCanvas(image.width, image.height);
    const g = canvas.getContext("2d");
    g.drawImage(image, 0, 0);
    image.close();
    const pixel = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data);
    return [canvas.width, canvas.height, pixel(1, 1), pixel(642, 424), pixel(876, 504)];
  }, Array.from(webp.bytes));
  ctx.equal(decoded.slice(0, 2), [1120, 680], "解码后尺寸不变");
  ctx.assert(
    decoded[2][0] > 245 &&
      decoded.slice(3).every((p) => p[3] === 255 && Math.max(...p.slice(0, 3)) <= 10),
    "压缩后两处黑色与白色对照",
  );
  await shot("compressed", "原尺寸 WebP，遮盖仍在", "下载并解码");
  await back("[data-s18=save]:enabled");
  ctx.equal(
    (await ctx.download(() => click("[data-s18=save]"))).bytes,
    merged.bytes,
    "返回后同一合并图逐字节不变",
  );
  await click("[data-s18=more]");
  await click("[data-s18=ocr]");
  await wait(".s18-review[open]");
  await shot("review", "只发合并图", "复核待识别图");
  await send("[data-s18=send-ocr]");
  await wait("#s21-image");
  await checkOrder(ctx, original, merged.bytes, "ocr");
  await click("#s21-coordinates");
  for (const [name, n] of Object.entries({ x: 60, y: 186, width: 1000, height: 170 })) {
    await fill(".s21-fields input[name=" + name + "]", String(n));
  }
  await click("#s21-apply");
  await wait("#s21-region");
  const region = () =>
    page.$eval("#s21-region", (e) => [e.style.left, e.style.top, e.style.width, e.style.height]);
  const rect = await region();
  await click("#s21-run:enabled");
  await page.waitForFunction(() => document.querySelector("#s21-text")?.value.length > 0);
  let raw = await value(field);
  await shot("recognized", "识别原文 " + JSON.stringify(raw), "真实引擎识别框内两行");
  const edits = corrections(raw, ocr);
  ctx.assert(
    raw.split("\n").length === 2 && /1[O0]42/.test(raw) && raw.includes("120") && edits.length <= 4,
    "真实识别订单号和金额，仅允许少量校正",
  );
  for (const { start, end, value: replacement } of edits) {
    ctx.assert(
      !replacement.includes("\n") && !raw.slice(start, end).includes("\n"),
      "不能改写换行",
    );
    await page.$eval(
      field,
      (e, a, b) => {
        e.focus();
        e.setSelectionRange(a, b);
      },
      start,
      end,
    );
    if (replacement) await page.keyboard.sendCharacter(replacement);
    else await page.keyboard.press("Backspace");
    raw = raw.slice(0, start) + replacement + raw.slice(end);
    ctx.equal(await value(field), raw, "仅校正所选字符");
  }
  await page.keyboard.press("End");
  ctx.equal(await value(field), ocr, "两行校正稿完整");
  await shot("corrected", "两行 27 字符", "实际局部校正 " + edits.length + " 处");
  async function offer() {
    await send("#s21-markdown:enabled", "local");
    await wait('.studio-card[data-choice="below"][aria-pressed="true"]');
    ctx.equal(await text(".studio-preview"), ocr, "仅预览两行");
    ctx.equal(await value(editor), order, "预览不写原稿");
    ctx.equal(
      await page.$eval(editor, (e) => [e.selectionStart, e.selectionEnd]),
      [end, end],
      "保留第十行光标",
    );
  }
  await offer();
  await shot("preview", "原稿未改动", "选择已有文稿下插");
  await click("dialog[open] .studio-dialog-buttons button:first-child");
  await wait(field);
  ctx.equal(await value(field), ocr, "取消后保留校正稿");
  ctx.equal(await region(), rect, "取消后保留框选");
  await checkOrder(ctx, original, merged.bytes, "ocr");
  await shot("cancel", "校正稿和选区保留", "取消插入返回识别");
  await page.$eval(field, (e) => {
    e.focus();
    e.setSelectionRange(5, 13);
  });
  await wait("#s21-clear-selection");
  await send("#s21-markdown:enabled", "local");
  await wait(".studio-preview");
  ctx.equal(await text(".studio-preview"), "ORD-1042", "改变选段后预览仅八字符");
  ctx.equal(await value(editor), order, "第二次预览仍未改原稿");
  await shot("selection", "只有订单编号", "改选八字符再次预览");
  await page.keyboard.press("Escape");
  await click("#s21-clear-selection");
  await offer();
  await click("dialog[open] .studio-dialog-buttons .btn-primary");
  await wait("#s01-undoinsert");
  await verifyNote(inserted, [30, 400]);
  ctx.equal(await page.$$eval(".s01-gutter .s01-added", (els) => els.map((e) => e.textContent)), [
    "11",
    "12",
  ], "只新增两行");
  await shot("inserted", "原第十一行移至第十三行", "确认下插");
  await click("#s01-undoinsert");
  await verifyNote(order, [28, 372]);
  await shot("undo", "完整恢复未保存原稿", "一步撤销插入");
}
