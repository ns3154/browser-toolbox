// SPDX-License-Identifier: GPL-3.0-or-later
// 只在 Q 的隔离队列中执行，截图直接来自扩展的实际工作台。
export async function run(ctx) {
  const { page } = ctx;
  const visible = (s) => page.waitForSelector(s, { visible: true });
  const click = async (s) => {
    await visible(s);
    await page.click(s);
  };
  const fill = async (s, text) => {
    await visible(s);
    await page.focus(s);
    await page.$eval(s, (el) => el.select());
    await page.keyboard.sendCharacter(text);
  };
  const value = (s) => page.$eval(s, (el) => el.value);
  const ready = async (n) => {
    await visible(".s06-copy:enabled");
    ctx.equal(await page.$$eval(".s06-table tbody tr", (rows) => rows.length), n, "确认变更行数");
  };
  const shot = async (id, state, action, expected) => {
    await page.evaluate(() =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    await ctx.shot(id, state, {
      fixture: "新旧订单和空值",
      entry: "JSON 结构对比",
      action,
      expected,
    });
  };
  const A = [
    "{",
    '  "orders": [',
    '    { "id": 1042, "amount": 120 },',
    '    { "id": 1048, "amount": 80 }',
    "  ]",
    "}",
  ].join("\n");
  const B = [
    "{",
    '  "orders": [',
    '    { "amount": 90, "id": 1048 },',
    '    { "amount": 120, "id": 1042 }',
    "  ]",
    "}",
  ].join("\n");
  const a = ".s06-A", b = ".s06-B";
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("06");
  for (const [slot, text] of [["A", A], ["B", B]]) {
    const file = await ctx.file("orders-" + slot + ".json", text);
    const input = await page.waitForSelector(".s06-file-" + slot);
    await input.uploadFile(file);
    await page.waitForFunction(
      (s, v) => document.querySelector(s)?.value === v,
      {},
      ".s06-" + slot,
      text,
    );
  }
  await ready(4);
  await shot("06a", "position", "按位置对比", "四处值变化");
  await page.select(".s06-mode", "field");
  await fill(".s06-ignore", "$.traceId");
  await ready(1);
  ctx.equal(await page.$$eval(".s06-highlight .s06-ln", (els) => els.map((el) => el.textContent)), [
    "4",
    "3",
  ], "左右分别标亮第四和第三行");
  await shot("06", "field", "按 id 对齐", "1048 金额变化，1042 折叠");
  await click(".s06-table tbody button");
  ctx.equal(
    await page.$$eval(
      ".s06-area textarea",
      (els) => els.map((el) => el.value.slice(el.selectionStart, el.selectionEnd)),
    ),
    ["80", "90"],
    "点击业务路径同时定位原值与新值",
  );
  const text = await ctx.clipboard(() => click(".s06-copy"));
  const report = JSON.parse(text);
  ctx.equal(report.changes.map((r) => [r.path, r.A.path, r.B.path]), [[
    "orders[id=1048].amount",
    "$.orders[1].amount",
    "$.orders[0].amount",
  ]], "实际复制的业务路径和原路径");
  const file = await ctx.download(() => click(".s06-export"));
  ctx.equal(file.name, "diff.json", "报告文件名");
  ctx.assert(file.mime.startsWith("application/json"), "报告类型");
  ctx.equal(new TextDecoder().decode(file.bytes), text, "导出与剪贴板内容一致");
  const csv = await ctx.download(() => click(".s06-csv"));
  ctx.assert(csv.mime.startsWith("text/csv") && csv.name === "diff.csv", "已确认差异 CSV 下载");
  ctx.assert(
    new TextDecoder().decode(csv.bytes).endsWith(
      ",orders[id=1048].amount,$.orders[1].amount,$.orders[0].amount,80,90",
    ),
    "CSV 两侧路径和值准确",
  );
  await click(".s06-fold button");
  await ready(4);
  await shot("06", "expanded", "展开相同字段", "三项相同、一项变更");
  await click(".bt-controls button[aria-pressed=false]");
  await fill(b, B.replace("1042 }", '1042 },\n    { "id": 1042, "amount": 125 }'));
  await ready(1);
  ctx.equal(
    await page.$$eval(".s06-review details button", (els) => els.length),
    3,
    "两条待核对原行和一条参照",
  );
  const dup = JSON.parse(await ctx.clipboard(() => click(".s06-copy")));
  ctx.equal(
    [dup.pending, dup.groups[0].B.length, dup.changes.length],
    [2, 2, 1],
    "重复组没有覆盖或误删",
  );
  await shot("06a", "duplicate", "B 重复编号", "重复记录待核对，唯一键正常比较");
  const bad = B.replace("},", "}");
  await fill(b, bad);
  await visible(".s06-error button");
  ctx.assert(
    await page.$eval(".s06-error:not(:empty)", (el) => /4\D+5/.test(el.textContent)),
    "报错第 4 行第 5 列",
  );
  ctx.equal(await page.$eval(a, (el) => el.value), A, "A 稿未改变");
  ctx.assert(
    await page.evaluate(() =>
      document.querySelector(".s06-copy").disabled && document.querySelector(".s06-export").disabled
    ),
    "旧报告复制导出均禁用",
  );
  await shot("06a", "comma", "删除分隔逗号", "第 4 行第 5 列报错，提示第 3 行尾");
  await click(".s06-error button");
  ctx.equal(await page.$eval(b, (el) => el.selectionStart), B.indexOf("},") + 1, "修正位置");
  await page.keyboard.sendCharacter(",");
  await ready(1);
  ctx.equal(await value(b), B, "修正后原文完整");
  await fill(a, '{"note":null,"legacy":null}');
  await fill(b, '{"memo":null,"note":""}');
  await ready(3);
  ctx.equal(JSON.parse(await ctx.clipboard(() => click(".s06-copy"))).counts, {
    value: 0,
    type: 1,
    added: 1,
    removed: 1,
  }, "三项独立归类");
  await shot("06a", "null", "比较缺失、null 与空串", "新增、类型、删除各一项");
  await page.setViewport({ width: 720, height: 900, deviceScaleFactor: 2 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄屏页面没有横向溢出",
  );
  await shot("06", "narrow", "切换至 720 像素", "保留两侧内容和结果");
  // 已有实例经真实发送入口完成取消、下载、替换、撤销和另开。
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await shot("06a", "dark", "请求系统深色偏好", "空串与缺失仍清晰");
  await page.emulateMediaFeatures([]);
  await page.select(".s06-mode", "position");
  await fill(a, JSON.stringify(Array(400).fill(0)));
  await fill(b, JSON.stringify(Array.from({ length: 400 }, (_, i) => i + 1)));
  await ready(24);
  await page.focus(".s06-wrap");
  await page.keyboard.press("End");
  await visible('.s06-table [data-index="399"]');
  await page.keyboard.press("Enter");
  ctx.equal(
    await page.$eval(b, (el) => el.value.slice(el.selectionStart, el.selectionEnd)),
    "400",
    "虚拟窗口末行定位正确",
  );
  await shot("06", "virtual", "按 End 再回车", "最后一条差异及对应选区");
  for (const slot of ["A", "B"]) {
    await click(".s06-clear-" + slot);
    await click("dialog.studio-guard .btn-danger");
    await page.waitForFunction((s) => document.querySelector(s)?.value === "", {}, ".s06-" + slot);
  }
  await ctx.open("json.format");
  await fill("#tool-input", A);
  const target = await page.$eval(
    "#json-send-target",
    (el) => Array.from(el.options).find((o) => / A$/.test(o.textContent))?.value,
  );
  ctx.assert(target !== undefined, "格式化工具可发送至 A");
  await page.select("#json-send-target", target);
  const send = async (destination) => {
    await click("#json-send:enabled");
    await click('dialog [data-destination="' + destination + '"]');
  };
  const back = async () => {
    await click(".studio-navigation .btn-ghost");
    await click("dialog .studio-dialog-buttons .btn-primary");
    await visible("#tool-input");
  };
  await send("new");
  await visible(a);
  await page.waitForFunction((v) => document.querySelector(".s06-A")?.value === v, {}, A);
  await back();
  await fill("#tool-input", B);
  const targetB = await page.$eval(
    "#json-send-target",
    (el) => Array.from(el.options).find((o) => / B$/.test(o.textContent))?.value,
  );
  ctx.assert(targetB !== undefined, "可单独选择 B");
  await page.select("#json-send-target", targetB);
  await send("local");
  await page.waitForFunction((v) => document.querySelector(".s06-B")?.value === v, {}, B);
  await ready(4);
  ctx.equal([await value(a), await value(b)], [A, B], "发送到既有实例空 B 时 A 保持原样");
  await back();
  await page.select("#json-send-target", target);
  await send("local");
  await visible('dialog [data-choice="replace"]');
  await page.keyboard.press("Escape");
  await visible("#json-send:enabled");
  ctx.equal(await value("#tool-input"), B, "取消后保留来源");
  await send("local");
  const draft = await ctx.download(() => click("dialog .studio-dialog-buttons .btn-soft"));
  ctx.equal(new TextDecoder().decode(draft.bytes), A, "取消后旧稿仍在，先下载保留原文");
  ctx.equal(await value(a), A, "下载不触发替换");
  await click('dialog [data-choice="replace"]');
  await click("dialog .studio-dialog-buttons button:last-child");
  await page.waitForFunction((v) => document.querySelector(".s06-A")?.value === v, {}, B);
  await ready(0);
  ctx.equal(await value(a), B, "确认后替换目标");
  await page.focus(a);
  await page.keyboard.down("Control");
  try {
    await page.keyboard.press("z");
  } finally {
    await page.keyboard.up("Control");
  }
  await ready(4);
  ctx.equal([await value(a), await value(b)], [A, B], "一步撤销恢复 A 并保留 B");
  await back();
  await send("local");
  await click('dialog [data-choice="new"]');
  await click("dialog .studio-dialog-buttons button:last-child");
  await page.waitForFunction(
    (v) =>
      document.querySelector(".s06-A")?.value === v &&
      document.querySelector(".s06-B")?.value === "",
    {},
    B,
  );
  ctx.equal(await value(a), B, "另开实例只填指定侧");
}
