// SPDX-License-Identifier: GPL-3.0-or-later
import { dimensions, requireImage } from "./budget.js";
const clip = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
function validBox({ left, top, width, height }) {
  requireImage([left, top, width, height].every(Number.isFinite) && width > 0 && height > 0);
}
export function fitImage({ width, height }, box, { zoom = 1, panX = 0, panY = 0 } = {}) {
  dimensions(width, height);
  validBox(box);
  requireImage([zoom, panX, panY].every(Number.isFinite) && zoom > 0);
  const scale = Math.min(box.width / width, box.height / height) * zoom;
  const w = width * scale, h = height * scale;
  return {
    left: box.left + (box.width - w) / 2 + panX,
    top: box.top + (box.height - h) / 2 + panY,
    width: w,
    height: h,
  };
}

// 指针和显示框都使用 CSS 像素，不再乘设备比例。拖选允许抵达右下边界，采样不允许。
export function imagePoint({ width, height }, display, clientX, clientY, { clamp = false } = {}) {
  dimensions(width, height);
  validBox(display);
  requireImage(Number.isFinite(clientX) && Number.isFinite(clientY));
  const x = (clientX - display.left) / display.width * width,
    y = (clientY - display.top) / display.height * height;
  if (!clamp && (x < 0 || y < 0 || x >= width || y >= height)) return null;
  return { x: clip(x, 0, width), y: clip(y, 0, height) };
}

export function pixelRect({ x, y, width: w, height: h }, { width, height }) {
  dimensions(width, height);
  requireImage([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0);
  const left = Math.max(0, Math.floor(x)), top = Math.max(0, Math.floor(y));
  const right = Math.min(width, Math.ceil(x + w)), bottom = Math.min(height, Math.ceil(y + h));
  requireImage(right > left && bottom > top);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function selectionKey(rect, size, { key, shiftKey, altKey }) {
  if (key === "Escape") return null;
  const r = pixelRect(rect, size);
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) return r;
  const [pos, span] = key === "ArrowLeft" || key === "ArrowRight"
    ? ["x", "width"]
    : ["y", "height"];
  const delta = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
  const end = r[pos] + r[span];
  if (altKey) {
    r[pos] = clip(r[pos] + delta, 0, end - 1);
    r[span] = end - r[pos];
  } else if (shiftKey) r[span] = clip(r[span] + delta, 1, size[span] - r[pos]);
  else r[pos] = clip(r[pos] + delta, 0, size[span] - r[span]);
  return r;
}
