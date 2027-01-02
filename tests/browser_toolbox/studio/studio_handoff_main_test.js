// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../unit_tests/test_chrome_stubs.js";

globalThis.isUnitTests = true;
const messages = [];
chrome.runtime.id = "fixture";
chrome.runtime.getURL = (path) => "chrome-extension://fixture/" + path;

chrome.runtime.onMessage.addListener = (listener) => messages.push(listener);
await import("../../../background_scripts/main.js");
await Settings.onLoaded();
const repository = BrowserToolboxSettingsRepositoryInstance;
await repository.ensureLoaded(BrowserToolboxCommandRegistry);
const store = BrowserToolboxToolInputTokenStoreInstance;
const toolId = "json.format";
const origin = { id: 7, windowId: 3, incognito: false, active: true, url: "https://example.test/" };
const tab = { id: 8, windowId: 3, incognito: false };
const target = { tabId: 8, windowId: 3, incognito: false };
const sender = { id: "fixture", frameId: 0, documentId: "receiver", tab };
const settings = {
  tools: { enabled: true, contextMenu: { enabled: true, toolIds: [toolId] } },
  effectiveModules: { enabled: true },
};
repository.getEffectiveSettings = () => settings;
chrome.tabs.get = (id) => Promise.resolve(id === origin.id ? origin : tab);
chrome.windows.get = (id) =>
  Promise.resolve({ id, type: "normal", incognito: false, focused: true });
let sourceId = "original";
chrome.webNavigation.getFrame = ({ tabId }) =>
  Promise.resolve(
    tabId === origin.id
      ? { documentId: sourceId, url: origin.url }
      : { documentId: "receiver", url: tab.url },
  );
function send(request, changes = {}) {
  return new Promise((resolve) => {
    assert(
      messages.some((handler) => handler(request, { ...sender, ...changes }, resolve) === true),
    );
  });
}
async function issue() {
  const token = await store.put({
    toolId,
    source: "selection",
    input: "{}",
    tabId: origin.id,
    menu: { configured: true, documentId: "original" },
  });
  assert(await store.bindTarget(token, target));
  sender.url = tab.url = BrowserToolboxToolLauncher.createToolUrl(toolId, {
    token,
    source: "selection",
  });
  return { handler: "browserToolbox.consumeToolInput", toolId, source: "selection", token };
}
Deno.test("真实后台入口拒绝错文档冒领，源文档变化、禁用或地址错配时销毁普通票据", async () => {
  const shared = globalThis.BrowserToolboxToolPageSourceInstance.authority;
  assert(shared instanceof BrowserToolboxDocumentAuthority);
  const original = shared.active;
  let verified = false;
  shared.active = function (...args) {
    verified = true;
    return original.apply(this, args);
  };
  const request = await issue();
  assert.deepEqual(await send({ handler: "browserToolbox.toolStatus", toolId }), { ok: true });
  shared.active = original;
  assert(verified, "工具权限复核应复用网页来源的文档身份实例");
  assert.equal(await send(request, { documentId: "wrong" }), null);
  assert.equal((await send(request)).input, "{}");
  assert.equal(await send(request), null);
  for (const change of ["document", "disabled", "tool", "source", "notice"]) {
    const req = await issue();
    if (change === "document") sourceId = "new";
    if (change === "disabled") settings.tools.contextMenu.enabled = false;
    if (change === "notice") sender.url = tab.url = tab.url + "&notice=empty-selection";
    if (change === "tool" || change === "source") {
      const url = new URL(tab.url);
      url.searchParams.set(change, "bogus");
      sender.url = tab.url = url.href;
      req[change === "tool" ? "toolId" : "source"] = "bogus";
    }
    assert.equal(await send(req), null);
    assert.equal(await store.consume(req.token, toolId), null);
    sourceId = "original";
    settings.tools.contextMenu.enabled = true;
  }
});

Deno.test("编解码旧提示与真实票据并存，错文档不能领取或销毁，正确文档仅领取一次", async () => {
  const toolId = "codec.transform", source = "selection", notice = "empty-selection";
  const token = await store.put({ toolId, source, input: "合成" });
  assert(await store.bindTarget(token, target));
  const create = BrowserToolboxToolLauncher.createToolUrl;
  assert.equal(create(toolId, { source, token, notice: "selection-too-large" }), null);
  assert.equal(create(toolId, { source: "command", token, notice }), null);
  sender.url = tab.url = create(toolId, { source, token, notice });
  assert.equal(new URL(tab.url).searchParams.get("notice"), notice);
  const req = { handler: "browserToolbox.consumeToolInput", toolId, source, token };
  assert.equal(await send(req, { documentId: "wrong" }), null);
  assert.equal((await send(req)).input, "合成");
  assert.equal(await send(req), null);
});
