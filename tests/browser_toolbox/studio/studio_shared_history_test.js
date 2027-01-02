// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { createHistory } from "../../../pages/tools/studio/shared/history.js";
import { assertInputBudget, LIMITS, MiB } from "../../../pages/tools/studio/shared/limits.js";

Deno.test("共享撤销容纳最大整稿替换，裁剪旧操作仍可还原选区和重做", () => {
  const first = { text: "a".repeat(10 * MiB), start: 24, end: 38 };
  const second = { text: "b".repeat(10 * MiB), start: 0, end: 0 };
  const h = createHistory({ text: "" });
  h.push(first);
  h.markSaved();
  h.push(second);
  assert.equal(h.dirty, true);
  assert.equal(LIMITS.historyBytes, 16 * MiB);
  const measured = [h.retainedBytes];
  assert.deepEqual(h.undo(), first);
  measured.push(h.retainedBytes);
  assert.equal(h.dirty, false);
  assert.equal(h.canUndo, false);
  assert.deepEqual(h.redo(), second);
  measured.push(h.retainedBytes);
  console.log("替换、撤销、重做后实际历史缓冲区字节", measured);
  assert.deepEqual(measured, [10 * MiB, 10 * MiB, 10 * MiB]);
});

Deno.test("单笔预算不足时，原文、选区、检查点和重做记录都保留", () => {
  const initial = { text: "甲", start: 0, end: 1 };
  const h = createHistory(initial, { bytes: 4 });
  h.push({ text: "a" });
  h.undo();
  assert.throws(() => h.push({ text: "乙乙" }), { code: "LIMIT_EXCEEDED" });
  assert.deepEqual(h.value, initial);
  assert.equal(h.dirty, false);
  assert.equal(h.redo().text, "a");
  h.push({ text: "ab", start: 2 }, { merge: true });
  h.push({ text: "abcde", start: 5 }, { merge: true });
  h.push({ text: "abcdef", start: 6 }, { merge: true });
  assert.equal(h.undo().text, "abcde");
});

Deno.test("两栏按 UTF-8 合计，整稿字节、表情和单栏边界", () => {
  const a = "a".repeat(LIMITS.textBytes - 4);
  assert.equal(assertInputBudget("json.diff", a, "🎨"), LIMITS.textBytes);
  assert.throws(() => assertInputBudget("text.batch", a, "🎨0"), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => assertInputBudget("regex.test", "a", "中".repeat(700000)), {
    code: "LIMIT_EXCEEDED",
  });
  assert.throws(() => assertInputBudget("page.read", "a"), { code: "UNSUPPORTED_TYPE" });
  assert.equal(assertInputBudget("markdown.edit", "甲"), 3);
});

Deno.test("代理对被差量分开和首字符为 BOM 时仍可准确重做，最多一百步", () => {
  const h = createHistory({ text: "🔥" });
  h.push({ text: "🔍" });
  assert.equal(h.undo().text, "🔥");
  assert.equal(h.redo().text, "🔍");
  h.reset({ text: "\uFEFF原稿" });
  h.push({ text: "" });
  assert.equal(h.undo().text, "\uFEFF原稿");
  for (let n = 0; n < 105; n++) h.push({ text: String(n) });
  for (let i = 0; i < 100; i++) assert.ok(h.undo());
  assert.equal(h.value.text, "4");
  assert.equal(h.undo(), null);
});
