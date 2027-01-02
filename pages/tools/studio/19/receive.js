// SPDX-License-Identifier: GPL-3.0-or-later
import { decodeMerged, runImageTask } from "../shared/image/index.js";
import { diagnostic } from "../shared/limits.js";

function decode(slice, signal) {
  return runImageTask((signal) => decodeMerged(slice, { signal }), { signal });
}

// W 在准备阶段克隆片段，提交使用原片段。仅将私有令牌交回 W，不交出画布。
export function receiver(ctx, inspect, install, load = decode) {
  const used = new Set();
  let pending;
  function valid(s, o) {
    const state = inspect();
    return !state.busy && ctx.isCurrent() && !ctx.signal.aborted &&
      ctx.canHandoff("page.capture") &&
      ctx.canHandoff("color.pick") && o?.signal && !o.signal.aborted &&
      o.mode === "replace" && o.slot === "input" && typeof o.transferId === "string" &&
      o.transferId &&
      !used.has(o.transferId) && state.revision === o.targetRevision &&
      state.selectionRevision === o.selectionRevision &&
      s?.kind === "image" && s.sourceTool === "page.capture" && s.merged === true &&
      s.slot === "input" && s.data instanceof Blob && s.data.type === "image/png" &&
      [s.sourceRevision, s.selectionRevision, s.version].every((v) =>
        Number.isSafeInteger(v) && v >= 0
      );
  }
  function identity(s, o) {
    return JSON.stringify([
      o.transferId,
      o.targetRevision,
      o.selectionRevision,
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
    pending?.drop();
  }
  async function prepareInput(s, o) {
    if (pending || !valid(s, o)) throw diagnostic("TARGET_CHANGED");
    const job = new AbortController();
    const signal = o.signal;
    const entry = pending = { token: {}, key: identity(s, o), signal, drop };
    function drop() {
      if (pending !== entry) return;
      pending = null;
      signal.removeEventListener("abort", drop);
      ctx.signal.removeEventListener("abort", drop);
      job.abort();
      entry.frame?.close();
    }
    signal.addEventListener("abort", drop, { once: true });
    ctx.signal.addEventListener("abort", drop, { once: true });
    try {
      const frame = await load(s, job.signal);
      if (job.signal.aborted) {
        frame.close();
        throw diagnostic("CANCELLED");
      }
      entry.frame = frame;
      if (!valid(s, o) || entry.key !== identity(s, o)) throw diagnostic("TARGET_CHANGED");
      return entry.token;
    } catch (error) {
      drop();
      throw error;
    }
  }
  function acceptInput(s, o) {
    const entry = pending;
    if (!entry) return false;
    try {
      if (
        !entry.frame || o?.prepared !== entry.token || o.signal !== entry.signal || !valid(s, o) ||
        entry.key !== identity(s, o)
      ) return false;
      install(entry.frame, "Shot");
      entry.frame = null;
      used.add(o.transferId);
      return true;
    } finally {
      entry.drop();
    }
  }
  return { prepareInput, acceptInput, cancel };
}
