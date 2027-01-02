#!/usr/bin/env -S deno run --allow-read --allow-write --allow-env --allow-net --allow-run --allow-sys

// 快捷工具和原始文档格式化器的独立浏览器 E2E；只使用本地 fixture、独立 profile 和本地扩展目录。
import puppeteer from "npm:puppeteer";
import { deepStrictEqual, rejects } from "node:assert/strict";
import { clickReal, waitForSourceReady } from "../helpers/tab_full_text_test_helpers.js";

const projectRoot = decodeURIComponent(new URL("../../../", import.meta.url).pathname).replace(/\/$/, "");
const extensionPath = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH") ||
  `${projectRoot}/dist/browser-toolbox`;
const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") ||
  puppeteer.executablePath();
const headless = Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") !== "false";
if (!headless && Deno.env.get("BROWSER_TOOLBOX_ALLOW_HEADED_TESTS") !== "true") {
  throw new Error("有头测试须先获得用户明确授权；常规测试只使用无头浏览器。");
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function withTimeout(task, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runStage(browser, name, task) {
  const started = Date.now();
  console.log(`快捷工具 E2E 阶段开始：${name}`);
  try {
    await withTimeout(task(), 90000, `快捷工具 E2E 阶段“${name}”超过 90000 毫秒。`);
    console.log(`快捷工具 E2E 阶段通过：${name}（${Date.now() - started} 毫秒）`);
  } catch (error) {
    console.error(`快捷工具 E2E 阶段失败：${name}；浏览器目标：${
      browser.targets().map((target) => `${target.type()} ${target.url()}`).join(" | ")
    }`);
    throw error;
  }
}

async function waitFor(predicate, timeout = 10000, interval = 50) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await withTimeout(
      predicate(), Math.max(1, deadline - Date.now()), "快捷工具 E2E 等待条件超时。",
    );
    if (result) return result;
    await sleep(interval);
  }
  throw new Error("快捷工具 E2E 等待条件超时。");
}

async function focusTargetPage(browser, page) {
  // 新 profile 安装扩展后后台可能异步打开引导页并抢占前台，截图前先关闭引导页并切回目标标签。
  for (const candidate of await browser.pages()) {
    if (candidate !== page && candidate.url().includes("/pages/onboarding.html")) {
      await candidate.close().catch(() => {});
    }
  }
  await page.bringToFront();
}

// 原生弹窗或上一阶段的标签关闭后，无头 Chrome 偶尔仍在回收 CDP 会话，
// 此时创建新目标会报 “Session with given id not found”。只对这一种瞬时错误
// 做有界重试；其他错误原样抛出。
async function newPage(browser) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await browser.newPage();
    } catch (error) {
      if (!headless || attempt >= 9 ||
        !error.message.includes("(Target.createTarget): Session with given id not found")) {
        throw error;
      }
      await sleep(150);
    }
  }
}

function response(body, contentType) {
  return new Response(body, { headers: { "content-type": contentType } });
}

const xmlParagraph = "<p><b>左</b>\n\n        <i>右</i></p>";
const continuedJavaScript = ['const label = "left\\', '    right";'].join("\n");
const continuedCss = [".label::before {", '  content: "left\\', '    right";', "}"].join("\n");
const oversizedJson = JSON.stringify(Array(3).fill("x".repeat(1024 * 1024)));
const largeJs = Array.from(
  { length: 4500 },
  (_, index) => `function item${index}() { return "payload_${index}_value_padding_text_12345"; }`,
).join("\n");

export async function startFixtureServer() {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0 }, (request) => {
    const path = new URL(request.url).pathname;
    switch (path) {
      case "/json":
        return response(
          '{"z":9007199254740993,"a":"<img src=x onerror=alert(1)>","a":3,"ratio":-1.5e+4,"ok":true}',
          "application/json; charset=utf-8",
        );
      case "/invalid-json":
        return response('{"missing":', "application/json; charset=utf-8");
      case "/startup-dedup":
        return response("<!doctype html><title>启动去重测试</title>", "text/html; charset=utf-8");
      case "/startup-existing":
        return response("<!doctype html><title>外部链接测试</title>", "text/html; charset=utf-8");
      case "/oversized-json":
        return response(oversizedJson, "application/json; charset=utf-8");
      case "/oversized.json":
        return response(oversizedJson, "text/plain; charset=utf-8");
      case "/xml":
        return response(
          `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE root [<!ELEMENT root ANY>]>\n<!-- keep -->\n<root xmlns:x="urn:test" a="x y">\n  <x:item><![CDATA[a < b]]></x:item>\n  <empty />\n  <value>&amp;  text  </value>\n  <space xml:space="preserve">   </space>\n  <p>你好<b>世界</b>！</p>\n  ${xmlParagraph}\n</root>\n`,
          "application/xml; charset=utf-8",
        );
      case "/css":
        return response('.card{content:"}";background:url("data:image/svg+xml,<svg>{}</svg>")}', "text/css; charset=utf-8");
      case "/javascript":
        return response('const re=/[{}]/g;function run(){return `${re}`;}', "application/javascript; charset=utf-8");
      case "/price.js":
        return response("export function price(){return\n42;}export function total(){const n=41\nreturn n+1;}", "application/javascript; charset=utf-8");
      case "/label.js":
        return response(["export function label() {", "const text = `A  ", "B`;", "return text;", "}"].join("\n"),
          "application/javascript; charset=utf-8");
      case "/css-continued":
        return response(continuedCss, "text/css; charset=utf-8");
      case "/javascript-continued":
        return response(continuedJavaScript, "application/javascript; charset=utf-8");
      case "/java":
        return response('public record Demo(String text){String value="}";}', "text/x-java-source; charset=utf-8");
      case "/large-js":
        return response(largeJs, "application/javascript; charset=utf-8");
      case "/html":
        return response(
          "<!doctype html><html><body><h1>ordinary page</h1><pre>{\"not\":\"a formatter target\"}</pre></body></html>",
          "text/html; charset=utf-8",
        );
      default:
        return new Response("Not found", { status: 404 });
    }
  });
  return { server, baseUrl: `http://127.0.0.1:${server.addr.port}` };
}

async function browserEndpoint(userDataDir, excludedPort, signal) {
  // 由 Chrome 分配端口，只认本次新建目录的完整端点。文件刚创建时可能尚未写完。
  const record = await waitFor(async () => {
    signal.throwIfAborted();
    let text;
    try {
      text = await Deno.readTextFile(userDataDir + "/DevToolsActivePort", { signal });
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
    return /^([1-9]\d{0,4})\r?\n(\/devtools\/browser\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\r?\n?$/i.exec(text);
  });
  const port = Number(record[1]);
  assert(port < 65536 && port !== excludedPort, "快捷工具 E2E 调试端口无效。");
  return "ws://127.0.0.1:" + port + record[2];
}

async function connectBrowser(connector, browserWSEndpoint, signal, deadline) {
  signal.throwIfAborted();
  const canceled = Promise.withResolvers();
  const timeout = "快捷工具 E2E 等待连接超时。";
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new Error(timeout);
  let finished = false;
  const onAbort = () => canceled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    // 连接尚未返回时先让外层回收进程。迟到的连接只断开，不能再交给业务阶段。
    const connected = Promise.resolve(connector.connect({ browserWSEndpoint })).then(async (browser) => {
      if (finished || signal.aborted || performance.now() >= deadline) {
        await browser.disconnect();
        signal.throwIfAborted();
        throw new Error(timeout);
      }
      return browser;
    });
    return await withTimeout(Promise.race([connected, canceled.promise]), remaining, timeout);
  } finally {
    finished = true;
    signal.removeEventListener("abort", onAbort);
  }
}

async function stopBrowserProcess(process) {
  // 只向本次 spawn 返回的子进程发信号。正常退出未获确认才强制终止，两次等待都有上限。
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try {
      process.kill(signal);
    } catch { /* 进程可能已自行退出，仍通过原句柄确认。 */ }
    try {
      await withTimeout(process.status, 2000, "浏览器退出超时");
      return true;
    } catch { /* 最后一次等待失败也要继续回收临时目录。 */ }
  }
  console.warn("快捷工具 E2E 未能确认本次浏览器进程退出。");
  return false;
}

async function removeBrowserProfile(userDataDir) {
  const budget = 2000;
  const deadline = performance.now() + budget;
  let stopped = false;
  const expired = () => stopped || performance.now() >= deadline;
  const classify = (error) => {
    const matches = (...values) => values.includes(error?.name) || values.includes(error?.code);
    if (matches("PermissionDenied", "NotCapable", "EACCES", "EPERM")) return "权限不足";
    if (matches("NotFound", "ENOENT")) return "路径缺失";
    if (matches("DirectoryNotEmpty", "NotEmpty", "ENOTEMPTY")) return "目录非空";
    if (matches("Busy", "ResourceBusy", "EBUSY")) return "目录占用";
    // 部分运行时只给出通用错误，限定 Linux 系统错误前缀，绝不输出原文或路径。
    if (Deno.build.os === "linux" && error?.name === "Error") {
      if (/^Directory not empty \(os error 39\)/.test(error.message)) return "目录非空";
      if (/^Device or resource busy \(os error 16\)/.test(error.message)) return "目录占用";
    }
    return "其他错误";
  };
  const remove = async () => {
    let delay = 25;
    while (!expired()) {
      try {
        await Deno.remove(userDataDir, { recursive: true });
        return expired() ? "超时" : null;
      } catch (error) {
        const reason = classify(error);
        if (reason === "路径缺失") {
          // 递归删除可能只遇到消失的子文件，必须单独核对根目录本身。
          if (expired()) return "超时";
          try {
            const root = await Deno.lstat(userDataDir);
            if (!root.isDirectory) return "根目录类型异常";
          } catch (probeError) {
            if (expired()) return "超时";
            const probe = classify(probeError);
            return probe === "路径缺失" ? null : probe;
          }
        } else if (reason !== "目录非空" && reason !== "目录占用") {
          return reason;
        }
        if (stopped || deadline - performance.now() <= delay) return reason;
        await sleep(delay);
        delay = Math.min(delay * 2, 200);
      }
    }
    return "超时";
  };
  let failure;
  try {
    failure = await withTimeout(Promise.resolve().then(remove), budget, "超时");
  } catch {
    failure = "超时";
  } finally {
    // 超时无法撤销已提交的文件操作，迟到的结果不得触发下一轮删除。
    stopped = true;
  }
  if (!failure) return true;
  console.warn(`快捷工具 E2E 未能确认本次临时目录已清理（${failure}）。`);
  return false;
}

export async function startBrowser(excludedPort, extraArgs = [], connector = puppeteer, signal) {
  // 主入口统一处理停止，其余调用方仅在启动器持有资源期间监听终止信号。
  const controller = signal ? null : new AbortController();
  const listen = controller && Deno.build.os !== "windows";
  const onTerminate = () => controller.abort();
  signal ??= controller.signal;
  if (listen) {
    Deno.addSignalListener("SIGTERM", onTerminate);
    Deno.addSignalListener("SIGINT", onTerminate);
  }
  let process, userDataDir;
  try {
    signal.throwIfAborted();
    userDataDir = await Deno.makeTempDir({ prefix: "browser-toolbox-quick-tools-profile-" });
    signal.throwIfAborted();
    // Linux 下 Chromium 的 chrome.i18n.getUILanguage() 读取 LANGUAGE/LANG 而非 --lang 参数。
    const langArg = extraArgs.find((arg) => typeof arg === "string" && arg.startsWith("--lang="));
    const langCode = langArg ? langArg.slice("--lang=".length).trim() : "";
    const linuxLocaleEnv =
      Deno.build.os === "linux" && /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,4})*$/.test(langCode)
        ? (() => {
          const posix = langCode.replaceAll("-", "_");
          const base = posix.split("_")[0];
          return {
            LANGUAGE: base !== posix ? `${posix}:${base}` : posix,
            LANG: `${posix}.UTF-8`,
            LC_MESSAGES: `${posix}.UTF-8`,
            LC_ALL: "",
          };
        })()
        : undefined;
    process = new Deno.Command(executablePath, {
      ...(linuxLocaleEnv ? { env: linuxLocaleEnv } : {}),
      args: [
        ...(headless ? ["--headless=new"] : []),
        ...extraArgs,
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--remote-allow-origins=*",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        "--no-first-run",
        "--no-default-browser-check",
        "about:blank",
      ],
      stdout: "null",
      stderr: "null",
    }).spawn();
    // 文件出现和 CDP 实际就绪共用原来的十秒预算，不因连接挂起重试。
    const deadline = performance.now() + 10000;
    const endpoint = await browserEndpoint(userDataDir, excludedPort, signal);
    const browser = await connectBrowser(connector, endpoint, signal, deadline);
    return { browser, process, userDataDir };
  } catch (error) {
    // 成功返回前，调用方还拿不到清理句柄。扩展加载目录始终由调用方管理。
    if (process) await stopBrowserProcess(process);
    if (userDataDir) await removeBrowserProfile(userDataDir);
    throw error;
  } finally {
    if (listen) {
      Deno.removeSignalListener("SIGINT", onTerminate);
      Deno.removeSignalListener("SIGTERM", onTerminate);
    }
  }
}

async function hasExtensionPage(browser, id) {
  const probe = await newPage(browser);
  try {
    const response = await probe.goto(`chrome-extension://${id}/pages/tools/index.html`, {
      waitUntil: "domcontentloaded",
      timeout: 2000,
    });
    return response?.status() === 200 && Boolean(await probe.$("[data-tool-page='true']"));
  } catch (_) {
    return false;
  } finally {
    await probe.close().catch(() => {});
  }
}

async function extensionId(browser) {
  return waitFor(async () => {
    const configuredId = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_ID");
    if (configuredId && await hasExtensionPage(browser, configuredId)) return configuredId;
    const workers = browser.targets().filter((target) =>
      target.type() === "service_worker" && target.url().startsWith("chrome-extension://")
    );
    for (const worker of workers) {
      const id = worker.url().split("/")[2];
      if (await hasExtensionPage(browser, id)) return id;
    }
    return null;
  });
}

async function openTool(browser, id, toolId, source = "action") {
  const page = await newPage(browser);
  await page.bringToFront();
  await page.goto(
    `chrome-extension://${id}/pages/tools/index.html?tool=${encodeURIComponent(toolId)}&source=${source}`,
    { waitUntil: "load" },
  );
  await page.waitForSelector("[data-tool-page='true']", { timeout: 10000 });
  await page.waitForSelector('body[data-tool-ready="true"]', { timeout: 10000 });
  return page;
}

async function setTextarea(page, selector, value) {
  await page.$eval(selector, (element, nextValue) => {
    element.value = nextValue;
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

async function clickVisible(page, selector) {
  await page.$eval(selector, (element) => {
    const scroller = element.closest(".browser-toolbox-tool-header-toolbar");
    if (scroller && scroller.scrollWidth > scroller.clientWidth) {
      const elementBox = element.getBoundingClientRect();
      const scrollerBox = scroller.getBoundingClientRect();
      scroller.scrollLeft += elementBox.left < scrollerBox.left
        ? elementBox.left - scrollerBox.left
        : elementBox.right > scrollerBox.right
        ? elementBox.right - scrollerBox.right
        : 0;
    }
    element.click();
  });
}

async function clickDocumentButton(page, action) {
  await page.click(`.browser-toolbox-document-toolbar [data-document-action="${action}"]`);
}

// 不依赖 target.page()。弹窗每次渲染都可能替换整棵树，只在同一次求值中查找并测量节点。
export async function openNativePopup(browser, controller, fixture, mode = "site") {
  await fixture.bringToFront();
  const sourceId = await waitFor(() => controller.evaluate(async (url, mode) => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.url !== url || tab.pendingUrl || tab.status !== "complete") return null;
    // about:blank 可能没有可访问的顶层文档。仍核对活动标签，并在弹窗内检查受限态。
    if (mode === "restricted" && url === "about:blank") return tab.id;
    const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
    return frame?.documentId && frame.url === url && tab.id;
  }, fixture.url(), mode));
  const url = await controller.evaluate(() => chrome.runtime.getURL("pages/action.html"));
  const previous = new Set(browser.targets());
  await controller.evaluate(() => chrome.action.openPopup());
  const target = await browser.waitForTarget((candidate) =>
    !previous.has(candidate) && candidate.url() === url, { timeout: 10000 });
  const session = await target.createCDPSession();
  const read = async (fn, ...args) => {
    const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    }
    return result.value;
  };
  const until = async (fn, ...args) => {
    try {
      return await waitFor(() => read(fn, ...args));
    } catch (error) {
      const state = await read(() => ({
        height: innerHeight, width: innerWidth, focus: document.activeElement?.id,
        drawer: document.querySelector("#bt-popup-drawer-toggle")?.getAttribute("aria-expanded"),
        site: document.querySelector("#bt-popup-site-toggle")?.disabled,
        manage: !!document.querySelector(".bt-popup-manage-link"),
        banner: document.querySelector(".bt-popup-banner-text")?.textContent,
        detailLists: document.querySelectorAll(".bt-popup-banner-details ul").length,
        mouse: document.querySelector("#bt-popup-module-mouse")?.checked,
        wheel: document.querySelector("#bt-popup-module-wheel")?.checked,
        errors: [...document.querySelectorAll("[data-error-for]")].map((node) => node.dataset.errorFor),
      })).catch(() => null);
      throw new Error(`原生弹窗状态异常 ${JSON.stringify(state)}，等待 ${fn}`, { cause: error });
    }
  };
  const closed = async () => {
    await waitFor(async () => !browser.targets().includes(target));
    await session.detach().catch(() => {});
  };
  const close = async () => {
    if (browser.targets().includes(target)) {
      await read(() => window.close()).catch(() => {});
    }
    await closed();
  };
  const click = async (selector, { closes = false } = {}) => {
    const { x, y } = await until(async (selector) => {
      const node = document.querySelector(selector);
      const root = document.scrollingElement;
      if (!node || node.disabled || root !== document.documentElement) return null;
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      // 弹出提示或换行后，底栏可能落在折叠线下。只滚动根文档，下一次重新取节点并验命中。
      if (r.top < -1 || r.bottom > root.clientHeight + 1) {
        root.scrollBy({ top: r.top + (r.height - root.clientHeight) / 2, behavior: "instant" });
        return null;
      }
      // 首屏和设置变更会先装配，再用后台结果替换节点。按下前确认两帧内仍是同一控件。
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (node !== document.querySelector(selector) || node.disabled) return null;
      const current = node.getBoundingClientRect();
      if (["x", "y", "width", "height"].some((key) => current[key] !== r[key]) ||
        current.bottom > root.clientHeight + 1) return null;
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (r.left < -1 || r.right > root.clientWidth + 1 ||
        !(node.contains(hit) || node.labels?.[0]?.contains(hit))) return null;
      return { x, y };
    }, selector);
    await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    const event = { x, y, button: "left", clickCount: 1 };
    await session.send("Input.dispatchMouseEvent", { ...event, type: "mousePressed" });
    try {
      await session.send("Input.dispatchMouseEvent", { ...event, type: "mouseReleased" });
    } catch (error) {
      if (!closes || !/closed|detached/i.test(error.message)) throw error;
    }
    if (closes) await closed();
  };
  const press = async (code, shift = false) => {
    const event = {
      code, key: code === "Space" ? " " : code,
      windowsVirtualKeyCode: code === "Space" ? 32 : 9, modifiers: shift ? 8 : 0,
    };
    await session.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
    await session.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  };
  try {
    await until((mode) => {
      const root = document.querySelector(".bt-popup-surface.is-native-popup");
      if (document.readyState !== "complete" || !root?.querySelector(".bt-popup-header") ||
        !root.querySelector(".bt-popup-footer") || innerHeight <= 25) return false;
      if (mode === "restricted") {
        return !!root.querySelector("#bt-popup-site-toggle:disabled") &&
          root.querySelector(".bt-popup-banner-text")?.textContent ===
            BrowserToolboxI18n.message("popupPageRestricted");
      }
      const ready = mode === "review"
        ? !!root.querySelector(".bt-popup-manage-link") &&
          root.querySelector(".bt-popup-banner-action")?.textContent === BrowserToolboxI18n.message("popupViewDetails")
        : !!root.querySelector("#bt-popup-site-toggle:enabled");
      return ready && (!root.querySelector('[data-block-id="action:tabs"]') ||
          !!root.querySelector('[data-block-id="action:tabs"] .bt-popup-block-meta span:not(.bt-popup-chevron)')) &&
        (!root.querySelector('[data-block-id="block:linkCopy"]') ||
          !!root.querySelector("#bt-popup-preview-link:enabled"));
    }, mode);
    await read(async () => { await document.fonts.ready; });
    return { read, until, click, press, closed, close, sourceId, session };
  } catch (error) {
    await close();
    throw error;
  }
}

// 用同一个量尺读取两份真实 DOM。动态站名、标签计数不是积木名称。
async function popupGrid(contentWidth) {
  await document.fonts.ready;
  const root = document.querySelector(".bt-popup-surface");
  // 原生长弹窗给根滚动条留出空间。只在设置页按相同净宽复测，测完立即恢复。
  if (contentWidth !== undefined) {
    if (!root.classList.contains("is-preview")) throw new Error("禁止调整原生弹窗宽度");
    root.style.minWidth = root.style.width = `${contentWidth}px`;
  }
  const box = root.getBoundingClientRect();
  const cells = [...root.querySelectorAll(".bt-popup-cell")].map((cell) => {
    const label = cell.querySelector(".bt-popup-block-text");
    const row = cell.parentElement;
    const r = cell.getBoundingClientRect();
    return {
      id: cell.dataset.blockId, zone: row.parentElement.dataset.zone,
      row: [...row.parentElement.querySelectorAll(".bt-popup-row")].indexOf(row),
      text: (label || cell).textContent.trim(), cols: Number(cell.dataset.cols),
      span: getComputedStyle(cell).gridColumnStart,
      align: label ? getComputedStyle(label).textAlign : null,
      left: r.left - box.left, right: r.right - box.left,
      top: r.top - box.top, bottom: r.bottom - box.top,
    };
  });
  const scroller = document.scrollingElement;
  const grid = {
    width: box.width, cells, lang: document.documentElement.lang, available: scroller.clientWidth,
    scrolling: scroller.scrollHeight > scroller.clientHeight,
    mainRows: root.querySelectorAll('[data-zone="main"] .bt-popup-row').length,
    drawerRows: root.querySelectorAll('[data-zone="drawer"] .bt-popup-row').length,
    empty: !!root.querySelector(".bt-popup-empty-main"),
    more: root.querySelector(".bt-popup-footer-more")?.textContent.trim(),
  };
  if (contentWidth !== undefined) {
    root.style.removeProperty("width");
    root.style.removeProperty("min-width");
  }
  return grid;
}

function comparePopupGrids(name, actual, preview, expected) {
  const [main, drawer, mainRows, drawerRows] = expected;
  const width = name === "allLarge" && actual.scrolling ? Math.min(284, actual.available) : 284;
  for (const grid of [actual, preview]) {
    assert(Math.abs(grid.width - width) <= 1 && grid.mainRows === mainRows &&
      grid.drawerRows === drawerRows && grid.cells.length === main + drawer &&
      grid.cells.filter((cell) => cell.zone === "main").length === main &&
      new Set(grid.cells.map((cell) => cell.id)).size === main + drawer &&
      grid.empty === (main === 0) && !!grid.more, `${name} 装配或行数错误：${JSON.stringify(grid)}`);
  }
  assert(actual.lang === preview.lang && actual.more === preview.more,
    `${name} 原生与预览语言或底栏不一致`);
  for (const [index, cell] of actual.cells.entries()) {
    const other = preview.cells[index];
    assert(cell.text && cell.span === `span ${cell.cols}` &&
      ["id", "zone", "row", "text", "cols", "span", "align"].every((key) => cell[key] === other[key]) &&
      [cell, other].every((item) => item.right > item.left && item.bottom > item.top) &&
      ["left", "right", "top", "bottom"].every((key) => Math.abs(cell[key] - other[key]) <= 1),
      `${name} 第 ${index + 1} 块原生与预览不一致：${JSON.stringify({ cell, other })}`);
  }
}

async function testNativeDrawer(popup) {
  const { read, press, until } = popup;
  await read(() => document.querySelector("#bt-popup-session-toggle").focus());
  await press("Tab");
  const focusOnToggle = (expanded) => {
    const button = document.getElementById("bt-popup-drawer-toggle");
    return button && button === document.activeElement && button.matches(":focus-visible") &&
      button.getAttribute("aria-controls") === "bt-popup-drawer" &&
      button.getAttribute("aria-expanded") === String(expanded) &&
      document.getElementById("bt-popup-drawer").hidden === !expanded;
  };
  await until(focusOnToggle, false);
  await press("Space");
  await until(focusOnToggle, true);
  await until(() => {
    const first = document.querySelector("#bt-popup-drawer button");
    const r = first.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 1 &&
      first.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  // 抽屉位于底栏前，从“更多”逆向 Tab 到首项，再顺向回到触发按钮。
  const order = await read(() => [
    ...document.querySelectorAll("#bt-popup-drawer :is(button,input):enabled, #bt-popup-session-toggle"),
  ].map((el) => el.id));
  assert(order.length === 13 && order[0] === "bt-popup-block-tool-config-convert" &&
    order.includes("bt-popup-module-keyboard"), `抽屉键盘顺序不完整：${JSON.stringify(order)}`);
  for (const id of [...order].reverse()) {
    await press("Tab", true);
    const focus = await read(() => ({
      id: document.activeElement?.id, visible: document.activeElement?.matches(":focus-visible"),
    }));
    assert(focus.id === id && focus.visible, `Shift+Tab 应到达 ${id}：${JSON.stringify(focus)}`);
  }
  for (let i = 0; i < order.length; i++) await press("Tab");
  await until(focusOnToggle, true);
  await press("Space");
  await until(focusOnToggle, false);
  await press("Tab", true);
  await press("Tab", true);
  assert(await read(() => document.activeElement?.dataset.blockId === "action:commandCenter"),
    "抽屉收起后隐藏项不得进入 Tab 顺序");
}

async function testNativeSessions(popup) {
  const { click, until } = popup;
  await click("#bt-popup-drawer-toggle");
  await until(() => !document.querySelector("#bt-popup-drawer").hidden &&
    ["mouse", "keyboard", "superDrag", "wheel"].every((name) =>
      document.querySelector(`#bt-popup-module-${name}:enabled:checked`)));
  // 每次等真实存储和重绘都完成，再操作新节点。
  for (const name of ["mouse", "superDrag", "wheel"]) {
    await click(`#bt-popup-module-${name}`);
    await until(async (name) => {
      const key = "browserToolboxSessionOverrides";
      const state = (await chrome.storage.session.get(key))[key];
      return state?.[name] === false && (name !== "wheel" || state.rocker === false) &&
        document.querySelector(`#bt-popup-module-${name}`)?.checked === false &&
        document.querySelector(".bt-popup-banner-text")?.textContent ===
          BrowserToolboxI18n.message("popupPartialSessionBanner");
    }, name);
  }
  const restored = async () => {
    const key = "browserToolboxSessionOverrides";
    const toggles = [...document.querySelectorAll("#bt-popup-drawer input[data-module-key]")];
    return !Object.hasOwn(await chrome.storage.session.get(key), key) &&
      !document.querySelector(".bt-popup-session-hint, .bt-popup-banner") &&
      !!document.querySelector("#bt-popup-site-toggle:enabled:checked") &&
      document.querySelector("#bt-popup-session-toggle:enabled")?.textContent.trim() ===
        BrowserToolboxI18n.message("disableForSession") &&
      toggles.length === 4 && toggles.every((node) => !node.disabled && node.checked);
  };
  await until(async () => {
    const state = (await chrome.storage.session.get("browserToolboxSessionOverrides"))
      .browserToolboxSessionOverrides;
    return ["mouse", "superDrag", "wheel", "rocker"].every((key) => state?.[key] === false);
  });
  await click("#bt-popup-session-toggle");
  await until(restored);
  await click("#bt-popup-session-toggle");
  await until(async () => {
    const key = "browserToolboxSessionOverrides";
    const state = (await chrome.storage.session.get(key))[key];
    const toggles = [...document.querySelectorAll("#bt-popup-drawer input[data-module-key]")];
    return state?.enabled === false && Object.keys(state).length === 1 &&
      document.querySelector(".bt-popup-banner-text")?.textContent === BrowserToolboxI18n.message("popupAllSitesPaused") &&
      document.querySelector("#bt-popup-session-toggle:enabled")?.textContent.trim() === BrowserToolboxI18n.message("restoreSession") &&
      !!document.querySelector("#bt-popup-site-toggle:disabled") &&
      toggles.length === 4 && toggles.every((node) => node.disabled && !node.checked);
  });
  await click("#bt-popup-session-toggle");
  await until(restored);
  await click("#bt-popup-drawer-toggle");
  await until(() => document.querySelector("#bt-popup-drawer").hidden &&
    document.activeElement === document.querySelector("#bt-popup-drawer-toggle"));
}

async function checkPopupReview(page, sourceId, rules, pickIndex) {
  await page.waitForSelector('[data-settings-ready="true"]');
  await page.waitForSelector("#site-rule-alternatives:not([hidden]) #site-rule-matching", { visible: true });
  const result = await page.evaluate(async ({ sourceId, rules }) => {
    const tab = await chrome.tabs.getCurrent();
    const options = [...document.querySelector("#site-rule-matching").options];
    const badge = (matched) => BrowserToolboxI18n.message(
      matched ? "popupReviewMatchedBadge" : "popupReviewSameOriginBadge",
    );
    const expected = sourceId ? [1, 0, 2] : [0];
    return {
      opener: sourceId != null ? tab.openerTabId === sourceId :
        tab.openerTabId == null || tab.openerTabId === chrome.tabs.TAB_ID_NONE,
      route: !location.search && location.hash === "#siteRules" &&
        !document.querySelector('[data-panel="siteRules"]').hidden,
      clean: document.querySelector("#save-settings").disabled &&
        document.querySelector("#site-rule-create-exact").hidden &&
        document.querySelectorAll("#site-rules tr[data-rule-id]").length === rules.length &&
        ![...document.querySelectorAll("input,textarea")].some((input) => input.value.includes("private-probe")),
      hint: document.querySelector("#site-rule-choice-hint").textContent === BrowserToolboxI18n.message(
        sourceId ? "popupReviewMatchedSourceHint" : "popupReviewOriginOnlyHint",
      ),
      candidates: options.length === expected.length && expected.every((index, position) => {
        const rule = rules[index];
        const option = options[position];
        return option.value === rule.id && option.text.includes(rule.pattern) &&
          option.text.includes(badge(sourceId && index !== 2));
      }),
    };
  }, { sourceId, rules });
  assert(Object.values(result).every(Boolean), `站点管理缺少来源、候选或只读保护：${JSON.stringify(result)}`);
  const chosen = rules[pickIndex];
  await page.select("#site-rule-matching", chosen.id);
  await page.click("#site-rule-edit-match");
  await page.waitForFunction(({ id, pattern }) => {
    const field = document.activeElement;
    return field.matches('[data-field="pattern"]') && field.closest("tr")?.dataset.ruleId === id &&
      field.value === pattern && field.getClientRects().length &&
      document.querySelector("#save-settings").disabled;
  }, { timeout: 10000 }, chosen);
}

async function testNativeSiteReview(browser, controller, fixture, setSettings, initial) {
  const origin = new URL(fixture.url()).origin;
  const rules = [`${origin}/*`, `${origin}/html*`, `${origin}/other/*`, "https://other.example.invalid/*"]
    .map((pattern, index) => ({
      id: `e2e-review-${index}`, matchType: "glob", pattern, enabled: true,
      modules: index === 1 ? { mouse: false } : {},
    }));
  await setSettings({ ...initial, siteRules: rules });
  const popup = await openNativePopup(browser, controller, fixture, "review");
  try {
    await popup.click(".bt-popup-banner-action");
    await popup.until(() => {
      const lists = [...document.querySelectorAll(".bt-popup-banner-details ul")];
      const indices = lists.map((list) =>
        [...list.querySelectorAll("li")].map((li) => li.textContent.match(/^#(\d+)/)?.[1]));
      return lists.length === 2 && indices[0].length === 2 && indices[0].includes("1") &&
        indices[0].includes("2") && indices[1].join(",") === "3" &&
        !document.querySelector("#bt-popup-module-mouse").checked &&
        document.querySelector("#bt-popup-module-wheel").checked;
    });
    const existing = new Set(browser.targets());
    await popup.click(".bt-popup-manage-link", { closes: true });
    const target = await browser.waitForTarget((candidate) =>
      !existing.has(candidate) && candidate.type() === "page" &&
      candidate.url().split(/[?#]/)[0] === controller.url().split(/[?#]/)[0],
    { timeout: 10000 });
    const page = await target.page();
    try {
      await checkPopupReview(page, popup.sourceId, rules, 2);
    } finally {
      await page.close();
    }
    // 浏览器可能给新前台标签自动分配 opener。用扩展 API 创建后台标签，导航前后都核对来源。
    const other = new Set(browser.targets());
    const standaloneId = await controller.evaluate(async (origin) => {
      const url = new URL(location.href);
      url.searchParams.set("siteMode", "review");
      url.searchParams.set("siteOrigin", origin);
      url.hash = "siteRules";
      const tab = await chrome.tabs.create({ url: "about:blank", active: false });
      if (tab.openerTabId != null && tab.openerTabId !== chrome.tabs.TAB_ID_NONE) {
        await chrome.tabs.remove(tab.id);
        throw new Error(`独立复核页意外继承来源标签 ${tab.openerTabId}`);
      }
      await chrome.tabs.update(tab.id, { url: url.href, active: true });
      return tab.id;
    }, origin);
    const standalone = await (await browser.waitForTarget((target) =>
      !other.has(target) && target.type() === "page" &&
      target.url().split(/[?#]/)[0] === controller.url().split(/[?#]/)[0],
    { timeout: 10000 })).page();
    try {
      assert(await standalone.evaluate(async (id) => (await chrome.tabs.getCurrent()).id === id,
        standaloneId), "须检查本次新建的无来源复核页");
      await checkPopupReview(standalone, null, rules, 0);
    } finally {
      await standalone.close();
    }
    const saved = await controller.evaluate(async () =>
      (await BrowserToolboxConfigurationClientInstance.read()).toolboxSource.value.siteRules);
    deepStrictEqual(saved, rules, "管理页不得改写规则或新增精确规则");
  } finally {
    await popup.close();
    await setSettings(initial);
  }
}

async function testNativeTallPopup(popup, fixture) {
  await popup.until(() => {
    const root = document.scrollingElement;
    return root === document.documentElement && root.scrollHeight > root.clientHeight &&
      root.scrollTop === 0 && innerHeight <= 600 &&
      root.scrollWidth <= root.clientWidth + 1;
  });
  await popup.session.send("Input.dispatchMouseEvent", {
    type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: 1200,
  });
  await popup.until(() => {
    const root = document.scrollingElement;
    const last = document.querySelector('[data-zone="main"] .bt-popup-row:last-child button');
    const footer = document.querySelector(".bt-popup-footer");
    return root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 1 &&
      last?.dataset.blockId === "action:help" && !last.disabled &&
      last.getBoundingClientRect().top >= 0 &&
      last.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top + 1 &&
      footer.getBoundingClientRect().bottom <= innerHeight + 1;
  });
  await popup.click('button[data-block-id="action:help"]', { closes: true });
  await waitFor(() => fixture.evaluate(() =>
    [...document.querySelectorAll(".vimium-reset")].some((wrapper) =>
      wrapper.shadowRoot?.querySelector("iframe.vimium-help-dialog-frame.vimium-ui-component-visible")
    )
  ));
  const frame = await waitFor(async () =>
    fixture.frames().find((candidate) => candidate.url().includes("/pages/help_dialog_page.html")));
  await frame.waitForFunction(() =>
    document.querySelector("#browser-toolbox-help-status")?.textContent.trim().length > 0,
    { timeout: 10000 });
  assert(await frame.evaluate(() => {
    const dialog = document.querySelector("#dialog");
    const status = dialog.querySelector("#browser-toolbox-help-status");
    return dialog.getAttribute("role") === "dialog" &&
      dialog.getAttribute("aria-labelledby") === "browser-toolbox-help-dialog-title" &&
      dialog.getAttribute("aria-describedby") === "browser-toolbox-help-intro" &&
      status.getAttribute("role") === "status" && status.getAttribute("aria-live") === "polite" &&
      /Disabled modules on this page|当前页面停用的模块/.test(status.textContent) &&
      /Custom pointer|自定义指针/.test(status.textContent) &&
      /Browser Toolbox Help|浏览器工具箱帮助/.test(dialog.querySelector("#browser-toolbox-help-title").textContent) &&
      /Site Rules|站点规则/.test(dialog.textContent) && /Privacy|隐私/.test(dialog.textContent) &&
      /Close|关闭/.test(dialog.querySelector("#close").getAttribute("aria-label"));
  }), "从末项打开帮助后应显示真实模块状态、帮助内容和对话框语义");
  await frame.click("#close");
}

async function testNativeActionPopup(browser, id, baseUrl) {
  const fixture = await newPage(browser);
  const controller = await newPage(browser);
  const sessionKey = "browserToolboxSessionOverrides";
  const sourceUrl = `${baseUrl}/html?private-probe=1`;
  const settingsUrl = `chrome-extension://${id}/pages/mouse_options.html#toolsOverview`;
  const snapshot = () => controller.evaluate(() => BrowserToolboxConfigurationClientInstance.read());
  const setSettings = (value) => controller.evaluate(async (toolbox) => {
    const client = BrowserToolboxConfigurationClientInstance;
    const before = await client.read();
    await client.commit({ toolbox, baseline: { toolbox: before.toolboxSource.value } });
  }, value);
  const preparePreview = async () => {
    await controller.bringToFront();
    await controller.reload({ waitUntil: "load" });
    await controller.waitForSelector('[data-settings-ready="true"] #popup-layout-builder[data-layout-tier="wide"] .bt-popup-surface',
      { visible: true, timeout: 10000 });
    await controller.evaluate(() => {
      const button = document.querySelector("#bt-preview-drawer-toggle");
      if (button?.getAttribute("aria-expanded") === "false") button.click();
    });
    return await controller.evaluate(popupGrid);
  };
  const inspectCustomize = async (popup, selector) => {
    const existing = new Set(browser.targets());
    await popup.click(selector, { closes: true });
    const target = await browser.waitForTarget((candidate) =>
      !existing.has(candidate) && candidate.url() === settingsUrl, { timeout: 10000 });
    const page = await target.page();
    try {
      await page.waitForSelector('[data-settings-ready="true"] [data-tools-tabpanel="layout"]:not([hidden]) .bt-builder-root',
        { visible: true, timeout: 10000 });
      assert(await page.$eval('[data-tools-tab="layout"]', (tab) => tab.getAttribute("aria-selected") === "true"),
        "定制按钮应打开可操作的布局子页");
    } finally {
      await page.close();
    }
  };
  let baseline, previousSession, popup;
  try {
    await fixture.goto(sourceUrl, { waitUntil: "load" });
    await controller.setViewport({ width: 1440, height: 900 });
    await controller.goto(settingsUrl, { waitUntil: "load" });
    await controller.waitForSelector('[data-settings-ready="true"]');
    baseline = (await snapshot()).toolboxSource.value;
    previousSession = await controller.evaluate((key) => chrome.storage.session.get(key), sessionKey);
    assert(!Object.hasOwn(previousSession, sessionKey) && baseline.tools.tabFullTextSearch.enabled,
      "新配置不应带会话覆盖，全文搜索应默认开启");
    const developer = await preparePreview();
    popup = await openNativePopup(browser, controller, fixture);
    const checkDefaultSize = async () => {
      await popup.until(() => innerHeight >= 241 && innerHeight <= 251);
      const geometry = await popup.read(() => {
        const surface = document.querySelector(".bt-popup-surface").getBoundingClientRect();
        const footer = document.querySelector(".bt-popup-footer").getBoundingClientRect();
        const root = document.scrollingElement;
        return {
          width: surface.width, height: surface.height, viewport: innerHeight,
          header: document.querySelector(".bt-popup-header").getBoundingClientRect().height,
          footer: footer.height, footerBottom: footer.bottom, scroll: root.scrollTop,
          overflow: root.scrollWidth - root.clientWidth,
          rows: [...document.querySelectorAll('[data-zone="main"] .bt-popup-row')]
            .map((node) => node.getBoundingClientRect().height),
          tools: [...document.querySelectorAll('[data-zone="main"] button[data-tool-id]')]
            .map((button) => button.dataset.toolId),
          collapsed: document.querySelector("#bt-popup-drawer")?.hidden,
        };
      });
      assert(Math.abs(geometry.width - 284) <= 1 && Math.abs(geometry.height - 246) <= 5 &&
        Math.abs(geometry.header - 40) <= 1 && Math.abs(geometry.footer - 34) <= 1 &&
        geometry.rows.length === 5 && geometry.rows.every((h) => Math.abs(h - 34) <= 1) &&
        geometry.overflow <= 1 && geometry.scroll === 0 && geometry.footerBottom <= geometry.viewport + 1 &&
        geometry.collapsed && geometry.tools.join(",") === "json.format,codec.transform,time.convert,text.diff",
        `原生弹窗首屏尺寸、内容或折叠状态错误：${JSON.stringify(geometry)}`);
      return geometry;
    };
    const first = await checkDefaultSize();
    await testNativeDrawer(popup);
    await popup.click("#bt-popup-drawer-toggle");
    comparePopupGrids("developer", await popup.read(popupGrid), developer, [7, 9, 5, 5]);
    await popup.click("#bt-popup-drawer-toggle");
    await testNativeSessions(popup);
    const fullText = 'button[data-block-id="action:fullText"]';
    const disabled = structuredClone(baseline);
    disabled.tools.tabFullTextSearch.enabled = false;
    await setSettings(disabled);
    await popup.until((selector) => document.querySelector(selector)?.disabled === true, fullText);
    assert(!(await snapshot()).toolboxSource.value.tools.tabFullTextSearch.enabled, "关闭全文搜索必须落盘");
    await setSettings(baseline);
    await popup.until((selector) => document.querySelector(selector)?.disabled === false &&
      !!document.querySelector("#bt-popup-site-toggle:enabled:checked"), fullText);
    assert((await snapshot()).toolboxSource.value.tools.tabFullTextSearch.enabled, "重新开启全文搜索必须落盘");
    await popup.click(fullText, { closes: true });
    const result = await browser.waitForTarget((target) =>
      target.url() === `chrome-extension://${id}/pages/tab_full_text_search.html`, { timeout: 10000 });
    const fullTextPage = await result.page();
    try {
      await fullTextPage.waitForSelector("#search-query", { timeout: 10000 });
    } finally {
      await fullTextPage.close();
    }
    popup = await openNativePopup(browser, controller, fixture);
    const reopened = await checkDefaultSize();
    console.log("原生弹窗首开和重开", JSON.stringify({ first, reopened }));
    await inspectCustomize(popup, "#bt-popup-customize");

    // 在同一来源上同时验证拒绝越权和正常写入，防止通过禁用全部入口来通过测试。
    popup = await openNativePopup(browser, controller, fixture);
    const beforeSite = await snapshot();
    const denied = await popup.read(async (revision) => {
      const request = (action, input) =>
        chrome.runtime.sendMessage({ handler: "browserToolbox.configuration", action, input });
      const commit = await request("commit", { legacyPatch: { scrollStepSize: 76 } });
      const other = await request("setPopupSiteEnabled", {
        origin: "https://other.example.invalid", enabled: false, expectedRevision: revision,
      });
      return [commit, other].map((reply) => ({ ok: reply?.ok, code: reply?.code }));
    }, beforeSite.revision);
    deepStrictEqual(denied, [
      { ok: false, code: "PERMISSION_DENIED" }, { ok: false, code: "ORIGIN_MISMATCH" },
    ], "原生弹窗无权通用写入或修改其他站点");
    deepStrictEqual(await snapshot(), beforeSite, "原生拒绝路径不应修改数据和版本");
    await popup.click("#bt-popup-site-toggle");
    await popup.until(() => !!document.querySelector("#bt-popup-site-toggle:enabled:not(:checked)") &&
      document.querySelector(".bt-popup-banner-text")?.textContent === BrowserToolboxI18n.message("popupSiteDisabledBanner"));
    const afterSite = await snapshot();
    const rules = afterSite.toolboxSource.value.siteRules;
    const added = rules.at(-1);
    assert(afterSite.revision > beforeSite.revision && added?.id?.startsWith("popup-site-") &&
      added.pattern === `${baseUrl}/*` && added.matchType === "glob" && added.enabled === false &&
      Object.keys(added.modules).length === 0, "应新增且只新增当前来源的精确停用规则");
    deepStrictEqual(rules.slice(0, -1), baseline.siteRules);
    await popup.close();
    popup = await openNativePopup(browser, controller, fixture);
    assert(await popup.read(() => !document.querySelector("#bt-popup-site-toggle").checked &&
      !!document.querySelector("#bt-popup-module-wheel:disabled")), "重开必须读回持久停用状态");
    await popup.click("#bt-popup-site-toggle");
    await popup.until(() => !!document.querySelector("#bt-popup-site-toggle:enabled:checked") &&
      !document.querySelector(".bt-popup-banner") && !!document.querySelector("#bt-popup-module-wheel:enabled:checked"));
    const restored = await snapshot();
    assert(restored.revision > afterSite.revision, "恢复站点必须写入新的修订");
    deepStrictEqual(restored.toolboxSource.value, baseline, "恢复只应移除本次弹窗创建的规则");

    // 同标签、同源、仅路径变化。原生目标仍然存在时，旧绑定也必须失效。
    await fixture.evaluate(() => history.pushState(null, "", "/html?changed=1"));
    await popup.until(() => !!document.querySelector('button[data-block-id="action:fullText"]:disabled'));
    const stale = await popup.read(async (origin, expectedRevision) => {
      const reply = await chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration", action: "setPopupSiteEnabled",
        input: { origin, enabled: false, expectedRevision },
      });
      return { ok: reply?.ok, code: reply?.code, clickable: !!document.querySelector("#bt-popup-site-toggle:enabled") };
    }, baseUrl, restored.revision);
    deepStrictEqual(stale, { ok: false, code: "SOURCE_CHANGED", clickable: false },
      "原生弹窗失去来源后必须锁定并拒绝旧请求");
    deepStrictEqual(await snapshot(), restored, "来源失效后不得写入");
    await popup.close();
    await fixture.goto(sourceUrl, { waitUntil: "load" });
    await testNativeSiteReview(browser, controller, fixture, setSettings, baseline);

    const all = await controller.evaluate(() => [
      ...BrowserToolboxPopupBlocks.listBlocks().map(({ id }) => id).filter((id) => id !== "action:help"),
      "action:help",
    ]);
    assert(all.length === 40 && new Set(all).size === 40, "全 L 应装配 40 个不同积木");
    const large = {
      preset: "custom", main: all, drawer: [],
      overrides: Object.fromEntries(all.filter((id) => !id.startsWith("block:")).map((id) => [id, { size: "l" }])),
    };
    for (const [name, layout, expected] of [
      ["geekCompact", { preset: "geekCompact" }, [10, 4, 5, 2]],
      ["minimal", { preset: "minimal" }, [2, 4, 2, 2]],
      ["clipper", { preset: "clipper" }, [8, 1, 6, 1]],
      ["empty", { preset: "custom", main: [], drawer: [] }, [0, 0, 0, 0]],
      ["noDrawer", { preset: "custom", main: ["action:commandCenter"], drawer: [] }, [1, 0, 1, 0]],
      ["allLarge", large, [40, 0, 40, 0]],
    ]) {
      const next = structuredClone(baseline);
      next.tools.popup = layout;
      next.tools.pinnedIds = await controller.evaluate((tools) =>
        BrowserToolboxPopupBlocks.resolvePopupLayout(tools).derivedPinnedIds, next.tools);
      if (name === "allLarge") {
        // 先验证 8,192 B 单项同步配额保护生效，再切到本地保存完整的 40 块全 L 布局。
        assert(next.general.browserSyncEnabled === true, "基线应默认开启配置同步");
        await rejects(
          () => setSettings(next),
          /browser-toolbox-sync-quota/,
          "全 L 40 块布局在开启同步时必须触发单项同步配额保护",
        );
        next.general.browserSyncEnabled = false;
      }
      await setSettings(next);
      const preview = await preparePreview();
      popup = await openNativePopup(browser, controller, fixture);
      if (expected[1]) {
        await popup.until(() => document.querySelector("#bt-popup-drawer")?.hidden &&
          document.querySelector("#bt-popup-drawer-toggle")?.getAttribute("aria-expanded") === "false");
        await popup.click("#bt-popup-drawer-toggle");
        await popup.until(() => document.querySelector("#bt-popup-drawer")?.hidden === false);
      } else {
        assert(await popup.read(() => !document.querySelector("#bt-popup-drawer,#bt-popup-drawer-toggle") &&
          !!document.querySelector("#bt-popup-footer-customize:enabled")), `${name} 不得显示空抽屉入口`);
      }
      const actual = await popup.read(popupGrid);
      if (name === "allLarge" && actual.scrolling && actual.available < 284) {
        assert(Math.abs(preview.width - 284) <= 1, "全 L 预览初始宽度应为 284px");
        comparePopupGrids(name, actual, await controller.evaluate(popupGrid, actual.available), expected);
      } else {
        comparePopupGrids(name, actual, preview, expected);
      }
      if (name === "allLarge") {
        assert(actual.cells.every((cell, i) => cell.cols === 6 && cell.id === all[i]),
          "40 块全 L 必须依次独占整行");
        await testNativeTallPopup(popup, fixture);
      } else if (name === "empty" || name === "noDrawer") {
        await inspectCustomize(popup, name === "empty" ? ".bt-popup-empty-main" : "#bt-popup-footer-customize");
      } else {
        await popup.close();
      }
      console.log("原生弹窗和设置预览布局对照通过", name, expected);
    }
    await setSettings(baseline);
    deepStrictEqual(
      (await snapshot()).toolboxSource.value,
      baseline,
      "全 L 校验结束后应从本地干净恢复完整同步配置",
    );
    await fixture.goto("about:blank", { waitUntil: "load" });
    popup = await openNativePopup(browser, controller, fixture, "restricted");
    assert(await popup.read(() =>
      !!document.querySelector("#bt-popup-settings:enabled") &&
      !!document.querySelector('button[data-block-id="action:commandCenter"]:enabled') &&
      document.querySelectorAll("button[data-page-action]:disabled").length === 3
    ), "受限页面应禁用页面动作并保留设置及命令中心");
  } finally {
    try {
      await popup?.close();
    } finally {
      try {
        if (previousSession) await controller.evaluate(async (key, before) => {
          if (Object.hasOwn(before, key)) await chrome.storage.session.set(before);
          else await chrome.storage.session.remove(key);
        }, sessionKey, previousSession);
        if (baseline) {
          const current = (await snapshot()).toolboxSource.value;
          if (JSON.stringify(current) !== JSON.stringify(baseline)) await setSettings(baseline);
          deepStrictEqual((await snapshot()).toolboxSource.value, baseline, "原生测试结束时应恢复完整配置");
        }
      } finally {
        await controller.close().catch(() => {});
        await fixture.close().catch(() => {});
      }
    }
  }
}
async function testCommandCenterKeyboard(browser, _id, action) {
  const countBefore = (await browser.pages()).length;
  await action.bringToFront();
  await action.waitForSelector('[data-block-id="action:commandCenter"] button', { visible: true });
  await action.$eval('[data-block-id="action:commandCenter"] button', (el) => {
    el.scrollIntoView({ block: "center" });
    el.click();
  });
  await action.waitForFunction(() => document.activeElement?.id === "command-center-search" &&
    document.querySelectorAll("#command-center-results [role='option']").length > 2);
  assert((await browser.pages()).length === countBefore, "工具栏打开面板应留在原弹窗。");
  const count = await action.$$eval("[data-entry-index]", (items) => items.length);
  for (const [key, expected] of [
    ["ArrowDown", 1], ["ArrowDown", 2], ["ArrowUp", 1],
    ["ArrowUp", 0], ["ArrowUp", count - 1], ["ArrowDown", 0],
  ]) {
    await action.keyboard.press(key);
    assert(await action.evaluate((index) => {
      const input = document.activeElement;
      const item = document.getElementById(input.getAttribute("aria-activedescendant"));
      return input.id === "command-center-search" && Number(item.dataset.entryIndex) === index &&
        item.getAttribute("aria-selected") === "true";
    }, expected), "方向键应移动高亮并保留输入焦点。");
  }
  await action.keyboard.press("ArrowDown");
  await action.keyboard.type("togglePinTab");
  assert(await action.$eval('[aria-selected="true"]', (item) =>
    item.dataset.entryId === "command:togglePinTab"), "移动选项后应能继续搜索。");
}

async function testActionPopup(browser, id, baseUrl) {
  const fixture = await newPage(browser);
  const action = await newPage(browser);
  try {
    action.on("pageerror", (error) => console.log(`动作弹窗 pageerror：${error}`));
    await fixture.goto(`${baseUrl}/html`, { waitUntil: "load" });
    await fixture.evaluate(() => { document.title = "工具栏标题回归样本"; });
    await fixture.bringToFront();
    await action.goto(`chrome-extension://${id}/pages/action.html`, { waitUntil: "load" });
    await action.waitForSelector(".bt-popup-surface", { timeout: 15000 });
    // 普通标签页打开的 action.html 必须被后台拒绝通用写与持久站点开关写请求。
    const tabWriteDenied = await action.evaluate(async () => {
      const setRes = await chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration",
        action: "setPopupSiteEnabled",
        input: { origin: "https://example.test", enabled: false, expectedRevision: 0 },
      });
      const commitRes = await chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration",
        action: "commit",
        input: { legacyPatch: {}, toolbox: {} },
      });
      return { setRes, commitRes };
    });
    assert(tabWriteDenied.setRes?.ok === false && tabWriteDenied.setRes?.code === "PERMISSION_DENIED" &&
      tabWriteDenied.commitRes?.ok === false && tabWriteDenied.commitRes?.code === "PERMISSION_DENIED",
      `普通标签页打开的 action.html 必须拒绝写请求：${JSON.stringify(tabWriteDenied)}`);

    // 默认开发者布局 7+9 且抽屉默认收起。
    const layout = await action.evaluate(() => ({
      width: Math.round(document.querySelector(".bt-popup-surface").getBoundingClientRect().width),
      mainCount: document.querySelectorAll('[data-zone="main"] .bt-popup-cell[data-block-id]').length,
      drawerCount: document.querySelectorAll("#bt-popup-drawer .bt-popup-cell[data-block-id]").length,
      drawerHidden: document.querySelector("#bt-popup-drawer")?.hidden === true,
      hasSettings: !document.querySelector("#bt-popup-settings")?.disabled,
      hasCustomize: !document.querySelector("#bt-popup-customize")?.disabled,
    }));
    assert(layout.width === 284 && layout.mainCount === 7 && layout.drawerCount === 9 &&
      layout.drawerHidden && layout.hasSettings && layout.hasCustomize,
      `V6 action.html 布局断言失败：${JSON.stringify(layout)}`);
    await action.$eval("#bt-popup-drawer-toggle", (button) => button.click());
    await action.waitForSelector("#bt-popup-drawer:not([hidden])");
    await action.$eval("#bt-popup-drawer-toggle", (button) => button.click());
    await action.waitForSelector("#bt-popup-drawer[hidden]");
    await testCommandCenterKeyboard(browser, id, action);
  } finally {
    await action.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
}

async function testCommandCenterTarget(browser, id, baseUrl) {
  const fixture = await newPage(browser);
  const pages = [fixture];
  const panelUrl = `chrome-extension://${id}/pages/command_panel_page.html`;
  const worker = await (await browser.waitForTarget((target) =>
    target.type() === "service_worker" &&
    target.url() === `chrome-extension://${id}/background_scripts/main.js`
  )).worker();
  const tabCount = () => worker.evaluate(async () => (await chrome.tabs.query({})).length);
  const closed = (page) => waitFor(() => page.evaluate(() => !Array.from(document.querySelectorAll(".vimium-reset"))
    .some((host) => host.shadowRoot?.querySelector("iframe.browser-toolbox-command-frame.vimium-ui-component-visible"))), 6000);
  const openCenter = async (source = fixture) => {
    const count = await tabCount();
    await waitForSourceReady(worker, source, ":", "BrowserToolbox.openCommandCenter", {
      timeout: 8000,
      label: "快捷工具来源页",
      click: false,
    });
    await source.keyboard.press(":");
    const panel = await source.waitForFrame((frame) => frame.url() === panelUrl, { timeout: 6500 });
    await panel.waitForFunction(() => document.hasFocus() && document.activeElement?.id === "command-center-search" &&
      Boolean(document.querySelector("[data-entry-id]")) && innerHeight > 350, { timeout: 6500 }).catch(async (error) => {
      console.log("面板打开状态", await panel.evaluate(() => ({
        active: document.activeElement?.id, focus: document.hasFocus(),
        status: document.querySelector("#command-center-status")?.textContent,
        count: document.querySelectorAll("[data-entry-id]").length,
      })), await source.evaluate(() => ({ focus: document.activeElement?.tagName,
        panel: Array.from(document.querySelectorAll(".vimium-reset")).map((node) =>
          node.shadowRoot?.querySelector("iframe.browser-toolbox-command-frame")?.className).filter(Boolean) })));
      throw error;
    });
    await source.waitForFunction(() => {
      const iframe = [...document.querySelectorAll(".vimium-reset")]
        .map((host) => host.shadowRoot?.querySelector("iframe.browser-toolbox-command-frame"))
        .find(Boolean);
      if (!iframe || !iframe.classList.contains("vimium-ui-component-visible")) return false;
      if (iframe.classList.contains("browser-toolbox-command-loading")) return false;
      const style = getComputedStyle(iframe);
      const rect = iframe.getBoundingClientRect();
      return style.pointerEvents !== "none" && parseFloat(style.opacity) >= 0.99 && rect.height > 350;
    }, { timeout: 6500 });
    // 等待父页和子框架各提交两帧，确保浏览器进程 Viz 命中区域已同步最新高度与可点击状态。
    await source.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await panel.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await tabCount() === count, "按冒号应在来源网页上打开面板，标签数保持原值。");
    return panel;
  };
  const prepareCommandEntry = async (source, panel, selector) => {
    // 长列表在跨进程子框架内滚动；先滚到可视区居中并等待子框架与父页命中一致，再发送一次真实点击。
    await panel.$eval(selector, (row) => row.scrollIntoView({ block: "center", behavior: "instant" }));
    await panel.waitForFunction((targetSelector) => {
      const row = document.querySelector(targetSelector);
      const list = document.querySelector("#command-center-results");
      if (!row || !list) return false;
      const box = row.getBoundingClientRect();
      const listBox = list.getBoundingClientRect();
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      return document.hasFocus() && box.width > 0 && box.height > 0 &&
        cy > listBox.top && cy < listBox.bottom &&
        row.contains(document.elementFromPoint(cx, cy));
    }, { timeout: 6500 }, selector);
    await panel.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await source.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const point = await panel.$eval(selector, (row) => {
      const box = row.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await source.waitForFunction(({ x, y }) => {
      const host = [...document.querySelectorAll(".vimium-reset")]
        .find((node) => node.shadowRoot?.querySelector("iframe.browser-toolbox-command-frame"));
      const iframe = host?.shadowRoot?.querySelector("iframe.browser-toolbox-command-frame");
      if (!host || !iframe || iframe.classList.contains("browser-toolbox-command-loading")) return false;
      const rect = iframe.getBoundingClientRect();
      const px = rect.left + x;
      const py = rect.top + y;
      return document.elementFromPoint(px, py) === host &&
        host.shadowRoot.elementFromPoint(px, py) === iframe;
    }, { timeout: 6500 }, point);
  };
  const sourceId = (url) => worker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) =>
    tab.url === url).id, url);
  const pin = '[data-entry-id="command:togglePinTab"]';
  const windows = [];
  let restoreWindow;
  const failures = [];
  try {
    // 仅在本脚本启动的无头窗口中，导航前用空白页量取未模拟的实际内容区。
    if (headless) {
      const viewport = fixture.viewport();
      assert(fixture.url() === "about:blank" && viewport?.width === 800 && viewport.height === 600,
        "命令来源应从原始 800×600 空白页开始。");
      const client = await fixture.createCDPSession();
      // 准备共用一个截止时间。各项变更只发一次，之后仅逐帧读取同一窗口。
      const started = performance.now();
      const deadline = started + 5000;
      const samples = {};
      let phase = "读取原外窗";
      const bounded = async (operation) => {
        const remaining = deadline - performance.now();
        const message = `命令来源尺寸准备超时：${phase}`;
        assert(remaining > 0, message);
        const result = await withTimeout(operation(), remaining, message);
        assert(performance.now() < deadline, message);
        return result;
      };
      try {
        const readWindow = () => bounded(() => client.send("Browser.getWindowForTarget"));
        const { windowId, bounds } = await readWindow();
        samples.original = bounds;
        const { left, top, width, height } = bounds;
        assert(bounds.windowState === "normal", "命令来源须属于独立普通窗口。");
        const stableSize = async (label, accepts) => {
          phase = label;
          const trace = { count: 0, first: null, last: null };
          samples[label] = trace;
          let previous;
          for (;;) {
            const size = await bounded(() => fixture.evaluate(async (nextFrame) => {
              if (nextFrame) await new Promise((resolve) => requestAnimationFrame(resolve));
              return { width: innerWidth, height: innerHeight, outerWidth, outerHeight };
            }, trace.count > 0));
            const sample = { size, bounds: null, sameWindow: null };
            trace.first ??= sample;
            trace.last = sample;
            trace.count++;
            const current = await readWindow();
            sample.bounds = current.bounds;
            sample.sameWindow = current.windowId === windowId;
            assert(sample.sameWindow && current.bounds.windowState === "normal",
              "命令来源不再属于原普通窗口。");
            const valid = size.width > 0 && size.height > 0 &&
              size.outerWidth === current.bounds.width && size.outerHeight === current.bounds.height &&
              accepts(size);
            if (valid && previous && previous.bounds.left === current.bounds.left &&
              previous.bounds.top === current.bounds.top &&
              Object.keys(size).every((key) => size[key] === previous.size[key])) return size;
            previous = valid ? sample : null;
          }
        };
        phase = "解除空白页模拟";
        await bounded(() => fixture.setViewport(null));
        const initial = await stableSize("确认原生内容区", (size) =>
          size.outerWidth === width && size.outerHeight === height &&
          size.width <= width && size.height < height);
        if (initial.width < viewport.width || initial.height < viewport.height) {
          // 来源页在失效目标用例中会关闭，退出时通过浏览器会话按原窗口编号恢复。
          restoreWindow = async () => {
            const session = await browser.target().createCDPSession();
            try {
              const original = { left, top, width, height };
              await session.send("Browser.setWindowBounds", { windowId, bounds: original });
              await waitFor(async () => {
                const { bounds } = await session.send("Browser.getWindowBounds", { windowId });
                return bounds.windowState === "normal" &&
                  Object.keys(original).every((key) => bounds[key] === original[key]);
              }, 5000);
              console.log("命令来源外窗已恢复", original);
            } finally {
              await session.detach();
            }
          };
          phase = "调整原外窗";
          await bounded(() => client.send("Browser.setWindowBounds", { windowId, bounds: {
            width: width + Math.max(0, viewport.width - initial.width),
            height: height + Math.max(0, viewport.height - initial.height),
          } }));
        }
        const natural = await stableSize("确认外窗承载", (size) =>
          size.width >= viewport.width && size.height >= viewport.height &&
          size.outerWidth >= size.width && size.outerHeight > size.height);
        phase = "恢复空白页模拟";
        await bounded(() => fixture.setViewport(viewport));
        const actual = await stableSize("确认原测试视口", (size) =>
          size.width === viewport.width && size.height === viewport.height &&
          size.outerWidth === natural.outerWidth && size.outerHeight === natural.outerHeight);
        phase = "准备完成";
        console.log("命令来源尺寸", { initial, natural, actual });
      } finally {
        console.log("命令来源尺寸回读", JSON.stringify({
          phase, elapsedMs: Math.round(performance.now() - started), samples,
        }));
        await client.detach();
      }
    }
    await fixture.goto(`${baseUrl}/html`);
    await fixture.evaluate(() => document.title = "命令目标网页");
    await fixture.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"));
    await fixture.evaluate(() => {
      document.body.style.height = "3500px";
      const button = document.createElement("button");
      button.id = "focus-before-panel";
      document.body.append(button);
      button.focus({ preventScroll: true });
      window.scrollTo(0, 970);
    });
    const firstPanel = await openCenter();
    await firstPanel.evaluate(() => {
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          const list = document.querySelector("#command-center-results");
          globalThis.previousCommandResultsCleared = !list.querySelector("[role=option]");
        }
      }, { once: true });
    });
    await fixture.keyboard.press("Escape");
    assert(await firstPanel.evaluate(() => globalThis.previousCommandResultsCleared),
      "关闭命令面板时应在归焦回执前撤下旧结果，快速重开不能点到上一轮选项。");
    await closed(fixture);
    await fixture.waitForFunction(() => scrollY === 970 && document.activeElement?.id === "focus-before-panel");
    // 只延迟上一轮的真实后台回复，让它在下一轮已经输入和选中之后到达。
    await firstPanel.evaluate(() => {
      const original = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async function (request, ...rest) {
        if (request.handler !== "browserToolbox.commandPanel" || request.action !== "open") {
          return original.call(this, request, ...rest);
        }
        chrome.runtime.sendMessage = original;
        const response = await original.call(this, request, ...rest);
        await new Promise((resolve) => globalThis.releaseOldCommandOpen = resolve);
        return response;
      };
    });
    await fixture.keyboard.press(":");
    await firstPanel.waitForFunction(() => document.hasFocus() && typeof globalThis.releaseOldCommandOpen === "function");
    // 暂存私有端口的关闭消息，让第二个真实按键确实落在即将收起的 iframe 中。
    await firstPanel.evaluate(() => {
      const original = MessagePort.prototype.postMessage;
      const queue = [];
      MessagePort.prototype.postMessage = function (message, ...args) {
        if (["dismissCommandPanel", "reopenCommandPanel"].includes(message?.name)) {
          queue.push({ port: this, message, args });
        } else original.call(this, message, ...args);
      };
      globalThis.resumeCommandClose = () => {
        MessagePort.prototype.postMessage = original;
        for (const { port, message, args } of queue) original.call(port, message, ...args);
        return queue.map(({ message }) => message.name).join(",");
      };
    });
    await fixture.keyboard.press("Escape");
    await fixture.keyboard.press(":");
    assert(await firstPanel.evaluate(() => globalThis.resumeCommandClose()) === "dismissCommandPanel,reopenCommandPanel",
      "焦点交接期间按下的冒号应转交给来源网页并重开一次。");
    const mute = '[data-entry-id="command:toggleMuteTab"]';
    await firstPanel.waitForSelector(mute, { visible: true, timeout: 4000 });
    await fixture.keyboard.type("toggleMuteTab");
    await firstPanel.waitForFunction(() => document.querySelectorAll("[role=option]").length === 1);
    const liveOption = await firstPanel.$(mute);
    await firstPanel.evaluate(() => globalThis.releaseOldCommandOpen());
    assert(await liveOption.evaluate((node) => node.isConnected && node.getAttribute("aria-selected") === "true" &&
      document.activeElement?.value === "toggleMuteTab"), "旧回复不能替换重开后已选中的选项或清空输入。");
    await liveOption.click();
    const fixtureId = await sourceId(fixture.url());
    await waitFor(() => worker.evaluate(async (id) => (await chrome.tabs.get(id)).mutedInfo.muted, fixtureId));
    await closed(fixture);
    for (let round = 0; round < 3; round++) {
      await openCenter();
      await fixture.keyboard.press("Escape");
      await fixture.keyboard.press(":");
      await firstPanel.waitForFunction(() => document.hasFocus() && document.activeElement?.value === "" &&
        document.querySelector("[aria-selected=true]")?.dataset.entryId === "command:togglePinTab", { timeout: 4000 });
      await fixture.keyboard.press("Escape");
      await closed(fixture);
    }
    console.log("快速重开后可立即搜索和点击，新一轮选项不受上一轮迟到回复影响。");
    const bookmark = await worker.evaluate((url) =>
      chrome.bookmarks.create({ title: "PaletteReference", url }), fixture.url());
    await fixture.keyboard.press("b");
    const bookmarks = await fixture.waitForFrame((frame) => frame.url().includes("/pages/vomnibar_page.html"));
    await bookmarks.waitForFunction(() => document.hasFocus() && document.activeElement?.id === "vomnibar-search");
    await fixture.keyboard.type("PaletteReference");
    await bookmarks.waitForSelector(".selected .match");
    function paletteStyle() {
      const style = (selector) => getComputedStyle(document.querySelector(selector));
      return [style(".bt-palette").backgroundColor, style(".bt-palette").borderTopColor,
        style(".bt-palette-mode").backgroundColor, style(".selected").backgroundColor,
        style(".selected .match").textDecorationLine, style(".bottom-half").fontSize,
        style(".bt-palette-footer kbd").borderRadius, style(".bt-palette-search input").borderTopWidth];
    }
    const bookmarkStyle = await bookmarks.evaluate(paletteStyle);
    await fixture.keyboard.press("Escape");
    await fixture.waitForFunction(() => document.hasFocus() &&
      ![...document.querySelectorAll(".vimium-reset")].some((node) =>
        node.shadowRoot?.querySelector(".vomnibar-frame.vimium-ui-component-visible")));
    await worker.evaluate((id) => chrome.bookmarks.remove(id), bookmark.id);
    const styledPanel = await openCenter();
    await setTextarea(styledPanel, "#command-center-search", "tab");
    await styledPanel.waitForFunction(() => {
      const list = document.querySelector("#command-center-results");
      return list.children.length > 3 && list.children[3].getBoundingClientRect().bottom <=
        list.getBoundingClientRect().bottom && innerHeight > 350;
    });
    // 按实际三行占高缩小来源页，覆盖父页传入的可用高度与第四行滚动。
    const compactHeight = await styledPanel.evaluate(() => {
      const list = document.querySelector("#command-center-results");
      const third = list.children[2].getBoundingClientRect();
      const shell = document.querySelector("main").getBoundingClientRect();
      return Math.ceil(shell.height - list.getBoundingClientRect().bottom + third.bottom + 12 + 44);
    });
    const viewport = await fixture.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await fixture.setViewport({ ...viewport, height: compactHeight });
    await styledPanel.waitForFunction(() => {
      const list = document.querySelector("#command-center-results");
      const bottom = list.getBoundingClientRect().bottom;
      const options = list.querySelectorAll("li");
      return options.length > 3 && options[2].getBoundingClientRect().bottom <= bottom &&
        options[3].getBoundingClientRect().bottom > bottom && list.scrollHeight > list.clientHeight &&
        innerHeight < 300;
    });
    for (let i = 0; i < 3; i++) await fixture.keyboard.press("ArrowDown");
    assert(await styledPanel.evaluate(() => document.querySelector("#command-center-results").scrollTop > 0 &&
      document.querySelector(".selected").dataset.entryIndex === "3"), "紧凑搜索列表应能继续选中并滚动到第四行。");
    await fixture.setViewport(viewport);
    await styledPanel.waitForFunction(() => innerHeight > 350);
    await styledPanel.evaluate(() => {
      const input = document.querySelector("#command-center-search");
      input.value = document.querySelector(".selected .title").textContent;
      input.dispatchEvent(new Event("input"));
    });
    await styledPanel.waitForSelector(".selected .match");
    assert(JSON.stringify(await styledPanel.evaluate(paletteStyle)) === JSON.stringify(bookmarkStyle),
      "网页命令面板应沿用真实书签面板的配色、分隔线、匹配高亮和键帽。");
    await fixture.keyboard.press("Escape");
    await closed(fixture);
    await fixture.evaluate(() => {
      const input = document.createElement("input");
      input.id = "editable";
      document.body.append(input);
      input.focus({ preventScroll: true });
    });
    await fixture.keyboard.type(":");
    assert(await fixture.$eval("#editable", (node) => node.value) === ":", "编辑文本时冒号应正常输入。");
    await fixture.$eval("#editable", (node) => node.blur());
    await closed(fixture);
    const childUrl = `${baseUrl}/html?panel=child`;
    await fixture.evaluate((url) => {
      const child = document.createElement("iframe");
      child.id = "panel-source-frame";
      child.src = url;
      child.style.position = "fixed";
      child.style.top = "0";
      document.body.append(child);
    }, childUrl);
    const child = await fixture.waitForFrame((frame) => frame.url() === childUrl);
    await waitFor(() => child.evaluate(() => document.documentElement?.hasAttribute("data-bt-theme")).catch(() => false),
      6500).catch(async (error) => {
        console.log("子页加载状态", await child.evaluate(() => ({
          url: location.href, ready: document.readyState, theme: document.documentElement.dataset.btTheme,
          title: document.title, viewport: [innerWidth, innerHeight], visible: document.visibilityState,
        })));
        throw error;
      });
    await child.evaluate(() => {
      const button = document.createElement("button");
      button.id = "child-focus";
      button.textContent = "子页";
      document.body.prepend(button);
    });
    await child.click("#child-focus");
    await openCenter();
    await fixture.keyboard.press("Escape");
    await closed(fixture);
    await child.waitForFunction(() => document.hasFocus(), { timeout: 4000 });
    await fixture.$eval("#panel-source-frame", (frame) => frame.remove());
    await fixture.mouse.click(1, 1);
    await fixture.waitForFunction(() => document.hasFocus(), { timeout: 4000 });
    console.log("网页按冒号、取消、恢复阅读位置和来源 frame，以及可编辑区输入通过。");
    const center = await openCenter();
    const duplicate = '[data-entry-id="command:duplicateTab"]';
    await center.waitForSelector(duplicate);
    assert(await center.$eval("#command-center-context", (node) => node.textContent) === await fixture.title(),
      "命令中心应显示打开它的网页。");
    const tabId = await sourceId(fixture.url());
    await center.click(duplicate);
    await center.waitForSelector("#command-center-accept", { visible: true });
    const before = new Set(browser.targets());
    const [created] = await Promise.all([
      browser.waitForTarget((target) =>
        !before.has(target) && target.url() === fixture.url(), { timeout: 5000 }
      ).catch(async (error) => {
        console.log("复制命令确认状态", await center.evaluate(() => ({
          focus: document.activeElement?.id, prompt: document.querySelector("#command-center-prompt").textContent,
          status: document.querySelector("#command-center-status").textContent,
        })));
        throw error;
      }),
      fixture.keyboard.press("Enter"),
    ]);
    const duplicatePage = await created.page();
    pages.push(duplicatePage);
    assert(created.url() === fixture.url(), "复制当前标签页应复制原网页。");
    await duplicatePage.close();
    console.log("从页内面板复制来源标签通过。");

    const pinCenter = await openCenter();
    await setTextarea(pinCenter, "#command-center-search", "togglePinTab");
    const initialPinLabel = await pinCenter.$eval(pin + " .title", (node) => node.textContent);
    await worker.evaluate((id) => chrome.tabs.update(id, { pinned: true }), tabId);
    await pinCenter.waitForFunction((selector, label) =>
      document.querySelector(selector + " .title")?.textContent !== label, {}, pin, initialPinLabel);
    await worker.evaluate((id) => chrome.tabs.update(id, { pinned: false }), tabId);
    await pinCenter.waitForFunction((selector, label) =>
      document.querySelector(selector + " .title")?.textContent === label, {}, pin, initialPinLabel);
    await pinCenter.waitForFunction(() => innerHeight < 250);
    await setTextarea(pinCenter, "#command-center-search", "");
    await pinCenter.waitForFunction(() => innerHeight > 350);
    await setTextarea(pinCenter, "#command-center-search", "togglePinTab");
    await pinCenter.$eval("#command-center-search", (input) => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await fixture.keyboard.press("Enter");
    assert(!await worker.evaluate(async (id) => (await chrome.tabs.get(id)).pinned, tabId),
      "中文输入法确认候选词时不得执行命令。");
    await pinCenter.$eval("#command-center-search", (input) => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await pinCenter.waitForSelector(pin);
    await fixture.keyboard.press("Enter");
    await waitFor(() => worker.evaluate(async (id) => (await chrome.tabs.get(id)).pinned, tabId), 3500);

    await closed(fixture);
    for (const [entry, path] of [["tool:json.format", "/pages/tools/index.html?tool=json.format"],
      ["tool:qr.code", "/pages/tools/index.html?tool=qr.code&source=command"],
      ["management:duplicates", "/pages/tab_list.html"],
      ["management:workspace", "/pages/tab_list.html"],
      ["management:clips", "/pages/tab_full_text_search.html"],
      ["setting:mouse", "/pages/mouse_options.html#mouse"]]) {
      const palette = await openCenter();
      const selector = `[data-entry-id="${entry}"]`;
      if (entry === "tool:qr.code") {
        await setTextarea(palette, "#command-center-search", "qrcode");
        await palette.waitForSelector(`${selector}[aria-selected="true"]`);
      }
      const before = await tabCount();
      await prepareCommandEntry(fixture, palette, selector);
      if (headless && entry.startsWith("management:")) {
        const size = await fixture.evaluate(() => [innerWidth, innerHeight, outerWidth, outerHeight]);
        assert(size[0] === 800 && size[1] === 600, "紧凑场景后必须恢复原测试视口。");
        console.log("管理行来源内外尺寸", entry, size);
      }
      // 被动观察原单击，保留原节点和中心，避免把其他行或其他标签的响应当成成功。
      const receipt = entry.startsWith("management:") ? await palette.evaluateHandle((selector) => {
        const row = document.querySelector(selector);
        const box = row.getBoundingClientRect();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        const events = [];
        const controller = new AbortController();
        for (const type of ["pointerdown", "pointerup", "click"]) {
          document.addEventListener(type, (event) => {
            const hit = event.isTrusted && event.button === 0 && row.contains(event.target) &&
              Math.abs(event.clientX - x) < 1 && Math.abs(event.clientY - y) < 1;
            events.push(hit ? type : "unexpected");
          }, { passive: true, capture: true, signal: controller.signal });
        }
        return () => {
          controller.abort();
          return { x, y, events: events.join(",") };
        };
      }, selector) : null;
      const existing = new Set(browser.targets());
      const [destination] = await Promise.all([
        browser.waitForTarget((target) => !existing.has(target) &&
          target.url().startsWith(`chrome-extension://${id}${path}`), { timeout: 5000 })
          .catch(async (error) => {
            if (receipt) {
              console.log("管理目标失败时的单击", entry,
                await receipt.evaluate((finish) => finish()).catch(() => "原框架不可读"));
            }
            const panelState = await palette.evaluate((targetSelector) => {
              const row = document.querySelector(targetSelector);
              const list = document.querySelector("#command-center-results");
              const box = row?.getBoundingClientRect();
              const hit = box ? document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) : null;
              return {
                focus: document.activeElement?.id,
                activeTag: document.activeElement?.tagName,
                hasFocus: document.hasFocus(),
                status: document.querySelector("#command-center-status").textContent,
                selected: document.querySelector('[aria-selected="true"]')?.dataset.entryId,
                scrollTop: list?.scrollTop,
                innerHeight,
                rowRect: box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null,
                hitTag: hit?.tagName,
                hitEntry: hit?.closest?.("[data-entry-id]")?.dataset?.entryId || null,
              };
            }, selector).catch((diagnosticError) => ({ error: String(diagnosticError) }));
            const parentState = await fixture.evaluate(() => {
              const iframe = [...document.querySelectorAll(".vimium-reset")]
                .map((host) => host.shadowRoot?.querySelector("iframe.browser-toolbox-command-frame"))
                .find(Boolean);
              const style = iframe ? getComputedStyle(iframe) : null;
              const rect = iframe?.getBoundingClientRect();
              return {
                className: iframe?.className || "",
                pointerEvents: style?.pointerEvents || null,
                opacity: style?.opacity || null,
                rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
              };
            }).catch((diagnosticError) => ({ error: String(diagnosticError) }));
            console.log("命令目的地", entry, panelState, parentState, browser.targets().map((target) => target.url()));
            throw error;
          }),
        palette.locator(selector).click(),
      ]);
      if (receipt) {
        const result = await receipt.evaluate((finish) => finish());
        await receipt.dispose();
        assert(result.events === "pointerdown,pointerup,click",
          `管理行未收到唯一一次可信中心左击：${entry} ${JSON.stringify(result)}`);
        console.log("管理行真实单击与新目标", entry, result);
      }
      assert(await tabCount() === before + 1, "打开工作台或设置只应增加目的地标签。");
      const opened = await destination.page();
      if (entry.startsWith("management:")) {
        const selector = {
          "management:duplicates": '#view-duplicates[aria-pressed="true"]',
          "management:workspace": "#workspace-dialog[open]",
          "management:clips": "#empty-clips:not([hidden])",
        }[entry];
        await opened.waitForSelector(selector, { visible: true });
        if (entry === "management:clips") {
          await opened.waitForFunction(() => document.hasFocus() && document.activeElement?.id === "empty-clips");
        }
        assert(opened.url() === `chrome-extension://${id}${path}`, "管理页不能残留入口参数");
        assert(await opened.evaluate(() =>
          !document.querySelector("dialog[open]:not(#workspace-dialog), #clips-list > *") &&
          !document.querySelector("#tabs input[data-tab-id]:checked, #selected-tabs [data-remove-tab-id]") &&
          (document.querySelector("#search-query")?.value || "") === "" &&
          !document.querySelector("#search-stop:not([hidden])")
        ), "管理入口不能代选、开始搜索、导出或进入操作确认");
      }
      if (entry === "tool:qr.code") {
        await opened.waitForSelector('body[data-tool-ready="true"][data-tool-id="qr.code"] #qr-preview');
        assert(await opened.$eval("#tool-input", (input) => input.value === ""), "命令入口应打开空白二维码工作台。");
      }
      await opened.close();
      if (entry.startsWith("management:")) await waitFor(async () => await tabCount() === before);
    }
    const staleCenter = await newPage(browser);
    pages.push(staleCenter);
    await staleCenter.goto(`chrome-extension://${id}/pages/command_center.html?tabId=${tabId}`);
    await staleCenter.waitForSelector(pin);
    await fixture.reload();
    await staleCenter.click(pin);
    await staleCenter.waitForFunction(() => document.querySelector("#command-center-status").classList.contains("is-error"));
    assert(await worker.evaluate(async (id) => (await chrome.tabs.get(id)).pinned, tabId),
      "相同地址重新加载后，旧面板不得操作新文档。");
    await fixture.close();
    await staleCenter.click(pin);
    await staleCenter.waitForFunction(() =>
      document.querySelector("#command-center-status").textContent ===
        BrowserToolboxI18n.message("commandCenterTargetChanged")
    );
    await setTextarea(staleCenter, "#command-center-search", "scrollDown");
    await staleCenter.click('[data-entry-id="command:scrollDown"]');
    await staleCenter.waitForFunction(() =>
      document.querySelector("#command-center-status").textContent ===
        BrowserToolboxI18n.message("commandCenterTargetChanged"),
    { timeout: 5000 });
    await setTextarea(staleCenter, "#command-center-search", "");
    const [listTarget] = await Promise.all([
      browser.waitForTarget((target) => target.url() === `chrome-extension://${id}/pages/tab_list.html`),
      staleCenter.click('[data-entry-id="command:BrowserToolbox.showTabList"]'),
    ]);
    pages.push(await listTarget.page());
    console.log("命令中心复制、固定原网页，目标关闭后提示无目标。");

    const noSource = await newPage(browser);
    pages.push(noSource);
    for (const query of ["?tabId=" + tabId, ""]) {
      await noSource.goto(`chrome-extension://${id}/pages/command_center.html${query}`);
      await noSource.waitForSelector('[data-entry-id="setting:tools"]');
      assert(!await noSource.$("#command-center-status.is-error"), "来源标签缺失时仍可使用全局入口。");
    }
    await noSource.close();

    const firstUrl = `${baseUrl}/html?tab=first`;
    const lastUrl = `${baseUrl}/html?tab=last`;
    const sourceWindow = await worker.evaluate((urls) => chrome.windows.create({ url: urls }), [firstUrl, lastUrl]);
    windows.push(sourceWindow.id);
    const [first, last] = await Promise.all([firstUrl, lastUrl].map(async (url) => {
      const page = await (await browser.waitForTarget((target) => target.url() === url)).page();
      await page.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"));
      return page;
    }));
    const navigation = [];
    for (const [source, command, expected] of [
      [last, "nextTab", firstUrl],
      [first, "lastTab", lastUrl],
      [last, "visitPreviousTab", firstUrl],
    ]) {
      const commandCenter = await openCenter(source);
      const selector = `[data-entry-id="command:${command}"]`;
      await commandCenter.waitForSelector(selector);
      await commandCenter.click(selector);
      await closed(source);
      const [active] = await worker.evaluate((windowId) =>
        chrome.tabs.query({ windowId, active: true }), sourceWindow.id);
      if (active?.url !== expected) navigation.push(`${command} 实际跳到 ${active?.url}`);
    }
    await last.bringToFront();
    await last.keyboard.down("Shift");
    await last.keyboard.press("KeyK");
    await last.keyboard.up("Shift");
    await waitFor(async () => {
      const [active] = await worker.evaluate((windowId) =>
        chrome.tabs.query({ windowId, active: true }), sourceWindow.id);
      return active?.url === firstUrl;
    });

    const movingCenter = await openCenter(last);
    const movedTabId = await sourceId(lastUrl);
    // 等目标窗完成首个页面加载并容纳正常视口，再移入已打开命令面板的标签。
    const destinationUrl = `${baseUrl}/html?tab=destination`;
    const destination = await worker.evaluate((url) =>
      chrome.windows.create({ url, focused: false }), destinationUrl);
    windows.push(destination.id);
    const movedViewport = headless ? last.viewport() : null;
    const destinationSize = () => worker.evaluate(async (windowId, url) => {
      const win = await chrome.windows.get(windowId, { populate: true });
      const [tab] = win.tabs;
      if (tab?.url !== url || tab.status !== "complete" || tab.pendingUrl || !tab.width || !tab.height) return null;
      return { width: tab.width, height: tab.height, outerWidth: win.width, outerHeight: win.height };
    }, destination.id, destinationUrl);
    const size = await waitFor(destinationSize);
    if (movedViewport && (size.width < movedViewport.width || size.height < movedViewport.height)) {
      await worker.evaluate((id, bounds) => chrome.windows.update(id, bounds), destination.id, {
        width: size.outerWidth + Math.max(0, movedViewport.width - size.width),
        height: size.outerHeight + Math.max(0, movedViewport.height - size.height),
      });
      await waitFor(async () => {
        const current = await destinationSize();
        return current?.width >= movedViewport.width && current.height >= movedViewport.height;
      });
    }
    await worker.evaluate((tabId, windowId) =>
      chrome.tabs.move(tabId, { windowId, index: 0 }), movedTabId, destination.id);
    await last.bringToFront();
    await waitFor(() => worker.evaluate(async (tabId, windowId) => {
      const tab = await chrome.tabs.get(tabId);
      return tab.windowId === windowId && tab.active && !tab.pinned && (await chrome.windows.get(windowId)).focused;
    }, movedTabId, destination.id));
    await movingCenter.waitForSelector(pin);
    // 移窗后 DOM 几何就绪不代表指针已到达跨进程子框架。等真实悬停命中后只按下一次。
    await prepareCommandEntry(last, movingCenter, pin);
    await clickReal(last, movingCenter, pin);
    await closed(last);
    const pinned = await worker.evaluate(async (tabId, sourceId, destinationId) => ({
      target: (await chrome.tabs.get(tabId)).pinned,
      sourcePins: (await chrome.tabs.query({ windowId: sourceId, pinned: true })).length,
      destinationPins: (await chrome.tabs.query({ windowId: destinationId, pinned: true })).map((tab) => tab.id),
    }), movedTabId, sourceWindow.id, destination.id);
    if (!pinned.target || pinned.sourcePins !== 0 ||
      pinned.destinationPins.length !== 1 || pinned.destinationPins[0] !== movedTabId) {
      navigation.push("固定标签未仅作用于移入的原标签");
    }
    assert(navigation.length === 0, `命令中心的标签操作应跟随原网页：${navigation.join("；")}`);
    const urls = ["pin", "left1", "left2", "left3", "source", "right1", "right2", "right3"]
      .map((name) => `${baseUrl}/html?range=${name}`);
    const rangeWindow = await worker.evaluate((urls) => chrome.windows.create({ url: urls }), urls);
    windows.push(rangeWindow.id);
    const source = await (await browser.waitForTarget((target) => target.url() === urls[4])).page();
    await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"));
    await worker.evaluate((id) => chrome.tabs.update(id, { pinned: true }), rangeWindow.tabs[0].id);
    for (const [command, remaining] of [
      ["closeTabsOnRight", urls.slice(0, 5)], ["closeTabsOnLeft", [urls[0], urls[4]]],
    ]) {
      const center = await openCenter(source);
      const selector = `[data-entry-id="command:${command}"]`;
      const clickRangeCommand = async () => {
        await prepareCommandEntry(source, center, selector);
        await center.locator(selector).click();
      };
      await clickRangeCommand();
      await center.waitForSelector("#command-center-accept", { visible: true });
      assert(await center.$eval("#command-center-prompt", (node) => node.textContent.includes("3")),
        "范围预览应只计算这一侧的三个普通标签。");
      await source.keyboard.press("Escape");
      await center.waitForFunction(() => !document.querySelector("#command-center-results").hidden && innerHeight > 350);
      await clickRangeCommand();
      await center.waitForSelector("#command-center-accept", { visible: true });
      if (command === "closeTabsOnRight") {
        const extra = await worker.evaluate((windowId, url) => chrome.tabs.create({ windowId, url, active: false }),
          rangeWindow.id, `${baseUrl}/html?range=extra`);
        await source.keyboard.press("Enter");
        await center.waitForFunction(() => document.querySelector("#command-center-prompt").textContent.includes("4"));
        assert(await worker.evaluate(async (id) => (await chrome.tabs.get(id)).id, extra.id) === extra.id,
          "范围变化后的第一次确认不能关闭新加入的标签。");
      }
      await source.keyboard.press("Enter");
      await closed(source);
      const actual = await worker.evaluate(async (windowId) =>
        (await chrome.tabs.query({ windowId })).map((tab) => tab.url), rangeWindow.id);
      assert(JSON.stringify(actual) === JSON.stringify(remaining), `${command} 应关闭该侧全部普通标签，保留固定标签和另一侧。`);
    }
    console.log("批量关闭已校验范围，移动到其他窗口的来源标签仍可固定，原有 K 快捷键正常。");
  } catch (error) {
    failures.push(error);
  } finally {
    await Promise.allSettled(windows.map((windowId) =>
      worker.evaluate((id) => chrome.windows.remove(id), windowId)));
    await Promise.allSettled(pages.filter((page) => !page.isClosed()).map((page) => page.close()));
    try {
      await restoreWindow?.();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length === 2) throw new AggregateError(failures, "命令阶段和外窗恢复均失败");
}

async function testLiveTabList(browser, id, baseUrl) {
  const source = await newPage(browser);
  const list = await newPage(browser);
  let late;
  try {
    const longTitle = "团队联调排期与功能范围说明及上周问题跟进和验收记录补充文档预算";
    const lateTitle = "预算的新标签";
    const matches = () => list.$$eval('#tabs button[data-action="activate"][data-tab-id]', (buttons) => buttons.map((button) => button.textContent));
    await source.goto(`${baseUrl}/html`);
    await source.evaluate((title) => document.title = title, longTitle);
    await list.goto(`chrome-extension://${id}/pages/tab_list.html`);
    await waitFor(async () => (await matches()).includes(longTitle));
    await list.bringToFront();
    await setTextarea(list, "#query", source.url());
    assert((await matches()).includes(longTitle), "标签列表应支持搜索完整网址。");
    await setTextarea(list, "#query", "预算");
    assert((await matches()).includes(longTitle), "标签列表应匹配长标题末尾的完整关键词。");
    const focusedId = await list.$eval('#tabs button[data-action="activate"][data-tab-id]', (button) => {
      button.focus();
      return button.dataset.tabId;
    });

    late = await newPage(browser);
    await late.goto(`${baseUrl}/html`);
    await late.evaluate((title) => document.title = title, lateTitle);
    await list.bringToFront();
    await waitFor(async () => (await matches()).includes(lateTitle));
    assert(await list.evaluate(() => document.activeElement.dataset.tabId) === focusedId,
      "列表更新时应保留仍存在的结果焦点。");

    const renamedTitle = "预算已改名";
    await late.evaluate((title) => document.title = title, renamedTitle);
    await waitFor(async () => {
      const titles = await matches();
      return titles.includes(renamedTitle) && !titles.includes(lateTitle);
    });
    await source.close();
    await waitFor(async () => !(await matches()).includes(longTitle));
    assert(await list.evaluate((title) =>
      document.activeElement?.matches('#tabs button[data-action="activate"][data-tab-id]') &&
      document.activeElement.textContent === title, renamedTitle),
    "有焦点的标签关闭后，仍有结果时焦点应移到相邻标签。");
    await late.close();
    await waitFor(async () => (await matches()).length === 0);
    assert(await list.evaluate(() => document.activeElement.id === "query"),
      "有焦点的标签关闭且没有剩余结果后应回到搜索框。");
    assert(await list.$eval("#query", (input) => input.value) === "预算", "刷新应保留当前搜索。");
  } finally {
    await Promise.allSettled([source, list, late].filter((page) => page && !page.isClosed())
      .map((page) => page.close()));
  }
}

const toolSelector = (name, value) => `[data-segment="${name}"] [data-value="${value}"]`;
const textIn = (page, selector) => page.$eval(selector, (element) => element.textContent);

async function waitText(page, selector, value) {
  await page.waitForFunction((query, text) => document.querySelector(query)?.textContent.includes(text), {}, selector, value);
}

async function recordToolActions(page) {
  await page.evaluate(() => {
    const records = { copies: [], downloads: [] };
    window.__workbenchActions = records;
    navigator.clipboard.writeText = async (value) => { records.copies.push(value); };
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) records.downloads.push({ filename: this.download, local: this.href.startsWith("blob:") });
    };
  });
}

function lastCopy(page) {
  return page.evaluate(() => window.__workbenchActions.copies.at(-1));
}

async function uploadToolInput(page, { fileSelector, inputSelector, suffix, text }) {
  const file = await Deno.makeTempFile({ prefix: "browser-toolbox-tool-input-", suffix });
  try {
    await Deno.writeTextFile(file, text);
    await (await page.$(fileSelector)).uploadFile(file);
    const editorText = text.replace(/\r\n?/g, "\n");
    await page.waitForFunction(
      (query, value) => document.querySelector(query).value === value,
      {},
      inputSelector,
      editorText,
    );
  } finally {
    await Deno.remove(file);
  }
}

async function testWorkbenchGeometry(page, tool) {
  if (tool === "time.convert") {
    for (const width of [1440, 1280, 1024, 390, 320]) {
      await page.setViewport({ width, height: 900, deviceScaleFactor: 1 });
      const measure = () => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const slot = document.querySelector(".tc-scroll");
        const frame = rect(".focus-col");
        const center = rect('.tc-hour[data-col="12"]');
        return {
          overflow: document.documentElement.scrollWidth - innerWidth,
          bottom: rect(".tc-rows").bottom - rect(".time-page").top,
          frameError: Math.max(Math.abs(frame.left - center.left), Math.abs(frame.width - center.width)),
          insideHeader: Boolean(document.querySelector(".workbench-header #time-current-toggle")),
          scrolls: slot.scrollWidth > slot.clientWidth,
          singleColumn: rect(".tc-entry").width === rect(".tc-ledger").width &&
            rect(".tc-clocks").top >= rect(".tc-dock").bottom,
        };
      };
      const geometry = await page.evaluate(measure);
      assert(geometry.overflow <= 1 && geometry.insideHeader && geometry.frameError < 1 &&
        (width >= 1024 ? geometry.bottom <= 900 && !geometry.scrolls : geometry.scrolls && geometry.singleColumn),
        `时间转换/${width} 布局或中央列偏移：${JSON.stringify(geometry)}`);
      if (width < 500) {
        await page.$eval(".tc-scroll", (slot) => slot.scrollLeft = slot.scrollWidth);
        assert((await page.evaluate(measure)).frameError < 1, "滚动矩阵时取景框必须跟随中央格。");
      }
    }
    return;
  }
  for (const width of [1440, 1280, 390, 320]) {
    await page.setViewport({ width, height: 900, deviceScaleFactor: 1 });
    const geometry = await page.evaluate((wide) => {
      const group = document.querySelector(".workbench-toolbar");
      const toolbar = [...group.querySelectorAll("button.workbench-button, .segmented, select, .clock-copy")];
      const compact = [...document.querySelectorAll(".pane-header button.workbench-button, .pane-header .segmented")];
      const sizes = (controls) => controls.map((control) => control.getBoundingClientRect())
        .filter((rect) => rect.width && rect.height);
      const toolbarBoxes = sizes(toolbar);
      const clipped = [...document.querySelectorAll(".segmented button, button.workbench-button")]
        .filter((button) => {
          const box = button.getBoundingClientRect();
          if (!box.width || !box.height) return false;
          const range = document.createRange();
          range.selectNodeContents(button);
          return [...range.getClientRects()].some((text) =>
            text.left < box.left - 1 || text.right > box.right + 1 ||
            text.top < box.top - 1 || text.bottom > box.bottom + 1
          );
        }).map((control) => control.textContent);
      return {
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        footerClear: [...document.querySelectorAll(".workbench-panes, .diff-list, .json-tree, .table-preview-scroll")]
          .every((layer) => layer.getBoundingClientRect().bottom <= document.querySelector(".workbench-foot").getBoundingClientRect().top + 1),
        singleToolbar: !wide || new Set(toolbarBoxes.map(({ top }) => Math.round(top))).size <= 1,
        toolbarHeight: toolbarBoxes.map(({ height }) => height),
        compactHeight: sizes(compact).map(({ height }) => height),
        clipped,
      };
    }, width >= 1280);
    assert(
      geometry.document === geometry.viewport && geometry.body === geometry.viewport &&
        geometry.singleToolbar && geometry.footerClear && geometry.clipped.length === 0 &&
        geometry.compactHeight.every((height) => height === 28) &&
        (width < 1280 || geometry.toolbarHeight.every((height) => height === 32)),
      `${tool}/${width} 工具页控件和页面尺寸异常：${JSON.stringify(geometry)}`,
    );
  }
}

async function withWorkbench(browser, id, tool, test) {
  const page = await newPage(browser);
  const errors = [];
  const externalRequests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) externalRequests.push(request.url());
  });
  try {
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    if (tool === "time.convert") await page.emulateTimezone("Asia/Shanghai");
    await page.bringToFront();
    await page.goto(`chrome-extension://${id}/pages/tools/index.html?tool=${tool}&source=action`);
    await page.waitForSelector(`body[data-tool-ready="true"][data-tool-id="${tool}"]`);
    assert(await page.title() === await textIn(page, "h1"), `${tool} 页面标题需匹配工具名称。`);
    assert(await page.$("#tool-run") === null, `${tool} 不应包含手动提交按钮。`);
    await recordToolActions(page);
    await test(page);
    await testWorkbenchGeometry(page, tool);
    assert(!errors.length && !externalRequests.length, `${tool} 出现控制台错误或外部请求：${JSON.stringify({ errors, externalRequests })}`);
  } finally {
    await page.close();
  }
}

async function testWorkbenchPages(browser, id) {
  await withWorkbench(browser, id, "json.format", async (page) => {
    await page.click("#tool-restore");
    await page.waitForSelector("#json-result-tree [data-json-key='app']");
    assert(await page.$eval(".workbench-breadcrumb a", (link) => link.hash) === "#toolsOverview", "全部工具应指向真实目录。");
    const nonstandard = '{\\\n  a: 2,\\\n  nested: {flag: true}\\\n}';
    await setTextarea(page, "#tool-input", nonstandard);
    await waitText(page, "#tool-output", '"a": 2');
    await page.waitForSelector("#json-result-tree [data-json-key='flag']");
    await page.waitForFunction(() => document.querySelector("#tool-status")?.textContent ===
      globalThis.BrowserToolboxI18n.message("toolJsonConverted"));
    assert(await page.$eval("#tool-input", (input) => input.value) === nonstandard, "转换后应保留左侧输入原文。");
    await page.click(toolSelector("json-view", "source"));
    await page.waitForSelector("#tool-output", { visible: true });
    const converted = await textIn(page, "#tool-output");
    assert(JSON.parse(converted).nested.flag === true, "右侧原文应是标准 JSON。");
    await page.click("#tool-copy");
    assert(await lastCopy(page) === converted, "复制应取得转换后的标准 JSON。");
    const json5Like = "// 顶部注释\n{\n  /* 块注释 */\n  'singleKey': 'value \"quoted\"',\n  items: [1, 2,],\n}";
    await setTextarea(page, "#tool-input", json5Like);
    await waitText(page, "#tool-output", '"singleKey": "value \\"quoted\\""');
    const json5Converted = JSON.parse(await textIn(page, "#tool-output"));
    assert(
      json5Converted.singleKey === 'value "quoted"' && json5Converted.items.length === 2,
      "JSON 工作台应支持单引号、尾逗号与注释并输出标准 JSON。",
    );
    await setTextarea(page, "#tool-input", '{a: 1, "a": 2}');
    await page.waitForFunction(() => document.querySelector("#tool-status")?.textContent ===
      globalThis.BrowserToolboxI18n.message("toolJsonConvertedDuplicates").replace("{count}", "1"));
    assert((await textIn(page, "#tool-output")).includes('"a": 1'), "转换时不得丢失重复键。");
    await page.click(toolSelector("json-view", "tree"));
    await setTextarea(page, "#tool-input", '{"z":9007199254740993,"a":"<strong>text</strong>","nested":"{\\"ok\\":true}"}');
    await page.select("#json-sort", "ascending");
    await page.select("#json-indent", "4");
    await waitText(page, "#tool-output", '    "a"');
    const output = await textIn(page, "#tool-output");
    assert(output.indexOf('"a"') < output.indexOf('"z"') && output.includes("9007199254740993"), "JSON 键排序及大整数需保真。");
    assert(await page.$("#json-result-tree strong") === null, "JSON 文字不得变成 HTML。");
    await page.click("#json-expand-escaped");
    await page.waitForSelector("#json-result-tree [data-json-key='ok']");
    await page.click("#json-fold-all");
    assert(await page.$('#json-result-tree .json-toggle[aria-expanded="true"]') === null, "全部折叠后应关上所有节点。");
    await page.click("#json-fold-all");
    await page.waitForSelector("#json-result-tree [data-json-key='ok']");
    const nested = "#json-result-tree [data-json-key='nested']";
    await page.hover(nested);
    await page.click(`${nested} .json-copy-node`);
    assert(JSON.parse(await lastCopy(page)).ok === true, "复制节点应复制展开后的局部 JSON。");
    await page.click(toolSelector("json-view", "source"));
    await page.waitForSelector("#tool-output", { visible: true });
    await page.click(toolSelector("json-mode", "compact"));
    await waitText(page, "#tool-output", '{"a":');
    await page.click("#tool-download");
    const download = await page.evaluate(() => window.__workbenchActions.downloads.at(-1));
    assert(download.local && /^browser-toolbox-\d+\.json$/.test(download.filename), "JSON 下载需使用本地 Blob 与时间戳文件名。");
    await setTextarea(page, "#tool-input", '{\n  "x": "bad\\q"\n}');
    await page.waitForSelector('#tool-status[data-state="error"]');
    assert((await textIn(page, "#tool-status")).includes("2") && (await textIn(page, "#tool-status")).includes("13"), "校验应反馈转义错误的真实行列。");
    assert(await page.$eval("#tool-copy", (button) => button.disabled), "无效 JSON 不允许复制旧结果。");
    await setTextarea(page, "#tool-input", '{"x":"cafÃ©"}');
    await page.waitForSelector('#tool-status[data-state="valid"]');
    page.once("dialog", (dialog) => void dialog.accept());
    await page.click("#json-repair");
    await waitText(page, "#tool-output", "café");
    await page.click(toolSelector("json-view", "tree"));
    await page.click("#tool-restore");
    await page.waitForSelector("#json-result-tree [data-json-key='app']");
    const jsonUrl = page.url();
    await page.click(".workbench-breadcrumb a");
    await page.waitForSelector("dialog.studio-dialog.studio-directory[open] .bt-catalog .bt-catalog-search", { visible: true });
    await page.waitForSelector("dialog.studio-dialog.studio-directory[open] .bt-catalog .bt-catalog-row", { visible: true });
    assert(
      await page.evaluate(() =>
        document.querySelector("dialog.studio-dialog.studio-directory[open] #studio-dialog-title")?.textContent ===
          globalThis.BrowserToolboxI18n.message("allTools")
      ),
      "面包屑打开的页内工具目录标题应为全部工具。",
    );
    assert(page.url() === jsonUrl, "面包屑应打开页内工具目录而非跳转离开工作台。");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog.studio-dialog.studio-directory"));
    assert(page.url() === jsonUrl, "关闭页内工具目录后应停留在当前 JSON 工作台。");
    await page.waitForSelector("#json-result-tree [data-json-key='app']", { visible: true });
  });

  await withWorkbench(browser, id, "config.convert", async (page) => {
    await page.click("#tool-restore");
    await waitText(page, "#tool-output", 'port: "8080"');
    assert((await textIn(page, "#tool-status")).includes("4"), "配置转换应统计键值数。");
    assert((await textIn(page, "#tool-status")).includes("1"), "配置转换应统计跳过的注释。");
    assert(await page.$(".editor-highlight .token-comment"), "配置输入应显示注释高亮。");
    await page.select("#config-indent", "4");
    await waitText(page, "#tool-output", '    port: "8080"');
    await page.click("#config-swap");
    await waitText(page, "#tool-output", "server.port=8080");
    assert(await page.$eval("#config-indent", (control) => control.disabled), "YAML 转 Properties 不应修改空格缩进。");
    await page.click("#tool-copy");
    assert((await lastCopy(page)).includes("spring.application.name=browser-toolbox"), "配置复制应使用反向转换的内容。");
    await page.click("#tool-download");
    assert(await page.evaluate(() => window.__workbenchActions.downloads.at(-1).filename === "application.properties"), "配置下载应跟随输出格式。");
    await uploadToolInput(page, {
      fileSelector: "#tool-file", inputSelector: "#tool-input", suffix: ".properties", text: "from.file=value",
    });
    await waitText(page, "#tool-output", "file: value");
    assert(await page.$eval("#config-indent", (control) => !control.disabled), "扩展名应切换配置转换方向。");
    await page.click(toolSelector("config-direction", "yamlToProperties"));
    await setTextarea(page, "#tool-input", "a: 1\na: 2");
    await page.waitForSelector('#tool-status[data-state="error"]');
    assert(await page.$eval("#config-swap", (button) => button.disabled), "转换错误后不能回填旧结果。");
    await page.click("#tool-restore");
    await waitText(page, "#tool-output", "server:");
  });

  await withWorkbench(browser, id, "table.convert", async (page) => {
    await page.click("#tool-restore");
    await page.waitForSelector("#table-preview tbody tr");
    assert(await page.$eval("#table-mysql-empty", (element) => element.closest("[hidden]") !== null),
      "空字段选项应只出现在 MySQL 导出中。");
    assert(await textIn(page, "#tool-status") === "", "普通表格不应显示安全提示。");
    await page.click(toolSelector("table-input", "tsv"));
    assert(await textIn(page, toolSelector("table-output", "Delimited")) === "CSV", "TSV 输入应将互转目标变为 CSV。");
    await setTextarea(page, "#tool-input", 'name\tnote\n<strong>text</strong>\t"two\nlines"');
    await page.click(toolSelector("table-output", "Delimited"));
    await waitText(page, "#table-preview", "two\nlines");
    assert(await page.$("#table-preview strong") === null, "表格预览必须使用纯文本节点。");
    await page.click(toolSelector("table-view", "source"));
    await waitText(page, "#tool-output", 'name,note\n<strong>text</strong>,"two\nlines"');
    await page.click("#tool-download");
    assert(await page.evaluate(() => window.__workbenchActions.downloads.at(-1).filename.endsWith(".csv")), "表格下载扩展名需随选择变化。");
    await setTextarea(page, "#tool-input", "name\tnote\nvalue\t=SUM(A1)");
    await page.waitForSelector('#tool-status[data-state="warning"]');
    assert((await textIn(page, "#tool-status")).includes("1"), "表格应报告真实公式计数。");
    await page.click(toolSelector("table-output", "Mysql"));
    await waitText(page, "#tool-output", "INSERT INTO");
    await waitText(page, "#tool-status", "SQL");
    await setTextarea(page, "#tool-input", "name\tnote\r\n");
    await page.waitForFunction(() =>
      document.querySelector("#tool-status").textContent === BrowserToolboxI18n.message("toolTableNoDataRows") &&
      !document.querySelector("#tool-output").textContent &&
      document.querySelector("#tool-copy").disabled && document.querySelector("#tool-download").disabled
    );
    await setTextarea(page, "#tool-input", "name\tnote\n恢复\t0");
    await waitText(page, "#tool-output", "('恢复', '0')");
    await page.waitForSelector("#table-mysql-empty", { visible: true });
    await setTextarea(page, "#tool-input", 'id\tnote\n1\t""\n2\t\n3');
    await waitText(page, "#tool-output", "('1', NULL),\n('2', NULL),\n('3', NULL)");
    await page.select("#table-mysql-empty", "empty");
    await waitText(page, "#tool-output", "('1', ''),\n('2', ''),\n('3', NULL)");
    assert((await textIn(page, "#table-conversion-hint")).includes("''"), "空字段提示应说明输出为空字符串。");
    await page.click("#tool-copy");
    assert(await lastCopy(page) === await textIn(page, "#tool-output"), "复制应使用选择的 MySQL 空字段规则。");
    await page.click(toolSelector("table-input", "csv"));
    await setTextarea(page, "#tool-input", 'name,note\nAna,"first\nsecond"');
    await page.click(toolSelector("table-output", "Php"));
    assert(await page.$eval("#table-mysql-empty", (element) => element.closest("[hidden]") !== null),
      "切换为 PHP 后应隐藏 MySQL 空字段选项。");
    await waitText(page, "#tool-output", "'name' => 'Ana'");
    const php = await textIn(page, "#tool-output");
    assert(php.includes(String.raw`'note' => "first\nsecond"`), "PHP 应以换行转义保留多行单元格。");
    await page.click("#tool-copy");
    assert(await lastCopy(page) === php, "复制的 PHP 应保留同一份多行字段输出。");
    const originalField = String.raw`"first\r\nsecond\rthird"`;
    for (const [format, delimiter] of [["csv", ","], ["tsv", "\t"]]) {
      const marker = `from-${format}`;
      await uploadToolInput(page, {
        fileSelector: "#tool-file",
        inputSelector: "#tool-input",
        suffix: `.${format}`,
        text: `name${delimiter}note\r\n${marker}${delimiter}"first\r\nsecond\rthird"`,
      });
      await waitText(page, "#tool-output", marker);
      assert((await textIn(page, "#tool-output")).includes(originalField),
        `${format.toUpperCase()} 文件导入后，PHP 输出应保留 CRLF 与 CR。`);
    }
    await page.click(toolSelector("table-output", "Markdown"));
    await waitText(page, "#tool-output", "| from-tsv | first<br>second<br>third |");
    await page.click(toolSelector("table-output", "Php"));
    await waitText(page, "#tool-output", originalField);
    await setTextarea(page, "#tool-input", 'name\tnote\nedited\t"first\nsecond"');
    await waitText(page, "#tool-output", String.raw`'note' => "first\nsecond"`);
    assert((await textIn(page, "#tool-output")).includes("'name' => 'edited'"),
      "修改编辑框后应转换当前文本。");
    await page.click("#tool-restore");
    await page.waitForSelector("#table-preview tbody tr", { visible: true });
    await page.waitForFunction(() => document.querySelector("#tool-status").textContent === "");
    assert(await textIn(page, "#tool-status") === "", "切回普通样例应清除安全提示。");

    await page.click(toolSelector("table-output", "Delimited"));
    await setTextarea(page, "#tool-input", 'name\nvalue\n""');
    await waitText(page, "#tool-output", 'name\nvalue\n""');
    await page.click(toolSelector("table-output", "Json"));
    await setTextarea(page, "#tool-input", "name\n" + "value\n".repeat(999) + ",".repeat(499));
    await page.waitForFunction(() =>
      document.querySelector("#tool-status").textContent === BrowserToolboxI18n.message("toolTableLimit") &&
      !document.querySelector("#tool-output").textContent &&
      document.querySelector("#tool-copy").disabled && document.querySelector("#tool-download").disabled,
    { timeout: 5000 });
    await setTextarea(page, "#tool-input", `${"h".repeat(64000)}\n${"value\n".repeat(200)}`);
    await page.waitForFunction(() =>
      document.querySelector("#tool-status").textContent === BrowserToolboxI18n.message("toolCodecOutputTooLarge") &&
      !document.querySelector("#tool-output").textContent &&
      document.querySelector("#tool-copy").disabled && document.querySelector("#tool-download").disabled,
    { timeout: 5000 });
    await setTextarea(page, "#tool-input", "name,note\nvalue");
    await waitText(page, "#tool-output", '"note": ""');
  });

  await withWorkbench(browser, id, "text.diff", async (page) => {
    await setTextarea(page, "#tool-input", "same\ntheme = item01");
    await setTextarea(page, "#tool-input-right", "same\ntheme = item02\nextra");
    await waitText(page, "#diff-result-list", "item02");
    const rows = await page.$$eval(".diff-line", (nodes) => nodes.map((row) => ({
      marker: row.querySelector(".diff-marker").textContent,
      change: row.querySelector("mark")?.textContent,
    })));
    assert(rows.map(({ marker }) => marker).join() === ",−,+,+", "相邻变更应先删后增，未变行不显示符号。");
    assert(rows[1].change === "1" && rows[2].change === "2", "行内高亮应精确到变化的字符。");
    await page.click(toolSelector("diff-view", "side"));
    assert(await page.$(".diff-side-line .diff-remove + .diff-add"), "并排差异应对齐旧行与新行。");
    await page.click("#diff-only-changes");
    assert(!(await textIn(page, "#diff-result-list")).includes("same"), "仅看变更应过滤相同行。");
    await page.click("#tool-copy");
    assert(await lastCopy(page) === "- theme = item01\n+ theme = item02\n+ extra", "差异复制应匹配筛选和旧新顺序。");
    await page.click("#diff-fold-input");
    assert(await page.$eval("#diff-inputs", (element) => element.hidden), "应支持收起输入。");
    await page.click("#diff-fold-input");
    await page.click("#diff-swap");
    await page.waitForFunction(() => document.querySelector("#tool-input").value.endsWith("extra"));
    await page.click("#tool-input-right-clear");
    assert(await page.$eval("#tool-input-right", (input) => input.value) === "", "应能清空右侧。");
    await uploadToolInput(page, {
      fileSelector: "#tool-file-right", inputSelector: "#tool-input-right", suffix: ".txt", text: "from local file",
    });
    await waitText(page, "#diff-result-list", "from local file");
    const longText = Array.from({ length: 700 }, (_, index) => `line-${index}`).join("\n");
    await page.click("#diff-only-changes");
    await setTextarea(page, "#tool-input", longText);
    await setTextarea(page, "#tool-input-right", `${longText}\nend-of-diff`);
    await waitText(page, "#diff-result-list", "end-of-diff");
    assert(await page.$eval("#diff-result-list", (element) => element.scrollHeight > element.clientHeight), "长差异应在结果区内滚动。");
    await page.click(toolSelector("diff-view", "unified"));
    await page.click("#tool-restore");
    await waitText(page, "#diff-result-list", "sage-mist");
  });

  await withWorkbench(browser, id, "time.convert", async (page) => {
    const result = (id) => `[data-time-result="${id}"] code`;
    const initial = await page.$eval("#time-input", (input) => ({
      value: input.value, openedAt: Math.floor(performance.timeOrigin), observedAt: Date.now(),
    }));
    assert(/^\d{13}$/.test(initial.value) && Number(initial.value) >= initial.openedAt &&
      Number(initial.value) <= initial.observedAt && await textIn(page, result("milliseconds")) === initial.value,
      "直接打开时间转换应填入本次打开时的 13 位 Unix 毫秒时间戳，并显示对应的毫秒结果。");
    assert(await page.$eval("#time-input", (input) => document.activeElement === input &&
      input.selectionStart === input.value.length && input.selectionEnd === input.value.length), "打开工具应聚焦输入末尾。");
    await setTextarea(page, "#time-input", "2026-11-20T04:30:00Z");
    const ny = '[data-world-zone="America/New_York"]';
    const world = ny + " code";
    await waitText(page, result("iso"), "2026-11-20T04:30:00.000Z");
    assert((await textIn(page, world)) === "2026-11-19 23:30:00", "全球时区应使用输入时间和当日冬令时。");
    assert((await textIn(page, result("seconds"))) === "1795149000", "时间格式应同步更新。");
    const badge = '[data-time-result="zone"] .tc-shift';
    assert((await textIn(page, badge)).includes("-1") && (await textIn(page, ny + " .tc-city-shift")).includes("-1"),
      "纽约时间早一日，两处均应显示跨天徽标。");
    await page.click("#time-current-toggle");
    const paused = await textIn(page, "#time-current-milliseconds");
    await sleep(1100);
    assert(paused === await textIn(page, "#time-current-milliseconds"), "独立时钟暂停后应冻结。");
    await page.click("#time-current-milliseconds");
    assert(await lastCopy(page) === paused, "参考条中的毫秒值应可直接复制。");
    await page.click("#time-current-toggle");
    await page.waitForFunction((last) => document.querySelector("#time-current-milliseconds").textContent !== last, {}, paused);
    assert((await textIn(page, world)) === "2026-11-19 23:30:00", "参考时钟不应驱动全球时区区块。");
    await page.click('[data-zone="Asia/Shanghai"]');
    assert(await textIn(page, result("zone")) === "2026-11-20 12:30:00", "目标时区结果应为纯时间。");
    await page.click('[data-time-result="zone"] .tc-major');
    assert(await lastCopy(page) === "2026-11-20 12:30:00" && await page.$eval(badge, (el) => el.hidden),
      "复制时应排除 UTC 偏移，同日本地时间不显示跨天徽标。");

    const search = "#time-zone-search";
    await page.click("#time-zone");
    assert(await page.$$eval("#time-zone-list [role=option]", (items) =>
      items.length >= Intl.supportedValuesOf("timeZone").length), "弹层应列出完整时区。");
    await setTextarea(page, search, "America/Indiana/");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowDown");
    const active = await page.$eval(search, (el) => document.getElementById(el.getAttribute("aria-activedescendant")).dataset.id);
    await page.keyboard.press("Enter");
    assert(await page.$eval("#time-zone", (el) => el.title) === active && active.startsWith("America/Indiana/"), "应按键盘选中搜索结果。");
    await page.click("#time-zone");
    await page.keyboard.press("Escape");
    assert(await page.$eval("#time-zone", (el) => el.getAttribute("aria-expanded") === "false" && el === document.activeElement),
      "Esc 应关闭弹层并还原焦点。");
    await page.click("#time-zone");
    await page.click("#time-input");
    assert(await page.$eval(".tc-pop", (el) => el.hidden), "外部点击应关闭弹层。");
    await page.click('[data-time-result="iso"]');
    assert(await lastCopy(page) === "2026-11-20T04:30:00.000Z", "整行点击应复制时间。");
    for (const area of [".tc-city", ".tc-world-time", '[data-col="12"]']) {
      await page.click(ny + " " + area);
      assert(await lastCopy(page) === "2026-11-19 23:30:00", "城市、纯时间及中央格应复制同一读数。");
    }
    const count = await page.evaluate(() => window.__workbenchActions.copies.length);
    await page.hover(ny + ' [data-col="13"]');
    assert(await textIn(page, ".tc-hover-hour") === "+1h" && (await page.$$(".tc-hour.is-hovered")).length === 6,
      "悬停应联动六行并显示偏移。");
    await page.click(ny + ' [data-col="13"]');
    assert(await page.$eval("#time-input", (el) => el.value) === "2026-11-20T05:30:00.000Z" &&
      await textIn(page, world) === "2026-11-20 00:30:00" && await textIn(page, ny + " .tc-city-shift") === "" &&
      await page.evaluate(() => window.__workbenchActions.copies.length) === count, "非中央格应拨时并跨日，不应误复制。");
    await page.click("#tool-copy");
    const allValues = (await lastCopy(page)).split("\n").map((line) => line.split("\t")[1]);
    const visibleValues = await page.$$eval("[data-time-result] code", (els) => els.map((el) => el.textContent));
    assert(JSON.stringify(allValues) === JSON.stringify(visibleValues), "复制全部的六个值应与主钟及编码栏逐项一致。");
    for (const [mode, input, expected] of [
      ["seconds", "1.0000001", "116444736010000001"], ["milliseconds", "-0.0001", "116444735999999999"],
      ["auto", "1970-01-01T00:00:01.0000001Z", "116444736010000001"],
    ]) {
      await page.click(toolSelector("time-parse", mode));
      await setTextarea(page, "#time-input", input);
      await waitText(page, result("filetime"), expected);
      await page.click(ny + ' [data-col="11"]');
      await waitText(page, result("filetime"), String(BigInt(expected) - 36000000000n));
    }
    await page.click(toolSelector("time-parse", "auto"));
    await setTextarea(page, "#time-input", "9999-12-31T23:00:00.0000001Z");
    await page.click(ny + ' [data-col="13"]');
    await waitText(page, result("filetime"), "2650467744000000001");
    await page.click(toolSelector("time-parse", "filetime"));
    await setTextarea(page, "#time-input", "116444735999999999");
    await waitText(page, result("iso"), "1969-12-31T23:59:59.999Z");
    assert(await textIn(page, result("seconds")) === "-1", "纪元前最后一个 FILETIME 刻度应落在第 -1 秒。");
    await page.click(ny + ' [data-col="11"]');
    assert(await textIn(page, result("filetime")) === "116444699999999999", "拨动 FILETIME 应保留 100 ns 尾数。");
    await setTextarea(page, "#time-input", "0");
    await waitText(page, result("iso"), "1601-01-01T00:00:00.000Z");
    await page.click("#time-clear");
    assert(await page.$eval("#tool-copy", (button) => button.disabled), "清空后应禁用结果复制。");
    await page.click("#time-fill-now");
    assert(/^\d{13}$/.test(await page.$eval("#time-input", (input) => input.value)), "应按当前时间填入毫秒值。");
    assert(await page.$eval(toolSelector("time-parse", "auto"), (el) => el.getAttribute("aria-pressed") === "true"), "填入当前时间应恢复自动识别。");
    await setTextarea(page, "#time-input", "invalid");
    assert(await page.$eval("#tool-copy", (el) => el.disabled) && await page.$eval("#time-input", (el) => el.getAttribute("aria-invalid") === "true"),
      "无效输入应标错并禁用复制。");
    await setTextarea(page, "#time-input", "0".repeat(64 * 1024 + 1));
    assert(await page.$eval("#tool-status", (el) => el.textContent === BrowserToolboxI18n.message("toolWorkbenchInputLimit")),
      "输入超限应先执行字节检查。");
    for (const [input, expected] of [
      ["1795149000", "1795152600"], ["1795149000000", "1795152600000"],
      ["2026-11-20 12:30:00.123", "2026-11-20 13:30:00.123"],
    ]) {
      await setTextarea(page, "#time-input", input);
      await page.click(ny + ' [data-col="13"]');
      assert(await page.$eval("#time-input", (el) => el.value) === expected, "拨时应保留输入格式和毫秒。");
    }
    await setTextarea(page, "#time-input", "2026-03-08T06:30:00Z");
    assert(await textIn(page, ny + ' [data-col="12"]') === "01" && await textIn(page, ny + ' [data-col="13"]') === "03",
      "纽约夏令时开始应从 01 点直接跳到 03 点。");
    const target = await browser.waitForTarget((item) => item.type() === "service_worker" && item.url().startsWith(`chrome-extension://${id}/`));
    const destination = await page.evaluate(() => chrome.tabs.getCurrent());
    const token = await (await target.worker()).evaluate(async (tab) => {
      const value = await BrowserToolboxToolInputTokenStoreInstance.put({
        toolId: "time.convert", input: "2026-11-20T04:30:00Z", source: "selection",
      });
      if (!await BrowserToolboxToolInputTokenStoreInstance.bindTarget(value, {
        tabId: tab.id, windowId: tab.windowId, incognito: Boolean(tab.incognito),
      })) throw new Error("无法绑定测试工作台");
      return value;
    }, destination);
    const tokenUrl = `chrome-extension://${id}/pages/tools/index.html?tool=time.convert&source=selection&inputToken=${token}`;
    await page.goto(tokenUrl);
    await waitText(page, result("iso"), "2026-11-20T04:30:00.000Z");
    assert(await page.$eval("#time-input", (el) => el.value === "2026-11-20T04:30:00Z" && el.selectionEnd === el.value.length),
      "从选区打开应填入原文并把光标放在末尾。");
    // clearInputToken() 会从地址栏剥离一次性令牌，后续重放须显式回访原 tokenUrl。
    assert(!new URL(page.url()).searchParams.has("inputToken"), "消费令牌后应从地址栏剥离 inputToken。");
    await page.goto(tokenUrl, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("#tool-status")?.textContent === BrowserToolboxI18n.message("toolTokenInvalid"));
    assert(await page.$eval("#tool-copy", (el) => el.disabled), "已消费令牌重载后应提示失效并禁用复制。");
    assert(await page.$eval("#time-input", (el) => el.value) === "", "令牌失效后输入框应为空。");
    await page.goto(`chrome-extension://${id}/pages/tools/index.html?tool=time.convert&source=selection&notice=empty-selection`);
    await page.waitForSelector('body[data-tool-ready="true"]');
    assert(await page.$eval("#time-input", (el) => el.value) === "", "空选区提示应保留空输入。");
    await setTextarea(page, "#time-input", "1795149000");
  });

  await withWorkbench(browser, id, "id.generate", async (page) => {
    assert((await page.$$("#id-values li")).length === 5, "ID 应按设计默认生成 5 个。");
    await page.click(toolSelector("id-count", "20"));
    await page.click('input[name="id-kind"][value="nanoid"]');
    const first = await page.$$eval("#id-values code", (values) => values.map((value) => value.textContent));
    assert(first.length === 20 && first.every((value) => value.length === 21), "ID 类型和数量应立即生效。");
    await page.click("#id-values .copy-row");
    assert(await lastCopy(page) === first[0], "ID 行应复制当前 ID。");
    await page.click("#tool-regenerate");
    assert(await textIn(page, "#id-values code") !== first[0], "重新生成应刷新结果。");
    await page.click("#tool-copy");
    assert((await lastCopy(page)).split("\n").length === 20, "应能复制全部 ID。");
  });

  await withWorkbench(browser, id, "password.generate", async (page) => {
    const code = ".password-main-value code";
    const sizes = [];
    for (const length of [12, 20, 32, 64]) {
      await page.click(toolSelector("password-length", length));
      assert((await textIn(page, code)).length === length, "主密码应跟随长度即时刷新。");
      assert(await page.$eval("#password-entropy", (value, size) => Number(value.dataset.bits) === Math.round(size * Math.log2(79)), length),
        "含符号的理论熵应使用 79 字符集。");
      sizes.push(await page.$eval(code, (node) => parseFloat(getComputedStyle(node).fontSize)));
    }
    assert(sizes[1] > sizes[2] && sizes[2] > sizes[3], "32 位和 64 位密码应逐级缩小字号。");
    await page.click("#password-symbols");
    assert(await page.$eval("#password-entropy", (value) =>
      Number(value.dataset.bits) === Math.round(64 * Math.log2(57)) && Number(value.dataset.charsetSize) === 57),
    "关闭符号后理论熵应使用 57 字符集。");
    assert(await page.$eval(code, (value) => !/[0O1lI]/.test(value.textContent) && /^[A-Za-z0-9]+$/.test(value.textContent)), "密码应排除设计要求中的易混淆字符。");
    assert((await page.$$("#password-alternatives li")).length === 3, "密码应提供三条独立备选。");
    await page.click("#password-alternatives .copy-row");
    assert(await lastCopy(page) === await textIn(page, "#password-alternatives code"), "备选密码应整行复制。");
    const previous = await textIn(page, code);
    await page.click("#tool-regenerate");
    assert(await textIn(page, code) !== previous, "换一组应刷新主密码。");
  });
}

async function testCodecFileModeSwitches(page) {
  const directory = await Deno.makeTempDir({ prefix: "browser-toolbox-codec-file-" });
  const files = {
    text: `${directory}/hello.txt`,
    binary: `${directory}/bytes.bin`,
    binaryText: `${directory}/invalid-utf8.txt`,
    disguisedBinary: `${directory}/looks-like-text.bin`,
    normalText: `${directory}/normal-long.txt`,
    manyLines: `${directory}/million-lines.txt`,
    unicodeLines: `${directory}/unicode-lines.txt`,
    oversized: `${directory}/oversized.bin`,
    oversizedText: `${directory}/oversized.txt`,
  };
  try {
    const oversizedText = new Uint8Array(5 * 1024 * 1024 + 2);
    for (let index = 0; index < oversizedText.length; index += 2) {
      oversizedText[index] = 13;
      oversizedText[index + 1] = 10;
    }
    const normalText = "A".repeat(96 * 1024);
    const linePairs = 1024 * 1024;
    const manyLineBytes = new Uint8Array(linePairs * 2);
    for (let index = 0; index < manyLineBytes.length; index += 2) {
      manyLineBytes[index] = 13;
      manyLineBytes[index + 1] = 10;
    }
    await Promise.all([
      Deno.writeTextFile(files.text, "hello\r\n"),
      Deno.writeFile(files.binary, Uint8Array.of(0, 255, 97)),
      Deno.writeFile(files.binaryText, Uint8Array.of(65, 255, 66)),
      Deno.writeFile(files.disguisedBinary, Uint8Array.of(65, 66, 67)),
      Deno.writeTextFile(files.normalText, normalText),
      Deno.writeFile(files.manyLines, manyLineBytes),
      Deno.writeTextFile(files.unicodeLines, "\u2028".repeat(20000)),
      Deno.writeFile(files.oversized, new Uint8Array(5 * 1024 * 1024 + 1)),
      Deno.writeFile(files.oversizedText, oversizedText),
    ]);
    const upload = async (file) => await (await page.$("#tool-file")).uploadFile(file);
    const select = async (mode) => await clickVisible(page, `[data-codec-type="${mode}"]`);
    const waitState = async (expected) => await page.waitForFunction((state) => {
      const input = document.querySelector("#tool-input");
      const output = document.querySelector("#codec-output");
      const name = document.querySelector("#tool-file-name");
      if (document.querySelector(`[data-codec-type="${state.mode}"]`).getAttribute("aria-pressed") !== "true" ||
        name.textContent !== state.name || name.hidden ||
        document.querySelector("#codec-input-count").textContent !==
          BrowserToolboxI18n.message("toolCodecInputCount").replace("{count}", state.bytes.toLocaleString()) ||
        document.querySelector("#codec-file-source").hidden === state.card || input.hidden !== state.card) return false;
      if (state.card && (!document.querySelector("#codec-file-info").textContent.includes(state.name) ||
        !document.querySelector("#codec-file-info").textContent.includes(
          `${state.bytes.toLocaleString()} ${BrowserToolboxI18n.message("toolCodecByteUnit")}`))) return false;
      if (state.text !== undefined && input.value !== state.text) return false;
      if (state.output !== undefined && (output.hidden || output.textContent !== state.output)) return false;
      if (state.outputSuffix !== undefined && (output.hidden || !output.textContent.endsWith(state.outputSuffix))) return false;
      if (state.outputPrefix !== undefined && (output.hidden || !output.textContent.startsWith(state.outputPrefix))) return false;
      if (state.truncated !== undefined && (output.dataset.previewTruncated !== String(state.truncated) ||
        (state.truncated && (!output.textContent.endsWith("…") || output.textContent.length > 64 * 1024 + 1 ||
          !document.querySelector("#codec-encode-note").textContent.includes(BrowserToolboxI18n.message("tabFullTextPartial")) ||
          !document.querySelector("#codec-encode-note").textContent.includes(BrowserToolboxI18n.message("toolCopyAll")))))) return false;
      if (state.fullCharacters !== undefined && !document.querySelector(
        "#codec-encode-result .browser-toolbox-codec-result-meta",
      ).textContent.includes(BrowserToolboxI18n.message("toolCodecCharacterCount").replace(
        "{count}", state.fullCharacters.toLocaleString()))) return false;
      if (state.note !== undefined && (!output.hidden ||
        document.querySelector("#codec-encode-note").textContent !== BrowserToolboxI18n.message(state.note) ||
        !document.querySelector("#codec-encode-copy").disabled ||
        !document.querySelector("#codec-encode-download").disabled)) return false;
      return true;
    }, { timeout: 10000 }, expected);

    const previousName = await textIn(page, "#tool-file-name");
    await select("dataUrl");
    await waitState({ mode: "dataUrl", name: previousName, bytes: 4, card: true,
      outputSuffix: ",QQ0KQg==" });
    await select("base64");
    await waitState({ mode: "base64", name: previousName, bytes: 4, card: false,
      text: "A\nB", output: "QQ0KQg==" });
    await select("dataUrl");
    await upload(files.text);
    await waitState({ mode: "dataUrl", name: "hello.txt", bytes: 7, card: true,
      outputSuffix: ",aGVsbG8NCg==" });
    await select("base64");
    await waitState({ mode: "base64", name: "hello.txt", bytes: 7, card: false,
      text: "hello\n", output: "aGVsbG8NCg==" });
    await select("url");
    await waitState({ mode: "url", name: "hello.txt", bytes: 7, card: false,
      text: "hello\n", output: "hello%0D%0A" });
    await select("md5");
    await waitState({ mode: "md5", name: "hello.txt", bytes: 7, card: false,
      output: "af5597c29467a96523a70787c319f4db" });
    await select("dataUrl");
    await waitState({ mode: "dataUrl", name: "hello.txt", bytes: 7, card: true,
      outputSuffix: ",aGVsbG8NCg==" });

    await select("base64");
    await waitState({ mode: "base64", name: "hello.txt", bytes: 7, card: false,
      output: "aGVsbG8NCg==" });
    await setTextarea(page, "#tool-input", "edited");
    await page.waitForFunction(() => document.querySelector("#tool-file-name").hidden &&
      document.querySelector("#codec-output").textContent === "ZWRpdGVk" &&
      document.querySelector("#codec-input-count").textContent ===
        BrowserToolboxI18n.message("toolCodecInputCount").replace("{count}", "6"));
    await clickVisible(page, "#tool-restore");
    await waitState({ mode: "dataUrl", name: "hello.txt", bytes: 7, card: true,
      outputSuffix: ",aGVsbG8NCg==" });
    await clickVisible(page, "#codec-clear");
    await page.waitForFunction(() => document.querySelector("#tool-file-name").hidden &&
      !document.querySelector("#tool-input").hidden && document.querySelector("#tool-input").value === "" &&
      document.querySelector("#codec-output").hidden &&
      document.querySelector("#codec-input-count").textContent ===
        BrowserToolboxI18n.message("toolCodecInputCount").replace("{count}", "0"));
    await clickVisible(page, "#tool-restore");
    await waitState({ mode: "dataUrl", name: "hello.txt", bytes: 7, card: true,
      outputSuffix: ",aGVsbG8NCg==" });
    await clickVisible(page, "#codec-file-source button");
    await setTextarea(page, "#tool-input", "text");
    await page.waitForFunction(() => document.querySelector("#tool-file-name").hidden &&
      document.querySelector("#codec-output").textContent === "data:text/plain;charset=utf-8;base64,dGV4dA==");
    await clickVisible(page, "#tool-restore");
    await waitState({ mode: "dataUrl", name: "hello.txt", bytes: 7, card: true,
      outputSuffix: ",aGVsbG8NCg==" });

    await upload(files.binary);
    await waitState({ mode: "dataUrl", name: "bytes.bin", bytes: 3, card: true, outputSuffix: ",AP9h" });
    for (const [mode, output] of [
      ["base64", "AP9h"],
      ["binary", "00000000 11111111 01100001"],
      ["octal", "000 377 141"],
      ["decimal", "0 255 97"],
      ["md5", "1687359964b1f18e7f019eee9d5f5465"],
    ]) {
      await select(mode);
      await waitState({ mode, name: "bytes.bin", bytes: 3, card: true, output });
    }
    await select("url");
    await waitState({ mode: "url", name: "bytes.bin", bytes: 3, card: true, note: "toolCodecUseText" });
    assert(await page.evaluate(() => document.querySelector("#codec-decode-output").hidden &&
      document.querySelector("#codec-decode-note").textContent === BrowserToolboxI18n.message("toolCodecUseText")),
    "二进制文件不能交给仅支持文本的转换方向。");
    await select("dataUrl");
    await waitState({ mode: "dataUrl", name: "bytes.bin", bytes: 3, card: true, outputSuffix: ",AP9h" });

    await upload(files.binaryText);
    await waitState({ mode: "dataUrl", name: "invalid-utf8.txt", bytes: 3, card: true,
      outputSuffix: ",Qf9C" });
    await select("base64");
    await waitState({ mode: "base64", name: "invalid-utf8.txt", bytes: 3, card: true, output: "Qf9C" });
    await select("url");
    await waitState({ mode: "url", name: "invalid-utf8.txt", bytes: 3, card: true, note: "toolCodecUseText" });
    await select("dataUrl");
    await upload(files.disguisedBinary);
    await waitState({ mode: "dataUrl", name: "looks-like-text.bin", bytes: 3, card: true,
      outputSuffix: ",QUJD" });
    await select("base64");
    await waitState({ mode: "base64", name: "looks-like-text.bin", bytes: 3, card: true, output: "QUJD" });
    await select("url");
    await waitState({ mode: "url", name: "looks-like-text.bin", bytes: 3, card: true, note: "toolCodecUseText" });

    await select("base64");
    await upload(files.normalText);
    await waitState({ mode: "base64", name: "normal-long.txt", bytes: normalText.length, card: false,
      text: normalText, output: btoa(normalText), truncated: false });
    assert(await page.evaluate((expected) => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("#codec-output"));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const complete = selection.toString() === expected;
      selection.removeAllRanges();
      return complete;
    }, btoa(normalText)), "普通文件的结果仍应支持手动选中全文。");
    await setTextarea(page, "#tool-input", normalText);
    await page.waitForFunction((text, encoded) => document.querySelector("#tool-file-name").hidden &&
      document.querySelector("#tool-input").value === text &&
      document.querySelector("#codec-output").textContent === encoded &&
      document.querySelector("#codec-output").dataset.previewTruncated === "false", {}, normalText, btoa(normalText));
    await clickVisible(page, "#tool-restore");
    await waitState({ mode: "base64", name: "normal-long.txt", bytes: normalText.length, card: false,
      text: normalText, output: btoa(normalText), truncated: false });

    await page.evaluate(() => {
      const input = document.querySelector("#tool-input");
      const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
      window.__codecLargestTextareaWrite = 0;
      Object.defineProperty(input, "value", {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(value) {
          window.__codecLargestTextareaWrite = Math.max(window.__codecLargestTextareaWrite, String(value).length);
          if (String(value).length <= 100000) descriptor.set.call(this, value);
        },
      });
      navigator.clipboard.writeText = async (value) => { window.__codecCopied = value; };
      const createObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => { window.__codecDownload = blob; return createObjectURL(blob); };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { if (!this.download) click.call(this); };
    });
    await upload(files.manyLines);
    await waitState({ mode: "base64", name: "million-lines.txt", bytes: manyLineBytes.length, card: true,
      text: "", outputPrefix: "DQoNCg0K", truncated: true,
      fullCharacters: Math.ceil(manyLineBytes.length / 3) * 4 });
    await clickVisible(page, "#codec-encode-copy");
    await page.waitForFunction(() => typeof window.__codecCopied === "string");
    assert(await page.evaluate((count) => window.__codecCopied === btoa("\r\n".repeat(count)), linePairs),
      "极高行数文件的复制结果必须包含完整原始字节。");
    await clickVisible(page, "#codec-encode-download");
    assert(await page.evaluate(async (count) => await window.__codecDownload.text() === btoa("\r\n".repeat(count)), linePairs),
      "极高行数文件的下载结果必须完整。");
    await select("url");
    await waitState({ mode: "url", name: "million-lines.txt", bytes: manyLineBytes.length, card: true,
      text: "", outputPrefix: "%0D%0A", truncated: true, fullCharacters: linePairs * 6 });
    await page.waitForFunction(() => document.querySelector("#codec-decode-output").dataset.previewTruncated === "true" &&
      document.querySelector("#codec-decode-output").textContent.endsWith("…") &&
      document.querySelector("#codec-decode-note").textContent.includes(BrowserToolboxI18n.message("tabFullTextPartial")) &&
      !document.querySelector("#codec-decode-copy").disabled);
    await page.evaluate(() => { window.__codecCopied = null; });
    await clickVisible(page, "#codec-decode-copy");
    await page.waitForFunction(() => typeof window.__codecCopied === "string");
    assert(await page.evaluate((count) => window.__codecCopied === "\r\n".repeat(count), linePairs),
      "极高行数文件的文本解码结果必须完整可复制。");
    await select("base64");
    await waitState({ mode: "base64", name: "million-lines.txt", bytes: manyLineBytes.length, card: true,
      text: "", outputPrefix: "DQoNCg0K", truncated: true });
    await clickVisible(page, "#codec-clear");
    await page.waitForFunction(() => document.querySelector("#tool-file-name").hidden &&
      document.querySelector("#codec-output").hidden);
    await clickVisible(page, "#tool-restore");
    await waitState({ mode: "base64", name: "million-lines.txt", bytes: manyLineBytes.length, card: true,
      text: "", outputPrefix: "DQoNCg0K", truncated: true });

    await upload(files.unicodeLines);
    await waitState({ mode: "base64", name: "unicode-lines.txt", bytes: 60000, card: true,
      text: "", outputPrefix: "4oCo", truncated: true, fullCharacters: 80000 });
    await page.evaluate(() => { window.__codecCopied = null; });
    await clickVisible(page, "#codec-encode-copy");
    await page.waitForFunction(() => typeof window.__codecCopied === "string");
    assert(await page.evaluate(() => window.__codecCopied === "4oCo".repeat(20000)),
      "Unicode 换行符的高行数文件也应保留完整转换结果。");

    await select("dataUrl");
    await upload(files.oversized);
    await waitState({ mode: "dataUrl", name: "oversized.bin", bytes: 5 * 1024 * 1024 + 1,
      card: true, note: "toolCodecInputTooLarge" });
    await select("base64");
    await waitState({ mode: "base64", name: "oversized.bin", bytes: 5 * 1024 * 1024 + 1,
      card: true, note: "toolCodecInputTooLarge" });
    await select("md5");
    await waitState({ mode: "md5", name: "oversized.bin", bytes: 5 * 1024 * 1024 + 1,
      card: true, note: "toolCodecInputTooLarge" });
    await select("dataUrl");
    await upload(files.oversizedText);
    await waitState({ mode: "dataUrl", name: "oversized.txt", bytes: oversizedText.length,
      card: true, text: "", note: "toolCodecInputTooLarge" });
    await select("base64");
    await waitState({ mode: "base64", name: "oversized.txt", bytes: oversizedText.length,
      card: true, text: "", note: "toolCodecInputTooLarge" });
    await page.waitForFunction(() => document.querySelector("#codec-decode-note").textContent ===
      BrowserToolboxI18n.message("toolCodecInputTooLarge"));
    assert(oversizedText.length / 2 < 5 * 1024 * 1024,
      "CRLF 规范化后虽小于上限，仍应按原文件字节数拒绝转换。");
    assert(await page.evaluate(() => window.__codecLargestTextareaWrite <= 100000),
      "极高行数及超限文件不能被写入文本框，包括隐藏状态。");
    await clickVisible(page, "#codec-clear");
    await clickVisible(page, "#tool-restore");
    await waitState({ mode: "dataUrl", name: "oversized.txt", bytes: oversizedText.length,
      card: true, text: "", note: "toolCodecInputTooLarge" });
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function testToolPages(browser, id) {
  const codec = await openTool(browser, id, "codec.transform");
  try {
    await codec.waitForSelector('[data-codec-type="base64"][aria-pressed="true"]', {
      visible: true,
    });
    assert(await codec.$("[data-codec-operation]") === null, "编码页应直接显示两个方向的结果。");
    assert(
      await codec.$eval("#tool-run", (button) => button.getClientRects().length === 0),
      "编码页应自动转换。",
    );
    await setTextarea(codec, "#tool-input", "hello");
    await codec.waitForFunction(() =>
      document.querySelector("#codec-output").textContent === "aGVsbG8="
    );
    assert(
      await codec.evaluate(() =>
        Boolean(document.querySelector("#codec-decode-note").textContent) &&
        document.querySelector("#codec-decode-download").disabled &&
        !document.querySelector("#codec-encode-download").disabled
      ),
      "解码格式错误应留在解码区，编码结果仍可下载。",
    );

    await setTextarea(codec, "#tool-input", "aGVsbG8=");
    await codec.waitForFunction(() =>
      document.querySelector("#codec-output").textContent === "YUdWc2JHOD0=" &&
      document.querySelector("#codec-decode-output").textContent === "hello"
    );
    await clickVisible(codec, '[data-codec-type="url"]');
    await codec.waitForFunction(() =>
      document.querySelector("#codec-output").textContent === "aGVsbG8%3D" &&
      document.querySelector("#codec-decode-output").textContent === "aGVsbG8="
    );

    await clickVisible(codec, '[data-codec-type="md5"]');
    await setTextarea(codec, "#tool-input", "abc");
    await codec.waitForFunction(() =>
      document.querySelector("#codec-output").textContent === "900150983cd24fb0d6963f7d28e17f72"
    );
    assert(
      await codec.$eval("#codec-decode-copy", (button) => button.disabled),
      "MD5 摘要没有解码结果。",
    );

    await clickVisible(codec, '[data-codec-type="dataUrl"]');
    await setTextarea(codec, "#tool-input", "data:application/octet-stream;base64,AP9h");
    await codec.waitForFunction(() =>
      document.querySelector("#codec-decode-output").textContent === "00 ff 61"
    );
    assert(
      await codec.evaluate(() =>
        document.querySelector("#codec-decode-copy").disabled &&
        !document.querySelector("#codec-decode-download").disabled &&
        !document.querySelector("#codec-encode-copy").disabled
      ),
      "Data URL 的二进制结果仅可下载，编码结果仍可复制。",
    );

    await clickVisible(codec, "#codec-clear");
    await codec.waitForFunction(() =>
      document.querySelector("#tool-input").value === "" &&
      document.querySelector("#codec-output").hidden &&
      document.querySelector("#codec-decode-output").hidden &&
      document.querySelector("#codec-encode-download").disabled &&
      document.querySelector("#codec-decode-download").disabled
    );
    await clickVisible(codec, "#tool-restore");
    await codec.waitForFunction(() =>
      document.querySelector("#tool-input").value.includes("Base64 · UTF-8") &&
      document.querySelector('[data-codec-type="base64"]').getAttribute("aria-pressed") ===
        "true" &&
      !document.querySelector("#codec-output").hidden
    );

    await uploadToolInput(codec, {
      fileSelector: "#tool-file", inputSelector: "#tool-input", suffix: ".txt", text: "A\r\nB",
    });
    await waitText(codec, "#codec-output", "QQ0KQg==");
    await clickVisible(codec, '[data-codec-type="md5"]');
    await waitText(codec, "#codec-output", "2f55aade65656fbcf1942ab77dce28c5");
    assert(/\b4\b/.test(await textIn(codec, "#codec-input-count")), "计数应保留原文件的 4 个字节。");
    await setTextarea(codec, "#tool-input", "A\nB");
    await waitText(codec, "#codec-output", "30d54f2ed256b13d538c943cd14d1d2d");
    await clickVisible(codec, "#tool-restore");
    await waitText(codec, "#codec-output", "2f55aade65656fbcf1942ab77dce28c5");
    await testCodecFileModeSwitches(codec);
  } finally {
    await codec.close();
  }

  const invalidToken = await openTool(browser, id, "json.format", "selection");
  try {
    await invalidToken.goto(
      `chrome-extension://${id}/pages/tools/index.html?tool=json.format&source=selection&inputToken=${"0".repeat(32)}`,
      { waitUntil: "load" },
    );
    await invalidToken.waitForSelector("#tool-status");
    await waitFor(() => invalidToken.$eval("#tool-status", (element) => /invalid|expired|无效|过期/i.test(element.textContent))
      .catch(() => false));
    assert(await invalidToken.$eval("#tool-input", (element) => element.value) === "", "无效令牌不得填充工具输入。 ");
  } finally {
    await invalidToken.close();
  }
}

async function testStartupDeduplication(browser, id, baseUrl) {
  const page = await newPage(browser);
  const targetUrl = `${baseUrl}/startup-dedup`;
  try {
    await page.goto(`chrome-extension://${id}/pages/mouse_options.html#general`);
    await page.waitForFunction(() => document.querySelector("main")?.dataset.settingsReady === "true", { polling: 50 });
    for (const candidate of await browser.pages()) {
      if (candidate !== page && candidate.url() === "about:blank") await candidate.close();
    }
    const configured = await page.evaluate(async (url) => {
      const read = await chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration", action: "read",
      });
      if (!read?.ok) return { phase: "read", result: read };
      const current = read.value.toolboxSource.value;
      const saved = await chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration", action: "commit",
        input: {
          baseline: { toolbox: current },
          toolbox: { ...current, browserStartup: { enabled: true, newTabEnabled: true, url } },
        },
      });
      return { phase: "commit", result: saved };
    }, targetUrl);
    assert(configured.result?.ok, `未能保存合成启动设置：${JSON.stringify(configured)}`);
    const tab = await page.evaluate(async () => {
      const window = await chrome.windows.getCurrent();
      return chrome.tabs.create({ windowId: window.id, active: false });
    });
    await page.waitForFunction(async (tabId, url) => {
      const current = await chrome.tabs.get(tabId).catch(() => null);
      return current?.url === url || current?.pendingUrl === url;
    }, { polling: 50 }, tab.id, targetUrl);
    const count = () => page.evaluate(async (url) =>
      (await chrome.tabs.query({})).filter((item) => item.url === url || item.pendingUrl === url).length,
    targetUrl);
    const before = await count();
    const target = await browser.waitForTarget((item) =>
      item.type() === "service_worker" && item.url() === `chrome-extension://${id}/background_scripts/main.js`
    );
    const worker = await target.worker();
    // 在同一后台中删除键位缓存，恢复不应依赖再次开页或重启后台。
    const keys = [
      "normalModeKeyStateMapping", "commandToOptionsToKeys", "mapKeyRegistry",
      "passNextKeyKeys", "useVimLikeEscape",
    ];
    const initial = await worker.evaluate((keys) => chrome.storage.session.get(keys), keys);
    assert(initial.normalModeKeyStateMapping?.j?.command, "应已加载普通模式键位。");
    // 启动标记先丢失，再删除键位并拒绝一次写入。恢复出的键位不能代替启动确认。
    await worker.evaluate(async (keys, initial) => {
      const storage = chrome.storage.session;
      const marker = BrowserToolboxBrowserStartup.SESSION_SETTLED_KEY;
      const original = storage.set;
      let writes = 0;
      storage.set = function (items, ...args) {
        if (items.normalModeKeyStateMapping && ++writes === 1) {
          return Promise.reject(new Error("模拟一次键位写入失败"));
        }
        return original.call(this, items, ...args);
      };
      try {
        await storage.remove(marker);
        await storage.remove(keys);
        for (let i = 0; i < 100; i++) {
          const current = await storage.get([marker, ...keys]);
          if (current[marker] === false && writes === 2 &&
            keys.every((key) => JSON.stringify(current[key]) === JSON.stringify(initial[key]))) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error("分批删除缓存后应保留启动保护并重试恢复键位。");
      } finally {
        storage.set = original;
      }
    }, keys, initial);
    for (const removed of [keys.slice(0, 1), keys]) {
      await worker.evaluate((removed) => chrome.storage.session.remove(removed), removed);
      await waitFor(() => worker.evaluate(async (keys, initial) => {
        const current = await chrome.storage.session.get(keys);
        return keys.every((key) => current[key] !== undefined &&
          JSON.stringify(current[key]) === JSON.stringify(initial[key]));
      }, keys, initial));
    }
    // 调用真实后台导航器和标签 API；临时扩展加载不等同于真实浏览器重启事件。
    const result = await worker.evaluate(async () =>
      browserToolboxStartupNavigator.openConfiguredPage(browserToolboxSettingsRepository.getSettings())
    );
    const after = await count();
    assert(before === 1 && after === 1 && result.mode === "reused-tab", `两个开关不应重复打开目标页：${JSON.stringify({ before, after, result })}`);

    const disabled = await page.evaluate(async (url) => {
      const read = await chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration", action: "read",
      });
      const current = read.value.toolboxSource.value;
      return chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration", action: "commit",
        input: {
          baseline: { toolbox: current },
          toolbox: { ...current, browserStartup: { enabled: false, newTabEnabled: false, url } },
        },
      });
    }, targetUrl);
    assert(disabled?.ok, "未能关闭合成设置以隔离后续场景。");
    const existing = await worker.evaluate(async ({ home, external }) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (!browserToolboxSettingsRepository.getSettings().browserStartup.newTabEnabled) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (browserToolboxSettingsRepository.getSettings().browserStartup.newTabEnabled) {
        throw new Error("后台设置未同步");
      }
      const window = await chrome.windows.create({ type: "normal", focused: true, url: external });
      try {
        const getNativeTab = async (tabId) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const tab = await chrome.tabs.get(tabId);
            if (BrowserToolboxBrowserStartup.isNewTabTab(tab)) return tab;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          throw new Error("原生新标签网址未就绪");
        };
        const created = await chrome.tabs.create({ windowId: window.id, url: "chrome://newtab/", active: false });
        const native = await getNativeTab(created.id);
        const navigator = new BrowserToolboxBrowserStartup.BrowserStartupNavigator({
          windowsApi: {
            getAll: async () => [{ id: window.id, type: "normal", focused: true, incognito: false }],
            create: (properties) => chrome.windows.create(properties),
          },
        });
        const settings = { browserStartup: { enabled: true, newTabEnabled: true, url: home } };
        navigator.beginStartup();
        const pending = navigator.redirectNewTab(native, settings);
        const startup = await navigator.openConfiguredPage(settings);
        const during = await pending;
        const tabs = await chrome.tabs.query({ windowId: window.id });
        const laterCreated = await chrome.tabs.create({ windowId: window.id, url: "chrome://newtab/", active: false });
        const later = await getNativeTab(laterCreated.id);
        const subsequent = await navigator.redirectNewTab(later, settings);
        return { startup, during, subsequent, tabs: tabs.map(({ url, pendingUrl }) => ({ url, pendingUrl })) };
      } finally {
        await chrome.windows.remove(window.id);
      }
    }, { home: targetUrl, external: `${baseUrl}/startup-existing` });
    assert(existing.startup.reason === "existing-page" && existing.during.reason === "startup-existing-page" &&
      existing.subsequent.redirected && existing.tabs.some((item) =>
        item.url === `${baseUrl}/startup-existing` || item.pendingUrl === `${baseUrl}/startup-existing`) &&
      !existing.tabs.some((item) => item.url === targetUrl || item.pendingUrl === targetUrl),
    `外部链接优先或后续新标签跳转异常：${JSON.stringify(existing)}`);
  } finally {
    await page.close();
  }
}

async function testDocumentThemes(browser, json, id) {
  const settings = await newPage(browser);
  const checks = [
    ["bg", "body", "backgroundColor"],
    ["surface", ".browser-toolbox-document-toolbar", "backgroundColor"],
    ["surface-card", ".browser-toolbox-document-output", "backgroundColor"],
    ["text", ".browser-toolbox-document-output", "color"],
    ["accent", ".browser-toolbox-json-toggle", "color"],
    ["success", ".browser-toolbox-document-status", "color"],
    ["code-key", ".browser-toolbox-token-key", "color"],
    ["code-string", ".browser-toolbox-token-string", "color"],
    ["warning-text", ".browser-toolbox-token-number", "color"],
    ["code-literal", ".browser-toolbox-token-keyword", "color"],
  ];
  try {
    await settings.bringToFront();
    await settings.goto(`chrome-extension://${id}/pages/mouse_options.html#general`);
    await settings.waitForSelector('[data-settings-ready="true"]');
    const themes = await settings.$eval("#general-theme", (select) => [
      ...Array.from(select.options, (option) => option.value).filter((value) => value !== select.value),
      select.value,
    ]);
    // 使用已打开的同一个 JSON 标签页，最后恢复独立 profile 的初始主题及浅色外观。
    for (const theme of themes) {
      await settings.select("#general-theme", theme);
      await settings.click("#save-settings");
      await settings.waitForFunction(() =>
        document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved")
      );
      await json.waitForFunction((value) => document.documentElement.dataset.btTheme === value,
        { polling: 50, timeout: 10000 }, theme);
      for (const scheme of ["dark", "light"]) {
        const media = [{ name: "prefers-color-scheme", value: scheme }];
        await Promise.all([settings.emulateMediaFeatures(media), json.emulateMediaFeatures(media)]);
        // 从设置页独立读取同一组语义色，然后对比文档中真正绘制出来的各元素。
        const expected = await settings.evaluate((checks, theme, scheme) => {
          const tokens = getComputedStyle(document.documentElement);
          if (tokens.getPropertyValue("--bt-accent").trim() !== BrowserToolboxTheme.getPalette(theme, scheme === "dark").accent) {
            throw new Error(`设置页没有显示 ${theme}/${scheme} 的强调色`);
          }
          const sample = document.createElement("span");
          document.body.append(sample);
          try {
            return checks.map(([role]) => {
              if (!tokens.getPropertyValue(`--bt-${role}`).trim()) return null;
              sample.style.color = `var(--bt-${role})`;
              return getComputedStyle(sample).color;
            });
          } finally {
            sample.remove();
          }
        }, checks, theme, scheme);
        const actual = await json.evaluate((checks) => checks.map(([, selector, property]) =>
          getComputedStyle(document.querySelector(selector))[property]
        ), checks);
        checks.forEach(([role], index) => assert(actual[index] === expected[index],
          `${theme}/${scheme} 的 ${role} 应为 ${expected[index]}，实际为 ${actual[index]}`));
      }
    }
  } finally {
    await settings.close();
  }
  assert(await json.$eval(".browser-toolbox-token-key", (key) => getComputedStyle(key).fontWeight === "700"),
    "JSON 键名应与工具工作台一样加粗。");
  assert(await json.$$eval(".browser-toolbox-token-number", (numbers) =>
    numbers.some((number) => number.textContent === "-1.5e+4")), "带符号和指数的数值应整体着色。");
}

export async function testDocumentFormatter(browser, baseUrl) {
  const id = await extensionId(browser);
  const json = await newPage(browser);
  try {
    await json.bringToFront();
    await json.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    await json.goto(`${baseUrl}/json`, { waitUntil: "load" });
    await json.waitForSelector(".browser-toolbox-document-toolbar", { timeout: 10000 });
    await json.bringToFront();
    assert(await json.$eval(".browser-toolbox-json-toggle", (element) => Boolean(element)), "JSON 应出现节点折叠控件。 ");
    assert(await json.$eval("body", (body) => !body.querySelector("img")), "JSON 文本不得被解释为 HTML。 ");
    assert(await json.$eval(".browser-toolbox-document-output", (element) => element.textContent.includes("<img")), "JSON 输出应以文本节点显示源码。 ");
    assert(await json.$('.browser-toolbox-document-toolbar [data-document-action="repair-mojibake"]'), "JSON 应有专属修复工具栏。 ");
    assert(await json.$eval(".browser-toolbox-document-brand", (element) => /JSON/.test(element.textContent)), "JSON 工具栏应显示格式品牌。 ");
    await testDocumentThemes(browser, json, id);
    await json.bringToFront();
    const documentToolbar = await json.evaluate(() => {
      const toolbar = document.querySelector(".browser-toolbox-document-toolbar");
      const actions = document.querySelector(".browser-toolbox-document-actions");
      return {
        wrap: getComputedStyle(toolbar).flexWrap,
        actionWrap: getComputedStyle(actions).flexWrap,
        actionDisplay: getComputedStyle(actions).display,
      };
    });
    assert(documentToolbar.wrap === "nowrap" && documentToolbar.actionWrap === "nowrap" && documentToolbar.actionDisplay === "flex", "自动美化桌面工具栏应保持严格单行。 ");
    await json.setViewport({ width: 390, height: 820, deviceScaleFactor: 1 });
    const narrowDocumentToolbar = await json.evaluate(() => {
      const toolbar = document.querySelector(".browser-toolbox-document-toolbar");
      const brand = document.querySelector(".browser-toolbox-document-brand-group");
      const actions = document.querySelector(".browser-toolbox-document-actions");
      const brandBox = brand.getBoundingClientRect();
      const actionsBox = actions.getBoundingClientRect();
      return {
        display: getComputedStyle(toolbar).display,
        wrap: getComputedStyle(toolbar).flexWrap,
        brandCenter: brandBox.top + brandBox.height / 2,
        actionsCenter: actionsBox.top + actionsBox.height / 2,
        overflowX: getComputedStyle(toolbar).overflowX,
        scrollWidth: toolbar.scrollWidth,
        clientWidth: toolbar.clientWidth,
        pageWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
      };
    });
    assert(
      narrowDocumentToolbar.display === "flex" && narrowDocumentToolbar.wrap === "nowrap" &&
        Math.abs(narrowDocumentToolbar.brandCenter - narrowDocumentToolbar.actionsCenter) <= 1 &&
        ["auto", "scroll"].includes(narrowDocumentToolbar.overflowX) &&
        narrowDocumentToolbar.scrollWidth > narrowDocumentToolbar.clientWidth &&
        narrowDocumentToolbar.pageWidth <= narrowDocumentToolbar.viewportWidth,
      `自动美化窄屏工具栏应保持单行、独立横滚且整页不横向溢出：${JSON.stringify(narrowDocumentToolbar)}`,
    );
    // 逐个滚入视口并进行真实命中检查，避免仅凭 overflow 样式误判控件可用。
    const narrowControls = await json.$$(".browser-toolbox-document-actions button, .browser-toolbox-document-actions select");
    assert(narrowControls.length > 0, "自动美化工具栏应有可操作控件。 ");
    for (const control of narrowControls) {
      const reachable = await control.evaluate((element) => {
        // 明确将控件滚到横向容器中间，避免只滚到边缘时被亚像素裁掉。
        element.scrollIntoView({ block: "nearest", inline: "center" });
        const rect = element.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(centerX, centerY);
        return {
          label: element.getAttribute("aria-label") || element.textContent,
          visible: rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth,
          horizontalBounds: [rect.left, rect.right],
          hit: hit === element || element.contains(hit),
          pageWidth: document.documentElement.scrollWidth,
          viewportWidth: document.documentElement.clientWidth,
        };
      });
      assert(
        reachable.visible && reachable.hit && reachable.pageWidth <= reachable.viewportWidth,
        `窄屏横滚后每个工具栏控件都应可命中且不撑宽页面：${JSON.stringify(reachable)}`,
      );
    }
    await json.setViewport({ width: 1280, height: 820, deviceScaleFactor: 1 });
    // 内容脚本在隔离 world 中创建下载，使用浏览器事件和实际落盘内容验收。
    const downloadDir = await Deno.makeTempDir({ prefix: "browser-toolbox-document-download-" });
    const downloadClient = await browser.target().createCDPSession();
    let download;
    const completedDownloads = new Set();
    downloadClient.on("Browser.downloadWillBegin", (event) => { download = event; });
    downloadClient.on("Browser.downloadProgress", (event) => {
      if (event.state === "completed") completedDownloads.add(event.guid);
    });
    try {
      await downloadClient.send("Browser.setDownloadBehavior", {
        behavior: "allowAndName", downloadPath: downloadDir, eventsEnabled: true,
      });
      const downloadText = async (page = json, filename = /^browser-toolbox-\d+\.json$/) => {
        download = null;
        await clickDocumentButton(page, "download");
        await waitFor(() => download && completedDownloads.has(download.guid));
        assert(
          filename.test(download.suggestedFilename),
          `实际下载文件名不符：${download.suggestedFilename}`,
        );
        return Deno.readTextFile(`${downloadDir}/${download.guid}`);
      };
      const downloadedText = await downloadText();
      assert(downloadedText.includes("9007199254740993") && downloadedText.includes("<img"), "实际 JSON 下载应保留大整数和原始文本。 ");
      await json.select(".browser-toolbox-document-toolbar select", "tab");
      const tabIndented = await textIn(json, ".browser-toolbox-document-output");
      assert(tabIndented.includes('\n\t"z"'), "Tab 缩进应在 JSON 预览中使用制表符。");
      assert(await downloadText() === tabIndented, "Tab 缩进的下载内容应与展开的预览完全一致。");
      // 在扩展内容脚本的隔离环境中读取复制内容，不写入系统剪贴板。
      const worker = await (await browser.waitForTarget((target) =>
        target.type() === "service_worker" &&
        target.url() === `chrome-extension://${id}/background_scripts/main.js`
      )).worker();
      const clipboardProbe = (install) => worker.evaluate(async (url, install) => {
        const [tab] = await chrome.tabs.query({ url });
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [install],
          func: (install) => {
            if (install) navigator.clipboard.writeText = async (value) => {
              globalThis.browserToolboxTestClipboard = value;
            };
            return globalThis.browserToolboxTestClipboard ?? null;
          },
        });
        return result;
      }, json.url(), install);
      await clipboardProbe(true);
      await clickDocumentButton(json, "copy");
      assert(await clipboardProbe(false) === tabIndented, "Tab 缩进的复制文本应与展开的预览完全一致。");
      await clickDocumentButton(json, "toggle-original");
      const originalText = await textIn(json, ".browser-toolbox-document-output");
      assert(originalText.includes("9007199254740993") && originalText !== downloadedText,
        "查看原文应显示独立的原始文本。");
      assert(await downloadText() === originalText, "查看原文时实际下载应匹配原始文本。");
      await clickDocumentButton(json, "toggle-original");
      const js = await newPage(browser);
      try {
        await js.goto(baseUrl + "/price.js");
        await js.waitForSelector(".browser-toolbox-document-output");
        const downloaded = await downloadText(js, /^price\.js\.formatted\.txt$/);
        assert(downloaded === await textIn(js, ".browser-toolbox-document-output"), "JS 下载内容应与预览一致。");
        // 只加载本测试服务器提供的固定样例，验证下载后依旧能解析且返回相同的值。
        const module = await import("data:text/javascript," + encodeURIComponent(downloaded));
        assert(module.price() === undefined && module.total() === 42, "下载后的 JS 改变了语句边界。");
        await js.goto(baseUrl + "/label.js");
        await js.waitForSelector(".browser-toolbox-document-output");
        const label = await downloadText(js, /^label\.js\.formatted\.txt$/);
        assert(label === await textIn(js, ".browser-toolbox-document-output"), "跨行模板的下载应与预览一致。");
        const sample = await import("data:text/javascript," + encodeURIComponent(label));
        assert(sample.label() === "A  \nB", "下载后的模板字符串应保留换行前的两个空格。");
      } finally {
        await js.close();
      }
    } finally {
      await downloadClient.send("Browser.setDownloadBehavior", { behavior: "default" }).catch(() => {});
      await downloadClient.detach().catch(() => {});
      await Deno.remove(downloadDir, { recursive: true }).catch(() => {});
    }
    await focusTargetPage(browser, json);
    await json.screenshot({ path: "/tmp/browser-toolbox-document-json.png", fullPage: true });
    await clickDocumentButton(json, "restore-original");
    assert(await json.$(".browser-toolbox-document-toolbar") === null, "恢复原文应释放格式化视图。 ");
    assert(await json.$eval("body", (body) => !getComputedStyle(body).getPropertyValue("--bt-accent")),
      "恢复原文应同时移除格式化页面的主题。");
  } finally {
    await json.close();
  }

  for (const [path, label, expectedSource] of [
    ["xml", "XML"], ["css", "CSS"], ["javascript", "JavaScript"], ["java", "Java"],
    ["css-continued", "CSS", continuedCss], ["javascript-continued", "JavaScript", continuedJavaScript],
  ]) {
    const page = await newPage(browser);
    try {
      await page.bringToFront();
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
      await page.goto(`${baseUrl}/${path}`, { waitUntil: "load" });
      try {
        await page.waitForSelector(".browser-toolbox-document-toolbar", { timeout: 10000 });
      } catch (error) {
        const diagnostics = await page.evaluate(() => ({
          contentType: document.contentType,
          characterSet: document.characterSet,
          bodyText: document.body?.textContent?.slice(0, 160),
          scripts: [...document.scripts].map((script) => script.src).filter(Boolean).slice(-8),
          formatterLoaded: Boolean(globalThis.BrowserToolboxDocumentFormatters),
          settingsLoaded: Boolean(globalThis.BrowserToolboxSettingsRuntimeClientInstance),
        }));
        console.log(`文档格式化器诊断 ${path}: ${JSON.stringify(diagnostics)}`);
        throw error;
      }
      assert(await page.$eval(".browser-toolbox-document-status", (element, expected) => element.textContent.startsWith(expected), label), `${label} 应能被直接文档格式化器识别。 `);
      if (path === "xml") {
        const output = await page.$eval(".browser-toolbox-document-output", (element) => element.textContent);
        assert(output.includes("<root"), "XML 格式化输出应来自源码节点而不是查看器说明文字。 ");
        assert(!output.includes("This XML file does not appear"), "XML 输出不得混入浏览器查看器说明。 ");
        assert(output.includes('<space xml:space="preserve">   </space>'), "XML 应保留声明的三个空格。");
        assert(output.includes("<p>你好<b>世界</b>！</p>"), "XML 混合正文中不应插入缩进。");
        assert(output.includes(xmlParagraph), "XML 应保留正文标签之间的两个换行和八个空格。");
      }
      if (path === "css") {
        const output = await textIn(page, ".browser-toolbox-document-output");
        assert(output.split("\n").length >= 4, "压缩 CSS 应自动解压为多行缩进格式。");
        assert(
          output.includes('background:url("data:image/svg+xml,<svg>{}</svg>")'),
          "压缩 CSS 自动解压后应保留 data URI 原文。",
        );
      }
      if (path === "javascript") {
        const output = await textIn(page, ".browser-toolbox-document-output");
        assert(output.split("\n").length >= 4, "压缩 JavaScript 应自动解压为多行缩进格式。");
        assert(
          output.includes("const re=/[{}]/g;") && output.includes("return `${re}`;"),
          "压缩 JavaScript 自动解压后应保留正则与模板字面量。",
        );
      }
      if (path === "java") {
        const output = await textIn(page, ".browser-toolbox-document-output");
        assert(output.split("\n").length >= 3, "压缩 Java 应自动解压为多行缩进格式。");
        assert(output.includes('String value="}";'), "压缩 Java 自动解压后应保留字符串原文。");
      }
      if (expectedSource) {
        assert(await textIn(page, ".browser-toolbox-document-output") === expectedSource,
          `${label} 跨行字符串的续行和空格应原样保留。`);
        assert(await page.$(".browser-toolbox-code-toggle") === null,
          `${label} 保守模式不应插入折叠按钮。`);
      } else {
        const beforeFold = await textIn(page, ".browser-toolbox-document-output");
        assert(await page.$(".browser-toolbox-code-toggle") !== null, `${label} 应显示代码块折叠控件。`);
        await page.click(".browser-toolbox-code-toggle");
        const afterSingleFold = await textIn(page, ".browser-toolbox-document-output");
        assert(
          afterSingleFold.includes("…") && afterSingleFold.length < beforeFold.length,
          `${label} 点击节点折叠按钮后应折叠内容。`,
        );
        await page.click(".browser-toolbox-code-toggle");
        assert(
          await textIn(page, ".browser-toolbox-document-output") === beforeFold,
          `${label} 再次点击折叠按钮应恢复展开。`,
        );
        await page.click('[data-document-action="collapse"]');
        assert(
          (await textIn(page, ".browser-toolbox-document-output")).includes("…"),
          `${label} 工具栏折叠按钮应折叠代码块。`,
        );
        // 测试折叠层级选择与页内搜索自动展开被折叠的匹配块。
        if (path === "javascript") {
          const searchInput = '[data-document-action="search-input"]';
          await page.$eval(searchInput, (input) => {
            input.value = "return";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await waitFor(async () => (await page.$$(".browser-toolbox-search-match")).length >= 1);
          assert(
            (await textIn(page, ".browser-toolbox-document-output")).includes("return `${re}`;"),
            "搜索折叠块内的关键词应自动展开对应代码块并高亮。",
          );
          assert(
            await page.$(".browser-toolbox-search-match-active") !== null,
            "搜索命中时应高亮当前活动匹配项。",
          );
          await page.$eval(searchInput, (input) => {
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await waitFor(async () => (await page.$$(".browser-toolbox-search-match")).length === 0);
          assert(
            (await textIn(page, ".browser-toolbox-document-output")).includes("…"),
            "清空搜索后应恢复原先的折叠状态。",
          );
        }
        await page.select('[data-document-action="collapse-depth"]', "");
        assert(
          await textIn(page, ".browser-toolbox-document-output") === beforeFold,
          `${label} 折叠层级选择“全部展开”应恢复完整展开。`,
        );
        await page.select('[data-document-action="collapse-depth"]', "1");
        assert(
          (await textIn(page, ".browser-toolbox-document-output")).includes("…"),
          `${label} 折叠层级选择第 1 层应折叠块。`,
        );
        await page.click('[data-document-action="expand"]');
        assert(
          await textIn(page, ".browser-toolbox-document-output") === beforeFold,
          `${label} 工具栏展开按钮应恢复完整展开。`,
        );
      }
      assert(await page.$(".browser-toolbox-json-toggle") === null, `${label} 不应显示 JSON 专属折叠树。 `);
      assert(await page.$('[aria-label="Sort JSON keys"]') === null, `${label} 不应显示 JSON 排序控件。 `);
      await focusTargetPage(browser, page);
      await page.screenshot({ path: `/tmp/browser-toolbox-document-${path}.png`, fullPage: true });
    } finally {
      await page.close();
    }
  }

  const largePage = await newPage(browser);
  try {
    await largePage.bringToFront();
    await largePage.goto(`${baseUrl}/large-js`, { waitUntil: "load" });
    await largePage.waitForSelector(".browser-toolbox-document-toolbar", { timeout: 10000 });
    const largeStatus = await textIn(largePage, ".browser-toolbox-document-status");
    assert(largeStatus.includes("JavaScript"), `大文件应正常识别为 JavaScript：${largeStatus}`);
    assert(
      await largePage.$$eval(".browser-toolbox-token-keyword", (items) => items.length) === 0,
      "超过轻量阈值的文档应跳过逐词法 span 着色以保障大文档渲染性能。",
    );
    await largePage.$eval('[data-document-action="search-input"]', (input) => {
      input.value = "payload_4499";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await waitFor(async () => (await largePage.$$(".browser-toolbox-search-match")).length === 1);
    assert(
      (await textIn(largePage, "[data-document-search-count]")) === "1/1",
      "大文档轻量渲染下页内搜索应精准定位匹配项。",
    );
  } finally {
    await largePage.close();
  }

  const ordinary = await newPage(browser);
  try {
    await ordinary.goto(`${baseUrl}/html`, { waitUntil: "load" });
    await sleep(800);
    assert(await ordinary.$(".browser-toolbox-document-toolbar") === null, "普通 HTML 页面不得被文档格式化器接管。 ");
    assert(await ordinary.$eval("body", (body) => !getComputedStyle(body).getPropertyValue("--bt-accent")),
      "普通网页不应收到扩展的主题样式。");
    await ordinary.goto(`${baseUrl}/invalid-json`, { waitUntil: "load" });
    const notice = ".browser-toolbox-document-notice";
    await ordinary.waitForSelector(notice);
    assert(await ordinary.$eval(notice, (element) => {
      const expected = document.createElement("span");
      expected.style.color = "var(--bt-warning-bg)";
      element.append(expected);
      const matches = getComputedStyle(element).backgroundColor === getComputedStyle(expected).color;
      expected.remove();
      return matches && !getComputedStyle(document.body).getPropertyValue("--bt-accent");
    }), "无效 JSON 的警告应使用主题警告色，原始文档保留自己的样式。");
    await ordinary.click(".browser-toolbox-document-notice-close");
    assert(await ordinary.$(notice) === null, "应能关闭无效 JSON 的警告。");
    for (const path of ["oversized-json", "oversized.json"]) {
      await ordinary.goto(`${baseUrl}/${path}`, { waitUntil: "load" });
      await ordinary.waitForSelector(notice);
      const warning = await textIn(ordinary, notice);
      assert(warning.includes("JSON") && warning.includes("2 MiB"), `超限提示应写明 JSON 的实际大小上限：${warning}`);
      assert(await ordinary.$(".browser-toolbox-document-toolbar") === null, "超限的 JSON 应保留原始页面。");
      assert(await ordinary.$eval("body > pre", (element) => element.textContent.length) === oversizedJson.length,
        "超限的 JSON 正文应保持完整。");
    }
  } finally {
    await ordinary.close();
  }
}

export async function testSettings(browser, id) {
  const page = await newPage(browser);
  try {
    await page.bringToFront();
    await page.setViewport({ width: 1180, height: 820, deviceScaleFactor: 1 });
    await page.goto(`chrome-extension://${id}/pages/mouse_options.html#toolsOverview`, { waitUntil: "load" });
    await page.waitForSelector('[data-settings-ready="true"]', { timeout: 10000 });
    await waitFor(() =>
      page.$$eval(
        ".browser-toolbox-nav-item:not([hidden])",
        (items) => items.length === 12,
      )
    );
    const counts = await page.evaluate(() => ({
      action: new Set([
        ...document.querySelectorAll('#popup-layout-builder [data-editor-row^="tool:"]'),
        ...document.querySelectorAll('#popup-layout-builder .bt-builder-lib-chip'),
      ].map((el) => el.dataset.editorRow || el.textContent.trim())).size,
      context: document.querySelectorAll("#context-menu-tool-list input").length,
      auto: document.querySelectorAll("#document-auto-json, #document-auto-xml, #document-auto-css, #document-auto-javascript, #document-auto-java").length,
      groups: document.querySelectorAll("[data-nav-group]").length,
      panels: document.querySelectorAll("[data-panel]").length,
      directory: document.querySelectorAll("#browser-tool-directory .browser-toolbox-tool-directory-item").length,
      openLinks: document.querySelectorAll("#browser-tool-directory a").length,
      expectedAction: BrowserToolboxToolRegistry.list({ source: "action", surface: "popup" }).length,
      expectedContext: BrowserToolboxToolRegistry.list({ source: "selection", surface: "contextMenu" }).length,
      expectedDirectory: BrowserToolboxToolRegistry.list({ surface: "catalog" }).length,
      pageActions: document.querySelectorAll("#browser-tool-directory [data-catalog-id^=\"page:\"]").length,
    }));
    console.log(`设置页工具数量：${JSON.stringify(counts)}`);
    const savedOrder = await page.evaluate(() => {
      const root = document.createElement("div");
      const list = document.createElement("div");
      list.id = "context-menu-tool-list";
      root.append(list);
      const settings = structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
      settings.tools.contextMenu.toolIds = ["codec.transform", "json.format"];
      BrowserToolboxToolSettings.render(settings, root);
      const choose = (id, checked) => {
        const input = list.querySelector(`input[data-tool-id="${id}"]`);
        input.checked = checked;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      };
      choose("page.markdown", true);
      choose("text.diff", true);
      choose("codec.transform", false);
      choose("codec.transform", true);
      BrowserToolboxToolSettings.readForm(settings, root);
      return settings.tools.contextMenu.toolIds;
    });
    assert(JSON.stringify(savedOrder) === JSON.stringify(["json.format", "page.markdown", "text.diff", "codec.transform"]),
      `右键工具应保留原顺序，并按勾选顺序追加：${JSON.stringify(savedOrder)}`);
    await focusTargetPage(browser, page);
    // V6: 在默认 layout 子页验证拼装台列出全部 31 个支持弹窗的工具（含抽屉与未装配库）。
    const builderToolCount = await page.evaluate(() => {
      const state = BrowserToolboxPopupBlocks.resolvePopupLayout(
        BrowserToolboxSettingsRepositoryInstance.getSettings().tools || {},
      );
      const allIds = [
        ...state.main.map((x) => x.id),
        ...state.drawer.map((x) => x.id),
        ...state.libraryIds,
      ];
      return allIds.filter((id) => id.startsWith("tool:")).length;
    });
    assert(builderToolCount === counts.expectedAction, "动作弹窗拼装台应覆盖全部支持弹窗的工具。 ");
    assert(counts.context === counts.expectedContext, "右键菜单设置应列出全部支持右键菜单的工具。 ");
    // 切换至 tools 子页验证右键菜单工具全部可勾选、保存与刷新保留。
    await page.click('[data-tools-tab="tools"]');
    await page.waitForSelector('[data-tools-tabpanel="tools"]:not([hidden])', { visible: true });
    const contextInputs = await page.$$("#context-menu-tool-list input");
    assert(contextInputs.length >= 4, "右键菜单工具设置应有可测试的第四个选项。 ");
    const selectionWarning = await page.evaluate(() => BrowserToolboxI18n.message("catalogSelectionWarning"));
    const syncWarning = await page.evaluate(() => BrowserToolboxI18n.message("catalogSyncWarning"));
    const warnings = [];
    const confirmTool = async (dialog) => {
      warnings.push(dialog.message());
      if ([selectionWarning, syncWarning].includes(dialog.message())) await dialog.accept();
      else await dialog.dismiss();
    };
    page.on("dialog", confirmTool);
    for (const input of contextInputs) {
      if (!await input.evaluate((element) => element.checked)) await input.click();
    }
    assert(warnings.filter((text) => text === selectionWarning).length === 4, "敏感右键选项应逐项说明暂存风险");
    assert(
      await page.$$eval("#context-menu-tool-list input:checked", (inputs) => inputs.length) === counts.context,
      "右键菜单工具应能全部勾选，不受三个工具的限制。 ",
    );
    assert(await page.$eval("#context-menu-tool-list-status", (element) => element.textContent) === "", "全选后不应显示数量上限错误。 ");
    if (!await page.$eval("#save-settings", (element) => element.disabled)) {
      await page.click("#save-settings");
      await waitFor(() => page.evaluate(() =>
        document.querySelector("#save-settings").disabled &&
        document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved") &&
        document.querySelector("#dirty-status").textContent === ""
      ));
    }
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector('[data-settings-ready="true"]', { timeout: 10000 });
    await page.click('[data-tools-tab="tools"]');
    await page.waitForSelector('[data-tools-tabpanel="tools"]:not([hidden])', { visible: true });
    assert(
      await page.$$eval("#context-menu-tool-list input:checked", (inputs) => inputs.length) === counts.context,
      "保存并刷新后应保留全部右键菜单工具。 ",
    );
    page.off("dialog", confirmTool);
    assert(warnings.includes(syncWarning), "首次同步新右键入口必须提示旧端风险");
    assert(counts.auto === 5, "设置页应有五种自动格式化开关。 ");
    assert(counts.groups === 4 && counts.panels === 12, "设置页应收敛为四大分组和十二个功能分区。 ");
    assert(counts.expectedDirectory === 31 && counts.pageActions === 3 && counts.directory === counts.expectedDirectory && counts.openLinks === counts.expectedDirectory, "工具总览应由注册表生成完整工具目录。 ");
    assert(await page.evaluate(() =>
      document.querySelector('#context-menu-tool-list input[data-tool-id="qr.code"]')?.checked &&
      document.querySelector('#browser-tool-directory a[href$="?tool=qr.code&source=settings"]')?.target === "_blank"),
    "二维码应可加入右键菜单，并从工具总览独立打开。");
    const worker = await (await browser.waitForTarget((target) => target.type() === "service_worker" &&
      target.url() === `chrome-extension://${id}/background_scripts/main.js`)).worker();
    const menuReady = await worker.evaluate(async () => {
      // 只采集菜单构造参数，不替换浏览器当前安装的原生菜单。
      const items = [];
      const contextMenus = { create: (item) => items.push(item), removeAll: (done) => done() };
      const api = BrowserToolboxToolContextMenuManager;
      const manager = new api.ToolContextMenuManager({ contextMenus });
      await manager.reconcile(await BrowserToolboxSettingsRepositoryInstance.ensureLoaded(BrowserToolboxCommandRegistry));
      return [[api.ROOT_ID, api.configuredToolIdForMenu("qr.code")], [api.ALL_TOOLS_ID, api.toolIdForMenu("qr.code")]]
        .every(([parent, id]) => items.some((item) => item.id === id && item.parentId === parent &&
          item.contexts.includes("all") && item.title === BrowserToolboxI18n.message("toolQrCode")));
    });
    assert(menuReady, "已配置的二维码应同时出现在右键快捷入口和全部工具子菜单。");
    await focusTargetPage(browser, page);
    await page.screenshot({ path: "/tmp/browser-toolbox-settings-tools-overview.png", fullPage: true });
    const center = await newPage(browser);
    try {
      for (const enabled of [false, true]) {
        await page.bringToFront();
        await page.click("#tools-enabled");
        await page.click("#save-settings");
        await page.waitForFunction((enabled) => document.querySelector("#save-settings").disabled &&
          document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved") &&
          BrowserToolboxSettingsRepositoryInstance.getSettings().tools.enabled === enabled, {}, enabled);
        if (!enabled) await center.goto(`chrome-extension://${id}/pages/command_center.html`);
        await center.bringToFront();
        await center.waitForSelector('[data-entry-id="setting:tools"]');
        await center.waitForFunction((enabled) =>
          Boolean(document.querySelector('[data-entry-id="tool:json.format"]')) === enabled, {}, enabled);
        assert(await center.evaluate((enabled) =>
          Boolean(document.querySelector('[data-entry-id="tool:qr.code"]')) === enabled, enabled),
        "二维码命令入口应与工具总开关同步。");
        if (!enabled) {
          const rejected = await center.evaluate(() => chrome.runtime.sendMessage({
            handler: "browserToolbox.invoke",
            invocation: BrowserToolboxCommandInvocation.createInvocation("BrowserToolbox.openTool",
              { toolId: "json.format", source: "command" }, { type: "ui" }, {}),
          }));
          assert(rejected?.code === "PERMISSION_DENIED", "已打开的旧入口也不能启动停用的工具。");
        }
      }
    } finally {
      await center.close();
      await page.bringToFront();
    }
    await page.click("button[data-section='general']");
    await waitFor(() => page.$eval("#language", (element) => !element.closest("[hidden]")));
    assert(await page.$eval("#language", (element) => element.options.length === 6), "统一语言设置应提供五种语言和跟随浏览器。 ");
    await page.click("button[data-section='jsonFormatter']");
    await waitFor(() => page.$eval("[data-panel='jsonFormatter']", (element) => !element.hidden));
    const sizeLimits = "#document-size-limits";
    const defaultLimits = await textIn(page, sizeLimits);
    assert(["2 MiB", "5 MiB", "10 MiB"].every((limit) => defaultLimits.includes(limit)),
      "设置应展示 JSON 与其他格式的不同实际限制。");
    const defaultThreshold = await page.$eval("#document-max-auto-bytes", (input) => input.value);
    await page.$eval("#document-max-auto-bytes", (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, "1048576");
    assert((await textIn(page, sizeLimits)).split("1 MiB").length === 3,
      "降低自动阈值应立即更新两个格式组的上限提示。");
    await page.$eval("#document-max-auto-bytes", (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, defaultThreshold);
    await focusTargetPage(browser, page);
    await page.screenshot({ path: "/tmp/browser-toolbox-settings-json.png", fullPage: true });
  } finally {
    await page.close();
  }
}

async function main() {
  const { server, baseUrl } = await startFixtureServer();
  let browser;
  let chromeProcess;
  let userDataDir;
  let cleanupPromise, starting;
  const startup = new AbortController();
  let completedId;
  let failed = false;
  const cleanup = () => cleanupPromise ||= (async () => {
    // 启动器移交前仍拥有进程和目录，必须等它完成回收后才能退出。
    if (starting) await starting.catch(() => {});
    await withTimeout(Promise.resolve().then(() => browser?.disconnect()), 2000, "断开浏览器超时")
      .catch(() => {});
    const exited = !chromeProcess || await stopBrowserProcess(chromeProcess);
    let shutdown = true;
    try {
      await server.shutdown();
    } catch {
      shutdown = false;
      console.warn("快捷工具 E2E 未能确认本地服务关闭。");
    }
    const removed = !userDataDir || await removeBrowserProfile(userDataDir);
    return exited && shutdown && removed;
  })();
  const interrupt = (code) => {
    if (startup.signal.aborted) return;
    startup.abort();
    cleanup().finally(() => Deno.exit(code));
  };
  const onTerminate = () => interrupt(143);
  const onInterrupt = () => interrupt(130);
  if (Deno.build.os !== "windows") {
    Deno.addSignalListener("SIGTERM", onTerminate);
    Deno.addSignalListener("SIGINT", onInterrupt);
  }
  const closeOnboarding = async (target) => {
    if (target.type() !== "page" || !target.url().includes("/pages/onboarding.html")) return;
    const onboardingPage = await target.page().catch(() => null);
    await onboardingPage?.close().catch(() => {});
  };
  try {
    starting = startBrowser(server.addr.port, [], puppeteer, startup.signal);
    ({ browser, process: chromeProcess, userDataDir } = await starting);
    starting = null;
    startup.signal.throwIfAborted();
    browser.on("targetcreated", closeOnboarding);
    browser.on("targetchanged", closeOnboarding);
    const id = await extensionId(browser);
    await runStage(browser, "工具栏原生弹窗", () => testNativeActionPopup(browser, id, baseUrl));
    if (Deno.env.get("BROWSER_TOOLBOX_E2E_NATIVE_POPUP_ONLY") === "true") return;
    await runStage(browser, "工具设置", () => testSettings(browser, id));
    await runStage(browser, "动作弹窗", () => testActionPopup(browser, id, baseUrl));
    await runStage(browser, "命令中心的标签目标", () => testCommandCenterTarget(browser, id, baseUrl));
    await runStage(browser, "标签列表搜索和刷新", () => testLiveTabList(browser, id, baseUrl));
    await runStage(browser, "七个 V3 工具工作台", () => testWorkbenchPages(browser, id));
    await runStage(browser, "编码转换与无效令牌", () => testToolPages(browser, id));
    await runStage(browser, "文档格式化器", () => testDocumentFormatter(browser, baseUrl));
    await runStage(browser, "启动页与新标签页去重", () => testStartupDeduplication(browser, id, baseUrl));
    completedId = id;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    let detached = true;
    try {
      browser?.off("targetcreated", closeOnboarding);
      browser?.off("targetchanged", closeOnboarding);
    } catch {
      detached = false;
      console.warn("快捷工具 E2E 未能确认监听器已移除。");
    }
    // 直到最后一个清理步骤结束都保留信号监听，重复中断共用同一次回收。
    let cleaned;
    try {
      cleaned = await cleanup();
    } finally {
      if (Deno.build.os !== "windows") {
        for (const [name, listener] of [["SIGINT", onInterrupt], ["SIGTERM", onTerminate]]) {
          try {
            Deno.removeSignalListener(name, listener);
          } catch {
            detached = false;
            console.warn("快捷工具 E2E 未能确认信号监听已移除。");
          }
        }
      }
    }
    // 仅弹窗模式提前返回也要核对回收结果，已有异常始终优先。
    if (!failed && (!cleaned || !detached)) throw new Error("快捷工具 E2E 资源回收未确认。");
  }
  console.log(`快捷工具 E2E 通过：扩展 ${completedId}，目录、工具页、令牌失败闭环、五种文档格式和无限工具选择。`);
}

if (import.meta.main) await main();
