// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { createHistory } from "../../../pages/tools/studio/shared/history.js";
import { createDraft } from "../../../pages/tools/studio/code_format/draft.js";
import { draft, output } from "../../../pages/tools/studio/image_ocr/document.js";

Deno.test("W3 差量保留前后选区方向，预算拒绝不改检查点和重做，重置清除方向", () => {
  const initial = { text: "abc", start: 0, end: 2, direction: "backward" };
  const after = { text: "axc", start: 1, end: 3, direction: "forward" };
  const h = createHistory(initial, { bytes: 2 });
  h.push(after);
  assert.deepEqual(h.undo(), initial);
  assert.throws(() => h.push({ text: "一" }), { code: "LIMIT_EXCEEDED" });
  assert.equal(h.dirty, false);
  assert.deepEqual(h.redo(), after);
  h.setSelection(0, 1, "backward");
  h.push({ text: "axcy", start: 4 }, { merge: true });
  assert.deepEqual(h.undo(), { text: "axc", start: 0, end: 1, direction: "backward" });
  h.setSelection(1, 1, "forward");
  assert.deepEqual(h.value, { text: "axc", start: 1, end: 1 });
  h.reset(initial);
  h.setSelection(0, 2);
  assert.deepEqual(h.value, { text: "abc", start: 0, end: 2 });
  assert.equal(h.retainedBytes, 0);
  assert.equal(h.canRedo, false);
});

Deno.test("W3 02 受控前缀、21 校正选段、07 和 11 无方向旧结构及合并", () => {
  const code = createDraft();
  code.push({ text: "abc", start: 0, end: 2 }, false, true);
  code.push({ text: "a", start: 1, end: 1 });
  assert.deepEqual(code.undo(), { text: "abc", start: 0, end: 2, controlled: true });
  const doc = draft(null, null, { text: "校正" });
  doc.history.setSelection(1, 2);
  doc.history.push({ text: "已校正" });
  assert.equal(output(doc.history.undo(), false), "正");
  for (const text of ['{"a":1}', "[{},[],false]"]) {
    const h = createHistory();
    h.push({ text, start: text.length });
    h.setSelection(0, 2);
    h.push({ text: text + "a", start: text.length + 1 }, { merge: true });
    h.push({ text: text + "ab", start: text.length + 2 }, { merge: true });
    assert.deepEqual(h.undo(), { text, start: 0, end: 2 });
    assert.deepEqual(h.redo(), { text: text + "ab", start: text.length + 2, end: text.length + 2 });
  }
});
