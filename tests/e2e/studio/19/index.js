// SPDX-License-Identifier: GPL-3.0-or-later
// 只生成输入图片。工具页只通过真实文件、授权和交接入口取得像素。
async function fixture(ctx, page) {
  const data = await page.evaluate(async () => {
    const c = new OffscreenCanvas(650, 440), g = c.getContext("2d");
    g.fillStyle = "white";
    g.fillRect(0, 0, 650, 440);
    g.fillStyle = "#336699";
    g.fillRect(0, 0, 650, 176);
    g.fillStyle = "white";
    g.font = "bold 20px sans-serif";
    g.fillText("示例网页视觉参考", 34, 54);
    g.font = "13px sans-serif";
    g.fillText("悬停精确定位像素 · 单击锁定色值", 34, 83);
    for (const [x, color, title] of [[34, "#15803D", "主按钮绿"], [334, "#BE123C", "告警红"]]) {
      g.fillStyle = "#F4F7F5";
      g.fillRect(x, 200, 282, 72);
      g.strokeStyle = "#d3e1d9";
      g.strokeRect(x, 200, 282, 72);
      g.fillStyle = color;
      g.font = "bold 14px sans-serif";
      g.fillText(title, x + 16, 228);
      g.fillText(color, x + 16, 252);
      g.fillRect(x + 222, 216, 40, 40);
    }
    g.clearRect(0, 400, 40, 40);
    g.fillStyle = "rgba(0,0,0,0.502)";
    g.fillRect(0, 400, 40, 40);
    return Array.from(new Uint8Array(await (await c.convertToBlob()).arrayBuffer()));
  });
  return ctx.file("colors.png", new Uint8Array(data));
}

export async function run(ctx) {
  const page = await ctx.open("19");
  const wait = (s) => page.waitForSelector(s, { visible: true });
  const click = async (s) => {
    await wait(s);
    await page.click(s);
  };
  const viewport = (width) =>
    page.setViewport({ width, height: width === 720 ? 830 : 900, deviceScaleFactor: 1 });
  const guard = "dialog.studio-dialog[open] .studio-dialog-buttons ";
  const shot = (state, action, expected) =>
    ctx.shot("19", state, {
      entry: "取色器",
      fixture: "本地合成三色 PNG 与授权色块页",
      action,
      expected,
    });
  const rows = () => page.$$eval(".s19-row code", (items) => items.map((e) => e.textContent));
  const formats = () => page.$$eval(".s19-format code", (items) => items.map((e) => e.textContent));
  const colors = ["#336699", "#15803D", "#BE123C"];
  const current = () => page.$eval(".s19-image", (c) => [c.width, c.height]);
  const choose = async (path) => {
    const [chooser] = await Promise.all([
      page.waitForFileChooser(),
      click(".s19-sources .s19-local"),
    ]);
    await chooser.accept([path]);
  };
  const point = async (x, y) => {
    const p = await page.$eval(
      ".s19-image",
      (c, x, y) => {
        const b = c.getBoundingClientRect();
        // 原尺寸画布可能居中在小数边界，取目标像素内的整数 CSS 坐标，避免 click 截断后落入上一行。
        if (b.width === c.width && b.height === c.height) {
          return [Math.ceil(b.left + x), Math.ceil(b.top + y)];
        }
        return [b.left + (x + .5) * b.width / c.width, b.top + (y + .5) * b.height / c.height];
      },
      x,
      y,
    );
    await page.mouse.click(...p);
  };
  await viewport(1440);
  await wait(".s19-system");
  await shot("empty", "打开工具", "无预置历史、无自动读取");
  await choose(await ctx.file("bad.png", new Uint8Array([2, 3, 4])));
  await wait('#tool-status[data-state="error"]');
  ctx.equal(await rows(), [], "损坏图片没有产生色值");
  await shot("bad", "打开损坏文件", "可重新选择");
  const path = await fixture(ctx, page);
  await choose(path);
  await wait(".s19-image");
  ctx.equal(await current(), [650, 440], "文件解码为原始像素尺寸");
  await point(481, 164);
  await click(".s19-next");
  await page.keyboard.press("ArrowRight");
  ctx.equal(
    await page.$eval(".s19-coord", (n) => n.textContent),
    "(482, 164) · #336699",
    "键盘逐像素移动",
  );
  await point(270, 230);
  await point(568, 230);
  ctx.equal(await rows(), colors, "按实际锁定顺序展示三条历史");
  await shot("three", "连续点击蓝、绿、红", "三条历史和红色值");
  await click(".s19-row button");
  await click(".s19-row button");
  await click(".s19-next");
  const b = await (await wait(".s19-image")).boundingBox();
  await page.mouse.move(b.x + 482.5, b.y + 164.5);
  const values = ["#336699", "rgb(51, 102, 153)", "hsl(210, 50%, 40%)"];
  ctx.equal(await formats(), values, "同一采样的三种表示");
  ctx.assert(
    await page.$eval(
      ".s19-raw",
      (e) => e.textContent.includes("5.9978") && e.textContent.includes("AA"),
    ),
    "按原值分级",
  );
  ctx.assert(
    await page.$eval(".s19-hero", (e) => e.textContent.includes("6.0 : 1")),
    "显示保留一位",
  );
  await shot("selected", "重选蓝色并悬停", "圆形网格、坐标、三种格式及白字对比度");
  await page.keyboard.press("Escape");
  ctx.equal(await rows(), colors, "退出取色不清空历史");
  await shot("escape", "退出取色", "三项仍可复制");
  for (let i = 0; i < 3; i++) {
    const buttons = await page.$$(".s19-format button");
    ctx.equal(await ctx.clipboard(() => buttons[i].click()), values[i], "复制实际格式 " + i);
  }
  ctx.equal(
    await ctx.clipboard(() => click(".s19-row:nth-child(2) .s19-selectcopy")),
    colors[1],
    "选中并复制绿色",
  );
  ctx.equal((await formats())[0], colors[1], "复制后选中历史绿色");
  ctx.equal(
    await ctx.clipboard(() => click(".s19-row:nth-child(2) .s19-copy")),
    colors[1],
    "重复复制保留顺序",
  );
  await click(".s19-row button");
  await viewport(720);
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  ctx.assert(
    await page.$eval(".s19-board", (n) => n.scrollWidth <= n.clientWidth + 1),
    "窄屏无水平溢出",
  );
  await shot("narrow", "切换 720 像素并请求深色", "图像与色值纵向布局");
  await page.emulateMediaFeatures([]);
  await viewport(1440);
  // 真实撤销来源候选：选页后导航使原文档失效，不伪造权限和系统接口。
  const source = await ctx.newPage();
  // 工具页仍按设计宽度验收。原页必须取消模拟，否则真实截帧与 DOM 坐标系不一致。
  await source.setViewport(null);
  ctx.equal(source.viewport(), null, "原页已解除模拟视口");
  const url = await ctx.fixture(
    '<!doctype html><title>Studio19Color</title><link rel="icon" href="data:,"><style>html,body{background:#336699}</style>',
  );
  await source.goto(url);
  const nativeSize = () => source.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
  const size = await nativeSize();
  console.log("19 原生内容区", JSON.stringify(size));
  ctx.assert(size[0] > 0 && size[1] > 0 && size[2] === 1, "原生内容区尺寸有效且为一倍像素");
  await page.bringToFront();
  const request = async (stale = false) => {
    await click(".s19-sources .s19-page");
    await click(guard + ".btn-danger");
    await wait("body > dialog:not(.studio-dialog) button");
    const handle = await page.evaluateHandle(() =>
      Array.from(document.querySelectorAll("body > dialog button")).find((b) =>
        b.textContent.startsWith("Studio19Color\n")
      )
    );
    ctx.assert(!!handle.asElement(), "真实来源在 P 列表内");
    if (stale) await source.reload();
    await handle.asElement().click();
    await handle.dispose();
  };
  await request(true);
  await wait(".s19-fallback");
  ctx.equal(await rows(), colors, "来源文档失效后仍保留三条");
  ctx.equal(await current(), [650, 440], "失效后旧图仍可取色");
  await shot("fallback", "原文档重载使取色失效", "截图与本地入口、三条历史仍可用");
  await click(".s19-next");
  await point(10, 420);
  ctx.equal((await formats())[0], "#00000080", "半透明原始颜色");
  ctx.assert(
    await page.$eval(".s19-alpha", (n) => n.textContent.includes("#7F7F7F")),
    "白色底上合成值",
  );
  await shot("alpha", "点击透明色带", "原始通道和底色合成值");
  await click(".s19-clear");
  await click(guard + "button:first-child");
  ctx.equal((await rows()).length, 4, "取消清空不丢失");
  await click(".s19-clear");
  await click(guard + ".btn-danger");
  await wait(".s19-restore");
  ctx.equal(await rows(), [], "清空后历史为空");
  await click(".s19-restore");
  ctx.equal((await rows()).length, 4, "撤销清空");
  const ax = await source.createCDPSession();
  const authorize = async (cancel) => {
    await request();
    await source.waitForFunction(() =>
      document.hasFocus() && document.activeElement?.parentNode === document.documentElement &&
      document.activeElement.tagName === "DIV"
    );
    if (cancel) {
      await source.keyboard.press("Escape");
      return;
    }
    const yes = await page.evaluate(() => chrome.i18n.getMessage("studioPageSourceConfirm"));
    const focused = async () =>
      (await ax.send("Accessibility.getFullAXTree")).nodes.find((n) =>
        n.role.value === "button" &&
        n.properties?.some((p) => p.name === "focused" && p.value.value)
      )?.name.value;
    for (let i = 0; i < 3 && await focused() !== yes; i++) await source.keyboard.press("Tab");
    ctx.equal(await focused(), yes, "明确选中原页授权按钮");
    ctx.equal(await nativeSize(), size, "确认前原生视口与缩放保持不变");
    await source.keyboard.press("Enter");
  };
  await authorize(true);
  await wait(".s19-page:enabled");
  ctx.equal(await current(), [650, 440], "原页拒绝保留当前图");
  await authorize(false);
  await wait(".s19-page:enabled");
  ctx.equal(await current(), size.slice(0, 2), "授权可见区原始像素与原生内容区一致");
  await wait(".s19-undo");
  await click(".s19-next");
  await page.keyboard.press("Enter");
  ctx.equal((await formats())[0], colors[0], "原网页授权后真实可见区像素");
  await shot("page", "原页同意后在中心按回车", "授权可见区的蓝色像素");
  await click(".s19-undo");
  ctx.equal(await current(), [650, 440], "撤销换图");
  await click(".s19-clear");
  await click(guard + ".btn-danger");
  await wait(".s19-restore");
  await ctx.open("18");
  const s18 = (id) => '[data-s18="' + id + '"]';
  const ready = () => wait(s18("save") + ":enabled");
  await (await page.waitForSelector(s18("file"))).uploadFile(path);
  await ready();
  async function send(dest) {
    for (const id of ["more", "color", "send-color"]) await click(s18(id));
    await click('[data-destination="' + dest + '"]');
  }
  const back = async () => {
    await click(".studio-navigation .btn-ghost");
    await click(guard + ".btn-primary");
    await ready();
  };
  await send("new");
  await wait(".s19-image");
  await wait(".studio-navigation .btn-ghost");
  ctx.equal(await current(), [650, 440], "18 合并副本保留原尺寸");
  const pixels = await page.$eval(".s19-image", (c) => {
    const g = c.getContext("2d");
    const tile = g.getImageData(0, 400, 40, 40).data;
    return [
      ...g.getImageData(270, 230, 1, 1).data,
      tile.every((v, i) => v === (i % 4 === 3 ? 128 : 0)),
    ];
  });
  ctx.equal(pixels, [21, 128, 61, 255, true], "合并画布保留原绿和左下 40×40 半透明黑格");
  // 在根节点收起提示前记录真实点击，避免把布局变化误判成图源变化。
  const trace = await page.evaluateHandle(() => {
    const canvas = document.querySelector(".s19-image");
    const sample = {};
    document.addEventListener("click", (event) => {
      const b = canvas.getBoundingClientRect();
      sample.top = b.top;
      sample.toast = document.querySelector(".studio-toast").offsetHeight;
      sample.x = Math.floor((event.clientX - b.left) * canvas.width / b.width);
      sample.y = Math.floor((event.clientY - b.top) * canvas.height / b.height);
    }, { capture: true, once: true });
    return sample;
  });
  await point(270, 230);
  const hit = await trace.jsonValue();
  await trace.dispose();
  const after = await page.$eval(".s19-image", (c) => c.getBoundingClientRect().top);
  ctx.equal(
    [hit.x, hit.y],
    [270, 230],
    `真实点击时画布顶边 ${hit.top} → ${after}，提示高 ${hit.toast}`,
  );
  ctx.equal(await rows(), [colors[1]], "18 真实合并副本可取色");
  await back();
  const existing = async () => {
    await send("local");
    await wait('[data-choice="replace"]');
    ctx.equal(await rows(), [colors[1]], "确认前不改已有目标");
  };
  await existing();
  await click(guard + "button:first-child");
  await ready();
  await existing();
  const saved = await ctx.download(() => click(guard + ".btn-soft"));
  ctx.equal([saved.name, saved.mime], ["sample.png", "image/png"], "旧图真实下载");
  ctx.equal(
    await page.evaluate(async (bytes) => {
      const img = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
      const c = new OffscreenCanvas(img.width, img.height), g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      img.close();
      return [c.width, c.height, ...g.getImageData(270, 230, 1, 1).data];
    }, Array.from(saved.bytes)),
    [650, 440, 21, 128, 61, 255],
    "下载未改动的选色图",
  );
  ctx.equal(await rows(), [colors[1]], "下载并未授权替换");
  await click('[data-choice="replace"]');
  await click(guard + ".btn-danger-outline");
  await wait(".s19-undo");
  ctx.equal(await rows(), [colors[1]], "确认替换也保留历史");
  await click(".s19-undo");
  ctx.equal(
    await page.$eval(".s19-coord", (e) => e.textContent),
    "(270, 230) · #15803D",
    "撤销恢复位置与原像素",
  );
  await back();
  await existing();
  await click('[data-choice="new"]');
  await click(guard + ".btn-primary");
  await page.waitForFunction(() =>
    !!document.querySelector(".s19-image") && !document.querySelector("dialog[open]") &&
    !document.querySelector(".s19-row")
  );
  ctx.equal(await rows(), [], "另开独立实例不继承旧历史");
}
