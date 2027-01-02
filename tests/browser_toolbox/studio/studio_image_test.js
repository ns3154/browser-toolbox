// SPDX-License-Identifier: GPL-3.0-or-later
import { deepStrictEqual as equal, ok, rejects, throws } from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import {
  captureRows,
  checkBatch,
  decodeMerged,
  fitImage,
  imagePoint,
  inspectImage,
  ocrRegion,
  pixelBudget,
  pixelRect,
  runImageTask,
  selectionKey,
  verifyBitmap,
} from "../../../pages/tools/studio/shared/image/index.js";
import { imageSource } from "../../../pages/tools/studio/shared/image/headers.js";
import { writeMasks } from "../../../pages/tools/studio/shared/image/masks.js";
import { reserveOcr } from "../../../pages/tools/studio/shared/image/budget.js";
import { verifyPixels } from "../../../pages/tools/studio/shared/handoff/slice.js";

const bytes = (...numbers) => new Uint8Array(numbers);
function word(n) {
  return bytes(n >>> 24, n >>> 16, n >>> 8, n);
}
function chunk(name, body) {
  const data = Uint8Array.from([...new TextEncoder().encode(name), ...body]);
  return new Blob([word(body.length), data, word(crc32(data))]);
}
function png(width, height, rgba, extra = []) {
  const parts = [
    bytes(137, 80, 78, 71, 13, 10, 26, 10),
    chunk("IHDR", [...word(width), ...word(height), 8, 6, 0, 0, 0]),
    ...extra,
  ];
  const rows = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    rows.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  return new Blob([...parts, chunk("IDAT", deflateSync(rows)), chunk("IEND", [])], {
    type: "image/png",
  });
}
const limit = { code: "LIMIT_EXCEEDED" };
Deno.test("图片坐标对齐实际显示框，留白不取样，键盘可调两侧边界", () => {
  const size = { width: 1120, height: 680 };
  for (const zoom of [1, 1.25, 2]) {
    const display = fitImage(size, { top: 50, left: 32, width: 560, height: 460 }, {
      zoom,
      panX: -12,
      panY: 21,
    });
    const { left, top, width, height } = display;
    equal(imagePoint(size, display, left + width / 2, top + height / 2), { x: 560, y: 340 });
    equal(imagePoint(size, display, left - 1, top), null);
    equal(imagePoint(size, display, left + width, top), null);
    equal(imagePoint(size, display, left + width + 1, top + height, { clamp: true }), {
      x: 1120,
      y: 680,
    });
  }
  const r = pixelRect({ x: 0.4, y: -2, width: 8.7, height: 3 }, size);
  equal(r, { x: 0, y: 0, width: 10, height: 1 });
  equal(selectionKey(r, size, { key: "ArrowRight" }).x, 1);
  equal(selectionKey(r, size, { key: "ArrowRight", altKey: true }), { ...r, x: 1, width: 9 });
  equal(selectionKey(r, size, { key: "ArrowUp", shiftKey: true }), r);
  equal(selectionKey(r, size, { key: "ArrowDown", shiftKey: true }).height, 2);
  equal(selectionKey(r, size, { key: "Escape" }), null);
  throws(() => pixelRect({ ...r, x: 1120 }, size));
});
Deno.test("真实 PNG、WebP 位图与方向校正前的 PNG，伪签名、动画和先验尺寸限制", async () => {
  for (let orientation = 1; orientation <= 8; orientation++) {
    const exif = bytes(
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
      orientation,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    );
    const file = png(2, 1, bytes(255, 0, 0, 255, 0, 255, 0, 255), [chunk("eXIf", exif)]);
    const { source, info } = await imageSource(file);
    equal(info.orientation, orientation);
    equal([info.width, info.height], orientation >= 5 ? [1, 2] : [2, 1]);
    equal((await inspectImage(source)).orientation, 1);
    await verifyBitmap(source, 2, 1);
    await rejects(
      decodeMerged({ kind: "image", data: file, width: 2, height: 1, version: 1, merged: true }),
      { code: "UNSUPPORTED_TYPE" },
    );
  }
  const webp = new Blob([
    Uint8Array.from(
      atob("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"),
      (c) => c.charCodeAt(0),
    ),
  ], { type: "image/webp" });
  equal((await inspectImage(webp)).type, "image/webp");
  await verifyBitmap(webp, 1, 1);
  await rejects(verifyBitmap(webp, 2, 1));
  await rejects(inspectImage(new Blob(["GIF89a"], { type: "image/png" })), {
    code: "UNSUPPORTED_TYPE",
  });
  await rejects(inspectImage(png(8193, 1, bytes())), limit);
  await rejects(inspectImage(png(1, 1, bytes(), [chunk("acTL", bytes(0, 0, 0, 2, 0, 0, 0, 0))])), {
    code: "ANIMATED_IMAGE",
  });
  await rejects(
    inspectImage(
      new Blob([
        "RIFF",
        bytes(22, 0, 0, 0),
        "WEBPVP8X",
        bytes(10, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      ]),
    ),
    { code: "ANIMATED_IMAGE" },
  );
  equal(pixelBudget.used, 0);
});
Deno.test("真实 1120×680 RGBA 的两处遮盖逐像素核对，向外取整后经 PNG 编码和平台复验", async () => {
  const width = 1120, height = 680, frame = new ImageData(width, height);
  frame.data.fill(77);
  const masks = [{ x: 602.7, y: 403.9, width: 458.5, height: 36.3 }, {
    x: 752.3,
    y: 484.5,
    width: 308.4,
    height: 35.3,
  }].map((r) => pixelRect(r, frame));
  writeMasks(masks, { x: 0, y: 0, width, height }, width, height, (block, x, y, rows) => {
    for (let i = 0; i < rows; i++) {
      frame.data.set(
        block.data.subarray(i * block.width * 4, (i + 1) * block.width * 4),
        ((y + i) * width + x) * 4,
      );
    }
  });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const covered = (y >= 403 && y < 441 && x >= 602 && x < 1062) ||
        (y >= 484 && y < 520 && x >= 752 && x < 1061);
      const i = (y * width + x) * 4;
      const c = covered ? 0 : 77;
      if (
        frame.data[i] !== c || frame.data[i + 1] !== c || frame.data[i + 2] !== c ||
        frame.data[i + 3] !== (covered ? 255 : 77)
      ) throw new Error(`像素不符 ${x},${y}`);
    }
  }
  const data = png(width, height, frame.data);
  await verifyPixels({ data, width, height });
  const bounds = [];
  writeMasks(
    masks,
    { x: 600, y: 400, width: 500, height: 200 },
    125,
    50,
    (block, x, y, h) => bounds.push([x, y, block.width, h]),
  );
  equal(bounds, [[0, 0, 116, 11], [38, 21, 78, 9]]);
  throws(() =>
    writeMasks(masks, { x: 0, y: 0, width, height }, width, height, () => {
      throw new Error("停止");
    }), /停止/);
  equal(pixelBudget.used, 0);
});
Deno.test("OCR 按每像素九字节精确预留，差一字节停止，失败和重复关闭无重复归还", () => {
  const total = 192 * 1024 * 1024;
  const hold = pixelBudget.reserveBytes(total - 35999999);
  try {
    throws(() => reserveOcr(2000, 2000), limit);
    throws(() => ocrRegion({ width: 2000, height: 2000 }), limit);
    throws(() => reserveOcr(2001, 2000), limit);
    equal(pixelBudget.available, 35999999);
  } finally {
    hold();
  }
  const other = pixelBudget.reserveBytes(total - 36000000);
  try {
    const done = reserveOcr(2000, 2000);
    equal(pixelBudget.available, 0);
    done();
    done();
    equal(pixelBudget.available, 36000000);
  } finally {
    other();
  }
  equal(pixelBudget.used, 0);
  equal(captureRows(1920), 8000);
  equal(captureRows(8192), 2048);
  equal(captureRows(1000, 3999), 0);
  throws(() => checkBatch(Array(31).fill(new Blob(["a"]))), limit);
  equal(checkBatch([new Blob(["a"]), new Blob(["bc"])]), 3);
});
Deno.test("运行中停止不提前释放锁，迟到资源关闭，后续任务正常", async () => {
  const controller = new AbortController();
  const events = [];
  const late = runImageTask(async () => {
    controller.abort();
    await Promise.resolve();
    events.push("原生调用结束");
    return {
      close() {
        events.push("清理");
      },
    };
  }, { signal: controller.signal });
  const next = runImageTask(() => events.push("继续"));
  await rejects(late, { name: "AbortError" });
  await next;
  equal(events, ["原生调用结束", "清理", "继续"]);
  ok(pixelBudget.used === 0);
});

Deno.test("独立执行环境通过同名原生锁排队，持有方释放后才进入", async () => {
  const queued = Promise.withResolvers(), entered = Promise.withResolvers();
  let worker;
  const messages = [];
  try {
    await runImageTask(async () => {
      worker = new Worker(new URL("./studio_image_worker.js", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) => {
        messages.push(data);
        if (Array.isArray(data)) queued.resolve(data);
        else entered.resolve();
      };
      worker.onerror = (event) => queued.reject(new Error(event.message));
      const [holder, waiting] = await queued.promise;
      ok(holder && waiting && holder !== waiting);
      equal(messages.length, 1);
    });
    await entered.promise;
    equal(messages[1], "已进入");
  } finally {
    worker?.terminate();
  }
});
