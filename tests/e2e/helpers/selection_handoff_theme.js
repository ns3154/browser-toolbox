// SPDX-License-Identifier: GPL-3.0-or-later
// 智能划词交接专项的主题就绪等待；诊断只记录页面状态。
import { bounded } from "./tab_full_text_test_helpers.js";

export async function waitForContentTheme(page) {
  try {
    // 来源页可能在后台，不能依赖动画帧轮询主题属性。
    await page.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
      timeout: 20000,
      polling: 50,
    });
  } catch (error) {
    const state = await bounded(
      Promise.resolve().then(() =>
        page.evaluate(() => {
          const readyState = document.readyState;
          return {
            themePresent: Boolean(document.documentElement?.hasAttribute("data-bt-theme")),
            readyState: ["loading", "interactive", "complete"].includes(readyState)
              ? readyState
              : "unknown",
            visible: document.visibilityState === "visible",
            focused: Boolean(document.hasFocus()),
          };
        })
      ),
      1000,
      "主题状态读取超时",
    ).catch(() => null);
    let closed = null;
    try {
      closed = page.isClosed() === true;
    } catch (_) { /* 状态不可读时仍保留原异常。 */ }
    console.error(`主题等待失败：${JSON.stringify({ closed, state })}`);
    throw error;
  }
}
