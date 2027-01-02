// SPDX-License-Identifier: GPL-3.0-or-later
import { pixelBudget } from "./budget.js";
function maskRects(masks, crop, width, height) {
  const result = [];
  for (const { x, y, width: w, height: h } of masks) {
    const left = Math.max(0, x - crop.x), top = Math.max(0, y - crop.y);
    const right = Math.min(crop.width, x + w - crop.x),
      bottom = Math.min(crop.height, y + h - crop.y);
    if (right <= left || bottom <= top) continue;
    const l = Math.floor(left * width / crop.width), t = Math.floor(top * height / crop.height);
    result.push([
      l,
      t,
      Math.ceil(right * width / crop.width) - l,
      Math.ceil(bottom * height / crop.height) - t,
    ]);
  }
  return result;
}

// 直接写入不透明像素，绕开标注回调可能遗留的裁切区、变换和透明度。
// 一次至多写 32 行，同一份缓冲复用到该矩形结束。
export function writeMasks(masks, crop, width, height, write) {
  for (const [x, y, w, h] of maskRects(masks, crop, width, height)) {
    const rows = Math.min(32, h);
    const release = pixelBudget.reserve(w, rows);
    try {
      const block = new ImageData(w, rows);
      for (let i = 3; i < block.data.length; i += 4) block.data[i] = 255;
      for (let offset = 0; offset < h; offset += rows) {
        write(block, x, y + offset, Math.min(rows, h - offset));
      }
    } finally {
      release();
    }
  }
}
