// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { base64, encode } from "../../../pages/tools/studio/shared/page/wire.js";
import { parseTable } from "../../../pages/tools/studio/shared/data/index.js";
import { mount } from "../../../pages/tools/studio/table_compare/index.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(done) {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(done(), "等待真实状态");
}
const A =
  "门店号,订单号,金额,状态\nS01,1042,120,PAID\nS01,1048,80,PENDING\nS01,1042,120,REFUND\nS02,1051,50,PAID";
const B = "门店号,订单号,金额,状态\nS01,1048,90,PAID\nS02,1051,50,PAID\nS02,,65,PAID";
const values = B.split("\n").map((x) => x.split(","));
const page = {
  title: "订单对账表",
  headers: 1,
  values,
  rowNumbers: [1, 2, 3, 5],
  columnNumbers: [1, 2, 4, 5],
  missing: values.map((r, i) => r.map((_, j) => i === 3 && j === 1)),
};
// 仅替代扩展端口、下载和剪贴板边界，解析、计算、W 生命周期与 P 组分片验收都走产品代码。
async function exercise(fn, source = "", response = page) {
  const errors = [], copies = [], downloads = [], ports = [], vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String(e)));
  const { window: w } = new JSDOM("<!doctype html><body></body>", { virtualConsole: vc });
  w.HTMLDialogElement.prototype.showModal ??= function () {
    this.open = true;
  };
  w.HTMLDialogElement.prototype.close ??= function () {
    this.open = false;
  };
  const old = [globalThis.document, globalThis.BrowserToolboxI18n, globalThis.chrome];
  const life = new AbortController();
  globalThis.document = w.document;
  globalThis.BrowserToolboxI18n = { message: (key) => key };
  const messages = [];
  globalThis.chrome = {
    runtime: {
      connect() {
        let send, disconnect;
        const port = {
          onMessage: {
            addListener(f) {
              send = f;
            },
          },
          onDisconnect: {
            addListener(f) {
              disconnect = f;
            },
          },
          disconnect() {},
          postMessage(m) {
            if (!m.op) return;
            messages.push(m.op);
            if (response === "wait") return;
            queueMicrotask(() =>
              port.deliver(
                m.op === "list" ? [{ title: "合成来源", url: "", sourceId: "p" }] : response,
              )
            );
          },
          break() {
            disconnect();
          },
          deliver(value) {
            const bytes = encode(value);
            send({ type: "begin", total: 1, size: bytes.length });
            send({ type: "chunk", seq: 0, data: base64(bytes) });
            send({ type: "end" });
          },
        };
        ports.push(port);
        return port;
      },
    },
  };
  try {
    const ctx = {
      ...ui,
      ...ui.createFrame({ id: "table.compare", titleKey: "table" }),
      ...createLifecycle("09", life.signal, () => true),
      params: new URLSearchParams({ source }),
      signal: life.signal,
      isCurrent: () => !life.signal.aborted,
      setDirty() {},
      guard: () => false,
      download(...args) {
        downloads.push(args);
        return true;
      },
      copy(v) {
        copies.push(v);
        return Promise.resolve(true);
      },
      t: (key, args) => key.slice(8) + (args?.n ?? ""),
    };
    document.body.append(ctx.root);
    const view = mount(ctx);
    const q = (s) => document.querySelector(s),
      el = (id) => q("#s09-" + id),
      click = (id) => {
        assert.ok(el(id), id + " " + q("#tool-status").textContent + " " + errors.join(","));
        el(id).click();
      };
    const set = (id, v) => {
      const e = el(id);
      e.value = v;
      e.dispatchEvent(new w.Event(e.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    };
    const pull = async () => {
      el("pull").focus();
      click("pull");
      await until(() => q("body > dialog button"));
      q("body > dialog button").click();
      await until(() => el("cancel"));
      assert.equal(document.activeElement, el("cancel"));
      q('#s09-target [data-value="B"]').click();
      click("continue");
    };
    const map = async () => {
      click("map");
      await tick();
      set("type-1", "key");
      click("add");
      set("type-2", "money");
      click("add");
      click("apply");
      await tick();
    };
    if (source === "page" && response !== "wait") {
      await until(() => !!el("preview") || q("#tool-status").dataset.state === "error");
    }
    await tick();
    await fn({ ctx, w, view, el, q, click, set, pull, map, ports, messages, downloads, copies });
    view.dispose();
    view.dispose();
    await tick();
    assert.deepEqual(errors, []);
  } finally {
    life.abort();
    w.close();
    [globalThis.document, globalThis.BrowserToolboxI18n, globalThis.chrome] = old;
  }
}
Deno.test("09a 混合筛选、单列与双列差异、候选、分类复制与两份实际 CSV", () =>
  exercise(async ({ el, q, click, set, map, downloads, copies }) => {
    set("A", A + "\nS01,6000,1,ONE");
    set("B", B + "\nS01,1042,120,PAID\nS02,6001,1,TWO");
    await map();
    const rows = () => [...document.querySelectorAll(".s09-grid tr[data-kind]")];
    assert.equal(rows().length, 4);
    assert.match(q(".s09-grid").textContent, /Candidate/);
    assert.match(q(".s09-grid").textContent, /Duplicate/);
    assert.match(q(".s09-grid").textContent, /Missing/);
    assert.match(q(".s09-linked").textContent, /PENDING \/ PAID/);
    for (
      const [filter, size, count] of [
        ["All", 8, 3],
        ["Review", 4, 4],
        ["Changed", 1, 1],
        ["Diff", 3, 3],
        ["OnlyA", 1, 1],
        ["OnlyB", 1, 1],
        ["Review", 4, 4],
        ["All", 8, 3],
      ]
    ) {
      if (filter === "Changed") click("card-Changed");
      else q('[data-value="' + filter + '"]').click();
      assert.equal(q(".s09-head [aria-pressed=true]").dataset.value, filter);
      assert.equal(rows().length, size, filter);
      assert.equal(el("copy").textContent, (filter === "Review" ? "CopyReview" : "Copy") + count);
      click("copy");
      await tick();
      const copied = parseTable(copies.at(-1)).rows;
      assert.equal(copied.length, count);
      assert.equal(copied.some((row) => row[0] === "Review"), filter === "Review");
      click(filter === "Review" ? "review" : "diff");
      assert.equal(downloads.at(-1)[0], copies.at(-1));
    }
    q(".s09-grid tr[data-kind=Review] td:nth-child(2)").click();
    click("copy");
    assert.equal(parseTable(copies.at(-1)).rows.length, 1);
    click("card-Changed");
    click("row-0");
    assert.match(q(".s09-detail").textContent, /\+10.00/);
    click("cancel");
    set("tolerance-2", "-1");
    assert.equal(el("diff").disabled, true);
    click("run");
    await tick();
    assert.equal(q("#tool-status").textContent, "BadTolerance");
  }));
Deno.test("09a 主动领取，先下载、取消、仅替换 B、撤销重做保留原行与三条异常", () =>
  exercise(async ({ q, el, click, set, pull, map, downloads, messages }) => {
    set("A", A);
    set("B", "旧表\n旧值");
    await pull();
    assert.match(el("preview").textContent, /订单对账表/);
    click("before");
    assert.equal(downloads[0][0], "旧表\n旧值");
    assert.ok(el("confirm"));
    click("cancel");
    assert.equal(document.activeElement, el("pull"));
    assert.equal(el("B").value, "旧表\n旧值");
    await pull();
    click("confirm");
    assert.equal(el("A").value, A);
    assert.equal(el("B").value, B);
    click("undo");
    assert.equal(el("B").value, "旧表\n旧值");
    click("redo");
    assert.equal(el("B").value, B);
    click("save-B");
    assert.deepEqual(JSON.parse(downloads.at(-1)[0]), page);
    await map();
    click("review");
    assert.deepEqual(parseTable(downloads.at(-1)[0]).rows.map((r) => r[2] || r[3]), [
      "2",
      "4",
      "5",
    ]);
    click("diff");
    assert.equal(parseTable(downloads.at(-1)[0]).rows.length, 1);
    assert.deepEqual(messages, ["list", "pull", "list", "pull"]);
    assert.match(q(".s09-grid").textContent, /AbsentValue/);
  }));
Deno.test("09 页面领取只预览，默认 A，原始空格与缺失信息可恢复", () =>
  exercise(({ click, el, messages }) => {
    assert.deepEqual(messages, ["receive"]);
    assert.equal(el("A").value, "");
    click("continue");
    assert.equal(el("A").value, B);
    assert.equal(el("B").value, "");
    click("undo");
    assert.equal(el("A").value, "");
  }, "page"));
Deno.test("09 无领取拒绝，不出现成功或空预览", () =>
  exercise(
    ({ q, el }) => {
      assert.equal(q("#tool-status").textContent, "Expired");
      assert.equal(el("preview"), null);
      assert.equal(el("A").value, "");
    },
    "page",
    null,
  ));
Deno.test("09 端口断线、取消、旧回执、迟到文件和焦点", () =>
  exercise(
    async ({ q, el, click, ports, set, ctx, w }) => {
      ports[0].break();
      await tick();
      assert.equal(q("#tool-status").dataset.state, "error");
      click("pull");
      click("stop");
      ports.at(-1).deliver(page);
      await tick();
      assert.equal(el("preview"), null);
      click("pull");
      el("A").focus();
      set("A", "新稿");
      const status = q("#tool-status").textContent;
      ports.at(-1).deliver(page);
      await tick();
      assert.equal(document.activeElement, el("A"));
      assert.equal(q("#tool-status").textContent, status);
      const promise = Promise.withResolvers();
      ctx.readText = () => promise.promise;
      const file = el("file-B");
      Object.defineProperty(file, "files", { value: [{ name: "a.csv" }] });
      file.dispatchEvent(new w.Event("change"));
      el("B").focus();
      set("B", "保留");
      promise.resolve({ text: "旧结果", eol: "\n" });
      await tick();
      assert.equal(el("B").value, "保留");
      assert.equal(document.activeElement, el("B"));
      assert.equal(q("#tool-status").textContent, status);
    },
    "page",
    "wait",
  ));
Deno.test("09 已确认替换复验版本、选区、来源、传输号、重复投递与键盘撤销", () =>
  exercise(({ view, w, el, set, ctx }) => {
    set("A", "原稿");
    const slice = { kind: "text", sourceTool: "selection", slot: "A", text: "新表" };
    const opts = {
      mode: "replace",
      slot: "A",
      targetRevision: 1,
      selectionRevision: 0,
      transferId: "id",
      signal: ctx.signal,
    };
    assert.equal(view.acceptInput({ ...slice, sourceTool: "code.format" }, opts), false);
    assert.equal(view.acceptInput(slice, { ...opts, targetRevision: 2 }).code, "TARGET_CHANGED");
    assert.equal(view.acceptInput(slice, { ...opts, selectionRevision: 1 }).code, "TARGET_CHANGED");
    assert.equal(
      view.acceptInput(slice, { ...opts, signal: AbortSignal.abort() }).code,
      "CANCELLED",
    );
    assert.equal(view.acceptInput(slice, opts), true);
    assert.equal(view.acceptInput(slice, { ...opts, targetRevision: 2 }).code, "TARGET_CHANGED");
    el("A").dispatchEvent(
      new w.KeyboardEvent("keydown", { ctrlKey: true, key: "z", bubbles: true }),
    );
    assert.equal(el("A").value, "原稿");
  }));
Deno.test("09 表格越限保留两侧和焦点，下载保护取消，迟到确认不覆盖当前筛选", () =>
  exercise(async ({ el, set, q, click, ctx, downloads }) => {
    set("A", "id,amount\n1,1");
    set("B", "id,amount\n1,2");
    el("B").focus();
    set("B", "x".repeat(10485760));
    assert.equal(el("B").value, "id,amount\n1,2");
    assert.equal(q("#tool-status").textContent, "Limit");
    assert.equal(document.activeElement, el("B"));
    click("run");
    await tick();
    set("format", "raw");
    click("diff");
    await tick();
    assert.equal(downloads.length, 0);
    const pending = Promise.withResolvers();
    ctx.guard = () => pending.promise;
    click("diff");
    el("card-Changed").focus();
    click("card-Changed");
    pending.resolve(true);
    await tick();
    assert.equal(downloads.length, 0);
    assert.equal(document.activeElement, el("card-Changed"));
  }));
Deno.test("09 DOM 临界导出列数超限有明确提示，缩小后可导出，主键卡和分段一致", () =>
  exercise(async ({ set, click, el, q, downloads, copies }) => {
    const head = Array.from({ length: 5000 }, (_, i) => String(i)).join(",");
    set("A", head);
    set("B", "id\n" + Array.from({ length: 99 }, (_, i) => i).join("\n"));
    click("run");
    await tick();
    assert.equal(el("diff").disabled, false);
    click("diff");
    assert.equal(q("#tool-status").textContent, "Limit");
    assert.equal(downloads.length, 0);
    click("copy");
    assert.equal(q("#tool-status").textContent, "Limit");
    assert.equal(copies.length, 0);
    set("B", "id\n" + Array.from({ length: 98 }, (_, i) => i).join("\n"));
    click("run");
    await tick();
    click("diff");
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0][0].split("\r\n").length, 99);
  }));
Deno.test("09 DOM 真实计算线程可停止、重算，异步回执不得改变新稿及其焦点", () =>
  exercise(async ({ q, set, click, el }) => {
    const text = "id,value\n" + Array.from({ length: 4000 }, (_, i) => i + ",sample").join("\n");
    set("A", text);
    set("B", text);
    click("run");
    assert.equal(el("stop").hidden, false);
    click("stop");
    assert.equal(q("#tool-status").textContent, "Cancelled");
    click("run");
    el("B").focus();
    set("B", "id,value\n2,new");
    await tick();
    assert.equal(q("#tool-status").textContent, "Pending");
    assert.equal(document.activeElement, el("B"));
    click("run");
    await until(() => el("stop").hidden);
    assert.equal(el("card-Changed").querySelector("strong").textContent, "1");
    assert.equal(el("card-OnlyA").querySelector("strong").textContent, (3999).toLocaleString());
    assert.ok(document.querySelectorAll(".s09-table tbody tr").length < 40);
  }));
Deno.test("09 错误文件不替换已有输入，下载失败不允许直接继续，取消不泄漏旧提交", () =>
  exercise(async ({ ctx, w, el, set, click, pull, q }) => {
    set("B", "原值");
    ctx.readText = () => Promise.resolve({ text: 'id,n\n"unclosed', eol: "\n" });
    let guarded = false;
    ctx.guard = () => {
      guarded = true;
      return true;
    };
    const file = el("file-B");
    Object.defineProperty(file, "files", { value: [{ name: "bad.csv" }] });
    file.dispatchEvent(new w.Event("change"));
    await tick();
    assert.equal(el("B").value, "原值");
    assert.equal(guarded, false);
    assert.equal(q("#tool-status").textContent, "BadCsv");
    await pull();
    ctx.download = () => false;
    click("before");
    const stale = el("confirm");
    assert.equal(stale.disabled, true);
    click("cancel");
    el("B").focus();
    set("B", "手改后");
    stale.click();
    assert.equal(document.activeElement, el("B"));
    assert.equal(el("B").value, "手改后");
    assert.equal(q("#tool-status").textContent, "Pending");
  }));
Deno.test("09 混合换行 TSV 原稿、表头与原值不丢，清空有保护，验证前不写入", () =>
  exercise(async ({ ctx, w, el, set, click, downloads, q }) => {
    const { readText } = await import("../../../pages/tools/studio/shared/files.js");
    ctx.readText = readText;
    const raw = '\uFEFFid\tname\r\n1\t"ab\ncd"\r2\t=3';
    const file = el("file-A");
    const blob = new Blob([raw]);
    Object.defineProperty(blob, "name", { value: "sheet.tsv" });
    Object.defineProperty(file, "files", { value: [blob] });
    file.dispatchEvent(new w.Event("change"));
    await until(() => el("A").value.length > 0);
    click("save-A");
    assert.equal(downloads[0][0], raw);
    assert.equal(el("delimiter-A").value, "\t");
    click("clear-A");
    await tick();
    assert.ok(el("A").value);
    set("B", "id,name\n1,ab\n2,xy");
    click("run");
    await tick();
    assert.equal(el("card-Changed").querySelector("strong").textContent, "2");
    click("diff");
    assert.match(downloads.at(-1)[0], /'=3/);
    assert.equal(q(".s09-risk").textContent, "Protected1");
  }));
Deno.test("09 旧复制失败和旧替换回执都不能抢回焦点或覆盖新状态", () =>
  exercise(async ({ ctx, el, set, click, pull, q }) => {
    set("A", "id,amount\n1,1");
    set("B", "id,amount\n1,2");
    click("run");
    await tick();
    const late = Promise.withResolvers();
    ctx.copy = () => late.promise;
    click("copy");
    click("edit-B");
    set("B", "当前稿");
    late.resolve(false);
    await tick();
    assert.equal(q(".s09-manual"), null);
    assert.equal(document.activeElement, el("B"));
    assert.equal(q("#tool-status").textContent, "Pending");
    await pull();
    const stale = el("confirm");
    click("cancel");
    el("B").focus();
    set("B", "新输入");
    stale.click();
    assert.equal(document.activeElement, el("B"));
    assert.equal(el("B").value, "新输入");
    assert.equal(q("#tool-status").textContent, "Pending");
  }));
