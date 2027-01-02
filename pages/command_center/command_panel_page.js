// SPDX-License-Identifier: GPL-3.0-or-later
// 公开的 iframe 只在已核验的私有端口发来激活消息后加载面板。
import * as messenger from "../ui_component_messenger.js";

let interactionId, closingId, panel, loading, lastHeight;
async function createPanel() {
  const [module, html] = await Promise.all([
    import("./command_center.js"),
    fetch(chrome.runtime.getURL("pages/command_center.html")).then((response) => response.text()),
  ]);
  const shell = new DOMParser().parseFromString(html, "text/html").querySelector("main");
  const main = document.importNode(shell, true);
  document.body.replaceChildren(main);
  const status = document.getElementById("command-center-status");
  function updateHeight() {
    if (!interactionId || !status.textContent) return;
    const height = Math.ceil(main.getBoundingClientRect().height);
    if (height === lastHeight) return;
    lastHeight = height;
    messenger.postMessage({ name: "commandPanelSize", interactionId, height });
  }
  new ResizeObserver(updateHeight).observe(main);
  return module.createCommandPanel((restore) => {
    closingId = restore ? interactionId : null;
    messenger.postMessage({ name: "dismissCommandPanel", interactionId, restore });
    interactionId = null;
  }, updateHeight);
}

// Esc 与下一次冒号之间，键盘可能仍属于正在关闭的 iframe。
document.addEventListener("keydown", (event) => {
  if (!closingId || !event.isTrusted || event.isComposing || event.repeat || event.key !== ":" ||
      event.ctrlKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  messenger.postMessage({ name: "reopenCommandPanel", interactionId: closingId });
  closingId = null;
}, true);

function setAvailableHeight(height) {
  if (Number.isFinite(height)) {
    document.documentElement.style.setProperty("--bt-command-available", `${height}px`);
  }
}

messenger.registerHandler(async ({ data }) => {
  if (data?.name === "activate") {
    closingId = null;
    interactionId = data.interactionId;
    lastHeight = 0;
    setAvailableHeight(data.availableHeight);
    if (!panel) panel = await (loading ||= createPanel());
    if (interactionId === data.interactionId) {
      await panel.open(
        { frameId: data.sourceFrameId, documentId: data.sourceDocumentId },
        { interactionId: data.interactionId, available: data.smartSelectionAvailable },
      );
    }
  } else if (closingId && data?.name === "hidden" && data.interactionId === closingId) {
    closingId = null;
  } else if (interactionId && data?.interactionId === interactionId) {
    if (data.name === "hidden") {
      interactionId = null;
      panel?.reset();
    } else if (data.name === "commandPanelViewport") {
      setAvailableHeight(data.availableHeight);
    }
  }
});
messenger.init();
