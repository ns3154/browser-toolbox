// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import { mount } from "../../../pages/tools/studio/json_diff/index.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { guard, inspectTransfer } from "../../../pages/tools/studio/shared/dialogs.js";
import { readText } from "../../../pages/tools/studio/shared/files.js";
import { apply, prepare } from "../../../pages/tools/studio/shared/transfer.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await wait(20);
  }
  assert.fail("等待真实计算结果超时 " + document.body.textContent.slice(-360));
}
async function exercise(test) {
  const errors = [], vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String(e)));
  const dom = new JSDOM("<body></body>", { virtualConsole: vc });
  const old = globalThis.document, lang = globalThis.BrowserToolboxI18n;
  globalThis.document = dom.window.document;
  globalThis.BrowserToolboxI18n = { message: (k) => k };
  const life = new AbortController(), signal = life.signal;
  try {
    const downloads = [], copies = [];
    const ctx = {
      ...ui,
      ...ui.createFrame({ id: "json.diff", titleKey: "title" }),
      ...createLifecycle("06", signal, () => true),
      signal,
      readText,
      isCurrent: () => !signal.aborted,
      setDirty() {},
      guard: () => false,
      download(...args) {
        downloads.push(args);
        return true;
      },
      copy(text) {
        copies.push(text);
        return true;
      },
    };
    document.body.append(ctx.root);
    const view = mount(ctx);
    const q = (s) => document.querySelector(s);
    const edit = (s, value, event = "input") => {
      q(s).value = value;
      q(s).dispatchEvent(new dom.window.Event(event, { bubbles: true }));
    };
    await test({ ctx, view, q, edit, downloads, copies, dom });
    view.dispose();
    await wait(30);
    assert.deepEqual(errors, []);
  } finally {
    life.abort();
    dom.window.close();
    globalThis.document = old;
    globalThis.BrowserToolboxI18n = lang;
  }
}
Deno.test("06 真实 Worker 和视图、双侧定位、复制与下载边界及错误失效", () =>
  exercise(async ({ edit, q, copies, downloads }) => {
    const A = '[\n {"id":1,"n":9},\n {"id":2,"n":4}]';
    const B = '[\n {"id":2,"n":5},\n {"id":1,"n":9}]';
    edit(".s06-A", A);
    edit(".s06-B", B);
    edit(".s06-mode", "field", "change");
    await until(() => !q(".s06-copy").disabled);
    assert.equal(q(".s06-table tbody").rows.length, 1);
    q(".s06-table tbody button").click();
    assert.equal(q(".s06-A").selectionStart, A.indexOf("4"));
    assert.equal(q(".s06-B").selectionStart, B.indexOf("5"));
    q(".s06-fold button").click();
    assert.equal(q(".s06-table tbody").rows.length, 4);
    q(".s06-copy").click();
    q(".s06-export").click();
    assert.equal(copies[0], downloads[0][0]);
    assert.equal(JSON.parse(copies[0]).changes.length, 1);
    q(".s06-csv").click();
    assert.equal(downloads[1][1], "diff.csv");
    assert.match(downloads[1][0], /,4,5$/);
    edit(".s06-B", B.replace("},", "}"));
    assert.ok(q(".s06-copy").disabled && q(".s06-export").disabled);
    await until(() => q(".s06-error button"));
    q(".s06-error button").click();
    assert.equal(q(".s06-B").selectionStart, B.indexOf("},") + 1);
    assert.equal(q(".s06-A").value, A);
    edit(".s06-B", B);
    await until(() => !q(".s06-copy").disabled);
  }));
Deno.test("06 真实 W 准备和应用、确认后替换、旧选区拒收、重放与撤销", () =>
  exercise(async ({ ctx, view, edit, q, dom, downloads }) => {
    const session = { ctx, view, id: "json.diff" };
    const slice = {
      sourceTool: "json.format",
      kind: "json",
      slot: "B",
      text: "9007199254740993",
      sourceRevision: 1,
      selectionRevision: 0,
    };
    function options() {
      const state = view.inspectInput("B");
      return {
        mode: "replace",
        slot: "B",
        transferId: crypto.randomUUID(),
        targetRevision: state.revision,
        selectionRevision: state.selectionRevision,
        signal: ctx.signal,
      };
    }
    edit(".s06-A", "false");
    edit(".s06-B", "null");
    q(".s06-B").setSelectionRange(1, 3, "backward");
    q(".s06-B").dispatchEvent(new dom.window.Event("select"));
    const stale = options();
    stale.prepared = (await prepare(session, slice, stale)).prepared;
    q(".s06-B").setSelectionRange(0, 2);
    assert.equal(apply(session, slice, stale), false);
    q(".s06-B").dispatchEvent(new dom.window.Event("select"));
    assert.equal(view.acceptInput(slice, options()), false);
    assert.equal(await view.prepareInput({ ...slice, sourceTool: "text.batch" }, options()), false);
    assert.equal(await view.prepareInput({ ...slice, slot: "A" }, options()), false);
    assert.equal((await view.prepareInput({ ...slice, text: "{" }, options())).ok, false);
    assert.equal(view.download("B"), true);
    assert.equal(downloads[0][0], "null");
    const o = options();
    o.prepared = (await prepare(session, slice, o)).prepared;
    assert.equal(apply(session, slice, o), true);
    assert.equal(q(".s06-B").value, slice.text);
    assert.equal(await view.prepareInput(slice, { ...options(), transferId: o.transferId }), false);
    const key = (shiftKey) =>
      q(".s06-B").dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "z", ctrlKey: true, shiftKey }),
      );
    key(false);
    assert.equal(q(".s06-B").value, "null");
    assert.equal(q(".s06-B").selectionEnd, 2);
    key(true);
    assert.equal(q(".s06-B").value, slice.text);
    assert.equal(q(".s06-A").value, "false");
  }));
Deno.test("06 读取期间改稿保留新稿，导入确认取消和大输入手动停止", () =>
  exercise(async ({ ctx, q, edit, dom }) => {
    const file = q(".s06-file-A");
    let resolve;
    const pending = new Promise((done) => resolve = done);
    Object.defineProperty(file, "files", {
      value: [{ size: 2, name: "a.json", arrayBuffer: () => pending }],
    });
    file.dispatchEvent(new dom.window.Event("change"));
    edit(".s06-A", "true");
    resolve(new TextEncoder().encode("[]").buffer);
    await wait(30);
    assert.equal(q(".s06-A").value, "true");
    file.dispatchEvent(new dom.window.Event("change"));
    await wait(30);
    assert.equal(q(".s06-A").value, "true");
    ctx.guard = () => true;
    file.dispatchEvent(new dom.window.Event("change"));
    await wait(30);
    assert.equal(q(".s06-A").value, "[]");
    edit(".s06-B", " ".repeat(524289) + "[]");
    const [run, stop] = [...ctx.toolbar.querySelectorAll("button")].slice(-2);
    assert.ok(stop.hidden);
    run.click();
    assert.ok(!stop.hidden);
    stop.click();
    assert.ok(stop.hidden);
    await wait(220);
    assert.ok(q(".s06-copy").disabled);
  }));
Deno.test("06 大数据虚拟窗口、键盘首尾、展开恢复和异常长原文定位", () =>
  exercise(async ({ q, edit, dom, copies }) => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({ id: i, v: 0 }));
    const right = rows.map(({ id }) => ({ id, v: id + 1 }));
    edit(".s06-A", JSON.stringify(rows));
    edit(".s06-B", JSON.stringify(right));
    await until(() => !q(".s06-copy").disabled);
    const scroll = (el, top) => {
      el.scrollTop = top;
      el.dispatchEvent(new dom.window.Event("scroll"));
    };
    const keyboard = (el, key) =>
      el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true }));
    assert.equal(q(".s06-table tbody").rows.length, 24);
    for (let i = 0; i < 9; i++) scroll(q(".s06-wrap"), i * 12000);
    assert.equal(q(".s06-table tbody").rows.length, 24);
    keyboard(q(".s06-wrap"), "End");
    assert.equal(document.activeElement.textContent, "$[1199].v");
    document.activeElement.click();
    const b = q(".s06-B");
    assert.equal(b.value.slice(b.selectionStart, b.selectionEnd), "1200");
    keyboard(q(".s06-wrap"), "Home");
    assert.equal(document.activeElement.textContent, "$[0].v");
    q(".s06-copy").click();
    assert.equal(JSON.parse(copies[0]).changes.length, 1200);
    const data = Array.from({ length: 120 }, (_, id) => [{ id }, { id }]).flat();
    data.push(...Array.from({ length: 400 }, () => ({ id: 119 })));
    data.at(-1).value = "x".repeat(32000);
    edit(".s06-mode", "field", "change");
    edit(".s06-A", "[]");
    edit(".s06-B", JSON.stringify(data));
    await until(() => !q(".s06-copy").disabled);
    assert.equal(document.querySelectorAll(".s06-review details").length, 24);
    const groups = q(".s06-groups");
    keyboard(groups, "End");
    const summary = document.activeElement;
    assert.match(summary.textContent, /id=119/);
    summary.click();
    await until(() => q(".s06-records.s06-virtual"));
    const records = q(".s06-records.s06-virtual");
    keyboard(records, "End");
    assert.ok(document.activeElement.textContent.length < 300);
    assert.equal(records.querySelectorAll("button").length, 24);
    document.activeElement.click();
    assert.equal(b.value.slice(b.selectionStart, b.selectionEnd), JSON.stringify(data.at(-1)));
    scroll(groups, 0);
    scroll(groups, 119 * 96);
    assert.equal(q('details[data-index="119"]').open, true);
    assert.ok(q(".s06-review").textContent.length < 12000);
  }));
Deno.test("06 交接合计上限、手动与确认、终止校验不提交", () =>
  exercise(async ({ ctx, view, q, edit }) => {
    edit(".s06-A", "1");
    edit(".s06-B", "2");
    const session = { ctx, view, id: "json.diff" };
    const incoming = (length) => ({
      sourceTool: "json.format",
      kind: "json",
      slot: "B",
      text: " ".repeat(length - 1) + "3",
      sourceRevision: 2,
      selectionRevision: 1,
    });
    const o = {
      mode: "replace",
      slot: "B",
      transferId: crypto.randomUUID(),
      targetRevision: view.inspectInput("B").revision,
      selectionRevision: 0,
      signal: ctx.signal,
    };
    const confirmations = [];
    ctx.guard = (options) => {
      confirmations.push(options.message);
      return false;
    };
    for (const n of [512 * 1024, 5 * 1024 * 1024]) {
      const r = await prepare(session, incoming(n), o);
      assert.equal(r.code, "CANCELLED");
    }
    assert.deepEqual(confirmations, ["studio06Manual", "studio06Large"]);
    assert.equal((await prepare(session, incoming(10 * 1024 * 1024), o)).code, "LIMIT_EXCEEDED");
    ctx.guard = () => true;
    const check = prepare(session, incoming(600000), o);
    await Promise.resolve();
    const stop = ctx.toolbar.querySelectorAll("button")[2];
    assert.ok(!stop.hidden);
    stop.click();
    assert.equal((await check).code, "CANCELLED");
    assert.deepEqual([q(".s06-A").value, q(".s06-B").value], ["1", "2"]);
  }));
Deno.test("06 真实共享确认框取消、另开、下载后保留、明确清空及独立撤销", () =>
  exercise(async ({ ctx, view, edit, q, downloads, dom }) => {
    ctx.guard = (options) => guard(options, ctx.signal);
    edit(".s06-A", "123");
    edit(".s06-B", "456");
    const inspect = () =>
      inspectTransfer(
        {
          sourceTool: "json.format",
          targetTool: "json.diff",
          slot: "A",
          kind: "json",
          preview: "789",
          signal: ctx.signal,
        },
        view.inspectInput("A"),
        () => view.download("A"),
      );
    let pending = inspect();
    q("dialog .studio-dialog-buttons button").click();
    assert.equal(await pending, false);
    pending = inspect();
    q('dialog [data-choice="new"]').click();
    q("dialog .studio-dialog-buttons button:last-child").click();
    assert.equal((await pending).code, "NEW_INSTANCE");
    assert.equal(q(".s06-A").value, "123");
    pending = inspect();
    q("dialog .btn-soft").click();
    await wait(10);
    assert.equal(downloads[0][0], "123");
    assert.ok(q("dialog[open]"));
    q('dialog [data-choice="replace"]').click();
    q("dialog .studio-dialog-buttons button:last-child").click();
    assert.equal((await pending).mode, "replace");
    q(".s06-clear-A").click();
    q("dialog .btn-soft").click();
    await wait(10);
    assert.equal(q(".s06-A").value, "123");
    q("dialog .btn-danger").click();
    await wait(10);
    assert.equal(q(".s06-A").value, "");
    assert.equal(q(".s06-B").value, "456");
    q(".s06-A").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "z", metaKey: true }));
    assert.equal(q(".s06-A").value, "123");
  }));
