#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 仅使用独立无头配置、合成网页和现有扩展权限检查生命周期；不输出搜索词和正文。
import {
  assert, bounded, clickReal, focusSource, guardPageNetwork, startFixtureServer, startIsolatedBrowser,
  waitFor,
} from "../helpers/tab_full_text_test_helpers.js";

import {
  prepareFreshSearchEntry, submitFreshSearchEntry, waitForPreparedSourceFocus,
} from "../helpers/tab_full_text_search_entry.js";

const fixture = await startFixtureServer();
let started, browser, extensionId, worker, result, privateWindow, control;
const blocked = [];
const blockedKinds = [];
const monitoredWorkers = new WeakSet();
const workerMonitors = new WeakMap();
const puppeteerWorkers = new Set();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];

function syntheticPdf() {
  const body = "BT /F1 12 Tf 72 720 Td (PDF_SYNTHETIC_SECRET) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
  ];
  let output = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(output.length);
    output += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const crossref = output.length;
  output += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) output += `${String(offset).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${crossref}\n%%EOF\n`;
  return new TextEncoder().encode(output);
}

async function stage(name, run) {
  const before = blockedKinds.length;
  try {
    await run();
    checks.push(name);
    console.log(`通过：${name}`);
    if (blockedKinds.length > before) {
      console.log(`拦截类别：${JSON.stringify(blockedKinds.slice(before))}`);
    }
  } catch (error) {
    console.error(`失败：${name}`);
    throw error;
  }
}

async function currentWorker() {
  const target = await waitFor(async () => {
    const candidates = browser.targets().filter((item) => item.type() === "service_worker" &&
      item.url() === `chrome-extension://${extensionId}/background_scripts/main.js`);
    const results = await Promise.all(candidates.map(async (candidate) => {
      try {
        const ready = await bounded((async () => {
          const instance = await candidate.worker();
          if (instance) puppeteerWorkers.add(instance);
          return await instance.evaluate(() => typeof chrome !== "undefined" &&
            Boolean(chrome.runtime?.id && chrome.scripting?.executeScript && chrome.windows?.create));
        })(),
        1500, "后台 API 初始化超时");
        return ready ? candidate : null;
      } catch (_) { return null; }
    }));
    return results.find(Boolean) || null;
  }, "后台未就绪", 20000);
  if (!monitoredWorkers.has(target)) {
    monitoredWorkers.add(target);
    const client = await target.createCDPSession();
    workerMonitors.set(target, client);
    await client.send("Network.enable");
    await client.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
    client.on("Network.requestWillBeSent", ({ request }) => {
      if (/^https?:/.test(request.url)) {
        blocked.push(true);
        blockedKinds.push({ source: "worker", scheme: new URL(request.url).protocol });
      }
    });
  }
  return await target.worker();
}

async function tabId(page) {
  return await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => tab.url === url)?.id ?? null;
  }, page.url());
}

async function openFixture(name) {
  const page = await browser.newPage();
  await watchPageNetwork(page, fixture.origin, "fixture");
  await page.goto(`${fixture.origin}/${name}.html`, { waitUntil: "load" });
  return page;
}

async function watchPageNetwork(page, origin, source) {
  if (source === "pdf") {
    // Chrome 的本地 PDF 查看器需要固定的内置资源；该例外不扩展到网页或网络协议。
    page.on("request", (request) => {
      const url = request.url();
      let internal = false;
      try {
        const parsed = new URL(url);
        internal = parsed.protocol === "chrome:" && parsed.hostname === "resources";
      } catch (_) { /* 无效地址仍按阻断处理。 */ }
      if (internal || url.startsWith(`${origin}/`) || url.startsWith("chrome-extension:") ||
        url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank") {
        void request.continue().catch(() => {});
      } else {
        blocked.push(true);
        const scheme = /^([a-z][\w+.-]*:)/i.exec(url)?.[1] || "unknown";
        blockedKinds.push({ source, scheme, ...(scheme === "chrome:" ? { host: new URL(url).hostname } : {}) });
        void request.abort().catch(() => {});
      }
    });
    await page.setRequestInterception(true);
    return;
  }
  await guardPageNetwork(page, origin, blocked);
  page.on("request", (request) => {
    const url = request.url();
    if (url.startsWith(`${origin}/`) || url.startsWith("chrome-extension:") ||
      url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank") return;
    const scheme = /^([a-z][\w+.-]*:)/i.exec(url)?.[1] || "unknown";
    blockedKinds.push({ source, scheme, ...(scheme === "chrome:" ? { host: new URL(url).hostname } : {}) });
  });
}

async function focusTab(page) {
  const id = await tabId(page);
  assert(Number.isInteger(id), "测试来源标签不存在");
  await worker.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id);
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
  }, id);
  await focusSource(page);
}

async function waitSourceNormal(page, key, expected) {
  const id = await tabId(page);
  await waitFor(() => worker.evaluate(async ({ id, key, expected }) => {
    const tab = await chrome.tabs.get(id);
    if (!tab.active) return false;
    try {
      const values = await chrome.scripting.executeScript({
        target: { tabId: id, frameIds: [0] }, world: "ISOLATED", args: [key, expected],
        func: (key, expected) => document.hasFocus() && !document.hidden &&
          globalThis.BrowserToolboxRuntimeHostInstance?.state === "active" &&
          typeof normalMode !== "undefined" && normalMode.modeIsActive === true &&
          normalMode.keyMapping?.[key]?.command === expected,
      });
      return values[0]?.result === true;
    } catch (_) { return false; }
  }, { id, key, expected }), "来源页键盘运行时未就绪");
}

async function openCommand(page, alias, command, { preserveSelection = false, identity = null } = {}) {
  if (!preserveSelection) await focusTab(page);
  try {
    await waitSourceNormal(page, ":", "BrowserToolbox.openCommandCenter");
  } catch (failure) {
    const id = await tabId(page);
    const state = await worker.evaluate(async (id) => {
      const tab = await chrome.tabs.get(id);
      const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      let runtime = null;
      try {
        runtime = (await chrome.scripting.executeScript({ target: { tabId: id }, world: "ISOLATED", func: () => ({
          focus: document.hasFocus(), hidden: document.hidden,
          host: globalThis.BrowserToolboxRuntimeHostInstance?.state || null,
          normal: typeof normalMode !== "undefined" && normalMode.modeIsActive === true,
          command: typeof normalMode === "undefined" ? null : normalMode.keyMapping?.[":"]?.command || null,
        }) }))[0]?.result;
      } catch (_) { /* 扩展无法访问该合成标签。 */ }
      return { activeMatch: active[0]?.id === id, tabActive: tab.active, runtime };
    }, id);
    console.error(`来源运行态：${JSON.stringify(state)}`);
    throw failure;
  }
  if (identity) await waitForPreparedSourceFocus(worker, page, identity);
  await page.keyboard.press(":");
  const panel = await page.waitForFrame((frame) =>
    frame.url() === `chrome-extension://${extensionId}/pages/command_panel_page.html`, { timeout: 12000 });
  await panel.waitForSelector("#command-center-search", { visible: true });
  await panel.waitForFunction(() =>
    document.hasFocus() && document.activeElement === document.querySelector("#command-center-search"),
  { timeout: 12000, polling: 50 });
  const length = await panel.$eval("#command-center-search", (node) => [...node.value].length);
  await page.keyboard.press("End");
  for (let index = 0; index < length; index++) await page.keyboard.press("Backspace");
  await page.keyboard.type(alias);
  assert(await panel.$eval("#command-center-search", (node) => node.value) === alias, "命令面板输入不符合预期");
  await panel.waitForFunction((name) =>
    document.querySelector('[aria-selected="true"]')?.dataset.entryId === `command:${name}`,
  { timeout: 12000 }, command);
  if (!identity) await page.keyboard.press("Enter");
  return panel;
}

async function openSearch(page) {
  const identity = await prepareFreshSearchEntry(worker, page);
  const panel = await openCommand(page, "ft", "BrowserToolbox.openTabFullTextSearch", { identity });
  const target = await submitFreshSearchEntry({
    browser, worker, source: page, panel, identity, term: "ft",
    extensionBase: `chrome-extension://${extensionId}`,
  });
  const search = await target.page();
  await watchPageNetwork(search, fixture.origin, "result");
  await waitFor(() => search.evaluate(() =>
    document.querySelector("#search-submit")?.disabled === false), "新结果页未连接后台", 15000);
  return search;
}

async function search(query, scope = "current", waitUntilComplete = true) {
  const id = await tabId(result);
  const generation = await worker.evaluate((id) =>
    globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(id)?.generation ?? 0, id);
  await result.bringToFront();
  await result.select("#search-scope", scope);
  await result.focus("#search-query");
  const length = await result.$eval("#search-query", (node) => [...node.value].length);
  await result.keyboard.press("End");
  for (let index = 0; index < length; index++) await result.keyboard.press("Backspace");
  await result.keyboard.type(query);
  assert(await result.$eval("#search-query", (node) => node.value) === query, "搜索框输入不符合预期");
  await clickReal(result, result, "#search-submit");
  if (await result.$eval("#replace-dialog", (dialog) => dialog.open)) {
    await clickReal(result, result, '[data-action="confirm-replace"]');
  }
  await waitFor(() => worker.evaluate(({ id, generation }) =>
    (globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(id)?.generation ?? 0) > generation,
  { id, generation }), "新搜索代次未建立");
  if (waitUntilComplete) {
    await result.waitForFunction(() => ["complete", "partial", "stopped"].includes(
      document.querySelector("#search-results")?.dataset.state,
    ), { timeout: 30000 });
  }
}

async function article(title) {
  return await waitFor(() => result.evaluate((title) => {
    const row = [...document.querySelectorAll(".result-page")].find((node) =>
      node.querySelector(".page-title")?.textContent === title);
    return row ? { id: row.dataset.pageId, status: row.dataset.status,
      block: row.querySelector(".result-block")?.dataset.blockId || null } : null;
  }, title), "找不到预期合成页面结果");
}

function rowSelector(id) { return `.result-page[data-page-id="${id}"]`; }

async function setIncognito() {
  const management = await browser.newPage();
  try {
    await management.goto(`chrome://extensions/?id=${extensionId}`);
    const dev = await management.waitForSelector("pierce/#devMode");
    if (!await dev.evaluate((element) => element.checked)) await dev.click();
    const row = await management.waitForSelector("pierce/#allow-incognito");
    await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const toggle = await row.evaluate((element) => {
      const node = element.shadowRoot.querySelector("cr-toggle"), rect = node.getBoundingClientRect();
      return { checked: node.checked, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
    if (!toggle.checked) await management.mouse.click(toggle.x, toggle.y);
    await waitFor(() => row.evaluate((element) => element.shadowRoot.querySelector("cr-toggle").checked),
      "无痕权限未开启");
  } finally { await management.close(); }
  const wake = await browser.newPage();
  await waitFor(async () => {
    try {
      await wake.goto(`chrome-extension://${extensionId}/pages/options.html`, { timeout: 2000 });
      return await wake.evaluate(() => new Promise((resolve) => chrome.extension.isAllowedIncognitoAccess(resolve)));
    } catch (_) { return false; }
  }, "无痕权限重载后后台未恢复", 20000);
  await wake.close();
  worker = await currentWorker();
}

async function setHostAccess(value, management, wake) {
  console.log(`撤权步骤：设置 ${value}`);
  await bounded(management.goto(`chrome://extensions/?id=${extensionId}`), 8000, "扩展管理页未就绪");
  const dev = await management.waitForSelector("pierce/#devMode", { timeout: 8000 });
  if (!await bounded(dev.evaluate((element) => element.checked), 3000, "开发模式状态读取超时")) {
    await bounded(dev.click(), 5000, "开发模式切换超时");
  }
  const access = await management.waitForSelector("pierce/#newHostAccess", { timeout: 8000 });
  await bounded(access.select(value), 5000, "站点访问切换超时");
  await waitFor(() => access.evaluate((node, expected) => node.value === expected, value), "站点访问设置未更新", 8000);
  console.log(`撤权步骤：核验 ${value}`);
  const allowed = await waitFor(async () => {
      try {
        await wake.goto(`chrome-extension://${extensionId}/pages/options.html`, { timeout: 2000 });
        const current = await bounded(wake.evaluate(async () =>
          await chrome.permissions.contains({ origins: ["http://127.0.0.1/*"] })), 3000, "权限读取超时");
        return current === (value === "ON_ALL_SITES") ? { current } : null;
      } catch (_) { return null; }
    }, "站点权限变更未生效", 15000);
  worker = await bounded(currentWorker(), 15000, "权限变化后后台未恢复");
  return allowed.current;
}

async function forgedPorts(page) {
  const id = await tabId(page);
  return await worker.evaluate(async (tabId) => {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const output = [];
    for (const frame of frames.filter((item) => item.frameId === 0 || item.parentFrameId === 0)) {
      for (const name of ["browser-toolbox.tab-full-text-search.v1", "browser-toolbox.tab-full-text-search.scanner.v1"]) {
        const value = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frame.frameId] }, world: "ISOLATED", args: [name],
          func: async (name) => await new Promise((resolve) => {
            let finished = false;
            const port = chrome.runtime.connect({ name });
            const timer = setTimeout(() => { if (!finished) { finished = true; port.disconnect(); resolve(false); } }, 3000);
            port.onDisconnect.addListener(() => { if (!finished) { finished = true; clearTimeout(timer); resolve(true); } });
            port.postMessage({ id: "synthetic-forgery", action: "init" });
          }),
        });
        output.push({ frameId: frame.frameId, rejected: value[0]?.result === true });
      }
    }
    return output;
  }, id);
}

async function setSettings(update) {
  await worker.evaluate(async ({ update, origin }) => {
    const repo = globalThis.BrowserToolboxSettingsRepositoryInstance;
    await repo.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
    await repo.update((settings) => {
      if (update === "disable-tools") settings.tools.enabled = false;
      else if (update === "enable-tools") settings.tools.enabled = true;
      else if (update === "disable-module") settings.tools.tabFullTextSearch.enabled = false;
      else if (update === "enable-module") settings.tools.tabFullTextSearch.enabled = true;
      else if (update === "disable-site") settings.siteRules.push({
        pattern: `${origin}/*`, modules: { tabFullTextSearch: false },
      });
      else if (update === "enable-site") settings.siteRules = settings.siteRules.filter((rule) =>
        rule.pattern !== `${origin}/*`);
      return settings;
    }, globalThis.BrowserToolboxCommandRegistry);
  }, { update, origin: fixture.origin });
}

async function stopWorker() {
  // 调试器会阻止后台自然停驻；先释放本专项的网络观察会话，再使用原生 ServiceWorker 停止。
  for (const target of browser.targets()) {
    const monitor = workerMonitors.get(target);
    if (!monitor) continue;
    await bounded(monitor.detach().catch(() => {}), 3000, "后台观察器未释放");
    workerMonitors.delete(target);
    monitoredWorkers.delete(target);
  }
  const oldTargets = await workerTargetIds();
  const client = await control.target().createCDPSession();
  const versions = new Map();
  client.on("ServiceWorker.workerVersionUpdated", (event) => {
    for (const version of event.versions) {
      if (version.scriptURL === `chrome-extension://${extensionId}/background_scripts/main.js`) {
        versions.set(version.versionId, version.runningStatus);
      }
    }
  });
  try {
    await bounded(client.send("ServiceWorker.enable"), 5000, "后台版本观察未就绪");
    const versionId = await waitFor(() => [...versions].find(([, status]) => status === "running")?.[0],
      "没有正在运行的后台版本", 10000);
    await bounded(client.send("ServiceWorker.stopWorker", { versionId }), 5000, "后台停止命令超时");
    await waitFor(() => versions.get(versionId) === "stopped", "浏览器未确认后台已停止", 15000);
    // Puppeteer 的 worker() 还会保留独立调试会话，停止后逐一分离，避免阻碍重新唤醒。
    await Promise.all([...puppeteerWorkers].map(async (instance) => {
      try { await bounded(instance.client?.detach(), 3000, "后台调试会话未释放"); } catch (_) { /* 目标可能已销毁。 */ }
    }));
    puppeteerWorkers.clear();
    return oldTargets;
  } finally { await client.detach(); }
}

async function workerTargetIds() {
  const client = await browser.target().createCDPSession();
  try {
    return (await client.send("Target.getTargets")).targetInfos.filter((item) =>
      item.type === "service_worker" &&
      item.url === `chrome-extension://${extensionId}/background_scripts/main.js`).map((item) => item.targetId);
  } finally { await client.detach(); }
}

// 只在本次隔离后台延迟真实扫描器的终态回包，不改扩展源码或伪造页面身份。
async function holdNextTerminal(targetTabId = null) {
  const id = await tabId(result);
  await worker.evaluate(({ id, targetTabId }) => {
    const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
    const page = coordinator.pages.get(id);
    const original = coordinator.scannerMessage;
    const held = [];
    const generation = page.generation + 1;
    coordinator.scannerMessage = function (session, row, port, attempt, message) {
      if (session.generation === generation && (targetTabId == null || row.tabId === targetTabId) &&
        (message?.action === "pageResult" || message?.type === "pageResult")) {
        held.push(() => original.call(this, session, row, port, attempt, message));
        return;
      }
      return original.call(this, session, row, port, attempt, message);
    };
    globalThis.__tabFullTextDelayedTest = { coordinator, original, held };
  }, { id, targetTabId });
}

async function releaseHeld() {
  return await worker.evaluate(() => {
    const test = globalThis.__tabFullTextDelayedTest;
    if (!test) return 0;
    test.coordinator.scannerMessage = test.original;
    const callbacks = test.held.splice(0);
    for (const callback of callbacks) callback();
    delete globalThis.__tabFullTextDelayedTest;
    return callbacks.length;
  });
}

async function clickNavigationControl(page, action) {
  const client = await page.target().createCDPSession();
  try {
    const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
    const find = (node) => {
      const attrs = node.attributes || [];
      for (let index = 0; index < attrs.length; index += 2) {
        if (attrs[index] === "data-action" && attrs[index + 1] === action) return node;
      }
      for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
        const found = find(child);
        if (found) return found;
      }
      return null;
    };
    const button = find(root);
    assert(button, "未找到原页导航控件");
    const { model } = await client.send("DOM.getBoxModel", { nodeId: button.nodeId });
    const box = model.content;
    await page.mouse.click((box[0] + box[2] + box[4] + box[6]) / 4,
      (box[1] + box[3] + box[5] + box[7]) / 4);
  } finally { await client.detach(); }
}

try {
  started = await startIsolatedBrowser(fixture.port);
  browser = started.browser;
  const target = await waitFor(() => browser.targets().find((item) =>
    item.type() === "service_worker" && item.url().endsWith("/background_scripts/main.js")
  ), "未找到扩展后台");
  extensionId = new URL(target.url()).hostname;
  worker = await currentWorker();
  await setIncognito();
  console.log("准备：无痕权限已开启");

  const one = await openFixture("one");
  const two = await openFixture("two");
  const multi = await openFixture("multi");
  const protectedPage = await openFixture("protected");
  control = await browser.newPage();
  await control.goto(`chrome-extension://${extensionId}/pages/options.html`);
  privateWindow = await bounded(control.evaluate(async (url) => await chrome.windows.create({ url, incognito: true, focused: false }),
    `${fixture.origin}/private.html`), 12000, "独立无痕窗口创建超时");
  const privateTarget = await browser.waitForTarget((item) => item.url() === `${fixture.origin}/private.html`);
  const privatePage = await privateTarget.page();
  await watchPageNetwork(privatePage, fixture.origin, "private");
  console.log("准备：普通和无痕合成页面已加载");
  result = await openSearch(one);
  console.log("准备：结果页已打开");
  await stage("设置页真实保存并重开全文搜索开关", async () => {
    const options = await bounded(browser.newPage(), 8000, "无法创建设置测试页");
    const address = `chrome-extension://${extensionId}/pages/mouse_options.html#toolsOverview`;
    const open = async () => {
      await bounded(options.goto(address, { waitUntil: "load" }), 10000, "设置页打开超时");
      await waitFor(() => options.evaluate(() =>
        document.querySelector("main")?.dataset.settingsReady === "true"), "设置页未就绪", 15000);
    };
    const prefs = async () => await worker.evaluate(async () => {
      const repo = globalThis.BrowserToolboxSettingsRepositoryInstance;
      await repo.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
      const tools = repo.getSettings().tools;
      return { enabled: tools.enabled, smart: tools.smartSelection, search: tools.tabFullTextSearch.enabled };
    });
    const save = async (expected) => {
      await focusTab(options);
      await options.click('[data-tools-tab="tools"]');
      await options.waitForSelector('[data-tools-tabpanel="tools"]:not([hidden])');
      await options.$eval("#tool-tab-full-text-search-enabled", (node) => node.scrollIntoView({ block: "center" }));
      await clickReal(options, options, "#tool-tab-full-text-search-enabled");
      await options.waitForFunction(() => !document.querySelector("#save-settings").disabled, { timeout: 10000 });
      await clickReal(options, options, "#save-settings");
      // 后台值更新早于保存页完成回写，必须同时确认页面退出忙碌状态和后台持久化。
      await waitFor(async () => await options.evaluate(() =>
        !document.querySelector("main")?.hasAttribute("aria-busy") &&
        document.querySelector("#save-settings")?.disabled === true &&
        !document.querySelector("#dirty-status")?.textContent &&
        !document.querySelector("#settings-error")?.textContent &&
        Boolean(document.querySelector("#save-status")?.textContent)
      ) && (await prefs()).search === expected, "设置开关未保存", 15000);
      await options.goto("about:blank");
      await open();
      await options.click('[data-tools-tab="tools"]');
      await options.waitForSelector('[data-tools-tabpanel="tools"]:not([hidden])');
      assert(await options.$eval("#tool-tab-full-text-search-enabled", (node) => node.checked) === expected,
        "重开设置页后全文搜索开关不符");
    };
    try {
      await open();
      const before = await prefs();
      assert(before.search === true, "全文搜索默认开关不符合预期");
      await save(false);
      // 保存时结果页已在后台，不能依赖隐藏页面的动画帧轮询断连状态。
      await waitFor(() => result.evaluate(() =>
        document.body.dataset.sessionState === "disconnected"), "禁用后旧结果页未断连", 15000);
      const count = browser.targets().filter((item) =>
        item.type() === "page" && item.url() === `chrome-extension://${extensionId}/pages/tab_full_text_search.html`).length;
      const panel = await openCommand(one, "ft", "BrowserToolbox.openTabFullTextSearch");
      await panel.waitForFunction(() => Boolean(document.querySelector("#command-center-status")?.textContent.trim()),
        { timeout: 12000 });
      assert(browser.targets().filter((item) =>
        item.type() === "page" && item.url() === `chrome-extension://${extensionId}/pages/tab_full_text_search.html`).length === count,
      "设置页禁用后仍打开全文搜索");
      await one.keyboard.press("Escape");
      await save(true);
      const after = await prefs();
      assert(after.enabled === before.enabled && JSON.stringify(after.smart) === JSON.stringify(before.smart),
        "保存全文搜索开关改变了工具总开关或划词设置");
      const old = result;
      result = await openSearch(one);
      await old.close();
    } finally { await options.close().catch(() => {}); }
  });

  await stage("提交前不注入扫描器", async () => {
    const id = await tabId(two);
    const values = await worker.evaluate(async (id) => await chrome.scripting.executeScript({
      target: { tabId: id, frameIds: [0] }, world: "ISOLATED",
      func: () => Boolean(globalThis.BrowserToolboxTabFullTextScanner),
    }), id);
    assert(values[0]?.result === false, "未提交查询时已注入扫描器");
  });

  await stage("原有 Vimium 页内查找仍可打开", async () => {
    await focusTab(one);
    await waitSourceNormal(one, "/", "enterFindMode");
    const id = await tabId(one);
    await one.keyboard.press("/");
    await waitFor(async () => {
      const values = await worker.evaluate(async (id) => await chrome.scripting.executeScript({
        target: { tabId: id }, world: "ISOLATED",
        func: () => typeof Mode !== "undefined" && Mode.modes.some((mode) => mode.name === "find"),
      }), id);
      return values[0]?.result === true;
    }, "原有页内查找未进入模式");
    await one.keyboard.press("Escape");
  });

  await stage("普通网页和子框架伪造端口均被拒绝", async () => {
    const attempts = await forgedPorts(protectedPage);
    assert(attempts.length >= 4 && attempts.every((item) => item.rejected), "伪造端口未全部拒绝");
  });

  await stage("受保护区和框架正文不参与搜索", async () => {
    await search("PROTECTED_SYNTHETIC_SECRET", "all");
    assert(!await result.evaluate(() => document.querySelector("#search-results").textContent
      .includes("PROTECTED_SYNTHETIC_SECRET")), "受保护区内容进入结果");
  });

  await stage("已丢弃标签不被唤醒并明确跳过", async () => {
    const discarded = await openFixture("empty");
    const id = await tabId(discarded);
    await one.bringToFront();
    assert(await worker.evaluate(async (id) => (await chrome.tabs.discard(id))?.discarded === true, id),
      "浏览器未实际丢弃合成标签");
    await search("HTTP 429", "all");
    const resultId = await tabId(result);
    const state = await worker.evaluate(async ({ id, resultId }) => {
      const tab = await chrome.tabs.get(id);
      const row = globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(resultId)
        ?.session?.pages.find((page) => page.tabId === id);
      return { discarded: tab.discarded, status: row?.status, reason: row?.reason };
    }, { id, resultId });
    assert(state.discarded && state.status === "skipped" && state.reason === "UNLOADED",
      "休眠标签被唤醒或未标记为跳过");
    await worker.evaluate(async (id) => await chrome.tabs.remove(id), id);
  });

  await stage("本机 PDF 查看器不读取正文且不作为完整零命中", async () => {
    const bytes = syntheticPdf();
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () =>
      new Response(bytes, { headers: { "content-type": "application/pdf", "cache-control": "no-store" } }));
    const origin = `http://127.0.0.1:${server.addr.port}`;
    const pdf = await browser.newPage();
    try {
      await watchPageNetwork(pdf, origin, "pdf");
      await pdf.goto(`${origin}/synthetic.pdf`, { waitUntil: "domcontentloaded", timeout: 15000 });
      const id = await tabId(pdf);
      assert(Number.isInteger(id), "未找到真实 PDF 标签");
      await search("PDF_SYNTHETIC_SECRET", "all");
      const resultId = await tabId(result);
      const state = await worker.evaluate(({ id, resultId }) => {
        const row = globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(resultId)
          ?.session?.pages.find((page) => page.tabId === id);
        return { status: row?.status, blocks: row?.blocks?.length ?? -1 };
      }, { id, resultId });
      assert(["skipped", "failed", "partial"].includes(state.status) && state.blocks === 0,
        "PDF 被读取或被错误计为完整零命中");
    } finally {
      await pdf.close();
      await server.shutdown();
    }
  });

  await stage("普通结果不包含无痕页面及计数", async () => {
    await search("PRIVATE_SYNTHETIC_FULLTEXT_9627", "all");
    const resultTab = await tabId(result), privateTab = await tabId(privatePage);
    const isolation = await worker.evaluate(({ resultTab, privateTab }) => {
      const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
      const session = coordinator?.pages.get(resultTab)?.session;
      return { ids: session?.pages.map((item) => item.tabId) || [], total: session?.pages.length ?? -1,
        count: session ? coordinator.counts(session).total : -1,
        omitted: session?.omittedLimit ?? -1, privateTab };
    }, { resultTab, privateTab });
    assert(!isolation.ids.includes(isolation.privateTab) && isolation.count === isolation.total + isolation.omitted,
      "无痕页面混入普通结果计数");
    assert(!await result.evaluate(() => document.querySelector("#search-results").textContent
      .includes("PRIVATE_SYNTHETIC_FULLTEXT_9627")), "无痕内容混入普通结果");
    const persisted = await worker.evaluate(async () => {
      const values = await Promise.all([chrome.storage.local.get(null), chrome.storage.sync.get(null),
        chrome.storage.session.get(null)]);
      return JSON.stringify(values).includes("PRIVATE_SYNTHETIC_FULLTEXT_9627");
    });
    assert(!persisted, "无痕合成文本或查询进入扩展存储");
  });

  await stage("无痕来源拒绝跨模式打开且保留智能划词", async () => {
    const before = browser.targets().filter((item) =>
      item.url() === `chrome-extension://${extensionId}/pages/tab_full_text_search.html`).length;
    const panel = await openCommand(privatePage, "ft", "BrowserToolbox.openTabFullTextSearch");
    await panel.waitForFunction(() => Boolean(document.querySelector("#command-center-status")?.textContent.trim()),
      { timeout: 12000 });
    assert(browser.targets().filter((item) =>
      item.url() === `chrome-extension://${extensionId}/pages/tab_full_text_search.html`).length === before,
    "无痕来源意外打开了普通搜索页");
    await privatePage.keyboard.press("Escape");
    await focusTab(privatePage);
    await privatePage.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("#private-marker"));
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await openCommand(privatePage, "sel", "BrowserToolbox.openSmartSelection", { preserveSelection: true });
    const frame = await privatePage.waitForFrame((item) =>
      item.url() === `chrome-extension://${extensionId}/pages/smart_selection_page.html`, { timeout: 12000 });
    await frame.waitForFunction(() => document.body.textContent.includes("PRIVATE_SYNTHETIC_FULLTEXT_9627") &&
      Boolean(document.querySelector('[data-action="copyOriginal"]')), { timeout: 12000 });
    await clickReal(privatePage, frame, '[data-action="close"]');
  });

  // 无痕隔离和划词已核验。无头 CFT 可能同时报告两个窗口聚焦，先结束本场景再测普通来源。
  await bounded(worker.evaluate((id) => chrome.windows.remove(id), privateWindow.id),
    5000, "无痕场景窗口未关闭");
  await waitFor(() => privatePage.isClosed(), "无痕测试标签未释放", 5000);
  privateWindow = null;

  await stage("同址刷新使旧结果失效并允许单页重试", async () => {
    await search("免费额度");
    const original = await article("存储服务计费指南");
    assert(original.block, "首个合成页面没有命中段");
    await one.reload({ waitUntil: "load" });
    await result.waitForFunction((selector) => document.querySelector(selector)?.dataset.status === "failed",
      { timeout: 15000 }, rowSelector(original.id));
    await result.$eval("#unfinished-results", (node) => { node.open = true; });
    await clickReal(result, result, `${rowSelector(original.id)} [data-action="retry-page"]`);
    await result.waitForFunction(({ selector, old }) => {
      const row = document.querySelector(selector);
      const next = row?.querySelector(".result-block")?.dataset.blockId;
      return row?.dataset.status === "complete" && next && next !== old;
    }, { timeout: 15000 }, { selector: rowSelector(original.id), old: original.block });
  });

  await stage("重绘产生歧义时不定位或继续使用旧摘录", async () => {
    const original = await article("存储服务计费指南");
    const selector = rowSelector(original.id);
    await clickReal(result, result, `${selector} [data-role="select-block"]`);
    await one.$eval("#hit-one", (node) => {
      const first = node.cloneNode(true);
      node.replaceWith(first, first.cloneNode(true));
    });
    await clickReal(result, result, `${selector} [data-action="locate"]`);
    await waitFor(() => result.evaluate((selector) =>
      Boolean(document.querySelector("#search-message")?.textContent) ||
      document.querySelector(selector)?.dataset.status === "failed", selector), "歧义定位没有失败提示");
    assert(!await one.evaluate(() => Boolean(document.querySelector('[data-browser-toolbox-ui="full-text-navigation"]'))),
      "歧义内容被错误定位");
  });

  await stage("跨窗口移动、跨地址导航和关闭后旧页不能继续使用", async () => {
    await search("免费额度", "all");
    const oldOne = await article("存储服务计费指南");
    const oldTwo = await article("账单常见问题");
    const twoId = await tabId(two);
    const nextWindow = await worker.evaluate(async () => await chrome.windows.create({ url: "about:blank" }));
    try {
      await worker.evaluate(async ({ id, windowId }) => await chrome.tabs.move(id, { windowId, index: -1 }),
        { id: twoId, windowId: nextWindow.id });
      await result.waitForFunction((selector) => document.querySelector(selector)?.dataset.status === "failed",
        { timeout: 15000 }, rowSelector(oldTwo.id));
      await one.goto(`${fixture.origin}/three.html`, { waitUntil: "load" });
      await result.waitForFunction((selector) => document.querySelector(selector)?.dataset.status === "failed",
        { timeout: 15000 }, rowSelector(oldOne.id));
      await two.close();
      assert(!await result.$(`${rowSelector(oldTwo.id)} [data-action="locate"]`), "关闭的来源仍可定位");
    } finally {
      await worker.evaluate(async (id) => await chrome.windows.remove(id), nextWindow.id).catch(() => {});
    }
  });

  await stage("连续查询不混入旧结果", async () => {
    await multi.evaluate(() => {
      const container = document.createElement("div");
      container.id = "synthetic-lifecycle-bulk";
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < 30000; index++) {
        const node = document.createElement("p");
        node.textContent = `synthetic-lifecycle-${index} LATE_RESULT_TEST`;
        fragment.append(node);
      }
      container.append(fragment);
      document.body.append(container);
    });
    await holdNextTerminal();
    await search("免费额度", "all", false);
    await waitFor(() => worker.evaluate(() => globalThis.__tabFullTextDelayedTest?.held.length > 0),
      "未截获真实旧代次终态回包");
    await result.waitForFunction(() => !document.querySelector("#search-submit").disabled, { timeout: 15000 });
    await search("HTTP 429", "all");
    const state = await result.evaluate(() => ({
      query: document.querySelector("#search-query").value,
      text: document.querySelector("#matched-pages").textContent,
    }));
    assert(state.query === "HTTP 429" && !state.text.includes("免费额度"), "旧查询结果污染新查询");
    assert(await releaseHeld() > 0, "没有释放旧代次真实回包");
    await wait(400);
    assert(await result.$eval("#matched-pages", (node) => node.textContent) === state.text,
      "迟到旧回包污染当前结果");
  });

  await stage("启动中真实停止不派发扫描且后续搜索可用", async () => {
    const resultId = await tabId(result);
    await bounded(worker.evaluate(() => {
      const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
      const original = coordinator.api;
      const probe = { coordinator, original, entered: false, injections: 0, release: null };
      const gate = new Promise((resolve) => { probe.release = resolve; });
      const tabs = Object.create(original.tabs);
      Object.defineProperty(tabs, "query", { value: async (...args) => {
        if (!probe.entered && args[0]?.windowType === "normal") {
          probe.entered = true;
          await gate;
        }
        return await Reflect.apply(original.tabs.query, original.tabs, args);
      } });
      const scripting = Object.create(original.scripting);
      Object.defineProperty(scripting, "executeScript", { value: (...args) => {
        if (args[0]?.files?.includes("content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js")) {
          probe.injections++;
        }
        return Reflect.apply(original.scripting.executeScript, original.scripting, args);
      } });
      const api = Object.create(original);
      Object.defineProperties(api, { tabs: { value: tabs }, scripting: { value: scripting } });
      coordinator.api = api;
      globalThis.__tabFullTextPendingStartProbe = probe;
    }), 5000, "启动屏障未就绪");
    try {
      await search("HTTP 429", "all", false);
      await waitFor(() => worker.evaluate(() => globalThis.__tabFullTextPendingStartProbe?.entered === true),
        "候选枚举未进入启动屏障");
      await result.waitForFunction(() => document.body.dataset.sessionState === "starting" &&
        !document.querySelector("#search-stop").hidden && !document.querySelector("#search-stop").disabled,
      { timeout: 10000 });
      await clickReal(result, result, "#search-stop");
      await result.waitForFunction(() => document.body.dataset.sessionState === "stopped", { timeout: 10000 });
      await bounded(worker.evaluate(() => globalThis.__tabFullTextPendingStartProbe.release()), 5000,
        "候选枚举屏障释放超时");
      await wait(500);
      const state = await bounded(worker.evaluate((id) => {
        const probe = globalThis.__tabFullTextPendingStartProbe;
        const page = probe.coordinator.pages.get(id);
        return { entered: probe.entered, injections: probe.injections,
          pending: Boolean(page?.pendingStart), session: Boolean(page?.session) };
      }, resultId), 5000, "取消后状态检查超时");
      assert(state.entered && state.injections === 0 && !state.pending && !state.session &&
        await result.$eval("#search-results", (node) => !node.querySelector(".result-block")),
      "启动取消后仍有会话、残留结果或扫描派发");
    } finally {
      await bounded(worker.evaluate(() => {
        const probe = globalThis.__tabFullTextPendingStartProbe;
        if (probe) {
          probe.release();
          probe.coordinator.api = probe.original;
        }
        delete globalThis.__tabFullTextPendingStartProbe;
      }), 5000, "启动屏障未恢复");
    }
    await search("HTTP 429", "all");
    const next = await article("多次命中样例");
    assert(next.block && ["complete", "partial"].includes(next.status), "启动取消后新搜索不可用");
  });

  await stage("停止任务后不接受迟到回包", async () => {
    await holdNextTerminal(await tabId(protectedPage));
    await search("额度", "all", false);
    await waitFor(() => worker.evaluate(() => globalThis.__tabFullTextDelayedTest?.held.length > 0),
      "未截获停止前的真实终态回包");
    const completed = await article("接口调用限制");
    assert(completed.status === "complete" && completed.block, "停止前没有完成的可勾选段落");
    await clickReal(result, result, `${rowSelector(completed.id)} [data-role="select-block"]`);
    await result.waitForSelector("#search-stop:not([hidden])", { visible: true, timeout: 8000 });
    await clickReal(result, result, "#search-stop");
    await result.waitForFunction(() => document.body.dataset.sessionState === "stopped", { timeout: 15000 });
    const before = await result.$eval("#search-summary", (node) => node.textContent);
    assert(await releaseHeld() > 0, "没有释放停止前的真实回包");
    await wait(700);
    assert(await result.$eval("#search-summary", (node) => node.textContent) === before &&
      await result.$eval("body", (node) => node.dataset.sessionState) === "stopped", "停止后结果仍在变化");
    assert(await result.$eval("#search-query", (node) => node.value) === "额度" &&
      await result.$eval(`${rowSelector(completed.id)} [data-role="select-block"]`, (node) => node.checked),
    "停止后丢失已完成的查询或勾选");
    await clickReal(result, result, `${rowSelector(completed.id)} [data-action="locate"]`);
    await one.waitForSelector('[data-browser-toolbox-ui="full-text-navigation"]', { timeout: 12000 });
    await clickNavigationControl(one, "return");
    const resultId = await tabId(result);
    await waitFor(() => worker.evaluate(async (id) => (await chrome.tabs.get(id)).active, resultId),
      "原页返回后结果页未激活");
    assert(await result.$eval(`${rowSelector(completed.id)} [data-role="select-block"]`, (node) => node.checked),
      "原页定位返回后丢失勾选");
  });

  await stage("站点禁用和工具、模块及会话暂停阻止读取", async () => {
    for (const [disable, enable] of [
      ["disable-site", "enable-site"], ["disable-module", "enable-module"],
      ["disable-tools", "enable-tools"],
    ]) {
      console.log(`开关步骤：准备 ${disable}`);
      await search("HTTP 429", "all");
      console.log(`开关步骤：关闭 ${disable}`);
      await setSettings(disable);
      if (disable === "disable-site") {
        await waitFor(() => result.evaluate(() => document.body.dataset.sessionState === "disconnected" ||
          !document.querySelector("#matched-pages .result-block")), "站点禁用后旧片段未撤销");
      } else {
        // 全局关闭必须等结果页确认断连，避免异步撤销与下一次启用交错。
        await result.waitForFunction(() => document.body.dataset.sessionState === "disconnected", { timeout: 15000 });
      }
      await setSettings(enable);
      console.log(`开关步骤：恢复 ${enable}`);
      if (await result.$eval("body", (node) => node.dataset.sessionState) === "disconnected") {
        console.log(`开关步骤：重新打开 ${enable}`);
        const old = result;
        result = await openSearch(multi);
        await old.close();
      }
    }
    console.log("开关步骤：准备会话暂停");
    await search("HTTP 429", "all");
    await worker.evaluate(async () =>
      await globalThis.BrowserToolboxSettingsRepositoryInstance.setSessionOverrides({ enabled: false }));
    await result.waitForFunction(() => document.body.dataset.sessionState === "disconnected", { timeout: 15000 });
    await worker.evaluate(async () => await globalThis.BrowserToolboxSettingsRepositoryInstance.clearSessionOverrides());
    if (await result.$eval("body", (node) => node.dataset.sessionState) === "disconnected") {
      console.log("开关步骤：恢复会话并重新打开");
      const old = result;
      result = await openSearch(multi);
      await old.close();
    }
  });

  await stage("真实撤销站点权限后清除结果并禁止继续读取", async () => {
    await search("HTTP 429", "all");
    const id = await tabId(multi);
    console.log("撤权步骤：预开管理和权限核验页");
    const management = await bounded(browser.newPage(), 8000, "无法创建权限管理页");
    const wake = await bounded(browser.newPage(), 8000, "无法创建权限核验页");
    try {
      assert(await setHostAccess("ON_CLICK", management, wake) === false, "站点权限没有实际撤销");
      await waitFor(() => result.evaluate(() => document.body.dataset.sessionState === "disconnected" ||
        !document.querySelector("#matched-pages .result-block")), "撤权后旧片段未撤销", 15000);
      console.log("撤权步骤：验证目标权限复核被拒绝");
      const denial = await bounded(worker.evaluate(async (tabId) => {
        try {
          await globalThis.BrowserToolboxTabFullTextSearchInstance.snapshot(tabId);
          return "ALLOWED";
        } catch (failure) { return failure?.code || "FAILED"; }
      }, id), 8000, "撤权后目标权限复核超时");
      assert(denial === "PERMISSION_DENIED", "撤权后目标权限复核未拒绝读取");
      // 只记录目标扫描器注入次数；代理不读取或保存页面内容。
      await bounded(worker.evaluate((tabId) => {
        const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
        const original = coordinator.api;
        const counter = { count: 0, original, coordinator };
        const scripting = Object.create(original.scripting);
        Object.defineProperty(scripting, "executeScript", { value: (...args) => {
          if (args[0]?.target?.tabId === tabId && args[0]?.files?.includes(
            "content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js")) counter.count++;
          return Reflect.apply(original.scripting.executeScript, original.scripting, args);
        } });
        const api = Object.create(original);
        Object.defineProperty(api, "scripting", { value: scripting });
        coordinator.api = api;
        globalThis.__tabFullTextPermissionProbe = counter;
      }, id), 5000, "撤权注入计数器未就绪");
      try {
        console.log("撤权步骤：重新提交产品搜索");
        await search("HTTP 429", "all");
        const resultId = await tabId(result);
        const observation = await bounded(worker.evaluate(({ id, resultId }) => {
          const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
          const row = coordinator.pages.get(resultId)?.session?.pages.find((item) => item.tabId === id);
          return { injections: globalThis.__tabFullTextPermissionProbe?.count,
            status: row?.status, reason: row?.reason };
        }, { id, resultId }), 5000, "撤权后搜索观察超时");
        assert(observation.injections === 0 && observation.status === "skipped" &&
          observation.reason === "PERMISSION_DENIED", "撤权后搜索未跳过目标或尝试了扫描器注入");
      } finally {
        await bounded(worker.evaluate(() => {
          const probe = globalThis.__tabFullTextPermissionProbe;
          if (probe) probe.coordinator.api = probe.original;
          delete globalThis.__tabFullTextPermissionProbe;
        }), 5000, "撤权注入计数器未清理");
      }
      assert(await setHostAccess("ON_ALL_SITES", management, wake) === true, "站点权限未恢复");
    } finally {
      await bounded(management.close().catch(() => {}), 5000, "权限管理页未关闭");
      await bounded(wake.close().catch(() => {}), 5000, "权限核验页未关闭");
    }
    console.log("撤权步骤：重载合成来源");
    await bounded(one.reload({ waitUntil: "load" }), 10000, "恢复权限后来源重载超时");
    if (await result.$eval("body", (node) => node.dataset.sessionState) === "disconnected") {
      const old = result;
      result = await openSearch(one);
      await old.close();
    }
  });

  await stage("来源关闭后撤销段落和定位", async () => {
    await search("HTTP 429", "all");
    const old = await article("多次命中样例");
    await multi.close();
    await result.waitForFunction((selector) => document.querySelector(selector)?.dataset.status === "failed",
      { timeout: 15000 }, rowSelector(old.id));
    assert(!await result.$(`${rowSelector(old.id)} [data-action="locate"]`), "已关闭来源仍能定位");
  });

  await stage("关闭结果页释放会话且不会自动重建", async () => {
    const id = await tabId(result);
    const before = browser.targets().filter((item) =>
      item.type() === "page" && item.url() === `chrome-extension://${extensionId}/pages/tab_full_text_search.html`).length;
    await result.close();
    await waitFor(() => worker.evaluate((id) =>
      !globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.has(id), id), "关闭结果页后会话未释放");
    await wait(300);
    const after = browser.targets().filter((item) =>
      item.type() === "page" && item.url() === `chrome-extension://${extensionId}/pages/tab_full_text_search.html`).length;
    assert(after === before - 1, "关闭结果页后自动重建了结果页");
    result = await openSearch(one);
  });

  await stage("后台终止后结果断连且不自动恢复", async () => {
    await search("免费额度", "all");
    await bounded(control.goto(`chrome-extension://${extensionId}/pages/options.html`, { waitUntil: "load" }),
      10000, "重启前控制页未就绪");
    const beforeWake = await bounded(control.evaluate(async () => {
      try {
        const result = await chrome.runtime.sendMessage({ handler: "getBrowserInfo" });
        return { ok: true, valid: typeof result?.isFirefox === "boolean" };
      } catch (failure) {
        return { ok: false, invalid: /invalidated/i.test(failure?.message || "") };
      }
    }), 5000, "重启前控制页消息超时");
    assert(beforeWake.ok && beforeWake.valid, "重启前控制页上下文或消息不可用");
    const epoch = await bounded(worker.evaluate(() => {
      const marker = crypto.randomUUID();
      globalThis.__tabFullTextWorkerEpochProbe = marker;
      return { timeOrigin: performance.timeOrigin };
    }), 5000, "旧后台执行上下文检查超时");
    const oldTargetIds = await stopWorker();
    console.log("后台重启：浏览器已确认旧版本停止");
    await result.waitForFunction(() => document.body.dataset.sessionState === "disconnected", { timeout: 15000 });
    assert(await result.$eval("#search-results", (node) => !node.querySelector(".result-block")),
      "后台终止后仍显示旧段落");
    await result.reload({ waitUntil: "load" });
    await result.waitForFunction(() => document.body.dataset.sessionState === "disconnected" ||
      document.body.dataset.sessionState === "idle", { timeout: 15000 });
    assert(await result.$eval("#search-results", (node) => !node.querySelector(".result-block")),
      "结果页刷新后重放了旧结果");
    await control.waitForFunction(() => document.readyState === "complete" && Boolean(chrome.runtime?.id),
      { timeout: 10000 });
    let lastWake = "unknown";
    try {
      await waitFor(async () => {
        try {
          const status = await bounded(control.evaluate(async () => {
            try {
              const response = await chrome.runtime.sendMessage({ handler: "getBrowserInfo" });
              return { kind: response ? "received" : "empty", valid: typeof response?.isFirefox === "boolean" };
            } catch (failure) {
              const message = String(failure?.message || "");
              return { kind: /invalidated/i.test(message) ? "context-invalidated"
                : /receiving end|establish connection/i.test(message) ? "no-receiver" : "message-error", valid: false };
            }
          }), 3000, "后台唤醒超时");
          lastWake = status.kind;
          return status.valid;
        } catch (_) { lastWake = "timeout"; return false; }
      }, "未能通过现有扩展消息唤醒后台", 20000);
    } catch (failure) {
      console.error(`后台唤醒状态：${lastWake}`);
      throw failure;
    }
    const ids = await waitFor(async () => {
      const values = await workerTargetIds();
      return values.length ? values : null;
    }, "终止后没有后台工作线程", 20000);
    worker = await currentWorker();
    const state = await bounded(worker.evaluate(() => ({
      exists: Boolean(globalThis.BrowserToolboxTabFullTextSearchInstance),
      pages: globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.size ?? -1,
      markerPresent: Object.hasOwn(globalThis, "__tabFullTextWorkerEpochProbe"),
      timeOrigin: performance.timeOrigin,
    })), 5000, "新后台会话检查超时");
    assert(state.exists && state.pages === 0 && !state.markerPresent && state.timeOrigin !== epoch.timeOrigin,
      "重启后的后台未获得新执行上下文或未清空旧搜索会话");
    console.log(`后台重启：原生目标${ids.some((id) => !oldTargetIds.includes(id)) ? "已更换" : "被浏览器复用"}，执行上下文已更新`);
    const oldResult = result;
    result = await openSearch(one);
    await oldResult.close();
    await search("免费额度", "all");
    const fresh = await article("接口调用限制");
    assert(fresh.block && ["complete", "partial"].includes(fresh.status), "重启后新搜索不可用");
  });

  assert(blocked.length === 0, `生命周期专项有被拦截请求：${JSON.stringify(blockedKinds)}`);
  console.log(`全文搜索生命周期专项通过 ${checks.length} 组`);
} finally {
  if (privateWindow?.id && worker) {
    try {
      await bounded(worker.evaluate(async (id) => await chrome.windows.remove(id), privateWindow.id), 2000,
        "无痕窗口关闭超时");
    } catch (_) { /* 后台可能已终止，独立配置会随浏览器销毁。 */ }
  }
  if (started) await started.close();
  await fixture.close();
}
