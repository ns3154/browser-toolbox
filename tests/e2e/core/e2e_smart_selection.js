#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 仅使用合成页面、独立无头配置和受控剪贴板替身；输出不包含选区内容。
import * as path from "@std/path";
import { finishSelectionState, installSelectionState } from "../helpers/selection_state.js";
import { confirmSelectionViewport } from "../helpers/selection_viewport.js";
import { startBrowser } from "./e2e_quick_tools.js";
import { auditNetworkLines } from "../../../scripts/release/audit_network_usage.js";

if (
  Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
) {
  throw new Error("智能划词专项只允许独立无头浏览器，不能连接外部浏览器。");
}
const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../../..");
const fixture = await Deno.readTextFile(
  path.join(root, "tests/fixtures/smart-selection/index.html"),
);
const evidenceValue = Deno.env.get("BROWSER_TOOLBOX_SMART_SELECTION_EVIDENCE_DIR");
const evidence = evidenceValue ? path.resolve(evidenceValue) : null;
const evidenceRoot = path.join(root, "local-development");
if (evidence && !evidence.startsWith(evidenceRoot + path.SEPARATOR)) {
  throw new Error("截图目录必须位于本机 local-development 中。");
}
if (evidence) await Deno.mkdir(evidence, { recursive: true });
const menuPattern = 'documentUrlPatterns: ["http://*/*", "https://*/*"],';
if (
  auditNetworkLines("background_scripts/browser_toolbox/tools/tool_context_menu_manager.js", menuPattern)
    .findings.length ||
  !auditNetworkLines("pages/smart_selection/smart_selection_page.js", menuPattern).findings.length ||
  !auditNetworkLines(
    "background_scripts/browser_toolbox/tools/tool_context_menu_manager.js",
    `${menuPattern} fetch(other);`,
  ).findings.length
) {
  throw new Error("网络审计的右键模式声明未保持逐文件逐语句限制。");
}
const embeddedTemplate =
  'const response = await fetch(chrome.runtime.getURL("pages/tools/index.html"), { signal: session.controller.signal });';
if (
  auditNetworkLines("pages/tools/index.js", embeddedTemplate).findings.length ||
  !auditNetworkLines("pages/smart_selection/smart_selection_page.js", embeddedTemplate).findings.length ||
  !auditNetworkLines(
    "pages/tools/index.js",
    embeddedTemplate.replace("pages/tools/index.html", "other.html"),
  ).findings.length ||
  !auditNetworkLines("pages/tools/index.js", `${embeddedTemplate} fetch(other);`).findings.length ||
  !auditNetworkLines("pages/tools/index.js", `${embeddedTemplate}\n${embeddedTemplate}`).findings
    .length
) throw new Error("本地工作台模板审计未保持单调用点和固定路径限制。");
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  const pathname = new URL(request.url).pathname;
  const content = pathname === "/frame"
    ? "<!doctype html><meta charset=utf-8><p id=child>合成子框架</p>"
    : fixture;
  return new Response(content, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
});
const origin = `http://127.0.0.1:${server.addr.port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function stage(name, callback) {
  const started = performance.now();
  try {
    await callback();
    console.log(`通过 ${name}，耗时 ${Math.round(performance.now() - started)} 毫秒`);
  } catch (error) {
    console.error(`失败 ${name}`);
    throw error;
  }
}
let browser, chromeProcess, userDataDir;
try {
  ({ browser, process: chromeProcess, userDataDir } = await startBrowser(server.addr.port, [
    "--disable-background-networking",
    "--window-size=1440,1100",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ]));
  const service = await browser.waitForTarget(
    (target) =>
      target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js"),
    { timeout: 15000 },
  );
  const worker = await service.worker();
  const serviceNetwork = await service.createCDPSession();
  await serviceNetwork.send("Network.enable");
  const extensionBase = `chrome-extension://${new URL(service.url()).hostname}`;
  for (const candidate of await browser.pages()) {
    if (candidate.url().includes("/pages/onboarding.html")) await candidate.close();
  }
  browser.on("targetcreated", async (target) => {
    if (target.type() === "page" && target.url().includes("/pages/onboarding.html")) {
      (await target.page())?.close().catch(() => {});
    }
  });
  const blocked = [];
  serviceNetwork.on("Network.requestWillBeSent", ({ request }) => {
    if (/^https?:/.test(request.url) && !request.url.startsWith(`${origin}/`)) blocked.push(true);
  });
  const copied = [];
  const openDurations = [];
  const { attachFirstLoadMonitor } = await import(
    "../helpers/smart_selection_first_load.js"
  );
  const { observe, waitForResource, checkErrors } = await attachFirstLoadMonitor(browser, {
    origin,
    extensionBase,
    blocked,
    serviceNetwork,
  });
  const source = await browser.newPage();
  const options = await browser.newPage();
  await observe(source.target());
  await observe(options.target());
  await source.exposeFunction(
    "__testObserveSmartClipboard",
    (matches) => copied.push(matches === true),
  );
  await confirmSelectionViewport(source, "智能划词", async (step) => {
    await step("首次激活", () => source.bringToFront());
    await step("加载来源页", () => source.goto(`${origin}/`, { waitUntil: "load" }));
    await step(
      "设置视口",
      () => source.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 }),
    );
    await step("激活来源页", () => source.bringToFront());
  });
  await source.evaluate(() => {
    document.querySelector("#long").textContent = `long-${"x".repeat(20000)}-long-end`;
    document.querySelector("#oversize").textContent = "x".repeat(66 * 1024);
  });
  await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
    timeout: 15000,
  });
  await options.bringToFront();
  await options.goto(`${extensionBase}/pages/mouse_options.html#superDrag`, { waitUntil: "load" });
  await options.waitForFunction(
    () => document.querySelector(".browser-toolbox-main")?.dataset.settingsReady === "true",
    { timeout: 20000 },
  );
  const openSection = async (name) => {
    await options.click(`button[data-section="${name}"]`);
    await options.waitForFunction(
      (value) => !document.querySelector(`[data-panel="${value}"]`)?.hidden,
      {},
      name,
    );
  };
  const save = async () => {
    await options.waitForFunction(() => !document.querySelector("#save-settings")?.disabled, {
      timeout: 10000,
    });
    await options.click("#save-settings");
    await options.waitForFunction(() =>
      document.querySelector("#save-settings")?.disabled &&
      document.querySelector("#save-status")?.textContent.trim() ===
        BrowserToolboxI18n.message("saved"), { timeout: 30000 });
    assert(
      await options.$eval("#settings-error", (element) => !element.textContent.trim()),
      "设置保存出错",
    );
  };
  const storedBindings = async () =>
    await worker.evaluate(async () => {
      const repository = globalThis.BrowserToolboxSettingsRepositoryInstance;
      await repository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
      return repository.getSettings().superDrag.bindings;
    });
  const waitBindings = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const bindings = await storedBindings();
      if (bindings.some((entry) => entry.commandName === "BrowserToolbox.smartSelectionFromDrag")) {
        return bindings;
      }
      await sleep(100);
    }
    throw new Error("上拖绑定未保存到运行配置");
  };
  await stage("S01 默认绑定及主动添加", async () => {
    await options.bringToFront();
    await openSection("superDrag");
    const before = await storedBindings();
    assert(
      !before.some((entry) => entry.commandName === "BrowserToolbox.smartSelectionFromDrag"),
      "新安装不应自动添加上拖",
    );
    await options.click("#smart-selection-bind-up");
    assert(
      !(await storedBindings()).some((entry) =>
        entry.commandName === "BrowserToolbox.smartSelectionFromDrag"
      ),
      "保存前不得写入绑定",
    );
    await save();
    const after = await waitBindings();
    assert(
      after.filter((entry) => entry.commandName === "BrowserToolbox.smartSelectionFromDrag")
        .length === 1,
      "上拖绑定数量错误",
    );
    assert(
      before.every((entry) =>
        after.some((candidate) => JSON.stringify(candidate) === JSON.stringify(entry))
      ),
      "已有绑定被改动",
    );
  });

  const select = async (selector) => {
    await source.bringToFront();
    await source.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
    const bounds = await source.$eval(selector, (element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    });
    await source.mouse.click(
      bounds.x + Math.min(25, bounds.width / 2),
      bounds.y + bounds.height / 2,
      { clickCount: 2 },
    );
    const state = await source.evaluate((name) => {
      const selected = getSelection();
      return selected.rangeCount === 1 && !selected.isCollapsed &&
        document.querySelector(name).contains(selected.anchorNode) &&
        document.querySelector(name).contains(selected.focusNode);
    }, selector);
    assert(state, "真实鼠标选区未建立");
  };
  const selectAll = async (selector) => {
    await source.bringToFront();
    // 新页面或组件关闭后先用可信点击恢复来源页焦点，再建立待验证的真实 DOM 范围。
    await source.mouse.click(1, 1);
    await source.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
    await source.$eval(selector, (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
  };
  const activeFrame = () =>
    source.frames().find((frame) =>
      frame.url() === `${extensionBase}/pages/smart_selection_page.html`
    );
  const frameVisible = async (frame) => {
    if (!frame) return false;
    try {
      const element = await frame.frameElement();
      return await element.isVisible() &&
        await element.evaluate((node) =>
          !node.classList.contains("browser-toolbox-smart-selection-loading") &&
          getComputedStyle(node).pointerEvents !== "none" && getComputedStyle(node).opacity !== "0"
        );
    } catch (_) {
      return false;
    }
  };
  const waitFrame = async () => {
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      const frame = activeFrame();
      if (
        await frameVisible(frame) && await frame.$('[data-action="copyOriginal"]').catch(() => null)
      ) {
        // 等待 iframe 完成布局和合成帧，确保真实鼠标按下时命中可见按钮。
        await frame.evaluate(() =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        );
        if (await frameVisible(frame)) return frame;
      }
      await sleep(50);
    }
    throw new Error("智能划词浮窗未打开");
  };
  const waitNormalMode = async (key, expected) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const ready = await worker.evaluate(async ({ url, key, expected }) => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!tab || tab.url !== url) return false;
        try {
          const result = await chrome.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [0] },
            world: "ISOLATED",
            args: [key, expected],
            func: (key, expected) => {
              const host = globalThis.BrowserToolboxRuntimeHostInstance;
              const mode = typeof normalMode === "undefined" ? null : normalMode;
              return document.hasFocus() && !document.hidden && host?.state === "active" &&
                mode?.modeIsActive === true && mode.keyMapping?.[key]?.command === expected;
            },
          });
          return result[0]?.result === true;
        } catch (_) {
          return false;
        }
      }, { url: source.url(), key, expected });
      if (ready) return;
      await sleep(50);
    }
    throw new Error(`来源页键盘运行时未就绪：${key}`);
  };
  const panelOpen = async () => {
    await waitNormalMode(":", "BrowserToolbox.openCommandCenter");
    const started = performance.now();
    await source.keyboard.press(":");
    const panel = await source.waitForFrame(
      (frame) => frame.url() === `${extensionBase}/pages/command_panel_page.html`,
      { timeout: 12000 },
    );
    await panel.waitForSelector("#command-center-search", { visible: true });
    await source.keyboard.type("sel");
    await panel.waitForFunction(
      () =>
        document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
          "command:BrowserToolbox.openSmartSelection",
      { timeout: 12000 },
    );
    await source.keyboard.press("Enter");
    const frame = await waitFrame();
    openDurations.push(performance.now() - started);
    return frame;
  };
  const keyStroke = async (key) => {
    let timer;
    try {
      const down = source.keyboard.down(key), up = source.keyboard.up(key);
      await Promise.race([
        Promise.all([down, up]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("真实按键回执超时")), 8000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const clickAction = async (frame, selector) => {
    const button = await frame.waitForSelector(selector, { visible: true, timeout: 10000 });
    await frame.evaluate(() => {
      if (globalThis.__smartTestPointerInstalled) return;
      globalThis.__smartTestPointerInstalled = true;
      document.addEventListener("pointermove", (event) => {
        if (event.isTrusted) globalThis.__smartTestPointerTarget = event.target;
      }, true);
    });
    const deadline = Date.now() + 5000;
    let hit = false;
    while (Date.now() < deadline && !hit) {
      const previous = await button.boundingBox();
      if (!previous) break;
      await source.mouse.move(Math.max(0, previous.x - 2), Math.max(0, previous.y - 2));
      await frame.evaluate(() => {
        globalThis.__smartTestPointerTarget = null;
      });
      await button.hover();
      try {
        await frame.waitForFunction(
          (target) => {
            const button = document.querySelector(target),
              received = globalThis.__smartTestPointerTarget;
            return Boolean(
              button && received && (button === received || button.contains(received)),
            );
          },
          { timeout: Math.min(400, Math.max(1, deadline - Date.now())), polling: "raf" },
          selector,
        );
        const first = await button.boundingBox();
        await frame.evaluate(() =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        );
        const second = await button.boundingBox();
        hit = Boolean(
          first && second &&
            ["x", "y", "width", "height"].every((key) => Math.abs(first[key] - second[key]) < 0.5),
        );
      } catch (_) { /* 只重试移入，不重试点击。 */ }
      if (!hit) await sleep(50);
    }
    if (!hit) {
      const inside = await frame.evaluate((target) => {
        const item = document.querySelector(target), rect = item?.getBoundingClientRect();
        const localHit = rect &&
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return {
          viewportWidth: innerWidth,
          viewportHeight: innerHeight,
          rect: rect && {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          },
          localHit: localHit?.closest("button")?.dataset.action || localHit?.tagName,
          scroll: document.querySelector("main")?.scrollTop,
        };
      }, selector);
      const outer = await (await frame.frameElement()).boundingBox();
      throw new Error(
        `浮窗按钮未被真实鼠标命中，已停止点击：${JSON.stringify({ selector, inside, outer })}`,
      );
    }
    // 仅在子文档收到目标上的可信指针移动且几何稳定后点击一次。
    await source.mouse.down();
    await source.mouse.up();
  };
  const close = async () => {
    const frame = activeFrame();
    if (frame) {
      const button = await frame.$('[data-action="close"]');
      if (button) await clickAction(frame, '[data-action="close"]');
    }
    for (let attempt = 0; attempt < 50 && await frameVisible(activeFrame()); attempt++) {
      await sleep(50);
    }
    assert(!await frameVisible(activeFrame()), "关闭后浮窗仍然可见");
  };
  const mockClipboard = async (frame, mode, expected = null) => {
    await frame.evaluate(({ mode, expected }) => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            if (mode === "reject") throw new DOMException("blocked", "NotAllowedError");
            await globalThis.__testObserveSmartClipboard(
              typeof text === "string" && text === expected,
            );
          },
        },
      });
      document.execCommand = () => false;
    }, { mode, expected });
  };
  await stage("S02 真实选区与页内命令", async () => {
    await select("#timestamp");
    const frame = await panelOpen();
    assert(await frame.$('[data-action="copyOriginal"]'), "浮窗缺少原文复制");
    assert(
      await frame.evaluate(() => document.body.textContent.includes("2026-01-01T00:00:00.000Z")),
      "时间戳 UTC 结果错误",
    );
    assert(
      await frame.evaluate(() =>
        document.querySelector("h1").textContent.includes(
          BrowserToolboxI18n.message("smartSelectionTimestampSeconds"),
        )
      ),
      "秒时间戳缺少单位",
    );
    await close();
  });
  await stage("S02 原生上拖", async () => {
    await select("#timestamp");
    const rect = await source.$eval("#timestamp", (element) => {
      const bounds = element.getBoundingClientRect();
      return { x: bounds.left + 30, y: bounds.top + bounds.height / 2 };
    });
    await source.mouse.move(rect.x, rect.y);
    await source.mouse.down();
    const dragState = await worker.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
      const execution = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "ISOLATED",
        func: () => {
          const controller = globalThis.BrowserToolboxMouseControllerInstance;
          return {
            ready: controller?.settingsReady,
            enabled: controller?.effective("superDrag"),
            smartEnabled: controller?.smartSelectionEnabled(),
            captured: controller?.smartSelectionDragCaptured,
            context: controller?.drag?.context?.type || null,
            bindings: controller?.settings?.superDrag?.bindings?.filter((item) =>
              item.commandName === "BrowserToolbox.smartSelectionFromDrag"
            )?.length,
          };
        },
      });
      return execution[0]?.result;
    }, source.url());
    await source.mouse.move(rect.x, rect.y - 90, { steps: 6 });
    const movingState = await worker.evaluate(async ({ url, x, y }) => {
      const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
      return (await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "ISOLATED",
        func: (x, y) => {
          const controller = globalThis.BrowserToolboxMouseControllerInstance;
          const descriptor = globalThis.BrowserToolboxCommandDefinitions?.getCommand(
            "BrowserToolbox.smartSelectionFromDrag",
          );
          return {
            active: controller?.drag?.active,
            pattern: controller?.lastDragMatch?.pattern || null,
            captured: controller?.smartSelectionDragCaptured,
            collapsed: window.getSelection()?.isCollapsed,
            hasFocus: document.hasFocus(),
            cancelled: controller?.overlay?.isCancelPoint({ x, y }),
            valid: globalThis.BrowserToolboxCommandInvocation.validateCommandMetadata(descriptor, {
              source: "superDrag",
              contextType: "SELECTED_TEXT",
              options: {},
            }).ok,
          };
        },
        args: [x, y],
      }))[0]?.result;
    }, { url: source.url(), x: rect.x, y: rect.y - 90 });
    await source.mouse.up();
    try {
      await waitFrame();
    } catch (_) {
      const releasedState = await worker.evaluate(async (url) => {
        const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
        return (await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: "ISOLATED",
          func: () => ({
            collapsed: window.getSelection()?.isCollapsed,
          }),
        }))[0]?.result;
      }, source.url());
      throw new Error(
        `上拖失败，按下、移动、松开状态：${
          JSON.stringify({ dragState, movingState, releasedState })
        }`,
      );
    }
    await close();
  });
  await stage("S02 原生右键后台回调", async () => {
    await selectAll("#timestamp");
    const selectedText = await source.evaluate(() => getSelection().toString());
    const sourceUrl = source.url();
    await worker.evaluate(async ({ url, text }) => {
      const tab = (await chrome.tabs.query({})).find((entry) => entry.url === url);
      const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
        contextMenus: {},
        settingsRepository: BrowserToolboxSettingsRepositoryInstance,
      });
      await manager.handleClick({
        menuItemId: "browser-toolbox.smart-selection",
        pageUrl: url,
        frameId: 0,
        selectionText: text,
      }, tab);
    }, { url: sourceUrl, text: selectedText });
    try {
      await waitFrame();
    } catch (_) {
      const facts = await worker.evaluate(async ({ url, text }) => {
        const tab = (await chrome.tabs.query({})).find((entry) => entry.url === url);
        const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
        const win = await chrome.windows.get(tab.windowId);
        const settings = BrowserToolboxSettingsRepositoryInstance.getEffectiveSettings(tab.url);
        const sourceState = (await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: "ISOLATED",
          func: (expected) => {
            const api = globalThis.BrowserToolboxSmartSelectionSource;
            const snapshot = api.current(document);
            const result = {
              focused: document.hasFocus(),
              hidden: document.hidden,
              selected: !getSelection()?.isCollapsed,
              snapshot: Boolean(snapshot),
              valid: snapshot && api.valid(snapshot, document),
              sameText: snapshot?.text === expected,
              anchor: Boolean(snapshot && api.anchor(snapshot, window)),
              host: globalThis.BrowserToolboxRuntimeHostInstance?.state,
            };
            api.release(snapshot);
            return result;
          },
          args: [text],
        }))[0]?.result;
        return {
          active: tab.active,
          windowFocused: win.focused,
          frameActive: frame.documentLifecycle,
          sameUrl: frame.url === tab.url,
          toolsEnabled: settings.tools?.enabled,
          menuEnabled: settings.tools?.contextMenu?.enabled,
          featureEnabled: settings.tools?.smartSelection?.enabled,
          featureMenu: settings.tools?.smartSelection?.contextMenu,
          module: settings.effectiveModules?.smartSelection,
          sourceState,
        };
      }, { url: sourceUrl, text: selectedText });
      throw new Error(`右键回调未打开浮窗：${JSON.stringify(facts)}`);
    }
    await close();
  });
  await stage("S02 自定义键位的真实按键", async () => {
    await options.bringToFront();
    await openSection("keyboard");
    await options.click("#key-mappings");
    await options.$eval("#key-mappings", (input) => {
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    });
    await options.keyboard.type("map q BrowserToolbox.openSmartSelection");
    assert(
      await options.$eval(
        "#key-mappings",
        (input) => input.value === "map q BrowserToolbox.openSmartSelection",
      ),
      "自定义映射编辑内容不正确",
    );
    await save();
    let mapped = false;
    for (let i = 0; i < 100 && !mapped; i++) {
      mapped = await worker.evaluate(async () =>
        (await chrome.storage.session.get("normalModeKeyStateMapping")).normalModeKeyStateMapping?.q
          ?.command ===
          "BrowserToolbox.openSmartSelection"
      );
      if (!mapped) await sleep(100);
    }
    if (!mapped) {
      const detail = await worker.evaluate(async () => {
        const writer = await BrowserToolboxConfigurationWriterInstance.read();
        const entry = (await chrome.storage.session.get("normalModeKeyStateMapping"))
          .normalModeKeyStateMapping?.q;
        return {
          writerMatched:
            writer?.keyboard?.keyMappings === "map q BrowserToolbox.openSmartSelection",
          vimiumMatched: BrowserToolboxVimiumSettingsAdapterInstance.get("keyMappings") ===
            "map q BrowserToolbox.openSmartSelection",
          entry: entry?.command || null,
        };
      });
      throw new Error(`自定义按键未写入运行中的 Vimium 映射：${JSON.stringify(detail)}`);
    }
    await source.bringToFront();
    await source.reload({ waitUntil: "load" });
    await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
      timeout: 15000,
    });
    await select("#timestamp");
    await waitNormalMode("q", "BrowserToolbox.openSmartSelection");
    await source.keyboard.press("q");
    await waitFrame();
    await close();
  });
  await stage("S02 合成组字期间不执行", async () => {
    await select("#timestamp");
    await waitNormalMode("q", "BrowserToolbox.openSmartSelection");
    await source.evaluate(() =>
      document.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    );
    await source.keyboard.press("q");
    await sleep(300);
    assert(!await frameVisible(activeFrame()), "自定义键在组字时打开了浮窗");
    await source.evaluate(() =>
      document.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
    );
    await waitNormalMode(":", "BrowserToolbox.openCommandCenter");
    await source.keyboard.press(":");
    const panel = await source.waitForFrame(
      (frame) => frame.url() === `${extensionBase}/pages/command_panel_page.html`,
      { timeout: 12000 },
    );
    await panel.waitForSelector("#command-center-search", { visible: true });
    await source.keyboard.type("sel");
    await panel.waitForFunction(() =>
      document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
        "command:BrowserToolbox.openSmartSelection"
    );
    await panel.$eval(
      "#command-center-search",
      (input) => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })),
    );
    await source.keyboard.press("Enter");
    await sleep(300);
    assert(!await frameVisible(activeFrame()), "命令面板在组字时执行了回车");
    await panel.$eval(
      "#command-center-search",
      (input) => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
    );
    await source.keyboard.press("Enter");
    await waitFrame();
    await close();
  });
  await stage("S04 时间、JSON 与敏感内容", async () => {
    await selectAll("#timestamp");
    let frame = await panelOpen();
    await clickAction(frame, '[data-action="more"]');
    await frame.waitForSelector('[data-action="copyResult"][data-variant="utc"]');
    await mockClipboard(frame, "accept", "2026-01-01T00:00:00.000Z");
    let before = copied.length;
    await clickAction(frame, '[data-action="copyResult"][data-variant="utc"]');
    for (let i = 0; i < 100 && copied.length === before; i++) await sleep(50);
    assert(copied.length === before + 1 && copied.at(-1), "UTC 结果复制不一致");
    await close();
    await selectAll("#milliseconds");
    frame = await panelOpen();
    assert(
      await frame.evaluate(() =>
        document.querySelector("h1").textContent.includes(
          BrowserToolboxI18n.message("smartSelectionTimestampMilliseconds"),
        ) &&
        document.body.textContent.includes("2026-01-01T00:00:00.000Z")
      ),
      "毫秒时间戳结果或单位错误",
    );
    await close();
    await selectAll("#json");
    frame = await panelOpen();
    const jsonFidelity = await frame.evaluate(() => {
      const previews = [...document.querySelectorAll(".preview")].map((item) => item.textContent);
      return previews.some((text) =>
        text.includes("9007199254740993123") && text.includes("1.0") &&
        (text.match(/"a"/g) || []).length === 2
      );
    });
    assert(jsonFidelity, "JSON 原始数值或重复键未保留");
    await clickAction(frame, '[data-action="more"]');
    await frame.waitForSelector('[data-action="copyResult"][data-variant="jsonCompact"]');
    await mockClipboard(frame, "accept", '{"a":9007199254740993123,"a":1.0}');
    before = copied.length;
    await clickAction(frame, '[data-action="copyResult"][data-variant="jsonCompact"]');
    for (let i = 0; i < 100 && copied.length === before; i++) await sleep(50);
    assert(copied.length === before + 1 && copied.at(-1), "JSON 压缩结果复制不一致");
    await close();
    for (const selector of ["#percent", "#unicode"]) {
      await selectAll(selector);
      frame = await panelOpen();
      assert(
        await frame.evaluate(() =>
          [...document.querySelectorAll(".preview")].some((node) => node.textContent === "中文")
        ),
        "编码解码结果不一致",
      );
      await mockClipboard(frame, "accept", "中文");
      before = copied.length;
      await clickAction(frame, '[data-action="copyResult"]');
      for (let i = 0; i < 100 && copied.length === before; i++) await sleep(50);
      assert(copied.length === before + 1 && copied.at(-1), "解码结果复制不一致");
      await close();
    }
    await selectAll("#base64");
    frame = await panelOpen();
    assert(!await frame.$('[data-action="copyResult"]'), "Base64 不应在确认之前执行");
    await clickAction(frame, '[data-action="more"]');
    await clickAction(frame, '[data-action="confirmBase64"]');
    await frame.waitForSelector('[data-action="copyResult"]');
    assert(
      await frame.evaluate(() =>
        [...document.querySelectorAll(".preview")].some((node) => node.textContent === "Hello")
      ),
      "Base64 确认结果不一致",
    );
    await close();
    for (const [selector, expected] of [["#url-plain", false], ["#url-encoded", true]]) {
      await selectAll(selector);
      frame = await panelOpen();
      await clickAction(frame, '[data-action="more"]');
      await frame.waitForSelector('[data-action="back"]');
      assert(
        Boolean(await frame.$('[data-action="confirmUrlDecode"]')) === expected,
        "网址解码操作不符合输入条件",
      );
      await close();
    }
    await selectAll("#sensitive");
    frame = await panelOpen();
    await clickAction(frame, '[data-action="more"]');
    await frame.waitForSelector('[data-action="back"]');
    assert(
      !await frame.$('[data-action="quote"]') && !await frame.$('[data-action="search"]'),
      "敏感内容的分享或搜索未隐藏",
    );
    await close();
  });
  await stage("S05 跨节点换行原文复制", async () => {
    await selectAll("#cross");
    const expected = await source.evaluate(() => getSelection().toString());
    const frame = await panelOpen();
    await mockClipboard(frame, "accept", expected);
    const before = copied.length;
    await clickAction(frame, '[data-action="copyOriginal"]');
    for (let i = 0; i < 100 && copied.length === before; i++) await sleep(50);
    assert(copied.length === before + 1 && copied.at(-1), "跨节点原文复制不一致");
    await close();
  });
  await stage("S05 超过 16384 字符的原文完整复制", async () => {
    await source.evaluate(() => {
      document.querySelector("#long").textContent = `long-${"x".repeat(20000)}-long-end`;
    });
    await selectAll("#long");
    await source.$eval("#long", (element) => element.scrollIntoView({ block: "end" }));
    const expected = await source.evaluate(() => getSelection().toString());
    assert(expected.length > 16384 && expected.endsWith("-long-end"), "长选区准备失败");
    const frame = await panelOpen();
    assert(
      await frame.evaluate(() =>
        document.body.textContent.includes(
          BrowserToolboxI18n.message("smartSelectionStatusRecognitionLimit"),
        )
      ),
      "长选区缺少识别预算提示",
    );
    assert(
      await frame.evaluate(() =>
        document.body.textContent.includes(
          BrowserToolboxI18n.message("smartSelectionPreviewTruncated"),
        ) &&
        document.body.textContent.includes(BrowserToolboxI18n.message("smartSelectionCount"))
      ),
      "长选区缺少折叠或字数提示",
    );
    await mockClipboard(frame, "accept", expected);
    const before = copied.length;
    await clickAction(frame, '[data-action="copyOriginal"]');
    for (let i = 0; i < 100 && copied.length === before; i++) await sleep(50);
    assert(copied.length === before + 1 && copied.at(-1), "长选区复制不完整");
    await close();
  });
  await stage("S07 剪贴板拒绝", async () => {
    await selectAll("#timestamp");
    const frame = await panelOpen();
    await mockClipboard(frame, "reject");
    await clickAction(frame, '[data-action="copyOriginal"]');
    await frame.waitForSelector('[data-action="selectText"]', { timeout: 10000 });
    assert(
      await frame.evaluate(() =>
        document.querySelector(".status")?.textContent ===
          BrowserToolboxI18n.message("smartSelectionCopyFailed")
      ),
      "复制拒绝后没有明确提示",
    );
    assert(await frame.$("pre.preview.full"), "拒绝复制后没有保留只读文本");
    await clickAction(frame, '[data-action="selectText"]');
    await frame.waitForFunction(() => Boolean(getSelection()?.toString()), { timeout: 10000 });
    assert(
      await frame.evaluate(() =>
        getSelection()?.toString() === document.querySelector("pre.preview.full")?.textContent
      ),
      "拒绝后手动选择的原文不完整",
    );
    await close();
  });
  await stage("S07 复制结果被拒时保留结果类型", async () => {
    await selectAll("#timestamp");
    const frame = await panelOpen();
    await clickAction(frame, '[data-action="more"]');
    await frame.waitForSelector('[data-action="copyResult"][data-variant="utc"]');
    await mockClipboard(frame, "reject");
    await clickAction(frame, '[data-action="copyResult"][data-variant="utc"]');
    await frame.waitForSelector('[data-action="selectText"]');
    assert(
      await frame.evaluate(() =>
        document.querySelector(".result .label")?.textContent ===
          BrowserToolboxI18n.message("smartSelectionResultUtc") &&
        document.querySelector("pre.preview.full")?.textContent === "2026-01-01T00:00:00.000Z"
      ),
      "拒绝复制结果后标签或结果内容错误",
    );
    await clickAction(frame, '[data-action="selectText"]');
    await frame.waitForFunction(() => Boolean(getSelection()?.toString()), { timeout: 10000 });
    assert(
      await frame.evaluate(() =>
        getSelection()?.toString() === document.querySelector("pre.preview.full")?.textContent
      ),
      "拒绝后手动选择的结果不完整",
    );
    await close();
  });
  await stage("S07 合成点击被拒绝及搜索二次确认", async () => {
    const installed = await worker.evaluate(() => {
      if (!chrome.search?.query) return false;
      globalThis.__smartSearchProbe = { calls: 0, matches: false };
      const intercept = async ({ text, tabId }) => {
        globalThis.__smartSearchProbe.calls++;
        globalThis.__smartSearchProbe.matches = text === globalThis.__smartSearchExpected &&
          Number.isInteger(tabId);
      };
      // 专用进程退出前始终拦截，断言失败或迟到提交也不得调用真实引擎。
      chrome.search.query = intercept;
      return chrome.search.query === intercept;
    });
    assert(installed, "无法安全拦截搜索引擎调用");
    const previous = new Set(browser.targets());
    await worker.evaluate(installSelectionState);
    let frame;
    try {
      await selectAll("#text");
      const expected = await source.evaluate(() => getSelection().toString());
      await worker.evaluate((text) => {
        globalThis.__smartSearchExpected = text;
      }, expected);
      frame = await panelOpen();
      await frame.evaluate(() => document.querySelector('[data-action="more"]').click());
      await sleep(250);
      assert(!await frame.$('[data-action="search"]'), "合成点击误触发浮窗操作");
      await clickAction(frame, '[data-action="more"]');
      await frame.waitForSelector('[data-action="search"]');
      await clickAction(frame, '[data-action="search"]');
      await frame.waitForSelector('[data-action="confirmSearch"]');
      await frame.evaluate(() => {
        const button = document.querySelector('[data-action="confirmSearch"]');
        const state = globalThis.__smartConfirmInput = { down: false, up: false, clicked: false };
        for (
          const [event, key] of [["pointerdown", "down"], ["pointerup", "up"], ["click", "clicked"]]
        ) {
          button.addEventListener(event, (e) => {
            if (e.isTrusted) state[key] = true;
          }, true);
        }
      });
      assert(
        await worker.evaluate(() => globalThis.__smartSearchProbe.calls === 0),
        "确认之前调用了搜索引擎",
      );
      await clickAction(frame, '[data-action="confirmSearch"]');
      for (
        let i = 0;
        i < 100 && !await worker.evaluate(() => globalThis.__smartSearchProbe.calls);
        i++
      ) await sleep(50);
      assert(
        await worker.evaluate(() =>
          globalThis.__smartSearchProbe.calls === 1 && globalThis.__smartSearchProbe.matches
        ),
        "确认后未按预期调用搜索引擎一次",
      );
    } catch (error) {
      const input = await frame?.evaluate(() => {
        const state = globalThis.__smartConfirmInput;
        return state && {
          down: state.down === true,
          up: state.up === true,
          clicked: state.clicked === true,
        };
      }).catch(() => null);
      console.error("划词确认按钮输入", JSON.stringify(input ?? null));
      throw error;
    } finally {
      const trace = await worker.evaluate(finishSelectionState).catch(() => null);
      console.log("划词搜索目标状态", JSON.stringify(trace));
      await worker.evaluate(() => delete globalThis.__smartSearchExpected);
      for (const page of await browser.pages()) {
        if (!previous.has(page.target()) && page.url() === "about:blank") await page.close();
      }
      await source.bringToFront();
      await close();
    }
  });
  await stage("S09 合成内容不写持久存储", async () => {
    await selectAll("#marker");
    const marker = await source.evaluate(() => getSelection().toString());
    const frame = await panelOpen();
    await mockClipboard(frame, "accept", marker);
    const before = copied.length;
    await clickAction(frame, '[data-action="copyOriginal"]');
    for (let i = 0; i < 100 && copied.length === before; i++) await sleep(50);
    assert(copied.length === before + 1 && copied.at(-1), "哨兵原文未完整复制");
    await close();
    await selectAll("#marker");
    const toolFrame = await panelOpen();
    await clickAction(toolFrame, '[data-action="more"]');
    await toolFrame.waitForSelector('[data-action="openTool"][data-variant="json.format"]');
    const priorTargets = new Set(browser.targets());
    await clickAction(toolFrame, '[data-action="openTool"][data-variant="json.format"]');
    const workspaceTarget = await browser.waitForTarget((target) =>
      !priorTargets.has(target) &&
      target.type() === "page" &&
      target.url().startsWith(`${extensionBase}/pages/tools/index.html?tool=json.format`), {
      timeout: 15000,
    });
    const workspace = await observe(workspaceTarget);
    // 新标签首次渲染时无头环境可能不持续触发 rAF；用间隔轮询等输入值就绪。
    try {
      await workspace.waitForFunction(
        (value) => document.querySelector("textarea.editor-text")?.value === value,
        { timeout: 15000, polling: 50 },
        marker,
      );
    } catch (error) {
      const diagnostics = await workspace.evaluate(() => {
        const input = document.querySelector("textarea.editor-text");
        return {
          ready: document.body.dataset.toolReady === "true",
          hasInput: Boolean(input),
          length: input?.value.length ?? null,
          status: document.querySelector("#tool-status")?.textContent ?? null,
          activeTag: document.activeElement?.tagName ?? null,
          sourceFocused: document.hasFocus(),
        };
      }).catch(() => null);
      throw new Error(`工具工作台未接收到选区输入：${JSON.stringify(diagnostics)}`, {
        cause: error,
      });
    }
    assert(
      await waitForResource(workspaceTarget),
      "工作台首载未捕获到 index.js 特征资源",
    );
    const repeated = await workspace.evaluate(async () => {
      const params = new URL(location.href).searchParams;
      return await chrome.runtime.sendMessage({
        handler: "browserToolbox.consumeToolInput",
        token: params.get("inputToken"),
        toolId: "json.format",
        source: "selection",
      });
    });
    assert(repeated == null, "一次性输入令牌被重复领取");
    await workspace.close();
    await source.bringToFront();
    const noLeak = await worker.evaluate(async (value) => {
      const stores = {
        local: await chrome.storage.local.get(null),
        sync: await chrome.storage.sync.get(null),
        session: await chrome.storage.session.get(null),
      };
      const tabs = await chrome.tabs.query({});
      const history = await chrome.history.search({ text: value, startTime: 0, maxResults: 100 });
      return !JSON.stringify(stores).includes(value) && !JSON.stringify(tabs.map((tab) =>
        tab.url
      )).includes(value) &&
        history.length === 0;
    }, "BT_SELECTION_PRIVATE_E2E_4fe612");
    assert(noLeak, "选区残留在存储、地址或历史中");
    assert(blocked.length === 0, `发现 ${blocked.length} 个被阻止的外部请求`);
  });
  const focusIsVisible = async (frame) =>
    await frame.evaluate(() => {
      const target = document.activeElement, main = document.querySelector("main");
      if (!target?.matches("button[data-action]") || !main) return false;
      const box = target.getBoundingClientRect(), clip = main.getBoundingClientRect();
      const left = Math.max(0, clip.left + main.clientLeft),
        top = Math.max(0, clip.top + main.clientTop);
      const right = Math.min(document.documentElement.clientWidth, left + main.clientWidth);
      const bottom = Math.min(document.documentElement.clientHeight, top + main.clientHeight);
      return box.width > 0 && box.height > 0 && box.left >= left - 1 && box.right <= right + 1 &&
        box.top >= top - 1 && box.bottom <= bottom + 1;
    });
  const settingsControl = async (section, locale, screenshotName, exercise = true) => {
    await options.bringToFront();
    await openSection(section);
    if (section === "toolsOverview") {
      await options.click('[data-tools-tab="tools"]');
      await options.waitForSelector('[data-tools-tabpanel="tools"]:not([hidden])');
    }
    const selector = section === "superDrag"
      ? "#smart-selection-bind-up"
      : "#smart-selection-enabled";
    const control = await options.$(selector);
    const visible = await control.evaluateHandle((node) => node.closest("label") || node);
    const target = visible.asElement();
    await target.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
    await options.evaluate(() =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    const fits = await target.evaluate((node) => {
      const rect = node.getBoundingClientRect(), doc = document.documentElement;
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return doc.scrollWidth <= doc.clientWidth + 1 && rect.width > 0 && rect.height > 0 &&
        rect.left >= -1 && rect.top >= -1 && rect.right <= doc.clientWidth + 1 &&
        rect.bottom <= doc.clientHeight + 1 && Boolean(hit && (hit === node || node.contains(hit)));
    });
    assert(fits, `${locale}/${section} 设置控件被裁切或遮挡`);
    if (exercise && section === "superDrag") {
      await target.click();
      await options.waitForFunction(
        () =>
          document.querySelector("#smart-selection-bind-status")?.textContent.includes(
            BrowserToolboxI18n.message("smartSelectionBindAlready"),
          ),
        { timeout: 10000 },
      );
    } else if (exercise) {
      const before = await control.evaluate((node) => node.checked);
      await target.click();
      assert(
        await control.evaluate((node) => node.checked) !== before,
        `${locale} 智能划词开关不可操作`,
      );
      await target.click();
      assert(
        await control.evaluate((node) => node.checked) === before,
        `${locale} 智能划词开关未恢复`,
      );
    }
    if (evidence && screenshotName) {
      await options.screenshot({ path: path.join(evidence, screenshotName) });
    }
  };
  await stage("S09 五语、深浅色和放大等效视口", async () => {
    // 390×844 设备在 200% 放大时的 CSS 可视区域是 195×422；双倍设备像素生成对应物理尺寸截图。
    await source.setViewport({ width: 195, height: 422, deviceScaleFactor: 2 });
    for (const locale of ["en", "zh_CN", "zh_TW", "ja", "es"]) {
      const catalog = JSON.parse(
        await Deno.readTextFile(path.join(root, `_locales/${locale}/messages.json`)),
      );
      await options.bringToFront();
      await openSection("general");
      await options.select("#language", locale);
      if (await options.$eval("#save-settings", (button) => !button.disabled)) await save();
      const colors = [];
      for (const scheme of ["light", "dark"]) {
        await source.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
        await source.bringToFront();
        await source.reload({ waitUntil: "load" });
        await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
          timeout: 15000,
        });
        await select("#timestamp");
        const anchor = await source.evaluate(() => {
          const rect = getSelection()?.getRangeAt(0)?.getBoundingClientRect();
          return rect
            ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
            : null;
        });
        assert(anchor, "未获取放大视口中的选区");
        const viewport = await source.evaluate(() => ({
          width: document.documentElement.clientWidth,
          height: document.documentElement.clientHeight,
        }));
        const frame = await panelOpen();
        await frame.waitForFunction(
          (language) => document.documentElement.lang === language.replaceAll("_", "-"),
          { timeout: 10000 },
          locale,
        );
        assert(
          await frame.evaluate(
            ({ heading, original }) =>
              document.querySelector("h1")?.textContent.includes(heading) &&
              document.querySelector('[data-action="copyOriginal"]')?.textContent === original,
            {
              heading: catalog.smartSelectionKindTimestamp.message,
              original: catalog.smartSelectionCopyOriginal.message,
            },
          ),
          `${locale}/${scheme} 浮窗文案未使用对应语言`,
        );
        const box = await (await frame.frameElement()).boundingBox();
        assert(
          box && box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1 &&
            box.y + box.height <= viewport.height + 1,
          `${locale}/${scheme} 浮窗超出放大等效视口`,
        );
        assert(
          box.x + box.width <= anchor.left || box.x >= anchor.right ||
            box.y + box.height <= anchor.top || box.y >= anchor.bottom,
          `${locale}/${scheme} 浮窗遮挡选区`,
        );
        const layout = await frame.evaluate(() => ({
          width: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          focused: document.activeElement?.matches("button[data-action]") === true,
          color: getComputedStyle(document.querySelector("main")).backgroundColor,
          unnamed: [...document.querySelectorAll("button")].some((button) =>
            !button.getAttribute("aria-label") && !button.textContent.trim()
          ),
        }));
        assert(
          layout.scrollWidth <= layout.width + 1 && layout.focused && !layout.unnamed &&
            await focusIsVisible(frame),
          `${locale}/${scheme} 键盘焦点、可读名称或横向布局异常`,
        );
        colors.push(layout.color);
        if (evidence) {
          await source.screenshot({
            path: path.join(evidence, `smart-selection-${locale}-${scheme}-200.png`),
          });
        }
        await source.keyboard.press("Tab");
        assert(
          await focusIsVisible(frame),
          `${locale}/${scheme} Tab 未落到操作按钮`,
        );
        let atMore = await frame.evaluate(() => document.activeElement?.dataset.action === "more");
        for (let i = 0; i < 8 && !atMore; i++) {
          await source.keyboard.press("Tab");
          assert(await focusIsVisible(frame), `${locale}/${scheme} 键盘焦点不可见`);
          atMore = await frame.evaluate(() => document.activeElement?.dataset.action === "more");
        }
        assert(atMore, `${locale}/${scheme} 键盘无法到达更多操作`);
        await source.keyboard.press("Enter");
        await frame.waitForSelector('[data-action="back"]');
        await keyStroke("Escape");
        await frame.waitForSelector('[data-action="more"]');
        await keyStroke("Escape");
        for (let i = 0; i < 50 && await frameVisible(activeFrame()); i++) await sleep(50);
        assert(!await frameVisible(activeFrame()), `${locale}/${scheme} 两级 Esc 未关闭浮窗`);
      }
      assert(colors[0] !== colors[1], `${locale} 深浅色没有产生不同背景`);
      await options.bringToFront();
      await options.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
      for (const section of ["superDrag", "toolsOverview"]) {
        await settingsControl(section, locale, `settings-${section}-${locale}-390.png`);
      }
    }
    assert(blocked.length === 0, `发现 ${blocked.length} 个被阻止的外部请求`);
  });
  if (openDurations.length) {
    const sorted = [...openDurations].sort((a, b) => a - b);
    const median = sorted[Math.floor((sorted.length - 1) * 0.5)];
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    console.log(
      `页内面板至浮窗可用耗时：${sorted.length} 次，中位数 ${Math.round(median)} 毫秒，P95 ${
        Math.round(p95)
      } 毫秒（含自动输入与等待）。`,
    );
  }
  if (evidence) {
    await options.bringToFront();
    await options.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    await openSection("general");
    await options.select("#language", "zh_CN");
    if (await options.$eval("#save-settings", (button) => !button.disabled)) await save();
    await settingsControl("superDrag", "zh_CN", "settings-super-drag.png", false);
    await settingsControl("toolsOverview", "zh_CN", "settings-tools.png", false);
  }
  assert(blocked.length === 0, `发现 ${blocked.length} 个被阻止的外部请求`);
  assert(
    await worker.evaluate(() =>
      globalThis.__smartSearchProbe.calls === 1 && globalThis.__smartSearchProbe.matches
    ),
    "搜索回执之后发生额外调用",
  );
  checkErrors();
  console.log("无头专项完成；系统原生菜单可视点击、真实系统剪贴板、系统输入法和真实读屏另行验收。");
} finally {
  if (chromeProcess) {
    try {
      chromeProcess.kill("SIGTERM");
    } catch (_) { /* 进程可能已退出。 */ }
  }
  // 先关闭本测试进程，再断开 CDP，避免页面请求被暂停时 disconnect 一直等待。
  await Promise.race([browser?.disconnect().catch(() => {}), sleep(2000)]);
  if (chromeProcess) {
    const exited = await Promise.race([
      chromeProcess.status.then(() => true).catch(() => true),
      sleep(2000).then(() => false),
    ]);
    if (!exited) {
      try {
        chromeProcess.kill("SIGKILL");
      } catch (_) { /* 进程可能刚刚退出。 */ }
      await chromeProcess.status.catch(() => {});
    }
  }
  await server.shutdown();
  if (userDataDir) await Deno.remove(userDataDir, { recursive: true }).catch(() => {});
}
