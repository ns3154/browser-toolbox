// SPDX-License-Identifier: GPL-3.0-or-later
export async function openOutline(ctx, source, title = "订单接口接入指南") {
  const { page } = ctx;
  await page.bringToFront();
  await page.waitForSelector("[data-s17=open]:enabled");
  await page.click("[data-s17=open]");
  await page.waitForSelector("dialog[open] button");
  const choices = await page.$$("dialog[open] button");
  const matches = await Promise.all(
    choices.map((b) => b.evaluate((el, title) => el.textContent.includes(title), title)),
  );
  ctx.equal(matches.filter(Boolean).length, 1, "选取唯一来源标题");
  await choices[matches.indexOf(true)].click();
  await source.waitForFunction(() =>
    document.hasFocus() && document.activeElement?.style.zIndex === "2147483647" &&
    !document.querySelector("[data-studio-outline]")
  );
  await source.keyboard.press("Tab");
  await source.keyboard.press("Enter");
  await source.waitForFunction(() =>
    document.hasFocus() && document.activeElement?.matches("[data-studio-outline]")
  );
}
export async function readPagination(ctx, source) {
  await source.keyboard.sendCharacter("分页");
  await source.keyboard.press("Enter");
  await source.keyboard.down("Control");
  try {
    await source.keyboard.press("Enter");
  } finally {
    await source.keyboard.up("Control");
  }
  const destination = 'dialog[open] [data-destination="new"]';
  await ctx.page.waitForSelector(destination, { visible: true });
  await ctx.page.click(destination);
  await ctx.page.waitForSelector(".s16-paper", { visible: true });
  const text = await ctx.page.$eval(".s16-paper", (el) => el.innerText);
  ctx.assert(text.includes("分页查询") && !text.includes("错误码"), "仅接收分页查询章节");
}
