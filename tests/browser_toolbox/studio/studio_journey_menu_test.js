// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../unit_tests/test_chrome_stubs.js";
import { withView } from "../../e2e/studio/journeyChecks/view.js";
import { mount } from "../../../pages/tools/studio/code_format/index.js";
import { receiveSelection } from "../../../pages/tools/studio/shared/transfer.js";

globalThis.isUnitTests = true;
const handlers = [];
chrome.runtime.id = "fixture";
chrome.runtime.getURL = (path) => "chrome-extension://fixture/" + path;
chrome.runtime.onMessage.addListener = (fn) => handlers.push(fn);
await import("../../../background_scripts/main.js");
await Settings.onLoaded();
const repository = BrowserToolboxSettingsRepositoryInstance;
await repository.ensureLoaded(BrowserToolboxCommandRegistry);
const toolId = "code.format";
const java = '// 计算订单合计\nint sum(int a,int b){String label="a + b";return a+b;}';
const origin = {
  id: 7,
  index: 0,
  windowId: 3,
  incognito: false,
  active: true,
  url: "https://example.test/orders",
};
const settings = {
  tools: { enabled: true, contextMenu: { enabled: true, toolIds: [] } },
  effectiveModules: { enabled: true },
};
repository.getEffectiveSettings = () => settings;
const entries = new Map();
const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
  settingsRepository: repository,
  contextMenus: {
    removeAll(done) {
      entries.clear();
      done();
    },
    create(item, done) {
      entries.set(item.id, item);
      done();
    },
  },
});
const menuItemId = "browser-toolbox.configured-tool.code.format";
let tab, sourceId, serial = 7;
chrome.tabs.get = (id) => Promise.resolve({ ...(id === origin.id ? origin : tab) });
chrome.windows.get = (id) =>
  Promise.resolve({ id, type: "normal", incognito: false, focused: true });
chrome.webNavigation.getFrame = ({ tabId }) =>
  Promise.resolve(
    tabId === origin.id
      ? { documentId: sourceId, url: origin.url }
      : { documentId: "receiver", url: tab.url },
  );
chrome.tabs.create = (options) => {
  tab = { ...options, id: ++serial, incognito: false, highlighted: false, status: "complete" };
  return Promise.resolve({ ...tab });
};
chrome.tabs.update = (id, options) => {
  assert.equal(id, tab.id);
  assert.equal(tab.url, "about:blank");
  tab = { ...tab, ...options };
  return Promise.resolve({ ...tab });
};
async function click(selectionText) {
  sourceId = "original";
  const result = await manager.handleClick({
    menuItemId,
    selectionText,
    pageUrl: origin.url,
    frameId: 0,
  }, origin);
  assert.equal(result?.ok, true, result?.code);
  const params = new URL(tab.url).searchParams;
  assert.equal(params.get("tool"), toolId);
  assert.equal(params.get("source"), "selection");
  return params;
}
async function issue() {
  const params = await click(java);
  const token = params.get("inputToken");
  assert(token && params.size === 3);
  const sender = { id: "fixture", frameId: 0, documentId: "receiver", tab, url: tab.url };
  const request = {
    handler: "browserToolbox.consumeToolInput",
    toolId,
    source: "selection",
    token,
  };
  return () =>
    new Promise((resolve) => assert(handlers.some((fn) => fn(request, sender, resolve) === true)));
}
Deno.test("G1 非原生虚构选区｜配置菜单、绑定新页、后台并发一次领取、02 实际输入与复制", async () => {
  await manager.reconcileOnce(settings);
  assert(!entries.has(menuItemId));
  settings.tools.contextMenu.toolIds = [toolId];
  await manager.reconcileOnce(settings);
  assert(entries.has(menuItemId));
  const consume = await issue();
  await withView(toolId, mount, async ({ session, copies, get }) => {
    let applied = 0;
    await receiveSelection(session, "input", async () => {
      const received = (await Promise.all([consume(), consume()])).filter(Boolean);
      assert.equal(received.length, 1);
      assert.equal(received[0].input, java);
      return received[0];
    }, () => applied++);
    assert.equal(applied, 1);
    assert.equal(get(".s02-source").value, java);
    get("#s02-format").click();
    for (let i = 0; i < 300 && get("#s02-copy").disabled; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    get("#s02-copy").click();
    assert.deepEqual(copies, [
      '// 计算订单合计\nint sum(int a, int b) {\n    String label = "a + b";\n    return a + b;\n}',
    ]);
    assert.equal(await consume(), null);
  });
});
Deno.test("G1 非原生｜同址换文档、撤销勾选、已有稿、领取中取消、空选区和普通启动", async () => {
  settings.tools.contextMenu.toolIds = [toolId];
  for (const change of ["document", "policy"]) {
    const consume = await issue();
    if (change === "document") sourceId = "replacement";
    else settings.tools.contextMenu.toolIds = [];
    assert.equal(await consume(), null);
    sourceId = "original";
    settings.tools.contextMenu.toolIds = [toolId];
    assert.equal(await consume(), null);
  }
  for (const occupied of [true, false]) {
    const consume = await issue();
    await withView(toolId, mount, async ({ session, get, cancel }) => {
      const input = get(".s02-source");
      if (occupied) {
        assert.equal(
          session.view.acceptInput({ kind: "text", sourceTool: "selection", text: "旧稿" }),
          true,
        );
      }
      const pending = receiveSelection(session, "input", async () => {
        const item = await consume();
        assert.equal(item.input, java);
        if (!occupied) cancel();
        return item;
      }, () => assert.fail("不应确认写入"));
      if (occupied) await assert.rejects(pending, { code: "TARGET_CHANGED" });
      else await pending;
      assert.equal(input.value, occupied ? "旧稿" : "");
      assert.equal(await consume(), null);
    });
  }
  const empty = await click("");
  assert.equal(empty.get("notice"), "empty-selection");
  assert(!empty.has("inputToken"));
  assert((await BrowserToolboxToolLauncherInstance.open(toolId, { tab: origin })).ok);
  assert.deepEqual(Object.fromEntries(new URL(tab.url).searchParams), {
    tool: toolId,
    source: "action",
  });
});

Deno.test("G1 非原生｜创建空白目标时同址换文档，禁止派发并撤销会话票据", async () => {
  settings.tools.contextMenu.toolIds = [toolId];
  sourceId = "original";
  const create = chrome.tabs.create, remove = chrome.tabs.remove;
  const store = BrowserToolboxToolInputTokenStoreInstance.storage;
  const before = Object.keys(await store.get(null));
  let removed;
  chrome.tabs.create = async (options) => {
    const created = await create(options);
    sourceId = "replacement";
    return created;
  };
  chrome.tabs.remove = (id) => {
    removed = id;
    return Promise.resolve();
  };
  try {
    const result = await manager.handleClick({
      menuItemId,
      selectionText: java,
      pageUrl: origin.url,
      frameId: 0,
    }, origin);
    assert.equal(result.code, "SOURCE_CHANGED");
    assert.equal(tab.url, "about:blank");
    assert.equal(removed, tab.id);
    assert.deepEqual(Object.keys(await store.get(null)), before);
  } finally {
    chrome.tabs.create = create;
    chrome.tabs.remove = remove;
    sourceId = "original";
  }
});
