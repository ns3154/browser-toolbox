// SPDX-License-Identifier: GPL-3.0-or-later
import { watchCapture } from "./watch.js";
import { checkOrder } from "../18/pixels.js";
import { orderPage, rowsPage } from "./fixture.js";

const button = (id) => '[data-s18="' + id + '"]';
const guard = "dialog.studio-dialog[open] .studio-dialog-buttons";
const stage = ".s18-stage";
// 使用浏览器原生解码器逐行检查下载，避免与产品的拼接及坐标算法共用预期值。
async function inspect(ctx, file, first = 0) {
  ctx.assert(file.mime === "image/png" && file.name.endsWith(".png"), "真实 PNG 下载及名称");
  if (first) {
    ctx.equal(
      file.name,
      first === 1 ? "screenshot-1-8000.png" : "screenshot-8001-14200.png",
      "分段下载名称与真实像素行一致",
    );
  }
  const result = await ctx.page.evaluate(
    async (bytes, first) => {
      const image = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: "image/png" }),
      );
      const { width, height } = image;
      const c = new OffscreenCanvas(width, height), g = c.getContext("2d");
      g.drawImage(image, 0, 0);
      image.close();
      if (first) {
        for (const x of [12, Math.floor(width / 2), width - 15]) {
          const line = g.getImageData(x, 0, 1, height).data;
          for (let y = 0; y < height; y++) {
            const n = y + first - 1, i = y * 4;
            if (
              line[i] !== n >> 8 || line[i + 1] !== (n & 255) || line[i + 2] !== 99 ||
              line[i + 3] !== 255
            ) return { badRow: n + 1, x };
          }
        }
      } else {
        for (const [x, y, w, h] of [[596, 406, 469, 45], [742, 486, 323, 45]]) {
          const data = g.getImageData(x, y, w, h).data;
          for (let i = 0; i < data.length; i++) {
            if (data[i] !== (i % 4 === 3 ? 255 : 0)) {
              return { badPixel: i, x, y };
            }
          }
        }
        if (
          g.getImageData(20, 20, 1, 1).data[0] !== 255 ||
          g.getImageData(876, 242, 1, 1).data[0] !== 246
        ) return { badBackground: true };
      }
      return { width, height };
    },
    Array.from(file.bytes),
    first,
  );
  ctx.assert(!!result.width, "下载像素完整，包含全部拼接接缝 " + JSON.stringify(result));
  return result;
}

export async function run(ctx) {
  const page = await ctx.open("18");
  const click = (id) => page.click(button(id));
  const wait = (selector) => page.waitForSelector(selector, { visible: true });
  const idle = () => page.waitForSelector(button("stop") + "[hidden]");
  const version = () => page.$eval(stage, (el) => Number(el.dataset.version || 0));
  const state = () =>
    page.$eval(stage, (el) => [el.dataset.width, el.dataset.height, el.dataset.masks].map(Number));
  const changed = async (v) => {
    await page.waitForFunction(
      (v) => Number(document.querySelector(".s18-stage").dataset.version) > v,
      {},
      v,
    );
    await idle();
  };
  const shot = (id, name, fixture, action, expected, p = page) =>
    ctx.shot(id, name, { fixture, entry: "网页截图", action, expected, page: p, zoom: "100%" });
  const edit = async (id) => {
    const v = await version();
    await click(id);
    await changed(v);
  };
  const confirm = async () => {
    await wait(guard + " .btn-danger");
    await page.click(guard + " .btn-danger");
  };
  const ready = () => wait(button("save") + ":enabled");
  await click("capture");
  await wait(".s18-notice");
  await idle();
  ctx.assert(await page.$eval(button("save"), (e) => e.disabled), "无普通网页时不给出可导出图片");
  await shot("18a", "restricted", "仅扩展和空白页", "请求区域截图", "受限提示、导入和返回");
  await click("back");
  const source = await ctx.newPage();
  const focus = await watchCapture(ctx, source);
  // captureVisibleTab 取原生内容区。仅设置模拟视口会让页面坐标与真实截屏宽高比不符。
  const native = await source.createCDPSession();
  const resize = async (width, height) => {
    // 由设置模拟的 Puppeteer 主会话解除，另开的 CDP 会话无法清除它的模拟设置。
    await source.setViewport(null);
    ctx.equal(source.viewport(), null, "已关闭来源页模拟");
    await source.evaluate(() =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
      )
    );
    const { windowId, bounds } = await native.send("Browser.getWindowForTarget");
    const dimensions = () => source.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
    const [w, h] = await dimensions();
    console.log("原生内容区", JSON.stringify({ w, h, width, height }));
    await native.send("Browser.setWindowBounds", {
      windowId,
      bounds: { width: bounds.width + width - w, height: bounds.height + height - h },
    });
    await source.waitForFunction(
      (w, h) => innerWidth === w && innerHeight === h,
      {},
      width,
      height,
    );
    console.log(
      "实际来源窗口",
      JSON.stringify({
        bounds: (await native.send("Browser.getWindowForTarget")).bounds,
        content: await dimensions(),
        layout: (await native.send("Page.getLayoutMetrics")).cssVisualViewport,
      }),
    );
    ctx.equal(await dimensions(), [width, height, 1], "原生窗口内容区与截屏尺寸一致");
  };
  // Chromium 会将 y proximity 规范化。由独立元素解析原书写意图，不在来源页写入任何样式。
  const recovery = () => {
    const probe = document.createElement("div");
    probe.style.scrollSnapType = "y proximity";
    const root = document.documentElement, style = root.style, computed = getComputedStyle(root);
    return {
      expected: probe.style.scrollSnapType,
      x: scrollX,
      y: scrollY,
      focus: document.activeElement?.id,
      tag: document.activeElement?.tagName,
      behavior: style.scrollBehavior,
      snap: style.scrollSnapType,
      priorities: ["scroll-behavior", "scroll-snap-type"].map((k) => style.getPropertyPriority(k)),
      computedBehavior: computed.scrollBehavior,
      computedSnap: computed.scrollSnapType,
    };
  };
  let initial;
  const load = async (html, width = 1440, height = 900) => {
    await source.bringToFront();
    await resize(width, height);
    await source.goto(await ctx.fixture(html));
    await source.evaluate(() => document.fonts.ready.then(() => true));
    if (html !== orderPage) {
      initial = await source.evaluate(recovery);
      console.log("长页初始", JSON.stringify(initial));
      ctx.assert(!!initial.expected, "浏览器能解析 y proximity");
      ctx.equal(initial, {
        expected: initial.expected,
        x: 0,
        y: 173,
        focus: "focus",
        tag: "DIV",
        behavior: "smooth",
        snap: initial.expected,
        priorities: ["", ""],
        computedBehavior: "smooth",
        computedSnap: initial.expected,
      }, "真实夹具初态符合 y proximity 和平滑滚动");
    }
    const image = html === orderPage
      ? await source.screenshot({ type: "png", clip: { x: 160, y: 110, width: 1120, height: 680 } })
      : null;
    await page.bringToFront();
    return image;
  };
  const picker = async (scope, resume = false) => {
    if (!resume) await click(scope);
    const v = await version();
    await click(resume ? "resume" : "capture");
    if (v) await confirm();
    if (!resume) {
      await wait("body > dialog:not(.studio-dialog) button");
      const title = await source.title();
      const pick = await page.evaluateHandle(
        (title) =>
          [...document.querySelectorAll("body > dialog button")].find((b) =>
            b.textContent.startsWith(title + "\n")
          ),
        title,
      );
      ctx.assert(!!pick.asElement(), "真实来源可选");
      await pick.asElement().click();
      await pick.dispose();
    }
    await source.waitForFunction(() =>
      document.hasFocus() && document.activeElement?.parentNode === document.documentElement &&
      document.activeElement.tagName === "DIV"
    );
    await focus("待授权");
    return v;
  };
  const approve = async () => {
    const yes = await page.evaluate(() => chrome.i18n.getMessage("studioPageSourceConfirm"));
    let current = await focus("操作后");
    for (let i = 0; i < 2 && current !== yes; i++) {
      await source.keyboard.press("Tab");
      current = await focus("Tab");
    }
    ctx.assert(!!yes && current === yes, "键盘焦点在原页允许本次操作");
    await source.keyboard.press("Enter");
  };
  const order = "1120 × 680 订单确认单";
  const originalImage = await load(orderPage);
  await picker("region");
  await source.keyboard.press("Escape");
  await idle();
  ctx.equal(await version(), 0, "原页取消后无结果");
  const before = await picker("region");
  await source.mouse.move(159, 110);
  await source.mouse.down();
  await source.mouse.move(1278, 790, { steps: 5 });
  await source.mouse.up();
  await source.keyboard.press("ArrowRight");
  await source.keyboard.down("Shift");
  await source.keyboard.press("ArrowRight");
  await source.keyboard.up("Shift");
  await shot(
    "18a",
    "region-selected",
    order,
    "拖动后用方向键移动、Shift 调整右边",
    "原页显示 1120 × 680 并可取消或确认",
    source,
  );
  await approve();
  await changed(before);
  ctx.equal(await state(), [1120, 680, 0], "区域截图按实际帧裁剪且未遮盖");
  await shot("18a", "confirmed", order, "原页确认后进入编辑", "同一订单仍未遮盖");
  const mark = async (values) => {
    await click("select");
    await page.$$eval(".s18-fields input[type=number]", (inputs, values) => {
      for (const [i, input] of inputs.entries()) {
        input.value = String(values[i]);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }, values);
    await edit("apply");
  };
  await mark([596, 406, 469, 45]);
  await mark([742, 486, 323, 45]);
  await edit("undo");
  ctx.equal(await state(), [1120, 680, 1], "只撤销第二处遮盖");
  await edit("redo");
  ctx.equal(await state(), [1120, 680, 2], "重做恢复两处");
  await click("more");
  await wait(button("ocr"));
  await shot(
    "18",
    "masked-menu",
    order,
    "重做后展开继续交给",
    "两处纯黑遮盖、尺寸、同版去向及底栏",
  );
  const focused = () => page.evaluate(() => document.activeElement?.dataset.s18);
  ctx.equal(
    await page.$$eval(".s18-menu button", (items) => items.map((b) => b.dataset.s18)),
    ["ocr", "compress", "color"],
    "按识别、压缩、取色列出三个已激活去向",
  );
  ctx.equal(await focused(), "ocr", "展开后聚焦首项");
  await page.keyboard.press("ArrowDown");
  ctx.equal(await focused(), "compress", "下键切换至压缩");
  for (
    const [key, target] of [
      ["ArrowDown", "color"],
      ["ArrowDown", "ocr"],
      ["ArrowUp", "color"],
      ["Home", "ocr"],
      ["End", "color"],
      ["ArrowUp", "compress"],
      ["ArrowUp", "ocr"],
    ]
  ) {
    await page.keyboard.press(key);
    ctx.equal(await focused(), target, "三个去向的菜单焦点 " + key + " → " + target);
  }
  await page.keyboard.press("Escape");
  ctx.equal(await focused(), "more", "关闭菜单归还焦点");
  await click("more");
  await click("ocr");
  await wait(".s18-review[open]");
  ctx.equal(await focused(), "back", "复核先聚焦返回");
  ctx.equal(
    await page.$$eval(
      '.s18-review [data-s18^="send-"]',
      (nodes) => nodes.map((b) => b.dataset.s18),
    ),
    ["send-color", "send-compress", "send-ocr"],
    "复核从取色到识别，末项用于反向闭环",
  );
  ctx.assert(
    await page.$eval(
      ".s18-review .s18-badge",
      (b) => b.getBoundingClientRect().width > 0 && b.textContent.includes("2"),
    ),
    "复核显示两处遮盖",
  );
  await page.keyboard.down("Shift");
  try {
    await page.keyboard.press("Tab");
  } finally {
    await page.keyboard.up("Shift");
  }
  ctx.equal(await focused(), "send-ocr", "反向切换到复核末项");
  await page.keyboard.press("Tab");
  ctx.equal(await focused(), "back", "复核键盘焦点闭环");
  await page.keyboard.press("Escape");
  ctx.equal(await focused(), "more", "取消复核归还焦点");
  await click("more");
  await click("ocr");
  await wait(".s18-review[open]");
  await shot("18a", "review", order, "检查合并图", "合并图可返回修改，可交给识别、压缩或取色");
  await click("back");
  await ready();
  const out = await ctx.download(() => click("save"));
  await checkOrder(ctx, originalImage, out.bytes);
  ctx.equal(await inspect(ctx, out), { width: 1120, height: 680 }, "导出两处遮盖且保留原尺寸");
  const copied = await ctx.clipboardImage(() => click("copy"));
  await checkOrder(ctx, originalImage, out.bytes, copied.bytes);
  ctx.equal([copied.width, copied.height], [1120, 680], "剪贴板真实尺寸");
  for (const [x, y, w, h] of [[596, 406, 469, 45], [742, 486, 323, 45]]) {
    for (let row = y; row < y + h; row++) {
      const offset = (row * 1120 + x) * 4;
      if (
        !copied.pixels.subarray(offset, offset + w * 4).every((v, i) =>
          v === (i % 4 === 3 ? 255 : 0)
        )
      ) throw new Error("剪贴板存在未遮盖像素");
    }
  }
  ctx.equal([...copied.pixels.subarray(0, 4)], [255, 255, 255, 255], "剪贴板未遮盖对照点");
  await click("more");
  await click("compress");
  await wait(button("send-compress"));
  await click("send-compress");
  await wait('[data-destination="new"]');
  await page.click(guard + " button:first-child");
  await ready();
  ctx.equal(await state(), [1120, 680, 2], "取消目标选择不会写入或清空截图");
  await click("capture");
  await wait(guard + " .btn-soft");
  const guarded = await ctx.download(() => page.click(guard + " .btn-soft"));
  ctx.equal(guarded.bytes, out.bytes, "先下载使用原版 PNG，尚未授权替换");
  await page.click(guard + " button:first-child");
  await ready();
  ctx.equal(await state(), [1120, 680, 2], "取消重截保留旧图和撤销");
  // 真实的已占用 OCR 实例，核对取消、下载、替换、撤销与另开。
  const sendTarget = async (key, destination) => {
    await click("more");
    await click(key);
    await wait(button("send-" + key));
    ctx.equal(await focused(), "back", "交接前聚焦复核返回 " + key);
    await click("send-" + key);
    const option = '[data-destination="' + destination + '"]';
    await wait(option);
    await page.click(option);
  };
  const sendOcr = (destination) => sendTarget("ocr", destination);
  const returned = async (dirty) => {
    await wait(".studio-navigation .btn-ghost");
    await page.click(".studio-navigation .btn-ghost");
    if (dirty) {
      await wait(guard + " .btn-primary");
      await page.click(guard + " .btn-primary");
    }
    await ready();
    ctx.equal(await state(), [1120, 680, 2], "返回后来源版本可用且遮盖数不变");
    ctx.equal(await focused(), "more", "交接返回后焦点回到去向按钮");
  };
  const targetImage = async () => {
    await wait("#s21-image");
    await checkOrder(ctx, originalImage, out.bytes, "ocr");
    ctx.assert(
      await page.$eval("#s21-image", (c) => {
        if (c.width !== 1120 || c.height !== 680) return false;
        const g = c.getContext("2d");
        return [[596, 406, 469, 45], [742, 486, 323, 45]].every((r) =>
          g.getImageData(...r).data.every((v, i) => v === (i % 4 === 3 ? 255 : 0))
        ) && g.getImageData(876, 242, 1, 1).data[0] === 246;
      }),
      "实际 OCR 画布只有合并像素",
    );
  };
  await sendOcr("new");
  await targetImage();
  const draft = "Private draft 18";
  await page.type("#s21-text", draft);
  await returned(true);
  const existing = async () => {
    await sendOcr("local");
    await wait('button[data-choice="replace"]');
    ctx.equal(await page.$eval("#s21-text", (e) => e.value), draft, "确认前原有 OCR 草稿保持原样");
  };
  await existing();
  await page.click(guard + " button:first-child");
  await ready();
  await existing();
  const kept = await ctx.download(() => page.click(guard + " .btn-soft"));
  ctx.equal(new TextDecoder().decode(kept.bytes), draft, "先下载取得完整原稿");
  ctx.equal(await page.$eval("#s21-text", (e) => e.value), draft, "下载不代表同意覆盖");
  await page.click('button[data-choice="replace"]');
  await page.click(guard + " .btn-danger-outline");
  await wait("#s21-previous");
  await targetImage();
  ctx.equal(await page.$eval("#s21-text", (e) => e.value), "", "确认后已接收新图");
  await page.click("#s21-previous");
  await page.waitForFunction((v) => document.querySelector("#s21-text").value === v, {}, draft);
  ctx.equal(await page.$eval("#s21-text", (e) => e.value), draft, "一次撤销换图恢复未保存文本");
  await returned(true);
  await existing();
  await page.click('button[data-choice="new"]');
  await page.click(guard + " .btn-primary");
  await page.waitForFunction(() =>
    document.querySelector("#s21-text")?.value === "" && !!document.querySelector("#s21-image")
  );
  await targetImage();
  await returned(false);
  const mergedVersion = await version();
  for (const [key, selector] of [["compress", ".s20-after canvas"], ["color", ".s19-image"]]) {
    await sendTarget(key, "new");
    await wait(selector);
    await checkOrder(ctx, originalImage, out.bytes, key);
    if (key === "color") {
      await page.focus(selector);
      await page.keyboard.press("Enter");
      await wait(".s19-row");
      ctx.equal(
        await page.$$eval(".s19-row", (rows) => rows.length),
        1,
        "收到合并副本后可实际取色",
      );
    }
    await returned(true);
    ctx.equal(await version(), mergedVersion, "交接保持来源版本 " + key);
  }
  await click("crop");
  await mark([24, 30, 900, 433]);
  ctx.equal(await state(), [900, 433, 1], "裁剪后遮盖计数");
  await edit("undo");
  ctx.equal(await state(), [1120, 680, 2], "撤销裁剪");
  for (const id of ["box", "arrow", "blur", "text"]) {
    await click(id);
    if (id === "text") await page.type(".s18-text", "ORD");
    if (id === "text") {
      await page.focus(".s18-picture");
      await page.keyboard.press("Enter");
      await edit("apply");
    } else await mark([90, 42, 208, 60]);
    await edit("undo");
  }
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄窗无根水平溢出",
  );
  await shot("18", "narrow", order, "切换到 720 像素", "操作可达且旧图仍在");
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await page.waitForFunction(() => matchMedia("(prefers-color-scheme: dark)").matches);
  await click("review");
  await wait(".s18-review[open]");
  await shot("18a", "narrow-dark", order, "窄窗暗色偏好检查合并图", "复核、标记和操作可见");
  await page.keyboard.press("Escape");
  ctx.equal(await focused(), "review", "取消后回到检查合并图");
  await page.emulateMediaFeatures([]);
  await page.setViewport({ width: 1440, height: 818, deviceScaleFactor: 1 });
  const prior = await picker("visible");
  await approve();
  await changed(prior);
  ctx.equal(await state(), [1440, 900, 0], "可见截图保留整个视口");
  const restored = async () => {
    // 后台来源没有稳定动画帧，用定时轮询，沿用原等待预算。
    await source.waitForFunction(
      (snap) =>
        scrollY === 173 && document.activeElement?.id === "focus" &&
        document.documentElement.style.scrollBehavior === "smooth" &&
        document.documentElement.style.scrollSnapType === snap,
      { polling: 100 },
      initial.expected,
    );
    const actual = await source.evaluate(recovery);
    console.log("长页恢复", JSON.stringify(actual));
    ctx.equal(actual, initial, "原焦点、滚动、两项内联与计算值和优先级逐项恢复");
    ctx.equal(
      await source.evaluate(
        () => [
          scrollX,
          scrollY,
          document.documentElement.style.getPropertyPriority("scroll-behavior"),
        ],
      ),
      [0, 173, ""],
      "原滚动焦点与样式优先级恢复",
    );
  };
  const full = async (kind) => {
    await load(rowsPage(kind), 800, 900);
    const old = await picker("full");
    await approve();
    await changed(old);
    await restored();
  };
  const segment = async (complete) => {
    const details = await page.$eval(".s18-partial", (el) => {
      const bar = el.querySelector("progress");
      return [
        !el.hidden,
        el.dataset.state,
        el.dataset.reason,
        bar.max,
        bar.value,
        !!el.querySelector('[data-s18="resume"]'),
      ];
    });
    ctx.equal(
      details,
      complete
        ? [true, "complete", "", 14200, 14200, false]
        : [true, "partial", "LIMIT_EXCEEDED", 14200, 8000, true],
      "真实分段状态、原因、累计进度和续截入口",
    );
  };
  await full("normal");
  await segment(false);
  ctx.equal(await state(), [800, 8000, 0], "第一段 1–8000");
  const range = await page.$eval(button("range"), (e) => e.textContent.replace(/[^0-9–]/g, ""));
  ctx.assert(
    range.includes("1–8000") && range.includes("8001–14200") && range.includes("6200"),
    "真实剩余区间与余量",
  );
  await shot(
    "18a",
    "partial",
    "14,200 行逐行色带",
    "首次长页达到上限",
    "首段、进度、余额和续截操作",
  );
  ctx.equal(await inspect(ctx, await ctx.download(() => click("savePart")), 1), {
    width: 800,
    height: 8000,
  }, "首段逐行检查像素，无重复帧");
  const p = await picker("full", true);
  await approve();
  await changed(p);
  await restored();
  ctx.equal(await inspect(ctx, await ctx.download(() => click("savePart")), 8001), {
    width: 800,
    height: 6200,
  }, "从 8001 续截，全部接缝正确");
  await segment(true);
  ctx.equal(
    await page.$eval(
      button("range"),
      (e) => e.textContent.match(/[0-9,]+/g).map((n) => Number(n.replaceAll(",", ""))),
    ),
    [8001, 14200, 0],
    "尾段行号和剩余行数",
  );
  await shot("18a", "continued", "14,200 行逐行色带", "保存首段后续截", "新段 8001–14200，余量零");
  for (const kind of ["footer", "virtual", "seam"]) {
    await full(kind);
    const [, height] = await state();
    ctx.assert(
      height > 0 && height <= 900 && !await page.$(button("resume")),
      "固定底栏、等高重排或接缝变化不得计入后续帧 " + kind,
    );
    await wait(button("range"));
    await shot("18a", kind, "逐行色带 " + kind, "首帧后受限", "仅保留已确认部分并恢复原页");
  }
  for (const kind of ["resize", "switch"]) {
    await load(rowsPage(), 800, 900);
    const old = await picker("full");
    await approve();
    await source.waitForFunction(() => scrollY > 500);
    if (kind === "resize") {
      await resize(812, 900);
    } else {
      await page.bringToFront();
      await source.bringToFront();
    }
    await restored();
    await page.bringToFront();
    await idle();
    ctx.assert(
      await version() === old || (await state())[1] < 8000,
      "尺寸变化或切走再回来使任务失效 " + kind,
    );
    ctx.assert(!await page.$(button("resume")), "失效任务没有续用按钮");
  }
}
