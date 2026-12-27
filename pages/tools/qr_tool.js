// SPDX-License-Identifier: GPL-3.0-or-later
// 版本 40、M 级纠错、UTF-8 ECI 和一个字节段可容纳 2330 字节。
export const MAX_QR_BYTES = 2330;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 8192;
export const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

export class QrError extends Error {
  constructor(messageKey) {
    super(messageKey);
    this.messageKey = messageKey;
  }
}

export function qrBytes(text) {
  if (typeof text !== "string" || !text) throw new QrError("toolInvalid");
  if (text.length > MAX_QR_BYTES) throw new QrError("toolQrTextLimit");
  // TextEncoder 会静默替换孤立代理项，这会让扫码结果与原文不同。
  if (/[\uD800-\uDFFF]/u.test(text)) throw new QrError("toolInvalid");
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_QR_BYTES) throw new QrError("toolQrTextLimit");
  return bytes;
}

export function checkImageFile(file) {
  if (!(file instanceof Blob) || !file.size) throw new QrError("toolQrInvalidImage");
  if (file.size > MAX_IMAGE_BYTES) throw new QrError("toolFileTooLarge");
  if (file.type && !IMAGE_TYPES.includes(file.type)) throw new QrError("toolQrImageFormat");
}

// 一次请求只使用一个 Worker。超时、切换模式和撤销选区都直接终止该请求。
export function runQrWorker(request, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const worker = new Worker(new URL("./qr_worker.js", import.meta.url), { type: "module" });
    const abort = () => finish(reject, signal.reason);
    const fail = (key) => finish(reject, new QrError(key));
    const timer = setTimeout(() => fail("toolQrTimeout"), 8000);
    function finish(callback, value) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker.terminate();
      callback(value);
    }
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.error) fail(data.error);
      else finish(resolve, data.result);
    };
    worker.onerror = worker.onmessageerror = (event) => {
      event.preventDefault();
      fail("toolQrFailed");
    };
    try {
      worker.postMessage(request);
    } catch {
      fail("toolQrFailed");
    }
  });
}
