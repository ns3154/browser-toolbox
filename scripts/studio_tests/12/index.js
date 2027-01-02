// SPDX-License-Identifier: GPL-3.0-or-later
import { lines } from "./fixture.js";

const ready = '.s12-main[data-phase="ready"]';
const row = (n) => '.s12-row[data-line="' + n + '"]';
const cancel = "dialog .studio-dialog-buttons button:first-child";
const confirm = "dialog .studio-dialog-buttons .btn-primary";
const chosen = (page) =>
  page.$$eval(".s12-picked", (els) => els.map((el) => Number(el.dataset.line)));
const wait = (page, selector) => page.waitForSelector(selector, { visible: true });
async function click(page, selector) {
  await wait(page, selector);
  await page.click(selector);
}
async function fill(page, field, text) {
  const selector = ".s12-" + field;
  await page.focus(selector);
  await page.$eval(selector, (el) => el.select());
  await page.keyboard.sendCharacter(text);
}
async function pick(page, numbers) {
  for (const n of numbers) {
    await click(page, row(n) + " .s12-number");
    await wait(page, row(n) + ".s12-picked");
  }
}
async function load(ctx, text, name) {
  const { page } = ctx;
  const file = await ctx.file(name, text);
  await (await page.waitForSelector(".s12-file")).uploadFile(file);
  await wait(page, ready + " .s12-row");
}
export async function selectSQL(ctx) {
  const { page } = ctx;
  await load(ctx, lines.join("\r\n"), "orders.log");
  for (
    const [k, v] of Object.entries({
      request: "t-1042",
      thread: "exec-3",
      from: "10:14:20",
      to: "10:14:25",
    })
  ) await fill(page, k, v);
  await wait(page, ready + " " + row(23));
  ctx.equal(await page.$$eval(".s12-row", (els) => els.map((el) => Number(el.dataset.line))), [
    12,
    14,
    15,
    18,
    19,
    20,
    21,
    22,
    23,
  ], "五条日志、九个原行，排除交错请求");
  await pick(page, [14, 15]);
}
export async function selectMask(ctx) {
  const { page } = ctx;
  await click(page, ".s12-reset:enabled");
  await page.waitForFunction(() => !document.querySelector(".s12-picked"));
  await pick(page, [12, 18]);
  await click(page, row(18) + " .s12-stack-select");
  await wait(page, row(22) + ".s12-picked");
  ctx.equal(await chosen(page), [12, 18, 19, 20, 21, 22], "重新选六行，排除 SQL");
}
async function back(page) {
  await click(page, ".studio-navigation .btn-ghost");
  await page.waitForSelector("dialog[open]," + ready);
  if (await page.$("dialog[open]")) await click(page, confirm);
  await wait(page, ready + " .s12-picked");
  await wait(page, ".s12-reset:enabled");
}
async function preview(ctx, button, expected) {
  const { page } = ctx;
  await click(page, ".s12-" + button + ":enabled");
  await wait(page, ".s12-original");
  ctx.equal(
    await page.$eval(".s12-original", (el) => el.textContent),
    expected,
    "预览与勾选的原文逐字一致",
  );
}
async function target(page, id, text) {
  await page.waitForFunction(
    (tool, raw) => {
      const root = document.querySelector("main");
      if (root?.dataset.toolId !== tool || document.querySelector("dialog[open]")) return false;
      return [...root.querySelectorAll("textarea,pre")].some((el) =>
        (el.value ?? el.textContent) === raw
      );
    },
    {},
    id,
    text,
  );
}
async function maskTarget(ctx, six) {
  const { page } = ctx;
  const root = 'main[data-tool-id="data.mask"]';
  await wait(page, root + " .s14-result .s14-line");
  const hidden = async () => {
    await wait(page, root + ' .s14-source[data-revealed="false"]');
    ctx.assert(
      await page.$eval(root, (main) =>
        !main.outerHTML.includes("lin@example.com") &&
        !main.textContent.includes("lin@example.com") &&
        [...main.querySelectorAll("input,textarea,select")].every((el) =>
          !el.value.includes("lin@example.com")
        )),
      "默认和收回后原邮箱均不存在于正文、隐藏节点、属性与控件值",
    );
  };
  const read = (pane) =>
    page.$$eval(
      root + " .s14-" + pane + " .s14-line",
      (els) => els.map((el) => [Number(el.dataset.line), el.textContent]),
    );
  const expected = [12, 18, 19, 20, 21, 22].map((n) => [n, lines[n - 1]]);
  await hidden();
  ctx.equal(
    await read("result"),
    expected.map(([n, line]) => [n, line.replace("lin@example.com", "l***@example.com")]),
    "脱敏只改变两处邮箱，六个原行号和堆栈均保留",
  );
  await click(page, root + " .s14-reveal");
  await wait(page, root + ' .s14-source[data-revealed="true"]');
  const actual = await read("source");
  ctx.equal(actual, expected, "临时查看六行逐字对应原日志");
  ctx.equal(actual.map((entry) => entry[1]).join("\n"), six, "原文与发送预览完全相同");
  await page.focus(root + " .s14-review");
  await hidden();
}
async function deliver(page, destination = "new") {
  await click(page, ".s12-send");
  await click(page, 'dialog [data-destination="' + destination + '"]');
}
export async function run(ctx) {
  const { page } = ctx;
  const shot = (id, state, expected) =>
    ctx.shot(id, state, {
      fixture: "合成交错订单日志",
      entry: "log.view",
      action: state,
      expected,
    });
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("12");
  await selectSQL(ctx);
  ctx.assert(
    await page.$eval(
      ".s12-head",
      (el) => el.textContent.includes("t-1048") && el.textContent.includes("13 / 16 / 17 / 24"),
    ),
    "列明排除的请求和四个原行",
  );
  ctx.equal(
    await page.$$eval(
      ".s12-filter.s12-applied button",
      (els) => els.filter((e) => !e.hidden && e.getAttribute("aria-label")).length,
    ),
    3,
    "三个条件各有清除按钮",
  );
  await wait(page, ".s12-scope.s12-pair");
  await shot("12", "filtered", "筛选后五条九行，已选原行 14–15");
  await click(page, ".s12-regex");
  await fill(page, "search", "lin@.*|Preparing");
  await wait(page, ready + " " + row(12) + " .s12-active");
  await click(page, ".s12-context");
  await wait(page, row(16) + ".s12-dim");
  ctx.equal(await page.$eval(".s12-match", (el) => el.textContent), "1 / 3", "只搜索候选行");
  ctx.equal(await page.$$eval(".s12-row:has(mark)", (els) => els.map((el) => +el.dataset.line)), [
    12,
    14,
    18,
  ], "真实 Worker 高亮三行");
  ctx.equal(await chosen(page), [14, 15], "上下文独立于选择");
  await shot("12a", "context", "灰色原行与第 1/3 匹配，保留两行选择");
  await click(page, ".s12-next");
  await wait(page, row(14) + " .s12-active");
  await click(page, ".s12-prev");
  await wait(page, row(12) + " .s12-active");
  const pair = lines.slice(13, 15).join("\n");
  ctx.equal(
    await ctx.clipboard(() => page.click(".s12-copy")),
    pair,
    "实际复制不带高亮、行号和交错请求",
  );
  const file = await ctx.download(() => page.click(".s12-export"));
  ctx.equal(file.name, "selection.log", "导出文件名");
  ctx.assert(file.mime.startsWith("text/plain"), "日志下载类型");
  ctx.equal(
    new TextDecoder().decode(file.bytes),
    pair.replace("\n", "\r\n"),
    "下载保留原文件 CRLF",
  );
  await preview(ctx, "sql", pair);
  ctx.assert(
    await page.$eval(".s12-original", (pre) => {
      const msg = pre.querySelector('[data-number="14"] .s12-message');
      const r = document.createRange(), node = msg.lastChild;
      r.setStart(node, node.length - 4);
      r.setEnd(node, node.length);
      const rect = r.getBoundingClientRect(), box = pre.getBoundingClientRect();
      return r.toString() === ">= ?" && rect.width > 0 && rect.right <= box.right &&
        rect.bottom <= box.bottom &&
        pre.scrollWidth <= pre.clientWidth &&
        pre.querySelector('[data-number="15"]').getBoundingClientRect().top >= rect.bottom - 1;
    }),
    "模板尾部及下一行无需滚动可读",
  );
  await shot("12a", "sql-preview", "仅 14–15 两行及前缀");
  await click(page, cancel);
  ctx.assert(
    await page.evaluate(() => document.activeElement.matches(".s12-sql")),
    "取消预览返回发送按钮",
  );
  await preview(ctx, "sql", pair);
  await deliver(page);
  await target(page, "sql.restore", pair);
  await back(page);
  ctx.equal(await chosen(page), [14, 15], "返回保留原选择");
  await shot("12a", "sql-return", "搜索与上下文未丢失");
  await selectMask(ctx);
  const six = [lines[11], ...lines.slice(17, 22)].join("\n");
  await preview(ctx, "mask", six);
  ctx.equal(await page.$$eval(".s12-original mark", (els) => els.map((el) => el.textContent)), [
    "lin@example.com",
    "lin@example.com",
  ], "仅标记两处真实邮箱");
  await shot("12a", "mask-preview", "仅六行，两处邮箱，无 SQL");
  await deliver(page);
  await maskTarget(ctx, six);
  await back(page);
  ctx.equal(await chosen(page), [12, 18, 19, 20, 21, 22], "第二次返回保留六行");
  await shot("12a", "mask-return", "重选范围独立恢复");
  // 已有目标：先取消，再另开，最后下载、明确替换与一次撤销。
  await click(page, ".s12-reset");
  await page.waitForFunction(() => !document.querySelector(".s12-picked"));
  await pick(page, [14]);
  const existing = async () => {
    await preview(ctx, "sql", lines[13]);
    await deliver(page, "local");
    await wait(page, 'dialog .studio-card[data-choice="replace"]');
  };
  await existing();
  await click(page, cancel);
  await wait(page, ready + " .s12-sql:enabled");
  ctx.equal(await chosen(page), [14], "取消不改变来源");
  await existing();
  await click(page, 'dialog .studio-card[data-choice="new"]');
  await click(page, confirm);
  await target(page, "sql.restore", lines[13]);
  await back(page);
  await existing();
  const kept = await ctx.download(() => page.click("dialog .studio-dialog-buttons .btn-soft"));
  ctx.equal(
    new TextDecoder().decode(kept.bytes).replace(/\r\n/g, "\n"),
    pair,
    "另开及取消均保留原来目标",
  );
  ctx.assert(!!await page.$("dialog[open]"), "下载后仍需确认");
  await click(page, 'dialog .studio-card[data-choice="replace"]');
  await click(page, "dialog .studio-dialog-buttons .btn-danger-outline");
  await target(page, "sql.restore", lines[13]);
  await click(page, ".s13-undo");
  await target(page, "sql.restore", pair);
  await back(page);
  await fill(page, "search", "(");
  await wait(page, '.s12-main[data-phase="error"]');
  ctx.assert(await page.$eval(".s12-copy", (el) => el.disabled), "正则失败禁用旧结果");
  await shot("12a", "regex-error", "无效表达式不可输出");
  await fill(page, "search", "Preparing");
  await wait(page, ready + " .s12-active");
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  await click(page, ".s12-wrap");
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄窗无根级横滚",
  );
  ctx.equal(await page.evaluate(() => [innerWidth, innerHeight]), [720, 830], "实际内容视口");
  await geometry(ctx);
  await checkThemeAndScale(ctx);
  await geometry(ctx);
  await shot("12a", "narrow", "720 像素下换行，选区工具仍可达");
  await click(page, ".s12-clear");
  await click(page, "dialog .btn-danger");
  await wait(page, '.s12-main[data-phase="empty"]');
  await click(page, ".s12-undo");
  await wait(page, ready + " .s12-picked");
  ctx.equal(await chosen(page), [14], "清空后撤销恢复原勾选");
  await click(page, ".s12-clear");
  await click(page, "dialog .btn-danger");
  await wait(page, '.s12-main[data-phase="empty"]');
  await click(page, ".s12-paste");
  await wait(page, ".s12-input");
  await page.focus(".s12-input");
  await page.keyboard.sendCharacter(
    "worker export started for batch #401\nupstream timeout while reading t-1042\nretry queued in 5s",
  );
  await click(page, confirm);
  await wait(page, ready + " " + row(3));
  await fill(page, "search", "timeout");
  await wait(page, row(2) + " .s12-active");
  await page.focus(row(2) + " .s12-number");
  await page.keyboard.press("Space");
  await wait(page, row(2) + ".s12-picked");
  ctx.equal(await chosen(page), [2], "纯文本键盘勾选");
  await shot("12a", "plain", "非标准日志保留原始检索");
  await click(page, ".s12-clear");
  await click(page, "dialog .btn-danger");
  await wait(page, '.s12-main[data-phase="empty"]');
  await page.setViewport({ width: 1240, height: 846, deviceScaleFactor: 2 });
  const long = "select " + Array.from({ length: 100 }, (_, i) => "column_" + i).join(", ") +
    " order by updated_at desc";
  await load(ctx, [...lines.slice(0, 13), long].join("\n"), "wide.log");
  await pick(page, [14]);
  await edge(ctx, false);
  await page.$eval(".s12-list", (el) => el.scrollLeft = el.scrollWidth);
  await page.waitForFunction(() => document.querySelector(".s12-list").scrollLeft > 0);
  ctx.assert(
    await page.$eval('[data-line="14"] .s12-number', (el) => {
      const a = el.getBoundingClientRect(), b = el.closest(".s12-list").getBoundingClientRect();
      return a.left >= b.left - 1 && a.right < b.left + 55;
    }),
    "滚到长行末尾后原行号固定",
  );
  await edge(ctx, true);
  await shot("12a", "long-line", "长原行横滚到尾部，固定行号与导出入口");
  ctx.equal(await ctx.clipboard(() => page.click(".s12-copy")), long, "长行复制不插入折行");
  const pos = () => page.$eval(".s12-list", (el) => [el.scrollTop, el.scrollLeft]);
  const saved = await pos();
  await preview(ctx, "sql", long);
  await deliver(page);
  await target(page, "sql.restore", long);
  await back(page);
  ctx.equal(await pos(), saved, "原位返回保留纵横滚动");
  await edge(ctx, true);
  const original = JSON.stringify({
    id: "001",
    text: "甲🙂".repeat(3000),
    escaped: "\n",
    html: "<img>",
  });
  await click(page, ".s12-clear");
  await click(page, "dialog .btn-danger");
  await wait(page, '.s12-main[data-phase="empty"]');
  await load(ctx, original + "\r\nignored\n" + long, "controlled.jsonl");
  await pick(page, [1, 3]);
  await preview(ctx, "mask", original + "\n" + long);
  ctx.assert(
    await page.$eval(
      ".s12-original",
      (el) =>
        !el.querySelector("img") && el.scrollWidth <= el.clientWidth + 1 &&
        el.querySelector('[data-number="3"]').textContent.endsWith("desc"),
    ),
    "受控 JSON 预览仅文本，折行不挤乱原行",
  );
  await click(page, cancel);
  await click(page, ".s12-next-part");
  await wait(page, ".s12-back-part:enabled");
  ctx.assert(
    await page.$eval(
      '[data-line="1"] .s12-content',
      (el) => el.textContent.endsWith('"<img>"}') && !el.querySelector("img"),
    ),
    "分段后 JSON 末尾原样可读，不解析为节点",
  );
  await click(page, ".s12-back-part:enabled");
  await wait(page, ".s12-next-part:enabled");
  await fill(page, "search", "ignored");
  await wait(page, ready + " " + row(2) + " .s12-active");
  await click(page, ".s12-wrap");
  await page.waitForFunction(() => {
    const mark = document.querySelector(".s12-wrapped .s12-active");
    if (!mark) return false;
    const list = mark.closest(".s12-list"),
      rect = mark.getBoundingClientRect(),
      b = list.getBoundingClientRect();
    return list.scrollTop > 0 && rect.top >= b.top && rect.bottom <= b.top + list.clientHeight;
  });
  ctx.equal(await chosen(page), [1, 3], "超长首行折行后命中滚入视口，勾选不变");
  const bytes = (await ctx.download(() => page.click(".s12-export"))).bytes;
  const expected = new TextEncoder().encode(original + "\r\n" + long);
  ctx.assert(
    bytes.length === expected.length && expected.every((b, i) => b === bytes[i]),
    "受控 JSON 与非连续长行逐字节导出",
  );
}

// 用实际布局盒检查可读性，挂在虚拟列表中的离屏节点不能当作可见行。
async function geometry(ctx, scale = 1) {
  const { page } = ctx;
  await page.waitForFunction(() => document.querySelector(".s12-wrapped .s12-active"));
  const state = await page.evaluate(async () => {
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    const box = (el) => el.getBoundingClientRect();
    const list = document.querySelector(".s12-list"), port = box(list);
    const rows = [...list.querySelectorAll(".s12-row")];
    const visible = rows.filter((el) =>
      box(el).top >= port.top - 1 && box(el).bottom <= Math.min(port.bottom, innerHeight) + 1
    );
    const active = list.querySelector(".s12-active"), hit = box(active);
    const first = list.querySelector('[data-line="10"]');
    const header = document.querySelector(".s12-head");
    return {
      count: visible.length,
      header: box(header).height,
      short: box(first).height,
      aligned: rows.every((el) =>
        Math.abs(
          box(el.querySelector(".s12-number")).top - box(el.querySelector(".s12-content")).top,
        ) < 4
      ),
      columns: Math.abs(box(header.lastElementChild).left - box(first.lastElementChild).left) < 2,
      hit: active.closest(".s12-row").dataset.line === "14" && hit.top >= port.top - 1 &&
        hit.bottom <= port.bottom + 1 && hit.left >= port.left && hit.right <= port.right,
      tools: box(document.querySelector(".s12-export")).bottom <= innerHeight + 1,
      root: document.documentElement.scrollWidth <= innerWidth,
    };
  });
  ctx.assert(
    state.count >= Math.floor(6 / scale) && state.header <= 48 * scale &&
      state.short <= 42 * scale &&
      state.aligned && state.columns && state.hit && state.tools && state.root,
    "实测可见行、表头、短行、行号、命中和操作区 " + JSON.stringify(state),
  );
}
async function checkThemeAndScale(ctx) {
  const { page } = ctx;
  const colors = () =>
    page.$eval(
      ".s12-main",
      (el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color],
    );
  const zoom = () =>
    page.evaluate(async () => chrome.tabs.getZoom((await chrome.tabs.getCurrent()).id));
  const original = await zoom();
  try {
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    const light = await colors();
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
    const dark = await colors();
    ctx.assert(
      light[0] !== dark[0] && light[1] !== dark[1] && dark[0] !== dark[1],
      "明暗主题实际背景与文字切换",
    );
    await page.$eval(".s12-main", (el) => el.style.zoom = "1.25");
    ctx.equal(
      await page.$eval(".s12-main", (el) => Number(getComputedStyle(el).zoom)),
      1.25,
      "日志区域实际 CSS 放大 125%",
    );
    await geometry(ctx, 1.25);
    await ctx.shot("12a", "dark-zoom", {
      fixture: "合成交错订单日志",
      entry: "log.view",
      action: "720 像素暗色，日志区 CSS 放大 125%",
      expected: "行号与正文同起点，命中与导出可见",
    });
    ctx.equal(await zoom(), original, "浏览器标签实际缩放独立于 CSS 放大");
  } finally {
    await page.$eval(".s12-main", (el) => el.style.removeProperty("zoom"));
    await page.emulateMediaFeatures([]);
  }
}
async function edge(ctx, end) {
  const { page } = ctx;
  const ok = await page.$eval('[data-line="14"] .s12-content', (el, end) => {
    const node = el.lastChild, range = document.createRange();
    const text = node.textContent;
    range.setStart(node, end ? text.length - 4 : 0);
    range.setEnd(node, end ? text.length : 6);
    const r = range.getBoundingClientRect(),
      list = el.closest(".s12-list"),
      b = list.getBoundingClientRect();
    return range.toString() === (end ? "desc" : "select") && r.width > 0 &&
      r.left >= el.parentElement.firstElementChild.getBoundingClientRect().right - 1 &&
      r.right <= b.left + list.clientWidth + 1 && r.top >= b.top &&
      r.bottom <= b.top + list.clientHeight;
  }, end);
  ctx.assert(ok, end ? "长行末尾真实可见" : "长行开头真实可见");
}
