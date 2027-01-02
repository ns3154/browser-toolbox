// SPDX-License-Identifier: GPL-3.0-or-later
import { webTable } from "./page.js";
export async function run(ctx) {
  const { page } = ctx;
  const click = async (selector) => {
    await page.waitForSelector(selector, { visible: true });
    await page.click(selector);
  };
  const value = (s) => page.$eval("#s09-" + s, (el) => el.value);
  const rows = () =>
    page.$$eval(".s09-grid tr[data-kind]", (els) => els.map((el) => el.dataset.kind));
  const shot = async (id, state, action, expected) => {
    await page.evaluate(() =>
      new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    );
    await ctx.shot(id, state, {
      entry: id === "09" ? "09 导入两份订单表" : "网页表格提取 → 已有 09",
      fixture: id === "09" ? "业务、财务订单各三行" : "四列对账表与两侧草稿",
      action,
      expected,
    });
  };
  const download = async (id, name, mime = "text/csv") => {
    const result = await ctx.download(() => click("#s09-" + id));
    ctx.assert(
      result.name.startsWith("table-" + name) && result.mime.startsWith(mime),
      "下载文件名与类型 " + id,
    );
    return new TextDecoder().decode(result.bytes);
  };
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("09");
  const a = "订单号,金额\n1042,120.00\n1048,80.00\n1051,50.00";
  const b = "order_no,amount\n1042,120.00\n1048,90.00\n1053,50.00";
  for (const [s, data, name] of [["A", a, "业务导出.csv"], ["B", b, "财务导出.csv"]]) {
    const file = await ctx.file(name, data);
    const input = await page.$("#s09-file-" + s);
    await input.uploadFile(file);
    await input.dispose();
    await page.waitForFunction(
      (s, v) => document.getElementById("s09-" + s).value === v,
      {},
      s,
      data,
    );
  }
  await click("#s09-run");
  await page.waitForSelector("#s09-diff:enabled");
  ctx.equal(await rows(), ["Same", "Changed", "OnlyA", "OnlyB"], "四种真实订单分类");
  ctx.equal(await page.$eval(".s09-positive", (el) => el.textContent), "+10.00", "金额差额 B 减 A");
  await shot("09", "summary", "导入两份 CSV，按订单号核对", "五卡 1、1、1、1、0，差额 +10.00");
  const csv = await download("diff", "diff");
  ctx.equal(csv.split("\r\n").length, 4, "表头和三行差异");
  ctx.assert(
    !csv.includes("1042") && ["1048", "1051", "1053"].every((x) => csv.includes(x)),
    "排除相同记录",
  );
  ctx.equal(await ctx.clipboard(() => click("#s09-copy")), csv, "复制与差异下载一致");
  for (const k of ["Same", "OnlyA", "OnlyB", "Changed"]) {
    await click("#s09-card-" + k);
    ctx.equal(await rows(), [k], "单类筛选 " + k);
  }
  await click("#s09-edit-A");
  await click("#s09-edit-B");
  const fill = async (s, text) => {
    const selector = "#s09-" + s;
    await page.focus(selector);
    await page.$eval(selector, (e) => e.select());
    await page.keyboard.sendCharacter(text);
    ctx.equal(await value(s), text, "输入全文 " + s);
  };
  await fill("A", "id,amount\n1,2,3");
  await click("#s09-run");
  await page.waitForSelector('#tool-status[data-state="error"]');
  ctx.assert(await page.$eval("#s09-diff", (el) => el.disabled), "行宽错误禁用原结果");
  await shot("09", "width", "增加额外单元格", "定位 A 第 2 行，旧导出禁用");
  const business =
    "门店号,订单号,金额,状态\nS01,1042,120.00,PAID\nS01,1048,80.00,PENDING\nS01,1042,120.00,REFUND\nS02,1051,50.00,PAID";
  const old = "门店号,订单号,金额,状态\nS01,旧单,30.00,PAID";
  await fill("A", business);
  await fill("B", old);
  await page.setViewport({ width: 1440, height: 683, deviceScaleFactor: 2 });
  const web = await webTable(ctx);
  const choose = async () => {
    await web.pull();
    await click('#s09-target [data-value="B"]');
    ctx.equal(await value("B"), old, "确认前保留 B");
  };
  await choose();
  await shot("09a", "choose", "选择表 B", "可见标题、来源行列和 B");
  await click("#s09-continue");
  await click("#s09-cancel");
  ctx.equal([await value("A"), await value("B")], [business, old], "取消保留两侧");
  await choose();
  await click("#s09-continue");
  await shot("09a", "confirm", "继续至替换确认", "仅替换 B，提供旧表下载");
  ctx.equal(await download("before", "B", "text/plain"), old, "旧表原文");
  ctx.equal(await value("B"), old, "下载没有授权替换");
  await click("#s09-confirm");
  const incoming = await value("B");
  ctx.assert(incoming.includes("1048,90.00") && !incoming.includes("隐藏"), "网页真实单元格");
  await click("#s09-undo");
  ctx.equal(await value("B"), old, "一次撤销恢复旧表");
  await click("#s09-redo");
  ctx.equal([await value("A"), await value("B")], [business, incoming], "重做仅改变 B");
  const meta = JSON.parse(await download("save-B", "B", "application/json"));
  ctx.equal(meta.rowNumbers, [1, 2, 3, 5], "网页物理行号");
  ctx.equal(meta.columnNumbers, [1, 2, 3, 4], "网页物理列号");
  ctx.equal(meta.missing[3], [false, true, false, false], "隐藏格是真正缺失");
  await click("#s09-map");
  await page.waitForSelector("#s09-type-1");
  for (const i of [0, 1]) {
    for (const s of ["A", "B"]) await page.select("#s09-" + s + "-" + i, String(i));
    await page.select("#s09-type-" + i, "key");
  }
  await click("#s09-add");
  await page.select("#s09-type-2", "money");
  await click("#s09-add");
  await shot("09a", "mapping", "映射两组键、金额、状态", "门店号加订单号，金额和状态各自比较");
  await click("#s09-apply");
  await page.waitForSelector("#s09-review:enabled");
  ctx.equal(await rows(), ["Review", "Review", "Review"], "待核对三条原行");
  const checkLabels = async () => {
    for (
      const [id, expected] of [
        ["map", "A.门店号 ↔ B.门店号 [1] + A.订单号 ↔ B.订单号 [2]"],
        ["fields", "A.金额 ↔ B.金额 [3] + A.状态 ↔ B.状态 [4]"],
      ]
    ) {
      const summary = await page.$eval("#s09-" + id, (b) => [
        b.innerText,
        b.title,
        b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight,
      ]);
      ctx.equal(summary, [expected, expected, true], "映射两组对应关系完整且无裁切 " + id);
    }
  };
  await checkLabels();
  await shot("09a", "review", "按复合主键核对", "两条重复、一条缺失、唯一差异单列在下");
  const pending = await download("review", "review");
  ctx.equal(pending.split("\r\n").slice(1).map((r) => r.split(",").slice(2, 4)), [["2", ""], [
    "4",
    "",
  ], ["", "5"]], "分别追到原行");
  ctx.equal(await ctx.clipboard(() => click("#s09-copy")), pending, "待核对复制绝不混入确定差异");
  await click('.s09-head [data-value="All"]');
  ctx.equal((await rows()).length, 5, "混合视图五条");
  await click("#s09-card-Changed");
  ctx.equal(await rows(), ["Changed"], "两处差异仅一行");
  const confirmed = await download("diff", "diff");
  ctx.assert(
    confirmed.split("\r\n").length === 2 &&
      ["1048", "80.00", "90.00", "PENDING", "PAID"].every((v) => confirmed.includes(v)),
    "两个字段同一条，导出唯一匹配",
  );
  await shot("09a", "confirmed", "切换值不同", "1048 的金额和状态同一行");
  await click("#s09-row-0");
  await shot("09a", "detail", "打开主键详情", "双方原值、原行和差额");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".s09-detail", { hidden: true });
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄屏正文不横溢",
  );
  await checkLabels();
  await shot("09a", "narrow", "缩窄工作台", "表格局部横滚、控制区可用");
  await web.separate();
  await web.restart();
  ctx.equal(
    [await value("A"), await value("B")],
    [business, incoming],
    "另开及后台重启均未覆盖既有稿",
  );
}
