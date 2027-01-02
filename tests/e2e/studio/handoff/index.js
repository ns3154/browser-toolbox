// SPDX-License-Identifier: GPL-3.0-or-later
// 04 与 03 各自打开独立扩展页，由实际端口列举及交接，不代替后台分配实例号。
const sample = "ORD-3011 ORD-3022 ORD-3011";
const pattern = "ORD-(\\d{4})";
const column = "3011\n3022\n3011";
const original = "8001\n8002";
const revised = "8101\n8102";
const field = '[data-s03="A"]';
const remote = 'dialog[open] [data-destination="remote"]';
const append = 'dialog[open] [data-choice="append"]';
const send = ".s04-send:enabled";
const wait = (page, selector) => page.waitForSelector(selector, { visible: true });
const read = (page, selector) => page.$eval(selector, (el) => el.value);

async function fill(page, selector, value) {
  await wait(page, selector);
  await page.focus(selector);
  await page.$eval(selector, (el) => el.select());
  await page.keyboard.sendCharacter(value);
  await page.keyboard.press("Tab");
}

async function sourceReady(ctx, stage) {
  const { page } = ctx;
  await page.bringToFront();
  await wait(page, send);
  ctx.equal(
    await page.$$("dialog[open], [data-cancel-transfer]").then((items) => items.length),
    0,
    stage + "，来源已解除等待",
  );
  ctx.equal(await read(page, ".s04-pattern"), pattern, stage + "，表达式不变");
  ctx.equal(await read(page, ".s04-sample"), sample, stage + "，样本文本不变");
  ctx.equal(
    await page.$eval(".s04-extracted", (el) => el.textContent),
    column,
    stage + "，保留原顺序和重复行",
  );
}

async function list(ctx) {
  const { page } = ctx;
  await page.bringToFront();
  await wait(page, send);
  await page.click(send);
  await wait(page, remote);
  const entries = await page.$$eval(
    remote,
    (buttons) =>
      buttons.map((b) =>
        ["studioSharedOtherTab", "studio03ListA", "studioSharedDirty"].every((key) =>
          b.textContent.includes(globalThis.BrowserToolboxI18n.message(key))
        )
      ),
  );
  ctx.equal(entries, [true], "只列出一个远端名单 A，并提示未保存");
}

async function inspect(ctx, target, draft) {
  await list(ctx);
  await ctx.page.click(remote);
  await target.bringToFront();
  await wait(target, append);
  ctx.equal(
    await target.$$eval("dialog[open] .studio-card", (cards) => cards.map((c) => c.dataset.choice)),
    ["append", "new", "replace"],
    "已有稿可追加、另开或替换",
  );
  ctx.equal(await read(target, field), draft, "确认前未改动目标");
  ctx.assert(await ctx.page.$(".s04-send:disabled") !== null, "待确认时禁止再次发起");
}

async function rejected(ctx, key, stage) {
  await sourceReady(ctx, stage);
  // 页面回调在目标文档中执行，必须显式传入本次拒绝原因的完整文案键。
  const status = await ctx.page.$eval(
    '#tool-status[data-state="error"]',
    (el, messageKey) => [el.textContent, globalThis.BrowserToolboxI18n.message(messageKey)],
    "studioHandoff" + key,
  );
  ctx.assert(status[0] && status[0] === status[1], stage + "，来源显示对应拒绝原因 " + key);
}

async function draftState(ctx, target, expected, stage) {
  await target.bringToFront();
  await target.waitForSelector("dialog[open]", { hidden: true });
  ctx.equal(await read(target, field), expected, stage + "，逐字核对名单 A");
  ctx.equal(await read(target, '[data-s03="B"]'), "", stage + "，名单 B 未被写入");
}

export async function run(ctx) {
  const { page } = ctx;
  await ctx.open("04");
  const target = await ctx.newPage();
  await target.goto(ctx.url("pages/tools/index.html?tool=text.batch&source=action"));
  await wait(target, 'body[data-tool-ready="true"][data-tool-id="text.batch"]');
  ctx.assert(page.target() !== target.target(), "来源与目标位于两个真实标签");
  await fill(target, field, original);
  await page.bringToFront();
  await fill(page, ".s04-sample", sample);
  await fill(page, ".s04-pattern", pattern);
  await page.waitForFunction(
    (expected) => document.querySelector(".s04-extracted")?.textContent === expected,
    {},
    column,
  );

  await inspect(ctx, target, original);
  await target.keyboard.press("Escape");
  await sourceReady(ctx, "接收方取消");
  await draftState(ctx, target, original, "取消后恢复");

  // 先列举再改稿，使用仍显示在来源页的旧候选，不能二次列举掩盖旧版本。
  await list(ctx);
  await target.bringToFront();
  await fill(target, field, revised);
  ctx.equal(await read(target, field), revised, "目标已在列举后修改");
  await page.bringToFront();
  await page.click(remote);
  await rejected(ctx, "TargetChanged", "旧候选失效");
  await draftState(ctx, target, revised, "拒绝旧版本");

  await inspect(ctx, target, revised);
  await page.bringToFront();
  await wait(page, "[data-cancel-transfer]");
  await page.click("[data-cancel-transfer]");
  await sourceReady(ctx, "发送方撤回");
  await draftState(ctx, target, revised, "撤回后关闭待确认弹窗");

  await inspect(ctx, target, revised);
  await target.click(append);
  await wait(target, append + '[aria-pressed="true"]');
  const confirm = "dialog[open] .studio-dialog-buttons .btn-primary";
  await wait(target, confirm);
  // 在同一坐标连续发出两次真实按下和释放。只允许一次写入，一步撤销回到改过的稿件。
  const button = await target.$(confirm);
  const { x, y } = await button.clickablePoint();
  await target.mouse.click(x, y);
  await target.mouse.click(x, y, { clickCount: 2 });
  await sourceReady(ctx, "连续确认后");
  await draftState(ctx, target, revised + "\n" + column, "只追加一次");
  await target.click('[data-s03="undo"]:enabled');
  await draftState(ctx, target, revised, "一次撤销恢复原稿");
  ctx.equal(await target.$eval(field, (el) => el.readOnly), false, "撤销后恢复可编辑文本");

  await inspect(ctx, target, revised);
  await target.close({ runBeforeUnload: false });
  await rejected(ctx, "Disconnected", "确认前关闭接收标签");
  await page.click(send);
  await wait(page, 'dialog[open] [data-destination="new"]');
  ctx.equal(
    await page.$$eval("[data-destination]", (buttons) => buttons.map((b) => b.dataset.destination)),
    ["new"],
    "重新列举不再提供断开的目标，未自动重投",
  );
  await page.keyboard.press("Escape");
  await sourceReady(ctx, "断开后取消重新选择");
}
