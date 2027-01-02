// SPDX-License-Identifier: GPL-3.0-or-later
import { dimensions } from "../shared/image/budget.js";
import { diagnostic, LIMITS } from "../shared/limits.js";
import "../../../../lib/browser_toolbox/tools/zip.js";

export const formats = { png: "PNG", jpeg: "JPEG", webp: "WebP" };
export function bytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return +(n / 1024).toFixed(1) + " KB";
  return (n / 1048576).toFixed(2) + " MB";
}
export function delta(a, b) {
  if (!a || !b) throw diagnostic("INVALID_INPUT");
  const percent = Math.round(Math.abs(a - b) * 100 / a);
  return (b > a ? "+" : b < a ? "−" : "") + percent + "%";
}
export function defaults() {
  return { format: "webp", quality: 82, lock: true, color: "#ffffff", confirmed: false };
}
export function resize(row, key, value) {
  const { width, height, options: o } = row;
  const next = { ...o, [key]: value };
  if (o.lock) {
    if (key === "width") next.height = Math.max(1, Math.round(value * height / width));
    else next.width = Math.max(1, Math.round(value * width / height));
  }
  dimensions(next.width, next.height);
  return next;
}
// 整批共享缩放比例，逐图使用自己原始宽高，底色授权不可复制。
export function batchOptions(source, target) {
  const o = source.options;
  const width = Math.max(1, Math.round(target.width * o.width / source.width));
  const height = Math.max(
    1,
    Math.round(target.height * (o.lock ? o.width / source.width : o.height / source.height)),
  );
  dimensions(width, height);
  return { ...o, width, height, confirmed: false };
}
export function ready(row) {
  return !row?.draft && !!row?.result && row.encoded === row.version &&
    ["ready", "larger"].includes(row.state);
}
export function filename(row) {
  const ext = row.keep ? row.type.split("/")[1] : row.options.format;
  let base = Array.from(
    row.name.normalize("NFC").replace(/\.[^.]*$/u, "")
      .replace(/[\p{Cc}\p{Cf}\\/:*?"<>|]/gu, "_").replace(/^[. ]+|[. ]+$/gu, ""),
  ).slice(0, 50).join("") || "image";
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base)) base = "_" + base;
  return base + "." + (ext === "jpeg" ? "jpg" : ext);
}
export function files(rows) {
  const used = new Set();
  return rows.filter((r) => r.checked && ready(r)).map((r) => {
    const name = filename(r);
    let path = name, n = 1;
    while (used.has(path.toLowerCase())) path = name.replace(/\.[^.]+$/, " (" + (++n) + ")$&");
    used.add(path.toLowerCase());
    return { path, blob: r.result };
  });
}
export async function archive(entries, current) {
  if (entries.reduce((sum, e) => sum + e.blob.size, 0) > LIMITS.archiveBytes) {
    throw diagnostic("LIMIT_EXCEEDED");
  }
  const chunks = [];
  for (const { path, blob } of entries) {
    if (!current()) return null;
    chunks.push({ path, bytes: new Uint8Array(await blob.arrayBuffer()) });
  }
  if (!current()) return null;
  return new Blob(globalThis.BrowserToolboxZip.writeZip(chunks), { type: "application/zip" });
}
