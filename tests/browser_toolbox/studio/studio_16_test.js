// SPDX-License-Identifier: GPL-3.0-or-later
import { readingInfo } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source.js";
import { runInContext } from "node:vm";
import assert from "node:assert/strict";
import { JSDOM, ResourceLoader, VirtualConsole } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../content_scripts/browser_toolbox/page_actions/tool_page_source_read.js";
import { crop, readDocument } from "../../../pages/tools/studio/page_read/snapshot.js";
import { createReader } from "../../../pages/tools/studio/page_read/index.js";
import { search } from "../../../pages/tools/studio/page_read/article.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { choose, inspectTransfer } from "../../../pages/tools/studio/shared/dialogs.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { chapter } from "../../e2e/studio/01/sample.js";
import { orders, selection } from "../../e2e/studio/16/sample.js";
import { readingRequest, readingText } from "../../../pages/tools/studio/markdown_edit/reading.js";
import { mountMarkdown } from "../../../pages/tools/markdown_workspace.js";
import { convertSnapshot } from "../../../pages/tools/markdown/serialize.js";
const convert = (data) => readingText(convertSnapshot(readingRequest(data)));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const url = "https://docs.example.test/api/orders";
function test(name, run) {
  Deno.test(name, async () => {
    const errors = [], virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (e) => errors.push(e));
    const requests = [];
    class Loader extends ResourceLoader {
      fetch(address) {
        requests.push(address);
        return null;
      }
    }
    const { window: w } = new JSDOM(orders, { url, virtualConsole, resources: new Loader() });
    requests.length = 0;
    const fields = {
      document: w.document,
      location: w.location,
      getComputedStyle: w.getComputedStyle,
      BrowserToolboxI18n: { message: (key) => key === "studio16Source" ? "来源：" : key + " {n}" },
    };
    const original = Object.keys(fields).map(
      (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)],
    );
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
    const controller = new w.AbortController(), { signal } = controller;
    try {
      const result = globalThis.BrowserToolboxPageSourceRead.chapter(
        document.querySelector("#pagination"),
        new Map(),
      );
      const info = {
        ...result,
        ...readingInfo(result, "outline", url),
        sourceId: "localOnly",
        expiresAt: Date.now() + 120000,
      };
      const slice = { sourceTool: "page.outline", kind: "snapshot", data: result.snapshot };
      const calls = [], sent = [], downloads = [];
      const page = {
        attach: () => info,
        cancel() {},
        dispose() {},
        message: (e) => e.code,
        image: ({ assetId }) => {
          calls.push(assetId);
          return { blob: new Blob(["x"], { type: "image/png" }) };
        },
        locate: (o) => {
          calls.push(o.blockId);
          return { located: true };
        },
      };
      const ctx = {
        ...ui,
        ...ui.createFrame({ id: "page.read", titleKey: "reader" }),
        signal,
        ...createLifecycle("reader", signal, () => true),
        isCurrent: () => true,
        canHandoff: () => true,
        toast: (msg) => errors.push(msg),
        download: (text) => {
          downloads.push(text);
          return true;
        },
        handoff: (target, data) => {
          assert.equal(target, "page.markdown");
          sent.push(data);
          return { ok: true };
        },
      };
      document.body.replaceChildren(ctx.root);
      const view = createReader(ctx, page);
      const options = (ctrl = new w.AbortController()) => {
        const { revision, selectionRevision } = view.inspectInput();
        return {
          transferId: crypto.randomUUID(),
          mode: "replace",
          slot: "input",
          targetRevision: revision,
          selectionRevision,
          signal: ctrl.signal,
        };
      };
      const accept = async (input = slice) => {
        const o = options();
        o.prepared = await view.prepareInput(input, o);
        assert.equal(view.acceptInput(structuredClone(input), o), true);
        await tick();
        return o;
      };
      const find = (id) => document.querySelector('[data-s16="' + id + '"]');
      const click = async (id) => {
        find(id).click();
        await tick();
      };
      await run({
        slice,
        info,
        view,
        page,
        ctx,
        options,
        accept,
        calls,
        sent,
        click,
        find,
        w,
        downloads,
        requests,
      });
      await tick();
      assert.deepEqual(errors, []);
    } finally {
      controller.abort();
      w.close();
      for (const [key, d] of original) {
        if (d) Object.defineProperty(globalThis, key, d);
        else delete globalThis[key];
      }
    }
  });
}
test("真实章节提取和受限转换逐行核对 G4", ({ info }) => {
  const doc = readDocument(info.snapshot, "chapter", info);
  const data = crop(doc, "chapter", { id: info.blockId, sourceLabel: "来源：" });
  const md = convert(data);
  assert.equal(md, chapter);
  assert.equal(md.split("\n").length, 28);
  const notes = md +
    "\n\n### 我的接入笔记\n- [ ] 按 limit=100 分批导出\n- [ ] 游标过期时从首页重新查询";
  assert.equal(notes.split("\n").length, 32);
  assert.equal(notes.split("\n").slice(0, 28).join("\n"), md);
  assert.equal(data.assets[0].access, "public");
  assert.equal(info.snapshot.assets[0].access, "blocked");
  assert.ok(!("targets" in data));
  assert.equal(data.scope, "selection");
  assert.doesNotMatch(
    JSON.stringify(data),
    /sourceId|chapterUrl|localOnly|blob:|错误码|ORD_4001|无关|expiresAt/,
  );
  assert.throws(() => crop(doc, "full", {}));
  assert.throws(() => readDocument({ ...info.snapshot, scope: "page" }, "chapter", info));
  assert.throws(() => readDocument({ ...info.snapshot, source: url }, "chapter", info));
  assert.throws(() => crop(doc, "selected", { text: " " }));
});
test("全页结构、元数据和可信锚点，前后段及附件不随章节泄露", ({ info }) => {
  const snapshot = structuredClone(info.snapshot);
  snapshot.scope = "page";
  snapshot.title = info.chapterTitle;
  snapshot.source = url;
  snapshot.blocks.forEach((b) => b.parent ??= 100);
  const group = (id, role) => ({ id, parent: null, kind: "group", attrs: { role } });
  const p = (id, parent, text) => ({
    id,
    parent,
    kind: "paragraph",
    run: [{ kind: "text", text }],
  });
  snapshot.blocks.unshift(group(101, "nav"), p(102, 101, "导航"), group(100, "article"));
  snapshot.blocks.push(
    { ...p(103, 100, "错误码"), kind: "heading", level: 2 },
    p(104, 100, "ORD_4001"),
    { id: 105, parent: 100, kind: "paragraph", run: [{ kind: "image", text: "其他", assetId: 2 }] },
    group(106, "aside"),
    p(107, 106, "推荐项目"),
  );
  snapshot.assets.push({
    id: 2,
    kind: "image",
    label: "其他",
    access: "blocked",
    publicHref: "https://docs.example.test/other",
  });
  const reading = { author: "接口平台组", date: "2026-12-18", anchors: { 1: info.chapterUrl } };
  const result = { scope: "page", fullPage: true, complete: true, reading };
  const doc = readDocument(snapshot, "page", result);
  assert.equal(doc.full, true);
  const all = convert(crop(doc, "full", { sourceLabel: "来源：" }));
  assert.match(all, /接口平台组/);
  assert.ok(all.includes("ORD\\_4001"));
  assert.doesNotMatch(all, /导航|推荐项目/);
  const section = crop(doc, "chapter", { id: 1, sourceLabel: "来源：" });
  assert.equal(convert(section), chapter);
  assert.equal(section.assets.length, 1);
  for (const patch of [{ complete: false }, { fullPage: false }, { reading: { folded: true } }]) {
    assert.throws(() => crop(readDocument(snapshot, "page", { ...result, ...patch }), "full", {}));
  }
  assert.equal(
    readDocument(snapshot, "page", {
      ...result,
      reading: { anchors: { 1: "https://other.example.test/#x" } },
    }).anchors.size,
    0,
  );
});
test("启动标题、目录焦点与正文阅读条互斥，更多工具复用目录", async ({ ctx, accept, click, find, w }) => {
  const { header, root, title, center, localNote } = ctx;
  const link = header.querySelector("a.studio-catalog[href]");
  assert.equal(header.querySelector("h1#tool-title"), title);
  assert.equal(title.textContent, ui.t("reader"));
  assert.equal(link.textContent, ui.t("allTools"));
  assert.equal(link.tabIndex, 0);
  assert.equal(link.closest("[hidden]"), null);
  assert.equal(localNote.hidden, false);
  assert.equal(center.hidden, true);
  const escape = () =>
    document.activeElement.dispatchEvent(
      new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  link.focus();
  const pending = choose({ title: link.textContent, className: "studio-directory" });
  assert.ok(document.activeElement.closest("dialog"));
  escape();
  assert.equal(await pending, false);
  assert.equal(document.activeElement, link);
  await accept();
  assert.ok(header.matches(".reader-bar:not(.bt-header)"));
  assert.equal(header.querySelector(".crumb"), null);
  assert.equal(root.querySelectorAll("#tool-title").length, 1);
  assert.equal(root.dataset.paper, "Paper");
  assert.equal(center.hidden, false);
  assert.equal(localNote.hidden, true);
  assert.equal(find("locate").hidden, false);
  await click("more");
  assert.equal(document.activeElement, link);
  escape();
  assert.equal(document.activeElement, find("more"));
  assert.ok(link.closest("[hidden]"));
});

test("DOM 真渲染，桩授权、图片、定位和发送，16 字与整节独立", async ({ accept, ctx, calls, click, find, w, sent }) => {
  await accept();
  assert.deepEqual(calls, [1]);
  assert.match(document.querySelector("img").src, /^blob:/);
  assert.equal(document.querySelectorAll("tr").length, 4);
  assert.equal(document.querySelectorAll(".s16-code").length, 2);
  assert.match(document.querySelector("blockquote").textContent, /同一次筛选/);
  const paper = document.querySelector(".s16-paper");
  const hit = search(paper, selection, -1);
  assert.equal(hit.range.toString(), selection);
  assert.equal(search(paper, ".*", -1), null);
  assert.equal(search(paper, "CURSOR", -1).count > 1, true);
  const s = document.getSelection();
  s.addRange(hit.range);
  document.dispatchEvent(new w.Event("selectionchange"));
  ctx.copy = (text) => {
    assert.equal(text, selection);
    calls.push(text);
    return true;
  };
  await click("copy");
  assert.equal([...calls[1]].length, 16);
  await click("send");
  assert.equal(find("full").disabled, true);
  await click("selected");
  assert.deepEqual(sent[0].data.assets, []);
  assert.equal(convert(sent[0].data), selection);
  await click("send");
  await click("chapter");
  assert.equal(convert(sent[1].data), chapter);
  await click("locate");
  await click("restore");
  assert.deepEqual(calls.slice(-2), [2, undefined]);
  await click("larger");
  await click("width");
  await click("line");
  document.querySelector('[data-value="Dark"]').click();
  assert.equal(ctx.root.dataset.paper, "Dark");
  await click("search");
  const input = document.querySelector(".s16-find input");
  input.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(document.activeElement, find("search"));
});
test("事务取消、迟到、绑定失败、重放及替换拒绝，保留原文", async ({ accept, slice, info, view, page, options, w }) => {
  const first = await accept();
  assert.equal(view.acceptInput(slice, first).ok, false);
  const original = document.querySelector(".s16-paper");
  let ctrl = new w.AbortController(), o = options(ctrl);
  o.prepared = await view.prepareInput(slice, o);
  ctrl.abort();
  assert.equal(view.acceptInput(slice, o).ok, false);
  const task = Promise.withResolvers();
  page.attach = () => task.promise;
  ctrl = new w.AbortController();
  o = options(ctrl);
  const late = view.prepareInput(slice, o);
  await tick();
  ctrl.abort();
  task.resolve(info);
  assert.equal((await late).ok, false);
  page.attach = () => {
    throw Object.assign(new Error(), { code: "SOURCE_CHANGED" });
  };
  assert.equal((await view.prepareInput(slice, options())).code, "SOURCE_CHANGED");
  page.attach = () => null;
  assert.equal((await view.prepareInput(slice, options())).ok, false);
  page.attach = () => info;
  for (
    const patch of [{ mode: "append" }, { transferId: "" }, { targetRevision: 0 }, {
      selectionRevision: 999,
    }]
  ) {
    assert.equal((await view.prepareInput(slice, { ...options(), ...patch })).ok, false);
  }
  for (
    const patch of [{ sourceTool: "page.read" }, { kind: "text" }, {
      data: { ...slice.data, scope: "page" },
    }]
  ) {
    assert.equal((await view.prepareInput({ ...slice, ...patch }, options())).ok, false);
  }
  o = options();
  o.prepared = await view.prepareInput(slice, o);
  assert.equal(view.acceptInput({ ...slice, data: { ...slice.data, assets: [] } }, o).ok, false);
  assert.equal(original, document.querySelector(".s16-paper"));
  assert.equal(view.inspectInput().revision, 1);
});
test("W 真实非空目标确认，取消、另开、下载、替换、撤销重做", async ({ accept, slice, view, options, downloads, click, w }) => {
  await accept();
  const summary = {
    sourceTool: "page.outline",
    targetTool: "page.read",
    kind: "snapshot",
    count: 5,
    unit: "blocks",
  };
  const ask = () => inspectTransfer(summary, view.inspectInput(), view.download);
  let result = ask();
  document.querySelector(".studio-dialog-buttons button").click();
  assert.equal(await result, false);
  result = ask();
  document.querySelector('[data-choice="new"]').click();
  document.querySelector(".studio-dialog-buttons .btn-primary").click();
  assert.equal((await result).code, "NEW_INSTANCE");
  result = ask();
  document.querySelector(".studio-dialog-buttons .btn-soft").click();
  await tick();
  assert.equal(downloads.length, 1);
  assert.match(downloads[0], /分页查询/);
  assert.equal(view.inspectInput().revision, 1);
  document.querySelector('[data-choice="replace"]').click();
  document.querySelector(".btn-danger-outline").click();
  const ctrl = new w.AbortController(), o = { ...options(ctrl), ...await result };
  const other = structuredClone(slice);
  other.data.blocks[0].run[0].text = "其他标题";
  o.prepared = await view.prepareInput(other, o);
  assert.equal(view.acceptInput(other, o), true);
  ctrl.abort();
  const title = () => document.querySelector(".s16-paper h2").textContent;
  assert.equal(title(), "其他标题");
  await click("undo");
  assert.equal(title(), "分页查询");
  await click("undo");
  assert.equal(title(), "其他标题");
});

test("真实整页读取与原选区提取，局部、折叠与不完整状态禁发全文", async ({ page, click, find, ctx, w }) => {
  const source = new JSDOM(orders, { url, runScripts: "outside-only", pretendToBeVisual: true });
  try {
    const sw = source.window;
    Object.assign(sw, { TextEncoder, TextDecoder });
    for (
      const file of [
        "lib/browser_toolbox/tools/markdown_contract.js",
        "content_scripts/browser_toolbox/markdown/markdown_reader.js",
        "content_scripts/browser_toolbox/page_actions/tool_page_source_read.js",
      ]
    ) {
      runInContext(
        Deno.readTextFileSync(new URL("../../../" + file, import.meta.url)),
        source.getInternalVMContext(),
      );
    }
    const reader = sw.BrowserToolboxPageSourceRead;
    const result = await reader.read("page", null, new Map(), new Map(), () => {});
    assert.equal(result.reading.author, "接口平台组");
    assert.equal(result.reading.date, "2026-12-18");
    const heading = result.snapshot.blocks.find((b) =>
      b.kind === "heading" && b.run[0].text === "分页查询"
    );
    assert.equal(result.reading.anchors[heading.id], url + "#pagination");
    const fullDoc = readDocument(
      result.snapshot,
      "page",
      readingInfo(structuredClone(result), "page", url),
    );
    assert.equal(
      convert(crop(fullDoc, "chapter", { id: heading.id, sourceLabel: "来源：" })),
      chapter,
    );
    page.request = () => ({ ...result, sourceId: "pageRef" });
    await click("page");
    await tick();
    const text = () => ctx.board.querySelector(".s16-paper").textContent;
    assert.match(text(), /分页查询/);
    assert.match(text(), /错误码/);
    assert.match(text(), /接口平台组/);
    assert.doesNotMatch(text(), /无关/);
    assert.equal(find("full").disabled, false);
    const field = ctx.root.querySelector(".s16-find input");
    w.HTMLElement.prototype.scrollIntoView = function () {};
    await click("search");
    field.value = "cursor";
    field.dispatchEvent(new w.Event("input"));
    const status = () => ctx.root.querySelector("output").textContent;
    assert.match(status(), /^1 \/ /);
    await click("next");
    assert.match(status(), /^2 \/ /);
    await click("prev");
    assert.match(status(), /^1 \/ /);
    await click("close");
    const details = sw.document.createElement("details");
    details.textContent = "尚未展开";
    sw.document.querySelector("article").append(details);
    const partial = await reader.read("page", null, new Map(), new Map(), () => {});
    assert.equal(partial.reading.folded, true);
    assert.equal(partial.fullPage, false);
    assert.equal(readingInfo(structuredClone(partial), "page", url).complete, false);
    page.request = () => ({ ...partial, sourceId: "pageRef" });
    await click("more");
    await click("page");
    assert.equal(find("full").disabled, true);
    assert.equal(ctx.root.querySelector(".s16-warning").hidden, false);
    const range = sw.document.createRange(),
      el = sw.document.querySelector("#pagination+p").firstChild;
    const at = el.data.indexOf(selection);
    range.setStart(el, at);
    range.setEnd(el, at + selection.length);
    sw.getSelection().addRange(range);
    const part = await reader.read("selection", reader.selection(), new Map(), new Map(), () => {});
    assert.equal(readingInfo(structuredClone(part), "selection", url).reading, undefined);
    page.request = () => ({ ...part, sourceId: "selectionRef" });
    await click("selection");
    assert.equal(text(), selection);
    assert.equal(find("full").disabled, true);
    assert.equal(find("chapter").disabled, true);
  } finally {
    source.window.close();
  }
});
test("挂起移除 DOM 后恢复选段，选段变更拒绝旧事务，过期拒绝", async ({ w, view, slice, info, accept, ctx, options, page, click, find }) => {
  await accept();
  const paper = document.querySelector(".s16-paper");
  const s = document.getSelection(), range = search(paper, selection, -1).range;
  const o = options();
  o.prepared = await view.prepareInput(slice, o);
  s.addRange(range);
  document.dispatchEvent(new w.Event("selectionchange"));
  assert.equal(view.acceptInput(slice, o).ok, false);
  view.suspend();
  ctx.root.remove();
  await tick();
  document.body.append(ctx.root);
  view.resume();
  assert.equal(s.toString(), selection);
  await click("send");
  find("chapter").dispatchEvent(
    new w.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  assert.equal(document.activeElement, find("selected"));
  find("selected").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(document.activeElement, find("send"));
  ctx.canHandoff = () => false;
  view.resume();
  assert.ok(find("send").parentNode.hidden);
  page.attach = () => ({ ...info, expiresAt: Date.now() - 1 });
  assert.equal((await view.prepareInput(slice, options())).code, "SOURCE_CHANGED");
});
test("没有图片像素时退回题注及地址，错误不访问网络，迟到不重绘", async ({ accept, page, view, ctx }) => {
  const task = Promise.withResolvers();
  page.image = () => task.promise;
  await accept();
  view.suspend();
  task.resolve({ blob: new Blob(["x"], { type: "image/png" }) });
  await tick();
  assert.equal(ctx.root.querySelector("img"), null);
  page.image = () => {
    throw Object.assign(new Error(), { code: "IMAGE_UNAVAILABLE" });
  };
  view.resume();
  await tick();
  assert.equal(ctx.root.querySelector("img"), null);
  assert.match(ctx.root.querySelector("figure").textContent, /cursor\.png/);
  assert.match(ctx.root.querySelector("figcaption").textContent, /游标翻页示意图/);
});
test("受限工作台使用真实转换线程，仅可下载文稿，未创建抓取或附件入口", async ({ info, ctx, requests }) => {
  const data = crop(readDocument(info.snapshot, "chapter", info), "chapter", {
    id: 1,
    sourceLabel: "来源：",
  });
  const sent = [];
  const host = {
    ...ctx,
    incoming: true,
    setDirty() {},
    handoff: (id, slice) => sent.push([id, slice]),
  };
  const target = mountMarkdown(host);
  try {
    target.refresh();
    const slice = { sourceTool: "page.read", kind: "snapshot", data };
    const opts = {
      transferId: "single",
      signal: ctx.signal,
      mode: "replace",
      targetRevision: 0,
      selectionRevision: 0,
    };
    opts.prepared = await target.prepareInput(slice, opts);
    assert.equal(target.acceptInput(slice, opts), true);
    assert.equal(document.querySelector("#markdown-source").value, chapter);
    assert.equal(
      document.querySelector(
        '#markdown-archive,[id*="attachment"],img,iframe,object,video,audio,source',
      ),
      null,
    );
    assert.ok(document.querySelector("#markdown-download"));
    document.querySelector("#s01-send").click();
    await tick();
    assert.deepEqual(sent, [["markdown.edit", { kind: "markdown", text: chapter }]]);
    assert.deepEqual(requests, []);
    for (const key of ["targets", "sourceId", "reading", "chapterUrl", "captureId", "blob"]) {
      assert.throws(() => readingRequest({ ...data, [key]: [] }));
    }
  } finally {
    target.dispose();
  }
});
test("公开整页保留查询，全文忽略传入章节 ID，选区无标题锚点，来源和图址拒绝注入", ({ info }) => {
  const source = url + "?region=cn&v=2", anchor = source + "#pagination";
  const snap = { ...info.snapshot, scope: "page", source: source + "#previous", title: "指南" };
  snap.blocks = snap.blocks.map((b) => ({ ...b, parent: b.parent ?? 444 }));
  snap.blocks.unshift({ kind: "group", id: 444, parent: null, attrs: { role: "main" } });
  const doc = readDocument(snap, "page", {
    complete: true,
    fullPage: true,
    reading: { anchors: { 1: anchor } },
  });
  const opts = { id: 1, sourceLabel: "来源：", text: "仅此选段" };
  const all = convert(crop(doc, "full", opts));
  assert.ok(all.includes("来源：[指南](" + source + ")"));
  assert.doesNotMatch(all, /#previous|#pagination/);
  assert.ok(convert(crop(doc, "chapter", opts)).includes(anchor));
  assert.equal(convert(crop(doc, "selected", opts)), opts.text);
  const part = readDocument(info.snapshot, "selection", info);
  assert.equal(part.url, "");
  assert.equal(part.title, "");
  assert.deepEqual(part.byline, []);
  assert.throws(() => crop(part, "chapter", opts));
  for (
    const invalid of [
      "javascript:alert(1)",
      "data:text/plain,x",
      "https://name:pw@docs.example.test/",
      "https://docs.example.test/?token=private",
      url + "#session/private",
    ]
  ) {
    const unsafe = readDocument(info.snapshot, "chapter", { ...info, chapterUrl: invalid });
    assert.equal(unsafe.url, "");
    assert.equal(crop(unsafe, "chapter", opts).assets[0].access, "blocked");
    assert.doesNotMatch(convert(crop(unsafe, "chapter", opts)), /来源：/);
    assert.throws(() =>
      readDocument(
        { ...info.snapshot, assets: [{ ...info.snapshot.assets[0], publicHref: invalid }] },
        "chapter",
        info,
      )
    );
  }
  const img = {
    ...info.snapshot.assets[0],
    publicHref: "https://docs.example.test/images/cursor.png?v=5",
  };
  const altered = readDocument({ ...info.snapshot, assets: [img] }, "chapter", {
    ...info,
    chapterTitle: "标题](x)\n![额外](https://other.invalid/)",
  });
  const output = convert(crop(altered, "chapter", opts));
  assert.ok(output.includes("cursor.png?v=5"));
  assert.doesNotMatch(output, /!\[额外\]|\n!\[额外\]/);
  const foreign = readDocument(
    { ...info.snapshot, assets: [{ ...img, publicHref: "https://foreign.invalid/img" }] },
    "chapter",
    info,
  );
  assert.equal(crop(foreign, "chapter", opts).assets[0].access, "blocked");
});
test("整节裁剪增加来源导致真实超限，保留原稿、可缩选重试，发送异常可恢复", async ({ slice, accept, click, find, sent, ctx, w }) => {
  const notices = [];
  ctx.toast = (t) => notices.push(t);
  const input = structuredClone(slice);
  const b = input.data.blocks[1].run[0];
  const available = 2097152 -
    new TextEncoder().encode(JSON.stringify({ snapshot: input.data, targets: [] })).length;
  b.text += "a".repeat(available - 5);
  await accept(input);
  await click("send");
  await click("chapter");
  assert.deepEqual(notices, ["LIMIT_EXCEEDED"]);
  assert.deepEqual(sent, []);
  assert.equal(find("send").disabled, false);
  const p = document.querySelector(".s16-paper p span").firstChild, r = document.createRange();
  r.setStart(p, 0);
  r.setEnd(p, 4);
  document.getSelection().removeAllRanges();
  document.getSelection().addRange(r);
  document.dispatchEvent(new w.Event("selectionchange"));
  await click("send");
  await click("selected");
  assert.equal(convert(sent[0].data), "查询历史");
  ctx.handoff = () => {
    throw Object.assign(new Error(), { code: "LIMIT_EXCEEDED" });
  };
  await click("send");
  await click("selected");
  assert.equal(notices.length, 2);
  assert.equal(document.getSelection().toString(), "查询历史");
  assert.equal(find("send").disabled, false);
});
test("全文插入署名后超过快照上限可退回选段", async ({ ctx, page, info, click, find, sent, w }) => {
  const notices = [];
  ctx.toast = (text) => notices.push(text);
  const data = structuredClone(info.snapshot);
  data.scope = "page";
  data.source = url;
  data.title = "指南";
  data.blocks.forEach((b) => b.parent ??= 450);
  data.blocks.unshift({ id: 450, parent: null, kind: "group", attrs: { role: "article" } });
  const available = 2097152 -
    new TextEncoder().encode(JSON.stringify({ snapshot: data, targets: [] })).length;
  data.blocks[2].run[0].text += "a".repeat(available - 8);
  page.request = () => ({
    scope: "page",
    snapshot: data,
    sourceId: "local",
    fullPage: true,
    complete: true,
    reading: { author: "接口平台组" },
  });
  await click("page");
  await tick();
  assert.deepEqual(notices, []);
  assert.equal(find("full").disabled, false);
  await click("send");
  await click("full");
  assert.deepEqual(notices, ["LIMIT_EXCEEDED"]);
  assert.deepEqual(sent, []);
  const old = document.querySelector(".s16-paper"), text = old.querySelector("p span").firstChild;
  const s = document.getSelection(), r = document.createRange();
  r.setStart(text, 0);
  r.setEnd(text, 2);
  s.removeAllRanges();
  s.addRange(r);
  document.dispatchEvent(new w.Event("selectionchange"));
  await click("send");
  await click("selected");
  assert.equal(convert(sent[0].data), "查询");
  assert.equal(old, document.querySelector(".s16-paper"));
});
test("本地图片无二次读取，销毁撤销对象地址和原始 DOM", async ({ accept, view, calls, ctx, requests }) => {
  await accept();
  const local = ctx.root.querySelector("img").src;
  assert.match(local, /^blob:/);
  view.suspend();
  view.resume();
  await tick();
  assert.deepEqual(calls, [1]);
  assert.deepEqual(requests, []);
  const released = [], old = URL.revokeObjectURL;
  try {
    URL.revokeObjectURL = (value) => {
      released.push(value);
      old.call(URL, value);
    };
    view.dispose();
    view.dispose();
    assert.deepEqual(released, [local]);
    assert.equal(ctx.root.querySelector(".s16-paper").textContent, "");
  } finally {
    URL.revokeObjectURL = old;
  }
});
