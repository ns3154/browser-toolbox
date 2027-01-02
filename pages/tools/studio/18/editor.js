// SPDX-License-Identifier: GPL-3.0-or-later
import { pixelBudget, pixelRect } from "../shared/image/index.js";

function requireState(ok, code = "INVALID_INPUT") {
  if (!ok) throw Object.assign(new Error(code), { code });
}

// 分段单独编辑。边界按原网页的绝对像素计数，裁剪不能改变续截位置。
export function checkPart(result, previous) {
  const {
    width,
    height,
    startRow,
    endRow,
    totalRows,
    remaining,
    complete,
    sourceId,
    resumeId,
    code,
  } = result;
  requireState(
    [width, height, startRow, endRow, totalRows, remaining].every(Number.isSafeInteger) &&
      width > 0 && height > 0 && startRow === (previous ? previous.endRow + 1 : 1) &&
      endRow === startRow + height - 1 && totalRows - endRow === remaining && remaining >= 0 &&
      typeof complete === "boolean" && (!complete || (!remaining && !code)) &&
      typeof sourceId === "string" && sourceId &&
      (!resumeId || (typeof resumeId === "string" && remaining > 0)) &&
      (!previous ||
        (sourceId === previous.sourceId && previous.totalRows === totalRows &&
          previous.width === width)),
    "SOURCE_CHANGED",
  );
  return {
    width,
    height,
    startRow,
    endRow,
    totalRows,
    remaining,
    complete,
    sourceId,
    resumeId,
    code,
  };
}

export function blank({ width, height }) {
  return { crop: { x: 0, y: 0, width, height }, ops: [] };
}
export function change(state, kind, selection, text = "", direction = {}) {
  const { crop, ops } = state;
  const r = pixelRect(selection, crop);
  r.x += crop.x;
  r.y += crop.y;
  if (kind === "crop") return { crop: r, ops };
  requireState(["mask", "text", "arrow", "box", "blur"].includes(kind));
  requireState(
    ops.length < 500 && (kind !== "blur" || ops.filter((o) => o.kind === "blur").length < 24),
    "LIMIT_EXCEEDED",
  );
  if (kind === "text") requireState(text.trim() && text.length <= 256);
  return {
    crop,
    ops: [...ops, {
      kind,
      r,
      text: kind === "text" ? text : "",
      left: !!direction.left,
      up: !!direction.up,
    }],
  };
}
export function visibleMasks({ crop, ops }) {
  return ops.filter(({ kind, r }) =>
    kind === "mask" && r.x < crop.x + crop.width && r.y < crop.y + crop.height &&
    r.x + r.width > crop.x && r.y + r.height > crop.y
  ).map((o) => o.r);
}

function blur(ctx, { x, y, width, height }) {
  requireState("filter" in ctx, "IMAGE_UNAVAILABLE");
  // 从已遮盖的输出画布读取，避免模糊将被遮盖的像素扩散到边缘。
  const { canvas } = ctx;
  const release = pixelBudget.reserve(canvas.width, canvas.height);
  try {
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();
    const scale = ctx.getTransform().a;
    ctx.resetTransform();
    ctx.filter = "blur(" + Math.max(1, 8 * scale) + "px)";
    ctx.drawImage(canvas, 0, 0);
  } finally {
    release();
  }
}
export function drawMarks(ctx, ops) {
  for (const { kind, r, text, left, up } of ops) {
    if (kind === "mask") continue;
    const { x, y, width: w, height: h } = r;
    ctx.save();
    try {
      ctx.strokeStyle = ctx.fillStyle = "#be123c";
      ctx.lineWidth = 3;
      ctx.lineJoin = ctx.lineCap = "round";
      if (kind === "blur") blur(ctx, r);
      if (kind === "text") {
        ctx.font = "bold " + Math.min(h, 64) + "px sans-serif";
        ctx.textBaseline = "top";
        ctx.fillText(text, x, y, w);
      }
      if (kind === "box") ctx.strokeRect(x, y, w, h);
      if (kind === "arrow") {
        const ax = left ? x + w : x,
          ay = up ? y + h : y,
          bx = left ? x : x + w,
          by = up ? y : y + h;
        const angle = Math.atan2(by - ay, bx - ax);
        const size = Math.min(16, Math.hypot(w, h) * 0.5);
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        for (const d of [-0.48, 0.48]) {
          ctx.moveTo(bx, by);
          ctx.lineTo(bx - size * Math.cos(angle + d), by - size * Math.sin(angle + d));
        }
        ctx.stroke();
      }
    } finally {
      ctx.restore();
    }
  }
}
export function outputOptions(state) {
  return { crop: state.crop, masks: visibleMasks(state), draw: (ctx) => drawMarks(ctx, state.ops) };
}

export function transition(history, action, next) {
  const { past, present, future } = history;
  if (action === "undo") {
    requireState(past.length);
    return { past: past.slice(0, -1), present: past.at(-1), future: [present, ...future] };
  }
  if (action === "redo") {
    requireState(future.length);
    return { past: [...past, present], present: future[0], future: future.slice(1) };
  }
  requireState(next);
  return { past: [...past.slice(-99), present], present: next, future: [] };
}
