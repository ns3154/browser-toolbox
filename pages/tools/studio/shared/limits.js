// SPDX-License-Identifier: GPL-3.0-or-later
// 主线程和本地计算线程使用同一份预算，字节均按实际编码计算。
export const KiB = 1024;
export const MiB = 1024 * KiB;
export const LIMITS = Object.freeze({
  textBytes: 10 * MiB,
  selectionBytes: MiB,
  markdownBytes: 5 * MiB,
  previewBytes: 2 * MiB,
  previewLines: 20000,
  previewBlocks: 10000,
  previewNodes: 50000,
  previewDepth: 16,
  previewMs: 1000,
  manualBytes: 512 * KiB,
  confirmBytes: 5 * MiB,
  depth: 96,
  jsonNodes: 200000,
  parseMs: 3000,
  listItems: 100000,
  regexUnits: 2048,
  regexMatches: 10000,
  regexMs: 2000,
  cronYears: 8,
  cronCandidates: 100000,
  cronMs: 2000,
  tableRows: 100000,
  tableCells: 500000,
  logBytes: 100 * MiB,
  logLines: 1000000,
  chunkBytes: 256 * KiB,
  snapshotBytes: 2 * MiB,
  snapshotNodes: 50000,
  snapshotCells: 50000,
  snapshotDepth: 100,
  snapshotMs: 5000,
  links: 10000,
  headings: 3000,
  imageSide: 8192,
  imagePixels: 16 * MiB,
  imageBytes: 32 * MiB,
  batchBytes: 64 * MiB,
  batchImages: 30,
  captureHeight: 8000,
  pixelBufferBytes: 192 * MiB,
  ocrPixels: 4000000,
  ocrLoadMs: 15000,
  ocrMs: 60000,
  archiveBytes: 96 * MiB,
  historySteps: 100,
  historyBytes: 16 * MiB,
  sources: 4,
  transferMs: 120000,
});

export const INPUT_BYTES = Object.freeze({
  "markdown.edit": LIMITS.markdownBytes,
  "code.format": LIMITS.textBytes,
  "text.batch": LIMITS.textBytes,
  "regex.test": 2 * MiB,
  "cron.expression": 4 * KiB,
  "json.diff": LIMITS.textBytes,
  "json.extract": LIMITS.textBytes,
  "json.entity": LIMITS.textBytes,
  "table.compare": LIMITS.textBytes,
  "url.parse": 256 * KiB,
  "curl.convert": 2 * MiB,
  "log.view": LIMITS.textBytes,
  "sql.restore": LIMITS.textBytes,
  "data.mask": 2 * MiB,
});

const encoder = new TextEncoder();
export function byteLength(text) {
  if (typeof text !== "string") throw diagnostic("UNSUPPORTED_TYPE");
  return encoder.encode(text).byteLength;
}

export function diagnostic(code) {
  return Object.assign(new Error(code), { code });
}

export function inputLimit(tool) {
  const id = typeof tool === "string" ? tool : tool?.id;
  const configured = typeof tool === "object" ? tool?.maxInputBytes : undefined;
  const budget = Object.hasOwn(INPUT_BYTES, id) ? INPUT_BYTES[id] : 0;
  return Math.min(budget, configured ?? budget);
}

// 替换某一栏时传替换后的值和所有保留栏，绝不按每栏各算一份额度。
export function assertInputBudget(tool, ...texts) {
  const limit = inputLimit(tool);
  if (!limit || !texts.length) throw diagnostic("UNSUPPORTED_TYPE");
  let bytes = 0;
  for (const text of texts) {
    if (text?.length > limit - bytes || (bytes += byteLength(text)) > limit) {
      throw diagnostic("LIMIT_EXCEEDED");
    }
  }
  return bytes;
}
