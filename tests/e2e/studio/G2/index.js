// SPDX-License-Identifier: GPL-3.0-or-later
import { cancelExisting, flow } from "../flows/ui.js";
export async function run(ctx) {
  const { page, wait, click, value, text, fill, send, back, shot } = flow(
    ctx,
    "JSON 格式化 → 07 → 03 → 02",
    "四笔订单，第三笔重复首笔编号",
  );
  const ids = [1042, 1048, 1042, 1051];
  const root = JSON.stringify(
    {
      orders: ids.map((id, i) => ({
        id,
        amount: [120, 80, 120, 50][i],
        status: i === 1 ? "PENDING" : "PAID",
      })),
    },
    null,
    2,
  );
  await ctx.open("json.format");
  await fill("#tool-input", root);
  const target = await page.$eval(
    "#json-send-target",
    (el) =>
      Array.from(el.options).find((o) =>
        o.textContent === BrowserToolboxI18n.message("studioDExtract")
      )?.value,
  );
  ctx.assert(target !== undefined, "已有工具提供字段提取入口");
  await page.select("#json-send-target", target);
  await page.$eval("#tool-input", (el) => el.select());
  ctx.equal(
    await page.$eval("#tool-input", (el) => el.value.slice(el.selectionStart, el.selectionEnd)),
    root,
    "完整选中根对象",
  );
  await shot("root", "只发送所选 JSON", "选择字段提取与根对象");
  await send("#json-send:enabled");
  await wait("[data-s07=csv]:enabled");
  ctx.equal(await value("[data-s07=input]"), root, "接收原始 JSON");
  ctx.equal(await value("[data-s07=path]"), "$.orders[*].id", "逐项提取编号");
  ctx.equal(
    await page.$$eval(".s07-value", (els) => els.map((e) => e.textContent)),
    ids.map(String),
    "重复值和顺序不变",
  );
  await shot("ids", "四行含一次重复", "核对提取路径");
  await send("[data-s07=send]:enabled");
  await wait("[data-s03=A][readonly]");
  ctx.equal(await value("[data-s03=A]"), ids.join("\n"), "名单 A 只有编号");
  ctx.equal(await value("[data-s03=B]"), "", "名单 B 为空");
  await click("[data-s03=ListA]");
  const fragment = "IN (1042, 1048, 1051)";
  await wait("[data-s03=send]:enabled");
  ctx.equal(await text("[data-s03=sql]"), fragment, "保序去重生成数字 IN");
  await shot("unique", fragment, "选择 A 保序去重");
  await send("[data-s03=send]:enabled");
  await page.waitForFunction(() => document.querySelector(".s02-source")?.value.length > 0);
  ctx.equal(await value(".s02-source"), fragment, "未擅自补查询");
  await shot("fragment", "原样收到 IN", "送入代码美化");
  // 只改大小写与分隔空格。编号必须来自收到的片段，不能重输。
  const input = ".s02-source";
  const received = await value(input);
  const select = (a, b) =>
    page.$eval(
      input,
      (e, a, b) => {
        e.focus();
        e.setSelectionRange(a, b);
      },
      a,
      b,
    );
  for (const match of [...received.matchAll(/, /g)].reverse()) {
    await select(match.index + 1, match.index + 2);
    await page.keyboard.press("Backspace");
  }
  await select(0, 2);
  await page.keyboard.sendCharacter(received.slice(0, 2).toLowerCase());
  await select(0, 0);
  await page.keyboard.sendCharacter("select * from orders where id ");
  ctx.equal(
    await value(input),
    "select * from orders where id in (1042,1048,1051)",
    "仅补前缀、调整关键字与空格，保留传入的全部编号",
  );
  await shot("query", "完整小写语句", "在片段开头补查询");
  await page.waitForFunction(() =>
    document.querySelector(".s02-result")?.textContent.startsWith("SELECT")
  );
  await wait("#s02-copy:enabled");
  const expected = "SELECT *\nFROM orders\nWHERE id IN (\n    1042, 1048, 1051\n)";
  ctx.equal(await text(".s02-result"), expected, "完整查询四空格、无额外终止符");
  ctx.equal(await ctx.clipboard(() => click("#s02-copy")), expected, "实际复制与完整查询一致");
  await shot("sql", "三项完整查询", "手动补齐语句并复制");
  await back("[data-s03=send]:enabled");
  ctx.equal(await text("[data-s03=sql]"), fragment, "返回后片段不受编辑影响");
  await back("[data-s07=send]:enabled");
  ctx.equal(await value("[data-s07=path]"), "$.orders[*].id", "返回保留原路径");
  await fill("[data-s07=path]", "$.orders[*].amount");
  await click("[data-s07=run]");
  await page.waitForFunction(() => document.querySelector(".s07-value")?.textContent === "120");
  await cancelExisting(
    ctx,
    "[data-s07=send]:enabled",
    "[data-s03=A]",
    ids.join("\n"),
    "[data-s07=send]:enabled",
  );
  ctx.equal(await page.$$eval(".s07-value", (els) => els.map((e) => e.textContent)), [
    "120",
    "80",
    "120",
    "50",
  ], "取消后仍显示新路径的四笔金额");
}
