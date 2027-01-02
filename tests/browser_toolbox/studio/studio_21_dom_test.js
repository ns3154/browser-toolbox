// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { mount } from "../../../pages/tools/studio/image_ocr/index.js";
import { pixelBudget } from "../../../pages/tools/studio/shared/image/index.js";
const tick = () => new Promise((resolve) => setTimeout(resolve, 8));
const raw = "订单编号 ORD-1O42\n订单金额 ¥ 120.00", correct = raw.replace("1O42", "1042");
const slice = {
  sourceTool: "page.capture",
  sourceRevision: 2,
  selectionRevision: 1,
  version: 3,
  kind: "image",
  merged: true,
  slot: "input",
  width: 1,
  height: 1,
  data: new Blob([
    Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      ),
      (v) => v.charCodeAt(0),
    ),
  ], { type: "image/png" }),
};
async function setup(fn) {
  const errors = [], events = [], workers = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM("<!doctype html>", { virtualConsole: vc, pretendToBeVisual: true });
  const { window: w } = dom;
  const state = { closed: 0, decode: () => Promise.resolve(), busy: false };
  const media = new w.EventTarget();
  state.resize = (width) => {
    media.matches = width <= 1210;
    media.dispatchEvent(new w.Event("change"));
  };
  const globals = {
    matchMedia: () => media,
    document: w.document,
    BrowserToolboxI18n: { message: (k) => k },
    navigator: { locks: { request: (_name, _options, go) => go() } },
    async createImageBitmap() {
      await state.decode();
      return {
        width: 1,
        height: 1,
        close() {
          state.closed++;
        },
      };
    },
    Worker: class {
      constructor() {
        workers.push(this);
        queueMicrotask(() => this.emit({ type: state.unavailable ? "error" : "ready" }));
      }
      emit(data) {
        this.onmessage({ data });
      }
      postMessage({ data }) {
        assert.equal(data.length, 4);
        queueMicrotask(() => this.emit({ type: "progress", percent: 64 }));
        if (!state.busy) queueMicrotask(() => this.done(state.fixture ?? raw));
      }
      done(text) {
        this.emit({
          type: "done",
          result: { text, confidence: .8, lines: [{ symbols: [{ confidence: .4 }] }] },
        });
      }
      terminate() {
        this.stopped = true;
      }
    },
  };
  w.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage() {},
    setTransform() {},
    resetTransform() {},
    getImageData: () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) }),
  });
  const restore = new Map();
  for (const [k, v] of Object.entries(globals)) {
    restore.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  }
  const controller = new AbortController(), signal = controller.signal;
  try {
    const ctx = {
      ...ui,
      ...ui.createFrame({ id: "image.ocr", titleKey: "ocr" }),
      ...createLifecycle("ocr", signal, () => true),
      signal,
      isCurrent: () => !signal.aborted,
      setDirty() {},
      canHandoff: () => true,
      copy: (t) => events.push(["copy", t]),
      download: (t, name) => events.push(["download", t, name]),
      handoff: (...args) => events.push(args),
    };
    document.body.append(ctx.root);
    const view = mount(ctx);
    const el = (id) => document.querySelector("#s21-" + id), click = (id) => el(id).click();
    const type = function (text, start = text.length, end = start) {
      el("text").value = text;
      el("text").setSelectionRange(start, end);
      el("text").dispatchEvent(new w.Event("input"));
    };
    const select = function (a, b) {
      el("text").setSelectionRange(a, b);
      el("text").dispatchEvent(new w.Event("select"));
    };
    const transaction = () => {
      const life = new AbortController();
      const options = {
        targetRevision: view.revision,
        selectionRevision: view.selectionRevision,
        signal: life.signal,
        transferId: crypto.randomUUID(),
        mode: "replace",
        slot: "input",
      };
      return {
        life,
        options,
        async prepare() {
          options.prepared = await view.prepareInput(slice, options);
        },
        accept: (s = slice) => view.acceptInput({ ...s }, options),
      };
    };
    await fn({ view, ctx, state, events, workers, el, click, type, select, transaction });
    await tick();
    assert.deepEqual(errors, []);
  } finally {
    controller.abort();
    await tick();
    w.close();
    for (const [k, d] of restore) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
    assert.equal(pixelBudget.used, 0);
    assert.deepEqual(errors, []);
  }
}
Deno.test("21 DOM 画布桩，准备取消、原生解码迟到、异常、拒绝、重放和成功转交", () =>
  setup(async ({ state, transaction, view, click, type, select }) => {
    let tr = transaction();
    await tr.prepare();
    assert.equal(pixelBudget.used, 4);
    tr.life.abort();
    assert.equal(pixelBudget.used, 0);
    const deferred = Promise.withResolvers(), started = Promise.withResolvers();
    state.decode = () => {
      started.resolve();
      return deferred.promise;
    };
    tr = transaction();
    const waiting = tr.prepare();
    await started.promise;
    tr.life.abort();
    deferred.resolve();
    await assert.rejects(waiting);
    assert.equal(pixelBudget.used, 0);
    state.decode = () => Promise.reject(new Error("模拟解码失败"));
    await assert.rejects(transaction().prepare(), /INVALID_INPUT/);
    assert.equal(pixelBudget.used, 0);
    state.decode = () => Promise.resolve();
    for (
      const patch of [{ version: 4 }, { sourceTool: "other" }, { sourceRevision: 3 }, {
        selectionRevision: 8,
      }, { merged: false }]
    ) {
      tr = transaction();
      await tr.prepare();
      assert.equal(tr.accept({ ...slice, ...patch }), false);
      assert.equal(pixelBudget.used, 0);
    }
    click("manual");
    type("原稿");
    tr = transaction();
    await tr.prepare();
    select(0, 1);
    assert.equal(tr.accept(), false);
    assert.equal(pixelBudget.used, 0);
    tr = transaction();
    await tr.prepare();
    tr.options.mode = "append";
    assert.equal(tr.accept(), false);
    tr = transaction();
    await tr.prepare();
    assert.equal(tr.accept(), true);
    assert.equal(tr.accept(), false);
    tr.life.abort();
    assert.equal(pixelBudget.used, 4);
    click("previous");
    assert.equal(view.inspectInput().preview, "原稿");
    tr = transaction();
    await tr.prepare();
    view.suspend();
    assert.equal(tr.accept(), false);
    tr = transaction();
    await tr.prepare();
    view.dispose();
    view.dispose();
    assert.equal(tr.accept(), false);
  }));
Deno.test("21 DOM 识别线程桩，64% 停止、错字夹具、选段、交接和重跑保护", () =>
  setup(async ({ transaction, view, el, click, type, select, state, events, workers }) => {
    const tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    click("apply");
    click("run");
    await tick();
    assert.equal(el("text").value, raw);
    type(correct);
    click("undo");
    assert.equal(el("text").value, raw);
    click("redo");
    assert.equal(el("text").value, correct);
    assert.ok(view.dirty);
    select(5, 13);
    el("copy").focus();
    click("copy");
    click("save");
    click("markdown");
    click("batch");
    assert.deepEqual(events[0], ["copy", "ORD-1042"]);
    assert.deepEqual(events[1], ["download", "ORD-1042", "OCR.txt"]);
    assert.equal(events[2][0], "markdown.edit");
    assert.equal(events[2][1].text, "ORD-1042");
    assert.equal(events[3][0], "text.batch");
    assert.equal(events[3][2].slot, "A");
    click("run");
    assert.equal(document.activeElement.id, "s21-cancel");
    document.querySelector("dialog .btn-soft").click();
    await tick();
    assert.equal(events.at(-1)[1], correct);
    click("cancel");
    await tick();
    assert.equal(workers.length, 1);
    state.busy = true;
    click("run");
    click("replace");
    await tick();
    assert.equal(document.querySelector("progress").value, 64);
    assert.equal(el("stop").nextElementSibling, document.querySelector(".s21-notice progress"));
    assert.equal(document.activeElement, el("stop"));
    click("stop");
    await tick();
    assert.ok(workers.at(-1).stopped);
    assert.equal(el("run").nextElementSibling, el("continue"));
    assert.equal(document.activeElement, el("continue"));
    workers.at(-1).done("迟到");
    await tick();
    assert.equal(el("text").value, correct);
    assert.equal(el("text").selectionEnd, 13);
    assert.equal(el("text").selectionStart, 5);
    click("clear-selection");
    assert.ok(!el("region").hidden);
    el("layout").querySelector('[data-value="merge"]').click();
    click("copy");
    assert.equal(events.at(-1)[1], correct.replace("\n", " "));
    assert.equal(el("text").value, correct);
    click("run");
    click("keep");
    await tick();
    workers.at(-1).done("新稿");
    await tick();
    assert.equal(el("text").value, "新稿");
    click("draft");
    assert.equal(el("text").value, correct);
    click("run");
    click("replace");
    await tick();
    workers.at(-1).done("");
    await tick();
    assert.equal(el("text").value, correct);
    click("run");
    click("replace");
    await tick();
    type("新输入");
    workers.at(-1).done("旧任务");
    await tick();
    assert.equal(el("text").value, "新输入");
    assert.equal(pixelBudget.used, 4);
  }));
Deno.test("21 DOM 夹具，语言或范围漂移阻断旧输出，原稿下载与明确继续可用", () =>
  setup(async ({ transaction, view, click, el, type, events }) => {
    const tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    click("run");
    await tick();
    type(correct);
    const setLanguage = (v) => {
      el("language").value = v;
      el("language").dispatchEvent(new document.defaultView.Event("change"));
    };
    setLanguage("en");
    for (const id of ["save", "copy", "all", "markdown", "batch"]) {
      assert.ok(el(id).disabled, id + " 旧结果仍可输出");
      el(id).dispatchEvent(new document.defaultView.Event("click"));
    }
    assert.deepEqual(events, []);
    view.download();
    assert.deepEqual(events[0], ["download", correct, "OCR.txt"]);
    setLanguage("mixed");
    assert.ok(!el("copy").disabled);
    click("apply");
    assert.ok(el("copy").disabled);
    assert.equal(el("text").value, correct);
    click("continue");
    click("copy");
    assert.deepEqual(events.at(-1), ["copy", correct]);
    assert.ok(document.querySelector(".s21-tip").textContent.includes("studio21"));
    setLanguage("en");
    assert.ok(el("copy").disabled);
    click("clear-region");
    setLanguage("mixed");
    assert.ok(!el("copy").disabled);
  }));

Deno.test("21 DOM 画布桩，换图取消、连续保留与替换、受限预算、逐稿关闭", () =>
  setup(async ({ transaction, type, click, el, state }) => {
    const tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    const file = el("file");
    Object.defineProperty(file, "files", { configurable: true, value: [slice.data] });
    const change = async (id) => {
      file.dispatchEvent(new document.defaultView.Event("change"));
      click(id);
      await tick();
    };
    type("第一稿");
    await change("cancel");
    assert.equal(pixelBudget.used, 4);
    assert.equal(el("text").value, "第一稿");
    await change("keep");
    type("第二稿");
    await change("keep");
    type("第三稿");
    await change("replace");
    type("第四稿");
    await change("replace");
    assert.equal(pixelBudget.used, 20);
    type("第五稿");
    const release = pixelBudget.reserveBytes(pixelBudget.available - 4);
    try {
      await change("replace");
      assert.equal(pixelBudget.available, 4);
      assert.equal(el("text").value, "第五稿");
    } finally {
      release();
    }
    click("previous");
    assert.equal(el("text").value, "第四稿");
    click("previous");
    assert.equal(el("text").value, "第五稿");
    click("close");
    document.querySelector("dialog .studio-dialog-buttons button").click();
    await tick();
    assert.equal(pixelBudget.used, 20);
    const drafts = [];
    for (let i = 5; i > 0; i--) {
      drafts.push(el("text").value);
      click("close");
      document.querySelector("dialog .btn-danger").click();
      await tick();
      assert.equal(pixelBudget.used, (i - 1) * 4);
    }
    assert.deepEqual(drafts, ["第五稿", "第四稿", "第三稿", "第二稿", "第一稿"]);
    assert.equal(state.closed, 6);
  }));
Deno.test("21 DOM 线程故障注入，模型不可用、手动恢复、一图多稿只计一次", () =>
  setup(async ({ transaction, workers, state, el, type, click }) => {
    const tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    type("既有修订");
    state.busy = true;
    click("run");
    click("keep");
    await tick();
    workers.at(-1).emit({ type: "error", code: "OCR_FAILED" });
    await tick();
    assert.equal(el("text").value, "既有修订");
    state.unavailable = true;
    click("run");
    click("replace");
    await tick();
    assert.equal(document.querySelector("#tool-status").textContent, "studio21Unavailable");
    assert.equal(el("text").value, "既有修订");
    state.unavailable = false;
    state.busy = false;
    type("手动恢复");
    click("run");
    click("keep");
    await tick();
    assert.equal(pixelBudget.used, 4);
    assert.equal(el("text").value, raw);
    click("close");
    document.querySelector("dialog .btn-danger").click();
    await tick();
    assert.equal(el("text").value, "手动恢复");
    assert.equal(pixelBudget.used, 4);
    assert.equal(el("image").width, 1);
  }));
Deno.test("21 DOM 接收期撤权、交接编号漂移、令牌错误和非空授权替换", () =>
  setup(async ({ ctx, transaction, el, click, type, view }) => {
    click("manual");
    type("目标文稿");
    const check = () => {
      assert.equal(pixelBudget.used, 0);
      assert.equal(el("text").value, "目标文稿");
    };
    let tr = transaction();
    await tr.prepare();
    el("text").setSelectionRange(0, 1);
    assert.equal(tr.accept(), false);
    el("text").setSelectionRange(4, 4);
    check();
    tr = transaction();
    await tr.prepare();
    tr.options.transferId = "另一笔";
    assert.equal(tr.accept(), false);
    check();
    tr = transaction();
    await tr.prepare();
    tr.options.prepared = {};
    assert.equal(tr.accept(), false);
    check();
    tr = transaction();
    await tr.prepare();
    const allowed = ctx.canHandoff;
    ctx.canHandoff = () => false;
    assert.equal(tr.accept(), false);
    check();
    ctx.canHandoff = allowed;
    tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    assert.equal(el("text").value, "");
    assert.equal(pixelBudget.used, 4);
    click("previous");
    assert.equal(el("text").value, "目标文稿");
    assert.equal(view.dirty, true);
    click("previous");
    assert.equal(el("image").width, 1);
  }));
Deno.test("21 DOM 方向键取消、独立文字选择、组合输入和手动改写", () =>
  setup(async ({ transaction, el, type, click, select, events }) => {
    const tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    click("apply");
    type("订单号 ORD-1042，金额 120.00 元");
    select(4, 12);
    const w = document.defaultView;
    el("region").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.ok(el("region").hidden);
    click("copy");
    assert.equal(events.at(-1)[1], "ORD-1042");
    click("clear-selection");
    click("copy");
    assert.equal(events.at(-1)[1], "订单号 ORD-1042，金额 120.00 元");
    el("text").dispatchEvent(new w.CompositionEvent("compositionstart"));
    type("合成中");
    assert.ok(el("copy").disabled);
    el("text").dispatchEvent(new w.CompositionEvent("compositionend"));
    click("copy");
    assert.equal(events.at(-1)[1], "合成中");
    el("text").dispatchEvent(new w.KeyboardEvent("keydown", { ctrlKey: true, key: "z" }));
    assert.equal(el("text").value, "订单号 ORD-1042，金额 120.00 元");
  }));

Deno.test("21 DOM 线程桩，分散校正、删除标记、粘贴、保护、组合与撤销重做", () =>
  setup(async ({ transaction, el, state, click, select, view }) => {
    const w = document.defaultView;
    state.fixture = "订单编号 0RD-1042\n订单金额 ¥ 120. 00";
    const tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    click("apply");
    click("run");
    await tick();
    const editor = el("text");
    function replace(start, end, value, inputType) {
      select(start, end);
      editor.dispatchEvent(new w.InputEvent("beforeinput", { inputType }));
      editor.setRangeText(value, start, end, "end");
      editor.dispatchEvent(new w.InputEvent("input", { inputType }));
    }
    replace(25, 26, "", "deleteContentBackward");
    replace(5, 6, "O", "insertFromPaste");
    assert.equal(editor.value, correct);
    const marker = (cls) => document.querySelector(".s21-highlight ." + cls);
    assert.equal(marker("s21-change").textContent, "O");
    assert.equal(marker("s21-change").previousSibling.textContent, "订单编号 ");
    assert.equal(marker("s21-deleted").textContent, "");
    assert.equal(marker("s21-deleted").previousSibling.textContent, "RD-1042\n订单金额 ¥ 120.");
    const pairs = (root) =>
      Array.from(
        document.querySelectorAll(root + " .s21-change-pair"),
        (n) => [n.querySelector("s").textContent, n.querySelector("strong").textContent],
      );
    const expected = [["0RD-1042", "ORD-1042"], ["120. 00", "120.00"]];
    assert.deepEqual(pairs(".s21-diff"), expected);
    assert.equal(document.querySelector(".s21-original pre").textContent, state.fixture);
    click("run");
    assert.deepEqual(pairs("dialog"), expected);
    click("cancel");
    await tick();
    click("undo");
    assert.equal(editor.value, correct.replace("ORD", "0RD"));
    assert.deepEqual(pairs(".s21-diff"), expected.slice(1));
    click("redo");
    assert.equal(editor.value, correct);
    editor.dispatchEvent(new w.CompositionEvent("compositionstart"));
    replace(0, 0, "🌏\n", "insertCompositionText");
    assert.ok(view.busy);
    assert.equal(document.querySelector(".s21-highlight mark"), null);
    editor.dispatchEvent(new w.CompositionEvent("compositionend"));
    const revision = view.revision;
    editor.dispatchEvent(new w.InputEvent("input", { inputType: "insertText" }));
    assert.equal(view.revision, revision);
    assert.equal(marker("s21-change").textContent, "🌏\n");
    click("undo");
    assert.equal(editor.value, correct);
    click("redo");
    assert.equal(editor.value, "🌏\n" + correct);
    assert.equal(document.querySelector(".s21-original pre").textContent, state.fixture);
  }));

Deno.test("21 DOM 媒体查询桩，宽窄往返保留焦点、选段、按钮顺序和原生复制", () =>
  setup(async ({ transaction, state, ctx, el, click, type, select, events }) => {
    const messages = JSON.parse(
      await Deno.readTextFile(new URL("../../../_locales/zh_CN/messages.json", import.meta.url)),
    );
    globalThis.BrowserToolboxI18n.message = (key) => messages[key]?.message ?? key;
    assert.equal(ctx.toolbar.hidden, true);
    const tr = transaction();
    await tr.prepare();
    assert.ok(tr.accept());
    click("apply");
    click("run");
    await tick();
    type(correct);
    select(5, 13);
    const copy = el("copy");
    copy.focus();
    for (const width of [720, 1152, 1440, 720, 1440]) {
      state.resize(width);
      const compact = width <= 1210;
      assert.equal(document.activeElement, copy);
      assert.equal(copy.textContent, "复制所选 8 字符");
      assert.equal(el("reselect").parentNode.classList.contains("s21-pane-foot"), compact);
      assert.equal(el("clear-selection").parentNode.classList.contains("s21-pane-foot"), compact);
      assert.match(document.querySelector("#tool-status").textContent, /识别与校正完成/);
      assert.match(document.querySelector(".s21-diff").textContent, /字母 O.*数字 0/);
      assert.equal(el("region").textContent, "局部选区 · 1 行");
      assert.equal(
        document.querySelector(".s21-body").previousElementSibling.querySelector(".s21-count")
          .textContent,
        "2 行 · 27 字符",
      );
      assert.equal(copy.classList.contains("btn-primary"), compact);
      assert.equal(copy.classList.contains("btn-soft"), !compact);
      assert.equal(el("markdown").classList.contains("btn-primary"), !compact);
      assert.deepEqual(
        [...copy.parentNode.children].map((n) => n.id),
        compact ? ["s21-all", "s21-markdown", "s21-copy"] : ["s21-all", "s21-copy", "s21-markdown"],
      );
      assert.equal(copy.closest("footer") === ctx.footer, compact);
      assert.equal(document.querySelector(".s21-range").textContent, "ORD-1042");
      assert.equal(document.querySelector(".s21-change"), null);
      assert.equal(
        el("text").dispatchEvent(new document.defaultView.Event("copy", { cancelable: true })),
        true,
      );
      click("copy");
      assert.deepEqual(events.at(-1), ["copy", "ORD-1042"]);
      click("all");
      assert.deepEqual(events.at(-1), ["copy", correct]);
    }
    state.resize(1152);
    click("clear-selection");
    assert.equal(el("region").hidden, false);
    assert.equal(document.activeElement, el("text"));
    assert.equal(document.querySelector(".s21-range"), null);
    assert.equal(copy.textContent, "复制全文（27 字符）");
    assert.equal(document.querySelector(".s21-change").textContent, "0");
    el("layout").querySelector('[data-value="merge"]').click();
    assert.equal(
      document.querySelector(".s21-preview pre").textContent,
      correct.replace("\n", " "),
    );
    assert.equal(el("text").value, correct);
  }));

Deno.test("21 DOM 交接返回桩，仅原编辑版本取消回 21 提示保留", () =>
  setup(async ({ ctx, click, type, select, view }) => {
    click("manual");
    type(correct);
    select(5, 13);
    const before = view.inspectInput();
    const toasts = [];
    ctx.toast = (v) => toasts.push(v);
    for (
      const result of [{ ok: true }, { ok: false, code: "TARGET_CHANGED" }, {
        ok: false,
        code: "DISCONNECTED",
      }]
    ) {
      ctx.handoff = () => Promise.resolve(result);
      click("markdown");
      await tick();
    }
    assert.deepEqual(toasts, []);
    ctx.handoff = () => Promise.resolve({ ok: false, code: "CANCELLED" });
    click("markdown");
    await tick();
    assert.deepEqual(toasts, ["studio21Preserved"]);
    assert.deepEqual(view.inspectInput(), before);
    click("markdown");
    type("后来输入");
    await tick();
    assert.equal(toasts.length, 1);
    assert.equal(view.inspectInput().preview, "后来输入");
  }));
