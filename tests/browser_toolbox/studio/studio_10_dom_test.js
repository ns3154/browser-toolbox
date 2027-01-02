// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { guard } from "../../../pages/tools/studio/shared/dialogs.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { mount } from "../../../pages/tools/studio/url_parse/index.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const sample =
  "https://example.com:8443/orders?tag=paid&tag=refund&q=%E8%AE%A2%E5%8D%95&empty=&utm_source=mail#today";
// 真实视图、对话框、历史和 P 客户端。剪贴板、下载、语言与端口仅为边界夹具。
async function fixture(run) {
  const errors = [], console = new VirtualConsole();
  console.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM("<body></body>", { virtualConsole: console });
  const win = dom.window, ac = new win.AbortController();
  const saved = {
    document: globalThis.document,
    BrowserToolboxI18n: globalThis.BrowserToolboxI18n,
    chrome: globalThis.chrome,
  };
  globalThis.document = win.document;
  globalThis.BrowserToolboxI18n = { message: (k) => k };
  win.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  win.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  const copies = [], files = [], requests = [];
  const imported = "https://local.test/path?x=%2B#fragment";
  globalThis.chrome = {
    runtime: {
      connect() {
        let emit;
        return {
          onMessage: {
            addListener(fn) {
              emit = fn;
            },
          },
          onDisconnect: { addListener() {} },
          disconnect() {},
          postMessage(message) {
            if (message.type === "ack") return;
            requests.push(message);
            const value = message.op === "list"
              ? [{ title: "test", url: imported, sourceId: "local" }]
              : { url: imported };
            const bytes = JSON.stringify(value);
            emit({ type: "begin", size: bytes.length, total: 1 });
            emit({ type: "chunk", data: btoa(bytes), seq: 0 });
            emit({ type: "end" });
          },
        };
      },
    },
  };
  const ctx = {
    ...ui,
    ...ui.createFrame({ id: "url.parse", titleKey: "title" }),
    ...createLifecycle("10", ac.signal, () => true),
    signal: ac.signal,
    isCurrent: () => !ac.signal.aborted,
    guard: (args) => guard(args, ac.signal),
    setDirty() {},
    copy: (text) => {
      copies.push(text);
      return true;
    },
    download: (text) => {
      files.push(text);
      return true;
    },
  };
  document.body.append(ctx.root);
  const view = mount(ctx), q = (sel) => document.querySelector(sel);
  const button = (key, id) =>
    q((id ? '[data-row="' + id + '"] ' : "") + '[data-action="' + key + '"]');
  const click = (key, id) => button(key, id).click();
  const input = q("textarea.s10-input"), url = () => q(".s10-url")?.textContent;
  const opts = () => ({
    slot: "input",
    mode: "replace",
    targetRevision: view.revision,
    selectionRevision: view.selectionRevision,
    transferId: crypto.randomUUID(),
  });
  const accept = (text = sample, o = opts(), more = {}) =>
    view.acceptInput({ sourceTool: "selection", slot: "input", kind: "text", text, ...more }, o);
  const fire = (name) => input.dispatchEvent(new win.Event(name, { bubbles: true }));
  try {
    await run({
      button,
      click,
      view,
      ctx,
      q,
      input,
      url,
      fire,
      win,
      accept,
      opts,
      copies,
      files,
      requests,
      imported,
    });
    await tick();
    assert.deepEqual(errors, []);
  } finally {
    view.dispose();
    ac.abort();
    win.close();
    Object.assign(globalThis, saved);
  }
}
Deno.test("10 DOM 主图清理确认、下载、单项撤销和顺序导出", () =>
  fixture(async ({ q, accept, url, click, copies, files }) => {
    assert.equal(url(), undefined);
    assert.ok(accept());
    assert.equal(document.querySelectorAll(".s10-part").length, 5);
    click("Clean");
    assert.equal(q("dialog pre").textContent, "#5  utm_source=mail");
    q("dialog button").click();
    await tick();
    assert.equal(url(), sample);
    click("Clean");
    q('[data-choice="remove"]').click();
    await tick();
    assert.equal(q(".s10-mark del").textContent, "utm_source=mail");
    const cleaned = sample.replace("&utm_source=mail", "");
    assert.equal(url(), cleaned);
    click("CopyRaw", 3);
    click("CopyValue", 3);
    click("CopyJson");
    click("CopyUrl");
    assert.deepEqual(copies, [
      "%E8%AE%A2%E5%8D%95",
      "订单",
      '[["tag","paid"],["tag","refund"],["q","订单"],["empty",""]]',
      cleaned,
    ]);
    click("UndoClean", 5);
    assert.equal(url(), sample);
    click("Clear");
    q("dialog .btn-soft").click();
    await tick();
    assert.deepEqual(files, [sample]);
    assert.equal(url(), sample);
    q("dialog .btn-danger").click();
    await tick();
    assert.equal(url(), undefined);
    click("Undo");
    assert.equal(url(), sample);
  }));
Deno.test("10 DOM 参数保存与取消焦点、改名保留换行、删除恢复和选区", () =>
  fixture(async ({ q, accept, button, click, url, input, fire }) => {
    const raw = "https://a/?a=%0D%0a%2b&a=%zz&signature=a&bare&&empty=";
    accept(raw);
    input.setSelectionRange(2, 8, "backward");
    fire("select");
    assert.ok(q(".s10-warn").textContent.includes("Signed"));
    assert.ok(q(".s10-warn").textContent.includes("Malformed"));
    assert.ok(!button("CopyValue", 2));
    button("Edit", 1).focus();
    click("Edit", 1);
    q("dialog button").click();
    await tick();
    assert.equal(document.activeElement, button("Edit", 1));
    click("Edit", 1);
    q("dialog input").value = "other";
    click("Save");
    await tick();
    assert.equal(url(), raw.replace("?a=", "?other="));
    assert.equal(document.activeElement, button("Reset", 1));
    click("Undo");
    assert.deepEqual([url(), input.selectionStart, input.selectionEnd, input.selectionDirection], [
      raw,
      2,
      8,
      "backward",
    ]);
    click("Delete", 1);
    assert.ok(q('[data-row="2"] .tag-info'));
    click("Undelete", 1);
    assert.equal(url(), raw);
    click("Add");
    q("dialog input").value = "flag";
    q('dialog [type="checkbox"]').click();
    click("Save");
    await tick();
    assert.equal(url(), raw + "&flag");
  }));
Deno.test("10 DOM 交接复验来源、版本、选区、重复 ID、超限、替换与撤销", () =>
  fixture(({ accept, opts, ctx, url, click }) => {
    const a = opts();
    assert.ok(accept(sample, a));
    const b = opts();
    ctx.changed("selection");
    assert.ok(!accept("https://a", b));
    for (
      const extra of [
        { mode: "append" },
        { slot: "A" },
        { transferId: a.transferId },
        { transferId: "" },
        { targetRevision: 0 },
        { signal: { aborted: true } },
      ]
    ) assert.ok(!accept("https://a", { ...opts(), ...extra }));
    assert.ok(!accept("https://a", opts(), { sourceTool: "log.view" }));
    assert.ok(!accept("a".repeat(262145)));
    assert.equal(url(), sample);
    assert.ok(accept("https://a"));
    assert.equal(url(), "https://a");
    click("Undo");
    assert.equal(url(), sample);
  }));
Deno.test("10 DOM 端口夹具只请求网址、另开四份、到上限取消/下载/替换/撤销", () =>
  fixture(async ({ accept, click, q, win, url, files, requests, imported, view }) => {
    accept();
    click("Take");
    q("dialog button").click();
    await tick();
    assert.equal(requests.length, 0);
    assert.equal(url(), sample);
    for (let i = 0; i < 4; i++) {
      click("Take");
      q("[data-choice=new]").click();
      await tick();
      q("dialog button").click();
      await tick();
      assert.equal(url(), imported);
      assert.equal(q("select").options.length, i + 2);
    }
    const sel = q("select");
    sel.value = "0";
    sel.dispatchEvent(new win.Event("change"));
    assert.equal(url(), sample);
    click("Take");
    assert.equal(q("[data-choice=new]"), null);
    q("dialog .btn-soft").click();
    await tick();
    assert.deepEqual(files, [sample]);
    assert.equal(url(), sample);
    q("[data-choice=replace]").click();
    await tick();
    q("dialog button").click();
    await tick();
    assert.equal(url(), imported);
    click("Undo");
    assert.equal(url(), sample);
    assert.equal(view.download(), true);
    assert.deepEqual(JSON.parse(files.at(-1)), [sample, imported, imported, imported, imported]);
    assert.equal(requests.length, 10);
    assert.ok(
      requests.filter((r) => r.op !== "list").every((r) =>
        r.scope === "url" && r.sourceId === "local"
      ),
    );
  }));
Deno.test("10 DOM 大量跟踪项确认分页，标记节点有界，全部原始行仍可定位", () =>
  fixture(async ({ accept, click, q, url }) => {
    const raw = "https://a/?" + "utm_x=1&".repeat(32000) + "tail=";
    accept(raw);
    click("Clean");
    assert.equal(q("dialog pre").textContent.split("\n").length, 60);
    q('dialog [data-action="Next"]').click();
    assert.ok(q("dialog pre").textContent.startsWith("#61 "));
    q("[data-choice=remove]").click();
    await tick();
    assert.equal(url(), "https://a/?tail=");
    assert.equal(document.querySelectorAll(".s10-mark del").length, 60);
    click("Next");
    assert.equal(q("tbody tr").dataset.row, "61");
    click("UndoClean", 61);
    assert.equal(url(), "https://a/?utm_x=1&tail=");
    click("Undo");
    click("Undo");
    assert.equal(url(), raw);
  }));
Deno.test("10 DOM 组合输入、过期结果失效、错误纯文本及销毁", () =>
  fixture(async ({ input, accept, q, fire, url, view }) => {
    accept();
    fire("compositionstart");
    input.value = "https://a/?x=<img>&y=汉";
    fire("input");
    assert.equal(url(), undefined);
    assert.equal(view.download(), false);
    fire("compositionend");
    await tick(230);
    assert.equal(url(), input.value);
    assert.equal(q("img"), null);
    input.value = "bad";
    fire("input");
    await tick(220);
    assert.equal(url(), undefined);
    input.value = sample;
    fire("input");
    view.dispose();
    fire("compositionend");
    await tick(220);
    assert.equal(url(), undefined);
  }));

Deno.test("10 DOM 已更改参数后取消组合保留删除记录，连续候选只撤销一次", () =>
  fixture(async ({ input, accept, click, fire, url, q }) => {
    accept();
    click("Delete", 1);
    q(".s10-mark").click();
    const first = url();
    fire("compositionstart");
    input.value = first + "a";
    fire("input");
    input.value = first;
    fire("input");
    fire("compositionend");
    assert.equal(url(), first);
    assert.ok(q("[data-action=Undelete]"));
    fire("compositionstart");
    input.value = first + "han";
    fire("input");
    input.value = first + "汉";
    fire("input");
    fire("compositionend");
    await tick(220);
    assert.equal(url(), first + "汉");
    click("Undo");
    assert.equal(url(), first);
    assert.ok(q("[data-action=Undelete]"));
  }));
Deno.test("10 DOM 空段定位到最后一行，错误输入与大字节恢复原稿", () =>
  fixture(({ q, accept, win, url, input, fire }) => {
    const prefix = "https://a/?", raw = prefix + "&".repeat(262144 - prefix.length);
    assert.ok(accept(raw));
    assert.equal(document.querySelectorAll("tbody tr").length, 60);
    const jump = q(".s10-jump");
    jump.value = jump.max;
    jump.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }));
    assert.equal(q("tbody tr:last-child").dataset.row, jump.max);
    assert.equal(url(), raw);
    input.value = raw + "中";
    fire("input");
    assert.equal(input.value, raw);
    assert.equal(url(), raw);
  }));

Deno.test("10 DOM 10a 两次编辑、单项撤销与重做，全程原编码不漂移", () =>
  fixture(async ({ accept, click, q, url, ctx, win, copies }) => {
    const raw = sample.replace("&utm_source=mail", "");
    accept(raw);
    click("Edit", 2);
    q(".s10-dialog label:nth-of-type(2) input").value = "partial_refund";
    click("Save");
    await tick();
    click("Edit", 3);
    const name = q(".s10-dialog label:nth-of-type(1) input");
    name.value = "keyword";
    name.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await tick();
    const changed = raw.replace("tag=refund", "tag=partial_refund").replace("&q=", "&keyword=");
    assert.equal(url(), changed);
    click("Delete", 4);
    assert.equal(url(), changed.replace("&empty=", ""));
    click("CopyJson");
    assert.equal(copies.at(-1), '[["tag","paid"],["tag","partial_refund"],["keyword","订单"]]');
    click("Undelete", 4);
    assert.equal(url(), changed);
    click("Reset", 2);
    assert.equal(url(), raw.replace("&q=", "&keyword="));
    ctx.root.dispatchEvent(new win.KeyboardEvent("keydown", { key: "z", ctrlKey: true }));
    assert.equal(url(), changed);
    click("Redo");
    assert.equal(url(), raw.replace("&q=", "&keyword="));
    click("Reset", 3);
    assert.equal(url(), raw);
    ctx.copy = () => false;
    click("CopyValue", 3);
    await tick();
    assert.equal(q(".s10-manual").value, "订单");
    q("dialog button").click();
  }));
