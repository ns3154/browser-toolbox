// SPDX-License-Identifier: GPL-3.0-or-later
import { deepStrictEqual as eq, ok, rejects } from "node:assert/strict";
import { JSDOM } from "jsdom";
import { crc32, deflateSync } from "node:zlib";
import { mount } from "../../../pages/tools/studio/color_pick/index.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { pixelBudget } from "../../../pages/tools/studio/shared/image/index.js";

function png(w, h) {
  const word = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  function chunk(name, bytes) {
    const data = new Uint8Array([...new TextEncoder().encode(name), ...bytes]);
    return new Uint8Array([...word(bytes.length), ...data, ...word(crc32(data))]);
  }
  return new Blob([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", [...word(w), ...word(h), 8, 6, 0, 0, 0]),
    chunk("IDAT", deflateSync(new Uint8Array((4 * w + 1) * h))),
    chunk("IEND", []),
  ], { type: "image/png" });
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
Deno.test("19 DOM 平台桩：反复取消、缺失焦点、同色重选、边缘、选图与交接竞态、撤销和清理", async () => {
  const dom = new JSDOM("<body></body>"),
    w = dom.window,
    undo = [],
    errors = [],
    copies = [],
    downloads = [],
    draws = [];
  function replace(obj, key, value) {
    const old = Object.getOwnPropertyDescriptor(obj, key);
    Object.defineProperty(obj, key, { value, configurable: true });
    undo.push(() => old ? Object.defineProperty(obj, key, old) : delete obj[key]);
  }
  w.addEventListener("error", (e) => errors.push(e.message));
  w.addEventListener("unhandledrejection", (e) => errors.push(e.reason));
  const before = pixelBudget.used;
  const owner = new AbortController();
  let held = false, allow = false, guarded = 0, locks = 0;
  try {
    replace(globalThis, "document", w.document);
    replace(globalThis, "BrowserToolboxI18n", { message: (key) => key });
    replace(navigator, "locks", {
      async request(_name, _opts, run) {
        ok(!held);
        held = true;
        locks++;
        try {
          return await run();
        } finally {
          held = false;
        }
      },
    });
    replace(globalThis, "createImageBitmap", async (blob) => {
      ok(held);
      const data = new DataView(await blob.arrayBuffer());
      return { width: data.getUint32(16), height: data.getUint32(20), close() {} };
    });
    w.HTMLCanvasElement.prototype.getContext = () => ({
      setTransform() {},
      resetTransform() {},
      clearRect() {},
      drawImage(_c, x, y) {
        draws.push([x, y]);
      },
      getImageData(x, y) {
        return { data: x === 0 && y === 0 ? [0, 0, 0, 128] : [51, 102, 153, 255] };
      },
    });
    w.HTMLCanvasElement.prototype.toBlob = function (cb) {
      ok(held);
      cb(png(this.width, this.height));
    };
    w.HTMLCanvasElement.prototype.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 640,
      height: 400,
    });
    const ctx = {
      ...ui,
      ...ui.createFrame({ id: "color.pick", titleKey: "title" }),
      ...createLifecycle("19", owner.signal, () => true),
      signal: owner.signal,
      isCurrent: () => !owner.signal.aborted,
      canHandoff: () => true,
      setDirty() {},
      copy: (v) => {
        copies.push(v);
        return true;
      },
      download: (v) => {
        downloads.push(v);
        return true;
      },
      guard: () => {
        guarded++;
        return allow;
      },
    };
    document.body.append(ctx.root);
    const view = mount(ctx);
    const find = (s) => document.querySelector(".s19-" + s);
    const click = (s) => find(s).click();
    const press = (key) =>
      document.activeElement.dispatchEvent(
        new w.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    const rows = () => Array.from(document.querySelectorAll(".s19-row code"), (e) => e.textContent);
    let seq = 0;
    const incoming = (width = 4, height = 3) => {
      const v = view.inspectInput(), life = new AbortController();
      const s = {
        kind: "image",
        slot: "input",
        merged: true,
        version: 8,
        sourceTool: "page.capture",
        sourceRevision: 2,
        selectionRevision: 0,
        width,
        height,
        data: png(width, height),
      };
      const o = {
        slot: "input",
        mode: "replace",
        signal: life.signal,
        transferId: String(++seq),
        targetRevision: v.revision,
        selectionRevision: v.selectionRevision,
      };
      return {
        life,
        prepare: async () => o.prepared = await view.prepareInput(structuredClone(s), o),
        commit: () => view.acceptInput(s, o),
      };
    };
    const get = async (size) => {
      const a = incoming(size);
      await a.prepare();
      eq(a.commit(), true);
      a.life.abort();
    };
    let eye = () => Promise.resolve({ sRGBHex: "#336699" });
    replace(
      globalThis,
      "EyeDropper",
      class {
        open(opts) {
          return eye(opts);
        }
      },
    );
    for (const hex of ["#336699", "#15803D", "#BE123C"]) {
      eye = () => Promise.resolve({ sRGBHex: hex });
      click("system");
      await tick();
    }
    const three = ["#336699", "#15803D", "#BE123C"];
    eq(rows(), three);
    click("row button");
    click("row button");
    click("row .s19-copy");
    await tick();
    eq(copies, ["#336699"]);
    eq(rows(), three);
    eq(find("hero strong").textContent, "#336699");
    eye = () => Promise.reject(new DOMException("取消", "AbortError"));
    for (let i = 0; i < 12; i++) {
      click("system");
      await tick();
      eq(document.activeElement, find("system"));
      eq(rows(), three);
    }
    const later = Promise.withResolvers();
    eye = () => later.promise;
    click("system");
    await rejects(incoming().prepare());
    click("stop");
    await get(4);
    later.resolve({ sRGBHex: "#abcdef" });
    await tick();
    eq(rows(), three);
    replace(globalThis, "EyeDropper", undefined);
    for (let i = 0; i < 5; i++) {
      click("system");
      await tick();
      eq(document.activeElement, find("system"));
      eq(rows(), three);
      eq(find("fallback").hidden, false);
    }
    click("next");
    for (const k of ["ArrowLeft", "ArrowLeft", "ArrowLeft", "ArrowUp", "ArrowUp"]) press(k);
    eq(draws.at(-1), [4, 4]);
    eq(find("coord").textContent, "(0, 0) · #00000080");
    press("Enter");
    eq(find("alpha").hidden, false);
    const bg = find("alpha input");
    bg.value = "#000000";
    bg.dispatchEvent(new w.Event("input"));
    ok(find("alpha").textContent.includes("#000000 → #000000"));
    find("image").dispatchEvent(
      new w.MouseEvent("click", { bubbles: true, clientX: 639, clientY: 399 }),
    );
    eq(draws.at(-1), [1, 2]);
    eq(find("coord").textContent, "(3, 2) · #336699");
    click("next");
    press("Escape");
    eq(rows().length, 5);
    const staged = incoming(7);
    await staged.prepare();
    click("sources .s19-local");
    eq(staged.commit(), false);
    await rejects(incoming().prepare());
    const input = find("file");
    input.dispatchEvent(new w.Event("cancel"));
    await get(6);
    eq(find("image").width, 6);
    replace(input, "files", [png(8, 3)]);
    input.dispatchEvent(new w.Event("change"));
    await tick();
    eq(find("image").width, 6);
    click("undo");
    eq(find("image").width, 4);
    eq(rows().length, 5);
    const drift = incoming(9);
    await drift.prepare();
    find("image").focus();
    press("ArrowLeft");
    eq(drift.commit(), false);
    eq(await view.download(), true);
    eq(downloads.length, 1);
    eq(downloads[0].type, "image/png");
    click("sources .s19-local");
    input.dispatchEvent(new w.Event("change"));
    await tick();
    eq(guarded, 1);
    eq(find("image").width, 4);
    allow = true;
    click("sources .s19-local");
    input.dispatchEvent(new w.Event("change"));
    await tick();
    eq(find("image").width, 8);
    click("clear");
    await tick();
    eq(rows(), []);
    click("restore");
    eq(rows().length, 5);
    const n = locks;
    // 真实 P 选择器及消息分片，端口夹具延迟回复。未经确认的请求不能触发解码。
    w.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    w.HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    let reply, disconnected = 0;
    const requests = [];
    const payload = (fn, bytes, meta) => {
      fn({ type: "begin", size: bytes.length, total: 1, png: !!meta, meta });
      fn({ type: "chunk", seq: 0, data: btoa(String.fromCharCode(...bytes)) });
      fn({ type: "end" });
    };
    replace(globalThis, "chrome", {
      runtime: {
        connect: () => {
          let read;
          return {
            onMessage: {
              addListener(fn) {
                read = fn;
              },
            },
            onDisconnect: { addListener() {} },
            disconnect() {
              disconnected++;
            },
            postMessage(m) {
              if (m.op === "list") {
                payload(
                  read,
                  new TextEncoder().encode(
                    JSON.stringify([{
                      title: "颜色",
                      url: "https://example.test/",
                      sourceId: "source",
                    }]),
                  ),
                );
              }
              if (m.op === "request") {
                requests.push([m.toolId, m.sourceId, m.scope]);
                reply = read;
              }
            },
          };
        },
      },
    });
    const request = async () => {
      click("page");
      await tick();
      document.querySelector("dialog button").click();
      await tick();
      eq(requests.at(-1), ["color.pick", "source", "visible"]);
      ok(view.busy);
      ok(!held);
    };
    const bytes = new Uint8Array(await png(5, 3).arrayBuffer());
    const meta = { startRow: 1, endRow: 3, totalRows: 3, remaining: 0, complete: true };
    click("page");
    await tick();
    document.querySelector("dialog button:last-child").click();
    await tick();
    eq(requests, []);
    eq(view.busy, false);
    eq(locks, n);
    await request();
    eq(locks, n);
    click("stop");
    await tick();
    eq(locks, n);
    eq(rows().length, 5);
    ok(disconnected >= 3);
    payload(reply, bytes, meta);
    await tick();
    eq(find("image").width, 8);
    eq(locks, n);
    await request();
    reply({ type: "error", code: "RESTRICTED_PAGE" });
    await tick();
    eq(document.querySelector("#tool-status").textContent, "studioPageSourceDenied");
    eq(find("fallback").hidden, false);
    eq(find("image").width, 8);
    eq(rows().length, 5);
    eq(locks, n);
    await request();
    payload(reply, bytes, { ...meta, endRow: 2 });
    await tick();
    eq(locks, n);
    eq(find("image").width, 8);
    await request();
    payload(reply, bytes, meta);
    await tick();
    eq(locks, n + 1);
    eq(find("image").width, 5);
    eq(rows().length, 5);
    // 真实外壳在捕获阶段收起底部提示，居中的图片随即下移 16 像素。
    const merged = incoming(650, 440);
    await merged.prepare();
    eq(merged.commit(), true);
    merged.life.abort();
    ctx.toast("已交接");
    const image = find("image");
    image.getBoundingClientRect = () => ({
      left: 107,
      top: ctx.root.querySelector(".studio-toast").textContent ? 239 : 255,
      width: 650,
      height: 440,
    });
    image.dispatchEvent(new w.MouseEvent("click", { bubbles: true, clientX: 377, clientY: 469 }));
    eq(image.getBoundingClientRect().top, 255);
    eq(find("coord").textContent, "(270, 230) · #336699");
    const pending = incoming(9);
    await pending.prepare();
    owner.abort();
    view.dispose();
    eq(pending.commit(), false);
    eq(pixelBudget.used, before);
    eq(rows(), []);
    eq(view.dirty, false);
    eq(view.inspectInput().occupied, false);
    await tick();
    eq(errors, []);
  } finally {
    owner.abort();
    for (const restore of undo.reverse()) restore();
    w.close();
  }
});
