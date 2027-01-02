// SPDX-License-Identifier: GPL-3.0-or-later
// 只使用内存标签及模拟的扩展端口，所有网址和标题均为合成数据。
import assert from "node:assert/strict";
import { registerTabBatch } from "../../../background_scripts/browser_toolbox/tabs/tab_batch.js";
import {
  batchProtection, batchReasonKey, createTabBatchClient, TAB_BATCH_LIMIT,
} from "../../../pages/tab_list/batch_client.js";
import { bulkCloseRows } from "../../../pages/tab_list/organize_model.js";
import { TAB_BATCH_PORT } from "../../../lib/browser_toolbox/tabs/tab_batch.js";
import { snapshot } from "../../../pages/tab_list/model.js";

const clone = (value) => structuredClone(value);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function event() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => { for (const listener of [...listeners]) listener(...args); },
    size: () => listeners.size,
  };
}

function fixture(t, { firefox = false } = {}) {
  const tabs = new Map(), windows = new Map(), calls = [], clients = [], ports = [];
  const getURL = (path) => (firefox ? "moz-extension://" : "chrome-extension://") + "test/" + path;
  function window(id, incognito = false, type = "normal") {
    windows.set(id, { id, incognito, type, focused: id === 1 });
  }
  function add(id, windowId = 1, fields = {}) {
    const tab = {
      id, windowId, incognito: windows.get(windowId).incognito,
      url: `https://example.test/a/${id}`, title: "标题" + id, status: "complete",
      active: false, pinned: false, audible: false, discarded: false, autoDiscardable: true,
      mutedInfo: { muted: false }, groupId: -1, splitViewId: -1,
      index: [...tabs.values()].filter((entry) => entry.windowId === windowId).length,
      ...(firefox ? { hidden: false, cookieStoreId: "firefox-default" } : {}), ...fields,
    };
    tabs.set(id, tab);
    return tab;
  }
  function manager(id, windowId) {
    add(id, windowId, { url: getURL("pages/tab_list.html"), active: true });
  }
  window(1);
  window(2);
  window(3, true);
  window(4);
  window(5, false, "popup");
  manager(90, 1);
  manager(91, 2);
  manager(92, 3);
  for (const id of [1, 2, 3]) add(id);
  add(4, 2);
  add(5, 3);
  add(6, 4, { active: true });
  add(7, 5);
  function sender(id) {
    return { id: "test", frameId: 0, tab: clone(tabs.get(id)), url: getURL("pages/tab_list.html"),
      ...(firefox ? {} : { documentId: "document-" + id, documentLifecycle: "active" }) };
  }
  const runtime = { id: "test", getURL, onConnect: event() };
  function channel(info, name) {
    const closed = event();
    let done = false;
    const server = { name, sender: info, onDisconnect: closed, onMessage: event() };
    const client = { name, onDisconnect: closed, onMessage: event() };
    client.disconnect = server.disconnect = () => {
      if (done) return;
      done = true;
      closed.emit();
    };
    for (const [from, to] of [[server, client], [client, server]]) {
      from.postMessage = (message) => {
        if (done) throw new Error("连接已关闭");
        const data = clone(message);
        queueMicrotask(() => { if (!done) to.onMessage.emit(data); });
      };
    }
    ports.push({ server, client });
    queueMicrotask(() => runtime.onConnect.emit(server));
    return client;
  }
  const get = (id) => tabs.has(id) ? Promise.resolve(clone(tabs.get(id))) :
    Promise.reject(new Error("标签不存在"));
  function update(id, changes) {
    const tab = tabs.get(id);
    Object.assign(tab, changes);
    api.tabs.onUpdated.emit(id, clone(changes), clone(tab));
    return clone(tab);
  }
  function remove(id, closing = false) {
    const tab = tabs.get(id);
    tabs.delete(id);
    api.tabs.onRemoved.emit(id, { windowId: tab.windowId, isWindowClosing: closing });
  }
  function move(id, windowId) {
    const tab = tabs.get(id);
    api.tabs.onDetached.emit(id, { oldWindowId: tab.windowId });
    tab.index = Math.max(-1, ...[...tabs.values()].filter((other) => other.windowId === windowId).map((other) => other.index)) + 1;
    tab.windowId = windowId;
    api.tabs.onAttached.emit(id, { newWindowId: windowId });
    return clone(tab);
  }
  const api = {
    runtime,
    tabs: {
      get,
      query: ({ windowId }) => Promise.resolve(clone([...tabs.values()].filter((tab) =>
        windowId == null || tab.windowId === windowId))),
      update: (id, fields) => {
        calls.push(["update", id, fields]);
        const changes = "muted" in fields ?
          { mutedInfo: { muted: fields.muted, reason: "extension", extensionId: "test" } } : fields;
        return Promise.resolve(update(id, changes));
      },
      remove: (id) => { calls.push(["remove", id]); remove(id); return Promise.resolve(); },
      move: (id, options) => { calls.push(["move", id, options]); return Promise.resolve(move(id, options.windowId)); },
      discard: (id) => { calls.push(["discard", id]); return Promise.resolve(update(id, { discarded: true })); },
      onUpdated: event(), onReplaced: event(), onRemoved: event(), onActivated: event(),
      onAttached: event(), onDetached: event(), onMoved: event(),
    },
    webNavigation: { onBeforeNavigate: event(), onCommitted: event(), onHistoryStateUpdated: event(),
      onReferenceFragmentUpdated: event() },
    windows: {
      getAll: () => Promise.resolve(clone([...windows.values()])),
      get: (id) => Promise.resolve(clone(windows.get(id))),
      create: (options) => {
        calls.push(["create", options.tabId, options]);
        window(10, options.incognito);
        move(options.tabId, 10);
        return Promise.resolve(clone(windows.get(10)));
      },
      onRemoved: event(), onFocusChanged: event(),
    },
  };
  const install = () => registerTabBatch(api, { timeout: { close: 12, write: 100, read: 200 } });
  install();
  function client(owner = 90, settings = {}) {
    const page = { runtime: { connect: ({ name }) => channel(sender(owner), name) } };
    const session = createTabBatchClient(page, { generation: () => 0, ...settings });
    clients.push(session);
    return session;
  }
  const items = (...ids) => ids.map((id) => snapshot(tabs.get(id), 0));
  const run = async (action, ids, options, session = client()) => {
    const plan = await session.preview(action, items(...ids), options);
    assert.equal(plan.ok, true, JSON.stringify(plan));
    return await session.start(plan);
  };
  t.cleanup(() => {
    for (const session of clients) session.disconnect();
    for (const { client } of ports) client.disconnect();
  });
  return { api, tabs, windows, add, window, items, run, client, update, move, remove,
    calls, sender, channel, ports, install };
}

batchTest("取消离开后 remove 一直未决，超时暂停、复查不重发，跳过后只处理下一页", async (t) => {
  const f = fixture(t), ordinary = f.client(), other = f.client(91), privatePage = f.client(92);
  const remove = f.api.tabs.remove;
  f.api.tabs.remove = (id) => {
    if (id !== 1) return remove(id);
    f.calls.push(["remove", id]);
    return new Promise(() => {});
  };
  const paused = await f.run("close", [1, 2], {}, ordinary);
  assert.deepEqual([paused.phase, paused.pausedTabId, paused.counts.unconfirmed, paused.counts.ready],
    ["paused", 1, 1, 1]);
  assert.equal(paused.rows[0].reasonKey, "tabBatchReasonPending");
  assert.equal((await ordinary.recheck()).phase, "paused");
  assert.equal((await f.run("pin", [3], {}, other)).code, "busy");
  assert.deepEqual(f.calls, [["remove", 1]]);
  assert.equal((await f.run("pin", [5], {}, privatePage)).counts.success, 1);
  const done = await ordinary.skip();
  assert.equal(done.phase, "done");
  assert.equal(done.counts.success, 1);
  assert.equal(done.counts.unconfirmed, 1);
  assert.equal(f.tabs.has(1), true);
  assert.deepEqual(f.calls.filter(([name]) => name === "remove"), [["remove", 1], ["remove", 2]]);
  assert.equal((await f.run("pin", [3], {}, other)).counts.success, 1);
});

const groupA = 11, groupB = 22;
for (const [scenario, getGroup, queryGroup, status] of [
  ["确认时已从 A 组转入 B 组", groupB, groupB, "protected"],
  ["单页仍在 A 组，清单已在 B 组", groupA, groupB, "invalid"],
  ["单页已在 B 组，清单仍在 A 组", groupB, groupA, "invalid"],
]) {
  batchTest("普通关闭明确纳入 A 组播放页后仍在播放，" + scenario + "，不得关闭", async (t) => {
    const f = fixture(t), page = f.client();
    // 两组各留两名其他成员，避免末页保护掩盖分组授权错误。
    f.update(1, { groupId: groupA, audible: true });
    for (const id of [2, 3]) f.update(id, { groupId: groupA });
    for (const id of [8, 9]) f.add(id, 1, { groupId: groupB });
    const plan = await page.preview("close", f.items(1), { includeIds: [1] });
    assert.deepEqual(plan.rows, [{
      tabId: 1, status: "ready", reason: "playing", reasonKey: "tabBatchReasonPlaying",
      canInclude: true, included: true,
    }]);

    // 模拟变更事件尚未送达，清单读取当前组，单页读取独立快照。
    f.tabs.get(1).groupId = queryGroup;
    const get = f.api.tabs.get;
    f.api.tabs.get = async (id) => {
      const tab = await get(id);
      if (id === 1) tab.groupId = getGroup;
      return tab;
    };
    const result = await page.start(plan);
    assert.deepEqual(f.calls, []);
    assert.equal(f.tabs.has(1), true);
    assert.equal(result.counts.success, 0);
    assert.equal(result.counts[status], 1);
    assert.deepEqual(result.rows.map(({ tabId, status, reason, reasonKey }) =>
      [tabId, status, reason, reasonKey]), [
      status === "invalid" ? [1, "invalid", "changed", "tabBatchReasonChanged"] :
        [1, "protected", "playing", "tabBatchReasonPlaying"],
    ]);
  });
}

batchTest("移除事件、回执、回读缺一不可，迟到的确认只能由用户复查继续", async (t) => {
  const f = fixture(t), page = f.client(), receipt = Promise.withResolvers();
  const remove = f.api.tabs.remove;
  f.api.tabs.remove = (id) => {
    if (id !== 1) return remove(id);
    f.calls.push(["remove", id]);
    return receipt.promise;
  };
  const paused = await f.run("close", [1, 2], {}, page);
  assert.equal(paused.phase, "paused");
  f.remove(1);
  assert.equal((await page.recheck()).phase, "paused");
  receipt.resolve();
  await tick();
  assert.deepEqual(f.calls, [["remove", 1]]);
  const done = await page.recheck();
  assert.equal(done.counts.success, 2);
  assert.deepEqual(f.calls, [["remove", 1], ["remove", 2]]);
});

batchTest("已返回但仍在的标签暂停，之后的外部移除不算本次成功，停止保留未执行数", async (t) => {
  const f = fixture(t), page = f.client();
  f.api.tabs.remove = (id) => { f.calls.push(["remove", id]); return Promise.resolve(); };
  const paused = await f.run("close", [1, 2], {}, page);
  assert.equal(paused.phase, "paused");
  f.remove(1);
  assert.equal((await page.recheck()).phase, "paused");
  const stopped = await page.stop();
  assert.equal(stopped.stopped, true);
  assert.deepEqual(stopped.rows.map((row) => row.status), ["unconfirmed", "unexecuted"]);
  assert.equal((await page.skip()).ok, false);
  assert.deepEqual(f.calls, [["remove", 1]]);
  assert.equal((await f.run("pin", [2])).counts.success, 1);
});

batchTest("停止可打断运行中的关闭队列，当前请求保留，重复确认和重新提交被拦截", async (t) => {
  const f = fixture(t), page = f.client(), sent = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  f.api.tabs.remove = (id) => { f.calls.push(["remove", id]); sent.resolve(); return receipt.promise; };
  const plan = await page.preview("close", f.items(1, 2));
  const request = page.start(plan);
  await sent.promise;
  assert.equal((await page.start(plan)).code, "busy");
  const stopping = page.stop();
  await tick();
  f.remove(1);
  receipt.resolve();
  const result = await stopping;
  assert.deepEqual(result, await request);
  assert.equal(result.stopped, true);
  assert.equal(result.counts.unexecuted, 1);
  assert.deepEqual(f.calls, [["remove", 1]]);
  assert.equal((await page.start(plan)).ok, false);
});

batchTest("断连或管理页关闭不继续派发，旧端口不得在后台重启后自动恢复", async (t) => {
  const f = fixture(t), page = f.client(), sent = Promise.withResolvers(), release = Promise.withResolvers();
  const update = f.api.tabs.update;
  f.api.tabs.update = async (...args) => {
    const result = await update(...args);
    sent.resolve();
    await release.promise;
    return result;
  };
  const plan = await page.preview("mute", f.items(1, 2));
  const running = page.start(plan);
  await sent.promise;
  f.remove(90);
  assert.equal((await running).code, "disconnected");
  release.resolve();
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal((await page.undo()).ok, false);
  assert.equal((await page.start(plan)).ok, false);
  assert.equal(f.ports.length, 1);
  assert.equal((await f.run("pin", [2], {}, f.client(91))).counts.success, 1);
});

function batchTest(name, run) {
  Deno.test(name, async () => {
    const cleanups = [];
    try {
      await run({ cleanup: (callback) => cleanups.push(callback) });
    } finally {
      for (const dispose of cleanups) dispose();
    }
  });
}

for (const resume of ["skip", "recheck"]) {
  batchTest(`离开提示抢走活动页，切回后明确${resume === "skip" ? "跳过" : "复查"}才会处理余项`, async (t) => {
    const f = fixture(t), page = f.client(), receipt = Promise.withResolvers();
    const remove = f.api.tabs.remove;
    function activate(tabId) {
      for (const tab of f.tabs.values()) {
        if (tab.windowId === 1) tab.active = tab.id === tabId;
      }
      f.api.tabs.onActivated.emit({ tabId, windowId: 1 });
    }
    f.api.tabs.remove = (id) => {
      if (id !== 1) return remove(id);
      f.calls.push(["remove", id]);
      activate(id);
      return receipt.promise;
    };
    const paused = await f.run("close", [1, 2, 3], {}, page);
    assert.equal(paused.phase, "paused");
    assert.equal((await page[resume]()).phase, "paused");
    activate(90);
    await tick();
    assert.deepEqual(f.calls, [["remove", 1]]);
    assert.equal((await page.recheck()).phase, "paused");
    assert.equal((await f.run("pin", [3], {}, f.client(91))).code, "busy");
    if (resume === "recheck") {
      f.remove(1);
      receipt.resolve();
      await tick();
    }
    assert.deepEqual(f.calls, [["remove", 1]]);
    const done = await page[resume]();
    assert.equal(done.phase, "done");
    assert.equal(done.stopped, false);
    assert.equal(done.counts.success, resume === "skip" ? 2 : 3);
    assert.equal(done.counts.unconfirmed, resume === "skip" ? 1 : 0);
    assert.deepEqual(f.calls, [["remove", 1], ["remove", 2], ["remove", 3]]);
  });
}

batchTest("跨窗离开提示中即使已收到移除回执也不会自动关闭下一页", async (t) => {
  const f = fixture(t), page = f.client(), remove = f.api.tabs.remove;
  f.api.tabs.remove = (id) => {
    if (id === 4) {
      f.windows.get(1).focused = false;
      f.api.windows.onFocusChanged.emit(2);
    }
    return remove(id);
  };
  const result = await f.run("close", [4, 2], {}, page);
  assert.equal(result.phase, "paused");
  assert.equal((await page.skip()).phase, "paused");
  f.windows.get(1).focused = true;
  f.api.windows.onFocusChanged.emit(1);
  await tick();
  assert.deepEqual(f.calls, [["remove", 4]]);
  assert.equal((await page.recheck()).counts.success, 2);
});

batchTest("同时选择静音、播放和普通页，撤销只还原这次成功且此后没变的页", async (t) => {
  const f = fixture(t), page = f.client();
  f.update(1, { audible: true });
  f.update(2, { mutedInfo: { muted: true } });
  const result = await f.run("mute", [1, 2, 3], {}, page);
  assert.deepEqual(result.rows.map((row) => row.status), ["success", "satisfied", "success"]);
  assert.equal(page.canUndo, true);
  assert.equal((await f.client(91).undo()).code, "undo");
  f.update(3, { mutedInfo: { muted: false, reason: "user" } });
  f.update(3, { mutedInfo: { muted: true, reason: "extension", extensionId: "test" } });
  const undo = await page.undo();
  assert.deepEqual(undo.rows.map((row) => row.status), ["success", "invalid"]);
  assert.equal(page.canUndo, false);
  assert.deepEqual(f.calls, [
    ["update", 1, { muted: true }], ["update", 3, { muted: true }], ["update", 1, { muted: false }],
  ]);
  const unmute = await f.run("unmute", [1, 2, 3], {}, page);
  assert.equal(unmute.counts.success, 2);
  f.api.webNavigation.onCommitted.emit({ tabId: 3, frameId: 0 });
  assert.equal((await page.undo()).counts.success, 1);
  assert.deepEqual(f.calls.at(-1), ["update", 2, { muted: true }]);
});

batchTest("撤销限最近一次，静音回执不可跨管理页或跨连接重放", async (t) => {
  const f = fixture(t), page = f.client();
  await f.run("mute", [1], {}, page);
  await f.run("mute", [2], {}, page);
  assert.equal((await page.undo()).rows[0].tabId, 2);
  assert.equal(f.tabs.get(1).mutedInfo.muted, true);
  await f.run("mute", [3], {}, page);
  f.ports[0].server.disconnect();
  assert.equal(page.canUndo, false);
  assert.equal((await page.undo()).code, "undo");
  assert.equal(f.tabs.get(3).mutedInfo.muted, true);
});

batchTest("固定允许重排，不反转已固定页，组、分屏和不明身份均排除", async (t) => {
  const f = fixture(t), page = f.client();
  f.update(2, { pinned: true });
  f.update(3, { groupId: 100 });
  f.update(4, { splitViewId: 42 });
  f.add(8, 1, { splitViewId: undefined });
  const update = f.api.tabs.update;
  f.api.tabs.update = (id, fields) => {
    f.api.tabs.onMoved.emit(id, { windowId: 1 });
    return update(id, fields);
  };
  const pinned = await f.run("pin", [2, 3, 4, 1, 8], {}, page);
  assert.deepEqual(pinned.rows.map((row) => row.status), ["satisfied", "protected", "protected", "success", "protected"]);
  assert.deepEqual(pinned.rows.map((row) => row.reason), ["", "group", "split", "", "splitUnknown"]);
  assert.equal((await f.run("unpin", [2, 1], {}, page)).counts.success, 2);
  assert.deepEqual(f.calls, [["update", 1, { pinned: true }], ["update", 2, { pinned: false }], ["update", 1, { pinned: false }]]);
});

batchTest("疑似重复批选和后台关闭分别提示分屏、分组未知，逐项授权也不能放行", async (t) => {
  const f = fixture(t), page = f.client();
  const tabs = [f.add(8, 1, { splitViewId: undefined }), f.add(9, 1, { groupId: undefined })];
  const items = f.items(8, 9);
  const local = bulkCloseRows(items, {
    view: "similar", context: { windowId: 1, tabId: 90 }, tabs, tabsById: f.tabs,
    selected: new Map(items.map((item) => [item.tabId, item])), individuallySelected: new Set(),
  }, batchProtection);
  const expected = [
    { tabId: 8, status: "protected", reason: "splitUnknown", canInclude: false },
    { tabId: 9, status: "protected", reason: "groupUnknown", canInclude: false },
  ];
  const keys = ["tabBatchReasonSplitUnknown", "tabBatchReasonGroupUnknown"];
  assert.deepEqual([...local.values()], expected);
  assert.deepEqual([...local.values()].map((row) => batchReasonKey(row.reason)), keys);
  const plan = await page.preview("close", items, { includeIds: [8, 9] });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.rows, expected.map((row, i) => ({ ...row, reasonKey: keys[i], included: false })));
  assert.equal((await page.start(plan)).ok, false);
  assert.deepEqual(f.calls, []);
  for (const tab of tabs) assert.equal(batchProtection(tab, { action: "mute" }), "");
  assert.equal(batchProtection(tabs[0], { action: "discard" }), "splitUnknown");
  assert.equal(batchProtection(tabs[1], { action: "discard" }), "");
});

batchTest("分屏与分组字段独立判定，浏览器名称不能豁免缺失或异常状态", (t) => {
  const missing = Symbol("字段缺失");
  const unknown = [missing, undefined, null, -2, -0.5, 1.5, NaN, Infinity,
    Number.MAX_SAFE_INTEGER + 1, "-1", "0", false, {}, []];
  const splits = [[-1, ""], [0, "split"], [42, "split"],
    ...unknown.map((value) => [value, "splitUnknown"])];
  const groups = [[-1, ""], [0, "group"], [7, "group"],
    ...unknown.map((value) => [value, "groupUnknown"])];
  const keys = {
    "": "", split: "tabBatchReasonSplit", splitUnknown: "tabBatchReasonSplitUnknown",
    group: "tabBatchReasonGroup", groupUnknown: "tabBatchReasonGroupUnknown",
  };
  const base = fixture(t, { firefox: true }).tabs.get(1);
  const describe = (value) => typeof value === "string" ? JSON.stringify(value) : String(value);
  for (const [splitViewId, splitReason] of splits) {
    for (const [groupId, groupReason] of groups) {
      const tab = { ...base, splitViewId, groupId };
      const fields = `分屏 ${describe(splitViewId)}，分组 ${describe(groupId)}`;
      if (splitViewId === missing) delete tab.splitViewId;
      if (groupId === missing) delete tab.groupId;
      // 休眠不依赖分组，静音只检查静音状态。组内另有同伴，避免末页保护干扰。
      const reason = splitReason || groupReason;
      const expected = {
        close: reason, closeDuplicates: reason, move: reason, pin: reason, unpin: reason,
        discard: splitReason, mute: "", unmute: "", undo: "",
      };
      for (const browserKind of ["chromium", "firefox", "edge"]) {
        for (const [action, wanted] of Object.entries(expected)) {
          const actual = batchProtection(tab, { action, browserKind, windowCount: 3, groupCount: 2 });
          const label = `${browserKind} ${action} ${fields}`;
          assert.equal(actual, wanted, label);
          assert.equal(batchReasonKey(actual), keys[wanted], label);
        }
      }
    }
  }
});

for (const action of ["close", "closeDuplicates", "move"]) {
  batchTest(`${action} 执行前单页和窗口清单任一侧出现分屏或分组风险，禁止写入`, async (t) => {
    const f = fixture(t), page = f.client();
    const changes = [
      (tab) => { delete tab.splitViewId; },
      (tab) => { tab.splitViewId = 0; },
      (tab) => { tab.splitViewId = "-1"; },
      (tab) => { delete tab.groupId; },
      (tab) => { tab.groupId = 0; },
      (tab) => { tab.groupId = -2; },
    ];
    // 每种风险各测两个方向，只污染接口返回的副本，不发变更事件。
    const getChanges = new Map(), queryChanges = new Map();
    for (const [index, change] of changes.entries()) {
      getChanges.set(10 + index, change);
      queryChanges.set(10 + changes.length + index, change);
    }
    const ids = [...getChanges.keys(), ...queryChanges.keys()];
    for (const id of ids) f.add(id, 1, { url: f.tabs.get(1).url });
    const plan = await page.preview(action, f.items(...ids), {
      targetWindowId: 2, keep: f.items(1), includeIds: ids,
    });
    assert.equal(plan.counts.ready, ids.length);
    const { get, query } = f.api.tabs;
    f.api.tabs.get = async (id) => {
      const tab = await get(id);
      getChanges.get(id)?.(tab);
      return tab;
    };
    f.api.tabs.query = async (options) => {
      const tabs = await query(options);
      for (const tab of tabs) queryChanges.get(tab.id)?.(tab);
      return tabs;
    };
    const result = await page.start(plan);
    assert.deepEqual(f.calls, []);
    assert.equal(result.counts.invalid, ids.length);
    assert.deepEqual(result.rows.map((row) => row.reasonKey), ids.map(() => "tabBatchReasonChanged"));
  });
}

batchTest("休眠和固定执行前重新读取分屏，固定另查分组，保护项不调用写接口", async (t) => {
  for (const action of ["discard", "pin", "unpin"]) {
    const f = fixture(t), page = f.client();
    const ids = action === "discard" ? [1, 2] : [1, 2, 3];
    if (action === "unpin") {
      for (const id of ids) f.tabs.get(id).pinned = true;
    }
    const plan = await page.preview(action, f.items(...ids));
    assert.equal(plan.counts.ready, ids.length);
    delete f.tabs.get(1).splitViewId;
    f.tabs.get(2).splitViewId = 0;
    f.tabs.get(3).groupId = null;
    const result = await page.start(plan);
    assert.deepEqual(f.calls, []);
    assert.equal(result.counts.protected, ids.length);
    assert.deepEqual(result.rows.map((row) => row.reasonKey),
      ["tabBatchReasonSplitUnknown", "tabBatchReasonSplit", "tabBatchReasonGroupUnknown"].slice(0, ids.length));
  }
});

batchTest("模拟 Firefox 缺少分屏与分组字段时，静音仍须确认静音状态", async (t) => {
  const f = fixture(t, { firefox: true }), page = f.client();
  const tab = f.tabs.get(1);
  delete tab.splitViewId;
  delete tab.groupId;
  const close = await page.preview("close", f.items(1), { includeIds: [1] });
  assert.equal(close.rows[0].reasonKey, "tabBatchReasonSplitUnknown");
  assert.equal((await page.start(close)).ok, false);
  const mute = await page.preview("mute", f.items(1));
  assert.equal(mute.counts.ready, 1);
  delete tab.mutedInfo;
  const result = await page.start(mute);
  assert.equal(result.rows[0].status, "protected");
  assert.equal(result.rows[0].reasonKey, "tabBatchReasonUnknown");
  assert.deepEqual(f.calls, []);
  tab.mutedInfo = { muted: false };
  assert.equal((await f.run("mute", [1], {}, page)).counts.success, 1);
  assert.deepEqual(f.calls, [["update", 1, { muted: true }]]);
});

batchTest("已有窗口只按勾选顺序追加合格页，目标内标签、整窗最后一页和分屏同伴不移动", async (t) => {
  const f = fixture(t);
  f.update(3, { active: true, audible: true });
  f.add(8, 1, { splitViewId: 0 });
  f.add(9, 1, { pinned: true });
  f.add(10, 1, { groupId: 0 });
  f.add(11, 4);
  const result = await f.run("move", [4, 3, 8, 9, 10, 1, 11, 6], { targetWindowId: 2 });
  assert.deepEqual(result.rows.map((row) => row.status),
    ["satisfied", "success", "protected", "protected", "protected", "success", "success", "protected"]);
  assert.equal(result.rows.at(-1).reason, "last");
  assert.deepEqual(f.calls, [3, 1, 11].map((id) => ["move", id, { windowId: 2, index: -1 }]));
});

batchTest("新窗口随首个合格标签创建，目标在执行中关闭时不另建，不回滚", async (t) => {
  const f = fixture(t);
  f.update(3, { pinned: true });
  const progress = [];
  const page = f.client(90, { onProgress(state) {
    progress.push(state);
    if (state.counts.success === 2) {
      f.windows.delete(10);
      f.api.windows.onRemoved.emit(10);
    }
  } });
  const result = await f.run("move", [3, 2, 1, 4], { targetWindowId: "new" }, page);
  assert.equal(result.targetWindowId, 10);
  assert.equal(result.stopped, true);
  assert.equal(result.rows.at(-1).reason, "target");
  assert.equal(result.counts.unexecuted, 1);
  assert.ok(progress.length >= 2);
  assert.deepEqual(f.calls.map(([type, id]) => [type, id]), [["create", 2], ["move", 1]]);
  assert.equal("url" in f.calls[0][2], false);
});

batchTest("移窗目标要求同环境普通窗口，确认后目标消失立即停止", async (t) => {
  const f = fixture(t), page = f.client();
  for (const targetWindowId of [3, 5, 77, -1]) {
    assert.equal((await page.preview("move", f.items(1), { targetWindowId })).code, "target");
  }
  const plan = await page.preview("move", f.items(1), { targetWindowId: 2 });
  f.windows.delete(2);
  f.api.windows.onRemoved.emit(2);
  assert.equal((await page.start(plan)).counts.unexecuted, 1);
  assert.equal(f.calls.length, 0);
});

batchTest("休眠保护活动、固定、播放、分屏、刚才浏览及禁止自动休眠的页面", async (t) => {
  const f = fixture(t);
  const page = f.client(90, { originId: () => 1 });
  f.update(2, { discarded: true });
  f.update(3, { autoDiscardable: false });
  f.add(8, 1, { audible: true, mutedInfo: { muted: true } });
  f.add(9, 1, { pinned: true });
  f.add(10, 1, { splitViewId: 8 });
  const result = await f.run("discard", [1, 2, 3, 4, 6, 8, 9, 10], {}, page);
  assert.deepEqual(result.rows.map((row) => row.reason),
    ["recent", "", "protected", "", "active", "playing", "pinned", "split"]);
  assert.equal(result.counts.success, 1);
  assert.equal(result.counts.satisfied, 1);
  assert.deepEqual(f.calls, [["discard", 4]]);
});

batchTest("休眠按确定的 ID 回读，替换须有相符事件，空回执只读原页，拒绝单列", async (t) => {
  const f = fixture(t);
  f.add(8);
  f.api.tabs.discard = (id) => {
    f.calls.push(id);
    if (id === 1) {
      f.update(1, { discarded: true });
      return Promise.resolve();
    }
    if (id === 4) return Promise.reject(new Error("模拟拒绝，含不可显示的原始数据"));
    if (id === 8) return Promise.resolve();
    const replacement = { ...f.tabs.get(id), id: id + 100, discarded: true };
    f.tabs.delete(id);
    f.tabs.set(replacement.id, replacement);
    if (id === 2) f.api.tabs.onReplaced.emit(replacement.id, id);
    return Promise.resolve(clone(replacement));
  };
  const result = await f.run("discard", [1, 2, 3, 4, 8]);
  assert.deepEqual(result.rows.map((row) => row.status),
    ["success", "success", "unconfirmed", "failed", "unconfirmed"]);
  assert.deepEqual(f.calls, [1, 2, 3, 4, 8]);
  assert.equal(JSON.stringify(result).includes("原始数据"), false);
});

batchTest("普通关闭只按明确纳入的保护条件执行，窗口与标签组都要留一页", async (t) => {
  const f = fixture(t), page = f.client(90, { originId: () => 1 });
  f.update(2, { audible: true, mutedInfo: { muted: true } });
  f.update(3, { pinned: true });
  f.add(8, 1, { groupId: 0 });
  f.add(9, 1, { groupId: 0 });
  f.add(10, 1, { splitViewId: 2 });
  f.add(11, 4);
  const items = f.items(1, 2, 3, 8, 9, 10, 6, 11);
  const first = await page.preview("close", items);
  assert.deepEqual(first.rows.filter((row) => row.canInclude).map((row) => row.tabId), [1, 2, 8, 9, 6]);
  assert.deepEqual(f.calls, []);
  const plan = await page.preview("close", items, { includeIds: items.map((item) => item.tabId) });
  assert.deepEqual(plan.rows.map((row) => row.status),
    ["ready", "ready", "protected", "ready", "protected", "protected", "ready", "protected"]);
  assert.equal(plan.rows[4].reason, "groupLast");
  f.update(2, { active: true });
  const result = await page.start(plan);
  assert.equal(result.counts.success, 3);
  assert.deepEqual(f.calls, [["remove", 1], ["remove", 8], ["remove", 6]]);
  assert.equal(f.tabs.has(2), true);
});

batchTest("重复清理逐组核对指定保留项，保留项被移走只停止对应组", async (t) => {
  const f = fixture(t), page = f.client();
  const a = "https://example.test/doc?a=1&b=2#part", b = "https://other.test/";
  for (const id of [1, 2, 3]) f.update(id, { url: a });
  f.update(4, { url: b });
  f.add(8, 1, { url: b });
  f.add(9, 1, { url: a });
  const remove = f.api.tabs.remove;
  f.api.tabs.remove = (id) => {
    const result = remove(id);
    if (id === 1) f.move(3, 2);
    return result;
  };
  const result = await f.run("closeDuplicates", [1, 2, 4], { keep: f.items(3, 8) }, page);
  assert.deepEqual(result.rows.map((row) => row.status), ["success", "invalid", "success"]);
  assert.equal(result.rows[1].reason, "keep");
  assert.equal(f.tabs.has(9), true);
  assert.deepEqual(f.calls, [["remove", 1], ["remove", 4]]);
});

batchTest("同址重载、隐藏、替换和关闭任一保留项，不能借其它副本继续关闭", async (t) => {
  for (const reason of ["navigation", "hidden", "replaced", "removed"]) {
    const f = fixture(t), page = f.client();
    for (const id of [2, 3, 4]) f.update(id, { url: f.tabs.get(1).url });
    const plan = await page.preview("closeDuplicates", f.items(1, 2), { keep: f.items(3, 4) });
    assert.equal(plan.counts.ready, 2);
    if (reason === "navigation") f.api.webNavigation.onCommitted.emit({ tabId: 3, frameId: 0 });
    if (reason === "hidden") f.update(3, { hidden: true });
    if (reason === "replaced") f.api.tabs.onReplaced.emit(100, 3);
    if (reason === "removed") f.remove(3);
    const done = await page.start(plan);
    assert.equal(done.counts.invalid, 2);
    assert.ok(done.rows.every((row) => row.reason === "keep"));
    assert.deepEqual(f.calls, []);
  }
});

batchTest("完整地址、容器和分享安全都一致才可清理，不按去跟踪或去锚点后的地址归组", async (t) => {
  const f = fixture(t, { firefox: true }), page = f.client();
  const url = "https://example.test/doc#chapter-1";
  f.update(1, { url });
  f.update(2, { url, cookieStoreId: "firefox-container-1" });
  f.update(3, { url: "https://example.test/doc#chapter-2" });
  f.update(4, { url: "https://example.test/doc?utm_source=test#chapter-1" });
  f.add(8, 1, { url, title: "另一标题" });
  f.add(9, 1, { url, hidden: true });
  f.add(10, 1, { url, cookieStoreId: undefined });
  f.add(11, 1, { url: "https://example.test/login?access_token=demo" });
  f.add(12, 1, { url: "https://example.test/login?access_token=demo" });
  const result = await f.run("closeDuplicates", [1, 2, 3, 4, 9, 10, 11], { keep: f.items(8, 12) }, page);
  assert.deepEqual(result.rows.map((row) => row.status),
    ["success", "invalid", "invalid", "invalid", "invalid", "protected", "protected"]);
  assert.deepEqual(f.calls, [["remove", 1]]);
  assert.equal(JSON.stringify(result).includes("example.test"), false);
  assert.equal(JSON.stringify(result).includes("demo"), false);
  assert.equal(batchProtection(f.tabs.get(10), {
    action: "closeDuplicates", windowCount: 4, browserKind: "firefox",
  }), "duplicate");
});

batchTest("重复清理不可逐项放松，普通关闭的授权不跨动作，保留项与目标不可重叠", async (t) => {
  const f = fixture(t), page = f.client(90, { originId: () => 1 });
  for (const id of [2, 3, 4]) f.update(id, { url: f.tabs.get(1).url });
  f.update(2, { groupId: 8 });
  f.update(3, { active: true });
  assert.equal((await page.preview("closeDuplicates", f.items(1), { keep: f.items(1) })).ok, false);
  assert.equal((await page.preview("closeDuplicates", f.items(1))).ok, false);
  const plan = await page.preview("closeDuplicates", f.items(1, 2, 3), { keep: f.items(4), includeIds: [1, 2, 3] });
  assert.ok(plan.rows.every((row) => row.status === "protected" && !row.canInclude));
  assert.equal((await page.start(plan)).ok, false);
  assert.deepEqual(f.calls, []);
});

batchTest("已撤销的代次、同址刷新、外部关页、同窗内部页和未提交页均不能写入", async (t) => {
  const f = fixture(t), generations = new Map(), page = f.client(90, { generation: (id) => generations.get(id) || 0 });
  const first = await page.preview("mute", f.items(1));
  generations.set(1, 1);
  assert.equal((await page.start(first)).code, "changed");
  f.add(8, 1, { url: "about:blank" });
  f.add(9, 1, { pendingUrl: "https://new.example.test/" });
  f.add(10, 1, { hidden: true });
  f.add(11, 1, { status: "loading" });
  const plan = await page.preview("close", f.items(1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 90));
  assert.equal(plan.counts.ready, 3);
  assert.equal(plan.counts.invalid, 8);
  f.api.webNavigation.onBeforeNavigate.emit({ tabId: 2, frameId: 0 });
  f.remove(3);
  f.api.webNavigation.onCommitted.emit({ tabId: 4, frameId: 1 });
  const result = await page.start(plan);
  assert.equal(result.counts.invalid, 10);
  assert.equal(result.counts.success, 1);
  assert.deepEqual(f.calls, [["remove", 4]]);
});

batchTest("写入限额不截断，预览确认只消费一次，界面篡改结果不能改变原清单", async (t) => {
  const f = fixture(t), page = f.client();
  const many = Array.from({ length: TAB_BATCH_LIMIT + 1 }, (_, index) => snapshot(f.add(100 + index), 0));
  assert.equal((await page.preview("pin", many)).code, "limit");
  assert.equal((await page.preview("pin", f.items(1, 1))).ok, false);
  assert.equal((await page.preview("execute", f.items(1))).ok, false);
  assert.equal(f.ports.length, 0);
  const old = await page.preview("close", f.items(1));
  const latest = await page.preview("mute", f.items(2));
  assert.equal((await page.start(old)).ok, false);
  assert.equal((await page.start(clone(latest))).ok, false);
  latest.rows.push({ tabId: 3, status: "ready" });
  latest.action = "close";
  assert.equal((await page.start(latest)).counts.success, 1);
  assert.equal((await page.start(latest)).ok, false);
  assert.deepEqual(f.calls, [["update", 2, { muted: true }]]);
});

batchTest("守卫限定本扩展的顶层管理页、文档身份、窗口及动态环境", async (t) => {
  const f = fixture(t);
  f.install();
  assert.equal(f.api.runtime.onConnect.size(), 1);
  const sender = f.sender(90);
  const wrong = [
    { id: "other" }, { frameId: 1 }, { url: sender.url + "#test" }, { url: sender.url + "?test" },
    { documentId: "" }, { documentLifecycle: "cached" }, { tab: { ...sender.tab, incognito: null } },
  ];
  for (const fields of wrong) {
    const channel = f.channel({ ...sender, ...fields }, TAB_BATCH_PORT);
    let rejected = false;
    channel.onDisconnect.addListener(() => { rejected = true; });
    await tick();
    assert.equal(rejected, true);
  }
  const page = f.client();
  f.api.runtime.getContexts = () => Promise.resolve([]);
  assert.equal((await page.preview("mute", f.items(1))).ok, false);
  f.api.runtime.getContexts = () => Promise.resolve([{
    contextType: "TAB", tabId: 90, frameId: 0, documentUrl: sender.url, documentId: sender.documentId,
    windowId: 1, incognito: false, documentLifecycle: "active",
  }]);
  const plan = await page.preview("mute", f.items(1));
  assert.equal(plan.ok, true);
  f.windows.get(1).type = "popup";
  assert.equal((await page.start(plan)).counts.unexecuted, 1);
  assert.deepEqual(f.calls, []);
  page.disconnect();
  assert.equal(f.api.tabs.onUpdated.size(), 0);
});

batchTest("没有替换事件的环境可以操作原 ID，不能把休眠回执中的新 ID 当作原页", async (t) => {
  const f = fixture(t, { firefox: true }), page = f.client();
  delete f.api.tabs.onReplaced;
  assert.equal((await f.run("mute", [1], {}, page)).counts.success, 1);
  f.api.tabs.discard = (id) => {
    const next = { ...f.tabs.get(id), id: 18, discarded: true };
    f.tabs.delete(id);
    f.tabs.set(18, next);
    return Promise.resolve(next);
  };
  assert.equal((await f.run("discard", [2], {}, page)).counts.unconfirmed, 1);
});

// 窗口清单已经生成，交还执行器前又到达事件。之后再读一律返回真实的新状态。
async function duringInventory(f, page, preview, change) {
  assert.equal(preview.counts.ready, 1);
  const query = f.api.tabs.query;
  let changed = false;
  f.api.tabs.query = async (options) => {
    const before = await query(options);
    if (!changed) {
      changed = true;
      await tick();
      change();
    }
    return before;
  };
  try {
    const result = await page.start(preview);
    assert.ok(changed && result.ok);
    return result;
  } finally {
    f.api.tabs.query = query;
  }
}

for (const [name, action, change] of [
  ["被关闭", "close", (f) => f.remove(8)],
  ["被移走", "move", (f) => f.move(8, 1)],
  ["被隐藏", "close", (f) => f.update(8, { hidden: true })],
  ["被替换", "move", (f) => {
    f.tabs.delete(8);
    f.add(18, 4, { hidden: true });
    f.api.tabs.onReplaced.emit(18, 8);
  }],
]) {
  batchTest("复核时另一窗口的未选页" + name + "，不能关闭或移走来源窗末页", async (t) => {
    const f = fixture(t), page = f.client();
    f.add(8, 4);
    const options = action === "close" ? { includeIds: [6] } : { targetWindowId: 2 };
    const preview = await page.preview(action, f.items(6), options);
    const result = await duringInventory(f, page, preview, () => change(f));
    assert.equal(result.counts.success, 0);
    assert.deepEqual(f.calls, []);
    assert.equal(f.tabs.get(6).windowId, 4);
  });
}

batchTest("复核时未选页退组，不能按旧数量关闭组内末页", async (t) => {
  const f = fixture(t), page = f.client();
  for (const id of [1, 2]) f.update(id, { groupId: 0 });
  const preview = await page.preview("close", f.items(1), { includeIds: [1] });
  await duringInventory(f, page, preview, () => f.update(2, { groupId: -1 }));
  assert.deepEqual(f.calls, []);
  assert.equal(f.tabs.get(1).groupId, 0);
});

batchTest("来源窗和目标窗的清单都含同一移走的标签，不得按旧清单搬空来源窗", async (t) => {
  const f = fixture(t), page = f.client();
  f.add(8, 4);
  const preview = await page.preview("move", f.items(6), { targetWindowId: 2 });
  assert.equal(preview.counts.ready, 1);
  const query = f.api.tabs.query;
  let moved = false;
  f.api.tabs.query = (options) => {
    const snapshot = query(options);
    if (options.windowId === 4 && !moved) {
      moved = true;
      f.move(8, 2);
    }
    return snapshot;
  };
  const result = await page.start(preview);
  assert.ok(moved);
  assert.deepEqual(f.calls, [], JSON.stringify(result.rows));
  assert.equal(f.tabs.get(6).windowId, 4);
});

batchTest("复核时其它窗口及无痕环境发生变化，不影响当前窗口的关闭", async (t) => {
  const f = fixture(t), page = f.client();
  const preview = await page.preview("close", f.items(1));
  const done = await duringInventory(f, page, preview, () => {
    f.remove(4);
    f.update(5, { hidden: true });
  });
  assert.equal(done.counts.success, 1);
  assert.deepEqual(f.calls, [["remove", 1]]);
});

batchTest("跨窗关闭确认时管理页失焦，旧预览不能启动", async (t) => {
  const f = fixture(t), page = f.client();
  const preview = await page.preview("close", f.items(4));
  assert.equal(preview.counts.ready, 1);
  f.windows.get(1).focused = false;
  f.windows.get(2).focused = true;
  f.api.windows.onFocusChanged.emit(2);
  assert.equal((await page.start(preview)).ok, false);
  assert.deepEqual(f.calls, []);
});

for (const sharingState of [{ screen: "Screen" }, { camera: true }, { microphone: true }]) {
  batchTest("复核时目标开始共享 " + Object.keys(sharingState)[0] + "，不派发关闭", async (t) => {
    const f = fixture(t), page = f.client();
    const preview = await page.preview("close", f.items(1));
    const done = await duringInventory(f, page, preview, () => f.update(1, { sharingState }));
    assert.equal(done.counts.success, 0);
    assert.deepEqual(f.calls, []);
  });
}

batchTest("单页回读与窗口清单的共享状态冲突，不能等到事件到达才保护", async (t) => {
  const f = fixture(t), page = f.client();
  const preview = await page.preview("close", f.items(1));
  assert.equal(preview.counts.ready, 1);
  const query = f.api.tabs.query;
  f.api.tabs.query = (options) => {
    // 单页快照已取，窗口清单先于变更事件反映共享状态。
    if (f.tabs.has(1)) f.tabs.get(1).sharingState = { screen: "Screen" };
    return query(options);
  };
  const result = await page.start(preview);
  assert.deepEqual(f.calls, [], JSON.stringify(result.rows));
  assert.equal(result.counts.invalid, 1);
});

for (const [name, change] of [
  ["隐藏", (f) => f.update(2, { hidden: true })],
  ["同址导航", (f) => f.api.webNavigation.onBeforeNavigate.emit({ tabId: 2, frameId: 0 })],
  ["换窗", (f) => f.move(2, 2)],
]) {
  batchTest("复核时指定保留页" + name + "，不能关掉副本", async (t) => {
    const f = fixture(t), page = f.client();
    f.update(2, { url: f.tabs.get(1).url });
    const preview = await page.preview("closeDuplicates", f.items(1), { keep: f.items(2) });
    await duringInventory(f, page, preview, () => change(f));
    assert.deepEqual(f.calls, []);
  });
}

async function delayFirstClose(f, page, ids, options = {}) {
  const original = f.api.tabs.remove, receipt = Promise.withResolvers();
  f.api.tabs.remove = (id) => {
    if (id !== ids[0]) return original(id);
    f.calls.push(["remove", id]);
    return receipt.promise;
  };
  const paused = await f.run("close", ids, options, page);
  assert.equal(paused.phase, "paused");
  assert.equal(paused.counts.unconfirmed, 1);
  assert.deepEqual(f.calls, [["remove", ids[0]]]);
  return receipt;
}

batchTest("停止后未决标签不能充当保留页，也不能再次发出关闭", async (t) => {
  const f = fixture(t), page = f.client();
  f.update(2, { url: f.tabs.get(1).url });
  const receipt = await delayFirstClose(f, page, [1]);
  assert.equal((await page.stop()).counts.unconfirmed, 1);
  const next = await page.preview("closeDuplicates", f.items(2), { keep: f.items(1) });
  assert.equal(next.counts.ready, 0);
  assert.equal(next.rows[0].reasonKey, "tabBatchReasonInFlight");
  assert.equal((await page.start(next)).ok, false);
  const retry = await page.preview("close", f.items(1), { includeIds: [1] });
  assert.equal(retry.counts.protected, 1);
  assert.equal((await page.start(retry)).ok, false);
  f.remove(1);
  receipt.resolve();
  await tick();
  assert.ok(f.tabs.has(2));
  assert.deepEqual(f.calls, [["remove", 1]]);
});

batchTest("换管理页后未决标签不能当作窗口保底页，旧请求生效也不会关空窗口", async (t) => {
  const f = fixture(t), page = f.client();
  f.add(8, 4);
  const receipt = await delayFirstClose(f, page, [8]);
  await page.stop();
  f.windows.get(1).focused = false;
  f.windows.get(2).focused = true;
  f.api.windows.onFocusChanged.emit(2);
  const other = f.client(91);
  const next = await other.preview("close", f.items(6), { includeIds: [6] });
  assert.equal(next.rows[0].reason, "last");
  assert.equal((await other.start(next)).ok, false);
  const move = await other.preview("move", f.items(6), { targetWindowId: "new" });
  assert.equal(move.rows[0].reason, "last");
  assert.equal((await other.start(move)).ok, false);
  f.remove(8);
  receipt.resolve();
  await tick();
  assert.equal(f.tabs.get(6).windowId, 4);
  assert.deepEqual(f.calls, [["remove", 8]]);
});

batchTest("跳过后跨连接仍保护组内末页，明确拒绝后可重新预览", async (t) => {
  const f = fixture(t), page = f.client(), other = f.client();
  for (const id of [1, 2]) f.update(id, { groupId: 3 });
  const options = { includeIds: [2] };
  const earlier = await other.preview("close", f.items(2), options);
  assert.equal(earlier.counts.ready, 1);
  const receipt = await delayFirstClose(f, page, [1], { includeIds: [1] });
  assert.equal((await page.skip()).counts.unconfirmed, 1);
  page.disconnect();
  const blocked = await other.start(earlier);
  assert.equal(blocked.rows[0].reason, "groupLast");
  assert.equal((await other.preview("close", f.items(2), options)).counts.ready, 0);
  receipt.reject(new Error("浏览器拒绝"));
  await tick();
  assert.deepEqual(f.calls, [["remove", 1]]);
  assert.equal((await f.run("close", [2], options, other)).counts.success, 1);
  assert.deepEqual(f.calls, [["remove", 1], ["remove", 2]]);
  assert.ok(f.tabs.has(1));
});

batchTest("旧预览在别的管理页断连后重新核对未决保留项，明确拒绝才恢复", async (t) => {
  const f = fixture(t), page = f.client(), other = f.client();
  f.update(2, { url: f.tabs.get(1).url });
  const options = { keep: f.items(1) };
  const earlier = await other.preview("closeDuplicates", f.items(2), options);
  assert.equal(earlier.counts.ready, 1);
  const receipt = await delayFirstClose(f, page, [1]);
  page.disconnect();
  const blocked = await other.start(earlier);
  assert.equal(blocked.counts.invalid, 1);
  assert.equal(blocked.rows[0].reason, "inFlight");
  assert.deepEqual(f.calls, [["remove", 1]]);
  receipt.reject(new Error("浏览器拒绝"));
  await tick();
  assert.equal((await other.preview("closeDuplicates", f.items(2), options)).counts.ready, 1);
  assert.deepEqual(f.calls, [["remove", 1]]);
  other.disconnect();
  assert.equal(f.api.tabs.onRemoved.size(), 0);
  assert.equal(f.api.tabs.onReplaced.size(), 0);
});

batchTest("所有端口断开后未决项仍受保护，原页移除即清理，不影响无痕任务", async (t) => {
  const f = fixture(t), page = f.client();
  const receipt = await delayFirstClose(f, page, [1]);
  page.disconnect();
  receipt.resolve();
  await tick();
  const next = f.client(), privatePage = f.client(92);
  assert.equal((await next.preview("close", f.items(1))).counts.ready, 0);
  assert.equal((await f.run("pin", [5], {}, privatePage)).counts.success, 1);
  next.disconnect();
  privatePage.disconnect();
  assert.equal(f.api.tabs.onUpdated.size(), 0);
  f.remove(1);
  assert.equal(f.api.tabs.onRemoved.size(), 0);
  assert.equal(f.api.tabs.onReplaced.size(), 0);
  assert.deepEqual(f.calls, [["remove", 1], ["update", 5, { pinned: true }]]);
});

batchTest("迟到的明确拒绝可由复查确认，只在用户重新预览并确认后重发", async (t) => {
  const f = fixture(t), page = f.client(), remove = f.api.tabs.remove;
  const receipt = await delayFirstClose(f, page, [1, 2]);
  receipt.reject(new Error("浏览器拒绝"));
  await tick();
  const checked = await page.recheck();
  assert.equal(checked.phase, "paused");
  assert.equal(checked.counts.failed, 1);
  assert.equal(checked.counts.unconfirmed, 0);
  assert.equal((await page.stop()).counts.unexecuted, 1);
  f.api.tabs.remove = remove;
  const next = await page.preview("close", f.items(1));
  assert.equal(next.counts.ready, 1);
  assert.deepEqual(f.calls, [["remove", 1]]);
  assert.equal((await page.start(next)).counts.success, 1);
  assert.deepEqual(f.calls, [["remove", 1], ["remove", 1]]);
  assert.ok(f.tabs.has(2));
});

for (const observed of ["标题更新", "激活事件", "另一管理页预览"]) {
  batchTest("迟到回执之后的" + observed + "证明原页仍在，外部关页不记功也不继续", async (t) => {
    const f = fixture(t), page = f.client();
    const receipt = await delayFirstClose(f, page, [1, 2]);
    receipt.resolve();
    await tick();
    assert.equal((await f.api.tabs.get(1)).id, 1);
    if (observed === "标题更新") f.update(1, { title: "外部关页前仍在" });
    if (observed === "激活事件") f.api.tabs.onActivated.emit({ tabId: 1, windowId: 1 });
    if (observed === "另一管理页预览") {
      assert.equal((await f.client(91).preview("pin", f.items(3))).counts.ready, 1);
    }
    await tick();
    f.remove(1);
    const result = await page.recheck();
    assert.equal(result.phase, "paused");
    assert.equal(result.counts.success, 0);
    assert.equal(result.counts.unconfirmed, 1);
    assert.equal((await page.stop()).counts.unexecuted, 1);
    assert.deepEqual(f.calls, [["remove", 1]]);
  });
}

batchTest("暂停复查时未切回原窗口不继续，停止后不重发", async (t) => {
  const f = fixture(t), page = f.client();
  const receipt = await delayFirstClose(f, page, [1, 2]);
  f.windows.get(1).focused = false;
  f.api.windows.onFocusChanged.emit(2);
  f.remove(1);
  receipt.resolve();
  await tick();
  assert.equal((await page.recheck()).phase, "paused");
  assert.equal((await page.skip()).phase, "paused");
  assert.equal((await page.stop()).counts.unexecuted, 1);
  assert.deepEqual(f.calls, [["remove", 1]]);
});

batchTest("移窗请求超时后，迟到的实际移动不能让下一批把来源窗关空", async (t) => {
  const f = fixture(t), page = f.client(), receipt = Promise.withResolvers();
  f.add(8, 4);
  f.api.tabs.move = (id, options) => {
    f.calls.push(["move", id, options]);
    return receipt.promise;
  };
  const moved = await f.run("move", [8], { targetWindowId: 2 }, page);
  assert.equal(moved.counts.unconfirmed, 1);
  const preview = await page.preview("close", f.items(6), { includeIds: [6] });
  assert.equal(preview.rows[0].reason, "last");
  assert.equal((await page.start(preview)).ok, false);
  receipt.resolve(f.move(8, 2));
  await tick();
  assert.equal(f.tabs.get(6).windowId, 4);
  assert.deepEqual(f.calls, [["move", 8, { windowId: 2, index: -1 }]]);
  assert.equal((await page.preview("pin", f.items(8))).counts.ready, 1);
});

for (const ids of [[2], [2, 3], [3, 2]]) {
  batchTest("第二批静音中用户改动过的页不能撤销，也不能退回上一批 " + ids.join("、"), async (t) => {
    const f = fixture(t), page = f.client();
    await f.run("mute", [1], {}, page);
    assert.ok(page.canUndo);
    const update = f.api.tabs.update;
    f.api.tabs.update = async (id, change) => {
      const value = await update(id, change);
      if (id === 2) {
        for (const muted of [false, true]) f.update(2, { mutedInfo: { muted, reason: "user" } });
      }
      return value;
    };
    const second = await f.run("mute", ids, {}, page);
    assert.equal(second.counts.unconfirmed, 1);
    assert.equal(second.counts.success, ids.length - 1);
    assert.equal(page.canUndo, ids.includes(3));
    const undo = await page.undo();
    if (ids.includes(3)) {
      assert.deepEqual(undo.rows.map((row) => row.tabId), [3]);
      assert.equal(undo.counts.success, 1);
      assert.equal(f.tabs.get(3).mutedInfo.muted, false);
    } else assert.equal(undo.code, "undo");
    assert.equal(f.tabs.get(1).mutedInfo.muted, true);
    assert.equal(f.tabs.get(2).mutedInfo.reason, "user");
    assert.deepEqual(f.calls.filter(([, , change]) => !change.muted).map(([, id]) => id),
      ids.includes(3) ? [3] : []);
  });
}

for (const checked of [false, true]) {
  batchTest("停止时用户已改动" + (checked ? "先前复核" : "尚未复核") + "的页，不能计入已满足", async (t) => {
    const f = fixture(t), page = f.client();
    f.update(2, { mutedInfo: { muted: true } });
    const sent = Promise.withResolvers(), release = Promise.withResolvers(), update = f.api.tabs.update;
    f.api.tabs.update = async (...args) => {
      const value = await update(...args);
      sent.resolve();
      await release.promise;
      return value;
    };
    const preview = await page.preview("mute", checked ? f.items(2, 1) : f.items(1, 2));
    assert.equal(preview.counts.satisfied, 1);
    const pending = page.start(preview);
    await sent.promise;
    f.update(2, { mutedInfo: { muted: false, reason: "user" } });
    const stopping = page.stop();
    await tick();
    release.resolve();
    const result = await stopping;
    assert.deepEqual(result, await pending);
    assert.equal(result.stopped, true);
    assert.equal(result.counts.satisfied, 0);
    assert.equal(result.counts.success, 1);
    assert.equal(result.counts[checked ? "invalid" : "unexecuted"], 1);
    assert.deepEqual(f.calls, [["update", 1, { muted: true }]]);
  });
}

batchTest("复核已满足项期间状态变化，过期的读取结果不能清掉原选择", async (t) => {
  const f = fixture(t), page = f.client();
  f.update(2, { mutedInfo: { muted: true } });
  const preview = await page.preview("mute", f.items(2, 1));
  assert.equal(preview.counts.satisfied, 1);
  const get = f.api.tabs.get;
  f.api.tabs.get = async (id) => {
    const before = await get(id);
    if (id === 2) f.update(2, { mutedInfo: { muted: false, reason: "user" } });
    return before;
  };
  const done = await page.start(preview);
  assert.deepEqual(done.rows.map((row) => row.status), ["invalid", "success"]);
  assert.deepEqual(f.calls, [["update", 1, { muted: true }]]);
});
