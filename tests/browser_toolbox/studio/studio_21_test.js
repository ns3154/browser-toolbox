// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  checkText,
  correction,
  differences,
  draft,
  lengthOf,
  output,
} from "../../../pages/tools/studio/image_ocr/document.js";
import { readPixels } from "../../../pages/tools/studio/image_ocr/engine/reader.js";
import { loadModel } from "../../../pages/tools/studio/image_ocr/engine/model.js";
import { samples, unpack } from "./studio_ocr_engine_pixels.js";

Deno.test("21 真模型与固定像素，四种语言模式，不经过替身", async () => {
  const match = await loadModel(), languages = new Set();
  for (const sample of samples) {
    const region = await unpack(sample);
    const result = readPixels({ ...region, language: sample.language }, match);
    assert.equal(result.text, sample.text);
    const doc = draft(null, null, result, sample.language);
    doc.history.push({ text: "手工修订" });
    assert.equal(doc.result.text, sample.text);
    assert.ok(result.lines[0].symbols[0].box);
    assert.equal(doc.history.undo().text, result.text);
    languages.add(sample.language);
  }
  assert.equal(languages.size, 4);
});
Deno.test("21 校正夹具、段落、代理对、选中与全文分别输出", () => {
  const text = "订单编号 ORD-1042\n订单金额 ¥ 120.00";
  const change = correction(text.replace("1042", "1O42"), text);
  assert.deepEqual(change, { before: "ORD-1O42", after: "ORD-1042", from: 10, to: 11 });
  assert.equal(lengthOf(text), 27);
  assert.equal(lengthOf("字🌏"), 2);
  const v = { text, start: 5, end: 13 };
  assert.equal(output(v, true), "ORD-1042");
  assert.equal(output(v, false, true), text);
  assert.equal(output(v, true, true), text.replace("\n", " "));
  assert.equal(output({ text: "a\nb\n \nc\n\nd" }, true), "a b\n \nc\n\nd");
  assert.throws(() => checkText("中".repeat(4 * 1024 * 1024)), /LIMIT_EXCEEDED/);
});
Deno.test("21 真模型，纯黑不透明遮盖区域与空白均无文本，损坏模型拒绝加载", async () => {
  const match = await loadModel();
  for (const shade of [0, 255]) {
    const data = new Uint8ClampedArray(469 * 45 * 4).fill(shade);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    const result = readPixels({ data, width: 469, height: 45, language: "mixed" }, match);
    assert.equal(result.text, "");
    assert.deepEqual(result.lines, []);
  }
  await assert.rejects(loadModel(""), /OCR_UNAVAILABLE/);
});
import { corrections } from "../../e2e/studio/21/correction.js";
import { ocr } from "../../e2e/studio/01/sample.js";
Deno.test("21 真实订单与设计夹具分段校正，和 00b 共用 27 码点", () => {
  assert.equal(lengthOf(ocr), 27);
  assert.equal(ocr.slice(5, 13), "ORD-1042");
  assert.deepEqual(corrections("订单编号 0RD-1042\n订单金额 ¥ 120.00", ocr), [{
    start: 5,
    end: 6,
    value: "O",
  }]);
  assert.deepEqual(corrections("订单编号 ORD-1O42\n订单金额 ¥ 120.00", ocr), [{
    start: 10,
    end: 11,
    value: "0",
  }]);
  for (
    const input of [
      ocr,
      ocr.replace(" ¥ ", "¥"),
      ocr.replace("1042", "1OO42"),
      ocr.replace("¥", "🌏"),
    ]
  ) {
    let result = input;
    for (const { start, end, value } of corrections(input, ocr)) {
      result = result.slice(0, start) + value + result.slice(end);
    }
    assert.equal(result, ocr);
  }
});

Deno.test("21 多处校正独立定位，兼容原摘要", () => {
  const a = "订单编号 0RD-1042\n订单金额 ¥ 120. 00";
  const b = "订单编号 ORD-1042\n订单金额 ¥ 120.00";
  assert.deepEqual(
    differences(a, b).map(({ before, after, from, to }) => [before, after, from, to]),
    [
      ["0RD-1042", "ORD-1042", 5, 6],
      ["120. 00", "120.00", 25, 25],
    ],
  );
  assert.equal(correction(a, b).after, "ORD-1042");
  assert.equal(correction(b, b), null);
});

Deno.test("21 增删、跨行粘贴、代理对、长稿和预算耗尽不误连", () => {
  const gap = "未改的段落\n".repeat(30000);
  const old = "😀" + gap + "123. 45", text = "😁" + gap + "123.45";
  const diff = differences(old, text);
  assert.deepEqual(diff.map(({ from, to }) => [from, to]), [[0, 2], [
    gap.length + 6,
    gap.length + 6,
  ]]);
  assert.equal(diff[0].before, "😀");
  assert.equal(diff[0].after, "😁");
  assert.equal(diff[1].before, "123. 45");
  assert.equal(diff[1].after, "123.45");
  assert.deepEqual(differences("甲乙丙", "甲🌏\n乙丙！").map(({ from, to }) => [from, to]), [
    [1, 4],
    [6, 7],
  ]);
  assert.deepEqual(differences("甲\n乙", "甲乙").map((d) => d.removed), ["\n"]);
  assert.equal(differences("A".repeat(500), "B".repeat(500)), null);
  const pasted = differences("甲乙", "甲" + "🌏".repeat(60000) + "乙");
  assert.equal(pasted[0].to, 120001);
  assert.equal(pasted[0].after, "🌏".repeat(60) + "…");
  assert.deepEqual(differences(text, text), []);
});
