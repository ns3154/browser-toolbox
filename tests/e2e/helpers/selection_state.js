// SPDX-License-Identifier: GPL-3.0-or-later
// 在本轮独立后台内观察原生调用，透传原 Promise，不增加查询或改变结果。
// 此函数由 Puppeteer 单独序列化，不能引用模块作用域中的值。
export function installSelectionState() {
  if (globalThis.__selectionState) throw new Error("重复安装划词状态观察");
  const tabs = chrome.tabs;
  const { create, get } = tabs;
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const trace = { creates: 0, reads: 0 };
  let target;
  const kind = (url) =>
    url == null ? "absent" : url === "" ? "empty" : url === "about:blank" ? "blank" : "other";
  const sample = (tab) => ({
    elapsedMs: elapsed(),
    current: kind(tab?.url),
    pending: kind(tab?.pendingUrl),
    loading: tab?.status === "loading",
    inactive: tab?.active === false,
    samePosition: tab?.windowId === target.windowId && tab?.index === target.index,
    sameContext: tab?.incognito === target.incognito,
    unavailable: Boolean(tab?.pinned || tab?.discarded || tab?.frozen || tab?.highlighted),
  });
  const observeCreate = function (...args) {
    const result = create.apply(this, args);
    if (args[0]?.url === "about:blank" && args[0].active === false) {
      trace.creates++;
      result?.then?.((tab) => {
        if (target || !Number.isInteger(tab?.id)) return;
        const { id, windowId, index, incognito } = tab;
        target = { id, windowId, index, incognito };
        trace.created = sample(tab);
      }, () => trace.createFailed = true);
    }
    return result;
  };
  const observeGet = function (...args) {
    const result = get.apply(this, args);
    if (target && args[0] === target.id) {
      result?.then?.((tab) => {
        trace.reads++;
        trace.last = sample(tab);
        trace.first ??= trace.last;
      }, () => trace.readFailed = true);
    }
    return result;
  };
  const updated = (id, _change, tab) => {
    if (target && target.id === id && tab?.url === "about:blank" && !tab.pendingUrl) {
      trace.blankAtMs ??= elapsed();
    }
  };
  tabs.create = observeCreate;
  tabs.get = observeGet;
  tabs.onUpdated.addListener(updated);
  globalThis.__selectionState = () => {
    tabs.onUpdated.removeListener(updated);
    tabs.create = create;
    tabs.get = get;
    delete globalThis.__selectionState;
    return trace;
  };
}

// 只传固定分类、布尔值、计数及相对时序，不传原始页面、错误或标签对象。
export function finishSelectionState() {
  const trace = globalThis.__selectionState();
  const search = globalThis.__smartSearchProbe;
  const gate = globalThis.__smartLifeHook;
  if (search) {
    trace.calls = Number.isSafeInteger(search.calls) && search.calls >= 0 ? search.calls : null;
    trace.matches = search.matches === true;
  }
  if (gate) {
    trace.waiting = gate.waiting === true;
    trace.released = gate.released === true;
    trace.revoked = gate.revoked === true;
    trace.accepted = gate.attempts.some((item) => item.accepted);
  }
  return trace;
}
