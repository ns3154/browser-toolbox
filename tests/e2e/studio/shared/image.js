// SPDX-License-Identifier: GPL-3.0-or-later
import {
  checkImageFrames,
  checkImageTabs,
} from "../../../browser_toolbox/studio/studio_image_browser.js";
export async function run(ctx) {
  const first = await ctx.open("json.format");
  const second = await ctx.newPage();
  await second.goto(first.url());
  await second.waitForSelector('body[data-tool-ready="true"][data-tool-id="json.format"]');
  const [a, b] = await Promise.all([first, second].map((p) =>
    p.evaluate(async () => {
      const tab = await chrome.tabs.getCurrent();
      return {
        id: tab.id,
        windowId: tab.windowId,
        origin: location.origin,
        incognito: tab.incognito,
      };
    })
  ));
  ctx.assert(
    Number.isInteger(a.id) && Number.isInteger(b.id) && a.id !== b.id &&
      a.windowId === b.windowId && a.incognito === false && b.incognito === false &&
      a.origin === b.origin && a.origin === new URL(first.url()).protocol + "//" + ctx.extensionId,
    "独立同源扩展双标签",
  );
  if (ctx.group === "imageTabs") await checkImageTabs(first, second);
  else await checkImageFrames(first);
  ctx.assert(
    !first.isClosed() && !second.isClosed(),
    ctx.group === "imageTabs"
      ? "双标签同源锁、取消和重新取得断言完成"
      : "图像帧像素、编解码、方向及释放断言完成",
  );
}
