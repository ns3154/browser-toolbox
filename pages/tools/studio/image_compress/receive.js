// SPDX-License-Identifier: GPL-3.0-or-later
import { checkBatch, decodeMerged, runImageTask } from "../shared/image/index.js";

// B 为准备阶段克隆输入，提交时仅消费此处已复验的不可变 Blob。
export function receiver(ctx, state, commit, decode = decodeMerged, run = runImageTask) {
  const pending = new Map(), receipts = new Set();
  let life = new AbortController();
  function valid(s, o) {
    const now = state();
    return ctx.isCurrent() && ctx.canHandoff("image.compress") && ctx.canHandoff("page.capture") &&
      !!o?.signal && s?.slot === "input" &&
      [s.version, s.sourceRevision, s.selectionRevision].every((v) =>
        Number.isSafeInteger(v) && v >= 0
      ) &&
      typeof o.transferId === "string" && !receipts.has(o.transferId) && !ctx.signal.aborted &&
      !o.signal.aborted &&
      s.kind === "image" && s.merged === true && s.sourceTool === "page.capture" &&
      s.data instanceof Blob && s.data.type === "image/png" && o.slot === "input" &&
      Boolean(o.transferId) && ["replace", "append"].includes(o.mode) &&
      now.revision === o.targetRevision && now.selectionRevision === o.selectionRevision;
  }
  async function prepareInput(s, o) {
    if (!valid(s, o) || [...pending.values()].some((p) => p.o.transferId === o.transferId)) {
      return false;
    }
    checkBatch([...(o.mode === "append" ? state().blobs : []), s.data]);
    const signal = AbortSignal.any([o.signal, ctx.signal, life.signal]);
    s = { ...s };
    o = { ...o };
    const picture = await run((sig) => decode(s, { signal: sig }), { signal });
    const token = {};
    function release() {
      if (pending.delete(token)) {
        signal.removeEventListener("abort", release);
        picture.close();
      }
    }
    pending.set(token, { s, o: { ...o }, release });
    signal.addEventListener("abort", release, { once: true });
    if (signal.aborted || !valid(s, o)) {
      release();
      return false;
    }
    return token;
  }
  function acceptInput(s, o) {
    const p = pending.get(o?.prepared);
    if (!p) return false;
    // 视图只保留已验证字节，解码画布在提交或拒绝时立即归还。
    p.release();
    if (
      !valid(s, o) ||
      !["transferId", "slot", "mode", "signal", "selectionRevision", "targetRevision"].every((k) =>
        p.o[k] === o[k]
      ) ||
      !["version", "width", "height", "sourceTool", "sourceRevision", "selectionRevision", "slot"]
        .every((k) => p.s[k] === s[k]) ||
      s.data.size !== p.s.data.size
    ) return false;
    if (!commit(p.s, o.mode)) return false;
    receipts.add(o.transferId);
    return true;
  }
  return {
    prepareInput,
    acceptInput,
    releasePending() {
      life.abort();
      life = new AbortController();
      for (const p of pending.values()) p.release();
    },
  };
}
