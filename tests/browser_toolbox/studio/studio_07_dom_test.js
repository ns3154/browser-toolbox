// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import { mount } from "../../../pages/tools/studio/json_extract/index.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { guard, inspectTransfer } from "../../../pages/tools/studio/shared/dialogs.js";
import { activeTool } from "../../../pages/tools/studio/shared/directory.js";
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const sample =
  '{"orders":[{"id":1042,"amount":120,"status":"PAID"},{"id":1048,"status":"PENDING"},{"id":1042,"amount":null,"status":"REFUND"},{"id":1051,"amount":0,"status":"PAID"}]}';
async function exercise(test) {
  const vc = new VirtualConsole(), errors = [];
  vc.on("jsdomError", (error) => errors.push(String(error)));
  const dom = new JSDOM("<!DOCTYPE html><body></body>", { virtualConsole: vc });
  const old = globalThis.document, lang = globalThis.BrowserToolboxI18n;
  const life = new AbortController(), signal = life.signal;
  globalThis.document = dom.window.document;
  globalThis.BrowserToolboxI18n = { message: (k) => k };
  try {
    const downloads = [], copies = [], sent = [];
    // 使用实际 W 生命周期、对话框、组件和注册状态。下载、发送、剪贴板仅记录边界参数。
    const ctx = {
      ...ui,
      ...ui.createFrame({ id: "json.extract", titleKey: "title" }),
      ...createLifecycle("07", signal, () => true),
      signal,
      isCurrent: () => !signal.aborted,
      setDirty() {},
      canHandoff: activeTool,
      guard: (o) => guard(o, signal),
      download: (...args) => {
        downloads.push(args);
        return true;
      },
      handoff: (...args) => {
        sent.push(args);
        return { ok: true };
      },
      copy: (s) => {
        copies.push(s);
        return true;
      },
    };
    document.body.append(ctx.root);
    const view = mount(ctx);
    const q = (s) => document.querySelector(s),
      el = (k) => q('[data-s07="' + k + '"]'),
      click = (k) => el(k).click();
    const edit = (k, v, event = "input") => {
      el(k).value = v;
      el(k).dispatchEvent(new dom.window.Event(event, { bubbles: true }));
    };
    const options = () => ({
      mode: "replace",
      slot: "input",
      targetRevision: view.revision,
      selectionRevision: view.selectionRevision,
      transferId: crypto.randomUUID(),
      signal,
    });
    const slice = {
      slot: "input",
      kind: "json",
      text: sample,
      sourceTool: "json.format",
      sourceRevision: 2,
      selectionRevision: 0,
    };
    await test({ ctx, view, click, q, el, edit, options, slice, downloads, copies, sent, dom });
    life.abort();
    await wait(5);
    assert.deepEqual(errors, []);
  } finally {
    life.abort();
    dom.window.close();
    if (old) globalThis.document = old;
    else delete globalThis.document;
    if (lang) globalThis.BrowserToolboxI18n = lang;
    else delete globalThis.BrowserToolboxI18n;
  }
}
Deno.test("07 DOM 点选、冲突预览和取消、保留第三行并发送当前列", () =>
  exercise(async ({ view, click, q, el, edit, options, slice, downloads, copies, sent }) => {
    assert.equal(view.acceptInput(slice, options()), true);
    await wait(250);
    click("copy");
    assert.equal(copies[0], "1042\n1048\n1042\n1051");
    assert.equal(document.querySelectorAll(".s07-mark").length, 4);
    q('.s07-key[title="$.orders[*].amount"]').click();
    await wait(250);
    q('[data-path="$.orders[*].status"]').click();
    await wait(250);
    const rows = () => document.querySelectorAll(".s07-table tbody tr").length;
    assert.equal(rows(), 4);
    q('[data-value="key"]').click();
    await wait(250);
    assert.equal(rows(), 4);
    click("csv");
    assert.match(downloads[0][0], /1048,,PENDING\r\n1042,null,REFUND/);
    click("cancel");
    await wait(250);
    assert.equal(rows(), 4);
    assert.equal(el("apply"), null);
    q('[data-value="key"]').click();
    await wait(250);
    q('input[type="radio"][value="3"]').click();
    click("apply");
    await wait(250);
    assert.equal(rows(), 3);
    click("copy");
    assert.equal(
      copies[1],
      "id\tamount\tstatus\r\n1048\t\tPENDING\r\n1042\tnull\tREFUND\r\n1051\t0\tPAID",
    );
    edit("column", "1", "change");
    await wait(250);
    if (activeTool("text.batch")) {
      edit("slot", "B", "change");
      click("send");
      await wait();
      assert.deepEqual(sent[0], ["text.batch", {
        kind: "column",
        data: ["", "null", "0"],
        text: "\nnull\n0",
        missing: [true, false, false],
        types: ["missing", "null", "number"],
        rowNumbers: [2, 3, 4],
        columnNumber: 2,
        count: 3,
      }, { slot: "B" }]);
    } else assert.equal(el("send"), null);
  }));
Deno.test("07 DOM 使用 W 原对话框取消、另开、先下载、确认、撤销和重做", () =>
  exercise(async ({ view, el, edit, click, q, options, slice, downloads }) => {
    edit("input", "{}");
    const ask = () =>
      inspectTransfer(
        { ...slice, targetTool: "json.extract" },
        view.inspectInput(),
        () => view.download(),
      );
    const hit = (s) => q("dialog " + s).click();
    const confirm = () => hit(".studio-dialog-buttons button:last-child");
    let pending = ask();
    hit(".studio-dialog-buttons button:first-child");
    assert.equal(await pending, false);
    assert.equal(el("input").value, "{}");
    pending = ask();
    hit('[data-choice="new"]');
    confirm();
    assert.deepEqual(await pending, { ok: false, code: "NEW_INSTANCE" });
    assert.equal(el("input").value, "{}");
    pending = ask();
    hit(".btn-soft");
    await wait();
    assert.equal(downloads[0][0], "{}");
    assert.equal(downloads[0][1], "source.json");
    assert.ok(q("dialog"));
    assert.equal(el("input").value, "{}");
    hit('[data-choice="replace"]');
    confirm();
    const answer = await pending;
    assert.equal(answer.mode, "replace");
    const opts = { ...options(), mode: answer.mode };
    assert.equal(view.acceptInput(slice, opts), true);
    assert.equal(el("input").value, sample);
    assert.equal(view.acceptInput(slice, { ...options(), transferId: opts.transferId }).ok, false);
    click("undo");
    assert.equal(el("input").value, "{}");
    click("redo");
    assert.equal(el("input").value, sample);
  }));
Deno.test("07 DOM 来源、版本、选区和一次性 ID，停止与组字不输出过期结果", () =>
  exercise(async ({ view, edit, el, click, options, slice, dom }) => {
    for (
      const change of [{ targetRevision: 5 }, { selectionRevision: 7 }, { mode: "append" }, {
        transferId: "invalid",
      }, { signal: AbortSignal.abort() }]
    ) assert.equal(view.acceptInput(slice, { ...options(), ...change }).ok, false);
    for (
      const change of [{ sourceRevision: -1 }, { sourceTool: "unknown" }, { kind: "code" }, {
        slot: "A",
      }]
    ) assert.equal(view.acceptInput({ ...slice, ...change }, options()).ok, false);
    assert.equal(
      view.acceptInput(
        { sourceTool: "selection", kind: "text", slot: "input", text: sample },
        options(),
      ),
      true,
    );
    assert.equal(
      view.acceptInput(
        { sourceTool: "selection", kind: "text", slot: "input", text: "{}" },
        options(),
      ).ok,
      false,
    );
    click("stop");
    await wait(230);
    assert.equal(el("values"), null);
    click("run");
    await wait(20);
    assert.ok(!el("copy").disabled);
    click("edit");
    const stale = options();
    el("input").setSelectionRange(2, 6);
    assert.equal(view.acceptInput(slice, stale).ok, false);
    const event = (k) => el("input").dispatchEvent(new dom.window.Event(k, { bubbles: true }));
    event("compositionstart");
    edit("input", "{}");
    assert.ok(el("copy").disabled);
    assert.ok(view.busy);
    event("compositionend");
    await wait(230);
    assert.equal(el("input").value, "{}");
    edit("path", "$.orders[*.id");
    click("run");
    await wait(15);
    assert.match(document.querySelector("#tool-status").textContent, /InvalidPath/);
    assert.ok(el("csv").disabled);
    edit("input", sample);
    edit("path", "$.orders[*].coupon");
    click("run");
    await wait(15);
    assert.match(document.querySelector("#tool-status").textContent, /Zero/);
  }));
Deno.test("07 DOM 真实模块 Worker，大稿手动运行、停止和重算", () =>
  exercise(async ({ el, edit, click, copies }) => {
    const text = " ".repeat(530000) + sample;
    edit("input", text);
    await wait(220);
    assert.equal(el("values"), null);
    click("run");
    await wait(1);
    click("stop");
    assert.equal(el("values"), null);
    click("run");
    for (let n = 0; n < 100 && el("copy").disabled; n++) await wait(30);
    click("copy");
    assert.equal(copies[0], "1042\n1048\n1042\n1051");
  }));
Deno.test("07 DOM 按数组点选、CSV 默认防护和原值再确认，重输恢复保护", () =>
  exercise(async ({ edit, el, q, click, downloads }) => {
    edit("input", '[{"value":"=1+1"}]');
    click("run");
    await wait(25);
    q('.s07-key[title="$[*].value"]').click();
    await wait(240);
    assert.equal(el("path").value, "$[*].value");
    click("csv");
    assert.equal(downloads[0][0], "value\r\n'=1+1");
    click("raw");
    q("dialog .studio-dialog-buttons button:first-child").click();
    await wait();
    assert.equal(el("raw").checked, false);
    click("raw");
    q("dialog .btn-danger").click();
    await wait(250);
    click("csv");
    assert.equal(downloads[1][0], "value\r\n=1+1");
    click("edit");
    edit("input", '[{"value":"=1+2"}]');
    await wait(240);
    click("csv");
    assert.equal(downloads[2][0], "value\r\n'=1+2");
  }));
Deno.test("07 DOM 超过确认线不能自动处理，取消保留输入，确认才出结果", () =>
  exercise(async ({ el, edit, click, q, copies }) => {
    const source = " ".repeat(5 * 1024 * 1024) + sample;
    edit("input", source);
    await wait(230);
    assert.equal(el("values"), null);
    assert.equal(q("dialog"), null);
    click("run");
    await wait(20);
    q("dialog .studio-dialog-buttons button:first-child").click();
    await wait();
    assert.equal(el("input").value, source);
    assert.equal(el("copy").disabled, true);
    click("run");
    await wait(20);
    q("dialog .btn-danger").click();
    for (let n = 0; n < 100 && el("copy").disabled; n++) await wait(30);
    click("copy");
    assert.equal(copies[0], "1042\n1048\n1042\n1051");
  }));

Deno.test("07 直达粘贴、切换重复、分隔复制及样例点选", () =>
  exercise(async ({ edit, click, el, q, copies, sent }) => {
    assert.equal(el("input").value, "");
    edit("input", sample);
    click("run");
    await wait(40);
    assert.equal(el("retain").getAttribute("aria-pressed"), "true");
    assert.equal(el("mode").hidden, true);
    assert.match(q(".s07-example").textContent, /1042,1048,1042,1051/);
    if (activeTool("text.batch")) {
      assert.match(q(".s07-send").textContent, /BatchCount/);
      click("send");
      await wait();
      assert.equal(sent[0][2].slot, "A");
      assert.equal(sent[0][1].text, "1042\n1048\n1042\n1051");
    }
    click("retain");
    await wait(250);
    click("copy");
    assert.equal(copies[0], "1042\n1048\n1051");
    click("retain");
    await wait(250);
    q('[data-value="join"]').click();
    edit("separator", "|");
    await wait(250);
    click("copy");
    assert.equal(copies[1], "1042|1048|1042|1051");
    q('.s07-key[title="$.orders[*].amount"]').click();
    await wait(250);
    assert.equal(el("retain").hidden, true);
    assert.equal(el("mode").hidden, false);
    assert.equal(q(".s07-fields").hidden, false);
    assert.match(q(".s07-csv").textContent, /NullLiteral/);
    edit("missing", "custom", "change");
    edit("placeholder", "NA");
    const blankNull = q('input[data-s07="null"]');
    blankNull.click();
    assert.equal(blankNull.checked, true);
    await wait(250);
    assert.match(q(".s07-csv").textContent, /NullEmpty/);
    assert.equal(
      el("csvPreview").textContent,
      "id,amount\r\n1042,120\r\n1048,NA\r\n1042,\r\n1051,0",
    );
    q('[data-path="$.orders[*].amount"]').click();
    await wait(250);
    assert.equal(el("retain").hidden, false);
    assert.equal(el("mode").hidden, true);
  }));

Deno.test("07a 直达多组冲突逐组核对，取消或应用前不改变原行", () =>
  exercise(async ({ edit, click, el, q, dom }) => {
    globalThis.BrowserToolboxI18n.message = (key) =>
      key === "studio07Variants" ? "{key}/{groups}/{value}/{variants}/{n}" : key;
    edit(
      "input",
      '{"orders":[{"id":1,"v":"a"},{"id":2,"v":"b"},{"id":1,"v":"c"},{"id":2,"v":"d"}]}',
    );
    click("run");
    await wait(40);
    q('[data-path="$.orders[*].v"]').click();
    await wait(250);
    const original = el("csvPreview").textContent;
    q('[data-value="key"]').click();
    await wait(250);
    assert.equal(q(".s07-warning strong").textContent, "id/2/1/2/4");
    assert.match(q(".s07-pending").textContent, /NotApplied/);
    assert.equal(el("apply").disabled, true);
    q('.s07-conflict input[value="3"]').click();
    click("forward");
    assert.equal(q(".s07-warning strong").textContent, "id/2/2/2/4");
    q('[data-value="json"]').click();
    await wait(250);
    assert.equal(q(".s07-warning strong").textContent, "id/2/2/2/4");
    click("prev");
    assert.equal(q(".s07-conflict input:checked").value, "3");
    assert.equal(el("csvPreview").textContent, original);
    el("conflict").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" }));
    await wait(250);
    assert.equal(el("csvPreview").textContent, original);
    assert.equal(el("apply"), null);
    q('[data-value="key"]').click();
    await wait(250);
    click("forward");
    q('.s07-conflict input[value="4"]').click();
    click("apply");
    await wait(250);
    assert.equal(el("csvPreview").textContent, "id,v\r\n1,a\r\n2,d");
  }));

Deno.test("07 → 03 新实例先出现空名单，接收结构化列后只读且原序完整", () =>
  exercise(async ({ ctx, view, click, sent, slice, options }) => {
    const { mount: mountBatch } = await import("../../../pages/tools/studio/text_batch/index.js");
    assert.equal(view.acceptInput(slice, options()), true);
    click("run");
    await wait(40);
    click("send");
    await wait();
    const [id, payload, { slot }] = sent[0];
    assert.equal(id, "text.batch");
    const frame = ui.createFrame({ id, titleKey: "batch" });
    document.body.append(frame.root);
    const target = mountBatch({
      ...ctx,
      ...frame,
      ...createLifecycle("03", ctx.signal, () => true),
    });
    const a = frame.root.querySelector('[data-s03="A"]');
    assert.equal(a.isConnected, true);
    assert.equal(a.value, "");
    assert.equal(a.readOnly, false);
    // 模拟宿主完成挂载后才投递，使用真实接收器检查只读切换。
    await wait();
    assert.equal(
      target.acceptInput({
        ...payload,
        slot,
        sourceTool: "json.extract",
        sourceRevision: view.revision,
        selectionRevision: view.selectionRevision,
      }, {
        slot,
        mode: "replace",
        targetRevision: target.revision,
        selectionRevision: target.selectionRevision,
        transferId: crypto.randomUUID(),
        signal: ctx.signal,
      }),
      true,
    );
    assert.equal(a.matches('[data-s03="A"][readonly]'), true);
    assert.equal(a.value, "1042\n1048\n1042\n1051");
    assert.equal(frame.root.querySelector('[data-s03="B"]').value, "");
  }));
