// SPDX-License-Identifier: GPL-3.0-or-later
import { cancelExisting, flow, independent } from "../flows/ui.js";
import { regexStates } from "../04/index.js";
import { cronStates } from "../05/index.js";
export async function run(ctx) {
  const { page, click, wait, shot, value, text, fill } = flow(
    ctx,
    "右键设置、网页选区复制粘贴与独立代码美化",
    "含注释与字符串的 Java 方法、订单 XML",
  );
  const settings = ctx.url("pages/mouse_options.html?toolsTab=tools#toolsOverview");
  const field = '#context-menu-tool-list input[data-tool-id="code.format"]';
  await page.goto(settings);
  await wait('[data-settings-ready="true"]');
  await wait(field);
  for (const selector of ["#context-menu-enabled", field]) {
    if (!await page.$eval(selector, (e) => e.checked)) await click(selector);
  }
  if (await page.$("#save-settings:enabled")) {
    const warning = await page.evaluate(() => BrowserToolboxI18n.message("catalogSyncWarning"));
    const handle = async (dialog) => {
      if (dialog.type() === "confirm" && dialog.message() === warning) await dialog.accept();
      else await dialog.dismiss();
    };
    page.on("dialog", handle);
    await click("#save-settings");
    await page.waitForFunction(() =>
      document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved")
    );
    page.off("dialog", handle);
  }
  await page.reload();
  await wait('[data-settings-ready="true"]');
  // 设置页首次进入即消费 toolsTab，刷新后默认回到弹窗布局。
  await click("#tools-tab-tools");
  await wait(field);
  ctx.assert(
    await page.$eval(
      field,
      (e) => e.checked && document.querySelector("#context-menu-enabled").checked,
    ),
    "右键选项持久化",
  );
  await shot("settings", "已勾选代码美化", "保存后重新打开设置");
  const java = '// 计算订单合计\nint sum(int a,int b){String label="a + b";return a+b;}';
  const pretty =
    '// 计算订单合计\nint sum(int a, int b) {\n    String label = "a + b";\n    return a + b;\n}';
  const source = await ctx.newPage();
  await source.goto(
    ctx.fixture(
      '<!doctype html><link rel="icon" href="data:,"><p>排除前文</p><pre>' + java +
        "</pre><p>排除后文</p>",
    ),
  );
  await source.$eval("pre", (e) => getSelection().selectAllChildren(e));
  await shot("selection", "只选择方法及注释，原生菜单另验", "选择网页代码", source);
  const shortcut = async (p, key) => {
    await p.keyboard.down("Control");
    try {
      await p.keyboard.press(key);
    } finally {
      await p.keyboard.up("Control");
    }
  };
  ctx.equal(
    await ctx.clipboard(() => shortcut(source, "c"), { page: source }),
    java,
    "浏览器复制仅包含选区",
  );
  await page.bringToFront();
  await ctx.open("02");
  await page.focus(".s02-source");
  await shortcut(page, "v");
  await wait("#s02-copy:enabled");
  ctx.equal(await value(".s02-source"), java, "实际粘贴不混入相邻段落");
  ctx.equal(await text(".s02-result"), pretty, "注释和字符串完整");
  ctx.equal(await ctx.clipboard(() => click("#s02-copy")), pretty, "复制美化结果");
  await shot("java", "Java 输出保留注释和字符串", "粘贴选区并复制美化结果");
  const blank = await independent(ctx, "markdown.edit");
  const catalog = flow(blank, "工具目录 → 02", "无选区");
  await catalog.click(".studio-catalog");
  await catalog.click(
    'dialog.studio-directory[open] [data-catalog-id="code.format"] .bt-catalog-open',
  );
  await catalog.wait(".s02-source");
  ctx.equal(await catalog.value(".s02-source"), "", "目录空白打开不继承选区");
  await catalog.shot("blank", "原稿为空", "从目录打开代码美化");
  await page.bringToFront();
  await click('#s02-language [data-value="xml"]');
  await fill(".s02-source", '<order id="1042">\n  <status>PAID</status>\n  <amount>120.00</order>');
  await click("#s02-locate");
  ctx.equal(await text(".s02-result"), "", "旧结果失效");
  ctx.assert(
    await page.$("#s02-copy:disabled") && await page.$("#s02-download:disabled"),
    "错误结果不可输出",
  );
  await shot("xml", "错误处缺失金额结束标签", "定位 XML 错误");
  await page.keyboard.sendCharacter("</amount>");
  await wait("#s02-copy:enabled");
  ctx.assert((await text(".s02-result")).includes("120.00</amount>"), "修复后恢复输出");
  for (
    const [id, run, fixture] of [["regex.test", regexStates, "两笔订单与回溯表达式"], [
      "cron.expression",
      cronStates,
      "上海时区与 2027 年",
    ]]
  ) {
    const current = await independent(ctx, id);
    const ui = flow(current, id, fixture);
    await run(current, ui.shot);
    if (id === "regex.test") {
      const p = current.page;
      const sample = async (suffix) => {
        await ui.fill(".s04-sample", "ORD-1042 ORD-" + suffix);
        await p.keyboard.press("Tab");
        await p.waitForFunction(
          (n) => document.querySelector(".s04-extracted")?.textContent === "1042\n" + n,
          {},
          suffix,
        );
      };
      await ui.fill(".s04-pattern", "ORD-(\\d{4})");
      await sample("1048");
      await ui.click(".s04-send:enabled");
      await ui.wait('dialog [data-destination="new"]');
      await p.keyboard.press("Escape");
      await sample("1051");
      await ui.send(".s04-send:enabled");
      await ui.wait("[data-s03=A][readonly]");
      ctx.equal(await ui.value("[data-s03=A]"), "1042\n1051", "取消后修改样本，成功发送最新两行");
      await ui.shot("committed", "更新后的名单", "重新发送正则提取结果");
      await ui.back(".s04-send:enabled");
      ctx.equal(await ui.value(".s04-sample"), "ORD-1042 ORD-1051", "返回保留新样本");
      await sample("1048");
      await cancelExisting(
        current,
        ".s04-send:enabled",
        "[data-s03=A]",
        "1042\n1051",
        ".s04-send:enabled",
      );
      ctx.equal(await ui.text(".s04-extracted"), "1042\n1048", "取消不丢提取结果");
    }
  }
}
