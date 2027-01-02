#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 独立无头浏览器、合成网页和本机请求；不向日志输出选区、查询或 URL。
import * as path from "@std/path";
import {
  assert,
  bounded,
  clickReal,
  focusSource,
  guardPageNetwork,
  keyStroke,
  startIsolatedBrowser,
  waitFor,
  waitNormalMode,
} from "../helpers/tab_full_text_test_helpers.js";
import { waitForContentTheme } from "../helpers/selection_handoff_theme.js";

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../../..");
const fixtureRoot = path.join(root, "tests/fixtures/selection-handoff");
const pages = new Map();
for (const name of ["source", "second", "other"]) {
  pages.set(`/${name}.html`, await Deno.readTextFile(path.join(fixtureRoot, `${name}.html`)));
}
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  const page = pages.get(new URL(request.url).pathname);
  return page == null ? new Response(null, { status: 404 }) : new Response(page, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
});
const origin = `http://127.0.0.1:${server.addr.port}`;
const blocked = [], trusted = [];
let run, browser, worker, base, source, second, result, privateMode = false;
const observe = new WeakMap();

async function stage(name, fn) {
  const begin = performance.now();
  try {
    await bounded(Promise.resolve().then(fn), 90000, "交接阶段超时");
    console.log(`通过 ${name}，耗时 ${Math.round(performance.now() - begin)} 毫秒`);
  } catch (error) {
    console.error(`失败 ${name}`);
    throw error;
  }
}
async function observePage(page) {
  if (!observe.has(page)) observe.set(page, guardPageNetwork(page, origin, blocked));
  await observe.get(page);
}
async function openPage(name) {
  const page = await browser.newPage();
  await observePage(page);
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await page.goto(`${origin}/${name}.html`, { waitUntil: "load" });
  await waitForContentTheme(page);
  return page;
}
async function tabId(page) {
  if (page.url().startsWith(`${base}/`)) {
    return await page.evaluate(async () => (await chrome.tabs.getCurrent())?.id);
  }
  return await worker.evaluate(async (url) => {
    const found = (await chrome.tabs.query({})).filter((tab) => tab.url === url);
    return found.length === 1 ? found[0].id : null;
  }, page.url());
}
async function selectText(selector, realMouse = false) {
  await focusSource(source);
  if (privateMode) {
    const id = await tabId(source);
    await waitFor(
      () =>
        worker.evaluate(async (id) => {
          const tab = await chrome.tabs.get(id), window = await chrome.windows.get(tab.windowId);
          if (!tab.active || !tab.incognito || !window.focused) return false;
          const result = await chrome.scripting.executeScript({
            target: { tabId: id, frameIds: [0] },
            world: "ISOLATED",
            func: () => {
              const host = globalThis.BrowserToolboxRuntimeHostInstance;
              const mode = typeof normalMode === "undefined" ? null : normalMode;
              return document.hasFocus() && !document.hidden && host?.state === "active" &&
                mode?.modeIsActive === true &&
                mode.keyMapping?.[":"]?.command === "BrowserToolbox.openCommandCenter";
            },
          });
          return result[0]?.result === true;
        }, id),
      "无痕来源的真实焦点或键盘运行时未就绪",
      20000,
    );
  } else {
    await waitNormalMode(worker, source, ":", "BrowserToolbox.openCommandCenter");
  }
  await source.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
  const expected = await source.$eval(selector, (element) => element.textContent);
  if (realMouse) {
    const rect = await source.$eval(selector, (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const box = range.getBoundingClientRect();
      return { left: box.left, right: box.right, y: (box.top + box.bottom) / 2 };
    });
    assert(rect.right - rect.left > 4 && rect.y > 0, "真实划词目标不可见");
    await source.mouse.move(rect.left + 1, rect.y);
    await source.mouse.down();
    await source.mouse.move(rect.right - 1, rect.y, { steps: 8 });
    await source.mouse.up();
  } else {
    // 边界样例以真实 Selection/Range 构造，主要短词另外使用真实鼠标拖选。
    await source.$eval(selector, (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
  }
  assert(
    await source.evaluate((value) => getSelection()?.toString() === value, expected),
    "浏览器实际选区不匹配",
  );
  return expected;
}
async function commandPanel(page, query, command) {
  await keyStroke(page, ":");
  const panel = await page.waitForFrame(
    (frame) => frame.url() === `${base}/pages/command_panel_page.html`,
    { timeout: 15000 },
  );
  await panel.waitForFunction(
    () => document.activeElement === document.querySelector("#command-center-search"),
    { timeout: 15000 },
  );
  await page.keyboard.type(query);
  await panel.waitForFunction(
    (name) =>
      document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
        `command:${name}`,
    { timeout: 15000 },
    command,
  );
  return panel;
}
async function openSelection(selector, realMouse = false) {
  const original = await selectText(selector, realMouse);
  await commandPanel(source, "sel", "BrowserToolbox.openSmartSelection");
  await keyStroke(source, "Enter");
  const frame = await source.waitForFrame(
    (item) => item.url() === `${base}/pages/smart_selection_page.html`,
    { timeout: 15000 },
  );
  await frame.waitForSelector('[data-action="copyOriginal"]', { visible: true, timeout: 15000 });
  return { frame, original };
}
async function clickSelection(frame, selector) {
  trusted.length = 0;
  await frame.evaluate(() => {
    if (globalThis.__handoffTrustedInstalled) return;
    globalThis.__handoffTrustedInstalled = true;
    for (const type of ["pointerdown", "pointerup", "click"]) {
      document.addEventListener(type, (event) => {
        if (event.isTrusted) {
          globalThis.__handoffTrustedEvent({
            type,
            action: event.target.closest("button")?.dataset.action || "other",
          });
        }
      }, true);
    }
  });
  await clickReal(source, frame, selector);
  await waitFor(() => trusted.some((event) => event.type === "click"), "浮窗未收到可信点击");
  assert(
    ["pointerdown", "pointerup", "click"].every((type) =>
      trusted.filter((event) =>
        event.type === type && event.action === selector.match(/data-action="([^"]+)"/)?.[1]
      ).length === 1
    ),
    "浮窗动作未收到一次可信按下、释放和点击",
  );
}
async function localAction(frame, original = null) {
  let button = await frame.$('[data-action="localSearch"]');
  if (!button || !await button.isVisible()) {
    const more = await frame.$('[data-action="more"]');
    if (more && await more.isVisible()) {
      await clickSelection(frame, '[data-action="more"]');
      await frame.waitForSelector('[data-action="viewOriginal"]', {
        visible: true,
        timeout: 15000,
      });
      button = await frame.$('[data-action="localSearch"]');
    }
  }
  try {
    await waitFor(
      async () => {
        button = await frame.$('[data-action="localSearch"]');
        return button && await button.isVisible();
      },
      "S10 缺少可用的本地搜索入口；旧版本应安全隐藏",
      5000,
    );
  } catch (error) {
    const visual = await frame.evaluate(() => ({
      blocked: Boolean(document.querySelector(".local-search-blocked")),
      confirm: Boolean(document.querySelector(".local-search-confirm-hint")),
      scope: Boolean(document.querySelector(".local-search-scope")),
      moreView: Boolean(document.querySelector('[data-action="viewOriginal"]')),
    })).catch(() => ({ detached: true }));
    const type = original == null ? null : await worker.evaluate((value) => {
      const core = globalThis.BrowserToolboxSmartSelectionCore;
      return {
        mode: core?.classifyLocalSearch?.(value)?.mode || "unavailable",
        sensitive: core?.isSensitive?.(value) === true,
      };
    }, original);
    console.error(`本地入口状态：${JSON.stringify({ visual, type })}`);
    throw error;
  }
  return button;
}
async function resultPageId(pathname) {
  return await result.$$eval(
    "#matched-pages .result-page",
    (rows, pathname) =>
      rows.find((row) => new URL(row.querySelector(".page-url")?.textContent).pathname === pathname)
        ?.dataset.pageId || null,
    pathname,
  );
}
async function waitCompleted() {
  await result.waitForFunction(() =>
    ["complete", "partial", "stopped"].includes(
      document.querySelector("#search-results")?.dataset.state,
    ), { timeout: 30000 });
}
async function resultState() {
  return await result.evaluate(() => ({
    query: document.querySelector("#search-query")?.value,
    scope: document.querySelector("#search-scope")?.value,
    checked: [...document.querySelectorAll('[data-role="select-block"]:checked')].map((item) =>
      item.dataset.blockId
    ).sort(),
    paths: [...document.querySelectorAll("#matched-pages .result-page .page-url")].map((item) =>
      new URL(item.textContent).pathname
    ).sort(),
  }));
}
async function navigateReturn(page, matchSelector) {
  const id = await tabId(page);
  const inspect = async (install = false) =>
    await worker.evaluate(async ({ id, install, matchSelector }) => {
      const response = await chrome.scripting.executeScript({
        target: { tabId: id, frameIds: [0] },
        world: "ISOLATED",
        args: [install, matchSelector],
        func: (install, matchSelector) => {
          const host = document.querySelector('[data-browser-toolbox-ui="full-text-navigation"]');
          const shadow = host && chrome.dom.openOrClosedShadowRoot(host);
          const button = shadow?.querySelector('[data-action="return"]');
          if (install && shadow && !shadow.__handoffPointerInstalled) {
            shadow.__handoffPointerInstalled = true;
            shadow.addEventListener("pointermove", (event) => {
              if (event.isTrusted) {
                globalThis.__handoffNavigationHit = event.target?.dataset.action;
              }
            }, true);
          }
          const box = button?.getBoundingClientRect();
          const mark = shadow?.querySelector('[aria-hidden="true"] > div')?.getBoundingClientRect();
          const text = document.querySelector(matchSelector)?.firstChild;
          const offset = text?.textContent?.indexOf("免费额度") ?? -1;
          let expected = null;
          if (text?.nodeType === Node.TEXT_NODE && offset >= 0) {
            const range = document.createRange();
            range.setStart(text, offset);
            range.setEnd(text, offset + "免费额度".length);
            expected = range.getBoundingClientRect();
          }
          return {
            highlighted: !!mark && !!expected && mark.right > expected.left &&
              mark.left < expected.right && mark.bottom > expected.top &&
              mark.top < expected.bottom,
            hit: globalThis.__handoffNavigationHit === "return",
            enabled: !!button && !button.disabled,
            box: box && { x: box.x + box.width / 2, y: box.y + box.height / 2 },
          };
        },
      });
      return response[0]?.result;
    }, { id, install, matchSelector });
  const state = await waitFor(async () => {
    const item = await inspect(true);
    return item?.highlighted && item?.enabled && item.box ? item : null;
  }, "原页未显示有效定位和返回控件");
  await page.mouse.move(Math.max(1, state.box.x - 10), Math.max(1, state.box.y - 10));
  await page.mouse.move(state.box.x, state.box.y, { steps: 4 });
  await waitFor(async () => (await inspect())?.hit, "返回控件未收到真实指针");
  await page.mouse.down();
  await page.mouse.up();
  await result.waitForFunction(() => document.hasFocus() && !document.hidden, { timeout: 15000 })
    .catch((cause) => {
      throw new Error("从原页返回后，搜索结果页未同时获得焦点并可见", { cause });
    });
}
async function openDraft(expected) {
  const before = new Set(browser.targets());
  await clickReal(result, result, '[data-action="open-draft"]');
  const target = await browser.waitForTarget((item) => {
    if (before.has(item) || item.type() !== "page") return false;
    const url = new URL(item.url());
    return `${url.protocol}//${url.host}` === base && url.pathname === "/pages/tools/index.html" &&
      url.searchParams.get("tool") === "page.markdown" &&
      url.searchParams.get("source") === "fullTextDraft";
  }, { timeout: 15000 }).catch((cause) => {
    throw new Error("新建手工稿后未找到对应的扩展标签页", { cause });
  });
  const draft = await target.page();
  await observePage(draft);
  await draft.waitForFunction(
    (value) => document.querySelector("#markdown-source")?.value === value,
    { timeout: 15000 },
    expected,
  ).catch((cause) => {
    throw new Error("手工稿已打开，但正文未与摘录预览完全一致", { cause });
  });
  return draft;
}
async function sendExisting(selector, realMouse = false, confirm = false) {
  const selected = await openSelection(selector, realMouse);
  await localAction(selected.frame, selected.original);
  if (confirm) {
    assert(
      await selected.frame.$eval(
        ".local-search-original .preview.summary",
        (node, value) => node.textContent === value,
        selected.original,
      ) && await selected.frame.$(".local-search-confirm-hint"),
      "确认型交接未先展示完整原始选区及手动提交提示",
    );
  }
  await clickSelection(selected.frame, '[data-action="localSearch"]');
  return selected.original;
}
async function replaceQuery(value) {
  const length = await result.$eval("#search-query", (input) => input.value.length);
  await clickReal(result, result, "#search-query");
  await result.keyboard.press("End");
  for (let index = 0; index < length; index++) await result.keyboard.press("Backspace");
  assert(
    await result.$eval("#search-query", (input) => input.value === ""),
    "真实键盘未清空搜索词",
  );
  await result.keyboard.type(value);
  assert(
    await result.$eval("#search-query", (input, expected) => input.value === expected, value),
    "真实键盘输入未到达搜索框",
  );
}
async function setSearch(query, scope) {
  await result.bringToFront();
  await replaceQuery(query);
  await result.select("#search-scope", scope);
  assert(
    await result.$eval("#search-scope", (item, value) => item.value === value, scope),
    "搜索范围未生效",
  );
  await clickReal(result, result, "#search-submit");
  const replace = await result.$('[data-action="confirm-replace"]');
  if (replace && await replace.isVisible()) {
    await clickReal(result, result, '[data-action="confirm-replace"]');
  }
  await waitCompleted();
}
async function offerState() {
  await result.waitForFunction(
    () =>
      document.querySelector("#handoff-offer")?.dataset.state === "offered" &&
      !document.querySelector("#handoff-offer")?.hidden,
    { timeout: 20000 },
  );
}
try {
  run = await startIsolatedBrowser(server.addr.port);
  browser = run.browser;
  const service = await browser.waitForTarget((item) =>
    item.type() === "service_worker" &&
    item.url().endsWith("/background_scripts/main.js"), { timeout: 20000 });
  worker = await service.worker();
  base = `chrome-extension://${new URL(service.url()).hostname}`;
  const monitor = await service.createCDPSession();
  await monitor.send("Network.enable");
  await monitor.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
  monitor.on("Network.requestWillBeSent", ({ request }) => {
    if (/^https?:/.test(request.url)) blocked.push(true);
  });
  await worker.evaluate(async (origin) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const current = await writer.read();
    const toolbox = structuredClone(current.toolboxSource.value);
    toolbox.general.language = "zh_CN";
    await writer.commit({ toolbox, baseline: { toolbox: current.toolboxSource.value } });
    globalThis.__handoffTestScans = 0;
    globalThis.__handoffTestExternalSearch = 0;
    globalThis.__handoffTestRequests = 0;
    globalThis.__handoffTestExternalTabs = 0;
    globalThis.__handoffTestOpenResults = [];
    const inspectUrl = (url) => {
      if (/^https?:/i.test(url || "") && !url.startsWith(`${origin}/`)) {
        globalThis.__handoffTestExternalTabs++;
      }
    };
    chrome.tabs.onCreated.addListener((tab) => inspectUrl(tab.url || tab.pendingUrl));
    chrome.tabs.onUpdated.addListener((_id, change) => inspectUrl(change.url));
    const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
    if (typeof coordinator?.openSelection === "function") {
      const original = coordinator.openSelection;
      coordinator.openSelection = async function (...args) {
        globalThis.__handoffTestRequests++;
        const result = await original.apply(this, args);
        globalThis.__handoffTestOpenResults.push(result);
        return result;
      };
    }
    const execute = chrome.scripting.executeScript;
    chrome.scripting.executeScript = function (details, ...args) {
      if (details?.files?.includes("content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js")) {
        globalThis.__handoffTestScans++;
      }
      return execute.call(this, details, ...args);
    };
    // 仅作为安全保险拦截外部搜索，任何调用都会让专项失败。
    chrome.search.query = function () {
      globalThis.__handoffTestExternalSearch++;
      throw new Error("TEST_BLOCKED");
    };
  }, origin);
  for (const page of await browser.pages()) {
    if (page.url().includes("/pages/onboarding.html")) await page.close();
  }
  browser.on("targetcreated", (target) => {
    if (target.type() !== "page") return;
    target.page().then((page) => page && observePage(page)).catch(() => {});
  });
  source = await openPage("source");
  await source.exposeFunction("__handoffTrustedEvent", (event) => trusted.push(event));
  second = await openPage("second");
  const otherTarget = browser.waitForTarget((item) => item.url() === `${origin}/other.html`, {
    timeout: 15000,
  });
  const otherWindow = await worker.evaluate(
    (url) => chrome.windows.create({ url, type: "normal", focused: false }),
    `${origin}/other.html`,
  );
  const other = await (await otherTarget).page();
  await observePage(other);
  await other.waitForFunction(() => document.readyState === "complete", { timeout: 15000 });
  const [sourceId, otherId] = await Promise.all([tabId(source), tabId(other)]);
  assert(
    Number.isInteger(otherWindow.id) &&
      await worker.evaluate(async ({ sourceId, otherId, windowId }) => {
        const [one, two] = await Promise.all([chrome.tabs.get(sourceId), chrome.tabs.get(otherId)]);
        return one.windowId !== two.windowId && two.windowId === windowId &&
          two.incognito === false &&
          two.status === "complete";
      }, { sourceId, otherId, windowId: otherWindow.id }),
    "另一普通窗口没有独立合成来源",
  );

  await stage("S10/F11 真实划词、原文与来源窗口交接", async () => {
    const scansBefore = await worker.evaluate(() => globalThis.__handoffTestScans);
    const { frame, original } = await openSelection("#short", true);
    assert(original === "免费额度", "真实鼠标划词未选择预期的合成短语");
    await localAction(frame, original);
    assert(
      await frame.$eval(
        ".local-search-original .preview",
        (node, value) => node.textContent.includes(value),
        original,
      ) &&
        await frame.$eval(".local-search-scope", (node) =>
          node.textContent.includes("当前窗口") &&
          node.textContent.includes("本地")),
      "搜索前未显示原词与当前窗口本地范围",
    );
    assert(
      await worker.evaluate(() => globalThis.__handoffTestScans) === scansBefore,
      "用户点击交接之前扫描了网页",
    );
    const before = new Set(browser.targets());
    await clickSelection(frame, '[data-action="localSearch"]');
    let target;
    try {
      target = await browser.waitForTarget(
        (item) =>
          !before.has(item) && item.type() === "page" &&
          item.url() === `${base}/pages/tab_full_text_search.html`,
        { timeout: 20000 },
      );
    } catch (error) {
      const diagnostics = await worker.evaluate(async () => ({
        requests: globalThis.__handoffTestRequests,
        openResults: globalThis.__handoffTestOpenResults,
        tabs: (await chrome.tabs.query({})).map((tab) => ({
          id: tab.id,
          url: tab.url,
          active: tab.active,
          windowId: tab.windowId,
        })),
      })).catch(() => null);
      const targets = browser.targets().map((item) => `${item.type()} ${item.url()}`);
      throw new Error(
        `交接后未出现全文搜索结果页：${JSON.stringify({ targets, diagnostics })}`,
        { cause: error },
      );
    }
    result = await target.page();
    await observePage(result);
    await result.waitForFunction(
      () =>
        document.querySelector("#search-query")?.value === "免费额度" &&
        document.querySelector("#search-scope")?.value === "current",
      { timeout: 20000 },
    );
    await waitCompleted();
    assert(
      await worker.evaluate(() => globalThis.__handoffTestRequests) === 1,
      "真实交接未恰好发送一次请求",
    );
    const state = await resultState();
    assert(
      state.paths.length === 2 && state.paths.includes("/source.html") &&
        state.paths.includes("/second.html") &&
        !state.paths.includes("/other.html"),
      "划词搜索未严格限制在来源窗口",
    );
    const ids = await Promise.all([tabId(source), tabId(result)]);
    assert(
      await worker.evaluate(
        async ([a, b]) =>
          (await chrome.tabs.get(a)).windowId === (await chrome.tabs.get(b)).windowId,
        ids,
      ),
      "结果页未绑定来源窗口",
    );
  });

  await stage("F11 核对两处原文、返回、摘录与新手工稿", async () => {
    for (const [name, page] of [["source", source], ["second", second]]) {
      const id = await resultPageId(`/${name}.html`);
      assert(id, "结果未包含预期来源");
      await clickReal(result, result, `.result-page[data-page-id="${id}"] [data-action="locate"]`);
      await navigateReturn(page, name === "source" ? "#short" : "#match");
      await clickReal(
        result,
        result,
        `.result-page[data-page-id="${id}"] [data-role="select-block"]`,
      );
    }
    assert((await resultState()).checked.length === 2, "未真实勾选两个来源段落");
    await clickReal(result, result, "#preview-excerpts");
    await result.waitForFunction(() =>
      document.querySelector("#extract-dialog")?.open &&
      Boolean(document.querySelector("#extract-content")?.value), { timeout: 20000 });
    const preview = await result.$eval("#extract-content", (input) => input.value);
    assert(
      preview.includes("合成来源甲") && preview.includes("合成来源乙") &&
        preview.split("免费额度").length === 3,
      "摘录正文或两个来源不匹配",
    );
    const oldDraft = await openDraft(preview);
    await clickReal(oldDraft, oldDraft, "#markdown-source");
    await oldDraft.keyboard.type("-edited");
    const edited = await oldDraft.$eval("#markdown-source", (input) => input.value);
    await result.bringToFront();
    await waitFor(
      async () => !await result.$eval('[data-action="open-draft"]', (button) => button.disabled),
      "手工稿回执未到达",
    );
    const newDraft = await openDraft(preview);
    assert(
      await oldDraft.$eval("#markdown-source", (input, value) => input.value === value, edited),
      "新手工稿覆盖已有稿",
    );
    await newDraft.close();
    await oldDraft.close();
    await result.bringToFront();
    await clickReal(result, result, '[data-action="close-extract"]');
  });

  await stage("F11 已勾选结果保留或确认替换", async () => {
    const before = await resultState();
    assert(before.checked.length === 2, "冲突样例没有保留两段勾选");
    const scans = await worker.evaluate(() => globalThis.__handoffTestScans);
    await sendExisting("#alternate");
    await offerState();
    assert(
      JSON.stringify(await resultState()) === JSON.stringify(before),
      "新词静默更改已有搜索结果",
    );
    await clickReal(result, result, '[data-action="keep-handoff"]');
    await waitFor(
      () =>
        result.$eval("#handoff-offer", (node) => node.hidden || node.dataset.state !== "offered"),
      "保留结果未完成",
    );
    assert(
      JSON.stringify(await resultState()) === JSON.stringify(before) &&
        await worker.evaluate(() => globalThis.__handoffTestScans) === scans,
      "选择保留后结果、勾选或扫描代次变化",
    );
    await sendExisting("#alternate");
    await offerState();
    await clickReal(result, result, '[data-action="accept-handoff"]');
    await result.waitForFunction(
      () =>
        document.querySelector("#search-query")?.value === "账单摘要" &&
        document.querySelector("#search-scope")?.value === "current",
      { timeout: 20000 },
    );
    await waitCompleted();
    assert((await resultState()).checked.length === 0, "明确替换后旧勾选没有清理");
  });

  await stage("F11 已有全部窗口搜索不会继承范围", async () => {
    await setSearch("免费额度", "all");
    assert((await resultState()).paths.includes("/other.html"), "全部窗口对照未包含第二窗口");
    await sendExisting("#short", true);
    await result.waitForFunction(
      () =>
        document.querySelector("#search-query")?.value === "免费额度" &&
        document.querySelector("#search-scope")?.value === "current",
      { timeout: 20000 },
    );
    await waitCompleted();
    const state = await resultState();
    assert(
      state.paths.length === 2 && state.paths.includes("/source.html") &&
        state.paths.includes("/second.html") &&
        !state.paths.includes("/other.html"),
      "复用结果页时沿用了全部窗口范围",
    );
  });

  await stage("F11 已有指定标签搜索不会继承范围", async () => {
    await focusSource(source);
    await waitNormalMode(worker, source, ":", "BrowserToolbox.openCommandCenter");
    const before = new Set(browser.targets());
    await commandPanel(source, "Show tab list", "BrowserToolbox.showTabList");
    await keyStroke(source, "Enter");
    const target = await browser.waitForTarget(
      (item) =>
        !before.has(item) && item.type() === "page" &&
        item.url() === `${base}/pages/tab_list.html`,
      { timeout: 15000 },
    );
    const list = await target.page();
    await list.setViewport({ width: 1440, height: 1100 });
    await observePage(list);
    const sourceId = await tabId(source);
    await clickReal(list, list, `#tabs input[data-tab-id="${sourceId}"]`);
    assert(await list.$$eval("#selected-tabs > li", (rows, id) =>
      rows.length === 1 && Number(rows[0].querySelector("button[data-remove-tab-id]")?.dataset.removeTabId) === id &&
      rows[0].querySelector("strong")?.textContent.trim().length > 0, sourceId),
    "指定范围的已选清单应展示唯一来源的真实条目。");
    await clickReal(list, list, "#search-selected-tabs");
    await result.waitForFunction(() => !document.querySelector("#selection-offer")?.hidden, {
      timeout: 15000,
    });
    await clickReal(result, result, '[data-action="accept-selection"]');
    await result.waitForFunction(
      () => document.querySelector("#search-scope")?.value === "selected",
      { timeout: 15000 },
    );
    await clickReal(result, result, "#search-submit");
    await waitFor(
      async () => {
        const state = await resultState();
        return state.paths.length === 1 && state.paths[0] === "/source.html";
      },
      "指定标签对照未限制为一个来源",
      30000,
    );
    await list.close();
    await sendExisting("#short", true);
    await result.waitForFunction(
      () =>
        document.querySelector("#search-query")?.value === "免费额度" &&
        document.querySelector("#search-scope")?.value === "current",
      { timeout: 20000 },
    );
    await waitFor(
      async () => {
        const state = await resultState();
        return state.paths.length === 2 && state.paths.includes("/source.html") &&
          state.paths.includes("/second.html") && !state.paths.includes("/other.html");
      },
      "划词交接沿用了原有指定标签范围",
      30000,
    );
  });

  await stage("F11 搜索中保留或替换并忽略迟到结果", async () => {
    const id = await tabId(result);
    const release = () =>
      worker.evaluate(() => {
        const state = globalThis.__handoffDelayedTerminal;
        if (!state) return 0;
        state.coordinator.scannerMessage = state.original;
        const pending = state.held.splice(0);
        delete globalThis.__handoffDelayedTerminal;
        for (const dispatch of pending) dispatch();
        return pending.length;
      });
    async function beginHeldSearch() {
      await result.bringToFront();
      await replaceQuery("免费额度");
      await result.select("#search-scope", "current");
      await worker.evaluate((id) => {
        const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
        const page = coordinator.pages.get(id), original = coordinator.scannerMessage;
        const state = { coordinator, original, generation: page.generation + 1, held: [] };
        coordinator.scannerMessage = function (session, row, port, attempt, message) {
          if (
            session.generation === state.generation &&
            (message?.action === "pageResult" || message?.type === "pageResult")
          ) {
            state.held.push(() => original.call(this, session, row, port, attempt, message));
            return;
          }
          return original.call(this, session, row, port, attempt, message);
        };
        globalThis.__handoffDelayedTerminal = state;
      }, id);
      await clickReal(result, result, "#search-submit");
      await waitFor(
        () => worker.evaluate(() => globalThis.__handoffDelayedTerminal?.held.length > 0),
        "未拦住实际扫描终态",
        20000,
      );
      const before = await worker.evaluate((id) => {
        const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
        return { session: page?.session?.id, generation: page?.generation };
      }, id);
      assert(before.session, "搜索中对照没有有效会话");
      return before;
    }
    try {
      const retained = await beginHeldSearch();
      await sendExisting("#alternate");
      await offerState();
      await clickReal(result, result, '[data-action="keep-handoff"]');
      assert(
        await worker.evaluate(({ id, before }) => {
          const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
          return page?.session?.id === before.session && page?.generation === before.generation;
        }, { id, before: retained }),
        "搜索中选择保留却取消了原会话",
      );
      assert(await release() > 0, "没有释放实际保留搜索的终态");
      await waitCompleted();
      const replaced = await beginHeldSearch();
      await sendExisting("#alternate");
      await offerState();
      await clickReal(result, result, '[data-action="accept-handoff"]');
      await result.waitForFunction(
        () => document.querySelector("#search-query")?.value === "账单摘要",
        { timeout: 20000 },
      );
      await waitFor(
        () =>
          worker.evaluate(({ id, before }) => {
            const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
            return !!page?.session && page.session.id !== before.session &&
              page.generation > before.generation;
          }, { id, before: replaced }),
        "确认替换后未建立新的搜索代次",
        20000,
      );
      assert(await release() > 0, "没有释放实际旧代次的迟到结果");
      await waitFor(
        async () => {
          const state = await resultState();
          return state.query === "账单摘要" && state.scope === "current" &&
            state.paths.length === 1 &&
            state.paths[0] === "/source.html";
        },
        "旧代次迟到结果污染了新搜索",
        20000,
      );
      await waitCompleted();
    } finally {
      await release().catch(() => {});
    }
  });

  await stage("F11 多行 JSON 与网址仅预填原文", async () => {
    let scans = await worker.evaluate(() => globalThis.__handoffTestScans);
    const json = await sendExisting("#json", false, true);
    await result.waitForFunction(
      (value) =>
        document.querySelector("#search-query")?.value === value &&
        !document.querySelector("#handoff-rules")?.hidden,
      { timeout: 20000 },
      json.trim(),
    );
    assert(
      await worker.evaluate(() => globalThis.__handoffTestScans) === scans,
      "多行 JSON 未经提交自动扫描",
    );
    scans = await worker.evaluate(() => globalThis.__handoffTestScans);
    const url = await sendExisting("#url", false, true);
    const incoming = await waitFor(
      () =>
        result.evaluate((value) => {
          const offer = document.querySelector("#handoff-offer");
          if (offer && !offer.hidden && offer.dataset.state === "offered") return "offered";
          return document.querySelector("#search-query")?.value === value ? "received" : null;
        }, url.trim()),
      "网址预填未收到交接",
      20000,
    );
    if (incoming === "offered") {
      await clickReal(result, result, '[data-action="accept-handoff"]');
    }
    await result.waitForFunction(
      (value) =>
        document.querySelector("#search-query")?.value === value &&
        !document.querySelector("#handoff-rules")?.hidden,
      { timeout: 20000 },
      url.trim(),
    );
    assert(
      await worker.evaluate(() => globalThis.__handoffTestScans) === scans,
      "网址原文未经提交自动扫描",
    );
  });

  await stage("F11 查询与正文不写浏览器持久位置", async () => {
    const resultId = await tabId(result);
    const previousGeneration = await worker.evaluate(
      (id) => globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id)?.generation,
      resultId,
    );
    const marker = await sendExisting("#sentinel");
    const incoming = await waitFor(
      () =>
        result.evaluate((value) => {
          const offer = document.querySelector("#handoff-offer");
          if (offer && !offer.hidden && offer.dataset.state === "offered") return "offered";
          return document.querySelector("#search-query")?.value === value ? "received" : null;
        }, marker.trim()),
      "哨兵交接未到达",
      20000,
    );
    if (incoming === "offered") await clickReal(result, result, '[data-action="accept-handoff"]');
    await result.waitForFunction(
      (value) => document.querySelector("#search-query")?.value === value,
      { timeout: 20000 },
      marker.trim(),
    );
    await waitFor(
      () =>
        worker.evaluate(({ id, generation }) => {
          const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
          return !!page?.session && page.generation > generation;
        }, { id: resultId, generation: previousGeneration }),
      "哨兵没有真实进入新搜索代次",
      20000,
    );
    await waitCompleted();
    const leak = await worker.evaluate(async (value) => {
      const [sync, local, session, tabs, history] = await Promise.all([
        chrome.storage.sync.get(null),
        chrome.storage.local.get(null),
        chrome.storage.session.get(null),
        chrome.tabs.query({}),
        chrome.history.search({ text: value, maxResults: 100, startTime: 0 }),
      ]);
      return {
        sync: JSON.stringify(sync).includes(value),
        local: JSON.stringify(local).includes(value),
        session: JSON.stringify(session).includes(value),
        address: tabs.some((tab) => tab.url?.includes(value)),
        history: history.some((item) => item.url?.includes(value) || item.title?.includes(value)),
      };
    }, marker.trim());
    assert(
      Object.values(leak).every((value) => value === false),
      `合成交接词意外持久化：${JSON.stringify(leak)}`,
    );
  });

  await stage("S10 超限与敏感内容不发送", async () => {
    await source.$eval("#long", (node) => node.textContent = "S".repeat(513));
    for (const selector of ["#long", "#sensitive", "#blank"]) {
      const requests = await worker.evaluate(() => globalThis.__handoffTestRequests);
      const { frame } = await openSelection(selector);
      await frame.waitForSelector(".local-search-blocked", { visible: true, timeout: 15000 });
      assert(
        !await frame.$('[data-action="localSearch"]') &&
          await worker.evaluate(() => globalThis.__handoffTestRequests) === requests,
        "超限或敏感内容出现可发送入口",
      );
      await keyStroke(source, "Escape");
    }
  });

  await stage("S10 搜索关闭时隐藏交接并保留划词复制", async () => {
    const setEnabled = (enabled) =>
      worker.evaluate(async (enabled) => {
        const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
        const current = await writer.read(), toolbox = structuredClone(current.toolboxSource.value);
        toolbox.tools.tabFullTextSearch.enabled = enabled;
        await writer.commit({ toolbox, baseline: { toolbox: current.toolboxSource.value } });
      }, enabled);
    await setEnabled(false);
    try {
      await source.reload({ waitUntil: "load" });
      await waitForContentTheme(source);
      const requests = await worker.evaluate(() => globalThis.__handoffTestRequests);
      const { frame, original } = await openSelection("#short", true);
      assert(
        !await frame.$('[data-action="localSearch"]') && !await frame.$(".local-search-blocked"),
        "全文搜索关闭后仍显示交接或无效提示",
      );
      await clickSelection(frame, '[data-action="more"]');
      await frame.waitForSelector('[data-action="viewOriginal"]', {
        visible: true,
        timeout: 15000,
      });
      assert(!await frame.$('[data-action="localSearch"]'), "全文搜索关闭后更多菜单仍可交接");
      await clickSelection(frame, '[data-action="back"]');
      await frame.waitForSelector('[data-action="copyOriginal"]', {
        visible: true,
        timeout: 15000,
      });
      let copied = false;
      await source.exposeFunction("__handoffClipboardResult", (matched) => copied = matched);
      await frame.evaluate((expected) => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (value) => globalThis.__handoffClipboardResult(value === expected),
          },
        });
      }, original);
      await clickSelection(frame, '[data-action="copyOriginal"]');
      await waitFor(() => copied, "搜索关闭后划词原文复制替身未收到正确内容");
      assert(
        await worker.evaluate(() => globalThis.__handoffTestRequests) === requests,
        "全文搜索关闭时仍发送交接",
      );
    } finally {
      await setEnabled(true);
    }
  });

  await stage("S10 重新启用后建立新的受控结果页", async () => {
    const stale = result, staleId = await tabId(stale);
    await waitFor(() =>
      worker.evaluate((id) => {
        const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
        return !page || !page.alive;
      }, staleId), "关闭全文搜索后旧结果授权未释放");
    const before = new Set(browser.targets());
    await sendExisting("#short", true);
    const target = await browser.waitForTarget(
      (item) =>
        !before.has(item) && item.type() === "page" &&
        item.url() === `${base}/pages/tab_full_text_search.html`,
      { timeout: 20000 },
    );
    result = await target.page();
    await observePage(result);
    await result.waitForFunction(
      () =>
        document.querySelector("#search-query")?.value === "免费额度" &&
        document.querySelector("#search-scope")?.value === "current",
      { timeout: 20000 },
    );
    const id = await tabId(result);
    assert(Number.isInteger(id) && id !== staleId, "重新启用后没有新建结果标签");
    await waitFor(
      () =>
        worker.evaluate((id) => {
          const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
          return !!page?.alive && !!page.port && !!page.documentId;
        }, id),
      "新结果页的端口或文档尚未获得授权",
      20000,
    );
    await waitCompleted();
    await stale.close();
  });

  let currentLanguage = null;
  await stage("S10 五语文案与真实键盘交接", async () => {
    const languages = [["zh_CN", "zh-CN"], ["zh_TW", "zh-TW"], ["en", "en"], ["ja", "ja"], [
      "es",
      "es",
    ]];
    for (const [language, expectedLang] of languages) {
      currentLanguage = language;
      await worker.evaluate(async (language) => {
        const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
        const current = await writer.read(), toolbox = structuredClone(current.toolboxSource.value);
        toolbox.general.language = language;
        await writer.commit({ toolbox, baseline: { toolbox: current.toolboxSource.value } });
      }, language);
      await source.reload({ waitUntil: "load" });
      await waitForContentTheme(source);
      const { frame, original } = await openSelection("#short", true);
      await localAction(frame, original);
      await frame.waitForFunction((lang) => document.documentElement.lang === lang, {
        timeout: 15000,
      }, expectedLang);
      const text = await frame.evaluate(() => ({
        action: document.querySelector('[data-action="localSearch"]')?.textContent,
        expectedAction: BrowserToolboxI18n.message("smartSelectionLocalSearch"),
        scope: document.querySelector(".local-search-scope")?.textContent,
        expectedScope: BrowserToolboxI18n.message("smartSelectionLocalScope"),
      }));
      assert(
        text.action && text.action === text.expectedAction && text.scope === text.expectedScope &&
          text.action !== "smartSelectionLocalSearch",
        "语言或当前窗口提示未正确本地化",
      );
      if (language === "en") {
        let focused = false;
        for (let count = 0; count < 12; count++) {
          focused = await frame.evaluate(() =>
            document.activeElement?.dataset.action === "localSearch"
          );
          if (focused) break;
          await keyStroke(source, "Tab");
        }
        assert(focused, "真实 Tab 无法到达本地搜索按钮");
        await frame.evaluate(() =>
          document.addEventListener("keydown", (event) => {
            if (
              event.isTrusted && event.key === "Enter" &&
              event.target?.dataset.action === "localSearch"
            ) {
              globalThis.__handoffTrustedEvent({ type: "keyboard", action: "localSearch" });
            }
          }, true)
        );
        trusted.length = 0;
        const requests = await worker.evaluate(() => globalThis.__handoffTestRequests);
        await keyStroke(source, "Enter");
        await waitFor(
          () =>
            trusted.some((event) => event.type === "keyboard" && event.action === "localSearch"),
          "交接按钮未收到可信键盘事件",
        );
        await waitFor(
          () =>
            worker.evaluate((before) => globalThis.__handoffTestRequests === before + 1, requests),
          "真实键盘未发送一次交接",
        );
        const arrival = await waitFor(
          () =>
            result.evaluate(() => {
              const offer = document.querySelector("#handoff-offer");
              if (offer && !offer.hidden && offer.dataset.state === "offered") return "offered";
              return document.querySelector("#search-query")?.value === "免费额度"
                ? "received"
                : null;
            }),
          "键盘交接既未接收也未提示冲突",
          20000,
        );
        if (arrival === "offered") {
          await clickReal(result, result, '[data-action="accept-handoff"]');
        }
        await result.waitForFunction(
          () =>
            document.querySelector("#search-query")?.value === "免费额度" &&
            document.querySelector("#search-scope")?.value === "current",
          { timeout: 20000 },
        );
        await waitCompleted();
      } else {
        await keyStroke(source, "Escape");
      }
    }
  }).catch((error) => {
    console.error(`五语阶段失败语言：${currentLanguage ?? "未开始"}`);
    throw error;
  });

  await stage("S10 无痕环境不暴露跨窗搜索", async () => {
    const normal = { browser, worker, base, source };
    let isolated;
    try {
      isolated = await startIsolatedBrowser(server.addr.port);
      browser = isolated.browser;
      const service = await browser.waitForTarget((item) =>
        item.type() === "service_worker" &&
        item.url().endsWith("/background_scripts/main.js"), { timeout: 20000 });
      const extensionId = new URL(service.url()).hostname;
      base = `chrome-extension://${extensionId}`;
      const management = await browser.newPage();
      await management.goto(`chrome://extensions/?id=${extensionId}`, { waitUntil: "load" });
      const devMode = await management.waitForSelector("pierce/#devMode", { timeout: 15000 });
      if (!await devMode.evaluate((toggle) => toggle.checked)) await devMode.click();
      const row = await management.waitForSelector("pierce/#allow-incognito", { timeout: 15000 });
      await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
      const toggle = await row.evaluate((element) => {
        const node = element.shadowRoot.querySelector("cr-toggle"),
          rect = node.getBoundingClientRect();
        return { checked: node.checked, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      if (!toggle.checked) await management.mouse.click(toggle.x, toggle.y);
      await waitFor(
        () => row.evaluate((element) => element.shadowRoot.querySelector("cr-toggle").checked),
        "隔离扩展的无痕开关未启用",
        20000,
      );
      const wake = await browser.newPage();
      await waitFor(
        async () => {
          try {
            await wake.goto(`${base}/pages/options.html`, {
              waitUntil: "domcontentloaded",
              timeout: 2000,
            });
            return true;
          } catch (_) {
            return false;
          }
        },
        "无痕扩展重载后未恢复",
        20000,
      );
      await waitFor(
        async () => {
          try {
            return Boolean(
              await wake.evaluate(() => chrome.runtime.sendMessage({ handler: "getBrowserInfo" })),
            );
          } catch (_) {
            return false;
          }
        },
        "无痕扩展后台未唤醒",
        20000,
      );
      worker = await waitFor(
        async () => {
          const candidates = browser.targets().filter((target) =>
            target.type() === "service_worker" &&
            target.url() === `${base}/background_scripts/main.js`
          );
          const resolved = await Promise.all(candidates.map(async (target) => {
            try {
              const candidate = await bounded(target.worker(), 1500, "后台目标不可读");
              return await bounded(
                  candidate.evaluate(() =>
                    Boolean(globalThis.BrowserToolboxTabFullTextSearchInstance)
                  ),
                  1500,
                  "后台状态不可读",
                )
                ? candidate
                : null;
            } catch (_) {
              return null;
            }
          }));
          return resolved.find(Boolean) || null;
        },
        "无痕扩展新后台不可用",
        20000,
      );
      await worker.evaluate(() => {
        const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
        globalThis.__handoffPrivateRequests = 0;
        globalThis.__handoffPrivateExternal = 0;
        const original = coordinator.openSelection;
        coordinator.openSelection = async function (...args) {
          globalThis.__handoffPrivateRequests++;
          return await original.apply(this, args);
        };
        chrome.search.query = function () {
          globalThis.__handoffPrivateExternal++;
          throw new Error("TEST_BLOCKED");
        };
      });
      const privateUrl = `${origin}/source.html?private=1`;
      const target = browser.waitForTarget(
        (item) => item.type() === "page" && item.url() === privateUrl,
        { timeout: 15000 },
      );
      const window = await wake.evaluate(
        (url) => chrome.windows.create({ url, incognito: true }),
        privateUrl,
      );
      source = await (await target).page();
      await observePage(source);
      await source.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
      await source.exposeFunction("__handoffTrustedEvent", (event) => trusted.push(event));
      const id = await tabId(source);
      await worker.evaluate(async ({ windowId, id }) => {
        await chrome.windows.update(windowId, { focused: true });
        await chrome.tabs.update(id, { active: true });
      }, { windowId: window.id, id });
      assert(
        await worker.evaluate(async (id) => (await chrome.tabs.get(id)).incognito === true, id),
        "无痕来源没有真实无痕身份",
      );
      privateMode = true;
      const resultCount = () =>
        worker.evaluate(async () =>
          (await chrome.tabs.query({})).filter((tab) =>
            tab.url === chrome.runtime.getURL("pages/tab_full_text_search.html")
          ).length
        );
      const before = await resultCount();
      const { frame } = await openSelection("#short", true);
      assert(
        !await frame.$('[data-action="localSearch"]') && !await frame.$(".local-search-blocked") &&
          await frame.$('[data-action="copyOriginal"]'),
        "无痕选区暴露搜索入口或丢失原有复制",
      );
      await clickSelection(frame, '[data-action="more"]');
      await frame.waitForSelector('[data-action="viewOriginal"]', {
        visible: true,
        timeout: 15000,
      });
      assert(
        !await frame.$('[data-action="localSearch"]') && await resultCount() === before &&
          await worker.evaluate(() => globalThis.__handoffPrivateRequests) === 0 &&
          await worker.evaluate(() => globalThis.__handoffPrivateExternal) === 0,
        "无痕选区向普通搜索页交接或创建结果",
      );
      await keyStroke(source, "Escape");
      await keyStroke(source, "Escape");
    } finally {
      privateMode = false;
      await isolated?.close();
      ({ browser, worker, base, source } = normal);
    }
  });

  assert(blocked.length === 0, "出现外部网络请求");
  assert(
    await worker.evaluate(() => globalThis.__handoffTestExternalSearch === 0),
    "交接调用了外部搜索引擎",
  );
  assert(
    await worker.evaluate(() => globalThis.__handoffTestExternalTabs === 0),
    "交接创建或导航了外部网页",
  );
  console.log("S10/F11 划词与全文搜索交接专项通过。");
} finally {
  await run?.close();
  await server.shutdown();
}
