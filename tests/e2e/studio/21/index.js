// SPDX-License-Identifier: GPL-3.0-or-later
import { corrections } from "./correction.js";
import { checkOrder } from "../18/pixels.js";
import { orderPage } from "../18/fixture.js";

const text = "订单编号 ORD-1042\n订单金额 ¥ 120.00";
const field = "#s21-text", target = 'dialog [data-destination="new"]';
const s18 = (id) => '[data-s18="' + id + '"]';
export async function run(ctx) {
  const page = await ctx.open("21");
  const wait = (selector) => page.waitForSelector(selector, { visible: true });
  const click = async (selector) => {
    await wait(selector);
    await page.click(selector);
  };
  const value = () => page.$eval(field, (e) => e.value);
  const shot = (id, state, action, expected, fixture = "18 合成订单，真实合并两处遮盖") =>
    ctx.shot(id, state, { fixture, entry: "图片文字识别", action, expected });
  const upload = async (selector, path) => {
    const input = await page.waitForSelector(selector);
    await input.uploadFile(path);
  };
  const select = async (a, b) => {
    await page.$eval(
      field,
      (el, a, b) => {
        el.focus();
        el.setSelectionRange(a, b);
      },
      a,
      b,
    );
    await page.waitForFunction(() => !document.querySelector("#s21-clear-selection").hidden);
  };
  const received = async (selector, expected) => {
    await page.waitForFunction(
      (selector, expected) => document.querySelector(selector)?.value === expected,
      {},
      selector,
      expected,
    );
    ctx.equal(
      await page.$eval(selector, (e) => e.value),
      expected,
      "目标事务已逐字写入 " + selector,
    );
  };
  const correct = async (real) => {
    const edits = corrections(real, text);
    ctx.assert(
      edits.length <= 4 &&
        edits.every((e) => e.value !== "\n" && real.slice(e.start, e.end) !== "\n"),
      "仅允许校正至多四处局部差异，不能重写行或换行 " + JSON.stringify(edits),
    );
    let current = real;
    for (const { start, end, value: replacement } of edits) {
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
      const next = current.slice(0, start) + replacement + current.slice(end);
      ctx.equal(await value(), next, "只修正单处错误，保留其他原始字符");
      await click("#s21-undo");
      ctx.equal(await value(), current, "撤销恢复本次修改前的文字");
      await click("#s21-redo");
      ctx.equal(await value(), next, "重做仅恢复本次修正");
      current = next;
    }
    ctx.equal(await value(), text, "校正后恰好两行，无末尾换行");
    return edits.length;
  };
  ctx.equal(
    [Array.from(text).length, text.indexOf("ORD-1042"), text.indexOf("\n")],
    [27, 5, 13],
    "27 码点，编号起点 5，换行位置 13",
  );
  const viewport = (width) =>
    page.setViewport({ width, height: width === 720 ? 830 : 900, deviceScaleFactor: 1 });
  await viewport(1440);
  await wait("#s21-import");
  await shot("21a", "empty", "独立打开", "无主动读取，有文件、粘贴、手动入口", "空白页");
  await upload("#s21-file", await ctx.file("broken.png", new Uint8Array([2, 4, 7])));
  await wait('#tool-status[data-state="error"]');
  ctx.assert(!await page.$("#s21-image"), "坏图不产生画布");
  await shot("21a", "bad-file", "导入损坏图片", "可重试，保留空白入口", "损坏 PNG");
  const source = await ctx.newPage();
  await source.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await source.goto(await ctx.fixture(orderPage));
  await source.evaluate(() => document.fonts.ready.then(() => true));
  const originalImage = await source.screenshot({
    type: "png",
    clip: { x: 160, y: 110, width: 1120, height: 680 },
  });
  const sample = await ctx.file("order.png", originalImage);
  await source.close();
  await ctx.open("18");
  await upload(s18("file"), sample);
  await wait('.s18-stage[data-width="1120"]');
  await click(s18("mask"));
  const inputs = async (selector, rect) => {
    await page.$$eval(selector, (items, rect) => {
      if (items.length !== 4) throw new Error("需要四个坐标");
      items.forEach((e, i) => {
        e.value = String(rect[i]);
        e.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }, rect);
  };
  for (const [i, rect] of [[596, 406, 469, 45], [742, 486, 323, 45]].entries()) {
    await click(s18("select"));
    await inputs(".s18-fields input[type=number]", rect);
    await click(s18("apply"));
    await wait('.s18-stage[data-masks="' + (i + 1) + '"]');
    await page.waitForSelector(s18("stop") + "[hidden]");
  }
  const merged = await ctx.download(() => click(s18("save")));
  const offer = async (destination) => {
    for (const name of ["more", "ocr", "send-ocr"]) await click(s18(name));
    await click('[data-destination="' + destination + '"]');
  };
  await offer("new");
  await wait("#s21-image");
  await page.waitForFunction(() =>
    document.querySelector("#s21-image")?.width === 1120 &&
    document.querySelector("#s21-image")?.height === 680 && !document.querySelector("dialog[open]")
  );
  const pixels = () => checkOrder(ctx, originalImage, merged.bytes, "ocr");
  ctx.equal(
    await pixels(),
    [1120, 680, true, 255, 255, 255, 255],
    "实际收到原尺寸，两块全部不透明黑色，白色对照点不变",
  );
  const region = async (rect) => {
    await click("#s21-coordinates");
    await inputs(".s21-fields input", rect);
    await click("#s21-apply");
    await wait("#s21-region");
  };
  await region([60, 186, 1000, 170]);
  await shot("21", "source", "核对真实识别前的输入", "两处遮盖，订单两行在识别框内");
  await click("#s21-run");
  await page.waitForFunction(() => document.querySelector("#s21-text").value.length > 0);
  const real = await value();
  await shot("21", "real", "真实线程识别原图选区", "原始结果 " + JSON.stringify(real));
  ctx.assert(
    real.split("\n").length === 2 && real.includes("1042") && real.includes("120"),
    "真实离线识别的两行及数值，原始输出 " + JSON.stringify(real),
  );
  const edits = await correct(real);
  await shot(
    "21",
    "corrected",
    edits ? "校正真实识别的差异" : "无差异，未改写",
    "只读原图、框选与两行 27 字符",
  );
  await select(5, 13);
  await page.focus("#s21-copy");
  ctx.equal(
    await ctx.clipboard(() => click("#s21-copy")),
    "ORD-1042",
    "移焦后真实剪贴板只有八字符",
  );
  await shot("21a", "selection", "选中八字符，移至复制按钮", "保留选段和图像范围");
  const out = await ctx.download(() => click("#s21-save"));
  ctx.assert(out.name.endsWith(".txt") && out.mime.startsWith("text/plain"), "文本文件名与 MIME");
  ctx.equal(new TextDecoder().decode(out.bytes), "ORD-1042", "导出仅含选段");
  await click("#s21-clear-selection");
  await wait("#s21-region");
  await click('#s21-layout [data-value="merge"]');
  ctx.equal(
    await ctx.clipboard(() => click("#s21-copy")),
    text.replace("\n", " "),
    "段落仅合并输出",
  );
  ctx.equal(await value(), text, "原稿仍保留 LF");
  await shot("21a", "merge", "切换合并段落", "一行预览和两行原稿共存");
  await click('#s21-layout [data-value="lines"]');
  await page.select("#s21-language", "en");
  ctx.assert(
    await page.evaluate(() =>
      ["save", "copy", "markdown", "batch"].every((id) =>
        document.querySelector("#s21-" + id).disabled
      )
    ),
    "语言漂移后旧结果不可直接输出",
  );
  await page.select("#s21-language", "mixed");
  // 如果真实识别没有错字，只在保护场景追加手动批注，之后撤销，不伪造识别错误。
  const protectedText = edits ? text : text + " ✓";
  if (!edits) {
    await page.$eval(field, (e) => {
      e.focus();
      e.setSelectionRange(e.value.length, e.value.length);
    });
    await page.keyboard.sendCharacter(" ✓");
  }
  await click("#s21-run");
  await wait("#s21-cancel");
  await shot("21a", "rerun-guard", "再次识别", "保护校正稿，默认取消");
  const original = await ctx.download(() => click("dialog .btn-soft"));
  ctx.equal(new TextDecoder().decode(original.bytes), protectedText, "保护性下载完整原稿");
  await click("#s21-cancel");
  ctx.equal(await value(), protectedText, "下载不替代确认");
  await upload("#s21-file", sample);
  await wait("#s21-cancel");
  await shot("21a", "change-guard", "更换图片", "独立的换图保护");
  await page.keyboard.press("Escape");
  await wait("#s21-image");
  ctx.equal(await pixels(), [1120, 680, true, 255, 255, 255, 255], "换图取消不丢遮盖或校正");
  // 在真正启动线程后首次进入识别阶段同步停止，避免用延时猜测进度。
  await page.evaluate(() => {
    const bar = document.querySelector(".s21-notice progress");
    const observer = new MutationObserver(() => {
      if (bar.hasAttribute("value")) {
        observer.disconnect();
        document.querySelector("#s21-stop").click();
      }
    });
    observer.observe(bar, { attributes: true, attributeFilter: ["value"] });
  });
  await click("#s21-run");
  await click("#s21-replace");
  await wait("#s21-continue");
  ctx.equal(await value(), protectedText, "真实进度停止保留校正");
  await shot("21a", "real-stop", "真实进度触发停止", "显示已停止，原图、框选与校正仍在");
  await viewport(720);
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "720 无根横滚",
  );
  await shot("21a", "narrow", "缩窄至 720", "纵向可滚动，无根横滚");
  await viewport(1440);
  if (!edits) await click("#s21-undo");
  await received(field, text);
  await click("#s21-markdown");
  await click(target);
  await wait(".s01-source");
  await received(".s01-source", text);
  ctx.equal(await page.$eval(".s01-source", (e) => e.value), text, "新建 Markdown 收到校正版");
  const back = async () => {
    await click(".studio-navigation button:first-child");
    await page.waitForSelector("dialog.studio-dialog[open],#s21-text,.s18-stage");
    if (await page.$("dialog.studio-dialog[open]")) {
      await click("dialog .studio-dialog-buttons .btn-primary");
    }
  };
  await back();
  await wait(field);
  await click("#s21-batch");
  await click(target);
  await wait('[data-s03="A"]');
  await received('[data-s03="A"]', text);
  ctx.equal(await page.$eval('[data-s03="A"]', (e) => e.value), text, "03 名单 A 收到校正版");
  await back();
  await wait(field);
  if (!edits) {
    await page.$eval(field, (e) => {
      e.focus();
      e.setSelectionRange(e.value.length, e.value.length);
    });
    await page.keyboard.sendCharacter(" ✓");
  }
  await back();
  await wait(".s18-stage");
  await offer("local");
  await wait('dialog [data-choice="replace"]');
  const prior = await ctx.download(() => click("dialog .btn-soft"));
  ctx.equal(new TextDecoder().decode(prior.bytes), protectedText, "既有目标下载原稿");
  await click("dialog .studio-dialog-buttons button:first-child");
  await wait(".s18-stage");
  await offer("local");
  await click('dialog [data-choice="replace"]');
  await click("dialog .studio-dialog-buttons .btn-danger-outline");
  await wait("#s21-previous");
  await page.waitForFunction(() =>
    document.querySelector("#s21-text")?.value === "" &&
    document.querySelector("#s21-image")?.width === 1120 && !document.querySelector("dialog[open]")
  );
  await received(field, "");
  ctx.equal(await pixels(), [1120, 680, true, 255, 255, 255, 255], "等交接实际落图并复验遮盖像素");
  await click("#s21-previous");
  ctx.equal(await value(), protectedText, "确认替换可一次撤销");
  await back();
  await wait(".s18-stage");
  await offer("local");
  await click('dialog [data-choice="new"]');
  await click("dialog .studio-dialog-buttons .btn-primary");
  await wait("#s21-image");
  await page.waitForFunction(() =>
    document.querySelector("#s21-text")?.value === "" &&
    document.querySelector("#s21-image")?.width === 1120 && !document.querySelector("dialog[open]")
  );
  await received(field, "");
  ctx.equal(await pixels(), [1120, 680, true, 255, 255, 255, 255], "等交接实际落图并复验遮盖像素");
  ctx.assert(await page.$eval("#s21-previous", (e) => e.hidden), "另开空白校正稿不携带原稿历史");
  await region([60, 186, 1000, 170]);
  await controlled(ctx, click, wait, shot, value, select);
}

// 仅以独立夹具复现原稿中的确定错字与百分比。前段真实识别、保护和交接全部完成后才注入。
async function controlled(ctx, click, wait, shot, value, select) {
  const { page } = ctx;
  await ctx.inject("ocr-fixture", async () => {
    await page.evaluate(() => {
      const Native = globalThis.Worker;
      let first = true;
      globalThis.restore21 = () => {
        globalThis.Worker = Native;
        delete globalThis.restore21;
      };
      globalThis.Worker = class extends Native {
        constructor(url, opts) {
          super(url, opts);
          if (!String(url).endsWith("/image_ocr/engine/worker.js")) return;
          super.terminate();
          this.postMessage = () =>
            queueMicrotask(() => {
              this.onmessage({ data: { type: "progress", percent: 64 } });
              if (first) {
                first = false;
                const text = "订单编号 ORD-1O42\n订单金额 ¥ 120.00";
                this.onmessage({
                  data: {
                    type: "done",
                    result: {
                      text,
                      confidence: .7,
                      lines: text.split("\n").map(() => ({ symbols: [] })),
                    },
                  },
                });
              }
            });
          queueMicrotask(() => this.onmessage({ data: { type: "ready" } }));
        }
      };
    });
    try {
      await click("#s21-run");
      await page.waitForFunction(() => document.querySelector("#s21-text").value.includes("1O42"));
      const at = (await value()).indexOf("1O42") + 1;
      ctx.equal(at, 10, "错字夹具第二个 O 的零基位置");
      await select(at, at + 1);
      await page.keyboard.sendCharacter("0");
      ctx.equal(await value(), text, "仅夹具中的 O 改为数字 0");
      await shot(
        "21",
        "fixture-correction",
        "手动替换单字符",
        "正确显示原词和修正词",
        "可控错字替身，非引擎结果",
      );
      await select(5, 13);
      await click("#s21-run");
      await click("#s21-keep");
      await wait('progress[value="64"]');
      await shot("21a", "fixture-progress", "重识别至 64%", "可停止，尚未完成", "进度替身");
      await click("#s21-stop");
      await wait("#s21-continue");
      ctx.equal(await page.$eval(field, (e) => [e.value, e.selectionStart, e.selectionEnd]), [
        text,
        5,
        13,
      ], "停止后文字及选择不变");
      await shot(
        "21a",
        "fixture-stopped",
        "停止 64% 夹具任务",
        "校正稿、选段与图片选区保留",
        "进度替身",
      );
    } finally {
      await page.evaluate(() => globalThis.restore21());
    }
  });
}
