// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import { mount } from "../../../pages/tools/studio/cron_expression/index.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { guard } from "../../../pages/tools/studio/shared/dialogs.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";

// 真实工作台节点、对话框、生命周期与推算器；仅替换系统剪贴板、文件下载和语言服务。
async function fixture(fn) {
  const errors = [], vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM('<html lang="zh-CN"><body></body></html>', { virtualConsole: vc });
  const win = dom.window, previous = globalThis.document, i18n = globalThis.BrowserToolboxI18n;
  globalThis.document = win.document;
  globalThis.BrowserToolboxI18n = { message: (key) => key };
  const ac = new win.AbortController(), copies = [], downloads = [];
  const frame = ui.createFrame({ id: "cron.expression", titleKey: "cron" });
  const ctx = {
    ...ui,
    ...frame,
    ...createLifecycle("05", ac.signal, () => true),
    signal: ac.signal,
    isCurrent: () => !ac.signal.aborted,
    guard: (opts) => guard(opts, ac.signal),
    setDirty() {},
    t: (k, v = {}) => k + JSON.stringify(v),
    copy: (s) => copies.push(s),
    download: (...args) => {
      downloads.push(args);
      return true;
    },
  };
  document.body.append(frame.root);
  try {
    const before = Date.now();
    const view = mount(ctx);
    const after = Date.now();
    const el = (s) => document.querySelector(s.startsWith("!") ? s.slice(1) : ".s05-" + s);
    const put = (s, value, event = "input") => {
      const e = el(s);
      e.value = value;
      e.dispatchEvent(new win.Event(event, { bubbles: true }));
    };
    const rows = () => [...document.querySelectorAll(".s05-result time")].map((x) => x.textContent);
    await fn({ before, after, ctx, view, el, put, rows, win, copies, downloads });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(errors, []);
  } finally {
    ac.abort();
    win.close();
    globalThis.document = previous;
    globalThis.BrowserToolboxI18n = i18n;
  }
}
Deno.test("05 DOM 空白、双向生成、错误保留、复制和切换", () =>
  fixture(({ before, after, el, put, rows, copies, win }) => {
    assert.equal(el("expression").value, "");
    assert.deepEqual(rows(), []);
    assert.equal(el("zone").value, Intl.DateTimeFormat().resolvedOptions().timeZone);
    const local = (ms) =>
      new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(
        "T",
        " ",
      );
    assert.ok(el("start").value >= local(before) && el("start").value <= local(after));
    put("zone", "Asia/Shanghai", "change");
    put("start", "2027-01-01 09:01");
    put("expression", "0 9 * * 1-5");
    assert.equal(rows().length, 6);
    assert.equal(rows()[0], "2027-01-04 09:00:00");
    el("copy").click();
    assert.deepEqual(copies, ["0 9 * * 1-5"]);
    put("hour", "10", "change");
    assert.equal(el("expression").value, "0 10 * * 1-5");
    assert.equal(rows()[0], "2027-01-01 10:00:00");
    put("fields input", "15");
    assert.equal(el("minute").value, "15");
    el("![data-day='6']").click();
    assert.equal(el("expression").value, "15 10 * * 1,2,3,4,5,6");
    for (const s of ["61 11 * * 2", "0 0 31 2 *", "0 0 9 * * ?"]) {
      put("expression", s);
      assert.equal(el("expression").value, s);
      assert.equal(el("hour").value, "10");
      assert.equal(el("minute").value, "15");
      assert.deepEqual(rows(), []);
      assert.ok(el("copy").disabled);
      assert.ok(el("message").textContent);
    }
    el("switch").click();
    assert.equal(el("expression").value, "0 0 9 * * ?");
    assert.equal(rows()[0], "2027-01-02 09:00:00");
    put("expression", "0 0 9 ? * MON-FRI 2027");
    el("![data-value=linux]").click();
    assert.match(el("message").textContent, /Loss/);
    assert.equal(el("expression").value, "0 0 9 ? * MON-FRI 2027");
    put("year", "", "change");
    el("![data-value=linux]").click();
    assert.equal(el("expression").value, "0 9 * * 1-5");
    el("expression").dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }),
    );
    assert.equal(el("expression").value, "0 0 9 ? * MON-FRI");
    el("redo").click();
    assert.equal(el("expression").value, "0 9 * * 1-5");
    put("expression", "字".repeat(1366));
    assert.equal(el("expression").value, "0 9 * * 1-5");
    assert.match(el("! .studio-toast").textContent, /Limit/);
  }));
Deno.test("05 DOM 时区、起点偏移和明确年份跳时", () =>
  fixture(({ el, put, rows }) => {
    put("expression", "0 30 2 14 3 ? 2027");
    el("switch").click();
    put("zone", "America/New_York", "change");
    put("start", "2027-03-01 00:00");
    const label = () => el("zone").selectedOptions[0].textContent;
    assert.equal(label(), "America/New_York (UTC-5)");
    put("start", "2027-07-01 12:00");
    assert.equal(label(), "America/New_York (UTC-4)");
    put("start", "2027-03-01 00:00");
    assert.match(el("message").textContent, /Missing/);
    assert.deepEqual(rows(), []);
    put("expression", "0 30 1 * * ?");
    put("start", "2027-11-07 01:15");
    assert.match(el("message").textContent, /Fold/);
    assert.equal(label(), "America/New_York");
    put("!select[aria-label^='studio05Offset']", "-14400", "change");
    assert.equal(label(), "America/New_York (UTC-4)");
    assert.equal(rows()[0], rows()[1]);
    assert.match(el("result").textContent, /UTC-04:00.*UTC-05:00/);
    put("count", "101");
    assert.deepEqual(rows(), []);
    put("count", "1");
    assert.equal(rows().length, 1);
    put("start", "2027-03-14 02:30");
    assert.deepEqual(rows(), []);
    assert.match(el("message").textContent, /Gap/);
    assert.equal(label(), "America/New_York");
    put("zone", "Asia/Shanghai", "change");
    assert.equal(label(), "Asia/Shanghai (UTC+8)");
    put(
      "zone",
      [...el("zone").options].find((o) => /^Asia\/Kath?mandu$/.test(o.value)).value,
      "change",
    );
    assert.match(label(), /UTC\+05:45/);
    put("start", "2027-02-30 00:00");
    assert.equal(label(), el("zone").value);
  }));
Deno.test("05 DOM 选区接收、拒绝过期和重放、取消、先下载、确认与撤销", () =>
  fixture(async ({ view, el, downloads, win }) => {
    const slice = { kind: "text", sourceTool: "selection", slot: "input", text: "0 8 * * *" };
    const options = {
      mode: "replace",
      slot: "input",
      transferId: "a",
      targetRevision: 0,
      selectionRevision: 0,
    };
    for (const x of [{ sourceTool: "json.format" }, { slot: "A" }, { text: "a".repeat(4097) }]) {
      assert.equal(view.acceptInput({ ...slice, ...x }, options), false);
    }
    assert.equal(view.acceptInput(slice, options), true);
    assert.equal(view.acceptInput(slice, { ...options, transferId: "b" }), false);
    options.targetRevision = view.revision;
    assert.equal(view.acceptInput(slice, options), false);
    assert.equal(
      view.acceptInput(slice, { ...options, transferId: "b", selectionRevision: 1 }),
      false,
    );
    assert.equal(
      view.acceptInput({ ...slice, text: "15 10 * * *" }, { ...options, transferId: "b" }),
      true,
    );
    el("undo").click();
    assert.equal(el("expression").value, slice.text);
    el("clear").click();
    el("!dialog").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }));
    await Promise.resolve();
    assert.equal(el("expression").value, slice.text);
    el("clear").click();
    el("!dialog .btn-soft").click();
    await Promise.resolve();
    assert.deepEqual(downloads, [[slice.text, "cron.txt", "text/plain;charset=utf-8"]]);
    assert.equal(el("expression").value, slice.text);
    assert.ok(el("!dialog.studio-guard-retained"));
    el("!dialog .btn-danger").click();
    await Promise.resolve();
    assert.equal(el("expression").value, "");
    el("undo").click();
    assert.equal(el("expression").value, slice.text);
  }));
Deno.test("05 DOM 主动加载工作日只填写规则，保留自选起点及时区", () =>
  fixture(({ el, put, rows }) => {
    put("zone", "UTC", "change");
    put("start", "2030-04-01 08:30:45");
    el("example").click();
    assert.equal(el("expression").value, "0 9 * * 1-5");
    assert.equal(el("zone").value, "UTC");
    assert.equal(el("start").value, "2030-04-01 08:30:45");
    assert.equal(rows()[0], "2030-04-01 09:00:00");
    el("undo").click();
    el("![data-value=quartz]").click();
    el("example").click();
    assert.equal(el("expression").value, "0 0 9 ? * MON-FRI");
    assert.equal(rows()[0], "2030-04-01 09:00:00");
  }));
Deno.test("05 DOM 连续键入合并、组合输入和迟到重算失效", () =>
  fixture(async ({ el, rows, win, put }) => {
    put("zone", "UTC", "change");
    put("start", "2030-04-01 08:30:00");
    const source = el("expression");
    for (const c of "0 9 * * *") {
      source.dispatchEvent(new win.Event("beforeinput"));
      source.value += c;
      source.dispatchEvent(new win.InputEvent("input", { data: c, inputType: "insertText" }));
    }
    assert.deepEqual(rows(), []);
    assert.ok(el("copy").disabled);
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(rows()[0], "2030-04-01 09:00:00");
    el("undo").click();
    assert.equal(source.value, "");
    el("redo").click();
    source.dispatchEvent(new win.CompositionEvent("compositionstart"));
    put("expression", "0 8 * * *");
    assert.deepEqual(rows(), []);
    source.dispatchEvent(new win.CompositionEvent("compositionend"));
    put("expression", "0 12 * * *");
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(rows()[0], "2030-04-01 12:00:00");
  }));
Deno.test("05 DOM 复杂字段保留，年月日和秒的条件反向生成", () =>
  fixture(({ el, put, rows }) => {
    put("zone", "UTC", "change");
    put("start", "2032-02-01 00:00");
    el("![data-value=quartz]").click();
    for (
      const [key, v] of [["month", "2"], ["day", "29"], ["year", "2032"], ["hour", "12"], [
        "minute",
        "15",
      ], ["second", "5"]]
    ) {
      put(key, v, "change");
    }
    assert.equal(el("expression").value, "5 15 12 29 2 ? 2032");
    assert.deepEqual(rows(), ["2032-02-29 12:15:05"]);
    put("expression", "5 15 12 LW FEB ? 2032");
    assert.ok(el("day").disabled);
    assert.ok(el("![data-day='1']").disabled);
    put("hour", "13", "change");
    assert.equal(el("expression").value, "5 15 13 LW FEB ? 2032");
    assert.deepEqual(rows(), ["2032-02-27 13:15:05"]);
  }));
