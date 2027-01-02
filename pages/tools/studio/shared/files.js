// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "./limits.js";

export async function readText(file, { maxBytes = LIMITS.textBytes, signal } = {}) {
  if (signal?.aborted) throw diagnostic("CANCELLED");
  if (
    !Number.isSafeInteger(file?.size) || file.size < 0 || !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 || file.size > maxBytes
  ) throw diagnostic("LIMIT_EXCEEDED");
  let cancel;
  try {
    const pending = file.arrayBuffer();
    const buffer = signal
      ? await Promise.race([
        pending,
        new Promise((_, reject) => {
          cancel = () => reject(diagnostic("CANCELLED"));
          signal.addEventListener("abort", cancel, { once: true });
          if (signal.aborted) cancel();
        }),
      ])
      : await pending;
    if (signal?.aborted) throw diagnostic("CANCELLED");
    if (buffer.byteLength > maxBytes) throw diagnostic("LIMIT_EXCEEDED");
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
    const bom = raw.startsWith("\uFEFF");
    const text = bom ? raw.slice(1) : raw;
    return { text: text.replace(/\r\n?/g, "\n"), eol: text.match(/\r\n?|\n/)?.[0] ?? "\n", bom };
  } catch (error) {
    if (error?.code === "CANCELLED" || error?.code === "LIMIT_EXCEEDED") throw error;
    throw diagnostic("READ_FAILED");
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

const extensions = new Map([
  ["text/plain", "txt"],
  ["text/csv", "csv"],
  ["text/markdown", "md"],
  ["application/json", "json"],
  ["application/zip", "zip"],
  ["application/xml", "xml"],
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);

export function safeFilename(name, mime, used) {
  let clean = String(name ?? "").normalize("NFC")
    .replace(/[\p{Cc}/\\:*?"<>|\u202A-\u202E\u2066-\u2069]+/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (!clean) clean = "export";
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(clean)) clean = "_" + clean;
  const ext = clean.match(/\.[a-z0-9]{1,12}$/i)?.[0];
  const base = Array.from(ext ? clean.slice(0, -ext.length) : clean).slice(0, 80).join("");
  const suffix = ext ?? "." + (extensions.get(mime?.split(";")[0]) ?? "bin");
  let result = base + suffix;
  for (let i = 2; used?.has(result.toLowerCase()); i++) result = base + " (" + i + ")" + suffix;
  return result;
}

// 仅对逐块验证过的同一份不可变日志授予较大额度，文件名和 MIME 本身不能提额。
const verifiedLogs = new WeakSet();
export async function validateLogDownload(blob, signal) {
  if (signal?.aborted) throw diagnostic("CANCELLED");
  if (
    !(blob instanceof Blob) || !blob.size ||
    !["", "text/plain", "text/x-log", "application/x-log", "application/octet-stream"].includes(
      blob.type.split(";")[0],
    )
  ) throw diagnostic("READ_FAILED");
  if (blob.size > LIMITS.logBytes) throw diagnostic("LIMIT_EXCEEDED");
  const raw = Blob.prototype.slice.call(blob, 0, blob.size, "text/plain;charset=utf-8");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let lines = 1, cr = false;
  try {
    for (let i = 0; i < raw.size; i += LIMITS.chunkBytes) {
      const bytes = new Uint8Array(await raw.slice(i, i + LIMITS.chunkBytes).arrayBuffer());
      if (signal?.aborted) throw diagnostic("CANCELLED");
      if (
        !i && bytes[0] === 80 && bytes[1] === 75 &&
        ((bytes[2] === 3 && bytes[3] === 4) || (bytes[2] === 5 && bytes[3] === 6) ||
          (bytes[2] === 7 && bytes[3] === 8))
      ) throw diagnostic("READ_FAILED");
      decoder.decode(bytes, { stream: true });
      for (let j = 0; j < bytes.length; j++) {
        const b = bytes[j];
        if (!b) throw diagnostic("READ_FAILED");
        if (b === 13 || (b === 10 && !cr)) lines++;
        cr = b === 13;
      }
      if (lines > LIMITS.logLines) throw diagnostic("LIMIT_EXCEEDED");
    }
    decoder.decode();
  } catch (error) {
    if (["LIMIT_EXCEEDED", "CANCELLED"].includes(error.code)) throw error;
    throw diagnostic("READ_FAILED");
  }
  verifiedLogs.add(raw);
  return raw;
}

export function createDownloads(signal) {
  const used = new Set();
  const urls = new Map();
  function release(url) {
    clearTimeout(urls.get(url));
    urls.delete(url);
    URL.revokeObjectURL(url);
  }
  signal.addEventListener("abort", () => {
    for (const url of urls.keys()) release(url);
    used.clear();
  }, { once: true });
  return (data, filename, mime = "text/plain;charset=utf-8") => {
    if (
      signal.aborted ||
      !(typeof data === "string" || data instanceof Blob || data instanceof Uint8Array)
    ) return false;
    let url;
    try {
      const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
      const log = verifiedLogs.has(blob) && typeof filename === "string" &&
        /\.log$/i.test(filename) && mime === "text/plain;charset=utf-8";
      if (blob.size > (log ? LIMITS.logBytes : LIMITS.archiveBytes)) return false;
      const anchor = document.createElement("a");
      anchor.download = safeFilename(filename, blob.type || mime, used);
      url = URL.createObjectURL(blob);
      anchor.href = url;
      anchor.click();
      used.add(anchor.download.toLowerCase());
      urls.set(url, setTimeout(() => release(url), 5000));
      return true;
    } catch {
      if (url) release(url);
      return false;
    }
  };
}
