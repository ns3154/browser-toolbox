// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import assert from "node:assert/strict";
import { JSDOM, ResourceLoader, VirtualConsole } from "jsdom";
import { chapter, ocr, order } from "../../e2e/studio/01/sample.js";
import { format, indexText, insert, interpolate } from "../../../pages/tools/studio/markdown_edit/edit.js";
import { mount } from "../../../pages/tools/studio/markdown_edit/index.js";
import { readingRequest, readingText, sendButton } from "../../../pages/tools/studio/markdown_edit/reading.js";
import { mountMarkdown } from "../../../pages/tools/markdown_workspace.js";
import { convertSnapshot } from "../../../pages/tools/markdown/serialize.js";
import { renderEditedMarkdown } from "../../../pages/tools/markdown/editor_preview.js";
import { prepareTransfer, summarize } from "../../../pages/tools/studio/shared/handoff/slice.js";
import { guard, inspectTransfer } from "../../../pages/tools/studio/shared/dialogs.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { readText } from "../../../pages/tools/studio/shared/files.js";
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";

const slice = { kind: "text", sourceTool: "image.ocr", text: ocr };
const md = (text) => ({ kind: "markdown", sourceTool: "page.markdown", text });
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
const position = order.indexOf("\n- [ ] 与财务");
const mark = order.replace("- [x] 核对导出列", "- [ ] 核对导出列");
Deno.test("01 码点、空稿、行末、光标与段间双向换算", () => {
  assert.equal(indexText("").lines, 0);
  assert.equal(indexText("甲😀\n").lines, 2);
  assert.equal(indexText("甲😀\n").locate(3).column, 3);
  assert.equal(indexText(order).locate(position).line, 10);
  assert.equal(indexText(order).locate(position).column, 12);
  for (const text of ["a", "a\n", "a\n\n"]) {
    assert.equal(
      insert(text, 0, slice, "append").text,
      text + (text.endsWith("\n") ? "" : "\n") + ocr,
    );
  }
  assert.equal(insert("a\n\nb", 1, slice, "below").text, "a\n" + ocr + "\n\nb");
  assert.equal(insert("甲😀乙", 3, slice, "cursor").text, "甲😀" + ocr + "乙");
  assert.throws(() => insert("x", 0, slice, "replace"), { code: "TARGET_DIRTY" });
  assert.throws(() => insert("", 0, { ...slice, kind: "markdown" }, "replace"), {
    code: "UNSUPPORTED_TYPE",
  });
  const map = [[0, 0], [120, 180], [220, 600], [320, 630]];
  assert.equal(interpolate(map, 170), 390);
  assert.equal(interpolate(map, 390, true), 170);
});
Deno.test("01 密集制表符、密集换行、超长行、围栏、全套无选区模板", () => {
  const chosen = (text) => ({ text, start: 0, end: text.length });
  for (
    const [text, kind] of [["\t".repeat(100000), "Table"], ["\n".repeat(150000), "Task"], [
      "\n".repeat(30000),
      "Table",
    ]]
  ) {
    assert.throws(() => format(chosen(text), kind, "X"), { code: "LIMIT_EXCEEDED" });
  }
  const full = "x".repeat(LIMITS.markdownBytes);
  assert.equal(indexText(full).locate(full.length).column, full.length + 1);
  assert.throws(() => insert(full, 1, slice, "cursor"), { code: "LIMIT_EXCEEDED" });
  assert.throws(() => format({ text: full, start: 3, end: 4 }, "H1", "X"), {
    code: "LIMIT_EXCEEDED",
  });
  for (
    const kind of [
      "Bold",
      "Italic",
      "Link",
      "Image",
      "Table",
      "Quote",
      "Number",
      "Task",
      "List",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6",
      "Code",
    ]
  ) {
    const result = format({ text: "甲乙", start: 1, end: 1 }, kind, "模板");
    assert.equal(result.text.slice(result.start, result.end), "模板", kind);
    assert.ok(result.text.startsWith("甲") && result.text.endsWith("乙"));
  }
  const code = format(chosen("a\n````\nb\n"), "Code", "X");
  assert.equal(code.text, "`````\na\n````\nb\n`````");
  const q = format({ text: "a\nb\nc", start: 0, end: 4 }, "Quote", "X");
  assert.equal(q.text, "> a\n> b\nc");
  assert.equal(format(q, "Quote", "X").text, "a\nb\nc");
});
function snapshot() {
  const lines = chapter.split("\n");
  const run = (text) => [{ kind: "text", text }];
  const heading = (level, text) => ({ kind: "heading", level, run: run(text) });
  const data = [
    heading(2, "分页查询"),
    {
      kind: "paragraph",
      run: [...run("来源："), {
        kind: "link",
        text: "订单接口接入指南",
        href: "https://docs.example.test/api/orders#pagination",
      }],
    },
    { kind: "paragraph", run: run(lines[3]) },
    { kind: "quote" },
    { kind: "paragraph", parent: 4, run: run(lines[5].slice(2)) },
    { kind: "paragraph", run: [{ kind: "image", assetId: 1, text: "游标翻页示意图" }] },
    {
      kind: "table",
      rows: [9, 11, 12, 13].map((n, i) =>
        lines[n].slice(2, -2).split(" | ").map((text) => ({
          header: !i,
          rowSpan: 1,
          colSpan: 1,
          run: run(text),
        }))
      ),
    },
    heading(3, "请求示例（GET）"),
    { kind: "code", attrs: { language: "http" }, text: lines.slice(17, 19).join("\n") },
    heading(3, "响应示例（200 OK）"),
    { kind: "code", attrs: { language: "json" }, text: lines.slice(23, 27).join("\n") },
  ];
  return {
    version: 1,
    scope: "selection",
    warnings: [],
    assets: [{
      id: 1,
      kind: "image",
      label: "游标翻页示意图",
      access: "public",
      publicHref: "https://docs.example.test/images/cursor.png",
    }],
    blocks: data.map((b, i) => ({ parent: null, id: i + 1, ...b })),
  };
}
Deno.test("01 G4 原校验器与 convertSnapshot 整节逐字符核对，保留原转换默认", () => {
  const s = snapshot();
  assert.throws(() => readingRequest({ ...s, source: "https://docs.example.test/" }));
  assert.throws(() => readingRequest({ ...s, targets: [] }));
  const result = convertSnapshot(readingRequest(s));
  assert.equal(readingText(result), chapter);
  const page = { ...s, scope: "page", title: "示例", source: "https://docs.example.test/" };
  assert.ok(
    convertSnapshot({ snapshot: page }).markdown.startsWith(
      "# 示例\n\nSource: [https://docs.example.test/]",
    ),
  );
});

// 仅在独立测试注册表中启用已声明的工具，正式启用由集成组统一执行。
function domTest(name, fn, useStub = true) {
  const prefix = useStub ? "01 组件夹具（注册表桩） " : "01 正式注册表（jsdom） ";
  Deno.test(prefix + name, async () => {
    const attempted = [], errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (error) => errors.push(error));
    virtualConsole.on("error", (error) => errors.push(error));
    class Loader extends ResourceLoader {
      fetch(url) {
        attempted.push(url);
        return null;
      }
    }
    const dom = new JSDOM("<!doctype html><html lang='zh-CN'></html>", {
      virtualConsole,
      pretendToBeVisual: true,
      resources: new Loader(),
    });
    const { window } = dom;
    window.addEventListener("error", (event) => errors.push(event.error || event.message));
    window.addEventListener("unhandledrejection", (event) => errors.push(event.reason));
    const registry = globalThis.BrowserToolboxToolRegistry;
    const saved = [globalThis.document, globalThis.BrowserToolboxI18n];
    if (useStub) globalThis.BrowserToolboxToolRegistry = { ...registry, isActive: registry.has };
    globalThis.document = window.document;
    globalThis.BrowserToolboxI18n = { message: (key) => key };
    const abort = new AbortController(), signal = abort.signal;
    const descriptor = { id: "markdown.edit", titleKey: "markdownEdit" };
    const downloads = [], clipboard = [], sent = [];
    const ctx = {
      ...ui,
      ...ui.createFrame(descriptor),
      descriptor,
      signal,
      isCurrent: () => !signal.aborted,
      ...createLifecycle("editor", signal, () => true),
      setDirty() {},
      readText,
      guard: () => false,
      handoff: (id, x) => sent.push([id, x]),
      copy: (text) => {
        clipboard.push(text);
        return true;
      },
      download: (...data) => {
        downloads.push(data);
        return true;
      },
    };
    document.body.append(ctx.root);
    try {
      await fn({
        ctx,
        window,
        downloads,
        clipboard,
        sent,
        attempted,
        $: (sel) => document.querySelector(sel),
      });
    } catch (error) {
      errors.push(error);
    } finally {
      abort.abort();
      ctx.clearToast();
      await wait();
      await wait();
      window.close();
      [globalThis.document, globalThis.BrowserToolboxI18n] = saved;
      if (useStub) globalThis.BrowserToolboxToolRegistry = registry;
    }
    if (errors.length) throw new AggregateError(errors, "jsdom 出现未处理的错误");
  });
}
domTest(
  "01、00b 真实控件与一次事务，取消不改稿，精确选区和重放保护",
  async ({ ctx, $, window, clipboard, downloads }) => {
    const editor = mount(ctx), area = $(".s01-source");
    assert.equal(area.value, "");
    assert.equal(editor.dirty, false);
    assert.equal(editor.acceptInput(md(mark)), true);
    const oldHeading = $(".s01-doc h1");
    $('input[data-line="10"]').click();
    assert.equal(area.value, order);
    assert.equal(oldHeading, $(".s01-doc h1"));
    assert.equal($(".s01-doc table tbody").rows.length, 3);
    assert.ok($(".s01-doc code .s01-keyword"));
    $(".s01-copy-code").click();
    await wait();
    assert.equal(clipboard[0], order.split("\n").slice(23, 27).join("\n"));
    $("#s01-undo").click();
    assert.equal(area.value, mark);
    $("#s01-redo").click();
    assert.equal(area.value, order);
    assert.ok($(".s01-current-task .s01-updated"));
    $(".s01-name").value = "订单导出说明.md";
    $(".s01-name").dispatchEvent(new window.Event("input"));
    const before = editor.inspectInput();
    assert.deepEqual([
      before.title,
      before.line,
      before.column,
      before.lines,
      before.chars,
      before.endsInNewline,
    ], ["订单导出说明.md", 10, 12, 28, 372, false]);
    const opts = {
      mode: "below",
      transferId: "t1",
      targetRevision: before.revision,
      selectionRevision: before.selectionRevision,
    };
    assert.equal(editor.acceptInput(slice, { ...opts, signal: AbortSignal.abort() }).ok, false);
    assert.deepEqual(editor.inspectInput(), before);
    assert.equal(editor.acceptInput(slice, opts), true);
    assert.equal(area.value, order.slice(0, position) + "\n" + ocr + order.slice(position));
    assert.equal(editor.inspectInput().chars, 400);
    assert.equal(editor.inspectInput().lines, 30);
    assert.equal(area.value.split("\n")[12], order.split("\n")[10]);
    assert.equal($(".s01-gutter .s01-added").textContent, "11");
    $("#s01-undoinsert").click();
    assert.equal(area.value, order);
    assert.equal(area.selectionStart, position);
    assert.ok(editor.dirty);
    assert.equal(editor.acceptInput(slice, { mode: "below", transferId: "t1" }).ok, false);
    $("#s01-redo").click();
    assert.equal(editor.inspectInput().chars, 400);
    $("#s01-undo").click();
    const stale = editor.inspectInput();
    area.setSelectionRange(2, 8);
    assert.equal(
      editor.acceptInput(slice, { mode: "cursor", selectionRevision: stale.selectionRevision })
        .code,
      "TARGET_CHANGED",
    );
    assert.equal(area.value, order);
    area.dispatchEvent(new window.Event("select"));
    const now = editor.inspectInput();
    assert.equal(
      editor.acceptInput(slice, { mode: "cursor", selectionRevision: now.selectionRevision - 1 })
        .ok,
      false,
    );
    assert.equal(editor.acceptInput(slice, { mode: "cursor" }), true);
    assert.equal(area.value, order.slice(0, 8) + ocr + order.slice(8));
    $("#s01-undo").click();
    assert.deepEqual([area.selectionStart, area.selectionEnd], [2, 8]);
    $("#s01-download").click();
    assert.equal(downloads[0][0], order);
    assert.equal(editor.dirty, true);
    $("#s01-clear").click();
    await wait();
    assert.equal(area.value, order);
    ctx.guard = () => true;
    $("#s01-clear").click();
    await wait();
    assert.equal(area.value, "");
    $("#s01-undo").click();
    assert.equal(area.value, order);
  },
);
domTest(
  "原始 HTML、手写图、危险链接、未知语言、旧编辑预览及带授权图隔离",
  ({ ctx, $, attempted }) => {
    const editor = mount(ctx);
    const text =
      '<img src="https://docs.example.test/raw">\n\n![示例](https://docs.example.test/a.png)\n\n[坏](javascript:alert(1))\n\n```abc\n<iframe> x\n```';
    assert.equal(editor.acceptInput(md(text)), true);
    assert.equal($(".s01-doc img,.s01-doc iframe,.s01-doc a"), null);
    assert.ok(
      $(".s01-doc .md-preview-image").textContent.includes("https://docs.example.test/a.png"),
    );
    assert.equal($(".s01-doc code").textContent, "<iframe> x");
    const old = document.createElement("div");
    assert.ok(
      renderEditedMarkdown(old, "- [x] 旧稿\n\n![图](x)", { resolveImage: () => "blob:local" }).ok,
    );
    assert.equal(old.querySelector("input"), null);
    assert.equal(old.querySelector("img").src, "blob:local");
    assert.deepEqual(attempted, []);
  },
);
domTest("G4 转换线程、受限入口与替换交接，拒绝迟到结果", async ({ ctx, $, window, sent }) => {
  const view = mountMarkdown({ ...ctx, incoming: true });
  view.refresh();
  const input = prepareTransfer("page.read", "page.markdown", {
    kind: "snapshot",
    data: snapshot(),
    sourceRevision: 1,
    selectionRevision: 0,
  });
  const options = (id) => ({
    transferId: id,
    signal: ctx.signal,
    mode: "replace",
    targetRevision: view.inspectInput().revision,
    selectionRevision: view.inspectInput().selectionRevision,
  });
  const opts = options("a");
  opts.prepared = await view.prepareInput(input, opts);
  assert.equal(view.acceptInput(input, opts), true);
  const area = $("#markdown-source");
  assert.equal(area.value, chapter);
  assert.equal($("#markdown-archive,img"), null);
  area.value += "\n注";
  area.dispatchEvent(new window.Event("input"));
  $("#s01-send").click();
  assert.deepEqual(sent[0], ["markdown.edit", { kind: "markdown", text: chapter + "\n注" }]);
  const late = options("b");
  late.prepared = await view.prepareInput(input, late);
  area.setSelectionRange(0, 1);
  assert.equal(view.acceptInput(input, late).ok, false);
  assert.equal(area.value, chapter + "\n注");
  area.dispatchEvent(new window.Event("select"));
  const cancel = new AbortController();
  const cancelled = { ...options("abort"), signal: cancel.signal };
  cancelled.prepared = await view.prepareInput(input, cancelled);
  cancel.abort();
  assert.equal(view.acceptInput(input, cancelled).ok, false);
  assert.equal(view.acceptInput(input, { ...cancelled, signal: ctx.signal }).ok, false);
  assert.equal(area.value, chapter + "\n注");
  const active = new AbortController();
  const work = view.prepareInput(input, { ...options("stop"), signal: active.signal });
  active.abort();
  await assert.rejects(work, { code: "CANCELLED" });
  assert.equal(area.value, chapter + "\n注");
  await assert.rejects(view.prepareInput({ ...input, data: {} }, options("invalid")), {
    code: "UNSUPPORTED_TYPE",
  });
  assert.equal(area.value, chapter + "\n注");
  const next = options("c");
  next.prepared = await view.prepareInput(input, next);
  assert.equal(view.acceptInput(input, next), true);
  assert.equal(area.value, chapter);
  assert.equal((await view.prepareInput(input, options("c"))).ok, false);
  assert.equal(view.dirty, false);
});
domTest("G4 笔记 28→32 行，超限只读预览降级，仍能下载", ({ ctx, $, downloads }) => {
  const view = mount(ctx);
  assert.equal(view.acceptInput(md(chapter)), true);
  const notes = "\n### 我的接入笔记\n- [ ] 按 limit=100 分批导出\n- [ ] 游标过期时从首页重新查询";
  assert.equal(view.acceptInput(md(notes), { mode: "append" }), true);
  assert.equal(view.inspectInput().lines, 32);
  assert.equal($(".s01-source").value, chapter + "\n" + notes);
  assert.equal(view.acceptInput(md("\n".repeat(20001)), { mode: "append" }), true);
  assert.equal($(".s01-preview").hidden, true);
  assert.equal(view.download(), true);
  assert.equal(downloads[0][0], $(".s01-source").value);
  assert.equal(
    view.acceptInput(md("x".repeat(LIMITS.markdownBytes)), { mode: "append" }).code,
    "LIMIT_EXCEEDED",
  );
  assert.equal($(".s01-source").value, downloads[0][0]);
});
domTest(
  "销毁后已排队的 selectionchange、select 和延迟预览不会调用宿主",
  async ({ ctx, $, window }) => {
    const editor = mount(ctx), area = $(".s01-source");
    area.value = order;
    area.dispatchEvent(new window.Event("input"));
    area.setSelectionRange(1, 4);
    editor.dispose();
    editor.dispose();
    const late = [];
    for (const key of ["changed", "setDirty", "status", "stats", "t", "toast"]) {
      ctx[key] = () => late.push(key);
    }
    editor.resume();
    $(".s01-name").dispatchEvent(new window.Event("input"));
    for (const type of ["select", "selectionchange", "blur", "input", "scroll"]) {
      area.dispatchEvent(new window.Event(type));
    }
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.deepEqual(late, []);
    assert.equal(area.value, "");
    assert.equal($(".s01-doc").childElementCount, 0);
  },
);
domTest(
  "导入竞态、UTF-8 BOM 与换行、下载后不替换、取消和重新确认",
  async ({ ctx, $, window, downloads }) => {
    const editor = mount(ctx), area = $(".s01-source"), file = $("#s01-file");
    let reading;
    ctx.readText = (...args) => reading = readText(...args);
    async function settled() {
      await reading.catch(() => {});
      await wait();
    }
    const select = (blob) => {
      Object.defineProperty(file, "files", { configurable: true, value: [blob] });
      file.dispatchEvent(new window.Event("change"));
    };
    const fileOf = (name, data) => new File([data], name);
    select(fileOf("原稿.md", "\uFEFFa\r\nb\r\n"));
    await settled();
    assert.equal(area.value, "a\nb\n");
    assert.equal(editor.dirty, false);
    editor.download();
    assert.equal(downloads.at(-1)[0], "\uFEFFa\r\nb\r\n");
    area.value = "手改";
    area.dispatchEvent(new window.Event("input"));
    ctx.guard = ({ download }) => {
      download();
      return false;
    };
    select(fileOf("替换.md", "新稿"));
    await settled();
    assert.equal(area.value, "手改");
    assert.equal(downloads.at(-1)[0], "\uFEFF手改");
    select(fileOf("坏.md", new Uint8Array([255])));
    await settled();
    assert.equal(area.value, "手改");
    ctx.guard = () => true;
    select(fileOf("并发.md", "过时"));
    area.value = "保留";
    area.dispatchEvent(new window.Event("input"));
    await settled();
    assert.equal(area.value, "保留");
    select(fileOf("替换.md", "新稿"));
    await settled();
    assert.equal(area.value, "新稿");
    assert.equal(editor.dirty, false);
    assert.equal(editor.inspectInput().title, "替换.md");
  },
);
domTest("组合输入期间不重建预览，手写长代码和超限稿只降级预览", async ({ ctx, $, window }) => {
  const editor = mount(ctx), area = $(".s01-source");
  area.dispatchEvent(new window.Event("compositionstart"));
  area.value = "中文";
  area.dispatchEvent(new window.Event("input"));
  assert.equal(editor.dirty, true);
  assert.ok($(".s01-doc").inert);
  assert.equal(editor.acceptInput(slice, { mode: "append" }).ok, false);
  area.dispatchEvent(new window.Event("compositionend"));
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.equal($(".s01-doc").textContent, "中文");
  assert.equal(
    editor.acceptInput(md("```js\n" + "x".repeat(40000) + "\n```"), { mode: "append" }),
    true,
  );
  assert.equal($(".s01-doc code").textContent.length, 40000);
  assert.equal($("#tool-status").textContent, "studio01Plain");
  assert.equal(editor.acceptInput(md("x".repeat(LIMITS.previewBytes)), { mode: "append" }), true);
  assert.equal($(".s01-preview").hidden, true);
  assert.ok(area.value.length > LIMITS.previewBytes);
  $("#s01-undo").click();
  assert.equal($(".s01-doc code").textContent.length, 40000);
});

domTest("旧工作台无交接能力时不显示发送入口，权限改变后拒绝发送", ({ ctx, sent }) => {
  const empty = sendButton({ ...ctx, handoff: undefined }, () => order);
  assert.ok(empty.hidden);
  empty.click();
  let enabled = false;
  const host = { ...ctx, canHandoff: () => enabled };
  const blocked = sendButton(host, () => order);
  assert.ok(blocked.hidden);
  blocked.click();
  enabled = true;
  let draft = mark;
  const available = sendButton(host, () => draft);
  assert.equal(available.hidden, false);
  enabled = false;
  available.click();
  assert.deepEqual(sent, []);
  draft = order;
  enabled = true;
  available.click();
  assert.deepEqual(sent, [["markdown.edit", { kind: "markdown", text: order }]]);
});
domTest("受限稿销毁后不回调，接收线程终止且不再发送", async ({ ctx, $, window, sent }) => {
  const view = mountMarkdown({ ...ctx, incoming: true });
  const state = view.inspectInput();
  const pending = view.prepareInput(
    { kind: "snapshot", sourceTool: "page.read", data: snapshot() },
    {
      mode: "replace",
      signal: ctx.signal,
      transferId: "close",
      targetRevision: state.revision,
      selectionRevision: state.selectionRevision,
    },
  );
  const source = $("#markdown-source"), before = ctx.revision();
  view.dispose();
  view.dispose();
  await assert.rejects(pending, { code: "CANCELLED" });
  for (const type of ["select", "input", "compositionstart", "compositionend"]) {
    source.dispatchEvent(new window.Event(type));
  }
  $("#s01-send").click();
  assert.deepEqual(ctx.revision(), before);
  assert.deepEqual(sent, []);
});
domTest("编辑器保留粘贴空行和追加语义，确认框取消不改选区", async ({ ctx, $, window }) => {
  const editor = mount(ctx), area = $(".s01-source");
  area.value = "甲😀乙\n\n";
  area.dispatchEvent(new window.Event("input"));
  area.setSelectionRange(3, 3);
  area.dispatchEvent(new window.Event("select"));
  const before = editor.inspectInput();
  assert.deepEqual(
    [before.endsInNewline, before.lines, before.line, before.column, before.preview],
    [true, 3, 1, 3, "甲😀乙"],
  );
  $("#s01-clear").click();
  await wait();
  assert.deepEqual(editor.inspectInput(), before);
  assert.equal(editor.acceptInput(slice, { mode: "append" }), true);
  assert.equal(area.value, "甲😀乙\n\n" + ocr);
  $("#s01-undo").click();
  assert.equal(area.selectionStart, 3);
  assert.equal(editor.acceptInput(slice, { mode: "cursor" }), true);
  assert.equal(area.value, "甲😀" + ocr + "乙\n\n");
});
domTest("共享保护框先下载后另行确认，00b 四个落点显示真实两行", async ({ ctx, $, downloads }) => {
  const editor = mount(ctx);
  assert.equal(editor.acceptInput(md(mark)), true);
  $('input[data-line="10"]').click();
  ctx.guard = (options) => guard(options, ctx.signal);
  $("#s01-clear").click();
  $("dialog .btn-soft").click();
  await wait();
  assert.equal(downloads[0][0], order);
  assert.equal($(".s01-source").value, order);
  $("dialog .studio-dialog-buttons button").click();
  await wait();
  assert.equal($(".s01-source").value, order);
  const text = prepareTransfer("image.ocr", "markdown.edit", {
    ...slice,
    sourceRevision: 2,
    selectionRevision: 3,
  });
  const summary = summarize(text, "markdown.edit");
  assert.deepEqual([summary.chars, summary.lines, summary.preview], [27, 2, ocr]);

  const answer = inspectTransfer({ ...summary, signal: ctx.signal }, editor.inspectInput());
  assert.equal($(".studio-preview").textContent, ocr);
  assert.deepEqual(
    [...document.querySelectorAll(".studio-card")].map((item) => item.dataset.choice),
    ["below", "cursor", "append", "new"],
  );
  $("button[data-choice=cursor]").click();
  $("dialog .btn-primary").click();
  assert.deepEqual(await answer, { mode: "cursor" });
  assert.equal($(".s01-source").value, order);
});
domTest(
  "变更围栏和表格分隔行时丢弃旧块，代码末尾空行精确保留",
  async ({ ctx, $, window, clipboard }) => {
    const editor = mount(ctx);
    const area = $(".s01-source");
    const fence = "```";
    const initial = "# 说明\n\n" + fence + "sql\nSELECT 1;\n\n" + fence +
      "\n\n|A|B|\n|---|---|\n|1|2|";
    editor.acceptInput(md(initial));
    $(".s01-copy-code").click();
    await wait();
    assert.equal(clipboard[0], "SELECT 1;\n");
    assert.ok($(".s01-doc table"));
    area.value = initial.replace("|---|---|", "不同");
    area.dispatchEvent(new window.Event("input"));
    editor.suspend();
    editor.resume();
    assert.equal($(".s01-doc table"), null);
    area.value = initial.replace("\n" + fence + "\n", "\n");
    area.dispatchEvent(new window.Event("input"));
    editor.suspend();
    editor.resume();
    assert.equal($(".s01-doc table"), null);
    assert.ok($(".s01-doc code").textContent.endsWith("|1|2|"));
  },
);

// 独立读取正式注册状态，不借用上面 jsdom 组件夹具的激活函数。
const realRegistry = globalThis.BrowserToolboxToolRegistry;
for (
  const [source, target, body] of [
    ["image.ocr", "markdown.edit", slice],
    ["page.read", "page.markdown", { kind: "snapshot", data: snapshot() }],
    ["page.markdown", "markdown.edit", md(chapter)],
  ]
) {
  const ready = realRegistry.isActive(source) && realRegistry.isActive(target);
  const status = ready ? "双端激活，核对交接摘要" : "至少一端未激活，拒绝交接";
  Deno.test("01 正式注册表 " + source + " → " + target + " · " + status, () => {
    assert.equal(globalThis.BrowserToolboxToolRegistry, realRegistry);
    assert.ok(realRegistry.has(source) && realRegistry.has(target));
    const call = () =>
      prepareTransfer(source, target, { ...body, sourceRevision: 7, selectionRevision: 3 });
    if (!ready) {
      assert.throws(call, { code: "UNSUPPORTED_TYPE" });
      return;
    }
    const prepared = call();
    const summary = summarize(prepared, target);
    assert.deepEqual([
      summary.sourceTool,
      summary.targetTool,
      summary.kind,
      summary.slot,
      summary.sourceRevision,
      summary.selectionRevision,
    ], [source, target, body.kind, "input", 7, 3]);
    if (source === "image.ocr") {
      assert.deepEqual([summary.lines, summary.chars, summary.count, summary.preview], [
        2,
        27,
        27,
        ocr,
      ]);
      assert.equal(
        insert(order, position, prepared, "below").text,
        order.slice(0, position) + "\n" + ocr + order.slice(position),
      );
    } else if (source === "page.read") {
      assert.equal(summary.count, body.data.blocks.length);
      assert.equal(summary.preview, "");
      assert.equal(summary.unit, "blocks");
      assert.deepEqual(prepared.data, body.data);
      assert.equal(readingText(convertSnapshot(readingRequest(prepared.data))), chapter);
    } else {
      assert.deepEqual([summary.lines, summary.chars, summary.count, summary.preview], [
        28,
        [...chapter].length,
        [...chapter].length,
        "",
      ]);
      assert.equal(prepared.text, chapter);
    }
  });
}

domTest("网页转 Markdown 的发送入口遵循当前激活状态", ({ ctx, $ }) => {
  assert.equal(globalThis.BrowserToolboxToolRegistry, realRegistry);
  const view = mountMarkdown({ ...ctx, incoming: true, canHandoff: realRegistry.isActive });
  view.refresh();
  assert.equal($("#s01-send").hidden, !realRegistry.isActive("markdown.edit"));
  assert.equal($("#s01-send").disabled, true);
  assert.equal($("#markdown-source").readOnly, true);
  assert.equal($("#markdown-archive"), null);
}, false);

domTest("G4 真实工作台模板仅在阅读交接时分配正文和独立底栏", async ({ ctx, $ }) => {
  const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
  const template = JSDOM.fragment(html).querySelector("#tool-workbench-template");
  const root = document.importNode(template.content.firstElementChild, true);
  document.body.replaceChildren(root);
  const board = $("#tool-workspace");
  const footer = $(".workbench-foot");
  const view = mountMarkdown({ ...ctx, root, board, footer, incoming: true });
  try {
    assert.equal($(".tool-workbench.md-reading > .workbench-board"), board);
    const pane = $("#markdown-source-pane");
    assert.equal(pane.parentElement, board);
    assert.equal(pane.nextElementSibling, footer);
    assert.equal(
      pane.querySelector(".workbench-editor > .editor-area > textarea"),
      $("#markdown-source"),
    );
    assert.equal(root.classList.contains("markdown-page"), false);
  } finally {
    view.dispose();
  }
});

domTest("旧网页工作台无交接时仍可同步启动，异常以 Promise 拒绝返回", async ({ ctx, $ }) => {
  const saved = new Map();
  for (
    const [key, value] of Object.entries({
      BrowserToolboxToolIcons: { createIcon: () => document.createElement("span") },
      chrome: { runtime: { getURL: (path) => "chrome-extension://example/" + path } },
    })
  ) {
    saved.set(key, globalThis[key]);
    globalThis[key] = value;
  }
  globalThis.BrowserToolboxI18n.locale = () => "zh_CN";
  const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
  const template = JSDOM.fragment(html).querySelector("#tool-workbench-template");
  const page = document.importNode(template.content.firstElementChild, true);
  document.body.replaceChildren(page);
  let view;
  try {
    const status = [];
    const legacy = {
      ...ctx,
      root: page,
      board: $(".workbench-board"),
      footer: $(".workbench-foot"),
      toolbar: $(".workbench-toolbar"),
      handoff: undefined,
      params: new URLSearchParams("source=settings"),
      status: (text) => status.push(text),
    };
    view = mountMarkdown(legacy);
    assert.equal(page.classList.contains("md-reading"), false);
    assert.equal($("#s01-send"), null);
    status.length = 0;
    const loaded = view.refresh();
    assert.ok(loaded instanceof Promise);
    assert.ok(status.length > 0);
    assert.equal(await loaded, undefined);
    legacy.status = () => {
      throw new Error("启动失败");
    };
    const failed = view.refresh();
    assert.ok(failed instanceof Promise);
    await assert.rejects(failed, /启动失败/);
  } finally {
    view?.dispose();
    for (const [key, value] of saved) globalThis[key] = value;
  }
}, false);

domTest("G4 折叠方向变化不消耗授权，真实位置和方向变化拒绝写入", ({ ctx, $, window }) => {
  const editor = mount(ctx), area = $(".s01-source");
  area.selectionDirection = "forward";
  assert.equal(editor.acceptInput(md(mark), { targetRevision: 0, selectionRevision: 0 }), true);
  const stable = () => {
    const before = editor.selectionRevision;
    for (const dir of ["forward", "none", "backward"]) {
      area.selectionDirection = dir;
      area.dispatchEvent(new window.Event("selectionchange"));
      assert.equal(editor.selectionRevision, before);
    }
  };
  stable();
  const old = editor.selectionRevision;
  area.setSelectionRange(2, 2);
  assert.equal(
    editor.acceptInput(slice, { mode: "cursor", selectionRevision: old }).code,
    "TARGET_CHANGED",
  );
  stable();
  area.setSelectionRange(1, 5, "forward");
  area.dispatchEvent(new window.Event("keyup"));
  const before = editor.selectionRevision;
  area.setSelectionRange(1, 5, "backward");
  area.dispatchEvent(new window.Event("click"));
  assert.equal(
    editor.acceptInput(slice, { mode: "cursor", selectionRevision: before }).code,
    "TARGET_CHANGED",
  );
  assert.equal(editor.inspectInput().position, 1);
  assert.equal(area.value, mark);
  assert.equal(
    editor.acceptInput(slice, { mode: "cursor", selectionRevision: editor.selectionRevision }),
    true,
  );
  assert.equal(area.value, mark.slice(0, 1) + ocr + mark.slice(1));
  $("#s01-undo").click();
  assert.deepEqual([area.selectionStart, area.selectionEnd, area.selectionDirection], [
    1,
    5,
    "backward",
  ]);
  assert.equal(editor.inspectInput().position, 1);
  area.setSelectionRange(3, 3, "forward");
  assert.equal(editor.acceptInput(slice, { mode: "cursor" }), true);
  $("#s01-undo").click();
  assert.equal(area.selectionStart, 3);
  stable();
  editor.dispose();
}, false);

domTest(
  "01 非法 UTF-8 后拖入合法文稿，空稿统计、任务状态和双栏 SQL",
  async ({ ctx, $, window }) => {
    const editor = mount(ctx);
    assert.equal($(".studio-stats").textContent, "studio01Counts");
    let reading;
    ctx.readText = (...args) => reading = readText(...args);
    const drop = async (file) => {
      const event = new window.Event("drop", { cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
      ctx.root.dispatchEvent(event);
      await reading.catch(() => {});
      await wait();
    };
    await drop(new File([new Uint8Array([255])], "坏.md"));
    assert.equal($(".studio-toast.is-error").textContent, "studio01Invalid");
    assert.equal(editor.dirty, false);
    await drop(new File([mark], "订单导出说明.md"));
    assert.equal($(".studio-toast").textContent, "");
    assert.equal($(".studio-toast.is-error"), null);
    assert.equal($(".s01-source").value, mark);
    $('input[data-line="10"]').click();
    assert.equal($("#s01-task").getAttribute("aria-pressed"), "true");
    assert.equal($(".s01-current-task .s01-updated").textContent, "studio01Updated");
    assert.equal($("#tool-status").textContent, "studio01Local");
    for (const selector of [".s01-doc", ".s01-mirror"]) {
      const tokens = [...$(selector).querySelectorAll(".s01-keyword")].map((n) => n.textContent);
      assert.ok(tokens.includes("ASC"), selector);
      assert.ok(tokens.includes("WHERE"));
    }
    $(".s01-source").setSelectionRange(0, 0);
    $(".s01-source").dispatchEvent(new window.Event("keyup"));
    assert.equal($("#s01-task").getAttribute("aria-pressed"), "false");
  },
  false,
);

domTest(
  "01a/01b 三种操作分层确认，原稿下载同步发起，过期授权不能继续",
  async ({ ctx, $, downloads, window }) => {
    const editor = mount(ctx), area = $(".s01-source");
    editor.acceptInput(md(order));
    ctx.guard = (options) => guard(options, ctx.signal);
    let reading;
    ctx.readText = (...args) => reading = readText(...args);
    const file = $("#s01-file");
    Object.defineProperty(file, "files", { value: [new File(["# 新稿"], "新稿.md")] });
    for (
      const [kind, trigger] of [
        ["Replace", () => file.dispatchEvent(new window.Event("change"))],
        ["Leave", () => $(".studio-catalog").click()],
        ["Clear", () => $("#s01-clear").click()],
      ]
    ) {
      trigger();
      if (kind === "Replace") await reading;
      await wait();
      assert.equal($("#studio-dialog-description").textContent, "studio01" + kind + "Warning");
      assert.equal($(".studio-guard-current bdi").textContent, editor.inspectInput().title);
      assert.equal($(".studio-guard-current strong").textContent, "studio01Counts");
      assert.equal($(".studio-guard-note").textContent, "studio01BrowserNote");
      if (kind === "Replace") assert.equal($(".studio-preview").textContent, "studio01Incoming");
      const n = downloads.length;
      $("dialog .btn-soft").click();
      assert.equal(downloads.length, n + 1);
      assert.equal(downloads[n][0], order);
      await wait();
      assert.equal(
        $(".studio-guard-retained .btn-danger").textContent,
        kind === "Leave" ? "studio01LeaveConfirm" : "studio01Continue" + kind,
      );
      assert.equal(area.value, order);
      $("dialog .studio-dialog-buttons button").click();
      await wait();
      assert.equal(area.value, order);
    }
    $("#s01-clear").click();
    area.value = "保留更新";
    area.dispatchEvent(new window.Event("input"));
    $("dialog .btn-soft").click();
    await wait();
    assert.equal(downloads.length, 3);
    assert.equal($(".studio-dialog-status").dataset.state, "error");
    $("dialog .studio-dialog-buttons button").click();
    await wait();
    $("#s01-clear").click();
    $("dialog .btn-soft").click();
    await wait();
    area.value = "再次更新";
    area.dispatchEvent(new window.Event("input"));
    $("dialog .btn-danger").click();
    await wait();
    assert.equal(area.value, "再次更新");
  },
  false,
);

for (const reverse of [false, true]) {
  domTest(
    "W3 同滚重合边界、空白行和段内比例 " + (reverse ? "预览主动" : "源码主动"),
    async ({ ctx, $, window }) => {
      const editor = mount(ctx), left = $(".s01-source"), right = $(".s01-preview");
      const text = order + "\n".repeat(90) + ("\n\n" + order).repeat(12);
      assert.equal(editor.acceptInput(md(text)), true);
      // jsdom 无排版。用实测几何驱动真实解析出的段落、滚动监听和帧回调。
      left.style.lineHeight = "22px";
      left.style.paddingTop = "12px";
      for (const [node, max] of [[left, 9526], [right, 7927]]) {
        Object.defineProperty(node, "scrollHeight", { value: max });
      }
      left.scrollTop = right.scrollTop = 0;
      // 最后两项按重复稿每份 29 行、663.75 像素推算，覆盖原脚本反向第八个标题。
      const bounds = [
        [23, 550.75, 687.75],
        [120, 687.75, 737.375],
        [171, 1878.25, 2015.25],
        [178, 2015.25, 2064.875],
        [180, 2078.875, 2102.390625],
        [287, 4533.25, 4670.25],
        [294, 4670.25, 4719.875],
      ];
      for (const node of document.querySelectorAll(".s01-doc section, .s01-doc li[data-start]")) {
        node.getBoundingClientRect = () => ({ top: -right.scrollTop, bottom: -right.scrollTop });
      }
      let reads = 0;
      for (const [line, top, bottom] of bounds) {
        const section = $('.s01-doc section[data-start="' + line + '"]');
        section.getBoundingClientRect = () => {
          reads++;
          return { top: top - right.scrollTop, bottom: bottom - right.scrollTop };
        };
      }
      const [from, to] = reverse ? [right, left] : [left, right];
      async function check(x, y) {
        from.scrollTop = Math.round(reverse ? y : x);
        from.dispatchEvent(new window.Event("scroll"));
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
        const expected = reverse ? x : y;
        assert.ok(
          Math.abs(to.scrollTop - expected) < 3,
          "实际 " + to.scrollTop + " 期望 " + expected,
        );
        to.dispatchEvent(new window.Event("scroll"));
      }
      await check(3906, 2015.25);
      await check(6458, 4670.25);
      await check(2630, 687.75);
      if (!reverse) await check(1500, 687.75);
      await check(3818, 1946.75);
      await check(9526, 7927);
      assert.equal(reads, bounds.length);
      editor.dispose();
    },
    false,
  );
}

for (const direction of ["backward", "forward"]) {
  domTest("W3 多步插入、替换、组合输入、重做与重编 " + direction, ({ ctx, $, window }) => {
    const editor = mount(ctx), area = $(".s01-source");
    const original = "甲乙\n丙丁戊";
    assert.equal(editor.acceptInput(md(original)), true);
    const select = (start, end, dir) => {
      area.setSelectionRange(start, end, dir);
      area.dispatchEvent(new window.Event("select"));
    };
    function verify(text, start, end, dir) {
      assert.equal(area.value, text);
      assert.deepEqual([area.selectionStart, area.selectionEnd], [start, end]);
      if (start !== end) assert.equal(area.selectionDirection, dir);
      assert.equal(editor.inspectInput().position, dir === "backward" ? start : end);
    }
    const undo = () => $("#s01-undo").click(), redo = () => $("#s01-redo").click();
    select(1, 4, direction);
    const at = direction === "backward" ? 1 : 4;
    const before = editor.inspectInput();
    const opts = {
      mode: "cursor",
      targetRevision: before.revision,
      selectionRevision: before.selectionRevision,
    };
    assert.equal(editor.acceptInput(md("插"), opts), true);
    const inserted = original.slice(0, at) + "插" + original.slice(at);
    verify(inserted, at + 1, at + 1);
    const other = direction === "backward" ? "forward" : "backward";
    select(0, 2, other);
    area.dispatchEvent(new window.InputEvent("beforeinput", { inputType: "insertText" }));
    area.setRangeText("替", 0, 2, "end");
    area.dispatchEvent(new window.InputEvent("input", { inputType: "insertText" }));
    const replaced = "替" + inserted.slice(2);
    verify(replaced, 1, 1);
    select(1, 3, direction);
    area.dispatchEvent(new window.Event("compositionstart"));
    area.setRangeText("拼音", 1, 3, "end");
    area.dispatchEvent(new window.InputEvent("input", { isComposing: true }));
    assert.equal(editor.acceptInput(md("迟"), { mode: "cursor" }).code, "TARGET_CHANGED");
    area.dispatchEvent(new window.Event("compositionend"));
    verify("替拼音" + replaced.slice(3), 3, 3);
    undo();
    verify(replaced, 1, 3, direction);
    undo();
    verify(inserted, 0, 2, other);
    undo();
    verify(original, 1, 4, direction);
    assert.equal(
      editor.acceptInput(md("迟"), { ...opts, selectionRevision: editor.selectionRevision }).code,
      "TARGET_CHANGED",
    );
    assert.equal(
      editor.acceptInput(md("迟"), { ...opts, targetRevision: editor.revision }).code,
      "TARGET_CHANGED",
    );
    redo();
    verify(inserted, at + 1, at + 1);
    redo();
    verify(replaced, 1, 1);
    redo();
    verify("替拼音" + replaced.slice(3), 3, 3);
    undo();
    undo();
    undo();
    verify(original, 1, 4, direction);
    assert.equal(editor.acceptInput(md("改"), { mode: "cursor" }), true);
    verify(original.slice(0, at) + "改" + original.slice(at), at + 1, at + 1);
    assert.equal($("#s01-redo").disabled, true);
    undo();
    verify(original, 1, 4, direction);
    editor.dispose();
  }, false);
}

domTest("W3 00b 反选插入后操作任务，再两次撤销还原活动端", ({ ctx, $, window }) => {
  const editor = mount(ctx), area = $(".s01-source");
  assert.equal(editor.acceptInput(md(mark)), true);
  area.setSelectionRange(2, 6, "backward");
  area.dispatchEvent(new window.Event("select"));
  assert.equal(editor.acceptInput(slice, { mode: "below" }), true);
  const inserted = area.value;
  $('input[data-line="12"]').click();
  assert.notEqual(area.value, inserted);
  $("#s01-undo").click();
  assert.equal(area.value, inserted);
  $("#s01-undo").click();
  assert.equal(area.value, mark);
  assert.deepEqual([
    area.selectionStart,
    area.selectionEnd,
    area.selectionDirection,
    editor.inspectInput().position,
  ], [2, 6, "backward", 2]);
  editor.dispose();
}, false);

domTest("W3 替换后仍保留反向选择，重做还原活动端", ({ ctx, $, window }) => {
  const editor = mount(ctx), area = $(".s01-source");
  assert.equal(editor.acceptInput(md("甲乙丙")), true);
  area.setSelectionRange(0, 2, "forward");
  area.dispatchEvent(new window.InputEvent("beforeinput", { inputType: "insertReplacementText" }));
  area.setRangeText("换", 0, 2, "select");
  area.selectionDirection = "backward";
  area.dispatchEvent(new window.InputEvent("input", { inputType: "insertReplacementText" }));
  $("#s01-undo").click();
  assert.deepEqual([area.value, area.selectionDirection, editor.inspectInput().position], [
    "甲乙丙",
    "forward",
    2,
  ]);
  $("#s01-redo").click();
  assert.deepEqual([area.value, area.selectionDirection, editor.inspectInput().position], [
    "换丙",
    "backward",
    0,
  ]);
  editor.dispose();
}, false);

Deno.test("W4 仅容纳重合边界的取整误差，不跨独立段或改变段内比例", () => {
  const map = [[0, 0], [50, 30.25], [70, 30.25], [110, 70.875], [150, 71.25], [170, 71.25], [
    190,
    100,
  ]];
  assert.equal(interpolate(map, 30, true), 70);
  assert.equal(interpolate(map, 30.25, true), 70);
  assert.equal(interpolate(map, 29.5, true), 29.5 * 50 / 30.25);
  assert.equal(interpolate(map, 60), 30.25);
  assert.equal(interpolate(map, 50.5625, true), 90);
  assert.equal(interpolate(map, 70.875, true), 110);
  assert.equal(interpolate(map, 71, true), 110 + 40 / 3);
  assert.equal(interpolate(map, 0, true), 0);
  assert.equal(interpolate(map, 100, true), 190);
});

domTest("W4 预览整数滚动跨过共用边界，回写不反弹，重排后重测", async ({ ctx, $, window }) => {
  // 复用 Q1 实测的段落位置。jsdom 只模拟布局、尺寸通知与整像素滚动。
  let resize;
  window.ResizeObserver = class {
    constructor(callback) {
      resize = callback;
    }
    observe() {}
    disconnect() {}
  };
  window.devicePixelRatio = 2;
  const editor = mount(ctx), left = $(".s01-source"), right = $(".s01-preview");
  assert.equal(editor.acceptInput(md(order + "\n".repeat(90) + ("\n\n" + order).repeat(12))), true);
  left.style.lineHeight = "22px";
  left.style.paddingTop = "12px";
  for (const [node, max] of [[left, 9526], [right, 7927]]) {
    let offset = 0;
    Object.defineProperties(node, {
      scrollHeight: { value: max },
      scrollTop: { get: () => offset, set: (n) => offset = Math.round(n) },
    });
  }
  let shift = 0;
  const bounds = new Map([[171, [1878.25, 2015.25]], [178, [2015.25, 2064.875]], [287, [
    4533.25,
    4670.25,
  ]], [294, [4670.25, 4719.875]]]);
  for (const node of document.querySelectorAll(".s01-doc section, .s01-doc li[data-start]")) {
    const pair = bounds.get(Number(node.dataset.start));
    node.getBoundingClientRect = () => ({
      top: (pair ? pair[0] + shift : 0) - right.scrollTop,
      bottom: (pair ? pair[1] + shift : 0) - right.scrollTop,
    });
  }
  async function drive(node, position, x, y) {
    node.scrollTop = position;
    for (const side of [node, node === left ? right : left]) {
      side.dispatchEvent(new window.Event("scroll"));
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      assert.ok(
        Math.abs(left.scrollTop - x) < 3 && Math.abs(right.scrollTop - y) < 3,
        "实测 " + [left.scrollTop, right.scrollTop] + " 期望 " + [x, y],
      );
    }
  }
  await drive(left, 3906, 3906, 2015.25);
  await drive(right, 4670.25, 6458, 4670.25);
  await drive(right, 4601.75, 6370, 4601.75);
  await drive(right, 4670.25, 6458, 4670.25);
  shift = 37;
  window.devicePixelRatio = 1.25;
  resize();
  await drive(right, 4670.25 + shift, 6458, 4670.25 + shift);
  await drive(right, 7927, 9526, 7927);
  await drive(right, 0, 0, 0);
  editor.dispose();
}, false);

domTest(
  "大段输入同步保留正文和处理提示，帧前不读布局，反向选区可撤销",
  async ({ ctx, $, window }) => {
    const editor = mount(ctx), area = $(".s01-source");
    assert.equal(editor.acceptInput(md("前原稿后")), true);
    const data = "标题😀\r\n正文\r".repeat(600);
    const normalized = data.replace(/\r\n?/g, "\n");
    let reads = 0;
    for (const key of ["scrollTop", "scrollLeft", "clientHeight"]) {
      Object.defineProperty(area, key, {
        get() {
          reads++;
          return key === "clientHeight" ? 480 : 0;
        },
        set() {},
      });
    }
    area.setSelectionRange(1, 3, "backward");
    area.dispatchEvent(new window.Event("selectionchange"));
    const send = (options) =>
      area.dispatchEvent(
        new window.InputEvent("beforeinput", {
          data,
          inputType: "insertText",
          cancelable: true,
          ...options,
        }),
      );
    assert.equal(send({ isComposing: true }), true);
    assert.equal(send({ cancelable: false }), true);
    assert.equal(send({ data: "小" }), true);
    assert.equal(area.value, "前原稿后");
    assert.equal(send({}), false);
    assert.equal(area.value, "前" + normalized + "后");
    assert.equal(area.selectionStart, normalized.length + 1);
    assert.equal(area.readOnly || area.disabled, false);
    assert.equal($("#tool-status").textContent, "studio01Pending");
    assert.equal($(".s01-doc").getAttribute("aria-busy"), "true");
    area.dispatchEvent(new window.Event("scroll"));
    assert.equal(reads, 0);
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    assert.ok(reads > 0);
    $("#s01-undo").click();
    assert.equal(area.value, "前原稿后");
    assert.deepEqual([area.selectionStart, area.selectionEnd, area.selectionDirection], [
      1,
      3,
      "backward",
    ]);
    $("#s01-redo").click();
    assert.equal(area.value, "前" + normalized + "后");
    editor.dispose();
  },
);
