// SPDX-License-Identifier: GPL-3.0-or-later
const source = ".s05-expression";
const value = (page, selector = source) => page.$eval(selector, (el) => el.value);
const zoneLabel = (page) => page.$eval(".s05-zone", (el) => el.selectedOptions[0].textContent);
const rows = (page) => page.$$eval(".s05-result time", (els) => els.map((el) => el.textContent));
async function fill(page, selector, text) {
  await page.waitForSelector(selector, { visible: true });
  await page.focus(selector);
  await page.$eval(selector, (el) => el.select());
  await page.keyboard.sendCharacter(text);
  await page.keyboard.press("Tab");
  await page.waitForFunction(
    (selector) => document.querySelector(selector).value.length > 0,
    {},
    selector,
  );
}
async function shanghai(page) {
  await page.waitForSelector(".s05-zone", { visible: true });
  await page.select(".s05-zone", "Asia/Shanghai");
  await fill(page, ".s05-start", "2027-01-01 09:01");
}
const expected = ["04", "05", "06", "07", "08", "11"].map((d) => "2027-01-" + d + " 09:00:00");
async function settled(page) {
  await page.waitForSelector(".s05-copy:not(:disabled)", { timeout: 5000 });
}

// G1 可以在独立打开的 05 页复用真实操作，截图编号由调用方决定。
export async function cronStates(ctx, capture) {
  const { page } = ctx;
  await shanghai(page);
  const daily = "0 0 9 * * ?";
  await fill(page, source, daily);
  await page.waitForSelector(".s05-switch", { visible: true });
  ctx.equal(await rows(page), [], "六段不能套用五段推算");
  ctx.equal(await value(page), daily, "段数提示保留原式");
  await capture("cron-mismatch", "Linux 六段提示与保留原文");
  await page.click(".s05-message button:first-of-type");
  ctx.equal(await value(page), daily, "继续编辑没有改写原式");
  await page.click(".s05-switch");
  await settled(page);
  ctx.equal((await rows(page))[0], "2027-01-02 09:00:00", "Quartz 每天执行");
  await capture("cron-daily", "六段每天");
  for (const suffix of ["", " 2027"]) {
    await fill(page, source, "0 0 9 ? * MON-FRI" + suffix);
    await settled(page);
    ctx.equal(await rows(page), expected, "工作日预测准确");
    ctx.equal(
      await page.$$eval(".s05-fields input", (els) => els.length),
      suffix ? 7 : 6,
      "年份仅为第七段",
    );
    await capture(suffix ? "cron-year" : "cron-weekdays", suffix ? "仅限 2027 年" : "六段工作日");
  }
  await page.click('.seg-item[data-value="linux"]');
  ctx.equal(await value(page), "0 0 9 ? * MON-FRI 2027", "反向转换拒绝丢失年份");
  await fill(page, source, "0 0 9 ? * MON-FRI");
  await page.click('.seg-item[data-value="linux"]');
  ctx.equal(await value(page), "0 9 * * 1-5", "星期语义转换正确");
  for (const [s, id] of [["61 9 * * 1-5", "minute"], ["0 0 31 2 *", "february"]]) {
    await fill(page, source, s);
    await page.waitForSelector(".s05-message:not(:empty)", { visible: true });
    ctx.equal(await rows(page), [], "无效规则移除旧预测");
    ctx.equal(await value(page), s, "原文未改");
    ctx.assert(await page.$eval(".s05-copy", (el) => el.disabled), "不可复制失效结果");
    const detail = await page.$eval(".s05-message", (el) => el.textContent);
    ctx.assert(detail.includes(id === "minute" ? "0–59" : "31"), "具体说明分钟范围或二月无此日期");
    await capture("cron-" + id, id === "minute" ? "分钟越界" : "二月无此日期");
  }
}
export async function run(ctx) {
  const { page } = ctx;
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  const before = Date.now();
  await ctx.open("05");
  await page.waitForSelector(source, { visible: true });
  ctx.equal(await value(page), "", "普通打开不预装规则");
  const defaults = await page.evaluate(() => {
    const stamp = new Date(document.querySelector(".s05-start").value.replace(" ", "T"));
    return { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, stamp: stamp.getTime() };
  });
  ctx.equal(await value(page, ".s05-zone"), defaults.zone, "跟随浏览器时区");
  ctx.assert(
    defaults.stamp >= before - 1000 && defaults.stamp <= Date.now(),
    "起点来自当前系统时钟",
  );
  const capture = (state, expected) =>
    ctx.shot("05", state, {
      fixture: "合成 Cron 规则与模拟日期",
      entry: "cron.expression",
      action: state,
      expected,
    });
  await capture("empty", "空白规则与当前时刻");
  await shanghai(page);
  await fill(page, source, "0 9 * * 1-5");
  await settled(page);
  ctx.equal(await rows(page), expected, "上海工作日严格晚于起点的六次执行");
  ctx.equal(await zoneLabel(page), "Asia/Shanghai (UTC+8)", "下拉偏移跟随模拟起点 shanghai");
  await capture("shanghai", "五张字段卡、上海工作日和六次执行");
  ctx.equal(await ctx.clipboard(() => page.click(".s05-copy")), "0 9 * * 1-5", "仅复制表达式");
  await page.select(".s05-hour", "10");
  await settled(page);
  ctx.equal(await value(page), "0 10 * * 1-5", "反向生成");
  ctx.equal((await rows(page))[0], "2027-01-01 10:00:00", "当天尚未到执行时间");
  await capture("generate", "条件改写表达式");
  await page.select(".s05-zone", "America/New_York");
  await fill(page, ".s05-start", "2027-03-01 00:00");
  await fill(page, source, "0 30 2 14 3 ? 2027");
  await page.click(".s05-switch");
  await page.waitForSelector('.s05-message[data-code="Missing"]', { visible: true });
  ctx.equal(await rows(page), [], "明确年份中唯一时刻不存在，应跳过");
  ctx.equal(await value(page), "0 30 2 14 3 ? 2027", "跳时保留原式");
  ctx.equal(await zoneLabel(page), "America/New_York (UTC-5)", "下拉偏移跟随模拟起点 gap");
  await capture("gap", "纽约未来唯一时刻缺失，未误报已过");
  await fill(page, ".s05-start", "2027-03-15 00:00");
  await page.waitForSelector('.s05-message[data-code="Expired"]', { visible: true });
  ctx.equal(await rows(page), [], "起点已过后区分过期");
  ctx.equal(await zoneLabel(page), "America/New_York (UTC-4)", "下拉偏移跟随模拟起点 expired");
  await capture("expired", "明确年份的计划均已过");
  await fill(page, source, "0 9 * * *");
  await page.click(".s05-switch");
  await fill(page, ".s05-start", "2027-11-07 01:15");
  await fill(page, source, "30 1 * * *");
  await page.waitForSelector(".s05-offset", { visible: true });
  ctx.equal(await rows(page), [], "回拨起点必须选偏移");
  ctx.equal(await zoneLabel(page), "America/New_York", "下拉偏移跟随模拟起点 fold-choice");
  await capture("fold-choice", "重复起点未选偏移");
  await page.select(".s05-offset", "-14400");
  await settled(page);
  ctx.equal(
    (await rows(page)).slice(0, 2),
    ["2027-11-07 01:30:00", "2027-11-07 01:30:00"],
    "回拨列出两次",
  );
  ctx.equal(await page.$$eval(".s05-line time", (els) => els.slice(0, 2).map((e) => e.dateTime)), [
    "2027-11-07T05:30:00.000Z",
    "2027-11-07T06:30:00.000Z",
  ], "真实时刻依次递增");
  ctx.equal(await zoneLabel(page), "America/New_York (UTC-4)", "下拉偏移跟随模拟起点 fold");
  await capture("fold", "两个真实时刻分别列出偏移");
  await page.click(".s05-clear");
  await page.waitForSelector("dialog.studio-guard", { visible: true });
  await page.keyboard.press("Escape");
  ctx.equal(await value(page), "30 1 * * *", "取消保留原文");
  await page.click(".s05-clear");
  const file = await ctx.download(() => page.click("dialog.studio-guard .btn-soft"));
  ctx.equal(file.name, "cron.txt", "草稿文件名");
  ctx.assert(file.mime.startsWith("text/plain"), "草稿为纯文本");
  ctx.equal(new TextDecoder().decode(file.bytes), "30 1 * * *", "草稿内容");
  await page.waitForSelector(".studio-guard-retained", { visible: true });
  ctx.equal(await value(page), "30 1 * * *", "下载没有自动清空");
  await page.click("dialog.studio-guard .btn-danger");
  await page.waitForFunction(() => document.querySelector(".s05-expression").value === "");
  await page.click(".s05-undo");
  ctx.equal(await value(page), "30 1 * * *", "确认清空也可撤销");
  await cronStates(ctx, capture);
  await page.setViewport({ width: 720, height: 900, deviceScaleFactor: 1 });
  await fill(page, source, "0 9 * * 1-5");
  await settled(page);
  ctx.equal(await rows(page), expected, "窄屏重算不丢参数");
  ctx.assert(
    await page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth
    ),
    "根节点无横向溢出",
  );
  await capture("narrow", "720 像素纵向布局");
}
