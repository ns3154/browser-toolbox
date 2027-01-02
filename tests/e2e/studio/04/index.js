// SPDX-License-Identifier: GPL-3.0-or-later
const sample = "已付 ORD-1042，待付 ORD-1048";
const pattern = "ORD-(\\d{4})";
const replacement = "订单#$1";
const expected = "已付 订单#1042，待付 订单#1048";

async function fill(page, field, value) {
  const selector = ".s04-" + field;
  await page.focus(selector);
  await page.$eval(selector, (el) => el.select());
  await page.keyboard.sendCharacter(value);
  await page.keyboard.press("Tab");
}
const wait = (page, phase) =>
  page.waitForSelector('.s04-source[data-phase="' + phase + '"]', { timeout: 6000 });
const value = (page, key) => page.$eval(".s04-" + key, (el) => el.value);
const content = (page, key) => page.$eval(".s04-" + key, (el) => el.textContent);

// 只操作当前真实视图，分镜归属由调用组提供。
export async function regexStates(ctx, capture) {
  const { page } = ctx;
  await fill(page, "sample", sample);
  await fill(page, "pattern", pattern.slice(0, -1));
  await wait(page, "syntax");
  ctx.equal(await content(page, "invalid"), "(", "标出原式中未闭合的左圆括号");
  await capture("regex-syntax", "缺右圆括号，允许补齐");
  await page.click(".s04-fix");
  await wait(page, "success");
  ctx.equal(await content(page, "extracted"), "1042\n1048", "修复后提取两个订单号");
  await capture("regex-fixed", "补齐后提取两项");
  await fill(page, "pattern", "INV-\\d{4}");
  await wait(page, "zero");
  ctx.assert(await page.$eval(".s04-copygroup", (el) => el.disabled), "零命中禁用旧提取结果");
  await capture("regex-zero", "表达式有效但无命中");
  await fill(page, "pattern", "(?=a)^(a+)+$");
  const long = "a".repeat(48) + "!";
  await fill(page, "sample", long);
  await wait(page, "running");
  await capture("regex-running", "真实回溯中显示计时与停止");
  await page.click(".s04-stop");
  await wait(page, "stopped");
  ctx.equal(await value(page, "sample"), long, "手停保留输入");
  await capture("regex-stopped", "已手动停止，可重新运行");
  await page.click(".s04-run");
  await wait(page, "timeout");
  ctx.equal(await value(page, "pattern"), "(?=a)^(a+)+$", "超时保留表达式");
  ctx.equal(await value(page, "sample"), long, "超时保留原文");
  await capture("regex-timeout", "达到两秒，隔离线程被终止");
  await fill(page, "pattern", "(?=a)");
  await fill(page, "sample", "aa");
  await wait(page, "success");
  ctx.equal(await page.$$eval(".s04-position", (els) => els.map((el) => el.textContent)), [
    "[0, 0)",
    "[1, 1)",
  ], "零宽命中逐个推进");
  await capture("regex-empty", "两处空命中与零命中不同");
}

export async function run(ctx) {
  const { page } = ctx;
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await ctx.open("04");
  const capture = (state, expected) =>
    ctx.shot("04", state, {
      fixture: "合成订单与回溯文本",
      entry: "正则表达式测试",
      action: state,
      expected,
    });
  ctx.equal(await value(page, "sample"), "", "独立打开不继承原文");
  await capture("blank", "表达式和原文均空白");
  await regexStates(ctx, capture);
  await fill(page, "sample", sample);
  await fill(page, "pattern", pattern);
  await fill(page, "replacement", replacement);
  await wait(page, "success");
  await page.waitForFunction(
    (text) => document.querySelector(".s04-replaced")?.textContent === text,
    {},
    expected,
  );
  ctx.equal(await page.$$eval(".s04-position", (els) => els.map((el) => el.textContent)), [
    "[3, 11)",
    "[15, 23)",
  ], "原串半开区间");
  ctx.equal(
    await page.$$eval(".s04-preview .s04-group", (els) => els.map((el) => el.textContent)),
    ["1042", "1048"],
    "两处分组高亮",
  );
  ctx.equal(await page.$$eval(".s04-index", (els) => els.map((el) => el.dataset.number)), [
    "1",
    "2",
  ], "行内序号");
  ctx.equal(await content(page, "preview"), sample, "显示层不嵌入序号文本");
  await page.click(".s04-right .pane-title");
  await capture("orders", "明细、第一组和替换三卡");
  for (
    const [key, actual] of [["copyfull", "ORD-1042\nORD-1048"], ["copygroup", "1042\n1048"], [
      "copyresult",
      expected,
    ]]
  ) {
    ctx.equal(await ctx.clipboard(() => page.click(".s04-" + key)), actual, "独立复制 " + key);
  }
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄窗无页面横向溢出",
  );
  await capture("narrow", "窄窗按纵向排列，原文和三卡可达");
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await capture("dark", "深色主题保留完整命中和捕获区分");
  await page.emulateMediaFeatures([]);
  await page.click(".s04-send");
  const choice = 'dialog.studio-dialog [data-destination="new"]';
  await page.waitForSelector(choice, { visible: true });
  await page.click(choice);
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('main[data-tool-id="text.batch"] textarea')).some((el) =>
      el.value === "1042\n1048"
    )
  );
  ctx.assert(
    await page.evaluate(() =>
      Array.from(document.querySelectorAll('main[data-tool-id="text.batch"] textarea')).every(
        (el) => !el.value.includes("ORD-"),
      )
    ),
    "03 只接收所选组，不含原文",
  );
  await capture("sent", "03 新稿收到两个编号");
}
