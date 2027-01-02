// SPDX-License-Identifier: GPL-3.0-or-later
import { selectMask, selectSQL } from "../12/index.js";
import { lines } from "../12/fixture.js";

export async function run(ctx) {
  const { page } = ctx;
  const wait = (selector) => page.waitForSelector(selector, { visible: true });
  const click = async (selector) => {
    await wait(selector);
    await page.click(selector);
  };
  const ready = () => wait(".s14-review:enabled");
  const action = async (key) => {
    await page.keyboard.down("Control");
    try {
      await page.keyboard.press(key);
    } finally {
      await page.keyboard.up("Control");
    }
  };
  const read = (panel) =>
    page.$$eval(
      ".s14-" + panel + " .s14-line",
      (els) => els.map((e) => [+e.dataset.line, e.textContent]),
    );
  const concealed = async () => {
    await wait('.s14-source[data-revealed="false"]');
    ctx.assert(
      await page.$eval("main", (root) =>
        !root.outerHTML.includes("lin@example.com") &&
        !root.textContent.includes("lin@example.com") &&
        [...root.querySelectorAll("textarea,input,select")].every((el) =>
          !el.value.includes("lin@example.com")
        )),
      "默认态和失焦均未留下原邮箱、属性或控件值",
    );
  };
  const shot = (id, state, expected) =>
    ctx.shot(id, state, {
      fixture: state === "json" ? "独立九行 JSON" : "原行 12、18–22",
      entry: "log.view → data.mask",
      action: state,
      expected,
    });
  const original = [12, 18, 19, 20, 21, 22].map((n) => [n, lines[n - 1]]);
  const masked = original.map(([n, v]) => [n, v.replace("lin@", "l***@")]);
  const joined = (list) => list.map((pair) => pair[1]).join("\n");
  const kept = [original[0], ...masked.slice(1)];
  const back = async () => {
    await click(".studio-navigation .btn-ghost");
    await click("dialog .studio-dialog-buttons .btn-primary");
    await wait(".s12-mask:enabled");
  };
  const send = async (destination, expected) => {
    await click(".s12-mask:enabled");
    await wait(".s12-original");
    ctx.equal(
      await page.$eval(".s12-original", (e) => e.textContent),
      expected,
      "发送预览逐字一致",
    );
    await click(".s12-send");
    await click('dialog [data-destination="' + destination + '"]');
  };
  const file = async (selector, expected) => {
    const result = await ctx.download(() => page.click(selector));
    ctx.assert(
      /^masked(?: \(\d+\))?\.log$/.test(result.name) && result.mime.startsWith("text/plain"),
      "下载为日志",
    );
    ctx.equal(new TextDecoder().decode(result.bytes), expected, "真实文件只包含复核结果");
  };
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("12");
  await selectSQL(ctx);
  await selectMask(ctx);
  await send("new", joined(original));
  await ready();
  await concealed();
  ctx.equal(await read("result"), masked, "六行只改变邮箱");
  await click(".s14-review");
  await click(".s14-reveal");
  ctx.equal(await read("source"), original, "临时显示六行和原始行号");
  await shot("14", "reviewed", "六行对照、复核和下载入口");
  await page.focus(".s14-review");
  await concealed();
  ctx.equal(
    await ctx.clipboard(() => page.click(".s14-copy")),
    joined(masked),
    "真实剪贴板逐字一致",
  );
  await file(".s14-download", joined(masked));
  await click('.s14-keep[data-line="12"]');
  await ready();
  await concealed();
  await shot("14a", "exception", "隐藏明文，只保留原行 12 的邮箱");
  ctx.assert(
    await page.$eval(".s14-review", (e) => !e.checked) && await page.$(".s14-copy:disabled") &&
      await page.$(".s14-download:disabled"),
    "例外使两个按钮和勾选失效",
  );
  const client = await page.browser().target().createCDPSession(), downloads = [];
  client.on("Browser.downloadWillBegin", (e) => downloads.push(e.guid));
  try {
    await client.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    ctx.equal(
      await ctx.clipboard(async () => {
        const before = await page.evaluate(() => navigator.clipboard.readText());
        await click(".s14-reveal");
        ctx.equal(await read("result"), kept, "仅第 12 行橙色原值，第 18 行仍遮盖");
        await page.evaluate(() =>
          globalThis.getSelection().selectAllChildren(
            document.querySelector(".s14-result .s14-line"),
          )
        );
        // 只观察产品实际点击的下载链接，不拦截事件，也不改写下载实现。
        const attempts = await page.evaluateHandle(() => {
          const links = [];
          const observe = (e) => {
            if (e.target.closest?.("a[download]")) links.push(true);
          };
          document.addEventListener("click", observe, true);
          return () => {
            document.removeEventListener("click", observe, true);
            return links.length;
          };
        });
        await action("c");
        await action("s");
        ctx.equal(await attempts.evaluate((finish) => finish()), 0, "禁用状态没有触发任何下载链接");
        await attempts.dispose();
        ctx.equal(
          await page.evaluate(() => navigator.clipboard.readText()),
          before,
          "未复核时选段快键不能输出",
        );
        ctx.equal(downloads, [], "未复核时快捷键未触发文件下载");
        await shot("14b", "blocked", "快捷键被拦截，等待重新复核");
        await click(".s14-review");
        await concealed();
        await action("c");
      }),
      joined(kept),
      "重新复核后仅一处明文例外",
    );
  } finally {
    await client.send("Browser.setDownloadBehavior", { behavior: "deny" });
    await client.detach();
  }
  await click(".s14-reveal");
  await shot("14b", "copied", "复核有效、复制成功与一处例外");
  await page.focus(".s14-review");
  await file(".s14-download", joined(kept));
  await click(".s14-reset");
  await ready();
  await click(".s14-review");
  await back();
  ctx.equal(await page.$$eval(".s12-picked", (els) => els.map((e) => +e.dataset.line)), [
    12,
    18,
    19,
    20,
    21,
    22,
  ], "回来源保留选区");
  await click(".s12-reset");
  // 日志列表异步换行，等旧选中行全部卸载后再操作新行。
  await page.waitForFunction(() => !document.querySelector(".s12-picked"));
  await click('.s12-row[data-line="12"] .s12-number');
  const existing = async () => {
    await send("local", lines[11]);
    await wait('dialog [data-choice="replace"]');
  };
  await existing();
  await click("dialog .studio-dialog-buttons button:first-child");
  await wait(".s12-mask:enabled");
  ctx.equal(
    await page.$$eval(".s12-picked", (els) => els.map((e) => +e.dataset.line)),
    [12],
    "取消不改来源",
  );
  await existing();
  await click('dialog [data-choice="new"]');
  await click("dialog .studio-dialog-buttons .btn-primary");
  await ready();
  ctx.equal(await read("result"), masked.slice(0, 1), "另开接收单行");
  await back();
  await existing();
  await file("dialog .studio-dialog-buttons .btn-soft", joined(masked));
  await wait("dialog[open] .studio-dialog-buttons .btn-soft:enabled");
  await click('dialog [data-choice="replace"]');
  await click("dialog .studio-dialog-buttons .btn-danger-outline");
  await page.waitForFunction(() =>
    !document.querySelector("dialog[open]") &&
    document.querySelectorAll(".s14-result .s14-line").length === 1
  );
  await ready();
  ctx.equal(await read("result"), masked.slice(0, 1), "确认后仅接收一行");
  await click(".s14-undo");
  await ready();
  ctx.equal(await read("result"), masked, "一次撤销恢复六行及原行号");
  ctx.assert(!!await page.$(".s14-download:disabled"), "撤销不复活旧复核");
  await click(".s14-clear");
  await click("dialog .btn-danger");
  await wait(".s14-input");
  await page.focus(".s14-input");
  await page.keyboard.type("lin@example.com");
  ctx.assert(
    await page.$eval(".s14-input", (el) => el === document.activeElement && /^•+$/.test(el.value)),
    "首次连续手动键入不失焦，控件无明文",
  );
  await ready();
  await page.focus(".s14-review");
  await concealed();
  ctx.equal(joined(await read("result")), "l***@example.com", "逐键输入没有丢字符");
  await click(".s14-clear");
  await click("dialog .btn-danger");
  await wait(".s14-input");
  await page.select(".s14-format", "Json");
  await click('.s14-rules [data-value="Alias"]');
  await click(".s14-custom");
  await page.focus(".s14-Fields");
  await page.keyboard.sendCharacter("customer_note");
  const json = {
    trace_id: "t-2088",
    email: "lin@example.com",
    backup_email: "lin@example.com",
    phone: "13800000000",
    cookie: "SESSIONID=demo_8f91c2a0",
    authorization: "Bearer sk_demo_9912",
    customer_note: "联系老王核对地址",
  };
  await page.focus(".s14-input");
  await page.keyboard.sendCharacter(JSON.stringify(json, null, 2));
  await ready();
  await concealed();
  const expected = JSON.stringify(
    {
      ...json,
      email: "EMAIL_1",
      backup_email: "EMAIL_1",
      phone: "138****0000",
      cookie: "[REDACTED_COOKIE]",
      authorization: "[REDACTED_TOKEN]",
      customer_note: "[MASKED_FIELD]",
    },
    null,
    2,
  );
  ctx.equal(joined(await read("result")), expected, "九行 JSON 保留结构、替换凭证和字段");
  await click(".s14-reveal");
  await shot("14a", "json", "独立结构化样例、同值代号和凭证");
  await click(".s14-review");
  ctx.equal(await ctx.clipboard(() => page.click(".s14-copy")), expected, "JSON 复制逐字一致");
  await page.focus(".s14-Pattern");
  await page.keyboard.sendCharacter("(");
  await wait(".s14-message.s14-error");
  ctx.assert(
    !!await page.$(".s14-copy:disabled") && !await page.$(".s14-result .s14-line"),
    "真实正则语法失败无可输出旧结果",
  );
}
