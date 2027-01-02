// SPDX-License-Identifier: GPL-3.0-or-later
// 用合成端口、内存令牌和真实对比工作台，检查两个独立文档之间的单次交接。
import assert from "node:assert/strict";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import "../../unit_tests/test_chrome_stubs.js";
import "../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../lib/browser_toolbox/tools/smart_selection.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";
import "../../../background_scripts/browser_toolbox/tools/tool_input_token_store.js";
import {
  PORT_NAME,
  SmartSelectionCoordinator,
} from "../../../background_scripts/browser_toolbox/smart_selection/smart_selection_coordinator.js";

const left = "  序言\n第一版 <img src=x>\n";
const right = "  序言\n第二版 😀\n";
const pair = { kind: "selectionDiff", left, right };
function fixture() {
  const tabs = new Map(), frames = new Map(), writes = [], activations = [], store = new Map();
  const listeners = {};
  const event = (key) => ({ addListener: (fn) => listeners[key] = fn });
  const api = {
    runtime: { id: "test", getURL: (path) => "chrome-extension://test/" + path },
    webNavigation: { getFrame: ({ tabId }) => Promise.resolve(frames.get(tabId)) },
    windows: { get: () => Promise.resolve({ focused: true }) },
    permissions: { onRemoved: event("revoke") },
    tabs: {
      get: (id) => Promise.resolve(tabs.get(id)),
      update: (id, value) => activations.push([id, value]),
      onRemoved: event("remove"),
      onUpdated: event("update"),
      onDetached: event("detach"),
      onReplaced: event("replace"),
    },
  };
  let allowed = true;
  const authority = {
    role: (s) => s.id === "test" && s.url.startsWith("https://") ? "content" : "untrusted",
    verify: (id, s) => {
      assert.equal(id.documentId, s.documentId);
      return { frameId: 0 };
    },
    active: (s) => assert.equal(frames.get(s.tab.id)?.documentId, s.documentId),
  };
  const repository = {
    ensureLoaded: async () => {},
    getEffectiveSettings: () => ({
      tools: { enabled: true, smartSelection: { enabled: true } },
      effectiveModules: { enabled: true, smartSelection: allowed, tabFullTextSearch: true },
    }),
    addEventListener: (fn) => listeners.settings = fn,
  };
  let onRemove;
  const tokenStore = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore({
    get: (key) => key === null ? Object.fromEntries(store) : { [key]: store.get(key) },
    set: (data) => {
      writes.push(structuredClone(data));
      for (const [key, value] of Object.entries(data)) store.set(key, structuredClone(value));
    },
    async remove(key) {
      if (store.delete(key)) await onRemove?.();
    },
  });
  const launcher = { open: () => ({ ok: false, code: "ACTION_FAILED" }) };
  const coordinator = new SmartSelectionCoordinator({
    api,
    authority,
    repository,
    tokenStore,
    launcher,
    timeout: 100,
  });
  function connect(id, text, windowId = 1, incognito = false) {
    for (const t of tabs.values()) if (t.windowId === windowId) t.active = false;
    const tab = {
      id,
      windowId,
      incognito,
      active: true,
      status: "complete",
      url: "https://site" + id + ".test/doc",
      title: "合成网页",
    };
    tabs.set(id, tab);
    const documentId = "doc-" + id;
    frames.set(id, { documentId, url: tab.url, documentLifecycle: "active" });
    const sender = { id: "test", url: tab.url, tab: { ...tab }, frameId: 0, documentId };
    const identity = { documentId, incognito, runtimeEpoch: 1 };
    let input, closed, disconnected = false, receive;
    const disconnects = [];
    const requests = new Map(), challenges = [];
    const port = {
      name: PORT_NAME,
      sender,
      onMessage: { addListener: (fn) => input = fn },
      onDisconnect: { addListener: (fn) => closed = fn },
      disconnect() {
        if (disconnected) return;
        disconnected = true;
        closed();
        disconnects.forEach((fn) => fn());
      },
      postMessage(message) {
        if (receive) {
          queueMicrotask(() => receive(structuredClone(message)));
          return;
        }
        if (message.type === "verifyLocalSelection") {
          challenges.push(message);
          input({ type: "localSelectionVerified", nonce: message.nonce, ok: port.valid });
          return;
        }
        const resolve = requests.get(message.id);
        requests.delete(message.id);
        resolve(message);
      },
      valid: true,
    };
    assert(coordinator.connect(port));
    const request = (action, extra = {}) =>
      new Promise((resolve) => {
        const id = crypto.randomUUID();
        requests.set(id, resolve);
        input({
          id,
          action,
          selectionId: "selection-" + tab.id,
          generation: 1,
          identity,
          text,
          ...extra,
        });
      });
    const remotePort = {
      onMessage: { addListener: (fn) => receive = fn },
      onDisconnect: { addListener: (fn) => disconnects.push(fn) },
      postMessage: (message) => input(structuredClone(message)),
      disconnect: () => port.disconnect(),
    };
    return { tab, port, request, challenges, closed: () => disconnected, remotePort };
  }
  async function mark() {
    const a = connect(1, left);
    const info = await a.request("source");
    assert(info.ok && info.diffAvailable && !info.markId);
    const result = await a.request("markOriginal");
    assert(result.ok, result.code);
    assert.equal(a.challenges.length, 1);
    return a;
  }
  function launch(run) {
    launcher.open = async (toolId, options) => {
      const { token } = options;
      assert.equal(toolId, "text.diff");
      assert.equal(options.source, "selection");
      assert.equal(options.active, false);
      const target = { tabId: 42, windowId: 1, incognito: false };
      assert(await tokenStore.bindTarget(token, target));
      options.onBound(target);
      await options.beforeNavigate();
      const url = api.runtime.getURL(
        "pages/tools/index.html?tool=text.diff&source=selection&inputToken=" + token,
      );
      const tab = { id: 42, windowId: 1, incognito: false, url, active: false };
      const sender = { id: "test", tab: { ...tab }, url, documentId: "target", frameId: 0 };
      frames.set(42, { documentId: sender.documentId, url });
      tabs.set(42, tab);
      const consume = async (dest = sender) =>
        await tokenStore.consume(
          token,
          toolId,
          "selection",
          (value) => coordinator.authorizeInput(token, value, dest),
        );
      return await run({ token, sender, consume, tab });
    };
  }
  return {
    coordinator,
    connect,
    mark,
    launch,
    tabs,
    frames,
    store,
    writes,
    activations,
    listeners,
    onRemove(fn) {
      onRemove = fn;
    },
    disable() {
      allowed = false;
      listeners.settings();
    },
    close() {
      for (const original of coordinator.originals.values()) coordinator.clearOriginal(original);
    },
  };
}

Deno.test("双侧原文只交给同窗正确文档一次，令牌存储和回执均不含任何正文", async () => {
  const h = fixture();
  try {
    const first = await h.mark();
    const b = h.connect(2, right);
    const info = await b.request("source");
    assert(info.markId && !JSON.stringify(info).includes("第一版"));
    let value, consumedTwice, receipt, caught;
    h.launch(async ({ token, sender, consume }) => {
      try {
        for (
          const wrong of [
            { id: "other" },
            { frameId: 1 },
            { documentId: "stale" },
            { url: sender.url.replace("text.diff", "time.convert") },
            ...[{ id: 3 }, { windowId: 2 }, { incognito: true }].map((patch) => ({
              tab: { ...sender.tab, ...patch },
            })),
          ]
        ) {
          assert.equal(await consume({ ...sender, ...wrong }), null);
        }
        assert.equal(h.store.size, 1);
        const consumed = await consume();
        assert.equal(consumed.input, "");
        assert.equal(await consume(), null);
        assert.equal(
          h.coordinator.received(token, { ...sender, documentId: "stale" }, consumed),
          null,
        );
        assert.equal(h.coordinator.received(token, { ...sender, frameId: 1 }, consumed), null);
        assert.equal(
          h.coordinator.received(token, { ...sender, url: sender.url + "#other" }, consumed),
          null,
        );
        assert.equal(h.coordinator.received(token, sender, { ...consumed, tabId: 9 }), null);
        const receiving = h.coordinator.received(token, sender, consumed);
        consumedTwice = h.coordinator.received(token, sender, consumed);
        value = await receiving;
        assert.equal(h.coordinator.currentOriginal(1)?.id, info.markId);
        assert.equal(
          await h.coordinator.acknowledge(token, { ...sender, documentId: "stale" }),
          false,
        );
        assert.equal(h.coordinator.currentOriginal(1)?.id, info.markId);
        receipt = await h.coordinator.acknowledge(token, sender);
        assert.equal(h.coordinator.currentOriginal(1), null);
        return { ok: true };
      } catch (error) {
        caught = error;
        throw error;
      }
    });
    const response = await b.request("compareOriginal", { markId: info.markId });
    if (caught) throw caught;
    assert(response.ok && receipt, response.code);
    assert.deepEqual(value.input, pair);
    assert.equal(consumedTwice, null);
    assert(!JSON.stringify(response).includes("第一版"));
    assert(
      !JSON.stringify(h.writes).includes("第一版") && !JSON.stringify(h.writes).includes("第二版"),
    );
    assert.equal(h.store.size, 0);
    assert.equal(h.coordinator.currentOriginal(1), null);
    assert.equal(h.coordinator.pending.size, 0);
    assert(first.closed());
    assert.equal(b.challenges.length, 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(h.activations, [[42, { active: true }]]);
    assert.equal((await b.request("source")).markId, null);
    assert.equal(
      (await b.request("compareOriginal", { markId: info.markId })).code,
      "SOURCE_CHANGED",
    );
  } finally {
    h.close();
  }
});

Deno.test("原文绑定普通窗口和选区代次，不能跨窗读取、替换、清错或绕过敏感检测", async () => {
  const h = fixture();
  try {
    const first = await h.mark();
    const { id: markId } = h.coordinator.currentOriginal(1);
    const other = h.connect(4, right, 2);
    assert.equal((await other.request("source")).markId, null);
    assert.equal((await other.request("compareOriginal", { markId })).code, "SOURCE_CHANGED");
    for (const [id, text, incognito] of [[5, "token=synthetic-token", false], [6, right, true]]) {
      const peer = h.connect(id, text, 1, incognito);
      const info = await peer.request("source");
      assert(!info.diffAvailable && !info.clipAvailable && !info.markId);
      for (const action of ["markOriginal", "compareOriginal", "clearOriginal"]) {
        assert.equal((await peer.request(action, { markId })).code, "PERMISSION_DENIED");
      }
    }
    const b = h.connect(2, right);
    assert.equal((await b.request("source")).markId, markId);
    assert.equal((await b.request("markOriginal")).code, "BUSY");
    assert.equal((await b.request("clearOriginal", { markId: "stale" })).code, "SOURCE_CHANGED");
    assert.equal(
      (await b.request("compareOriginal", { markId, text: "替换" })).code,
      "STALE_SELECTION",
    );
    assert.equal(
      (await b.request("compareOriginal", { markId, left: "伪造" })).code,
      "INVALID_OPTIONS",
    );
    b.port.valid = false;
    assert.equal((await b.request("compareOriginal", { markId })).code, "STALE_SELECTION");
    b.port.valid = true;
    assert(!first.closed());
    assert((await b.request("clearOriginal", { markId })).ok);
    assert(first.closed());
    assert.equal(h.coordinator.currentOriginal(1), null);
    assert.equal((await b.request("compareOriginal", { markId })).code, "SOURCE_CHANGED");
    assert.equal(h.writes.length, 0);
  } finally {
    h.close();
  }
});

Deno.test("关闭、导航、移窗、权限失效、禁用、超时和端口断开均清空内存原文", async () => {
  for (
    const reason of [
      "remove",
      "update",
      "detach",
      "replace",
      "revoke",
      "settings",
      "expired",
      "disconnect",
    ]
  ) {
    const h = fixture();
    try {
      const a = await h.mark();
      const original = h.coordinator.currentOriginal(1);
      if (reason === "expired") original.expiresAt = 0;
      else if (reason === "disconnect") a.port.disconnect();
      else if (reason === "settings") {
        h.disable();
        await new Promise((resolve) => setTimeout(resolve, 0));
      } else if (reason === "replace") h.listeners.replace(8, 1);
      else h.listeners[reason](1, { status: "loading" });
      assert.equal(h.coordinator.currentOriginal(1), null, reason);
      assert.equal(original.text, "", reason);
      assert(a.closed());
    } finally {
      h.close();
    }
  }
});

Deno.test("等待工作台时复核本次选区，原文变化或选区不再有效时不交付", async () => {
  for (const side of ["left", "right", "target"]) {
    const h = fixture();
    try {
      await h.mark();
      const b = h.connect(2, right);
      const { markId } = await b.request("source");
      let received;
      h.launch(async ({ consume, tab }) => {
        if (side === "left") h.frames.get(1).documentId = "navigated";
        if (side === "right") b.port.valid = false;
        if (side === "target") tab.pendingUrl = "https://example.test/next";
        received = await consume();
        return { ok: false, code: "SOURCE_CHANGED" };
      });
      assert(!(await b.request("compareOriginal", { markId })).ok);
      assert.equal(received, null, side);
      assert.equal(h.coordinator.pending.size, 0);
      assert.equal(h.store.size, 0);
      assert.equal(h.activations.length, 0);
      if (side === "left") assert.equal(h.coordinator.currentOriginal(1), null);
    } finally {
      h.close();
    }
  }
});

Deno.test("授权成功到令牌删除返回之间移窗、换文档或移回原窗都不能领取双侧正文", async () => {
  for (const id of [1, 2, 42]) {
    for (const change of ["移窗未通知", "移窗再移回", "换文档"]) {
      const h = fixture();
      try {
        await h.mark();
        const b = h.connect(2, right);
        const { markId } = await b.request("source");
        let authorized = false, received;
        h.launch(async ({ token, sender, consume }) => {
          h.onRemove(() => {
            if (change === "换文档") h.frames.get(id).documentId = "新文档";
            else {
              h.tabs.get(id).windowId = 2;
              if (change === "移窗再移回") {
                h.listeners.detach(id, { oldWindowId: 1 });
                h.tabs.get(id).windowId = 1;
              }
            }
          });
          const consumed = await consume();
          authorized = consumed?.input === "";
          received = await h.coordinator.received(token, sender, consumed);
          return { ok: false, code: "SOURCE_CHANGED" };
        });
        assert(!(await b.request("compareOriginal", { markId })).ok);
        assert(authorized);
        assert.equal(received, null, change + id);
        assert.equal(h.store.size, 0);
        assert.equal(h.coordinator.pending.size, 0);
        assert.equal(h.activations.length, 0);
        if (id !== 1) assert.equal(h.coordinator.currentOriginal(1)?.id, markId);
      } finally {
        h.close();
      }
    }
  }
});

Deno.test("双侧已签发后工作台移窗，即使移窗通知延迟也不能确认或清除原文", async () => {
  const h = fixture();
  try {
    await h.mark();
    const peer = h.connect(2, right);
    const { markId } = await peer.request("source");
    let delivered, receipt;
    h.launch(async ({ sender, token, consume, tab }) => {
      delivered = await h.coordinator.received(token, sender, await consume());
      tab.windowId = 2;
      receipt = await h.coordinator.acknowledge(token, sender);
      return { ok: false, code: "SOURCE_CHANGED" };
    });
    assert(!(await peer.request("compareOriginal", { markId })).ok);
    assert.deepEqual(delivered.input, pair);
    assert.equal(receipt, false);
    assert.equal(h.coordinator.currentOriginal(1)?.id, markId);
    assert.equal(h.activations.length, 0);
  } finally {
    h.close();
  }
});

Deno.test("返回菜单取消搜索或摘录，只撤销该次交接，仍可标记、清除或对比原文", async () => {
  for (const action of ["markOriginal", "clearOriginal", "compareOriginal"]) {
    const h = fixture();
    try {
      if (action !== "markOriginal") await h.mark();
      const started = Promise.withResolvers();
      h.coordinator.localSearch = {
        canReceiveSelection: () => true,
        openSelection(operation) {
          started.resolve(operation);
          return new Promise((resolve) => {
            operation.signal.addEventListener(
              "abort",
              () => resolve({ ok: false, code: "CANCELLED" }),
            );
          });
        },
      };
      const peer = h.connect(2, right.trim());
      const { markId } = await peer.request("source");
      const search = peer.request(action === "clearOriginal" ? "addClip" : "localSearch");
      const operation = await started.promise;
      peer.remotePort.postMessage({ type: "cancelLocalSelection" });
      assert.equal((await search).code, "RESULT_UNKNOWN");
      assert(operation.signal.aborted);
      assert((await peer.request("source")).diffAvailable);
      let delivered;
      h.launch(async ({ sender, token, consume }) => {
        delivered = await h.coordinator.received(token, sender, await consume());
        return { ok: await h.coordinator.acknowledge(token, sender) };
      });
      assert((await peer.request(action, markId ? { markId } : {})).ok, action);
      if (action === "compareOriginal") assert.equal(delivered.input.right, right.trim());
      assert.equal(!!h.coordinator.currentOriginal(1), action === "markOriginal");
      await assert.rejects(() => operation.verifySource(true), { code: "CANCELLED" });
    } finally {
      h.close();
    }
  }
});

Deno.test("划词追加摘录经私有端口复核原文，不受短查询长度限制且不可重放", async () => {
  const h = fixture();
  try {
    const original = "  " + "合成文本\n".repeat(600);
    let added;
    h.coordinator.localSearch = {
      canReceiveSelection: () => true,
      openSelection: async (payload) => {
        await payload.verifySource(true);
        added = payload;
        return { ok: true };
      },
    };
    const a = h.connect(1, original);
    const info = await a.request("source");
    assert(info.clipAvailable && info.localSearchMode === "blocked");
    assert.equal(
      (await a.request("addClip", { url: "https://other.test" })).code,
      "INVALID_OPTIONS",
    );
    assert((await a.request("addClip")).ok);
    assert.equal(added.clipText, original);
    assert(!("query" in added || "autoStart" in added));
    assert.equal((await a.request("addClip")).code, "RESULT_UNKNOWN");
    assert.equal(a.challenges.length, 1);
    assert.equal(h.writes.length, 0);
  } finally {
    h.close();
  }
});

Deno.test("真实文本对比工作台按顺序填两侧并呈现差异，普通 JSON 仍作原文，错误来源和超限输入整批拒绝", async () => {
  const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
  const globals = new Map();
  function replace(key, value) {
    if (!globals.has(key)) globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  let dom;
  const timers = new Set();
  const schedule = globalThis.setTimeout;
  try {
    // 用户接管后仍可能留有输入防抖任务，关闭合成窗口时一并清理。
    replace("setTimeout", (callback, delay, ...args) => {
      const timer = schedule(callback, delay, ...args);
      timers.add(timer);
      return timer;
    });
    replace("BrowserToolboxI18n", { message: (key) => key, apply() {}, locale: () => "zh_CN" });
    await import("../../../pages/tools/tool_runtime.js");
    await import("../../../lib/browser_toolbox/tools/tool_icons.js");
    await import("../../../pages/tools/diff_tool.js");
    const { mountWorkbench } = await import("../../../pages/tools/workbench.js");
    const descriptor = BrowserToolboxToolRegistry.get("text.diff");
    const implementation = {
      run: ({ input, rightInput }) => BrowserToolboxDiffTool.run(input, rightInput),
    };
    const mount = async (input, source = "selection", {
      before = () => {},
      duringAck = () => {},
      expectedReceipts = 1,
    } = {}) => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      dom?.window.close();
      dom = new JSDOM(html, { url: "https://fixture.invalid/", pretendToBeVisual: true });
      const win = dom.window;
      win.HTMLElement.prototype.scrollTo = () => {};
      for (const key of ["window", "document", "navigator", "Event"]) {
        replace(key, key === "window" ? win : win[key]);
      }
      const params = new URLSearchParams({ source, inputToken: "example" });
      let receipts = 0;
      try {
        await mountWorkbench(descriptor, implementation, params, async () => {
          await before();
          return { toolId: descriptor.id, input };
        }, async () => {
          receipts++;
          await duringAck();
        });
      } catch (error) {
        if (error.message === "toolTokenInvalid") assert.equal(receipts, 0);
        throw error;
      }
      assert.equal(receipts, expectedReceipts);
    };
    const $ = (selector) => document.querySelector(selector);
    await mount(pair);
    assert.equal($("#tool-input").value, left);
    assert.equal($("#tool-input-right").value, right);
    assert.equal($("#diff-result-list img"), null);
    assert($("#diff-result-list .diff-remove").textContent.includes("第一版"));
    assert($("#diff-result-list .diff-add").textContent.includes("第二版"));
    await mount(JSON.stringify(pair));
    assert.equal($("#tool-input").value, JSON.stringify(pair));
    assert.equal($("#tool-input-right").value, "");
    for (
      const [value, source] of [[pair, "action"], [{ ...pair, right: "界".repeat(22000) }], [{
        ...pair,
        left: " ",
      }]]
    ) {
      await assert.rejects(() => mount(value, source), /toolTokenInvalid/);
      assert.equal($("#tool-input").value, "");
      assert.equal($("#tool-input-right").value, "");
    }
    await assert.rejects(() =>
      mount(pair, "selection", {
        before() {
          $("#tool-input-right").value = "用户已开始编辑";
        },
      }), /toolTokenInvalid/);
    assert.equal($("#tool-input").value, "");
    assert.equal($("#tool-input-right").value, "用户已开始编辑");

    const chooseFile = (suffix, read, started, name = "example.txt") => {
      const file = $("#tool-file" + suffix);
      const selected = {
        name,
        size: 12,
        text() {
          started.resolve();
          return read.promise;
        },
      };
      Object.defineProperty(file, "files", { configurable: true, value: [selected] });
      file.dispatchEvent(new Event("change", { bubbles: true }));
    };
    for (const suffix of ["", "-right"]) {
      const edit = () => {
        const input = $("#tool-input" + suffix);
        input.value = "用户的新输入";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const clear = () => $("#tool-input" + suffix + "-clear").click();
      const empty = () => {
        assert.equal($("#tool-input").value, "");
        assert.equal($("#tool-input-right").value, "");
      };
      for (const payload of [pair, "迟到的普通选区"]) {
        await assert.rejects(() =>
          mount(payload, "selection", {
            before() {
              $("#tool-input" + suffix).value = "浏览器已恢复";
            },
          }), /toolTokenInvalid/);
        assert.equal($("#tool-input" + suffix).value, "浏览器已恢复");
        assert.equal($("#tool-input" + (suffix ? "" : "-right")).value, "");
        // 领取返回前用户已接管，旧载荷不填入、不确认，也不改写当前提示。
        const late = async (interact) => {
          await mount(payload, "selection", {
            expectedReceipts: 0,
            before() {
              interact();
              $("#tool-status").textContent = "用户操作中";
            },
          });
          assert.equal($("#tool-status").textContent, "用户操作中");
        };
        await late(edit);
        assert.equal($("#tool-input").value, suffix ? "" : "用户的新输入");
        assert.equal($("#tool-input-right").value, suffix ? "用户的新输入" : "");
        await late(() => {
          edit();
          clear();
        });
        empty();
        await late(clear);
        empty();

        // 已填入才发一次确认，等待确认返回时的新操作仍然有效。
        const original = payload === pair ? left : payload;
        const modified = payload === pair ? right : "";
        await mount(payload, "selection", {
          async duringAck() {
            assert.equal($("#tool-input").value, original);
            assert.equal($("#tool-input-right").value, modified);
            await Promise.resolve();
            edit();
            $("#tool-status").textContent = "确认期间已编辑";
          },
        });
        assert.equal($("#tool-input").value, suffix ? original : "用户的新输入");
        assert.equal($("#tool-input-right").value, suffix ? "用户的新输入" : modified);
        assert.equal($("#tool-status").textContent, "确认期间已编辑");

        const read = Promise.withResolvers();
        const started = Promise.withResolvers();
        const opening = late(() => chooseFile(suffix, read, started));
        await Promise.race([started.promise, opening.then(() => assert.fail("未开始读取"))]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        empty();
        read.resolve("文件内容");
        await opening;
        assert.equal($("#tool-input").value, suffix ? "" : "文件内容");
        assert.equal($("#tool-input-right").value, suffix ? "文件内容" : "");
      }
    }

    // 只让当前轮的微任务执行完，始终由用例控制文件何时返回。
    const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));
    const values = (a, b) => {
      assert.equal($("#tool-input").value, a);
      assert.equal($("#tool-input-right").value, b);
    };
    for (const payload of [pair, "迟到的普通选区"]) {
      for (const action of ["输入", "导入", "清空", "新文件拒绝"]) {
        const a = Promise.withResolvers(), b = Promise.withResolvers();
        const first = Promise.withResolvers(), second = Promise.withResolvers();
        const fallback = action === "新文件拒绝";
        let finished = false, receipts = 0;
        const opening = mount(payload, "selection", {
          expectedReceipts: fallback ? 1 : 0,
          before() {
            chooseFile("", a, first);
            chooseFile("-right", b, second);
          },
          duringAck() {
            receipts++;
          },
        }).then(() => finished = true);
        await Promise.race([
          Promise.all([first.promise, second.promise]),
          opening.then(() => assert.fail("未开始双侧读取")),
        ]);
        await nextTurn();
        assert.equal(finished, false, action);
        assert.equal(receipts, 0);
        values("", "");

        if (fallback) {
          // 左侧失败后仍须等待右侧新文件，旧文件的成功不能代替新文件。
          a.reject(new Error("左侧读取失败"));
          await nextTurn();
          assert.equal(finished, false);
          const newer = Promise.withResolvers(), started = Promise.withResolvers();
          chooseFile("-right", newer, started, "new.txt");
          await Promise.race([started.promise, opening.then(() => assert.fail("未读取新文件"))]);
          b.resolve("已替换的右文件");
          await nextTurn();
          values("", "");
          assert.equal(finished, false);
          assert.equal(receipts, 0);
          newer.reject(new Error("新文件读取失败"));
          await opening;
          values(payload === pair ? left : payload, payload === pair ? right : "");
          assert.equal(receipts, 1);
          continue;
        }

        const input = $("#tool-input-right");
        if (action === "输入") {
          input.value = "右侧手写";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        } else if (action === "清空") {
          $("#tool-input-right-clear").click();
        } else {
          b.resolve("右文件");
        }
        // 左文件尚未返回就必须结束交接。接管右侧不能取消左侧读取。
        await nextTurn();
        assert.equal(finished, true, action);
        await opening;
        const expected = action === "输入" ? "右侧手写" : action === "清空" ? "" : "右文件";
        values("", expected);
        if (action !== "导入") b.resolve("过期右文件");
        a.resolve("左文件");
        await nextTurn();
        values("左文件", expected);
        assert.equal(receipts, 0);
      }
    }
  } finally {
    for (const timer of timers) clearTimeout(timer);
    dom?.window.close();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

Deno.test("两份真实划词控制器可跨页对比，标记后即释放选区，收到回执后断开保活端口", async () => {
  const script = await Deno.readTextFile(
    new URL("../../../content_scripts/browser_toolbox/smart_selection/smart_selection_surface.js", import.meta.url),
  );
  const h = fixture();
  const wait = async (condition) => {
    for (let count = 0; count < 100; count++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw Error("划词交接超时");
  };
  async function surface(id, text) {
    const client = h.connect(id, text);
    const settings = {
      general: { enabled: true },
      effectiveModules: { enabled: true, smartSelection: true, tabFullTextSearch: true },
      tools: {
        enabled: true,
        smartSelection: { enabled: true },
        tabFullTextSearch: { enabled: true },
      },
    };
    const events = {}, notices = [];
    let ui, released = false;
    const context = {
      location: new URL(client.tab.url),
      chrome: { runtime: { connect: () => client.remotePort, onMessage: { addListener() {} } } },
      document: { hasFocus: () => true, addEventListener() {}, hidden: false },
      BrowserToolboxCommandInvocation: { requestId: () => crypto.randomUUID() },
      BrowserToolboxSettingsRuntimeClientInstance: {
        getSettings: () => settings,
        ensureLoaded: () => Promise.resolve(settings),
      },
      BrowserToolboxRuntimeHostInstance: {
        state: "active",
        runtimeEpoch: 1,
        context: { documentId: "doc-" + id, incognito: false },
      },
      BrowserToolboxSmartSelectionSource: {
        current: () => ({ text }),
        valid: (s) => !released && s?.text === text,
        anchor: () => ({ left: 30, top: 50, bottom: 70, selectionTop: 50 }),
        viewport: () => ({ width: 220, height: 360 }),
        release: (s) => {
          if (s) released = true;
        },
        watchHandoff: () => true,
        unwatchHandoff() {},
      },
      HUD: { show: (key) => notices.push(key) },
      BrowserToolboxI18n: { message: (key) => key },
      UIComponent: class {
        constructor() {
          ui = this;
          this.iframeElement = {
            style: { setProperty() {} },
            classList: { add() {}, remove() {} },
            getBoundingClientRect: () => ({ width: 200, height: 140 }),
          };
        }
        load(_url, _css, callback) {
          this.handler = callback;
          return Promise.resolve();
        }
        show(data) {
          this.data = data;
          return true;
        }
        async hide() {}
        postMessage(message) {
          this.last = message;
        }
        destroy() {
          this.disposed = true;
        }
      },
      getComputedStyle: () => ({ display: "block" }),
      getSelection: () => ({ isCollapsed: false, rangeCount: 1 }),
      addEventListener: (name, handler) => events[name] = handler,
      requestAnimationFrame: queueMicrotask,
      queueMicrotask,
      TextEncoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    context.window = context.top = context;
    vm.runInNewContext(script, context, { filename: "smart_selection_surface.js" });
    assert(await context.BrowserToolboxSmartSelection.open({ trigger: "keyboard" }));
    const action = (name) =>
      ui.handler({
        data: { name: "smartSelectionAction", interactionId: ui.data.interactionId, action: name },
      });
    return { client, ui, events, action, notices, released: () => released };
  }
  const opened = [];
  try {
    const a = await surface(1, left);
    opened.push(a);
    assert(a.ui.data.diffAvailable && !a.ui.data.hasOriginal);
    a.action("markOriginal");
    await wait(() => a.ui.disposed);
    assert(a.released() && !a.client.closed());
    assert(a.notices.includes("smartSelectionMarkedOriginal"));
    const b = await surface(2, right);
    opened.push(b);
    assert(b.ui.data.hasOriginal && !JSON.stringify(b.ui.data).includes("第一版"));
    let delivered;
    h.launch(async ({ sender, token, consume }) => {
      delivered = await h.coordinator.received(token, sender, await consume());
      return { ok: await h.coordinator.acknowledge(token, sender) };
    });
    b.action("compareOriginal");
    await wait(() => b.ui.disposed);
    assert.deepEqual(delivered.input, pair);
    assert(b.released() && b.client.closed() && a.client.closed());
    const c = await surface(3, left);
    opened.push(c);
    c.action("markOriginal");
    await wait(() => c.ui.disposed);
    assert(h.coordinator.currentOriginal(1));
    c.events.pagehide();
    assert.equal(h.coordinator.currentOriginal(1), null);
  } finally {
    opened.forEach((view) => view.events.pagehide());
    h.close();
  }
});

Deno.test("回执后 replaceState 仅移除 inputToken 时仍激活目标页，其他变化或文档变更仍拒绝", async () => {
  const removeToken = (raw) => {
    const parsed = new URL(raw);
    parsed.searchParams.delete("inputToken");
    return parsed.href;
  };
  const prepare = async () => {
    const h = fixture();
    await h.mark();
    const peer = h.connect(2, right);
    const { markId } = await peer.request("source");
    h.launch(async ({ token, sender, consume }) => {
      const value = await h.coordinator.received(token, sender, await consume());
      assert(value);
      assert(await h.coordinator.acknowledge(token, sender));
      return { ok: true };
    });
    return { h, peer, markId };
  };

  // (a) activateReceived 执行前已完成 replaceState 删除 inputToken（同一 documentId），仍成功激活。
  {
    const { h, peer, markId } = await prepare();
    try {
      h.launch(async ({ token, sender, consume, tab }) => {
        const value = await h.coordinator.received(token, sender, await consume());
        assert(value);
        assert(await h.coordinator.acknowledge(token, sender));
        tab.url = removeToken(tab.url);
        h.listeners.update(tab.id, { url: tab.url }, { ...tab });
        return { ok: true };
      });
      const response = await peer.request("compareOriginal", { markId });
      assert(response.ok, response.code);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(h.activations, [[42, { active: true }]]);
    } finally {
      h.close();
    }
  }

  // (a2) activateReceived 两次校验之间发生 replaceState 删除 inputToken，仍保留激活意图并成功激活。
  {
    const { h, peer, markId } = await prepare();
    try {
      let emitted = false;
      const origWindowsGet = h.coordinator.api.windows.get;
      h.coordinator.api.windows.get = async (id) => {
        const targetTab = h.tabs.get(42);
        if (!emitted && targetTab && h.coordinator.activating.size > 0) {
          emitted = true;
          const clean = removeToken(targetTab.url);
          targetTab.url = clean;
          h.listeners.update(42, { url: clean }, { ...targetTab });
        }
        return await origWindowsGet(id);
      };
      const response = await peer.request("compareOriginal", { markId });
      assert(response.ok, response.code);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(emitted);
      assert.deepEqual(h.activations, [[42, { active: true }]]);
    } finally {
      h.close();
    }
  }

  // (a3) activateReceived 期间 replaceState 触发 { status: "loading", url: cleanUrl }（无 pendingUrl）后再触发 { status: "complete" }，仍成功激活。
  {
    const { h, peer, markId } = await prepare();
    try {
      let emitted = false;
      const origWindowsGet = h.coordinator.api.windows.get;
      h.coordinator.api.windows.get = async (id) => {
        const targetTab = h.tabs.get(42);
        if (!emitted && targetTab && h.coordinator.activating.size > 0) {
          emitted = true;
          const clean = removeToken(targetTab.url);
          targetTab.url = clean;
          targetTab.status = "loading";
          h.listeners.update(42, { status: "loading", url: clean }, { ...targetTab });
          targetTab.status = "complete";
          h.listeners.update(42, { status: "complete" }, { ...targetTab });
        }
        return await origWindowsGet(id);
      };
      const response = await peer.request("compareOriginal", { markId });
      assert(response.ok, response.code);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(emitted);
      assert.deepEqual(h.activations, [[42, { active: true }]]);
    } finally {
      h.close();
    }
  }

  // (b) 工具、路径、查询参数、片段变化，或存在 pendingUrl、documentId 变化时仍拒绝激活。
  const invalidCases = [
    ["不同工具", (url) => removeToken(url).replace("tool=text.diff", "tool=time.convert")],
    ["不同路径", (url) => removeToken(url).replace("pages/tools/index.html", "pages/other.html")],
    ["额外查询参数", (url) => removeToken(url) + "&extra=1"],
    ["修改其他查询参数", (url) => removeToken(url).replace("source=selection", "source=action")],
    ["附加片段", (url) => removeToken(url) + "#other"],
  ];
  for (const [label, mutateUrl] of invalidCases) {
    const { h, peer, markId } = await prepare();
    try {
      h.launch(async ({ token, sender, consume, tab }) => {
        const value = await h.coordinator.received(token, sender, await consume());
        assert(value);
        assert(await h.coordinator.acknowledge(token, sender));
        tab.url = mutateUrl(tab.url);
        return { ok: true };
      });
      assert((await peer.request("compareOriginal", { markId })).ok, label);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(h.activations.length, 0, label);
    } finally {
      h.close();
    }
  }

  for (
    const [label, patch] of [
      ["存在外部 pendingUrl", (tab) => tab.pendingUrl = "https://other.test/"],
      [
        "pendingUrl 指向 cleanUrl",
        (tab) => tab.pendingUrl = removeToken(tab.url),
      ],
      [
        "cleanUrl 状态下 pendingUrl 指向原 token 地址",
        (tab) => {
          const original = tab.url;
          tab.url = removeToken(original);
          tab.pendingUrl = original;
        },
      ],
      [
        "documentId 变化",
        (tab, frames) => {
          tab.url = removeToken(tab.url);
          frames.get(42).documentId = "replaced-doc";
        },
      ],
    ]
  ) {
    const { h, peer, markId } = await prepare();
    try {
      h.launch(async ({ token, sender, consume, tab }) => {
        const value = await h.coordinator.received(token, sender, await consume());
        assert(value);
        assert(await h.coordinator.acknowledge(token, sender));
        patch(tab, h.frames);
        return { ok: true };
      });
      assert((await peer.request("compareOriginal", { markId })).ok, label);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(h.activations.length, 0, label);
    } finally {
      h.close();
    }
  }

  // (b2) 两次校验之间若触发带 pendingUrl 或无关地址的 onUpdated，仍取消激活。
  for (
    const [label, emitUpdate] of [
      [
        "onUpdated 含无关 URL",
        (tab, listeners) => {
          const next = removeToken(tab.url) + "&extra=1";
          listeners.update(42, { url: next }, { ...tab, url: next });
        },
      ],
      [
        "onUpdated 含 pendingUrl=cleanUrl",
        (tab, listeners) => {
          const clean = removeToken(tab.url);
          listeners.update(42, { pendingUrl: clean }, { ...tab, pendingUrl: clean });
        },
      ],
      [
        "onUpdated 单独触发 status=loading（无 cleanUrl）",
        (tab, listeners) => {
          tab.status = "loading";
          listeners.update(42, { status: "loading" }, { ...tab });
        },
      ],
      [
        "onUpdated 含 status=loading、url=cleanUrl 和 pendingUrl=cleanUrl",
        (tab, listeners) => {
          const clean = removeToken(tab.url);
          listeners.update(
            42,
            { status: "loading", url: clean, pendingUrl: clean },
            { ...tab, status: "loading", url: clean, pendingUrl: clean },
          );
        },
      ],
    ]
  ) {
    const { h, peer, markId } = await prepare();
    try {
      let emitted = false;
      const origWindowsGet = h.coordinator.api.windows.get;
      h.coordinator.api.windows.get = async (id) => {
        const targetTab = h.tabs.get(42);
        if (!emitted && targetTab && h.coordinator.activating.size > 0) {
          emitted = true;
          emitUpdate(targetTab, h.listeners);
        }
        return await origWindowsGet(id);
      };
      assert((await peer.request("compareOriginal", { markId })).ok, label);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(emitted, label);
      assert.equal(h.activations.length, 0, label);
    } finally {
      h.close();
    }
  }

  // (b3) activateSearch 不放宽 URL 匹配（即使仅差 inputToken 参数也不激活）。
  {
    const { h, peer, markId } = await prepare();
    try {
      const response = await peer.request("compareOriginal", { markId });
      assert(response.ok);
      await new Promise((resolve) => setTimeout(resolve, 0));
      h.activations.length = 0;
      const searchUrl = "https://search.test/?q=hello&inputToken=tok123";
      h.tabs.set(99, {
        id: 99,
        windowId: 1,
        incognito: false,
        active: false,
        url: removeToken(searchUrl),
      });
      await h.coordinator.activateSearch({
        sender: h.tabs.get(2)
          ? {
            id: "test",
            url: h.tabs.get(2).url,
            tab: { ...h.tabs.get(2) },
            frameId: 0,
            documentId: "doc-2",
          }
          : null,
        identity: { documentId: "doc-2", incognito: false, runtimeEpoch: 1 },
        source: {
          url: h.tabs.get(2).url,
          permissionEpoch: 0,
          windowId: 1,
          incognito: false,
          documentId: "doc-2",
        },
        target: { tabId: 99, windowId: 1, incognito: false, url: searchUrl },
      });
      assert.equal(h.activations.length, 0);
    } finally {
      h.close();
    }
  }
});
