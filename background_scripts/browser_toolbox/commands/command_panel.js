// SPDX-License-Identifier: GPL-3.0-or-later
// 面板只保留打开时的标签和文档身份。预览与执行都在后台重新读取浏览器状态。
const rangeDirections = new Map([
  ["closeTabsOnLeft", "before"],
  ["closeTabsOnRight", "after"],
  ["closeOtherTabs", "both"],
]);

const independentCommands = new Set([
  "BrowserToolbox.newWindow",
  "BrowserToolbox.showTabList",
  "BrowserToolbox.openSettings",
]);

const pageDependentBackgroundCommands = new Set([
  "nextFrame",
  "BrowserToolbox.toggleKeyboard",
  "BrowserToolbox.toggleMouseGestures",
  "BrowserToolbox.toggleSuperDrag",
]);
const smartSelectionCommand = "BrowserToolbox.openSmartSelection";

async function readTarget(tabId, frameId) {
  if (!Number.isInteger(tabId)) return null;
  const [tab, frame] = await Promise.all([
    chrome.tabs.get(tabId).catch(() => null),
    chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null),
  ]);
  if (
    !tab || frameId !== 0 && !frame ||
    frame?.documentLifecycle && frame.documentLifecycle !== "active"
  ) return null;
  return { tab, frameId, documentId: frame?.documentId, url: frame?.url || tab.url };
}

export async function handleCommandPanel(
  request,
  sender,
  { component, commands, settings, range, dispatch, markdown },
) {
  const path = sender.url?.split(/[?#]/, 1)[0];
  const embedded = path === chrome.runtime.getURL("pages/command_panel_page.html");
  const owned = path === chrome.runtime.getURL("pages/command_center.html") && !sender.frameId;
  if (
    !(owned || embedded && sender.tab && (component?.component === "commandPanel" ||
          path.startsWith("moz-extension://") && sender.frameId > 0))
  ) return { ok: false, code: "PERMISSION_DENIED" };

  const target = request.target || {};
  const tabId = embedded ? sender.tab.id : target.tabId;
  const frameId = embedded ? target.frameId ?? 0 : 0;
  const current = await readTarget(tabId, frameId);
  const tab = current?.tab;
  const sameDocument = current &&
    (!target.documentId || current.documentId === target.documentId) &&
    (!target.url || target.url === current.url) && (!target.tabUrl || target.tabUrl === tab.url);
  const stale = { ok: false, code: "NO_ACTIVE_TAB" };
  const selectionInteractionId = request.smartSelectionInteractionId;
  const hasSelectionBinding = embedded && frameId === 0 && tab?.active === true &&
    request.smartSelectionAvailable === true && typeof selectionInteractionId === "string" &&
    /^[a-zA-Z0-9-]{8,128}$/.test(selectionInteractionId);
  if (request.action === "open") {
    if (target.documentId && !sameDocument) return stale;
    if (owned && !sender.tab) {
      // 原生 popup 自身绑定活动标签；不从命令中心地址或页面请求推断来源。
      try {
        await globalThis.BrowserToolboxTabFullTextSearchInstance?.bindPopupPanel?.({
          sender, source: request.fullTextPopupSource,
        });
      } catch (_) { /* 无法确认来源时仍可使用原有面板命令。 */ }
      // 复制使用独立绑定，无痕不依赖全文搜索的普通窗口授权。
      try {
        await globalThis.BrowserToolboxTabListOrigin?.bindPanelPopup?.(sender, target.tabId);
      } catch (_) { /* 无法确认来源时仍保留独立命令。 */ }
    }
    const pageCommands = current &&
      (embedded ||
        await chrome.tabs.sendMessage(tab.id, { handler: "getFocusStatus" }, { frameId }).then((
          result,
        ) => result != null).catch(() => false));
    const top = embedded && current ? await readTarget(tabId, 0) : null;
    const markdownBinding = await markdown?.bindPanel(sender, top, request.markdownBinding, embedded);
    return {
      ok: true,
      markdownBinding,
      target: current
        ? { tabId, frameId, documentId: current.documentId, url: current.url, tabUrl: tab.url }
        : null,
      title: tab?.title || tab?.url,
      tabState: tab ? { pinned: tab.pinned, muted: tab.mutedInfo?.muted === true } : null,
      toolsEnabled: await settings(tab?.url),
      commands: commands().filter((entry) =>
        (entry.name !== smartSelectionCommand || hasSelectionBinding) &&
        (pageCommands ||
          entry.execution === "background" && !pageDependentBackgroundCommands.has(entry.name))
      ),
    };
  }
  if (request.action === "toolsEnabled") return { ok: true, enabled: await settings(tab?.url) };
  if (!["preview", "execute"].includes(request.action)) {
    return { ok: false, code: "INVALID_OPTIONS" };
  }
  const { commandName, toolId, managementView } = request;
  if (commandName === "BrowserToolbox.openTool" &&
    !globalThis.BrowserToolboxToolRegistry.list({ source: "command" }).some((tool) => tool.id === toolId)) {
    return { ok: false, code: "INVALID_OPTIONS" };
  }
  // 视图只能细分现有命令，不能携带页面地址、选区或批处理操作。
  if (managementView !== undefined && !(request.action === "execute" && (
    commandName === "BrowserToolbox.showTabList" && ["workspace", "duplicates"].includes(managementView) ||
    commandName === "BrowserToolbox.openTabFullTextSearch" && managementView === "clips"
  ))) return { ok: false, code: "INVALID_OPTIONS" };
  const descriptor = globalThis.BrowserToolboxCommandRegistry.getCommand(commandName);
  if (
    !descriptor?.supportedInputs?.includes("ui") || descriptor.requiredContext?.length ||
    commandName === "BrowserToolbox.openCommandCenter"
  ) return { ok: false, code: "INVALID_OPTIONS" };
  if (commandName === smartSelectionCommand && !hasSelectionBinding) {
    return { ok: false, code: "NO_MATCHING_ELEMENT" };
  }
  if (
    !sameDocument && !independentCommands.has(commandName) &&
    !(commandName === "BrowserToolbox.openTool" && !target.tabId && !embedded) &&
    !(commandName === "BrowserToolbox.openTabFullTextSearch" && !target.tabId && !embedded)
  ) return stale;
  const centerTabId = owned && sender.tab?.id !== tabId ? sender.tab?.id : undefined;
  if (request.action === "preview") {
    const direction = rangeDirections.get(commandName);
    return direction
      ? { ok: true, tabIds: await range(direction, { tab, commandCenterTabId: centerTabId }) }
      : { ok: false, code: "INVALID_OPTIONS" };
  }
  if (rangeDirections.has(commandName) && !Array.isArray(request.confirmedTabIds)) {
    return { ok: false, code: "CONFIRMATION_REQUIRED" };
  }
  let linkSharePanelSource = null;
  let tabListPanelSource = null;
  if (["BrowserToolbox.copyPageLink", "BrowserToolbox.showTabList"].includes(commandName)) {
    if (embedded && sameDocument && target.tabId === sender.tab.id &&
      typeof target.documentId === "string" && target.documentId &&
      typeof target.url === "string" && typeof target.tabUrl === "string") {
      const top = frameId === 0 ? current : await readTarget(tabId, 0);
      if (top?.documentId && top.tab.id === sender.tab.id && top.tab.url === tab.url) {
        linkSharePanelSource = { tab: top.tab, documentId: top.documentId };
        tabListPanelSource = top.tab;
      }
    } else if (owned && !sender.tab && commandName === "BrowserToolbox.copyPageLink") {
      // 只领取本次面板初始化时核验过的来源，不信任请求或地址里的标签号。
      const bound = await globalThis.BrowserToolboxTabListOrigin?.takePanelPopup?.(sender);
      const source = bound?.tab;
      if (source && sameDocument && source.id === tab?.id && bound.documentId === current.documentId &&
        source.windowId === tab.windowId && source.incognito === tab.incognito && source.url === tab.url &&
        target.tabId === source.id && target.documentId === bound.documentId &&
        target.url === source.url && target.tabUrl === source.url) {
        linkSharePanelSource = bound;
      } else bound?.release?.();
    }
    if (commandName === "BrowserToolbox.copyPageLink" && !linkSharePanelSource) return stale;
  }
  const api = globalThis.BrowserToolboxCommandInvocation;
  const context = {
    ...(commandName === "BrowserToolbox.openTabFullTextSearch" && tab?.id == null
      ? {} : { tabId: tab?.id }),
    ...(commandName === "BrowserToolbox.openTabFullTextSearch" ? {} : { pageUrl: tab?.url || "" }),
    topFrame: frameId === 0,
    sourceFrameId: frameId,
    ...(commandName === smartSelectionCommand
      ? { smartSelectionInteractionId: selectionInteractionId } : {}),
  };
  const options = commandName === "BrowserToolbox.openTool" ? { toolId, source: "command" } : {};
  const invocation = descriptor.countPolicy?.nullable
    ? api.createV2(commandName, options, { type: "ui" }, context, null)
    : api.createInvocation(commandName, options, { type: "ui" }, context);
  const fullTextTop = commandName === "BrowserToolbox.openTabFullTextSearch" && embedded && sameDocument
    ? frameId === 0 ? current : await readTarget(tabId, 0)
    : null;
  // 将真实来源交给原有执行器，页面命令不能投递进面板 iframe。
  try {
    return await dispatch(invocation, {
      ...sender,
      url: current?.url,
      tab,
      frameId,
      documentId: current?.documentId,
      commandPanelDocumentId: current?.documentId,
      commandPanelView: managementView,
      commandCenterTabId: centerTabId,
      commandPanelTabIds: request.confirmedTabIds,
      commandPanelDesiredState: typeof request.desiredTabState === "boolean" ? request.desiredTabState : undefined,
      ...(commandName === "BrowserToolbox.copyPageLink" ? { linkSharePanelSource } : {}),
      ...(commandName === "BrowserToolbox.showTabList"
        ? { tabListPanelSource, tabListPanelSender: sender } : {}),
      ...(commandName === "BrowserToolbox.openTabFullTextSearch"
        ? {
          fullTextPanelTab: fullTextTop?.documentId
            ? { ...fullTextTop.tab, documentId: fullTextTop.documentId } : null,
          fullTextPanelSender: sender,
        }
        : {}),
      markdownPlacementTab: sender.tab,
      markdownSourceRef: commandName === "BrowserToolbox.openTool" && toolId === "page.markdown"
        ? markdown?.takePanel(sender, request.markdownBinding) : null,
      markdownEntrySource: "command",
    }, async () => {
      if (!current || !sameDocument) return;
      const fresh = await readTarget(tabId, frameId);
      if (
        !fresh || fresh.documentId !== current.documentId || fresh.url !== current.url ||
        fresh.tab.url !== tab.url || commandName === smartSelectionCommand && fresh.tab.active !== true
      ) throw Object.assign(new Error("NO_ACTIVE_TAB"), { code: "NO_ACTIVE_TAB" });
    });
  } finally {
    linkSharePanelSource?.release?.();
  }
}
