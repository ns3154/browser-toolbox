// SPDX-License-Identifier: GPL-3.0-or-later
// 由统一无头队列传入同一隔离配置、同一扩展的两个空闲工具标签。此模块不启动浏览器。
import { deepStrictEqual as equal, ok } from "node:assert/strict";

export async function checkImageTabs(first, second) {
  ok(first !== second);
  const lock = "BrowserToolbox.studio.image";
  await first.evaluate(async () => {
    const { runImageTask } = await import(
      chrome.runtime.getURL("pages/tools/studio/shared/image/index.js")
    );
    let enter, leave;
    const ready = new Promise((resolve) => enter = resolve);
    const release = new Promise((resolve) => leave = resolve);
    const task = runImageTask(async () => {
      enter();
      await release;
    });
    globalThis.imageQueueCheck = { leave, task };
    await Promise.race([ready, task]);
  });
  try {
    const state = await second.evaluate(async (name) => {
      const { runImageTask } = await import(
        chrome.runtime.getURL("pages/tools/studio/shared/image/index.js")
      );
      const c = new AbortController();
      let entered = false;
      const wait = runImageTask(() => {
        entered = true;
      }, { signal: c.signal }).then(() => "完成", (e) => e.name);
      const { held, pending } = await navigator.locks.query();
      c.abort();
      return [
        held.filter((l) => l.name === name).length,
        pending.filter((l) => l.name === name).length,
        await wait,
        entered,
      ];
    }, lock);
    equal(state, [1, 1, "AbortError", false]);
  } finally {
    await first.evaluate(async () => {
      const { leave, task } = globalThis.imageQueueCheck;
      leave();
      await task;
      delete globalThis.imageQueueCheck;
    });
  }
  equal(
    await second.evaluate(async () => {
      const { runImageTask } = await import(
        chrome.runtime.getURL("pages/tools/studio/shared/image/index.js")
      );
      return runImageTask(() => true);
    }),
    true,
  );
}

export async function checkImageFrames(page) {
  const result = await page.evaluate(async () => {
    const image = await import(chrome.runtime.getURL("pages/tools/studio/shared/image/index.js"));
    const { verifyPixels } = await import(
      chrome.runtime.getURL("pages/tools/studio/shared/handoff/slice.js")
    );
    const {
      pixelBudget,
      runImageTask,
      createMergedCache,
      decodeMerged,
      decodeImage,
      renderImage,
      encodeImage,
      hasAlpha,
      samplePixel,
      ocrRegion,
    } = image;
    const base = pixelBudget.used;
    const assert = (value, reason) => {
      if (!value) throw new Error(reason);
    };
    const fail = async (fn, code) => {
      try {
        await fn();
      } catch (e) {
        assert(e.name === code || e.code === code, `预期 ${code}，实际 ${e.name} / ${e.code}`);
        return;
      }
      throw new Error(`应拒绝 ${code}`);
    };
    const original = document.createElement("canvas");
    const release = pixelBudget.reserve(1120, 680);
    const cache = createMergedCache();
    try {
      original.width = 1120;
      original.height = 680;
      const ctx = original.getContext("2d");
      ctx.fillStyle = "#336699";
      ctx.fillRect(0, 0, 1120, 680);
      const masks = [{ x: 602.7, y: 403.9, width: 458.5, height: 36.3 }, {
        x: 752.3,
        y: 484.5,
        width: 308.4,
        height: 35.3,
      }];
      const draw = (c) => {
        c.fillStyle = "#ff0000";
        c.fillRect(610, 410, 250, 20);
        c.globalAlpha = 0.1;
        c.beginPath();
        c.rect(0, 0, 1, 1);
        c.clip();
      };
      const merged = await runImageTask(async (signal) => {
        const pending = cache.get(1, original, { masks, draw, signal });
        cache.clear();
        await fail(() => pending, "STALE_RESULT");
        await fail(() =>
          cache.get(2, original, {
            masks,
            draw() {
              throw Object.assign(new Error(), { code: "DRAW" });
            },
          }), "DRAW");
        const copy = await cache.get(3, original, { masks, draw, signal });
        assert(copy === await cache.get(3, original, { masks, draw, signal }), "版本缓存未命中");
        assert(
          Object.keys(copy).sort().join(",") === "data,height,kind,merged,version,width",
          "多余交接字段",
        );
        assert(samplePixel(original, 610, 410).join() === "51,102,153,255", "原图被修改");
        return copy;
      });
      // 必须先离开生成锁，复验和解码再分别排队。
      await verifyPixels(merged);
      await runImageTask(async (signal) => {
        for (const tool of ["19", "20", "21"]) {
          const frame = await decodeMerged(structuredClone(merged), { signal });
          try {
            const { canvas } = frame;
            assert(canvas.width === 1120 && canvas.height === 680, "合并尺寸错误");
            const releaseRead = pixelBudget.reserve(1120, 680);
            try {
              const data = canvas.getContext("2d").getImageData(0, 0, 1120, 680).data;
              for (let y = 0; y < 680; y++) {
                for (let x = 0; x < 1120; x++) {
                  const black = (y >= 403 && y < 441 && x >= 602 && x < 1062) ||
                    (y >= 484 && y < 520 && x >= 752 && x < 1061);
                  const i = (y * 1120 + x) * 4;
                  if (
                    data[i] !== (black ? 0 : 51) || data[i + 1] !== (black ? 0 : 102) ||
                    data[i + 2] !== (black ? 0 : 153) || data[i + 3] !== 255
                  ) throw new Error(`${tool} 收到错误像素 ${x},${y}`);
                }
              }
            } finally {
              releaseRead();
            }
            const before = pixelBudget.used;
            const region = ocrRegion(canvas, { x: 602, y: 403, width: 100, height: 20 });
            try {
              assert(
                region.imageData.data.length === 8000 && pixelBudget.used - before === 18000,
                "选区或墨量图预算错误",
              );
            } finally {
              region.close();
              region.close();
            }
            assert(pixelBudget.used === before, "选区释放错误");
          } finally {
            frame.close();
            frame.close();
          }
        }
        const scaled = renderImage(original, {
          crop: { x: 600, y: 400, width: 500, height: 200 },
          width: 125,
          height: 50,
          masks,
        });
        try {
          for (const [x, y] of [[0, 0], [115, 10], [38, 21], [115, 29]]) {
            assert(samplePixel(scaled.canvas, x, y).join() === "0,0,0,255", "裁剪后遮盖有缝");
          }
        } finally {
          scaled.close();
        }
        ctx.clearRect(0, 0, 16, 16);
        await fail(() => encodeImage(original, { type: "image/jpeg" }), "ALPHA_REQUIRED");
        for (const type of ["image/png", "image/webp", "image/jpeg"]) {
          const version = renderImage(original, {
            width: 560,
            height: 340,
            background: type === "image/jpeg" ? "#ffffff" : undefined,
          });
          try {
            const blob = await encodeImage(version.canvas, { type, quality: 0.82, signal });
            assert(blob.type === type, "发生格式回退");
            const decoded = await decodeImage(blob, { signal });
            try {
              assert(
                decoded.width === 560 && decoded.height === 340 &&
                  hasAlpha(decoded.canvas) === (type !== "image/jpeg"),
                "输出尺寸或透明度错误",
              );
              if (type === "image/jpeg") {
                const app = Uint8Array.of(
                  255,
                  225,
                  0,
                  34,
                  69,
                  120,
                  105,
                  102,
                  0,
                  0,
                  73,
                  73,
                  42,
                  0,
                  8,
                  0,
                  0,
                  0,
                  1,
                  0,
                  18,
                  1,
                  3,
                  0,
                  1,
                  0,
                  0,
                  0,
                  6,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                );
                const rotated = await decodeImage(
                  new Blob([blob.slice(0, 2), app, blob.slice(2)], { type }),
                  { signal },
                );
                try {
                  assert(
                    rotated.width === 340 && rotated.height === 560 &&
                      samplePixel(rotated.canvas, 338, 1)[0] > 200,
                    "方向没有归一到右上白角",
                  );
                } finally {
                  rotated.close();
                }
              }
            } finally {
              decoded.close();
            }
          } finally {
            version.close();
          }
        }
        const c = new AbortController();
        const encoding = encodeImage(original, { signal: c.signal });
        c.abort();
        await fail(() => encoding, "AbortError");
        assert(pixelBudget.used === base + 1120 * 680 * 4, "编码、异常或停止后像素未释放");
      });
      return { size: merged.data.size, formats: 3, frames: 3 };
    } finally {
      cache.clear();
      original.width = original.height = 0;
      release();
      assert(pixelBudget.used === base, "未恢复初始预算");
    }
  });
  ok(result.size > 0);
  return result;
}
