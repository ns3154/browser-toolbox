// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic } from "../shared/limits.js";
import { decodeMerged, runImageTask } from "../shared/image/index.js";

// 预备期仅持有临时画布。事务层会克隆 Blob，凭事务信号、编号和版本绑定两次调用。
export function receiver(ctx, inspect, commit) {
  const pending = new Map(), receipts = new Set();
  function valid(s, o) {
    const state = inspect();
    return ctx.isCurrent() && ctx.canHandoff("page.capture") && ctx.canHandoff("image.ocr") &&
      !ctx.signal.aborted && o?.signal && !o.signal.aborted &&
      o.mode === "replace" && o.slot === "input" && typeof o.transferId === "string" &&
      o.transferId.length > 0 &&
      !receipts.has(o.transferId) && o.targetRevision === state.revision &&
      o.selectionRevision === state.selectionRevision &&
      s?.sourceTool === "page.capture" && s.kind === "image" && s.slot === "input" &&
      s.merged === true &&
      s.data instanceof Blob && s.data.type === "image/png" &&
      [s.sourceRevision, s.selectionRevision, s.version].every((v) =>
        Number.isSafeInteger(v) && v >= 0
      );
  }
  function identity(s) {
    return JSON.stringify([
      s.sourceRevision,
      s.selectionRevision,
      s.version,
      s.width,
      s.height,
      s.data.size,
      s.originLabel,
    ]);
  }
  function cancel() {
    for (const entry of pending.values()) entry.drop();
  }
  async function prepareInput(s, o) {
    if (!valid(s, o) || pending.has(o.transferId)) throw diagnostic("TARGET_CHANGED");
    const id = o.transferId, token = {}, life = new AbortController(), key = identity(s);
    const signal = AbortSignal.any([ctx.signal, o.signal, life.signal]);
    const entry = { token, key, signal: o.signal, drop };
    function drop() {
      if (pending.get(id) !== entry) return;
      pending.delete(id);
      signal.removeEventListener("abort", drop);
      life.abort();
      entry.image?.close();
    }
    pending.set(id, entry);
    signal.addEventListener("abort", drop, { once: true });
    try {
      const image = await runImageTask((signal) => decodeMerged(s, { signal }), { signal });
      if (signal.aborted || o.transferId !== id || !valid(s, o) || identity(s) !== key) {
        image.close();
        throw diagnostic("TARGET_CHANGED");
      }
      entry.image = image;
      return token;
    } catch (error) {
      drop();
      throw error;
    }
  }
  function acceptInput(s, o) {
    const entry = pending.get(o?.transferId);
    if (!entry) {
      for (const item of pending.values()) if (item.token === o?.prepared) item.drop();
      return false;
    }
    try {
      if (
        !entry.image || entry.token !== o.prepared || entry.signal !== o.signal || !valid(s, o) ||
        entry.key !== identity(s)
      ) return false;
      const image = entry.image;
      image.merged = true;
      image.label = s.originLabel;
      // 提交在同一调用栈内完成，提交失败时仍由本事务归还画布。
      entry.image = null;
      entry.drop();
      try {
        commit(image);
      } catch (error) {
        image.close();
        throw error;
      }
      receipts.add(o.transferId);
      return true;
    } finally {
      if (pending.get(o.transferId) === entry) entry.drop();
    }
  }
  return { prepareInput, acceptInput, cancel };
}
