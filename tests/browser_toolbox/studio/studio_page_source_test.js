// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../background_scripts/browser_toolbox/commands/document_authority.js";
import { JSDOM } from "jsdom";
import { runInContext } from "node:vm";
import { strict as assert } from "node:assert";
import { ToolPageSource } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source.js";
import { remember } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source_authority.js";
import {
  captureScreen,
  compare,
  placement,
  rowBudget,
} from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source_capture.js";
import {
  base64,
  CHUNK,
  encode,
  Parts,
  snapshotDigest,
  table,
} from "../../../pages/tools/studio/shared/page/wire.js";
const sample = {
  title: "订单",
  values: [["姓名", "金额"], ["", ""]],
  headers: 1,
  rowNumbers: [1, 4],
  columnNumbers: [2, 3],
  missing: [[false, false], [true, false]],
};

Deno.test("六字段表格不能缺失、补齐或夹带额外来源", () => {
  assert.equal(table(sample), sample);
  for (const key of Object.keys(sample)) {
    const altered = structuredClone(sample);
    delete altered[key];
    assert.throws(() => table(altered));
  }
  for (
    const patch of [
      { url: "x" },
      { rowNumbers: [2, 2] },
      { missing: [[true, false], [true, false]] },
      { headers: -1 },
      { columnNumbers: [1] },
    ]
  ) {
    assert.throws(() => table({ ...sample, ...patch }));
  }
});
Deno.test("分片校验乱序、越界、截断、重复消费", () => {
  const p = new Parts(CHUNK + 1, 2, CHUNK + 1), last = { seq: 1, data: "AQ==" };
  assert.throws(() => p.add(last));
  assert.throws(() => p.add({ seq: 0, data: "AQ==" }));
  p.add({ seq: 0, data: base64(new Uint8Array(CHUNK)) });
  assert.throws(() => p.finish());
  p.add(last);
  assert.equal(p.finish()[CHUNK], 1);
  assert.throws(() => p.finish());
  assert.throws(() => new Parts(1, 2, 2));
  assert.throws(() => new Parts(2, 1, 1));
});

function documentCase(html, url = "https://docs.example.test/api/orders") {
  const dom = new JSDOM("<!doctype html><title>订单接口接入指南</title><body>" + html, {
    url,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  Object.assign(w, { TextEncoder, TextDecoder });
  for (
    const file of [
      "lib/browser_toolbox/tools/markdown_contract",
      "content_scripts/browser_toolbox/markdown/markdown_reader",
      "content_scripts/browser_toolbox/page_actions/tool_page_source_read",
      "content_scripts/browser_toolbox/page_actions/tool_page_source_session",
      "content_scripts/browser_toolbox/page_actions/tool_page_source_screen",
    ]
  ) {
    runInContext(
      Deno.readTextFileSync(new URL("../../../" + file + ".js", import.meta.url)),
      dom.getInternalVMContext(),
    );
  }
  return w;
}
const article =
  '<h2 id="pagination">分页查询</h2><p>正文<img src="/cursor.png" alt="游标"></p><blockquote>引用</blockquote><table><tr><th>参数</th><td>值</td></tr></table><pre>GET</pre><h3>下级</h3><h2>错误码</h2><img src="/other.png">';
Deno.test("章节保持局部范围，公开元数据与只读图片、原页块均在授权快照之外", () => {
  const w = documentCase(article);
  try {
    const positions = new Map(), images = new Map();
    const chapter = w.BrowserToolboxPageSourceRead.chapter(
      w.document.querySelector("h2"),
      positions,
      images,
    );
    const { snapshot } = chapter;
    const report = w.BrowserToolboxMarkdownContract.validateSnapshot(snapshot);
    assert.ok(report.ok, JSON.stringify(report));
    assert.equal(chapter.chapterTitle, "订单接口接入指南");
    assert.equal(chapter.chapterUrl, "https://docs.example.test/api/orders#pagination");
    assert.equal(snapshot.scope, "selection");
    assert.equal(chapter.fullPage, false);
    assert.equal(snapshot.assets.length, 1);
    assert.equal(snapshot.assets[0].access, "blocked");
    assert.equal(images.get(1), w.document.querySelector("img"));
    assert.equal(positions.get(chapter.blockId).deref(), w.document.querySelector("h2"));
    assert.doesNotMatch(
      JSON.stringify(snapshot),
      /错误码|other.png|pagination|captureId|订单接口接入指南/,
    );
    assert.match(JSON.stringify(snapshot), /下级/);
  } finally {
    w.close();
  }
});
Deno.test("章节拒绝敏感来源、重复锚点及标题回显", () => {
  for (
    const [url, duplicate] of [["https://example.test/?token=private", false], [
      "https://example.test/",
      true,
    ], ["https://example.test/", false]]
  ) {
    const w = documentCase(article + (duplicate ? '<div id="pagination"></div>' : ""), url);
    try {
      w.document.title = "token=private";
      const result = w.BrowserToolboxPageSourceRead.chapter(
        w.document.querySelector("h2"),
        new Map(),
      );
      assert.doesNotMatch(JSON.stringify(result), /private/);
      if (duplicate || url.includes("?")) assert.equal(result.chapterUrl, undefined);
    } finally {
      w.close();
    }
  }
});
Deno.test("真实 Range 裁切、失去选区时不扩展、相对地址解析", async () => {
  const w = documentCase(
    '<a href="./changelog#v2">记录</a><a href="/guides/auth">授权</a><a hidden href="/no">隐藏</a>',
  );
  try {
    const r = w.document.createRange(), a = w.document.querySelectorAll("a");
    r.setStart(a[0].firstChild, 1);
    r.setEnd(a[1].firstChild, 1);
    w.getSelection().addRange(r);
    const reader = w.BrowserToolboxPageSourceRead, saved = reader.selection();
    const data = reader.links(saved);
    assert.equal(data.links[0].text, "录");
    assert.equal(data.links[1].text, "授");
    assert.equal(data.links[0].url, "https://docs.example.test/api/changelog#v2");
    assert.equal(data.links[1].url, "https://docs.example.test/guides/auth");
    const value = await reader.read("selection", saved, new Map(), new Map(), () => {});
    assert.equal(value.fullPage, false);
    assert.equal(value.snapshot.title, undefined);
    assert.equal(value.snapshot.source, undefined);
    w.getSelection().removeAllRanges();
    assert.throws(() => reader.links(saved), { code: "SELECTION_LOST" });
  } finally {
    w.close();
  }
});
Deno.test("本地已加载图片重绘后复验，拒绝污染、换源及超额像素", async () => {
  const w = documentCase(article);
  try {
    const el = w.document.querySelector("img");
    let width = 10;
    Object.defineProperties(el, {
      complete: { value: true },
      naturalWidth: { get: () => width },
      naturalHeight: { value: 100 },
    });
    const proto = w.HTMLCanvasElement.prototype;
    let mode = "ok", draws = 0;
    proto.getContext = () => ({
      drawImage() {
        draws++;
        if (mode === "taint") throw new Error();
      },
    });
    proto.toBlob = (cb) => {
      if (mode === "swap") el.src = "/changed";
      cb(new Blob(["copy"]));
    };
    const images = new Map([[1, el]]);
    for (mode of ["ok", "taint", "swap", "oversize"]) {
      if (mode === "oversize") width = 50000;
      const output = new Map();
      await w.BrowserToolboxPageSourceRead.copies(images, output, () => {});
      assert.equal(output.size, Number(mode === "ok"));
    }
    assert.equal(draws, 3);
  } finally {
    w.close();
  }
});

function authority() {
  const listeners = {};
  const tab = { id: 2, windowId: 3, active: true, url: "https://example.test/", incognito: false };
  const owner = { ...tab, id: 1, url: "chrome-extension://id/pages/tools/index.html" };
  let enabled = true;
  const api = {
    storage: {},
    tabs: {
      onUpdated: eventSet(),
      onDetached: eventSet(),
      onRemoved: eventSet(),
      onActivated: eventSet(),
      onZoomChange: eventSet(),
      get: () => owner,
      query: () => [owner],
    },
    windows: { get: () => ({ id: 3, type: "normal", incognito: false, focused: true }) },
    permissions: { onRemoved: eventSet() },
    webNavigation: {
      onBeforeNavigate: eventSet(),
      onCommitted: eventSet(),
      onHistoryStateUpdated: eventSet(),
      getFrame: () => ({ url: owner.url, documentId: "doc" }),
    },
    runtime: { id: "id", getURL: (path) => "chrome-extension://id/" + path },
  };
  const repository = {
    ensureLoaded() {},
    getEffectiveSettings: (_url, site) => ({
      tools: { enabled: true },
      effectiveModules: { enabled: !site || enabled },
    }),
  };
  listeners.switch = (info) => api.tabs.onActivated.send(info);
  const service = new ToolPageSource({
    registry: { isActive: () => true },
    api,
    repository,
    capture: { verify: () => tab },
  });
  const sender = { id: "id", url: owner.url, tab: owner, documentId: "doc", frameId: 0 };
  const ref = { tabId: 2, windowId: 3, url: tab.url, documentId: "ref", marker: "a" };
  return { service, sender, ref, tab, owner, listeners, disable: () => enabled = false };
}
Deno.test("前台标签离开又切回仍失效，站点禁用优先，拒绝跨框架和匿名窗口", async () => {
  const { service, sender, ref, owner, tab, listeners, disable } = authority();
  await service.owner(sender, "page.read");
  await assert.rejects(service.owner({ ...sender, frameId: 1 }, "page.read"));
  await assert.rejects(
    service.owner({ ...sender, tab: { ...owner, incognito: true } }, "page.read"),
  );
  const job = service.job(owner, ref, 2);
  try {
    listeners.switch({ windowId: 3, tabId: 4 });
    listeners.switch({ windowId: 3, tabId: 2 });
    assert.throws(job.check, { code: "SOURCE_CHANGED" });
    disable();
    assert.throws(() => service.settings(tab), { code: "TOOLS_DISABLED" });
  } finally {
    job.close();
  }
});
Deno.test("同内容章节显式关联且不猜最近记录，拒绝过期、不同摘要与旧文档", async () => {
  const { service, sender, ref } = authority();
  const digest = await snapshotDigest({ same: true });
  for (const sourceId of ["first", "second"]) {
    remember(service.readings, sourceId, {
      ref,
      owner: "1:doc",
      scope: "chapter",
      digest,
      info: { sourceId },
    });
  }
  const read = async (patch) =>
    await service.handle(
      sender,
      { toolId: "page.read", op: "attach", digest, ...patch },
      new AbortController().signal,
    );
  assert.equal((await read({ sourceId: "first" })).sourceId, "first");
  await assert.rejects(read({}));
  await assert.rejects(read({ sourceId: "first", digest: "x" }));
  service.readings.get("first").expires = 0;
  await assert.rejects(read({ sourceId: "first" }));
  service.readings.get("second").owner = "1:old";
  await assert.rejects(read({ sourceId: "second" }));
});
Deno.test("区域取实际像素及向外取整，超限停止，内存按完整帧和两份画布估算", () => {
  const m = { width: 100, height: 50, dpr: 2, region: { x: 1.3, y: 2, width: 6.5, height: 4 } };
  const p = placement(m, 200, 100, "region");
  assert.deepEqual([p.x, p.y, p.w, p.h], [2, 4, 14, 8]);
  assert.throws(() => placement(m, 10000, 5000, "visible"));
  const budget = rowBudget(2048, 16 * 1024 * 1024);
  assert.ok(budget < 8000 && budget * 2048 * 8 + 64 * 1024 * 1024 < 192 * 1024 * 1024);
});

// 测试专用的内存像素平面，仅验证裁剪、重叠和行号，不代表浏览器截图能力。
class Plane {
  constructor(w, h) {
    this.width = w;
    this.height = h;
    this.data = new Uint8Array(w * h * 4);
  }
  getContext() {
    return this;
  }
  getImageData(_x, y, w, h) {
    return { data: this.data.slice(y * w * 4, (y + h) * w * 4) };
  }
  drawImage(from, _x, sy, w, h, _dx, dy) {
    if (arguments.length === 3) {
      w = this.width;
      h = this.height;
      dy = sy = 0;
    }
    this.data.set(from.data.subarray(sy * w * 4, (sy + h) * w * 4), dy * w * 4);
  }
  convertToBlob() {
    return new Blob([this.data]);
  }
  close() {}
}
Deno.test("连续帧与续截均核对十二行，重叠变化只保留已验证的段，首行不被接缝覆盖", async () => {
  const old = globalThis.OffscreenCanvas, decode = globalThis.createImageBitmap;
  globalThis.OffscreenCanvas = Plane;
  let y = 0, bad = false;
  const frame = new Uint8Array(33);
  frame.set([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    0,
    0,
    0,
    13,
    73,
    72,
    68,
    82,
    0,
    0,
    0,
    2,
    0,
    0,
    0,
    24,
  ]);
  const api = { tabs: { captureVisibleTab: () => "data:image/png;base64," + base64(frame) } };
  globalThis.createImageBitmap = () => {
    const b = new Plane(2, 24);
    for (let r = 0; r < 24; r++) b.data.fill(y + r, r * 8, r * 8 + 8);
    if (bad && y > 0) b.data[6 * 8] = 240;
    return b;
  };
  const call = (op, data) => {
    if (op === "move") y = Math.min(data.y, 8);
    return { width: 2, height: 24, viewWidth: 2, viewHeight: 24, total: 32, x: 0, y, dpr: 1 };
  };
  const options = {
    api,
    ref: { windowId: 3 },
    scope: "full",
    call,
    verify: () => {},
    progress: () => {},
  };
  try {
    let moved = 0;
    await assert.rejects(
      captureScreen({
        ...options,
        call(op, data) {
          if (op === "move" && ++moved === 2) {
            throw Object.assign(new Error(), { code: "CANCELLED" });
          }
          return call(op, data);
        },
      }),
      { code: "CANCELLED" },
    );
    assert.equal(moved, 2);
    const ok = await captureScreen(options);
    assert.equal(ok.meta.endRow, 32);
    assert.equal(ok.meta.complete, true);
    for (let i = 0; i < 32; i++) assert.equal(ok.bytes[i * 8], i);
    const resume = {
      geometry: [2, 24, 2, 24, 32, 1],
      w: 2,
      endRow: 24,
      ry: 1,
      seam: ok.bytes.slice(12 * 8, 24 * 8),
    };
    const tail = await captureScreen({ ...options, resume });
    assert.equal(tail.meta.startRow, 25);
    assert.deepEqual(tail.bytes, ok.bytes.slice(24 * 8));
    bad = true;
    const partial = await captureScreen(options);
    assert.equal(partial.meta.complete, false);
    assert.equal(partial.meta.endRow, 24);
    assert.equal(partial.meta.remaining, 8);
    assert.equal(partial.meta.code, "SOURCE_CHANGED");
    assert.deepEqual(partial.bytes, ok.bytes.slice(0, 24 * 8));
    await assert.rejects(captureScreen({ ...options, resume }), { code: "SOURCE_CHANGED" });
    assert.throws(() => compare(new Plane(2, 24), 11, 2, new Uint8Array(96)));
  } finally {
    if (old) globalThis.OffscreenCanvas = old;
    else delete globalThis.OffscreenCanvas;
    if (decode) globalThis.createImageBitmap = decode;
    else delete globalThis.createImageBitmap;
  }
});
Deno.test("领取路径绑定原工作台，版本挑战错配不能交付；无领取时仅新页一次可取", async () => {
  const { service, ref, sender } = authority();
  service.verifyPage = () => {};
  const sent = [], opened = [];
  service.api.tabs.create = (options) => {
    opened.push(options);
    return { id: 7, windowId: 3, incognito: false, active: true };
  };
  const bridge = service.exports;
  const bytes = encode(sample);
  const grant = () => {
    const g = bridge.get(bridge.grant("tables", ref));
    g.port = { postMessage: (m) => sent.push(m) };
    g.ready = true;
    return g;
  };
  const transfer = async (g) => {
    await bridge.step(g, { type: "prepare", request: 1, version: 4 });
    await bridge.step(g, {
      type: "start",
      permit: sent.at(-1).permit,
      version: 4,
      size: bytes.length,
      total: 1,
    });
    await bridge.step(g, { type: "part", seq: 0, data: base64(bytes) });
    assert.equal(sent.at(-1).type, "challenge");
    return { type: "verified", version: 4, nonce: sent.at(-1).nonce };
  };
  const g = grant(), job = service.job(sender.tab, ref, 2);
  try {
    let staged;
    const result = bridge.pull(g.id, job, () => {}, (value) => staged = value);
    const confirmation = await transfer(g);
    assert.deepEqual(staged, sample);
    await assert.rejects(bridge.step(g, { ...confirmation, version: 3 }));
    assert.equal(opened.length, 0);
    await bridge.step(g, confirmation);
    assert.deepEqual(await result, sample);
    assert.equal(opened.length, 0);
    const second = grant();
    await bridge.step(second, await transfer(second));
    assert.equal(opened.length, 1);
    const url = opened[0].url;
    assert.equal(opened[0].active, true);
    const target = { ...sender, url, tab: { ...sender.tab, url, id: 7 } };
    service.api.webNavigation.onCommitted.send({
      tabId: 7,
      frameId: 0,
      url,
      documentId: target.documentId,
    });
    service.owner = () => target.tab;
    assert.deepEqual(await bridge.receive(target, "table.compare"), sample);
    assert.equal(await bridge.receive(target, "table.compare"), null);
  } finally {
    job.close();
  }
});

Deno.test("扩展页 getFrame 缺失时使用项目 DocumentAuthority，可靠上下文才放行", async () => {
  const { service, sender } = authority();
  const { api } = service;
  api.webNavigation.getFrame = () => null;
  const context = {
    contextType: "TAB",
    windowId: 3,
    tabId: 1,
    documentId: "doc",
    frameId: 0,
    documentUrl: sender.url,
    incognito: false,
  };
  api.runtime.getContexts = () => [context];
  assert.equal((await service.owner(sender, "page.read")).id, 1);
  for (
    const patch of [
      { windowId: 9 },
      { documentId: "other" },
      { tabId: 8 },
      { frameId: 1 },
      { incognito: true },
      { contextType: "POPUP" },
      { documentUrl: sender.url + "?wrong" },
    ]
  ) {
    api.runtime.getContexts = () => [{ ...context, ...patch }];
    await assert.rejects(service.owner(sender, "page.read"));
  }
  api.runtime.getContexts = () => [];
  await assert.rejects(service.owner(sender, "page.read"));
  delete api.runtime.getContexts;
  await assert.rejects(service.owner(sender, "page.read"));
});

Deno.test("取消、失败、停用与超时共用清理：返回原锚点和焦点，不覆盖页面随后改写的样式", async () => {
  for (const code of ["CANCELLED", "SOURCE_CHANGED", "TOOLS_DISABLED", "TIMEOUT"]) {
    const w = documentCase(
      '<button id="before">入口</button><p>正文</p><div id="panel" style="--bt-panel-width:240px"></div><button id="after">停止</button>',
    );
    try {
      const doc = w.document, root = doc.documentElement, anchor = doc.querySelector("p");
      Object.defineProperty(doc, "scrollingElement", { value: root });
      doc.elementFromPoint = () => anchor;
      w.requestAnimationFrame = (fn) => queueMicrotask(fn);
      w.scrollTo = ({ top, left }) => {
        w.scrollY = top;
        w.scrollX = left;
      };
      w.scrollTo({ top: 418, left: 7 });
      anchor.getBoundingClientRect = () => ({ top: 500 - w.scrollY });
      root.style.setProperty("scroll-behavior", "smooth", "important");
      root.style.setProperty("scroll-snap-type", "y mandatory");
      const focus = doc.querySelector("#before");
      focus.focus();
      const control = new w.AbortController();
      const state = {
        control,
        scope: "full",
        focus,
        x: 7,
        y: 418,
        check: () => control.signal.throwIfAborted(),
      };
      const screen = w.BrowserToolboxPageSourceScreen;
      await screen.run(state, "measure");
      assert.equal(root.style.scrollBehavior, "auto");
      assert.equal(doc.querySelector("#panel").style.visibility, "hidden");
      await screen.run(state, "move", { y: 800 });
      assert.equal(w.scrollY, 800);
      root.style.setProperty("scroll-snap-type", "x proximity");
      doc.querySelector("#after").focus();
      if (code === "SOURCE_CHANGED") anchor.remove();
      if (code === "TIMEOUT") {
        await new Promise((resolve) =>
          w.setTimeout(() => {
            control.abort(code);
            resolve();
          }, 1)
        );
      } else control.abort(code);
      control.abort(code);
      assert.equal(w.scrollY, 418);
      assert.equal(w.scrollX, 7);
      assert.equal(doc.activeElement, focus);
      assert.equal(root.style.scrollBehavior, "smooth");
      assert.equal(root.style.getPropertyPriority("scroll-behavior"), "important");
      assert.equal(root.style.scrollSnapType, "x proximity");
      assert.equal(doc.querySelector("#panel").style.visibility, "");
    } finally {
      w.close();
    }
  }
});

Deno.test("原页未授权不能采集，合成点击无效，后台清理和独立超时均撤下确认框", async () => {
  for (const timeout of [false, true]) {
    const w = documentCase("<button>原按钮</button>");
    try {
      const focus = w.document.querySelector("button");
      focus.focus();
      const session = w.BrowserToolboxPageSourceSession;
      let shadow;
      const attach = w.HTMLElement.prototype.attachShadow;
      w.HTMLElement.prototype.attachShadow = function (opts) {
        return shadow = attach.call(this, opts);
      };
      const params = {
        key: "one",
        scope: "page",
        action: "Reader",
        url: w.location.href,
        messages: {},
        until: Date.now() + (timeout ? 40 : 5000),
      };
      assert.ok((await session("begin", params)).ok);
      shadow.querySelectorAll("button")[1].click();
      assert.equal((await session("status", params)).value.authorized, false);
      assert.equal((await session("read", params)).code, "RESTRICTED_PAGE");
      if (timeout) await new Promise((resolve) => w.setTimeout(resolve, 60));
      else await session("close", params);
      assert.equal(shadow.host.isConnected, false);
      assert.equal(w.document.activeElement, focus);
    } finally {
      w.close();
    }
  }
});

import { createPageSource } from "../../../pages/tools/studio/shared/page/page_source.js";

function eventSet() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    send: (...args) => {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}
function pair(service, sender, name) {
  const left = { name, sender, onMessage: eventSet(), onDisconnect: eventSet() };
  const right = { name, onMessage: eventSet(), onDisconnect: eventSet() };
  let closed = false;
  left.postMessage = (m) =>
    queueMicrotask(() => {
      if (!closed) right.onMessage.send(structuredClone(m));
    });
  right.postMessage = (m) =>
    queueMicrotask(() => {
      if (!closed) left.onMessage.send(structuredClone(m));
    });
  left.disconnect = right.disconnect = () => {
    if (closed) return;
    closed = true;
    left.onDisconnect.send();
    right.onDisconnect.send();
  };
  service.connect(left);
  return right;
}
Deno.test("前后台真实分块协议，17 到 16 仅交接期附着，09 返回前再次检查目标版本", async () => {
  const { service, sender } = authority(), old = globalThis.chrome;
  const snapshot = { scope: "selection", blocks: [{ text: "正文".repeat(50000) }] };
  const sent = [];
  service.handle = async (_sender, m, _signal, _progress, stage) => {
    sent.push(m);
    if (m.op === "pull") return await stage(sample);
    if (m.op === "attach") {
      assert.equal(m.digest, await snapshotDigest(snapshot));
      return { sourceId: m.sourceId, fullPage: false };
    }
    if (m.op === "list") return [];
    return { scope: "chapter", sourceId: "authorized", snapshot };
  };
  globalThis.chrome = { runtime: { connect: ({ name }) => pair(service, sender, name) } };
  const source = createPageSource({ toolId: "page.outline" }),
    reader = createPageSource({ toolId: "page.read" });
  const target = createPageSource({ toolId: "table.compare" });
  try {
    const result = await source.request({ sourceId: "entry", scope: "outline" });
    assert.deepEqual(result.snapshot, snapshot);
    assert.equal(await reader.attach(snapshot), null);
    await source.withChapter(result, async () => {
      const item = await reader.attach(structuredClone(snapshot));
      assert.equal(item.sourceId, "authorized");
      assert.equal(item.fullPage, false);
    });
    assert.equal(await reader.attach(snapshot), null);
    assert.equal(sent.filter((m) => m.op === "attach").length, 1);
    assert.deepEqual(await target.pull({ sourceId: "t", valid: () => true }), sample);
    let checks = 0;
    await assert.rejects(target.pull({ sourceId: "t", valid: () => ++checks === 1 }), {
      code: "CANCELLED",
    });
    assert.deepEqual(await reader.list(), []);
    reader.dispose();
    await assert.rejects(reader.list(), { code: "CANCELLED" });
  } finally {
    source.dispose();
    reader.dispose();
    target.dispose();
    if (old) globalThis.chrome = old;
    else delete globalThis.chrome;
  }
});

Deno.test("固定底栏与中下部粘性覆盖不冒充完整长页，顶部固定与吸顶栏隐藏后按原值还原", async () => {
  for (const kind of ["bottom", "sticky", "sticky-mid", "top"]) {
    const w = documentCase("<header>固定内容</header><main>正文</main>");
    try {
      const doc = w.document, el = doc.querySelector("header");
      el.style.position = kind.startsWith("sticky") ? "sticky" : "fixed";
      const top = kind === "bottom" ? 720 : kind === "sticky-mid" ? 200 : 0;
      el.getBoundingClientRect = () => ({
        width: 400,
        height: 32,
        top,
        bottom: top + 32,
      });
      Object.defineProperty(doc, "scrollingElement", { value: doc.documentElement });
      doc.elementFromPoint = () => doc.querySelector("main");
      w.scrollTo = ({ top }) => w.scrollY = top;
      w.requestAnimationFrame = (fn) => queueMicrotask(fn);
      const control = new w.AbortController();
      const state = {
        scope: "full",
        x: 0,
        y: 0,
        control,
        check: () => control.signal.throwIfAborted(),
      };
      const screen = w.BrowserToolboxPageSourceScreen;
      const measured = await screen.run(state, "measure");
      const limited = kind === "bottom" || kind === "sticky-mid";
      assert.equal(measured.limited, limited);
      if (!limited) {
        assert.equal(measured.head, 32);
        await screen.run(state, "move", { y: 560 });
        assert.equal(el.style.visibility, "hidden");
        if (kind === "top") {
          doc.querySelector("main").setAttribute("data-index", "4");
          await assert.rejects(screen.run(state, "move", { y: 570 }), { code: "SOURCE_CHANGED" });
        }
      }
      control.abort();
      assert.equal(el.style.visibility, "");
    } finally {
      w.close();
    }
  }
});

Deno.test("角落小悬浮球与局部代码块滚动不误标受限，主内容大滚动容器仍标受限", async () => {
  const w = documentCase(
    '<button id="fab">顶</button><pre id="code">code</pre><div id="main-scroll"></div><main>正文</main>',
  );
  try {
    const doc = w.document;
    Object.assign(w, { innerWidth: 1000, innerHeight: 800 });
    Object.defineProperty(doc, "scrollingElement", { value: doc.documentElement });
    doc.elementFromPoint = () => doc.querySelector("main");
    w.scrollTo = ({ top }) => w.scrollY = top;
    w.requestAnimationFrame = (fn) => queueMicrotask(fn);
    const fab = doc.querySelector("#fab");
    fab.style.position = "fixed";
    fab.getBoundingClientRect = () => ({ width: 48, height: 48, top: 700, bottom: 748 });
    const code = doc.querySelector("#code");
    code.style.overflowY = "auto";
    Object.defineProperties(code, {
      clientWidth: { value: 400 },
      clientHeight: { value: 200 },
      scrollHeight: { value: 600 },
    });
    const control = new w.AbortController();
    const state = {
      scope: "full",
      x: 0,
      y: 0,
      control,
      check: () => control.signal.throwIfAborted(),
    };
    const screen = w.BrowserToolboxPageSourceScreen;
    const measured = await screen.run(state, "measure");
    assert.equal(measured.limited, false);
    assert.equal(measured.head, 0);
    await screen.run(state, "move", { y: 300 });
    assert.equal(fab.style.visibility, "hidden");
    control.abort();
    assert.equal(fab.style.visibility, "");

    const mainScroll = doc.querySelector("#main-scroll");
    mainScroll.style.overflowY = "scroll";
    Object.defineProperties(mainScroll, {
      clientWidth: { value: 700 },
      clientHeight: { value: 500 },
      scrollHeight: { value: 1200 },
    });
    const control2 = new w.AbortController();
    const measured2 = await screen.run(
      {
        scope: "full",
        x: 0,
        y: 0,
        control: control2,
        check: () => control2.signal.throwIfAborted(),
      },
      "measure",
    );
    assert.equal(measured2.limited, true);
    control2.abort();
  } finally {
    w.close();
  }
});

Deno.test("长页滚动忽略普通动态 DOM 变动，但虚拟列表行复用属性仍中止", async () => {
  for (const attr of ["data-index", "aria-rowindex"]) {
    const w = documentCase('<main><img src="/a.png"><p>倒计时 10</p></main>');
    try {
      const doc = w.document, main = doc.querySelector("main");
      const img = doc.querySelector("img"), p = doc.querySelector("p");
      Object.defineProperty(doc, "scrollingElement", { value: doc.documentElement });
      doc.elementFromPoint = () => main;
      w.scrollTo = ({ top }) => w.scrollY = top;
      w.requestAnimationFrame = (fn) => queueMicrotask(fn);
      const control = new w.AbortController();
      const state = {
        scope: "full",
        x: 0,
        y: 0,
        control,
        check: () => control.signal.throwIfAborted(),
      };
      const screen = w.BrowserToolboxPageSourceScreen;
      await screen.run(state, "measure");
      main.className = "sticky-active";
      main.style.color = "red";
      img.src = "/b.png";
      p.firstChild.data = "倒计时 9";
      main.append(doc.createElement("span"));
      await screen.run(state, "move", { y: 120 });
      main.setAttribute(attr, "12");
      await assert.rejects(screen.run(state, "move", { y: 240 }), { code: "SOURCE_CHANGED" });
      control.abort();
    } finally {
      w.close();
    }
  }
});

Deno.test("compare 容忍微差与不超过 2% 的局部噪点，仍拒绝大面积接缝错位", () => {
  const old = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = Plane;
  try {
    const w = 10, rows = 12, prev = new Uint8Array(w * rows * 4).fill(100);
    const makeFrame = () => {
      const b = new Plane(w, 20);
      b.data.fill(100);
      return b;
    };
    // 单像素四通道微差 <= 4 均视为匹配
    const jitter = makeFrame();
    for (let i = 0; i < w * rows * 4; i += 4) {
      jitter.data[i] = 104;
      jitter.data[i + 1] = 96;
      jitter.data[i + 2] = 102;
      jitter.data[i + 3] = 98;
    }
    compare(jitter, 12, w, prev);
    // 120 个像素中 2 个大幅变动（1.67% <= 2%）允许通过
    const twoBad = makeFrame();
    twoBad.data[0] = 250;
    twoBad.data[4] = 250;
    compare(twoBad, 12, w, prev);
    // 120 个像素中 3 个大幅变动（2.5% > 2%）必须抛 SOURCE_CHANGED
    const threeBad = makeFrame();
    threeBad.data[0] = 250;
    threeBad.data[4] = 250;
    threeBad.data[8] = 250;
    assert.throws(() => compare(threeBad, 12, w, prev), { code: "SOURCE_CHANGED" });
  } finally {
    if (old) globalThis.OffscreenCanvas = old;
    else delete globalThis.OffscreenCanvas;
  }
});

Deno.test("屏外 scrollHeight 增高不中断可见与长页截取，长页高度缩短仍中止", async () => {
  const old = globalThis.OffscreenCanvas, decode = globalThis.createImageBitmap;
  globalThis.OffscreenCanvas = Plane;
  const frame = new Uint8Array(33);
  frame.set([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    0,
    0,
    0,
    13,
    73,
    72,
    68,
    82,
    0,
    0,
    0,
    2,
    0,
    0,
    0,
    24,
  ]);
  const api = { tabs: { captureVisibleTab: () => "data:image/png;base64," + base64(frame) } };
  let y = 0, total = 32;
  globalThis.createImageBitmap = () => {
    const b = new Plane(2, 24);
    for (let r = 0; r < 24; r++) b.data.fill(y + r, r * 8, r * 8 + 8);
    return b;
  };
  try {
    // 可见截图：hide/show 阶段 total 增高不抛 SOURCE_CHANGED
    let vTotal = 32;
    const vis = await captureScreen({
      api,
      ref: { windowId: 3 },
      scope: "visible",
      call(op) {
        if (op === "hide") vTotal = 40;
        if (op === "show") vTotal = 48;
        return {
          width: 2,
          height: 24,
          viewWidth: 2,
          viewHeight: 24,
          total: vTotal,
          x: 0,
          y: 0,
          dpr: 1,
        };
      },
      verify: () => {},
      progress: () => {},
    });
    assert.equal(vis.meta.complete, true);

    // 长页截图：滚动过程中下方懒加载让 total 增高仍完整结束
    y = 0;
    total = 32;
    const grown = await captureScreen({
      api,
      ref: { windowId: 3 },
      scope: "full",
      call(op, data) {
        if (op === "move") {
          if (data.y > 0) total = 44;
          y = Math.min(data.y, total - 24);
        }
        return { width: 2, height: 24, viewWidth: 2, viewHeight: 24, total, x: 0, y, dpr: 1 };
      },
      verify: () => {},
      progress: () => {},
    });
    assert.equal(grown.meta.complete, true);
    assert.equal(grown.meta.endRow, 32);

    // 长页截图：滚动过程中 total 缩短坍塌仍中断并报 SOURCE_CHANGED
    y = 0;
    total = 32;
    const shrunk = await captureScreen({
      api,
      ref: { windowId: 3 },
      scope: "full",
      call(op, data) {
        if (op === "move") {
          if (data.y > 0) total = 24;
          y = Math.min(data.y, total - 24);
        }
        return { width: 2, height: 24, viewWidth: 2, viewHeight: 24, total, x: 0, y, dpr: 1 };
      },
      verify: () => {},
      progress: () => {},
    });
    assert.equal(shrunk.meta.complete, false);
    assert.equal(shrunk.meta.code, "SOURCE_CHANGED");
  } finally {
    if (old) globalThis.OffscreenCanvas = old;
    else delete globalThis.OffscreenCanvas;
    if (decode) globalThis.createImageBitmap = decode;
    else delete globalThis.createImageBitmap;
  }
});

async function exporting(stage, timer) {
  const { service, ref, tab, listeners, sender } = authority();
  const opened = [];
  service.api.tabs.create = (options) => {
    opened.push(options);
    return { id: 7, windowId: 3, incognito: false, active: true, url: options.url };
  };
  service.bind = () => ref;
  service.api.tabs.query = () => [tab];
  const id = service.grantExport("tables", ref);
  const g = service.grants.get(id);
  const messages = [];
  let closed = 0;
  const port = {
    name: "BrowserToolbox.toolPageSource.v1",
    sender: { ...sender, tab, url: ref.url, documentId: ref.documentId },
    onDisconnect: eventSet(),
    onMessage: eventSet(),
    postMessage: (m) => messages.push(m),
    disconnect: () => closed++,
  };
  service.connect(port);
  port.onMessage.send({ op: "register", action: "tables", grant: id });
  const settle = () => new Promise((resolve) => timer(resolve, 0));
  await settle();
  assert.equal(messages.at(-1)?.type, "ready");
  const bytes = encode(sample);
  port.onMessage.send({ type: "prepare", version: 1, request: 1, route: messages.at(-1).route });
  await settle();
  assert.equal(messages.at(-1)?.type, "prepared");
  port.onMessage.send({
    type: "start",
    permit: messages.at(-1).permit,
    size: bytes.length,
    total: 1,
    version: 1,
  });
  await settle();
  assert.equal(messages.at(-1)?.type, "next");
  if (stage === "challenge") {
    port.onMessage.send({ type: "part", seq: 0, data: base64(bytes) });
    await settle();
    assert.equal(messages.at(-1)?.type, "challenge");
  }
  const confirm = async () => {
    port.onMessage.send({ ...messages.at(-1), type: "verified" });
    await settle();
  };
  return { service, port, opened, g, listeners, closed: () => closed, confirm, sender };
}

for (const stage of ["start", "challenge"]) {
  for (const reason of ["切页", "撤权", "断线", "到期"]) {
    Deno.test(stage + " 等待期间" + reason + "立即释放全部引用和计时器", async () => {
      const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
      const timers = new Map();
      globalThis.setTimeout = (fn, ms) => {
        const id = Symbol();
        timers.set(id, { fn, ms });
        return id;
      };
      globalThis.clearTimeout = (id) => timers.delete(id);
      try {
        const { service, port, opened, g, listeners, closed } = await exporting(stage, set);
        if (reason === "切页") listeners.switch({ tabId: 9, windowId: 3 });
        if (reason === "撤权") service.api.permissions.onRemoved.send({});
        if (reason === "断线") port.onDisconnect.send();
        if (reason === "到期") timers.get(g.timer).fn();
        assert.equal(opened.length, 0);
        assert.equal(service.tasks.size + service.grants.size + service.incoming.size, 0);
        for (const k of ["job", "parts", "value", "nonce", "port", "pull", "reserved"]) {
          assert.ok(!g[k], k);
        }
        assert.equal(timers.size, 0);
        assert.equal(closed(), reason === "断线" ? 0 : 1);
      } finally {
        globalThis.setTimeout = set;
        globalThis.clearTimeout = clear;
      }
    });
  }
}
Deno.test("复验失败不建页且不触碰其他标签", async () => {
  const { service, opened, confirm, port } = await exporting("challenge", setTimeout);
  try {
    service.verifyPage = () => {
      throw new Error("已变化");
    };
    await confirm();
    assert.equal(opened.length, 0);
    assert.equal(service.incoming.size, 0);
  } finally {
    port.onDisconnect.send();
  }
});
Deno.test("未激活工具拒绝绑定和导出，原三项动作保留", async () => {
  const { service, sender, ref } = authority();
  service.registry = { isActive: () => false };
  for (const id of ["page:tables", "page:images", "page:highlight"]) {
    await service.owner(sender, id);
  }
  for (const id of ["page.read", "table.compare", "image.compress"]) {
    await assert.rejects(service.owner(sender, id), { code: "TOOLS_DISABLED" });
  }
  for (const action of ["tables", "images"]) assert.equal(service.grantExport(action, ref), null);
  let called = false;
  service.origin = {
    popupContext: () => {
      called = true;
    },
  };
  assert.equal(
    await service.prepareLaunch("page.read", {
      id: "id",
      url: service.api.runtime.getURL("pages/action.html"),
    }),
    null,
  );
  assert.equal(called, false);
});

async function creating(mode) {
  const test = await exporting("challenge", setTimeout);
  const { service, listeners, confirm, sender } = test;
  const { tabs, webNavigation: nav } = service.api;
  const url = service.api.runtime.getURL("pages/tools/index.html?tool=table.compare&source=page");
  const tab = { ...sender.tab, id: 7, url };
  const target = { ...sender, tab, url, documentId: "first" };
  const commit = { frameId: 0, tabId: 7, url, documentId: target.documentId };
  let mutations = 0;
  tabs.update = tabs.remove = () => {
    mutations++;
  };
  tabs.get = () => tab;

  nav.getFrame = () => commit;
  tabs.create = async (options) => {
    tabs.query = () => [tab];
    assert.equal(options.url, url);
    listeners.switch({ tabId: 7, windowId: 3 });
    const other = { ...commit, url: "https://other.test/", documentId: "other" };
    if (mode === "异址首访") nav.onCommitted.send(other);
    if (mode === "异址过渡") tabs.onUpdated.send(7, { url: other.url });
    if (mode === "已接管") nav.onBeforeNavigate.send(other);
    if (mode === "移窗") tabs.onDetached.send(7, { oldWindowId: 3 });
    if (mode === "往返") {
      listeners.switch({ tabId: 6, windowId: 3 });
      listeners.switch({ tabId: 7, windowId: 3 });
    }
    if (mode === "重载首访") nav.onCommitted.send({ ...commit, transitionType: "reload" });
    else if (mode !== "未提交") nav.onCommitted.send(commit);
    if (mode === "早到") {
      tabs.onUpdated.send(7, { url });
      tabs.onUpdated.send(7, { status: "complete" });
    }
    if (mode === "撤权") service.api.permissions.onRemoved.send({});
    if (mode === "断线") test.port.onDisconnect.send();
    if (mode === "停用") service.registry.isActive = () => false;
    if (mode === "暂停源页") service.isPaused = (id) => id === 2;
    await Promise.resolve();
    return tab;
  };
  await confirm();
  assert.equal(mutations, 0);
  const receive = () =>
    service.handle(
      target,
      { op: "receive", toolId: "table.compare" },
      new AbortController().signal,
    );
  return { ...test, receive, target, commit, nav, tabs };
}
for (
  const mode of [
    "早到",
    "正常",
    "异址首访",
    "异址过渡",
    "已接管",
    "移窗",
    "往返",
    "重载首访",
    "撤权",
    "断线",
    "停用",
    "暂停源页",
    "未提交",
    "重载",
    "改文档",
    "改地址",
    "暂停目标",
    "复验撤权",
    "切走再回",
    "后台重启",
  ]
) {
  Deno.test("新页实际文档核验：" + mode, async () => {
    const { service, port, receive, commit, nav, tabs, listeners, target } = await creating(mode);
    try {
      if (mode === "早到" || mode === "正常") {
        if (mode === "正常") tabs.onUpdated.send(7, { url: commit.url, status: "complete" });
        assert.deepEqual(await receive(), sample);
        assert.equal(await receive(), null);
        return;
      }
      if (mode === "重载") nav.onCommitted.send({ ...commit, documentId: "reload" });
      if (mode === "改文档") nav.getFrame = () => ({ ...commit, documentId: "other" });
      if (mode === "改地址") {
        nav.onHistoryStateUpdated.send({ ...commit, url: commit.url + "#new" });
      }
      if (mode === "暂停目标") service.isPaused = (id) => id === 7;
      if (mode === "复验撤权") {
        nav.getFrame = () => {
          service.api.permissions.onRemoved.send({});
          return commit;
        };
      }
      if (mode === "切走再回") {
        listeners.switch({ tabId: 6, windowId: 3 });
        listeners.switch({ tabId: 7, windowId: 3 });
      }
      if (mode === "后台重启") {
        const fresh = new ToolPageSource({
          api: service.api,
          repository: service.repository,
          registry: service.registry,
        });
        assert.equal(await fresh.exports.receive(target, "table.compare"), null);
        await assert.rejects(fresh.exports.step({ id: "late" }, { type: "verified" }), {
          code: "TRANSFER_EXPIRED",
        });
        return;
      }
      const result = await receive().catch(() => null);
      assert.equal(result, null);
      assert.equal(service.incoming.size, 0);
      assert.equal(service.tasks.size, 0);
    } finally {
      port.onDisconnect.send();
    }
  });
}

for (
  const mode of [
    "完成后撤权",
    "分片撤权",
    "分片改文档",
    "分片暂停",
    "分片禁站",
    "分片切源",
    "分片停用",
    "分片断线",
    "分片过期",
    "领取前切源",
    "领取前禁站",
    "领取前断线",
    "领取前换源",
  ]
) {
  Deno.test("接收端结束帧前后：" + mode, async () => {
    const { service, port, target, nav, commit, g } = await creating("正常");
    const old = globalThis.chrome;
    const change = () => {
      if (mode.endsWith("撤权")) service.api.permissions.onRemoved.send({});
      if (mode.endsWith("切源")) {
        nav.onCommitted.send({
          tabId: 2,
          frameId: 0,
          documentId: "new",
          url: "https://other.test/",
        });
      }
      if (mode.endsWith("改文档")) nav.getFrame = () => ({ ...commit, documentId: "another" });
      if (mode.endsWith("暂停")) service.isPaused = (id) => id === 2;
      if (mode.endsWith("禁站")) {
        const settings = service.repository.getEffectiveSettings;
        service.repository.getEffectiveSettings = (url, site) =>
          url ? { tools: { enabled: false } } : settings(url, site);
      }
      if (mode.endsWith("停用")) service.registry.isActive = () => false;
      if (mode.endsWith("断线")) port.onDisconnect.send();
      if (mode.endsWith("过期")) g.expires = 0;
      if (mode.endsWith("换源")) {
        service.capture.verify = () => {
          throw new Error("文档变化");
        };
      }
    };
    let end = false, chunk = false;
    globalThis.chrome = {
      runtime: {
        connect: ({ name }) => {
          const client = pair(service, target, name);
          client.onMessage.addListener((m) => {
            if (m.type === "chunk") {
              chunk = true;
              if (mode.startsWith("分片")) change();
            }
            if (m.type === "end") end = true;
          });
          return client;
        },
      },
    };
    const page = createPageSource({ toolId: "table.compare" });
    try {
      assert.equal(service.incoming.size, 1);
      if (mode.startsWith("领取前")) change();
      const result = await page.receive().catch(() => null);
      if (mode === "完成后撤权") {
        assert.ok(end);
        change();
        assert.deepEqual(result, sample);
      } else {
        if (mode.startsWith("分片")) {
          assert.ok(chunk);
          assert.equal(end, false);
        }
        assert.equal(result, null);
      }
      assert.equal(service.incoming.size, 0);
    } finally {
      page.dispose();
      port.onDisconnect.send();
      if (old) globalThis.chrome = old;
      else delete globalThis.chrome;
    }
  });
}

for (const mode of ["正常", "上下文改变", "没有提交", "领取中二次提交"]) {
  Deno.test("扩展文档适配器核验本次导航：" + mode, async () => {
    const { service, nav, port, receive, target, commit } = await creating(
      mode === "没有提交" ? "未提交" : "早到",
    );
    nav.getFrame = () => null;
    const context = {
      contextType: "TAB",
      tabId: 7,
      windowId: 3,
      frameId: 0,
      documentId: target.documentId,
      documentUrl: target.url,
      incognito: false,
    };
    let count = 0;
    service.api.runtime.getContexts = () => {
      count++;
      if (mode === "领取中二次提交" && count === 2) {
        nav.onCommitted.send({ ...commit, documentId: "next" });
      }
      return [mode === "上下文改变" && count === 2 ? { ...context, documentId: "next" } : context];
    };
    try {
      if (mode === "正常") assert.deepEqual(await receive(), sample);
      else await assert.rejects(receive(), { code: "SOURCE_CHANGED" });
      assert.equal(count, mode === "没有提交" ? 0 : 2);
      assert.equal(service.incoming.size, 0);
    } finally {
      port.onDisconnect.send();
    }
  });
}
for (const mode of ["容量淘汰", "开始导航", "迟到确认", "激活撤销", "超时复验"]) {
  Deno.test("挑战后拒绝继续：" + mode, async () => {
    const { service, port, opened, g, confirm, closed } = await exporting("challenge", setTimeout);
    try {
      if (mode === "容量淘汰") {
        for (let n = 0; n < 64; n++) service.grantExport("tables", g.ref);
      }
      if (mode === "开始导航") {
        service.api.webNavigation.onBeforeNavigate.send({
          frameId: 0,
          tabId: 2,
          url: "https://other.test/",
        });
      }
      if (mode === "迟到确认") port.onDisconnect.send();
      if (mode === "激活撤销") service.registry.isActive = () => false;
      if (mode === "超时复验") g.expires = 0;
      await confirm();
      assert.equal(opened.length, 0);
      assert.equal(service.tasks.size, 0);
      assert.equal(service.grants.has(g.id), false);
      assert.equal(closed(), mode === "迟到确认" ? 0 : 1);
      assert.equal(service.exports.openings.size, 0);
    } finally {
      port.onDisconnect.send();
      service.api.permissions.onRemoved.send({});
    }
  });
}

const longBody = "<p>" + "示例正文".repeat(35) + "</p>";
async function readPage(w, positions = new Map()) {
  return await w.BrowserToolboxPageSourceRead.read("page", null, positions, new Map(), () => {});
}
Deno.test("正文署名和日期取可见值，忽略推荐区折叠、隐藏副本与属性值", async () => {
  const w = documentCase(
    '<aside><details>其他</details></aside><article><header><span class="author">作者：团队<span hidden>私有</span></span><time datetime="1998">2026-12-18</time></header><h2 id="one">同名</h2><h2 style="opacity:0">私有</h2><h2 id="two">同名</h2>' +
      longBody + "</article>",
  );
  try {
    const positions = new Map(), result = await readPage(w, positions);
    assert.equal(result.reading.author, "团队");
    assert.equal(result.reading.date, "2026-12-18");
    assert.equal(result.fullPage, true);
    assert.doesNotMatch(JSON.stringify(result), /私有|1998/);
    const headings = result.snapshot.blocks.filter((b) => b.kind === "heading");
    assert.equal(headings.length, 2);
    assert.equal(result.reading.anchors[headings[1].id], w.location.href + "#two");
    const second = w.document.getElementById("two");
    assert.equal(positions.get(headings[1].id).deref(), second);
    second.replaceWith(second.cloneNode(true));
    assert.ok(!positions.get(headings[1].id).deref());
  } finally {
    w.close();
  }
});
Deno.test("折叠与低可信正文不提供全文，重新展开后重新计算", async () => {
  const w = documentCase(
    "<article><p>作者：团队</p><p>更新于 2026-12-18</p>" + longBody +
      "<details><summary>展开</summary>后文</details></article>",
  );
  try {
    const result = await readPage(w);
    assert.equal(result.complete, false);
    assert.equal(result.fullPage, false);
    assert.equal(result.reading.folded, true);
    assert.equal(result.reading.author, "团队");
    assert.equal(result.reading.date, "2026-12-18");
    w.document.querySelector("details").open = true;
    assert.equal((await readPage(w)).fullPage, true);
    w.document.body.innerHTML = "<p>很短</p>";
    assert.equal((await readPage(w)).complete, false);
  } finally {
    w.close();
  }
});
Deno.test("命名锚点保留查询及片段编码，跨级包含子节，隐藏同名冲突禁用", () => {
  const w = documentCase(
    '<article><a name="分页 %"></a><h2>查询</h2><h5><a name="deep"></a>下级</h5><h2>结束</h2><details>别节</details></article>',
    "https://docs.example.test/a?lang=zh%20CN#old",
  );
  try {
    const root = w.document.querySelector("h2"),
      read = () => w.BrowserToolboxPageSourceRead.chapter(root, new Map());
    const result = read();
    assert.equal(
      result.chapterUrl,
      "https://docs.example.test/a?lang=zh%20CN#" + encodeURIComponent("分页 %"),
    );
    assert.equal(result.complete, true);
    assert.match(result.reading.anchors[result.snapshot.blocks[1].id], /#deep$/);
    assert.doesNotMatch(JSON.stringify(result), /结束|别节/);
    w.document.body.insertAdjacentHTML("beforeend", '<i id="分页 %" hidden></i>');
    assert.equal(read().chapterUrl, undefined);
  } finally {
    w.close();
  }
});
Deno.test("同名段落选区严格绑定原节点，范围外署名、链接、折叠不返回", async () => {
  const w = documentCase(
    '<article><p class="author">姓名</p><p>相同</p><p>前相同后</p><details>折叠</details></article>',
  );
  try {
    const r = w.document.createRange(),
      el = w.document.querySelectorAll("p")[2],
      positions = new Map(),
      reader = w.BrowserToolboxPageSourceRead;
    r.setStart(el.firstChild, 1);
    r.setEnd(el.firstChild, 3);
    w.getSelection().addRange(r);
    const value = await reader.read(
      "selection",
      reader.selection(),
      positions,
      new Map(),
      () => {},
    );
    assert.equal(value.reading, undefined);
    assert.equal(value.fullPage, false);
    assert.doesNotMatch(JSON.stringify(value), /姓名|前|后|折叠|docs.example/);
    assert.equal(
      positions.get(value.snapshot.blocks.find((b) => b.kind === "paragraph").id).deref(),
      el,
    );
  } finally {
    w.close();
  }
});

import { readingInfo } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source.js";
import { orders } from "../../e2e/studio/16/sample.js";
Deno.test("后台独立验证章节归属、标题、块编号和元数据白名单", () => {
  const w = documentCase(orders, "https://docs.example.test/api/orders?lang=zh#before");
  try {
    const result = structuredClone(
      w.BrowserToolboxPageSourceRead.chapter(w.document.querySelector("#pagination"), new Map()),
    );
    const validate = (value) => readingInfo(value, "outline", w.location.href);
    const info = validate(result);
    assert.equal(info.chapterUrl, "https://docs.example.test/api/orders?lang=zh#pagination");
    assert.equal(info.fullPage, false);
    assert.equal(info.complete, true);
    assert.doesNotMatch(JSON.stringify(info), /错误码|ORD_4001|targets|captureId/);
    for (
      const patch of [{ fullPage: true }, { scope: "page" }, { blockId: 2 }, {
        chapterTitle: "token=private",
      }, { chapterUrl: "https://other.test/#pagination" }]
    ) {
      assert.throws(() => validate({ ...result, ...patch }));
    }
    for (
      const reading of [
        { author: "%74oken%3Dtest" },
        { date: "0".repeat(257) },
        { targets: [] },
        { folded: 1 },
        { anchors: { 999: info.chapterUrl } },
        { anchors: { 1: "https://other.test/#pagination" } },
        { anchors: { 1: "https://docs.example.test/api/orders#pagination" } },
      ]
    ) {
      assert.throws(() => validate({ ...result, reading: { ...result.reading, ...reading } }));
    }
  } finally {
    w.close();
  }
});
Deno.test("后台限制全文资格，选区拒收额外来源，署名日期及对应原址经校验", async () => {
  const w = documentCase(orders);
  try {
    const result = structuredClone(await readPage(w)), url = w.location.href;
    const info = readingInfo(result, "page", url);
    assert.equal(info.fullPage, true);
    assert.equal(info.reading.author, "接口平台组");
    assert.equal(info.reading.date, "2026-12-18");
    assert.ok(Object.values(info.reading.anchors).includes(url + "#pagination"));
    assert.equal(
      readingInfo({ ...result, reading: { folded: true } }, "page", url).fullPage,
      false,
    );
    const selection = {
      snapshot: { version: 1, scope: "selection", blocks: [], assets: [], warnings: [] },
      scope: "selection",
      fullPage: false,
      complete: true,
    };
    assert.throws(() =>
      readingInfo({ ...selection, reading: { author: "范围外" } }, "selection", url)
    );
    assert.throws(() => readingInfo({ ...selection, fullPage: true }, "selection", url));
    assert.throws(() => readingInfo(result, "page", url + "?other"));
  } finally {
    w.close();
  }
});
Deno.test("折叠只作用于所读章节，隐藏标题、任意控件和无关推荐不影响边界", () => {
  const w = documentCase(
    '<article><h2 id="start">正文</h2><h2 hidden>隐藏</h2><aside><details>推荐</details></aside><button aria-expanded="false">选项</button><div role="heading" aria-level="6">跨级</div><p>末段</p><h2>下一节</h2><details>折叠</details></article>',
  );
  try {
    const start = w.document.querySelector("h2"),
      read = () => w.BrowserToolboxPageSourceRead.chapter(start, new Map());
    const result = read();
    assert.equal(result.complete, true);
    assert.match(JSON.stringify(result), /跨级.*末段/);
    assert.doesNotMatch(JSON.stringify(result), /推荐|隐藏|下一节/);
    start.insertAdjacentHTML("afterend", "<details><summary>展开</summary>隐去</details>");
    const next = read();
    assert.equal(next.complete, false);
    assert.equal(next.reading.folded, true);
    assert.doesNotMatch(JSON.stringify(next), /隐去/);
  } finally {
    w.close();
  }
});

Deno.test("原页回到指定节点，节点替换后退回进入前锚点，锚点消失恢复坐标（滚动几何夹具）", async () => {
  const w = documentCase('<article><p>起点</p><h2 id="a">目标</h2>' + longBody + "</article>");
  try {
    const first = w.document.querySelector("p"), target = w.document.querySelector("h2");
    let top = 80, scroll;
    w.document.elementFromPoint = () => first;
    first.getBoundingClientRect = () => ({ top });
    w.scrollTo = (opts) => scroll = opts;
    Object.assign(w, { scrollY: 100, scrollX: 4 });
    const restore = w.BrowserToolboxPageSourceRead.returnPoint(), positions = new Map();
    const result = await readPage(w, positions);
    const position = positions.get(result.snapshot.blocks.find((b) => b.kind === "heading").id);
    target.scrollIntoView = (opts) => scroll = opts;
    assert.equal(restore(position.deref()).located, true);
    assert.equal(scroll.block, "center");
    target.replaceWith(target.cloneNode(true));
    w.scrollY = 400;
    top = -200;
    assert.equal(restore(position.deref()).located, false);
    assert.equal(scroll.top, 120);
    first.remove();
    restore();
    assert.equal(scroll.top, 100);
    assert.equal(scroll.left, 4);
  } finally {
    w.close();
  }
});
Deno.test("章节分片经后台 handle 和 attach 返回同一完整性及原址，拒绝越界块（标签和注入端夹具）", async () => {
  const { service, sender, ref, tab, owner } = authority();
  const w = documentCase(
    '<article><p class="author">全页署名</p><time>2024</time><h2 id="outside">前文</h2><a name="查询"></a><h2>选中章节</h2><details>隐藏</details><h4 id="sub">子标题</h4><h2 id="other">后文</h2></article>',
    "https://example.test/?lang=zh#old",
  );
  const old = globalThis.BrowserToolboxI18n;
  try {
    ref.url = tab.url = w.location.href;
    const raw = w.BrowserToolboxPageSourceRead.chapter(
      w.document.querySelectorAll("h2")[1],
      new Map(),
    );
    const bytes = encode(raw);
    let current = owner;
    service.api.tabs.update = (id) => current = id === owner.id ? owner : tab;
    service.api.tabs.query = () => [current];
    service.capture.execute = () => {};
    globalThis.BrowserToolboxI18n = { pageMessages: () => ({}) };
    service.invoke = (_ref, op, { seq }) => {
      if (op === "status") return { authorized: true, chapter: true };
      if (op === "read") return { size: bytes.length };
      if (op === "part") return base64(bytes.slice(seq * CHUNK, (seq + 1) * CHUNK));
      assert.ok(["begin", "outline", "retain", "clear", "close"].includes(op), op);
      return true;
    };
    remember(service.candidates, "candidate", { ref, owner: "1:doc", toolId: "page.outline" });
    const call = (m) => service.handle(sender, m, new AbortController().signal);
    const result = await call({
      toolId: "page.outline",
      op: "request",
      scope: "outline",
      sourceId: "candidate",
    });
    assert.deepEqual(result.snapshot, structuredClone(raw.snapshot));
    assert.equal(result.reading.folded, true);
    assert.equal(result.complete, false);
    assert.equal(result.chapterUrl, "https://example.test/?lang=zh#" + encodeURIComponent("查询"));
    assert.doesNotMatch(JSON.stringify(result), /全页署名|2024|outside|other|隐藏|后文|前文/);
    assert.equal(current, owner);
    const sourceId = result.sourceId, toolId = "page.read";
    const attached = await call({
      op: "attach",
      toolId,
      sourceId,
      digest: await snapshotDigest(result.snapshot),
    });
    const { snapshot, blockId, ...info } = result;
    assert.deepEqual(attached, info);
    assert.equal(snapshot.blocks[0].id, blockId);
    await assert.rejects(call({ op: "locate", sourceId, toolId, blockId: 999 }));
    assert.equal(current, owner);
  } finally {
    w.close();
    if (old === undefined) delete globalThis.BrowserToolboxI18n;
    else globalThis.BrowserToolboxI18n = old;
  }
});
Deno.test("异步交付前新增隐藏命名冲突或换节点拒绝过时地址，再读可恢复", async () => {
  const w = documentCase("<article><h2 id='a'>标题</h2>" + longBody + "</article>");
  try {
    const pending = readPage(w);
    w.document.body.insertAdjacentHTML("beforeend", '<a hidden name="a"></a>');
    await assert.rejects(pending, { code: "SOURCE_CHANGED" });
    assert.equal((await readPage(w)).reading.anchors, undefined);
    w.document.querySelector("a").remove();
    const again = readPage(w), h = w.document.querySelector("h2");
    h.replaceWith(h.cloneNode(true));
    await assert.rejects(again, { code: "SOURCE_CHANGED" });
    assert.ok((await readPage(w)).reading.anchors);
  } finally {
    w.close();
  }
});
Deno.test("正文明确展开按钮、截断标记与低可信判断，隐私标题不补造", async () => {
  const w = documentCase(
    '<article><h2 id="valid">标题</h2>' + longBody + "<button>展开全文</button></article>",
  );
  try {
    w.document.title = "token=private";
    const result = await readPage(w);
    assert.equal(result.snapshot.title, undefined);
    assert.equal(result.reading.folded, true);
    const root = w.document.querySelector("h2"),
      chapter = w.BrowserToolboxPageSourceRead.chapter(root, new Map());
    assert.equal(chapter.chapterTitle, undefined);
    assert.equal(
      readingInfo(JSON.parse(JSON.stringify(chapter)), "outline", w.location.href).complete,
      false,
    );
    w.document.querySelector("button").hidden = true;
    assert.equal((await readPage(w)).complete, true);
    root.nextElementSibling.dataset.truncated = "true";
    assert.equal((await readPage(w)).complete, false);
    delete root.nextElementSibling.dataset.truncated;
    root.nextElementSibling.textContent = "短";
    const weak = JSON.parse(JSON.stringify(await readPage(w)));
    assert.equal(
      readingInfo({ ...weak, complete: true, fullPage: true }, "page", w.location.href).fullPage,
      false,
    );
  } finally {
    w.close();
  }
});
Deno.test("空标题及隐藏标题不切断跨级章节，命名冲突仅影响共享地址", () => {
  const w = documentCase(
    '<article><h2 id="a">选择</h2><h2><span hidden>隐</span></h2><h6>正文</h6><p>要保留</p><h2>下一节</h2><p>不可带出</p><a hidden name="a"></a></article>',
  );
  try {
    const read = w.BrowserToolboxPageSourceRead,
      positions = new Map(),
      root = w.document.getElementById("a");
    const result = read.chapter(root, positions);
    assert.equal(result.chapterUrl, undefined);
    assert.equal(positions.get(result.blockId).deref(), root);
    assert.match(JSON.stringify(result.snapshot), /要保留/);
    assert.doesNotMatch(JSON.stringify(result.snapshot), /不可带出|下一节/);
  } finally {
    w.close();
  }
});
Deno.test("范围外的可见署名、作者链接及未知日期不会补成正文来源", async () => {
  const w = documentCase(
    '<header><span class="author">外部</span></header><article><time datetime="2024-01-01">昨天</time><h2 id="a">章节</h2>' +
      longBody + "</article>",
  );
  try {
    const page = await readPage(w);
    assert.equal(page.reading.author, undefined);
    assert.equal(page.reading.date, undefined);
    const root = w.document.querySelector("h2"),
      chapter = w.BrowserToolboxPageSourceRead.chapter(root, new Map());
    const parsed = JSON.parse(JSON.stringify(chapter));
    for (const patch of [{ author: "外部" }, { date: "2024-01-01" }]) {
      assert.throws(() =>
        readingInfo(
          { ...parsed, reading: { ...parsed.reading, ...patch } },
          "outline",
          w.location.href,
        )
      );
    }
  } finally {
    w.close();
  }
});

const orderViewport = {
  width: 1440,
  height: 900,
  viewWidth: 1440,
  viewHeight: 900,
  dpr: 1,
  x: 0,
  y: 0,
  total: 900,
  region: { x: 160, y: 110, width: 1120, height: 680 },
};
for (const scope of ["region", "visible", "full"]) {
  Deno.test(`截图 ${scope} 拒绝真实错配尺寸、微小偏斜和等比异帧`, () => {
    // dpr=1 容差放宽为 3px（兼容缩放取整），故边界样例从 901 调整为 904。
    for (const [w, h] of [[1440, 957], [1800, 1125], [1440, 910], [1440, 904]]) {
      assert.throws(
        () => placement(orderViewport, w, h, scope),
        { code: "SOURCE_CHANGED" },
        `${w}×${h}`,
      );
    }
  });
}
Deno.test("19 取色不能把 957 行的原生画面当成 900 行的模拟视口", () => {
  const native = { ...orderViewport, height: 957, viewHeight: 957, total: 957 };
  assert.throws(() => placement(orderViewport, 1440, 957, "visible"), { code: "SOURCE_CHANGED" });
  const { x, y, w, h } = placement(native, 1440, 957, "visible");
  assert.deepEqual([x, y, w, h], [0, 0, 1440, 957]);
});
Deno.test("截图按实帧裁剪，125% 不二次缩放，长页扣除滚动条", () => {
  for (const dpr of [1, 1.25, 2]) {
    const m = { ...orderViewport, dpr };
    const p = placement(m, 1440 * dpr, 900 * dpr, "region");
    assert.deepEqual(
      [p.x, p.y, p.w, p.h],
      dpr === 1.25 ? [200, 137, 1400, 851] : [160, 110, 1120, 680].map((v) => v * dpr),
    );
    const full = placement({ ...m, viewWidth: 1424, total: 14200 }, 1440 * dpr, 900 * dpr, "full");
    assert.deepEqual([full.w, full.total], [1424 * dpr, 14200 * dpr]);
  }
  assert.equal(
    placement({ ...orderViewport, width: 1152, height: 766, dpr: 1.25 }, 1440, 957, "visible").h,
    957,
  );
});
Deno.test("截图事件桩：切回、缩放复原、文档换代、撤权和取消都不恢复旧任务", () => {
  for (const reason of ["切回", "缩放", "导航", "撤权", "取消"]) {
    const { service, owner, ref, listeners } = authority();
    const job = service.job(owner, ref, ref.tabId);
    try {
      const { tabs, permissions, webNavigation } = service.api;
      tabs.onZoomChange.send({ tabId: 8 });
      job.check();
      if (reason === "切回") {
        listeners.switch({ windowId: 3, tabId: 9 });
        listeners.switch({ windowId: 3, tabId: 2 });
      } else if (reason === "缩放") {
        for (const newZoomFactor of [1.25, 1]) tabs.onZoomChange.send({ tabId: 2, newZoomFactor });
      } else if (reason === "导航") webNavigation.onCommitted.send({ tabId: 2, frameId: 0 });
      else if (reason === "撤权") permissions.onRemoved.send();
      else job.abort("CANCELLED");
      const code = reason === "撤权"
        ? "RESTRICTED_PAGE"
        : reason === "取消"
        ? "CANCELLED"
        : "SOURCE_CHANGED";
      assert.throws(job.check, { code });
      job.abort("TIMEOUT");
      assert.throws(job.check, { code });
    } finally {
      job.close();
    }
    assert.equal(service.tasks.size, 0);
  }
});
Deno.test("原页截图 jsdom：重复开始不覆盖确认，取消后恢复焦点，新任务仍须本人确认", async () => {
  const w = documentCase("<button>原入口</button>");
  try {
    const doc = w.document, focus = doc.querySelector("button");
    Object.defineProperty(doc, "scrollingElement", { value: doc.documentElement });
    focus.focus();
    const session = w.BrowserToolboxPageSourceSession;
    const data = {
      key: "one",
      scope: "region",
      action: "Capture",
      url: w.location.href,
      messages: {},
      until: Date.now() + 5000,
    };
    for (const key of ["one", "two"]) {
      data.key = key;
      assert.ok((await session("begin", data)).ok);
      const host = doc.activeElement;
      assert.notEqual(host, focus);
      assert.equal((await session("begin", { ...data, key: "other" })).code, "BUSY");
      assert.equal(doc.activeElement, host);
      assert.equal((await session("status", data)).value.authorized, false);
      assert.equal((await session("measure", data)).code, "RESTRICTED_PAGE");
      await session("close", data);
      assert.equal((await session("status", data)).code, "CANCELLED");
      assert.equal(doc.activeElement, focus);
      assert.equal(host.isConnected, false);
    }
  } finally {
    w.close();
  }
});

Deno.test("截图区域和可见部分在测量后滚动必须停止，不能抓取新位置", async () => {
  for (const scope of ["region", "visible"]) {
    let calls = 0;
    await assert.rejects(
      captureScreen({
        api: {
          tabs: {
            captureVisibleTab: () => {
              calls++;
              throw new Error("不应抓帧");
            },
          },
        },
        ref: { windowId: 3 },
        scope,
        call: (op) => ({ ...orderViewport, total: 14200, y: op === "measure" ? 173 : 190 }),
        verify: () => {},
      }),
      { code: "SOURCE_CHANGED" },
    );
    assert.equal(calls, 0);
  }
});
Deno.test("截图采集中途撤销或切页，返回帧不能解码或交付（事件与 API 桩）", async () => {
  for (const reason of ["CANCELLED", "SOURCE_CHANGED", "RESTRICTED_PAGE"]) {
    const { service, owner, ref, listeners } = authority();
    const job = service.job(owner, ref, ref.tabId);
    const events = [];
    try {
      await assert.rejects(
        captureScreen({
          api: {
            tabs: {
              captureVisibleTab: (id) => {
                assert.equal(id, 3);
                events.push("capture");
                if (reason === "SOURCE_CHANGED") listeners.switch({ windowId: 3, tabId: 9 });
                else if (reason === "RESTRICTED_PAGE") service.api.permissions.onRemoved.send();
                else job.abort("CANCELLED");
                return "不应解码";
              },
            },
          },
          ref,
          scope: "region",
          call: (op) => {
            events.push(op);
            return orderViewport;
          },
          verify: job.check,
        }),
        { code: reason },
      );
      assert.deepEqual(events, ["measure", "move", "hide", "capture"]);
    } finally {
      job.close();
    }
  }
});

Deno.test("预检在原页确认和领取之间到达，两轮均等同一目标且无任何分片或新页", async () => {
  const { service, ref, sender } = authority();
  const bridge = service.exports, frames = [];
  const g = bridge.get(bridge.grant("tables", ref));
  g.port = { postMessage: (m) => frames.push(m) };
  g.ready = true;
  service.verifyPage = () => {};
  const bytes = encode(sample);
  for (const version of [1, 2]) {
    const job = service.job(sender.tab, ref, 2);
    g.reserved = job;
    let confirmed = false, checks = 0, staged;
    job.confirmed = () => confirmed;
    try {
      const prepare = { type: "prepare", version, request: version };
      await bridge.step(g, prepare);
      assert.equal(frames.pop()?.type, "refused");
      confirmed = true;
      const pending = bridge.step(g, prepare);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(frames.length, 0);
      assert.ok(!g.parts && !g.job);
      const result = bridge.pull(g.id, job, () => checks++, (v) => staged = v);
      result.catch(() => {});
      await pending;
      const permit = frames.pop();
      assert.equal(permit?.type, "prepared");
      assert.ok(checks > 0);
      const start = { type: "start", version, size: bytes.length, total: 1, permit: permit.permit };
      await bridge.step(g, start);
      assert.equal(frames.pop().type, "next");
      await bridge.step(g, { type: "part", seq: 0, data: base64(bytes) });
      assert.deepEqual(staged, sample);
      await bridge.step(g, { ...frames.pop(), type: "verified" });
      assert.deepEqual(await result, sample);
      assert.equal(frames.pop().type, "done");
      bridge.release(g, job);
      await assert.rejects(bridge.step(g, start));
      assert.equal(service.incoming.size, 0);
    } finally {
      job.abort("CANCELLED");
      job.close();
    }
  }
});

Deno.test("预检等待注册、确认前点击、撤回、版本变化和端口断线均不出片", async () => {
  const dom = new JSDOM("<button>发送</button>", {
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const w = dom.window, button = w.document.querySelector("button"), sent = [];
  const port = {
    onMessage: eventSet(),
    onDisconnect: eventSet(),
    postMessage: (m) => sent.push(m),
    disconnect() {},
  };
  w.chrome = { runtime: { connect: () => port } };
  w.TextEncoder = TextEncoder;
  w.Uint8Array = Uint8Array;
  let click;
  button.addEventListener = (_, fn) => click = fn;
  const c = new w.AbortController(), signal = c.signal;
  try {
    runInContext(
      await Deno.readTextFile("content_scripts/browser_toolbox/page_actions/tool_page_source_export.js"),
      dom.getInternalVMContext(),
    );
    const bridge = w.BrowserToolboxPageSourceExport;
    assert.ok(bridge.bind("images", "grant"));
    assert.ok(bridge.register("images", { button, signal }));
    const begin = () => {
      click({ isTrusted: true });
      return bridge.prepare("images", 1);
    };
    const pending = begin();
    assert.equal(sent.length, 1);
    await assert.rejects(begin());
    port.onMessage.send({ type: "ready", route: 0 });
    assert.equal(sent.at(-1).type, "prepare");
    port.onMessage.send({ type: "prepared", request: 1, permit: "a" });
    assert.equal(await pending, "a");
    await assert.rejects(
      bridge.send("images", Uint8Array.of(1), {
        signal,
        valid: () => true,
        version: 2,
        permit: "a",
      }),
    );
    port.onMessage.send({ type: "route", route: 1, key: "key" });
    w.BrowserToolboxPageSourceSession = () => ({ ok: true, value: { authorized: false } });
    const premature = begin();
    await Promise.resolve();
    port.onMessage.send({ type: "refused", request: 2 });
    await assert.rejects(premature);
    assert.equal(sent.length, 2);
    w.BrowserToolboxPageSourceSession = () => ({ ok: true, value: { authorized: true } });
    const cancelled = begin();
    port.onMessage.send({ type: "route", route: 2 });
    await assert.rejects(cancelled);
    const lost = begin();
    port.onDisconnect.send();
    await assert.rejects(lost);
    assert.ok(!sent.some((m) => ["start", "part"].includes(m.type)));
  } finally {
    c.abort();
    w.close();
  }
});

Deno.test("预检后换源撤回，目标结束等待，原面板可重新选择且迟到的许可不能直发", async () => {
  const { service, ref, sender } = authority();
  service.verifyPage = () => {};
  const b = service.exports, g = b.get(b.grant("images", ref)), frames = [];
  g.port = { postMessage: (m) => frames.push(m) };
  g.ready = true;
  g.route = 1;
  const job = g.reserved = service.job(sender.tab, ref, 2);
  const pending = b.pull(g.id, job, () => {});
  const failed = assert.rejects(pending, { code: "SOURCE_CHANGED" });
  try {
    await b.step(g, { type: "prepare", request: 1, version: 1, route: 1 });
    const { permit } = frames.pop();
    assert.ok(permit);
    await b.step(g, { type: "withdraw", permit });
    await failed;
    b.release(g, job);
    assert.equal(b.find("images", ref), g.id);
    await b.step(g, { type: "prepare", request: 2, version: 1, route: 1 });
    assert.equal(frames.at(-1).type, "refused");
    await assert.rejects(b.step(g, { type: "start", version: 1, permit, size: 1, total: 1 }));
    assert.ok(!g.job && !g.parts && !service.incoming.size);
  } finally {
    job.abort("SOURCE_CHANGED");
    job.close();
    await failed;
  }
});

// 真面板、内容端、后台预检和领取；标签、可信事件、画布、授权状态与端口传输为夹具。
Deno.test("预检联测：勾选不发送，两轮确认后立即点，后台未收到确认前不编码，回原目标", async () => {
  const { service, ref, tab, owner, sender, listeners } = authority(),
    old = globalThis.BrowserToolboxI18n;
  const dom = new JSDOM('<img src="/test.png">', {
    url: tab.url,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const w = dom.window,
    doc = w.document,
    c = new w.AbortController(),
    host = doc.createElement("div");
  doc.documentElement.append(host);
  const root = host.attachShadow({ mode: "closed" });
  let active = tab, count = 0, authorized = false, first, polled, click, capture, port;
  const switchTo = (id) => {
    active = id === tab.id ? tab : owner;
    tab.active = active === tab;
    owner.active = active === owner;
    listeners.switch({ windowId: 3, tabId: id });
  };
  const png = Uint8Array.fromBase64(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  );
  const controller = new AbortController();
  try {
    globalThis.BrowserToolboxI18n = { pageMessages: () => ({}) };
    service.api.tabs.query = () => [active];
    service.api.tabs.update = switchTo;
    service.bind = () => ref;
    service.capture.execute = () => true;
    service.invoke = async (_ref, op) => {
      if (op === "status" && first) {
        const waiting = first;
        first = null;
        polled.resolve();
        return await waiting.promise;
      }
      return { authorized };
    };
    w.BrowserToolboxPageSourceSession = () => ({ ok: true, value: { authorized } });
    w.chrome = {
      runtime: {
        connect: ({ name }) =>
          port = pair(service, { ...sender, tab, url: ref.url, documentId: ref.documentId }, name),
      },
    };
    w.Uint8Array = Uint8Array;
    Object.defineProperties(doc.images[0], {
      complete: { value: true },
      naturalWidth: { value: 1 },
      naturalHeight: { value: 1 },
    });
    w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, getImageData() {} });
    w.HTMLCanvasElement.prototype.toBlob = (done) => {
      count++;
      done(new Blob([png], { type: "image/png" }));
    };
    const listen = w.HTMLButtonElement.prototype.addEventListener;
    w.HTMLButtonElement.prototype.addEventListener = function (name, fn, opts) {
      if (this.id === "page-images-send" && name === "click") {
        if (opts.capture) capture = fn;
        else click = fn;
      }
      listen.call(this, name, fn, opts);
    };
    for (const file of ["tool_page_source_export", "page_images"]) {
      runInContext(
        await Deno.readTextFile("content_scripts/browser_toolbox/page_actions/" + file + ".js"),
        dom.getInternalVMContext(),
      );
    }
    const transfer = w.BrowserToolboxPageSourceExport;
    const grant = service.grantExport("images", ref), g = service.grants.get(grant);
    transfer.bind("images", grant);
    w.BrowserToolboxPageImages.open({
      root,
      host,
      message: (k) => k,
      signal: c.signal,
      close: () => c.abort(),
      transfer,
    });
    root.querySelector("#page-images-grid input").click();
    const button = root.querySelector("#page-images-send");
    const send = () => {
      const e = { currentTarget: button, isTrusted: true };
      capture(e);
      return click(e);
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    await tick();
    assert.ok(g.ready && !button.disabled);
    assert.equal(count, 0);
    for (let i = 0; i < 2; i++) {
      switchTo(owner.id);
      const sourceId = "chosen" + i;
      remember(service.candidates, sourceId, {
        owner: "1:doc",
        ref,
        toolId: "image.compress",
        grant,
      });
      authorized = false;
      const wait = first = Promise.withResolvers();
      polled = Promise.withResolvers();
      let staged;
      const result = service.handle(
        sender,
        { op: "pull", sourceId, toolId: "image.compress" },
        controller.signal,
        null,
        (v) => staged = v,
      );
      result.catch(() => {});
      await Promise.race([polled.promise, result]);
      assert.ok(g.reserved && !g.pull);
      await send();
      assert.equal(count, i);
      assert.equal(root.querySelector("#page-images-status").textContent, "pageActionSendFailed");
      authorized = true;
      const sending = send();
      await tick();
      assert.ok(g.waiting && !staged && !g.parts);
      assert.equal(count, i);
      wait.resolve({ authorized: true });
      await Promise.all([result, sending]);
      assert.deepEqual(staged.bytes, png);
      assert.equal(count, i + 1);
      assert.equal(active, owner);
      await assert.rejects(
        service.handle(
          sender,
          { op: "pull", sourceId, toolId: "image.compress" },
          controller.signal,
        ),
        { code: "TRANSFER_EXPIRED" },
      );
      assert.equal(root.querySelector("#page-images-status").textContent, "pageActionStarted");
      assert.equal(service.exports.find("images", ref), grant);
      assert.equal(service.incoming.size, 0);
    }
  } finally {
    controller.abort();
    c.abort();
    port?.disconnect();
    w.close();
    if (old === undefined) delete globalThis.BrowserToolboxI18n;
    else globalThis.BrowserToolboxI18n = old;
  }
});

for (const reason of ["取消", "到期", "撤权", "切页", "停用", "断线"]) {
  Deno.test("预检等待中" + reason + "不会转直发或索取分片", async () => {
    const { service, ref, tab, sender, disable, listeners } = authority();
    const bridge = service.exports, g = bridge.get(bridge.grant("images", ref)), frames = [];
    const m = { type: "prepare", request: 1, version: 1, route: 0 };
    assert.equal(bridge.find("images", ref), null);
    await assert.rejects(bridge.step(g, m));
    service.api.tabs.query = () => [tab];
    service.bind = () => ref;
    const port = pair(
      service,
      { ...sender, tab, url: ref.url, documentId: ref.documentId },
      "BrowserToolbox.toolPageSource.v1",
    );
    port.onMessage.addListener((f) => frames.push(f.type));
    port.postMessage({ op: "register", action: "images", grant: g.id });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    await tick();
    assert.deepEqual(frames, ["ready"]);
    const job = g.reserved = service.job(sender.tab, ref, 2);
    job.confirmed = () => true;
    job.signal.addEventListener("abort", () => bridge.release(g, job));
    try {
      assert.equal(bridge.find("images", ref), null);
      port.postMessage(m);
      await tick();
      assert.ok(g.waiting);
      if (reason === "取消") job.abort("CANCELLED");
      if (reason === "到期") {
        g.expires = 0;
        assert.throws(() => bridge.get(g.id));
      }
      if (reason === "撤权") service.api.permissions.onRemoved.send({});
      if (reason === "切页") listeners.switch({ windowId: 3, tabId: 4 });
      if (reason === "停用") {
        disable();
        const waiting = bridge.pull(g.id, job, job.check);
        await tick();
        job.abort("TOOLS_DISABLED");
        await assert.rejects(waiting);
      }
      if (reason === "断线") port.disconnect();
      await tick();
      assert.ok(!g.waiting && !g.permit && !g.parts && !g.job);
      assert.ok(!frames.some((f) => ["prepared", "next", "done"].includes(f)));
      assert.equal(service.incoming.size, 0);
      if (reason === "取消") assert.equal(bridge.find("images", ref), g.id);
    } finally {
      port.disconnect();
      job.close();
    }
  });
}

// 标签和像素使用夹具，排队与互斥使用 Deno 原生 Web Locks。
Deno.test("18、19 原页确认后才进入同一图像锁，排队撤销、权限丢失与缺锁均不取帧", async () => {
  const name = "BrowserToolbox.studio.image";
  const oldLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  const old = globalThis.BrowserToolboxI18n;
  const canvas = globalThis.OffscreenCanvas, bitmap = globalThis.createImageBitmap;
  const locks = navigator.locks;
  const state = async () => {
    const { held, pending } = await locks.query();
    return [held, pending].map((items) => items.filter((x) => x.name === name).length);
  };
  try {
    globalThis.BrowserToolboxI18n = { pageMessages: () => ({}) };
    globalThis.OffscreenCanvas = Plane;
    globalThis.createImageBitmap = () => new Plane(2, 2);
    for (const mode of ["拒绝", "取消", "撤权", "切页", "停止", "停用", "成功", "锁拒绝", "缺锁"]) {
      const { service, sender, tab, ref, owner, disable, listeners } = authority();
      const toolId = mode === "成功" ? "color.pick" : "page.capture";
      const sourceId = "screen";
      remember(service.candidates, sourceId, { owner: "1:doc", ref, toolId });
      const c = new AbortController();
      let current = owner, frames = 0, started = false, closed = false, authorized = false;
      const api = service.api;
      api.tabs.query = () => [current];
      api.tabs.update = (id) => current = id === owner.id ? owner : tab;
      api.permissions.contains = ({ origins }) => origins[0] === "<all_urls>" && mode !== "拒绝";
      api.tabs.captureVisibleTab = async () => {
        frames++;
        assert.deepEqual(await state(), [1, 0]);
        const bytes = new Uint8Array(33);
        bytes.set([
          137,
          80,
          78,
          71,
          13,
          10,
          26,
          10,
          0,
          0,
          0,
          13,
          73,
          72,
          68,
          82,
          0,
          0,
          0,
          2,
          0,
          0,
          0,
          2,
        ]);
        return "data:image/png;base64," + base64(bytes);
      };
      service.capture.execute = () => {};
      service.invoke = async (_ref, op) => {
        if (op === "begin") started = true;
        if (op === "close") closed = true;
        if (op === "status") {
          if (!authorized) {
            assert.deepEqual(await state(), [0, 0]);
            authorized = true;
          } else if (mode === "停止") throw Object.assign(new Error(), { code: "CANCELLED" });
          return { authorized };
        }
        return { width: 2, height: 2, x: 0, y: 0, dpr: 1 };
      };
      const start = () =>
        service.handle(sender, { toolId, op: "request", scope: "visible", sourceId }, c.signal);
      if (mode === "缺锁") {
        Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
      }
      if (mode === "锁拒绝") {
        Object.defineProperty(navigator, "locks", {
          configurable: true,
          value: { request: () => Promise.reject(new DOMException("", "SecurityError")) },
        });
      }
      if (mode === "拒绝" || mode === "缺锁" || mode === "锁拒绝") {
        await assert.rejects(start(), {
          code: mode === "拒绝" ? "RESTRICTED_PAGE" : "IMAGE_LOCK_UNAVAILABLE",
        });
      } else {
        const invoke = service.invoke;
        const ready = Promise.withResolvers(), allow = Promise.withResolvers();
        service.invoke = async (...args) => {
          const first = args[1] === "status" && !authorized;
          const result = await invoke(...args);
          if (first) {
            ready.resolve();
            await allow.promise;
          }
          return result;
        };
        const pending = start();
        await Promise.race([ready.promise, pending]);
        await locks.request(name, async () => {
          allow.resolve();
          for (let i = 0; i < 50 && (await state())[1] === 0; i++) {
            await new Promise((r) => setTimeout(r, 2));
          }
          assert.deepEqual(await state(), [1, 1]);
          assert.equal(frames, 0);
          if (mode === "成功") return;
          const code =
            { 撤权: "RESTRICTED_PAGE", 切页: "SOURCE_CHANGED", 停用: "TOOLS_DISABLED" }[mode] ||
            "CANCELLED";
          const rejected = assert.rejects(pending, { code });
          if (mode === "取消") c.abort();
          if (mode === "撤权") api.permissions.onRemoved.send();
          if (mode === "切页") listeners.switch({ windowId: 3, tabId: 4 });
          if (mode === "停用") disable();
          await rejected;
        });
        if (mode === "成功") assert.equal((await pending).meta.complete, true);
      }
      assert.equal(frames, mode === "成功" ? 1 : 0);
      assert.equal(started, closed);
      assert.equal(service.tasks.size, 0);
      assert.deepEqual(await state(), [0, 0]);
    }
  } finally {
    if (oldLocks) Object.defineProperty(navigator, "locks", oldLocks);
    else delete navigator.locks;
    if (old === undefined) delete globalThis.BrowserToolboxI18n;
    else globalThis.BrowserToolboxI18n = old;
    globalThis.OffscreenCanvas = canvas;
    globalThis.createImageBitmap = bitmap;
  }
});

// 覆盖 MV3 Service Worker 重启场景下的 sendMessage 唤醒顺序、取消与回落。
Deno.test("sendMessage 存在时先完成 toolStatus 唤醒，再调用 connect 并发送业务首帧", async () => {
  const { service, sender } = authority(), old = globalThis.chrome;
  const order = [], wakeMessages = [];
  const wakeGate = Promise.withResolvers();
  let connectCount = 0;
  service.handle = (_sender, m) => {
    order.push("frame:" + m.toolId + ":" + m.op);
    return [{ sourceId: "tab-1", title: "示例", url: "https://example.test/" }];
  };
  globalThis.chrome = {
    runtime: {
      sendMessage(msg) {
        order.push("wake:start");
        wakeMessages.push(msg);
        return wakeGate.promise;
      },
      connect({ name }) {
        connectCount++;
        order.push("connect");
        return pair(service, sender, name);
      },
    },
  };
  const source = createPageSource({ toolId: "page.read" });
  try {
    const pending = source.list();
    // 唤醒未完成前不得建立长连接。
    assert.deepEqual(wakeMessages, [{
      handler: "browserToolbox.toolStatus",
      toolId: "page.read",
    }]);
    assert.equal(connectCount, 0);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(connectCount, 0);
    order.push("wake:done");
    wakeGate.resolve({ ok: true });
    const items = await pending;
    assert.equal(items.length, 1);
    assert.equal(connectCount, 1);
    assert.deepEqual(order, ["wake:start", "wake:done", "connect", "frame:page.read:list"]);
  } finally {
    source.dispose();
    if (old) globalThis.chrome = old;
    else delete globalThis.chrome;
  }
});

Deno.test("唤醒期间触发 signal.abort() 时以 CANCELLED 拒绝且不调用 connect", async () => {
  const old = globalThis.chrome;
  const wakeGate = Promise.withResolvers();
  let connectCount = 0, wakeCount = 0;
  globalThis.chrome = {
    runtime: {
      sendMessage() {
        wakeCount++;
        return wakeGate.promise;
      },
      connect() {
        connectCount++;
        throw new Error("should not connect after abort");
      },
    },
  };
  const controller = new AbortController();
  const source = createPageSource({ toolId: "table.compare" });
  try {
    const pending = source.list({ signal: controller.signal });
    assert.equal(wakeCount, 1);
    controller.abort();
    await assert.rejects(pending, { code: "CANCELLED" });
    // 即使唤醒 Promise 事后 resolve，也不能再调用 connect。
    wakeGate.resolve({ ok: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(connectCount, 0);
  } finally {
    source.dispose();
    if (old) globalThis.chrome = old;
    else delete globalThis.chrome;
  }
});

Deno.test("sendMessage 返回 rejected Promise 时仍正常回落到 connect 并完成通信", async () => {
  const { service, sender } = authority(), old = globalThis.chrome;
  let wakeCount = 0, connectCount = 0;
  service.handle = (_sender, m) => {
    assert.equal(m.toolId, "page.read");
    assert.equal(m.op, "list");
    return [{ sourceId: "tab-2", title: "回落", url: "https://example.test/2" }];
  };
  globalThis.chrome = {
    runtime: {
      sendMessage() {
        wakeCount++;
        return Promise.reject(new Error("Could not establish connection."));
      },
      connect({ name }) {
        connectCount++;
        return pair(service, sender, name);
      },
    },
  };
  const source = createPageSource({ toolId: "page.read" });
  try {
    const items = await source.list();
    assert.equal(wakeCount, 1);
    assert.equal(connectCount, 1);
    assert.deepEqual(items, [{ sourceId: "tab-2", title: "回落", url: "https://example.test/2" }]);
  } finally {
    source.dispose();
    if (old) globalThis.chrome = old;
    else delete globalThis.chrome;
  }
});
