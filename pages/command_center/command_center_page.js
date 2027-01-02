// SPDX-License-Identifier: GPL-3.0-or-later
// 工具栏直接在弹窗内切换视图；旧的独立命令中心地址仍可打开。
import { captureFullTextPopupSource, createCommandPanel } from "./command_center.js";
import { connectPopupFocusProof } from "../tab_full_text_search/popup_source.js";

const params = new URLSearchParams(location.search);
if (params.has("popup")) document.documentElement.classList.add("command-popup");
let tabId;
if (params.has("tabId")) {
  if (/^\d+$/.test(params.get("tabId"))) tabId = Number(params.get("tabId"));
} else {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL("pages/command_center.html")) {
    tabId = tab?.id;
  }
}
const panel = createCommandPanel(() => globalThis.close());
const fullTextPopup = params.has("popup")
  ? await captureFullTextPopupSource(chrome, tabId, (source, sourceUrl) => {
    connectPopupFocusProof(source, sourceUrl);
  })
  : { source: null, code: null };
await panel.open({ tabId }, {}, {
  fullTextPopupSource: fullTextPopup.source,
  fullTextPopupSourceError: fullTextPopup.code,
});
