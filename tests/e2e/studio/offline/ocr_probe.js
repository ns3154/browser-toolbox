// SPDX-License-Identifier: GPL-3.0-or-later
// 仅供 Q 单独串行启动。每个模式使用新进程，避免共享已缓存的扩展路径。
import { isAbsolute, join } from "node:path";
import { ok } from "node:assert/strict";
import { samples, unpack } from "../../../browser_toolbox/studio/studio_ocr_engine_pixels.js";
import { damagedSource, peaks } from "./recovery.js";

const engine = "pages/tools/studio/image_ocr/engine/";
const sample = samples.find((s) => s.language === "mixed");
const field = "#s21-text";

async function upload(ctx, side, lines) {
  const { page } = ctx;
  await page.setCacheEnabled(false);
  await page.setOfflineMode(true);
  await ctx.open("21");
  ctx.assert(await page.evaluate(() => !navigator.onLine), "断网工作台");
  const { width, height, data } = await unpack(sample);
  const base64 = await page.evaluate(
    (side, lines, width, height, pixels) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = side;
      const context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, side, side);
      const image = new ImageData(new Uint8ClampedArray(pixels), width, height);
      for (let i = 0; i < lines; i++) context.putImageData(image, 30, 10 + i * 100);
      return canvas.toDataURL().split(",")[1];
    },
    side,
    lines,
    width,
    height,
    Array.from(data),
  );
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const file = await page.waitForSelector("#s21-file");
  await file.uploadFile(await ctx.file("ocr-probe.png", bytes));
  await page.waitForSelector("#s21-run:enabled", { visible: true });
  ctx.equal(
    await page.$eval("#s21-image", (e) => [e.width, e.height]),
    [side, side],
    "整图输入 PNG 字节数 " + bytes.length + "，像素数 " + side * side,
  );
}

// 采样只绑定当次真实线程。以销毁事件核对停机，不能用进度条消失代替。
async function task(ctx, label, dirty, finish, measure = true) {
  const { page } = ctx;
  const url = ctx.url(engine + "worker.js");
  const rows = [];
  let worker, ended = false, count = 0, polling, error, started, destroyed;
  const observe = (w) => {
    if (w.url() !== url || ++count !== 1) return;
    worker = w;
    started = performance.now();
    if (!measure) return;
    polling = (async () => {
      while (!ended && !ctx.signal.aborted) {
        try {
          const { usedSize, backingStorageSize } = await w.client.send("Runtime.getHeapUsage");
          rows.push({ ms: performance.now() - started, usedSize, backingStorageSize });
        } catch (e) {
          if (!ended && !w.client.detached) error = String(e);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
  };
  const end = (w) => {
    if (w === worker) {
      ended = true;
      destroyed = performance.now();
    }
  };
  page.on("workercreated", observe);
  page.on("workerdestroyed", end);
  try {
    if (dirty) {
      await page.click("#s21-run");
      await page.waitForSelector("#s21-replace", { visible: true });
    }
    await ctx.measure(label, async () => {
      await page.click(dirty ? "#s21-replace" : "#s21-run");
      await finish();
      for (let i = 0; i < 200 && !ended; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      ctx.assert(
        count === 1 && ended && !page.workers().some((w) => w.url() === url),
        label + " 单一线程已销毁，观测存活毫秒 " + (destroyed - started),
      );
    });
    await polling;
    if (measure) {
      const peak = peaks(rows);
      ctx.assert(
        !error && peak.count >= 2 && peak.backingBytes >= 16000000,
        label + " 线程采样 " + JSON.stringify({ peak, error }),
      );
    }
    return destroyed - started;
  } finally {
    ended = true;
    page.off("workercreated", observe);
    page.off("workerdestroyed", end);
    await polling;
    console.log(JSON.stringify({ label, rows, error }));
  }
}

async function large(ctx) {
  const { page } = ctx;
  await upload(ctx, 2000, 20);
  const expected = Array(20).fill(sample.text).join("\n");
  const complete = () =>
    page.waitForFunction(
      (expected) =>
        document.querySelector("#s21-text").value === expected &&
        document.querySelector("#tool-status").dataset.state === "valid" &&
        !document.querySelector("#s21-run").disabled,
      { timeout: 80000 },
      expected,
    );
  const imageHash = () =>
    page.$eval("#s21-image", async (canvas) => {
      const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pixels.data)));
    });
  const original = await imageHash();
  const first = await task(ctx, "首次整图识别", false, complete);
  ctx.equal(await page.$eval(field, (e) => e.value), expected, "整图二十行混排逐字一致");
  await page.focus(field);
  await page.keyboard.press("End");
  await page.keyboard.sendCharacter("改");
  const before = await page.$eval(field, (e) => {
    e.setSelectionRange(0, 2);
    return e.value;
  });
  ctx.assert(before.includes("改"), "生成手改版本");
  await page.evaluate(() => {
    const bar = document.querySelector(".s21-notice progress");
    const observer = new MutationObserver(() => {
      if (!(bar.value > 0 && bar.value < 100)) return;
      observer.disconnect();
      const percent = bar.value;
      const start = performance.now();
      document.querySelector("#s21-stop").click();
      const editor = document.querySelector("#s21-text");
      editor.focus();
      globalThis.ocrStop = {
        percent,
        ms: performance.now() - start,
        editable: document.activeElement === editor && !editor.readOnly && !editor.disabled,
      };
    });
    observer.observe(bar, { attributes: true, attributeFilter: ["value"] });
  });
  await task(
    ctx,
    "真实进度停机",
    true,
    () => page.waitForSelector("#s21-continue", { visible: true }),
  );
  const stop = await page.evaluate(() => globalThis.ocrStop);
  ctx.assert(stop?.editable && stop.ms <= 200, "停止点击至编辑器可聚焦 " + JSON.stringify(stop));
  ctx.equal(await page.$eval(field, (e) => [e.value, e.selectionStart, e.selectionEnd]), [
    before,
    0,
    2,
  ], "停机后保留手改和文字选段");
  ctx.equal(await imageHash(), original, "停止后整幅原图像素不变");
  await page.keyboard.sendCharacter("恢复");
  ctx.equal(
    await page.$eval(field, (e) => e.value),
    "恢复" + before.slice(2),
    "停止后可以继续编辑",
  );
  const warm = [await task(ctx, "停止后同图重跑", true, complete)];
  for (let i = 1; i <= 2; i++) {
    // 清除旧结果的完成信号，确保不能拿上一轮文本提前通过。
    await page.focus(field);
    await page.keyboard.sendCharacter("改");
    warm.push(await task(ctx, "重复整图识别" + i, true, complete));
  }
  warm.sort((a, b) => a - b);
  ctx.assert(
    warm.every((ms) => ms > 0),
    "线程观测存活毫秒，首次单次，同页三次最近秩 " +
      JSON.stringify({
        first,
        warm,
        p50: warm[1],
        p95: warm[2],
        arch: Deno.build.arch,
        cores: navigator.hardwareConcurrency,
      }),
  );
}

async function damaged(ctx) {
  const { page } = ctx;
  await upload(ctx, 400, 1);
  const messages = await Promise.all(
    ["zh_CN", "zh_TW", "en", "es", "ja"].map(async (locale) =>
      JSON.parse(
        await Deno.readTextFile(
          join(
            Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH"),
            "_locales",
            locale,
            "messages.json",
          ),
        ),
      ).studio21Unavailable.message
    ),
  );
  const failed = () =>
    page.waitForFunction(
      (messages) =>
        messages.includes(document.querySelector("#tool-status").textContent.trim()) &&
        document.querySelector("#tool-status").dataset.state === "error" &&
        !document.querySelector("#s21-run").disabled,
      {},
      messages,
    );
  await task(ctx, "损坏模型首次加载", false, failed, false);
  await page.waitForSelector("#s21-retry-manual", { visible: true });
  await page.click("#s21-retry-manual");
  await page.keyboard.sendCharacter("手动录入");
  ctx.equal(await page.$eval(field, (e) => e.value), "手动录入", "模型不可用时可手工录入");
  await task(ctx, "损坏模型再次加载", true, failed, false);
  ctx.equal(await page.$eval(field, (e) => e.value), "手动录入", "加载失败不覆盖原稿");
}

// 不追随软链接，也不用硬链接。只在全新临时目录内生成故障夹具。
async function copyFixture(root, dest, relative = "") {
  for await (const item of Deno.readDir(join(root, relative))) {
    const path = join(relative, item.name);
    const from = join(root, path), to = join(dest, path);
    if (item.isDirectory) {
      await Deno.mkdir(to);
      await copyFixture(root, dest, path);
    } else {
      ok(item.isFile, "要求普通构建文件");
      if (path === engine + "model_data.js") {
        await Deno.writeTextFile(to, damagedSource(await Deno.readTextFile(from)), {
          createNew: true,
        });
      } else await Deno.copyFile(from, to);
    }
  }
}

if (import.meta.main) {
  const [mode, dir] = Deno.args;
  const key = "BROWSER_TOOLBOX_E2E_EXTENSION_PATH";
  const root = Deno.env.get(key);
  ok(root && isAbsolute(root) && dir && ["large", "damaged"].includes(mode));
  ok(Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "true");
  const temp = mode === "damaged" ? await Deno.makeTempDir({ prefix: "ocr-damaged-" }) : null;
  try {
    if (temp) {
      ok((await Deno.stat(join(root, engine, "model_data.js"))).isFile);
      await copyFixture(root, temp);
      Deno.env.set(key, temp);
    }
    const { execute } = await import("../e2e_studio.js");
    await execute("ocrProbe", dir, { run: temp ? damaged : large });
  } finally {
    if (temp) await Deno.remove(temp, { recursive: true });
  }
}
