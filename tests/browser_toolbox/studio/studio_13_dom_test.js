// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import { mount } from "../../../pages/tools/studio/sql_restore/index.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { readText } from "../../../pages/tools/studio/shared/files.js";
import { ambiguous, mixed, pair, sql } from "../../e2e/studio/13/fixture.js";

const tick = (ms = 14) => new Promise((resolve) => setTimeout(resolve, ms));
const slice = (text = pair) => ({
  kind: "logLines",
  sourceTool: "log.view",
  slot: "input",
  range: [[14, 15]],
  count: 2,
  text,
  sourceRevision: 1,
  selectionRevision: 2,
});
async function setup(test) {
  const errors = [], virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error));
  const dom = new JSDOM("<!doctype html>", { virtualConsole });
  const win = dom.window, prior = globalThis.document;
  globalThis.document = win.document;
  const ctrl = new AbortController(), life = createLifecycle("one", ctrl.signal, () => true);
  const copied = [], sent = [], downloads = [], warnings = [];
  const ctx = {
    ...ui,
    ...life,
    instanceId: "one",
    signal: ctrl.signal,
    isCurrent: () => !ctrl.signal.aborted,
    t: (key, values) => key + JSON.stringify(values ?? {}),
    canHandoff: (id) => id === "code.format",
    setDirty() {},
    status() {},
    stats() {},
    toast(message, error) {
      if (error) warnings.push(message);
    },
    readText,
    guard: () => false,
    copy(text) {
      copied.push(text);
      return true;
    },
    download(...args) {
      downloads.push(args);
      return true;
    },
    handoff(...args) {
      sent.push(args);
      return { ok: true };
    },
  };
  for (const name of ["board", "actions", "origin", "localNote"]) {
    ctx[name] = ui.node("div");
    document.body.append(ctx[name]);
  }
  const view = mount(ctx);
  const q = (cls) => document.querySelector(".s13-" + cls);
  const click = (cls) => {
    const el = q(cls);
    assert.ok(el, cls);
    el.click();
  };
  const source = q("source");
  const options = () => ({
    mode: "replace",
    slot: "input",
    targetRevision: view.revision,
    selectionRevision: view.selectionRevision,
    transferId: crypto.randomUUID(),
  });
  const type = async (text) => {
    source.value = text;
    source.dispatchEvent(new win.InputEvent("input", { inputType: "insertFromPaste" }));
    await tick(220);
  };
  const upload = async (data) => {
    const item = new File([data], "sample.log");
    Object.defineProperty(q("file"), "files", { value: [item], configurable: true });
    q("file").dispatchEvent(new win.Event("change"));
    await tick();
  };
  try {
    await test({
      q,
      click,
      view,
      ctx,
      source,
      options,
      copied,
      sent,
      downloads,
      warnings,
      win,
      type,
      upload,
    });
  } finally {
    view.dispose();
    ctrl.abort();
    await tick();
    win.close();
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
    assert.deepEqual(errors, []);
  }
}
Deno.test("13 DOM 原段、版本与重放、取消、另开实例、下载确认替换和选区撤销", () =>
  setup(async ({ q, click, view, ctx, source, options, copied, sent, downloads, win }) => {
    const old = options();
    assert.equal(view.acceptInput(slice(), old), true);
    await tick();
    assert.equal(source.value, pair);
    assert.equal(q("lines").textContent, "14\n15");
    assert.equal(q("sql").textContent, sql);
    assert.equal(document.querySelectorAll(".s13-card").length, 1);
    source.setSelectionRange(3, 11);
    source.dispatchEvent(new win.Event("select"));
    for (
      const change of [
        { mode: "append" },
        { mode: "cancel" },
        { mode: "new" },
        { slot: "B" },
        { transferId: " " },
        { transferId: old.transferId },
        { targetRevision: 0 },
        { selectionRevision: -1 },
      ]
    ) {
      assert.equal(view.acceptInput(slice(), { ...options(), ...change }), false);
      assert.equal(source.value, pair);
    }
    assert.equal(view.acceptInput({ ...slice(), sourceTool: "other" }, options()).ok, false);
    assert.equal(
      view.acceptInput(
        { kind: "text", sourceTool: "selection", slot: "input", text: "x" },
        options(),
      ),
      false,
    );
    click("clear");
    await tick();
    assert.equal(source.value, pair);
    assert.equal(view.download(), true);
    assert.equal(downloads[0][0], pair);
    assert.equal(source.value, pair);
    const single = { ...slice(), range: [[14, 14]], count: 1, text: pair.split("\n")[0] };
    const host = ui.node("div");
    const second = mount({
      ...ctx,
      ...createLifecycle("two", ctx.signal, () => true),
      board: host,
      actions: ui.node("div"),
      origin: ui.node("div"),
      instanceId: "two",
    });
    try {
      assert.equal(
        second.acceptInput(single, { ...options(), targetRevision: 0, selectionRevision: 0 }),
        true,
      );
      assert.equal(host.querySelector("textarea").value, single.text);
      assert.equal(source.value, pair);
    } finally {
      second.dispose();
    }
    assert.equal(view.acceptInput(single, options()), true);
    await tick();
    assert.equal(source.value, single.text);
    assert.equal(q("send"), null);
    click("undo");
    await tick();
    assert.equal(source.value, pair);
    assert.equal(q("lines").textContent, "14\n15");
    assert.deepEqual([source.selectionStart, source.selectionEnd], [3, 11]);
    view.suspend();
    view.resume();
    click("copy-one");
    click("send");
    await tick();
    assert.deepEqual(copied, [sql]);
    assert.deepEqual(sent, [["code.format", {
      kind: "code",
      language: "sql",
      text: sql,
      sourceRevision: view.revision,
      selectionRevision: view.selectionRevision,
    }, { slot: "input" }]]);
    click("redo");
    await tick();
    assert.equal(source.value, single.text);
    source.dispatchEvent(new win.KeyboardEvent("keydown", { ctrlKey: true, key: "z" }));
    await tick();
    assert.equal(source.value, pair);
  }));
Deno.test("13 DOM 42、43、45 筛选与取消、手动确认后解除再撤销，原文逐字不变", () =>
  setup(async ({ q, click, type, source }) => {
    await type(ambiguous);
    const rows = () => [...document.querySelectorAll(".s13-pick")].map((el) => el.value);
    assert.deepEqual(rows(), ["43", "45"]);
    assert.ok(q("confirm").disabled);
    click("filter");
    assert.deepEqual(rows(), ["45"]);
    click("pick");
    click("cancel");
    assert.ok(q("confirm").disabled);
    assert.equal(q("send"), null);
    click("pick");
    click("confirm");
    await tick();
    assert.equal(q("sql").textContent, "select id from orders where status = 'PAID'");
    assert.ok(q("send"));
    click("unlink");
    await tick();
    assert.equal(q("send"), null);
    click("undo");
    await tick();
    assert.ok(q("send"));
    click("undo");
    await tick();
    assert.deepEqual(rows(), ["43", "45"]);
    assert.equal(q("send"), null);
    assert.equal(source.value, ambiguous);
  }));
Deno.test("13 DOM 含 BOM 的 CRLF 日志真实读取，逐字下载，导入取消、失败、迟到与原稿保持", () =>
  setup(async ({ q, click, ctx, source, upload, downloads, warnings, type }) => {
    const bytes = new TextEncoder().encode("\uFEFF" + pair.replace("\n", "\r\n") + "\r\n");
    await upload(bytes);
    assert.equal(source.value, pair + "\n");
    assert.equal(q("sql").textContent, sql);
    click("download");
    assert.deepEqual(new Uint8Array(await downloads[0][0].arrayBuffer()), bytes);
    await upload(new Uint8Array([255]));
    assert.equal(warnings.length, 1);
    assert.equal(source.value, pair + "\n");
    await upload("other");
    assert.equal(source.value, pair + "\n");
    ctx.guard = ({ download }) => {
      assert.equal(download(), true);
      return true;
    };
    await upload("other");
    assert.equal(source.value, "other");
    click("undo");
    await tick();
    click("download");
    assert.deepEqual(new Uint8Array(await downloads.at(-1)[0].arrayBuffer()), bytes);
    let done;
    ctx.readText = () =>
      new Promise((resolve) => {
        done = resolve;
      });
    await upload("late");
    await type("keep");
    done({ text: "late" });
    await tick();
    assert.equal(source.value, "keep");
  }));
Deno.test("13 DOM 输出范围、独立待核对、校正边界、撤销与输入法过期", () =>
  setup(async ({ q, click, view, type, source, copied, downloads, win }) => {
    const raw = pair.replace("\n", "\r\n");
    assert.equal(
      view.acceptInput(slice(raw), {
        mode: "replace",
        slot: "input",
        targetRevision: 0,
        selectionRevision: 0,
        transferId: crypto.randomUUID(),
      }),
      true,
    );
    click("download");
    assert.equal(downloads[0][0], raw);
    await type(mixed);
    click("copy");
    click("export");
    assert.equal(downloads.at(-1)[0], sql);
    click("include");
    click("export");
    assert.ok(downloads.at(-1)[0].includes("-- studio13Review"));
    click("copy");
    assert.deepEqual(copied, [sql, sql]);
    document.querySelector(".s13-review .s13-copy-one").click();
    assert.equal(copied.at(-1), sql.replace("120.00", "?"));
    const text = "Preparing: select ?,?\nParameters: bare, hi(String)";
    await type(text);
    assert.equal(q("send"), null);
    assert.equal(q("include").checked, false);
    q("values").value = "x";
    click("discard");
    assert.equal(q("values").value, "bare, hi(String)");
    q("values").value = "bare(String)\nhi(String)";
    click("apply");
    await tick();
    assert.equal(q("sql").textContent, "select 'bare','hi'");
    assert.ok(q("send"));
    assert.equal(source.value, text);
    click("undo");
    await tick();
    assert.equal(q("send"), null);
    click("redo");
    await tick();
    assert.ok(q("send"));
    source.dispatchEvent(new win.CompositionEvent("compositionstart"));
    assert.equal(q("send"), null);
    assert.ok(q("export").disabled);
    source.dispatchEvent(new win.CompositionEvent("compositionend"));
    await tick(220);
    assert.ok(q("send"));
  }));

Deno.test("13 DOM 校正期间禁止输出旧值，取消恢复，复制失败提供可选原文", () =>
  setup(async ({ q, click, type, ctx, win }) => {
    await type("Preparing: select ?\nParameters: a, b(String)");
    click("apply");
    await tick();
    assert.ok(q("send"));
    q("values").value = "another(String)";
    q("values").dispatchEvent(new win.Event("input"));
    for (const c of ["send", "copy-one", "export", "copy"]) assert.ok(q(c).disabled, c);
    click("discard");
    assert.ok(!q("send").disabled);
    ctx.copy = () => false;
    click("copy-one");
    await tick();
    assert.equal(q("fallback").value, "select 'a, b'");
    ctx.canHandoff = () => false;
    await type(pair);
    assert.equal(q("send"), null);
    assert.equal(q("sql").textContent, sql);
  }));
Deno.test("13 DOM 大稿真实模块 Worker 还原与切换输入后失效", () =>
  setup(async ({ q, view, options, type, source }) => {
    const large = "INFO " + "a".repeat(70000) + "\n" + pair;
    const largeSlice = { sourceTool: "selection", slot: "input", kind: "text", text: large };
    assert.equal(view.acceptInput(largeSlice, options()), true);
    for (let i = 0; i < 100 && !q("sql"); i++) await tick(20);
    assert.equal(q("sql")?.textContent, sql);
    await type("Preparing: select ?\nParameters: 20(Long)");
    assert.equal(q("sql").textContent, "select 20");
    assert.equal(source.value, "Preparing: select ?\nParameters: 20(Long)");
  }));

Deno.test("13 DOM 真实共享粘贴框，Esc 关闭后焦点归位，原稿不替换", () =>
  setup(async ({ q, click, source, win }) => {
    const previous = globalThis.BrowserToolboxI18n;
    globalThis.BrowserToolboxI18n = { message: (k) => k };
    try {
      q("paste").focus();
      click("paste");
      const box = q("paste-input");
      assert.equal(document.activeElement, box);
      box.value = pair;
      box.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await tick();
      assert.equal(q("paste-input"), null);
      assert.equal(document.activeElement, q("paste"));
      assert.equal(source.value, "");
      click("paste");
      q("paste-input").value = pair;
      document.querySelector('dialog [data-choice="load"]').click();
      await tick();
      assert.equal(source.value, pair);
      assert.equal(q("sql").textContent, sql);
    } finally {
      if (previous === undefined) delete globalThis.BrowserToolboxI18n;
      else globalThis.BrowserToolboxI18n = previous;
    }
  }));
