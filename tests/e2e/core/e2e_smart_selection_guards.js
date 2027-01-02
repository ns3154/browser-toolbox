#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 使用合成页面和独立无头 profile 验证选区误触、失效与开关，不使用系统剪贴板。
import * as path from "@std/path";
import { buildArtifacts } from "../../../scripts/release/release_artifacts.js";

if (
  Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
) {
  throw new Error("划词保护专项只允许独立无头浏览器，不能连接外部浏览器。");
}

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../../..");
const fixture = await Deno.readTextFile(
  path.join(root, "tests/fixtures/smart-selection/index.html"),
);
const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-smart-guards-" });
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitFor(predicate, message, timeout = 15000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try {
      if (await Promise.race([predicate(), sleep(1500).then(() => false)])) return;
    } catch (_) { /* 等待页面或运行时切换完成。 */ }
    await sleep(80);
  }
  throw new Error(message);
}
async function stage(name, action) {
  const start = performance.now();
  let timer;
  try {
    await Promise.race([
      action(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("阶段超过 60 秒")), 60000);
      }),
    ]);
    console.log(`通过 ${name}，耗时 ${Math.round(performance.now() - start)} 毫秒`);
  } catch (error) {
    console.error(`失败 ${name}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  const pathname = new URL(request.url).pathname;
  return new Response(
    pathname === "/frame" ? "<!doctype html><p id=child>合成子框架</p>" : fixture,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
});
const origin = `http://127.0.0.1:${server.addr.port}`;
let browser, process, userDataDir;
try {
  if (!Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH")) {
    const output = path.join(temporary, "build");
    await buildArtifacts({ root, output });
    Deno.env.set("BROWSER_TOOLBOX_E2E_EXTENSION_PATH", path.join(output, "browser-toolbox"));
  }
  // 模块会在导入时读取扩展路径，必须在上面的临时构建完成后再导入。
  const { startBrowser } = await import("./e2e_quick_tools.js");
  ({ browser, process, userDataDir } = await startBrowser(server.addr.port, [
    "--disable-background-networking",
    "--window-size=1440,1100",
    "--proxy-server=http://127.0.0.1:9",
    "--proxy-bypass-list=localhost;127.0.0.1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ]));
  let service = await browser.waitForTarget(
    (target) =>
      target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js"),
    { timeout: 20000 },
  );
  let worker = await service.worker();
  const extensionBase = `chrome-extension://${new URL(service.url()).hostname}`;
  const blocked = [];
  async function monitorWorker(target) {
    const network = await target.createCDPSession();
    await network.send("Network.enable");
    await network.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
    network.on("Network.requestWillBeSent", ({ request }) => {
      if (/^https?:/.test(request.url)) blocked.push("worker");
    });
  }
  await monitorWorker(service);
  const observed = new WeakSet();
  async function observe(page) {
    if (!page || observed.has(page)) return;
    observed.add(page);
    page.on("request", (request) => {
      const url = request.url();
      if (
        url.startsWith(`${origin}/`) || url.startsWith(`${extensionBase}/`) ||
        url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("chrome://")
      ) {
        void request.continue().catch(() => {});
      } else {
        blocked.push("page");
        void request.abort().catch(() => {});
      }
    });
    await page.setRequestInterception(true);
  }
  browser.on("targetcreated", async (target) => {
    if (target.type() !== "page") return;
    try {
      const page = await target.page();
      await observe(page);
      if (target.url().includes("/pages/onboarding.html")) await page?.close();
    } catch (_) { /* 新标签可能已关闭。 */ }
  });
  for (const page of await browser.pages()) {
    if (page.url().includes("/pages/onboarding.html")) await page.close();
  }
  const source = await browser.newPage();
  await observe(source);
  await source.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  const cdp = await source.createCDPSession();
  await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await source.goto(`${origin}/`, { waitUntil: "load" });
  await source.evaluate(() => {
    document.querySelector("#long").textContent = `long-${"x".repeat(20000)}-long-end`;
    document.querySelector("#oversize").textContent = "x".repeat(66 * 1024);
  });
  async function addGuardFixtures() {
    await source.evaluate(() => {
      const container = document.createElement("section");
      container.id = "guard-fixtures";
      container.innerHTML =
        `<p id="guard-shared">旧选区文字 <span>同段落中的其他位置</span> 段末空白</p>
      <div id="guard-column" style="width:200px;height:42px;border-right:4px solid;cursor:col-resize">表格列边</div>
      <a id="guard-link" href="/target">合成链接</a>
      <p id="cross-password">前缀 <input type="password" value="synthetic"> 后缀</p>
      <p id="cross-hidden">前缀 <span hidden>隐藏内容</span> 后缀</p>
      <p id="cross-editable">前缀 <span contenteditable="true">可编辑内容</span> 后缀</p>
      <p id="cross-frame">前缀 <iframe title="受保护框架" src="/frame"></iframe> 后缀</p>`;
      document.body.prepend(container);
    });
  }

  async function tabId(page) {
    const url = page.url();
    return await worker.evaluate(
      async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
      url,
    );
  }
  async function probe(page, action = "state") {
    const id = await tabId(page);
    if (!id) return null;
    const values = await worker.evaluate(
      async ({ id, action }) =>
        await chrome.scripting.executeScript({
          target: { tabId: id },
          world: "ISOLATED",
          args: [action],
          func: (action) => {
            const controller = globalThis.BrowserToolboxMouseControllerInstance;
            if (!controller?.settingsReady) return { ready: false };
            if (action === "install" && !controller.__guardDispatch) {
              controller.__guardCalls = [];
              controller.__guardDispatch = controller.dispatchBinding;
              // 意外的鼠标命令只计数，不访问网络或系统剪贴板。
              controller.dispatchBinding = function (binding, type) {
                this.__guardCalls.push({ command: binding.commandName, type });
                return Promise.resolve({ ok: true });
              };
            }
            if (action === "reset") controller.__guardCalls = [];
            const settings = controller.settings;
            return {
              ready: true,
              calls: controller.__guardCalls || [],
              smart: settings?.tools?.smartSelection?.enabled !== false,
              tools: settings?.tools?.enabled !== false,
              menu: settings?.tools?.smartSelection?.contextMenu !== false,
              drag: controller.effective("superDrag"),
              keyboard: controller.effective("keyboard"),
              enabled: settings?.effectiveModules?.enabled !== false,
              siteSmart: settings?.effectiveModules?.smartSelection !== false,
            };
          },
        }),
      { id, action },
    );
    return values[0]?.result;
  }
  await waitFor(async () => (await probe(source, "install"))?.ready, "测试页面的输入控制器未就绪");

  async function updateSettings(change) {
    const apply = async (activeWorker) => await activeWorker.evaluate(async (change) => {
      const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
      const current = await writer.read();
      const toolbox = structuredClone(current.toolboxSource.value);
      if (change === "bind") {
        toolbox.superDrag.bindings.push({
          id: "guard-smart-up",
          enabled: true,
          context: "SELECTED_TEXT",
          pattern: ["U"],
          commandName: "BrowserToolbox.smartSelectionFromDrag",
          options: {},
        });
      }
      if (change === "tools-off" || change === "tools-on") {
        toolbox.tools.enabled = change === "tools-on";
      }
      if (change === "smart-off" || change === "smart-on") {
        toolbox.tools.smartSelection.enabled = change === "smart-on";
      }
      if (change === "menu-off" || change === "menu-on") {
        toolbox.tools.smartSelection.contextMenu = change === "menu-on";
      }
      if (change === "drag-off" || change === "drag-on") {
        toolbox.superDrag.enabled = change === "drag-on";
      }
      if (change === "keyboard-off" || change === "keyboard-on") {
        toolbox.keyboard.enabled = change === "keyboard-on";
      }
      if (change === "site-off") {
        toolbox.siteRules.push({
          id: "guard-site",
          enabled: true,
          matchType: "glob",
          pattern: `${new URL(globalThis.__guardOrigin).origin}/*`,
          modules: { smartSelection: false },
        });
      }
      if (change === "site-on") {
        toolbox.siteRules = toolbox.siteRules.filter((rule) => rule.id !== "guard-site");
      }
      await writer.commit({ toolbox, baseline: { toolbox: current.toolboxSource.value } });
    }, change);
    try {
      await Promise.race([
        apply(worker),
        sleep(5000).then(() => { throw new Error(`更新设置 ${change} 时后台未响应`); }),
      ]);
    } catch (error) {
      const fresh = await service.worker();
      if (!fresh || fresh === worker) throw error;
      worker = fresh;
      await Promise.race([
        apply(worker),
        sleep(5000).then(() => { throw new Error(`重启后台后更新设置 ${change} 仍未响应`); }),
      ]);
    }
  }
  await worker.evaluate((origin) => globalThis.__guardOrigin = origin, origin);
  await updateSettings("bind");
  await waitFor(async () => {
    const id = await tabId(source);
    const result = await worker.evaluate(
      async (id) =>
        (await chrome.scripting.executeScript({
          target: { tabId: id },
          world: "ISOLATED",
          func: () =>
            globalThis.BrowserToolboxMouseControllerInstance?.settings?.superDrag?.bindings
              ?.some((entry) => entry.id === "guard-smart-up"),
        }))[0]?.result,
      id,
    );
    return result === true;
  }, "主动添加的上拖绑定未传播");

  async function select(selector, startOnly = false) {
    await source.bringToFront();
    await source.mouse.click(5, 5);
    await source.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
    await source.$eval(selector, (element, startOnly) => {
      const range = document.createRange();
      if (startOnly) {
        range.setStart(element.firstChild, 0);
        range.setEnd(element.firstChild, 4);
      } else range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }, startOnly);
  }
  async function selectByMouse(selector) {
    await source.bringToFront();
    await source.mouse.click(5, 5);
    await source.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
    const box = await source.$eval(selector, (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const rect = [...range.getClientRects()].find((item) => item.width > 0 && item.height > 0);
      return rect
        ? { x: rect.left + Math.min(25, rect.width / 2), y: (rect.top + rect.bottom) / 2 }
        : null;
    });
    assert(box, "双击选词没有可见的文本矩形");
    await source.mouse.click(box.x, box.y, { clickCount: 2 });
    assert(
      await source.evaluate(() => getSelection()?.rangeCount === 1 && !getSelection().isCollapsed),
      "真实双击没有建立选区",
    );
  }
  const frame = (page, name) =>
    page.frames().find((item) => item.url() === `${extensionBase}/pages/${name}.html`);
  async function visible(item) {
    try {
      return item && await (await item.frameElement()).isVisible();
    } catch (_) {
      return false;
    }
  }
  async function selectionVisible(page = source) {
    return await visible(frame(page, "smart_selection_page"));
  }
  async function closePanel(page = source) {
    if (await visible(frame(page, "command_panel_page"))) await page.keyboard.press("Escape");
    await waitFor(
      async () => !await visible(frame(page, "command_panel_page")),
      "命令面板没有关闭",
    );
  }
  async function openPanel(page = source) {
    await page.keyboard.press(":");
    const panel = await page.waitForFrame(
      (item) => item.url() === `${extensionBase}/pages/command_panel_page.html`,
      { timeout: 12000 },
    );
    await panel.waitForSelector("#command-center-search", { visible: true });
    await panel.waitForFunction(
      () => Boolean(document.querySelector("#command-center-context")?.textContent),
      { timeout: 12000 },
    );
    await page.keyboard.type("sel");
    await sleep(300);
    return panel;
  }
  async function hasEntry(panel) {
    return Boolean(await panel.$('[data-entry-id="command:BrowserToolbox.openSmartSelection"]'));
  }
  async function waitSelection(page = source) {
    await waitFor(() => selectionVisible(page), "有效选区未打开划词浮窗", 12000);
    const item = frame(page, "smart_selection_page");
    await item.waitForSelector('[data-action="copyOriginal"]', { visible: true });
    return item;
  }
  async function clickStable(page, item, selector) {
    const button = await item.waitForSelector(selector, { visible: true, timeout: 12000 });
    await button.scrollIntoView();
    await item.evaluate(() => {
      if (globalThis.__guardPointerInstalled) return;
      globalThis.__guardPointerInstalled = true;
      document.addEventListener("pointermove", (event) => {
        if (event.isTrusted) globalThis.__guardPointerTarget = event.target;
      }, true);
    });
    let point, lastState;
    try {
      await waitFor(async () => {
        const before = await button.boundingBox();
        if (!before || !before.width || !before.height) return false;
        await page.mouse.move(Math.max(0, before.x - 2), Math.max(0, before.y - 2));
        await item.evaluate(() => globalThis.__guardPointerTarget = null);
        await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
        await page.evaluate(() =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        );
        const after = await button.boundingBox();
        const hit = await item.evaluate(
          (query) => {
            const target = document.querySelector(query),
              received = globalThis.__guardPointerTarget;
            return Boolean(
              target && received && (target === received || target.contains(received)),
            );
          },
          selector,
        );
        lastState = { before, after, hit };
        if (
          !after || !hit || Math.abs(before.x - after.x) > 0.5 ||
          Math.abs(before.y - after.y) > 0.5 || Math.abs(before.width - after.width) > 0.5 ||
          Math.abs(before.height - after.height) > 0.5
        ) return false;
        point = { x: after.x + after.width / 2, y: after.y + after.height / 2 };
        return true;
      }, "浮窗按钮尚未稳定或鼠标无法命中");
    } catch (error) {
      throw new Error(`${error.message}：${JSON.stringify(lastState)}`);
    }
    await page.mouse.click(point.x, point.y);
  }
  async function closeSelection(page = source) {
    const item = frame(page, "smart_selection_page");
    if (await visible(item)) {
      await page.keyboard.press("Escape");
      await sleep(200);
      if (await visible(item)) await clickStable(page, item, '[data-action="close"]');
    }
    await waitFor(async () => !await selectionVisible(page), "划词浮窗未关闭");
  }
  async function openSelection(page = source) {
    const panel = await openPanel(page);
    if (!await hasEntry(panel)) {
      const details = await panel.evaluate(() => ({
        query: document.querySelector("#command-center-search")?.value,
        entries: [...document.querySelectorAll("[data-entry-id]")].map((element) =>
          element.dataset.entryId
        ),
        context: document.querySelector("#command-center-context")?.textContent,
      }));
      const selectionState = await page.evaluate(() => ({
        focused: document.hasFocus(),
        rangeCount: getSelection()?.rangeCount,
        collapsed: getSelection()?.isCollapsed,
        activeTag: document.activeElement?.tagName,
      }));
      throw new Error(`合格选区未提供划词命令：${JSON.stringify({ details, selectionState })}`);
    }
    await page.keyboard.press("Enter");
    return await waitSelection(page);
  }
  async function drag(
    selector,
    dx,
    dy,
    point = "center",
    modifier = null,
    delayed = false,
    sixSteps = false,
  ) {
    await source.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
    const box = await source.$eval(selector, (element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    });
    let x = point === "bottom-right"
      ? box.x + box.width - 3
      : point === "right"
      ? box.x + box.width - 2
      : box.x + box.width / 2;
    let y = point === "bottom-right" ? box.y + box.height - 3 : box.y + box.height / 2;
    if (point === "selection") {
      const selected = await source.evaluate((sixSteps) => {
        const selection = getSelection();
        const rect = selection?.rangeCount === 1 && [...selection.getRangeAt(0).getClientRects()]
          .find((item) => item.width > 0 && item.height > 0);
        return rect
          ? {
            x: rect.left + Math.min(sixSteps ? 30 : rect.width / 2, rect.width - 1),
            y: (rect.top + rect.bottom) / 2,
          }
          : null;
      }, sixSteps);
      assert(selected, "拖拽起点没有选中文字矩形");
      x = selected.x;
      y = selected.y;
    }
    if (modifier) await source.keyboard.down(modifier);
    try {
      await source.mouse.move(x, y);
      await source.mouse.down();
      try {
        if (delayed) await sleep(300);
        const move = source.mouse.move(x + dx, y + dy, { steps: sixSteps ? 6 : 4 });
        // CDP 分步发送移动事件。慢速环境下到达 100 毫秒时可能仍未移到终点。
        if (delayed) {
          await move;
          await sleep(300);
        } else await Promise.all([move, sleep(100)]);
      } finally {
        await source.mouse.up();
      }
      await sleep(180);
    } finally {
      if (modifier) await source.keyboard.up(modifier);
    }
  }
  async function noDispatch(label, selector, point = "center", modifier = null) {
    await probe(source, "reset");
    await select("#timestamp");
    await drag(selector, 0, -55, point, modifier);
    const state = await probe(source);
    assert(state.calls.length === 0, `${label}误触发鼠标命令`);
    assert(!await selectionVisible(), `${label}误打开划词浮窗`);
  }

  await stage("S03 真实选词和 Range 选区上拖正对照", async () => {
    for (const method of ["range", "double-click"]) {
      await probe(source, "reset");
      if (method === "range") await select("#timestamp");
      else {
        await selectByMouse("#timestamp");
        await openSelection();
        await closeSelection();
        await selectByMouse("#timestamp");
      }
      await drag(
        "#timestamp",
        0,
        method === "double-click" ? -90 : -70,
        "selection",
        null,
        method === "double-click",
        method === "double-click",
      );
      try {
        await waitSelection();
      } catch (error) {
        throw new Error(`${method} ${error.message}：${JSON.stringify(await probe(source))}`);
      }
      await closeSelection();
    }
  });

  await addGuardFixtures();

  await stage("S03 旧选区与原生拖动保护", async () => {
    await noDispatch("表格边界", "#guard-column", "right");
    await noDispatch("原生尺寸手柄", "#resize", "bottom-right");
    await noDispatch("输入框", "#editor");
    await noDispatch("编辑区", "#editable");
    await noDispatch("文件控件", "#file");
    await noDispatch("Alt 链接", "#guard-link", "center", "Alt");
    await probe(source, "reset");
    await select("#guard-shared", true);
    await drag("#guard-shared", 65, 0, "right");
    assert((await probe(source)).calls.length === 0, "同段落旧选区误触发搜索");
    assert(!await selectionVisible(), "同段落旧选区误打开划词");
  });

  await stage("S06 横跨受保护区域的选区", async () => {
    for (
      const selector of ["#cross-password", "#cross-hidden", "#cross-editable", "#cross-frame"]
    ) {
      await select(selector);
      const panel = await openPanel();
      assert(!await hasEntry(panel), `${selector} 跨过受保护节点仍可划词`);
      await closePanel();
      assert(!await selectionVisible(), `${selector} 意外显示划词浮窗`);
    }
    await select("#timestamp");
    await openSelection();
    await closeSelection();
  });

  await stage("S06 面板打开后更换或清空选区", async () => {
    for (const mode of ["replace", "clear"]) {
      await select("#timestamp");
      const panel = await openPanel();
      assert(await hasEntry(panel), "测试前缺少合格划词条目");
      await source.evaluate((mode) => {
        const selection = getSelection();
        selection.removeAllRanges();
        if (mode === "replace") {
          const range = document.createRange();
          range.selectNodeContents(document.querySelector("#text"));
          selection.addRange(range);
        }
      }, mode);
      await sleep(250);
      if (await visible(panel)) await source.keyboard.press("Enter");
      await sleep(500);
      assert(!await selectionVisible(), `${mode} 后复用了过期选区`);
      await closePanel();
    }
  });

  await stage("S06 切标签和同地址刷新不复用面板选区", async () => {
    await select("#timestamp");
    const oldPanel = await openPanel();
    assert(await hasEntry(oldPanel), "切标签测试前缺少条目");
    const other = await browser.newPage();
    await observe(other);
    await other.goto(`${origin}/?other=1`, { waitUntil: "load" });
    await other.bringToFront();
    await sleep(300);
    await source.bringToFront();
    if (await visible(frame(source, "command_panel_page"))) await source.keyboard.press("Enter");
    await sleep(500);
    assert(!await selectionVisible(), "切标签后打开了旧选区");
    await closePanel();
    await other.close();
    await select("#timestamp");
    await openPanel();
    await source.reload({ waitUntil: "load" });
    await waitFor(async () => (await probe(source, "install"))?.ready, "刷新后输入控制器未恢复");
    await sleep(300);
    assert(!await selectionVisible(), "同地址刷新后打开了旧选区");
  });

  await stage("S08 关闭总工具、划词及站点规则", async () => {
    for (
      const [off, on, state] of [["tools-off", "tools-on", "tools"], [
        "smart-off",
        "smart-on",
        "smart",
      ], ["site-off", "site-on", "siteSmart"]]
    ) {
      await updateSettings(off);
      await waitFor(async () => (await probe(source))?.[state] === false, `${off} 未生效`);
      await select("#timestamp");
      const panel = await openPanel();
      assert(!await hasEntry(panel), `${off} 仍显示划词命令`);
      await closePanel();
      assert(!await selectionVisible(), `${off} 仍显示划词浮窗`);
      await updateSettings(on);
      await waitFor(async () => (await probe(source))?.[state] === true, `${on} 未生效`);
      await select("#timestamp");
      await openSelection();
      await closeSelection();
    }
  });

  async function invokeContextMenu() {
    const id = await tabId(source);
    const text = await source.evaluate(() => getSelection().toString());
    await worker.evaluate(async ({ id, text }) => {
      const tab = await chrome.tabs.get(id);
      const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
        contextMenus: {},
        settingsRepository: BrowserToolboxSettingsRepositoryInstance,
      });
      await manager.handleClick({
        menuItemId: "browser-toolbox.smart-selection",
        pageUrl: tab.url,
        frameId: 0,
        selectionText: text,
      }, tab);
    }, { id, text });
    await sleep(400);
  }
  await stage("S08 右键开关与超级拖拽互不影响", async () => {
    await updateSettings("menu-off");
    await waitFor(async () => (await probe(source))?.menu === false, "右键开关未关闭");
    await select("#timestamp");
    await invokeContextMenu();
    assert(!await selectionVisible(), "关闭右键后回调仍打开划词");
    await select("#timestamp");
    await openSelection();
    await closeSelection();
    await updateSettings("menu-on");
    await waitFor(async () => (await probe(source))?.menu === true, "右键开关未恢复");
    await updateSettings("drag-off");
    await waitFor(async () => (await probe(source))?.drag === false, "超级拖拽未关闭");
    await select("#timestamp");
    await drag("#timestamp", 0, -60, "selection");
    assert(!await selectionVisible(), "关闭超级拖拽后仍响应上拖");
    await select("#timestamp");
    await invokeContextMenu();
    await waitSelection();
    await closeSelection();
    await updateSettings("drag-on");
    await waitFor(async () => (await probe(source))?.drag === true, "超级拖拽未恢复");
    await updateSettings("keyboard-off");
    await waitFor(async () => (await probe(source))?.keyboard === false, "键盘未关闭");
    await select("#timestamp");
    await invokeContextMenu();
    await waitSelection();
    await closeSelection();
    await updateSettings("keyboard-on");
    await waitFor(async () => (await probe(source))?.keyboard === true, "键盘未恢复");
  });

  await stage("S06/S08 面板等待时停用与会话暂停", async () => {
    await select("#timestamp");
    const panel = await openPanel();
    if (!await hasEntry(panel)) {
      const state = await probe(source);
      const details = await panel.evaluate(() => ({
        query: document.querySelector("#command-center-search")?.value,
        entries: [...document.querySelectorAll("[data-entry-id]")].map((element) =>
          element.dataset.entryId
        ),
      }));
      throw new Error(`停用前没有可用条目：${JSON.stringify({ state, details })}`);
    }
    await updateSettings("tools-off");
    await waitFor(async () => (await probe(source))?.tools === false, "工具关闭未传播");
    if (await visible(panel)) await source.keyboard.press("Enter");
    await sleep(400);
    assert(!await selectionVisible(), "停用后仍执行了等待中的划词");
    await closePanel();
    await updateSettings("tools-on");
    await waitFor(async () => (await probe(source))?.tools === true, "工具未恢复");
    await worker.evaluate(async () =>
      await BrowserToolboxSettingsRepositoryInstance.setSessionOverrides({ enabled: false })
    );
    await waitFor(async () => (await probe(source))?.enabled === false, "会话暂停未传播");
    await select("#timestamp");
    await source.keyboard.press(":");
    await sleep(400);
    assert(!await selectionVisible(), "会话暂停后仍可划词");
    await worker.evaluate(async () =>
      await BrowserToolboxSettingsRepositoryInstance.clearSessionOverrides()
    );
    await waitFor(async () => (await probe(source))?.enabled === true, "会话未恢复");
  });

  await stage("S08 普通与无痕选区隔离及撤回无痕权限", async () => {
    const evidenceDir = Deno.env.get("BROWSER_TOOLBOX_SMART_SELECTION_EVIDENCE_DIR");
    const screenshotWorkbench = async (item, name) => {
      if (!evidenceDir) return;
      await Deno.mkdir(evidenceDir, { recursive: true });
      const element = await item.frameElement();
      try {
        await element.screenshot({
          path: path.join(evidenceDir, `smart-selection-private-${name}.png`),
        });
      } finally {
        await element.dispose();
      }
    };
    const replaceSingleLine = async (page, item, selector, value) => {
      await clickStable(page, item, selector);
      assert(
        await item.$eval(
          selector,
          (input) =>
            document.activeElement === input && document.hasFocus() && !input.value.includes("\n"),
        ),
        "工作台输入框未获得真实焦点或输入不是单行",
      );
      // Chrome 无头模式不一定处理系统全选组合键；通过真实方向键选择合成单行。
      await page.keyboard.press("End");
      await page.keyboard.down("Shift");
      await page.keyboard.press("Home");
      await page.keyboard.up("Shift");
      assert(
        await item.$eval(
          selector,
          (input) => input.selectionStart === 0 && input.selectionEnd === input.value.length,
        ),
        "真实键盘未选中完整输入",
      );
      await page.keyboard.type(value);
      assert(
        await item.$eval(selector, (input, expected) => input.value === expected, value),
        "真实键盘编辑没有到达工作台",
      );
    };
    const assertVisibleWithoutCover = async (item, selector) => {
      await item.waitForSelector(selector, { visible: true });
      await item.$eval(
        selector,
        (target) => target.scrollIntoView({ block: "end", inline: "nearest" }),
      );
      await item.evaluate(() =>
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      );
      const state = await item.$eval(selector, (target) => {
        const rect = target.getBoundingClientRect();
        const bar = document.querySelector(".smart-selection-workbench-controls")
          ?.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        const pixelTolerance = 0.5 / devicePixelRatio;
        const minTop = target.closest(".smart-selection-workbench-controls") ? 0 : bar?.bottom || 0;
        return {
          // 布局矩形会出现小数，最多容忍半个物理像素的四舍五入误差。
          inView: rect.width > 0 && rect.height > 0 && rect.left >= -pixelTolerance &&
            rect.right <= innerWidth + pixelTolerance && rect.top >= minTop - pixelTolerance &&
            rect.bottom <= innerHeight + pixelTolerance,
          unobscured: Boolean(hit && (hit === target || target.contains(hit))),
          rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
          barBottom: bar?.bottom,
          viewport: { width: innerWidth, height: innerHeight },
          scroll: {
            body: document.body.scrollTop,
            root: document.documentElement.scrollTop,
            bodyHeight: document.body.scrollHeight,
            rootHeight: document.documentElement.scrollHeight,
          },
          hitClass: String(hit?.className || ""),
        };
      });
      assert(
        state.inView && state.unobscured,
        `工作台末端被遮挡或裁切：${selector} ${JSON.stringify(state)}`,
      );
    };
    const id = new URL(service.url()).hostname;
    const management = await browser.newPage();
    await management.goto(`chrome://extensions/?id=${id}`);
    const devMode = await management.waitForSelector("pierce/#devMode");
    if (!await devMode.evaluate((toggle) => toggle.checked)) await devMode.click();
    const row = await management.waitForSelector("pierce/#allow-incognito");
    await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const setIncognito = async (wanted) => {
      const toggle = await row.evaluate((element) => {
        const node = element.shadowRoot.querySelector("cr-toggle");
        const rect = node.getBoundingClientRect();
        return { checked: node.checked, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      if (toggle.checked !== wanted) await management.mouse.click(toggle.x, toggle.y);
      await waitFor(
        async () =>
          await row.evaluate((element) => element.shadowRoot.querySelector("cr-toggle").checked) ===
            wanted,
        "无痕权限切换失败",
      );
    };
    await setIncognito(true);
    // Chrome 切换扩展无痕权限时会重载 worker；先访问扩展页触发唤醒。
    const wake = await browser.newPage();
    await waitFor(
      async () => {
        try {
          await wake.goto(`${extensionBase}/pages/options.html`, {
            waitUntil: "domcontentloaded",
            timeout: 2000,
          });
          return true;
        } catch (_) {
          return false;
        }
      },
      "切换无痕权限后扩展页未恢复",
      20000,
    );
    await waitFor(
      async () => {
        try {
          await wake.evaluate(() => chrome.runtime.sendMessage({ handler: "getBrowserInfo" }));
          return true;
        } catch (_) {
          return false;
        }
      },
      "切换无痕权限后扩展消息未恢复",
      20000,
    );
    await waitFor(
      async () =>
        await wake.evaluate(() =>
          new Promise((resolve) => chrome.extension.isAllowedIncognitoAccess(resolve))
        ),
      "无痕权限未生效",
    );
    // 重新加载后 worker target 可能暂时不可枚举；扩展页面具有同一套浏览器 API。
    worker = wake;
    const restarted = browser.targets().find((target) =>
      target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js")
    );
    if (restarted) await Promise.race([monitorWorker(restarted), sleep(2500)]);
    const privateUrl = `${origin}/?private=1`;
    const privateWindow = await worker.evaluate(
      async (url) => await chrome.windows.create({ url, incognito: true }),
      privateUrl,
    );
    const target = await browser.waitForTarget(
      (item) => item.type() === "page" && item.url() === privateUrl,
      { timeout: 15000 },
    );
    const privatePage = await target.page();
    await observe(privatePage);
    await waitFor(async () => (await probe(privatePage, "install"))?.ready, "无痕页面未加载扩展");
    await privatePage.bringToFront();
    await privatePage.mouse.click(5, 5);
    await privatePage.$eval("#text", (element) => {
      element.textContent = '{"private":"PRIVATE_SYNTHETIC_SELECTION"}';
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const privateFrame = await openSelection(privatePage);
    assert(
      await privateFrame.evaluate(() =>
        document.body.textContent.includes("PRIVATE_SYNTHETIC_SELECTION")
      ),
      "无痕选区内容不匹配",
    );
    const privateTabId = await tabId(privatePage);
    const privateTab = await worker.evaluate(async (id) => {
      const tab = await chrome.tabs.get(id);
      return { id: tab.id, windowId: tab.windowId, incognito: tab.incognito };
    }, privateTabId);
    assert(
      privateTab.incognito === true && privateTab.windowId === privateWindow.id,
      "来源标签不属于预期无痕窗口",
    );
    await privateFrame.evaluate(() => globalThis.__guardOriginalDocument = document);
    await worker.evaluate(() => {
      globalThis.__guardNewTabs = 0;
      globalThis.__guardOnTabCreated = () => globalThis.__guardNewTabs++;
      chrome.tabs.onCreated.addListener(globalThis.__guardOnTabCreated);
    });
    await clickStable(privatePage, privateFrame, '[data-action="more"]');
    await privateFrame.waitForSelector('[data-action="openTool"][data-variant="json.format"]');
    await clickStable(
      privatePage,
      privateFrame,
      '[data-action="openTool"][data-variant="json.format"]',
    );
    await privateFrame.waitForSelector(".smart-selection-workbench textarea#tool-input", {
      visible: true,
      timeout: 15000,
    });
    assert(
      await privateFrame.evaluate(() =>
        document === globalThis.__guardOriginalDocument &&
        globalThis.chrome?.extension?.inIncognitoContext === true
      ),
      "工作台未保留原无痕扩展文档",
    );
    assert(
      await privateFrame.$eval(
        ".smart-selection-workbench textarea#tool-input",
        (input) => input.value === '{"private":"PRIVATE_SYNTHETIC_SELECTION"}',
      ),
      "无痕工作台的原文输入不一致",
    );
    await clickStable(
      privatePage,
      privateFrame,
      '[data-segment="json-view"] [data-value="source"]',
    );
    await privateFrame.waitForFunction(() => {
      const text = document.querySelector(".smart-selection-workbench #tool-output")?.textContent ||
        "";
      try {
        return text.includes("\n") && JSON.parse(text).private === "PRIVATE_SYNTHETIC_SELECTION";
      } catch (_) {
        return false;
      }
    }, { timeout: 15000 });
    await screenshotWorkbench(privateFrame, "json-input");
    await replaceSingleLine(
      privatePage,
      privateFrame,
      ".smart-selection-workbench textarea#tool-input",
      '{"edited":1}',
    );
    await privateFrame.waitForFunction(() => {
      const text = document.querySelector(".smart-selection-workbench #tool-output")?.textContent ||
        "";
      try {
        return JSON.parse(text).edited === 1;
      } catch (_) {
        return false;
      }
    }, { timeout: 15000 });
    await screenshotWorkbench(privateFrame, "json-edited");
    await assertVisibleWithoutCover(privateFrame, ".smart-selection-workbench .workbench-foot");
    await screenshotWorkbench(privateFrame, "json-bottom");
    await assertVisibleWithoutCover(
      privateFrame,
      '[data-segment="json-view"] [data-value="source"]',
    );
    assert(
      await worker.evaluate(() => globalThis.__guardNewTabs === 0),
      "无痕工作台意外创建新标签",
    );
    await clickStable(privatePage, privateFrame, '[data-action="closeWorkbench"]');
    await waitFor(async () =>
      !await visible(frame(privatePage, "smart_selection_page")) ||
      !await privateFrame.$(".smart-selection-workbench"), "无痕工作台关闭后仍然可见");
    await closeSelection(privatePage);

    await privatePage.bringToFront();
    await privatePage.mouse.click(5, 5);
    await privatePage.$eval("#text", (element) => {
      element.textContent = "SGVsbG8=";
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const codecFrame = await openSelection(privatePage);
    await codecFrame.evaluate(() => globalThis.__guardOriginalDocument = document);
    await clickStable(privatePage, codecFrame, '[data-action="more"]');
    await codecFrame.waitForSelector('[data-action="openTool"][data-variant="codec.transform"]');
    await clickStable(
      privatePage,
      codecFrame,
      '[data-action="openTool"][data-variant="codec.transform"]',
    );
    await codecFrame.waitForSelector(".smart-selection-workbench textarea#tool-input", {
      visible: true,
      timeout: 15000,
    });
    assert(
      await codecFrame.evaluate(() =>
        document === globalThis.__guardOriginalDocument &&
        document.querySelector(".smart-selection-workbench #tool-input")?.value === "SGVsbG8="
      ),
      "编码工作台未保留无痕文档及原始输入",
    );
    await codecFrame.waitForFunction(
      () =>
        document.querySelector(".smart-selection-workbench #codec-decode-output")?.textContent ===
          "Hello",
      { timeout: 15000 },
    );
    await screenshotWorkbench(codecFrame, "codec-input");
    await replaceSingleLine(
      privatePage,
      codecFrame,
      ".smart-selection-workbench textarea#tool-input",
      "Hello",
    );
    await codecFrame.waitForFunction(
      () =>
        document.querySelector(".smart-selection-workbench #codec-output")?.textContent ===
          "SGVsbG8=",
      { timeout: 15000 },
    );
    await screenshotWorkbench(codecFrame, "codec-edited");
    assert(
      await worker.evaluate(() => globalThis.__guardNewTabs === 0),
      "无痕编码工具意外创建新标签",
    );
    await clickStable(privatePage, codecFrame, '[data-action="closeWorkbench"]');
    await waitFor(async () => !await selectionVisible(privatePage), "无痕编码工具未关闭");

    await privatePage.bringToFront();
    await privatePage.mouse.click(5, 5);
    await privatePage.$eval("#timestamp", (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const timeFrame = await openSelection(privatePage);
    await timeFrame.evaluate(() => globalThis.__guardOriginalDocument = document);
    await clickStable(privatePage, timeFrame, '[data-action="more"]');
    await timeFrame.waitForSelector('[data-action="openTool"][data-variant="time.convert"]');
    await clickStable(
      privatePage,
      timeFrame,
      '[data-action="openTool"][data-variant="time.convert"]',
    );
    await timeFrame.waitForSelector(".smart-selection-workbench #time-input", {
      visible: true,
      timeout: 15000,
    });
    assert(
      await timeFrame.evaluate(() =>
        document === globalThis.__guardOriginalDocument &&
        document.querySelector(".smart-selection-workbench #time-input")?.value === "1767225600"
      ),
      "时间工作台未保留无痕文档及原始输入",
    );
    await timeFrame.waitForFunction(
      () =>
        document.querySelector('.smart-selection-workbench [data-time-result="iso"] code')
          ?.textContent === "2026-01-01T00:00:00.000Z",
      { timeout: 15000 },
    );
    await screenshotWorkbench(timeFrame, "time-input");
    await replaceSingleLine(
      privatePage,
      timeFrame,
      ".smart-selection-workbench #time-input",
      "1767225601",
    );
    await timeFrame.waitForFunction(
      () =>
        document.querySelector('.smart-selection-workbench [data-time-result="iso"] code')
          ?.textContent === "2026-01-01T00:00:01.000Z",
      { timeout: 15000 },
    );
    await screenshotWorkbench(timeFrame, "time-edited");
    await assertVisibleWithoutCover(timeFrame, ".smart-selection-workbench #tool-copy");
    await assertVisibleWithoutCover(
      timeFrame,
      ".smart-selection-workbench .tc-world-row:last-child .tc-world-time",
    );
    await screenshotWorkbench(timeFrame, "time-bottom");
    await assertVisibleWithoutCover(timeFrame, '[data-action="closeWorkbench"]');
    assert(
      await worker.evaluate(() => globalThis.__guardNewTabs === 0),
      "无痕时间工具意外创建新标签",
    );
    const normalTab = await worker.evaluate(
      async (id) => await chrome.tabs.get(id),
      await tabId(source),
    );
    if (evidenceDir) {
      for (const item of [privatePage, timeFrame]) {
        await item.evaluate(() => {
          globalThis.__guardBlurCount = 0;
          globalThis.__guardRecordBlur = () => globalThis.__guardBlurCount++;
          window.addEventListener("blur", globalThis.__guardRecordBlur);
        });
      }
    }
    const focusState = async () => ({
      windows: await worker.evaluate(async ({ normal, incognito }) => ({
        normal: (await chrome.windows.get(normal)).focused,
        incognito: (await chrome.windows.get(incognito)).focused,
      }), { normal: normalTab.windowId, incognito: privateWindow.id }),
      parent: await privatePage.evaluate(() => ({
        focus: document.hasFocus(),
        hidden: document.hidden,
        blur: globalThis.__guardBlurCount ?? null,
      })),
      child: await timeFrame.evaluate(() => ({
        focus: document.hasFocus(),
        hidden: document.hidden,
        blur: globalThis.__guardBlurCount ?? null,
      })).catch(() => ({ closed: true })),
    });
    const focusBefore = await focusState();
    await worker.evaluate(
      async (id) => await chrome.windows.update(id, { focused: true }),
      normalTab.windowId,
    );
    await source.bringToFront();
    const focusAfter = await focusState();
    if (evidenceDir) {
      await Deno.writeTextFile(
        path.join(evidenceDir, "smart-selection-private-focus.json"),
        `${JSON.stringify({ before: focusBefore, after: focusAfter }, null, 2)}\n`,
      );
      for (const item of [privatePage, timeFrame]) {
        await item.evaluate(() => window.removeEventListener("blur", globalThis.__guardRecordBlur))
          .catch(() => {});
      }
    }
    if (!focusAfter.parent.focus || focusAfter.parent.hidden) {
      await waitFor(
        async () => !await selectionVisible(privatePage),
        "窗口实际失焦后无痕工作台仍保留",
      );
    }
    await waitFor(
      async () =>
        await worker.evaluate(
          async (id) => (await chrome.windows.get(id)).focused,
          normalTab.windowId,
        ),
      "普通窗口未真正取得焦点",
    );
    // 无头 Chrome 可能把两个窗口都报告为有焦点；改用同一无痕窗口内实际切标签验证失效。
    await worker.evaluate(() =>
      chrome.tabs.onCreated.removeListener(globalThis.__guardOnTabCreated)
    );
    const alternatePrivateTab = await worker.evaluate(
      async ({ windowId, url }) => await chrome.tabs.create({ windowId, url, active: true }),
      { windowId: privateWindow.id, url: `${origin}/?private-other=1` },
    );
    await waitFor(
      async () =>
        await worker.evaluate(
          async ({ original, alternate }) =>
            !(await chrome.tabs.get(original)).active && (await chrome.tabs.get(alternate)).active,
          {
            original: privateTabId,
            alternate: alternatePrivateTab.id,
          },
        ) &&
        await privatePage.evaluate(() => document.hidden && !document.hasFocus()),
      "无痕来源标签未真正切到后台",
    );
    await waitFor(async () => !await selectionVisible(privatePage), "切换无痕标签后工作台仍保留");
    await source.reload({ waitUntil: "load" });
    await waitFor(
      async () => (await probe(source, "install"))?.ready,
      "普通页面在扩展重载后未恢复",
    );
    await source.bringToFront();
    await waitFor(async () => !await selectionVisible(privatePage), "切出无痕后浮窗仍保留");
    await select("#timestamp");
    const normalFrame = await openSelection();
    assert(
      !await normalFrame.evaluate(() =>
        document.body.textContent.includes("PRIVATE_SYNTHETIC_SELECTION")
      ),
      "普通窗口混入无痕选区",
    );
    await closeSelection();
    await privatePage.bringToFront();
    await privatePage.mouse.click(5, 5);
    await privatePage.$eval("#text", (element) => {
      element.textContent = '{"private":"PRIVATE_SYNTHETIC_SELECTION"}';
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const revokeFrame = await openSelection(privatePage);
    await clickStable(privatePage, revokeFrame, '[data-action="more"]');
    await revokeFrame.waitForSelector('[data-action="openTool"][data-variant="json.format"]');
    await clickStable(
      privatePage,
      revokeFrame,
      '[data-action="openTool"][data-variant="json.format"]',
    );
    await revokeFrame.waitForSelector(".smart-selection-workbench textarea#tool-input", {
      visible: true,
      timeout: 15000,
    });
    const revoked = await management.evaluate(async (extensionId) => {
      if (!chrome.developerPrivate?.updateExtensionConfiguration) return false;
      return await new Promise((resolve) =>
        chrome.developerPrivate.updateExtensionConfiguration(
          { extensionId, incognitoAccess: false },
          () => resolve(!chrome.runtime.lastError),
        )
      );
    }, id);
    assert(revoked, "无法在工作台活动时通过 Chrome 管理接口撤回无痕权限");
    await waitFor(async () => !await selectionVisible(privatePage), "撤权后工作台未销毁");
    await privatePage.reload({ waitUntil: "load" });
    await sleep(400);
    assert(!await selectionVisible(privatePage), "撤回无痕权限后仍保留划词浮窗");
    assert(
      !await privatePage.evaluate(() => document.documentElement.hasAttribute("data-bt-theme")),
      "撤回无痕权限后页面仍注入扩展",
    );
    await management.close();
    await wake.close().catch(() => {});
  });

  assert(blocked.length === 0, `检测到 ${blocked.length} 次外部网络请求`);
  console.log("划词保护专项通过；系统原生菜单可视点击、真实剪贴板和系统输入法未覆盖。");
} finally {
  await browser?.disconnect().catch(() => {});
  if (process) {
    try {
      process.kill("SIGTERM");
    } catch (_) { /* 浏览器可能已退出。 */ }
    await process.status.catch(() => {});
  }
  await server.shutdown();
  if (userDataDir) await Deno.remove(userDataDir, { recursive: true }).catch(() => {});
  await Deno.remove(temporary, { recursive: true }).catch(() => {});
}
