// SPDX-License-Identifier: GPL-3.0-or-later
import { watchCapture } from "../18/watch.js";
import { orderPage } from "../18/fixture.js";
const button = (id) => '[data-s18="' + id + '"]';
const stage = ".s18-stage";
export async function capture(ctx) {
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
  const edit = async (id) => {
    const v = await version();
    await click(id);
    await changed(v);
  };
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

  await source.bringToFront();
  await resize(1440, 900);
  await source.goto(await ctx.fixture(orderPage));
  await source.evaluate(() => document.fonts.ready.then(() => true));
  await page.bringToFront();
  await click("region");
  await click("capture");
  const pick = await page.waitForFunction(
    (title) =>
      [...document.querySelectorAll("body > dialog button")].find((b) =>
        b.textContent.startsWith(title + "\n")
      ),
    {},
    await source.title(),
  );
  await pick.asElement().click();
  await pick.dispose();
  await source.waitForFunction(() =>
    document.hasFocus() && document.activeElement?.parentNode === document.documentElement &&
    document.activeElement.tagName === "DIV"
  );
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
  await source.mouse.move(159, 110);
  await source.mouse.down();
  await source.mouse.move(1278, 790, { steps: 5 });
  await source.mouse.up();
  await source.keyboard.press("ArrowRight");
  await source.keyboard.down("Shift");
  await source.keyboard.press("ArrowRight");
  await source.keyboard.up("Shift");

  await approve();
  await changed(0);
  ctx.equal(await state(), [1120, 680, 0], "订单截图原始尺寸");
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

  ctx.equal(await state(), [1120, 680, 2], "两块实际不透明遮盖");
  await native.detach();
  return async (destination) => {
    await click("more");
    await click("compress");
    await wait(button("send-compress"));
    await click("send-compress");
    const option = '[data-destination="' + destination + '"]';
    await wait(option);
    await page.click(option);
  };
}
