// SPDX-License-Identifier: GPL-3.0-or-later
export function flow(ctx, entry, fixture) {
  const { page } = ctx;
  const wait = (selector) => page.waitForSelector(selector, { visible: true });
  const click = async (selector) => {
    await wait(selector);
    await page.click(selector);
  };
  const value = (selector) => page.$eval(selector, (e) => e.value);
  const text = (selector) => page.$eval(selector, (e) => e.textContent);
  async function fill(selector, input) {
    await wait(selector);
    await page.focus(selector);
    await page.$eval(selector, (e) => e.select());
    await page.keyboard.sendCharacter(input);
    ctx.equal(await value(selector), input, "输入逐字读回 " + selector);
  }
  async function send(selector, mode = "new") {
    await click(selector);
    await click('dialog[open] [data-destination="' + mode + '"]');
  }
  async function back(target) {
    await click(".studio-navigation .btn-ghost");
    await page.waitForSelector("dialog[open]," + target, { visible: true });
    if (await page.$("dialog[open]")) {
      await click("dialog[open] .studio-dialog-buttons .btn-primary");
    }
    await wait(target);
  }
  const shot = (state, expected, action = expected, p = page) =>
    ctx.shot(ctx.group, state, { fixture, entry, action, expected, page: p, zoom: "100%" });
  return { page, wait, click, value, text, fill, send, back, shot };
}

// 独立入口使用新页，保留已有未保存的工作台，不处理或绕过离开提示。
export async function independent(ctx, id) {
  const page = await ctx.newPage();
  await page.goto(ctx.url("pages/tools/index.html?tool=" + id + "&source=action"));
  await page.waitForSelector('body[data-tool-ready="true"][data-tool-id="' + id + '"]');
  return { ...ctx, page };
}

// 已有实例只读核对后取消，确认操作必须回到原来的来源页。
export async function cancelExisting(ctx, trigger, field, old, returned, choice = "replace") {
  const { page, send, wait, shot, value } = flow(ctx, "返回来源后重新发送", "前一次成功提交的目标");
  await send(trigger, "local");
  await wait('dialog[open] [data-choice="' + choice + '"]');
  ctx.equal(await value(field), old, "已有目标未被新来源覆盖");
  await shot("existing", "等待确认，旧稿保留", "改选后送到已有目标");
  await page.keyboard.press("Escape");
  await wait(returned);
  ctx.assert(!await page.$("dialog[open]"), "取消后返回来源");
  await shot("cancel-existing", "来源可继续操作", "取消写入已有目标");
}
