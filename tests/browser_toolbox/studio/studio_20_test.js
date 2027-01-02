// SPDX-License-Identifier: GPL-3.0-or-later
import { deepStrictEqual as eq, ok, rejects, throws } from "node:assert/strict";
import { base64, encode } from "../../../pages/tools/studio/shared/page/wire.js";
import { JSDOM } from "jsdom";
import {
  archive,
  batchOptions,
  bytes,
  defaults,
  delta,
  files,
  resize,
} from "../../../pages/tools/studio/image_compress/model.js";
import { receiver } from "../../../pages/tools/studio/image_compress/receive.js";
import { mount } from "../../../pages/tools/studio/image_compress/index.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { checkBatch, pixelBudget } from "../../../pages/tools/studio/shared/image/index.js";
Deno.test("20 真实比例、大小、独立参数与容量边界", () => {
  eq(delta(120, 48), "−60%");
  eq(delta(100, 114), "+14%");
  eq(bytes(114 * 1024), "114 KB");
  throws(() => delta(0, 1));
  throws(() => delta(1, 0));
  const a = {
    width: 1120,
    height: 680,
    options: { ...defaults(), confirmed: true, width: 560, height: 340 },
  };
  eq(resize(a, "height", 680).width, 1120);
  throws(() => resize(a, "width", 9000));
  throws(() => resize(a, "width", 0));
  const b = batchOptions(a, { width: 512, height: 512 });
  eq([b.width, b.height, b.confirmed], [256, 256, false]);
  eq(a.options.confirmed, true);
  const blob = new Blob(["a"]);
  eq(checkBatch(Array(30).fill(blob)), 30);
  throws(() => checkBatch(Array(31).fill(blob)));
});
Deno.test("20 真实 ZIP 解包、同名和大小写冲突、脏参数、取消及版本漂移", async () => {
  const r = {
    name: "Test.png",
    options: defaults(),
    version: 2,
    encoded: 2,
    result: new Blob(["a"]),
    state: "ready",
    checked: true,
  };
  const list = files([
    r,
    { ...r, name: "test.jpg" },
    { ...r, name: "Test (2).webp" },
    { ...r, draft: {} },
    { ...r, version: 3 },
    { ...r, state: "Alpha" },
    { ...r, checked: false },
    { ...r, name: "../../x.png" },
  ]);
  eq(list.map((x) => x.path), ["Test.webp", "test (2).webp", "Test (2) (2).webp", "_.._x.webp"]);
  let i = 0;
  eq(await archive(list, () => ++i < 2), null);
  const zip = await archive(list, () => true);
  const data = new DataView(await zip.arrayBuffer());
  let off = 0;
  for (const item of list) {
    eq(data.getUint32(off, true), 0x04034b50);
    const length = data.getUint16(off + 26, true);
    eq(new TextDecoder().decode(new Uint8Array(data.buffer, off + 30, length)), item.path);
    off += 30 + length;
    eq(data.getUint8(off++), 97);
  }
  eq(data.getUint32(off, true), 0x02014b50);
});
Deno.test("20 交接解码桩，取消、迟到、错误、撤权、提交、替换与重复拒绝", async () => {
  const life = new AbortController(), state = { revision: 2, selectionRevision: 4, blobs: [] };
  let closed = 0, committed = 0, decode, allowed = true;
  const ctx = { signal: life.signal, isCurrent: () => true, canHandoff: () => allowed };
  const port = receiver(
    ctx,
    () => state,
    () => {
      committed++;
      return true;
    },
    () => decode(),
    (fn, o) => fn(o.signal),
  );
  const s = {
    kind: "image",
    merged: true,
    slot: "input",
    sourceTool: "page.capture",
    data: new Blob(["x"], { type: "image/png" }),
    sourceRevision: 1,
    selectionRevision: 0,
    width: 4,
    height: 5,
    version: 3,
  };
  const options = (transferId) => ({
    transferId,
    mode: "replace",
    slot: "input",
    targetRevision: 2,
    selectionRevision: 4,
    signal: new AbortController().signal,
  });
  const image = () => ({
    close() {
      closed++;
    },
  });
  const a = new AbortController(), o = { ...options("a"), signal: a.signal };
  decode = image;
  o.prepared = await port.prepareInput(s, o);
  a.abort();
  eq(closed, 1);
  eq(port.acceptInput(s, o), false);
  const b = new AbortController(), late = { ...options("b"), signal: b.signal };
  let resolve;
  decode = () => new Promise((r) => resolve = r);
  const waiting = port.prepareInput(s, late);
  b.abort();
  resolve(image());
  eq(await waiting, false);
  eq(closed, 2);
  decode = () => {
    throw new Error("解码错误");
  };
  await rejects(port.prepareInput(s, options("e")), /解码错误/);
  decode = image;
  for (const field of ["version", "selection", "access", "success"]) {
    const o = options(field);
    o.prepared = await port.prepareInput(s, o);
    if (field === "selection") state.selectionRevision++;
    if (field === "access") allowed = false;
    eq(port.acceptInput({ ...s, version: field === "version" ? 4 : 3 }, o), field === "success");
    state.selectionRevision = 4;
    allowed = true;
  }
  eq(committed, 1);
  eq(closed, 6);
  eq(await port.prepareInput(s, options("success")), false);
  await port.prepareInput(s, options("disposed"));
  life.abort();
  eq(closed, 7);
});
// 以下位图、Web Locks 与编码器均为桩。仅验证 DOM、异步门禁和真实模型，不作为编码或视觉证据。
function webp() {
  return new Blob([
    "RIFF",
    new Uint8Array([18, 0, 0, 0]),
    "WEBPVP8L",
    new Uint8Array([5, 0, 0, 0, 47, 7, 192, 1, 0, 0]),
  ], { type: "image/webp" });
}
function jpeg() {
  return new Blob([
    new Uint8Array([255, 216, 255, 192, 0, 8, 8, 0, 8, 0, 8, 0, 255, 218, 0, 2, 1, 255, 217]),
  ], { type: "image/jpeg" });
}
Deno.test("20 jsdom 真实视图与编解码桩，预览、输入、独立失败、确认事务及异步异常", async () => {
  const dom = new JSDOM("<body></body>"), w = dom.window, reset = [], errors = [];
  const replace = (obj, k, v) => {
    const old = Object.getOwnPropertyDescriptor(obj, k);
    Object.defineProperty(obj, k, { value: v, configurable: true });
    reset.push(() => old ? Object.defineProperty(obj, k, old) : delete obj[k]);
  };
  w.addEventListener("error", (e) => errors.push(e.message));
  try {
    replace(globalThis, "document", w.document);
    replace(globalThis, "BrowserToolboxI18n", { message: (k) => k });
    replace(globalThis, "AbortController", w.AbortController);
    replace(globalThis, "AbortSignal", w.AbortSignal);
    replace(globalThis, "requestAnimationFrame", (fn) => queueMicrotask(fn));
    let jpegCalls = 0, fail = false;
    let release;
    const stall = new Promise((r) => release = r);
    replace(globalThis, "createImageBitmap", async (b) => {
      if (b.type === "image/jpeg" && ++jpegCalls % 2 === 0) {
        if (fail) throw new Error("预览失败");
        if (stall) await stall;
      }
      return { width: 8, height: 8, close() {} };
    });
    let tail = Promise.resolve();
    replace(navigator, "locks", {
      request(_k, _o, fn) {
        const job = tail.then(fn);
        tail = job.catch(() => {});
        return job;
      },
    });
    const proto = w.HTMLCanvasElement.prototype;
    proto.getClientRects = () => [{}];
    proto.getContext = function () {
      let alpha = 0;
      return this.context ??= {
        drawImage() {},
        setTransform() {},
        resetTransform() {},
        fillRect() {
          alpha = 255;
        },
        getImageData() {
          return { data: [0, 0, 0, alpha] };
        },
      };
    };
    proto.toBlob = (cb, mime) => cb(mime === "image/jpeg" ? jpeg() : webp());
    const life = new AbortController(), signal = life.signal;
    reset.push(() => life.abort());
    const descriptor = { id: "image.compress", titleKey: "image" };
    const downloads = [];
    let guard = () => true;
    const ctx = {
      ...ui,
      ...ui.createFrame(descriptor),
      ...createLifecycle("20", signal, () => true),
      descriptor,
      signal,
      params: new URLSearchParams(),
      isCurrent: () => true,
      canHandoff: () => true,
      setDirty() {},
      guard: (v) => guard(v),
      download(b) {
        downloads.push(b);
        return true;
      },
    };
    document.body.append(ctx.root);
    const view = mount(ctx);
    const get = (id) => document.querySelector('[data-s20="' + id + '"]');
    const event = (id, type) => get(id).dispatchEvent(new w.Event(type, { bubbles: true }));
    const click = (id) => {
      ok(get(id) && !get(id).disabled, id);
      get(id).click();
    };
    const settle = async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
    };
    const add = async (blobs) => {
      Object.defineProperty(get("files"), "files", { configurable: true, value: blobs });
      event("files", "change");
      await settle();
    };
    await add([webp(), webp(), new Blob(["bad"])]);
    eq([...document.querySelectorAll(".s20-row")].map((x) => x.dataset.state), [
      "ready",
      "ready",
      "Failed",
    ]);
    click("item3");
    click("retry");
    await settle();
    ok(get("retry"));
    click("item1");
    await settle();
    click("jpeg");
    await settle();
    ok(get("confirm").disabled);
    release();
    await settle();
    ok(!get("confirm").disabled);
    click("cancel");
    await settle();
    eq(get("webp").getAttribute("aria-pressed"), "true");
    fail = true;
    click("jpeg");
    await settle();
    ok(get("confirm").disabled);
    fail = false;
    click("cancel");
    await settle();
    click("jpeg");
    await settle();
    click("confirm");
    await settle();
    click("download");
    eq(downloads[0].type, "image/jpeg");
    click("item2");
    await settle();
    eq(get("webp").getAttribute("aria-pressed"), "true");
    const input = get("width");
    input.focus();
    input.value = "9000";
    event("width", "input");
    ok(get("download").disabled);
    eq(view.download(), false);
    event("width", "change");
    eq(get("width"), input);
    eq(document.activeElement, input);
    eq(input.value, "9000");
    ok(get("download").disabled);
    click("item1");
    await settle();
    click("item2");
    await settle();
    eq(get("width").value, "9000");
    click("resetDraft");
    get("quality").value = "75";
    event("quality", "input");
    ok(get("download").disabled);
    click("resetDraft");
    let finish;
    guard = () => new Promise((r) => finish = r);
    click("zip");
    click("item1");
    finish(true);
    await settle();
    eq(downloads.length, 1);
    guard = () => false;
    click("clear");
    await settle();
    eq(document.querySelectorAll(".s20-row").length, 3);
    guard = () => true;
    click("clear");
    await settle();
    eq(document.querySelectorAll(".s20-row").length, 0);
    click("undo");
    await settle();
    eq(document.querySelectorAll(".s20-row").length, 3);
    click("redo");
    await settle();
    eq(document.querySelectorAll(".s20-row").length, 0);
    // 使用真实 P 收发解析器。端口仅供应分块、空领取和断线，实际浏览器授权由 Q 执行。
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAADUlEQVR42mNgGAUgAAABCAABX5imLQAAAABJRU5ErkJggg==",
      ),
      (c) => c.charCodeAt(0),
    );
    let mode = "ok";
    replace(globalThis, "chrome", {
      runtime: {
        connect() {
          let push, disconnect;
          return {
            onMessage: {
              addListener(fn) {
                push = fn;
              },
            },
            onDisconnect: {
              addListener(fn) {
                disconnect = fn;
              },
            },
            disconnect() {},
            postMessage({ op }) {
              if (!op) return;
              if (mode === "hold" && op !== "list") return;
              if (mode === "closed" && op !== "list") {
                disconnect();
                return;
              }
              const bytes = op === "list"
                ? encode([{ sourceId: "x", title: "测试图", url: "about:blank" }])
                : mode === "empty"
                ? encode(null)
                : png;
              push({ type: "begin", size: bytes.length, total: 1, png: bytes === png });
              push({ type: "chunk", seq: 0, data: base64(bytes) });
              push({ type: "end" });
            },
          };
        },
      },
    });
    w.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    w.HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    const pull = async () => {
      click("page");
      await settle();
      document.querySelector("dialog button").click();
      await settle();
    };
    const count = () => document.querySelectorAll(".s20-row").length;
    const noCard = () => {
      eq(document.querySelector(".s20-incoming"), null, "未收到授权图片不能挂载收图卡");
      eq(get("reject"), null);
      eq(get("accept"), null);
    };
    const released = (canvas) => {
      noCard();
      eq(canvas.isConnected, false);
      eq([canvas.width, canvas.height], [0, 0]);
    };
    noCard();
    mode = "hold";
    get("page").focus();
    click("page");
    await settle();
    noCard();
    const stop = get("stopPage");
    ok(stop);
    document.querySelector("dialog button").click();
    await settle();
    noCard();
    eq(get("stopPage"), stop);
    eq(document.activeElement, stop);
    stop.click();
    await settle();
    noCard();
    eq(get("stopPage"), null);
    eq(document.activeElement, get("page"));
    eq(pixelBudget.used, 0);
    mode = "ok";
    click("page");
    await settle();
    document.querySelector("dialog button:last-child").click();
    await settle();
    noCard();
    eq(get("stopPage"), null);
    eq(count(), 0);
    await pull();
    eq(ctx.board.dataset.empty, "true");
    eq(ctx.board.dataset.incoming, "true");
    eq(document.activeElement, get("reject"));
    ok(document.querySelector(".s20-incoming").textContent.includes("8 × 8 px"));
    const refused = document.querySelector(".s20-incoming canvas");
    ok(refused);
    document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    eq(count(), 0);
    eq(ctx.board.dataset.incoming, "false");
    released(refused);
    eq(pixelBudget.used, 0);
    eq(document.activeElement, get("choose"));
    await add([webp(), webp()]);
    await pull();
    eq(count(), 2);
    const rejected = document.querySelector(".s20-incoming canvas");
    click("reject");
    released(rejected);
    eq(count(), 2);
    eq(get("accept"), null);
    await pull();
    const invalidated = document.querySelector(".s20-incoming canvas");
    document.querySelectorAll(".s20-row button")[1].click();
    released(invalidated);
    eq(get("accept"), null);
    eq(count(), 2);
    mode = "closed";
    await pull();
    ok(document.querySelector(".s20-error"));
    eq(count(), 2);
    mode = "ok";
    await pull();
    const accepted = document.querySelector(".s20-incoming canvas");
    click("accept");
    released(accepted);
    await settle();
    eq(count(), 3);
    eq(document.querySelectorAll(".s20-row")[2].dataset.source, "page.images");
    // 与真实网页追加后立即撤销相同。jsdom 不合成原生点击，单独验证按压两端及焦点。
    const press = (target, key, props = {}) =>
      target.dispatchEvent(
        new w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...props }),
      );
    get("undo").focus();
    eq(press(get("undo"), "Enter", { repeat: true }), false, "长按不能重复触发事务");
    eq(count(), 3);
    eq(press(get("undo"), "z", { ctrlKey: true }), false);
    eq(count(), 2);
    eq(press(get("undo"), "z", { ctrlKey: true, repeat: true }), false);
    eq(count(), 2, "长按撤销不得吃掉下一步历史");
    eq(press(get("undo"), "Z", { metaKey: true, shiftKey: true }), false);
    eq(count(), 3);
    await settle();
    eq(press(get("compare"), "ArrowLeft", { repeat: true }), true, "保留原生连续调整");
    const beforeUndo = get("redo");
    click("undo");
    eq(count(), 2);
    const redo = get("redo");
    ok(!redo.disabled);
    const controls = ["switch", "narrowRedo", "width", "quality", "download", "undo"].map(get);
    const row = document.querySelector(".s20-row button");
    redo.focus();
    const selected = document.createRange();
    selected.selectNodeContents(row.querySelector("b").firstChild);
    w.getSelection().removeAllRanges();
    w.getSelection().addRange(selected);
    const text = w.getSelection().toString();
    ok(text);
    event("redo", "pointerdown");
    eq(document.querySelector(".s20-after canvas"), null);
    await settle();
    ok(document.querySelector(".s20-after canvas"));
    eq(get("redo") === redo, true, "预览到达不能打断按压");
    eq(beforeUndo === redo, true, "撤销不应替换重做按钮");
    eq(document.activeElement, redo);
    eq(w.getSelection().toString(), text);
    for (const el of controls) eq(get(el.dataset.s20) === el, true);
    event("redo", "pointerup");
    redo.click();
    await settle();
    eq(count(), 3);
    click("undo");
    const narrow = get("narrowRedo");
    narrow.closest("details").open = true;
    narrow.focus();
    const key = (type) =>
      narrow.dispatchEvent(new w.KeyboardEvent(type, { key: " ", bubbles: true }));
    key("keydown");
    await settle();
    ok(document.querySelector(".s20-after canvas"));
    eq(get("narrowRedo") === narrow, true);
    eq(document.activeElement, narrow);
    key("keyup");
    narrow.click();
    narrow.closest("details").open = false;
    await settle();
    eq(count(), 3);
    // 让另一张图在输入过程中真正完成重算，视图不得重建输入节点或改变光标。
    const choose = (i) => document.querySelectorAll(".s20-row button")[i].click();
    choose(0);
    await settle();
    click("jpeg");
    choose(1);
    const liveInput = get("height");
    liveInput.focus();
    liveInput.value = "7";
    event("height", "input");
    await settle();
    eq(document.querySelector(".s20-row").dataset.state, "Alpha");
    eq(get("height"), liveInput);
    eq(document.activeElement, liveInput);
    eq(liveInput.value, "7");
    eq(view.download(), false);
    click("resetDraft");
    choose(0);
    await settle();
    click("cancel");
    await settle();
    click("jpeg");
    click("stop");
    await settle();
    eq(document.querySelector(".s20-row").dataset.state, "Stopped");
    eq(document.querySelectorAll('.s20-row[data-state="ready"]').length, 2);
    click("retry");
    await settle();
    eq(document.querySelector(".s20-row").dataset.state, "Alpha");
    // 真归档与真清单。位图字节由上面的编码桩供应，下载由收集器截获。
    const dump = async (expected, allow = true) => {
      let paths;
      guard = ({ preview }) => {
        paths = preview.split("\n");
        return allow;
      };
      const prior = downloads.length;
      click("zip");
      await settle();
      eq(paths.length, expected);
      eq(downloads.length, prior + Number(allow));
      if (!allow) return;
      const blob = downloads.at(-1);
      eq(blob.type, "application/zip");
      const dv = new DataView(await blob.arrayBuffer());
      let pos = 0;
      for (const path of paths) {
        eq(dv.getUint32(pos, true), 0x04034b50);
        const size = dv.getUint32(pos + 18, true), len = dv.getUint16(pos + 26, true);
        eq(new TextDecoder().decode(new Uint8Array(dv.buffer, pos + 30, len)), path);
        pos += 30 + len + dv.getUint16(pos + 28, true);
        const source = path.endsWith(".jpg") ? jpeg() : webp();
        eq(new Uint8Array(dv.buffer, pos, size), new Uint8Array(await source.arrayBuffer()));
        pos += size;
      }
      eq(dv.getUint32(pos, true), 0x02014b50);
    };
    const pair = document.querySelector(".s20-pair");
    const confirm = get("confirm");
    const before = pair.querySelector(".s20-before canvas"),
      after = pair.querySelector(".s20-after canvas");
    ok(before !== after);
    eq(pair.querySelector(".s20-after").style.backgroundColor, "rgb(255, 255, 255)");
    eq(press(confirm, "Escape", { repeat: true }), false);
    eq(document.querySelector(".s20-row").dataset.state, "Alpha");
    await dump(2, false);
    eq(get("confirm") === confirm, true);
    eq(confirm.disabled, false);
    eq(document.querySelector(".s20-pair") === pair, true);
    await dump(2);
    const secondCheck = document.querySelectorAll(".s20-row input")[1];
    secondCheck.focus();
    secondCheck.click();
    eq(document.activeElement, secondCheck);
    eq(get("confirm") === confirm, true);
    eq(confirm.disabled, false);
    eq(document.querySelector(".s20-pair") === pair, true);
    await dump(1);
    secondCheck.click();
    await dump(2);
    eq(document.querySelector(".s20-row").dataset.state, "Alpha");
    click("cancel");
    await settle();
    eq(document.querySelector(".s20-row").dataset.state, "ready");
    await dump(3);
    click("jpeg");
    await settle();
    click("confirm");
    await settle();
    await dump(3);
    click("batch");
    await settle();
    eq([...document.querySelectorAll(".s20-row")].map((r) => r.dataset.state), [
      "ready",
      "Alpha",
      "Alpha",
    ]);
    click("undo");
    await settle();
    eq(document.querySelectorAll('.s20-row[data-state="ready"]').length, 3);
    await dump(3);
    // 窄窗用同一个选择器切到第二张。键盘更改格式后恢复同一控制项，其他项的字节与参数不变。
    const select = get("switch");
    select.focus();
    select.value = "1";
    event("switch", "change");
    await settle();
    eq(document.activeElement, select);
    eq(select.selectedIndex, 1);
    const others = () => [0, 2].map((i) => document.querySelectorAll(".s20-row")[i].textContent);
    const originalOthers = others();
    get("jpeg").focus();
    click("jpeg");
    await settle();
    eq(document.activeElement, get("jpeg"));
    eq(ctx.board.dataset.alpha, "true");
    eq(document.querySelectorAll(".s20-row")[1].dataset.state, "Alpha");
    eq(others(), originalOthers);
    await dump(2, false);
    get("black").focus();
    click("black");
    await settle();
    eq(document.activeElement, get("black"));
    eq(document.querySelector(".s20-pair .s20-after").style.backgroundColor, "rgb(0, 0, 0)");
    eq(others(), originalOthers);
    get("cancel").focus();
    eq(press(get("cancel"), "Escape"), false);
    await settle();
    eq(get("webp").getAttribute("aria-pressed"), "true");
    eq(document.activeElement, get("webp"));
    eq(ctx.board.dataset.alpha, "false");
    eq(others(), originalOthers);
    await dump(3);
    life.abort();
    await settle();
    eq(pixelBudget.used, 0);
    for (const incoming of ["empty", "closed", "suspend", "dispose", "ok"]) {
      mode = incoming;
      const controller = new AbortController();
      const fresh = {
        ...ctx,
        ...ui.createFrame(descriptor),
        ...createLifecycle("20b", controller.signal, () => true),
        signal: controller.signal,
        params: new URLSearchParams("source=page"),
      };
      document.body.replaceChildren(fresh.root);
      const mounted = mount(fresh);
      await settle();
      eq(count(), 0);
      if (mode === "suspend" || mode === "dispose") {
        const old = document.querySelector(".s20-incoming canvas");
        ok(old);
        if (mode === "dispose") mounted.dispose();
        else mounted.suspend();
        released(old);
        eq(pixelBudget.used, 0);
        if (mode === "suspend") {
          mounted.resume();
          await settle();
          noCard();
          eq(count(), 0);
        }
      } else if (mode === "ok") {
        eq(document.activeElement, get("reject"));
        click("accept");
        await settle();
        eq(document.activeElement, document.querySelector(".s20-row button"));
        eq(count(), 1);
      } else {
        noCard();
        ok(document.querySelector(".s20-error"));
      }
      controller.abort();
      await settle();
      eq(pixelBudget.used, 0);
    }
    eq(errors, []);
  } finally {
    for (const fn of reset.reverse()) fn();
    w.close();
  }
});
