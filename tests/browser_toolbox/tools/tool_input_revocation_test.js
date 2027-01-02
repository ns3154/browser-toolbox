// SPDX-License-Identifier: GPL-3.0-or-later
// 使用真实后台消息入口、划词端口和内存会话存储。所有延迟由测试显式放行。
import assert from "node:assert/strict";
import "../../unit_tests/test_chrome_stubs.js";
import {
  PORT_NAME,
  SmartSelectionCoordinator,
} from "../../../background_scripts/browser_toolbox/smart_selection/smart_selection_coordinator.js";

globalThis.isUnitTests = true;
const connections = [], messages = [];
chrome.runtime.id = "test";
chrome.runtime.getURL = (path) => "chrome-extension://test/" + path;
chrome.runtime.onConnect.addListener = (listener) => connections.push(listener);
chrome.runtime.onMessage.addListener = (listener) => messages.push(listener);
await import("../../../background_scripts/main.js");
await Settings.onLoaded();
await BrowserToolboxSettingsRepositoryInstance.ensureLoaded(BrowserToolboxCommandRegistry);

const store = BrowserToolboxToolInputTokenStoreInstance;
const { ToolInputTokenStore } = BrowserToolboxToolInputTokenStore;
const source = { id: 7, windowId: 3, incognito: false, active: true, url: "https://source.test/" };
const target = { tabId: 8, windowId: 3, incognito: false };
const text = "  合成输入\n";
const toolId = "json.format";

// 只挂起第一次符合条件的回执，撤销清理和其他令牌无需排队。
function delayReceipt(object, key) {
  const original = object[key];
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  object[key] = async function (...args) {
    const result = await original.apply(this, args);
    object[key] = original;
    entered.resolve();
    await release.promise;
    return result;
  };
  return { entered: entered.promise, release: release.resolve };
}

Deno.test("跨实例撤销已读快照，删除回执迟到也不能交出原文或再次消费", async () => {
  const peer = new ToolInputTokenStore(store.storage);
  const token = await store.put({ toolId, input: text, smartSelection: true });
  const gate = delayReceipt(store.storage, "remove");
  const taking = store.consume(token, toolId, "selection", () => true);
  await gate.entered;
  try {
    assert.equal(await peer.consume(token, toolId), null);
    await peer.discard(token);
    const other = await peer.put({ toolId, input: text, source: "command" });
    assert.equal((await peer.consume(other, toolId)).input, text);
  } finally {
    gate.release();
  }
  assert.equal(await taking, null);
  assert.equal(await store.consume(token, toolId), null);
});

Deno.test("绑定目标的写入在途时撤销，迟到的写入不能恢复令牌", async () => {
  const token = await store.put({ toolId, input: text, smartSelection: true });
  const original = store.storage.set;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  store.storage.set = async function (items) {
    entered.resolve();
    await release.promise;
    await original.call(this, items);
  };
  const binding = store.bindTarget(token, target);
  await entered.promise;
  try {
    await store.discard(token);
  } finally {
    store.storage.set = original;
    release.resolve();
  }
  assert.equal(await binding, false);
  assert.equal(await store.consume(token, toolId), null);
});

function connectSource(input) {
  let receive, close, reply;
  const port = {
    name: PORT_NAME,
    sender: { id: "test", frameId: 0, tab: source, url: source.url, documentId: "source" },
    onMessage: { addListener: (fn) => receive = fn },
    onDisconnect: { addListener: (fn) => close = fn },
    disconnect: () => close?.(),
    postMessage(message) {
      if (message.type === "verifyLocalSelection") {
        receive({ type: "localSelectionVerified", nonce: message.nonce, ok: true });
      } else reply(message);
    },
  };
  for (const connect of connections) connect(port);
  return {
    disconnect: port.disconnect,
    send: (action, options = {}) =>
      new Promise((resolve) => {
        reply = resolve;
        receive({
          id: action,
          action,
          selectionId: "test",
          generation: 1,
          text: input,
          identity: { documentId: "source", runtimeEpoch: 1, incognito: false },
          ...options,
        });
      }),
  };
}

async function workbench({ smart = true, tool = toolId, compare = false } = {}) {
  let session, original, token, currentDocument = "workbench";
  let enabled = true;
  const tab = { id: target.tabId, windowId: target.windowId, incognito: false };
  chrome.tabs.get = (id) => Promise.resolve(id === source.id ? source : tab);
  chrome.windows.get = () => Promise.resolve({ focused: true });
  chrome.webNavigation.getFrame = ({ tabId }) =>
    Promise.resolve(
      tabId === source.id
        ? { url: source.url, documentId: "source" }
        : { documentId: currentDocument },
    );
  BrowserToolboxDocumentAuthority.prototype.verify = () => Promise.resolve({ frameId: 0 });
  BrowserToolboxSettingsRepositoryInstance.getEffectiveSettings = () => ({
    tools: { enabled: true, smartSelection: { enabled } },
    effectiveModules: { enabled: true, smartSelection: enabled },
  });
  if (smart) {
    if (compare) {
      original = connectSource("原文");
      assert((await original.send("source")).ok);
      assert((await original.send("markOriginal")).ok);
    }
    session = connectSource(text);
    const info = await session.send("source");
    assert(info.ok);
    const bound = Promise.withResolvers();
    BrowserToolboxToolLauncherInstance.open = async (_, options) => {
      token = options.token;
      if (!await store.bindTarget(token, target)) return { ok: false };
      options.onBound(target);
      bound.resolve({ ok: true });
      return { ok: true };
    };
    const result = compare
      ? session.send("compareOriginal", { markId: info.markId })
      : session.send("openTool", { toolId: tool });
    assert((await Promise.race([bound.promise, result])).ok);
  } else {
    token = await store.put({ toolId: tool, input: text, source: "selection", tabId: source.id });
    assert(await store.bindTarget(token, target));
  }
  tab.url = BrowserToolboxToolLauncher.createToolUrl(tool, { token, source: "selection" });
  const sender = {
    id: "test",
    frameId: 0,
    tab: { ...tab },
    url: tab.url,
    documentId: currentDocument,
  };
  function request(handler, changes = {}) {
    const message = { handler, token, toolId: tool, source: "selection" };
    return new Promise((resolve) => {
      assert(messages.some((send) => send(message, { ...sender, ...changes }, resolve) === true));
    });
  }
  return {
    disconnect() {
      session?.disconnect();
      original?.disconnect();
    },
    disable: () => enabled = false,
    replace: () => currentDocument = "replacement",
    take: (changes) => request("browserToolbox.consumeToolInput", changes),
    ack: () => request("browserToolbox.ackToolInput"),
  };
}

for (
  const [reason, revoke, delayed = "consume"] of [
    ["删除回执在途时来源断连", (w) => w.disconnect(), "remove"],
    ["回包前来源断连", (w) => w.disconnect()],
    ["回包前划词停用", (w) => w.disable()],
    ["回包前工作台换文档", (w) => w.replace()],
  ]
) {
  Deno.test("普通划词" + reason + "，拒绝原文和确认", async () => {
    const w = await workbench();
    const gate = delayReceipt(delayed === "remove" ? store.storage : store, delayed);
    const taking = w.take();
    try {
      await gate.entered;
      revoke(w);
      gate.release();
      assert.equal(await taking, null);
      assert.equal(await w.take(), null);
      assert.equal(await w.ack(), false);
    } finally {
      gate.release();
      w.disconnect();
    }
  });
}

Deno.test("普通划词和原生右键共用选区来源，错页不能销毁令牌，合法页只领取一次", async () => {
  for (const smart of [true, false]) {
    const w = await workbench({ smart, tool: "text.diff" });
    try {
      assert.equal(await w.take({ documentId: "wrong" }), null);
      assert.deepEqual(await w.take(), {
        toolId: "text.diff",
        source: "selection",
        input: text,
        tabId: source.id,
      });
      assert.equal(await w.take(), null);
      assert.equal(await w.ack(), smart);
    } finally {
      w.disconnect();
    }
  }
});

Deno.test("双侧对比只授权一次，由接收器签发两侧原文，不能回退到空字符串", async () => {
  const w = await workbench({ tool: "text.diff", compare: true });
  try {
    assert.deepEqual((await w.take())?.input, { kind: "selectionDiff", left: "原文", right: text });
    assert.equal(await w.take(), null);
    assert.equal(await w.ack(), true);
  } finally {
    w.disconnect();
  }
});

Deno.test("接收器拒绝签发时不以已消费的旧结果回退", async () => {
  const w = await workbench();
  const prototype = SmartSelectionCoordinator.prototype;
  const original = prototype.received;
  prototype.received = () => null;
  try {
    assert.equal(await w.take(), null);
    assert.equal(await w.take(), null);
    assert.equal(await w.ack(), false);
  } finally {
    prototype.received = original;
    w.disconnect();
  }
});
