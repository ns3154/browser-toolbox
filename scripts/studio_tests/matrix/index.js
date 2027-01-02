// SPDX-License-Identifier: GPL-3.0-or-later
import { cases, fixture, longText, notices } from "./cases.js";
import { buttons, catalog, entryPoint, inspect, notice, settle, zoom } from "./probe.js";

// 仅在队列提供的临时扩展配置写入语言和主题。每场重新导航走正式初始化，避免沿用上个视图。
async function configure({ language, theme }) {
  const key = "browserToolboxSettings";
  for (const name of ["sync", "local"]) {
    const store = chrome.storage[name];
    const current = (await store.get(key))[key];
    if (!current && name === "local") continue;
    await store.set({ [key]: { ...current, general: { ...current?.general, language, theme } } });
  }
}

async function enterText(page, row, report) {
  const input = fixture(row.key);
  if (!row.stress || !input) return;
  const [selector, value] = input;
  if (row.key === "12") await page.click(".s12-paste");
  if (row.key === "09" && !await page.$eval(selector, (e) => e.getClientRects().length)) {
    await page.click("#s09-edit-A");
  }
  await page.waitForSelector(selector, { visible: true, timeout: 3000 });
  await page.focus(selector);
  await page.$eval(selector, (e) => e.select());
  // 14 会把超过两个字符的单次插入当作粘贴并切换结果页，分段键入才能直接核对遮盖。
  if (row.key === "14") {
    for (let i = 0; i < value.length; i += 2) {
      await page.keyboard.sendCharacter(value.slice(i, i + 2));
    }
  } else await page.keyboard.sendCharacter(value);
  // 11 的长查询值会被替换为固定占位符。只对合成夹具使用产品的限时查看。
  if (row.key === "11") {
    await page.waitForSelector("#s11-copy:enabled");
    report.masked = await page.$eval(
      selector,
      (e) => e.value === "curl 'https://example.test/orders?name=<REDACTED>'",
    );
    if (!report.masked) report.issues.push("查询值未按预期遮盖");
    await page.click("#s11-reveal");
    await page.waitForSelector("#s11-source:read-only");
  }
  const actual = await page.$eval(selector, (e) => e.value);
  report.input = { selector, length: actual.length, expected: value.length };
  if (row.key === "14" ? actual !== "•".repeat(value.length) : actual !== value) {
    report.issues.push("长输入读回或遮盖不符");
  }
  if (row.key === "12") {
    await page.click('dialog[open] [data-choice="load"]');
    await page.waitForSelector('.s12-main[data-phase="ready"]', { timeout: 4000 });
  }
  await page.evaluate(settle);
}

async function keyboard(page, row, report) {
  const trigger = await page.evaluate(entryPoint);
  if (!trigger) return report.issues.push("没有可见目录入口");
  await page.keyboard.press("Enter");
  if (row.key === "01" && row.stress) {
    // 先取消并逐字核对草稿，再从取消按钮经下载按钮走到继续离开。
    const guard = "dialog.studio-guard[open]";
    await page.waitForSelector(guard, { visible: true });
    await page.keyboard.press("Escape");
    await page.waitForSelector(guard, { hidden: true });
    report.draftKept = await page.$eval(
      ".s01-source",
      (e, text) => e.value === text,
      fixture("01")[1],
    );
    if (!report.draftKept || !await page.$eval(trigger, (e) => document.activeElement === e)) {
      report.issues.push("取消离开未保留原稿或入口焦点");
    }
    await page.keyboard.press("Enter");
    await page.waitForSelector(guard, { visible: true });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    if (!await page.$eval(guard + " .btn-danger", (e) => e === document.activeElement)) {
      return report.issues.push("未保存确认键盘不可达");
    }
    await page.keyboard.press("Enter");
  }
  await page.waitForSelector("dialog.studio-directory[open]", { timeout: 3000 });
  report.catalog = await page.evaluate(catalog);
  const { count, longest, search, fit } = report.catalog;
  if (count !== 34 || !longest || !search || !fit) report.issues.push("目录项、搜索焦点或宽度异常");
  if (row.stress) {
    await page.keyboard.sendCharacter(longText);
    report.catalog.long = await page.$eval(".bt-catalog-search", (el, v) =>
      el.value === v &&
      el.scrollWidth > el.clientWidth &&
      document.documentElement.scrollWidth <= document.documentElement.clientWidth, longText);
    if (!report.catalog.long) report.issues.push("目录长输入未完整保留或未局部滚动");
  }
  await page.keyboard.press("Tab");
  if (
    !await page.evaluate(() => document.activeElement.matches("dialog[open] button:focus-visible"))
  ) report.issues.push("目录 Tab 未到达按钮");
  await page.keyboard.press("Escape");
  await page.waitForSelector("dialog[open]", { hidden: true, timeout: 2000 });
  if (!await page.$eval(trigger, (e) => e === document.activeElement)) {
    report.issues.push("Esc 未返回入口");
  }
  // 从真实焦点继续按 Tab，不用脚本 focus 代替键盘进入工具操作区。
  for (let i = 1; i <= 16; i++) {
    await page.keyboard.press("Tab");
    const result = await page.evaluate(() => {
      const e = document.activeElement;
      if (!e.matches("main.studio button:enabled:focus-visible")) return null;
      const r = e.getBoundingClientRect();
      return {
        id: e.id || e.className,
        hit: e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
      };
    });
    if (result) {
      report.tab = { ...result, steps: i };
      if (!result.hit) report.issues.push("Tab 到达的按钮被遮挡");
      return;
    }
  }
  report.issues.push("Tab 未到达工具按钮");
}

async function scene(ctx, page, row) {
  const report = { row, issues: [] };
  let before;
  try {
    page.setDefaultTimeout(4500);
    await ctx.page.evaluate(configure, row);
    await page.bringToFront();
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: row.scheme }]);
    const narrow = row.size === "narrow";
    const width = narrow ? 720 : 1440, height = narrow ? 830 : 900;
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.goto(ctx.url("pages/tools/index.html?tool=" + row.id + "&source=action"));
    await page.waitForSelector('body[data-tool-ready="true"][data-tool-id="' + row.id + '"]');
    if (row.size === "zoom") {
      await page.setViewport(null);
      before = await page.evaluate(zoom, null);
      report.before = before;
      report.viewport = await page.evaluate(zoom, 1.25);
      const v = report.viewport;
      if (
        before.factor !== 1 || v.factor !== 1.25 || v.width >= before.width || v.dpr <= before.dpr
      ) report.issues.push("真实缩放未生效");
    } else {
      report.viewport = await page.evaluate(zoom, null);
      const v = report.viewport;
      if (v.width !== width || v.height !== height || v.factor !== 1 || v.dpr !== 1) {
        report.issues.push("视口或缩放不符");
      }
    }
    await page.evaluate(settle);
    report.initial = await page.evaluate(inspect, row);
    report.issues.push(...report.initial.issues);
    if (notices[row.key]) {
      const [selector, suffix] = notices[row.key];
      report.notice = await page.evaluate(notice, selector, "studio" + row.key + suffix);
      if (!report.notice.ok) report.issues.push("工具内长文案未显示、截断或翻译不符");
    }
    await enterText(page, row, report);
    report.rendered = await page.evaluate(inspect, row);
    report.issues.push(...report.rendered.issues);
    // 长输入与提示在交互前单独留图，避免后续焦点或滚动覆盖原始布局。
    if (row.stress) {
      await ctx.shot(row.key, row.state + "-long", {
        page,
        entry: row.id,
        fixture: report.input ? "工具长输入" : "工具内本地化长提示",
        action: "查看窄窗实际工作区",
        expected: "长文案保留且不造成根横滚",
        zoom: "100%",
        longCase: { key: row.key, notice: report.notice, input: report.input },
      });
    }
    if (row.key === "11" && row.stress) {
      await page.keyboard.press("Tab");
      report.remasked = await page.$eval(
        "#s11-source",
        (e) => !e.readOnly && e.value === "curl 'https://example.test/orders?name=<REDACTED>'",
      );
      if (!report.remasked) report.issues.push("失焦未恢复查询遮盖");
    }
    report.controls = await page.evaluate(buttons);
    report.issues.push(...report.controls.issues);
    await keyboard(page, row, report);
    await page.evaluate(settle);
    report.final = await page.evaluate(inspect, row);
    report.issues.push(...report.final.issues);
  } catch (error) {
    report.issues.push(
      error.name + " " + (error.stack?.match(/matrix\/\w+\.js:\d+/)?.[0] ?? "场景异常"),
    );
  } finally {
    try {
      await ctx.shot(row.key, row.state, {
        page,
        entry: row.id,
        fixture: report.input ? "合成长输入" : "本地化工作台",
        action: "检查实际载入、控件命中、目录和键盘焦点",
        expected: "无根横滚，按钮可达，关闭目录返回入口",
        zoom: row.size === "zoom" ? "125%" : "100%",
        matrix: report,
      });
    } finally {
      if (before) await page.evaluate(zoom, before.factor);
    }
  }
  return report;
}

export async function run(ctx) {
  const rows = cases(ctx.group);
  await ctx.open("17");
  const failures = [];
  // 组内只创建一个受监测的测试标签。每场先销毁上一份文档，再配置并加载全新工作台。
  const page = await ctx.newPage().catch((error) => {
    // 运行器只记录异常类型与位置，补记类别和连接状态，不输出原始异常或页面信息。
    const category = [
      "Target closed",
      "Failed to open a new tab",
      "Session closed",
      "timed out",
      "Missing target",
      "Failed to create target",
      "Connection closed",
    ].find((v) => error.message?.includes(v)) ?? "其他";
    console.error(ctx.group, "新建测试标签失败", category, "浏览器连接", ctx.browser.connected);
    throw error;
  });
  try {
    for (const row of rows) {
      if (row !== rows[0]) {
        let handled, unexpected = false, failure;
        const leave = (dialog) => {
          unexpected = dialog.type() !== "beforeunload";
          handled = (unexpected ? dialog.dismiss() : dialog.accept()).catch((error) => {
            failure = error;
          });
        };
        page.on("dialog", leave);
        try {
          await page.goto("about:blank", { timeout: 4500 });
          await handled;
          if (failure) throw failure;
          if (unexpected) throw new Error("重置场景时出现非离开弹框");
          ctx.assert(page.url() === "about:blank", row.state + " 前已离开上个工具");
        } finally {
          page.off("dialog", leave);
        }
      }
      const report = await scene(ctx, page, row);
      const name = row.key + " " + row.state;
      if (report.issues.length) failures.push([name, report.issues]);
      else {
        ctx.assert(
          report.initial?.loaded && report.final?.loaded && report.tab?.hit &&
            report.controls?.enabled > 0 && report.controls.hit === report.controls.enabled &&
            report.controls.focused === report.controls.enabled && report.catalog?.count === 34,
          name + " 载入、布局与键盘检查通过",
        );
      }
    }
  } finally {
    await page.close({ runBeforeUnload: false });
  }
  ctx.equal(
    failures,
    [],
    "实际完成 " + rows.length + " 个场景，失败按工具移交 " + JSON.stringify(failures),
  );
}
