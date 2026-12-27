// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../lib/browser_toolbox/tools/zip.js";
import "../../content_scripts/browser_toolbox/page_images.js";

const tool = globalThis.BrowserToolboxPageImages;
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const pngBlob = () => new Blob([png], { type: "image/png" });

// 本地合成页面只模拟已解码图片的状态和浏览器画布边界，不加载资源或使用真实剪贴板。
function fixture() {
  const { window: w } = new JSDOM("<!doctype html><body></body>", {
    url: "https://example.test/article?session=source-marker",
    pretendToBeVisual: true,
  });
  const doc = w.document;
  const host = doc.createElement("div");
  const shadow = host.attachShadow({ mode: "closed" });
  const root = doc.createElement("main");
  shadow.append(root);
  doc.documentElement.append(host);
  const controller = new w.AbortController();
  const calls = {
    drawn: [],
    probes: [],
    encoded: [],
    downloads: [],
    blobs: [],
    revoked: [],
    copied: [],
  };
  const close = () => {
    controller.abort();
    host.remove();
  };
  const message = (key, values = {}) => {
    assert.match(key, /^pageImages/);
    return [key, ...Object.entries(values).map(([k, v]) => k + "=" + v)].join(" ");
  };
  const context = { host, root, message, close, signal: controller.signal };
  const byId = (key) => root.querySelector("#page-images-" + key);
  const choices = () => [...byId("grid").querySelectorAll("input")];
  const set = (key, value) => {
    byId(key).value = value;
    byId(key).dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  const models = new Map();
  function add(path, fields = {}) {
    const image = doc.createElement("img");
    const model = {
      width: 640,
      height: 480,
      source: new URL(path, doc.location.href).href,
      complete: true,
      ...fields,
    };
    models.set(image, model);
    Object.defineProperties(image, {
      complete: { get: () => model.complete },
      naturalWidth: { get: () => model.width },
      naturalHeight: { get: () => model.height },
      currentSrc: { get: () => model.source },
      src: { get: () => "https://example.test/unused-fallback.png" },
      crossOrigin: { get: () => model.cors || null },
    });
    image.alt = "sensitive-alt-marker";
    doc.body.append(image);
    return image;
  }

  const canvas = w.HTMLCanvasElement.prototype;
  canvas.getContext = function (type) {
    assert.equal(type, "2d");
    return {
      drawImage: (image, x, y, width, height) => {
        assert.ok(models.has(image));
        assert.equal(x + y, 0);
        this.model = models.get(image);
        if (this.model.drawError) throw new Error("DRAW");
        if (width === 1 && height === 1) calls.probes.push({ image, canvas: this });
        else calls.drawn.push({ image, width, height });
      },
      getImageData: () => {
        if (this.model.tainted) throw new w.DOMException("blocked", "SecurityError");
      },
    };
  };
  canvas.toBlob = function (callback, type) {
    calls.encoded.push({ canvas: this, width: this.width, height: this.height, type });
    if (this.model.tainted) throw new w.DOMException("blocked", "SecurityError");
    if (this.model.encode) return this.model.encode(callback);
    callback(pngBlob());
  };
  w.URL.createObjectURL = (blob) => {
    calls.blobs.push(blob);
    return "blob:unit/" + calls.blobs.length;
  };
  w.URL.revokeObjectURL = (url) => calls.revoked.push(url);
  w.HTMLAnchorElement.prototype.click = function () {
    calls.downloads.push({ name: this.download, href: this.href, connected: this.isConnected });
  };
  Object.defineProperty(w.navigator, "clipboard", {
    value: { writeText: (text) => calls.copied.push(text) },
  });

  // JSDOM 的原生 click 始终不可信。只在本夹具里截取监听器测试受信分支，
  // 同时保留原事件路径以验证网页合成事件不能触发复制或下载。
  const listeners = new Map();
  const buttons = w.HTMLButtonElement.prototype;
  const listen = buttons.addEventListener;
  buttons.addEventListener = function (type, fn, options) {
    if (type === "click") listeners.set(this, fn);
    listen.call(this, type, fn, options);
  };
  function activate(key, extra = {}) {
    const target = byId(key);
    return listeners.get(target)({ currentTarget: target, isTrusted: true, ...extra });
  }
  return {
    w,
    doc,
    root,
    shadow,
    host,
    add,
    models,
    calls,
    activate,
    byId,
    choices,
    set,
    close,
    open: () => tool.open(context),
    dispose: () => {
      close();
      w.close();
    },
  };
}

function panelTest(name, test) {
  Deno.test(name, async () => {
    const f = fixture();
    try {
      await test(f);
    } finally {
      f.dispose();
    }
  });
}

Deno.test("重复注入图片脚本保持同一入口，注册时不需要页面环境", async () => {
  await import("../../content_scripts/browser_toolbox/page_images.js?second");
  assert.equal(globalThis.BrowserToolboxPageImages, tool);
});

async function readZip(blob) {
  assert.equal(blob.type, "application/zip");
  const buffer = await blob.arrayBuffer();
  const data = new DataView(buffer);
  const result = [];
  let offset = 0;
  while (data.getUint32(offset, true) === 0x04034b50) {
    const size = data.getUint32(offset + 18, true);
    const nameSize = data.getUint16(offset + 26, true);
    const start = offset + 30;
    const path = new TextDecoder().decode(new Uint8Array(buffer, start, nameSize));
    assert.match(path, /^image-\d{3}\.png$/);
    assert.deepEqual(new Uint8Array(buffer, start + nameSize, size), png);
    result.push(path);
    offset = start + nameSize + size;
  }
  assert.equal(data.getUint32(offset, true), 0x02014b50);
  assert.equal(data.getUint16(buffer.byteLength - 12, true), result.length);
  assert.doesNotMatch(new TextDecoder().decode(buffer), /example\.test|secret|source-marker/);
  return result;
}

panelTest("窄屏默认收起，跨断点保留筛选、选择和正在编辑的焦点", (f) => {
  const media = new f.w.EventTarget();
  media.matches = true;
  f.w.matchMedia = (query) => {
    assert.equal(query, "(max-width: 420px)");
    return media;
  };
  f.add("/small.png", { width: 100 });
  f.add("/large.png");
  f.open();
  const toggle = f.byId("toggle"), filters = f.byId("filters");
  assert.equal(toggle.getAttribute("aria-controls"), filters.id);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.ok(!toggle.hidden && filters.hidden);
  toggle.click();
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(filters.hidden, false);
  f.set("width", "200");
  f.choices()[0].click();
  toggle.click();
  assert.ok(filters.hidden);
  media.matches = false;
  media.dispatchEvent(new f.w.Event("change"));
  assert.ok(toggle.hidden && toggle.disabled && !filters.hidden);
  assert.equal(f.byId("width").value, "200");
  assert.equal(f.choices().length, 1);
  assert.ok(f.choices()[0].checked);
  f.byId("width").focus();
  media.matches = true;
  media.dispatchEvent(new f.w.Event("change"));
  assert.ok(!toggle.hidden && !filters.hidden);
  assert.equal(f.shadow.activeElement, f.byId("width"));
});

panelTest("单图 PNG 仅接受可信点击，保留单图 ZIP，不暴露原始路径", async (f) => {
  f.add("/secret.jpg?token=private");
  f.add("/large.png", { width: 8193 });
  f.open();
  assert.ok(f.byId("png").disabled);
  f.choices()[1].click();
  assert.ok(f.byId("png").disabled && !f.byId("copy").disabled);
  f.choices()[0].click();
  assert.ok(f.byId("png").disabled && !f.byId("zip").disabled);
  f.choices()[1].click();
  assert.ok(!f.byId("png").disabled && f.byId("copy").disabled);
  f.byId("png").click();
  await f.activate("png", { defaultPrevented: true });
  assert.equal(f.calls.encoded.length + f.calls.downloads.length, 0);
  await f.activate("png");
  assert.deepEqual(f.calls.downloads, [{
    name: "image-001.png",
    href: "blob:unit/1",
    connected: false,
  }]);
  assert.equal(f.calls.blobs[0].type, "image/png");
  assert.deepEqual(new Uint8Array(await f.calls.blobs[0].arrayBuffer()), png);
  assert.equal(f.byId("status").textContent, "pageImagesPickerPngRequested");
  await f.activate("zip");
  assert.deepEqual(await readZip(f.calls.blobs[1]), ["image-001.png"]);
  assert.deepEqual(f.calls.revoked, ["blob:unit/1"]);
});

panelTest("PNG 编码期间换源或失去像素读取权限均中止下载", async (f) => {
  for (const change of [{ source: "https://example.test/new.png" }, { tainted: true }]) {
    const pending = Promise.withResolvers();
    const image = f.add("/photo.jpg", { encode: pending.resolve });
    f.open();
    f.byId("refresh").click();
    f.choices()[0].click();
    const saving = f.activate("png");
    const finish = await pending.promise;
    assert.ok(f.byId("zip").disabled);
    await f.activate("png");
    Object.assign(f.models.get(image), change);
    finish(pngBlob());
    await saving;
    assert.equal(f.calls.downloads.length + f.calls.blobs.length, 0);
    assert.ok(f.byId("png").disabled);
    image.remove();
  }
});

panelTest("图片面板重复打开只挂载一次，仅读取已加载节点，按实际来源去重", (f) => {
  const first = f.add("/small.jpg", { width: 120, height: 80 });
  f.add("/small.jpg");
  f.add("/hero.webp?token=secret");
  f.add("data:image/png;base64,aGVsbG8=");
  f.add("blob:https://example.test/unit");
  f.add("https://cdn.test/cat.png");
  f.add("https://cdn.test/other.jpg", { cors: "anonymous" });
  f.add("/pending.jpg", { complete: false });
  f.add("/broken.jpg", { width: 0 });
  f.add("file:///folder/private.png");
  f.add("javascript:void(0)");
  f.add("data:text/html,unused");
  assert.deepEqual(Object.keys(tool), ["open"]);
  assert.ok(Object.isFrozen(tool));
  f.open();
  f.open();
  assert.equal(f.host.shadowRoot, null);
  assert.equal(f.root.querySelectorAll("#page-images").length, 1);
  assert.equal(f.choices().length, 6);
  assert.equal(f.root.querySelectorAll("canvas").length, 6);
  assert.equal(f.root.querySelector("img, a, iframe, [src], [srcset], [href]"), null);
  assert.equal(f.doc.querySelector("style"), null);
  assert.doesNotMatch(f.root.innerHTML, /source-marker|sensitive-alt-marker|secret|aGVsbG8=/);
  assert.deepEqual(f.calls.drawn[0], { image: first, width: 120, height: 80 });
  assert.ok(f.calls.drawn.every(({ width, height }) => width <= 256 && height <= 176));
  assert.equal(f.choices()[4].disabled, true);
  assert.match(f.choices()[4].getAttribute("aria-label"), /pageImagesRestricted/);
  assert.equal(f.choices()[5].disabled, false);
  assert.equal(f.calls.encoded.length + f.calls.copied.length + f.calls.blobs.length, 0);
  assert.ok(f.byId("zip").disabled && f.byId("copy").disabled);
  const canvases = [...f.root.querySelectorAll("canvas")];
  f.close();
  assert.equal(f.root.childElementCount, 0);
  assert.ok(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
  f.open();
  assert.equal(f.root.childElementCount, 0);
});

panelTest("尺寸、格式和网站联合筛选，隐藏项撤销选择，重新扫描才纳入新图片", async (f) => {
  f.add("/one.jpg", { width: 200, height: 300 });
  f.add("/two.jpeg", { width: 800, height: 600 });
  f.add("/three.webp", { width: 900, height: 200 });
  f.add("https://cdn.test/four.jpg", { width: 900, height: 900, cors: "anonymous" });
  f.open();
  f.choices()[0].click();
  assert.equal(f.byId("all").indeterminate, true);
  f.byId("all").click();
  assert.ok(f.choices().every((input) => input.checked));
  f.set("width", "700");
  assert.equal(f.choices().length, 3);
  f.set("height", "300");
  assert.equal(f.choices().length, 2);
  f.set("format", "JPEG");
  f.set("site", "example.test");
  assert.equal(f.choices().length, 1);
  f.byId("reset").click();
  assert.deepEqual(f.choices().map((input) => input.checked), [false, true, false, false]);
  await f.activate("copy");
  assert.deepEqual(f.calls.copied, ["https://example.test/two.jpeg"]);
  f.set("height", "-2");
  assert.equal(f.choices().length, 0);
  assert.equal(f.byId("zip").disabled, true);
  f.add("/new.png");
  f.byId("refresh").click();
  assert.equal(f.choices().length, 5);
  assert.ok(f.choices().every((input) => !input.checked));
  f.set("format", "WEBP");
  assert.equal(f.choices().length, 1);
  f.set("height", "1000");
  assert.equal(f.choices().length, 0);
  assert.ok(f.byId("all").disabled);
});

panelTest("分页限制缩略图数量，键盘换页保留选择，全选匹配项覆盖所有页", async (f) => {
  for (let i = 0; i < 14; i++) f.add("/photo-" + i + ".png");
  f.open();
  assert.equal(f.calls.drawn.length, 12);
  assert.equal(f.calls.probes.length, 0);
  f.choices()[0].click();
  f.byId("next").click();
  assert.equal(f.choices().length, 2);
  assert.equal(f.shadow.activeElement, f.choices()[0]);
  f.byId("prev").click();
  assert.equal(f.choices()[0].checked, true);
  f.byId("all").click();
  await f.activate("copy");
  assert.equal(f.calls.copied[0].split("\n").length, 14);
  f.byId("all").click();
  assert.ok(f.byId("zip").disabled);
});

panelTest("未翻页前全选也排除读取受限、绘制失败和已换源项目，翻页不改变导出范围", async (f) => {
  for (let i = 0; i < 12; i++) f.add("/asset-" + i + ".png");
  f.add("/redirect.png", { tainted: true });
  f.add("/bad.png", { drawError: true });
  const replaced = f.add("/replaced.png");
  f.add("/last.png");
  f.open();
  assert.equal(f.calls.drawn.length, 12);
  assert.equal(f.calls.probes.length, 0);
  f.models.get(replaced).source = "https://example.test/other.png";
  f.byId("all").click();
  assert.match(f.byId("summary").textContent, /count=13$/);
  assert.match(f.byId("zip").textContent, /count=13$/);
  assert.match(f.byId("copy").textContent, /count=13$/);
  assert.equal(f.calls.drawn.length, 12);
  assert.equal(f.calls.encoded.length, 0);
  assert.ok(f.calls.probes.every(({ canvas }) => canvas.width === 0 && canvas.height === 0));
  await f.activate("copy");
  await f.activate("zip");
  const names = await readZip(f.calls.blobs[0]);
  assert.equal(names.length, 13);
  assert.equal(names.at(-1), "image-016.png");
  f.byId("next").click();
  assert.deepEqual(f.choices().map((input) => input.disabled), [true, true, true, false]);
  assert.equal(f.byId("all").checked, true);
  await f.activate("copy");
  assert.equal(f.calls.copied.length, 2);
  assert.equal(f.calls.copied[0].split("\n").length, 13);
  assert.doesNotMatch(f.calls.copied[0], /redirect|bad|replaced|other/);
  assert.equal(f.calls.copied[0], f.calls.copied[1]);
});

panelTest("去重优先选用已验证可读的同址节点，保留首个编号和已显示的来源", async (f) => {
  f.add("https://cdn.test/one.png", { tainted: true });
  f.add("/redirect.png", { tainted: true });
  const old = f.add("/normal.png");
  const cors = f.add("https://cdn.test/one.png", { cors: "anonymous", width: 150 });
  const readable = f.add("/redirect.png", { cors: "anonymous", width: 180 });
  f.add("/normal.png", { cors: "anonymous", tainted: true });
  const replacement = f.add("/normal.png");
  f.open();
  assert.deepEqual(f.choices().map((el) => el.disabled), [false, false, false]);
  assert.deepEqual(f.calls.drawn.map(({ image }) => image), [cors, readable, old]);
  f.byId("all").click();
  await f.activate("zip");
  assert.deepEqual(await readZip(f.calls.blobs[0]), [
    "image-001.png",
    "image-002.png",
    "image-003.png",
  ]);
  assert.deepEqual(f.calls.encoded.map((item) => item.width), [150, 180, 640]);
  old.remove();
  await f.activate("copy");
  assert.deepEqual(f.calls.copied, ["https://example.test/redirect.png"]);
  assert.equal(replacement.isConnected, true);
});

panelTest("同址图片在预览后失去读取能力或跨源模式变化，复制和打包前重新核实", async (f) => {
  const blocked = f.add("/first.png");
  const changed = f.add("/second.png");
  f.add("/last.png");
  f.open();
  f.byId("all").click();
  f.models.get(blocked).tainted = true;
  f.models.get(changed).cors = "anonymous";
  await f.activate("copy");
  assert.deepEqual(f.calls.copied, ["https://example.test/last.png"]);
  assert.deepEqual(f.choices().map((input) => input.disabled), [true, true, false]);
  assert.match(f.byId("summary").textContent, /count=1$/);
  await f.activate("zip");
  assert.deepEqual(await readZip(f.calls.blobs[0]), ["image-003.png"]);
});

panelTest("直接打包前重新确认图片可读，已受限的图片不占用编码预算", async (f) => {
  const blocked = f.add("/first.png");
  f.add("/second.png");
  f.open();
  f.byId("all").click();
  f.models.get(blocked).tainted = true;
  await f.activate("zip");
  assert.equal(f.calls.encoded.length, 1);
  assert.deepEqual(await readZip(f.calls.blobs[0]), ["image-002.png"]);
  assert.equal(f.choices()[0].disabled, true);
  assert.match(f.byId("summary").textContent, /count=1$/);
});

panelTest("复制只接受可信手势和安全同源图片，不回显凭据、签名或临时地址", async (f) => {
  f.add("/assets/bird.JPG");
  for (
    const path of [
      "/assets/bird.JPG?token=secret",
      "/assets/bird.JPG?width=50",
      "/img.jpg#/session/secret",
      "/token/sample/a.png",
      "/Access_Token/sample/a.png",
      "/api-key/sample/a.png",
      "/session/sample.png",
      "/foo;sid=sample/pic.png",
      "/%2574oken/sample/a.png",
      "/files/0123456789abcdef01234567890/pic.png",
      "/../secret.png",
      "/callback/code.png",
      "/no-extension",
      "https://user:secret@example.test/img.png",
      "https://example.test:8443/img.png",
      "https://example.test.foreign.test/asset.jpg",
      "http://example.test/img.png",
      "data:image/svg+xml,secret",
      "blob:https://example.test/secret",
    ]
  ) f.add(path, { cors: "anonymous" });
  f.add("/assets/second-image.png");
  f.open();
  f.byId("all").click();
  f.byId("copy").click();
  f.byId("zip").click();
  await f.activate("copy", { defaultPrevented: true });
  await f.activate("zip", { isTrusted: false });
  assert.equal(f.calls.copied.length + f.calls.encoded.length + f.calls.blobs.length, 0);
  await f.activate("copy");
  assert.deepEqual(f.calls.copied, [
    "https://example.test/assets/bird.JPG\nhttps://example.test/assets/second-image.png",
  ]);
  assert.match(f.byId("status").textContent, /pageImagesCopyDone count=2/);
  assert.doesNotMatch(f.root.innerHTML, /secret|assets\/bird|user:|source-marker/);
  f.w.navigator.clipboard.writeText = () => {
    throw new Error("secret");
  };
  await f.activate("copy");
  assert.equal(f.byId("status").textContent, "pageImagesCopyFailed");
  assert.equal(f.byId("copy").disabled, false);
});

panelTest("ZIP 使用共用写入器，仅导出所选可读像素，命名不含原址，及时回收对象网址", async (f) => {
  f.add("/assets/secret.png?secret=test");
  f.add("https://external.test/preview.jpg");
  f.add("/unchecked.png");
  f.add("data:image/gif;base64,secret");
  f.add("https://external.test/cors.jpg", { cors: "anonymous", width: 300, height: 400 });
  f.add("/redirected.png", { tainted: true });
  f.add("/too-large.webp", { width: 9000, height: 2 });
  f.add("/too-many-pixels.jpg?private", { width: 5000, height: 5000 });
  f.add("/draw-error.jpg", { drawError: true });
  f.open();
  assert.deepEqual(f.choices().map((el) => el.disabled), [
    false,
    true,
    false,
    false,
    false,
    true,
    false,
    true,
    true,
  ]);
  assert.match(f.choices()[6].getAttribute("aria-label"), /pageImagesLinkOnly/);
  f.byId("all").click();
  f.choices()[2].click();
  assert.match(f.byId("zip").textContent, /count=3/);
  assert.match(f.byId("copy").textContent, /count=1/);
  await f.activate("zip");
  assert.deepEqual(f.calls.downloads, [{
    name: "images.zip",
    href: "blob:unit/1",
    connected: false,
  }]);
  assert.deepEqual(await readZip(f.calls.blobs[0]), [
    "image-001.png",
    "image-004.png",
    "image-005.png",
  ]);
  assert.deepEqual(f.calls.encoded.map(({ width, height, type }) => [width, height, type]), [
    [640, 480, "image/png"],
    [640, 480, "image/png"],
    [300, 400, "image/png"],
  ]);
  assert.ok(f.calls.encoded.every(({ canvas }) => !canvas.width && !canvas.height));
  assert.match(f.byId("status").textContent, /pageImagesSaved count=3.*pageImagesSkipped count=1/);
  await f.activate("zip");
  assert.deepEqual(f.calls.revoked, ["blob:unit/1"]);
  f.close();
  assert.deepEqual(f.calls.revoked, ["blob:unit/1", "blob:unit/2"]);
});

panelTest("选中后节点移除、换源、尺寸变化或失去加载状态，复制和下载均只处理有效项", async (f) => {
  const removed = f.add("/one.png");
  const changed = f.add("/two.png");
  const resized = f.add("/three.png");
  const pending = f.add("/four.png");
  f.add("/five.png");
  f.open();
  f.byId("all").click();
  removed.remove();
  f.models.get(changed).source = "https://example.test/substitute.png";
  f.models.get(resized).width++;
  f.models.get(pending).complete = false;
  await f.activate("copy");
  assert.deepEqual(f.calls.copied, ["https://example.test/five.png"]);
  await f.activate("zip");
  assert.equal(f.calls.encoded.length, 1);
  assert.deepEqual(await readZip(f.calls.blobs[0]), ["image-005.png"]);
});

panelTest("后续图片异步编码时前项换源，整批写入前重新核实，重复点击不重复执行", async (f) => {
  const second = Promise.withResolvers();
  const first = f.add("/first.webp");
  f.add("/second.gif", { encode: second.resolve });
  f.open();
  f.byId("all").click();
  const pending = f.activate("zip");
  const finish = await second.promise;
  assert.equal(f.byId("zip").getAttribute("aria-disabled"), "true");
  assert.equal(f.byId("copy").disabled, true);
  await f.activate("zip");
  await f.activate("copy");
  assert.equal(f.calls.encoded.length, 2);
  assert.equal(f.calls.copied.length, 0);
  f.models.get(first).source = "https://other.test/changed.png";
  finish(pngBlob());
  await pending;
  assert.deepEqual(await readZip(f.calls.blobs[0]), ["image-002.png"]);
  assert.equal(f.byId("zip").hasAttribute("aria-disabled"), false);
});

panelTest("关闭时取消正在编码的图片，迟到的结果不再触发下载", async (f) => {
  let finish;
  f.add("/first.jpg", {
    encode: (done) => {
      finish = done;
    },
  });
  f.add("/second.jpg");
  f.open();
  f.byId("all").click();
  const pending = f.activate("zip");
  assert.equal(f.calls.encoded.length, 1);
  f.close();
  await pending;
  assert.equal(f.calls.encoded[0].canvas.width, 0);
  finish(pngBlob());
  await Promise.resolve();
  assert.equal(f.root.childElementCount, 0);
  assert.equal(f.calls.encoded.length, 1);
  assert.equal(f.calls.blobs.length + f.calls.downloads.length, 0);
});

panelTest("检测到同文档导航后拒绝复制并退出面板", async (f) => {
  f.add("/safe.png");
  f.open();
  f.byId("all").click();
  f.w.history.pushState({}, "", "/elsewhere");
  await f.activate("copy");
  assert.equal(f.calls.copied.length, 0);
  assert.equal(f.root.childElementCount, 0);
});

for (
  const [reason, invalidate] of [
    ["同页改址", (f) => f.w.history.replaceState({}, "", "/other")],
    ["页面隐藏", (f) => Object.defineProperty(f.doc, "hidden", { value: true })],
    ["面板被移动", (f) => f.doc.body.append(f.host)],
  ]
) {
  panelTest("图片编码期间" + reason + "时不写压缩包，释放导出画布", async (f) => {
    const encoding = Promise.withResolvers();
    f.add("/one.png", { encode: encoding.resolve });
    f.open();
    f.byId("all").click();
    const pending = f.activate("zip");
    const done = await encoding.promise;
    invalidate(f);
    done(pngBlob());
    await pending;
    assert.equal(f.calls.blobs.length + f.calls.downloads.length, 0);
    assert.equal(f.root.childElementCount, 0);
    assert.equal(f.calls.encoded[0].canvas.width, 0);
  });
}

panelTest("异步编码期间前项同址变为受限，落盘前再检查整批且不换用未选的节点", async (f) => {
  const encoding = Promise.withResolvers();
  const first = f.add("/one.png");
  f.add("/two.png", { encode: encoding.resolve });
  f.open();
  f.byId("all").click();
  const pending = f.activate("zip");
  const done = await encoding.promise;
  f.models.get(first).tainted = true;
  f.add("/one.png");
  done(pngBlob());
  await pending;
  assert.deepEqual(await readZip(f.calls.blobs[0]), ["image-002.png"]);
  assert.match(f.byId("status").textContent, /pageImagesSkipped count=1/);
});

panelTest("下载被拒绝时回收临时地址，不回显内部异常并恢复操作", async (f) => {
  f.add("/photo.png");
  f.open();
  f.byId("all").click();
  f.w.HTMLAnchorElement.prototype.click = () => {
    throw new Error("secret");
  };
  await f.activate("zip");
  assert.equal(f.byId("status").textContent, "pageImagesZipFailed");
  assert.deepEqual(f.calls.revoked, ["blob:unit/1"]);
  assert.equal(f.byId("copy").disabled, false);
  assert.equal(f.byId("zip").hasAttribute("aria-disabled"), false);
  assert.equal(f.choices()[0].checked, true);
});

panelTest("编码失败、错误的 MIME 和超限数据均不落盘，超过总像素预算不继续解码", async (f) => {
  let read = false;
  f.add("/null.png", { encode: (done) => done(null) });
  f.add("/wrong-type.png", { encode: (done) => done(new Blob([png], { type: "text/html" })) });
  f.add("/large.png", {
    encode: (done) =>
      done({
        type: "image/png",
        size: 34 * 1024 * 1024,
        arrayBuffer() {
          read = true;
        },
      }),
  });
  f.add("/error.png", {
    encode: () => {
      throw new Error("hidden");
    },
  });
  f.open();
  f.byId("all").click();
  await f.activate("zip");
  assert.equal(read, false);
  assert.equal(f.calls.downloads.length, 0);
  assert.match(f.byId("status").textContent, /pageImagesSkipped count=4/);
  for (let i = 0; i < 7; i++) f.add("/big" + i + ".webp", { width: 4096, height: 4096 });
  f.byId("refresh").click();
  f.set("format", "WEBP");
  f.byId("all").click();
  await f.activate("zip");
  assert.equal(f.calls.encoded.length, 4 + 6);
  assert.equal((await readZip(f.calls.blobs[0])).length, 6);
  assert.match(f.byId("status").textContent, /pageImagesSkipped count=1/);
});

panelTest("扫描有上限，空页面和全部受限时不能触发导出", async (f) => {
  f.open();
  assert.ok(f.byId("all").disabled);
  assert.ok(f.byId("grid").hidden);
  f.add("https://cdn.test/unreadable.png");
  f.byId("refresh").click();
  assert.equal(f.choices()[0].disabled, true);
  await f.activate("zip");
  await f.activate("copy");
  assert.equal(f.calls.encoded.length + f.calls.copied.length, 0);
  for (let i = 1; i <= 300; i++) f.add("/" + i + ".webp");
  f.byId("refresh").click();
  assert.match(f.byId("summary").textContent, /matches=300 total=300/);
  assert.equal(f.choices().length, 12);
  assert.ok(
    [...f.root.querySelectorAll("p")].some((p) =>
      !p.hidden && p.textContent === "pageImagesLimited"
    ),
  );
});
