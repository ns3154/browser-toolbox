// SPDX-License-Identifier: GPL-3.0-or-later
// 合成浏览器和私有端口验证划词交接，不连接网页或持久化选区。
import assert from "node:assert/strict";
import { TabFullTextSearchCoordinator } from "../../../background_scripts/browser_toolbox/tabs/tab_full_text_search_coordinator.js";
import "../../../lib/browser_toolbox/tools/smart_selection.js";

function event() {
  const listeners = [];
  return {
    addListener(fn) {
      listeners.push(fn);
    },
    fire(...args) {
      for (const fn of listeners) fn(...args);
    },
  };
}

function port(sender) {
  const onMessage = event(), onDisconnect = event(), messages = [];
  return {
    name: "browser-toolbox.tab-full-text-search.v1",
    sender,
    onMessage,
    onDisconnect,
    messages,
    disconnected: false,
    postMessage(message) {
      messages.push(structuredClone(message));
    },
    disconnect() {
      if (!this.disconnected) {
        this.disconnected = true;
        onDisconnect.fire();
      }
    },
  };
}

async function waitFor(predicate) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("合成交接未到达预期状态");
}

function fixture() {
  const sourceUrl = "https://source.test/page",
    uiUrl = "chrome-extension://test/pages/tab_full_text_search.html";
  const source = {
    id: 1,
    windowId: 1,
    incognito: false,
    active: true,
    status: "complete",
    url: sourceUrl,
    index: 0,
  };
  const target = {
    id: 99,
    windowId: 1,
    incognito: false,
    active: false,
    status: "complete",
    url: uiUrl,
    index: 1,
  };
  const tabs = new Map([[1, source], [99, target]]);
  const frames = new Map([
    [1, { documentId: "source-doc", url: sourceUrl, documentLifecycle: "active" }],
    [99, { documentId: "result-doc", url: uiUrl, documentLifecycle: "active" }],
  ]);
  const events = Object.fromEntries(
    [
      "removed",
      "moved",
      "detached",
      "replaced",
      "activated",
      "updated",
      "focused",
      "committed",
      "revoked",
    ].map((key) => [key, event()]),
  );
  const state = { global: true, smart: true, siteSearch: true, permission: true, focused: true };
  const api = {
    runtime: { id: "test", getURL: (path) => `chrome-extension://test/${path}` },
    permissions: { contains: async () => state.permission, onRemoved: events.revoked },
    windows: {
      get: async (id) => ({ id, focused: state.focused, incognito: false, type: "normal" }),
      onFocusChanged: events.focused,
    },
    tabs: {
      get: async (id) => {
        if (!tabs.has(id)) throw Error("closed");
        return { ...tabs.get(id) };
      },
      query: async ({ active, windowId }) =>
        [...tabs.values()].filter((item) =>
          (!active || item.active) && (windowId == null || item.windowId === windowId)
        ).map((item) => ({ ...item })),
      create: async () => {
        throw Error("unexpected new page");
      },
      update: async (id, changes) => {
        if (changes.active) {
          for (const item of tabs.values()) if (item.windowId === 1) item.active = false;
          tabs.get(id).active = true;
          events.activated.fire({ tabId: id, windowId: 1 });
        }
        return { ...tabs.get(id) };
      },
      onRemoved: events.removed,
      onMoved: events.moved,
      onDetached: events.detached,
      onReplaced: events.replaced,
      onActivated: events.activated,
      onUpdated: events.updated,
    },
    webNavigation: {
      getFrame: async ({ tabId }) => frames.get(tabId) || null,
      onCommitted: events.committed,
    },
  };
  const repository = {
    ensureLoaded: async () => {},
    getEffectiveSettings: (url) => ({
      tools: {
        enabled: state.global,
        smartSelection: { enabled: state.smart },
        tabFullTextSearch: { enabled: state.global },
      },
      effectiveModules: {
        enabled: state.global,
        smartSelection: state.smart,
        tabFullTextSearch: state.global && (!url || state.siteSearch),
      },
    }),
  };
  const coordinator = new TabFullTextSearchCoordinator({
    api,
    repository,
    handoffTimeout: 120,
    idleTimeout: 30000,
  });
  const ui = port({
    id: "test",
    tab: { ...target },
    frameId: 0,
    documentId: "result-doc",
    url: uiUrl,
  });
  const page = {
    alive: true,
    tabId: 99,
    windowId: 1,
    sourceWindowId: 1,
    port: ui,
    documentId: "result-doc",
    generation: 0,
    session: null,
  };
  coordinator.pages.set(99, page);
  const controller = new AbortController(), checks = [];
  const args = {
    tab: { ...source },
    documentId: "source-doc",
    selectionId: "selection-1",
    generation: 1,
    query: "synthetic phrase",
    autoStart: true,
    signal: controller.signal,
    verifySource: async (active) => {
      checks.push(active);
    },
  };
  let requestId = 0;
  const rpc = async (action, fields = {}) => {
    const id = `r${++requestId}`;
    await coordinator.uiMessage(page, { id, action, ...fields });
    return ui.messages.find((item) => item.id === id);
  };
  const hello = async () => assert.equal((await rpc("helloHandoff")).ok, true);
  const offer = async () => {
    const pending = coordinator.openSelection(args);
    await waitFor(() => ui.messages.some((item) => item.type === "handoffOffered"));
    return { pending, message: ui.messages.find((item) => item.type === "handoffOffered") };
  };
  const close = () => {
    controller.abort();
    coordinator.closePage(page, "CANCELLED");
  };
  return {
    coordinator,
    source,
    target,
    tabs,
    frames,
    events,
    state,
    ui,
    page,
    controller,
    checks,
    args,
    rpc,
    hello,
    offer,
    close,
  };
}

Deno.test("来源站点仅禁全文扫描仍允许交接，智能划词、全局开关和权限分别生效", async () => {
  const h = fixture();
  try {
    await h.hello();
    h.state.siteSearch = false;
    assert.equal(await h.coordinator.canReceiveSelection({ tab: h.args.tab }), true);
    await assert.rejects(h.coordinator.snapshot(1), (error) => error.code === "DISABLED");
    const { pending, message } = await h.offer();
    assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).ok, true);
    assert.equal((await h.rpc("ackHandoff", { requestId: message.requestId })).ok, true);
    assert.deepEqual(await pending, { ok: true });
    h.source.active = true;
    h.target.active = false;
    h.state.smart = false;
    assert.equal(await h.coordinator.canReceiveSelection({ tab: h.args.tab }), false);
    h.state.smart = true;
    h.state.global = false;
    assert.equal(await h.coordinator.canReceiveSelection({ tab: h.args.tab }), false);
    h.state.global = true;
    h.state.permission = false;
    assert.equal(await h.coordinator.canReceiveSelection({ tab: h.args.tab }), false);
  } finally {
    h.close();
  }
});

Deno.test("共享分类拒绝敏感与不当自动启动，并允许低歧义错误码", async () => {
  const h = fixture(), controller = new AbortController();
  controller.abort();
  try {
    for (const query of ["[429]", "C++", "HTTP 429"]) {
      assert.equal(
        (await h.coordinator.openSelection({ ...h.args, query, signal: controller.signal })).code,
        "RESULT_UNKNOWN",
        query,
      );
    }
    for (const query of ["https://example.test/path", '{"x":1}', "one\ntwo"]) {
      assert.equal(
        (await h.coordinator.openSelection({ ...h.args, query, signal: controller.signal })).code,
        "INVALID_OPTIONS",
        query,
      );
    }
    assert.equal(
      (await h.coordinator.openSelection({
        ...h.args,
        query: "password=very-secret",
        signal: controller.signal,
      })).code,
      "INVALID_OPTIONS",
    );
  } finally {
    h.close();
  }
});

Deno.test("受控结果页先 hello，再一次领取并确认后结束交接", async () => {
  const h = fixture();
  try {
    await h.hello();
    const { pending, message } = await h.offer();
    assert.deepEqual(Object.keys(message).sort(), ["expiresAt", "requestId", "type"]);
    assert.ok(message.expiresAt > Date.now());
    assert.equal(h.target.active, true);
    assert.ok(h.checks.filter((active) => active).length >= 2);
    assert.ok(h.checks.includes(false));
    const claimed = await h.rpc("claimHandoff", { requestId: message.requestId });
    assert.equal(claimed.ok, true);
    assert.deepEqual(claimed.value, {
      query: h.args.query,
      autoStart: true,
      expiresAt: message.expiresAt,
    });
    assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).code, "NOT_FOUND");
    assert.equal((await h.rpc("ackHandoff", { requestId: message.requestId })).ok, true);
    assert.deepEqual(await pending, { ok: true });
    assert.equal(h.coordinator.selectionHandoffs.size, 0);
    assert.equal((await h.coordinator.openSelection(h.args)).code, "RESULT_UNKNOWN");
  } finally {
    h.close();
  }
});

Deno.test("旧结果页未握手时不激活、不发送正文或重开页面", async () => {
  const h = fixture();
  let updates = 0;
  const update = h.coordinator.api.tabs.update;
  h.coordinator.api.tabs.update = async (...args) => {
    updates++;
    return await update(...args);
  };
  try {
    assert.equal(await h.coordinator.canReceiveSelection({ tab: h.args.tab }), false);
    assert.equal((await h.coordinator.openSelection(h.args)).code, "RESULT_UNKNOWN");
    assert.equal(updates, 0);
    assert.equal(h.ui.messages.some((item) => item.type === "handoffOffered"), false);
  } finally {
    h.close();
  }
});

Deno.test("非目标端口、错误编号和重复领取不能取得原文", async () => {
  const h = fixture();
  try {
    await h.hello();
    const { pending, message } = await h.offer();
    assert.equal((await h.rpc("claimHandoff", { requestId: "not-the-offer" })).code, "NOT_FOUND");
    const forged = { ...h.page, port: port(h.ui.sender) };
    await h.coordinator.uiMessage(forged, {
      id: "r50",
      action: "claimHandoff",
      requestId: message.requestId,
    });
    assert.equal(forged.port.messages[0].code, "NOT_FOUND");
    assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).ok, true);
    assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).code, "NOT_FOUND");
    assert.equal((await h.rpc("rejectHandoff", { requestId: message.requestId })).ok, true);
    assert.equal((await pending).code, "CANCELLED");
    assert.equal((await h.rpc("ackHandoff", { requestId: message.requestId })).code, "CANCELLED");
  } finally {
    h.close();
  }
});

Deno.test("ACK 校验在途时用户拒绝，迟到 ACK 不能成功", async () => {
  const h = fixture();
  let release, blocked = false, hold = false;
  const gate = new Promise((resolve) => release = resolve);
  h.args.verifySource = async (active) => {
    if (!active && hold) {
      blocked = true;
      await gate;
    }
  };
  try {
    await h.hello();
    const { pending, message } = await h.offer();
    assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).ok, true);
    hold = true;
    const ack = h.rpc("ackHandoff", { requestId: message.requestId });
    await waitFor(() => blocked);
    assert.equal((await h.rpc("rejectHandoff", { requestId: message.requestId })).ok, true);
    assert.equal((await pending).code, "CANCELLED");
    release();
    assert.notEqual((await ack).ok, true);
    assert.equal(h.coordinator.selectionHandoffs.size, 0);
  } finally {
    release();
    h.close();
  }
});

Deno.test("领取或 ack 回执发送失败、端口断连和超时都报告未确认，不自动重试", async () => {
  for (const scenario of ["claim-send", "ack-send", "disconnect", "timeout"]) {
    const h = fixture();
    h.coordinator.handoffTimeout = 40;
    try {
      await h.hello();
      const { pending, message } = await h.offer();
      if (scenario === "claim-send") {
        const post = h.ui.postMessage.bind(h.ui);
        h.ui.postMessage = (value) => {
          if (value.id === "r2") throw Error("lost");
          post(value);
        };
        await h.rpc("claimHandoff", { requestId: message.requestId });
      } else if (scenario === "ack-send") {
        assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).ok, true);
        const post = h.ui.postMessage.bind(h.ui);
        h.ui.postMessage = (value) => {
          if (value.id === "r3") throw Error("lost");
          post(value);
        };
        await h.rpc("ackHandoff", { requestId: message.requestId });
      } else if (scenario === "disconnect") {
        h.coordinator.closePage(h.page, "SESSION_ENDED");
      }
      assert.equal((await pending).code, "RESULT_UNKNOWN", scenario);
      assert.equal(h.coordinator.selectionHandoffs.size, 0, scenario);
      assert.equal((await h.coordinator.openSelection(h.args)).code, "RESULT_UNKNOWN", scenario);
    } finally {
      h.close();
    }
  }
});

Deno.test("切走再返回不能恢复在途来源核验或激活旧目标", async () => {
  const h = fixture();
  let release, blocked = false, updates = 0;
  const gate = new Promise((resolve) => release = resolve), update = h.coordinator.api.tabs.update;
  h.coordinator.api.tabs.update = async (...args) => {
    updates++;
    return await update(...args);
  };
  h.args.verifySource = async (active) => {
    if (!active) {
      blocked = true;
      await gate;
    }
  };
  try {
    await h.hello();
    const pending = h.coordinator.openSelection(h.args);
    await waitFor(() => blocked);
    h.events.activated.fire({ tabId: 123, windowId: 1 });
    h.events.activated.fire({ tabId: 1, windowId: 1 });
    release();
    assert.equal((await pending).code, "SOURCE_CHANGED");
    assert.equal(updates, 0);
    assert.equal(h.ui.messages.some((item) => item.type === "handoffOffered"), false);
    assert.equal((await h.coordinator.openSelection(h.args)).code, "RESULT_UNKNOWN");
  } finally {
    release();
    h.close();
  }
});

Deno.test("原生校验迟到超过期限，计时器尚未运行也不能确认或回放", async () => {
  const h = fixture();
  let now = Date.now(), release, blocked = false, hold = false;
  const gate = new Promise((resolve) => release = resolve);
  h.coordinator.now = () => now;
  h.args.verifySource = async (active) => {
    if (!active && hold) {
      blocked = true;
      await gate;
    }
  };
  try {
    await h.hello();
    const { pending, message } = await h.offer();
    assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).ok, true);
    hold = true;
    const ack = h.rpc("ackHandoff", { requestId: message.requestId });
    await waitFor(() => blocked);
    now = message.expiresAt + 1;
    release();
    assert.notEqual((await ack).ok, true);
    assert.equal((await pending).code, "RESULT_UNKNOWN");
    assert.equal(h.coordinator.selectionHandoffs.size, 0);
  } finally {
    release();
    h.close();
  }
});

Deno.test("领取或确认时即使未收到策略事件也逐次复核权限和来源设置", async () => {
  for (const phase of ["claim", "ack"]) {
    for (const field of ["permission", "smart", "global"]) {
      const h = fixture();
      try {
        await h.hello();
        const { pending, message } = await h.offer();
        if (phase === "ack") {
          assert.equal((await h.rpc("claimHandoff", { requestId: message.requestId })).ok, true);
        }
        h.state[field] = false;
        const response = await h.rpc(phase === "claim" ? "claimHandoff" : "ackHandoff", {
          requestId: message.requestId,
        });
        const expected = field === "permission" ? "PERMISSION_DENIED" : "DISABLED";
        assert.equal(response.code, expected, `${phase}/${field}`);
        assert.equal((await pending).code, expected, `${phase}/${field}`);
        assert.equal(h.coordinator.selectionHandoffs.size, 0);
      } finally {
        h.close();
      }
    }
  }
});

Deno.test("来源文档、目标、权限和设置失效均清理交接与待领取原文", async () => {
  for (
    const scenario of ["source-refresh", "target-switch", "permission", "smart-off", "global-off"]
  ) {
    const h = fixture();
    try {
      await h.hello();
      const { pending, message } = await h.offer();
      const pendingState = h.coordinator.selectionHandoffs.get(1);
      if (scenario === "source-refresh") {
        h.events.committed.fire({ tabId: 1, frameId: 0, documentId: "new-doc", url: h.source.url });
      }
      if (scenario === "target-switch") h.events.activated.fire({ tabId: 1, windowId: 1 });
      if (scenario === "permission") h.events.revoked.fire({ origins: ["https://source.test/*"] });
      if (scenario === "smart-off") {
        h.state.smart = false;
        h.coordinator.policyChanged();
      }
      if (scenario === "global-off") {
        h.state.global = false;
        h.coordinator.policyChanged();
      }
      assert.equal((await pending).ok, false, scenario);
      assert.equal(pendingState.query, "", scenario);
      assert.equal(h.coordinator.selectionHandoffs.size, 0, scenario);
      assert.ok(
        h.ui.messages.some((item) =>
          item.type === "handoffFailed" && item.requestId === message.requestId
        ),
        scenario,
      );
      assert.notEqual(
        (await h.rpc("claimHandoff", { requestId: message.requestId }))?.ok,
        true,
        scenario,
      );
    } finally {
      h.close();
    }
  }
});

Deno.test("目标刷新、关闭或移动均按接收未确认处理，不向新文档重发", async () => {
  for (const scenario of ["refresh", "remove", "move"]) {
    const h = fixture();
    try {
      await h.hello();
      const { pending, message } = await h.offer();
      if (scenario === "refresh") {
        h.events.committed.fire({
          tabId: 99,
          frameId: 0,
          documentId: "new-result",
          url: h.target.url,
        });
      }
      if (scenario === "remove") h.events.removed.fire(99);
      if (scenario === "move") h.events.moved.fire(99);
      assert.equal((await pending).code, "RESULT_UNKNOWN", scenario);
      assert.equal(h.coordinator.selectionHandoffs.size, 0, scenario);
      assert.notEqual(
        (await h.rpc("claimHandoff", { requestId: message.requestId }))?.ok,
        true,
        scenario,
      );
    } finally {
      h.close();
    }
  }
});

Deno.test("无痕、同址新文档及来源撤销不得激活目标或转交正文", async () => {
  for (const scenario of ["incognito", "same-url-refresh", "abort"]) {
    const h = fixture();
    let updates = 0;
    const original = h.coordinator.api.tabs.update;
    h.coordinator.api.tabs.update = async (...args) => {
      updates++;
      return await original(...args);
    };
    try {
      await h.hello();
      if (scenario === "incognito") h.source.incognito = true;
      if (scenario === "same-url-refresh") h.frames.get(1).documentId = "another-document";
      if (scenario === "abort") h.controller.abort();
      assert.equal((await h.coordinator.openSelection(h.args)).ok, false, scenario);
      assert.equal(updates, 0, scenario);
      assert.equal(h.ui.messages.some((item) => item.type === "handoffOffered"), false, scenario);
    } finally {
      h.close();
    }
  }
});

async function newPageFixture() {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { tabs: {} };
  await import("../../../background_scripts/browser_toolbox/tools/tool_launcher.js");
  const h = fixture(), updates = [];
  h.coordinator.pages.delete(99);
  h.tabs.delete(99);
  h.frames.delete(99);
  h.coordinator.openingTimeout = 1000;
  h.coordinator.handoffTimeout = 500;
  h.coordinator.api.tabs.create = async ({ windowId }) => {
    const tab = {
      id: 200,
      windowId,
      index: 2,
      incognito: false,
      active: false,
      status: "complete",
      url: "about:blank",
    };
    h.tabs.set(tab.id, tab);
    return { ...tab };
  };
  h.coordinator.api.tabs.update = async (id, changes) => {
    updates.push({ ...changes });
    const tab = h.tabs.get(id);
    if (changes.url) Object.assign(tab, changes, { status: "loading" });
    if (changes.active) {
      for (const item of h.tabs.values()) if (item.windowId === tab.windowId) item.active = false;
      tab.active = true;
      h.events.activated.fire({ tabId: id, windowId: tab.windowId });
    }
    return { ...tab };
  };
  h.coordinator.api.tabs.remove = async (id) => {
    h.tabs.delete(id);
  };
  const close = () => {
    h.controller.abort();
    const page = h.coordinator.pages.get(200);
    if (page) h.coordinator.closePage(page, "CANCELLED");
    h.close();
    globalThis.chrome = previousChrome;
  };
  return { ...h, close, updates };
}

Deno.test("新建页必须完成原生文档绑定、激活、init 和 hello 后才能领取", async () => {
  for (const portFirst of [false, true]) {
    const h = await newPageFixture();
    try {
      const pending = h.coordinator.openSelection(h.args);
      await waitFor(() => h.updates.length === 1);
      const tab = h.tabs.get(200), url = tab.url;
      const ui = port({ id: "test", tab: { ...tab }, frameId: 0, documentId: "new-result", url });
      h.frames.set(200, { documentId: "new-result", url, documentLifecycle: "active" });
      if (portFirst) {
        h.coordinator.connect(ui);
        ui.onMessage.fire({ id: "r1", action: "init" });
      }
      h.events.committed.fire({ tabId: 200, frameId: 0, documentId: "new-result", url });
      if (!portFirst) {
        h.coordinator.connect(ui);
        ui.onMessage.fire({ id: "r1", action: "init" });
      }
      assert.equal(ui.messages.length, 0, "后台加载时不回复或泄露选词");
      tab.status = "complete";
      h.events.updated.fire(200, { status: "complete" }, { ...tab });
      await waitFor(() => ui.messages.some((item) => item.id === "r1" && item.ok));
      assert.equal(tab.active, true);
      assert.equal(ui.messages.some((item) => item.type === "handoffOffered"), false);
      ui.onMessage.fire({ id: "r2", action: "helloHandoff" });
      await waitFor(() => ui.messages.some((item) => item.type === "handoffOffered"));
      const offer = ui.messages.find((item) => item.type === "handoffOffered");
      assert.deepEqual(Object.keys(offer).sort(), ["expiresAt", "requestId", "type"]);
      ui.onMessage.fire({ id: "r3", action: "claimHandoff", requestId: offer.requestId });
      await waitFor(() => ui.messages.some((item) => item.id === "r3"));
      assert.equal(ui.messages.find((item) => item.id === "r3").value.query, h.args.query);
      ui.onMessage.fire({ id: "r4", action: "ackHandoff", requestId: offer.requestId });
      assert.deepEqual(await pending, { ok: true });
      assert.equal(h.updates.length, 2);
    } finally {
      h.close();
    }
  }
});

Deno.test("新建页未 hello 超时后，迟到握手不可恢复旧交接", async () => {
  const h = await newPageFixture();
  h.coordinator.handoffTimeout = 80;
  try {
    const pending = h.coordinator.openSelection(h.args);
    await waitFor(() => h.updates.length === 1);
    const tab = h.tabs.get(200), url = tab.url;
    const ui = port({ id: "test", tab: { ...tab }, frameId: 0, documentId: "new-result", url });
    h.frames.set(200, { documentId: "new-result", url, documentLifecycle: "active" });
    h.events.committed.fire({ tabId: 200, frameId: 0, documentId: "new-result", url });
    h.coordinator.connect(ui);
    ui.onMessage.fire({ id: "r1", action: "init" });
    tab.status = "complete";
    h.events.updated.fire(200, { status: "complete" }, { ...tab });
    await waitFor(() => ui.messages.some((item) => item.id === "r1" && item.ok));
    assert.equal((await pending).code, "RESULT_UNKNOWN");
    ui.onMessage.fire({ id: "r2", action: "helloHandoff" });
    await waitFor(() => ui.messages.some((item) => item.id === "r2"));
    assert.equal(ui.messages.some((item) => item.type === "handoffOffered"), false);
    assert.equal(h.updates.length, 2);
    assert.equal((await h.coordinator.openSelection(h.args)).code, "RESULT_UNKNOWN");
  } finally {
    h.close();
  }
});
