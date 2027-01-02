// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { finishSelectionState, installSelectionState } from "../e2e/helpers/selection_state.js";

// 脱敏测试在内存中放入无关标签、伪造标识及地址，确认观察器不拦截或修改任何调用。
async function withProbe(run) {
  const previous = globalThis.chrome;
  const listeners = new Set();
  const tab = {
    id: 887721,
    windowId: 991277,
    index: 156342,
    incognito: false,
    url: "",
    pendingUrl: "about:blank",
    active: false,
    title: "不可记录的页面正文",
    status: "loading",
  };
  let creates = 0, reads = 0;
  const pending = Promise.resolve(tab);
  const get = (id) => {
    reads++;
    if (id === -1) return Promise.reject(new Error("不可记录的错误内容"));
    return pending;
  };
  const create = () => {
    creates++;
    return pending;
  };
  const tabs = {
    get,
    create,
    onUpdated: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
  };
  globalThis.chrome = { tabs };
  try {
    installSelectionState();
    const update = () => {
      for (const fn of listeners) fn(tab.id, {}, tab);
    };
    await run({ tab, tabs, pending, update });
    const trace = finishSelectionState();
    assert.equal(tabs.get, get);
    assert.equal(tabs.create, create);
    assert.equal(listeners.size, 0);
    assert.doesNotMatch(
      JSON.stringify(trace),
      /887721|991277|156342|about:|[:][/][/]|不可记录|token|tabId|windowId|title|secret/i,
    );
    return { trace, creates, reads };
  } finally {
    delete globalThis.__selectionState;
    delete globalThis.__smartSearchProbe;
    delete globalThis.__smartLifeHook;
    if (previous) globalThis.chrome = previous;
    else delete globalThis.chrome;
  }
}

Deno.test("划词状态只保留首次和末次读取分类，透传原始调用与承诺，忽略无关目标", async () => {
  const { trace, creates, reads } = await withProbe(async ({ tab, tabs, pending, update }) => {
    assert.throws(installSelectionState, /重复安装/);
    assert.equal(tabs.create({ url: "about:blank", active: false }), pending);
    await pending;
    assert.equal(tabs.get(tab.id), pending);
    await pending;
    await tabs.get(701);
    tab.url = "about:blank";
    delete tab.pendingUrl;
    tab.status = "complete";
    update();
    await tabs.get(tab.id);
    globalThis.__smartSearchProbe = { calls: 1, matches: true, text: "不可记录" };
  });
  assert.deepEqual([creates, reads, trace.creates, trace.reads], [1, 3, 1, 2]);
  assert.equal(trace.created.current, "empty");
  assert.equal(trace.first.pending, "blank");
  assert.equal(trace.first.loading, true);
  assert.equal(trace.last.pending, "absent");
  assert.equal(trace.last.current, "blank");
  assert.equal(trace.last.loading, false);
  assert(trace.created.elapsedMs <= trace.first.elapsedMs);
  assert(trace.first.elapsedMs <= trace.blankAtMs && trace.blankAtMs <= trace.last.elapsedMs);
  assert.equal(trace.matches, true);
  assert.equal(trace.calls, 1);
});

Deno.test("介入、撤销与读取失败诊断不含地址、正文、标识、错误或令牌", async () => {
  const { trace } = await withProbe(async ({ tab, tabs }) => {
    tab.id = -1;
    await tabs.create({ url: "about:blank", active: false });
    await assert.rejects(tabs.get(-1));
    globalThis.__smartLifeHook = {
      waiting: true,
      released: true,
      revoked: true,
      token: "secret",
      attempts: [{ accepted: false, text: "不可记录" }],
    };
  });
  assert(trace.readFailed && trace.revoked && trace.waiting && trace.released);
  assert.equal(trace.accepted, false);
  const changed = await withProbe(async ({ tab, tabs }) => {
    await tabs.create({ url: "about:blank", active: false });
    tab.pendingUrl = "https://example.invalid/secret";
    tab.active = true;
    tab.pinned = true;
    tab.index++;
    globalThis.__smartSearchProbe = { calls: "不可记录", matches: "secret" };
    await tabs.get(tab.id);
  });
  assert.equal(changed.trace.calls, null);
  assert.equal(changed.trace.matches, false);
  assert.equal(changed.trace.last.pending, "other");
  assert.equal(changed.trace.last.inactive, false);
  assert.equal(changed.trace.last.samePosition, false);
  assert.equal(changed.trace.last.unavailable, true);
});
