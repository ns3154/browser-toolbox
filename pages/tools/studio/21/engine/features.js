// SPDX-License-Identifier: GPL-3.0-or-later
// 训练与推理共用同一套归一化。每格统计四个方向的边缘能量和墨量，丢弃轮廓和原像素。
const CELLS = 8;
const SIDE = CELLS * 4;
const STRIDE = SIDE + 2;
export const BINS = 5;
export const BLOCKS = CELLS * CELLS;

function pool(target, offset, weight, horizontal, diagonal, vertical, other, ink) {
  target[offset] += weight * horizontal;
  target[offset + 1] += weight * diagonal;
  target[offset + 2] += weight * vertical;
  target[offset + 3] += weight * other;
  target[offset + 4] += weight * ink;
}

// 紧边界拉伸只用于比较笔画，宽高比和行内基线单独参与打分。
export function describe(ink, stride, { x, y, width, height }) {
  const sample = new Float32Array(STRIDE * STRIDE);
  const vector = new Float32Array(BLOCKS * BINS);
  for (let v = 0; v < SIDE; v++) {
    const row = Math.min(height - 1, Math.max(0, (v + 0.5) * height / SIDE - 0.5));
    const y0 = y + Math.floor(row);
    const y1 = Math.min(y + height - 1, y0 + 1);
    const fy = row % 1;
    for (let u = 0; u < SIDE; u++) {
      const col = Math.min(width - 1, Math.max(0, (u + 0.5) * width / SIDE - 0.5));
      const x0 = x + Math.floor(col);
      const x1 = Math.min(x + width - 1, x0 + 1);
      const fx = col % 1;
      const a = ink[y0 * stride + x0] * (1 - fx) + ink[y0 * stride + x1] * fx;
      const b = ink[y1 * stride + x0] * (1 - fx) + ink[y1 * stride + x1] * fx;
      sample[(v + 1) * STRIDE + u + 1] = (a * (1 - fy) + b * fy) / 255;
    }
  }
  for (let v = 0; v < SIDE; v++) {
    const row = Math.max(0, Math.min(CELLS - 1, (v - 1.5) / 4));
    const fy = row % 1;
    for (let u = 0; u < SIDE; u++) {
      const col = Math.max(0, Math.min(CELLS - 1, (u - 1.5) / 4));
      const fx = col % 1;
      const i = (v + 1) * STRIDE + u + 1;
      const dx = sample[i + 1] - sample[i - 1];
      const dy = sample[i + STRIDE] - sample[i - STRIDE];
      const d = Math.min(Math.abs(dx), Math.abs(dy));
      const a = Math.abs(dx) - d;
      const b = dx * dy > 0 ? d * Math.SQRT2 : 0;
      const c = Math.abs(dy) - d;
      const e = dx * dy < 0 ? d * Math.SQRT2 : 0;
      const value = sample[i];
      const j = (Math.floor(row) * CELLS + Math.floor(col)) * BINS;
      pool(vector, j, (1 - fx) * (1 - fy), a, b, c, e, value);
      if (fx) pool(vector, j + BINS, fx * (1 - fy), a, b, c, e, value);
      if (fy) pool(vector, j + CELLS * BINS, (1 - fx) * fy, a, b, c, e, value);
      if (fx && fy) pool(vector, j + (CELLS + 1) * BINS, fx * fy, a, b, c, e, value);
    }
  }
  // 平方根压缩减弱粗细差异，保留空白格和单笔画的区别。
  for (let i = 0; i < vector.length; i += BINS) {
    const sum = vector[i] + vector[i + 1] + vector[i + 2] + vector[i + 3];
    const scale = 1 / (sum + 2);
    for (let k = i; k < i + 4; k++) vector[k] = Math.sqrt(vector[k] * scale);
    vector[i + 4] = Math.sqrt(vector[i + 4] / 16) * 0.8;
  }
  return vector;
}
