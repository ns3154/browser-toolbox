// SPDX-License-Identifier: GPL-3.0-or-later
// 使用合成浏览器身份测试一次性手工稿，禁止读取真实页面或剪贴板。
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/selection_quote.js";
import { SelectionClips } from "../../../background_scripts/browser_toolbox/smart_selection/selection_clips.js";
import { TabFullTextDraft } from "../../../background_scripts/browser_toolbox/tabs/tab_full_text_draft.js";
import { TabFullTextSearchCoordinator } from "../../../background_scripts/browser_toolbox/tabs/tab_full_text_search_coordinator.js";
import { connectTabFullTextDraft } from "../../../pages/tools/markdown/tab_full_text_draft_client.js";

function event() {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    emit: (...args) => listeners.forEach((fn) => fn(...args)),
  };
}

function harness({ pendingBlank = false } = {}) {
  const root = "chrome-extension://test/";
  const sourceUrl = `${root}pages/tab_full_text_search.html`;
  const onCommitted = event(), onRemoved = event();
  const tabs = new Map([[1, {
    id: 1,
    windowId: 7,
    incognito: false,
    active: true,
    url: sourceUrl,
  }]]);
  const frames = new Map([[1, {
    documentId: "source-doc",
    url: sourceUrl,
    documentLifecycle: "active",
  }]]);
  let nextId = 20, current = true, clock = 1000, targetRead = null;
  const updates = [];
  const api = {
    runtime: {
      id: "test",
      getURL: (name) => `${root}${name}`,
      getContexts: async ({ documentIds }) =>
        documentIds.map((documentId) => ({
          documentId,
          tabId: 20,
          frameId: 0,
          incognito: false,
          documentUrl: tabs.get(20)?.url,
        })),
    },
    tabs: {
      onRemoved,
      onDetached: event(),
      onAttached: event(),
      onReplaced: event(),
      onMoved: event(),
      onUpdated: event(),
      onActivated: event(),
      async get(id) {
        if (id !== 1 && targetRead) targetRead(tabs.get(id));
        return tabs.get(id) ? { ...tabs.get(id) } : null;
      },
      async create(options) {
        const tab = {
          id: nextId++,
          windowId: options.windowId,
          incognito: false,
          index: 1,
          active: options.active,
          pinned: false,
          discarded: false,
          ...(pendingBlank
            ? { url: "", pendingUrl: "about:blank", status: "loading" }
            : { url: "about:blank", status: "complete" }),
        };
        tabs.set(tab.id, tab);
        api.tabs.onActivated.emit({ tabId: tab.id, windowId: tab.windowId });
        api.webNavigation.onBeforeNavigate.emit({
          tabId: tab.id,
          frameId: 0,
          url: "about:blank",
        });
        if (!pendingBlank) {
          frames.set(tab.id, {
            documentId: "blank-doc",
            url: "about:blank",
            documentLifecycle: "active",
          });
        }
        return { ...tab };
      },
      async update(id, options) {
        updates.push({ id, ...options });
        const tab = tabs.get(id);
        api.webNavigation.onBeforeNavigate.emit({ tabId: id, frameId: 0, url: options.url });
        api.tabs.onUpdated.emit(id, { status: "loading" }, { ...tab, pendingUrl: options.url });
        tab.url = options.url;
        frames.set(id, {
          documentId: `target-${id}`,
          url: options.url,
          documentLifecycle: "active",
        });
        onCommitted.emit({ tabId: id, frameId: 0, documentId: `target-${id}`, url: options.url });
        api.tabs.onUpdated.emit(id, { status: "complete", url: options.url }, { ...tab });
        return { ...tab };
      },
    },
    webNavigation: {
      onCommitted,
      onBeforeNavigate: event(),
      getFrame: async ({ tabId }) => frames.get(tabId) || null,
    },
  };
  const service = new TabFullTextDraft({ api, now: () => clock, isCurrent: async () => current });
  const source = {
    id: "test",
    frameId: 0,
    documentId: "source-doc",
    url: sourceUrl,
    tab: { ...tabs.get(1) },
  };
  const open = () =>
    service.open({
      sender: source,
      markdown: "> synthetic",
      sessionId: "s",
      generation: 1,
      previewId: "p",
    });
  function port(entry, changes = {}) {
    const onMessage = event(), onDisconnect = event(), sent = [];
    return {
      name: "BrowserToolbox.tabFullTextDraft.v1",
      sender: {
        id: "test",
        frameId: 0,
        documentId: entry.documentId,
        url: service.workspaceUrl(),
        tab: { ...tabs.get(entry.tabId) },
        ...changes,
      },
      onMessage,
      onDisconnect,
      sent,
      postMessage: (message) => sent.push(message),
      disconnect() {
        this.disconnected = true;
        onDisconnect.emit();
      },
    };
  }
  return {
    api,
    tabs,
    frames,
    service,
    source,
    open,
    port,
    onCommitted,
    updates,
    commitBlank(id = 20, documentId = "blank-doc") {
      const tab = tabs.get(id);
      Object.assign(tab, { url: "about:blank", status: "complete" });
      delete tab.pendingUrl;
      frames.set(id, { documentId, url: tab.url, documentLifecycle: "active" });
      onCommitted.emit({ tabId: id, frameId: 0, documentId, url: tab.url });
      api.tabs.onUpdated.emit(id, { url: tab.url, status: tab.status }, { ...tab });
    },
    setCurrent: (value) => current = value,
    setClock: (value) => clock = value,
    onTargetRead: (fn) => targetRead = fn,
  };
}

async function waitFor(test) {
  for (let i = 0; i < 100; i++) {
    const value = test();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("测试状态未到达");
}

Deno.test("摘录请求首次核验期间已切走，不得按旧端口的前台快照新建手工稿", async () => {
  const h = harness();
  const search = new TabFullTextSearchCoordinator({
    api: h.api,
    repository: {
      ensureLoaded: () => Promise.resolve(),
      getEffectiveSettings: () => ({
        tools: { enabled: true, tabFullTextSearch: { enabled: true } },
        effectiveModules: { enabled: true, tabFullTextSearch: true },
      }),
    },
  });
  search.draft = h.service;
  h.service.isCurrent = (request) => search.draftCurrent(request);
  const clips = new SelectionClips();
  clips.add([SelectionClips.piece("合成摘录", {
    id: 3,
    url: "https://example.test/page",
    incognito: false,
  })]);
  const preview = clips.prepare({ version: clips.version, notes: [""] });
  let switched = false, creates = 0, reply;
  const page = {
    sender: h.source,
    tabId: 1,
    windowId: 7,
    documentId: h.source.documentId,
    alive: true,
    clips,
    port: { postMessage: (message) => reply = message },
  };
  search.pages.set(1, page);
  const getFrame = h.api.webNavigation.getFrame;
  h.api.webNavigation.getFrame = (request) => {
    if (!switched && request.tabId === 1) {
      // uiMessage 的首轮文档核验早于手工稿服务登记，激活事件不会命中在途交接。
      assert.equal(h.service.pending.size, 0);
      h.tabs.get(1).active = false;
      h.api.tabs.onActivated.emit({ tabId: 4, windowId: 7 });
      switched = true;
    }
    return getFrame(request);
  };
  h.api.tabs.create = () => {
    creates++;
    throw new Error("不应创建标签");
  };
  try {
    await search.uiMessage(page, {
      id: "r1",
      action: "openClipsDraft",
      version: clips.version,
      previewId: preview.previewId,
    });
    assert(switched && h.source.tab.active);
    assert.equal(creates, 0, "切走后仍尝试顶替当前标签");
    assert.equal(h.updates.length, 0);
    assert.equal(reply.code, "SOURCE_CHANGED");
    assert.equal(h.service.pending.size, 0);
    assert.equal(h.service.targets.size, 0);
  } finally {
    clearTimeout(page.timer);
    h.service.cancelSource(1);
  }
});

Deno.test("手工稿等待前台标签首次空白提交，复核后只导航和交付一次", async () => {
  const h = harness({ pendingBlank: true });
  let reads = 0, checks = 0;
  h.onTargetRead(() => reads++);
  h.service.isCurrent = () => ++checks > 0;
  const result = h.open();
  const entry = [...h.service.pending][0];
  await waitFor(() => reads);
  assert.equal(h.tabs.get(20).active, true);
  assert.equal(h.updates.length, 0);
  assert.equal(entry.finished, false, "首次空白页仍在加载时，交接已被撤销");
  const before = checks;
  h.commitBlank();
  await waitFor(() => entry.documentId);
  assert(checks > before, "首次提交后未复核来源和预览");
  assert.deepEqual(h.updates, [{ id: 20, url: h.service.workspaceUrl() }]);
  assert.equal(h.tabs.size, 2);
  const receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  receiver.onMessage.emit({ type: "ACK" });
  assert.deepEqual(await result, { ok: true, code: "OK" });
  assert.deepEqual(receiver.sent, [{ type: "DRAFT", markdown: "> synthetic" }]);
  assert.equal(h.service.pending.size, 0);
  assert.equal(h.service.targets.size, 0);
});

Deno.test("后台尚未请求导航时先行提交的同址工作台不得领取正文", async () => {
  const h = harness();
  const result = h.open();
  const entry = [...h.service.pending][0];
  const url = h.service.workspaceUrl();
  h.onTargetRead((tab) => {
    h.onTargetRead(null);
    h.onCommitted.emit({ tabId: tab.id, frameId: 0, documentId: "early", url });
    // 模拟读回旧的空白快照，而先行提交的工作台已占用同一个标签。
    h.frames.set(tab.id, { documentId: "early", url, documentLifecycle: "active" });
  });
  h.api.tabs.update = (id, options) => {
    h.updates.push({ id, ...options });
    h.tabs.get(id).url = url;
    return Promise.resolve({ ...h.tabs.get(id) });
  };
  await waitFor(() => entry.finished || h.updates.length);
  const receiver = h.port(entry, { documentId: "early" });
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => entry.finished || receiver.sent.length);
  if (receiver.sent.length) receiver.onMessage.emit({ type: "ACK" });
  const outcome = await result;
  assert.equal(receiver.sent.length, 0, "先行提交的工作台收到了手工稿");
  assert.equal(h.updates.length, 0);
  assert.equal(outcome.ok, false);
  assert.equal(entry.markdown, null);
  assert.equal(receiver.disconnected, true);
});

function assertReleased(h, entry, label) {
  assert.equal(entry.finished, true, label);
  assert.equal(entry.timer, null, label);
  assert.equal(entry.creating, null, label);
  assert.equal(entry.wake, null, label);
  assert.equal(entry.port, null, label);
  assert.equal(entry.markdown, null, label);
  assert.equal(h.service.pending.size, 0, label);
  assert.equal(h.service.targets.size, 0, label);
}

Deno.test("首次提交发生在读快照期间不漏事件，子框架和其他标签不能唤醒交接", async () => {
  const h = harness({ pendingBlank: true });
  const get = h.api.tabs.get;
  let reads = 0;
  h.api.tabs.get = async (id) => {
    const tab = await get(id);
    if (id === 20 && ++reads === 1) {
      h.onCommitted.emit({ tabId: id, frameId: 1, url: h.service.workspaceUrl() });
      h.api.tabs.onActivated.emit({ tabId: 60, windowId: 8 });
      h.api.tabs.onMoved.emit(60);
      h.commitBlank();
    }
    return tab;
  };
  const result = h.open();
  const entry = [...h.service.pending][0];
  await waitFor(() => entry.documentId);
  assert.equal(reads, 2);
  assert.equal(h.updates.length, 1);
  h.service.cancelSource(1);
  assert.equal((await result).code, "SOURCE_CHANGED");
  assertReleased(h, entry);
});

Deno.test("只有原窗口原位置的前台新标签能等待首次空白加载", async () => {
  for (
    const change of [
      { id: 21 },
      { windowId: 8 },
      { index: 2 },
      { active: false },
      { incognito: true },
      { pinned: true },
      { discarded: true },
      { frozen: true },
      { pendingUrl: undefined },
      { pendingUrl: "https://other.invalid/" },
      { status: "complete" },
      { url: "about:blank" },
      { url: "https://other.invalid/" },
    ]
  ) {
    const h = harness({ pendingBlank: true });
    h.onTargetRead((tab) => Object.assign(tab, change));
    const result = h.open();
    const entry = [...h.service.pending][0];
    await waitFor(() => entry.finished || h.updates.length);
    assert.equal(h.updates.length, 0);
    assert.equal((await result).ok, false);
    assertReleased(h, entry);
  }
});

Deno.test("创建回执或空白页快照先报告目标失焦时，停止导航且不误报摘录来源失效", async () => {
  for (const pendingBlank of [false, true]) {
    for (const beforeCreateReply of [false, true]) {
      const h = harness({ pendingBlank });
      const label = (pendingBlank ? "待提交" : "已提交") +
        (beforeCreateReply ? "创建回执" : "读取快照");
      let observed = 0;
      const loseFocus = (tab) => {
        observed++;
        tab.active = false;
        h.tabs.get(tab.id).active = false;
      };
      if (beforeCreateReply) {
        const create = h.api.tabs.create;
        h.api.tabs.create = async (options) => {
          const tab = await create(options);
          loseFocus(tab);
          return tab;
        };
      } else {
        h.onTargetRead(loseFocus);
      }
      const result = h.open();
      const entry = [...h.service.pending][0];
      await waitFor(() => entry.finished || h.updates.length);
      assert.equal(observed, 1, label);
      assert.equal(h.updates.length, 0, label);
      assert.deepEqual(await result, { ok: false, code: "DRAFT_UNAVAILABLE" }, label);
      h.api.tabs.onActivated.emit({ tabId: 1, windowId: 7 });
      h.api.tabs.onActivated.emit({ tabId: 20, windowId: 7 });
      h.commitBlank();
      assert.equal(h.updates.length, 0, label);
      assert.equal(h.tabs.has(20), true, label);
      assertReleased(h, entry, label);
    }
  }
});

Deno.test("空白页加载通知早于创建回执，短暂失焦后切回也无法重新导航", async () => {
  const h = harness({ pendingBlank: true });
  const create = h.api.tabs.create;
  h.api.tabs.create = async (options) => {
    const tab = await create(options);
    h.api.tabs.onUpdated.emit(tab.id, { status: "loading" }, { ...tab, active: false });
    h.api.tabs.onUpdated.emit(tab.id, { audible: false }, tab);
    return tab;
  };
  const result = h.open();
  const entry = [...h.service.pending][0];
  await waitFor(() => entry.finished || entry.wake);
  h.commitBlank();
  await waitFor(() => entry.finished || h.updates.length);
  assert.equal(h.updates.length, 0);
  assert.equal((await result).code, "DRAFT_UNAVAILABLE");
  assertReleased(h, entry);
});

Deno.test("失焦不能掩盖目标身份异常、外部导航或来源撤销", async () => {
  for (
    const change of [
      { windowId: 8 },
      { index: 2 },
      { incognito: true },
      { pendingUrl: "https://other.invalid/" },
      { pinned: true },
      { active: undefined },
      null,
    ]
  ) {
    const h = harness({ pendingBlank: true });
    h.onTargetRead((tab) => {
      tab.active = false;
      if (change) Object.assign(tab, change);
      else h.service.cancelSource(1);
    });
    const result = h.open();
    const entry = [...h.service.pending][0];
    await waitFor(() => entry.finished || h.updates.length);
    assert.equal(h.updates.length, 0);
    assert.deepEqual(await result, { ok: false, code: "SOURCE_CHANGED" });
    assertReleased(h, entry);
  }
});

Deno.test("创建回执前或等待空白页时接管、移回、替换和二次导航均永久撤销", async () => {
  const changes = {
    关页: (h) => h.api.tabs.onRemoved.emit(20),
    移窗: (h) => h.api.tabs.onDetached.emit(20),
    移入: (h) => h.api.tabs.onAttached.emit(20),
    重排: (h) => h.api.tabs.onMoved.emit(20),
    来源重排: (h) => h.api.tabs.onMoved.emit(1),
    换出: (h) => h.api.tabs.onReplaced.emit(30, 20),
    换入: (h) => h.api.tabs.onReplaced.emit(20, 30),
    切回: (h) => {
      h.api.tabs.onActivated.emit({ tabId: 1, windowId: 7 });
      h.api.tabs.onActivated.emit({ tabId: 20, windowId: 7 });
    },
    取消固定: (h) => h.api.tabs.onUpdated.emit(20, { pinned: true }),
    取消外部导航: (h) =>
      h.api.tabs.onUpdated.emit(20, { status: "loading" }, {
        ...h.tabs.get(20),
        pendingUrl: "https://other.invalid/",
      }),
    工作台抢先导航: (h) =>
      h.api.webNavigation.onBeforeNavigate.emit({
        tabId: 20,
        frameId: 0,
        url: h.service.workspaceUrl(),
      }),
    工作台抢先提交: (h) =>
      h.onCommitted.emit({
        tabId: 20,
        frameId: 0,
        url: h.service.workspaceUrl(),
        documentId: "early",
      }),
    重复空白导航: (h) =>
      h.api.webNavigation.onBeforeNavigate.emit({ tabId: 20, frameId: 0, url: "about:blank" }),
    重复空白提交: (h) => h.commitBlank(20, "first-blank"),
  };
  for (const early of [true, false]) {
    for (const [name, change] of Object.entries(changes)) {
      const label = (early ? "创建中" : "等待中") + name;
      const h = harness({ pendingBlank: true });
      const takeOver = () => {
        change(h);
        h.commitBlank(20, "later-blank");
      };
      const create = h.api.tabs.create;
      h.api.tabs.create = async (options) => {
        const tab = await create(options);
        if (early) takeOver();
        return tab;
      };
      const result = h.open();
      const entry = [...h.service.pending][0];
      if (!early) {
        await waitFor(() => entry.wake);
        takeOver();
      }
      await waitFor(() => entry.finished || h.updates.length);
      assert.equal(h.updates.length, 0, label);
      assert.equal((await result).ok, false, label);
      assert.equal(h.tabs.has(20), true, label);
      assertReleased(h, entry, label);
    }
  }
});

Deno.test("首次提交后来源变化、会话停用或截止均不导航，迟到事件不恢复", async () => {
  for (const mode of ["来源", "预览", "停用", "截止", "移位", "再导航"]) {
    const h = harness({ pendingBlank: true });
    const result = h.open();
    const entry = [...h.service.pending][0];
    await waitFor(() => entry.wake);
    assert.equal(entry.deadline, 31000);
    if (mode === "来源") h.frames.get(1).documentId = "other-source";
    if (mode === "预览") h.setCurrent(false);
    if (mode === "停用") h.service.cancelSource(1);
    if (mode === "截止") h.setClock(entry.deadline);
    if (mode === "移位") h.tabs.get(20).index++;
    h.commitBlank();
    if (mode === "再导航") h.tabs.get(20).pendingUrl = "about:blank";
    await waitFor(() => entry.finished || h.updates.length);
    assert.equal(h.updates.length, 0, mode);
    const outcome = await result;
    assert.equal(outcome.ok, false, mode);
    if (mode === "截止") assert.equal(outcome.code, "DRAFT_EXPIRED");
    assertReleased(h, entry, mode);
  }
});

Deno.test("创建、读取或首次提交挂起均由原会话计时器结束，迟到回执无法继续", async () => {
  for (const mode of ["创建", "读取", "等待"]) {
    const h = harness({ pendingBlank: true });
    const gate = Promise.withResolvers();
    const create = h.api.tabs.create, get = h.api.tabs.get;
    let blocked = false;
    h.api.tabs.create = async (options) => {
      const tab = await create(options);
      if (mode === "创建") {
        blocked = true;
        await gate.promise;
      }
      return tab;
    };
    h.api.tabs.get = async (id) => {
      const snapshot = await get(id);
      if (id === 20) {
        blocked = true;
        if (mode === "读取") await gate.promise;
      }
      return snapshot;
    };
    const set = globalThis.setTimeout;
    let expire, result;
    try {
      // 只捕获本次 open 同步建立的真实计时器，主动触发同一个回调。
      globalThis.setTimeout = (fn, ms) => {
        assert.equal(ms, 30000);
        expire = fn;
        return set(fn, ms);
      };
      result = h.open();
    } finally {
      globalThis.setTimeout = set;
    }
    const entry = [...h.service.pending][0], timer = entry.timer;
    try {
      await waitFor(() => blocked);
      assert.equal(entry.timer, timer);
      h.setClock(entry.deadline);
      expire();
      assert.equal((await result).code, "DRAFT_EXPIRED", mode);
      assertReleased(h, entry, mode);
    } finally {
      gate.resolve();
    }
    h.commitBlank();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.updates.length, 0, mode);
    assertReleased(h, entry, mode);
  }
});

Deno.test("尚未导航时出现同标签工作台端口，拒绝接管且不接受后续提交", async () => {
  const h = harness({ pendingBlank: true });
  const result = h.open();
  const entry = [...h.service.pending][0];
  await waitFor(() => entry.wake);
  const early = h.port(entry, { documentId: "early" });
  h.service.connect(early);
  early.onMessage.emit({ type: "HELLO", version: 1 });
  h.commitBlank();
  assert.equal((await result).code, "DRAFT_UNAVAILABLE");
  assert.equal(early.disconnected, true);
  assert.equal(early.sent.length, 0);
  assert.equal(h.updates.length, 0);
  assertReleased(h, entry);
});

Deno.test("工作台和端口早于导航回执时，回执失败、二次导航或移位均不得发送", async () => {
  for (const mode of ["成功", "失败", "再导航", "重排", "切换"]) {
    const h = harness({ pendingBlank: true });
    const update = h.api.tabs.update, gate = Promise.withResolvers();
    h.api.tabs.update = async (id, options) => {
      const tab = await update(id, options);
      await gate.promise;
      if (mode === "失败") throw new Error("导航失败");
      return tab;
    };
    const result = h.open();
    const entry = [...h.service.pending][0];
    await waitFor(() => entry.wake);
    h.commitBlank();
    await waitFor(() => entry.documentId);
    const receiver = h.port(entry);
    h.service.connect(receiver);
    receiver.onMessage.emit({ type: "HELLO", version: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(receiver.sent.length, 0, mode);
    if (mode === "再导航") {
      h.api.webNavigation.onBeforeNavigate.emit({
        tabId: entry.tabId,
        frameId: 0,
        url: h.service.workspaceUrl(),
      });
    }
    if (mode === "重排") h.tabs.get(entry.tabId).index++;
    if (mode === "切换") h.tabs.get(entry.tabId).active = false;
    gate.resolve();
    await waitFor(() => entry.finished || receiver.sent.length);
    assert.equal(h.updates.length, 1, mode);
    assert.equal(receiver.sent.length, mode === "成功" ? 1 : 0, mode);
    if (mode === "成功") receiver.onMessage.emit({ type: "ACK" });
    assert.equal((await result).ok, mode === "成功", mode);
    assert.equal(receiver.disconnected, true, mode);
    assertReleased(h, entry, mode);
  }
});

Deno.test("手工稿只发给新工作台首个顶层文档一次，确认后清除", async () => {
  const h = harness();
  const result = h.open();
  const entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  const bad = h.port(entry, { frameId: 1 });
  assert.equal(h.service.connect(bad), true);
  assert.equal(bad.disconnected, true);
  assert.equal(entry.markdown, "> synthetic");
  const good = h.port(entry);
  h.service.connect(good);
  good.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => good.sent.length);
  assert.deepEqual(good.sent, [{ type: "DRAFT", markdown: "> synthetic" }]);
  assert.equal(entry.markdown, null);
  good.onMessage.emit({ type: "ACK" });
  assert.deepEqual(await result, { ok: true, code: "OK" });
  assert.equal(h.service.pending.size, 0);
  assert.equal(h.service.targets.size, 0);
});

Deno.test("手工稿已核对工作台后移窗或换标签，发送前仍须撤销并清理两端", async () => {
  for (const change of ["目标移窗", "移窗事件延迟", "来源移回", "目标替换"]) {
    const h = harness();
    const result = h.open();
    const entry = await waitFor(() =>
      [...h.service.pending][0]?.documentId && [...h.service.pending][0]
    );
    const receiver = h.port(entry);
    let read = false, changed = false;
    h.onTargetRead(() => read = true);
    h.service.isCurrent = () => {
      if (read && !changed) {
        changed = true;
        if (change === "来源移回") h.api.tabs.onDetached.emit(1, { oldWindowId: 7 });
        else if (change === "目标替换") h.api.tabs.onReplaced.emit(30, entry.tabId);
        else {
          h.tabs.get(entry.tabId).windowId = 8;
          if (change === "目标移窗") h.api.tabs.onDetached.emit(entry.tabId, { oldWindowId: 7 });
        }
      }
      return true;
    };
    h.service.connect(receiver);
    receiver.onMessage.emit({ type: "HELLO", version: 1 });
    const code = (await result).code;
    assert(changed);
    assert.equal(code, change === "来源移回" ? "SOURCE_CHANGED" : "DRAFT_UNAVAILABLE");
    assert.equal(receiver.sent.length, 0);
    assert.equal(receiver.disconnected, true);
    assert.equal(entry.markdown, null);
    assert.equal(h.service.pending.size, 0);
    assert.equal(h.service.targets.size, 0);
  }
});

Deno.test("正文已发送后移窗仅能报告结果未知，迟到确认无效", async () => {
  const h = harness();
  const result = h.open();
  const entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  const receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  h.api.tabs.onDetached.emit(entry.tabId, { oldWindowId: 7 });
  receiver.onMessage.emit({ type: "ACK" });
  assert.equal((await result).code, "RESULT_UNKNOWN");
  assert.equal(receiver.sent.length, 1);
  assert.equal(h.service.pending.size, 0);
  assert.equal(h.service.targets.size, 0);
});

Deno.test("发送前切回只取消工作台交接，不误报来源失效或向迟到的工作台重发", async () => {
  for (const phase of ["waiting", "claiming"]) {
    const h = harness();
    const result = h.open();
    const entry = await waitFor(() =>
      [...h.service.pending][0]?.phase === "waiting" && [...h.service.pending][0]
    );
    const receiver = h.port(entry);
    h.service.connect(receiver);
    let release;
    if (phase === "claiming") {
      h.service.isCurrent = () => new Promise((resolve) => release = resolve);
      receiver.onMessage.emit({ type: "HELLO", version: 1 });
      await waitFor(() => release);
    }
    assert.equal(entry.phase, phase);
    h.tabs.get(entry.tabId).active = false;
    h.api.tabs.onActivated.emit({ tabId: h.source.tab.id, windowId: h.source.tab.windowId });
    release?.(true);
    receiver.onMessage.emit({ type: "HELLO", version: 1 });
    const outcome = await result;
    assert.deepEqual(outcome, { ok: false, code: "DRAFT_UNAVAILABLE" });
    assert.equal(receiver.sent.length, 0);
    assert.equal(receiver.disconnected, true);
    assertReleased(h, entry, phase);
  }
});

Deno.test("正文已送达后切回结果页，原工作台的有效确认仍能完成且不重放", async () => {
  const h = harness();
  const result = h.open();
  const entry = [...h.service.pending][0];
  await waitFor(() => entry.documentId);
  const receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  const tab = h.tabs.get(entry.tabId);
  tab.active = false;
  h.api.tabs.onActivated.emit({ tabId: 1, windowId: 7 });
  h.api.tabs.onUpdated.emit(tab.id, { audible: false }, { ...tab });
  receiver.onMessage.emit({ type: "ACK" });
  assert.equal((await result).code, "OK");
  assert.equal(receiver.sent.length, 1);
  assertReleased(h, entry);
});

Deno.test("用户接管空白标签时不导航、不关闭，刷新目标不能领取", async () => {
  const h = harness();
  h.onTargetRead((tab) => tab.pendingUrl = "https://example.test/user-navigation");
  const rejected = await h.open();
  assert.equal(rejected.code, "SOURCE_CHANGED");
  assert.equal(h.updates.length, 0);
  assert.equal(h.tabs.has(20), true);
  h.onTargetRead(null);
  const pending = h.open();
  const entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  h.onCommitted.emit({
    tabId: entry.tabId,
    frameId: 0,
    documentId: "refreshed",
    url: h.service.workspaceUrl(),
  });
  assert.equal((await pending).code, "DRAFT_UNAVAILABLE");
  const late = h.port(entry);
  h.service.connect(late);
  assert.equal(late.disconnected, true);
});

Deno.test("来源、代次、期限或原生文档失效时不能传递或确认", async () => {
  const h = harness();
  let pending = h.open();
  let entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  h.frames.set(entry.tabId, {
    documentId: "other",
    url: h.service.workspaceUrl(),
    documentLifecycle: "active",
  });
  let receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  assert.equal((await pending).code, "DRAFT_UNAVAILABLE");
  assert.equal(receiver.sent.length, 0);

  pending = h.open();
  entry = await waitFor(() => [...h.service.pending][0]?.documentId && [...h.service.pending][0]);
  h.setClock(32001);
  receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  assert.equal((await pending).ok, false);
  assert.equal(receiver.sent.length, 0);

  h.setClock(1000);
  pending = h.open();
  entry = await waitFor(() => [...h.service.pending][0]?.documentId && [...h.service.pending][0]);
  receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  h.setCurrent(false);
  receiver.onMessage.emit({ type: "ACK" });
  assert.equal((await pending).code, "RESULT_UNKNOWN");
});

Deno.test("工作台编辑冲突只拒绝交接，且不重复应用", () => {
  const onMessage = event(), onDisconnect = event(), sent = [];
  const port = {
    onMessage,
    onDisconnect,
    postMessage: (value) => sent.push(value),
    disconnect() {},
  };
  let existing = "edited", failures = 0;
  connectTabFullTextDraft({
    runtime: { connect: () => port },
    apply: (markdown) => {
      if (existing) return false;
      existing = markdown;
      return true;
    },
    onFailure: () => failures++,
  });
  onMessage.emit({ type: "DRAFT", markdown: "incoming" });
  onMessage.emit({ type: "DRAFT", markdown: "incoming" });
  assert.equal(existing, "edited");
  assert.equal(failures, 1);
  assert.deepEqual(sent, [{ type: "HELLO", version: 1 }, { type: "REJECT" }]);
});

Deno.test("手工稿分别新建目标，明确拒绝与接收不明有不同结果", async () => {
  const h = harness();
  const first = h.open();
  let entry = await waitFor(() =>
    [...h.service.pending][0]?.documentId && [...h.service.pending][0]
  );
  const firstId = entry.tabId;
  let receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  receiver.onMessage.emit({ type: "REJECT" });
  assert.equal((await first).code, "DRAFT_REJECTED");

  const second = h.open();
  entry = await waitFor(() => [...h.service.pending][0]?.documentId && [...h.service.pending][0]);
  assert.notEqual(entry.tabId, firstId);
  receiver = h.port(entry);
  h.service.connect(receiver);
  receiver.onMessage.emit({ type: "HELLO", version: 1 });
  await waitFor(() => receiver.sent.length);
  receiver.onDisconnect.emit();
  assert.equal((await second).code, "RESULT_UNKNOWN");
  assert.equal(h.tabs.has(firstId), true);
});

Deno.test("工作台写入异常时反馈结果不明而不是声称未写入", () => {
  const onMessage = event(), onDisconnect = event(), sent = [];
  const port = {
    onMessage,
    onDisconnect,
    postMessage: (value) => sent.push(value),
    disconnect() {},
  };
  connectTabFullTextDraft({
    runtime: { connect: () => port },
    apply: () => {
      throw new Error("synthetic");
    },
  });
  onMessage.emit({ type: "DRAFT", markdown: "synthetic" });
  assert.deepEqual(sent, [{ type: "HELLO", version: 1 }, { type: "UNKNOWN" }]);
});

Deno.test("手工稿限制以 UTF-8 字节计量，超限前不创建标签", async () => {
  const h = harness();
  const invalid = await h.service.open({
    sender: h.source,
    markdown: "中".repeat(174763),
    sessionId: "s",
    generation: 1,
    previewId: "p",
  });
  assert.equal(invalid.code, "INVALID_OPTIONS");
  assert.equal(h.tabs.size, 1);
  const pending = h.service.open({
    sender: h.source,
    markdown: "x".repeat(512 * 1024),
    sessionId: "s",
    generation: 1,
    previewId: "p",
  });
  await waitFor(() => h.service.pending.size === 1);
  h.service.cancelSource(h.source.tab.id);
  assert.equal((await pending).ok, false);
});
