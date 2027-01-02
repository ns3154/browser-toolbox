// SPDX-License-Identifier: GPL-3.0-or-later
// 只接收统一队列的隔离页面。组合设计图拆成可重复操作的独立画面。
import { selectMask, selectSQL } from "../12/index.js";
import { lines } from "../12/fixture.js";
import { run as recognize } from "../21/index.js";
import { toolId } from "../shared/plan.js";

async function tabTo(ctx, page, selector) {
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Tab");
    if (
      await page.$eval(selector, (e) => e === document.activeElement && e.matches(":focus-visible"))
    ) return;
  }
  ctx.assert(false, "Tab 未到达 " + selector);
}
async function scene(ctx, key, fixture, entry) {
  const page = await ctx.newPage();
  await page.bringToFront();
  const id = toolId(key);
  await page.goto(ctx.url("pages/tools/index.html?tool=" + id + "&source=action"));
  await page.waitForSelector('body[data-tool-ready="true"][data-tool-id="' + id + '"]');
  const narrow = () => page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  const wait = (selector) => page.waitForSelector(selector, { visible: true });
  const click = async (selector) => {
    await wait(selector);
    await page.click(selector);
  };
  const shot = async (id, state, action, expected) => {
    await page.evaluate(() =>
      new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
    );
    await ctx.shot(id, state, { page, fixture, entry, action, expected, zoom: "100%" });
    ctx.equal(
      await page.evaluate(
        () => [innerWidth, innerHeight, document.documentElement.scrollWidth <= innerWidth],
      ),
      [720, 830, true],
      id + " " + state + " 视口与根横滚",
    );
  };
  return { page, wait, click, narrow, shot };
}

async function mask(ctx) {
  const { page, wait, click, narrow, shot } = await scene(
    ctx,
    "12",
    "订单日志原行 12、18–22",
    "12 → 14",
  );
  const local = { ...ctx, page };
  await selectSQL(local);
  await selectMask(local);
  await click(".s12-mask:enabled");
  await click(".s12-send");
  await click('dialog [data-destination="new"]');
  await wait(".s14-review:enabled");
  await narrow();
  await click(".s14-tab-result");
  const numbers = [12, 18, 19, 20, 21, 22];
  const expected = numbers.map((n) => [n, lines[n - 1].replace("lin@", "l***@")]);
  ctx.equal(
    await page.$$eval(
      ".s14-result .s14-line",
      (els) => els.map((e) => [+e.dataset.line, e.textContent]),
    ),
    expected,
    "折行保留六个行号和完整脱敏内容",
  );
  await shot("A2", "pending", "切换结果", "六行待复核");
  await tabTo(ctx, page, ".s14-review");
  await page.keyboard.press("Space");
  await wait(".s14-download:enabled");
  await shot("A1", "mask", "空格复核", "六行结果和输出入口可见");
  await tabTo(ctx, page, ".s14-download");
  await shot("A2", "download", "Tab 聚焦下载", "复核后可下载");
  const file = await ctx.download(() => page.keyboard.press("Enter"), { page });
  const text = expected.map((row) => row[1]).join("\n");
  ctx.equal(new TextDecoder().decode(file.bytes), text, "下载无额外折行");
  await tabTo(ctx, page, ".s14-copy");
  await shot("A2", "copy", "Tab 聚焦复制", "六行结果可复制");
  ctx.equal(
    await ctx.clipboard(() => page.keyboard.press("Enter"), { page }),
    text,
    "复制无额外折行",
  );
  for (const state of ["source", "hits", "exception", "locked-result", "locked-source"]) {
    const panel = state === "exception" ? "hits" : state.replace("locked-", "");
    if (state === "exception") {
      await click('.s14-keep[data-line="12"]');
      await wait(".s14-review:enabled");
    }
    await click(".s14-tab-" + panel);
    await wait(".s14-" + panel);
    const locked = state === "exception" || state.startsWith("locked");
    await shot(
      "A6",
      state,
      state === "exception" ? "只保留第 12 行" : "切至 " + panel,
      locked ? "复核失效且两项输出锁定" : "隐藏邮箱，保留复核",
    );
    ctx.assert(
      await page.$eval("main", (e) => !e.textContent.includes("lin@example.com")),
      "未露出邮箱 " + state,
    );
    ctx.equal(
      await page.evaluate(
        () => [
          document.querySelector(".s14-review").checked,
          document.querySelector(".s14-copy").disabled,
          document.querySelector(".s14-download").disabled,
        ],
      ),
      [!locked, locked, locked],
      "跨栏复核状态 " + state,
    );
  }
}

async function images(ctx) {
  const { page, wait, click, narrow, shot } = await scene(
    ctx,
    "20",
    "两张合成不透明图与 512 方形透明徽标",
    "20 本地多选",
  );
  const s = (id) => '[data-s20="' + id + '"]';
  const paths = [];
  for (
    const [name, w, h] of [["订单", 1120, 680], ["品牌徽标-透明", 512, 512], ["票据", 640, 480]]
  ) {
    const bytes = await page.evaluate(
      async (w, h) => {
        const c = new OffscreenCanvas(w, h), g = c.getContext("2d");
        if (w === 512) {
          g.fillStyle = "#127438";
          g.beginPath();
          g.roundRect(100, 100, 312, 312, 48);
          g.fill();
          g.fillStyle = "white";
          g.font = "bold 104px sans-serif";
          g.fillText("BT", 185, 292);
        } else {
          g.fillStyle = "white";
          g.fillRect(0, 0, w, h);
          g.fillStyle = "#18332e";
          g.font = "bold 26px sans-serif";
          g.fillText("订单确认单   ORD-1042", 50, 70);
          g.fillText("订单金额   ¥ 120.00", 50, 130);
          g.fillStyle = "black";
          g.fillRect(w / 2, 220, w / 3, 35);
          g.fillRect(w / 2, 300, w / 3, 35);
        }
        // 轻微色差让合成 PNG 有足够纹理，避免测试意外转入体积增大分支。
        let seed = 1042;
        const next = (n) => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return Math.floor(seed * n / 4294967296);
        };
        for (let i = 0; i < 24000; i++) {
          g.fillStyle = w === 512
            ? (i % 2 ? "#117337" : "#137539")
            : (i % 2 ? "#fefefe" : "#fcfcfc");
          g.fillRect(
            w === 512 ? 130 + next(250) : next(w),
            w === 512 ? 120 + next(45) : 370 + next(100),
            1,
            1,
          );
        }
        return [...new Uint8Array(await (await c.convertToBlob()).arrayBuffer())];
      },
      w,
      h,
    );
    paths.push(await ctx.file(name + ".png", new Uint8Array(bytes)));
  }
  await (await page.waitForSelector(s("files"))).uploadFile(...paths);
  await page.waitForFunction(() =>
    document.querySelectorAll('.s20-row[data-state="ready"]').length === 3
  );
  await narrow();
  const select = async (i) => {
    await page.select(s("switch"), String(i));
    await wait(".s20-after canvas");
  };
  const edit = (id) => click(s(id) + ":enabled");
  const jpeg = async () => {
    await edit("jpeg");
    await wait(s("confirm") + ":enabled");
  };
  await select(1);
  await jpeg();
  await select(0);
  ctx.assert(await page.$eval(".s20-queue", (e) => !e.getClientRects().length), "窄窗收起队列");
  await shot("A1", "queue", "切回第一张", "首图可调参数，第二张待确认");
  await select(1);
  await wait(s("confirm") + ":enabled");
  await shot("A1", "switch", "下拉切至第二张", "可继续确认底色");
  await wait(s("zip") + ":enabled");
  ctx.equal(await page.$$eval(".s20-row", (els) => els.map((e) => e.dataset.state)), [
    "ready",
    "Alpha",
    "ready",
  ], "仅第二张待确认");
  ctx.equal(
    await page.$eval(
      ".s20-before canvas",
      (c) => c.getContext("2d").getImageData(1, 1, 1, 1).data[3],
    ),
    0,
    "原图保留透明像素",
  );
  await shot("A3", "white", "JPEG 白底预览", "仅第二张待确认");
  ctx.equal(
    await page.$eval(
      ".s20-after canvas",
      (c) => [...c.getContext("2d").getImageData(1, 1, 1, 1).data],
    ),
    [255, 255, 255, 255],
    "白色预览像素",
  );
  for (
    const [id, state] of [["cancel", "cancel"], ["transparent", "webp"], ["confirm", "confirmed"]]
  ) {
    await edit(id);
    await wait(s("download") + ":enabled");
    await shot("A3", state, "第二张 " + id, "三张均就绪，其他两张不变");
    ctx.equal(await page.$$eval(".s20-row", (els) => els.map((e) => e.dataset.state)), [
      "ready",
      "ready",
      "ready",
    ], "三图就绪 " + state);
    ctx.equal(
      await page.$eval(
        s(id === "confirm" ? "jpeg" : "webp"),
        (e) => e.getAttribute("aria-pressed"),
      ),
      "true",
      "格式 " + state,
    );
    if (id !== "confirm") await jpeg();
  }
}

async function right(ctx, page, selector) {
  await page.$eval(selector, (e) => {
    e.scrollLeft = e.scrollWidth;
    e.scrollTop = e.scrollHeight;
  });
  await page.waitForFunction(
    (s) => {
      const e = document.querySelector(s);
      return e.scrollLeft > 0 && Math.abs(e.scrollLeft + e.clientWidth - e.scrollWidth) < 2;
    },
    {},
    selector,
  );
  ctx.assert(
    await page.$eval(
      selector,
      (e) => e.scrollLeft > 0 && Math.abs(e.scrollLeft + e.clientWidth - e.scrollWidth) < 2,
    ),
    "内容区确实到达右端 " + selector,
  );
}
async function codeScene(ctx) {
  const { page, narrow, click, wait, shot } = await scene(
    ctx,
    "02",
    "第 1024 行长 JavaScript",
    "02 代码美化",
  );
  const code = "// 例\n".repeat(1023) +
    'load({status:"PAID",limit:100,expand:["buyer","invoice","items"],sort:"created_at",direction:"desc",includeRefunds:false});';
  await click('#s02-language [data-value="javascript"]');
  await page.$eval("textarea.s02-source", (e) => {
    e.focus();
    e.select();
  });
  await page.keyboard.sendCharacter(code);
  await click("#s02-format");
  await wait("#s02-copy:enabled");
  await narrow();
  await click("#s02-scroll");
  await right(ctx, page, "textarea.s02-source");
  await shot("A5", "code", "原文滚到右下角", "第 1024 行行号固定");
  await click("#s02-wrap");
  await shot("A5", "code-wrap", "开启换行", "正文不变");
  ctx.equal(await page.$eval("textarea.s02-source", (e) => e.value), code, "代码折行不改原稿");
}
async function logScene(ctx) {
  const { page, narrow, wait, click, shot } = await scene(
    ctx,
    "12",
    "第 14 行长查询",
    "12 文件导入",
  );
  const sql = "select " + Array.from({ length: 100 }, (_, i) => "column_" + i).join(", ") +
    " order by updated_at desc";
  await narrow();
  await (await page.waitForSelector(".s12-file")).uploadFile(
    await ctx.file("a5.log", [...lines.slice(0, 13), sql].join("\n")),
  );
  await click('.s12-row[data-line="14"] .s12-number');
  await wait('.s12-picked[data-line="14"]');
  await right(ctx, page, ".s12-list");
  await shot("A5", "log", "滚至查询尾部", "第 14 行固定");
  ctx.assert(
    await page.$eval(".s12-picked .s12-number", (e) =>
      Math.abs(
        e.getBoundingClientRect().left - e.closest(".s12-list").getBoundingClientRect().left,
      ) < 55),
    "行号固定",
  );
  await click(".s12-wrap");
  await wait(".s12-wrapped");
  await shot("A5", "log-wrap", "切换折行", "选中长查询不变");
  ctx.equal(await ctx.clipboard(() => click(".s12-copy"), { page }), sql, "日志复制不添加折行");
}
async function tableScene(ctx) {
  const { page, narrow, wait, click, shot } = await scene(
    ctx,
    "09",
    "订单号、金额、币种、下单时间、更新时间、渠道和状态",
    "09 两张 CSV",
  );
  await narrow();
  for (const side of ["A", "B"]) {
    const data =
      "订单号,金额,币种,下单时间,更新时间,渠道,状态\n1042,120.00,CNY,2027-01-01 10:14:21,2027-01-01 10:14:22,网页端,已支付\n1048," +
      (side === "A" ? 80 : 90) + ".00,CNY,2027-01-01 10:14:21,2027-01-01 10:14:22,移动端,已支付";
    await (await page.waitForSelector("#s09-file-" + side)).uploadFile(
      await ctx.file("a5-" + side + ".csv", data),
    );
    await page.waitForFunction(
      (side, data) => document.querySelector("#s09-" + side).value === data,
      {},
      side,
      data,
    );
  }
  await click("#s09-map");
  await wait("#s09-type-1");
  for (let i = 2; i < 7; i++) await click("#s09-add");
  await click("#s09-apply");
  await wait("#s09-diff:enabled");
  await page.$eval(".s09-grid", (e) => e.scrollIntoView({ block: "center" }));
  await right(ctx, page, ".s09-grid");
  await shot("A5", "table", "七列核对结果右移", "订单号固定，末列可见");
  const fixed = await page.$eval(".s09-grid", (grid) => {
    const edge = grid.getBoundingClientRect();
    const cells = [
      grid.querySelector("thead th:first-child"),
      ...grid.querySelectorAll("tr[data-kind] td:first-child"),
    ];
    return cells.map((cell) => {
      const rect = cell.getBoundingClientRect();
      const x = edge.left + rect.width / 2, y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y)?.closest("th,td");
      return {
        text: cell.textContent,
        hit: hit?.textContent,
        same: hit === cell,
        layer: getComputedStyle(cell).zIndex,
        hitLayer: hit && getComputedStyle(hit).zIndex,
        left: rect.left - edge.left,
        visible: rect.top >= edge.top && rect.bottom <= edge.bottom &&
          cell.scrollWidth <= cell.clientWidth,
      };
    });
  });
  const expected = ["订单号", "1042", "1048"];
  ctx.assert(
    fixed.length === expected.length &&
      fixed.every((cell, i) =>
        cell.text === expected[i] && cell.hit === expected[i] && cell.same && cell.visible &&
        Math.abs(cell.left) < 3
      ),
    "最右端首列表头与两行订单号逐格命中 " + JSON.stringify(fixed),
  );
  ctx.assert(
    await page.$eval(".s09-grid", (e) => {
      const a = e.getBoundingClientRect(),
        key = e.querySelector("tr[data-kind] td"),
        last = e.querySelector("th:last-child").getBoundingClientRect();
      return key.textContent.includes("1042") &&
        Math.abs(key.getBoundingClientRect().left - a.left) < 3 && last.right <= a.right + 1;
    }),
    "订单号固定且末列在视口内",
  );
}
async function urlScene(ctx) {
  const { page, narrow, click, shot } = await scene(
    ctx,
    "10",
    "带游标、排序和片段的合成网址",
    "10 URL 解析",
  );
  await narrow();
  const url =
    "https://example.com:8443/api/v2/orders/export?filter=paid&cursor=eyJpZCI6MTA0MiwidHMiOjE3OTg3MzYwMDB9&tag=refund&format=CSV&sort=created_at&direction=DESC&include_buyer=true#export";
  await page.$eval("textarea.s10-input", (e) => {
    e.focus();
    e.select();
  });
  await page.keyboard.sendCharacter(url);
  await page.waitForFunction(
    (v) => document.querySelector(".s10-url")?.textContent === v,
    {},
    url,
  );
  await page.$eval(".s10-url", (e) => e.scrollIntoView({ block: "center" }));
  await shot("A5", "url", "查看长网址", "网址换行且复制无换行");
  ctx.equal(
    await ctx.clipboard(() => click('[data-action="CopyUrl"]'), { page }),
    url,
    "网址逐字复制",
  );
}

async function zoomed(ctx) {
  const { page } = ctx;
  await page.bringToFront();
  // 复用 21 的真实识别与逐字校正，停在该组进入复制测试之前。其他异常原样上抛。
  const corrected = Symbol("已校正");
  try {
    await recognize({
      ...ctx,
      async open(key) {
        // 来源夹具关闭后，浏览器可能激活上一场景的标签，重新聚焦真实接收页。
        const target = await ctx.open(key);
        await target.bringToFront();
        await target.waitForFunction(() =>
          document.visibilityState === "visible" && document.hasFocus()
        );
        return target;
      },
      shot(id, state) {
        if (id === "21" && state === "corrected") throw corrected;
      },
    });
    throw new Error("21 未进入校正完成画面");
  } catch (error) {
    if (error !== corrected) {
      console.log(
        "缩放准备失败",
        await page.evaluate(async () => ({
          tool: document.body.dataset.toolId,
          visible: document.visibilityState,
          focused: document.hasFocus(),
          status: document.querySelector("#tool-status")?.textContent,
          width: document.querySelector(".s18-stage")?.dataset.width,
          locks: (await navigator.locks.query()).held.length,
        })),
      );
      throw error;
    }
  }
  await page.setViewport(null);
  const zoom = (value) =>
    page.evaluate(async (value) => {
      const tab = await chrome.tabs.getCurrent();
      if (value) await chrome.tabs.setZoom(tab.id, value);
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return [innerWidth, innerHeight, devicePixelRatio, await chrome.tabs.getZoom(tab.id)];
    }, value);
  const before = await zoom(null);
  try {
    const after = await zoom(1.25);
    ctx.assert(
      after[3] === 1.25 && after[0] < before[0] && after[2] > before[2],
      "浏览器真缩放 " + JSON.stringify({ before, after }),
    );
    const shot = (state, action, expected) =>
      ctx.shot("A4", state, {
        page,
        fixture: "18 合成订单遮盖后真实识别校正",
        entry: "18 → 21",
        action,
        expected,
        zoom: "125%",
        before,
        after,
      });
    const region = () => page.$$eval(".s21-fields input", (els) => els.map((e) => e.valueAsNumber));
    await page.$eval("#s21-text", (e) => {
      e.focus();
      e.setSelectionRange(5, 13);
    });
    await page.waitForSelector("#s21-clear-selection", { visible: true });
    await tabTo(ctx, page, "#s21-copy");
    await shot("before-enter", "Tab 至复制", "八字符高亮与键盘焦点同时可见");
    ctx.equal(
      await page.$eval("#s21-text", (e) => e.value.slice(e.selectionStart, e.selectionEnd)),
      "ORD-1042",
      "选段未丢失",
    );
    ctx.equal(await region(), [60, 186, 1000, 170], "复制前保留图框");
    ctx.equal(
      await ctx.clipboard(() => page.keyboard.press("Enter")),
      "ORD-1042",
      "回车只复制八字符",
    );
    await shot("selected", "回车复制", "复制成功");
    await page.click("#s21-clear-selection");
    await page.waitForSelector("#s21-clear-selection", { hidden: true });
    await shot("cleared", "取消文字选择", "图片框选不变");
    ctx.equal(await region(), [60, 186, 1000, 170], "取消文字选择仍保留图框");
  } finally {
    await zoom(before[3]);
  }
}

export async function run(ctx) {
  const failed = [];
  // 单项故障保留已采画面，继续独立场景。任何失败都使本组失败。
  for (const fn of [mask, images, codeScene, logScene, tableScene, urlScene, zoomed]) {
    try {
      await fn(ctx);
    } catch (error) {
      console.error(
        "适配失败",
        fn.name,
        error.name,
        String(error.stack).match(/adaptation\/index.js:\d+:\d+/g),
      );
      failed.push(error);
    }
  }
  if (failed.length) throw failed[0];
}
