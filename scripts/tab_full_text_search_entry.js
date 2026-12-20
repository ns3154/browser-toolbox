// SPDX-License-Identifier: GPL-3.0-or-later
// 命令面板新建全文搜索页的共同测试前提和失败诊断。
import { bounded, waitFor } from "./tab_full_text_test_helpers.js";

async function entryState(worker, url) {
  return await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    const matches = tabs.filter((tab) => tab.url === url);
    const source = matches.length === 1 ? matches[0] : null;
    const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
    const frame = source
      ? await chrome.webNavigation.getFrame({ tabId: source.id, frameId: 0 }).catch(() => null)
      : null;
    const pages = source && coordinator
      ? [...coordinator.pages.values()].filter((page) =>
        page.alive && page.sourceWindowId === source.windowId
      )
      : [];
    return {
      matches: matches.length,
      coordinator: Boolean(coordinator),
      identity: source && frame?.documentId
        ? { tabId: source.id, windowId: source.windowId, documentId: frame.documentId }
        : null,
      loaded: Boolean(
        source && source.status === "complete" && !source.discarded &&
          (!source.pendingUrl || source.pendingUrl === source.url),
      ),
      document: Boolean(
        frame && frame.url === source?.url && frame.documentId &&
          (!frame.documentLifecycle || frame.documentLifecycle === "active"),
      ),
      opening: source && coordinator ? coordinator.opening.has(source.windowId) : null,
      registered: pages.length,
      existingTabs: pages.filter((page) => tabs.some((tab) => tab.id === page.tabId)).length,
    };
  }, url);
}

function safeEntryState(state) {
  if (!state) return null;
  const { matches, coordinator, loaded, document, opening, registered, existingTabs } = state;
  return { matches, coordinator, loaded, document, opening, registered, existingTabs };
}

export async function prepareFreshSearchEntry(worker, source) {
  let state;
  try {
    return await waitFor(async () => {
      state = await entryState(worker, source.url());
      return state.matches === 1 && state.coordinator && state.identity && state.loaded &&
          state.document && !state.opening && state.registered === 0
        ? state.identity
        : false;
    }, "新结果页的来源身份或旧会话未就绪");
  } catch (error) {
    throw new Error(`新结果页前置检查失败：${JSON.stringify(safeEntryState(state))}`, {
      cause: error,
    });
  }
}

async function nativeSourceState(worker, identity, url) {
  return await worker.evaluate(async ({ identity, url }) => {
    try {
      const tab = await chrome.tabs.get(identity.tabId);
      const [window, active, last, frame] = await Promise.all([
        chrome.windows.get(identity.windowId),
        chrome.tabs.query({ active: true, windowId: identity.windowId }),
        chrome.windows.getLastFocused({ windowTypes: ["normal"] }),
        chrome.webNavigation.getFrame({ tabId: identity.tabId, frameId: 0 }),
      ]);
      return {
        active: tab.windowId === identity.windowId && tab.active === true &&
          active.length === 1 && active[0].id === identity.tabId,
        windowFocused: window.focused === true && window.incognito === false &&
          window.type === "normal",
        lastFocused: last?.focused === true,
        sameWindow: last?.id === identity.windowId,
        loaded: tab.url === url && tab.status === "complete" && !tab.discarded &&
          (!tab.pendingUrl || tab.pendingUrl === tab.url),
        document: frame?.documentId === identity.documentId && frame.url === url &&
          (!frame.documentLifecycle || frame.documentLifecycle === "active"),
      };
    } catch (_) {
      return { active: false, focused: false, loaded: false, document: false };
    }
  }, { identity, url });
}

export async function waitForPreparedSourceFocus(worker, source, identity) {
  let native, stable = 0;
  try {
    await waitFor(async () => {
      native = await nativeSourceState(worker, identity, source.url());
      stable = Object.values(native).every(Boolean) ? stable + 1 : 0;
      return stable >= 2;
    }, "打开命令面板前来源身份未稳定");
  } catch (error) {
    throw new Error(`打开命令面板前来源校验失败：${JSON.stringify(native)}`, { cause: error });
  }
}

export async function submitFreshSearchEntry(
  { browser, worker, source, panel, extensionBase, identity, term },
) {
  let native, input, stable = 0;
  try {
    // 面板已打开后只能只读核验来源，不能再切焦或点击而改变真实用户路径。
    await waitFor(async () => {
      [native, input] = await Promise.all([
        nativeSourceState(worker, identity, source.url()),
        panel.evaluate((expected) => {
          const input = document.querySelector("#command-center-search");
          return {
            focused: document.hasFocus() && document.activeElement === input,
            entered: input?.value === expected,
            selected: document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
              "command:BrowserToolbox.openTabFullTextSearch",
          };
        }, term),
      ]);
      stable = Object.values(native).every(Boolean) && Object.values(input).every(Boolean)
        ? stable + 1
        : 0;
      return stable >= 2;
    }, "命令面板或来源身份未稳定");
  } catch (error) {
    throw new Error(`命令提交前来源校验失败：${JSON.stringify({ native, input })}`, {
      cause: error,
    });
  }

  // 只观察真实按键是否到达输入框，不拦截或替代产品的事件处理。
  await panel.evaluate(() => {
    globalThis.__fullTextEnterProbe = null;
    const record = (event) => {
      if (event.key !== "Enter") return;
      globalThis.__fullTextEnterProbe = {
        trusted: event.isTrusted,
        input: event.target === document.querySelector("#command-center-search"),
      };
      document.removeEventListener("keydown", record, true);
    };
    document.addEventListener("keydown", record, true);
  });
  const before = new Set(browser.targets());
  const controller = new AbortController();
  const pending = browser.waitForTarget(
    (target) =>
      !before.has(target) && target.type() === "page" &&
      target.url() === `${extensionBase}/pages/tab_full_text_search.html`,
    { timeout: 15000, signal: controller.signal },
  ).then((target) => ({ target }), (error) => ({ error }));
  let keySent = false;
  try {
    await source.keyboard.press("Enter");
    keySent = true;
    const outcome = await pending;
    if (outcome.error) throw outcome.error;
    return outcome.target;
  } catch (error) {
    controller.abort();
    await pending;
    const panelState = await bounded(
      panel.evaluate(() => {
        const status = document.querySelector("#command-center-status");
        const statusKey = [
          "tabFullTextEntrySourceChanged",
          "tabFullTextEntryRestricted",
          "tabFullTextDisabled",
          "tabFullTextIncognitoUnavailable",
          "commandCenterTargetChanged",
          "commandCenterExecuteFailed",
        ].find((key) =>
          status?.textContent &&
          status.textContent === globalThis.BrowserToolboxI18n?.message?.(key)
        ) || null;
        return {
          enter: globalThis.__fullTextEnterProbe,
          focused: document.hasFocus(),
          inputFocused: document.activeElement === document.querySelector("#command-center-search"),
          error: status?.classList.contains("is-error"),
          statusKey,
        };
      }),
      2000,
      "命令面板诊断超时",
    ).catch(() => null);
    const state = await bounded(entryState(worker, source.url()), 2000, "后台诊断超时")
      .then(safeEntryState).catch(() => null);
    const newTargets = browser.targets().filter((target) => !before.has(target)).map((target) => ({
      type: target.type(),
      kind: target.url() === "about:blank"
        ? "blank"
        : target.url() === `${extensionBase}/pages/tab_full_text_search.html`
        ? "search"
        : target.url().startsWith(`${extensionBase}/`)
        ? "extension"
        : "other",
    }));
    throw new Error(
      `命令入口${keySent ? "等待新结果页" : "派发 Enter"}失败：${
        JSON.stringify({ panelState, state, newTargets })
      }`,
      {
        cause: error,
      },
    );
  }
}
