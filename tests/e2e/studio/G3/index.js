// SPDX-License-Identifier: GPL-3.0-or-later
import { cancelExisting, flow } from "../flows/ui.js";
import { selectMask, selectSQL } from "../12/index.js";
import { lines } from "../12/fixture.js";
import { pair, sql } from "../13/fixture.js";
export async function run(ctx) {
  const { page, wait, click, value, text, send, back, shot } = flow(
    ctx,
    "12 → 13 → 02 → 12 → 14 → 12",
    "订单日志 t-1042 / exec-3",
  );
  async function preview(kind, raw) {
    await click(".s12-" + kind + ":enabled");
    await wait(".s12-original");
    ctx.equal(await text(".s12-original"), raw, "预览只有选中原行");
    await shot(kind, "仅所选原行", "预览所选日志");
    await send(".s12-send");
  }
  async function restore(numbers, state) {
    await back(".s12-picked");
    ctx.equal(
      await page.$$eval(".s12-picked", (els) => els.map((e) => Number(e.dataset.line))),
      numbers,
      "恢复原行号",
    );
    ctx.equal(
      await Promise.all(["request", "thread", "from", "to"].map((k) => value(".s12-" + k))),
      ["t-1042", "exec-3", "10:14:20", "10:14:25"],
      "恢复筛选",
    );
    await shot(state, "筛选与勾选均保留", "返回原日志");
  }
  await ctx.open("12");
  await selectSQL(ctx);
  await preview("sql", pair);
  await wait(".s13-send:enabled");
  ctx.equal(await value(".s13-source"), pair, "13 只有两行");
  ctx.equal(
    await page.$$eval(".s13-sql", (els) => els.map((e) => e.textContent)),
    [sql],
    "只还原一组 SQL",
  );
  await shot("restored", sql, "还原参数");
  await send(".s13-send");
  await wait("#s02-copy:enabled");
  ctx.equal(await value(".s02-source"), sql, "02 收到完整原句");
  const expected = "SELECT id FROM orders WHERE status = 'PAID' AND amount >= 120.00";
  const query = async () => (await text(".s02-result")).replace(/\s+/g, " ").trim();
  ctx.equal(await query(), expected, "精度完整，默认无分号");
  await shot("default", expected, "默认美化");
  await click("#s02-terminate");
  await page.waitForFunction(() =>
    document.querySelector(".s02-result").textContent.trim().endsWith(";")
  );
  ctx.equal(await query(), expected + ";", "显式添加终止符");
  await shot("terminated", expected + ";", "勾选终止符");
  await back(".s13-send");
  await restore([14, 15], "return-sql");
  await click(".s12-reset:enabled");
  await page.waitForFunction(() => !document.querySelector(".s12-picked"));
  await click('.s12-row[data-line="14"] .s12-number');
  await click(".s12-sql:enabled");
  await wait(".s12-original");
  ctx.equal(await text(".s12-original"), pair.split("\n")[0], "改选后只预览模板");
  await cancelExisting(ctx, ".s12-send", ".s13-source", pair, ".s12-sql:enabled");
  ctx.equal(
    await page.$$eval(".s12-picked", (els) => els.map((e) => +e.dataset.line)),
    [14],
    "取消后保留本次单行",
  );
  await selectMask(ctx);
  const numbers = [12, 18, 19, 20, 21, 22];
  const raw = numbers.map((n) => lines[n - 1]);
  const masked = raw.map((line) => line.replace("lin@", "l***@"));
  await preview("mask", raw.join("\n"));
  await wait(".s14-review:enabled");
  ctx.equal(
    await page.$$eval(
      ".s14-result .s14-line",
      (els) => els.map((e) => [+e.dataset.line, e.textContent]),
    ),
    numbers.map((n, i) => [n, masked[i]]),
    "只替换两处邮箱，原行不变",
  );
  await click(".s14-review");
  const copy = () => ctx.clipboard(() => click(".s14-copy:enabled"));
  ctx.equal(await copy(), masked.join("\n"), "复制六行无 SQL");
  await shot("masked", "六行两处脱敏", "复核并复制");
  await click('.s14-keep[data-line="12"]');
  await wait(".s14-review:enabled");
  ctx.assert(
    !await page.$eval(".s14-review", (e) => e.checked) && await page.$(".s14-copy:disabled") &&
      await page.$(".s14-download:disabled"),
    "例外使复核及输出失效",
  );
  await shot("exception", "必须再次复核", "保留第 12 行");
  await click(".s14-review");
  ctx.equal(await copy(), [raw[0], ...masked.slice(1)].join("\n"), "再次确认只放行一处");
  await shot("reviewed", "第 18 行仍遮盖", "复核后复制");
  await restore(numbers, "return-mask");
}
