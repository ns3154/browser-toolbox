// SPDX-License-Identifier: GPL-3.0-or-later
const original =
  "https://example.com:8443/orders?tag=paid&tag=refund&q=%E8%AE%A2%E5%8D%95&empty=&utm_source=mail#today";
const clean = original.replace("&utm_source=mail", "");
const longUrl =
  "https://example.com:8443/api/v2/orders/export?filter=paid&cursor=eyJpZCI6MTA0MiwidHMiOjE3OTg3MzYwMDB9&tag=refund&format=CSV&sort=created_at&direction=DESC&include_buyer=true#export";
export async function run(ctx) {
  const { page } = ctx;
  const addr = "textarea.s10-input";
  const sel = (key, id) => (id ? '[data-row="' + id + '"] ' : "") + '[data-action="' + key + '"]';
  const click = async (selector) => {
    await page.waitForSelector(selector, { visible: true });
    await page.click(selector);
  };
  const act = (key, id) => click(sel(key, id));
  const replace = async (selector, text) => {
    await page.waitForSelector(selector, { visible: true });
    await page.focus(selector);
    await page.$eval(selector, (e) => e.select());
    await page.keyboard.sendCharacter(text);
  };
  const expect = async (url) => {
    await page.waitForFunction(
      (value) => document.querySelector(".s10-url")?.textContent === value,
      {},
      url,
    );
    ctx.equal(await page.$eval(".s10-url", (el) => el.textContent), url, "完整网址逐字符一致");
  };
  const shot = (id, state, action, expected, fixture = "合成订单网址") =>
    ctx.shot(id, state, { fixture, entry: "URL 解析", action, expected });
  const copy = async (key, value, id) =>
    ctx.equal(await ctx.clipboard(() => act(key, id)), value, "真实剪贴板 " + key);
  const viewport = (width, height) => page.setViewport({ width, height, deviceScaleFactor: 1 });
  const external = [];
  page.on("request", (r) => {
    if (/^https?:/i.test(r.url())) external.push(r.resourceType());
  });
  await viewport(1440, 900);
  await ctx.open("10");
  await replace(addr, original);
  await expect(original);
  ctx.equal(await page.$$eval(".s10-part strong", (els) => els.map((el) => el.textContent)), [
    "https",
    "example.com",
    "8443",
    "/orders",
    "#today",
  ], "五个地址字段");
  await act("Clean");
  ctx.equal(
    await page.$eval("dialog pre", (e) => e.textContent),
    "#5  utm_source=mail",
    "只命中跟踪项",
  );
  await shot("10", "check", "核对命中清单", "只有第 5 项");
  await page.keyboard.press("Escape");
  await expect(original);
  await act("Clean");
  await click("dialog [data-choice=remove]");
  await expect(clean);
  ctx.equal(
    await page.$eval(".s10-mark del", (e) => e.textContent),
    "utm_source=mail",
    "顶部标出删除项",
  );
  await shot("10", "clean", "确认清理", "原 5 项保留 4 项");
  await copy("CopyValue", "订单", 3);
  await copy("CopyRaw", "%E8%AE%A2%E5%8D%95", 3);
  await copy("CopyJson", '[["tag","paid"],["tag","refund"],["q","订单"],["empty",""]]');
  await copy("CopyUrl", clean);
  await act("UndoClean", 5);
  await expect(original);
  await replace(addr, clean);
  await expect(clean);
  const edit = async (id, index, text) => {
    await act("Edit", id);
    await replace(".s10-dialog label:nth-of-type(" + index + ") input", text);
    await act("Save");
    await page.waitForSelector(".s10-dialog", { hidden: true });
  };
  await edit(2, 2, "partial_refund");
  const second = clean.replace("tag=refund", "tag=partial_refund");
  await expect(second);
  await edit(3, 1, "keyword");
  const renamed = second.replace("&q=", "&keyword=");
  await expect(renamed);
  await act("Delete", 4);
  const edited = renamed.replace("&empty=", "");
  await expect(edited);
  await viewport(1440, 585);
  await shot(
    "10a",
    "edited",
    "第二项改值、第三项改名、删除空值",
    "首项和中文编码不变，空值可单独撤销",
  );
  await copy("CopyUrl", edited);
  await copy("CopyJson", '[["tag","paid"],["tag","partial_refund"],["keyword","订单"]]');
  await act("Undelete", 4);
  await expect(renamed);
  await shot("10a", "restored", "单独撤销删除", "恢复 empty=，保留另外两项修改");
  await act("Reset", 2);
  await expect(clean.replace("&q=", "&keyword="));
  await act("Undo");
  await expect(renamed);
  await act("Undo");
  await expect(edited);
  await act("Redo");
  await expect(renamed);
  await viewport(720, 830);
  await replace(addr, longUrl);
  await expect(longUrl);
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "长网址无根节点横溢",
  );
  await shot("10", "long", "720 像素窗口长网址", "网址视觉断行，复制无换行", "A5 合成网址");
  await copy("CopyUrl", longUrl);
  const bad = "https://example.com:443/?a=%0A%0d&b=%ZZ&sig=demo&bare&&empty=";
  await replace(addr, bad);
  await expect(bad);
  ctx.assert(
    await page.$(".s10-bad") && await page.$(".s10-warn:not([hidden])"),
    "非法编码和签名警告",
  );
  await edit(1, 1, "first");
  await expect(bad.replace("?a=", "?first="));
  await act("Undo");
  await expect(bad);
  await replace(addr, "https://invalid.test:88888/");
  await page.waitForSelector("#tool-status[data-state=error]");
  ctx.equal(await page.$(".s10-url"), null, "错误移除旧输出");
  await act("Undo");
  await expect(bad);
  await viewport(1440, 900);
  await act("Clear");
  const file = await ctx.download(() => click(".studio-guard .btn-soft"));
  ctx.equal(file.name, "url.txt", "下载名称");
  ctx.assert(file.mime.startsWith("text/plain"), "纯文本下载");
  ctx.equal(new TextDecoder().decode(file.bytes), bad, "下载未丢失非法字段");
  await expect(bad);
  await click(".studio-guard-retained .btn-danger");
  ctx.equal(await page.$eval(addr, (e) => e.value), "", "明确确认后清空");
  await act("Undo");
  await expect(bad);

  const source = await ctx.newPage();
  await source.goto(
    await ctx.fixture(
      '<!doctype html><title>URL10-source</title><link rel="icon" href="data:,"><p>仅带入地址</p>',
    ),
  );
  await page.bringToFront();
  await act("Take");
  await page.keyboard.press("Escape");
  await expect(bad);
  async function take(mode, cancel = false) {
    await act("Take");
    await click("dialog [data-choice=" + mode + "]");
    await page.waitForSelector("dialog:not(.studio-dialog) button", { visible: true });
    const items = await page.$$("dialog:not(.studio-dialog) button");
    const matches = await Promise.all(
      items.map((b) => b.evaluate((e) => e.textContent.includes("URL10-source"))),
    );
    ctx.equal(matches.filter(Boolean).length, 1, "唯一来源网页");
    await items[matches.indexOf(true)].click();
    await source.waitForFunction(() =>
      document.hasFocus() && document.activeElement?.style.zIndex === "2147483647"
    );
    if (cancel) await source.keyboard.press("Escape");
    else {
      await source.keyboard.press("Tab");
      await source.keyboard.press("Enter");
    }
    await page.waitForFunction(() =>
      document.hasFocus() && !document.querySelector("dialog[open]") &&
      !document.querySelector("[data-action=Take][data-busy]")
    );
  }
  await take("replace", true);
  await expect(bad);
  await take("new");
  await expect(source.url());
  await page.select(".s10-switch", "0");
  await expect(bad);
  await take("replace");
  await expect(source.url());
  await act("Undo");
  await expect(bad);
  ctx.equal(external, [], "工具页未请求目标地址");
}
