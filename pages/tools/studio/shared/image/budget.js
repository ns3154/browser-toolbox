// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "../limits.js";

export function requireImage(ok, code = "INVALID_INPUT") {
  if (!ok) throw diagnostic(code);
}
export function dimensions(width, height) {
  requireImage(
    Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0,
  );
  requireImage(
    width <= LIMITS.imageSide && height <= LIMITS.imageSide && width * height <= LIMITS.imagePixels,
    "LIMIT_EXCEEDED",
  );
  return width * height;
}

// 同一执行页的所有工具和保留稿共享额度。释放凭证只生效一次，避免旧稿重复归还。
let used = 0;
export const pixelBudget = Object.freeze({
  get used() {
    return used;
  },
  get available() {
    return LIMITS.pixelBufferBytes - used;
  },
  reserve(width, height, copies = 1) {
    requireImage(Number.isSafeInteger(copies) && copies > 0);
    return pixelBudget.reserveBytes(dimensions(width, height) * 4 * copies);
  },
  reserveBytes(bytes) {
    requireImage(Number.isSafeInteger(bytes) && bytes > 0);
    requireImage(bytes <= LIMITS.pixelBufferBytes - used, "LIMIT_EXCEEDED");
    used += bytes;
    return () => {
      used -= bytes;
      bytes = 0;
    };
  },
});

export function captureRows(width, availableBytes = pixelBudget.available) {
  dimensions(width, 1);
  requireImage(Number.isSafeInteger(availableBytes) && availableBytes >= 0);
  return Math.min(
    LIMITS.captureHeight,
    LIMITS.imageSide,
    Math.floor(LIMITS.imagePixels / width),
    Math.floor(Math.min(availableBytes, pixelBudget.available) / (width * 4)),
  );
}

export function checkBatch(blobs) {
  requireImage(Array.isArray(blobs) && blobs.length > 0);
  requireImage(blobs.length <= LIMITS.batchImages, "LIMIT_EXCEEDED");
  let total = 0;
  for (const blob of blobs) {
    requireImage(blob instanceof Blob);
    total += blob.size;
    requireImage(total <= LIMITS.batchBytes, "LIMIT_EXCEEDED");
  }
  return total;
}

// 与识别引擎保持一致，两份 RGBA 和一份单通道墨量图，模型另计。
export function reserveOcr(width, height) {
  const count = dimensions(width, height);
  requireImage(count <= LIMITS.ocrPixels, "LIMIT_EXCEEDED");
  return pixelBudget.reserveBytes(count * 9);
}

// Web Locks 跨同源执行页串行。只由最外层持有，停止后等原生编解码退出才让出锁。
export async function runImageTask(task, { signal = new AbortController().signal } = {}) {
  signal.throwIfAborted();
  const locks = globalThis.navigator?.locks;
  requireImage(locks?.request, "IMAGE_LOCK_UNAVAILABLE");
  return await locks.request(
    "BrowserToolbox.studio.image",
    { mode: "exclusive", signal },
    async () => {
      signal.throwIfAborted();
      const value = await task(signal);
      if (signal.aborted) {
        value?.close?.();
        signal.throwIfAborted();
      }
      return value;
    },
  );
}
