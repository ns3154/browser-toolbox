// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import { mount } from "../../../pages/tools/studio/text_batch/index.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { guard, inspectTransfer } from "../../../pages/tools/studio/shared/dialogs.js";
import { activeTool } from "../../../pages/tools/studio/shared/directory.js";
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function exercise(run) {
  const errors = [], vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e.message));
  const dom = new JSDOM("<!DOCTYPE html><body></body>", { virtualConsole: vc });
  const previous = globalThis.document, i18n = globalThis.BrowserToolboxI18n;
  globalThis.document = dom.window.document;
  globalThis.BrowserToolboxI18n = { message: (key) => key };
  const life = new AbortController(), signal = life.signal;
  try {
    const copies = [], downloads = [], sent = [];
    // 真实 W 组件和生命周期。剪贴板、下载和对外发送只断言调用参数。
    const ctx = {
      ...ui,
      ...ui.createFrame({ id: "text.batch", titleKey: "batch" }),
      ...createLifecycle("03", signal, () => true),
      signal,
      isCurrent: () => !signal.aborted,
      setDirty() {},
      canHandoff: activeTool,
      copy: (text) => {
        copies.push(text);
        return true;
      },
      download: (...args) => {
        downloads.push(args);
        return true;
      },
      handoff: (...args) => {
        sent.push(args);
        return { ok: true };
      },
      guard: (opts) => guard(opts, signal),
    };
    document.body.append(ctx.root);
    const view = mount(ctx), el = (k) => ctx.root.querySelector('[data-s03="' + k + '"]');
    const edit = (k, value, event = "input") => {
      const target = el(k);
      target.dispatchEvent(new dom.window.Event("beforeinput"));
      target.value = value;
      target.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
    };
    const options = (slot = "A", mode = "replace") => ({
      targetRevision: view.revision,
      selectionRevision: view.selectionRevision,
      transferId: crypto.randomUUID(),
      mode,
      slot,
      signal,
    });
    const click = (k) => el(k).click();
    await run({ ctx, view, el, edit, click, copies, downloads, sent, options, dom });
    life.abort();
    await wait();
    assert.deepEqual(errors, []);
  } finally {
    life.abort();
    dom.window.close();
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
    if (i18n) globalThis.BrowserToolboxI18n = i18n;
    else delete globalThis.BrowserToolboxI18n;
  }
}
Deno.test("03 DOM 预览隔离、应用、取消、撤销重做、独立完整查询", () =>
  exercise(async ({ el, edit, click, copies, downloads, sent, dom }) => {
    edit("scope", "ListA", "change");
    edit("split", "Custom", "change");
    edit("A", "001042||O'Neil|001042");
    click("String");
    await wait(250);
    const sql = "IN ('001042', 'O''Neil')";
    assert.equal(el("sql").textContent, sql);
    click("filter");
    edit("term", "Neil");
    await wait(240);
    assert.match(el("preview").textContent, /IN \('O''Neil'\)/);
    click("copyList");
    click("copyJoined");
    click("copySql");
    click("export");
    assert.deepEqual(copies, ["001042\nO'Neil", "001042, O'Neil", sql]);
    assert.deepEqual(downloads[0], ["001042, O'Neil", "result.txt"]);
    click("cancel");
    assert.equal(el("sql").textContent, sql);
    click("filter");
    edit("term", "Neil");
    await wait(240);
    click("apply");
    assert.equal(el("copySql").disabled, true);
    await wait(240);
    assert.equal(el("sql").textContent, "IN ('O''Neil')");
    click("undo");
    await wait(240);
    assert.equal(el("sql").textContent, sql);
    click("redo");
    await wait(240);
    assert.equal(el("sql").textContent, "IN ('O''Neil')");
    click("send");
    await wait();
    assert.deepEqual(sent[0], ["code.format", {
      kind: "code",
      language: "sql",
      text: "IN ('O''Neil')",
    }, { slot: "input" }]);
    click("full");
    assert.equal(el("query").value, "");
    assert.ok(el("send").disabled);
    const query = "select * from t where name IN ('O''Neil')";
    edit("query", query);
    click("send");
    await wait();
    assert.equal(sent[1][1].text, query);
    click("full");
    assert.equal(el("query").value, query);
    el("ListA").dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
    );
    await wait(230);
    assert.equal(el("Intersection").getAttribute("aria-pressed"), "true");
    assert.equal(el("copyList").disabled, true);
    assert.equal(el("sql").textContent, "");
  }));
Deno.test("03 DOM 真实 W 已有稿取消、另开、先下载、确认替换、撤销及追加", () =>
  exercise(async ({ view, el, edit, click, downloads, options }) => {
    edit("A", "old");
    el("A").setSelectionRange(1, 2);
    await wait();
    const slice = {
      sourceTool: "regex.test",
      slot: "A",
      kind: "column",
      text: "a\r\nb\n0",
      data: ["a\r\nb", "0"],
      count: 2,
      sourceRevision: 1,
      selectionRevision: 0,
    };
    const ask = () =>
      inspectTransfer(
        { ...slice, targetTool: "text.batch" },
        view.inspectInput("A"),
        () => view.download("A"),
      );
    const hit = (selector) => document.querySelector("dialog " + selector).click();
    const confirm = () => hit(".studio-dialog-buttons button:last-child");
    let choice = ask();
    hit(".studio-dialog-buttons button:first-child");
    assert.equal(await choice, false);
    assert.equal(el("A").value, "old");
    choice = ask();
    hit('[data-choice="new"]');
    confirm();
    assert.deepEqual(await choice, { ok: false, code: "NEW_INSTANCE" });
    assert.equal(el("A").value, "old");
    choice = ask();
    hit(".btn-soft");
    await wait();
    assert.deepEqual(downloads[0], ["old", "list-A.txt"]);
    assert.ok(document.querySelector("dialog"));
    assert.equal(el("A").value, "old");
    hit('[data-choice="replace"]');
    confirm();
    const answer = await choice;
    assert.equal(answer.mode, "replace");
    const opts = options("A", answer.mode);
    assert.equal(view.acceptInput(slice, opts), true);
    assert.equal(el("A").value, "a\nb\n0");
    assert.equal(el("A").readOnly, true);
    await wait(240);
    assert.equal(el("joined").textContent, "a\r\nb, 0");
    assert.equal(view.acceptInput(slice, { ...options(), transferId: opts.transferId }).ok, false);
    click("undo");
    assert.equal(el("A").value, "old");
    assert.deepEqual([el("A").selectionStart, el("A").selectionEnd], [1, 2]);
    choice = ask();
    hit('[data-choice="append"]');
    confirm();
    assert.equal(view.acceptInput(slice, options("A", (await choice).mode)), true);
    assert.equal(el("A").value, "old\na\nb\n0");
    click("undo");
    assert.equal(el("A").value, "old");
  }));
Deno.test("03 DOM 版本、选区、取消、单空记录、清空、过期和停止", () =>
  exercise(async ({ view, el, edit, click, options, dom }) => {
    const empty = {
      sourceTool: "regex.test",
      slot: "B",
      kind: "column",
      text: "",
      data: [""],
      missing: [true],
      types: ["missing"],
      rowNumbers: [8],
      columnNumber: 3,
      sourceRevision: 1,
      selectionRevision: 2,
    };
    const stale = options("B");
    edit("A", "42");
    const before = options("B");
    el("A").dispatchEvent(new dom.window.Event("select"));
    for (
      const bad of [stale, before, options("A"), { ...options("B"), transferId: "bad" }, {
        ...options("B"),
        signal: AbortSignal.abort(),
      }, options("B", "cursor")]
    ) assert.equal(view.acceptInput(empty, bad).ok, false);
    assert.equal(
      view.acceptInput({ ...empty, sourceTool: "curl.convert" }, options("B")).ok,
      false,
    );
    assert.equal(view.acceptInput({ ...empty, sourceRevision: -1 }, options("B")).ok, false);
    assert.equal(view.acceptInput(empty, options("B")), true);
    assert.equal(view.inspectInput("B").occupied, true);
    click("clearB");
    document.querySelector(".studio-guard .btn-danger").click();
    await wait();
    assert.equal(view.inspectInput("B").occupied, false);
    click("undo");
    assert.equal(view.inspectInput("B").occupied, true);
    edit("A", "99");
    click("stop");
    await wait(230);
    assert.ok(el("copySql").disabled);
    click("run");
    await wait(30);
    assert.equal(el("sql").textContent, "IN (99)");
    edit("A", "0");
    view.suspend();
    await wait(230);
    assert.equal(el("sql").textContent, "");
    view.resume();
    await wait(230);
    assert.equal(el("sql").textContent, "IN (0)");
  }));

Deno.test("03 DOM 仅 B 的新目标自动显示 B，保留 CR 与空串，撤销与重做恢复操作选择", () =>
  exercise(async ({ view, options, el, click }) => {
    const slice = {
      kind: "column",
      data: ["a\rb,c", ""],
      text: "a\rb,c\n",
      slot: "B",
      sourceTool: "regex.test",
      sourceRevision: 0,
      selectionRevision: 0,
    };
    assert.equal(view.acceptInput(slice, options("B")), true);
    await wait(240);
    assert.equal(el("ListB").getAttribute("aria-pressed"), "true");
    assert.equal(el("joined").textContent, "a\rb,c");
    click("undo");
    assert.equal(view.dirty, false);
    assert.equal(el("ListA").getAttribute("aria-pressed"), "true");
    click("redo");
    assert.equal(el("ListB").getAttribute("aria-pressed"), "true");
    click("drop");
    await wait(240);
    assert.equal(el("joined").textContent, "a\rb,c, ");
  }));
Deno.test("03 DOM 键盘、撤销回退、组合输入、复制失败、清空取消与迟到的文件", () =>
  exercise(async ({ view, ctx, el, edit, click, dom, options }) => {
    const key = (target, k) =>
      target.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, ctrlKey: true }),
      );
    assert.equal(
      view.acceptInput({ sourceTool: "selection", slot: "A", kind: "text", text: "41" }, options()),
      true,
    );
    assert.equal(
      view.acceptInput({ sourceTool: "selection", slot: "A", kind: "text", text: "42" }, options())
        .ok,
      false,
    );
    key(el("A"), "z");
    assert.equal(el("A").value, "");
    key(el("A"), "y");
    assert.equal(el("A").value, "41");
    el("A").dispatchEvent(new dom.window.Event("compositionstart"));
    edit("A", "42");
    await wait(230);
    assert.equal(el("copySql").disabled, true);
    el("A").dispatchEvent(new dom.window.Event("compositionend"));
    await wait(240);
    ctx.copy = () => false;
    click("copySql");
    await wait();
    assert.equal(document.activeElement.value, "IN (42)");
    click("clearA");
    document.querySelector(".studio-guard .studio-dialog-buttons button").click();
    await wait();
    assert.equal(el("A").value, "42");
    const file = ctx.root.querySelector('input[type="file"]');
    let finish;
    ctx.readText = () => new Promise((resolve) => finish = resolve);
    Object.defineProperty(file, "files", { value: [{ name: "test.txt" }] });
    file.dispatchEvent(new dom.window.Event("change"));
    assert.ok(view.busy);
    edit("A", "43");
    finish({ text: "不应覆盖" });
    await wait();
    assert.equal(el("A").value, "43");
    assert.ok(!view.busy);
  }));

Deno.test("03 DOM 完整查询组字禁止发送，异步计算不覆盖选区，结束只发最终文本", () =>
  exercise(async ({ el, edit, click, sent, dom }) => {
    edit("A", "42,43");
    click("full");
    const query = el("query"), send = el("send");
    const initial = "select id from t",
      partial = "select ming from t",
      final = "select 名称 from t";
    edit("query", initial);
    query.setSelectionRange(7, 9, "backward");
    assert.equal(send.disabled, false);
    query.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    const blockedAtStart = send.disabled;
    edit("query", partial);
    query.setSelectionRange(7, 11, "backward");
    const blockedAtInput = send.disabled;
    click("send");
    await wait(240);
    const blockedAfterRender = send.disabled;
    assert.equal(el("sql").textContent, "IN (42, 43)");
    assert.equal(query.value, partial);
    assert.equal(document.activeElement, query);
    assert.deepEqual([query.selectionStart, query.selectionEnd, query.selectionDirection], [
      7,
      11,
      "backward",
    ]);
    send.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await wait();
    assert.deepEqual({
      blockedAtStart,
      blockedAtInput,
      blockedAfterRender,
      texts: sent.map((call) => call[1].text),
    }, { blockedAtStart: true, blockedAtInput: true, blockedAfterRender: true, texts: [] });
    // 某些输入法在结束事件前已经提交控件值，之后没有额外 input。
    query.value = final;
    query.setSelectionRange(9, 9);
    query.dispatchEvent(
      new dom.window.CompositionEvent("compositionend", { bubbles: true, data: "名称" }),
    );
    assert.equal(send.disabled, false);
    assert.equal(query.value, final);
    assert.deepEqual([query.selectionStart, query.selectionEnd], [9, 9]);
    click("send");
    await wait();
    assert.deepEqual(sent.map((call) => call[1].text), [final]);
    click("undo");
    assert.equal(query.value, initial);
    assert.deepEqual([query.selectionStart, query.selectionEnd], [7, 9]);
    click("redo");
    assert.equal(query.value, final);
    assert.deepEqual([query.selectionStart, query.selectionEnd], [9, 9]);
  }));

Deno.test("03 DOM 完整查询组字取消、重复终止输入与迟到的计算均保留编辑位置", () =>
  exercise(async ({ el, edit, click, sent, dom, view }) => {
    click("full");
    const query = el("query"),
      compose = (type) =>
        query.dispatchEvent(new dom.window.CompositionEvent(type, { bubbles: true }));
    compose("compositionstart");
    edit("query", "pin");
    assert.ok(view.dirty);
    edit("query", "");
    compose("compositionend");
    assert.equal(view.dirty, false);
    assert.ok(el("send").disabled);
    assert.ok(el("undo").disabled);
    edit("A", "123");
    const complete = "select 订单 from t";
    compose("compositionstart");
    edit("query", "select ding from t");
    edit("query", complete);
    query.setSelectionRange(7, 9, "backward");
    compose("compositionend");
    query.dispatchEvent(
      new dom.window.InputEvent("input", { bubbles: true, inputType: "insertCompositionText" }),
    );
    assert.equal(el("send").disabled, false);
    await wait(240);
    assert.equal(el("sql").textContent, "IN (123)");
    assert.equal(document.activeElement, query);
    assert.equal(query.value, complete);
    assert.deepEqual([query.selectionStart, query.selectionEnd, query.selectionDirection], [
      7,
      9,
      "backward",
    ]);
    click("send");
    await wait();
    assert.deepEqual(sent.map((call) => call[1].text), [complete]);
    click("undo");
    assert.equal(query.value, "");
    click("redo");
    assert.equal(query.value, complete);
  }));

Deno.test("03 两栏独立滚动，标记重绘和换行切换不锁定旧尺寸", () =>
  exercise(async ({ el, edit, click, dom }) => {
    edit("A", "1042,1042");
    edit("B", "中日한字,中日한字");
    await wait(250);
    const check = (key, x, y) => {
      const layer = el(key).previousElementSibling;
      assert.ok(layer.querySelector("mark"));
      assert.deepEqual([layer.scrollLeft, layer.scrollTop], [x, y]);
      assert.deepEqual([layer.style.width, layer.style.height], ["", ""]);
    };
    const scroll = (key, x, y) => {
      const area = el(key);
      area.scrollLeft = x;
      area.scrollTop = y;
      area.dispatchEvent(new dom.window.Event("scroll"));
    };
    scroll("A", 21, 37);
    check("A", 21, 37);
    check("B", 0, 0);
    scroll("B", 42, 85);
    click("wrap");
    check("A", 21, 37);
    check("B", 42, 85);
    click("Difference");
    await wait(250);
    check("B", 42, 85);
    scroll("A", 0, 0);
    check("A", 0, 0);
    check("B", 42, 85);
  }));

Deno.test("03V 双名单精确范围、宽字符、大小写和替换后的原值、组字与撤销", () =>
  exercise(async ({ el, edit, click, dom }) => {
    const check = (key, expected) => {
      const mirror = el(key).previousElementSibling;
      assert.equal(mirror.getAttribute("aria-hidden"), "true");
      assert.equal(mirror.textContent, el(key).value);
      assert.deepEqual(
        [...mirror.querySelectorAll("mark")].map((mark) => {
          const start = Number(mark.dataset.start), end = Number(mark.dataset.end);
          assert.equal(el(key).value.slice(start, end), mark.textContent);
          return [start, end, mark.textContent];
        }),
        expected,
      );
    };
    edit("A", "1042, 1048, 1042, 1051");
    edit("B", "漢한あ\n\t漢한あ ,漢한あ");
    await wait(250);
    check("A", [[12, 16, "1042"]]);
    check("B", [[5, 8, "漢한あ"], [10, 13, "漢한あ"]]);
    click("OnlyA");
    await wait(250);
    check("A", [[12, 16, "1042"]]);
    click("Difference");
    await wait(250);
    check("A", [[12, 16, "1042"]]);
    edit("A", "🧰,猫, CAT ,  cat");
    edit("find", "猫", "change");
    edit("replacement", "cat", "change");
    edit("casing", "Upper", "change");
    await wait(250);
    check("A", [[6, 9, "CAT"], [13, 16, "cat"]]);
    const a = el("A");
    a.setSelectionRange(6, 9);
    a.dispatchEvent(new dom.window.CompositionEvent("compositionstart"));
    edit("A", "🧰,猫, hou ,  cat");
    assert.equal(a.previousElementSibling.textContent, "");
    assert.equal(el("copyList").disabled, true);
    a.value = "🧰,猫, 猴 ,  cat";
    a.dispatchEvent(new dom.window.CompositionEvent("compositionend"));
    await wait(250);
    check("A", [[11, 14, "cat"]]);
    click("undo");
    assert.deepEqual([a.selectionStart, a.selectionEnd], [6, 9]);
    await wait(250);
    check("A", [[6, 9, "CAT"], [13, 16, "cat"]]);
  }));

Deno.test("03V 自定义单名单保留独立复制、实际步骤、未应用预览及撤销", () =>
  exercise(async ({ ctx, el, edit, click, copies }) => {
    edit("scope", "ListA", "change");
    edit("split", "Custom", "change");
    edit("A", "001042||O'Neil|001042");
    click("String");
    await wait(250);
    assert.equal(el("copyList").parentElement, ctx.actions);
    assert.equal(el("copySql").parentElement, ctx.actions);
    const mark = el("A").previousElementSibling.querySelector("mark");
    assert.deepEqual([mark.dataset.start, mark.dataset.end, mark.textContent], [
      "15",
      "21",
      "001042",
    ]);
    assert.deepEqual(
      [...el("steps").querySelectorAll("tr:not(.s03-detail)")].map(
        (tr) => [tr.dataset.step, tr.cells[1].textContent],
      ),
      [["Split", "1 → 4"], ["Drop", "4 → 3"], ["Unique", "3 → 2"]],
    );
    assert.equal(el("ids").textContent, "001042, O'Neil");
    click("filter");
    edit("term", "Neil");
    await wait(250);
    assert.deepEqual([...el("preview").children].map((c) => c.textContent), [
      "O'Neil",
      "IN ('O''Neil')",
    ]);
    click("copyList");
    click("copySql");
    assert.deepEqual(copies, ["001042\nO'Neil", "IN ('001042', 'O''Neil')"]);
    click("apply");
    await wait(250);
    assert.equal(el("ids").textContent, "O'Neil");
    assert.equal(el("A").previousElementSibling.textContent, "");
    click("undo");
    await wait(250);
    assert.equal(el("ids").textContent, "001042, O'Neil");
    edit("scope", "Both", "change");
    assert.equal(el("export").parentElement, ctx.actions);
    assert.equal(el("B").closest(".s03-pane").hidden, false);
  }));

Deno.test("03V 用 07 真实提取列分别接收至 A、B，保留列号和原序", async () => {
  const { extract } = await import("../../../pages/tools/studio/json_extract/extract.js");
  const { slice } = extract({
    text: JSON.stringify({ orders: [1042, 1048, 1042, 1051].map((id, i) => ({ other: i, id })) }),
    paths: ["$.orders[*].other", "$.orders[*].id"],
    selected: 1,
  });
  assert.deepEqual(slice.data, ["1042", "1048", "1042", "1051"]);
  assert.equal(slice.columnNumber, 2);
  await exercise(async ({ view, options, el, click, downloads }) => {
    for (const slot of ["A", "B"]) {
      assert.equal(
        view.acceptInput({
          ...slice,
          slot,
          sourceTool: "json.extract",
          sourceRevision: 1,
          selectionRevision: 0,
        }, options(slot)),
        true,
      );
      await wait(250);
      assert.equal(el(slot).value, "1042\n1048\n1042\n1051");
      assert.equal(el(slot).readOnly, true);
      const token = el(slot).previousElementSibling.querySelector("mark");
      assert.deepEqual([token.dataset.start, token.dataset.end, token.textContent], [
        "10",
        "14",
        "1042",
      ]);
      click("files" + slot);
      assert.equal(el("save" + slot).parentNode.hidden, false);
      click("save" + slot);
      assert.deepEqual(
        JSON.parse(downloads.at(-1)[0]).map((c) => [c.value, c.row, c.column, c.type]),
        slice.data.map((v, i) => [v, i + 1, 2, "number"]),
      );
    }
    assert.equal(el("sql").textContent, "IN (1042, 1048, 1051)");
  });
});
