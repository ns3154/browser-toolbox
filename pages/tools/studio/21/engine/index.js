// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic as failure, LIMITS } from "../../shared/limits.js";
export const OCR_LIMITS = Object.freeze({
  maxSide: LIMITS.imageSide,
  // 调用方选区、转移副本以及单通道墨量图每像素共 9 字节。
  maxPixels: Math.min(
    LIMITS.ocrPixels,
    LIMITS.imagePixels,
    Math.floor(LIMITS.pixelBufferBytes / 9),
  ),
});
export function validateRegion(region, language) {
  const { width, height, data } = region ?? {};
  if (
    !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
    !["zh", "mixed", "digits", "en"].includes(language)
  ) throw failure("INVALID_INPUT");
  if (Math.max(width, height) > OCR_LIMITS.maxSide || width * height > OCR_LIMITS.maxPixels) {
    throw failure("LIMIT_EXCEEDED");
  }
  if (!(data instanceof Uint8ClampedArray) || data.length !== width * height * 4) {
    throw failure("INVALID_INPUT");
  }
}

export function createOcrEngine() {
  let active = null, disposed = false;
  const cancel = () => active?.("CANCELLED");
  async function recognize(region, { language = "mixed", signal, onProgress } = {}) {
    cancel();
    if (disposed || signal?.aborted) throw failure("CANCELLED");
    validateRegion(region, language);
    const { width, height } = region;
    const data = new Uint8ClampedArray(region.data);
    return await new Promise((resolve, reject) => {
      let worker, timer, ready = false;
      // 每次识别独占一个线程。完成、替换、停止和超时经过同一个出口，迟到的消息丢弃。
      function finish(code, result) {
        if (active !== finish) return;
        active = null;
        clearTimeout(timer);
        worker?.terminate();
        signal?.removeEventListener("abort", abort);
        if (code) reject(failure(code));
        else resolve(result);
      }
      const abort = () => finish("CANCELLED");
      const timeout = () => finish("TIMEOUT");
      active = finish;
      try {
        signal?.addEventListener("abort", abort, { once: true });
        worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
        timer = setTimeout(timeout, LIMITS.ocrLoadMs);
        worker.onerror = (event) => {
          event.preventDefault();
          finish(ready ? "OCR_FAILED" : "OCR_UNAVAILABLE");
        };
        worker.onmessageerror = () => finish("OCR_FAILED");
        worker.onmessage = ({ data: message }) => {
          if (active !== finish) return;
          try {
            if (message.type === "ready" && !ready) {
              ready = true;
              clearTimeout(timer);
              timer = setTimeout(timeout, LIMITS.ocrMs);
              worker.postMessage({ width, height, data, language }, [data.buffer]);
              onProgress?.({ stage: "preparing", percent: null });
            } else if (message.type === "progress" && ready) {
              onProgress?.({ stage: "recognizing", percent: message.percent });
            } else if (message.type === "done" && ready) {
              finish(null, message.result);
            } else if (!ready) {
              finish("OCR_UNAVAILABLE");
            } else {
              finish(message.code === "LIMIT_EXCEEDED" ? message.code : "OCR_FAILED");
            }
          } catch {
            finish("OCR_FAILED");
          }
        };
        onProgress?.({ stage: "loading", percent: null });
      } catch {
        finish("OCR_UNAVAILABLE");
      }
    });
  }
  return {
    recognize,
    cancel,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
