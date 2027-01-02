// SPDX-License-Identifier: GPL-3.0-or-later
import { fixes, multi, sample } from "./fixtures.js";

// 独立读取 ZIP32 STORE 本地头，并核对中央目录和文件数。
function unpack(bytes, ctx) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    decoder = new TextDecoder("utf-8", { fatal: true });
  const files = new Map(),
    u16 = (i) => view.getUint16(i, true),
    u32 = (i) => view.getUint32(i, true);
  let at = 0;
  while (u32(at) === 0x04034b50) {
    ctx.equal(u16(at + 8), 0, "使用 STORE");
    const length = u32(at + 18),
      name = decoder.decode(bytes.slice(at + 30, at + 30 + u16(at + 26)));
    at += 30 + u16(at + 26) + u16(at + 28);
    ctx.assert(!files.has(name), "归档无重名");
    files.set(name, decoder.decode(bytes.slice(at, at + length)));
    at += length;
  }
  for (const name of files.keys()) {
    ctx.equal(u32(at), 0x02014b50, "真实中央目录头");
    ctx.equal(
      decoder.decode(bytes.slice(at + 46, at + 46 + u16(at + 28))),
      name,
      "中央目录名称一致",
    );
    at += 46 + u16(at + 28) + u16(at + 30) + u16(at + 32);
  }
  ctx.equal(u32(at), 0x06054b50, "真实 ZIP 末尾");
  ctx.equal(u16(at + 10), files.size, "中央目录数量");
  return files;
}
export async function run(ctx) {
  const { page } = ctx;
  const visible = (s) => page.waitForSelector(s, { visible: true });
  const click = async (s) => {
    await visible(s);
    await page.click(s);
  };
  const source = ".s08-source", ready = () => visible("#s08-zip:enabled");
  const fill = async (s, v) => {
    await visible(s);
    await page.focus(s);
    await page.$eval(s, (el) => el.select());
    await page.keyboard.sendCharacter(v);
  };
  const value = (s) => page.$eval(s, (el) => el.value);
  const code = () =>
    page.$$eval(".s08-code .ct", (els) => els.map((el) => el.textContent).join("\n") + "\n");
  const shot = async (id, state, action, expected) => {
    await page.evaluate(() =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    await ctx.shot(id, state, {
      entry: "JSON 格式化 → 加入实体样例",
      fixture: id === "08" ? "嵌套订单" : "金额冲突与缺失优惠券",
      action,
      expected,
    });
  };
  const waitSource = (expected) =>
    page.waitForFunction(
      (sel, v) => document.querySelector(sel)?.value === v,
      {},
      source,
      expected,
    );
  const send = async (mode) => {
    await click("#json-send:enabled");
    await click('dialog [data-destination="' + mode + '"]');
  };
  const back = async () => {
    await click(".studio-navigation .btn-ghost");
    await click("dialog .studio-dialog-buttons .btn-primary");
    await visible("#json-send:enabled");
  };
  const proceed = () => click("dialog .btn-danger");
  const provisional = async (s) => {
    await click(s);
    await proceed();
  };
  const decode = (f) => new TextDecoder().decode(f.bytes);
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("json.format");
  await fill("#tool-input", sample);
  const target = await page.$eval(
    "#json-send-target",
    (el) =>
      Array.from(el.options).find((o) =>
        [
          "加入实体样例",
          "加入實體範例",
          "Add entity sample",
          "エンティティの例に追加",
          "Añadir ejemplo de entidad",
        ].includes(o.textContent)
      )?.value,
  );
  ctx.assert(target !== undefined, "格式化工具已有实体样例目标");
  await page.select("#json-send-target", target);
  await send("new");
  await ready();
  ctx.equal(await value(source), sample, "保留订单原稿");
  const draft = await code();
  ctx.assert(
    draft.includes("Long orderId;") && draft.includes("List<Item> items;") &&
      draft.includes("Buyer buyer;") && draft.startsWith("// "),
    "临时声明、引用和订单编号",
  );
  await shot("08", "order", "打开订单样例", "三份源文件、两项待确认");
  await click("#s08-copy");
  await visible("dialog.studio-guard");
  await shot("08", "provisional", "尝试复制临时结果", "明确确认临时导出");
  await page.keyboard.press("Escape");
  await page.waitForSelector("dialog.studio-guard", { hidden: true });
  ctx.equal(await ctx.clipboard(() => provisional("#s08-copy")), draft, "当前文件带临时标记");
  const combined = await ctx.clipboard(() => provisional("#s08-all"));
  ctx.assert(
    combined.includes("// ===== Buyer.java =====") && combined.includes("// ===== Item.java ====="),
    "多文件复制有边界",
  );
  const file = await ctx.download(() => provisional("#s08-download"));
  ctx.equal(file.name, "Order.java", "当前文件名");
  ctx.assert(file.mime.startsWith("text/plain"), "Java 文件类型");
  ctx.equal(decode(file), draft, "临时源码与预览一致");
  const temp = await ctx.download(() => provisional("#s08-zip"));
  ctx.equal(temp.name, "Order.zip", "归档名");
  ctx.assert(temp.mime.startsWith("application/zip"), "归档类型");
  const originals = unpack(temp.bytes, ctx);
  ctx.equal([...originals.keys()], ["Order.java", "Buyer.java", "Item.java"], "三文件清单");
  for (const [name, text] of originals) {
    ctx.assert(text.startsWith("// ") && combined.includes(text), "临时标记覆盖 " + name);
  }
  for (const [i, name] of ["Buyer.java", "Item.java"].entries()) {
    await click('.s08-right [data-value="' + (i + 1) + '"]');
    ctx.equal(await code(), originals.get(name), "文件标签与实际归档一致");
    await shot("08", i ? "item" : "buyer", "切换文件标签", name);
  }
  await back();
  const selection = '{"order_id":9007199254740993}';
  await fill("#tool-input", selection);
  await send("local");
  await visible('dialog [data-choice="replace"]');
  await page.keyboard.press("Escape");
  await visible("#json-send:enabled");
  ctx.equal(await value("#tool-input"), selection, "取消返回原来源");
  await send("local");
  const saved = await ctx.download(() => click("dialog .studio-dialog-buttons .btn-soft"));
  ctx.equal(decode(saved), sample, "先下载仍是原样例");
  await click('dialog [data-choice="replace"]');
  await click("dialog .btn-danger-outline");
  await waitSource(selection);
  await ready();
  ctx.equal(await value(source), selection, "确认替换保留精确数字");
  await click("#s08-undo");
  await ready();
  ctx.equal(await value(source), sample, "一次撤销恢复");
  await back();
  await send("local");
  await click('dialog [data-choice="append"]');
  await click("dialog .btn-primary");
  await waitSource(sample + "\n" + selection);
  await ready();
  ctx.equal(await value(source), sample + "\n" + selection, "追加样例不覆盖");
  await click("#s08-undo");
  await ready();
  await back();
  await send("local");
  await click('dialog [data-choice="new"]');
  await click("dialog .btn-primary");
  await waitSource(selection);
  await ready();
  ctx.equal(await value(source), selection, "选择另开时新实例仅含新样例");
  await fill(source, multi);
  await ready();
  await click("#s08-review");
  await page.setViewport({ width: 1440, height: 747, deviceScaleFactor: 2 });
  ctx.equal(await page.$$eval(".s08-table tbody tr", (rows) => rows.length), 4, "四项待确认");
  ctx.equal(
    await page.$$eval(".s08-table .s08-pending", (notes) =>
      notes.filter((note) => {
        const pick = note.parentElement.querySelector('[data-control="kind"]');
        return pick.value === "" && pick.getAttribute("aria-describedby") === note.id &&
          note.textContent === "* " + BrowserToolboxI18n.message("studio08Pending") &&
          note.clientWidth > 0 && note.clientHeight > 0 &&
          note.scrollWidth <= note.clientWidth && note.scrollHeight <= note.clientHeight &&
          getComputedStyle(note).whiteSpace === "normal";
      }).length),
    4,
    "四项临时推断说明单独换行，完整可读",
  );
  await shot("08a", "conflicts", "合并两条样例", "金额、优惠券、备注和标签共四项");
  for (const [key, [kind, nullable]] of Object.entries(fixes)) {
    const row = '[data-path="$.' + key + '"]';
    ctx.equal(
      await value(row + ' [data-control="nullable"]'),
      nullable ? "1" : "0",
      "可空性 " + key,
    );
    await page.select(row + ' [data-control="kind"]', kind);
    ctx.equal(await value(row + ' [data-control="kind"]'), kind, "保存人工选择 " + key);
    ctx.assert(!await page.$(row + " .s08-pending"), "人工确认后移除临时说明 " + key);
    await shot("08a", key, "确认 " + key, "逐项减少待确认数");
  }
  await click("#s08-run");
  const corrected = await code();
  ctx.assert(
    !corrected.startsWith("// ") && corrected.includes("BigDecimal amount;") &&
      corrected.includes("List<String> tags;") && corrected.includes('@JsonProperty("order_id")'),
    "四项已确认，保留注解",
  );
  await shot("08a", "regenerated", "重新生成", "零待确认与完整 ZIP 清单");
  const individual = await ctx.download(() => click(".s08-file .btn:last-child"));
  ctx.equal(decode(individual), corrected, "修订后单文件");
  const zip = await ctx.download(() => click("#s08-zip"));
  const entries = unpack(zip.bytes, ctx);
  ctx.equal(entries.get("Order.java"), corrected, "修订同步 ZIP");
  ctx.equal(entries.size, 3, "修订仍有三个文件");
  for (
    const [lang, expected] of [["ts", "coupon?: string | null"], ["kt", "val amount: BigDecimal"], [
      "java",
      "BigDecimal amount;",
    ]]
  ) {
    await click('.s08-language [data-value="' + lang + '"]');
    ctx.assert((await code()).includes(expected), "跨语言保留人工调整 " + lang);
    await shot("08a", lang, "切换语言 " + lang, expected);
  }
  await click("#s08-back");
  await fill(source, '{"x":0,"x":1}');
  await visible("#s08-locate");
  ctx.assert(await page.$eval("#s08-zip", (el) => el.disabled), "重复键禁用导出");
  await shot("08", "duplicate", "输入重复键", "定位错误且不可导出");
  await click("#s08-undo");
  await ready();
  ctx.equal(await value(source), multi, "撤销错误恢复原稿");
  await page.setViewport({ width: 720, height: 860, deviceScaleFactor: 2 });
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await shot("08", "narrow", "切换窄窗并请求深色主题", "可滚动输入和生成结果");
  await fill(
    source,
    JSON.stringify(Object.fromEntries(Array.from({ length: 95 }, (_, i) => ["sample_" + i, 1]))),
  );
  await ready();
  await click('.s08-language [data-value="ts"]');
  await page.select('select:has(option[value="camel"])', "camel");
  await click("#s08-review");
  await click(".s08-container > button");
  const late = '[data-path="$.sample_85"]';
  await visible(late);
  await page.focus(late + ' [data-control="nullable"]');
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  ctx.assert(
    await page.$eval(late, (el) =>
      el.contains(document.activeElement) &&
      el.querySelector(".s08-map").textContent.includes("sample85") &&
      el.closest(".s08-container").scrollTop > 0),
    "第 86 项键盘修改仍可见、焦点及映射保留",
  );
  await shot("08a", "long-map", "键盘编辑第 86 项", "滚动位置保留且可见完整映射");
}
