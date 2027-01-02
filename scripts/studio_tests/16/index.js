// SPDX-License-Identifier: GPL-3.0-or-later
import { orders, selection } from "./sample.js";

export async function run(ctx) {
  const { page } = ctx;
  const source = await ctx.newPage();
  const image = await source.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 152;
    canvas.height = 34;
    const g = canvas.getContext("2d");
    g.fillStyle = "#e4efe8";
    g.fillRect(0, 0, 152, 34);
    g.strokeStyle = "#9fc4ac";
    g.strokeRect(.5, .5, 151, 33);
    g.font = "bold 11px monospace";
    g.fillStyle = "#14532d";
    g.textAlign = "center";
    g.fillText("首页 → next_cursor", 76, 21);
    return canvas.toDataURL("image/png");
  });
  const html = orders.replace("/images/cursor.png", image).replace(
    "<article>",
    '<article style="margin-top:1000px;padding-bottom:1400px">',
  );
  const src = await ctx.fixture(html);
  let requests = 0;
  source.on("request", (r) => {
    if (r.url().startsWith("http")) requests++;
  });
  await source.goto(src, { waitUntil: "load" });
  await page.bringToFront();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await ctx.open("16");
  const sel = (k) => '[data-s16="' + k + '"]';
  const click = async (selector) => {
    await page.waitForSelector(selector, { visible: true });
    await page.click(selector);
  };
  const button = (k) => click(sel(k));
  const shot = (state, action, expected) =>
    ctx.shot("16", state, {
      fixture: "本地合成订单指南和游标 PNG",
      entry: "阅读模式",
      action,
      expected,
    });
  const request = async (cancel) => {
    await button("page");
    await page.waitForSelector("dialog[open] button", { visible: true });
    const options = await page.$$("dialog[open] button");
    const option = await Promise.all(
      options.map((b) => b.evaluate((el) => el.textContent.includes("订单接口接入指南"))),
    );
    ctx.equal(option.filter(Boolean).length, 1, "来源按合成页标题唯一匹配");
    await options[option.indexOf(true)].click();
    // 原网页为闭合的影子树，焦点在取消键。仅通过可信键盘操作确认。
    await source.waitForFunction(() =>
      document.hasFocus() && document.activeElement?.style.zIndex === "2147483647"
    );
    if (cancel) await source.keyboard.press("Escape");
    else {
      await source.keyboard.press("Tab");
      await source.keyboard.press("Enter");
    }
    await page.waitForFunction(() =>
      document.hasFocus() && !document.querySelector("[data-s16=page]").disabled
    );
  };
  await shot("source", "打开未授权的阅读模式", "选择网页或只读原选区");
  const checkDirectory = async (selector) => {
    await page.focus(selector);
    await page.keyboard.press("Enter");
    await page.waitForSelector("dialog.studio-directory[open] .bt-catalog-search:focus");
    await page.keyboard.press("Escape");
    await page.waitForSelector(selector + ":focus");
  };
  await checkDirectory(".bt-header .studio-brand");
  await checkDirectory(".bt-header .studio-catalog");
  await request(false);
  await page.waitForFunction(() =>
    document.querySelector(".s16-paper figure img")?.naturalWidth === 152
  );
  await button("more");
  await checkDirectory(".s16-tools .studio-catalog");
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-s16=more]:focus");
  const body = await page.$eval(".s16-paper", (el) => {
    const img = el.querySelector("img");
    const c = document.createElement("canvas");
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    return {
      src: img.src.startsWith("blob:"),
      pixel: [...g.getImageData(4, 4, 1, 1).data],
      text: el.innerText,
      rows: [...el.querySelectorAll("tr")].map((r) => r.cells.length),
      code: [...el.querySelectorAll("pre")].map((p) => p.textContent),
    };
  });
  ctx.assert(
    body.src && body.text.includes("接口平台组") && !/无关导航|无关推荐/.test(body.text),
    "有限正文、署名和本地配图",
  );
  ctx.equal(body.pixel, [228, 239, 232, 255], "配图真实像素");
  ctx.equal(body.rows, [4, 4, 4, 4], "表头与三行各四列");
  ctx.assert(
    body.code.length === 2 && body.code[0].includes("GET /v2/orders?limit=20&status=PAID") &&
      body.code[1].includes("120.00"),
    "双代码块与金额精度",
  );
  const selectPassage = () =>
    page.evaluate((text) => {
      const walker = document.createTreeWalker(document.querySelector(".s16-paper"), 4);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.data.indexOf(text);
        if (i < 0) continue;
        document.getSelection().setBaseAndExtent(n, i, n, i + text.length);
        return;
      }
      throw new Error("未找到预期选段");
    }, selection);
  await selectPassage();
  await page.waitForSelector(sel("copy") + ":enabled");
  ctx.equal(await ctx.clipboard(() => button("copy")), selection, "复制正好 16 个码点");
  await button("send");
  await page.waitForSelector(sel("chapter") + ":enabled", { visible: true });
  ctx.assert(
    await page.$eval("[data-s16=chapter]", (b) => b.textContent.includes("分页查询")),
    "当前整节按真实标题定位",
  );
  ctx.equal(
    await page.$$eval(".s16-menu button:enabled", (buttons) => buttons.length),
    3,
    "完整授权和选段同时存在时提供三个范围",
  );
  await shot("chapter", "选 16 字、复制、展开菜单", "护眼纸、进度、整节、全文和当前选段");
  await button("chapter");
  await click('dialog[open] [data-destination="new"]');
  await page.waitForFunction(() =>
    document.querySelector("#markdown-source")?.value.includes("120.00")
  );
  const md = await page.$eval("#markdown-source", (el) => el.value);
  ctx.assert(
    md.startsWith("## 分页查询") && md.includes("游标仅保证") && md.includes("| status |") &&
      md.includes("next_cursor") && !/错误码|ORD|blob:|data:image/.test(md),
    "真实受限转换排除邻节与本地图片数据",
  );
  ctx.equal(
    await page.$$eval("#markdown-archive,[id*=attachment],img", (elements) => elements.length),
    0,
    "受限工作台不创建图片或附件入口",
  );
  await click(".studio-legacy-nav button:first-child");
  await page.waitForSelector(sel("copy") + ":enabled", { visible: true });
  ctx.equal(await page.evaluate(() => getSelection().toString()), selection, "回来源恢复选段");
  await button("search");
  await page.type(".s16-find input", "cursor");
  await button("next");
  ctx.assert(
    await page.$eval(".s16-find output", (el) => el.textContent.startsWith("2 /")),
    "向后查找",
  );
  await button("prev");
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  await click('[data-value="Dark"]');
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "720 像素根节点不溢出",
  );
  await shot("narrow", "窄屏暗色、查找上一处", "查找与双代码卡纵排");
  await button("close");
  await button("more");
  await request(true);
  ctx.equal(
    await page.$eval(".s16-paper", (el) => el.innerText),
    body.text,
    "原网页拒绝新读取时保留正文",
  );
  await selectPassage();
  await page.waitForSelector(sel("copy") + ":enabled");
  await button("locate");
  await source.waitForFunction(() => document.hasFocus() && scrollY > 0);
  ctx.assert(
    await source.evaluate(() => {
      const rect = document.querySelector("#pagination+p").getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight;
    }),
    "原页面定位到阅读段落",
  );
  await page.bringToFront();
  await page.waitForSelector(sel("locate") + ":enabled");
  await button("more");
  await button("restore");
  await source.waitForFunction(() => document.hasFocus() && scrollY === 0);
  ctx.equal(await source.evaluate(() => scrollY), 0, "恢复进入前位置");
  ctx.equal(requests, 1, "无额外页面或图片请求");
}
