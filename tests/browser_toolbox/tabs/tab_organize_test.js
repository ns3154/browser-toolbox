// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../unit_tests/test_chrome_stubs.js";
import { createPage } from "../../../pages/tab_list/tab_list.js";
import { WORKSPACE_KEY } from "../../../pages/tab_list/workspace_data.js";
import { inspectDisplayLink } from "../../../lib/browser_toolbox/links/smart_links.js";
import { batchProtection } from "../../../pages/tab_list/batch_client.js";
import { duplicateGroups, similarGroups } from "../../../pages/tab_list/model.js";
import {
  chooseDuplicate,
  countRows,
  duplicateRequest,
  duplicateReview,
} from "../../../pages/tab_list/organize_model.js";

const pageHtml = await Deno.readTextFile(new URL("../../../pages/tab_list.html", import.meta.url));
const event = () => {
  const handlers = [];
  return {
    addListener(fn) {
      handlers.push(fn);
    },
    removeListener(fn) {
      const index = handlers.indexOf(fn);
      if (index >= 0) handlers.splice(index, 1);
    },
    emit(...args) {
      for (const handler of handlers) handler(...args);
    },
  };
};
function tab(id, extra = {}) {
  return {
    id,
    index: id - 1,
    windowId: 1,
    incognito: false,
    url: "https://sample.test/" + id,
    title: "标签 " + id,
    active: false,
    pinned: false,
    audible: false,
    groupId: -1,
    splitViewId: -1,
    mutedInfo: { muted: false },
    status: "complete",
    lastAccessed: id,
    ...extra,
  };
}

async function fixture(run, tabs = [tab(1), tab(2), tab(3)], incognito = false, prepare) {
  const dom = new JSDOM(pageHtml, { url: "https://extension.invalid/pages/tab_list.html" });
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    browser: globalThis.browser,
    BrowserToolboxI18n: globalThis.BrowserToolboxI18n,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const labels = {
    tabManagePageCountCompact: "{count} 页",
    tabManageSelectedCountCompact: "已选 {count} 页",
    tabOrganizeSkipped: "跳过 {count} 页",
  };
  globalThis.BrowserToolboxI18n = { message: (key) => labels[key] || key };
  const $ = (selector) => document.querySelector(selector);
  const dialog = $("#organize-dialog");
  document.defaultView.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  document.defaultView.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  const own = tab(99, { active: true, incognito, url: dom.window.location.href });
  const events = {
    onUpdated: event(),
    onRemoved: event(),
    onActivated: event(),
    onDetached: event(),
  };
  const api = {
    tabs: {
      ...events,
      getCurrent: () => own,
      query: () => structuredClone(tabs),
      get: (id) => structuredClone(tabs.find((entry) => entry.id === id)),
    },
    windows: {
      get: (id) => ({ id, type: "normal", incognito, focused: true }),
      getAll: () => [1, 2].map((id) => ({ id, type: "normal", incognito })),
    },
    storage: { local: { get: () => Promise.resolve({}) } },
    runtime: {
      getURL: (path) => new URL("/" + path, dom.window.location.href).href,
      sendMessage: () => Promise.resolve({ ok: false }),
    },
  };
  globalThis.browser = api;
  const calls = [], copies = [];
  let active, progress;
  const response = (phase, statuses, extra = {}) => {
    const rows = active.rows.map((row, i) => ({ ...row, status: statuses[i] }));
    return { ...active, phase, rows, counts: countRows(rows), ...extra };
  };
  const client = {
    preview(action, items, options) {
      calls.push({ action, items, options });
      const rows = items.map(({ tabId }) => ({ tabId, status: "ready" }));
      active = { ok: true, phase: "preview", action, rows, counts: countRows(rows) };
      return active;
    },
    start(plan) {
      assert.equal(plan, active);
      calls.push("start");
      progress(response("running", plan.rows.map(() => "ready")));
      return response("done", plan.rows.map(() => "success"));
    },
    cancel() {},
    disconnect() {},
  };
  const wait = async (phase) => {
    const end = Date.now() + 2000;
    while (dialog.dataset.phase !== phase && Date.now() < end) {
      if (dialog.dataset.phase === "error" && phase !== "error") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(dialog.dataset.phase, phase, $("#organize-warning").textContent);
  };
  const select = (id) => $('#tabs input[data-tab-id="' + id + '"]').click();
  const ids = () =>
    [...document.querySelectorAll("#selected-tabs [data-remove-tab-id]")].map((node) =>
      Number(node.dataset.removeTabId)
    );
  try {
    prepare?.({ api, own, events });
    const page = createPage(api, {
      browserKind: "chromium",
      createLinkCopy: () => ({
        invalidate() {},
        destroy() {},
        async run({ revalidate }) {
          copies.push((await revalidate()).map((item) => item.url));
          return { status: "copied" };
        },
      }),
      createTabBatchClient(_api, options) {
        progress = options.onProgress;
        return client;
      },
    });
    await page.initialize();
    await run({
      api,
      $,
      select,
      ids,
      wait,
      calls,
      copies,
      tabs,
      events,
      client,
      response,
      emitProgress: (value) => progress(value),
    });
  } finally {
    document.defaultView.dispatchEvent(new document.defaultView.Event("pagehide"));
    dom.window.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
}

Deno.test("直接静音移除已达标项，不能把成功清理误报为范围变化或携带旧提示", () =>
  fixture(async ({ $, select, ids, wait, calls }) => {
    select(2);
    select(1);
    $("#tab-list-status").textContent = "commandCenterScopeChanged";
    $("#mute-selected-tabs").click();
    await wait("done");
    assert.deepEqual(calls[0].items.map(({ tabId }) => tabId), [2, 1]);
    assert.deepEqual(ids(), []);
    assert.equal($("#tab-list-status").textContent, "");
    assert.match($("#organize-summary").textContent, /tabOrganizeSuccess 2/);
  }));

for (const [name, status, earlier, duplicates = false] of [
  ["首项成功后失焦", "success", false],
  ["跳过未确认项后下一项成功并失焦", "success", true],
  ["仅首项失败后失焦", "failed", false],
  ["跳过未确认项后下一项被拒绝", "failed", true],
  ["跳过未确认项后下一项仍未确认", "unconfirmed", true],
  ["去重跳过未确认项后下一项被拒绝", "failed", true, true],
  ["首项未确认", "unconfirmed", false],
]) {
  Deno.test((duplicates ? "去重关闭暂停：" : "跨窗关闭暂停：") + name + "，默认停止且只复查一次", () =>
    fixture(async ({ $, select, wait, client, calls, response }) => {
      // 窗口二保留活动页，窗口一的余项尚未执行。由回执模拟后台失焦暂停。
      const selected = earlier ? [1, 2, 3] : [2, 3];
      if (!duplicates) for (const id of selected) select(id);
      const paused = () => {
        const result = response("paused", earlier ? ["unconfirmed", status, "ready"] : [status, "ready"], {
          pausedTabId: 2,
        });
        if (status === "failed") result.rows.find((row) => row.tabId === 2).reason = "refused";
        return result;
      };
      client.start = () => {
        calls.push("start");
        return earlier
          ? response("paused", ["unconfirmed", "ready", "ready"], { pausedTabId: 1 })
          : paused();
      };
      client.skip = () => {
        calls.push("skip");
        return paused();
      };
      client.recheck = () => {
        calls.push("recheck");
        return paused();
      };
      if (duplicates) {
        $("#view-duplicates").click();
        $("#review-duplicates").click();
      } else $("#close-selected-tabs").click();
      await wait("preview");
      assert.equal(calls[0].action, duplicates ? "closeDuplicates" : "close");
      assert.deepEqual(calls[0].items.map(({ tabId }) => tabId), selected);
      const confirm = $("#organize-confirm");
      const skip = $("#organize-skip");
      const stop = $("#organize-cancel");
      const warning = $("#organize-warning");
      function checkPause(current, pending) {
        const success = current === "success";
        const refused = current === "failed";
        assert.equal($("#organize-dialog").open, true);
        assert.equal(warning.hidden, false);
        const note = success ? "tabOrganizeResumeNote" : refused ? "tabOrganizeRefusedNote" : "tabOrganizePausedNote";
        assert.equal(warning.textContent, note + (pending ? " tabOrganizeUnconfirmedNote" : ""));
        if (pending) {
          assert.equal($('[data-batch-id="1"]').dataset.status, "unconfirmed");
        }
        assert.equal(stop.textContent, "tabOrganizeStop");
        assert.equal(stop.hidden || stop.disabled, false);
        assert.equal(document.activeElement, stop);
        assert.equal(confirm.hidden || confirm.disabled, false);
        assert.equal(confirm.textContent, success ? "tabOrganizeResumeClose" :
          refused ? "tabOrganizeRecheckRefused" : "tabOrganizeRecheckContinue");
        assert.equal(skip.hidden, success);
        if (!success) assert.equal(skip.disabled, false);
        assert.equal($('[data-batch-id="3"]').dataset.status, "unexecuted");
      }
      confirm.click();
      await wait("paused");
      if (earlier) {
        checkPause("unconfirmed", false);
        skip.click();
        await wait("paused");
      }
      const expected = earlier ? ["start", "skip"] : ["start"];
      checkPause(status, earlier);
      assert.equal($('[data-batch-id="2"]').dataset.status, status);
      assert.deepEqual(calls.slice(1), expected);
      // 复查仍未取得继续条件，连续点击也只能发出一次复查。
      confirm.click();
      confirm.click();
      await wait("paused");
      checkPause(status, earlier);
      assert.equal($('[data-batch-id="2"]').dataset.status, status);
      assert.deepEqual(calls.slice(1), [...expected, "recheck"]);
    }, duplicates ? [1, 2, 3, 4].map((id) => tab(id, { url: tab(1).url })) : [
      tab(1, { windowId: 2 }),
      tab(2, { windowId: 2 }),
      tab(3),
      tab(4, { windowId: 2, active: true }),
    ]));
}

Deno.test("暂停后复查重新显示进度，既不重发关闭也不继续余项，停止后只清掉成功项", () =>
  fixture(async ({ $, select, ids, wait, client, calls, response, emitProgress }) => {
    select(3);
    select(1);
    select(2);
    const paused = () =>
      response("paused", ["success", "unconfirmed", "ready"], { pausedTabId: 1 });
    client.start = () => {
      calls.push("start");
      emitProgress(response("running", ["success", "ready", "ready"]));
      assert.equal($("#organize-rows progress").value, 1);
      return paused();
    };
    client.recheck = () => {
      calls.push("recheck");
      return paused();
    };
    client.stop = () => {
      calls.push("stop");
      return response("done", ["success", "unconfirmed", "unexecuted"], { stopped: true });
    };
    $("#close-selected-tabs").click();
    await wait("preview");
    assert.equal(document.activeElement, $("#organize-cancel"));
    assert.equal($("#organize-count").textContent, "已选 3 页");
    assert.equal($("#organize-note").textContent, "");
    $("#organize-confirm").click();
    $("#organize-confirm").click();
    await wait("paused");
    assert.match($("#organize-summary").textContent, /tabOrganizeUnconfirmed 1/);
    assert.match($("#organize-summary").textContent, /tabOrganizeUnexecuted 1/);
    assert.equal($('#organize-dialog [data-status="ready"]'), null);
    assert.equal($('[data-batch-id="2"]').dataset.status, "unexecuted");
    $("#organize-confirm").click();
    await wait("paused");
    assert.equal($('[data-batch-id="2"]').dataset.status, "unexecuted");
    $("#organize-cancel").click();
    await wait("done");
    assert.deepEqual(calls.slice(1), ["start", "recheck", "stop"]);
    assert.deepEqual(ids(), [1, 2]);
    assert.notEqual($("#tab-list-status").textContent, "commandCenterScopeChanged");
    assert.equal($("#organize-retry"), null);
  }));

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("模拟管理页未进入预期状态");
}

function workspaceEntry(run, incognito = false) {
  const effects = [];
  let queries = 0;
  return fixture(async (h) => {
    assert.equal(document.defaultView.location.hash, "");
    assert.equal(queries, 1);
    assert.equal(h.$("#tab-workspaces"), null);
    assert.deepEqual(effects, []);
    await run(h, effects, () => queries);
  }, [tab(1, { incognito })], incognito, ({ api, own, events }) => {
    document.defaultView.history.replaceState(null, "", "#workspace");
    events.onAttached = event();
    api.tabs.onAttached = events.onAttached;
    const { query, get } = api.tabs;
    api.tabs.get = (id) => id === own.id ? structuredClone(own) : get(id);
    api.tabs.query = () => {
      const snapshot = [...query(), structuredClone(own)];
      // 在第一次查询已捕获版本、尚未交付快照时发出事件，确定性作废本次刷新。
      if (++queries === 1) events.onActivated.emit({ tabId: own.id, windowId: own.windowId });
      return snapshot;
    };
    // 同步记录调用，仍用 Promise 返回原结果或拒绝异常。
    const record = (effect) => () => new Promise((resolve) => {
      resolve(effects.push(effect));
    });
    api.runtime.sendMessage = record("消息");
    api.tabs.create = record("恢复");
    api.storage.local.get = (keys) => new Promise((resolve) => {
      if (keys.includes(WORKSPACE_KEY)) effects.push("查看");
      resolve({});
    });
    api.storage.local.set = record("写入");
    api.storage.local.remove = record("删除");
  });
}

Deno.test("工作区入口由下一次有效刷新打开一次，关闭后继续刷新也不重放", () =>
  workspaceEntry(async ({ $, tabs, events, ids }, effects, queries) => {
    await until(() => $("#workspace-new"));
    assert.equal(queries(), 2);
    assert.equal($("#workspace-dialog").open, true);
    assert.deepEqual(ids(), []);
    $("#workspace-close").click();
    tabs.push(tab(2));
    events.onActivated.emit({ tabId: 2, windowId: 1 });
    await until(() => $('#tabs input[data-tab-id="2"]'));
    assert.equal(queries(), 3);
    assert.equal($("#tab-workspaces").hasAttribute("aria-busy"), false);
    assert.equal($("#workspace-dialog"), null);
    assert.deepEqual(effects, ["查看"]);
  }));

Deno.test("工作区入口在移窗丢失上下文后不能随新窗口刷新重放", () =>
  workspaceEntry(async ({ $, api, events }, effects) => {
    const own = api.tabs.getCurrent();
    events.onDetached.emit(own.id);
    own.windowId = 2;
    events.onAttached.emit(own.id, { newWindowId: 2 });
    await until(() => $("#tab-workspaces"));
    assert.equal($("#tab-workspaces").disabled, false);
    assert.equal($("#tab-workspaces").hasAttribute("aria-busy"), false);
    assert.equal($("#workspace-dialog"), null);
    assert.deepEqual(effects, []);
  }));

Deno.test("移窗事件迟到时按快照拒绝工作区入口，移回原窗也不重放", () =>
  workspaceEntry(async ({ $, api, events, tabs }, effects) => {
    const own = api.tabs.getCurrent();
    own.windowId = 2;
    await until(() => $("#tab-workspaces"));
    assert.equal($("#tab-workspaces").hasAttribute("aria-busy"), false);
    assert.equal($("#workspace-dialog"), null);
    own.windowId = 1;
    tabs.push(tab(2));
    events.onActivated.emit({ tabId: own.id, windowId: 1 });
    await until(() => $('#tabs input[data-tab-id="2"]'));
    assert.equal($("#tab-workspaces").hasAttribute("aria-busy"), false);
    assert.equal($("#workspace-dialog"), null);
    assert.deepEqual(effects, []);
  }));

Deno.test("有效查询失败即取消工作区入口，恢复后只挂载按钮", () =>
  workspaceEntry(async ({ $, api, events }, effects) => {
    const getAll = api.windows.getAll;
    api.windows.getAll = () => Promise.reject(new Error("模拟窗口读取失败"));
    await until(() => $("#tab-list-status").textContent === "tabManageContextUnavailable");
    api.windows.getAll = getAll;
    events.onActivated.emit({ tabId: 99, windowId: 1 });
    await until(() => $("#tab-workspaces"));
    assert.equal($("#tab-workspaces").hasAttribute("aria-busy"), false);
    assert.equal($("#workspace-dialog"), null);
    assert.deepEqual(effects, []);
  }));

Deno.test("新快照返回前销毁管理页，不挂载或打开工作区", () =>
  workspaceEntry(async ({ $, api }, effects, queries) => {
    const query = api.tabs.query;
    api.tabs.query = () => {
      const snapshot = query();
      document.defaultView.dispatchEvent(new document.defaultView.Event("pagehide"));
      return snapshot;
    };
    await until(() => queries() === 2);
    assert.equal($("#tab-workspaces"), null);
    assert.equal($("#workspace-dialog"), null);
    assert.deepEqual(effects, []);
  }));

Deno.test("无痕页的有效刷新只显示工作区限制，不读取记录", () =>
  workspaceEntry(async ({ $ }, effects) => {
    await until(() => $("#tab-workspaces"));
    assert.equal($("#tab-workspaces").disabled, true);
    assert.equal($("#tab-list-status").textContent, "tabWorkspacePrivate");
    assert.equal($("#workspace-dialog"), null);
    assert.deepEqual(effects, []);
  }, true));

Deno.test("窗口查询失败立即销毁打开的工作区，查询恢复后只挂载一个新入口", () =>
  fixture(async ({ api, $, events, select, ids }) => {
    select(2);
    const original = $("#tab-workspaces"), getAll = api.windows.getAll;
    original.click();
    await until(() => $("#workspace-dialog")?.open);
    const dialog = $("#workspace-dialog");
    api.windows.getAll = () => Promise.reject(new Error("模拟查询失败"));
    events.onActivated.emit({ tabId: 1, windowId: 1 });
    await until(() => !$("#tab-workspaces"));
    assert.equal($("#workspace-dialog"), null);
    assert.equal(dialog.textContent, "");
    assert.deepEqual(ids(), []);
    assert.equal($("#tab-list-status").textContent, "tabManageContextUnavailable");
    api.windows.getAll = getAll;
    events.onActivated.emit({ tabId: 2, windowId: 1 });
    await until(() => $("#tab-workspaces"));
    assert.notEqual($("#tab-workspaces"), original);
    assert.equal(document.querySelectorAll("#tab-workspaces").length, 1);
    assert.equal($("#tab-list-status").textContent, "");
    $("#tab-workspaces").click();
    await until(() => $("#workspace-dialog")?.open);
  }));

Deno.test("工作区按原勾选顺序接收实时复核后的匹配页，单独复查窗口失败也销毁草稿", () =>
  fixture(async ({ $, api, select, ids }) => {
    select(3);
    select(1);
    select(2);
    $("#query").value = "匹配";
    $("#query").dispatchEvent(new document.defaultView.Event("input"));
    $("#tab-workspaces").click();
    await until(() => $("#workspace-new"));
    $("#workspace-new").click();
    await until(() => $("#scope-dialog").open);
    assert.equal($("#scope-dialog [value=matching]").checked, true);
    $("#scope-continue").click();
    await until(() => $("#workspace-name"));
    const items = $("#workspace-items").textContent;
    assert.match(items, /sample\.test\/3.*sample\.test\/1/);
    assert.doesNotMatch(items, /sample\.test\/2/);
    assert.deepEqual(ids(), [3, 1, 2]);
    $("#workspace-close").click();
    $("#clear-filters").click();
    $("#tab-workspaces").click();
    await until(() => $("#workspace-new"));
    api.windows.getAll = () => Promise.reject(new Error("模拟保存前复核失败"));
    $("#workspace-new").click();
    await until(() => !$("#tab-workspaces"));
    assert.equal($("#workspace-dialog"), null);
    assert.equal($("#tab-list-status").textContent, "tabManageContextUnavailable");
    assert.deepEqual(ids(), []);
  }, [tab(1, { title: "匹配甲" }), tab(2), tab(3, { title: "匹配乙" })]));

Deno.test("疑似比较仅去除已知跟踪参数和编号章节，不合并业务差异、路由、敏感地址和完全重复项", () => {
  const base = "https://sample.test";
  const sample = [
    "/read?page=1&utm_source=news#chapter-2",
    "/read?page=1#section3",
    "/read?page=1",
    "/read?page=2",
    "/read?page=3",
    "/order#/orders/1",
    "/order#/orders/2",
    "/read?source=origin",
    "/read?source=another",
    "/read#conclusion",
    "/read#other",
    "/path?a=b+c",
    "/path?a=b%20c",
    "/path?a=1&b=2",
    "/path?b=2&a=1",
    "/article/",
    "/article",
    "/file?token=private&utm_source=test",
    "/file?token=private",
    "/copy",
    "/copy",
    "/copy?utm_medium=test",
    ":8090/read?page=1",
    "/encoded?%75tm_source=x",
    "/encoded",
  ].map((path, index) => tab(index + 1, { url: base + path }));
  sample.push(
    tab(30, { url: "http://sample.test/read?page=1" }),
    tab(31, { url: base + "/read?page=1#chapter-4", incognito: true }),
    tab(32, { url: base + "/read?page=1#chapter-4", cookieStoreId: "other" }),
  );
  const exact = duplicateGroups(sample, "chromium", inspectDisplayLink);
  const duplicateIds = new Set(exact.flat().map(({ id }) => id));
  assert.deepEqual([...duplicateIds], [20, 21]);
  const similar = similarGroups(sample, duplicateIds, "chromium", inspectDisplayLink);
  assert.deepEqual([...similar.keys()], [1, 2, 3]);
  assert.equal(similar.get(1).group.address, base + "/read?page=1");
  assert.deepEqual(similar.get(1).differences, ["utm_source", "#chapter-2"]);
  assert.deepEqual(similar.get(2).differences, ["#section3"]);
  assert.deepEqual(similar.get(3).differences, []);
  assert.equal(similarGroups(sample, duplicateIds, "firefox", inspectDisplayLink).size, 0);
});

Deno.test("疑似同页只允许手选，禁用组、全选、反选、Ctrl/Cmd+A 和 Shift 连选，关闭走普通确认", () =>
  fixture(
    async ({ $, ids, select, calls, wait }) => {
      $("#view-similar").click();
      assert.equal(document.querySelectorAll("#tabs .tab-row").length, 3);
      assert.match($("#tabs [data-type=similar]").textContent, /utm_source/);
      assert.equal($("#select-all").disabled, true);
      assert.equal($("#invert-selection").disabled, true);
      assert.equal($('#tabs [data-action="select-group"]').disabled, true);
      assert.equal($("#review-duplicates").hidden, true);
      select(1);
      for (const modifier of ["ctrlKey", "metaKey"]) {
        $('#tabs input[data-tab-id="1"]').dispatchEvent(
          new document.defaultView.KeyboardEvent("keydown", {
            key: "a",
            [modifier]: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
      assert.deepEqual(ids(), [1]);
      $('#tabs input[data-tab-id="3"]').dispatchEvent(
        new document.defaultView.MouseEvent("click", { shiftKey: true, bubbles: true }),
      );
      assert.deepEqual(ids(), [1, 3]);
      $("#close-selected-tabs").click();
      await wait("preview");
      assert.equal(calls[0].action, "close");
      assert.equal(calls[0].items[0].url, "https://sample.test/post?utm_source=test");
      assert.deepEqual(calls[0].items.map(({ tabId }) => tabId), [1, 3]);
      assert.equal(calls.includes("start"), false);
    },
    ["?utm_source=test", "#chapter-1", "#section-2"].map((tail, i) =>
      tab(i + 1, {
        url: "https://sample.test/post" + tail,
      })
    ),
  ));

function similarTabs() {
  return ["?utm_source=test", "#chapter-1", "#section-2"].map((tail, i) =>
    tab(i + 1, { url: "https://sample.test/post" + tail })
  );
}

function search($, text) {
  $("#query").value = text;
  $("#query").dispatchEvent(new document.defaultView.Event("input"));
}

Deno.test("作为连选起点的标签移窗后，Shift 不应重新选中它和中间页", () =>
  fixture(async ({ $, select, ids, tabs, events }) => {
    select(1);
    tabs[0].windowId = 2;
    events.onDetached.emit(1, { oldWindowId: 1, oldPosition: 0 });
    assert.deepEqual(ids(), []);
    assert.equal($('#tabs input[data-tab-id="1"]'), null);
    const deadline = Date.now() + 2000;
    while (!$('#tabs input[data-tab-id="1"]') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(
      [...document.querySelectorAll("#tabs input[data-tab-id]")].map((node) => node.dataset.tabId),
      ["2", "3", "1"],
    );
    $('#tabs input[data-tab-id="2"]').dispatchEvent(
      new document.defaultView.MouseEvent("click", { shiftKey: true, bubbles: true }),
    );
    assert.deepEqual(ids(), [2]);
    assert.equal($('#tabs input[data-tab-id="1"]').checked, false);
    assert.equal($('#tabs input[data-tab-id="3"]').checked, false);
  }));

Deno.test("取消勾选后全量刷新先于移窗通知，不得把换窗标签当作旧的连选起点", () =>
  fixture(async ({ $, select, ids, tabs, events }) => {
    select(1);
    select(1);
    assert.deepEqual(ids(), []);
    tabs[0].windowId = 2;
    events.onActivated.emit({ tabId: 2, windowId: 1 });
    const order = () =>
      [...document.querySelectorAll("#tabs input[data-tab-id]")].map((node) => node.dataset.tabId);
    const deadline = Date.now() + 2000;
    while (order().join() !== "2,3,1" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(order(), ["2", "3", "1"]);
    $('#tabs input[data-tab-id="2"]').dispatchEvent(
      new document.defaultView.MouseEvent("click", { shiftKey: true, bubbles: true }),
    );
    assert.deepEqual(ids(), [2]);
    events.onDetached.emit(1, { oldWindowId: 1, oldPosition: 0 });
    assert.deepEqual(ids(), [2]);
  }));

Deno.test("只改标题不撤销连选起点，未选中的起点换容器后不再连选", async () => {
  for (const same of [true, false]) {
    await fixture(({ $, select, ids, tabs, events }) => {
      select(1);
      select(1);
      const change = same ? { title: "新标题" } : { cookieStoreId: "other" };
      Object.assign(tabs[0], change);
      events.onUpdated.emit(1, change, { ...tabs[0] });
      $('#tabs input[data-tab-id="3"]').dispatchEvent(
        new document.defaultView.MouseEvent("click", { shiftKey: true, bubbles: true }),
      );
      assert.deepEqual(ids(), same ? [1, 2, 3] : [3]);
    });
  }
});

Deno.test("搜索词变化保留相同的分组与面板文本，窗口和标签状态有变时仍更新", () =>
  fixture(async ({ $, events, tabs, select }) => {
    select(1);
    search($, "标签 1");
    const count = $("#selected-tabs-count").firstChild;
    const toggle = $("#toggle-selected").firstChild;
    const heading = $('#tabs [data-action="toggle-group"]').firstChild;
    assert.ok(toggle && count && heading);
    search($, "标签 2");
    assert.equal($("#selected-tabs-count").firstChild, count);
    assert.equal($("#toggle-selected").firstChild, toggle);
    assert.equal($('#tabs [data-action="toggle-group"]').firstChild, heading);
    assert.equal($("#selected-outside-summary").hidden, false);
    assert.equal($("#clear-filters").hidden, false);
    tabs[1].audible = true;
    events.onUpdated.emit(2, { audible: true }, { ...tabs[1] });
    const deadline = Date.now() + 2000;
    while (!$('#tabs [data-type="playing"]') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.match($('#status-filters [data-status="audible"]').textContent, / 1$/);
    search($, "");
    assert.equal($("#clear-filters").hidden, true);
    assert.equal($("#selected-outside-summary").hidden, true);
    assert.equal($("#tab-list-total").textContent, "3 / 3");
    tabs.pop();
    events.onRemoved.emit(3, {});
    search($, "标签 1");
    assert.equal($("#tab-list-total").textContent, "1 / 2");
    assert.match($("#window-summary").textContent, /2 页/);
  }));

Deno.test("Shift 取消已跳转的受限端点时，清单与勾选同步，范围内的其他失效项保留", () =>
  fixture(async ({ $, select, ids, tabs, events, copies }) => {
    const check = (id) => $('#tabs input[data-tab-id="' + id + '"]');
    select(1);
    select(2);
    for (const item of tabs.slice(0, 2)) {
      const change = { url: "about:blank", title: "受限页" };
      Object.assign(item, change);
      events.onUpdated.emit(item.id, change, { ...item });
    }
    const deadline = Date.now() + 2000;
    while ((!check(1) || !check(2)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(check(1)?.checked && check(2)?.checked);
    assert.equal(check(1).disabled, false);
    assert.equal(document.querySelectorAll('#selected-tabs [data-excluded="true"]').length, 2);
    select(3);
    assert.deepEqual(ids(), [1, 2, 3]);
    check(1).focus();
    assert.equal(document.activeElement, check(1));
    check(1).dispatchEvent(
      new document.defaultView.MouseEvent("click", { shiftKey: true, bubbles: true }),
    );
    assert.equal(check(1).checked, false);
    assert.deepEqual(ids(), [2]);
    assert.equal(check(1).disabled, true);
    const title = (id) => check(id).closest("li").querySelector('[data-action="activate"]');
    assert.equal(document.activeElement, title(1));
    title(1).dispatchEvent(
      new document.defaultView.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    assert.equal(document.activeElement, title(2));
    assert.ok(check(2).checked && !check(3).checked);
    assert.equal($("#selected-tabs li").dataset.excluded, "true");
    assert.doesNotMatch($("#selected-tabs").textContent, /sample\.test/);
    check(1).closest("li").querySelector("summary").click();
    assert.equal(document.querySelectorAll("#tabs details[open] button:disabled").length, 3);
    assert.deepEqual(copies, []);
    select(2);
    assert.deepEqual(ids(), []);
    assert.ok(check(2).disabled);
  }));

Deno.test("相同数量的筛选保留计数文本，筛选外改名后按新标题找回勾选和操作名称", () =>
  fixture(({ $, select, ids, tabs, events }) => {
    const check = (id) => $('#tabs input[data-tab-id="' + id + '"]');
    select(1);
    search($, "标签 1");
    const total = $("#tab-list-total").firstChild;
    assert.equal(total.textContent, "1 / 3");
    search($, "标签 2");
    assert.equal(check(1), null);
    assert.equal($("#tab-list-total").firstChild, total);
    assert.equal($("#matching-count").textContent, "1");
    tabs[0].title = "新的名称";
    events.onUpdated.emit(1, { title: tabs[0].title }, { ...tabs[0] });
    search($, "标签 1");
    assert.equal(check(1), null);
    assert.equal($("#tab-list-total").textContent, "0 / 3");
    search($, "新的名称");
    assert.ok(check(1).checked);
    assert.deepEqual(ids(), [1]);
    for (const control of [check(1), $("#tabs summary")]) {
      assert.match(control.getAttribute("aria-label"), /新的名称/);
      assert.doesNotMatch(control.getAttribute("aria-label"), /标签 1/);
    }
    search($, "");
    assert.equal($("#tab-list-total").textContent, "3 / 3");
    assert.equal($("#clear-filters").hidden, true);
  }));

Deno.test("未选副本换容器后重复组解散，旧范围失效，恢复分组也不自动复制", () =>
  fixture(async ({ $, select, tabs, events, copies }) => {
    const move = (cookieStoreId) => {
      tabs[1].cookieStoreId = cookieStoreId;
      events.onUpdated.emit(2, { cookieStoreId }, { ...tabs[1] });
    };
    select(1);
    select(3);
    $("#view-duplicates").click();
    assert.ok($('#tabs input[data-tab-id="1"]').checked);
    assert.equal($('#tabs input[data-tab-id="2"]').checked, false);
    assert.equal($('#tabs input[data-tab-id="3"]'), null);
    $("#copy-tab-links").click();
    assert.ok($("#scope-dialog").open);
    assert.ok($("#scope-dialog [value=matching]").checked);
    move("container-2");
    assert.equal($("#tabs .tab-row"), null);
    assert.equal($("#scope-dialog").open, false);
    move("container-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok($('#tabs input[data-tab-id="1"]').checked);
    assert.equal($("#scope-dialog").open, false);
    assert.deepEqual(copies, []);
  }, [
    tab(1, { url: "https://a.test/", cookieStoreId: "container-1" }),
    tab(2, { url: "https://a.test/", cookieStoreId: "container-1" }),
    tab(3),
  ]));

Deno.test("普通批选带入疑似视图时默认全保留，逐项放行后只提交已勾选页，原序不变", () =>
  fixture(async ({ $, ids, calls, wait }) => {
    $("#select-all").click();
    $("#view-similar").click();
    $("#close-selected-tabs").click();
    await wait("preview");
    assert.equal($("#organize-dialog").dataset.action, "close");
    assert.match($("#organize-warning").textContent, /tabOrganizeBulkCloseNote/);
    assert.equal(document.activeElement, $("#organize-cancel"));
    assert.equal(document.querySelectorAll("[data-close-id]").length, 3);
    assert.equal($("[data-close-id]:checked"), null);
    assert.equal($("#organize-confirm").disabled, true);
    assert.deepEqual(calls, []);
    assert.deepEqual(ids(), [1, 2, 3]);
    for (const id of [3, 2, 2, 1]) {
      $('[data-close-id="' + id + '"]').click();
      await wait("preview");
    }
    assert.deepEqual(calls.map((call) => call.items.map((item) => item.tabId)), [
      [3],
      [2, 3],
      [3],
      [1, 3],
    ]);
    assert.equal($('[data-close-id="2"]').checked, false);
    assert.deepEqual(ids(), [1, 2, 3]);
    $("#organize-confirm").click();
    await wait("done");
    assert.deepEqual(ids(), [2]);
    assert.equal($('[data-batch-id="2"]').dataset.status, "kept");
    assert.equal(calls.filter((call) => call === "start").length, 1);
  }, similarTabs()));

Deno.test("疑似批选逐项放行前后，同名页的地址和窗口位置始终对应本行", () =>
  fixture(
    async ({ $, wait, tabs }) => {
      $("#select-all").click();
      $("#view-similar").click();
      $("#close-selected-tabs").click();
      for (const toggle of [null, 33, 31, 33]) {
        if (toggle) $('[data-close-id="' + toggle + '"]').click();
        await wait("preview");
        if (!toggle) assert.equal($("[data-close-id]:checked"), null);
        for (const item of tabs) {
          const row = $('[data-batch-id="' + item.id + '"]');
          const box = row.querySelector('[data-close-id="' + item.id + '"]');
          const address = row.querySelector(".organize-identity small");
          assert.equal(row.querySelector(".organize-identity strong").textContent, "同名章节");
          assert.equal(address.textContent, item.url);
          assert.ok(address.id);
          const descriptions = box.getAttribute("aria-describedby").split(/\s+/);
          assert.ok(descriptions.includes(address.id));
          assert.equal(document.getElementById(address.id), address);
          const label = box.getAttribute("aria-label");
          assert.ok(label.includes("同名章节"));
          for (const text of [row.querySelector(".organize-source").textContent, label]) {
            assert.ok(text.includes("tabManageCurrentWindow"));
            assert.equal(text.match(/#\d+/)?.[0], "#" + String(item.index + 1).padStart(2, "0"));
          }
        }
      }
    },
    similarTabs().map((item, i) => ({
      ...item,
      id: 31 + i,
      index: [0, 2, 3][i],
      title: "同名章节",
    })),
  ));

Deno.test("逆序勾选关页只描述清理后的地址，安全地址为空时不回退，取消后清空", () =>
  fixture(async ({ $, select, wait, tabs }) => {
    select(2);
    select(1);
    $("#close-selected-tabs").click();
    await wait("preview");
    const dialog = $("#organize-dialog");
    const safe = inspectDisplayLink(tabs[0]).url;
    assert.equal(safe, "https://sample.test/read?page=2");
    const address = $('[data-batch-id="1"] .organize-identity small');
    assert.equal(address.textContent, safe);
    const box = $('[data-close-id="1"]');
    assert.match(box.getAttribute("aria-label"), /#01\b/);
    assert.equal(document.getElementById(box.getAttribute("aria-describedby")), address);
    assert.equal(inspectDisplayLink(tabs[1]).url, "");
    assert.ok($('[data-batch-id="2"]'));
    assert.doesNotMatch(dialog.outerHTML, /synthetic-secret|excluded-marker/);
    $("#organize-cancel").click();
    assert.doesNotMatch(dialog.outerHTML, /sample\.test|synthetic-secret|excluded-marker/);
  }, [
    tab(1, { url: "https://sample.test/read?page=2&token=synthetic-secret" }),
    tab(2, { url: "https://sample.test/excluded-marker bad" }),
    tab(3),
  ]));

Deno.test("后台判定失效的关页行不显示旧地址，另一页转入受限地址后撤销整份预览", () =>
  fixture(async ({ $, select, wait, client, events }) => {
    const preview = client.preview;
    client.preview = (...args) => {
      const plan = preview(...args);
      plan.rows[0].status = "invalid";
      plan.counts = countRows(plan.rows);
      return plan;
    };
    select(1);
    select(2);
    $("#close-selected-tabs").click();
    await wait("preview");
    const dialog = $("#organize-dialog");
    assert.equal($('[data-batch-id="1"]').dataset.status, "invalid");
    assert.doesNotMatch(dialog.outerHTML, /stale-marker/);
    assert.match(dialog.outerHTML, /live-marker/);
    events.onUpdated.emit(2, { url: "chrome://settings/restricted-marker" });
    await wait("error");
    assert.doesNotMatch(dialog.outerHTML, /stale-marker|live-marker|restricted-marker/);
  }, [
    tab(1, { url: "https://sample.test/stale-marker" }),
    tab(2, { url: "https://sample.test/live-marker" }),
    tab(3),
  ]));

Deno.test("疑似视图保留手选和跨筛选复制，当前及全部关闭范围均不沿用批选或上次预览的放行", () =>
  fixture(async ({ $, select, ids, calls, copies, wait, tabs }) => {
    select(3);
    $("#select-all").click();
    $("#view-similar").click();
    search($, "章节");
    const order = [3, 1, 2, 4];
    const choose = async (action, all) => {
      $(action).click();
      await until(() => $("#scope-dialog").open);
      assert.ok($("#scope-dialog [value=matching]").checked);
      if (all) $("#scope-dialog [value=all]").click();
      $("#scope-continue").click();
    };
    for (const all of [false, true]) {
      await choose("#copy-tab-links", all);
      await until(() => copies.length === (all ? 2 : 1));
      assert.deepEqual(copies.at(-1), (all ? order : [3, 1]).map((id) => tabs[id - 1].url));
      assert.deepEqual(ids(), order);
      await choose("#close-selected-tabs", all);
      await wait("preview");
      assert.deepEqual(calls.at(-1).items.map((item) => item.tabId), [3]);
      assert.equal($('[data-close-id="3"]').checked, true);
      assert.equal($('[data-close-id="1"]').checked, false);
      assert.equal($('[data-close-id="2"]')?.checked, all ? false : undefined);
      assert.equal($('[data-close-id="4"]')?.checked, all ? false : undefined);
      $('[data-close-id="1"]').click();
      await wait("preview");
      assert.deepEqual(calls.at(-1).items.map((item) => item.tabId), [3, 1]);
      $("#organize-cancel").click();
      $("#view-all").click();
      $("#view-similar").click();
    }
    assert.deepEqual(ids(), order);
    assert.equal(calls.includes("start"), false);
  }, [
    ...similarTabs().map((item) => ({
      ...item,
      title: item.id === 2 ? "筛选外" : "章节 " + item.id,
    })),
    tab(4),
  ]));

Deno.test("手选撤销后批量重选不继承放行，普通连选和整组选中均须逐项核对，切换视图废弃旧确认", () =>
  fixture(async ({ $, select, ids, calls, wait }) => {
    select(2);
    select(2);
    select(1);
    $('#tabs input[data-tab-id="3"]').dispatchEvent(
      new document.defaultView.MouseEvent("click", { shiftKey: true, bubbles: true }),
    );
    $("#view-similar").click();
    $("#close-selected-tabs").click();
    await wait("preview");
    assert.deepEqual(ids(), [1, 2, 3]);
    assert.deepEqual(calls[0].items.map((item) => item.tabId), [1]);
    $("#view-all").click();
    await wait("error");
    assert.equal($("#organize-confirm").disabled, true);
    $("#organize-cancel").click();
    $("#clear-selection").click();
    $('#tabs [data-action="select-group"]').click();
    $("#view-similar").click();
    $("#close-selected-tabs").click();
    await wait("preview");
    assert.equal($("#organize-confirm").disabled, true);
    assert.equal($("[data-close-id]:checked"), null);
    assert.deepEqual(ids(), [1, 2, 3]);
    assert.equal(calls.length, 1);
  }, similarTabs()));

Deno.test("疑似批选保留保护原因，播放页可以撤回，确认前刷新发现已固定则整次作废", () =>
  fixture(async ({ $, calls, wait, ids, tabs }) => {
    $("#select-all").click();
    $("#view-similar").click();
    $("#close-selected-tabs").click();
    await wait("preview");
    assert.equal($('[data-close-id="1"]'), null);
    assert.match($('[data-batch-id="1"]').textContent, /tabBatchReasonPinned/);
    assert.match($('[data-batch-id="2"]').textContent, /tabBatchReasonPlaying/);
    assert.equal($('[data-close-id="2"]').checked, false);
    $('[data-close-id="2"]').click();
    await wait("preview");
    assert.deepEqual(calls[0].items.map((item) => item.tabId), [2]);
    assert.deepEqual(calls[0].options.includeIds, [2]);
    $('[data-close-id="2"]').click();
    await wait("preview");
    assert.equal($("#organize-confirm").disabled, true);
    $('[data-close-id="3"]').click();
    await wait("preview");
    assert.deepEqual(calls.at(-1).items.map((item) => item.tabId), [3]);
    assert.deepEqual(calls.at(-1).options.includeIds, []);
    assert.deepEqual(ids(), [1, 2, 3]);
    // 不发送变更事件，只有点击确认时的全量刷新能看到第 3 页新加的固定状态。
    tabs[2].pinned = true;
    $("#organize-confirm").click();
    await wait("error");
    assert.match($("#organize-warning").textContent, /commandCenterScopeChanged/);
    assert.equal(calls.includes("start"), false);
    assert.deepEqual(ids(), [1, 2, 3]);
    $("#organize-cancel").click();
    $("#close-selected-tabs").click();
    await wait("preview");
    assert.equal($('[data-close-id="3"]'), null);
    assert.equal($("[data-close-id]:checked"), null);
    assert.equal($("#organize-confirm").disabled, true);
  }, similarTabs().map((item) => ({ ...item, pinned: item.id === 1, audible: item.id === 2 }))));

Deno.test("完全重复按保护、访问时间和位置建议保留，筛选外成员只计数且不能充当保留项", () => {
  const group = (page, entries) =>
    entries.map(([id, extra]) => tab(id, { url: "https://sample.test/" + page, ...extra }));
  const duplicates = [
    group("a", [[1, { pinned: true }], [2, { audible: true }], [3]]),
    group("b", [[4], [5], [6]]),
    group("c", [[7, { lastAccessed: null }], [8, { lastAccessed: null }]]),
    group("d", [[9], [10]]),
  ];
  const tabs = duplicates.flat(), matching = tabs.filter(({ id }) => ![6, 10].includes(id));
  const review = duplicateReview(
    { tabs, matching, duplicates, browserKind: "chromium", context: { windowId: 1 } },
    () => 0,
    batchProtection,
  );
  assert.deepEqual([...review.kept], [1, 2, 5, 7, 9]);
  assert.deepEqual([...review.locked], [[1, "pinned"], [2, "playing"]]);
  assert.deepEqual(review.groups.map((group) => group.outside), [0, 1, 0, 1]);
  assert.equal(chooseDuplicate(review, 1, false), false);
  assert.equal(chooseDuplicate(review, 5, false), false);
  assert.equal(chooseDuplicate(review, 10, true), false);
  assert.equal(chooseDuplicate(review, 9, false), false);
  assert.equal(chooseDuplicate(review, 4, true), true);
  assert.equal(chooseDuplicate(review, 5, false), true);
  const request = duplicateRequest(review);
  assert.deepEqual(request.items.map(({ tabId }) => tabId), [3, 5, 8]);
  assert.deepEqual(request.keep.map(({ tabId }) => tabId), [1, 2, 4, 7]);
  review.kept.delete(1);
  assert.equal(duplicateRequest(review), null);
});

Deno.test("同名重复页按所在窗口和实际位置区分保留或关闭操作", () =>
  fixture(async ({ $, wait }) => {
    $("#view-duplicates").click();
    $("#review-duplicates").click();
    await wait("preview");
    const names = [1, 2].map((id) =>
      $(`[data-keep-id="${id}"]`).closest('[role="group"]').getAttribute("aria-label")
    );
    assert.deepEqual(names, [
      "同名资料 · tabManageCurrentWindow · #01",
      "同名资料 · tabManageCurrentWindow · #02",
    ]);
  }, [1, 2].map((id) => tab(id, { title: "同名资料", url: tab(1).url }))));

Deno.test("重复组首行被后台判为失效后分组标题不从旧列表取地址", () =>
  fixture(async ({ $, wait, client }) => {
    const preview = client.preview;
    client.preview = (...args) => {
      const plan = preview(...args);
      plan.rows[0].status = "invalid";
      plan.counts = countRows(plan.rows);
      return plan;
    };
    $("#view-duplicates").click();
    $("#review-duplicates").click();
    await wait("preview");
    assert.equal($('[data-batch-id="1"]').dataset.status, "invalid");
    const header = $("#organize-dialog .organize-group header");
    assert.doesNotMatch(header.outerHTML, /stale-group/);
    assert.equal(header.querySelector("strong").textContent, "tabManageChanged");
  }, [1, 2, 3].map((id) => tab(id, { url: "https://sample.test/stale-group" }))));

Deno.test("严格清理拒绝关掉最后保留项，改选后保留页换窗立即撤销，不按相同网址补入", () =>
  fixture(async ({ $, select, ids, calls, events, wait }) => {
    select(3);
    $("#view-duplicates").click();
    $("#review-duplicates").click();
    await wait("preview");
    assert.equal(document.activeElement, $("#organize-cancel"));
    assert.equal(calls[0].action, "closeDuplicates");
    assert.equal($("#organize-count").textContent, "2 页");
    assert.deepEqual(calls[0].items.map(({ tabId }) => tabId), [1]);
    assert.deepEqual(calls[0].options.keep.map(({ tabId }) => tabId), [2]);
    assert.equal($('[data-remove-id="2"]').getAttribute("aria-disabled"), "true");
    $('[data-remove-id="2"]').click();
    assert.equal($("#organize-note").textContent, "tabOrganizeLastKeep");
    assert.equal(calls.length, 1);
    $('[data-keep-id="1"]').click();
    await wait("preview");
    assert.equal($("#organize-confirm").disabled, true);
    $('[data-remove-id="2"]').click();
    await wait("preview");
    assert.deepEqual(calls.at(-1).items.map(({ tabId }) => tabId), [2]);
    assert.deepEqual(calls.at(-1).options.keep.map(({ tabId }) => tabId), [1]);
    events.onDetached.emit(1);
    await wait("error");
    assert.equal($("#organize-warning").textContent, "commandCenterScopeChanged");
    assert.equal($("#organize-confirm").disabled, true);
    assert.equal($("#organize-rows").textContent, "");
    assert.equal(calls.includes("start"), false);
    assert.deepEqual(ids(), [3]);
  }, [tab(1), tab(2, { url: tab(1).url }), tab(3)]));

Deno.test("普通关闭逐项纳入播放页，固定页不可放行，手动保留项不发给后台", () =>
  fixture(async ({ $, select, ids, wait, client, calls, tabs, response }) => {
    const makePlan = client.preview;
    client.preview = (action, items, options) => {
      const plan = makePlan(action, items, options);
      for (const row of plan.rows) {
        const reason = batchProtection(tabs.find((tab) => tab.id === row.tabId), {
          action,
          windowCount: 4,
        });
        if (!reason) continue;
        row.reason = reason;
        row.canInclude = reason === "playing";
        row.included = row.canInclude && options.includeIds.includes(row.tabId);
        if (!row.included) row.status = "protected";
      }
      return plan;
    };
    client.start = () => {
      calls.push("start");
      return response("done", ["success", "protected"]);
    };
    select(2);
    select(1);
    select(3);
    $("#close-selected-tabs").click();
    await wait("preview");
    assert.equal($('[data-close-id="2"]').checked, false);
    assert.equal($('[data-close-id="1"]').checked, true);
    assert.equal($('[data-close-id="3"]'), null);
    assert.equal($("#organize-note").textContent, "跳过 2 页");
    assert.deepEqual(calls[0].options.includeIds, []);
    $('[data-close-id="1"]').click();
    await wait("preview");
    assert.equal($("#organize-confirm").disabled, true);
    $('[data-close-id="2"]').click();
    await wait("preview");
    assert.equal($("#organize-confirm").disabled, false);
    assert.equal(document.activeElement, $('[data-close-id="2"]'));
    assert.deepEqual(calls.at(-1).items.map(({ tabId }) => tabId), [2, 3]);
    assert.deepEqual(calls.at(-1).options.includeIds, [2]);
    $("#organize-confirm").click();
    await wait("done");
    assert.deepEqual(ids(), [1, 3]);
    assert.equal($('[data-batch-id="1"]').dataset.status, "kept");
    assert.equal($('[data-batch-id="3"]').dataset.status, "protected");
    assert.equal($("#tab-list-status").textContent, "");
  }, [tab(1), tab(2, { audible: true }), tab(3, { pinned: true })]));

Deno.test("未勾选的同窗页关闭导致来源窗只剩最后一页，原预览不能继续提交", () =>
  fixture(async ({ $, select, wait, events, calls }) => {
    select(1);
    $("#close-selected-tabs").click();
    await wait("preview");
    events.onRemoved.emit(2);
    assert.equal($("#organize-dialog").dataset.phase, "error");
    assert.equal($("#organize-confirm").disabled, true);
    assert.equal(calls.includes("start"), false);
  }, [tab(1, { windowId: 2 }), tab(2, { windowId: 2 })]));

Deno.test("确认前开始共享屏幕撤销旧授权，信息消失的页不留标题", () =>
  fixture(async ({ $, select, wait, events, calls }) => {
    select(1);
    $("#close-selected-tabs").click();
    await wait("preview");
    events.onUpdated.emit(1, { sharingState: { screen: true } });
    assert.equal($("#organize-dialog").dataset.phase, "error");
    assert.doesNotMatch($("#organize-dialog").textContent, /标签 1/);
    assert.equal(calls.includes("start"), false);
  }));

Deno.test("移窗目标消失时不改投新窗口，选中的顺序不变化", () =>
  fixture(async ({ $, select, wait, api, calls, ids }) => {
    select(2);
    select(1);
    $("#move-selected-tabs").click();
    await wait("preview");
    assert.equal(calls[0].options.targetWindowId, "new");
    assert.equal($("#organize-note").textContent, "");
    $('[name="organize-window"][value="2"]').click();
    await wait("preview");
    assert.equal(calls[1].options.targetWindowId, 2);
    assert.deepEqual(calls[1].items.map(({ tabId }) => tabId), [2, 1]);
    api.windows.getAll = () => [api.windows.get(1)];
    $("#organize-confirm").click();
    await wait("error");
    assert.equal($("#organize-warning").textContent, "commandCenterScopeChanged");
    assert.deepEqual(ids(), [2, 1]);
    assert.equal(calls.length, 2);
  }, [tab(1), tab(2), tab(3, { windowId: 2, active: true })]));

Deno.test("写入超过一百页时不截断、不提交，保留全部选择", () =>
  fixture(async ({ $, wait, calls, ids }) => {
    $("#select-all").click();
    $("#mute-selected-tabs").click();
    await wait("error");
    assert.equal($("#organize-warning").textContent, "tabBatchReasonLimit");
    assert.equal(ids().length, 101);
    assert.deepEqual(calls, []);
  }, Array.from({ length: 101 }, (_, i) => tab(i + 100))));

Deno.test("无勾选直接核对副本，预览、执行进度及结果都显示总页数", () =>
  fixture(async ({ $, ids, wait, client, response, emitProgress }) => {
    let progressLabel;
    client.start = () => {
      emitProgress(response("running", ["ready"]));
      progressLabel = $("#organize-count").textContent;
      return response("done", ["success"]);
    };
    $("#view-duplicates").click();
    $("#review-duplicates").click();
    await wait("preview");
    assert.deepEqual(ids(), []);
    assert.equal($("#organize-count").textContent, "2 页");
    $("#organize-confirm").click();
    await wait("done");
    assert.equal(progressLabel, "2 页");
    assert.equal($("#organize-count").textContent, "2 页");
    assert.deepEqual(ids(), []);
  }, [tab(1), tab(2, { url: tab(1).url })]));

Deno.test("暂停余项仅在界面标作未执行，跳过后不重发未确认项", () =>
  fixture(async ({ $, ids, select, wait, client, calls, response }) => {
    select(2);
    select(1);
    let pending;
    client.start = () => {
      calls.push("start");
      pending = response("paused", ["unconfirmed", "ready"], { pausedTabId: 2 });
      return pending;
    };
    client.skip = () => {
      calls.push("skip");
      return response("done", ["unconfirmed", "success"]);
    };
    $("#close-selected-tabs").click();
    await wait("preview");
    $("#organize-confirm").click();
    await wait("paused");
    assert.equal($('[data-batch-id="1"]').dataset.status, "unexecuted");
    assert.equal(pending.rows[1].status, "ready");
    assert.equal(document.activeElement, $("#organize-cancel"));
    $("#organize-skip").click();
    await wait("done");
    assert.deepEqual(calls.slice(1), ["start", "skip"]);
    assert.equal($('[data-batch-id="2"]').dataset.status, "unconfirmed");
    assert.deepEqual(ids(), [2]);
    assert.equal($("#organize-retry"), null);
  }));

Deno.test("只对明确失败项重新预览，已满足项移除且失效标题不回显", () =>
  fixture(async ({ $, ids, select, wait, client, calls, response }) => {
    select(1);
    select(3);
    select(2);
    client.start = () => {
      calls.push("start");
      return response("done", ["failed", "invalid", "satisfied"]);
    };
    $("#organize-tabs").click();
    await wait("menu");
    $('[data-batch-action="pin"]').click();
    await wait("preview");
    $("#organize-confirm").click();
    await wait("done");
    assert.deepEqual(ids(), [1, 3]);
    assert.doesNotMatch($("#organize-rows").textContent, /标签 3/);
    $("#organize-retry").click();
    await wait("preview");
    assert.equal(calls.at(-1).action, "pin");
    assert.deepEqual(calls.at(-1).items.map(({ tabId }) => tabId), [1]);
    assert.equal(calls.filter((call) => call === "start").length, 1);
  }));

Deno.test("混合结果只复核失败项，保留未决风险提示和原选择，不自动重发或沿用旧授权", () =>
  fixture(async ({ $, select, ids, wait, client, calls, response }) => {
    select(3);
    select(1);
    select(2);
    const start = client.start;
    client.start = () => {
      calls.push("start");
      return response("paused", ["failed", "unconfirmed", "ready"], { pausedTabId: 1 });
    };
    client.stop = () =>
      response("done", ["failed", "unconfirmed", "unexecuted"], { stopped: true });
    $("#close-selected-tabs").click();
    await wait("preview");
    $("#organize-confirm").click();
    await wait("paused");
    assert.equal($("#organize-retry"), null);
    $("#organize-cancel").click();
    await wait("done");
    assert.match($("#organize-warning").textContent, /tabOrganizeUnconfirmedNote/);
    assert.deepEqual(ids(), [3, 1, 2]);
    client.start = start;
    $("#organize-retry").click();
    await wait("preview");
    assert.equal(document.activeElement, $("#organize-cancel"));
    assert.deepEqual(calls.at(-1).items.map((item) => item.tabId), [3]);
    assert.deepEqual(calls.at(-1).options.includeIds, []);
    assert.equal(calls.filter((call) => call === "start").length, 1);
    assert.match($("#organize-warning").textContent, /tabOrganizePreviousUnconfirmed/);
    assert.match($("#organize-warning").textContent, /tabOrganizeCloseNote/);
    assert.equal($('[data-batch-id="1"]'), null);
    assert.equal($('[data-batch-id="2"]'), null);
    $("#organize-confirm").click();
    await wait("done");
    assert.match($("#organize-warning").textContent, /tabOrganizePreviousUnconfirmed/);
    assert.equal(calls.filter((call) => call === "start").length, 2);
    assert.deepEqual(ids(), [1, 2]);
  }));

Deno.test("重复清理只复核明确失败的副本，保留项锁定，未确认页不能加入或充当保留项", () =>
  fixture(async ({ $, wait, client, calls, response }) => {
    client.start = () => {
      calls.push("start");
      return response("done", ["failed", "unconfirmed"]);
    };
    $("#view-duplicates").click();
    $("#review-duplicates").click();
    await wait("preview");
    $("#organize-confirm").click();
    await wait("done");
    $("#organize-retry").click();
    await wait("preview");
    assert.equal(calls.at(-1).action, "closeDuplicates");
    assert.deepEqual(calls.at(-1).items.map((item) => item.tabId), [1]);
    assert.deepEqual(calls.at(-1).options.keep.map((item) => item.tabId), [3]);
    assert.equal($('[data-batch-id="2"]'), null);
    assert.equal($('[data-remove-id="3"]'), null);
    assert.match($("#organize-warning").textContent, /tabOrganizePreviousUnconfirmed/);
    assert.equal(calls.filter((call) => call === "start").length, 1);
  }, [1, 2, 3].map((id) => tab(id, { url: tab(1).url }))));

// JSDOM 的 click() 不能产生真实用户事件。保留原事件通路，另取监听函数模拟可信点击。
function captureClick(dialog) {
  const add = dialog.addEventListener.bind(dialog);
  let click;
  dialog.addEventListener = (type, listener, options) => {
    if (type === "click") click = listener;
    add(type, listener, options);
  };
  return (target) => click({ target, isTrusted: true });
}

async function closeOne({ $, select, wait }) {
  select(1);
  $("#close-selected-tabs").click();
  await wait("preview");
  assert.equal($("#organize-restore"), null);
  $("#organize-confirm").click();
  await wait("done");
}

Deno.test("普通关闭成功后显式点击才恢复最近项，脚本点击、双击和迟到回执不能再恢复", () =>
  fixture(async (f) => {
    const { api, $ } = f;
    const click = captureClick($("#organize-dialog"));
    const requests = [], response = Promise.withResolvers();
    api.sessions = {
      restore: (...args) => {
        requests.push(args);
        return response.promise;
      },
    };
    await closeOne(f);
    const button = $("#organize-restore");
    assert.equal(button.textContent, "tabOrganizeRestoreRecent");
    assert.equal($("#organize-note").textContent, "tabOrganizeRestoreScope");
    assert.equal(document.activeElement, $("#organize-cancel"));
    button.click();
    assert.deepEqual(requests, []);
    const sent = click(button);
    await click(button);
    await until(() => requests.length > 0);
    assert.deepEqual(requests, [[null]]);
    assert.equal(button.disabled, true);
    response.resolve({ tab: { id: 101 } });
    await sent;
    assert.equal($("#organize-note").textContent, "tabOrganizeRestoreRequested");
    await click(button);
    assert.deepEqual(requests, [[null]]);
  }));

Deno.test("重复清理成功可恢复最近项，浏览器拒绝时明确提示且不泄露异常或自动重试", () =>
  fixture(async ({ api, $, wait }) => {
    const click = captureClick($("#organize-dialog"));
    const requests = [];
    api.sessions = {
      restore: (...args) => {
        requests.push(args);
        return Promise.reject(new Error("浏览器拒绝的内部详情"));
      },
    };
    $("#view-duplicates").click();
    $("#review-duplicates").click();
    await wait("preview");
    $("#organize-confirm").click();
    await wait("done");
    await click($("#organize-restore"));
    assert.deepEqual(requests, [[null]]);
    assert.equal($("#organize-note").textContent, "tabOrganizeRestoreFailed");
    assert.equal($("#organize-restore").disabled, true);
  }, [tab(1), tab(2, { url: tab(1).url })]));

Deno.test("无痕、关闭未确认或其它操作成功不提供恢复入口", async () => {
  const neverRestore = { restore: () => assert.fail("不应触发会话恢复") };
  await fixture(
    async (f) => {
      f.api.sessions = neverRestore;
      await closeOne(f);
      assert.equal(f.$("#organize-restore"), null);
      assert.doesNotMatch(f.$("#organize-note").textContent, /Restore/);
    },
    [tab(1, { incognito: true })],
    true,
  );
  await fixture(async (f) => {
    const { api, $, client, response, wait } = f;
    api.sessions = neverRestore;
    const start = client.start;
    client.start = () => response("done", ["unconfirmed"]);
    await closeOne(f);
    assert.equal($("#organize-restore"), null);
    $("#organize-cancel").click();
    client.start = start;
    $("#mute-selected-tabs").click();
    await wait("done");
    assert.equal($("#organize-restore"), null);
  });
});

Deno.test("恢复前重查管理页和原窗口，隐私不符、换窗、失焦或等待期间关闭结果框时不调用", async () => {
  for (const change of ["隐私", "换窗", "失焦", "关闭"]) {
    await fixture(async (f) => {
      const { api, $ } = f;
      const click = captureClick($("#organize-dialog"));
      let restored = 0;
      api.sessions = { restore: () => restored++ };
      await closeOne(f);
      const own = api.tabs.getCurrent(), win = api.windows.get(1);
      if (change === "隐私") own.incognito = true;
      if (change === "换窗") own.windowId = 2;
      if (change === "失焦") win.focused = false;
      api.windows.get = () => win;
      const pending = click($("#organize-restore"));
      if (change === "关闭") $("#organize-cancel").click();
      await pending;
      assert.equal(restored, 0);
      assert.equal(
        $("#organize-note").textContent,
        change === "关闭" ? "" : "tabOrganizeRestoreFailed",
      );
    });
  }
});

for (const [id, source, related] of [
  [1, "已选来源", true],
  [3, "目标窗口活动页", true],
  [4, "目标窗口非活动旁页", false],
]) {
  for (const pending of [true, false]) {
    const phase = pending ? "请求中" : "已显示";
    Deno.test(`移动预览${phase}，${source}标题冲突${related ? "撤销旧确认" : "保留原确认"}`, () =>
      fixture(async ({ $, select, ids, api, wait, tabs, events, calls, client }) => {
        select(2);
        select(1);
        $("#move-selected-tabs").click();
        await wait("preview");
        const target = $('[name="organize-window"][value="2"]');
        assert.match(target.closest("label").textContent, /目标活动页/);

        // 只挂起切到现有窗口的预览。即使已被取消，仍交付原客户端生成的成功回执。
        const { preview } = client, { query } = api.tabs;
        const reply = Promise.withResolvers(), read = Promise.withResolvers();
        const dialog = $("#organize-dialog"), confirm = $("#organize-confirm");
        let plan, cancels = 0, querying = false;
        client.cancel = () => { cancels++; };
        client.preview = (...args) => {
          plan = preview(...args);
          return pending ? reply.promise : plan;
        };
        const authorization = () => ({ phase: dialog.dataset.phase, cancels, disabled: confirm.disabled });
        const expected = related
          ? { phase: "error", cancels: 1, disabled: true }
          : { phase: "preview", cancels: 0, disabled: false };
        const check = () => {
          assert.deepEqual(ids(), [2, 1]);
          assert.equal($("#selected-tabs [data-excluded=true]"), null);
          for (const tabId of [1, 2, 3, 4]) {
            assert.equal($('#tabs input[data-tab-id="' + tabId + '"]').checked, tabId === 1 || tabId === 2);
          }
          assert.deepEqual(calls.slice(2), []);
          assert.deepEqual(authorization(), expected);
          assert.equal(dialog.open, true);
          assert.doesNotMatch(dialog.textContent, /冲突通知|冲突快照/);
          if (related) {
            assert.equal($("#organize-warning").textContent, "commandCenterScopeChanged");
            assert.equal($("#organize-warning").hidden, false);
            assert.equal($("#organize-rows").childElementCount, 0);
            assert.equal($("#organize-destination").childElementCount, 0);
            assert.equal(confirm.hidden, true);
            assert.equal(document.activeElement, $("#organize-cancel"));
          } else {
            assert.equal(confirm.hidden, false);
            assert.equal($('[name="organize-window"]:checked').value, "2");
            assert.match($("#organize-rows").textContent, /标签 1/);
          }
        };
        try {
          target.click();
          if (pending) await until(() => Boolean(plan));
          else await wait("preview");
          assert.equal(calls[0].options.targetWindowId, "new");
          assert.equal(calls[1].options.targetWindowId, 2);
          assert.deepEqual(calls[1].items.map((item) => item.tabId), [2, 1]);
          assert.equal(dialog.dataset.phase, pending ? "checking" : "preview");
          assert.equal(confirm.disabled, pending);
          if (!pending) {
            assert.equal(confirm.hidden, false);
            assert.equal($('#organize-rows [data-batch-id="1"] strong').textContent, "标签 1");
          }
          assert.equal(cancels, 0);

          // 保持真实标题不变。第五行没有通知，只有权威查询能带回该标记。
          tabs[4].title = "已重新读取";
          api.tabs.query = () => {
            querying = true;
            const snapshot = query();
            return read.promise.then(() => snapshot);
          };
          events.onUpdated.emit(id, { title: "冲突通知" }, { ...tabs[id - 1], title: "冲突快照" });
          const beforeReply = authorization();
          await until(() => querying);
          if (pending) {
            reply.resolve(plan);
            await reply.promise;
          }
          // 同时留下冲突通知返回时和旧回执交付后的状态，此时查询尚未放行。
          const checking = { phase: "checking", cancels: 0, disabled: true };
          assert.deepEqual([beforeReply, authorization()], [pending && !related ? checking : expected, expected]);
          check();
          api.tabs.query = query;
          read.resolve();
          await until(() => $('#tabs button[data-tab-id="5"]')?.textContent === "已重新读取");
          check();
          confirm.click();
          if (related) check();
          else {
            await wait("done");
            assert.deepEqual(calls.slice(2), ["start"]);
          }
        } finally {
          api.tabs.query = query;
          reply.resolve(plan);
          read.resolve();
        }
      }, [
        tab(1), tab(2), tab(3, { windowId: 2, active: true, title: "目标活动页" }),
        tab(4, { windowId: 2 }), tab(5),
      ]));
  }
}
