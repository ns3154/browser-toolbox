// SPDX-License-Identifier: GPL-3.0-or-later
import { bounded } from "./tab_full_text_test_helpers.js";

function fits(box) {
  return box.innerWidth === 1280 && box.innerHeight === 900 &&
    Number.isFinite(box.outerWidth) && box.outerWidth >= box.innerWidth &&
    Number.isFinite(box.outerHeight) && box.outerHeight >= box.innerHeight;
}

// 只供自行新建的独立无头浏览器使用。启动参数和 CDP 回执都不能替代页面实测。
export async function confirmSelectionViewport(page, suite = "合成复现", prepare) {
  if (
    Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
    Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
  ) {
    throw new Error("划词尺寸检查只允许独立无头浏览器。");
  }
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const trace = { suite, steps: [], polls: 0 };
  let client, failure, phase;
  // 阶段只记录固定名称与耗时，页面导航的返回值、地址和会话标识均不入日志。
  const step = async (name, action) => {
    phase = name;
    const result = await action();
    trace.steps.push({ name, elapsedMs: elapsed() });
    return result;
  };
  const read = async () => {
    const box = await page.evaluate(() => ({
      outerWidth,
      outerHeight,
      innerWidth,
      innerHeight,
      devicePixelRatio,
      screenWidth: screen.width,
      screenHeight: screen.height,
      focused: document.hasFocus(),
      visible: document.visibilityState === "visible",
      documentMs: Math.round(performance.now()),
    }));
    return { ...box, elapsedMs: elapsed() };
  };
  try {
    if (prepare) {
      phase = "读取初始尺寸";
      trace.initial = await read();
      await prepare(step);
    }
    phase = "读取业务用例前尺寸";
    trace.before = await read();
    if (!fits(trace.before)) {
      client = await step("建立窗口会话", () => page.createCDPSession());
      const { windowId, bounds } = await step(
        "查询外窗",
        () => client.send("Browser.getWindowForTarget"),
      );
      const { width, height, windowState } = bounds;
      trace.window = { width, height, windowState };
      const setBounds = (bounds) => client.send("Browser.setWindowBounds", { windowId, bounds });
      if (windowState !== "normal") {
        await step("恢复普通窗口", () => setBounds({ windowState: "normal" }));
      }
      trace.requested = {
        width: Math.max(1440, trace.before.outerWidth),
        height: Math.max(1100, trace.before.outerHeight),
      };
      await step("调整外窗", () => setBounds(trace.requested));
      // 只发一次尺寸请求。等待页面反映异步变化，不重跑命令或业务用例。
      phase = "回读页面尺寸";
      const end = performance.now() + 5000;
      do {
        trace.after = await bounded(read(), Math.max(1, end - performance.now()), "回读超时");
        trace.polls++;
        if (fits(trace.after)) break;
        trace.firstMismatch ??= trace.after;
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (performance.now() < end);
      if (!fits(trace.after)) failure = "无头窗口实际大小不足以容纳测试视口或视口尺寸不符";
    }
  } catch (error) {
    failure = "设置划词无头窗口失败";
    trace.failedAtMs = elapsed();
    trace.errorType = ["ProtocolError", "TargetCloseError", "TimeoutError"].includes(error?.name)
      ? error.name
      : "Error";
    // 命令可能已部分生效。只补读一次留证，补读成功也不能把原错误改判为通过。
    trace.onFailure = await bounded(read(), 1000, "失败后读取超时").catch(() => null);
  } finally {
    if (client) {
      try {
        await client.detach();
      } catch {
        trace.detachFailed = true;
        if (!failure) {
          phase = "断开窗口会话";
          failure = "未能断开划词无头窗口会话";
        }
      }
    }
  }
  trace.elapsedMs = elapsed();
  trace.status = failure ? "failed" : "passed";
  if (failure) {
    trace.failedStep = phase;
    trace.reason = failure;
    throw new Error("划词无头窗口尺寸检查失败 " + JSON.stringify(trace));
  }
  console.log("划词无头窗口尺寸已复核", JSON.stringify(trace));
  return trace;
}
