#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 在独立无头浏览器中使用本机合成页面和剪贴板替身，不记录选区或凭据。
import * as path from "@std/path";
import { buildArtifacts } from "../../../scripts/release/release_artifacts.js";
import { confirmSelectionViewport } from "../helpers/selection_viewport.js";

if (
  Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
) throw new Error("保真专项只允许独立无头浏览器，不能连接外部浏览器。");

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../../..");
const localRoot = path.join(root, "local-development");
const configuredEvidence = Deno.env.get("BROWSER_TOOLBOX_SMART_SELECTION_EVIDENCE_DIR");
const requestedEvidence = configuredEvidence ? path.resolve(configuredEvidence) : null;
if (requestedEvidence && !requestedEvidence.startsWith(localRoot + path.SEPARATOR)) {
  throw new Error("截图目录必须位于本机 local-development 中。");
}
const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-smart-fidelity-" });
const evidence = requestedEvidence || path.join(temporary, "evidence");
await Deno.mkdir(evidence, { recursive: true });
const catalog = JSON.parse(
  await Deno.readTextFile(path.join(root, "_locales/zh_CN/messages.json")),
);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
async function bounded(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) =>
        timer = setTimeout(() => reject(new Error(message)), milliseconds)
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function waitFor(predicate, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (
        await bounded(
          Promise.resolve().then(predicate),
          Math.max(1, deadline - Date.now()),
          message,
        )
      ) return;
    } catch (_) { /* 页面切换时继续等待。 */ }
    await sleep(50);
  }
  throw new Error(message);
}
async function stage(name, run) {
  const start = performance.now();
  try {
    await bounded(Promise.resolve().then(run), 60000, "验证阶段超时");
    console.log(`通过 ${name}，耗时 ${Math.round(performance.now() - start)} 毫秒`);
  } catch (error) {
    console.error(`失败 ${name}`);
    throw error;
  }
}

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>合成标题 synthetic-credential</title><style>
body{font:18px/1.6 sans-serif;margin:40px;max-width:900px} p{margin:24px 0}
#long,#over{overflow-wrap:anywhere;white-space:pre-wrap} #multi,#quote{white-space:pre-wrap}
</style></head><body><h1>智能划词合成页面</h1>
<p id="timestamp">1767225600</p><p id="date">2026-01-01 08:00:00</p>
<p id="url">https://never-connect.invalid/a%20b?x=1</p>
<div id="quote">  引文甲\n  引文乙</div>
<div id="multi"><p>  第一段 <b>跨节点</b><br>  换行后</p><p>    第二段<br>  结束</p></div>
<p id="long"></p><p id="over"></p></body></html>`;
const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  () =>
    new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    }),
);
const origin = `http://127.0.0.1:${server.addr.port}`;
let browser, process, userDataDir;
try {
  if (!Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH")) {
    const output = path.join(temporary, "build");
    await buildArtifacts({ root, output });
    Deno.env.set("BROWSER_TOOLBOX_E2E_EXTENSION_PATH", path.join(output, "browser-toolbox"));
  }
  // 此模块导入时读取扩展目录，必须先设置独立构建路径。
  const { startBrowser } = await import("./e2e_quick_tools.js");
  ({ browser, process, userDataDir } = await startBrowser(server.addr.port, [
    "--disable-background-networking",
    "--window-size=1440,1100",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ]));
  console.log(`无头浏览器 ${await browser.version()}`);
  const service = await browser.waitForTarget(
    (target) =>
      target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js"),
    { timeout: 20000 },
  );
  const worker = await service.worker();
  const serviceNetwork = await service.createCDPSession();
  await serviceNetwork.send("Network.enable");
  await serviceNetwork.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
  const forbiddenRequests = [];
  serviceNetwork.on("Network.requestWillBeSent", ({ request }) => {
    if (/^https?:/.test(request.url)) forbiddenRequests.push("worker");
  });
  const extensionBase = `chrome-extension://${new URL(service.url()).hostname}`;
  const observed = new WeakMap();
  const observe = (page) => {
    if (observed.has(page)) return observed.get(page);
    page.on("request", (request) => {
      const url = request.url();
      if (
        url.startsWith(`${origin}/`) || url.startsWith(`${extensionBase}/`) ||
        url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank"
      ) {
        void request.continue().catch(() => {});
      } else {
        forbiddenRequests.push("page");
        void request.abort().catch(() => {});
      }
    });
    const pending = page.setRequestInterception(true);
    observed.set(page, pending);
    return pending;
  };
  browser.on("targetcreated", (target) => {
    if (target.type() !== "page") return;
    target.page().then(async (page) => {
      if (!page) return;
      await observe(page);
      if (target.url().includes("/pages/onboarding.html")) await page.close();
    }).catch(() => {});
  });
  for (const page of await browser.pages()) {
    if (page.url().includes("/pages/onboarding.html")) await page.close();
  }
  const source = await browser.newPage();
  await observe(source);
  await source.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await confirmSelectionViewport(source, "智能划词选区保真");
  const dimensions = await source.evaluate(() => ({
    outerWidth,
    outerHeight,
    innerWidth,
    innerHeight,
    devicePixelRatio,
  }));
  console.log(`无头窗口与视口：${JSON.stringify(dimensions)}`);
  assert(
    dimensions.outerWidth >= dimensions.innerWidth &&
      dimensions.outerHeight >= dimensions.innerHeight,
    "无头物理窗口小于测试视口，无法验证真实鼠标命中",
  );
  const copies = [];
  await waitFor(
    async () =>
      await worker.evaluate(() =>
        Boolean(
          globalThis.BrowserToolboxConfigurationWriterInstance?.read &&
            globalThis.BrowserToolboxConfigurationWriterInstance?.commit,
        )
      ),
    "后台配置写入器未就绪",
    20000,
  );
  await worker.evaluate(async () => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const current = await writer.read();
    const toolbox = structuredClone(current.toolboxSource.value);
    toolbox.general.language = "zh_CN";
    toolbox.superDrag.bindings.push({
      id: "fidelity-smart-up",
      enabled: true,
      context: "SELECTED_TEXT",
      pattern: ["U"],
      commandName: "BrowserToolbox.smartSelectionFromDrag",
      options: {},
    });
    await writer.commit({ toolbox, baseline: { toolbox: current.toolboxSource.value } });
  });
  const navigate = async (
    suffix = "/public?first=1&token=synthetic-credential&second=2#sig=synthetic-credential",
  ) => {
    await source.bringToFront();
    await source.goto(`${origin}${suffix}`, { waitUntil: "load" });
    await source.evaluate(() => {
      document.querySelector("#long").textContent = `long-begin ${"sample ".repeat(3400)} long-end`;
      document.querySelector("#over").textContent = `over-begin ${
        "overflow ".repeat(7500)
      } over-end`;
    });
    await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
      timeout: 20000,
    });
    const tabId = await worker.evaluate(
      async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
      source.url(),
    );
    assert(Number.isInteger(tabId), "无法找到合成页面标签");
    await waitFor(
      async () =>
        await worker.evaluate(async (id) =>
          (await chrome.scripting.executeScript({
            target: { tabId: id },
            world: "ISOLATED",
            func: () =>
              globalThis.BrowserToolboxMouseControllerInstance?.settings?.superDrag?.bindings
                ?.some((entry) => entry.id === "fidelity-smart-up") === true,
          }))[0]?.result, tabId),
      "上拖绑定未传播到来源页面",
    );
    return tabId;
  };
  await navigate();
  const selectAll = async (selector) => {
    await source.bringToFront();
    if (!await source.evaluate(() => document.hasFocus())) await source.click("h1");
    await waitFor(
      async () => await source.evaluate(() => document.hasFocus()),
      "合成来源页未获得焦点",
    );
    await source.$eval(selector, (element) => element.scrollIntoView({ block: "start" }));
    await source.$eval(selector, (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    return await source.evaluate(() => getSelection()?.toString() || "");
  };
  const activeFrame = () =>
    source.frames().find((frame) =>
      frame.url() === `${extensionBase}/pages/smart_selection_page.html`
    );
  const visible = async (frame) => {
    if (!frame) return false;
    try {
      return await (await frame.frameElement()).isVisible();
    } catch (_) {
      return false;
    }
  };
  const waitFrame = async () => {
    await waitFor(async () => {
      const frame = activeFrame();
      return await visible(frame) && Boolean(await frame.$('[data-action="copyOriginal"]'));
    }, "智能划词浮窗未打开");
    return activeFrame();
  };
  const keyStroke = async (key) => {
    // 浮窗可能在 keydown 后销毁；连续发送真实按下和松开并对两个回执设置上限。
    const down = source.keyboard.down(key);
    const up = source.keyboard.up(key);
    await bounded(Promise.all([down, up]), 8000, "真实按键按下或释放未确认");
  };
  const panelOpen = async () => {
    await keyStroke(":");
    const panel = await source.waitForFrame(
      (frame) => frame.url() === `${extensionBase}/pages/command_panel_page.html`,
      { timeout: 15000 },
    );
    await panel.waitForSelector("#command-center-search", { visible: true });
    await panel.waitForFunction(
      () => document.activeElement === document.querySelector("#command-center-search"),
      { timeout: 15000 },
    );
    await source.keyboard.type("sel");
    try {
      await panel.waitForFunction(
        () =>
          document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
            "command:BrowserToolbox.openSmartSelection",
        { timeout: 15000 },
      );
    } catch (error) {
      const diagnostic = await panel.evaluate(() => ({
        queryMatches: document.querySelector("#command-center-search")?.value === "sel",
        inputFocused: document.activeElement === document.querySelector("#command-center-search"),
        commandPresent: Boolean(
          document.querySelector('[data-entry-id="command:BrowserToolbox.openSmartSelection"]'),
        ),
        selectedCommand: document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
          "command:BrowserToolbox.openSmartSelection",
      })).catch(() => ({ detached: true }));
      console.error(`面板路径状态：${JSON.stringify(diagnostic)}`);
      throw error;
    }
    await keyStroke("Enter");
    return await waitFrame();
  };
  const clickStable = async (frame, selector) => {
    const button = await frame.waitForSelector(selector, { visible: true, timeout: 15000 });
    await button.scrollIntoView();
    await source.evaluate(() => {
      if (globalThis.__fidelityPointerMoves) return;
      globalThis.__fidelityPointerMoves = [];
      for (const type of ["pointermove", "pointerdown", "pointerup"]) {
        document.addEventListener(type, (event) => {
          if (!event.isTrusted) return;
          globalThis.__fidelityPointerMoves.push({
            type,
            x: Math.round(event.clientX),
            y: Math.round(event.clientY),
            tag: event.target?.tagName || "",
            action: event.target?.closest?.("button")?.dataset.action || "",
          });
          if (globalThis.__fidelityPointerMoves.length > 16) {
            globalThis.__fidelityPointerMoves.shift();
          }
        }, true);
      }
    });
    await frame.evaluate(() => {
      if (globalThis.__fidelityPointerMoves) return;
      globalThis.__fidelityPointerMoves = [];
      for (const type of ["pointermove", "pointerdown", "pointerup"]) {
        document.addEventListener(type, (event) => {
          if (!event.isTrusted) return;
          globalThis.__fidelityPointerMoves.push({
            type,
            x: Math.round(event.clientX),
            y: Math.round(event.clientY),
            tag: event.target?.tagName || "",
            action: event.target?.closest?.("button")?.dataset.action || "",
          });
          if (globalThis.__fidelityPointerMoves.length > 16) {
            globalThis.__fidelityPointerMoves.shift();
          }
        }, true);
      }
    });
    let point, lastState = {};
    try {
      await waitFor(async () => {
        const before = await button.boundingBox();
        if (!before || before.width <= 0 || before.height <= 0) return false;
        const x = before.x + before.width / 2, y = before.y + before.height / 2;
        await source.mouse.move(Math.max(1, x - 40), Math.max(1, y - 40));
        await source.mouse.move(x - 2, y - 2, { steps: 4 });
        await source.mouse.move(x, y, { steps: 2 });
        await source.evaluate(() =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        );
        const after = await button.boundingBox();
        const state = await frame.evaluate(
          (query) => {
            const button = document.querySelector(query);
            return {
              hovered: button?.matches(":hover") === true,
              trustedMove: globalThis.__fidelityPointerMoves.some((event) =>
                event.type === "pointermove" && event.action === button?.dataset.action
              ),
            };
          },
          selector,
        );
        lastState = { before, after, ...state };
        if (
          !after || !state.hovered || !state.trustedMove || Math.abs(before.x - after.x) > 0.5 ||
          Math.abs(before.y - after.y) > 0.5 || Math.abs(before.width - after.width) > 0.5 ||
          Math.abs(before.height - after.height) > 0.5
        ) return false;
        point = { x: after.x + after.width / 2, y: after.y + after.height / 2 };
        return true;
      }, "浮窗按钮尚未稳定或鼠标无法命中");
    } catch (error) {
      try {
        const box = lastState.after || lastState.before;
        if (box) {
          const owner = await frame.frameElement();
          lastState.outer = await source.evaluate(
            (iframe, point) => {
              const shadow = iframe.getRootNode();
              const host = shadow.host;
              const outerHit = document.elementFromPoint(point.x, point.y);
              const shadowHit = shadow.elementFromPoint?.(point.x, point.y);
              return {
                hitHost: outerHit === host,
                outerTag: outerHit?.tagName || "",
                hitIframe: shadowHit === iframe,
                shadowTag: shadowHit?.tagName || "",
                width: innerWidth,
                height: innerHeight,
                scale: devicePixelRatio,
              };
            },
            owner,
            { x: box.x + box.width / 2, y: box.y + box.height / 2 },
          );
          lastState.inner = await frame.evaluate((query) => {
            const target = document.querySelector(query), rect = target?.getBoundingClientRect();
            const hit = rect &&
              document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return { hitTarget: hit === target, hitTag: hit?.tagName || "" };
          }, selector);
          lastState.parentMoves = await source.evaluate(() =>
            globalThis.__fidelityPointerMoves || []
          );
          lastState.childMoves = await frame.evaluate(() =>
            globalThis.__fidelityPointerMoves || []
          );
        }
      } catch (_) { /* 不影响原始失败。 */ }
      console.error(`按钮命中状态：${JSON.stringify(lastState)}`);
      try {
        await bounded(
          source.screenshot({ path: path.join(evidence, "smart-selection-hit-test.png") }),
          5000,
          "截图超时",
        );
      } catch (_) { /* 保留原始失败。 */ }
      throw error;
    }
    const action = await frame.evaluate(
      (query) => document.querySelector(query)?.dataset.action,
      selector,
    );
    await frame.evaluate(() => globalThis.__fidelityPointerMoves.splice(0));
    await source.mouse.click(point.x, point.y);
    const events = await frame.evaluate(() => globalThis.__fidelityPointerMoves);
    assert(
      events.some((event) => event.type === "pointerdown" && event.action === action) &&
        events.some((event) => event.type === "pointerup" && event.action === action),
      "浮窗按钮未收到可信的按下和松开事件",
    );
  };
  const dragSelection = async () => {
    const position = await source.evaluate(() => {
      const selection = getSelection();
      if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
      const rect = [...selection.getRangeAt(0).getClientRects()].find((item) =>
        item.width > 12 && item.height > 5 && item.top >= 115 && item.bottom < innerHeight - 10 &&
        item.left < innerWidth - 10 && item.right > 10
      );
      if (!rect) return null;
      return {
        x: Math.max(10, rect.left) + Math.min(15, rect.width / 3),
        y: (rect.top + rect.bottom) / 2,
      };
    });
    assert(position && position.y >= 100, "找不到可供真实鼠标上拖的可见选区");
    await source.mouse.move(position.x, position.y);
    await source.mouse.down();
    await source.mouse.move(position.x, position.y - 90, { steps: 6 });
    await source.mouse.up();
  };
  const mockClipboard = async (frame, expected) => {
    await frame.evaluate((value) => {
      globalThis.__testFidelityClipboard = { calls: 0, matched: false, release: null };
      globalThis.__testFidelityClicks = { count: 0, trusted: false };
      document.addEventListener("click", (event) => {
        if (
          ["copyOriginal", "confirmCopy"].includes(
            event.target?.closest?.("button")?.dataset.action,
          )
        ) {
          globalThis.__testFidelityClicks.count++;
          globalThis.__testFidelityClicks.trusted = event.isTrusted;
        }
      }, true);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (actual) =>
            new Promise((resolve) => {
              globalThis.__testFidelityClipboard.calls++;
              globalThis.__testFidelityClipboard.matched = typeof actual === "string" &&
                actual === value;
              globalThis.__testFidelityClipboard.release = resolve;
            }),
        },
      });
      document.execCommand = () => false;
    }, expected);
  };
  const copyAndCheck = async (frame, action, expected) => {
    await mockClipboard(frame, expected);
    const before = copies.length;
    await clickStable(frame, `[data-action="${action}"]`);
    try {
      await waitFor(
        async () => await frame.evaluate(() => globalThis.__testFidelityClipboard.calls === 1),
        "剪贴板替身没有收到复制",
      );
    } catch (error) {
      let diagnostic;
      try {
        diagnostic = await frame.evaluate(() => ({
          clipboardFunction: typeof navigator.clipboard?.writeText === "function",
          observerInstalled: typeof globalThis.__testFidelityClipboard === "object",
          clickCount: globalThis.__testFidelityClicks?.count || 0,
          trustedClick: globalThis.__testFidelityClicks?.trusted === true,
          manualSelection: Boolean(document.querySelector('[data-action="selectText"]')),
          actionFailed: document.body.textContent.includes(
            BrowserToolboxI18n.message("smartSelectionActionFailed"),
          ),
          invalidSelection: document.body.textContent.includes(
            BrowserToolboxI18n.message("smartSelectionInvalidSelection"),
          ),
        }));
      } catch (_) {
        diagnostic = { detached: true };
      }
      diagnostic.source = await source.evaluate(() => ({
        focused: document.hasFocus(),
        collapsed: getSelection()?.isCollapsed ?? true,
        rangeCount: getSelection()?.rangeCount ?? 0,
      }));
      console.error(`复制路径状态：${JSON.stringify(diagnostic)}`);
      throw error;
    }
    const matched = await frame.evaluate(() => globalThis.__testFidelityClipboard.matched);
    copies.push(matched);
    assert(copies.length === before + 1 && copies.at(-1), "复制内容与完整原文或预览不一致");
    await frame.evaluate(() => globalThis.__testFidelityClipboard.release());
    await waitFor(async () => !await visible(activeFrame()), "复制完成后浮窗未关闭");
  };
  const escapeClose = async () => {
    await keyStroke("Escape");
    await waitFor(async () => !await visible(activeFrame()), "Esc 未关闭浮窗");
  };

  await stage("S05 跨段落、换行元素和缩进逐字复制", async () => {
    const original = await selectAll("#multi");
    assert(
      original.includes("\n") && original.includes("  第一段") && original.includes("第二段"),
      "合成选区没有实际换行和缩进",
    );
    const frame = await panelOpen();
    await copyAndCheck(frame, "copyOriginal", original);
  });

  const quoteAndCheck = async (suffix, hasSafeLink) => {
    await navigate(suffix);
    const original = await selectAll("#quote");
    const frame = await panelOpen();
    await clickStable(frame, '[data-action="quote"]');
    await frame.waitForSelector('[data-action="confirmCopy"]');
    const preview = await frame.$eval("pre.preview.full", (element) => element.textContent);
    const prefix = original.split(/\r\n|\r|\n/).map((line) => line ? `> ${line}` : ">").join("\n");
    const hostLabel = `127\\.0\\.0\\.1:${server.addr.port}`;
    const citation = hasSafeLink
      ? `> — [${hostLabel}](${origin}/public?first=1&amp;second=2)`
      : `> — ${hostLabel}`;
    assert(preview === `${prefix}\n>\n${citation}`, "出处预览的正文、参数或主机名不一致");
    assert(
      !preview.includes("synthetic-credential") && !preview.includes("token=") &&
        !preview.includes("sig="),
      "出处预览包含敏感来源字段",
    );
    const omitted = await frame.evaluate(
      (message) => document.body.textContent.includes(message),
      catalog.smartSelectionSourceOmitted.message,
    );
    assert(omitted === !hasSafeLink, "来源省略提示与清理结果不一致");
    await copyAndCheck(frame, "confirmCopy", preview);
  };
  await stage("S04/S07 多参数、片段去敏和确认复制", () =>
    quoteAndCheck(
      "/public?first=1&token=synthetic-credential&second=2#sig=synthetic-credential",
      true,
    ));
  await stage("S04/S07 敏感路径省略并确认复制", () =>
    quoteAndCheck(
      "/token/synthetic-credential?first=1&second=2",
      false,
    ));

  await stage("S04 主动选择系统时区、本地时间和 UTC", async () => {
    await navigate();
    await selectAll("#date");
    const frame = await panelOpen();
    assert(
      await frame.evaluate(
        (message) => document.body.textContent.includes(message),
        catalog.smartSelectionStatusNeedsTimeZone.message,
      ),
      "无时区日期未要求用户选择",
    );
    await clickStable(frame, '[data-action="more"]');
    await clickStable(frame, '[data-action="chooseZone"]');
    await clickStable(frame, '[data-action="applyZone"][data-variant="system"]');
    const expected = await frame.evaluate(() => new Date(2026, 0, 1, 8, 0, 0).toISOString());
    await frame.waitForFunction(
      (utc) => [...document.querySelectorAll(".preview")].some((item) => item.textContent === utc),
      { timeout: 10000 },
      expected,
    );
    assert(
      await frame.evaluate(() =>
        [...document.querySelectorAll(".preview")].some((item) =>
          item.textContent.includes("2026-01-01 08:00:00.000 UTC")
        )
      ),
      "系统时区本地结果或偏移缺失",
    );
    await escapeClose();
  });

  await stage("S04 网址按需解码且不访问", async () => {
    const original = await selectAll("#url");
    const pageCount = (await browser.pages()).length;
    const frame = await panelOpen();
    assert(!await frame.$('[data-action="copyResult"]'), "确认前不应显示网址解码结果");
    await clickStable(frame, '[data-action="more"]');
    await clickStable(frame, '[data-action="confirmUrlDecode"]');
    await frame.waitForFunction(
      (expected) =>
        [...document.querySelectorAll(".preview")].some((item) => item.textContent === expected),
      { timeout: 10000 },
      decodeURIComponent(original),
    );
    assert((await browser.pages()).length === pageCount, "查看网址解码时创建了新标签");
    assert(forbiddenRequests.length === 0, "查看网址解码触发了外部请求");
    await escapeClose();
  });

  await stage("S09 真实 200% 缩放、键盘打开退出和中文桌面截图", async () => {
    const tabId = await navigate();
    const widthBefore = await source.evaluate(() => innerWidth);
    await worker.evaluate(async (id) => await chrome.tabs.setZoom(id, 2), tabId);
    const zoom = await worker.evaluate(async (id) => await chrome.tabs.getZoom(id), tabId);
    assert(Math.abs(zoom - 2) < 0.001, "浏览器未确认设置为 200% 缩放");
    await waitFor(
      async () => await source.evaluate(() => innerWidth) < widthBefore * 0.75,
      "浏览器 CSS 可视宽度没有随 200% 缩放变化",
    );
    await selectAll("#timestamp");
    const frame = await panelOpen();
    await frame.waitForFunction(() => document.documentElement.lang === "zh-CN", {
      timeout: 10000,
    });
    assert(
      await frame.evaluate(() => document.body.textContent.includes("2026-01-01T00:00:00.000Z")),
      "200% 缩放时没有显示时间结果",
    );
    const shot = path.join(evidence, "smart-selection-desktop-zh-CN-real-200.png");
    await source.screenshot({ path: shot });
    const stat = await Deno.stat(shot);
    assert(stat.size > 0, "中文桌面截图为空");
    console.log(`中文桌面截图：${shot}`);
    await escapeClose();
  });
  const finalTab = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
    source.url(),
  );
  await bounded(
    worker.evaluate(async (id) => await chrome.tabs.setZoom(id, 1), finalTab),
    10000,
    "恢复缩放命令超时",
  );
  await waitFor(async () => await source.evaluate(() => innerWidth) >= 1200, "恢复正常缩放失败");

  const dragFailures = [];
  await stage("S05 超过 16384 字符的真实上拖与完整复制", async () => {
    const original = await selectAll("#long");
    const size = new TextEncoder().encode(original).length;
    assert(
      original.length > 16384 && size < 65536 && original.endsWith("long-end"),
      "长选区范围不符合测试要求",
    );
    await dragSelection();
    const frame = await waitFrame();
    assert(
      await frame.evaluate(
        (message) => document.body.textContent.includes(message),
        catalog.smartSelectionStatusRecognitionLimit.message,
      ),
      "长选区缺少即时识别限额提示",
    );
    await copyAndCheck(frame, "copyOriginal", original);
  }).catch((error) => dragFailures.push(error));

  await stage("S05 超过 64 KiB 拒绝并提示", async () => {
    const original = await selectAll("#over");
    assert(new TextEncoder().encode(original).length > 65536, "超限选区准备失败");
    const before = copies.length;
    await dragSelection();
    const hud = await source.waitForFrame(
      (frame) => frame.url() === `${extensionBase}/pages/hud_page.html`,
      {
        timeout: 15000,
      },
    );
    await hud.waitForFunction((message) => document.body.textContent.includes(message), {
      timeout: 10000,
    }, catalog.smartSelectionStatusTooLarge.message);
    assert(!await visible(activeFrame()), "超限选区被静默截断后打开浮窗");
    assert(copies.length === before, "超限选区触发了复制");
  }).catch((error) => dragFailures.push(error));

  assert(forbiddenRequests.length === 0, `发现 ${forbiddenRequests.length} 个被阻止的外部请求`);
  if (dragFailures.length) {
    const safeMessages = new Set([
      "智能划词浮窗未打开",
      "长选区缺少即时识别限额提示",
      "浮窗按钮尚未稳定或鼠标无法命中",
      "剪贴板替身没有收到复制",
      "复制内容与完整原文或预览不一致",
      "复制完成后浮窗未关闭",
      "超限选区准备失败",
      "超限选区被静默截断后打开浮窗",
      "超限选区触发了复制",
    ]);
    const detail = dragFailures.map((error) =>
      safeMessages.has(error?.message) ? error.message : error?.name || "Error"
    );
    throw new Error(`${dragFailures.length} 项上拖验证未通过：${detail.join("、")}`);
  }
  console.log("保真专项完成；无头与合成剪贴板证据不代替用户人工验收。");
} finally {
  await browser?.disconnect().catch(() => {});
  if (process) {
    try {
      process.kill("SIGTERM");
    } catch (_) { /* 进程可能已结束。 */ }
    try {
      await bounded(process.status, 5000, "测试浏览器退出超时");
    } catch (_) {
      try {
        process.kill("SIGKILL");
      } catch (_) { /* 已退出。 */ }
      await bounded(process.status.catch(() => {}), 5000, "测试浏览器未退出").catch(() => {});
    }
  }
  await server.shutdown();
  if (userDataDir) await Deno.remove(userDataDir, { recursive: true }).catch(() => {});
  await Deno.remove(temporary, { recursive: true }).catch(() => {});
}
