// SPDX-License-Identifier: GPL-3.0-or-later
import { check, dimensions, MAX_PNG } from "../../../pages/tools/studio/shared/page/wire.js";
let queue = Promise.resolve(), last = -Infinity;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const geometry = (m) => [m.width, m.height, m.viewWidth, m.viewHeight, m.total, m.dpr];
// 仅比对当前视口状态或帧几何，避免屏外懒加载导致 scrollHeight 微增时误中止。
const viewState = (m) => [m.width, m.height, m.viewWidth, m.viewHeight, m.dpr, m.x, m.y, m.region];
const frameGeometry = (m) => [m.width, m.height, m.viewWidth, m.viewHeight, m.dpr];
const pixels = 16 * 1024 * 1024;
const overlap = 12;
// 保留帧解码、输出副本、接缝和编码的工作空间，限制两份同尺寸画布。
export function rowBudget(w, framePixels) {
  const available = 192 * 1024 * 1024 - 8 * 1024 * 1024 - 4 * framePixels;
  return Math.min(8000, Math.floor(pixels / w), Math.floor(available / (8 * w)));
}
export function placement(m, width, height, scope, start = 0) {
  const rx = width / m.width, ry = height / m.height;
  check(rx > 0 && ry > 0 && Math.abs(rx - ry) < 0.03, "SOURCE_CHANGED");
  // 容纳 Retina 与非整数缩放（90%/110%/125%）下的取整误差，仍拦截真实视口错配。
  // DPR 仅用来核验，裁剪始终按实际帧换算，含滚动条的整帧不能拿正文宽度来比。
  const { dpr } = m;
  const matches = (css, actual) => Math.abs(css * dpr - actual) <= Math.max(2, Math.ceil(dpr) + 2);
  check(
    Number.isFinite(dpr) && dpr > 0 && matches(m.width, width) && matches(m.height, height),
    "SOURCE_CHANGED",
  );
  if (scope === "full") {
    const w = Math.round(m.viewWidth * rx), total = Math.round(m.total * ry);
    const h = Math.min(rowBudget(w, width * height), total - start);
    check(w > 0 && w <= 8192 && h > 0 && Number.isSafeInteger(total), "LIMIT_EXCEEDED");
    return { w, h, total, rx, ry };
  }
  const r = scope === "region" ? m.region : { x: 0, y: 0, width: m.width, height: m.height };
  const x = Math.floor(r.x * width / m.width), y = Math.floor(r.y * height / m.height);
  // 先乘后除，避免边缘 766 × (957 / 766) 向上取整到 958。
  const right = r.x + r.width, bottom = r.y + r.height;
  const w = Math.ceil(right * width / m.width) - x;
  const h = Math.ceil(bottom * height / m.height) - y;
  check(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height, "SOURCE_CHANGED");
  check(
    w <= 8192 && h <= 8192 && w * h <= pixels && (width * height + w * h) * 4 <= 192 * 1024 * 1024,
    "LIMIT_EXCEEDED",
  );
  return { x, y, w, h, total: h, rx, ry };
}
async function grab(api, ref, call, verify, expected) {
  // 所有窗口共享调用间隔，并在进入队列后重新核实身份。
  const grabOne = async () => {
    await pause(Math.max(0, 555 - (performance.now() - last)));
    const before = await call("hide");
    check(same(viewState(expected), viewState(before)), "SOURCE_CHANGED");
    await verify();
    last = performance.now();
    const uri = await api.tabs.captureVisibleTab(ref.windowId, { format: "png" });
    await verify();
    check(same(viewState(await call("show")), viewState(before)), "SOURCE_CHANGED");
    check(
      uri.startsWith("data:image/png;base64,") && uri.length <= MAX_PNG * 4 / 3 + 32,
      "LIMIT_EXCEEDED",
    );
    const bytes = Uint8Array.from(atob(uri.slice(22)), (c) => c.charCodeAt(0));
    dimensions(bytes);
    return await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  };
  const pending = queue.then(grabOne);
  queue = pending.then(() => {}, () => {});
  return await pending;
}
function seam(ctx, rows, w) {
  return ctx.getImageData(0, rows - overlap, w, overlap).data;
}
export function compare(bitmap, offset, w, previous) {
  check(offset >= overlap && previous.length === w * overlap * 4, "SOURCE_CHANGED");
  const scratch = new OffscreenCanvas(w, overlap);
  try {
    const ctx = scratch.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, offset - overlap, w, overlap, 0, 0, w, overlap);
    const current = seam(ctx, overlap, w);
    const maxMismatch = Math.floor(w * overlap * 0.02);
    let mismatch = 0;
    // 允许抗锯齿级微差（四通道最大差 <= 4）及不超过 2% 的局部动态像素。
    for (let i = 0; i < current.length; i += 4) {
      if (
        Math.abs(current[i] - previous[i]) > 4 ||
        Math.abs(current[i + 1] - previous[i + 1]) > 4 ||
        Math.abs(current[i + 2] - previous[i + 2]) > 4 ||
        Math.abs(current[i + 3] - previous[i + 3]) > 4
      ) {
        mismatch++;
        check(mismatch <= maxMismatch, "SOURCE_CHANGED");
      }
    }
  } finally {
    scratch.width = scratch.height = 0;
  }
}

export async function captureScreen({ api, ref, scope, call, verify, progress, resume }) {
  const base = await call("measure"), full = scope === "full";
  const start = resume?.endRow || 0;
  if (resume) check(same(geometry(base), resume.geometry), "SOURCE_CHANGED");
  let rows = 0, canvas, ctx, p, code;
  try {
    try {
      do {
        const target = start + rows;
        const y = target
          ? Math.max(
            0,
            Math.floor((target - overlap) / (p?.ry || resume.ry)) - 2 - Math.ceil(base.head || 0),
          )
          : 0;
        const m = await call("move", { y });
        // 长页允许按计划滚动及屏外高度增高（缩短坍塌仍中止）；单帧须保留测量时的位置与选区。
        check(
          full
            ? same(frameGeometry(m), frameGeometry(base)) && m.x === 0 && m.total >= base.total
            : same(viewState(m), viewState(base)),
          "SOURCE_CHANGED",
        );
        const bitmap = await grab(api, ref, call, verify, m);
        try {
          await verify();
          // 长页帧尺寸计算沿用起始 total，避免下方懒加载导致 p 与 next 不一致。
          const next = placement(
            full ? { ...m, total: base.total } : m,
            bitmap.width,
            bitmap.height,
            scope,
            start,
          );
          if (!p) {
            p = next;
            if (resume) check(p.ry === resume.ry && p.w === resume.w, "SOURCE_CHANGED");
            canvas = new OffscreenCanvas(p.w, p.h);
            ctx = canvas.getContext("2d", { willReadFrequently: true });
            check(ctx, "LIMIT_EXCEEDED");
          }
          check(same(p, next), "SOURCE_CHANGED");
          if (!full) {
            ctx.drawImage(bitmap, p.x, p.y, p.w, p.h, 0, 0, p.w, p.h);
            rows = p.h;
            break;
          }
          const offset = target - Math.round(m.y * p.ry);
          const count = Math.min(p.h - rows, Math.floor(m.viewHeight * p.ry) - offset);
          check(offset >= 0 && count > 0 && offset + count <= bitmap.height, "SOURCE_CHANGED");
          if (target) {
            check(
              m.y > 0 && Math.abs(m.y - Math.min(y, m.total - m.viewHeight)) <= 1,
              "SOURCE_CHANGED",
            );
            check(rows === 0 || rows >= overlap, "SOURCE_CHANGED");
            compare(bitmap, offset, p.w, rows ? seam(ctx, rows, p.w) : resume.seam);
          }
          ctx.drawImage(bitmap, 0, offset, p.w, count, 0, rows, p.w, count);
          rows += count;
          progress({ endRow: start + rows, totalRows: p.total });
          if (m.wide || m.limited) {
            code = "RESTRICTED_PAGE";
            break;
          }
        } finally {
          bitmap.close();
        }
      } while (rows < p.h);
    } catch (e) {
      // 主动停止不生成替换稿，即使先前已经拼好若干行。
      if (!rows || e?.code === "CANCELLED") throw e;
      code = typeof e.code === "string" ? e.code : "SOURCE_CHANGED";
    }
    // 高噪声长图可能先碰到 PNG 字节限制。缩短到安全行数，继续沿用真实接缝。
    let encoded;
    if (full && rows === p.h) {
      encoded = await canvas.convertToBlob({ type: "image/png" });
      if (encoded.size > MAX_PNG) {
        rows = Math.min(rows - 1, Math.floor((MAX_PNG - 1048576) / (4 * p.w + 1)));
        encoded = null;
      }
    }
    const endRow = start + rows, remaining = p.total - endRow;
    const boundary = remaining && !code && rows >= overlap
      ? { geometry: geometry(base), seam: seam(ctx, rows, p.w), endRow, w: p.w, ry: p.ry }
      : null;
    let output = canvas;
    if (rows !== p.h) {
      output = new OffscreenCanvas(p.w, rows);
      output.getContext("2d").drawImage(canvas, 0, 0);
    }
    try {
      const blob = encoded || await output.convertToBlob({ type: "image/png" });
      check(blob.size <= MAX_PNG, "LIMIT_EXCEEDED");
      return {
        bytes: new Uint8Array(await blob.arrayBuffer()),
        boundary,
        meta: {
          complete: !remaining && !code,
          startRow: start + 1,
          endRow,
          totalRows: p.total,
          remaining,
          code: code || (remaining ? "LIMIT_EXCEEDED" : undefined),
        },
      };
    } finally {
      output.width = output.height = 0;
    }
  } finally {
    if (canvas) canvas.width = canvas.height = 0;
  }
}
