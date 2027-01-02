// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { columnScroll } from "../../../pages/tools/studio/markdown_edit/view.js";
import { mount } from "../../../pages/tools/studio/markdown_edit/index.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";

// 仅验证组件的事件分支，原生输入和剪贴板由 01 浏览器组验证。
Deno.test("01 大段粘贴按替换后的字节数拒绝，保留反选、版本和重做分支", () => {
  const { window } = new JSDOM("<!doctype html>", { pretendToBeVisual: true });
  const saved = [globalThis.document, globalThis.BrowserToolboxI18n];
  const controller = new AbortController();
  const errors = [], notices = [];
  window.addEventListener("error", (event) => errors.push(event.error));
  let editor;
  try {
    globalThis.document = window.document;
    globalThis.BrowserToolboxI18n = { message: (key) => key };
    const descriptor = { id: "markdown.edit", titleKey: "markdownEdit" };
    const ctx = {
      ...ui,
      ...ui.createFrame(descriptor),
      ...createLifecycle("editor", controller.signal, () => true),
      descriptor,
      signal: controller.signal,
      isCurrent: () => true,
      setDirty() {},
      toast: (...args) => notices.push(args),
    };
    document.body.append(ctx.root);
    editor = mount(ctx);
    const area = ctx.root.querySelector(".s01-source");
    const initial = "😀左甲\n乙右";
    assert.equal(
      editor.acceptInput({ kind: "markdown", sourceTool: "page.markdown", text: initial }),
      true,
    );
    area.setSelectionRange(3, 6, "backward");
    const send = (data, inputType = "insertFromPaste") =>
      area.dispatchEvent(
        new window.InputEvent("beforeinput", { inputType, data, cancelable: true }),
      );
    const chunk = "😀".repeat(2048);
    assert.equal(send(chunk.slice(1)), true);
    assert.equal(send(null), true);
    assert.equal(send(chunk, "insertReplacementText"), true);
    area.dispatchEvent(new window.CompositionEvent("compositionstart"));
    assert.equal(send(chunk, "insertText"), true);
    assert.equal(area.value, initial);
    area.dispatchEvent(new window.CompositionEvent("compositionend"));
    assert.equal(send(chunk), false);
    assert.equal(send(chunk, "insertText"), false);
    const first = "😀左" + chunk + "右";
    assert.equal(area.value, "😀左" + chunk + chunk + "右");
    assert.equal(send(null, "historyUndo"), false);
    assert.equal(area.value, first);
    assert.deepEqual([area.selectionStart, area.selectionEnd], [4099, 4099]);
    assert.equal(send(null, "historyUndo"), false);
    const revision = editor.revision;
    // 前后保留 10 字节，粘贴内容单独合法，合起来只多一个字节。
    const size = LIMITS.markdownBytes - 9;
    const data = "中".repeat(Math.floor(size / 3)) + "x".repeat(size % 3);
    assert.equal(send(data), false);
    assert.deepEqual(notices, [["studio01Limit", true]]);
    assert.equal(editor.revision, revision);
    assert.equal(area.value, initial);
    assert.deepEqual([area.selectionStart, area.selectionEnd, area.selectionDirection], [
      3,
      6,
      "backward",
    ]);
    assert.equal(send(null, "historyRedo"), false);
    assert.equal(area.value, first);
    assert.deepEqual(errors, []);
  } finally {
    editor?.dispose();
    controller.abort();
    window.close();
    [globalThis.document, globalThis.BrowserToolboxI18n] = saved;
  }
});

Deno.test("01 横向定位保留可见位置，向两端回滚并限制小数像素边界", () => {
  const move = (left, x) => columnScroll(left, 675, 30838, x, 13, 13);
  assert.equal(move(0, 30825), 30163);
  assert.equal(move(30163, 13), 0);
  assert.equal(move(30163, 12013.75), 12000);
  assert.equal(move(12000, 12013.75), 12000);
  assert.equal(move(0, 12013.75), 11353);
  assert.equal(move(11353, 12013.75), 11353);
  assert.equal(columnScroll(80, 675, 200, 20, 13, 13), 0);
});
