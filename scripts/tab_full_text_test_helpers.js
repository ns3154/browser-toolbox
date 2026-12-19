// SPDX-License-Identifier: GPL-3.0-or-later
// 第二阶段专项共用：仅本地合成网页、独立无头浏览器和短期测试配置。
import * as path from "@std/path";

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
const fixtureRoot = path.join(root, "tests/fixtures/tab-full-text-search");
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function assert(value, message) {
  if (!value) throw new Error(message);
}

export async function bounded(task, timeout, message) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitFor(test, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await bounded(
      Promise.resolve().then(test),
      Math.max(1, deadline - Date.now()),
      message,
    );
    if (result) return result;
    await delay(50);
  }
  throw new Error(message);
}

export async function waitForFirstInstall(browser, extensionBase, timeout = 20000) {
  const deadline = Date.now() + timeout;
  const remaining = () => Math.max(1, deadline - Date.now());
  let target;
  try {
    target = await browser.waitForTarget(
      (item) => item.type() === "page" && item.url() === `${extensionBase}/pages/onboarding.html`,
      { timeout: remaining() },
    );
  } catch (error) {
    throw new Error("首次安装引导页未出现", { cause: error });
  }
  const page = await bounded(target.page(), remaining(), "首次安装引导页无法连接");
  assert(page, "首次安装引导页无法连接");
  try {
    await page.waitForFunction(() => document.readyState === "complete", {
      timeout: remaining(),
      polling: 50,
    });
  } catch (error) {
    throw new Error("首次安装引导页未加载完成", { cause: error });
  }
  await bounded(page.close(), remaining(), "首次安装引导页无法关闭");
  await waitFor(() => !browser.targets().includes(target), "首次安装引导页关闭未完成", remaining());
}

export async function startIsolatedBrowser(excludedPort = 0, extraArgs = []) {
  if (
    Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
    Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
  ) {
    throw new Error("全文搜索专项只允许自行启动独立无头浏览器，不能连接外部浏览器。");
  }
  const extension = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH");
  const executable = Deno.env.get("PUPPETEER_EXECUTABLE_PATH");
  if (!extension || !path.isAbsolute(extension) || !executable || !path.isAbsolute(executable)) {
    throw new Error("必须明确提供临时构建目录和 Chrome for Testing 可执行文件路径。");
  }
  if (
    !(await Deno.stat(path.join(extension, "manifest.json"))).isFile ||
    !(await Deno.stat(executable)).isFile
  ) throw new Error("测试扩展或浏览器不存在。");
  if (
    !Array.isArray(extraArgs) || extraArgs.some((value) =>
      typeof value !== "string" ||
      /^--(?:user-data-dir|load-extension|disable-extensions-except|remote-debugging|headless|host-resolver-rules|window-size|proxy-server|proxy-bypass-list)(?:=|$)/
        .test(value)
    )
  ) {
    throw new Error("附加参数不能覆盖隔离配置、浏览器或网络边界。");
  }
  // startBrowser 模块在导入时读取构建路径，因此必须在调用方准备临时构建后加载。
  const { startBrowser } = await import("./e2e_quick_tools.js");
  const started = await startBrowser(excludedPort, [
    "--disable-background-networking",
    "--window-size=1440,1100",
    "--proxy-server=http://127.0.0.1:9",
    "--proxy-bypass-list=localhost;127.0.0.1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ...extraArgs,
  ]);
  // 首次安装的引导页会抢走此隔离浏览器的活动标签；它不是本专项的测试对象。
  const closeOnboarding = async (target) => {
    if (target.type() !== "page" || !target.url().includes("/pages/onboarding.html")) return;
    const page = await target.page().catch(() => null);
    await page?.close().catch(() => {});
  };
  let closed = false;
  const isolated = {
    ...started,
    async close() {
      if (closed) return;
      closed = true;
      started.browser.off("targetcreated", closeOnboarding);
      started.browser.off("targetchanged", closeOnboarding);
      try {
        started.process.kill("SIGTERM");
      } catch (_) { /* 进程可能已退出。 */ }
      await Promise.race([started.browser.disconnect().catch(() => {}), delay(2000)]);
      const exited = await Promise.race([
        started.process.status.then(() => true).catch(() => true),
        delay(2000).then(() => false),
      ]);
      if (!exited) {
        try {
          started.process.kill("SIGKILL");
        } catch (_) { /* 进程可能刚退出。 */ }
        await started.process.status.catch(() => {});
      }
      if (!path.basename(started.userDataDir).startsWith("browser-toolbox-quick-tools-profile-")) {
        throw new Error("拒绝清理不属于本专项的配置目录。");
      }
      // 浏览器进程退出后，系统仍可能短暂占用 profile 里的文件；对“目录非空”做有界重试，
      // 避免清理失败掩盖已经通过的阶段结论。NotFound 视为已清理。
      for (let attempt = 0; ; attempt++) {
        try {
          await Deno.remove(started.userDataDir, { recursive: true });
          break;
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) break;
          const retryable = String(error?.message || "").includes("Directory not empty");
          if (!retryable || attempt >= 20) throw error;
          await delay(150);
        }
      }
    },
  };
  try {
    // CDP 可能先报告 worker target，再安装扩展 API；必须检查实际上下文，不用固定延时。
    const service = await waitFor(
      async () => {
        const target = started.browser.targets().find((item) =>
          item.type() === "service_worker" &&
          item.url().endsWith("/background_scripts/main.js")
        );
        if (!target) return false;
        try {
          const worker = await target.worker();
          const ready = await worker?.evaluate(() =>
            typeof chrome !== "undefined" &&
            Boolean(chrome.runtime && chrome.scripting?.executeScript)
          );
          return ready ? target : false;
        } catch (_) {
          return false;
        }
      },
      "独立扩展后台 API 未就绪",
      20000,
    );
    const extensionBase = `chrome-extension://${new URL(service.url()).hostname}`;
    // 新 profile 的安装事件在 API 可用后仍可能创建活动引导页。
    // 必须等真实引导页加载并关闭，才能开始依赖来源标签和窗口焦点的测试。
    await waitForFirstInstall(started.browser, extensionBase);
    started.browser.on("targetcreated", closeOnboarding);
    started.browser.on("targetchanged", closeOnboarding);
    await Promise.all(started.browser.targets().map(closeOnboarding));
    return isolated;
  } catch (error) {
    await isolated.close();
    throw error;
  }
}

export async function startFixtureServer() {
  const names = [
    "one",
    "two",
    "three",
    "empty",
    "other",
    "private",
    "multi",
    "protected",
    "protected-passage",
    "frame",
    "long",
    "sentinel",
  ];
  const pages = new Map();
  for (const name of names) {
    pages.set(`/${name}.html`, await Deno.readTextFile(path.join(fixtureRoot, `${name}.html`)));
  }
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
    const html = pages.get(pathname);
    if (!html) return new Response("Not found", { status: 404 });
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  });
  const origin = `http://127.0.0.1:${server.addr.port}`;
  return {
    server,
    origin,
    baseUrl: origin,
    port: server.addr.port,
    close: () => server.shutdown(),
  };
}

export async function guardPageNetwork(page, origin, blocked) {
  assert(Array.isArray(blocked), "网络记录必须是数组。");
  page.on("request", (request) => {
    const url = request.url();
    if (
      url.startsWith(`${origin}/`) || url.startsWith("chrome-extension:") ||
      url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank"
    ) {
      void request.continue().catch(() => {});
    } else {
      // 只记录次数，避免将查询或页面数据写入日志。
      blocked.push(true);
      void request.abort().catch(() => {});
    }
  });
  await page.setRequestInterception(true);
}

export async function focusSource(page) {
  await page.bringToFront();
  await page.mouse.click(1, 1);
  try {
    await page.waitForFunction(
      () => document.hasFocus() && document.visibilityState === "visible",
      { timeout: 15000, polling: 50 },
    );
  } catch (error) {
    const diagnostics = await page.evaluate(() => ({
      focused: document.hasFocus(),
      visibility: document.visibilityState,
      readyState: document.readyState,
      active: document.activeElement?.id || document.activeElement?.tagName || null,
    })).catch(() => null);
    throw new Error(`来源页未获得原生焦点：${JSON.stringify(diagnostics)}`, { cause: error });
  }
}

async function readSourceKeyboardState(worker, page, key, command) {
  return await worker.evaluate(async ({ url, key, command }) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || tab.url !== url) return { activeIsSource: false, runtime: null };
    let runtime = null;
    try {
      const [checked] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        world: "ISOLATED",
        args: [key, command],
        func: (key, command) => {
          const host = globalThis.BrowserToolboxRuntimeHostInstance;
          const mode = typeof normalMode === "undefined" ? null : normalMode;
          return {
            documentFocused: document.hasFocus(),
            visible: !document.hidden,
            runtimeActive: host?.state === "active",
            modeActive: mode?.modeIsActive === true,
            mappingCorrect: mode?.keyMapping?.[key]?.command === command,
          };
        },
      });
      runtime = checked?.result || null;
    } catch (_) { /* 失败时只保留原生标签与窗口信息。 */ }
    return {
      activeIsSource: true,
      active: tab.active,
      windowFocused: (await chrome.windows.get(tab.windowId)).focused,
      runtime,
    };
  }, { url: page.url(), key, command });
}

function keyboardReady(state) {
  const runtime = state?.runtime;
  return Boolean(state?.activeIsSource && state.active &&
    runtime?.documentFocused && runtime.visible && runtime.runtimeActive &&
    runtime.modeActive && runtime.mappingCorrect && state.windowFocused);
}

export async function waitForSourceReady(
  worker,
  page,
  key = ":",
  command = "BrowserToolbox.openCommandCenter",
  { timeout = 15000, label = "来源页", click = true } = {},
) {
  // 无头 Linux 的多窗口环境中，CDP 的 bringToFront 不保证原生窗口聚焦；
  // 先让扩展 API 聚焦目标标签所在窗口并激活标签。
  await waitFor(() =>
    worker.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      const matching = tabs.filter((candidate) => candidate.url === url);
      if (matching.length !== 1) return false;
      const [tab] = matching;
      await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.tabs.update(tab.id, { active: true });
      return true;
    }, page.url()), "来源标签无法唯一激活", 5000);
  // click=false 不做真实点击，只切回来源页并保留已有焦点元素与选区。
  if (click) await focusSource(page);
  else await page.bringToFront();
  const message = `${label}键盘运行时未就绪`;
  try {
    return await waitFor(async () =>
      keyboardReady(await readSourceKeyboardState(worker, page, key, command)),
    message, timeout);
  } catch (error) {
    const state = await readSourceKeyboardState(worker, page, key, command).catch(() => null);
    throw new Error(`${message}：${JSON.stringify(state)}`, { cause: error });
  }
}

export async function waitNormalMode(worker, page, key, command) {
  // 只读等待：不激活窗口、不点击页面，避免改变已有选区或焦点。
  return await waitFor(async () =>
    keyboardReady(await readSourceKeyboardState(worker, page, key, command)),
  "来源页键盘运行时未就绪");
}

export async function clickReal(page, frame, selector) {
  const target = await frame.waitForSelector(selector, { visible: true, timeout: 10000 });
  await frame.evaluate(() => {
    if (globalThis.__tabFullTextTestPointerInstalled) return;
    globalThis.__tabFullTextTestPointerInstalled = true;
    document.addEventListener("pointermove", (event) => {
      if (event.isTrusted) globalThis.__tabFullTextTestPointerTarget = event.target;
    }, true);
  });
  const deadline = Date.now() + 5000;
  let hit = false;
  while (Date.now() < deadline && !hit) {
    const box = await target.boundingBox();
    if (!box) break;
    await page.mouse.move(Math.max(0, box.x - 2), Math.max(0, box.y - 2));
    await frame.evaluate(() => {
      globalThis.__tabFullTextTestPointerTarget = null;
    });
    await target.hover();
    try {
      await frame.waitForFunction(
        (selector) => {
          const item = document.querySelector(selector),
            pointer = globalThis.__tabFullTextTestPointerTarget;
          return Boolean(item && pointer && (item === pointer || item.contains(pointer)));
        },
        // 无头环境偶尔不持续产生帧回调；用间隔轮询检查真实指针命中，避免空等。
        { timeout: Math.min(400, Math.max(1, deadline - Date.now())), polling: 25 },
        selector,
      );
      const first = await target.boundingBox();
      await frame.evaluate(() =>
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
      const second = await target.boundingBox();
      hit = Boolean(
        first && second &&
          ["x", "y", "width", "height"].every((key) => Math.abs(first[key] - second[key]) < 0.5),
      );
    } catch (_) { /* 只重试指针移入，不重试点击。 */ }
    if (!hit) await delay(50);
  }
  assert(hit, `测试按钮未被真实指针命中，已停止点击：${selector}`);
  await page.mouse.down();
  await page.mouse.up();
}

export async function keyStroke(page, key) {
  const down = page.keyboard.down(key), up = page.keyboard.up(key);
  await bounded(Promise.all([down, up]), 8000, "真实按键回执超时");
}
