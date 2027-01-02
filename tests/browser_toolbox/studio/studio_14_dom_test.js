// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import { lines } from "../../e2e/studio/12/fixture.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { mount } from "../../../pages/tools/studio/data_mask/index.js";

const secret = "lin@example.com";
const text = [lines[11], ...lines.slice(17, 22)].join("\n");
const slice = {
  sourceTool: "log.view",
  kind: "logLines",
  text,
  slot: "input",
  count: 6,
  unit: "lines",
  range: [[12, 12], [18, 22]],
  sourceRevision: 1,
  selectionRevision: 3,
};
const wait = async (fn) => {
  for (let i = 0; i < 300; i++) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw Error("未等到预期状态");
};
// 真实 W 框架、生命周期、解析线程和 DOM。复制、下载和清空确认是记录调用的桩，实物由 Q 验证。
async function test(fn) {
  const errors = [], calls = [], virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(e));
  const win = new JSDOM("<!doctype html><body></body>", { virtualConsole }).window;
  const old = globalThis.document, i18n = globalThis.BrowserToolboxI18n;
  const ctrl = new win.AbortController();
  globalThis.document = win.document;
  globalThis.BrowserToolboxI18n = { message: (k) => k + " {lines} {count} {rows}" };
  const frame = ui.createFrame({ id: "data.mask", titleKey: "title" });
  const ctx = {
    ...ui,
    ...frame,
    ...createLifecycle("14", ctrl.signal, () => true),
    signal: ctrl.signal,
    isCurrent: () => true,
    setDirty: () => {},
    guard: () => false,
    copy: (text) => {
      calls.push(["copy", text]);
      return true;
    },
    download: (text, name) => {
      calls.push([name, text]);
      return true;
    },
  };
  win.document.body.append(frame.root);
  const view = mount(ctx);
  const el = (name) => frame.root.querySelector(".s14-" + name);
  const click = (name) => {
    assert.ok(el(name), name);
    el(name).click();
  };
  const event = (name, type) =>
    el(name).dispatchEvent(new win.Event(type, { bubbles: true, cancelable: true }));
  const send = (data = slice, opts = {}) =>
    view.acceptInput(data, {
      mode: "replace",
      slot: "input",
      transferId: crypto.randomUUID(),
      targetRevision: view.revision,
      selectionRevision: view.selectionRevision,
      ...opts,
    });
  const ready = () => wait(() => !el("review").disabled);
  const key = (k) =>
    win.document.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: k, ctrlKey: true, cancelable: true, bubbles: true }),
    );
  const hidden = (token = secret) => {
    assert.equal(el("source").dataset.revealed, "false");
    assert.ok(!frame.root.outerHTML.includes(token));
    assert.ok(!frame.root.textContent.includes(token));
    for (const e of frame.root.querySelectorAll("textarea,input,select")) {
      assert.ok(!e.value.includes(token));
    }
  };
  try {
    await fn({ ctx, view, el, click, event, send, ready, key, hidden, win, calls });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(errors, []);
  } finally {
    ctrl.abort();
    win.close();
    globalThis.document = old;
    globalThis.BrowserToolboxI18n = i18n;
  }
}
Deno.test("14 DOM 默认粘贴凭证直接收回，查看、临时编辑、窗口失焦和输入法闭锁", () =>
  test(async ({ el, click, event, ready, hidden, calls, win, key, view }) => {
    const editor = el("input");
    editor.focus();
    editor.value = 'token="a\\" b secretTail"';
    editor.dispatchEvent(
      new win.InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }),
    );
    hidden("secretTail");
    assert.equal(editor.value, "");
    await ready();
    hidden("secretTail");
    click("reveal");
    assert.ok(el("source").textContent.includes("secretTail"));
    el("review").focus();
    hidden("secretTail");
    click("edit");
    assert.ok(el("input").value.includes("secretTail"));
    win.dispatchEvent(new win.Event("blur"));
    hidden("secretTail");
    click("review");
    assert.ok(!el("copy").disabled);
    click("edit");
    event("input", "compositionstart");
    assert.equal(view.download(), false);
    assert.ok(el("copy").disabled);
    key("c");
    key("s");
    assert.deepEqual(calls, []);
    el("input").value = "token=secondSecret";
    event("input", "input");
    event("input", "compositionend");
    el("edit").focus();
    await ready();
    hidden("secondSecret");
    assert.ok(!el("review").checked);
    assert.equal(view.download(), false);
  }));
Deno.test("14 DOM 真实六行重算、例外、复核、选段和快键、下载与显隐", () =>
  test(async ({ send, el, click, ready, hidden, calls, key, view, win }) => {
    assert.equal(send(), true);
    await ready();
    hidden();
    assert.equal(el("result").querySelectorAll(".s14-line").length, 6);
    click("reveal");
    assert.equal(
      [...el("source").querySelectorAll(".s14-line")].map((e) => e.textContent).join("\n"),
      text,
    );
    el("review").focus();
    hidden();
    click("review");
    key("s");
    assert.deepEqual(calls.pop(), ["masked.log", text.replaceAll("lin@", "l***@")]);
    click("keep");
    assert.ok(el("copy").disabled);
    assert.equal(view.download(), false);
    await ready();
    hidden();
    assert.ok(el("result").textContent.includes("studio14Kept"));
    assert.equal(el("review").checked, false);
    key("c");
    key("s");
    const selection = win.getSelection();
    selection.selectAllChildren(el("result"));
    const copied = [];
    const dispatch = () => {
      const e = new win.Event("copy", { cancelable: true, bubbles: true });
      e.clipboardData = { clearData() {}, setData: (k, v) => copied.push([k, v]) };
      assert.equal(win.document.dispatchEvent(e), false);
    };
    dispatch();
    assert.deepEqual(copied, []);
    assert.deepEqual(calls, []);
    click("review");
    dispatch();
    key("c");
    await Promise.resolve();
    const expected = text.replace("(user=lin@", "(user=l***@");
    assert.deepEqual(copied, [["text/plain", expected]]);
    assert.deepEqual(calls.pop(), ["copy", expected]);
    click("all");
    await ready();
    hidden();
    click("review");
    click("download");
    assert.deepEqual(calls.pop(), ["masked.log", text]);
    click("reset");
    await ready();
    assert.ok(el("download").disabled);
    click("review");
    click("Email");
    assert.equal(view.download(), false);
  }));
Deno.test("14 DOM 选择版本、重复编号、取消保护、替换撤销重做、停止线程及挂起恢复", () =>
  test(async ({ ctx, send, el, click, ready, hidden, calls, view, event }) => {
    const transferId = crypto.randomUUID();
    assert.equal(send(slice, { transferId }), true);
    await ready();
    assert.equal(send(slice, { transferId }), false);
    for (
      const opts of [{ targetRevision: 0 }, { selectionRevision: 100 }, { mode: "append" }, {
        transferId: "bad",
      }]
    ) assert.equal(send(slice, opts).ok, false);
    click("review");
    click("clear");
    await Promise.resolve();
    assert.equal(view.download(), true);
    calls.pop();
    const incoming = {
      kind: "text",
      sourceTool: "selection",
      slot: "input",
      text: "another@example.com",
    };
    assert.equal(send(incoming), true);
    await ready();
    hidden("another@example.com");
    assert.ok(el("copy").disabled);
    click("undo");
    await ready();
    hidden();
    assert.equal(el("result").querySelector(".s14-line").dataset.line, "12");
    click("redo");
    await ready();
    hidden("another@example.com");
    ctx.guard = () => true;
    click("clear");
    await Promise.resolve();
    assert.ok(!view.dirty);
    click("undo");
    await ready();
    assert.ok(view.dirty);
    click("custom");
    el("Pattern").value = ".*";
    event("Pattern", "input");
    click("stop");
    await new Promise((r) => setTimeout(r, 270));
    assert.ok(el("review").disabled);
    assert.equal(view.download(), false);
    el("Pattern").value = "";
    event("Pattern", "input");
    click("run");
    view.suspend();
    assert.equal(view.download(), false);
    view.resume();
    await ready();
    hidden("another@example.com");
    click("review");
    view.suspend();
    assert.equal(view.download(), false);
    view.resume();
    click("reveal");
    view.suspend();
    hidden("another@example.com");
    view.resume();
    assert.deepEqual(calls, []);
  }));
Deno.test("14 DOM 自定义替代值与公式防护开关均立即取消复核，异常无旧结果", () =>
  test(async ({ send, el, click, ready, view, event, calls }) => {
    el("format").value = "Csv";
    event("format", "change");
    click("custom");
    el("Fields").value = "note";
    event("Fields", "input");
    assert.equal(
      send({ kind: "text", sourceTool: "selection", slot: "input", text: "=1,note\n=2,abc" }),
      true,
    );
    el("format").value = "Csv";
    event("format", "change");
    await ready();
    click("review");
    assert.equal(view.download(), true);
    assert.equal(calls.pop()[1], "'=1,note\r\n'=2,[MASKED_FIELD]");
    el("Substitute").value = 'x,"y"';
    event("Substitute", "input");
    assert.equal(view.download(), false);
    await ready();
    click("review");
    click("protect");
    assert.equal(view.download(), false);
    await ready();
    click("review");
    click("download");
    assert.equal(calls.pop()[1], '=1,note\r\n=2,"x,""y"""');
    el("format").value = "Json";
    event("format", "change");
    await wait(() => el("message").textContent.includes("studio14Invalid"));
    assert.equal(view.download(), false);
    assert.ok(!el("result").querySelector(".s14-line"));
  }));
Deno.test("14 DOM 初次连续键入不失焦、编辑中不保留明文、禁用规则保留风险仍需复核", () =>
  test(async ({ el, click, ready, hidden, calls, win }) => {
    const input = el("input");
    input.focus();
    for (const data of secret) {
      input.dispatchEvent(
        new win.InputEvent("beforeinput", { inputType: "insertText", data, bubbles: true }),
      );
      input.setRangeText(data, input.selectionStart, input.selectionEnd, "end");
      input.dispatchEvent(
        new win.InputEvent("input", { inputType: "insertText", data, bubbles: true }),
      );
      assert.equal(win.document.activeElement, input);
      assert.match(input.value, /^•+$/);
    }
    await ready();
    hidden();
    el("review").focus();
    hidden();
    click("reveal");
    assert.equal(el("source").querySelector(".s14-line").textContent, secret);
    el("review").focus();
    click("review");
    click("download");
    assert.equal(calls.pop()[1], "l***@example.com");
    click("Email");
    await ready();
    hidden();
    assert.ok(el("download").disabled);
    assert.ok(el("result").textContent.includes("studio14Kept"));
    click("review");
    click("download");
    assert.equal(calls.pop()[1], secret);
  }));
Deno.test("14 DOM 计时收回、窗口挂起与过期异步复制回执", () =>
  test(async ({ ctx, send, el, click, ready, view, hidden }) => {
    assert.equal(send(), true);
    await ready();
    let timeout;
    const timer = globalThis.setTimeout;
    try {
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms === 30000) {
          timeout = fn;
          return 0;
        }
        return timer(fn, ms, ...args);
      };
      click("reveal");
      assert.ok(el("source").textContent.includes(secret));
      assert.equal(typeof timeout, "function");
      timeout();
      hidden();
    } finally {
      globalThis.setTimeout = timer;
    }
    click("review");
    let done;
    ctx.copy = () => new Promise((resolve) => done = resolve);
    click("copy");
    click("keep");
    done(true);
    await ready();
    assert.ok(!el("message").textContent.includes("studio14Copied"));
    hidden();
    click("review");
    click("edit");
    el("input").blur();
    hidden();
    click("edit");
    view.suspend();
    hidden();
    view.resume();
    assert.equal(view.download(), true);
  }));
Deno.test("14 DOM 分隔线键盘、三标签、取消信号、例外重审和显式编辑撤销", () =>
  test(async ({ ctx, send, el, click, ready, view, hidden, win, calls }) => {
    const controller = new AbortController();
    controller.abort();
    assert.equal(send(slice, { signal: controller.signal }).ok, false);
    assert.ok(!view.dirty);
    assert.equal(send(), true);
    await ready();
    const bar = el("divider");
    bar.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true, bubbles: true }),
    );
    assert.equal(bar.getAttribute("aria-valuenow"), "38");
    click("review");
    click("tab-source");
    hidden();
    const tab = el("tab-source");
    tab.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
    );
    assert.equal(ctx.board.dataset.panel, "hits");
    assert.ok(!el("copy").disabled);
    click("keep");
    await ready();
    hidden();
    click("latest");
    assert.equal(ctx.board.dataset.panel, "result");
    assert.equal(view.download(), false);
    click("tab-source");
    click("edit");
    const editor = el("input");
    editor.setSelectionRange(0, 2);
    editor.dispatchEvent(
      new win.InputEvent("beforeinput", { inputType: "insertText", data: "99", bubbles: true }),
    );
    editor.setRangeText("99", 0, 2, "end");
    editor.dispatchEvent(
      new win.InputEvent("input", { inputType: "insertText", data: "99", bubbles: true }),
    );
    editor.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "z",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.equal(editor.value, text);
    assert.deepEqual([editor.selectionStart, editor.selectionEnd], [0, 2]);
    el("edit").focus();
    await ready();
    hidden();
    click("review");
    click("download");
    assert.equal(calls.pop()[1], text.replaceAll("lin@", "l***@"));
  }));
