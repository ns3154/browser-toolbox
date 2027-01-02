// SPDX-License-Identifier: GPL-3.0-or-later
// 仅由 Q 队列在真实扩展页执行。入口来自已有 JSON 格式化工具。
export async function run(ctx) {
  const { page } = ctx;
  const s = (k) => '[data-s07="' + k + '"]';
  const visible = (selector) => page.waitForSelector(selector, { visible: true });
  const press = async (selector) => {
    await visible(selector);
    await page.click(selector);
  };
  const click = (k) => press(s(k));
  const fill = async (selector, text) => {
    await visible(selector);
    await page.focus(selector);
    await page.$eval(selector, (el) => el.select());
    await page.keyboard.sendCharacter(text);
  };
  let entry = "JSON 格式化 → 字段提取";
  const shot = async (id, state, action, expected) => {
    await page.evaluate(() =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    await ctx.shot(id, state, {
      fixture: id === "07" ? "四条订单且编号重复" : "缺失、null、零与同号不同状态",
      entry,
      action,
      expected,
    });
  };
  const main = [
    "{",
    '  "orders": [',
    '    { "id": 1042, "amount": 120, "status": "PAID" },',
    '    { "id": 1048, "amount": 80, "status": "PENDING" },',
    '    { "id": 1042, "amount": 120, "status": "PAID" },',
    '    { "id": 1051, "amount": 50, "status": "PAID" }',
    "  ]",
    "}",
  ].join("\n");
  const multi = [
    '{ "orders": [',
    '  { "id": 1042, "amount": 120, "status": "PAID" },',
    '  { "id": 1048,                "status": "PENDING" },',
    '  { "id": 1042, "amount": null, "status": "REFUND" },',
    '  { "id": 1051, "amount": 0,    "status": "PAID" }',
    "]}",
  ].join("\n");
  const expected = "1042\n1048\n1042\n1051";
  const csv =
    "id,amount,status\r\n1042,120,PAID\r\n1048,,PENDING\r\n1042,null,REFUND\r\n1051,0,PAID";
  const download = async (text, first = false) => {
    const file = await ctx.download(() => click("csv"));
    ctx.assert(file.mime.startsWith("text/csv"), "实际 CSV 类型");
    if (first) ctx.equal(file.name, "extract.csv", "首次导出文件名");
    ctx.equal(new TextDecoder().decode(file.bytes), text, "下载文件精确匹配原行和缺值");
  };
  const destination = async (key) => {
    await press("#json-send:enabled");
    await press('dialog [data-destination="' + key + '"]');
  };
  const back = async () => {
    await press(".studio-navigation .btn-ghost");
    await press("dialog .studio-dialog-buttons .btn-primary");
  };
  const rows = async (n) => {
    await page.waitForFunction(
      (n) => document.querySelectorAll(".s07-table tbody tr").length === n,
      {},
      n,
    );
    ctx.equal(await page.$$eval(".s07-table tbody tr", (els) => els.length), n, "实际对齐行数");
  };
  const ready = () => visible(s("csv") + ":enabled");
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("json.format");
  await fill("#tool-input", main);
  await page.$eval("#tool-input", (el) => el.select());
  const target = await page.$eval(
    "#json-send-target",
    (el) =>
      Array.from(el.options).find((o) =>
        [
          "JSON 字段提取",
          "JSON 欄位擷取",
          "Extract JSON fields",
          "JSON 項目の抽出",
          "Extraer campos JSON",
        ].includes(o.textContent)
      )?.value,
  );
  ctx.assert(target !== undefined, "已激活的真实 JSON 提取入口");
  await page.select("#json-send-target", target);
  await destination("new");
  await ready();
  ctx.equal(await page.$eval(s("input"), (el) => el.value), main, "只接收根对象");
  ctx.equal(
    await page.$$eval(".s07-value", (els) => els.map((el) => el.textContent).join("\n")),
    expected,
    "原序四值",
  );
  await shot("07", "single", "选根对象并提取编号", "四项且包含重复标记");
  ctx.equal(await ctx.clipboard(() => click("copy")), expected, "真实复制四项");
  await click("send");
  await press('dialog [data-destination="new"]');
  await visible('[data-s03="A"]');
  // 新实例先挂载空编辑器，收到结构化列后才切换只读。独立断言实际内容。
  await visible('[data-s03="A"][readonly]');
  ctx.equal(await page.$eval('[data-s03="B"]', (el) => el.value), "", "名单 B 未被写入");
  ctx.equal(await page.$eval('[data-s03="A"]', (el) => el.value), expected, "03 名单 A 仅收到该列");
  await back();
  await ready();
  await fill(s("path"), "$.orders[*.id");
  await click("run");
  await visible(".s07-warning");
  ctx.assert(await page.$eval(s("csv"), (el) => el.disabled), "路径错误禁用旧输出");
  await shot("07", "invalid", "缺少方括号", "定位第十一列");
  await fill(s("path"), "$.orders[*].coupon");
  await click("run");
  await ready();
  ctx.equal(await page.$$eval(".s07-value", (els) => els.length), 4, "零命中保留四个缺失位置");
  await shot("07", "no-hit", "输入有效但不存在的字段", "零命中和四缺失");
  await fill(s("path"), "$.orders[*].id");
  await click("run");
  await ready();
  await back();
  await visible("#tool-input");
  await fill("#tool-input", multi);
  await page.$eval("#tool-input", (el) => el.select());
  await destination("local");
  await visible('dialog [data-choice="replace"]');
  await page.keyboard.press("Escape");
  await visible("#json-send:enabled");
  await destination("local");
  const saved = await ctx.download(() => press("dialog .studio-dialog-buttons .btn-soft"));
  ctx.equal(new TextDecoder().decode(saved.bytes), main, "取消后先下载仍是旧稿");
  ctx.assert(
    saved.mime.startsWith("application/json") && saved.name === "source.json",
    "原稿文件名和类型",
  );
  await press('dialog [data-choice="replace"]');
  await press("dialog .studio-dialog-buttons button:last-child");
  await ready();
  ctx.equal(await page.$eval(s("input"), (el) => el.value), multi, "明确确认后替换");
  await press(".s07-more summary");
  await click("undo");
  ctx.equal(await page.$eval(s("input"), (el) => el.value), main, "撤销恢复旧稿");
  await click("redo");
  await press(".s07-more summary");
  await ready();
  ctx.equal(await page.$eval(s("input"), (el) => el.value), multi, "重做恢复新稿");
  await click("run");
  await ready();
  await page.setViewport({ width: 1440, height: 723, deviceScaleFactor: 2 });
  await press('[data-path="$.orders[*].amount"]');
  await ready();
  await press('[data-path="$.orders[*].status"]');
  await rows(4);
  ctx.equal(
    await page.$$eval(
      ".s07-table tbody td:nth-child(3)",
      (els) => els.map((el) => el.dataset.type),
    ),
    ["number", "missing", "null", "number"],
    "四个金额类型",
  );
  await shot("07a", "aligned", "点选金额和状态", "四行原索引对齐");
  await download(csv, true);
  await press('[data-value="row"]');
  await rows(4);
  await shot("07a", "whole", "整行去重", "仍然四行");
  await press('[data-value="key"]');
  await visible(s("apply"));
  await rows(4);
  await shot("07a", "conflict", "按编号去重预览", "两条候选，四行仍在");
  await click("cancel");
  await rows(4);
  await press('[data-value="key"]');
  await press('.s07-conflict input[value="3"]');
  await rows(4);
  await shot("07a", "chosen", "改选第三行", "应用前保留四行");
  await click("apply");
  await rows(3);
  await shot("07a", "applied", "确认保留第三行", "仅原第 2、3、4 行");
  await download(csv.replace("1042,120,PAID\r\n", ""));
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄窗无横向溢出",
  );
  await shot("07a", "narrow", "缩窄到 720 像素", "纵向浏览");
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await shot("07a", "dark", "切换系统深色", "核对缺失、null 和零");
  await page.emulateMediaFeatures([]);

  // 通过正常离开确认切到独立入口，保留上方全部来源链路。
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await click("edit");
  const leave = new Promise((resolve, reject) => {
    page.once("dialog", async (dialog) => {
      try {
        ctx.equal(dialog.type(), "beforeunload", "仅确认离开测试稿");
        await dialog.accept();
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  await Promise.all([leave, ctx.open("json.extract")]);
  entry = "独立打开 JSON 字段提取";
  ctx.equal(await page.$eval(s("input"), (el) => el.value), "", "直达无旧稿");
  await fill(s("input"), main);
  await click("run");
  await ready();
  ctx.equal(await ctx.clipboard(() => click("copy")), expected, "直达保序保留重复");
  await shot("07", "direct", "直接粘贴并运行", "四个编号、重复提示和逗号预览");
  await click("retain");
  await ready();
  ctx.equal(await ctx.clipboard(() => click("copy")), "1042\n1048\n1051", "单列切换保序去重");
  await click("retain");
  await ready();
  await click("edit");
  await fill(s("input"), multi);
  await click("run");
  await ready();
  await press('.s07-key[title="$.orders[*].amount"]');
  await ready();
  await press('[data-path="$.orders[*].status"]');
  await rows(4);
  await page.setViewport({ width: 1440, height: 723, deviceScaleFactor: 2 });
  await shot("07a", "direct-aligned", "从样例和字段按钮添加两列", "四行原序及 CSV 预览");
  await press('[data-value="key"]');
  await visible(s("apply"));
  await rows(4);
  ctx.equal(await page.$$eval(".s07-conflict input", (els) => els.map((el) => el.value)), [
    "1",
    "3",
  ], "两条冲突来源");
  ctx.equal(
    await page.$eval(s("csvPreview"), (el) => el.textContent),
    csv,
    "应用前 CSV 原样保留四行",
  );
  await shot("07a", "direct-conflict", "直达按编号去重", "尚未应用，默认保留第一条");
  await click("apply");
  await rows(3);
  await download(csv.replace("1042,null,REFUND\r\n", ""));
}
