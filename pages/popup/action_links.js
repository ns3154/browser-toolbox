// SPDX-License-Identifier: GPL-3.0-or-later
import { buildLinkOutput } from "../../lib/browser_toolbox/links/smart_links.js";
import {
  loadLinkPreferences,
  saveLinkPreferences,
} from "../../lib/browser_toolbox/links/link_preferences.js";
import { createLinkCopy } from "./link_copy.js";

const formats = new Set(["url", "title", "markdown"]);
const invalidItem = () => [{ title: "", url: "", invalid: true }];

function message(key, values = {}) {
  let text = globalThis.BrowserToolboxI18n?.message(key) || key;
  for (const [name, value] of Object.entries(values)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}

function sourceReason(tab) {
  if (
    !Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId) ||
    typeof tab?.incognito !== "boolean" || tab?.active !== true
  ) return "Unknown";
  if (tab.hidden === true) return "Unknown";
  if (tab.status !== "complete" && tab.status !== "unloaded" || tab.pendingUrl) return "Loading";
  if (typeof tab.url !== "string" || !tab.url) return "NoUrl";
  if (!/^https?:\/\//i.test(tab.url)) return "Restricted";
  return "";
}

function sameSource(tab, source) {
  return tab?.id === source.id && tab.windowId === source.windowId &&
    tab.incognito === source.incognito && tab.hidden !== true &&
    tab.url === source.url && !tab.pendingUrl &&
    (tab.status === "complete" || tab.status === "unloaded") &&
    tab.cookieStoreId === source.cookieStoreId;
}

/** 工具栏只保留本次打开时的来源，不根据后来的活动标签补位。 */
export function createActionLinks({
  api = globalThis.chrome,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  createCopy = createLinkCopy,
  loadPreferences = loadLinkPreferences,
  savePreferences = saveLinkPreferences,
  buildOutput = buildLinkOutput,
  onSourceInvalidated = () => {},
} = {}) {
  const root = documentRef?.querySelector("#browser-toolbox-universal");
  if (!root) return { bind: async () => {}, hasValidSource: () => false, destroy() {} };
  const title = root.querySelector("#browser-toolbox-current-page-title");
  const badge = root.querySelector("#browser-toolbox-current-page-badge");
  const status = root.querySelector("#browser-toolbox-link-status");
  const copyButton = root.querySelector("#browser-toolbox-copy-page");
  const previewButton = root.querySelector("#browser-toolbox-preview-link");
  const resetButton = root.querySelector("#browser-toolbox-reset-link-preferences");
  const manageButton = root.querySelector("#browser-toolbox-open-tab-management");
  const count = root.querySelector("#browser-toolbox-tab-count");
  const formatButtons = [...root.querySelectorAll("[data-link-format]")];
  const removals = [];
  const earlyChanged = new Set();
  const earlyActivations = new Set();
  let source = null;
  let reason = "Checking";
  let privacy;
  let preferencePrivacy;
  let preferencesReady = false;
  let preferences = { format: "markdown", stripTracking: false };
  let copy;
  let epoch = 0;
  let countEpoch = 0;
  let countTimer;
  let saveQueue = Promise.resolve();
  let destroyed = false;
  let bound = false;
  let capturingId = null;
  let capturingWindowId = null;
  let originBinding = Promise.resolve();
  let placement = null;
  let placementEpoch = 0;

  const listen = (event, fn) => {
    if (!event?.addListener) return;
    event.addListener(fn);
    removals.push(() => event.removeListener?.(fn));
  };
  const listenDom = (node, event, fn) => {
    if (!node?.addEventListener) return;
    node.addEventListener(event, fn);
    removals.push(() => node.removeEventListener(event, fn));
  };
  const setStatus = (text = "") => {
    status.textContent = text;
    status.hidden = !text;
  };
  const render = () => {
    if (destroyed) return;
    const key = {
      url: "actionLinksFormatUrl",
      title: "actionLinksFormatTitle",
      markdown: "actionLinksFormatMarkdown",
    }[preferences.format];
    copyButton.textContent = message("actionLinksCopyAs", { format: message(key) });
    for (const button of formatButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.linkFormat === preferences.format));
      button.disabled = !preferencesReady;
    }
    const showReset = preferencesReady &&
      (preferences.format !== "markdown" || preferences.stripTracking);
    const returnFocus = !showReset && preferencesReady && documentRef.activeElement === resetButton;
    resetButton.hidden = !showReset;
    resetButton.disabled = !preferencesReady;
    // 隐藏已获焦的恢复按钮时，将键盘焦点交回当前格式。
    if (returnFocus) {
      formatButtons.find((button) => button.dataset.linkFormat === preferences.format)?.focus();
    }
    copyButton.disabled = !preferencesReady || !source || Boolean(reason);
    previewButton.disabled = !preferencesReady || !source || Boolean(reason);
    title.removeAttribute("data-i18n");
    if (badge) {
      badge.hidden = true;
      badge.textContent = "";
      delete badge.dataset.initial;
    }
    if (reason) {
      title.textContent = message(`actionLinks${reason}`);
      return;
    }
    try {
      const row = buildOutput([{ title: source.title, url: source.url }], {
        format: "url",
        stripTracking: preferences.stripTracking,
        merge: false,
      }).rows[0];
      // 只展示风险处理后的标题；被排除的项目不回显主机或原始标题。
      title.textContent = row?.title || row?.host || message("actionLinksUnsafeTitle");
      // 字母只从已经通过分享风险处理的主机获取，失效及排除项不留下旧标记。
      const initial = row?.host?.replace(/^www\./i, "").match(/^[a-z0-9]/i)?.[0]?.toUpperCase();
      if (badge && initial) {
        badge.textContent = initial;
        badge.dataset.initial = initial;
        badge.hidden = false;
      }
    } catch (_) {
      title.textContent = message("actionLinksUnsafeTitle");
    }
  };
  const invalidateSource = () => {
    epoch++;
    if (source) {
      source.title = "";
      source.url = "";
      source = null;
    }
    reason = "Changed";
    copy?.invalidate();
    setStatus("");
    render();
    onSourceInvalidated();
  };
  const changed = (id) => {
    if (!bound) earlyChanged.add(id);
    if (source?.id === id) invalidateSource();
    else if (capturingId === id) {
      epoch++;
      reason = "Changed";
      capturingId = null;
    }
    scheduleCount();
  };
  const titleChanged = (id, value) => {
    if (!source || source.id !== id || typeof value !== "string") return;
    epoch++;
    source.title = value;
    copy?.invalidate();
    setStatus("");
    render();
  };
  function scheduleCount() {
    countEpoch++;
    count.textContent = "";
    clearTimeout(countTimer);
    if (!bound || typeof privacy !== "boolean" || destroyed) return;
    countTimer = setTimeout(() => void updateCount(), 50);
  }
  async function updateCount() {
    const revision = countEpoch;
    if (destroyed || typeof privacy !== "boolean" || !api.windows?.getAll) return;
    try {
      const windows = await api.windows.getAll({ populate: true, windowTypes: ["normal"] });
      if (destroyed || revision !== countEpoch || !Array.isArray(windows)) return;
      const ownList = api.runtime.getURL("pages/tab_list.html");
      // Chromium 可能不提供 hidden；其他环境与管理页一样只计入明确可见的标签。
      const isChromium = ownList.startsWith("chrome-extension://");
      let windowCount = 0, tabCount = 0;
      for (const win of windows) {
        if (
          win?.type !== "normal" || win.incognito !== privacy || !Number.isInteger(win.id) ||
          !Array.isArray(win.tabs)
        ) continue;
        let visible = 0;
        for (const tab of win.tabs) {
          if (
            !Number.isInteger(tab?.id) || tab.windowId !== win.id || tab.incognito !== privacy ||
            tab.hidden === true || (!isChromium && tab.hidden !== false)
          ) continue;
          if (typeof tab.url === "string" && tab.url.split(/[?#]/, 1)[0] === ownList) continue;
          visible++;
        }
        if (visible) windowCount++;
        tabCount += visible;
      }
      count.textContent = message("actionLinksTabCount", { windows: windowCount, tabs: tabCount });
    } catch (_) {
      if (revision === countEpoch) count.textContent = "";
    }
  }

  listen(api.tabs?.onUpdated, (id, change = {}) => {
    if (
      change.status === "loading" || typeof change.url === "string" ||
      typeof change.pendingUrl === "string" || change.hidden === true ||
      typeof change.incognito === "boolean" || Number.isInteger(change.windowId)
    ) changed(id);
    else {
      if (typeof change.title === "string") titleChanged(id, change.title);
      if (Object.hasOwn(change, "hidden")) scheduleCount();
    }
  });
  listen(api.tabs?.onRemoved, changed);
  listen(api.tabs?.onDetached, changed);
  listen(api.tabs?.onAttached, changed);
  listen(api.tabs?.onCreated, scheduleCount);
  listen(api.tabs?.onReplaced, (_added, removed) => changed(removed));
  listen(api.tabs?.onActivated, ({ tabId, windowId }) => {
    if (!bound) earlyActivations.add(windowId);
    else if (capturingId != null && capturingWindowId === windowId && capturingId !== tabId) {
      changed(capturingId);
    }
    scheduleCount();
  });
  for (
    const event of [
      "onBeforeNavigate",
      "onCommitted",
      "onHistoryStateUpdated",
      "onReferenceFragmentUpdated",
    ]
  ) {
    listen(api.webNavigation?.[event], (details) => {
      if (details?.frameId === 0) changed(details.tabId);
    });
  }
  listen(api.windows?.onCreated, scheduleCount);
  listen(api.windows?.onRemoved, () => { placementEpoch++; scheduleCount(); });
  listen(api.windows?.onFocusChanged, () => { placementEpoch++; });

  async function openIndependent() {
    const owner = placement;
    const revision = placementEpoch;
    if (!owner || destroyed || windowRef?.top !== windowRef ||
      documentRef.location?.href?.split(/[?#]/, 1)[0] !== api.runtime.getURL("pages/action.html") ||
      api.extension?.inIncognitoContext !== owner.incognito) return false;
    try {
      const [win, last] = await Promise.all([
        api.windows.get(owner.windowId),
        api.windows.getLastFocused?.({ windowTypes: ["normal"] }) || Promise.resolve(null),
      ]);
      if (destroyed || placement !== owner || revision !== placementEpoch ||
        win?.id !== owner.windowId || win.type !== "normal" || win.incognito !== owner.incognito ||
        last && (last.id !== owner.windowId || last.type !== "normal" || last.incognito !== owner.incognito) ||
        win.focused !== true && (!last || documentRef.hasFocus?.() !== true)) return false;
      // 能核实的只有原窗口，独立打开时不传来源标签也不猜测活动页。
      await api.tabs.create({ url: api.runtime.getURL("pages/tab_list.html"), windowId: owner.windowId });
      return true;
    } catch (_) {
      return false;
    }
  }

  const persist = (patch) => {
    // 用户快速切换时按操作顺序写入，失败只影响记忆，不影响本次操作。
    saveQueue = saveQueue.then(() => savePreferences("single", preferencePrivacy, patch)).catch(
      () => {},
    );
  };
  async function revalidate() {
    const snapshot = source;
    if (!snapshot || reason || destroyed) return invalidItem();
    const revision = epoch;
    try {
      const [tab, win] = await Promise.all([
        api.tabs.get(snapshot.id),
        api.windows.get(snapshot.windowId),
      ]);
      if (destroyed || revision !== epoch || source !== snapshot) return invalidItem();
      if (
        !sameSource(tab, snapshot) || win?.id !== snapshot.windowId || win.type !== "normal" ||
        win.incognito !== snapshot.incognito
      ) {
        invalidateSource();
        return invalidItem();
      }
      snapshot.title = typeof tab.title === "string" ? tab.title : "";
      render();
      return [{
        id: snapshot.id,
        windowId: snapshot.windowId,
        title: snapshot.title,
        url: snapshot.url,
      }];
    } catch (_) {
      if (!destroyed && revision === epoch && source === snapshot) invalidateSource();
      return invalidItem();
    }
  }

  listenDom(copyButton, "click", () => void run(false));
  listenDom(previewButton, "click", () => void run(true));
  async function run(preview) {
    if (!copy || !source || reason || destroyed) return;
    setStatus("");
    const item = { id: source.id, windowId: source.windowId, title: source.title, url: source.url };
    await copy.run({
      items: [item],
      format: preferences.format,
      stripTracking: preferences.stripTracking,
      preview,
      revalidate,
    });
  }
  for (const button of formatButtons) {
    listenDom(button, "click", () => {
      const format = button.dataset.linkFormat;
      if (!formats.has(format) || format === preferences.format) return;
      preferences = { ...preferences, format };
      copy?.invalidate();
      setStatus("");
      render();
      persist({ format });
    });
  }
  listenDom(resetButton, "click", () => {
    preferences = { format: "markdown", stripTracking: false };
    copy?.invalidate();
    setStatus("");
    render();
    persist(preferences);
  });
  listenDom(manageButton, "click", async () => {
    manageButton.disabled = true;
    setStatus("");
    try {
      const binding = await originBinding;
      if (!binding || binding.code === "CONTEXT_UNAVAILABLE") {
        if (!await openIndependent()) throw new Error("OPEN_FAILED");
        windowRef?.close?.();
        return;
      }
      const context = source ? { tabId: source.id, sourceFrameId: 0 } : {};
      const invocation = globalThis.BrowserToolboxCommandInvocation.createInvocation(
        "BrowserToolbox.showTabList",
        {},
        { type: "ui" },
        context,
      );
      const result = await api.runtime.sendMessage({
        handler: "browserToolbox.invoke",
        invocation,
      });
      if (!result?.ok && !(result?.code === "SOURCE_CHANGED" && await openIndependent())) {
        throw new Error("OPEN_FAILED");
      }
      windowRef?.close?.();
    } catch (_) {
      setStatus(message("actionLinksManageFailed"));
    } finally {
      manageButton.disabled = false;
    }
  });
  listenDom(windowRef, "pagehide", destroy);

  async function bind(tab) {
    if (destroyed || bound) return;
    bound = true;
    reason = sourceReason(tab);
    let current = null;
    const canIdentify = Number.isInteger(tab?.id) && Number.isInteger(tab?.windowId) &&
      typeof tab?.incognito === "boolean" && tab.active === true && tab.hidden !== true &&
      api.tabs?.onUpdated?.addListener && !earlyChanged.has(tab.id) &&
      !earlyActivations.has(tab.windowId);
    if (canIdentify) {
      capturingId = tab.id;
      capturingWindowId = tab.windowId;
      const revision = epoch;
      try {
        const [candidate, win] = await Promise.all([
          api.tabs.get(tab.id),
          api.windows.get(tab.windowId),
        ]);
        if (
          !destroyed && revision === epoch && capturingId === tab.id &&
          candidate?.id === tab.id && candidate.windowId === tab.windowId &&
          candidate.incognito === tab.incognito && candidate.active === true &&
          candidate.hidden !== true && candidate.url === tab.url &&
          candidate.cookieStoreId === tab.cookieStoreId && win?.id === tab.windowId &&
          win.type === "normal" && win.incognito === tab.incognito
        ) {
          privacy = tab.incognito;
          current = candidate;
          placement = { windowId: candidate.windowId, incognito: candidate.incognito };
        }
      } catch (_) { /* 无法确认窗口和隐私归属时保守降级。 */ }
      capturingId = null;
      capturingWindowId = null;
    }
    if (destroyed) return;
    // 后台核验原生弹窗和活动窗口；请求中的 ID 只是候选，不是授权。
    originBinding = api.runtime.sendMessage({
      handler: "browserToolbox.tabListOrigin", action: "bind", ...(current ? { tabId: current.id } : {}),
    }).catch(() => null);
    if (!current && !reason) reason = "Changed";
    if (current && !reason && sameSource(current, tab)) {
      source = {
        id: tab.id,
        windowId: tab.windowId,
        incognito: tab.incognito,
        cookieStoreId: tab.cookieStoreId,
        url: tab.url,
        title: typeof current.title === "string" ? current.title : "",
      };
    } else if (current && !reason) reason = "Changed";
    // 弹窗自身的隐私属性未知或与来源不一致时，不访问共享存储。
    const contextPrivacy = api.extension?.inIncognitoContext;
    preferencePrivacy = privacy === false && contextPrivacy === false ? false : true;
    copy = createCopy({
      scope: "single",
      incognito: preferencePrivacy,
      onStatus: (text) => setStatus(text),
      onPreferences: (next) => {
        if (formats.has(next?.format) && typeof next?.stripTracking === "boolean") {
          preferences = { format: next.format, stripTracking: next.stripTracking };
          render();
        }
      },
    });
    // 偏好和标签都不以未知的隐私上下文访问持久化数据。
    const stored = loadPreferences("single", preferencePrivacy).catch(() => preferences);
    const loaded = await stored;
    if (destroyed) return;
    if (formats.has(loaded?.format) && typeof loaded?.stripTracking === "boolean") {
      preferences = loaded;
    }
    preferencesReady = true;
    render();
    scheduleCount();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    epoch++;
    countEpoch++;
    source = null;
    clearTimeout(countTimer);
    for (const remove of removals.splice(0)) remove();
    copy?.destroy();
  }
  return {
    bind,
    hasValidSource: () => Boolean(source) && !reason && !destroyed,
    readyForPageAction: async () => {
      const snapshot = source;
      if (!snapshot || reason || destroyed || snapshot.incognito !== false) return false;
      return (await originBinding)?.ok === true && source === snapshot && !reason && !destroyed;
    },
    destroy,
  };
}
