#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 只使用临时无头浏览器、合成网页与本机监听，绝不使用系统剪贴板或外网。
import * as path from "@std/path";
import { finishSelectionState, installSelectionState } from "../helpers/selection_state.js";
import { confirmSelectionViewport } from "../helpers/selection_viewport.js";
import { buildArtifacts } from "../../../scripts/release/release_artifacts.js";

if (
  Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
) {
  throw new Error("生命周期专项只允许独立无头浏览器，不能连接外部浏览器。");
}
const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../../..");
const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-smart-lifecycle-" });
const html =
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>划词生命周期合成页面</title>
<style>body{margin:50px;font:20px/1.6 sans-serif}p{margin:30px 0}</style></head><body>
<p id="timestamp">1767225600</p><p id="other">LIFECYCLE_NEW_SYNTHETIC</p>
<p id="json">{"marker":"LIFECYCLE_SYNTHETIC"}</p></body></html>`;
const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  () =>
    new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    }),
);
const origin = `http://127.0.0.1:${server.addr.port}`;
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitFor(predicate, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(60);
  }
  throw new Error(`${message}${last ? `：${last.message}` : ""}`);
}
async function stage(name, fn) {
  const started = performance.now();
  try {
    await fn();
    console.log(`通过 ${name}，耗时 ${Math.round(performance.now() - started)} 毫秒`);
  } catch (error) {
    console.error(`失败 ${name}`);
    throw error;
  }
}
let browser, process, profile, worker, extensionBase, extensionId, source, control, sourceTab;
const blocked = [];
const observedPages = new WeakMap();
const observedWorkers = new WeakSet();
const workerSessions = new Map();
async function observePage(page) {
  if (!page) return;
  if (observedPages.has(page)) return await observedPages.get(page);
  const ready = (async () => {
    page.on("request", (request) => {
      const url = request.url();
      if (
        url.startsWith(`${origin}/`) || url.startsWith(`${extensionBase}/`) ||
        url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank"
      ) {
        void request.continue().catch(() => {});
      } else {
        blocked.push("页面外部请求");
        void request.abort().catch(() => {});
      }
    });
    await page.setRequestInterception(true);
    await page.evaluateOnNewDocument(() => {
      try {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async () => {
              throw new Error("测试禁止系统剪贴板");
            },
            readText: async () => {
              throw new Error("测试禁止系统剪贴板");
            },
          },
        });
        document.execCommand = () => false;
      } catch (_) { /* 本项测试不会主动调用复制。 */ }
    });
  })();
  observedPages.set(page, ready);
  await ready;
}
async function observeWorker(target) {
  if (!target || observedWorkers.has(target)) return;
  observedWorkers.add(target);
  try {
    const session = await target.createCDPSession();
    workerSessions.set(target, session);
    await session.send("Network.enable");
    await session.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
    session.on("Network.requestWillBeSent", ({ request }) => {
      if (/^https?:/.test(request.url)) blocked.push("后台网络请求");
    });
  } catch (_) { /* 被终止的后台不再能发送请求。 */ }
}
async function currentWorker() {
  const target = await waitFor(
    () =>
      browser.targets().find((candidate) =>
        candidate.type() === "service_worker" &&
        candidate.url().endsWith("/background_scripts/main.js") &&
        new URL(candidate.url()).hostname === extensionId
      ),
    "后台未恢复",
    20000,
  );
  await observeWorker(target);
  return await target.worker();
}
async function stopWorker() {
  const marker = await worker.evaluate(() =>
    globalThis.__smartLifeStopMarker = crypto.randomUUID()
  );
  const cdp = await browser.target().createCDPSession();
  try {
    const targets = (await cdp.send("Target.getTargets")).targetInfos;
    const target = targets.find((item) =>
      item.type === "service_worker" &&
      item.url.startsWith(`${extensionBase}/`)
    );
    const watched = browser.targets().find((item) =>
      item.type() === "service_worker" &&
      item.url().startsWith(`${extensionBase}/`)
    );
    if (watched && workerSessions.has(watched)) {
      await workerSessions.get(watched).detach().catch(() => {});
      workerSessions.delete(watched);
      observedWorkers.delete(watched);
    }
    assert(
      target && (await cdp.send("Target.closeTarget", { targetId: target.targetId })).success,
      "未实际终止本次无头后台",
    );
    // Puppeteer 会给读取过的 Service Worker 额外保留调试会话；关闭目标后也必须分离该会话。
    await worker.client?.detach().catch(() => {});
    return marker;
  } finally {
    await cdp.detach();
  }
}
async function tabList() {
  return await worker.evaluate(() => chrome.tabs.query({}));
}
// executeScript 的 func 参数不能序列化函数，因此使用固定的注入函数与操作标识。
async function wire(operation) {
  return (await worker.evaluate(async ({ tabId, operation }) => {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      args: [operation],
      func: (operation) => {
        if (operation === "install") {
          if (globalThis.__smartLifeWire) return true;
          const state = globalThis.__smartLifeWire = { ports: [] };
          const nativeConnect = chrome.runtime.connect.bind(chrome.runtime);
          chrome.runtime.connect = (...args) => {
            const port = nativeConnect(...args);
            if (args[0]?.name !== "browser-toolbox.smart-selection.v1") return port;
            const entry = { port, sent: [], replies: [], listener: null, disconnected: false };
            state.ports.push(entry);
            const nativePost = port.postMessage.bind(port);
            port.postMessage = (message) => {
              entry.sent.push(structuredClone(message));
              return nativePost(message);
            };
            const nativeAdd = port.onMessage.addListener.bind(port.onMessage);
            port.onMessage.addListener = (listener) => {
              entry.listener = listener;
              nativeAdd((message) => {
                entry.replies.push(structuredClone(message));
                listener(message);
              });
            };
            port.onDisconnect.addListener(() => entry.disconnected = true);
            return port;
          };
          return true;
        }
        const state = globalThis.__smartLifeWire;
        if (operation === "state") {
          return state?.ports.map((item) => ({
            disconnected: item.disconnected,
            sent: item.sent.length,
            replies: item.replies.length,
          })) || [];
        }
        if (operation === "replay") {
          const old = state?.ports[0], current = state?.ports.at(-1);
          if (!old || !current || old === current) return { ready: false };
          let threw = false;
          try {
            old.port.postMessage(old.sent[0]);
          } catch (_) {
            threw = true;
          }
          if (current.listener && old.replies[0]) current.listener(structuredClone(old.replies[0]));
          return {
            ready: true,
            disconnected: old.disconnected,
            threw,
            oldId: old.sent[0]?.id,
            newId: current.sent[0]?.id,
          };
        }
        return null;
      },
    });
    return result[0]?.result;
  }, { tabId: sourceTab, operation }));
}
async function select(selector) {
  await source.bringToFront();
  await source.click(selector);
  await source.$eval(selector, (element) => {
    element.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.selectNodeContents(element);
    const selected = getSelection();
    selected.removeAllRanges();
    selected.addRange(range);
  });
}
const frameOf = (name) =>
  source.frames().find((frame) => frame.url() === `${extensionBase}/pages/${name}.html`);
async function visible(frame) {
  try {
    return Boolean(frame && await (await frame.frameElement()).isVisible());
  } catch (_) {
    return false;
  }
}
async function openSelection(selector = "#timestamp") {
  await select(selector);
  await source.keyboard.press(":");
  const panel = await source.waitForFrame(
    (frame) => frame.url() === `${extensionBase}/pages/command_panel_page.html`,
    { timeout: 15000 },
  );
  await panel.waitForSelector("#command-center-search", { visible: true, timeout: 15000 })
    .catch((error) => {
      throw new Error(`命令面板搜索框不可见：${error.message}`);
    });
  await source.keyboard.type("sel");
  await panel.waitForFunction(
    () =>
      document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
        "command:BrowserToolbox.openSmartSelection",
    { timeout: 15000 },
  );
  await source.keyboard.press("Enter");
  const frame = await waitFor(
    async () => {
      const candidate = frameOf("smart_selection_page");
      return await visible(candidate) && await candidate.$('[data-action="copyOriginal"]')
        ? candidate
        : null;
    },
    "划词浮窗未打开",
    15000,
  );
  await frame.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("测试禁止系统剪贴板");
        },
        readText: async () => {
          throw new Error("测试禁止系统剪贴板");
        },
      },
    });
    document.execCommand = () => false;
  });
  return frame;
}
async function clickStable(frame, selector) {
  const button = await frame.waitForSelector(selector, { visible: true, timeout: 15000 });
  await button.scrollIntoView();
  await frame.evaluate(() => {
    if (globalThis.__smartLifecyclePointerInstalled) return;
    globalThis.__smartLifecyclePointerInstalled = true;
    document.addEventListener("pointermove", (event) => {
      if (event.isTrusted) globalThis.__smartLifecyclePointerTarget = event.target;
    }, true);
  });
  await waitFor(
    async () => {
      const before = await button.boundingBox();
      if (!before || before.width <= 0 || before.height <= 0) return false;
      await source.mouse.move(Math.max(0, before.x - 2), Math.max(0, before.y - 2));
      await frame.evaluate(() => globalThis.__smartLifecyclePointerTarget = null);
      await button.hover();
      await frame.waitForFunction(
        (query) => {
          const target = document.querySelector(query);
          const received = globalThis.__smartLifecyclePointerTarget;
          return Boolean(target && received && (target === received || target.contains(received)));
        },
        { timeout: 400, polling: "raf" },
        selector,
      );
      const first = await button.boundingBox();
      await frame.evaluate(() =>
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
      const after = await button.boundingBox();
      if (
        !first || !after || Math.abs(first.x - after.x) > 0.5 ||
        Math.abs(first.y - after.y) > 0.5 ||
        Math.abs(first.width - after.width) > 0.5 || Math.abs(first.height - after.height) > 0.5
      ) return false;
      return true;
    },
    "浮窗按钮尚未稳定或鼠标无法命中",
    5000,
  );
  await source.mouse.down();
  await source.mouse.up();
}
async function closeSelection(requireRevocation = false) {
  const frame = frameOf("smart_selection_page");
  const open = await visible(frame);
  if (requireRevocation) assert(open, "交接中的关闭按钮已消失");
  if (open) await clickStable(frame, '[data-action="close"]');
  await waitFor(async () => {
    if (await visible(frameOf("smart_selection_page"))) return false;
    if (!requireRevocation) return true;
    // 浮窗销毁和后台收到断连是两个事件。沿用原关闭时限，只等撤销，绝不等空白页加载。
    return frame.detached && await worker.evaluate(async () => {
      const hook = globalThis.__smartLifeHook;
      if (!hook?.waiting || hook.released || !hook.token) return false;
      const key = BrowserToolboxToolInputTokenStore.TOKEN_PREFIX + hook.token;
      hook.revoked = await chrome.storage.session.getBytesInUse(key) === 0;
      return hook.revoked;
    });
  }, requireRevocation ? "划词浮窗未关闭或后台未撤销令牌" : "划词浮窗未关闭");
}
async function openTool(frame) {
  await clickStable(frame, '[data-action="more"]');
  await clickStable(frame, '[data-action="openTool"][data-variant="time.convert"]');
}
async function installGate(holdConsume = false) {
  await worker.evaluate((holdConsume) => {
    if (globalThis.__smartLifeHook) throw new Error("已有测试钩子");
    const launcher = BrowserToolboxToolLauncherInstance;
    const store = BrowserToolboxToolInputTokenStoreInstance;
    const originalOpen = launcher.open, originalConsume = store.consume;
    const state = globalThis.__smartLifeHook = {
      originalOpen,
      originalConsume,
      waiting: false,
      attempts: [],
      holdConsume,
    };
    store.consume = async function (...args) {
      const result = await originalConsume.apply(this, args);
      if (args[0] === state.token) {
        state.attempts.push({ accepted: Boolean(result) });
        if (result && state.holdConsume) {
          state.consumed = true;
          await new Promise((resolve) => state.releaseConsume = resolve);
        }
      }
      return result;
    };
    launcher.open = async function (toolId, options = {}) {
      if (!options.token) return await originalOpen.call(this, toolId, options);
      state.opens = (state.opens || 0) + 1;
      state.token = options.token;
      state.url = BrowserToolboxToolLauncher.createToolUrl(toolId, options);
      const bound = options.onBound;
      options.onBound = async (target) => {
        state.target = target;
        await bound?.(target);
        // 令牌绑定只发生一次。首次空白文档迟到时，后续的来源复核不能再次挂起。
        state.waiting = true;
        await new Promise((resolve) => state.release = resolve);
        state.released = true;
      };
      return await originalOpen.call(this, toolId, options);
    };
  }, holdConsume);
}
async function gateState() {
  return await worker.evaluate(() => {
    const hook = globalThis.__smartLifeHook;
    return hook
      ? {
        waiting: hook.waiting,
        target: hook.target,
        url: hook.url,
        attempts: hook.attempts,
        consumed: hook.consumed,
        opens: hook.opens,
      }
      : null;
  });
}
async function releaseGate() {
  await worker.evaluate(() => globalThis.__smartLifeHook?.release?.());
}
async function removeGate() {
  await worker.evaluate(() => {
    const hook = globalThis.__smartLifeHook;
    if (!hook) return;
    BrowserToolboxToolLauncherInstance.open = hook.originalOpen;
    BrowserToolboxToolInputTokenStoreInstance.consume = hook.originalConsume;
    delete globalThis.__smartLifeHook;
  });
}
async function waitGate() {
  return await waitFor(async () => {
    const state = await gateState();
    return state?.waiting && state.target && state;
  }, "目标工作台未到绑定后的等待点");
}
async function findNewBlank(previous) {
  const target = await waitFor(() =>
    browser.targets().find((item) =>
      item.type() === "page" &&
      !previous.has(item) && (!item.url() || item.url() === "about:blank")
    ), "未找到本次新建空白目标");
  const page = await target.page();
  await observePage(page);
  return page;
}
async function closeToolPages() {
  for (const page of await browser.pages()) {
    if (page.url().startsWith(`${extensionBase}/pages/tools/index.html`)) {
      await page.close().catch(() => {});
    }
  }
  await source.bringToFront();
}
try {
  if (!Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH")) {
    const output = path.join(temporary, "build");
    await buildArtifacts({ root, output });
    Deno.env.set("BROWSER_TOOLBOX_E2E_EXTENSION_PATH", path.join(output, "browser-toolbox"));
  }
  const { startBrowser } = await import("./e2e_quick_tools.js");
  ({ browser, process, userDataDir: profile } = await startBrowser(server.addr.port, [
    "--disable-background-networking",
    "--window-size=1440,1100",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ]));
  const service = await browser.waitForTarget((target) =>
    target.type() === "service_worker" &&
    target.url().endsWith("/background_scripts/main.js"), { timeout: 20000 });
  extensionId = new URL(service.url()).hostname;
  extensionBase = `chrome-extension://${extensionId}`;
  await observeWorker(service);
  worker = await service.worker();
  browser.on("targetcreated", (target) => {
    if (target.type() === "service_worker" && target.url().startsWith(`${extensionBase}/`)) {
      void observeWorker(target);
    }
    if (target.type() === "page") {
      target.page().then(async (page) => {
        await observePage(page);
        if (page?.url().includes("/pages/onboarding.html")) await page.close().catch(() => {});
      }).catch(() => {});
    }
  });
  for (const page of await browser.pages()) {
    if (page.url().includes("/pages/onboarding.html")) await page.close();
  }
  control = await browser.newPage();
  await observePage(control);
  await control.goto(`${extensionBase}/pages/action.html`);
  source = await browser.newPage();
  await observePage(source);
  await confirmSelectionViewport(source, "智能划词授权与生命周期", async (step) => {
    await step(
      "设置视口",
      () => source.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 }),
    );
    await step("激活来源页", () => source.bringToFront());
    await step("加载来源页", () => source.goto(`${origin}/source`));
  });
  await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
    timeout: 20000,
  });
  sourceTab = (await tabList()).find((item) => item.url === `${origin}/source`)?.id;
  assert(Number.isInteger(sourceTab), "找不到本次合成来源标签");
  await waitFor(
    async () =>
      await worker.evaluate(async (tabId) => {
        const values = await chrome.scripting.executeScript({
          target: { tabId },
          world: "ISOLATED",
          func: () =>
            globalThis.BrowserToolboxRuntimeHostInstance?.state === "active" &&
            Boolean(globalThis.BrowserToolboxSmartSelection),
        });
        return values[0]?.result === true;
      }, sourceTab),
    "来源内容脚本尚未完成初始化",
    20000,
  );
  await wire("install");

  await stage("S07 后台终止撤销旧浮窗、旧端口及迟到回包", async () => {
    const oldFrame = await openSelection();
    await waitFor(async () => (await wire("state"))[0]?.replies > 0, "没有捕获旧授权回包");
    const marker = await stopWorker();
    await waitFor(() => oldFrame.detached, "后台终止后旧浮窗资源未销毁", 10000);
    await control.evaluate(() =>
      Promise.race([
        chrome.runtime.sendMessage({ handler: "getBrowserInfo" }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("后台唤醒超时")), 8000)),
      ])
    );
    worker = await currentWorker();
    const after = await worker.evaluate(() => globalThis.__smartLifeStopMarker || null);
    assert(after !== marker, "关闭后仍是同一个后台实例");
    const before = await wire("state");
    assert(before[0]?.disconnected, "旧端口未断开");
    const fresh = await openSelection("#other");
    const snapshot = await fresh.evaluate(() => document.body.textContent);
    const replay = await wire("replay");
    assert(
      replay.ready && replay.disconnected && replay.threw && replay.oldId !== replay.newId,
      "旧端口仍可发送或新旧请求没有区分",
    );
    await sleep(300);
    assert(
      await visible(fresh) && await fresh.evaluate(() => document.body.textContent) === snapshot,
      "旧回包污染了新浮窗",
    );
    await closeSelection();
  });

  await stage("S07 伪造公开组件握手不能读取内容或发起动作", async () => {
    const fake = await browser.newPage();
    await observePage(fake);
    await fake.goto(`${origin}/forged`);
    const before = (await tabList()).length;
    await fake.evaluate((base) => {
      const iframe = document.createElement("iframe");
      iframe.id = "forged";
      iframe.src = `${base}/pages/smart_selection_page.html`;
      document.body.append(iframe);
    }, extensionBase);
    const iframe = await fake.waitForFrame((frame) =>
      frame.url() === `${extensionBase}/pages/smart_selection_page.html`
    );
    await fake.evaluate((base) => {
      const channel = new MessageChannel();
      globalThis.__forgedMessages = [];
      channel.port1.onmessage = (event) => globalThis.__forgedMessages.push(event.data);
      document.querySelector("#forged").contentWindow.postMessage(
        {
          grantId: crypto.randomUUID(),
          componentId: crypto.randomUUID(),
          secret: crypto.randomUUID(),
          ownerOrigin: location.origin,
        },
        base,
        [channel.port2],
      );
      channel.port1.postMessage({
        name: "activate",
        raw: "FORGED_SYNTHETIC",
        interactionId: crypto.randomUUID(),
      });
    }, extensionBase);
    await sleep(600);
    assert(
      !await iframe.evaluate(() =>
        document.body.textContent.includes("FORGED_SYNTHETIC") ||
        Boolean(document.querySelector('[data-action="openTool"]'))
      ),
      "伪造握手使组件处理内容",
    );
    const denied = await iframe.evaluate(() =>
      chrome.runtime.sendMessage({ handler: "getBrowserInfo" })
    );
    assert(denied?.ok === false && denied.code === "PERMISSION_DENIED", "组件获得了额外后台权限");
    assert((await tabList()).length === before, "伪造组件产生了新标签");
    await fake.close();
    await source.bringToFront();
  });

  await stage("S07 同 URL 冒领被拒，真实目标只领取一次", async () => {
    const frame = await openSelection();
    await installGate();
    await openTool(frame);
    const gate = await waitGate();
    // 消费或拒绝令牌后页面会立即调用 clearInputToken()，最终地址不再包含 inputToken。
    const clean = new URL(gate.url);
    assert(clean.searchParams.has("inputToken"), "交接地址缺少待剥离的 inputToken");
    clean.searchParams.delete("inputToken");
    const cleanUrl = clean.href;
    const impostorId = await worker.evaluate(
      async ({ url, windowId }) => (await chrome.tabs.create({ url, active: false, windowId })).id,
      { url: gate.url, windowId: gate.target.windowId },
    );
    await waitFor(
      async () => (await gateState())?.attempts.some((item) => !item.accepted),
      "冒领页面未尝试领取",
    );
    await releaseGate();
    await waitFor(
      async () => (await gateState())?.attempts.some((item) => item.accepted),
      "真实目标未领取",
    );
    await waitFor(
      async () => {
        const tabs = await tabList();
        return tabs.some((item) => item.id === gate.target.tabId && item.url === cleanUrl) &&
          tabs.some((item) => item.id === impostorId && item.url === cleanUrl);
      },
      "真实目标或冒领页面地址未剥离 inputToken",
    );
    const matching = (await tabList()).filter((item) => item.url === cleanUrl);
    assert(
      matching.some((item) => item.id === impostorId) &&
        matching.some((item) => item.id === gate.target.tabId) &&
        impostorId !== gate.target.tabId,
      "同 URL 双页面未建立",
    );
    const toolPages = (await browser.pages()).filter((page) =>
      page.url().startsWith(`${extensionBase}/pages/tools/index.html`)
    );
    const identified = await Promise.all(toolPages.map(async (page) => ({
      page,
      tabId: await page.evaluate(async () => (await chrome.tabs.getCurrent()).id),
    })));
    const pages = identified.filter((item) =>
      item.tabId === gate.target.tabId || item.tabId === impostorId
    );
    assert(pages.length === 2, "同 URL 双页面数量异常");
    const results = await Promise.all(pages.map(async ({ page, tabId }) => {
      await page.waitForSelector('body[data-tool-ready="true"]', { timeout: 15000 });
      await page.waitForFunction(
        (expected) => location.href === expected,
        { timeout: 15000 },
        cleanUrl,
      );
      return await page.evaluate((expectedTabId) => ({
        tabId: expectedTabId,
        href: location.href,
        input: document.querySelector("#time-input")?.value,
        invalid: document.querySelector("#tool-status")?.textContent ===
          BrowserToolboxI18n.message("toolTokenInvalid"),
      }), tabId);
    }));
    assert(
      results.every((item) =>
        item.href === cleanUrl && !new URL(item.href).searchParams.has("inputToken")
      ),
      "地址栏未剥离 inputToken",
    );
    assert(
      results.find((item) => item.tabId === gate.target.tabId)?.input === "1767225600",
      "真实目标未收到完整原文",
    );
    const impostor = results.find((item) => item.tabId === impostorId);
    assert(impostor?.input === "" && impostor.invalid, "同 URL 冒领页面收到了原文");
    const attempts = (await gateState()).attempts;
    assert(attempts.filter((item) => item.accepted).length === 1, "令牌被多次消费");
    await removeGate();
    await closeToolPages();
  });

  await stage("S07 工作台回执丢失不重复打开", async () => {
    const frame = await openSelection();
    await installGate(true);
    const previous = new Set(browser.targets());
    await openTool(frame);
    const gate = await waitGate();
    const targetPage = await findNewBlank(previous);
    await releaseGate();
    await waitFor(async () => (await gateState())?.consumed === true, "目标未读取令牌");
    // 目标在确认前一直留在后台，没有下一帧也要能观察导航和回执。只读取状态，不重发动作。
    await targetPage.waitForFunction(() => location.pathname === "/pages/tools/index.html", {
      timeout: 15000,
      polling: 50,
    });
    await targetPage.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      const token = new URLSearchParams(location.search).get("inputToken");
      chrome.runtime.sendMessage = (message, ...args) => {
        if (message?.handler === "browserToolbox.ackToolInput") {
          globalThis.__smartAckSuppressed = Boolean(token && message.token === token);
          globalThis.__smartAckCount = (globalThis.__smartAckCount ?? 0) + 1;
          return Promise.resolve(false);
        }
        return original(message, ...args);
      };
    });
    await worker.evaluate(() => globalThis.__smartLifeHook.releaseConsume());
    await targetPage.waitForFunction(() => globalThis.__smartAckSuppressed === true, {
      timeout: 15000,
      polling: 50,
    });
    await frame.waitForFunction(
      () =>
        document.body.textContent.includes(
          BrowserToolboxI18n.message("smartSelectionOutcomeUnknown"),
        ),
      { timeout: 18000 },
    );
    const toolIds = async () =>
      (await tabList())
        .filter((item) => item.url?.startsWith(`${extensionBase}/pages/tools/index.html`))
        .map((item) => item.id);
    const before = await toolIds();
    assert(before.length === 1 && before[0] === gate.target.tabId, "丢失回执时目标数不为一");
    const retry = await frame.$('[data-action="openTool"][data-variant="time.convert"]');
    if (retry) await clickStable(frame, '[data-action="openTool"][data-variant="time.convert"]');
    await sleep(900);
    assert(
      JSON.stringify(await toolIds()) === JSON.stringify(before) && (await gateState()).opens === 1,
      "丢失回执触发重复开页",
    );
    assert(
      (await gateState()).attempts.filter((item) => item.accepted).length === 1,
      "丢失回执触发重复领取",
    );
    assert(
      await targetPage.evaluate(() =>
        globalThis.__smartAckCount === 1 && document.hidden &&
        document.querySelector("#time-input")?.value === "1767225600"
      ),
      "未确认的工作台应在后台保留原文且只尝试一次回执",
    );
    await closeSelection();
    await removeGate();
    await closeToolPages();
  });

  await stage("S07 交接中途关闭后撤销令牌且不自动重送", async () => {
    const frame = await openSelection();
    await installGate();
    const beforeIds = new Set((await tabList()).map((item) => item.id));
    await worker.evaluate(installSelectionState);
    try {
      await openTool(frame);
      const gate = await waitGate();
      await closeSelection(true);
      await releaseGate();
      await waitFor(
        async () => !(await tabList()).some((item) => item.id === gate.target.tabId),
        "撤销后空白目标未回收",
      );
      await sleep(600);
      assert(!(await tabList()).some((item) => !beforeIds.has(item.id)), "撤销后出现新标签");
      assert(!(await gateState()).attempts.some((item) => item.accepted), "撤销后仍领取了原文");
      assert((await gateState()).opens === 1, "撤销后重复打开了工作台");
    } finally {
      const trace = await worker.evaluate(finishSelectionState).catch(() => null);
      console.log("划词撤销目标状态", JSON.stringify(trace));
    }
    await removeGate();
  });
  assert(blocked.length === 0, `检测到 ${blocked.length} 次非本机请求`);
  console.log(`智能划词生命周期专项通过：${await browser.version()}；未使用系统剪贴板。`);
} finally {
  await browser?.disconnect().catch(() => {});
  if (process) {
    try {
      process.kill("SIGTERM");
    } catch (_) { /* 浏览器可能已退出。 */ }
    await process.status.catch(() => {});
  }
  await server.shutdown();
  if (profile) await Deno.remove(profile, { recursive: true }).catch(() => {});
  await Deno.remove(temporary, { recursive: true }).catch(() => {});
}
