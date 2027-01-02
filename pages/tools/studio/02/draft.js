// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { validId } from "../shared/handoff/protocol.js";
import { assertInputBudget } from "../shared/limits.js";

// 只在内存历史的首位记录受控样例标志。编辑器、导出和 Worker 永远只接收正文。
// 撤销不恢复请求对象，回到样例时仍需从 11 重新生成，避免把任意改稿路由到通用代码。
export function createDraft() {
  const h = createHistory({ text: "0", start: 1, end: 1 });
  const decode = (v) =>
    v &&
    ({ text: v.text.slice(1), start: v.start - 1, end: v.end - 1, controlled: v.text[0] === "1" });
  return {
    get value() {
      return decode(h.value);
    },
    get dirty() {
      return h.dirty;
    },
    get canUndo() {
      return h.canUndo;
    },
    get canRedo() {
      return h.canRedo;
    },
    setSelection(a, b) {
      h.setSelection(a + 1, b + 1);
    },
    push({ text, start, end }, merge = false, controlled = h.value.text[0] === "1") {
      assertInputBudget("code.format", text);
      h.push({ text: (controlled ? "1" : "0") + text, start: start + 1, end: end + 1 }, { merge });
    },
    undo: () => decode(h.undo()),
    redo: () => decode(h.redo()),
  };
}
export function checkTarget(state, options) {
  if (
    options.signal?.aborted ||
    options.targetRevision != null && options.targetRevision !== state.revision ||
    options.selectionRevision != null && options.selectionRevision !== state.selectionRevision
  ) return "TARGET_CHANGED";
  if (
    state.occupied &&
    (options.mode !== "replace" || !validId(options.transferId) ||
      options.targetRevision !== state.revision ||
      options.selectionRevision !== state.selectionRevision)
  ) return "TARGET_DIRTY";
  if (options.slot && options.slot !== "input" || options.mode && options.mode !== "replace") {
    return "UNSUPPORTED_TYPE";
  }
}
