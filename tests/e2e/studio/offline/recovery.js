// SPDX-License-Identifier: GPL-3.0-or-later
// 只对专项的临时副本替换一个有效编码字符，保留长度和随包摘要。
export function damagedSource(source) {
  const changed = source.replace(
    /(export const MODEL_DATA\s*=\s*`\s*)([A-Za-z0-9+/])/,
    (_, prefix, first) => prefix + (first === "A" ? "B" : "A"),
  );
  if (changed === source) throw new Error("未定位模型数据");
  return changed;
}

// 两项峰值可能发生在不同时间，合计必须来自同一次读取。
export function peaks(samples) {
  if (
    !samples.length ||
    samples.some(({ usedSize, backingStorageSize }) =>
      !Number.isSafeInteger(usedSize) || usedSize <= 0 ||
      !Number.isSafeInteger(backingStorageSize) || backingStorageSize < 0
    )
  ) throw new Error("线程采样缺失或无效");
  const peak = (read) => samples.reduce((max, row) => Math.max(max, read(row)), 0);
  return {
    count: samples.length,
    heapBytes: peak((s) => s.usedSize),
    backingBytes: peak((s) => s.backingStorageSize),
    simultaneousBytes: peak((s) => s.usedSize + s.backingStorageSize),
  };
}
