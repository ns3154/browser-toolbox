// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../unit_tests/test_chrome_stubs.js";
import "../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/protocol/command_invocation.js";
import {
  selectionNoticeKey,
  validateLaunch,
} from "../../../pages/tools/studio/shared/handoff/index.js";

// 只在此测试隔离域启用 11，验证其正式启用时的菜单行为。
const registry = globalThis.BrowserToolboxToolRegistry;
const id = "curl.convert";
const enabled = (tool) => tool === id || registry.isActive(tool);
globalThis.BrowserToolboxToolRegistry = { ...registry, isActive: enabled };
await import("../../../background_scripts/browser_toolbox/tools/tool_input_token_store.js");
await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
await import("../../../background_scripts/browser_toolbox/tools/tool_context_menu_manager.js");

const store = BrowserToolboxToolInputTokenStoreInstance;
const descriptor = {
  id: 5,
  windowId: 4,
  index: 0,
  active: true,
  incognito: false,
  url: "https://example.test/",
};
const settings = {
  tools: { enabled: true, contextMenu: { enabled: true, toolIds: [] } },
  effectiveModules: { enabled: true },
};
const repository = globalThis.BrowserToolboxSettingsRepositoryInstance = {
  ensureLoaded: () => Promise.resolve(settings),
  getEffectiveSettings: () => settings,
};
const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
  contextMenus: {},
  settingsRepository: repository,
});
const opened = [];
let blank;
chrome.runtime.getURL = (path) => "chrome-extension://fixture/" + path;
chrome.windows.get = (id) => Promise.resolve({ id, focused: true, incognito: false });
chrome.webNavigation.getFrame = () =>
  Promise.resolve({ url: descriptor.url, documentId: "source" });
chrome.tabs.get = (id) => Promise.resolve({ ...((id === 5) ? descriptor : blank) });
chrome.tabs.create = (options) => {
  const tab = { ...options, id: 6, incognito: false, highlighted: false, status: "complete" };
  if (tab.url === "about:blank") blank = tab;
  else opened.push(tab.url);
  return Promise.resolve(tab);
};
chrome.tabs.update = (_, options) => {
  opened.push(options.url);
  return Promise.resolve({ ...blank, ...options });
};
async function click(input, configured = false) {
  const previous = opened.length;
  await manager.handleClick({
    menuItemId: "browser-toolbox." + (configured ? "configured-tool." : "tool.") + id,
    pageUrl: descriptor.url,
    frameId: 0,
    selectionText: input,
  }, descriptor);
  assert.equal(opened.length, previous + 1);
  return new URL(opened.at(-1)).searchParams;
}
Deno.test("未勾选的敏感工具只开空白页，停用后的旧菜单只显示说明，不创建票据", async () => {
  settings.tools.contextMenu.toolIds = [];
  const manual = await click("合成输入");
  assert.equal(selectionNoticeKey(manual.get("notice")), "studioHandoffManual");
  assert(!manual.has("inputToken"));
  assert(validateLaunch(manual).ok);
  const disabled = await click("合成输入", true);
  assert.equal(validateLaunch(disabled).code, "TOOLS_DISABLED");
  settings.tools.enabled = false;
  try {
    assert.equal(validateLaunch(await click("")).code, "TOOLS_DISABLED");
  } finally {
    settings.tools.enabled = true;
  }
  assert.deepEqual(await chrome.storage.session.get(null), {});
});
Deno.test("会话存储失败和绑定后才超出一兆字节分别显示手工导入提示，清除票据", async () => {
  settings.tools.contextMenu.toolIds = [id];
  const original = store.storage.set;
  store.storage.set = () => Promise.reject(Error("存储不可用"));
  try {
    const failed = await click("合成", true);
    assert.equal(selectionNoticeKey(failed.get("notice")), "studioHandoffStorage");
    assert(!failed.has("inputToken"));
  } finally {
    store.storage.set = original;
  }
  const { MAX_STORAGE_BYTES, serializedSize } = BrowserToolboxToolInputTokenStore;
  const token = await store.put({
    toolId: id,
    input: "x",
    tabId: 5,
    menu: { documentId: "source", configured: true },
  });
  const [sample] = Object.values(await store.storage.get(null));
  await store.discard(token);
  const text = "x".repeat(MAX_STORAGE_BYTES - serializedSize(sample) + 1);
  assert.equal(serializedSize({ ...sample, input: text }), MAX_STORAGE_BYTES);
  assert(serializedSize({ ...sample, input: text, target: { tabId: 6 } }) > MAX_STORAGE_BYTES);
  for (const content of [text, text + "x"]) {
    const limit = await click(content, true);
    assert.equal(selectionNoticeKey(limit.get("notice")), "toolSelectionTooLarge");
    assert(!limit.has("inputToken"));
    assert.deepEqual(await store.storage.get(null), {});
  }
  assert.equal((await click("", true)).get("notice"), "empty-selection");
  const ok = await click("合成", true);
  assert.equal((await store.consume(ok.get("inputToken"), id)).input, "合成");
});
