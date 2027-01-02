// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { guard, inspectTransfer } from "../../../pages/tools/studio/shared/dialogs.js";
import { apply, prepare } from "../../../pages/tools/studio/shared/transfer.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
import { mount } from "../../../pages/tools/studio/json_entity/index.js";
import { fixes, multi, sample } from "../../e2e/studio/08/fixtures.js";
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function exercise(test) {
  const errors = [], vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String(e)));
  const dom = new JSDOM("<body></body>", { virtualConsole: vc });
  const prior = globalThis.document, i18n = globalThis.BrowserToolboxI18n;
  globalThis.document = dom.window.document;
  globalThis.BrowserToolboxI18n = { message: (k) => k };
  const life = new AbortController(), signal = life.signal;
  try {
    const copies = [], files = [];
    // 仅记录剪贴板和下载边界。Worker、共享数据层、交接版本检查、编辑历史与对话框均为实际模块。
    const ctx = {
      ...ui,
      ...ui.createFrame({ id: "json.entity", titleKey: "title" }),
      ...createLifecycle("08", signal, () => true),
      signal,
      isCurrent: () => !signal.aborted,
      setDirty() {},
      copy: (text) => {
        copies.push(text);
        return true;
      },
      download: (...args) => {
        files.push(args);
        return true;
      },
      guard: (options) => guard(options, signal),
    };
    document.body.append(ctx.root);
    const view = mount(ctx), session = { view, ctx, id: "json.entity" };
    const q = (s) => document.querySelector(s),
      click = (s) => q(s).click(),
      source = q(".s08-source");
    const edit = (s, value, event = "input") => {
      const el = q(s);
      el.value = value;
      el.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
    };
    const run = async () => {
      click("#s08-run");
      for (let i = 0; i < 180; i++) {
        if (!q("#s08-zip").disabled) return;
        await wait(15);
      }
      assert.fail("等待真实的 Worker 超时 " + q("#tool-status").textContent);
    };
    const options = (mode = "replace") => ({
      slot: "sample",
      targetRevision: view.revision,
      selectionRevision: view.inspectInput().selectionRevision,
      mode,
      signal,
      transferId: crypto.randomUUID(),
    });
    const slice = {
      sourceTool: "json.format",
      kind: "json",
      text: sample,
      slot: "sample",
      sourceRevision: 1,
      selectionRevision: 0,
    };
    await test({
      ctx,
      view,
      session,
      q,
      click,
      source,
      edit,
      run,
      files,
      copies,
      options,
      slice,
      signal,
    });
    await wait(20);
    assert.deepEqual(errors, []);
  } finally {
    life.abort();
    dom.window.close();
    globalThis.document = prior;
    globalThis.BrowserToolboxI18n = i18n;
  }
}
Deno.test("08 DOM 真实推断、临时导出保护、语言切换和可撤销输入", () =>
  exercise(async ({ edit, run, q, click, copies, files, source, view }) => {
    edit(".s08-source", multi);
    await run();
    click("#s08-copy");
    click("dialog .studio-dialog-buttons button");
    await wait();
    assert.equal(copies.length, 0);
    click("#s08-zip");
    click("dialog .btn-danger");
    await wait();
    assert((await files[0][0].text()).includes("studio08Pending"));
    click("#s08-review");
    for (const [key, [kind]] of Object.entries(fixes)) {
      const selector = '[data-path="$.' + key + '"] [data-control=kind]';
      const pending = q(selector);
      assert.equal(pending.value, "");
      assert.equal(
        q("#" + pending.getAttribute("aria-describedby")).textContent,
        "* studio08Pending",
      );
      assert(!pending.selectedOptions[0].textContent.includes("studio08Pending"));
      edit(selector, kind, "change");
      assert.equal(q(selector).hasAttribute("aria-describedby"), false);
    }
    click("#s08-run");
    assert(!q(".s08-code").textContent.includes("studio08Pending"));
    assert(q(".s08-code").textContent.includes("BigDecimal amount"));
    click('.s08-language [data-value="ts"]');
    assert.match(q(".s08-code").textContent, /coupon\?: string \| null/);
    click('.s08-language [data-value="kt"]');
    assert.match(q(".s08-code").textContent, /tags: List<String>/);
    click("#s08-all");
    await wait();
    assert.match(copies[0], /Buyer.kt/);
    click("#s08-back");
    edit(".s08-source", "{");
    assert(q("#s08-download").disabled);
    click("#s08-undo");
    assert.equal(source.value, multi);
    await run();
    assert.match(q(".s08-code").textContent, /BigDecimal/);
    click("#s08-clear");
    click("dialog .btn-soft");
    await wait();
    assert.equal(files.at(-1)[0], multi);
    click("dialog .btn-danger");
    await wait();
    assert.equal(source.value, "");
    click("#s08-undo");
    assert.equal(source.value, multi);
    assert(view.dirty);
  }));
Deno.test("08 DOM 已有目标取消、另开、下载、替换、追加、单次撤销、非法交接及迟到结果", () =>
  exercise(
    async ({ edit, run, q, click, files, source, view, session, options, slice, signal }) => {
      edit(".s08-source", multi);
      await run();
      click("#s08-review");
      edit('[data-path="$.amount"] [data-control=kind]', "BigDecimal", "change");
      click("#s08-back");
      const old = q(".s08-code").textContent;
      assert.match(old, /BigDecimal amount/);
      const summary = { ...slice, targetTool: "json.entity", signal };
      const ask = () => inspectTransfer(summary, view.inspectInput(), view.download);
      {
        let answer = ask();
        click("dialog .studio-dialog-buttons button");
        assert.equal(await answer, false);
        assert.equal(source.value, multi);
        answer = ask();
        click('[data-choice="new"]');
        click("dialog .btn-primary");
        assert.equal((await answer).code, "NEW_INSTANCE");
        assert.equal(source.value, multi);
        answer = ask();
        click("dialog .btn-soft");
        await wait();
        assert.equal(files[0][0], multi);
        assert.equal(source.value, multi);
        click('[data-choice="replace"]');
        click("dialog .btn-danger-outline");
        assert.equal((await answer).mode, "replace");
      }
      const v = view.revision;
      for (const text of ['{"x":1,"x":2}', "{", "{} {}", "[]", "1", "x".repeat(LIMITS.textBytes)]) {
        const result = await prepare(session, { ...slice, text }, options("append"));
        assert.equal(result.ok, false, text.slice(0, 20));
        assert.equal(source.value, multi);
        assert.equal(view.revision, v);
        assert.equal(q(".s08-code").textContent, old);
      }
      for (
        const patch of [{ sourceTool: "text.batch" }, { sourceRevision: -1 }, { slot: "input" }]
      ) assert.equal((await prepare(session, { ...slice, ...patch }, options())).ok, false);
      const ctrl = new AbortController(),
        pending = prepare(session, slice, { ...options(), signal: ctrl.signal });
      ctrl.abort();
      await assert.rejects(pending);
      assert.equal(source.value, multi);
      assert.equal(q(".s08-code").textContent, old);
      let o = options(), p = await prepare(session, slice, o);
      assert(p.ok);
      source.setSelectionRange(1, 3);
      assert.equal(apply(session, slice, { ...o, prepared: p.prepared }).ok, false);
      assert.equal(source.value, multi);
      o = options();
      p = await prepare(session, slice, o);
      assert(p.ok);
      assert.equal(
        view.acceptInput({ ...slice, selectionRevision: 1 }, { ...o, prepared: p.prepared }).ok,
        false,
      );
      assert.equal(view.acceptInput(slice, { ...o, prepared: p.prepared }).ok, false);
      for (const mode of ["replace", "append"]) {
        o = options(mode);
        p = await prepare(session, slice, o);
        assert(p.ok);
        assert.equal(apply(session, slice, { ...o, prepared: p.prepared }), true);
        assert.equal(source.value, mode === "replace" ? sample : multi + "\n" + sample);
        click("#s08-undo");
        assert.equal(source.value, multi);
        assert.equal(source.selectionStart, 1);
        assert.equal(source.selectionEnd, 3);
        await run();
        assert.equal(q(".s08-code").textContent, old);
      }
      const late = prepare(session, slice, options());
      edit(".s08-source", "{}");
      await assert.rejects(late);
      await wait(30);
      assert.equal(source.value, "{}");
    },
  ));
Deno.test("08 DOM 普通选区接收可修正的文本，过期计算不能回填", () =>
  exercise(async ({ view, session, options, source, click, q, edit }) => {
    const input = { sourceTool: "selection", kind: "text", slot: "sample", text: "{" };
    const o = options(), result = await prepare(session, input, o);
    assert.equal(apply(session, input, { ...o, prepared: result.prepared }), true);
    assert.equal(source.value, "{");
    click("#s08-run");
    await wait(150);
    assert(q("#s08-locate"));
    edit(".s08-source", sample);
    click("#s08-run");
    click("#s08-stop");
    await wait(250);
    assert.equal(q(".s08-code").textContent, "");
    assert(q("#s08-zip").disabled);
    assert.equal((await view.prepareInput(input, options())).ok, false);
  }));
Deno.test("08 DOM 第 86 项映射、焦点、滚动、保留页长与明确改名", () =>
  exercise(async ({ edit, run, q, click }) => {
    const many = Object.fromEntries(Array.from({ length: 95 }, (_, i) => ["sample_" + i, 1]));
    edit(".s08-source", JSON.stringify(many));
    await run();
    click('.s08-language [data-value="ts"]');
    edit('select:has(option[value="camel"])', "camel", "change");
    click("#s08-review");
    click(".s08-container > button");
    const late = '[data-path="$.sample_85"]';
    assert.equal(q(late + " .s08-map").textContent, "→ sample85");
    const selector = late + ' [data-control="nullable"]';
    q(selector).focus();
    q(".s08-container").scrollTop = 823;
    edit(selector, "1", "change");
    assert.equal(q(selector), document.activeElement);
    assert.equal(q(".s08-container").scrollTop, 823);
    assert(q(".s08-code").textContent.includes("sample85: number | null"));
    click("#s08-back");
    click('.s08-language [data-value="java"]');
    edit(".s08-source", '{"first":{"item":{"a":1}},"second":{"item":{"b":1}}}');
    await run();
    click("#s08-review");
    const name = '[data-path="$.second.item"] [data-control="className"]';
    edit(name, "NewItem", "change");
    assert(q(".s08-code").textContent.includes("studio08Pending"));
    click('[data-path="$.second.item"] [data-control="name"]');
    assert(!q(".s08-code").textContent.includes("studio08Pending"));
    assert(q(".s08-files").textContent.includes("NewItem.java"));
  }));
Deno.test("08 DOM 源码只使用文本节点、超量手动确认、路径与过期 ID", () =>
  exercise(async ({ edit, run, q, click, view, options, slice, session, source }) => {
    const attack = JSON.stringify({ "<img src=x onerror=alert(1)>": "<script>", "__proto__x": 2 });
    edit(".s08-source", attack);
    await run();
    assert.equal(q(".s08-board img,.s08-board script"), null);
    edit("#s08-path", "$.bad[");
    click("#s08-run");
    await wait(150);
    click("#s08-locate");
    assert.equal(q("#s08-path"), document.activeElement);
    edit("#s08-path", "$");
    await run();
    const large = { ...slice, text: '{"note":"' + "x".repeat(LIMITS.manualBytes) + '"}' };
    const pending = prepare(session, large, options());
    click("dialog .studio-dialog-buttons button");
    assert.equal((await pending).code, "CANCELLED");
    assert.equal(source.value, attack);
    const o = options(), p = await prepare(session, slice, o);
    assert(p.ok);
    assert.equal(apply(session, slice, { ...o, prepared: p.prepared }), true);
    assert.equal(
      (await view.prepareInput(slice, { ...options(), transferId: o.transferId })).code,
      "TRANSFER_EXPIRED",
    );
    assert.equal(source.value, sample);
  }));

Deno.test("08 DOM 五语临时推断说明与四个原生下拉分别关联", async () => {
  for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
    const messages = JSON.parse(
      await Deno.readTextFile(
        new URL("../../../_locales/" + locale + "/messages.json", import.meta.url),
      ),
    );
    await exercise(async ({ edit, run, q, click }) => {
      globalThis.BrowserToolboxI18n.message = (key) => messages[key]?.message ?? key;
      edit(".s08-source", multi);
      await run();
      click("#s08-review");
      const ids = new Set();
      for (const key of Object.keys(fixes)) {
        const pick = q('[data-path="$.' + key + '"] [data-control=kind]');
        const id = pick.getAttribute("aria-describedby");
        ids.add(id);
        assert.equal(q("#" + id).textContent, "* " + messages.studio08Pending.message);
        assert.equal(pick.value, "");
      }
      assert.equal(ids.size, 4);
    });
  }
});
