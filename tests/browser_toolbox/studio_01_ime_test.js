// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { verifyIME } from "../../scripts/studio_tests/01/bulk.js";

// 独立构造观察记录，不向页面派发事件。
function sample(path) {
  const trace = [["ime", "compositionstart", null, 0, true, null, true, false, true]];
  for (const [phase, size] of [["ime", 3], ["commit", 1]]) {
    trace.push([phase, "compositionupdate", null, size, true, null, true, false, true]);
    for (const type of ["beforeinput", "input"]) {
      trace.push([phase, type, "insertCompositionText", size, true, true, false, false, true]);
    }
  }
  trace.push(["commit", "compositionend", null, 1, false, null, true, false, true]);
  if (path === "tab") trace.push(["commit", "blur", null, null, true, null, false, false, true]);
  return { path, trace, committed: true, matches: trace.map(() => true) };
}

const verify = ([editor, ...controls]) =>
  verifyIME({ equal: assert.deepStrictEqual }, editor, controls);
const samples = () => ["editor", "commit", "tab"].map(sample);

Deno.test("01 仅完整原生双路径与编辑器同序提交通过，拒绝共同缺失与路径替换", () => {
  verify(samples());
  const data = samples();
  for (const item of data) item.trace.pop();
  assert.throws(() => verify(data), assert.AssertionError);
  assert.throws(() => verify(samples().slice(0, 2)), assert.AssertionError);
  assert.throws(() => verify([...samples().slice(0, 2), sample("commit")]), assert.AssertionError);
});

for (const [index, { path, trace }] of samples().entries()) {
  Deno.test("01 " + path + " 逐项拒绝缺失、重复、错序、伪造标志、长度及结果错误", () => {
    const reject = (change) => {
      const data = samples();
      change(data[index]);
      assert.throws(() => verify(data), assert.AssertionError);
    };
    reject((item) => item.committed = false);
    for (const i of trace.keys()) {
      reject((item) => item.trace.splice(i, 1));
      reject((item) => item.trace.splice(i, 0, item.trace[i]));
      reject((item) => item.trace[i][4] = !item.trace[i][4]);
      reject((item) => item.trace[i][3] = 99);
      reject((item) => item.matches[i] = false);
      if (i) reject((item) => item.trace.splice(i - 1, 2, item.trace[i], item.trace[i - 1]));
    }
  });
}
