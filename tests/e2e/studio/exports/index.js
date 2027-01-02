// SPDX-License-Identifier: GPL-3.0-or-later
// 只通过统一队列运行。协议读取封闭根的可见状态和坐标，点击交给浏览器。
async function until(read, label) {
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error("未等到" + label);
}

async function inspect(client, selector, scroll = false) {
  const { root } = await client.send("DOM.getDocument", { depth: 3, pierce: true });
  const html = root.children.find((n) => n.nodeName === "HTML");
  for (const host of html.children ?? []) {
    const shadow = host.shadowRoots?.[0];
    if (shadow?.shadowRootType !== "closed") continue;
    const { object } = await client.send("DOM.resolveNode", { nodeId: shadow.nodeId });
    const { objectId } = object;
    try {
      const { result, exceptionDetails } = await client.send("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        awaitPromise: true,
        arguments: [{ value: selector }, { value: scroll }],
        functionDeclaration: String(async function (selector, scroll) {
          const el = this.querySelector(selector);
          if (!el) return null;
          if (scroll) {
            el.scrollIntoView({ block: "nearest" });
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          }
          const rect = el.getBoundingClientRect();
          if (!rect.width || !rect.height) return null;
          const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
          return {
            x,
            y,
            disabled: el.disabled,
            text: el.textContent,
            error: el.hasAttribute("data-error"),
            hittable: el.contains(this.elementFromPoint(x, y)),
          };
        }),
      });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      if (result.value) return result.value;
    } finally {
      await client.send("Runtime.releaseObject", { objectId });
    }
  }
  return null;
}

export async function run(ctx) {
  const { page, browser } = ctx;
  const source = await ctx.newPage();
  await source.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  const title = "订单对账表-X493";
  const html =
    `<!doctype html><meta charset="utf-8"><title>核对来源-X493</title><link rel=icon href="data:,">
 <h1>测试关键词</h1><table><caption>${title}</caption><tr><th>订单号</th><th>金额</th></tr>
 <tr><td>1048</td><td>90.00</td></tr><tr hidden><td>不能带入</td></tr><tr><td>1053</td><td>50.00</td></tr></table>
 <img alt="原始标记不得传递"><script>
 const c=document.createElement("canvas"); c.width=321;c.height=183;
 const g=c.getContext("2d");g.fillStyle="#15803d";g.fillRect(0,0,321,183);g.clearRect(0,0,24,24);
 document.images[0].src=c.toDataURL("image/png");
 </script>`;
  await source.goto(await ctx.fixture(html));
  await source.waitForFunction(() => document.images[0]?.naturalWidth === 321);
  const client = await source.target().createCDPSession();
  ctx.cleanup(() => client.detach());
  async function click(selector) {
    const point = await until(async () => {
      const p = await inspect(client, selector, true);
      return p?.hittable && !p.disabled && p;
    }, selector);
    await source.mouse.click(point.x, point.y);
  }
  const confirm = 'section[role="dialog"] > button:last-child';
  async function open(action, settings) {
    await page.bringToFront();
    if (settings) {
      await page.goto(ctx.url("pages/mouse_options.html?toolsTab=tools#toolsOverview"));
      await page.waitForSelector('[data-settings-ready="true"]');
    } else {
      await ctx.open("02");
      await page.click(".studio-catalog");
    }
    const selector = '[data-catalog-id="page:' + action + '"] .bt-catalog-open';
    await page.waitForSelector(selector, { visible: true });
    await page.click(selector);
    const pick = await page.waitForFunction(() =>
      [...document.querySelectorAll("dialog[open] button")].find((b) =>
        b.innerText.includes("核对来源-X493")
      )
    );
    await pick.asElement().click();
    await pick.dispose();
    await until(() => inspect(client, confirm), "原页确认");
    ctx.assert(
      !await inspect(client, "#bt-tables-source,#bt-highlight-input,#page-images-grid"),
      "确认前没有打开旧面板",
    );
    await click(confirm);
  }
  async function send(selector, id) {
    await click(selector);
    const url = ctx.url("pages/tools/index.html?tool=" + id + "&source=page");
    const target = await browser.waitForTarget((t) => t.type() === "page" && t.url() === url, {
      timeout: 15000,
    });
    const tab = await target.page();
    await tab.waitForSelector('main[data-tool-id="' + id + '"]', { visible: true });
    ctx.equal(tab.url(), url, "打开最终工具地址且不附加来源链接");
    return tab;
  }
  await open("highlight", true);
  // 外层框架先出现，须等扩展编辑器完成授权后再用真实点击聚焦。
  const inputFrame = await source.waitForFrame(
    (frame) => frame.url() === ctx.url("pages/highlight_input.html"),
    { timeout: 15000 },
  );
  await inputFrame.waitForSelector("#keywords:enabled", { visible: true, timeout: 5000 });
  await click("#bt-highlight-input");
  ctx.assert(
    await inputFrame.evaluate(() => document.activeElement?.id === "keywords"),
    "点击后真实高亮输入框获得焦点",
  );
  await source.keyboard.type("X493");
  ctx.assert(
    await inputFrame.evaluate(() =>
      document.activeElement?.id === "keywords" && document.activeElement.value === "X493"
    ),
    "真实高亮输入框保留完整关键词",
  );
  await click("#bt-highlight-apply");
  await until(
    async () => (await inspect(client, ".bt-highlight-term"))?.text.includes("X493"),
    "真实关键词结果",
  );
  ctx.assert(true === Boolean(await inspect(client, "#bt-highlight-next")), "目录复用高亮定位");
  await source.reload();
  await open("tables", false);
  const preview = await until(() => inspect(client, "#bt-tables-preview"), "表格预览");
  ctx.assert(preview.text.includes("1048") && !preview.text.includes("不能带入"), "只预览可读行");
  await source.evaluate(() => document.querySelector("td").textContent = "1049");
  await click("#bt-tables-send");
  await until(async () => (await inspect(client, "#bt-tables-status"))?.error, "拒绝变化的表格");
  ctx.assert(
    !browser.targets().some((t) => t.url().includes("table.compare&source=page")),
    "过期表格不创建目标页",
  );
  await click("#bt-tables-refresh");
  const table = await send("#bt-tables-send", "table.compare");
  await table.waitForFunction((name) => document.body.innerText.includes(name), {}, title);
  const sides = await table.evaluate(() =>
    [...document.querySelectorAll("button,label,[role=radio],option")].map((n) =>
      n.innerText.trim()
    )
  );
  ctx.assert(
    ["A", "B"].every((k) => sides.some((s) => s.endsWith(k))),
    "收到实际标题并让用户指定表 A 或 B",
  );
  await table.close();
  await source.bringToFront();
  await source.reload();
  await open("images", true);
  await until(() => inspect(client, "#page-images-send"), "图片发送按钮");
  ctx.assert((await inspect(client, "#page-images-send")).disabled, "未选择图片时禁止发送");
  await click("#page-images-grid input");
  const image = await send("#page-images-send", "image.compress");
  // 从实际预览读取像素。合成原图左上透明、中心为绿色，尺寸刻意使用奇数。
  const pixels = await image.waitForFunction(() => {
    for (const el of document.querySelectorAll("main canvas,main img")) {
      if ((el.naturalWidth || el.width) !== 321 || (el.naturalHeight || el.height) !== 183) {
        continue;
      }
      const c = document.createElement("canvas");
      c.width = 321;
      c.height = 183;
      const g = c.getContext("2d");
      g.drawImage(el, 0, 0);
      const center = [...g.getImageData(160, 91, 1, 1).data];
      if (center[3] === 255 && g.getImageData(1, 1, 1, 1).data[3] === 0) return center;
    }
  });
  ctx.equal(
    await pixels.jsonValue(),
    [21, 128, 61, 255],
    "压缩工具实际取得原尺寸、透明角和中心像素",
  );
  await pixels.dispose();
  ctx.assert(
    !await image.evaluate(() => document.body.innerText.includes("原始标记不得传递")),
    "不带网页图片说明",
  );
}
