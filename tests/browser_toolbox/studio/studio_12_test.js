// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { runRegex } from "../../../pages/tools/studio/shared/regex/index.js";
import { JSDOM } from "jsdom";
import { lines } from "../../e2e/studio/12/fixture.js";
import {
  displayRows,
  exportLog,
  filter,
  indexLog,
  lineAt,
  readRows,
  selection,
} from "../../../pages/tools/studio/log_view/model.js";
import { readSource } from "../../../pages/tools/studio/log_view/reader.js";
import { mount } from "../../../pages/tools/studio/log_view/index.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { logCount } from "../../../pages/tools/studio/shared/handoff/protocol.js";

async function data(text, chunk = 17) {
  const file = new Blob([text]);
  return { file, index: await indexLog(file, { chunk }) };
}
const query = {
  thread: "exec-3",
  request: "t-1042",
  from: "10:14:20",
  to: "10:14:25",
  search: "lin@.*|Preparing",
  regex: true,
};
Deno.test("12 真实索引线程、真实 04 隔离线程、交错日志、两次原行交接", async () => {
  const source = await readSource(new Blob([lines.join("\r\n")]), new AbortController().signal);
  const m = lineAt(source.index, 22);
  assert.deepEqual([m.owner, m.last, m.className, m.time], [
    18,
    22,
    "ExportService",
    "10:14:21.402",
  ]);
  const result = await filter(source, query);
  assert.deepEqual([...result.rows], [12, 14, 15, 18, 19, 20, 21, 22, 23]);
  assert.equal(result.entries, 5);
  assert.deepEqual(result.hidden, [13, 16, 17, 24]);
  assert.deepEqual([result.excludedRequest, result.excludedCount, result.reasons], [
    "t-1048",
    4,
    3,
  ]);
  assert.deepEqual(result.hits.map((h) => h.n), [12, 14, 18]);
  const shown = displayRows(source.index, result, { context: 2, folded: new Set([18]) });
  assert(shown.dim.has(16) && !shown.rows.includes(19) && !shown.rows.includes(22));
  for (
    const [numbers, target, range] of [[[15, 14, 15], "sql.restore", [[14, 15]]], [
      [22, 19, 20, 12, 21, 18],
      "data.mask",
      [[12, 12], [18, 22]],
    ]]
  ) {
    const slice = await selection(source, numbers, target);
    assert.deepEqual(slice.range, range);
    assert.equal(logCount(range), slice.count);
    assert.equal(
      slice.text,
      [...new Set(numbers)].sort((a, b) => a - b).map((n) => lines[n - 1]).join("\n"),
    );
  }
});
Deno.test("12 真实正则前瞻及后顾不能跨越非连续候选，连续行内断言有效", async () => {
  const a = "10:00:00 INFO [x] [A] left",
    b = "10:00:00 INFO [y] [B] other",
    c = "10:00:00 INFO [x] [A] right";
  for (const text of [[a, b, c], [a, c]]) {
    const src = await data(text.join("\n"));
    for (const pattern of ["left(?=\\n10:00:00 INFO \\[x\\])", "(?<=left\\n)10:00:00"]) {
      const r = await filter(src, { request: "A", regex: true, search: pattern });
      assert.equal(r.hits.length, text.length === 3 ? 0 : 1);
    }
  }
});
Deno.test("12 拆分 UTF-8、BOM、CRLF、孤 CR、尾部空行与中间空行，逐字节导出", async () => {
  for (const ending of ["", "\r\n", "\r", "\n"]) {
    const raw = "\uFEFF中😀\r\n\r\n乙\r丙\n丁" + ending;
    const src = await data(raw, 1);
    assert.equal(src.index.size, ending ? 6 : 5);
    const all = Array.from({ length: src.index.size }, (_, i) => i + 1);
    assert.equal(src.index.eol, "\r\n");
    assert.deepEqual(
      new Uint8Array(await exportLog(src, all).arrayBuffer()),
      new TextEncoder().encode(raw),
    );
    const out = await selection(src, all, "data.mask");
    assert.equal(out.text, raw.slice(1).replace(/\r\n?/g, "\n"));
    assert.equal(out.count, out.text.split("\n").length);
    assert.equal((await selection(src, [1, 2, 4], "sql.restore")).text, "中😀\n\n丙");
    assert.equal(await exportLog(src, [1, 2, 4]).text(), "中😀\r\n\r\n丙");
    await assert.rejects(selection(src, [2], "sql.restore"), { code: "EMPTY" });
  }
});
Deno.test("12 非标准纯文本、截断、无效正则、超限、取消、超长单行和百万行上限", async () => {
  const src = await data("worker\nupstream timeout\nretry");
  assert.deepEqual((await filter(src, { search: "timeout" })).hits, [{ n: 2, start: 9, end: 16 }]);
  await assert.rejects(filter(src, { search: "(", regex: true }), { code: "SYNTAX" });
  const many = await data("a".repeat(LIMITS.regexMatches + 1), 4096);
  await assert.rejects(filter(many, { search: "a", regex: true }), { code: "LIMIT_EXCEEDED" });
  const text = "数".repeat(800000);
  const big = await data(text, LIMITS.chunkBytes);
  assert.equal((await readRows(big, [1]))[0], text);
  await assert.rejects(filter(big, { search: "数", regex: true }), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(selection(big, [1], "data.mask"), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(indexLog(new Blob([new Uint8Array([0xe4])])), { code: "READ_FAILED" });
  await assert.rejects(indexLog({ size: LIMITS.logBytes + 1 }), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(indexLog(src.file, { signal: AbortSignal.abort() }), { code: "CANCELLED" });
  const million = await data("\n".repeat(LIMITS.logLines - 1), LIMITS.chunkBytes);
  assert.equal(million.index.size, LIMITS.logLines);
  assert.equal(lineAt(million.index, LIMITS.logLines).start, LIMITS.logLines - 1);
  await assert.rejects(indexLog(new Blob(["\n".repeat(LIMITS.logLines)])), {
    code: "LIMIT_EXCEEDED",
  });
});

async function wait(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("等待超时 " + check);
}
async function dom(run, active = true) {
  const win = new JSDOM("<!doctype html><body></body>").window;
  const ctrl = new AbortController();
  const oldDoc = globalThis.document, oldI18n = globalThis.BrowserToolboxI18n;
  globalThis.document = win.document;
  globalThis.BrowserToolboxI18n = { message: (k) => k };
  const sent = [], downloads = [], copies = [];
  const ctx = {
    ...ui,
    ...ui.createFrame({ id: "log.view", titleKey: "log" }),
    ...createLifecycle("12", ctrl.signal, () => true),
    signal: ctrl.signal,
    isCurrent: () => true,
    setDirty() {},
    t(k, v = {}) {
      return k.replace(/\{(\w+)\}/g, (_, key) => v[key]);
    },
    canHandoff: () => active,
    guard: async (o) => {
      await o.download?.();
      return false;
    },
    download: (blob, name) => {
      downloads.push([blob, name]);
      return true;
    },
    copy: (text) => {
      copies.push(text);
      return true;
    },
    handoff: (target, slice) => {
      sent.push({ target, slice });
      return { ok: true };
    },
  };
  document.body.append(ctx.root);
  const view = mount(ctx);
  const $ = (s) => document.querySelector(s);
  const click = (s) => {
    assert($(s), s);
    $(s).click();
  };
  function input(s, value) {
    const el = $(s);
    el.value = value;
    el.dispatchEvent(new win.Event("input"));
  }
  const ready = () => $(".s12-main").dataset.phase === "ready";
  async function prepare(text) {
    const slice = { kind: "text", sourceTool: "selection", slot: "input", text };
    const opts = {
      targetRevision: view.revision,
      selectionRevision: view.selectionRevision,
      transferId: crypto.randomUUID(),
      signal: ctrl.signal,
      mode: "replace",
      slot: "input",
    };
    opts.prepared = await view.prepareInput(slice, opts);
    return [slice, opts];
  }
  async function receive(text) {
    assert.equal(view.acceptInput(...await prepare(text)), true);
    await wait(() => ready() && $(".s12-number"));
  }
  try {
    await run({
      ctx,
      view,
      win,
      $,
      click,
      input,
      ready,
      receive,
      prepare,
      sent,
      downloads,
      copies,
    });
  } finally {
    view.dispose();
    ctrl.abort();
    win.close();
    globalThis.document = oldDoc;
    globalThis.BrowserToolboxI18n = oldI18n;
  }
}
Deno.test("12 DOM 工作台桩：查找、上下文、两次选择、原文预览、取消、真实 Blob 与返回", () =>
  dom(async ({ ctx, view, $, click, input, ready, receive, sent, downloads, copies }) => {
    await receive(lines.join("\r\n"));
    const pick = (n) => click('[data-line="' + n + '"] .s12-number');
    input(".s12-request", "t-1042");
    input(".s12-thread", "exec-3");
    input(".s12-from", "10:14:20");
    input(".s12-to", "10:14:25");
    await wait(() => ready() && $(".s12-row"));
    assert.equal(document.querySelectorAll(".s12-row").length, 9);
    pick(14);
    pick(15);
    click(".s12-regex");
    input(".s12-search", query.search);
    await wait(() => ready() && $(".s12-active"));
    assert.equal($(".s12-match").textContent, "1 / 3");
    click(".s12-context");
    click(".s12-next");
    await wait(() => $('[data-line="13"].s12-dim') && $('[data-line="14"] .s12-active'));
    assert.equal(document.querySelectorAll(".s12-picked").length, 2);
    click(".s12-copy");
    await wait(() => copies.length);
    assert.equal(copies[0], lines.slice(13, 15).join("\n"));
    click(".s12-export");
    await wait(() => downloads.length);
    assert.equal(await downloads[0][0].text(), lines.slice(13, 15).join("\r\n"));
    click(".s12-sql");
    await wait(() => $(".s12-send"));
    assert.equal($(".s12-original").textContent, copies[0]);
    click("dialog .studio-dialog-buttons button");
    await wait(() => !view.busy);
    assert.equal(sent.length, 0);
    click(".s12-sql");
    await wait(() => $(".s12-send"));
    click(".s12-send");
    await wait(() => sent.length === 1 && !view.busy);
    assert.deepEqual(sent[0].slice.range, [[14, 15]]);
    assert.equal(sent[0].slice.text, copies[0]);
    ctx.suspendJobs();
    view.suspend();
    view.resume();
    await wait(() => $(".s12-stack-select"));
    click(".s12-reset");
    pick(12);
    pick(18);
    click(".s12-stack-select");
    click(".s12-mask");
    await wait(() => $(".s12-send"));
    click(".s12-send");
    await wait(() => sent.length === 2);
    assert.equal(sent[1].target, "data.mask");
    assert.deepEqual(sent[1].slice.range, [[12, 12], [18, 22]]);
    assert.equal(sent[1].slice.text, [lines[11], ...lines.slice(17, 22)].join("\n"));
  }));
Deno.test("12 DOM 工作台桩：版本、授权替换、重复提交、撤销重做、输入法、停止与旧预览", () =>
  dom(async ({ view, win, $, click, input, ready, receive, prepare, sent, downloads }) => {
    await receive("原稿\n第二行");
    const [slice, o] = await prepare("新稿");
    assert.equal(view.acceptInput({ ...slice, sourceTool: "other" }, o), false);
    assert.equal(view.acceptInput(slice, { ...o, transferId: "" }), false);
    assert.equal(view.acceptInput(slice, { ...o, mode: "append" }), false);
    click(".s12-number");
    assert.equal(view.acceptInput(slice, o), false);
    const args = await prepare("新稿");
    assert.equal(view.acceptInput(...args), true);
    assert.equal(view.acceptInput(...args), false);
    await wait(() => ready() && $(".s12-content")?.textContent === "新稿");
    click(".s12-clear");
    await wait(() => downloads.length && !view.busy);
    assert.equal(await downloads[0][0].text(), "新稿");
    click(".s12-undo");
    await wait(() => $(".s12-picked"));
    click(".s12-redo");
    await wait(() => $(".s12-content")?.textContent === "新稿");
    click(".s12-undo");
    await wait(() => $(".s12-picked"));
    click(".s12-mask");
    await wait(() => $(".s12-send"));
    const stale = $(".s12-send");
    $(".s12-search").dispatchEvent(new win.CompositionEvent("compositionstart"));
    input(".s12-search", "原稿");
    stale.click();
    assert($(".s12-mask").disabled);
    $(".s12-search").dispatchEvent(new win.CompositionEvent("compositionend"));
    click(".s12-stop");
    assert.equal($(".s12-main").dataset.phase, "stopped");
    click(".s12-mask");
    assert.equal(sent.length, 0);
    click(".s12-retry");
    await wait(() => ready() && $(".s12-active"));
    assert.equal(sent.length, 0);
  }));
Deno.test("12 DOM 未激活不显示目标、虚拟列表、超长行分段及安全节点", () =>
  dom(async ({ $, click, receive }) => {
    await receive("<img src=x>" + "甲".repeat(12000) + "末尾\n" + "b\n".repeat(6000));
    assert(!$(".s12-mask") && !$(".s12-sql") && !$("img"));
    assert(document.querySelectorAll(".s12-row").length < 100);
    assert($(".s12-content").textContent.length < 9000);
    click(".s12-next-part");
    await wait(() => $(".s12-content").textContent.endsWith("末尾"));
  }, false));
Deno.test("12 DOM 隐藏选区先确认，停止搜索与撤销不会放行历史预览", () =>
  dom(async ({ $, click, receive, ctx, ready, input, sent, downloads }) => {
    await receive(lines.join("\n"));
    click('[data-line="14"] .s12-number');
    let guards = 0;
    ctx.guard = () => {
      guards++;
      return false;
    };
    input(".s12-request", "t-1048");
    await wait(() => ready() && $(".s12-warning"));
    click(".s12-export");
    await wait(() => guards === 1);
    assert.equal(downloads.length, 0);
    ctx.guard = () => true;
    click(".s12-sql");
    await wait(() => $(".s12-send"));
    const old = $(".s12-send");
    click(".s12-undo");
    old.click();
    assert.equal(sent.length, 0);
    assert.equal($(".s12-main").dataset.phase, "empty");
    click(".s12-redo");
    await wait(() => ready() && $(".s12-warning"));
    click(".s12-export");
    await wait(() => downloads.length);
    assert.equal(await downloads[0][0].text(), lines[13]);
  }));
Deno.test("12 DOM 折叠堆栈后导航与临时上下文不再包含堆栈命中", () =>
  dom(async ({ $, click, receive, ready, input }) => {
    await receive(lines.join("\n"));
    input(".s12-search", "amount_tax");
    await wait(() => ready() && $(".s12-active"));
    click(".s12-collapse");
    click(".s12-context");
    await wait(() => !$('[data-line="19"]'));
    assert.equal($(".s12-match").textContent, "0 / 0");
    assert($(".s12-next").disabled);
    click(".s12-collapse");
    await wait(() => $(".s12-active"));
    assert.equal($(".s12-match").textContent, "1 / 1");
  }));
Deno.test("12 停止真实索引与正则任务，拒绝过期选区和非连续隐式合并", async () => {
  const src = await data(lines.join("\n"));
  const indexAbort = new AbortController();
  const task = readSource(src.file, indexAbort.signal);
  indexAbort.abort();
  await assert.rejects(task, { code: "CANCELLED" });
  const workerAbort = new AbortController();
  const workerTask = runRegex({ pattern: "a", flags: "g", text: "a".repeat(12000) }, {
    signal: workerAbort.signal,
  });
  workerAbort.abort();
  await assert.rejects(workerTask, { code: "CANCELLED" });
  const regexAbort = new AbortController();
  const run = filter(src, query, regexAbort.signal);
  regexAbort.abort();
  await assert.rejects(run, { code: "CANCELLED" });
  await assert.rejects(selection(src, [0, 1], "sql.restore"), { code: "SELECTION_LOST" });
  await assert.rejects(selection(src, [25], "data.mask"), { code: "SELECTION_LOST" });
  const result = await filter(src, { ...query, level: "ERROR", search: "" });
  assert.deepEqual([...result.rows], [18, 19, 20, 21, 22]);
  assert.equal(result.entries, 1);
});

Deno.test("12 DOM 工作台桩：清除后立即换选，节点、键盘焦点、过滤条件独立", () =>
  dom(async ({ $, click, input, receive, ready }) => {
    await receive(lines.join("\n"));
    input(".s12-request", "t-1042");
    input(".s12-thread", "exec-3");
    input(".s12-from", "10:14:20");
    input(".s12-to", "10:14:25");
    await wait(() => ready() && $(".s12-number"));
    const first = $('[data-line="12"] .s12-number');
    first.focus();
    first.click();
    assert.equal(document.activeElement, first);
    click(".s12-reset");
    assert(!$(".s12-picked"));
    first.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal($(".s12-picked .s12-number"), first);
    click(".s12-clear-request");
    assert.equal($(".s12-request").value, "");
    assert.equal($(".s12-thread").value, "exec-3");
    click(".s12-clear-thread");
    assert.equal($(".s12-from").value, "10:14:20");
    click(".s12-clear-from");
    assert.equal($(".s12-to").value, "");
    await wait(() => ready() && $(".s12-picked"));
    assert.equal($(".s12-picked").dataset.line, "12");
  }));

Deno.test("12 DOM 工作台桩：预览映射原行、模板结尾、跨线程与邮箱误判保护", () =>
  dom(async ({ $, click, receive }) => {
    const pair = lines.slice(13, 15);
    for (
      const [raw, valid] of [[pair, true], [[pair[0], lines[16]], false], [[
        pair[0],
        pair[1] + " user=a@b.test",
      ], false]]
    ) {
      await receive(raw.join("\n"));
      click('[data-line="1"] .s12-number');
      click('[data-line="2"] .s12-number');
      click(".s12-sql");
      await wait(() => $(".s12-send"));
      assert.equal($(".s12-original").textContent, raw.join("\n"));
      assert.equal(!!$("strong.s12-message"), valid);
      assert($('[data-number="1"] .s12-message').textContent.endsWith(">= ?"));
      assert.equal($('[data-number="2"]').textContent, raw[1]);
      assert.equal(!!$(".s12-mail-count"), raw[1].includes("@"));
      click("dialog .studio-dialog-buttons button");
      await wait(() => !$(".s12-sql").disabled);
    }
  }));

Deno.test("12 真实混合换行、JSON 字符串与跨分段长行不改字节，排除计数不限于前八行", async () => {
  const json = JSON.stringify({ id: "001", text: "甲🙂".repeat(6200), line: "\r\n", tag: "<img>" });
  const src = await data(json + "\r\n跳过\n" + lines[13] + "\r\n尾", 4096);
  assert.deepEqual(
    new Uint8Array(await exportLog(src, [3, 1]).arrayBuffer()),
    new TextEncoder().encode(json + "\r\n" + lines[13]),
  );
  assert.equal((await selection(src, [1], "data.mask")).text, json);
  const result = await filter(await data(lines.join("\n")), { request: "other" });
  assert.equal(result.excludedCount, 24);
  assert.equal(result.hidden.length, 8);
  assert.equal(result.excludedRequest, "");
});
