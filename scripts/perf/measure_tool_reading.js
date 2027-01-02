#!/usr/bin/env -S deno run --cached-only --allow-read --allow-write --allow-env --allow-run --allow-sys --allow-net=127.0.0.1,localhost
// SPDX-License-Identifier: GPL-3.0-or-later
// 独立无头扩展页串行采样。只输出合成样本的规格、结果分类与耗时，不改变正式性能门槛。
import { assert, bounded, guardPageNetwork, startIsolatedBrowser } from "../../tests/e2e/helpers/tab_full_text_test_helpers.js";

async function measure(kind) {
  const one = (selector) => document.querySelector(selector);
  const diff = kind === "diff";
  const rejected = kind === "jsonBudget";
  const fields = [one("#tool-input")];
  const values = [];
  if (diff) {
    fields.push(one("#tool-input-right"));
    const rows = Array.from({ length: 2000 }, (_, i) => "line-" + i);
    values.push(rows.join("\n"), rows.map((s, i) => i % 10 ? s : s + "-changed").join("\n"));
  } else {
    // 每行含分隔符共 1024 个 ASCII 字节，用方括号替代末尾分隔符的两个字节。
    const count = rejected ? 5120 : 1024;
    const row = '"' + "x".repeat(1020) + '"';
    values.push("[" + Array(count).fill(row).join(",\n") + "]");
    if (values[0].length !== count * 1024) throw new Error("JSON 样本长度错误");
  }
  const bytes = values.map((value) => new TextEncoder().encode(value).byteLength);
  const status = one("#tool-status");
  if (status.textContent || document.hidden || !document.hasFocus()) {
    throw new Error("工具页未处于空白可见且聚焦的状态");
  }
  if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    throw new Error("浏览器不支持主线程长任务观测");
  }
  const tasks = [];
  let interrupted = false;
  const interrupt = () => interrupted = true;
  document.addEventListener("visibilitychange", interrupt);
  document.defaultView.addEventListener("blur", interrupt);
  const observer = new PerformanceObserver((list) => tasks.push(...list.getEntries()));
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  await frame();
  await new Promise((resolve) => setTimeout(resolve, 0));
  observer.observe({ type: "longtask" });
  const done = new Promise((resolve, reject) => {
    const changes = new MutationObserver(() => {
      if (!status.textContent) return;
      changes.disconnect();
      clearTimeout(timeout);
      resolve(performance.now());
    });
    const timeout = setTimeout(() => {
      changes.disconnect();
      reject(new Error("等待工作台结果超时"));
    }, 30000);
    changes.observe(status, { childList: true, subtree: true, characterData: true });
  });
  const start = performance.now();
  for (const [index, field] of fields.entries()) {
    field.value = values[index];
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const inputMs = performance.now() - start;
  const resultAt = await done;
  // 到达结果包含工作台防抖时间，单独列出长任务和后续两帧，避免把等待误记为主线程阻塞。
  await frame();
  await frame();
  const end = performance.now();
  tasks.push(...observer.takeRecords());
  observer.disconnect();
  document.removeEventListener("visibilitychange", interrupt);
  document.defaultView.removeEventListener("blur", interrupt);
  if (interrupted || document.hidden || !document.hasFocus()) throw new Error("采样期间工具页失焦或隐藏");
  const longTasksMs = tasks.filter((task) =>
    task.startTime + task.duration > start && task.startTime < end
  ).map((task) => task.duration);
  if (diff) {
    if (
      status.dataset.state === "error" ||
      document.querySelectorAll("#diff-result-list .diff-line.diff-add").length !== 200 ||
      document.querySelectorAll("#diff-result-list .diff-line.diff-remove").length !== 200 ||
      document.querySelectorAll("#diff-result-list .diff-line.diff-same").length !== 1800
    ) throw new Error("差异行数错误");
  } else if (rejected) {
    if (
      status.dataset.state !== "error" ||
      status.textContent !== globalThis.BrowserToolboxI18n.message("toolJsonBudget") ||
      !one("#tool-copy").disabled || one("#tool-output").textContent
    ) throw new Error("超预算 JSON 必须拒绝且无可复制结果");
  } else if (status.dataset.state !== "valid" || one("#tool-copy").disabled ||
    JSON.parse(one("#tool-output").textContent).length !== 1024) {
    throw new Error("限内 JSON 格式化失败");
  }
  return {
    kind,
    bytes,
    linesPerSide: diff ? 2000 : undefined,
    outcome: rejected ? "budget-rejected" : "rendered",
    inputMs,
    resultMs: resultAt - start,
    twoFramesMs: end - start,
    longTasksMs,
    longestTaskMs: Math.max(0, ...longTasksMs),
  };
}

const started = await startIsolatedBrowser(0, ["--disable-sync"]);
try {
  const { browser } = started;
  const target = browser.targets().find((item) =>
    item.type() === "service_worker" && item.url().endsWith("/background_scripts/main.js")
  );
  assert(target, "隔离扩展后台未就绪");
  const base = "chrome-extension://" + new URL(target.url()).hostname;
  const page = await bounded(browser.newPage(), 15000, "独立测量页创建超时");
  const blocked = [];
  let errors = 0;
  page.on("pageerror", () => errors++);
  await bounded(guardPageNetwork(page, base, blocked), 15000, "测量页网络保护安装超时");
  await bounded(page.setViewport({ width: 1440, height: 1000 }), 15000, "测量视口设置超时");
  const samples = [];
  for (let round = 1; round <= 3; round++) {
    for (const kind of ["diff", "json", "jsonBudget"]) {
      const tool = kind === "diff" ? "text.diff" : "json.format";
      const url = base + "/pages/tools/index.html?tool=" + tool + "&source=action";
      // 仅切换本次独立无头实例的标签。就绪等待使用定时轮询，避免后台页暂停动画帧时挂起。
      await bounded(page.bringToFront(), 10000, "独立测量页激活超时");
      if (page.url() === url) await page.reload({ waitUntil: "load" });
      else await page.goto(url, { waitUntil: "load" });
      await page.waitForSelector('body[data-tool-ready="true"][data-tool-id="' + tool + '"]');
      await page.waitForFunction(() => !document.hidden && document.hasFocus(), {
        polling: 50, timeout: 10000,
      });
      // 页面内结果仍限 30 秒。宿主另包住预热和结果后两帧，卡住时直接失败，不重采。
      const sample = await bounded(page.evaluate(measure, kind), 40000, `第 ${round} 轮 ${kind} 采样超时`);
      samples.push({ round, ...sample });
      assert(!blocked.length && !errors && page.url() === url, "工具页有外部请求、异常或意外导航");
    }
  }
  // 结束全部采样后，实际检查短文本高亮层、行号与长行折返，不把布局读取计入采样。
  const wrapped = await bounded(page.evaluate(() => {
    const input = document.querySelector("#tool-input");
    const button = document.querySelector("#json-wrap");
    const pane = document.querySelector("#tool-input-pane");
    const visible = (selector) => pane.querySelector(selector).getClientRects().length > 0;
    const value = JSON.stringify({ long: "x".repeat(500) });
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const initial = input.wrap === "off" && input.scrollWidth > input.clientWidth;
    button.click();
    const soft = input.scrollWidth <= input.clientWidth + 1 &&
      !visible(".editor-gutter") && !visible(".editor-highlight") &&
      getComputedStyle(input).color !== "rgba(0, 0, 0, 0)";
    button.click();
    return initial && soft && input.value === value && input.wrap === "off" &&
      visible(".editor-gutter") && visible(".editor-highlight");
  }), 10000, "换行布局读取超时");
  assert(wrapped && !blocked.length && !errors, "JSON 输入换行或恢复显示异常");
  const version = await bounded(browser.version(), 10000, "读取浏览器版本超时");
  console.log(JSON.stringify({ browser: version, samples }, null, 2));
} finally {
  await started.close();
}
