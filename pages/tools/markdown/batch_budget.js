// SPDX-License-Identifier: GPL-3.0-or-later
export const BATCH_DOCUMENT_LIMIT = 16 * 1024 * 1024;

// 同一内容在源码与片段中有两份表示；附件目标也在内存中，按较保守的体积计入。
export function batchDocumentBytes(result, snapshot, targets) {
  const encoder = new TextEncoder();
  return Math.max(
    encoder.encode(result.markdown).byteLength,
    encoder.encode(JSON.stringify(result.parts)).byteLength,
  ) + encoder.encode(JSON.stringify({ assets: snapshot.assets, targets })).byteLength;
}

export function exceedsBatchBudget(total, previous, next) {
  return total - previous + next > BATCH_DOCUMENT_LIMIT;
}
