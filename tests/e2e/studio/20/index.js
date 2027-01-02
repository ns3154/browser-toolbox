// SPDX-License-Identifier: GPL-3.0-or-later
import { capture } from "./capture.js";
import { pullImage } from "./page.js";

const s = (id) => '[data-s20="' + id + '"]';
const guard = "dialog.studio-dialog[open] .studio-dialog-buttons";
function unpack(ctx, data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const entries = new Map();
  let at = 0;
  while (v.getUint32(at, true) === 0x04034b50) {
    ctx.equal(v.getUint16(at + 8, true), 0, "ZIP 使用无损储存");
    const length = v.getUint32(at + 18, true), nameLength = v.getUint16(at + 26, true);
    const name = new TextDecoder().decode(data.slice(at + 30, at + 30 + nameLength));
    ctx.assert(!entries.has(name) && !name.includes("/"), "ZIP 路径唯一且无目录");
    at += 30 + nameLength + v.getUint16(at + 28, true);
    entries.set(name, data.slice(at, at + length));
    at += length;
  }
  ctx.equal(v.getUint32(at, true), 0x02014b50, "中央目录存在");
  ctx.equal(v.getUint16(data.length - 12, true), entries.size, "中央目录条数");
  return entries;
}
async function pixels(page, bytes) {
  return await page.evaluate(async (raw) => {
    const im = await createImageBitmap(new Blob([new Uint8Array(raw)]));
    const c = new OffscreenCanvas(im.width, im.height), g = c.getContext("2d");
    g.drawImage(im, 0, 0);
    im.close();
    const pixel = (x, y) => [...g.getImageData(x, y, 1, 1).data];
    return [c.width, c.height, pixel(1, 1), pixel(642, 424), pixel(876, 504)];
  }, Array.from(bytes));
}
export async function run(ctx) {
  const page = ctx.page;
  const wait = (selector) => page.waitForSelector(selector, { visible: true });
  const click = async (id) => {
    await wait(s(id) + ":enabled");
    await page.click(s(id));
  };
  const rows = () =>
    page.$$eval(".s20-row", (list) => list.map((el) => [el.dataset.source, el.dataset.state]));
  const stable = async () => {
    await wait(".s20-after canvas");
    await wait(s("download") + ":enabled");
  };
  const select = async (i) => {
    await page.select(s("switch"), String(i));
  };
  const upload = async (...paths) => {
    const input = await page.$(s("files"));
    await input.uploadFile(...paths);
    await input.dispose();
  };
  const shot = (id, state, action, expected) =>
    ctx.shot(id, state, {
      entry: "网页截图 → 图片压缩",
      fixture: "订单确认单、透明徽标、网页插图与独立异常批次",
      action,
      expected,
    });
  const download = () => ctx.download(() => click("download"));
  const zip = async (count) => {
    await click("zip");
    await wait(".studio-guard .studio-preview");
    const manifest = await page.$eval(
      ".studio-guard .studio-preview",
      (el) => el.textContent.split("\n"),
    );
    ctx.equal(manifest.length, count, "下载前列明所选文件");
    const file = await ctx.download(() => page.click(guard + " .btn-danger"));
    ctx.assert(
      file.name.endsWith(".zip") && file.mime === "application/zip",
      "真实 ZIP 类型和文件名",
    );
    const items = unpack(ctx, file.bytes);
    ctx.equal([...items.keys()], manifest, "归档与确认清单相同");
    return items;
  };
  const send = await capture(ctx);
  await send("new");
  await stable();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  ctx.equal(await rows(), [["page.capture", "ready"]], "真实 18 合并图进入压缩");
  const webp = await download();
  ctx.assert(webp.name.endsWith(".webp") && webp.mime === "image/webp", "下载真实 WebP");
  const [w, h, corner, first, second] = await pixels(page, webp.bytes);
  ctx.equal([w, h], [1120, 680], "保留原尺寸");
  ctx.assert(
    corner[0] > 245 &&
      [first, second].every((p) => p[3] === 255 && Math.max(...p.slice(0, 3)) <= 10),
    "实际输出的两块遮盖与空白对照",
  );
  ctx.assert(
    await page.$eval(
      ".s20-before canvas",
      (c) =>
        [[596, 406, 469, 45], [742, 486, 323, 45]].every((box) =>
          c.getContext("2d").getImageData(...box).data.every((v, i) =>
            v === (i % 4 === 3 ? 255 : 0)
          )
        ),
    ),
    "源副本为逐像素遮盖成图",
  );
  const slide = await page.$(s("compare"));
  const rect = await slide.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + 12);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width * .7, rect.y + 12, { steps: 4 });
  await page.mouse.up();
  const fraction = await slide.evaluate((el) => el.valueAsNumber);
  ctx.assert(fraction > 60 && fraction < 80, "拖动分隔线");
  await slide.focus();
  await page.keyboard.press("ArrowLeft");
  ctx.equal(await slide.evaluate((el) => el.valueAsNumber), fraction - 1, "方向键调整分隔线");
  await click("more");
  await page.focus(s("compare"));
  await page.keyboard.down("Shift");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.up("Shift");
  const transforms = await page.$$eval(
    ".s20-stage canvas",
    (list) => list.map((c) => c.style.transform),
  );
  ctx.assert(
    transforms.length === 2 && transforms[0] === transforms[1] && transforms[0].includes("16px"),
    "同步缩放和平移",
  );
  await click("reset");
  const logo = await page.evaluate(async () => {
    const c = new OffscreenCanvas(512, 512), g = c.getContext("2d");
    g.fillStyle = "#127438";
    g.beginPath();
    g.roundRect(100, 100, 312, 312, 48);
    g.fill();
    for (let i = 0; i < 20000; i++) {
      g.fillStyle = i % 2 ? "#117337" : "#137539";
      g.fillRect(126 + (i * 293) % 260, 126 + Math.floor(i * 97 / 13) % 260, 1, 1);
    }
    g.fillStyle = "white";
    g.font = "bold 104px sans-serif";
    g.fillText("BT", 185, 292);
    return [...new Uint8Array(await (await c.convertToBlob()).arrayBuffer())];
  });
  const logoPath = await ctx.file("品牌徽标-透明.png", new Uint8Array(logo));
  await upload(logoPath);
  await stable();
  await click("jpeg");
  await wait(s("confirm") + ":enabled");
  const white = () =>
    page.$eval(".s20-after canvas", (c) => [...c.getContext("2d").getImageData(1, 1, 1, 1).data]);
  ctx.equal(await white(), [255, 255, 255, 255], "确认前预览白底 JPEG");
  await click("black");
  await wait(s("confirm") + ":enabled");
  ctx.equal(await white(), [0, 0, 0, 255], "确认前真实黑底");
  await click("cancel");
  await stable();
  ctx.equal(
    await page.$eval(s("webp"), (e) => e.getAttribute("aria-pressed")),
    "true",
    "取消恢复原参数",
  );
  await click("jpeg");
  await wait(s("confirm") + ":enabled");
  const pull = await pullImage(ctx);
  await pull();
  ctx.equal((await rows()).length, 2, "未确认不能追加");
  await click("reject");
  ctx.equal((await rows()).length, 2, "取消不改当前稿");
  await pull();
  await click("accept");
  await stable();
  const expected = [["page.capture", "ready"], ["local", "Alpha"], ["page.images", "ready"]];
  ctx.equal(await rows(), expected, "三来源同一队列");
  await click("undo");
  ctx.equal((await rows()).length, 2, "网页导入一次撤销");
  await click("redo");
  await stable();
  await select(0);
  await stable();
  await shot("20", "queue", "选首张并对比", "三栏、图片外体积、原尺寸、单项参数");
  const two = await zip(2);
  ctx.equal([...two.values()][0], webp.bytes, "首张结果未改变");
  await select(1);
  await wait(s("confirm") + ":enabled");
  await shot("20a", "alpha", "查看第二张", "透明原图与 JPEG 白底、待确认");
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  for (const i of [0, 2, 1]) {
    await select(i);
    await wait(".s20-after canvas");
    ctx.equal(await page.$eval(s("switch"), (el) => el.selectedIndex), i, "窄屏能切换各图");
    ctx.assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "窄屏无根横向滚动",
    );
  }
  await shot("20a", "narrow", "切回第二张", "填充和取消可用");
  await click("confirm");
  await stable();
  const jpg = await download();
  ctx.equal(jpg.mime, "image/jpeg", "实际 JPEG 类型");
  ctx.equal(
    (await pixels(page, jpg.bytes)).slice(0, 3),
    [512, 512, [255, 255, 255, 255]],
    "下载白底",
  );
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await shot("20a", "confirmed", "仅确认此图", "三项都可下载");
  const three = await zip(3);
  for (const [name, data] of two) ctx.equal(three.get(name), data, "另外两张逐字节不变");
  const back = async () => {
    await page.click(".studio-navigation .btn-ghost");
    await wait(guard + " .btn-primary");
    await page.click(guard + " .btn-primary");
    await wait('[data-s18="save"]:enabled');
    ctx.equal(
      await page.$eval(".s18-stage", (e) => Number(e.dataset.masks)),
      2,
      "返回后保留原遮盖",
    );
  };
  await back();
  const existing = async () => {
    await send("local");
    await wait('[data-choice="replace"]');
    ctx.equal((await rows()).length, 3, "明确同意前保留三项");
  };
  await existing();
  await page.click(guard + " button:first-child");
  await wait('[data-s18="save"]:enabled');
  await existing();
  const old = await ctx.download(() => page.click(guard + " .btn-soft"));
  ctx.equal(old.bytes, jpg.bytes, "先下载原有当前稿");
  ctx.equal((await rows()).length, 3, "下载不代表授权");
  await page.click('[data-choice="replace"]');
  await page.click(guard + " .btn-danger-outline");
  await page.waitForFunction(() => document.querySelectorAll(".s20-row").length === 1);
  await stable();
  await click("undo");
  ctx.equal((await rows()).length, 3, "撤销授权替换");
  await stable();
  await back();
  await existing();
  await page.click('[data-choice="new"]');
  await page.click(guard + " .btn-primary");
  await page.waitForFunction(() => document.querySelectorAll(".s20-row").length === 1);
  await stable();
  ctx.equal(await (await download()).bytes, webp.bytes, "另开使用同一合并副本");
  const clear = async () => {
    await click("clear");
    await wait(guard + " .btn-danger");
    await page.click(guard + " .btn-danger");
    await wait(s("choose"));
  };
  await clear();
  const tiny = await page.evaluate(async () => {
    const c = new OffscreenCanvas(8, 8), g = c.getContext("2d");
    g.fillStyle = "#222";
    g.fillRect(0, 0, 8, 8);
    return [...new Uint8Array(await (await c.convertToBlob()).arrayBuffer())];
  });
  await upload(await ctx.file("图标.png", new Uint8Array(tiny)));
  await stable();
  await click("jpeg");
  await stable();
  ctx.equal(await rows(), [["local", "larger"]], "体积增大独立批次");
  ctx.assert(await page.$eval(s("zip"), (e) => e.disabled), "默认排除增大项");
  await shot("20a", "larger", "小图转 JPEG", "显示实际增加量并可保留原图");
  await click("keep");
  ctx.equal(Array.from((await download()).bytes), tiny, "保留原文件字节");
  await clear();
  await upload(
    logoPath,
    await ctx.file("品牌徽标-透明.webp", new Uint8Array(logo)),
    await ctx.file("损坏的附件.webp", new Uint8Array([1, 2, 3])),
  );
  await page.waitForFunction(() =>
    document.querySelectorAll('.s20-row[data-state="ready"]').length === 2 &&
    document.querySelector('.s20-row[data-state="Failed"]')
  );
  await select(2);
  await click("retry");
  await wait(s("retry"));
  await shot("20a", "broken", "坏图重试", "同批两张成功仍可下载");
  const kept = await zip(2);
  ctx.assert([...kept.keys()].some((x) => x.includes("(2)")), "同名文件自动重命名");
  const expired = await ctx.newPage();
  await expired.goto(ctx.url("pages/tools/index.html?tool=image.compress&source=page"));
  await expired.waitForSelector(".s20-error");
  ctx.equal(await expired.$$eval(".s20-row", (a) => a.length), 0, "无领取明确失效");
}
