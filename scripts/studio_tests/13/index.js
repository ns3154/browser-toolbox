// SPDX-License-Identifier: GPL-3.0-or-later
import { selectSQL } from "../12/index.js";
import { ambiguous, complex, expected, mixed, pair, sql } from "./fixture.js";

// 仅由 Q 在隔离队列执行，不修改注册表、权限或页面数据。
export async function run(ctx) {
  const { page } = ctx;
  const wait = (s) => page.waitForSelector(s, { visible: true });
  const click = async (s) => {
    await wait(s);
    await page.click(s);
  };
  const text = (s) => page.$eval(s, (e) => e.textContent);
  const value = (s) => page.$eval(s, (e) => e.value);
  const source = ".s13-source";
  const shot = (state, expected, id = "13a") =>
    ctx.shot(id, state, {
      entry: "12 → 13",
      fixture: "合成订单日志与并发请求",
      action: state,
      expected,
    });
  const read = async (expected) => {
    await page.waitForFunction(
      (v) => document.querySelector(".s13-sql")?.textContent === v,
      {},
      expected,
    );
    ctx.equal(await text(".s13-sql"), expected, "查询条件、转义和数字精度逐字匹配");
  };
  const type = async (selector, data) => {
    await wait(selector);
    await page.focus(selector);
    await page.$eval(selector, (el) => el.select());
    await page.keyboard.sendCharacter(data);
    ctx.equal(await value(selector), data, "输入原文一致");
  };
  const back = async (target) => {
    await click(".studio-navigation .btn-ghost");
    await page.waitForSelector("dialog[open]," + target);
    if (await page.$("dialog[open]")) await click("dialog .studio-dialog-buttons .btn-primary");
    await wait(target);
  };
  const destination = async (name, raw) => {
    await click(".s12-sql:enabled");
    await wait(".s12-original");
    ctx.equal(await text(".s12-original"), raw, "只交接所选原行");
    await click(".s12-send");
    await click('dialog [data-destination="' + name + '"]');
  };
  const file = async (selector, ext) => {
    const f = await ctx.download(() => page.click(selector));
    ctx.assert(
      f.name.endsWith("." + ext) &&
        f.mime.startsWith(ext === "sql" ? "application/sql" : "text/plain"),
      "下载文件名和类型正确",
    );
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(f.bytes);
  };
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("12");
  await selectSQL(ctx);
  await destination("new", pair);
  await read(sql);
  ctx.equal(await value(source), pair, "无隐藏行与额外上下文");
  ctx.equal(await text(".s13-lines"), "14\n15", "保留 14、15 原行");
  ctx.equal(
    await page.$$eval(
      ".s13-mapping",
      (els) => els.map((e) => e.querySelector("strong").textContent),
    ),
    ["'PAID'", "120.00"],
    "只替换两处",
  );
  ctx.equal(await page.$$eval(".s13-card", (els) => els.length), 1, "不附加演示数据");
  await shot("pair", "仅一组 2/2，原行和参数来源可追溯", "13");
  ctx.equal(await ctx.clipboard(() => page.click(".s13-copy-one")), sql, "复制单组");
  await click(".s13-send");
  await click('dialog [data-destination="new"]');
  await wait("#s02-copy:enabled");
  ctx.equal(await value(".s02-source"), sql, "02 只收到确认的完整 SQL");
  const formatted = sql.replace(/\b(select|from|where|and)\b/g, (w) => w.toUpperCase());
  ctx.equal(
    (await text(".s02-result")).replace(/\s+/g, " ").trim(),
    formatted,
    "默认不补分号，保留尾零",
  );
  await click("#s02-terminate");
  await page.waitForFunction(() =>
    document.querySelector(".s02-result")?.textContent.trim().endsWith(";")
  );
  ctx.equal(
    (await text(".s02-result")).replace(/\s+/g, " ").trim(),
    formatted + ";",
    "明确选择后添加终止符",
  );
  await back(".s13-send");
  await read(sql);
  await back(".s12-picked");
  ctx.equal(await page.$$eval(".s12-picked", (els) => els.map((el) => Number(el.dataset.line))), [
    14,
    15,
  ], "返回恢复两行");
  await click(".s12-reset");
  await page.waitForFunction(() => !document.querySelector(".s12-picked"));
  await click('.s12-row[data-line="14"] .s12-number');
  const first = pair.split("\n")[0],
    local = async () => {
      await destination("local", first);
      await wait('dialog [data-choice="replace"]');
    };
  await local();
  await click("dialog .studio-dialog-buttons button:first-child");
  await wait(".s12-sql:enabled");
  ctx.equal(
    await page.$$eval(".s12-picked", (els) => els.map((el) => el.dataset.line)),
    ["14"],
    "取消后仅勾选第 14 行",
  );
  await local();
  ctx.equal(
    await file("dialog .studio-dialog-buttons .btn-soft", "log"),
    pair,
    "取消后旧稿逐字保留",
  );
  ctx.assert(!!await page.$("dialog[open]"), "下载不代替确认");
  await click('dialog [data-choice="replace"]');
  await click("dialog .studio-dialog-buttons .btn-danger-outline");
  await wait(".s13-review");
  ctx.equal(await value(source), first, "只替换一个模板");
  await click(".s13-undo");
  await read(sql);
  ctx.equal(await value(source), pair, "一次撤销恢复原文");
  ctx.equal(await text(".s13-lines"), "14\n15", "一次撤销恢复原行");
  await back(".s12-picked");
  await local();
  await click('dialog [data-choice="new"]');
  await click("dialog .studio-dialog-buttons .btn-primary");
  await wait(".s13-review");
  ctx.equal(await value(source), first, "另开接收单行");
  await back(".s12-picked");
  await local();
  ctx.equal(await file("dialog .studio-dialog-buttons .btn-soft", "log"), pair, "另开不改原目标");
  await click('dialog [data-choice="replace"]');
  await click("dialog .studio-dialog-buttons .btn-danger-outline");
  await wait(".s13-review");
  const log = "\uFEFF" + complex.replace("\n", "\r\n") + "\r\n";
  const path = await ctx.file("sample13.log", new TextEncoder().encode(log));
  const picker = await page.waitForSelector(".s13-file");
  await picker.uploadFile(path);
  await click("dialog.studio-guard .btn-danger");
  await read(expected);
  ctx.equal(await file(".s13-download", "log"), log, "BOM、CRLF 和末尾换行原样下载");
  await shot("literal", "5 个值，单引号双写，字面量和注释问号保留");
  await click(".s13-paste");
  await type(".s13-paste-input", mixed);
  await page.keyboard.press("Escape");
  await read(expected);
  await click(".s13-paste");
  await type(".s13-paste-input", mixed);
  await click('dialog [data-choice="load"]');
  await click("dialog.studio-guard .btn-danger");
  await page.waitForFunction(
    (raw) => document.querySelector(".s13-source").value === raw,
    {},
    mixed,
  );
  await read(sql);
  await wait(".s13-review");
  const partial = sql.replace("120.00", "?");
  ctx.equal(await text(".s13-review .s13-sql"), partial, "缺第二参数保留问号");
  ctx.equal(await ctx.clipboard(() => page.click(".s13-copy")), sql, "批量仅已确认");
  ctx.equal(
    await ctx.clipboard(() => page.click(".s13-review .s13-copy-one")),
    partial,
    "独立复制待核对",
  );
  ctx.equal(await file(".s13-export", "sql"), sql, "默认仅导出确认项");
  await shot("mixed", "已还原一组，待核对一组，不默认包含");
  await click(".s13-include");
  const both = await file(".s13-export", "sql");
  ctx.assert(
    both.startsWith(sql + "\n\n-- ") && both.endsWith("[3, 4]\n-- " + partial),
    "待核对另作注释并标出来源",
  );
  await shot("included", "用户选择包含待核对片段");
  await type(source, ambiguous);
  await wait(".s13-pick");
  const candidates = () => page.$$eval(".s13-pick", (els) => els.map((e) => e.value));
  ctx.equal(await candidates(), ["43", "45"], "同线程也不能自动确认");
  ctx.assert(!await page.$(".s13-send"), "未确认不可送 02");
  await click('.s13-pick[value="45"]');
  await shot("selected", "42 等待确认，43 异线程，45 同线程");
  await click(".s13-cancel");
  ctx.assert(!!await page.$(".s13-confirm:disabled"), "取消后未确认");
  await shot("cancelled", "取消未强配");
  await click(".s13-filter");
  ctx.equal(await candidates(), ["45"], "按线程过滤");
  await click(".s13-pick");
  await click(".s13-confirm");
  await read("select id from orders where status = 'PAID'");
  await shot("confirmed", "仅手动确认的一条可发送");
  await click(".s13-details summary");
  await click(".s13-unlink");
  await wait(".s13-pick");
  ctx.assert(!await page.$(".s13-send"), "解除后不再可发送");
  await click(".s13-undo");
  await wait(".s13-send");
  await click(".s13-undo");
  await wait(".s13-pick");
  ctx.equal(await candidates(), ["43", "45"], "撤销两次恢复原始候选");
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄屏无根级横滚",
  );
  await shot("narrow", "720 像素纵向面板与配对");
  await type(source, "Preparing: select ?,?\nParameters: bare, hi(String)");
  await click(".s13-correction summary");
  await type(".s13-values", "bare(String)\nhi(String)");
  await shot("correct", "逐行明确参数边界");
  await click(".s13-apply");
  await read("select 'bare','hi'");
  await click(".s13-undo");
  await wait(".s13-correction");
  ctx.assert(!await page.$(".s13-send"), "撤销校正恢复待核对");
}
