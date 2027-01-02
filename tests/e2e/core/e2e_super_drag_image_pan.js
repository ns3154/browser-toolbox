// SPDX-License-Identifier: GPL-3.0-or-later
// 使用本地合成页面和独立无头浏览器验证放大图片平移不会误触发超级拖拽下载/打开，同时保留普通图片超级拖拽。
// deno-lint-ignore no-import-prefix no-unversioned-import
import puppeteer from "npm:puppeteer";
import * as path from "@std/path";
import { assertSafeTestBrowser } from "../helpers/test_browser_safety.js";
import { waitForFirstInstall } from "../helpers/tab_full_text_test_helpers.js";

assertSafeTestBrowser({ headless: Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") !== "false" });

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../../..");
const extension = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH") ||
  path.join(root, "dist/browser-toolbox");
const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
const expectedManifest = JSON.parse(await Deno.readTextFile(path.join(extension, "manifest.json")));
const fixture = await Deno.readTextFile(path.join(root, "tests/fixtures/super-drag-image-pan.html"));
const sampleSvg =
  `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#2563eb"/><stop offset="100%" stop-color="#10b981"/></linearGradient></defs>
    <rect width="800" height="500" fill="url(#g)"/>
    <g stroke="rgba(255,255,255,0.35)" stroke-width="2">
      <line x1="160" y1="0" x2="160" y2="500"/><line x1="320" y1="0" x2="320" y2="500"/>
      <line x1="480" y1="0" x2="480" y2="500"/><line x1="640" y1="0" x2="640" y2="500"/>
    </g>
    <text x="400" y="260" fill="#fff" font-family="sans-serif" font-size="42" text-anchor="middle">PAN TEST IMAGE</text>
  </svg>`;
const pixel = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  const pathname = new URL(request.url).pathname;
  if (pathname === "/sample.svg") {
    return new Response(sampleSvg, { headers: { "content-type": "image/svg+xml; charset=utf-8" } });
  }
  return new Response(fixture, { headers: { "content-type": "text/html; charset=utf-8" } });
});
const fixtureUrl = `http://127.0.0.1:${server.addr.port}/`;
const profile = await Deno.makeTempDir({ prefix: "browser-toolbox-image-pan-e2e-" });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

let browser;
try {
  browser = await puppeteer.launch({
    executablePath,
    headless: Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") !== "false",
    userDataDir: profile,
    defaultViewport: { width: 1280, height: 1400 },
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
  const workerTarget = await browser.waitForTarget((target) =>
    target.type() === "service_worker" && target.url().startsWith("chrome-extension://") &&
    target.url().endsWith("/background_scripts/main.js")
  );
  const worker = await workerTarget.worker();
  assert(worker, "没有找到扩展 Service Worker");
  // worker target 可能先于扩展 API 注入出现；仅等待必需 API，不吞掉其他执行错误。
  let runtime = null;
  for (let attempt = 0; attempt < 50 && !runtime; attempt++) {
    runtime = await worker.evaluate((expectedName) => {
      const api = globalThis.chrome;
      const localizedName = /^__MSG_([A-Za-z0-9_]+)__$/.exec(expectedName)?.[1];
      if (
        !api?.runtime?.id || typeof api.runtime.getManifest !== "function" ||
        typeof api.tabs?.query !== "function" || typeof api.scripting?.executeScript !== "function" ||
        localizedName && typeof api.i18n?.getMessage !== "function"
      ) return null;
      const manifest = api.runtime.getManifest();
      return {
        id: api.runtime.id,
        nameMatches: manifest.name ===
          (localizedName ? api.i18n.getMessage(localizedName) : expectedName),
        version: manifest.version,
        serviceWorker: manifest.background?.service_worker,
      };
    }, expectedManifest.name);
    if (!runtime) await delay(100);
  }
  assert(runtime, "扩展 Service Worker 的必要 API 未就绪");
  const identity = {
    id: runtime.id === new URL(workerTarget.url()).hostname,
    name: runtime.nameMatches,
    version: runtime.version === expectedManifest.version,
    serviceWorker: runtime.serviceWorker === expectedManifest.background?.service_worker,
  };
  assert(
    Object.values(identity).every(Boolean),
    `Service Worker 与本次加载的扩展不匹配：${JSON.stringify(identity)}`,
  );
  // 首次安装引导页也会成为活动标签。等它关闭后再创建合成页，保证真实拖拽发生在前台标签。
  await waitForFirstInstall(browser, "chrome-extension://" + new URL(workerTarget.url()).hostname);
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(fixtureUrl, { waitUntil: "load" });
  assert(await page.title() === "超级拖拽与放大图片平移测试", "测试页面标题不正确");

  const probe = async (operation) => {
    return await worker.evaluate(async ({ fixtureUrl, operation, cursorAsset }) => {
      const tab = (await chrome.tabs.query({})).find((item) => item.url === fixtureUrl);
      if (!tab) throw new Error("没有找到合成测试标签页");
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "ISOLATED",
        func: (operation, cursorAsset) => {
          const controller = globalThis.BrowserToolboxMouseControllerInstance;
          if (!controller?.settingsReady) return { ready: false };
          if (operation === "install") {
            if (!controller.settings.superDrag.enabled || !controller.effective("superDrag")) {
              throw new Error("超级拖拽未启用");
            }
            controller.panTestCalls = [];
            // 仅记录派发的超级拖拽命令，避免测试在宿主下载目录写入文件或反复弹窗。
            controller.dispatchBinding = function (binding, type, context) {
              this.panTestCalls.push({
                command: binding.commandName,
                type,
                context: context.type,
              });
            };
          } else if (operation === "reset") {
            controller.panTestCalls = [];
          } else if (operation === "cursor-on") {
            if (
              !controller.cursor.apply({ enabled: true, hotspotX: 0, hotspotY: 0 }, cursorAsset)
            ) {
              throw new Error("无法启用合成自定义指针");
            }
          } else if (operation === "cursor-off") {
            controller.cursor.clear();
          }
          return {
            ready: true,
            calls: controller.panTestCalls,
            cursorActive: Boolean(
              controller.cursor.style && !controller.cursor.style.sheet.disabled,
            ),
          };
        },
        args: [operation, cursorAsset],
      });
      return results[0].result;
    }, {
      fixtureUrl,
      operation,
      cursorAsset: `data:image/png;base64,${btoa(String.fromCharCode(...pixel))}`,
    });
  };

  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    ready = (await probe("install"))?.ready === true;
    if (!ready) await delay(100);
  }
  assert(ready, "扩展输入控制器没有准备好");
  assert(
    await page.evaluate(() => document.hasFocus() && document.visibilityState === "visible"),
    "合成拖拽页没有前台焦点",
  );

  const centerOf = async (selector) => {
    return await page.$eval(selector, (element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
  };

  const cdp = await page.createCDPSession();
  const dragPath = async (selector, offsets) => {
    const start = await centerOf(selector);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: start.x,
      y: start.y,
      buttons: 0,
    });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: start.x,
      y: start.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    // macOS 原生图片拖拽会挂起未释放前的移动回报；使用并行 CDP 事件确保测试可正常释放。
    const pending = [];
    let currentX = start.x;
    let currentY = start.y;
    for (const [dx, dy] of offsets) {
      const fromX = currentX;
      const fromY = currentY;
      const targetX = start.x + dx;
      const targetY = start.y + dy;
      const steps = 6;
      for (let step = 1; step <= steps; step++) {
        currentX = fromX + ((targetX - fromX) * step) / steps;
        currentY = fromY + ((targetY - fromY) * step) / steps;
        const req = cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: currentX,
          y: currentY,
          button: "left",
          buttons: 1,
        });
        req.catch(() => {});
        pending.push(req);
        await delay(12);
      }
      await delay(25);
    }
    const release = cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: currentX,
      y: currentY,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    // 回执先到齐时，撤销本次拖动剩余的超时计时器。
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...pending, release]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    await delay(140);
  };

  // 1. 放大预览（scale 1.8 + cursor: grab）：左右平移与下右斜移均不得触发下载或打开图片。
  await probe("reset");
  await dragPath("#grab-img", [[80, 0]]);
  await dragPath("#grab-img", [[0, 70], [90, 70]]);
  let state = await probe("get");
  let pan = await page.evaluate(() => globalThis.panState.grab);
  assert(state.calls.length === 0, `放大预览平移误触发命令：${JSON.stringify(state.calls)}`);
  assert(pan.x >= 120, `放大预览横向平移未生效：${JSON.stringify(pan)}`);
  console.log("通过：放大预览（scale + grab）左右/下右平移不触发超级拖拽");

  // 2. 弹窗预览（role="dialog" + scale 1.5，无 grab 光标）。
  await page.$eval("#open-modal-btn", (element) => element.click());
  await delay(80);
  await probe("reset");
  await dragPath("#modal-img", [[-90, 0]]);
  await dragPath("#modal-img", [[0, 75], [95, 75]]);
  state = await probe("get");
  pan = await page.evaluate(() => globalThis.panState.modal);
  assert(state.calls.length === 0, `弹窗放大预览误触发命令：${JSON.stringify(state.calls)}`);
  assert(pan.events.includes("move") && pan.events.includes("up"), `弹窗预览丢失平移事件：${JSON.stringify(pan)}`);
  await page.$eval("#modal-close", (element) => element.click());
  await delay(80);
  console.log("通过：弹窗放大预览（无 grab 光标）平移不触发超级拖拽");

  // 3. 自定义 mousedown preventDefault 平移（无 transform / grab 光标 / 溢出，验证冒泡退让层）。
  await probe("reset");
  await dragPath("#mousedown-pan-img", [[0, 70], [85, 70]]);
  state = await probe("get");
  pan = await page.evaluate(() => globalThis.panState.mousedown);
  assert(state.calls.length === 0, `自定义 mousedown 平移误触发命令：${JSON.stringify(state.calls)}`);
  assert(pan.x >= 60 && pan.y >= 50, `自定义 mousedown 平移未生效：${JSON.stringify(pan)}`);
  console.log("通过：自定义 mousedown 平移处理器退让成功");

  // 4. 宽图溢出滚动容器（无 transform / grab 光标 / preventDefault，验证宽度溢出识别）。
  await probe("reset");
  await page.evaluate(() => {
    document.querySelector("#scroll-viewer").scrollLeft = 200;
  });
  await dragPath("#scroll-viewer", [[-80, 0]]);
  await dragPath("#scroll-viewer", [[0, 60], [80, 60]]);
  state = await probe("get");
  pan = await page.evaluate(() => globalThis.panState.scroll);
  assert(state.calls.length === 0, `宽图滚动容器误触发命令：${JSON.stringify(state.calls)}`);
  assert(pan.events.includes("move") && pan.events.includes("up"), `宽图滚动丢失事件：${JSON.stringify(pan)}`);
  console.log("通过：宽图溢出滚动容器不触发超级拖拽");

  // 5. zoom-out 放大光标（含开启自定义指针时临时读取原生光标并恢复）。
  await probe("cursor-on");
  await probe("reset");
  await dragPath("#zoom-out-img", [[0, 70], [85, 70]]);
  state = await probe("get");
  assert(state.calls.length === 0, `zoom-out 光标误触发命令：${JSON.stringify(state.calls)}`);
  assert(state.cursorActive, "读取原生光标后自定义指针未恢复");
  await probe("cursor-off");
  console.log("通过：zoom-out 放大光标与自定义指针兼容");

  // 6. touch-action: none + setPointerCapture 平移。
  await probe("reset");
  await dragPath("#touch-pan-img", [[0, 70], [85, 70]]);
  state = await probe("get");
  pan = await page.evaluate(() => globalThis.panState.touch);
  assert(state.calls.length === 0, `touch-action 平移误触发命令：${JSON.stringify(state.calls)}`);
  assert(pan.x >= 60 && pan.y >= 50, `touch-action 平移未生效：${JSON.stringify(pan)}`);
  console.log("通过：touch-action: none 与指针捕获平移不触发超级拖拽");

  // 7. 对照组：普通图片、zoom-in 缩略图与横向缩略图条仍正常触发超级拖拽（下右下载、右向打开）。
  await probe("reset");
  await dragPath("#normal-img", [[0, 80], [90, 80]]);
  state = await probe("get");
  assert(
    state.calls.some((call) =>
      call.context === "IMAGE" && call.command === "BrowserToolbox.downloadImage"
    ),
    `普通图片下右拖拽未触发下载命令：${JSON.stringify(state.calls)}`,
  );

  await probe("reset");
  await dragPath("#zoom-in-img", [[0, 80], [90, 80]]);
  state = await probe("get");
  assert(
    state.calls.some((call) =>
      call.context === "IMAGE" && call.command === "BrowserToolbox.downloadImage"
    ),
    `未放大 zoom-in 缩略图下右拖拽未触发下载命令：${JSON.stringify(state.calls)}`,
  );

  await probe("reset");
  await dragPath("#strip-thumb", [[90, 0]]);
  state = await probe("get");
  assert(
    state.calls.some((call) =>
      call.context === "IMAGE" && call.command === "BrowserToolbox.openImageForeground"
    ),
    `横向缩略图条普通图片右拖未触发打开命令：${JSON.stringify(state.calls)}`,
  );
  console.log("通过：普通未放大图片仍正常支持超级拖拽下载与打开");

  assert(pageErrors.length === 0, `合成页面错误：${pageErrors.join("；")}`);
  console.log(`超级拖拽放大图片平移 E2E 全部通过：${await browser.version()}`);
} finally {
  await browser?.close();
  await server.shutdown();
  await Deno.remove(profile, { recursive: true }).catch(() => {});
}
