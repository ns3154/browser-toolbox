// SPDX-License-Identifier: GPL-3.0-or-later
import { orderPage } from "../18/fixture.js";
import { corrections } from "../21/correction.js";
import { toolId } from "../shared/plan.js";

const engine = "/pages/tools/studio/image_ocr/engine/";
const heavy = /\/studio\/(?:shared\/(?:mysql|image)\/|(?!shared\/|catalog\/)[a-z][a-z0-9_]*\/)|\.(?:wasm|traineddata)$/;

async function recognize(ctx, png) {
  const { page } = ctx;
  const workerUrls = [];
  // 只读采样识别线程，线程终止可能与最后一次 CDP 读取重叠。
  const samples = [];
  const observe = (worker) => {
    if (!worker.url().endsWith(engine + "worker.js")) return;
    workerUrls.push(worker.url());
    const sizes = [];
    let finished = false;
    const poll = async () => {
      while (!finished && !ctx.signal.aborted) {
        try {
          const { usedSize, backingStorageSize } = await worker.client.send("Runtime.getHeapUsage");
          sizes.push([usedSize, backingStorageSize]);
        } catch (error) {
          if (!worker.client?.detached) return String(error);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return "";
    };
    const done = poll();
    samples.push(async () => {
      finished = true;
      const error = await done;
      return {
        error,
        count: sizes.length,
        heapBytes: Math.max(...sizes.map((s) => s[0])),
        backingBytes: Math.max(...sizes.map((s) => s[1])),
      };
    });
  };
  page.on("workercreated", observe);
  ctx.cleanup(() => page.off("workercreated", observe));
  const file = await page.waitForSelector("#s21-file");
  await file.uploadFile(await ctx.file("offline-order.png", png));
  await page.waitForSelector("#s21-run:enabled", { visible: true });
  ctx.assert(
    !workerUrls.some((url) => url.endsWith(engine + "worker.js")),
    "导入订单未提前启动识别线程",
  );
  const expected = "订单编号 ORD-1042\n订单金额 ¥ 120.00";
  for (const stage of ["首次", "重复"]) {
    const before = workerUrls.length;
    await ctx.measure("断网真实识别" + stage, async () => {
      await page.click("#s21-run");
      // 重跑时旧值可能仍在，同时检查完成状态和本次新线程。
      await page.waitForFunction(() =>
        document.querySelector("#s21-text").value.length > 0 &&
        document.querySelector("#tool-status").dataset.state === "valid" &&
        !document.querySelector("#s21-run").disabled, { timeout: 80000 });
    });
    ctx.equal(
      workerUrls.slice(before),
      [ctx.url(engine + "worker.js")],
      stage + "使用随包 OCR 线程",
    );
    const peak = await samples[before]();
    ctx.assert(
      !peak.error && peak.count > 0 && peak.heapBytes > 0 && Number.isFinite(peak.backingBytes),
      stage + " OCR 线程采样峰值 " + JSON.stringify(peak),
    );
    const raw = await page.$eval("#s21-text", (e) => e.value);
    const errors = corrections(raw, expected).length;
    ctx.assert(
      raw.split("\n").length === 2 && raw.includes("1042") && raw.includes("120") && errors <= 4,
      stage + "原文 " + JSON.stringify(raw) + "，字符错误率 " + errors + "/" +
        Array.from(expected).length + "，输入 " + png.length + " 字节",
    );
  }
}

export async function run(ctx) {
  const { page } = ctx;
  const requests = [], workers = [], network = [];
  let offline = false;
  const track = (req) => {
    if (offline && /^(https?|wss?):/.test(req.url())) network.push(req.resourceType());
    if (req.url().startsWith(ctx.base)) requests.push(new URL(req.url()).pathname);
  };
  const worker = (w) => workers.push(w.url());
  page.on("request", track);
  page.on("workercreated", worker);
  ctx.cleanup(() => {
    page.off("request", track);
    page.off("workercreated", worker);
  });
  await page.setCacheEnabled(false);
  // 唯一联网准备是统一脚本提供的本机合成网页，截取与 21 同一订单区域。
  await page.goto(ctx.fixture(orderPage));
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const png = await page.screenshot({
    type: "png",
    clip: { x: 220, y: 296, width: 1000, height: 170 },
  });
  ctx.equal(requests.filter((p) => heavy.test(p)), [], "普通网页未请求工具引擎");
  await page.setOfflineMode(true);
  offline = true;
  await page.goto(ctx.url("pages/action.html"));
  await page.waitForSelector("#bt-popup-drawer-toggle:enabled");
  ctx.equal(await page.evaluate(() => navigator.onLine), false, "弹窗页面已断网");
  ctx.equal(requests.filter((p) => heavy.test(p)), [], "弹窗首开未请求工具引擎");
  for (let n = 1; n <= 21; n++) {
    const id = String(n).padStart(2, "0");
    requests.length = 0;
    await ctx.measure("断网禁缓存 " + id, () => ctx.open(id));
    await page.waitForSelector(".studio-board", { visible: true });
    const state = await page.evaluate(() => ({
      offline: !navigator.onLine,
      populated: !!document.querySelector(".studio-board")?.childElementCount,
      styles: [...document.styleSheets].filter((s) => s.href).map((s) => new URL(s.href).pathname)
        .filter((p) => /\/studio\/(?!shared\/|catalog\/)[a-z][a-z0-9_]*\/style\.css$/.test(p)),
    }));
    const prefix = "/pages/tools/studio/" + toolId(id).replace(".", "_") + "/";
    ctx.equal(
      state,
      { offline: true, populated: true, styles: [prefix + "style.css"] },
      id + " 离线工作台与专属样式",
    );
    ctx.equal(
      requests.filter((p) => /\/studio\/(?!shared\/|catalog\/)[a-z][a-z0-9_]*\/index\.js$/.test(p)),
      [prefix + "index.js"],
      id + " 只加载当前工具入口",
    );
    ctx.equal(
      requests.filter((p) => p.startsWith(engine) && p !== engine + "index.js"),
      [],
      id + " 未提前加载识别模型",
    );
    ctx.assert(
      !workers.some((url) => url.endsWith(engine + "worker.js")),
      id + " 未提前创建 OCR 线程",
    );
  }
  await recognize(ctx, png);
  ctx.equal(network, [], "断网后工具页面不尝试网络请求，含回环地址");
}
