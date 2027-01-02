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

// 复用 X 的封闭影子根坐标检查。在单独设置页打开提取面板，避免导航掉当前队列。
export async function pullImage(ctx) {
  const target = ctx.page, page = await ctx.newPage(), source = await ctx.newPage();
  const html =
    `<!doctype html><meta charset="utf-8"><title>商品插图-20</title><link rel=icon href="data:,"><img><script>
 const c=document.createElement("canvas");c.width=321;c.height=183;
 const g=c.getContext("2d");g.fillStyle="#15803d";g.fillRect(0,0,321,183);g.clearRect(0,0,24,24);
 document.images[0].src=c.toDataURL("image/png");</script>`;
  await source.goto(await ctx.fixture(html));
  await source.waitForFunction(() => document.images[0].naturalWidth === 321);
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

  const choose = async (p) => {
    const pick = await p.waitForFunction(() =>
      [...document.querySelectorAll("dialog[open] button")].find((b) =>
        b.innerText.includes("商品插图-20")
      )
    );
    await pick.asElement().click();
    await pick.dispose();
    await click(confirm);
  };
  await page.bringToFront();
  await page.goto(ctx.url("pages/mouse_options.html?toolsTab=tools#toolsOverview"));
  await page.waitForSelector('[data-settings-ready="true"]');
  const entry = '[data-catalog-id="page:images"] .bt-catalog-open';
  await page.waitForSelector(entry, { visible: true });
  await page.click(entry);
  await choose(page);
  await click("#page-images-grid input");
  return async () => {
    await target.bringToFront();
    await target.click('[data-s20="page"]');
    await choose(target);
    await click("#page-images-send");
    await target.waitForSelector(".s20-incoming canvas");
    await target.bringToFront();
    ctx.equal(
      await target.$eval(".s20-incoming canvas", (c) => {
        const g = c.getContext("2d");
        return [
          c.width,
          c.height,
          ...g.getImageData(160, 91, 1, 1).data,
          g.getImageData(1, 1, 1, 1).data[3],
        ];
      }),
      [321, 183, 21, 128, 61, 255, 0],
      "预览网页像素、透明角和原始尺寸",
    );
  };
}
