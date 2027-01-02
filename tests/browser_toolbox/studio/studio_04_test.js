// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { runRegex } from "../../../pages/tools/studio/shared/regex/index.js";
import { blank, editText, history, scan, validate } from "../../../pages/tools/studio/regex_test/model.js";
import { mount } from "../../../pages/tools/studio/regex_test/index.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import { prepareTransfer } from "../../../pages/tools/studio/shared/handoff/index.js";

const text = "已付 ORD-1042，待付 ORD-1048", pattern = "ORD-(\\d{4})";
Deno.test("04 原字符串区间、分组提取、替换和纯搜索", async () => {
  const r = await runRegex({ pattern, text, replacement: "订单#$1" });
  assert.deepEqual(r.matches.map((m) => [m.start, m.end, m.groups[1].start, m.groups[1].end]), [[
    3,
    11,
    7,
    11,
  ], [15, 23, 19, 23]]);
  assert.deepEqual(r.extracted, ["1042", "1048"]);
  assert.equal(r.replaced, "已付 订单#1042，待付 订单#1048");
  const log = await runRegex({
    pattern: "lin@.*|Preparing",
    text: "lin@example.test\nPreparing\nlin@example.test",
  });
  assert.equal(log.matches.length, 3);
  assert.equal(log.replaced, null);
  assert.equal(
    (await runRegex({ pattern: "^A.b", flags: "ims", text: "z\na\nb" })).matches.length,
    1,
  );
});
Deno.test("04 空命中、空捕获、未参与、前后断言及原生替换语义", async () => {
  const r = await runRegex({ pattern: "(a)?()", text: "😀", replacement: "!" });
  assert.deepEqual(r.matches.map((m) => m.start), [0, 1, 2]);
  assert.equal(r.matches[0].groups[1], null);
  assert.equal(r.matches[0].groups[2].value, "");
  assert.deepEqual(r.extracted, []);
  const raw = "zaab";
  for (const re of [/(?<letter>a)(b)?/g, /(a)(b)?/g, /(?<=(a))(?=(b))/g, /a/]) {
    const replacement = "$$/$&/$1/$2/$01/$10/$99/$0/$`/$'/$<letter>/$<x$1>";
    const data = await runRegex({ pattern: re.source, text: raw, flags: re.flags, replacement });
    assert.equal(data.replaced, raw.replace(re, replacement));
  }
});
Deno.test("04 语法提示只有确认缺右括号才定位，支持带分隔符的转义和字符类", async () => {
  await assert.rejects(runRegex({ pattern: pattern.slice(0, -1), text }), {
    code: "SYNTAX",
    offset: 4,
  });
  for (const p of ["[(", "((", "[z-a]"]) {
    await assert.rejects(runRegex({ pattern: p, text }), { code: "SYNTAX", offset: undefined });
  }
  assert.deepEqual(scan("/a\\/[/]/im").literal, { pattern: "a\\/[/]", flags: "im" });
  for (const p of ["/x/z", "/x/gg", "/a/b/g", "//"]) assert.equal(scan(p).literal, undefined);
  assert.equal(editText("a\r\nb\rc", "a\nx\nc"), "a\r\nx\rc");
});
Deno.test("04 预算边界、结果截断及恢复", async () => {
  validate({ ...blank, sample: "a".repeat(2 ** 21) });
  assert.throws(() => validate({ ...blank, sample: "a".repeat(2 ** 21), pattern: "x" }), {
    code: "LIMIT_EXCEEDED",
  });
  await assert.rejects(runRegex({ pattern: "a".repeat(2049), text }), { code: "LIMIT_EXCEEDED" });
  assert.equal((await runRegex({ pattern: "a".repeat(2048), text })).matches.length, 0);
  for (const n of [10000, 10001]) {
    const r = await runRegex({ pattern: "x", text: "x".repeat(n), replacement: "!" });
    assert.equal(r.matches.length, 10000);
    assert.equal(r.truncated, n > 10000);
  }
  const large = await runRegex({
    pattern: "x",
    text: "x".repeat(1024),
    replacement: "z".repeat(11000),
  });
  assert.equal(large.truncated, true);
  assert.equal(large.replaced, null);
  assert.deepEqual(large.extracted, []);
  const h = history();
  h.push({ ...blank, sample: text });
  assert.throws(() => h.push({ ...blank, sample: "0".repeat(2 ** 21 + 1) }));
  assert.equal(h.value.sample, text);
  h.undo();
  assert.equal(h.dirty, false);
});
Deno.test("04 真实回溯线程：手动中断及 2 秒宿主超时，后续可重新执行", async () => {
  const input = { pattern: "^(a+)+$", text: "a".repeat(42) + "!" };
  const ac = new AbortController();
  await assert.rejects(runRegex(input, { signal: ac.signal, onRisk: () => ac.abort() }), {
    code: "CANCELLED",
  });
  const start = performance.now();
  await assert.rejects(runRegex(input), { code: "TIMEOUT" });
  assert.ok(performance.now() - start >= 1900);
  assert.equal((await runRegex({ pattern, text })).matches.length, 2);
});

async function fixture(fn, canHandoff = () => true) {
  const dom = new JSDOM("<main></main>"), win = dom.window;
  const old = globalThis.document;
  globalThis.document = win.document;
  const root = document.querySelector("main"),
    ac = new win.AbortController(),
    calls = [],
    copies = [];
  const ctx = {
    root,
    signal: ac.signal,
    isCurrent: () => !ac.signal.aborted,
    canHandoff,
    t: (name, args = {}) => name + JSON.stringify(args),
    toast() {},
    status() {},
    stats() {},
    setDirty() {},
    guard: () => true,
    copy: (value) => {
      copies.push(value);
      return true;
    },
    handoff: (...args) => {
      calls.push(args);
      return { ok: true };
    },
    ...createLifecycle("04", ac.signal, () => true),
  };
  for (const name of ["board", "toolbar", "actions", "localNote"]) {
    ctx[name] = document.createElement("div");
    root.append(ctx[name]);
  }
  const view = mount(ctx);
  const el = (cls) => root.querySelector(".s04-" + cls);
  const put = (cls, value) => {
    el(cls).value = value;
    el(cls).dispatchEvent(new win.Event("input"));
  };
  async function wait(phase) {
    const deadline = performance.now() + 4000;
    while (el("source").dataset.phase !== phase && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(el("source").dataset.phase, phase);
  }
  try {
    await fn({ view, el, put, wait, calls, copies, ctx, win });
  } finally {
    view.dispose();
    ac.abort();
    win.close();
    if (old) globalThis.document = old;
    else delete globalThis.document;
  }
}
Deno.test("04 组件桩验证多组切到无捕获，计数、复制、交接和过期状态一致", () =>
  fixture(async ({ view, el, put, wait, calls, copies, ctx, win }) => {
    assert.equal(view.acceptInput({ kind: "text", slot: "sample", text }), true);
    assert.equal(el("pattern").value, "");
    put("pattern", "(ORD)-(\\d+)");
    put("replacement", "订单#$2");
    await wait("success");
    el("select").value = "2";
    el("select").dispatchEvent(new win.Event("change"));
    assert.equal(ctx.revision().selection, 1);
    assert.ok(el("copygroup").disabled);
    await wait("success");
    assert.equal(el("extracted").textContent, "1042\n1048");
    assert.equal(el("replaced").textContent, "已付 订单#1042，待付 订单#1048");
    for (const b of ["copyfull", "copygroup", "copyresult"]) el(b).click();
    assert.deepEqual(copies, [
      "ORD-1042\nORD-1048",
      "1042\n1048",
      "已付 订单#1042，待付 订单#1048",
    ]);
    put("pattern", "ORD-\\d+");
    assert.ok(
      el("copyfull").disabled && el("copygroup").disabled && el("copyresult").disabled &&
        el("send").disabled,
    );
    await wait("success");
    assert.equal(el("select").value, "0");
    assert.equal(el("extracted").textContent, "ORD-1042\nORD-1048");
    assert.match(el("copygroup").textContent, /"n":2/);
    el("copygroup").click();
    assert.equal(copies.at(-1), el("extracted").textContent);
    el("send").click();
    assert.deepEqual(calls[0], ["text.batch", {
      kind: "column",
      text: copies.at(-1),
      data: ["ORD-1042", "ORD-1048"],
      count: 2,
    }, { slot: "A", sourceSlot: "sample" }]);

    put("pattern", "INV");
    await wait("zero");
    assert.ok(el("send").disabled);
    put("pattern", "(");
    await wait("syntax");
    el("fix").click();
    await wait("success");
    el("undo").click();
    assert.equal(el("pattern").value, "(");
  }));
Deno.test("04 CRLF 内分界只显示一个换行，选区、超限、取消与安全文本", () =>
  fixture(async ({ view, el, put, wait }) => {
    const raw = "a\r\nb<img src=x>";
    view.acceptInput({ kind: "text", text: raw });
    put("pattern", "(\\r)\\n");
    await wait("success");
    assert.equal(el("preview").textContent, "a\nb<img src=x>");
    assert.equal(el("preview").querySelector("img"), null);
    assert.equal(el("position").textContent, "[1, 3)");
    assert.equal(el("range").textContent, "[1, 2)");
    el("capture").click();
    assert.deepEqual([el("sample").selectionStart, el("sample").selectionEnd], [1, 2]);
    assert.equal(view.acceptInput({ kind: "text", text: "a".repeat(2 ** 21) }).ok, false);
    assert.equal(el("sample").value, "a\nb<img src=x>");
    put("sample", "a".repeat(42) + "!");
    put("pattern", "^(a+)+$");
    await wait("running");
    el("stop").click();
    await wait("stopped");
    el("run").click();
    put("pattern", "!");
    await wait("success");
    assert.equal(el("extracted").textContent, "!");
    put("sample", "x".repeat(10001));
    put("pattern", "x");
    await wait("partial");
    assert.ok(el("copyresult").disabled && el("send").disabled);
    assert.ok(el("table").querySelectorAll("tr").length < 100);
    assert.ok(el("preview").hidden);
    assert.equal(el("replaced").textContent, "");
  }));

Deno.test("04 真实注册表和交接协议按双端激活状态验证", async () => {
  const { isActive } = globalThis.BrowserToolboxToolRegistry;
  const ready = isActive("regex.test") && isActive("text.batch");
  const transfer = () =>
    prepareTransfer("regex.test", "text.batch", {
      kind: "column",
      text: "1042\n1048",
      data: ["1042", "1048"],
      count: 2,
      slot: "A",
      sourceRevision: 1,
      selectionRevision: 1,
    });
  if (ready) assert.deepEqual(transfer().data, ["1042", "1048"]);
  else assert.throws(transfer, { code: "UNSUPPORTED_TYPE" });
  await fixture(async ({ el, put, wait }) => {
    put("pattern", pattern);
    put("sample", text);
    await wait("success");
    assert.equal(el("send").hidden, !isActive("text.batch"));
  }, isActive);
});
Deno.test("04 输入事务、组合输入、取消清空、撤销重做和复制失败选择", () =>
  fixture(async ({ view, el, put, wait, ctx, win }) => {
    const field = el("pattern");
    field.focus();
    const paste = new win.Event("paste", { cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "/(a)/gi" } });
    field.dispatchEvent(paste);
    assert.ok(paste.defaultPrevented);
    assert.equal(field.value, "(a)");
    put("sample", "aA");
    await wait("success");
    ctx.copy = () => false;
    el("copygroup").click();
    await Promise.resolve();
    assert.equal(el("fallback").value, "a\nA");
    assert.equal(el("fallback").selectionEnd, 3);
    field.dispatchEvent(new win.Event("compositionstart"));
    assert.ok(el("copygroup").disabled && el("fallback").hidden);
    put("pattern", "(A)");
    field.dispatchEvent(new win.Event("compositionend"));
    await wait("success");
    ctx.guard = () => false;
    el("clear").click();
    await Promise.resolve();
    assert.equal(el("sample").value, "aA");
    ctx.guard = () => true;
    el("clear").click();
    await Promise.resolve();
    assert.equal(view.dirty, false);
    const key = (code, shiftKey = false) =>
      ctx.root.dispatchEvent(
        new win.KeyboardEvent("keydown", { key: code, ctrlKey: true, shiftKey }),
      );
    key("z");
    assert.equal(el("pattern").value, "(A)");
    assert.equal(el("sample").value, "aA");
    key("z", true);
    assert.equal(el("pattern").value, "");
    assert.equal(el("sample").value, "");
  }));
Deno.test("04 分页来回切换和大结果预览不改变完整复制", () =>
  fixture(async ({ el, put, wait, copies }) => {
    put("pattern", "x");
    put("sample", "x".repeat(120));
    put("replacement", "1".repeat(300));
    await wait("success");
    const box = el("table"), page = () => box.querySelectorAll("tbody tr").length;
    assert.equal(page(), 50);
    box.lastChild.click();
    assert.equal(el("position").textContent, "[50, 51)");
    box.lastChild.click();
    assert.equal(page(), 20);
    box.lastChild.previousSibling.click();
    assert.equal(el("position").textContent, "[50, 51)");
    assert.ok(el("replaced").textContent.length < 33000);
    el("copyresult").click();
    assert.equal(copies.at(-1), "1".repeat(36000));
  }));
Deno.test("04 真实文件读取保留混合换行，组合预算拒收并保留原稿", () =>
  fixture(async ({ el, ctx, win, wait, put }) => {
    ctx.descriptor = { maxInputBytes: 2 ** 21 };
    const input = ctx.root.querySelector("input[type=file]");
    const file = new win.File(["a\r\nb\rc\n"], "fixture.txt");
    Object.defineProperty(input, "files", { value: [file] });
    await input.onchange();
    put("pattern", "c");
    await wait("success");
    assert.equal(el("position").textContent, "[5, 6)");
    assert.equal(el("sample").value, "a\nb\nc\n");
    put("sample", "x".repeat(2 ** 21));
    assert.equal(el("sample").value, "a\nb\nc\n");
  }));
