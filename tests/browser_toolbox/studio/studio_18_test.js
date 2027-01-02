// SPDX-License-Identifier: GPL-3.0-or-later
import { deepStrictEqual as eq, ok, throws } from "node:assert/strict";
import { JSDOM } from "jsdom";
import { crc32, deflateSync } from "node:zlib";
import {
  blank,
  change,
  checkPart,
  outputOptions,
  transition,
  visibleMasks,
} from "../../../pages/tools/studio/page_capture/editor.js";
import { mount } from "../../../pages/tools/studio/page_capture/index.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { createFrame, t } from "../../../pages/tools/studio/shared/ui.js";
import { imagePoint, pixelBudget } from "../../../pages/tools/studio/shared/image/index.js";
import { writeMasks } from "../../../pages/tools/studio/shared/image/masks.js";

const order = { width: 1120, height: 680 };
const rect = { x: 596, y: 406, width: 469, height: 45 };
Deno.test("18 原图坐标、边缘外扩、裁剪后只统计仍可见的不透明遮盖", () => {
  for (const ratio of [1, 1.25, 2]) {
    const display = { left: 10, top: 12, width: 1120 / ratio, height: 680 / ratio };
    const { x, y } = imagePoint(order, display, 10 + 596.2 / ratio, 12 + 406.3 / ratio);
    const one = change(blank(order), "mask", { x, y, width: 468.1, height: 44.1 });
    eq(visibleMasks(one), [rect]);
    const two = change(one, "mask", { x: 742, y: 486, width: 323, height: 45 });
    const cropped = change(two, "crop", { x: 740, y: 482, width: 340, height: 60 });
    eq(visibleMasks(cropped).length, 1);
    const marked = change(cropped, "mask", { x: 1, y: 2, width: 30, height: 20 });
    eq(visibleMasks(marked)[1], { x: 741, y: 484, width: 30, height: 20 });
    for (const kind of ["blur", "box", "arrow", "text"]) {
      eq(
        visibleMasks(change(marked, kind, { x: 0, y: 0, width: 22, height: 21 }, "文字")).length,
        2,
      );
    }
    eq(visibleMasks(two).length, 2);
  }
});
Deno.test("18 两处覆盖的实际逐像素写入与未选中对照（ImageData 容器替身）", () => {
  const before = globalThis.ImageData;
  globalThis.ImageData = class {
    constructor(w, h) {
      this.data = new Uint8ClampedArray(w * h * 4);
      this.width = w;
    }
  };
  try {
    const a = change(blank(order), "mask", rect);
    const b = change(a, "mask", { x: 742, y: 486, width: 323, height: 45 });
    const { masks, crop } = outputOptions(b);
    const pixels = new Uint32Array(order.width * order.height).fill(123);
    writeMasks(masks, crop, order.width, order.height, (block, x, y, n) => {
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < block.width; i++) {
          const k = (block.width * j + i) * 4;
          pixels[(y + j) * 1120 + x + i] = block.data[k] + block.data[k + 1] + block.data[k + 2] +
            block.data[k + 3] * 256;
        }
      }
    });
    for (let y = 0; y < 680; y++) {
      for (let x = 0; x < 1120; x++) {
        const mask = x < 1065 &&
          ((x >= 596 && y >= 406 && y < 451) || (x >= 742 && y >= 486 && y < 531));
        if (pixels[y * 1120 + x] !== (mask ? 65280 : 123)) throw new Error("像素不符");
      }
    }
    eq(pixelBudget.used, 0);
  } finally {
    globalThis.ImageData = before;
  }
});
Deno.test("18 只续接相同来源相同宽高且没有缺口或重复的下一段", () => {
  const first = checkPart({
    sourceId: "a",
    startRow: 1,
    endRow: 8000,
    totalRows: 14200,
    remaining: 6200,
    width: 1120,
    height: 8000,
    resumeId: "next",
    complete: false,
    code: "LIMIT_EXCEEDED",
  });
  const last = {
    sourceId: "a",
    startRow: 8001,
    endRow: 14200,
    totalRows: 14200,
    remaining: 0,
    width: 1120,
    height: 6200,
    complete: true,
  };
  eq(checkPart(last, first).remaining, 0);
  for (
    const diff of [
      { sourceId: "b" },
      { startRow: 8000, height: 6201 },
      { startRow: 8002, height: 6199 },
      { totalRows: 14201, remaining: 1, complete: false },
      { width: 1119 },
      { resumeId: "again" },
      { height: 1 },
    ]
  ) throws(() => checkPart({ ...last, ...diff }, first), { code: "SOURCE_CHANGED" });
});
Deno.test("18 单步撤销重做及分支、无效操作不修改原稿", () => {
  const base = { past: [], present: blank(order), future: [] };
  const first = transition(base, "apply", change(base.present, "mask", rect));
  const back = transition(first, "undo");
  eq(back.present, base.present);
  eq(transition(back, "redo"), first);
  const branch = transition(back, "apply", change(back.present, "arrow", rect, "", { left: true }));
  eq(branch.future.length, 0);
  eq(branch.present.ops[0].left, true);
  throws(() => change(first.present, "text", rect, "  "));
  throws(() => change(first.present, "mask", { ...rect, width: 0 }));
  eq(first.present.ops.length, 1);
});
// 以下只替换宿主提供的锁、像素解码和画布，真实调用视图、共享文件检查、缓存与工作台生命周期。
function tiny(width = 8, height = 8) {
  const word = (n) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
  const chunk = (id, bytes) => {
    const body = new Uint8Array([...new TextEncoder().encode(id), ...bytes]);
    return new Blob([word(bytes.length), body, word(crc32(body))]);
  };
  return new Blob([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", [...word(width), ...word(height), 8, 6, 0, 0, 0]),
    chunk("IDAT", deflateSync(new Uint8Array(height * (width * 4 + 1)))),
    chunk("IEND", []),
  ], { type: "image/png" });
}
Deno.test("18 DOM 受控平台夹具，键盘编辑、未激活拦截、复核取消、三路同版、重截保护和异常回收", async () => {
  const dom = new JSDOM("<html lang=zh-CN><body></body></html>");
  const win = dom.window, reset = [];
  function replace(obj, key, value) {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    Object.defineProperty(obj, key, { value, configurable: true });
    reset.push(() => d ? Object.defineProperty(obj, key, d) : delete obj[key]);
  }
  let held = false, encoded = 0, active = false, guarded = 0, allow = false, stall;
  const sent = [], downloads = [], names = [], errors = [];
  const press = (target, key, shiftKey = false) =>
    target.dispatchEvent(
      new win.KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
    );
  win.addEventListener("unhandledrejection", (e) => errors.push(e.reason));
  win.addEventListener("error", (e) => errors.push(e.message));
  const life = new win.AbortController();
  try {
    replace(globalThis, "document", win.document);
    replace(globalThis, "AbortController", win.AbortController);
    replace(globalThis, "BrowserToolboxI18n", { message: (key) => key });
    replace(
      globalThis,
      "ImageData",
      class {
        constructor(w, h) {
          this.data = new Uint8ClampedArray(w * h * 4);
        }
      },
    );
    replace(globalThis, "createImageBitmap", async (blob) => {
      ok(held);
      if (stall) await stall;
      const header = new DataView(await blob.arrayBuffer());
      return { width: header.getUint32(16), height: header.getUint32(20), close() {} };
    });
    replace(navigator, "locks", {
      async request(_key, _options, work) {
        ok(!held);
        held = true;
        try {
          return await work();
        } finally {
          held = false;
        }
      },
    });
    const proto = win.HTMLCanvasElement.prototype;
    proto.getContext = () => ({
      save() {},
      restore() {},
      setTransform() {},
      resetTransform() {},
      drawImage() {},
      putImageData() {},
      scale() {},
      translate() {},
    });
    proto.toBlob = function (cb) {
      encoded++;
      cb(tiny(this.width, this.height));
    };
    win.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    win.HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    let foreground = true;
    const ctx = {
      ...createFrame({ id: "page.capture", titleKey: "capture" }),
      t,
      signal: life.signal,
      ...createLifecycle("instance", life.signal, () => true),
      isCurrent: () => foreground,
      setDirty() {},
      canHandoff: (id) => active === true || (active === "dual" && id !== "color.pick"),
      guard: () => {
        guarded++;
        return allow;
      },
      download: (b, name) => {
        names.push(name);
        downloads.push(b);
        return true;
      },
      handoff: (id, slice) => {
        ok(!held);
        sent.push([id, slice]);
        view.suspend();
        foreground = false;
        ctx.root.remove();
        return { ok: true };
      },
    };
    document.body.append(ctx.root);
    const view = mount(ctx);
    const get = (id) => document.querySelector('[data-s18="' + id + '"]');
    const wait = async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    };
    const click = async (id) => {
      ok(!get(id).disabled, id);
      get(id).click();
      await wait();
    };
    const load = async (blob) => {
      replace(get("file"), "files", [blob]);
      get("file").dispatchEvent(new win.Event("change"));
      await wait();
    };
    const partial = document.querySelector(".s18-partial");
    const notice = document.querySelector(".s18-notice");
    const empty = document.querySelector(".s18-empty");
    const uniqueImport = () => eq(document.querySelectorAll('[data-s18="import"]').length, 1);
    ok(get("save").disabled && partial.hidden && !empty.hidden && notice.hidden);
    uniqueImport();
    replace(globalThis, "chrome", {
      runtime: {
        connect: () => {
          let receive;
          return {
            onMessage: {
              addListener(fn) {
                receive = fn;
              },
            },
            onDisconnect: { addListener() {} },
            disconnect() {},
            postMessage() {
              receive({ type: "error", code: "RESTRICTED_PAGE" });
            },
          };
        },
      },
    });
    get("capture").focus();
    await click("capture");
    uniqueImport();
    ok(!notice.hidden && partial.hidden && empty.hidden);
    ok(notice.contains(get("import")));
    eq(get("back").textContent, "studio18Return");
    eq(document.activeElement === get("import"), true);
    press(get("import"), "Escape");
    ok(notice.hidden && !empty.hidden && empty.contains(get("import")));
    eq(document.activeElement === get("capture"), true);
    await load(tiny());
    ok(empty.hidden && partial.hidden && notice.hidden);
    eq(get("capture").textContent, "studio18Recapture");
    ok(ctx.toolbar.contains(get("select")) && ctx.toolbar.contains(get("review")));
    uniqueImport();
    eq(view.revision, 1);
    ok(view.dirty);
    ok(get("more").hidden);
    const picture = document.querySelector(".s18-picture");
    const key = (key) =>
      picture.dispatchEvent(
        new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    key("Enter");
    ok(get("save").disabled);
    key("Escape");
    ok(!get("save").disabled);
    key("Enter");
    key("Enter");
    await wait();
    const count = () => document.querySelector(".s18-stage").dataset.masks;
    eq(count(), "1");
    await click("undo");
    eq(count(), "0");
    await click("redo");
    eq(count(), "1");
    active = "dual";
    view.resume();
    await click("more");
    ok(!get("color") && get("ocr") && get("compress"));
    press(get("ocr"), "ArrowDown");
    ok(document.activeElement === get("compress"));
    press(get("compress"), "Escape");
    ok(document.activeElement === get("more"));
    await click("more");
    await click("ocr");
    ok(!get("send-color") && get("send-compress") && get("send-ocr"));
    eq(document.querySelector(".s18-badge").textContent, "studio18Count");
    ok(document.querySelector(".s18-heading").textContent.includes("studio18Local"));
    press(get("back"), "Tab", true);
    ok(document.activeElement === get("send-ocr"));
    press(get("send-ocr"), "Tab");
    ok(document.activeElement === get("back"));
    document.querySelector(".s18-review").dispatchEvent(
      new win.Event("cancel", { cancelable: true }),
    );
    ok(document.activeElement === get("more") && !sent.length);
    await click("review");
    await click("back");
    ok(document.activeElement === get("review"));
    active = true;
    view.resume();
    await click("save");
    ok(!view.dirty);
    await click("more");
    await click("ocr");
    await click("back");
    eq(sent.length, 0);
    for (const key of ["ocr", "compress", "color"]) {
      await click("more");
      eq([...document.querySelectorAll(".s18-menu button")].map((b) => b.dataset.s18), [
        "ocr",
        "compress",
        "color",
      ]);
      ok(document.activeElement === get("ocr"));
      for (
        const [action, expected] of [
          ["ArrowDown", "compress"],
          ["ArrowDown", "color"],
          ["ArrowDown", "ocr"],
          ["ArrowUp", "color"],
          ["Home", "ocr"],
          ["End", "color"],
        ]
      ) {
        press(document.activeElement, action);
        ok(document.activeElement === get(expected));
      }
      await click(key);
      eq(
        [...document.querySelectorAll('.s18-review [data-s18^="send-"]')].map((b) => b.dataset.s18),
        ["send-color", "send-compress", "send-ocr"],
      );
      ok(document.activeElement === get("back"));
      press(get("back"), "Tab", true);
      ok(document.activeElement === get("send-ocr"));
      press(get("send-ocr"), "Tab");
      ok(document.activeElement === get("back"));
      await click("send-" + key);
      ok(!foreground);
      document.body.append(ctx.root);
      foreground = true;
      view.resume();
      ok(document.activeElement === get("more"));
    }
    eq(sent.map(([id]) => id), ["image.ocr", "image.compress", "color.pick"]);
    for (const [, slice] of sent) {
      eq(Object.keys(slice).sort(), [
        "data",
        "height",
        "kind",
        "merged",
        "originLabel",
        "version",
        "width",
      ]);
      ok(slice.data === downloads[0]);
      eq(slice.version, view.revision);
    }
    eq(encoded, 1);
    await click("capture");
    eq(guarded, 1);
    eq(count(), "1");
    allow = true;
    await load(new Blob(["broken"]));
    eq(count(), "1");
    ok(!document.querySelector(".s18-notice").hidden);
    await click("undo");
    await click("save");
    eq(encoded, 2);
    ok(downloads[1] !== downloads[0]);
    const v = view.revision;
    let resume;
    stall = new Promise((r) => resume = r);
    await load(tiny());
    await click("stop");
    resume();
    await wait();
    eq(view.revision, v);
    // 真实页面客户端与分块解析，端口应答是可控夹具，不在这里调用浏览器。
    const bytes = new Uint8Array(await tiny().arrayBuffer());
    const requests = [];
    let denied = false, failure, liveProgress, pending = false;
    replace(globalThis, "chrome", {
      runtime: {
        connect() {
          let message;
          return {
            onMessage: {
              addListener(fn) {
                message = fn;
              },
            },
            onDisconnect: { addListener() {} },
            disconnect() {},
            postMessage(m) {
              if (m.type === "ack") return;
              requests.push({ ...m, held });
              if (pending && m.op === "request") return;
              if (denied) {
                message({ type: "error", code: "RESTRICTED_PAGE" });
                return;
              }
              const png = m.op === "request", last = !!m.resumeId;
              const data = png ? bytes : new TextEncoder().encode(
                JSON.stringify([{
                  title: "合成页",
                  sourceId: "opaque",
                  url: "https://example.test",
                }]),
              );
              const meta = {
                sourceId: "opaque",
                startRow: last ? 9 : 1,
                endRow: last ? 16 : 8,
                totalRows: 16,
                remaining: last ? 0 : 8,
                complete: last,
                resumeId: last ? undefined : "ticket",
                code: last ? undefined : "LIMIT_EXCEEDED",
              };
              if (png) {
                if (failure) {
                  meta.code = failure;
                  meta.resumeId = undefined;
                }
                message({
                  type: "progress",
                  value: { endRow: meta.endRow, totalRows: meta.totalRows },
                });
                const bar = document.querySelector(".s18-live");
                liveProgress = [bar.hidden, bar.value, bar.max];
              }
              message({ type: "begin", png, size: data.length, total: 1, meta });
              message({ type: "chunk", seq: 0, data: btoa(String.fromCharCode(...data)) });
              message({ type: "end" });
            },
          };
        },
      },
    });
    await click("full");
    await click("capture");
    document.querySelector("body > dialog button").click();
    await wait();
    eq(view.revision, v + 1);
    ok(get("resume"));
    eq(liveProgress, [false, 8, 16]);
    ok(document.querySelector(".s18-live").hidden);
    eq(partial.dataset.state, "partial");
    eq(partial.querySelector("progress").position, 0.5);
    ok(partial.textContent.includes("studio18PartLimit"));
    await click("savePart");
    eq(names.at(-1), "screenshot-1-8.png");
    ok(partial.textContent.includes("studio18SegmentLimit"));
    ok(!partial.textContent.includes("studio18PartLimit"));
    eq(requests[1].scope, "full");
    await click("resume");
    eq(view.revision, v + 2);
    eq(get("resume"), null);
    eq(partial.dataset.state, "complete");
    eq(partial.querySelector("progress").position, 1);
    ok(!get("switch") && partial.textContent.includes("studio18Finished"));
    await click("savePart");
    eq(names.at(-1), "screenshot-9-16.png");
    await click("crop");
    await click("select");
    const coords = document.querySelectorAll(".s18-coordinates input");
    [0, 2, 8, 4].forEach((n, i) => coords[i].value = String(n));
    coords[3].dispatchEvent(new win.Event("input"));
    eq(document.querySelector(".s18-marker").style.top, "25%");
    await click("apply");
    eq([document.querySelector(".s18-stage").dataset.height, notice.textContent, errors], [
      "4",
      "",
      [],
    ]);
    await click("savePart");
    eq(names.at(-1), "screenshot-11-14.png");
    await click("undo");
    await click("savePart");
    eq(names.at(-1), "screenshot-9-16.png");
    eq(requests.map((m) => [m.op, m.held]), [["list", false], ["request", false], [
      "request",
      false,
    ]]);
    eq([requests[2].sourceId, requests[2].resumeId, requests[2].scope], [
      "opaque",
      "ticket",
      "full",
    ]);
    for (
      const [code, key] of [["RESTRICTED_PAGE", "Limited"], ["SOURCE_CHANGED", "Changed"], [
        "UNKNOWN",
        "Interrupted",
      ]]
    ) {
      failure = code;
      await click("capture");
      document.querySelector("body > dialog button").click();
      await wait();
      eq(partial.dataset.reason, code);
      ok(partial.textContent.includes("studio18" + key));
      ok(!get("resume") && get("switch"));
      eq(partial.dataset.state, "partial");
    }
    const beforeDenied = view.revision;
    pending = true;
    await click("capture");
    document.querySelector("dialog button").click();
    await wait();
    eq(requests.at(-1).op, "request");
    eq(held, false);
    await click("stop");
    eq(view.revision, beforeDenied);
    ok(!partial.hidden);
    pending = false;
    denied = true;
    await click("capture");
    ok(!document.querySelector(".s18-notice").hidden);
    eq(view.revision, beforeDenied);
    uniqueImport();
    eq(get("back").textContent, "studio18Back");
    await click("back");
    ok(notice.hidden && !partial.hidden);
    await click("zoom");
    eq(get("zoom").getAttribute("aria-pressed"), "true");
    await click("zoom");
    eq(get("zoom").getAttribute("aria-pressed"), "false");
    eq(errors, []);
    ctx.clearToast();
    view.dispose();
    eq(pixelBudget.used, 0);
  } finally {
    life.abort();
    for (const fn of reset.reverse()) fn();
    win.close();
  }
});

Deno.test("18 暗色映射静态契约，提示、进度、徽标与阴影使用工作台语义色和外容器", async () => {
  const css = await Deno.readTextFile(
    new URL("../../../pages/tools/studio/page_capture/style.css", import.meta.url),
  );
  for (
    const token of [
      "--warn-bg",
      "--warn-text",
      "--danger-bg",
      "--danger",
      "--accent-strong",
      "--accent-soft",
      "--line-soft",
    ]
  ) {
    ok(css.includes("var(" + token + ")"));
  }
  // 用项目实际暗色令牌核对默认主题的文字对比度。浏览器层叠和显示另测。
  const theme = await Deno.readTextFile(new URL("../../../pages/theme_tokens.css", import.meta.url));
  const dark = theme.split("@media (prefers-color-scheme: dark) {")[1].split("}")[0];
  const channels = Object.fromEntries([...dark.matchAll(/--bt-([a-z-]+): #([0-9a-f]{6});/gi)].map(
    ([, name, hex]) => [name, hex.match(/../g).map((pair) => Number.parseInt(pair, 16) / 255)],
  ));
  function luminance(name) {
    const [r, g, b] = channels[name].map((c) =>
      c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4
    );
    return .2126 * r + .7152 * g + .0722 * b;
  }
  for (
    const [fg, bg] of [["warning-text", "warning-bg"], ["danger", "danger-soft"], [
      "accent-strong",
      "accent-soft",
    ]]
  ) {
    ok((luminance(fg) + .05) / (luminance(bg) + .05) >= 4.5, fg);
  }
  ok(/\.s18-workspace\s*\{[^}]*box-shadow:/.test(css));
  ok(!/\.s18-picture\s*\{[^}]*box-shadow:/.test(css));
  ok(!/(?:background|color):\s*#(?:fff|000)\b/i.test(css));
});
