// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic } from "../limits.js";
import { dimensions, pixelBudget, requireImage as check, reserveOcr } from "./budget.js";
import { writeMasks } from "./masks.js";
import { pixelRect } from "./geometry.js";
import { imageSource, inspectImage } from "./headers.js";
export { captureRows, checkBatch, pixelBudget, runImageTask } from "./budget.js";
export { fitImage, imagePoint, pixelRect, selectionKey } from "./geometry.js";
export { inspectImage };

function context(canvas) {
  const ctx = canvas.getContext("2d", { colorSpace: "srgb" });
  check(ctx && !ctx.isContextLost?.(), "IMAGE_UNAVAILABLE");
  return ctx;
}
function surface(width, height, paint) {
  const release = pixelBudget.reserve(width, height);
  let canvas;
  function close() {
    try {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas = null;
      }
    } finally {
      release();
    }
  }
  try {
    canvas = globalThis.document
      ? document.createElement("canvas")
      : new OffscreenCanvas(width, height);
    canvas.width = width;
    canvas.height = height;
    const ctx = context(canvas);
    paint(ctx);
    check(!ctx.isContextLost?.(), "IMAGE_UNAVAILABLE");
    return { canvas, close };
  } catch (error) {
    close();
    throw error;
  }
}

// 位图只在同步回调中借用。即使平台解码期间停止，也先关闭迟到的位图再归还额度。
async function withBitmap(blob, width, height, signal, use) {
  signal?.throwIfAborted();
  const release = pixelBudget.reserve(width, height);
  let bitmap;
  try {
    check(typeof globalThis.createImageBitmap === "function", "IMAGE_UNAVAILABLE");
    try {
      bitmap = await globalThis.createImageBitmap(blob);
    } catch {
      signal?.throwIfAborted();
      throw diagnostic("INVALID_INPUT");
    }
    signal?.throwIfAborted();
    check(bitmap.width === width && bitmap.height === height);
    return use(bitmap);
  } finally {
    try {
      bitmap?.close();
    } finally {
      release();
    }
  }
}
export async function verifyBitmap(blob, width, height, signal) {
  await withBitmap(blob, width, height, signal, () => {});
}
export async function decodeImage(blob, { signal } = {}) {
  signal?.throwIfAborted();
  return decodeSource(await imageSource(blob), signal);
}
function decodeSource({ source, info }, signal) {
  const { rawWidth, rawHeight, width: w, height: h, orientation } = info;
  const transform = [
    [1, 0, 0, 1, 0, 0],
    [-1, 0, 0, 1, w, 0],
    [-1, 0, 0, -1, w, h],
    [1, 0, 0, -1, 0, h],
    [0, 1, 1, 0, 0, 0],
    [0, 1, -1, 0, w, 0],
    [0, -1, -1, 0, w, h],
    [0, -1, 1, 0, 0, h],
  ][orientation - 1];
  return withBitmap(source, rawWidth, rawHeight, signal, (bitmap) => ({
    ...info,
    ...surface(w, h, (ctx) => {
      ctx.setTransform(...transform);
      ctx.drawImage(bitmap, 0, 0);
      ctx.resetTransform();
    }),
  }));
}
export async function decodeMerged(slice, { signal } = {}) {
  const { kind, data, width, height, merged, version } = slice;
  check(
    kind === "image" && merged === true && Number.isSafeInteger(version) && version >= 0 &&
      data instanceof Blob && Object.getPrototypeOf(data) === Blob.prototype &&
      data.type === "image/png",
  );
  dimensions(width, height);
  signal?.throwIfAborted();
  const input = await imageSource(data, true);
  const { info } = input;
  check(
    info.type === data.type && info.orientation === 1 && info.width === width &&
      info.height === height,
  );
  return decodeSource(input, signal);
}

export function samplePixel(canvas, x, y) {
  dimensions(canvas.width, canvas.height);
  check(
    Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < canvas.width &&
      y < canvas.height,
  );
  const release = pixelBudget.reserve(1, 1);
  try {
    return Array.from(context(canvas).getImageData(Math.floor(x), Math.floor(y), 1, 1).data);
  } finally {
    release();
  }
}
export function hasAlpha(canvas) {
  const { width, height } = canvas;
  dimensions(width, height);
  const ctx = context(canvas);
  const rows = Math.min(height, 64);
  const release = pixelBudget.reserve(width, rows);
  try {
    for (let y = 0; y < height; y += rows) {
      const { data } = ctx.getImageData(0, y, width, Math.min(rows, height - y));
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
    }
    return false;
  } finally {
    release();
  }
}

export function ocrRegion(
  canvas,
  rect = { x: 0, y: 0, width: canvas.width, height: canvas.height },
) {
  const { x, y, width, height } = pixelRect(rect, canvas);
  const release = reserveOcr(width, height);
  try {
    const imageData = context(canvas).getImageData(x, y, width, height);
    return {
      imageData,
      close() {
        try {
          if (imageData.data.byteLength) imageData.data.fill(0);
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

function cover(ctx, masks, crop, width, height) {
  writeMasks(
    masks,
    crop,
    width,
    height,
    (block, x, y, rows) => ctx.putImageData(block, x, y, 0, 0, block.width, rows),
  );
}
export function renderImage(canvas, options = {}) {
  const crop = pixelRect(
    options.crop ?? { x: 0, y: 0, width: canvas.width, height: canvas.height },
    canvas,
  );
  const { width = crop.width, height = crop.height, background, draw } = options;
  dimensions(width, height);
  check(
    background === undefined || typeof background === "string" && /^#[\da-f]{6}$/i.test(background),
  );
  const masks = (options.masks ?? []).map((rect) => pixelRect(rect, canvas));
  const scaled = width !== crop.width || height !== crop.height;
  let stage;
  try {
    // 先在原尺寸抹掉敏感像素，避免缩放插值把颜色带到遮盖外。隔离裁剪边缘。
    if (scaled && (masks.length || crop.width !== canvas.width || crop.height !== canvas.height)) {
      stage = surface(crop.width, crop.height, (ctx) => {
        ctx.drawImage(canvas, -crop.x, -crop.y);
        cover(ctx, masks, crop, crop.width, crop.height);
      });
    }
    return surface(width, height, (ctx) => {
      if (background) {
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, width, height);
      }
      if (stage) ctx.drawImage(stage.canvas, 0, 0, width, height);
      else ctx.drawImage(canvas, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height);
      if (draw) {
        cover(ctx, masks, crop, width, height);
        ctx.save();
        ctx.scale(width / crop.width, height / crop.height);
        ctx.translate(-crop.x, -crop.y);
        const ret = draw(ctx);
        check(!ret?.then);
        ctx.restore();
      }
      cover(ctx, masks, crop, width, height);
    });
  } finally {
    stage?.close();
  }
}

export async function encodeImage(canvas, { type = "image/png", quality, signal } = {}) {
  signal?.throwIfAborted();
  check(["image/png", "image/jpeg", "image/webp"].includes(type), "UNSUPPORTED_TYPE");
  check(quality === undefined || Number.isFinite(quality) && quality >= 0 && quality <= 1);
  const { width, height } = canvas;
  dimensions(width, height);
  context(canvas);
  if (type === "image/jpeg") check(!hasAlpha(canvas), "ALPHA_REQUIRED");
  const release = pixelBudget.reserve(width, height);
  let blob;
  try {
    if (type === "image/png") quality = undefined;
    blob = canvas.convertToBlob
      ? await canvas.convertToBlob({ type, quality })
      : await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  } finally {
    release();
  }
  signal?.throwIfAborted();
  check(blob?.type === type, "UNSUPPORTED_TYPE");
  const info = await inspectImage(blob);
  check(
    info.type === type && info.width === width && info.height === height && info.orientation === 1,
  );
  await verifyBitmap(blob, width, height, signal);
  return blob;
}

export function createMergedCache() {
  let entry;
  function clear() {
    entry = undefined;
  }
  function get(version, canvas, options = {}) {
    check(Number.isSafeInteger(version) && version >= 0);
    options.signal?.throwIfAborted();
    if (entry?.version === version && entry.canvas === canvas) return entry.promise;
    const current = entry = { version, canvas };
    current.promise = (async () => {
      const frame = renderImage(canvas, options);
      try {
        const { width, height } = frame.canvas;
        const data = await encodeImage(frame.canvas, { type: "image/png", signal: options.signal });
        check(current === entry, "STALE_RESULT");
        return Object.freeze({ kind: "image", data, width, height, merged: true, version });
      } finally {
        frame.close();
      }
    })().catch((error) => {
      if (entry === current) clear();
      throw error;
    });
    return current.promise;
  }
  return { get, clear };
}
