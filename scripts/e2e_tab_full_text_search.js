#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 主专项只使用本机合成页面、独立无头配置；不向日志输出页面正文或查询。
import * as path from "@std/path";
import { buildArtifacts } from "./release_artifacts.js";
import {
  prepareFreshSearchEntry,
  submitFreshSearchEntry,
  waitForPreparedSourceFocus,
} from "./tab_full_text_search_entry.js";
import {
  assert,
  bounded,
  clickReal,
  focusSource,
  guardPageNetwork,
  keyStroke,
  startFixtureServer,
  startIsolatedBrowser,
  waitFor,
  waitForSourceReady,
} from "./tab_full_text_test_helpers.js";

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
const evidenceValue = Deno.env.get("BROWSER_TOOLBOX_TAB_FULL_TEXT_EVIDENCE_DIR");
const evidence = evidenceValue ? path.resolve(evidenceValue) : null;
if (evidence) {
  if (!path.isAbsolute(evidenceValue)) throw new Error("证据目录必须使用绝对路径。");
  await Deno.mkdir(evidence, { recursive: true });
  if ((await Deno.lstat(evidence)).isSymlink) throw new Error("证据目录不能是符号链接。");
  for await (const _ of Deno.readDir(evidence)) {
    throw new Error("证据目录必须为空，避免覆盖已有证据。");
  }
}
const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-full-text-main-" });
const fixture = await startFixtureServer();
const blocked = [];
let started, browser, worker, extensionBase, options, result, source, multi, longPage;
let mainFailed = false;

async function stage(name, fn) {
  const start = performance.now();
  try {
    await fn();
    console.log(`通过 ${name}，耗时 ${Math.round(performance.now() - start)} 毫秒`);
  } catch (error) {
    console.error(`失败 ${name}`);
    throw error;
  }
}
async function openFixture(name) {
  const page = await browser.newPage();
  await guardPageNetwork(page, fixture.origin, blocked);
  await page.goto(`${fixture.origin}/${name}.html`, { waitUntil: "load" });
  return page;
}
async function clearWithKeys(page, frame, selector) {
  const length = await frame.$eval(selector, (input) => input.value.length);
  assert(length <= 2048, "测试输入框内容超过可控范围");
  await page.keyboard.press("End");
  for (let index = 0; index < length; index++) await page.keyboard.press("Backspace");
  assert(await frame.$eval(selector, (input) => input.value === ""), "真实按键没有清空输入框");
}
async function tabId(page) {
  if (extensionBase && page.url().startsWith(`${extensionBase}/`)) {
    return await page.evaluate(async () => (await chrome.tabs.getCurrent())?.id ?? null);
  }
  return await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    const matching = tabs.filter((tab) => tab.url === url);
    return matching.length === 1 ? matching[0].id : null;
  }, page.url());
}
async function assertResultWindow(page, sourcePage = source) {
  const resultId = await tabId(page), sourceId = await tabId(sourcePage);
  assert(Number.isInteger(resultId) && Number.isInteger(sourceId), "结果或来源标签无法唯一识别");
  assert(
    await worker.evaluate(async ({ resultId, sourceId }) => {
      const [result, source] = await Promise.all([
        chrome.tabs.get(resultId),
        chrome.tabs.get(sourceId),
      ]);
      return result.windowId === source.windowId && !result.incognito && !source.incognito;
    }, { resultId, sourceId }),
    "结果页没有打开在来源的普通窗口",
  );
}
async function accessibilityTree(page) {
  const client = await page.target().createCDPSession();
  try {
    await client.send("Accessibility.enable");
    const tree = await client.send("Accessibility.getFullAXTree");
    return tree.nodes.filter((node) => !node.ignored).map((node) => ({
      role: node.role?.value || "",
      name: node.name?.value || "",
      polite: node.properties?.some((property) =>
        property.name === "live" &&
        property.value?.value === "polite"
      ) || false,
    }));
  } finally {
    await client.detach().catch(() => {});
  }
}
async function panelOn(page, term, command, identity = null) {
  await waitForSourceReady(worker, page, ":", "BrowserToolbox.openCommandCenter", {
    label: "全文搜索来源页",
  });
  if (identity) await waitForPreparedSourceFocus(worker, page, identity);
  await page.keyboard.press(":");
  const panel = await page.waitForFrame(
    (frame) => frame.url() === `${extensionBase}/pages/command_panel_page.html`,
    { timeout: 12000 },
  );
  await panel.waitForSelector("#command-center-search", { visible: true, timeout: 12000 });
  await panel.waitForFunction(
    () => document.hasFocus() && document.activeElement?.id === "command-center-search",
    { timeout: 12000, polling: 50 },
  );
  await page.keyboard.type(term);
  await panel.waitForFunction(
    (name, expected) => {
      const input = document.querySelector("#command-center-search");
      return document.hasFocus() && document.activeElement === input && input?.value === expected &&
        document.querySelector('[aria-selected="true"]')?.dataset.entryId === `command:${name}`;
    },
    { timeout: 12000, polling: 50 },
    command,
    term,
  );
  return panel;
}
async function openSearch(page, verifyChinese = false) {
  const identity = await prepareFreshSearchEntry(worker, page);
  const panel = await panelOn(
    page,
    verifyChinese ? "全文搜索" : "ft",
    "BrowserToolbox.openTabFullTextSearch",
    identity,
  );
  if (verifyChinese) {
    await clearWithKeys(page, panel, "#command-center-search");
    await page.keyboard.type("ft");
    assert(
      await panel.$eval("#command-center-search", (input) => input.value === "ft"),
      "命令面板真实输入未达到预期状态",
    );
    try {
      await panel.waitForFunction(
        () =>
          document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
            "command:BrowserToolbox.openTabFullTextSearch",
        { timeout: 12000 },
      );
    } catch (error) {
      const details = await panel.evaluate(() => {
        const input = document.querySelector("#command-center-search");
        return {
          expectedInput: input?.value === "ft",
          length: input?.value.length,
          focused: document.activeElement === input,
          selected: document.querySelector('[aria-selected="true"]')?.dataset.entryId || null,
        };
      });
      throw new Error(`命令面板首选检查失败：${JSON.stringify(details)}`, { cause: error });
    }
    // 无头原生 select 的方向键不可用；英文选项可用真实首字母键操作。
    await keyStroke(page, "Escape");
    await setLanguage("en");
    await page.reload({ waitUntil: "load" });
    return await openSearch(page);
  }
  const target = await submitFreshSearchEntry({
    browser,
    worker,
    source: page,
    panel,
    extensionBase,
    identity,
    term: "ft",
  });
  const pageResult = await target.page();
  await guardPageNetwork(pageResult, fixture.origin, blocked);
  await pageResult.waitForFunction(() => {
    const submit = document.querySelector("#search-submit");
    return Boolean(submit && !submit.disabled);
  }, {
    timeout: 15000,
    polling: 50,
  });
  return pageResult;
}
async function setLanguage(locale) {
  await options.bringToFront();
  await clickReal(options, options, 'button[data-section="general"]');
  await options.waitForFunction(() => !document.querySelector('[data-panel="general"]')?.hidden);
  await options.select("#language", locale);
  if (await options.$eval("#save-settings", (button) => !button.disabled)) {
    await clickReal(options, options, "#save-settings");
    await options.waitForFunction(() =>
      document.querySelector("#save-settings")?.disabled &&
      document.querySelector("#save-status")?.textContent.trim() ===
        BrowserToolboxI18n.message("saved"), { timeout: 30000 });
    assert(
      await options.$eval("#settings-error", (node) => !node.textContent.trim()),
      "语言设置保存失败",
    );
  }
}
async function setScope(scope) {
  await result.bringToFront();
  const before = await result.$eval("#search-scope", (node) => node.value);
  if (before === scope) return;
  // 无头 CFT 的原生下拉弹层不接收 CDP 键盘；从查询框真实 Tab 进入未展开的控件。
  await clickReal(result, result, "#search-query");
  for (let index = 0; index < 6; index++) {
    if (await result.$eval("#search-scope", (node) => document.activeElement === node)) break;
    await result.keyboard.press("Tab");
  }
  assert(
    await result.$eval("#search-scope", (node) => document.activeElement === node),
    "真实 Tab 未到达范围选择框",
  );
  const initial = await result.$eval("#search-scope", (node, value) => {
    const option = [...node.options].find((item) => item.value === value && !item.disabled);
    return option?.textContent.trim().charAt(0).toLowerCase() || "";
  }, scope);
  assert(/^[a-z]$/.test(initial), "目标范围不能用英文首字母选择");
  await result.keyboard.press(initial);
  try {
    await result.waitForFunction(
      (value) => document.querySelector("#search-scope")?.value === value,
      { timeout: 5000 },
      scope,
    );
  } catch (error) {
    const detail = await result.$eval("#search-scope", (node) => ({
      value: node.value,
      focused: document.activeElement === node,
      choices: [...node.options].map((option) => ({
        value: option.value,
        disabled: option.disabled,
      })),
    }));
    throw new Error(`真实键盘切换范围失败：${JSON.stringify(detail)}`, { cause: error });
  }
}
async function search(text, scope) {
  await setScope(scope);
  await clickReal(result, result, "#search-query");
  await clearWithKeys(result, result, "#search-query");
  await result.keyboard.type(text);
  const id = await tabId(result);
  const previous = await worker.evaluate(
    (tabId) =>
      globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(tabId)?.generation ?? 0,
    id,
  );
  await clickReal(result, result, "#search-submit");
  if (await result.$eval("#replace-dialog", (dialog) => dialog.open)) {
    await clickReal(result, result, '[data-action="confirm-replace"]');
  }
  await waitFor(
    () =>
      worker.evaluate(
        ({ id, previous }) =>
          (globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(id)?.generation ?? 0) >
            previous,
        { id, previous },
      ),
    "搜索代次没有更新",
    20000,
  );
  await result.waitForFunction(() =>
    ["complete", "partial", "stopped"].includes(
      document.querySelector("#search-results")?.dataset.state,
    ), { timeout: 30000 });
}
async function visiblePaths() {
  return await result.$$eval(
    "#matched-pages .result-page .page-url",
    (nodes) => nodes.map((node) => new URL(node.textContent).pathname),
  );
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
async function shadowState(page, action, install = false, expectedError = null) {
  const id = await tabId(page);
  assert(Number.isInteger(id), "来源标签无法唯一识别");
  return await worker.evaluate(async ({ id, action, install, expectedError }) => {
    const response = await chrome.scripting.executeScript({
      target: { tabId: id, frameIds: [0] },
      world: "ISOLATED",
      args: [action, install, expectedError],
      func: (action, install, expectedError) => {
        const host = document.querySelector('[data-browser-toolbox-ui="full-text-navigation"]');
        const shadow = host && chrome.dom.openOrClosedShadowRoot(host);
        const button = shadow?.querySelector(`[data-action="${action}"]`);
        if (install) globalThis.__fullTextNavigationTestTarget = null;
        if (install && shadow && !shadow.__fullTextNavigationTestInstalled) {
          shadow.__fullTextNavigationTestInstalled = true;
          shadow.addEventListener("pointermove", (event) => {
            if (event.isTrusted) {
              globalThis.__fullTextNavigationTestTarget = event.target?.dataset.action;
            }
          }, true);
        }
        const box = button?.getBoundingClientRect();
        const mark = shadow?.querySelector('[aria-hidden="true"] > div')?.getBoundingClientRect();
        const status = shadow?.querySelector('[data-role="navigation-status"]');
        return {
          host: Boolean(host),
          highlight: Boolean(shadow?.querySelector('[aria-hidden="true"] > div')),
          disabled: button?.disabled,
          errorVisible: Boolean(
            status && !status.hidden && status.getAttribute("role") === "status" &&
              status.getAttribute("aria-live") === "polite" && status.textContent?.trim(),
          ),
          errorMatches: expectedError === null || status?.textContent === expectedError,
          mark: mark && { x: mark.x, y: mark.y, width: mark.width, height: mark.height },
          hit: globalThis.__fullTextNavigationTestTarget === action,
          box: box &&
            {
              x: box.x + box.width / 2,
              y: box.y + box.height / 2,
              width: box.width,
              height: box.height,
            },
        };
      },
    });
    return response[0]?.result;
  }, { id, action, install, expectedError });
}
async function clickNavigation(page, action) {
  const state = await shadowState(page, action, true);
  assert(state?.box?.width > 0 && !state.disabled, "原页导航按钮不可用");
  await page.mouse.move(Math.max(0, state.box.x - 8), Math.max(0, state.box.y - 8));
  await page.mouse.move(state.box.x, state.box.y, { steps: 4 });
  await waitFor(async () => (await shadowState(page, action))?.hit, "原页导航未收到真实指针");
  const again = await shadowState(page, action);
  assert(
    Math.abs(again.box.x - state.box.x) < 1 && Math.abs(again.box.y - state.box.y) < 1,
    "原页导航位置发生变化",
  );
  await page.mouse.down();
  await page.mouse.up();
}

async function beginPopupHostBlur(sourceId, sourceWindow, evaluate) {
  const probe = `(async () => {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });
    const last = await chrome.windows.getLastFocused();
    const host = await chrome.windows.get(${JSON.stringify(sourceWindow)});
    return { visible: !document.hidden, focused: document.hasFocus(), count: contexts.length,
      correctContext: contexts.length === 1 && contexts[0].contextType === "POPUP" &&
        contexts[0].incognito === false && Boolean(contexts[0].documentId) &&
        contexts[0].documentUrl?.split(/[?#]/)[0] === chrome.runtime.getURL("pages/action.html"),
      lastMatches: last?.id === ${
    JSON.stringify(sourceWindow)
  }, nativeHostFocused: host?.focused === true };
  })()`;
  // CI 的无头 Linux 环境在弹窗刚打开时可能始终不把宿主窗口标记为 focused，
  // 而用例真正验证的是随后点击入口的焦点回归，这一阶段会单独严格检查
  // nativeWindowFocused 与 lastFocusedSameWindow。因此进入前只确认弹窗文档身份、
  // 可见性、页面焦点和来源窗口一致，不把宿主焦点标志作为阻塞前置条件。
  const state = await waitFor(async () => {
    const current = await evaluate(probe);
    if (!current.visible || !current.focused || current.count !== 1 ||
      !current.correctContext || !current.lastMatches) return null;
    return current;
  }, "真实弹窗未获得焦点或来源窗口不符", 8000);
  assert(state, "真实弹窗未获得焦点或来源窗口不符");
  if (!state.nativeHostFocused) {
    console.log("弹窗打开瞬间宿主窗口尚未标记为 focused，继续验证点击后的焦点回归。");
  }
  await worker.evaluate(({ sourceId, sourceWindow }) => {
    if (globalThis.__fullTextHostBlurTest) throw new Error("已有弹窗焦点模拟");
    const original = chrome.windows.get;
    const state = {
      sourceId,
      sourceWindow,
      original,
      until: Date.now() + 20000,
      hits: [],
      afterGets: [],
      proofs: [],
      invokedPhases: [],
      popupAtReceipt: false,
    };
    // 只有确实存在受信弹窗且最近聚焦窗口未变，才模拟宿主窗口焦点标志。
    const overridden = function (...args) {
      const value = original.apply(this, args);
      if (typeof args.at(-1) === "function") return value;
      return Promise.resolve(value).then(async (window) => {
        if (
          globalThis.__fullTextHostBlurTest !== state || Date.now() >= state.until ||
          args[0] !== sourceWindow || window?.id !== sourceWindow || window.incognito !== false
        ) {
          return window;
        }
        let last, contexts, active;
        try {
          [last, contexts, active] = await Promise.all([
            chrome.windows.getLastFocused(),
            chrome.runtime.getContexts({ contextTypes: ["POPUP"] }),
            chrome.tabs.query({ active: true, windowId: sourceWindow }),
          ]);
        } catch (_) {
          return window;
        }
        const popup = contexts[0], pathname = popup?.documentUrl?.split(/[?#]/)[0];
        const sourceActive = active[0]?.id === sourceId;
        const popupEligible = contexts.length === 1 && popup?.contextType === "POPUP" &&
          popup.incognito === false && Boolean(popup.documentId) && [
          chrome.runtime.getURL("pages/action.html"),
          chrome.runtime.getURL("pages/command_center.html"),
        ].includes(pathname);
        const activePage = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(
          active[0]?.id,
        );
        const authorizedResult = !!activePage?.alive && activePage.windowId === sourceWindow &&
          activePage.tabId === active[0]?.id && active[0]?.active === true;
        if (!sourceActive) {
          state.afterGets.push({
            phase: globalThis.__fullTextPopupPhase || "other",
            authorizedResult,
            popupAbsent: contexts.length === 0,
            nativeFocused: window.focused === true,
            lastMatches: last?.id === sourceWindow,
          });
        }
        if (window.focused !== true || last?.id !== sourceWindow || !popupEligible) return window;
        state.hits.push({
          phase: globalThis.__fullTextPopupPhase || "other",
          sourceActive,
          authorizedResult,
        });
        return { ...window, focused: false };
      });
    };
    state.overridden = overridden;
    globalThis.__fullTextHostBlurTest = state;
    chrome.windows.get = overridden;
  }, { sourceId, sourceWindow });
}

async function endPopupHostBlur() {
  return await worker.evaluate(() => {
    const state = globalThis.__fullTextHostBlurTest;
    if (!state) {
      return {
        applied: false,
        total: 0,
        phases: [],
        afterActivation: 0,
        naturalHandoff: 0,
        sameDocumentProofs: 0,
        popupAtReceipt: false,
      };
    }
    if (chrome.windows.get !== state.overridden) throw new Error("焦点模拟被意外替换");
    chrome.windows.get = state.original;
    delete globalThis.__fullTextHostBlurTest;
    // 宿主窗口在 CI 无头环境可能始终未被浏览器标记为 focused，此时覆盖层不会记录
    // hits，但 afterGets 仍能证明焦点自然回到来源窗口。两种证据都计入总证据与阶段。
    const evidence = [...state.hits, ...state.afterGets];
    return {
      applied: true,
      total: evidence.length,
      phases: [...new Set([...evidence.map((hit) => hit.phase), ...state.invokedPhases])],
      afterActivation: state.hits.filter((hit) =>
        !hit.sourceActive && hit.authorizedResult &&
        ["openPopup", "openCommand"].includes(hit.phase)
      ).length,
      naturalHandoff: state.afterGets.filter((hit) =>
        ["openPopup", "openCommand"].includes(hit.phase) && hit.authorizedResult &&
        hit.popupAbsent && hit.nativeFocused && hit.lastMatches
      ).length,
      sameDocumentProofs: state.proofs.filter((proof) =>
        proof.sameDocument
      ).length,
      popupAtReceipt: state.popupAtReceipt,
    };
  });
}

async function clickNativePopup(
  selector,
  retain = false,
  sourcePage = source,
  windowId = null,
  testOptions = {},
) {
  const extensionSource = sourcePage.url().startsWith(`${extensionBase}/`);
  if (sourcePage === source) await focusSource(sourcePage);
  else {
    await sourcePage.bringToFront();
    await sourcePage.waitForFunction(() => document.hasFocus() && !document.hidden, {
      timeout: 15000,
    });
  }
  const opening = browser.waitForTarget(
    (target) => target.url() === `${extensionBase}/pages/action.html`,
    { timeout: 12000 },
  );
  if (testOptions.nativeTrigger) {
    const client = await browser.target().createCDPSession();
    try {
      const tabs = (await client.send("Target.getTargets", { filter: [{ type: "tab" }] }))
        .targetInfos.filter((item) => item.url === sourcePage.url());
      assert(tabs.length === 1, "无法唯一确认原生来源标签目标");
      await bounded(
        client.send("Extensions.triggerAction", {
          id: new URL(extensionBase).hostname,
          targetId: tabs[0].targetId,
        }),
        12000,
        "原生工具栏动作未触发",
      );
    } finally {
      await client.detach().catch(() => {});
    }
  } else {
    await bounded(
      windowId == null
        ? options.evaluate(() => chrome.action.openPopup())
        : options.evaluate((id) => chrome.action.openPopup({ windowId: id }), windowId),
      12000,
      "原生工具栏弹窗未打开",
    );
  }
  const target = await opening;
  const session = await target.createCDPSession();
  const events = [];
  await session.send("Runtime.enable");
  await session.send("Runtime.addBinding", { name: "__fullTextPopupObserved" });
  session.on("Runtime.bindingCalled", (event) => {
    if (event.name === "__fullTextPopupObserved") events.push(JSON.parse(event.payload));
  });
  const evaluate = async (expression) => {
    const response = await session.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response.exceptionDetails) throw new Error("原生弹窗观察失败");
    return response.result.value;
  };
  let handedOff = false;
  try {
    await waitFor(
      async () =>
        await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}) &&
      ["#browser-toolbox-tools", "#browser-toolbox-session-controls"].every((name) =>
        getComputedStyle(document.querySelector(name)).display !== "none") &&
      (${JSON.stringify(extensionSource)} ?
        (getComputedStyle(document.querySelector("#not-enabled-error")).display !== "none" ||
          ["#browser-toolbox-controls", "#browser-toolbox-enhancement-summary"].every((name) =>
            getComputedStyle(document.querySelector(name)).display !== "none")) :
        ["#browser-toolbox-controls", "#browser-toolbox-enhancement-summary"].every((name) =>
          getComputedStyle(document.querySelector(name)).display !== "none")) &&
      document.querySelectorAll("#browser-toolbox-tool-buttons [data-tool-id]").length > 0)`),
      "原生弹窗内容未就绪",
    );
    const sourceId = await tabId(sourcePage);
    const sourceWindow = await worker.evaluate(
      async (id) => (await chrome.tabs.get(id)).windowId,
      sourceId,
    );
    const context = await evaluate(`(async () => {
      const list = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });
      return list.map((item) => ({ type: item.contextType, windowId: item.windowId,
        incognito: item.incognito, isAction: item.documentUrl?.split(/[?#]/)[0] ===
          chrome.runtime.getURL("pages/action.html") }));
    })()`);
    assert(
      context.some((item) =>
        item.type === "POPUP" && Number.isInteger(item.windowId) &&
        item.incognito === false && item.isAction
      ),
      "原生弹窗上下文类型不正确",
    );
    const actualSource = await evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      return { tabId: tabs[0]?.id, windowId: tabs[0]?.windowId };
    })()`);
    assert(
      actualSource.tabId === sourceId && actualSource.windowId === sourceWindow,
      "原生弹窗获取的活动来源不正确",
    );
    await evaluate(`(() => {
      for (const type of ["pointerdown", "pointerup", "click"]) document.addEventListener(type, (event) => {
        if (event.isTrusted) __fullTextPopupObserved(JSON.stringify({ type, id: event.target.closest("button")?.id || "other" }));
      }, true);
      document.addEventListener("pointermove", (event) => {
        if (event.isTrusted) globalThis.__fullTextPopupHit = {
          id: event.target.closest("button")?.id || "other", x: event.clientX, y: event.clientY,
        };
      }, true);
    })()`);
    const geometry = `(() => {
      const target = document.querySelector(${
      JSON.stringify(selector)
    }), b = target.getBoundingClientRect();
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      const vv = window.visualViewport, style = getComputedStyle(target);
      return { x, y, left:b.left, right:b.right, top:b.top, bottom:b.bottom,
        width:b.width, height:b.height, vw:document.documentElement.clientWidth,
        vh:document.documentElement.clientHeight, innerWidth, innerHeight,
        visualWidth:vv?.width ?? innerWidth, visualHeight:vv?.height ?? innerHeight,
        scale:vv?.scale ?? 1, ratio:devicePixelRatio,
        hit:document.elementFromPoint(x,y)?.closest("button") === target,
        usable:!target.disabled && style.display !== "none" && style.visibility === "visible" &&
          style.pointerEvents !== "none" };
    })()`;
    await evaluate("document.fonts.ready.then(() => true)");
    const sameBox = (a, b) =>
      a && b && [
        "x",
        "y",
        "left",
        "right",
        "top",
        "bottom",
        "width",
        "height",
        "vw",
        "vh",
        "innerWidth",
        "innerHeight",
        "visualWidth",
        "visualHeight",
        "scale",
        "ratio",
      ].every((key) => Math.abs(a[key] - b[key]) < 0.25);
    const usable = (box) =>
      box && box.usable && box.hit && box.width > 0 && box.height > 0 &&
      box.x >= 0 && box.y >= 0 && box.x < Math.min(box.vw, box.innerWidth, box.visualWidth) &&
      box.y < Math.min(box.vh, box.innerHeight, box.visualHeight);
    let previous, stable = 0, lastBox, lastHit;
    const stableGeometry = async () => {
      await evaluate(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      );
      lastBox = await evaluate(geometry);
      stable = usable(lastBox) && sameBox(lastBox, previous) ? stable + 1 : 0;
      previous = lastBox;
      return stable >= 2 ? lastBox : null;
    };
    await waitFor(stableGeometry, "原生弹窗入口布局或可点击区域未稳定", 15000);
    if (testOptions.hostBlur) await beginPopupHostBlur(sourceId, sourceWindow, evaluate);
    // 只在按下前重试移动，确保合成层已经把真实指针送到当前按钮。
    let clickBox;
    try {
      clickBox = await waitFor(
        async () => {
          const current = await stableGeometry();
          if (!current) return null;
          const candidates = [
            { x: current.left - 4, y: current.y },
            { x: current.right + 4, y: current.y },
            { x: current.x, y: current.top - 4 },
            { x: current.x, y: current.bottom + 4 },
          ];
          const away = candidates.find((point) =>
            point.x >= 0 && point.y >= 0 &&
            point.x < Math.min(current.vw, current.innerWidth, current.visualWidth) &&
            point.y < Math.min(current.vh, current.innerHeight, current.visualHeight)
          );
          assert(away, "原生弹窗按钮周围没有可用于移出指针的位置");
          await evaluate("globalThis.__fullTextPopupHit = null");
          await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...away });
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: current.x,
            y: current.y,
          });
          lastHit = await evaluate("globalThis.__fullTextPopupHit");
          const after = await evaluate(geometry);
          return lastHit?.id === selector.slice(1) && Math.abs(lastHit.x - current.x) < 1 &&
              Math.abs(lastHit.y - current.y) < 1 && sameBox(current, after) && usable(after)
            ? after
            : null;
        },
        "原生弹窗入口未收到真实指针",
        15000,
      );
    } catch (error) {
      console.error(`原生指针命中诊断：${JSON.stringify({ geometry: lastBox, pointer: lastHit })}`);
      throw error;
    }
    await session.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: clickBox.x,
      y: clickBox.y,
      button: "left",
      clickCount: 1,
    });
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: clickBox.x,
      y: clickBox.y,
      button: "left",
      clickCount: 1,
    })
      .catch(() => {}); // 松开后浏览器可能同步销毁原生弹窗。
    await waitFor(
      () => events.some((event) => event.type === "click"),
      "原生弹窗未收到可信点击",
      5000,
    );
    assert(
      ["pointerdown", "pointerup", "click"].every((type) => {
        const matching = events.filter((event) => event.type === type);
        return matching.length === 1 && matching[0].id === selector.slice(1);
      }),
      `原生弹窗的可信事件未命中目标：${JSON.stringify(events)}`,
    );
    if (retain) {
      handedOff = true;
      return { target, session, evaluate };
    }
  } finally {
    if (!handedOff) await session.detach().catch(() => {});
  }
}

async function preparePopupFt(popup) {
  // 工具栏命令中心在同一个原生 popup target 内导航，不一定暴露 Puppeteer Page。
  await waitFor(
    async () => {
      try {
        return await popup.evaluate(`location.pathname.endsWith("/pages/command_center.html") &&
        Boolean(document.querySelector("#command-center-search"))`);
      } catch (_) {
        return false;
      }
    },
    "原生弹窗未切换到命令中心",
    15000,
  );
  // 命令中心自身将焦点交给输入框；直接发送真实键盘事件。
  await waitFor(() =>
    popup.evaluate(`(() => {
    const input = document.querySelector("#command-center-search"), box = input?.getBoundingClientRect();
    return document.hasFocus() && document.activeElement === input && !input?.readOnly &&
      box?.width > 0 && box?.height > 0 && document.querySelector("#command-center-results")?.children.length > 0;
  })()`), "原生命令中心没有自动聚焦可输入的搜索框");
  for (const letter of ["f", "t"]) {
    const code = `Key${letter.toUpperCase()}`, keyCode = letter.toUpperCase().charCodeAt(0);
    await popup.session.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: letter,
      code,
      text: letter,
      unmodifiedText: letter,
      windowsVirtualKeyCode: keyCode,
    });
    await popup.session.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: letter,
      code,
      windowsVirtualKeyCode: keyCode,
    });
  }
  await waitFor(
    () =>
      popup.evaluate(`document.querySelector("#command-center-search")?.value === "ft" &&
    document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
      "command:BrowserToolbox.openTabFullTextSearch"`),
    "原生命令中心 ft 未成为首选",
  );
}

async function commitPopupFt(popup) {
  const down = popup.session.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  const up = popup.session.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  await bounded(Promise.all([down, up]), 8000, "原生命令中心回车回执超时");
}

async function reopenFromPopup(sourcePage, mode, windowId = null, reused = true, testOptions = {}) {
  const offset = await worker.evaluate(() => globalThis.__fullTextTestPopupReceipts.length);
  const sourceWindow = testOptions.hostBlur
    ? await worker.evaluate(
      async (id) => (await chrome.tabs.get(id)).windowId,
      await tabId(sourcePage),
    )
    : null;
  let success = false;
  try {
    if (mode === "direct") {
      await clickNativePopup(
        "#browser-toolbox-open-full-text-search",
        false,
        sourcePage,
        windowId,
        testOptions,
      );
    } else {
      const popup = await clickNativePopup(
        "#browser-toolbox-open-command-center",
        true,
        sourcePage,
        windowId,
        testOptions,
      );
      try {
        await preparePopupFt(popup);
        if (testOptions.hostBlur) {
          assert(
            await popup.evaluate("document.hasFocus() && !document.hidden"),
            "原生命令中心未保持可见焦点",
          );
        }
        await commitPopupFt(popup);
      } finally {
        await popup.session.detach().catch(() => {});
      }
    }
    const method = mode === "direct" ? "openPopup" : "openCommand";
    const receipt = await waitFor(
      () =>
        worker.evaluate(
          ({ offset, method }) =>
            globalThis.__fullTextTestPopupReceipts.slice(offset).find((item) =>
              item.method === method
            ) || null,
          { offset, method },
        ),
      "原生入口未返回后台执行凭据",
    );
    assert(
      receipt.ok && receipt.reused === reused,
      `原生入口未确认成功或新建/复用结果不符：${receipt.code}，复用=${receipt.reused}`,
    );
    await waitFor(
      () =>
        !browser.targets().some((target) =>
          target.url() === `${extensionBase}/pages/action.html` ||
          target.url().startsWith(`${extensionBase}/pages/command_center.html?`)
        ),
      "原生弹窗未正常关闭",
      15000,
    );
    if (testOptions.hostBlur) {
      const transition = await waitFor(() =>
        worker.evaluate(async (windowId) => {
          const [active] = await chrome.tabs.query({ active: true, windowId });
          const window = await chrome.windows.get(windowId);
          const last = await chrome.windows.getLastFocused();
          const popups = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });
          const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(active?.id);
          const state = {
            authorizedResult: !!page?.alive && page.tabId === active?.id &&
              page.windowId === windowId && active?.active === true,
            sameWindow: active?.windowId === windowId,
            popupClosed: popups.length === 0,
            nativeWindowFocused: window?.focused === true,
            lastFocusedSameWindow: last?.id === windowId,
          };
          return Object.values(state).every((value) => value === true) ? state : null;
        }, sourceWindow), "原生弹窗关闭后结果标签或窗口焦点未正确交接");
      console.log(`原生焦点交接：${JSON.stringify(transition)}`);
    }
    success = true;
    return receipt;
  } finally {
    if (testOptions.hostBlur) {
      const evidence = await endPopupHostBlur();
      console.log(`弹窗焦点回归：${JSON.stringify(evidence)}`);
      if (success) {
        const expected = mode === "direct" ? "openPopup" : "openCommand";
        assert(
          evidence.applied && evidence.phases.includes(expected) &&
            (mode !== "ft" || evidence.phases.includes("bindPopupPanel")) &&
            (testOptions.sameResult
              ? evidence.sameDocumentProofs > 0 && evidence.popupAtReceipt
              : evidence.total > 0 &&
                (evidence.afterActivation > 0 || evidence.naturalHandoff > 0)),
          "焦点回归未覆盖入口或结果页面的激活交接",
        );
      }
    }
  }
}

async function resultSnapshot(page) {
  const id = await tabId(page);
  assert(Number.isInteger(id), "无法确认结果标签身份");
  const view = await page.evaluate(() => ({
    query: document.querySelector("#search-query")?.value,
    scope: document.querySelector("#search-scope")?.value,
    matchCase: document.querySelector("#search-match-case")?.checked,
    state: document.querySelector("#search-results")?.dataset.state,
    pages: [...document.querySelectorAll("#matched-pages .result-page")].map((node) =>
      node.dataset.pageId
    ),
    checked: [...document.querySelectorAll('[data-role="select-block"]:checked')]
      .map((node) => node.dataset.blockId).sort(),
  }));
  const authority = await worker.evaluate(async (id) => {
    const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
    const tab = await chrome.tabs.get(id);
    return {
      alive: Boolean(page?.alive && page.port),
      session: page?.session?.id || null,
      generation: page?.generation ?? null,
      scanCount: globalThis.__fullTextTestScanCount,
      windowId: tab.windowId,
    };
  }, id);
  return { id, view, authority };
}

async function assertResultUnchanged(page, before, requireFocus = true) {
  assert(!page.isClosed(), "已有结果页被关闭");
  if (requireFocus) {
    try {
      await page.waitForFunction(() => document.hasFocus() && !document.hidden, { timeout: 15000 });
    } catch (error) {
      const view = await page.evaluate(() => ({
        focused: document.hasFocus(),
        visible: !document.hidden,
      }));
      const browserState = await worker.evaluate(async (id) => {
        const tab = await chrome.tabs.get(id), win = await chrome.windows.get(tab.windowId);
        const tabs = await chrome.tabs.query({});
        const resultUrl = chrome.runtime.getURL("pages/tab_full_text_search.html");
        return {
          active: tab.active,
          focusedWindow: win.focused,
          results: tabs.filter((item) => item.url === resultUrl).map((item) => ({
            sameWindow: item.windowId === tab.windowId,
            active: item.active,
          })),
        };
      }, before.id);
      throw new Error(`结果页未恢复焦点：${JSON.stringify({ view, browserState })}`, {
        cause: error,
      });
    }
    await assertActiveInWindow(page, before.authority.windowId);
  }
  const after = await resultSnapshot(page);
  assert(JSON.stringify(after) === JSON.stringify(before), "已有查询、范围、勾选或扫描代次被改变");
}

async function assertActiveInWindow(page, expectedWindowId = null, recordFocus = false) {
  const id = await tabId(page);
  let lastState = null;
  try {
    await waitFor(async () => {
      const native = await worker.evaluate(async ({ id, expectedWindowId }) => {
        const tab = await chrome.tabs.get(id), window = await chrome.windows.get(tab.windowId);
        return {
          active: tab.active,
          windowFocused: window.focused,
          sameWindow: expectedWindowId == null || tab.windowId === expectedWindowId,
        };
      }, { id, expectedWindowId });
      const documentState = await page.evaluate(() => ({
        visible: !document.hidden,
        documentFocused: document.hasFocus(),
      }));
      lastState = { ...native, ...documentState };
      return Object.values(lastState).every((value) => value === true);
    }, "目标结果不是所属窗口的可见活动标签或未获得文档焦点");
  } catch (error) {
    throw new Error(`目标结果焦点或窗口不符：${JSON.stringify(lastState)}`, { cause: error });
  }
  if (recordFocus) {
    console.log(
      `无头跨窗口 document.hasFocus=${lastState.documentFocused}；已核对原生活动标签、窗口与可见状态`,
    );
  }
}

try {
  if (!Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH")) {
    const output = path.join(temporary, "build");
    await buildArtifacts({ root, output });
    Deno.env.set("BROWSER_TOOLBOX_E2E_EXTENSION_PATH", path.join(output, "browser-toolbox"));
  }
  started = await startIsolatedBrowser(fixture.port);
  browser = started.browser;
  const service = await browser.waitForTarget((target) =>
    target.type() === "service_worker" &&
    target.url().endsWith("/background_scripts/main.js"), { timeout: 20000 });
  worker = await service.worker();
  extensionBase = `chrome-extension://${new URL(service.url()).hostname}`;
  const serviceNetwork = await service.createCDPSession();
  await serviceNetwork.send("Network.enable");
  serviceNetwork.on("Network.requestWillBeSent", ({ request }) => {
    if (/^https?:/.test(request.url) && !request.url.startsWith(`${fixture.origin}/`)) {
      blocked.push(true);
    }
  });
  await worker.evaluate(() => {
    const original = chrome.scripting.executeScript;
    globalThis.__fullTextTestScanCount = 0;
    globalThis.__fullTextTestPopupReceipts = [];
    chrome.scripting.executeScript = function (details, ...args) {
      if (details?.files?.includes("content_scripts/browser_toolbox/tab_full_text_scanner.js")) {
        globalThis.__fullTextTestScanCount++;
      }
      return original.call(this, details, ...args);
    };
    const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
    for (const method of ["openPopup", "bindPopupPanel", "openCommand"]) {
      const execute = coordinator[method];
      coordinator[method] = async function (...args) {
        const previous = globalThis.__fullTextPopupPhase;
        globalThis.__fullTextPopupPhase = method;
        try {
          const activeTest = globalThis.__fullTextHostBlurTest;
          if (activeTest) activeTest.invokedPhases.push(method);
          const value = await execute.apply(this, args);
          const test = globalThis.__fullTextHostBlurTest;
          if (test && (method === "openPopup" || method === "openCommand")) {
            const contexts = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });
            const popup = contexts[0];
            test.popupAtReceipt = contexts.length === 1 && popup?.contextType === "POPUP" &&
              popup.incognito === false && Boolean(popup.documentId) && [
              chrome.runtime.getURL("pages/action.html"),
              chrome.runtime.getURL("pages/command_center.html"),
            ].includes(popup.documentUrl?.split(/[?#]/)[0]);
          }
          globalThis.__fullTextTestPopupReceipts.push({
            method,
            ok: value?.ok === true,
            reused: value?.reused === true,
            code: value?.ok === true ? "OK" : [
                "INCOGNITO_UNAVAILABLE",
                "NO_SOURCE",
                "SOURCE_CHANGED",
                "TOOLS_DISABLED",
                "DOCUMENT_ID_UNAVAILABLE",
                "RESTRICTED",
                "TIMEOUT",
                "CANCELLED",
                "SESSION_ENDED",
                "FAILED",
              ].includes(value?.code)
              ? value.code
              : "FAILED",
          });
          return value;
        } finally {
          globalThis.__fullTextPopupPhase = previous;
        }
      };
    }
    if (typeof coordinator.provePopupFocus === "function") {
      const prove = coordinator.provePopupFocus;
      coordinator.provePopupFocus = async function (authority, source, target) {
        const value = await prove.call(this, authority, source, target);
        const test = globalThis.__fullTextHostBlurTest;
        if (test) {
          test.proofs.push({
            sameDocument: !!source && !!target && source.tabId === target.tabId &&
              source.windowId === target.windowId && source.documentId === target.documentId,
          });
        }
        return value;
      };
    }
  });
  options = await browser.newPage();
  await guardPageNetwork(options, fixture.origin, blocked);
  await options.goto(`${extensionBase}/pages/mouse_options.html#general`, { waitUntil: "load" });
  await options.waitForFunction(
    () => document.querySelector(".browser-toolbox-main")?.dataset.settingsReady === "true",
    { timeout: 20000 },
  );
  await setLanguage("zh_CN");
  source = await openFixture("one");
  const two = await openFixture("two");
  await openFixture("three");
  await openFixture("empty");
  const sleeping = await openFixture("protected");
  const sleepingId = await tabId(sleeping);
  const sourceId = await tabId(source);
  await focusSource(source);
  const setup = await worker.evaluate(async ({ sleepingId, sourceId }) => {
    const sourceTab = await chrome.tabs.get(sourceId);
    const discarded = await chrome.tabs.discard(sleepingId);
    const restricted = await chrome.tabs.create({
      url: "chrome://version",
      windowId: sourceTab.windowId,
      active: false,
    });
    return { discarded: discarded.discarded, restricted: Number.isInteger(restricted.id) };
  }, { sleepingId, sourceId });
  assert(setup.discarded && setup.restricted, "休眠标签或受限页未真实建立");
  for (const page of await browser.pages()) if (page.url() === "about:blank") await page.close();
  let otherWindow;
  await stage("F12 设置页哈希入口创建空搜索页且不读取", async () => {
    await options.goto(`${extensionBase}/pages/mouse_options.html#toolsOverview`, {
      waitUntil: "load",
    });
    await options.waitForFunction(
      () => document.querySelector(".browser-toolbox-main")?.dataset.settingsReady === "true",
      {
        timeout: 20000,
      },
    );
    assert(new URL(options.url()).hash === "#toolsOverview", "测试设置页没有保留实际哈希");
    const before = new Set(browser.targets());
    const scans = await worker.evaluate(() => globalThis.__fullTextTestScanCount);
    const offset = await worker.evaluate(() => globalThis.__fullTextTestPopupReceipts.length);
    await clickNativePopup("#browser-toolbox-open-full-text-search", false, options);
    const receipt = await waitFor(
      () =>
        worker.evaluate(
          (offset) =>
            globalThis.__fullTextTestPopupReceipts.slice(offset).find((item) =>
              item.method === "openPopup"
            ) || null,
          offset,
        ),
      "设置页入口没有后台执行凭据",
    );
    assert(
      receipt.ok && !receipt.reused,
      `设置页入口未确认新建成功：${receipt.code}，复用=${receipt.reused}`,
    );
    const target = await browser.waitForTarget(
      (item) =>
        !before.has(item) && item.type() === "page" &&
        item.url() === `${extensionBase}/pages/tab_full_text_search.html`,
      { timeout: 15000 },
    );
    const created = await target.page();
    await guardPageNetwork(created, fixture.origin, blocked);
    await created.waitForFunction(() =>
      !document.querySelector("#search-submit")?.disabled &&
      document.querySelector("#search-scope")?.value === "current" &&
      document.querySelector("#search-query")?.value === "" &&
      document.querySelector("#search-results")?.dataset.state === "idle", { timeout: 15000 });
    await assertResultWindow(created, options);
    await created.waitForFunction(() =>
      document.hasFocus() && !document.hidden &&
      document.activeElement === document.querySelector("#search-query"), { timeout: 15000 });
    await assertActiveInWindow(created);
    await created.keyboard.type("FOCUSPROBE");
    assert(
      await created.$eval("#search-query", (input) => input.value === "FOCUSPROBE") &&
        await created.$eval("#search-results", (node) => node.dataset.state === "idle"),
      "新建搜索页无法直接键入或意外开始搜索",
    );
    await clearWithKeys(created, created, "#search-query");
    const id = await tabId(created);
    assert(
      await worker.evaluate((id) => {
        const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
        return Boolean(page?.alive && page.port && !page.session);
      }, id),
      "空搜索页已意外建立搜索会话",
    );
    assert(
      await worker.evaluate(() => globalThis.__fullTextTestScanCount) === scans,
      "设置页入口未提交即注入扫描器",
    );
    await created.close();
    await waitFor(() =>
      worker.evaluate((id) => {
        const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
        return !page || !page.alive;
      }, id), "空搜索页关闭后后台未释放");
  });
  await stage("F12 原生弹窗持有焦点时网页与扩展页新建", async () => {
    for (const [name, page] of [["网页", source], ["设置页", options]]) {
      for (const mode of ["direct", "ft"]) {
        const before = new Set(browser.targets());
        const scans = await worker.evaluate(() => globalThis.__fullTextTestScanCount);
        await reopenFromPopup(page, mode, null, false, {
          hostBlur: true,
          nativeTrigger: name === "网页" && mode === "direct",
        });
        const target = await browser.waitForTarget(
          (item) =>
            !before.has(item) && item.type() === "page" &&
            item.url() === `${extensionBase}/pages/tab_full_text_search.html`,
          { timeout: 15000 },
        );
        const created = await target.page();
        await guardPageNetwork(created, fixture.origin, blocked);
        await created.waitForFunction(() =>
          !document.querySelector("#search-submit")?.disabled &&
          document.querySelector("#search-scope")?.value === "current" &&
          document.querySelector("#search-query")?.value === "" &&
          document.querySelector("#search-results")?.dataset.state === "idle" &&
          document.hasFocus() && !document.hidden &&
          document.activeElement === document.querySelector("#search-query"), { timeout: 15000 });
        await assertResultWindow(created, page);
        await assertActiveInWindow(created);
        await created.keyboard.type("FOCUSPROBE");
        assert(
          await created.$eval("#search-query", (input) => input.value === "FOCUSPROBE") &&
            await created.$eval("#search-results", (node) => node.dataset.state === "idle"),
          "焦点交接后的空结果页不能直接键入或意外开始搜索",
        );
        const id = await tabId(created);
        assert(
          await worker.evaluate((id) => {
            const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
            return Boolean(page?.alive && page.port && !page.session);
          }, id) && await worker.evaluate(() => globalThis.__fullTextTestScanCount) === scans,
          "新建空结果页未提交即读取网页",
        );
        await created.close();
        await waitFor(() =>
          worker.evaluate((id) => {
            const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
            return !page || !page.alive;
          }, id), "焦点回归结果页关闭后后台未释放");
        console.log(`弹窗焦点新建已验证：${name}/${mode}`);
      }
    }
  });
  await stage("F01/F02 页内命令、未提交不读取及当前窗口", async () => {
    result = await openSearch(source, true);
    assert(
      await result.$eval(
        "#search-results",
        (node) => node.dataset.state === "idle" && !node.querySelector(".result-page"),
      ),
      "空闲结果页不是空的",
    );
    await clickReal(result, result, "#search-query");
    await result.keyboard.type("免费额度");
    // 用受控组字事件和真实回车验证拦截；系统输入法另行人工验收。
    await result.$eval(
      "#search-query",
      (input) => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })),
    );
    await result.keyboard.press("Enter");
    assert(
      await result.$eval("#search-results", (node) => node.dataset.state === "idle") &&
        await worker.evaluate(() => globalThis.__fullTextTestScanCount) === 0,
      "组字期间的真实回车错误地开始了读取",
    );
    await result.$eval(
      "#search-query",
      (input) => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
    );
    assert(
      await worker.evaluate(() => globalThis.__fullTextTestScanCount) === 0,
      "明确提交前已注入扫描器",
    );
    await result.keyboard.press("Enter");
    await result.waitForFunction(
      () =>
        ["complete", "partial"].includes(document.querySelector("#search-results")?.dataset.state),
      { timeout: 30000 },
    );
    const paths = await visiblePaths();
    assert(
      paths.length === 3 && ["/one.html", "/two.html", "/three.html"].every((p) =>
        paths.includes(p)
      ) &&
        !paths.includes("/other.html"),
      "当前窗口命中范围或段落数量不正确",
    );
    assert(
      await worker.evaluate(() => globalThis.__fullTextTestScanCount) > 0,
      "真实提交后扫描器未运行",
    );
    const resultId = await tabId(result);
    const counts = await worker.evaluate((id) => {
      const session = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id)?.session;
      return session && {
        complete: session.pages.filter((row) => row.status === "complete").length,
        skipped: session.pages.filter((row) => row.status === "skipped").length,
        matched: session.pages.filter((row) => row.matchCount > 0).length,
        hits: session.pages.reduce((sum, row) => sum + row.matchCount, 0),
      };
    }, resultId);
    assert(
      counts?.complete === 4 && counts.skipped === 2 && counts.matched === 3 && counts.hits === 3,
      "真实当前窗口的已搜索、跳过、命中页或次数不正确",
    );
    await clickReal(result, result, "#unfinished-results > summary");
    assert(
      await result.$eval("#unfinished-results", (details) => details.open),
      "未完成明细无法通过真实点击打开",
    );
    assert(
      await result.evaluate(() => {
        const summary = [
          ...document.querySelectorAll("#search-summary span, #unfinished-counts span"),
        ].map((node) => node.textContent);
        return [["tabFullTextCompletePages", 4], ["tabFullTextSkipped", 2], [
          "tabFullTextMatchedPages",
          3,
        ], ["tabFullTextHits", 3]].every(([key, value]) =>
          summary.some((line) =>
            line === `${BrowserToolboxI18n.message(key)} ${value}` ||
            line ===
              `${BrowserToolboxI18n.message(key)} ${
                BrowserToolboxI18n.message("tabFullTextLowerBound")
              } ${value}`
          )
        );
      }),
      "结果页没有准确显示已搜索、跳过和命中计数",
    );
  });
  await stage("F12 扩展设置、标签列表与结果页原生弹窗复用", async () => {
    const firstId = await resultPageId("/one.html");
    const checkbox = `.result-page[data-page-id="${firstId}"] [data-role="select-block"]`;
    await clickReal(result, result, checkbox);
    const first = await resultSnapshot(result);
    assert(
      first.authority.alive && first.authority.session && first.view.checked.length === 1 &&
        first.view.scope === "current",
      "复用前没有准备有效查询与勾选",
    );
    const firstWindow = await worker.evaluate(
      async (id) => (await chrome.tabs.get(id)).windowId,
      first.id,
    );
    const resultUrl = `${extensionBase}/pages/tab_full_text_search.html`;
    const count = () =>
      worker.evaluate(
        async (url) => (await chrome.tabs.query({})).filter((tab) => tab.url === url).length,
        resultUrl,
      );
    assert(await count() === 1, "复用前结果页数量不正确");
    await options.goto(`${extensionBase}/pages/mouse_options.html#toolsOverview`, {
      waitUntil: "load",
    });
    await options.waitForFunction(
      () => document.querySelector(".browser-toolbox-main")?.dataset.settingsReady === "true",
      {
        timeout: 20000,
      },
    );
    const listUrl = `${extensionBase}/pages/tab_list.html`;
    const listTarget = browser.waitForTarget(
      (item) => item.type() === "page" && item.url() === listUrl,
      {
        timeout: 15000,
      },
    );
    await worker.evaluate(
      ({ url, windowId }) => chrome.tabs.create({ url, windowId, active: false }),
      { url: listUrl, windowId: firstWindow },
    );
    const list = await (await listTarget).page();
    await guardPageNetwork(list, fixture.origin, blocked);
    await list.waitForSelector("#query");
    await assertResultWindow(list, result);
    for (const [name, page] of [["设置页", options], ["标签列表", list], ["结果页", result]]) {
      for (const mode of ["direct", "ft"]) {
        await reopenFromPopup(page, mode);
        await assertResultUnchanged(result, first);
        assert(await count() === 1, `${name}入口意外创建重复结果页`);
        console.log(`扩展页复用已验证：${name}/${mode}`);
      }
    }
    for (const [name, page] of [["网页", source], ["设置页", options]]) {
      for (const mode of ["direct", "ft"]) {
        await reopenFromPopup(page, mode, null, true, {
          hostBlur: true,
          nativeTrigger: name === "网页" && mode === "direct",
        });
        await assertResultUnchanged(result, first);
        assert(await count() === 1, `${name}焦点回归意外创建重复结果页`);
        console.log(`弹窗焦点复用已验证：${name}/${mode}`);
      }
    }
    await stage("F12 结果页自身复用与同文档焦点证明", async () => {
      const documentId = await worker.evaluate((id) => {
        const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
        return page?.alive && page.port && page.documentId === page.firstDocumentId
          ? page.documentId
          : null;
      }, first.id);
      assert(typeof documentId === "string" && documentId.length > 0, "结果页缺少已授权文档");
      for (const mode of ["direct", "ft"]) {
        await reopenFromPopup(result, mode, null, true, { hostBlur: true, sameResult: true });
        await assertResultUnchanged(result, first);
        const sameAuthorizedDocument = await worker.evaluate(async ({ id, documentId }) => {
          const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
          const tab = await chrome.tabs.get(id);
          const contexts = await chrome.runtime.getContexts({ documentIds: [documentId] });
          return !!page?.alive && !!page.port && page.documentId === documentId &&
            page.firstDocumentId === documentId && tab.active === true &&
            contexts.length === 1 && contexts[0].contextType === "TAB" &&
            contexts[0].tabId === id && contexts[0].documentId === documentId &&
            contexts[0].windowId === tab.windowId && contexts[0].incognito === false;
        }, { id: first.id, documentId });
        assert(sameAuthorizedDocument && await count() === 1, "结果页自身复用改变了文档或授权");
        console.log(`结果页同文档焦点证明已验证：${mode}`);
      }
    });
    await list.close();

    // 同窗口严格焦点检查完成后，再创建第二个真实普通窗口检验隔离。
    otherWindow = await worker.evaluate(
      async (url) => await chrome.windows.create({ url, type: "normal", focused: false }),
      `${fixture.origin}/other.html`,
    );
    assert(Number.isInteger(otherWindow.id), "第二个真实浏览器窗口未创建");
    const otherTarget = await browser.waitForTarget(
      (item) => item.type() === "page" && item.url() === `${fixture.origin}/other.html`,
      { timeout: 15000 },
    );
    await guardPageNetwork(await otherTarget.page(), fixture.origin, blocked);
    // 另一窗口独立创建搜索页，随后分别验证两窗口只复用自己的实例。
    const otherListUrl = `${extensionBase}/pages/tab_list.html#other-window`;
    const otherListTarget = browser.waitForTarget(
      (item) => item.type() === "page" && item.url() === otherListUrl,
      {
        timeout: 15000,
      },
    );
    const otherListTab = await worker.evaluate(
      ({ url, windowId }) => chrome.tabs.create({ url, windowId, active: true }),
      { url: otherListUrl, windowId: otherWindow.id },
    );
    const otherList = await (await otherListTarget).page();
    await guardPageNetwork(otherList, fixture.origin, blocked);
    await otherList.waitForSelector("#query");
    await worker.evaluate(async ({ windowId, tabId }) => {
      await chrome.windows.update(windowId, { focused: true });
      await chrome.tabs.update(tabId, { active: true });
    }, { windowId: otherWindow.id, tabId: otherListTab.id });
    const beforeTargets = new Set(browser.targets());
    await reopenFromPopup(otherList, "direct", otherWindow.id, false);
    const secondTarget = await browser.waitForTarget((item) =>
      !beforeTargets.has(item) &&
      item.type() === "page" && item.url() === resultUrl, { timeout: 15000 });
    const second = await secondTarget.page();
    await guardPageNetwork(second, fixture.origin, blocked);
    await second.waitForFunction(() =>
      !document.querySelector("#search-submit")?.disabled &&
      document.querySelector("#search-scope")?.value === "current" &&
      document.querySelector("#search-query")?.value === "" &&
      document.querySelector("#search-results")?.dataset.state === "idle", { timeout: 15000 });
    await assertResultWindow(second, otherList);
    await assertActiveInWindow(second, otherWindow.id, true);
    await second.waitForFunction(() =>
      document.hasFocus() && !document.hidden &&
      document.activeElement === document.querySelector("#search-query"), { timeout: 15000 });
    const secondState = await resultSnapshot(second);
    assert(
      secondState.id !== first.id && !secondState.authority.session && await count() === 2,
      "另一窗口没有独立的空结果页",
    );
    await assertResultUnchanged(result, first, false);
    console.log("另一窗口独立空结果页已验证");
    await reopenFromPopup(otherList, "ft", otherWindow.id);
    await assertActiveInWindow(second, otherWindow.id, true);
    await assertResultUnchanged(second, secondState);
    await assertResultUnchanged(result, first, false);
    assert(await count() === 2, "另一窗口重复打开或串用了已有结果");
    await worker.evaluate(async (windowId) => {
      await chrome.windows.update(windowId, { focused: true });
    }, firstWindow);
    await reopenFromPopup(options, "ft", firstWindow);
    await assertActiveInWindow(result, firstWindow, true);
    await assertResultUnchanged(result, first);
    await assertResultUnchanged(second, secondState, false);
    assert(await count() === 2, "跨窗口再次打开结果发生串用或重复");
    await second.close();
    await otherList.close();
    await clickReal(result, result, checkbox);
    assert(!await result.$eval(checkbox, (input) => input.checked), "测试结束后未恢复原勾选状态");
  });
  await stage("F01 两个普通窗口同时打开时当前范围不跨窗", async () => {
    const otherReady = await worker.evaluate(async ({ windowId, url }) => {
      const tabs = await chrome.tabs.query({ windowId });
      return tabs.some((tab) =>
        tab.url === url && tab.status === "complete" && tab.incognito === false
      );
    }, { windowId: otherWindow.id, url: `${fixture.origin}/other.html` });
    assert(otherReady, "第二普通窗口的合成来源未实际加载");
    await search("免费额度", "current");
    const paths = await visiblePaths();
    assert(
      paths.length === 3 && ["/one.html", "/two.html", "/three.html"].every((name) =>
        paths.includes(name)
      ) &&
        !paths.includes("/other.html"),
      "双窗口当前范围意外跨窗或遗漏命中",
    );
    const resultId = await tabId(result);
    const counts = await worker.evaluate((id) => {
      const rows =
        globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id)?.session?.pages || [];
      return {
        complete: rows.filter((row) => row.status === "complete").length,
        skipped: rows.filter((row) => row.status === "skipped").length,
        matched: rows.filter((row) => row.matchCount > 0).length,
        hits: rows.reduce((sum, row) => sum + row.matchCount, 0),
      };
    }, resultId);
    assert(
      counts.complete === 4 && counts.skipped === 2 && counts.matched === 3 && counts.hits === 3,
      "双窗口当前范围的完整、跳过或命中计数不正确",
    );
  });
  await stage("F01 所有普通窗口和指定标签范围", async () => {
    // 上一场景真实激活过第二窗口；重建原有的未聚焦窗口，避免无头平台残留最近焦点。
    const otherUrl = `${fixture.origin}/other.html`;
    const sourceWindow = await worker.evaluate(
      async (id) => (await chrome.tabs.get(id)).windowId,
      await tabId(source),
    );
    await worker.evaluate((id) => chrome.windows.remove(id), otherWindow.id);
    await waitFor(
      () =>
        worker.evaluate(
          async (url) => !(await chrome.tabs.query({})).some((tab) => tab.url === url),
          otherUrl,
        ),
      "上一场景的第二窗口未关闭",
    );
    const beforeOtherTargets = new Set(browser.targets());
    const originalOtherTarget = browser.waitForTarget(
      (item) => !beforeOtherTargets.has(item) && item.type() === "page" && item.url() === otherUrl,
      { timeout: 15000 },
    );
    otherWindow = await worker.evaluate(
      (url) => chrome.windows.create({ url, type: "normal", focused: false }),
      otherUrl,
    );
    const originalOtherPage = await (await originalOtherTarget).page();
    await guardPageNetwork(originalOtherPage, fixture.origin, blocked);
    await originalOtherPage.waitForFunction(() => document.readyState === "complete", {
      timeout: 15000,
    });
    await waitFor(
      () =>
        worker.evaluate(async (windowId) => {
          const [last] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          return last?.windowId === windowId;
        }, sourceWindow),
      "来源窗口没有恢复为最近聚焦窗口",
    );
    await search("免费额度", "all");
    const paths = await visiblePaths();
    assert(paths.length === 4 && paths.includes("/other.html"), "所有窗口未包含另一普通窗口");
    const before = new Set(browser.targets());
    await panelOn(source, "Show tab list", "BrowserToolbox.showTabList");
    await source.keyboard.press("Enter");
    const listTarget = await browser.waitForTarget(
      (item) =>
        !before.has(item) && item.type() === "page" &&
        item.url() === `${extensionBase}/pages/tab_list.html`,
      { timeout: 15000 },
    );
    const list = await listTarget.page();
    // 多选联动按桌面列表验证，窄窗展开由标签管理专项单独覆盖。
    await list.setViewport({ width: 1440, height: 1100 });
    await guardPageNetwork(list, fixture.origin, blocked);
    for (const page of [source, two]) {
      const id = await tabId(page);
      await clickReal(list, list, `#tabs input[data-tab-id="${id}"]`);
    }
    await list.waitForFunction(() => !document.querySelector("#search-selected-tabs")?.disabled, {
      timeout: 15000,
    });
    await clickReal(list, list, "#search-selected-tabs");
    await result.waitForFunction(() => !document.querySelector("#selection-offer")?.hidden, {
      timeout: 15000,
    });
    await result.bringToFront();
    await clickReal(result, result, '[data-action="accept-selection"]');
    await result.waitForFunction(() =>
      document.querySelector("#search-scope")?.value === "selected"
    );
    await search("免费额度", "selected");
    const selectedPaths = await visiblePaths();
    assert(
      selectedPaths.length === 2 && selectedPaths.includes("/one.html") &&
        selectedPaths.includes("/two.html"),
      "指定标签的快照范围不正确",
    );
    await list.close();
  });
  await stage("F03 同段多命中、原页定位、返回与选中保持", async () => {
    multi = await openFixture("multi");
    await search("额度", "current");
    const id = await resultPageId("/multi.html");
    assert(id, "多命中样例未显示");
    const row = `.result-page[data-page-id="${id}"] .result-block:has([data-role="hit-index"])`;
    assert(
      await result.$eval(
        row,
        (node) =>
          node.querySelectorAll("mark").length === 2 &&
          node.querySelectorAll('[data-role="hit-index"] option').length === 2,
      ),
      "同一段的两处命中未合并或不可选择",
    );
    await clickReal(result, result, `${row} [data-role="select-block"]`);
    await result.keyboard.down("Shift");
    await result.keyboard.press("Tab");
    await result.keyboard.up("Shift");
    assert(
      await result.evaluate((selector) => document.activeElement?.matches(selector), row),
      "键盘未回到段落行",
    );
    await result.keyboard.press("Space");
    assert(
      !await result.$eval(`${row} [data-role="select-block"]`, (node) => node.checked),
      "键盘空格未取消选择",
    );
    await result.keyboard.press("Space");
    assert(
      await result.$eval(`${row} [data-role="select-block"]`, (node) => node.checked),
      "键盘空格未恢复选择",
    );
    await result.keyboard.press("Tab");
    await result.keyboard.press("Tab");
    assert(
      await result.$eval(
        `${row} [data-role="hit-index"]`,
        (node) => document.activeElement === node,
      ),
      "键盘未到达命中位置选择框",
    );
    await result.keyboard.press("2");
    assert(
      await result.$eval(`${row} [data-role="hit-index"]`, (node) => node.selectedIndex === 1),
      "真实键盘未选择同段第二个命中",
    );
    await clickReal(result, result, `${row} [data-action="locate"]`);
    await waitFor(
      async () => (await shadowState(multi, "return"))?.highlight,
      "原页未出现实际高亮",
    );
    const before = await result.evaluate(() => ({
      y: scrollY,
      focus: document.activeElement?.dataset.focusKey,
    }));
    const second = await shadowState(multi, "previous");
    assert(!second.disabled, "第二个命中未允许上一处");
    await clickNavigation(multi, "previous");
    await waitFor(async () => {
      const first = await shadowState(multi, "next");
      return first?.mark && second.mark &&
        (Math.abs(first.mark.x - second.mark.x) > 1 || Math.abs(first.mark.y - second.mark.y) > 1);
    }, "上一处未移动到同段的首个命中");
    await clickNavigation(multi, "next");
    await waitFor(async () => {
      const current = await shadowState(multi, "return");
      return current?.mark && second.mark && Math.abs(current.mark.x - second.mark.x) < 1 &&
        Math.abs(current.mark.y - second.mark.y) < 1;
    }, "下一处未返回同段的第二个命中");
    await clickNavigation(multi, "return");
    await result.waitForFunction(
      (id) =>
        document.querySelector(`.result-page[data-page-id="${id}"] [data-role="select-block"]`)
          ?.checked === true,
      { timeout: 10000 },
      id,
    );
    assert(
      await result.$eval("#search-query", (node) => node.value === "额度"),
      "从原页返回后查询或勾选丢失",
    );
    const after = await result.evaluate(() => ({
      y: scrollY,
      focus: document.activeElement?.dataset.focusKey,
    }));
    assert(
      before.focus && before.focus === after.focus && Math.abs(before.y - after.y) <= 1,
      "从原页返回后结果页滚动或焦点丢失",
    );
    await clickReal(result, result, `${row} [data-action="locate"]`);
    await waitFor(async () => (await shadowState(multi, "return"))?.host, "原页定位未恢复");
    await multi.bringToFront();
    await keyStroke(multi, "Escape");
    await waitFor(
      async () => !(await shadowState(multi, "return"))?.host,
      "真实 Escape 未关闭原页控件",
    );
    await result.bringToFront();
    const firstId = await resultPageId("/one.html");
    await clickReal(
      result,
      result,
      `.result-page[data-page-id="${firstId}"] [data-action="locate"]`,
    );
    await waitFor(async () => (await shadowState(source, "previous"))?.host, "首个命中未定位");
    assert((await shadowState(source, "previous")).disabled === true, "首个命中错误允许上一处");
    await clickNavigation(source, "return");
    await result.bringToFront();
    await clickReal(result, result, `.result-page[data-page-id="${id}"] [data-action="show-more"]`);
    const lastBlock = await result.$eval(
      `.result-page[data-page-id="${id}"]`,
      (node) => [...node.querySelectorAll(".result-block")].at(-1)?.dataset.blockId,
    );
    await clickReal(
      result,
      result,
      `.result-block[data-block-id="${lastBlock}"] [data-action="locate"]`,
    );
    await waitFor(async () => (await shadowState(multi, "next"))?.host, "末个命中未定位");
    assert((await shadowState(multi, "next")).disabled === true, "末个命中错误允许下一处");
    await clickNavigation(multi, "return");
  });
  await stage("F03 前后跳来源变化时提示并保留返回", async () => {
    await search("免费额度", "current");
    const firstId = await resultPageId("/one.html");
    await clickReal(
      result,
      result,
      `.result-page[data-page-id="${firstId}"] [data-action="locate"]`,
    );
    await waitFor(async () => (await shadowState(source, "next"))?.highlight, "首个来源未高亮");
    const original = await two.$eval("#hit-two", (node) => node.textContent);
    await two.$eval("#hit-two", (node) => {
      node.textContent = "合成内容已更改。";
    });
    await clickNavigation(source, "next");
    const expected =
      JSON.parse(await Deno.readTextFile(path.join(root, "_locales/en/messages.json")))
        .tabFullTextNavigationFailed.message;
    await waitFor(async () => {
      const state = await shadowState(source, "return", false, expected);
      return state?.errorVisible && state.errorMatches;
    }, "前后跳失败后未显示可访问的本地化提示");
    assert(!(await shadowState(source, "return")).disabled, "失败后返回结果按钮不可用");
    await clickNavigation(source, "return");
    await two.$eval("#hit-two", (node, value) => {
      node.textContent = value;
    }, original);
  });
  await stage("F02 普通字符、符号和大小写", async () => {
    await search("http", "current");
    let id = await resultPageId("/multi.html");
    assert(
      await result.$$eval(`.result-page[data-page-id="${id}"] mark`, (nodes) => nodes.length) === 2,
      "未区分大小写时两处命中数量不正确",
    );
    await clickReal(result, result, "#search-match-case");
    await search("http", "current");
    id = await resultPageId("/multi.html");
    assert(
      await result.$$eval(`.result-page[data-page-id="${id}"] mark`, (nodes) => nodes.length) === 1,
      "区分大小写后命中数量不正确",
    );
    for (const query of ["C++", "a.b", "[429]"]) {
      await search(query, "current");
      id = await resultPageId("/multi.html");
      assert(
        id &&
          await result.$$eval(
              `.result-page[data-page-id="${id}"] mark`,
              (nodes) => nodes.length,
            ) === 1,
        "符号未按普通文字匹配",
      );
    }
    await clickReal(result, result, "#search-match-case");
  });
  await stage("F03 同地址不同标签分别呈现", async () => {
    const duplicate = await openFixture("one");
    await search("免费额度", "current");
    const entries = await result.$$eval(
      "#matched-pages .result-page",
      (rows) =>
        rows.filter((row) =>
          new URL(row.querySelector(".page-url").textContent).pathname === "/one.html"
        )
          .map((row) => row.dataset.pageId),
    );
    assert(entries.length === 2 && new Set(entries).size === 2, "同网址的两个标签被错误合并");
    await duplicate.close();
  });
  await stage("F01 标签列表 21 项、多选与原有点击行为", async () => {
    const batch = [];
    for (let index = 0; index < 22; index++) {
      const page = await browser.newPage();
      await guardPageNetwork(page, fixture.origin, blocked);
      await page.goto(`${fixture.origin}/empty.html?batch=${index}`, { waitUntil: "load" });
      batch.push(page);
    }
    const before = new Set(browser.targets());
    await panelOn(source, "Show tab list", "BrowserToolbox.showTabList");
    await source.keyboard.press("Enter");
    const target = await browser.waitForTarget(
      (item) =>
        !before.has(item) && item.type() === "page" &&
        item.url() === `${extensionBase}/pages/tab_list.html`,
      { timeout: 15000 },
    );
    const list = await target.page();
    await list.setViewport({ width: 1440, height: 1100 });
    await guardPageNetwork(list, fixture.origin, blocked);
    for (const [index, page] of batch.slice(0, 21).entries()) {
      const id = await tabId(page);
      await clickReal(list, list, `#tabs input[data-tab-id="${id}"]`);
      await list.waitForFunction(
        (count) => document.querySelectorAll("#selected-tabs > li").length === count,
        { timeout: 10000 },
        index + 1,
      );
    }
    await list.waitForFunction(() => !document.querySelector("#search-selected-tabs")?.disabled, {
      timeout: 15000,
    });
    const batchIds = await Promise.all(batch.slice(0, 21).map((page) => tabId(page)));
    assert(
      JSON.stringify(await list.$$eval("#selected-tabs button[data-remove-tab-id]", (nodes) =>
        nodes.map((node) => Number(node.dataset.removeTabId)))) === JSON.stringify(batchIds),
      "已选清单必须展示全部 21 项并保持勾选顺序",
    );
    await clickReal(list, list, `#selected-tabs button[data-remove-tab-id="${batchIds[20]}"]`);
    await clickReal(list, list, "#convert-selected-tabs");
    await list.waitForFunction(() =>
      document.querySelector("#markdown-batch-dialog")?.open &&
      !document.querySelector("#markdown-batch-start")?.disabled &&
      document.querySelectorAll("#markdown-batch-preview > li").length === 20,
    { timeout: 20000 });
    assert(
      await list.$$eval("#markdown-batch-preview > li", (nodes) =>
        nodes.every((node) => node.textContent.trim().length > 0)),
      "恰好 20 页时必须显示真实范围预览，而非空项",
    );
    await clickReal(list, list, "#markdown-batch-cancel");
    await clickReal(list, list, `#tabs input[data-tab-id="${batchIds[20]}"]`);
    assert(
      !await list.$eval("#convert-selected-tabs", (node) => node.disabled),
      "超过 20 页时应允许用户触发准确的超限提示",
    );
    await clickReal(list, list, "#convert-selected-tabs");
    assert(
      await list.$eval(
        "#tab-list-status",
        (node) => node.textContent === BrowserToolboxI18n.message("tabManageOverLimit")
          .replaceAll("{count}", "1"),
      ),
      "21 页必须准确提示超出 1 页",
    );
    assert(
      await list.$$eval("#selected-tabs > li", (nodes) => nodes.length) === 21 &&
        !await list.$eval("#markdown-batch-dialog", (dialog) => dialog.open),
      "21 页不得截取前 20 页或打开可执行的转稿预览",
    );
    const middleId = await tabId(batch[21]);
    const middleSelector = `#tabs button[data-action="activate"][data-tab-id="${middleId}"]`;
    await list.evaluate(() => {
      document.addEventListener("auxclick", (event) => {
        if (event.isTrusted && event.button === 1) globalThis.__fullTextTrustedMiddle = true;
      }, true);
      document.addEventListener("pointermove", (event) => {
        if (event.isTrusted) globalThis.__fullTextListPointer = event.target?.dataset?.tabId;
      }, true);
    });
    const middle = await list.waitForSelector(middleSelector, { visible: true });
    await middle.hover();
    await list.waitForFunction((id) => globalThis.__fullTextListPointer === String(id), {
      timeout: 5000,
    }, middleId);
    await list.mouse.down({ button: "middle" });
    await list.mouse.up({ button: "middle" });
    await list.waitForFunction(() => globalThis.__fullTextTrustedMiddle === true, {
      timeout: 5000,
    });
    await waitFor(() =>
      worker.evaluate(async (id) => {
        try {
          await chrome.tabs.get(id);
          return false;
        } catch (_) {
          return true;
        }
      }, middleId), "中键未关闭对应合成标签");
    assert(!list.isClosed(), "中键关闭标签时错误关闭列表");
    await clickReal(list, list, "#search-selected-tabs");
    await result.waitForFunction(() => !document.querySelector("#selection-offer")?.hidden, {
      timeout: 15000,
    });
    await result.bringToFront();
    await clickReal(result, result, '[data-action="accept-selection"]');
    await search("此页没有查询示例", "selected");
    assert((await visiblePaths()).length === 21, "21 个指定标签未全部参与真实搜索");
    await list.bringToFront();
    const sourceId = await tabId(source);
    await clickReal(list, list, `#tabs button[data-action="activate"][data-tab-id="${sourceId}"]`);
    await waitFor(
      () => worker.evaluate(async (id) => (await chrome.tabs.get(id)).active, sourceId),
      "有选择时普通点击没有切换到目标标签",
    );
    assert(!list.isClosed() && await list.$$eval("#selected-tabs > li", (nodes) => nodes.length) === 21,
      "有选择时切换必须保留列表及全部已选项");
    await list.bringToFront();
    await clickReal(list, list, "#clear-selection");
    await clickReal(list, list, `#tabs button[data-action="activate"][data-tab-id="${sourceId}"]`);
    await waitFor(() => list.isClosed(), "无选择时普通点击后标签列表没有关闭");
    assert(
      await worker.evaluate(async (id) => (await chrome.tabs.get(id)).active, sourceId),
      "普通点击没有切换到目标标签",
    );
    for (const page of batch.slice(0, 21)) await page.close();
  });
  await stage("F02/F03 保护区两侧同段命中、定位与摘录隔离", async () => {
    const protectedPage = await openFixture("protected-passage");
    await search("TESTDUALMARK", "current");
    const id = await resultPageId("/protected-passage.html");
    assert(id, "受保护区样例未出现在结果中");
    const article = `.result-page[data-page-id="${id}"]`;
    assert(
      await result.$eval(article, (node) =>
        node.querySelectorAll(".result-block").length === 1 &&
        node.querySelectorAll('[data-role="select-block"]').length === 1 &&
        node.querySelectorAll("mark").length === 2 &&
        node.querySelectorAll('[data-role="hit-index"] option').length === 2),
      "受保护区两侧应为一个可勾选段落和两处独立命中",
    );
    await clickReal(result, result, `${article} [data-role="select-block"]`);
    await clickReal(result, result, `${article} [data-action="locate"]`);
    await waitFor(
      async () => (await shadowState(protectedPage, "next"))?.highlight,
      "受保护区前的首个命中未定位",
    );
    const first = await shadowState(protectedPage, "next");
    assert(first.disabled === false, "受保护区后的第二处命中不可到达");
    await clickNavigation(protectedPage, "next");
    await waitFor(async () => {
      const second = await shadowState(protectedPage, "return");
      return second?.mark && first.mark &&
        (Math.abs(second.mark.x - first.mark.x) > 1 || Math.abs(second.mark.y - first.mark.y) > 1);
    }, "受保护区后的命中未独立定位");
    await clickNavigation(protectedPage, "return");
    await result.bringToFront();
    await clickReal(result, result, "#preview-excerpts");
    await result.waitForFunction(() =>
      document.querySelector("#extract-dialog")?.open &&
      document.querySelector("#extract-content")?.value.length > 0, { timeout: 15000 });
    assert(
      await result.$eval(
        "#extract-content",
        (node) =>
          (node.value.match(/TESTDUALMARK/g) || []).length === 2 &&
          !node.value.includes("HIDDENSYNTHETIC"),
      ),
      "摘录缺少可见正文或包含受保护值",
    );
    await clickReal(result, result, '[data-action="close-extract"]');
    const protectedId = await tabId(protectedPage), resultId = await tabId(result);
    for (const query of ["MARKTEST", "MARK TEST"]) {
      await search(query, "current");
      const status = await worker.evaluate(({ protectedId, resultId }) => {
        const session = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(resultId)
          ?.session;
        const row = session?.pages.find((item) => item.tabId === protectedId);
        return row && { status: row.status, count: row.matchCount };
      }, { protectedId, resultId });
      assert(
        status?.status === "complete" && status.count === 0 && (await visiblePaths()).length === 0,
        "跨界查询目标未完整搜索或错误命中",
      );
    }
    await protectedPage.close();
  });
  await stage("F02/F03 未投影文字与 CSS 块边界", async () => {
    const rendered = await browser.newPage();
    await guardPageNetwork(rendered, fixture.origin, blocked);
    try {
      await rendered.goto(`${fixture.origin}/empty.html?render-boundaries`, { waitUntil: "load" });
      const layout = await rendered.evaluate(() => {
        document.body.innerHTML = `<main>
          <p>RENDERVISIBLEANCHOR<test-render><span>RENDERHIDDENTOKEN</span></test-render>可见结尾</p>
          <p id="inline">RENDERINLINE<strong>CONTROL</strong></p>
          <p id="split"><span style="display:block">RENDERBLOCK</span><span style="display:block">CONTROL</span></p>
        </main>`;
        const host = document.querySelector("test-render");
        host.attachShadow({ mode: "open" }).innerHTML = "<b>组件正文</b>";
        const hidden = host.querySelector("span");
        const range = document.createRange();
        range.selectNodeContents(hidden);
        return {
          unassigned: hidden.assignedSlot === null,
          noRects: range.getClientRects().length === 0,
          omitted: !document.body.innerText.includes("RENDERHIDDENTOKEN"),
          inline: document.querySelector("#inline").innerText === "RENDERINLINECONTROL",
          split: document.querySelector("#split").innerText === "RENDERBLOCK\nCONTROL",
        };
      });
      assert(Object.values(layout).every(Boolean), "合成页面的渲染边界不符合预期");
      const renderedId = await tabId(rendered), resultId = await tabId(result);
      assert(Number.isInteger(renderedId) && Number.isInteger(resultId), "渲染样例标签无法识别");
      const scan = async () =>
        await worker.evaluate(({ renderedId, resultId }) => {
          const session = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(resultId)
            ?.session;
          const row = session?.pages.find((item) => item.tabId === renderedId);
          return row && { status: row.status, count: row.matchCount };
        }, { renderedId, resultId });

      await search("RENDERHIDDENTOKEN", "current");
      let status = await scan();
      assert(status?.status === "complete" && status.count === 0 &&
        (await visiblePaths()).length === 0, "未投影文字被搜索命中或来源未完整扫描");

      await search("RENDERVISIBLEANCHOR", "current");
      status = await scan();
      const id = await resultPageId("/empty.html");
      assert(status?.status === "complete" && status.count === 1 && id &&
        (await visiblePaths()).length === 1, "未投影节点相邻的可见文字未正确命中");
      await clickReal(result, result, `.result-page[data-page-id="${id}"] [data-role="select-block"]`);
      await clickReal(result, result, "#preview-excerpts");
      await result.waitForFunction(() =>
        document.querySelector("#extract-dialog")?.open &&
        document.querySelector("#extract-content")?.value.length > 0, { timeout: 15000 });
      assert(await result.$eval("#extract-content", (node) =>
        node.value.includes("RENDERVISIBLEANCHOR") && !node.value.includes("RENDERHIDDENTOKEN")),
      "可见文字摘录缺失或夹带未投影文字");
      await clickReal(result, result, '[data-action="close-extract"]');

      await search("RENDERINLINECONTROL", "current");
      status = await scan();
      assert(status?.status === "complete" && status.count === 1 &&
        (await visiblePaths()).length === 1, "正常行内文字未匹配");

      await search("RENDERBLOCKCONTROL", "current");
      status = await scan();
      assert(status?.status === "complete" && status.count === 0 &&
        (await visiblePaths()).length === 0, "CSS 分块被错误拼成连续词");
    } finally {
      await rendered.close();
    }
  });
  await stage("F03 长文本远端命中定位", async () => {
    longPage = await openFixture("long");
    await search("F03_FAR_MARKER", "current");
    const id = await resultPageId("/long.html");
    assert(id, "长文本命中未显示");
    await clickReal(result, result, `.result-page[data-page-id="${id}"] [data-action="locate"]`);
    await waitFor(async () => (await shadowState(longPage, "return"))?.highlight, "长文本未高亮");
    assert(await longPage.evaluate(() => scrollY > 500), "定位未滚到长段的实际命中处");
    await clickNavigation(longPage, "return");
  });
  await stage("F02 查询及内容不写存储、地址或历史", async () => {
    await openFixture("sentinel");
    const marker = "ZXQ_SYNTHETIC_QUERY_762910";
    await search(marker, "current");
    const paths = await visiblePaths();
    assert(paths.length === 1 && paths[0] === "/sentinel.html", "合成哨兵未完成真实搜索");
    const clean = await worker.evaluate(async (marker) => {
      const [sync, local, tabs, history] = await Promise.all([
        chrome.storage.sync.get(null),
        chrome.storage.local.get(null),
        chrome.tabs.query({}),
        chrome.history.search({ text: marker, maxResults: 100 }),
      ]);
      return !JSON.stringify(sync).includes(marker) && !JSON.stringify(local).includes(marker) &&
        tabs.every((tab) => !String(tab.url || "").includes(marker)) && history.length === 0;
    }, marker);
    assert(clean, "查询或正文留在持久存储、标签地址或历史中");
  });
  let nativePopupFailure;
  try {
    await stage("F12 原生工具栏弹窗的两个真实入口", async () => {
      await result.close();
      result = null;
      let before = new Set(browser.targets());
      await clickNativePopup("#browser-toolbox-open-full-text-search");
      console.log("原生弹窗：直接入口收到真实指针并完成按下释放");
      let target = await browser.waitForTarget(
        (item) =>
          !before.has(item) && item.type() === "page" &&
          item.url() === `${extensionBase}/pages/tab_full_text_search.html`,
        { timeout: 15000 },
      );
      result = await target.page();
      console.log("原生弹窗：直接入口已打开结果页");
      await guardPageNetwork(result, fixture.origin, blocked);
      await result.waitForFunction(
        () =>
          document.querySelector("#search-scope")?.value === "current" &&
          !document.querySelector("#search-submit")?.disabled,
        { timeout: 15000 },
      );
      await assertResultWindow(result);
      await result.close();
      result = null;
      const popup = await clickNativePopup("#browser-toolbox-open-command-center", true);
      console.log("原生弹窗：命令中心入口收到真实指针并完成按下释放");
      try {
        await preparePopupFt(popup);
        before = new Set(browser.targets());
        await commitPopupFt(popup);
        target = await browser.waitForTarget(
          (item) =>
            !before.has(item) && item.type() === "page" &&
            item.url() === `${extensionBase}/pages/tab_full_text_search.html`,
          { timeout: 15000 },
        );
        result = await target.page();
        console.log("原生命令中心：全文搜索已打开结果页");
        await guardPageNetwork(result, fixture.origin, blocked);
        await result.waitForFunction(
          () =>
            document.querySelector("#search-scope")?.value === "current" &&
            !document.querySelector("#search-submit")?.disabled,
          { timeout: 15000 },
        );
        await assertResultWindow(result);
      } finally {
        await popup.session.detach().catch(() => {});
      }
    });
  } catch (error) {
    // 保留失败状态，同时继续收集互不依赖的键盘和本地化证据。
    nativePopupFailure = error;
    console.error(`原生弹窗失败详情：${error.message}`);
  }
  let keyboardFailure;
  try {
    await stage("F12 自定义按键及 Vimium 默认键回归", async () => {
      await result?.close();
      result = null;
      await options.bringToFront();
      await clickReal(options, options, 'button[data-section="keyboard"]');
      await options.waitForFunction(() =>
        !document.querySelector('[data-panel="keyboard"]')?.hidden
      );
      await clickReal(options, options, "#key-mappings");
      await clearWithKeys(options, options, "#key-mappings");
      await options.keyboard.type("map q BrowserToolbox.openTabFullTextSearch");
      await clickReal(options, options, "#save-settings");
      await options.waitForFunction(() =>
        document.querySelector("#save-settings")?.disabled &&
        document.querySelector("#save-status")?.textContent.trim() ===
          BrowserToolboxI18n.message("saved"), { timeout: 30000 });
      await waitFor(
        () =>
          worker.evaluate(async () =>
            (await chrome.storage.session.get("normalModeKeyStateMapping"))
              .normalModeKeyStateMapping
              ?.q?.command ===
              "BrowserToolbox.openTabFullTextSearch"
          ),
        "自定义映射未生效",
      );
      await source.reload({ waitUntil: "load" });
      await waitForSourceReady(worker, source, "q", "BrowserToolbox.openTabFullTextSearch");
      const before = new Set(browser.targets());
      await source.keyboard.press("q");
      let target;
      try {
        target = await browser.waitForTarget(
          (item) =>
            !before.has(item) && item.type() === "page" &&
            item.url() === `${extensionBase}/pages/tab_full_text_search.html`,
          { timeout: 15000 },
        );
      } catch (error) {
        const sourceId = await tabId(source);
        const details = await worker.evaluate(async (id) => {
          const tab = await chrome.tabs.get(id);
          const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
          return {
            active: tab.active,
            resultPages: [...coordinator.pages.values()].map((page) => ({
              alive: page.alive,
              sameWindow: page.windowId === tab.windowId,
              connected: Boolean(page.port),
            })),
          };
        }, sourceId);
        throw new Error(`自定义按键未打开新结果：${JSON.stringify(details)}`, { cause: error });
      }
      result = await target.page();
      await guardPageNetwork(result, fixture.origin, blocked);
      await result.waitForFunction(() => !document.querySelector("#search-submit")?.disabled, {
        timeout: 15000,
      });
      await result.close();
      result = null;
      await waitForSourceReady(worker, source, "T", "Vomnibar.activateTabSelection");
      await source.keyboard.press("T");
      const vomnibar = await source.waitForFrame(
        (frame) => frame.url() === `${extensionBase}/pages/vomnibar_page.html`,
        { timeout: 12000 },
      );
      await vomnibar.waitForSelector("#vomnibar-search", { visible: true });
      await keyStroke(source, "Escape");
      await waitForSourceReady(worker, source, "/", "enterFindMode");
      await source.keyboard.press("/");
      const id = await tabId(source);
      await waitFor(
        async () =>
          (await worker.evaluate(async (id) =>
            (await chrome.scripting.executeScript({
              target: { tabId: id },
              world: "ISOLATED",
              func: () =>
                typeof Mode !== "undefined" && Mode.modes.some((mode) => mode.name === "find"),
            }))[0]?.result, id)) === true,
        "斜线未打开原有页内查找",
      );
      await keyStroke(source, "Escape");
      await waitForSourceReady(worker, source, "*", "findSelected");
      await source.$eval("#hit-one strong", (node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await source.keyboard.press("*");
      await waitFor(
        async () =>
          (await worker.evaluate(async (id) =>
            (await chrome.scripting.executeScript({
              target: { tabId: id },
              world: "ISOLATED",
              func: () => typeof FindMode !== "undefined" && FindMode.query.rawQuery === "额度",
            }))[0]?.result, id)) === true,
        "星号未按原有行为查找选中文字",
      );
    });
  } catch (error) {
    keyboardFailure = error;
    console.error(`快捷键失败详情：${error.message}`);
  }
  let localizationPhase = "关闭旧搜索页";
  await stage("F12 五语、明暗主题、窄屏及真实 200% 放大", async () => {
    await result?.close();
    result = null;
    for (const page of await browser.pages()) {
      if (page.url() === `${extensionBase}/pages/tab_full_text_search.html`) await page.close();
    }
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      localizationPhase = `${locale} 保存语言`;
      await setLanguage(locale);
      localizationPhase = `${locale} 从命令面板新建搜索页`;
      result = await openSearch(source);
      localizationPhase = `${locale} 设置真实缩放`;
      const id = await tabId(result);
      await result.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
      await worker.evaluate(async (tabId) => await chrome.tabs.setZoom(tabId, 2), id);
      assert(
        await worker.evaluate(async (tabId) => await chrome.tabs.getZoom(tabId), id) === 2,
        "浏览器放大倍数未生效",
      );
      await result.waitForFunction(() => document.documentElement.clientWidth <= 210, {
        timeout: 10000,
      });
      const catalog = JSON.parse(
        await Deno.readTextFile(path.join(root, `_locales/${locale}/messages.json`)),
      );
      localizationPhase = `${locale} 搜索和选择结果`;
      await search("免费额度", "current");
      assert((await visiblePaths()).length >= 3, `${locale} 缩放视口没有真实搜索结果`);
      const firstId = await resultPageId("/one.html");
      await clickReal(
        result,
        result,
        `.result-page[data-page-id="${firstId}"] [data-role="select-block"]`,
      );
      const colors = [];
      for (const scheme of ["light", "dark"]) {
        localizationPhase = `${locale}/${scheme} 主题与语言`;
        await result.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
        await result.bringToFront();
        await result.waitForFunction(
          (language, title) =>
            document.documentElement.lang === language.replaceAll("_", "-") &&
            document.querySelector("h1")?.textContent === title,
          { timeout: 10000 },
          locale,
          catalog.tabFullTextTitle.message,
        );
        const inspectA11y = ["zh_CN", "en"].includes(locale) && scheme === "light";
        if (inspectA11y) {
          const tree = await accessibilityTree(result);
          const has = (role, name) => tree.some((node) => node.role === role && node.name === name);
          assert(
            has("searchbox", catalog.tabFullTextQuery.message) &&
              has("button", catalog.tabFullTextSearchButton.message) &&
              has("combobox", catalog.tabFullTextScope.message) &&
              has("checkbox", catalog.tabFullTextMatchCase.message) &&
              has("checkbox", catalog.tabFullTextSelectBlock.message) &&
              tree.some((node) => node.role === "status" && node.polite) &&
              await result.$eval("#search-progress", (node) => Boolean(node.textContent.trim())),
            `${locale} 搜索控件、勾选或实时状态缺少无障碍语义`,
          );
        }
        const layout = await result.evaluate(() => {
          const doc = document.documentElement;
          return {
            width: doc.clientWidth,
            scrollWidth: doc.scrollWidth,
            background: getComputedStyle(document.body).backgroundColor,
          };
        });
        assert(
          layout.width <= 210 && layout.scrollWidth <= layout.width + 1,
          `${locale}/${scheme} 放大后横向溢出`,
        );
        colors.push(layout.background);
        await clickReal(result, result, "#search-query");
        for (let index = 0; index < 3; index++) {
          await result.keyboard.press("Tab");
          const visible = await result.evaluate(() => {
            const item = document.activeElement,
              rect = item?.getBoundingClientRect(),
              doc = document.documentElement;
            return Boolean(
              rect && rect.width > 0 && rect.height > 0 && rect.left >= -1 && rect.top >= -1 &&
                rect.right <= doc.clientWidth + 1 && rect.bottom <= doc.clientHeight + 1,
            );
          });
          assert(visible, `${locale}/${scheme} 键盘焦点超出可见区域`);
        }
        await result.$eval(
          `.result-page[data-page-id="${firstId}"]`,
          (node) => node.scrollIntoView({ block: "start" }),
        );
        if (evidence) {
          await result.screenshot({
            path: path.join(evidence, `result-${locale}-${scheme}-200.png`),
          });
        }
        localizationPhase = `${locale}/${scheme} 打开摘录预览`;
        await clickReal(result, result, "#preview-excerpts");
        await result.waitForFunction(() =>
          document.querySelector("#extract-dialog")?.open &&
          document.querySelector("#extract-content")?.value.length > 0, { timeout: 15000 });
        assert(
          await result.$eval("#extract-body", (body) => {
            const warning = body.querySelector("#extract-warning").getBoundingClientRect();
            return body.scrollTop === 0 && warning.top >= body.getBoundingClientRect().top &&
              warning.bottom <= body.getBoundingClientRect().bottom + 1;
          }),
          `${locale}/${scheme} 新预览应从完整的隐私提示开始`,
        );
        if (inspectA11y) {
          assert(
            await result.$eval(
              "#extract-dialog",
              (dialog) => dialog.contains(document.activeElement),
            ),
            `${locale} 摘录弹窗打开后焦点不在对话框内`,
          );
          const tree = await accessibilityTree(result);
          const has = (role, name) => tree.some((node) => node.role === role && node.name === name);
          assert(
            has("dialog", catalog.tabFullTextPreviewTitle.message) &&
              has("textbox", catalog.tabFullTextPreviewTitle.message) &&
              [
                "tabFullTextClose",
                "tabFullTextCopyMarkdown",
                "tabFullTextDownloadMarkdown",
                "tabFullTextOpenDraft",
              ]
                .every((key) => has("button", catalog[key].message)),
            `${locale} 摘录对话框或操作缺少无障碍名称`,
          );
          await result.keyboard.press("Tab");
          assert(
            await result.$eval(
              "#extract-dialog",
              (dialog) => dialog.contains(document.activeElement),
            ),
            `${locale} 摘录弹窗的键盘焦点逃逸`,
          );
        }
        localizationPhase = `${locale}/${scheme} 摘录布局与正文`;
        assert(
          await result.evaluate((title) => {
            const dialog = document.querySelector("#extract-dialog"),
              rect = dialog.getBoundingClientRect();
            const doc = document.documentElement;
            const close = dialog.querySelector('[data-action="close-extract"]');
            const closeRange = document.createRange();
            closeRange.selectNodeContents(close);
            const titleNode = dialog.querySelector("#extract-title");
            const heading = titleNode?.firstChild;
            const head = dialog.querySelector(".dialog-head").getBoundingClientRect();
            const button = close.getBoundingClientRect();
            const text = heading?.textContent || "";
            let splitWord = false;
            for (const match of text.matchAll(/[A-Za-z]{3,}/g)) {
              const word = document.createRange();
              word.setStart(heading, match.index);
              word.setEnd(heading, match.index + match[0].length);
              if (word.getClientRects().length > 1) splitWord = true;
            }
            return document.querySelector("#extract-title")?.textContent === title &&
              titleNode.getClientRects().length === 1 &&
              dialog.innerText.split(title).length === 2 &&
              dialog.querySelector("#extract-content").getAttribute("aria-labelledby") === "extract-title" &&
              Math.abs(button.right - head.right) <= 1 && Math.abs(button.top - head.top) <= 1 &&
              button.top >= rect.top && button.bottom <= Math.min(rect.bottom, doc.clientHeight) + 1 &&
              button.left >= rect.left && button.right <= rect.right + 1 &&
              rect.left >= -1 && rect.right <= doc.clientWidth + 1 &&
              doc.scrollWidth <= doc.clientWidth + 1 && closeRange.getClientRects().length === 1 &&
              !splitWord;
          }, catalog.tabFullTextPreviewTitle.message),
          `${locale}/${scheme} 摘录对话框显示异常`,
        );
        if (evidence) {
          await result.screenshot({
            path: path.join(evidence, `excerpt-${locale}-${scheme}-200.png`),
          });
        }
        await result.$eval("#extract-content", (node) => node.scrollIntoView({ block: "center" }));
        assert(
          await result.$eval("#extract-content", (node) => {
            const rect = node.getBoundingClientRect(), doc = document.documentElement;
            return node.value.includes("免费额度") && rect.width > 0 && rect.height > 0 &&
              rect.top < doc.clientHeight && rect.bottom > 0;
          }),
          `${locale}/${scheme} 摘录正文不可见或内容不正确`,
        );
        if (evidence) {
          await result.screenshot({
            path: path.join(evidence, `excerpt-content-${locale}-${scheme}-200.png`),
          });
        }
        await clickReal(result, result, '[data-action="close-extract"]');
        if (inspectA11y) {
          assert(
            await result.evaluate(() => document.activeElement?.id === "preview-excerpts"),
            `${locale} 关闭摘录后焦点未返回入口`,
          );
        }
      }
      assert(colors[0] !== colors[1], `${locale} 明暗主题没有实际切换`);
      if (locale === "zh_CN") {
        localizationPhase = `${locale} 恢复桌面视口`;
        await worker.evaluate(async (tabId) => await chrome.tabs.setZoom(tabId, 1), id);
        await result.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
        await result.waitForFunction(() => document.documentElement.clientWidth >= 1200, {
          timeout: 10000,
        });
        await result.evaluate(() => scrollTo(0, 0));
        assert(
          await result.$eval("#search-submit", (button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            return range.getClientRects().length === 1;
          }),
          "桌面搜索按钮文字被挤成多行",
        );
        if (evidence) {
          await result.screenshot({ path: path.join(evidence, "result-zh_CN-desktop.png") });
        }
      }
      await result.close();
      result = null;
    }
  }).catch((error) => {
    throw new Error(`F12 五语测试在“${localizationPhase}”失败：${error.message}`, { cause: error });
  });
  assert(blocked.length === 0, `发现 ${blocked.length} 次被阻断的外部请求`);
  if (nativePopupFailure || keyboardFailure) {
    throw new AggregateError(
      [nativePopupFailure, keyboardFailure].filter(Boolean),
      "原生弹窗或键盘回归失败",
    );
  }
  console.log("跨标签正文搜索主专项通过；所有数据均为本机合成数据。");
} catch (error) {
  mainFailed = true;
  throw error;
} finally {
  // 清理阶段不能覆盖已经发生的阶段断言失败；只有主流程成功时才把清理错误抛出。
  try {
    await started?.close();
    await fixture.close();
  } catch (error) {
    if (!mainFailed) throw error;
    console.error(`清理阶段告警：${error?.message || error}`);
  }
  await Deno.remove(temporary, { recursive: true }).catch(() => {});
}
