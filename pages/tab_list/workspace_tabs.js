// SPDX-License-Identifier: GPL-3.0-or-later
import { fail, ordinaryTab } from "./workspace_validation.js";

function subscribe(listeners) {
  const registered = [];
  const release = () => {
    for (const [event, handler] of registered) event.removeListener(handler);
  };
  try {
    for (const [event, handler] of listeners) {
      if (!event) continue;
      event.addListener(handler);
      registered.push([event, handler]);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

// 只在暂存预览存在时订阅来源变化。同址重新加载也撤销这次预览，不能只比较网址。
export function watchSources({ tabs, windows, webNavigation }, items, invalidate) {
  const sources = new Map(items.map((item) => [item.id, item]));
  const changed = (id) => {
    if (sources.has(id)) invalidate();
  };
  const navigate = ({ frameId, tabId }) => {
    if (frameId === 0) changed(tabId);
  };
  return subscribe([
    [tabs.onRemoved, changed],
    [tabs.onDetached, changed],
    [tabs.onAttached, changed],
    [tabs.onReplaced, (_, id) => changed(id)],
    [windows.onRemoved, (id) => {
      if (items.some((item) => item.windowId === id)) invalidate();
    }],
    [webNavigation?.onBeforeNavigate, navigate],
    [webNavigation?.onCommitted, navigate],
    [webNavigation?.onHistoryStateUpdated, navigate],
    [webNavigation?.onReferenceFragmentUpdated, navigate],
    [tabs.onUpdated, (id, change, tab) => {
      const item = sources.get(id);
      if (!item) return;
      // 增量通知可能只是标题，随附的完整标签却已失效或正在跳转。
      if (
        "url" in change || "pendingUrl" in change || "windowId" in change ||
        "cookieStoreId" in change || "incognito" in change || change.status === "loading" ||
        change.hidden === true || tab && (!ordinaryTab(tab) || tab.status === "loading" ||
            tab.pendingUrl || tab.id !== id || tab.url !== item.url ||
            tab.windowId !== item.windowId ||
            tab.cookieStoreId !== item.cookieStoreId)
      ) invalidate();
    }],
  ]);
}

// 预览与恢复共用按需查重。旧命中离开、新命中进入、查询中的通知都使快照失效。
// 只保存本批目标网址和命中标签 ID，避免逐项遍历未变化的全部窗口。
export function watchOpenTabs(tabs, targets, ownerId, guard, currentWindow) {
  let dirty = true, querying = false, reading = null;
  const hits = new Map(), existing = new Set();
  const invalidate = () => {
    dirty = true;
  };
  function match(tab) {
    if (!ordinaryTab(tab) || tab.id === ownerId) return;
    const url = targets.has(tab.url) ? tab.url : undefined;
    const pending = targets.has(tab.pendingUrl) ? tab.pendingUrl : undefined;
    if (url || pending) return { url, pending };
  }
  const removed = (id) => {
    if (reading?.id === id) reading.stale = true;
    if (querying || hits.has(id)) invalidate();
  };
  const attached = (id) => {
    removed(id);
    invalidate();
  };
  const release = subscribe([
    [tabs.onCreated, (tab) => {
      if (match(tab) || ordinaryTab(tab) && !tab.url && !tab.pendingUrl) invalidate();
    }],
    [tabs.onUpdated, (id, change, tab) => {
      const ordinary = ordinaryTab(tab);
      const relevant = [
        "url",
        "pendingUrl",
        "windowId",
        "hidden",
        "incognito",
        "cookieStoreId",
        "status",
      ]
        .some((key) => key in change);
      if (
        reading?.id === id && (!ordinary || tab.windowId !== reading.windowId ||
          (tab.pendingUrl || tab.url) !== reading.url)
      ) reading.stale = true;
      // 仅标题变化时，命中的完整地址若未变，无须重查所有窗口。
      const before = hits.get(id), after = match(tab);
      if (
        before?.url !== after?.url || before?.pending !== after?.pending ||
        (querying || !ordinary) && relevant
      ) invalidate();
    }],
    [tabs.onRemoved, removed],
    [tabs.onDetached, removed],
    [tabs.onAttached, attached],
    [tabs.onReplaced, (_, oldId) => attached(oldId)],
  ]);

  async function check(consume, stopped = () => false) {
    for (let attempt = 0; attempt < 3; attempt++) {
      guard();
      if (stopped()) return;
      if (dirty) {
        dirty = false;
        querying = true;
        const snapshot = await tabs.query({ windowType: "normal" });
        querying = false;
        guard();
        hits.clear();
        existing.clear();
        for (const tab of snapshot) {
          const hit = match(tab);
          if (!hit) continue;
          hits.set(tab.id, hit);
          if (hit.url) existing.add(hit.url);
          if (hit.pending) existing.add(hit.pending);
        }
      }
      // 查询期间可能移窗，最后再核实管理页。仅重查快照，绝不重发创建请求。
      const windowId = await currentWindow();
      if (stopped()) return;
      if (!dirty) return consume(existing, windowId);
    }
    fail("tabManageChanged");
  }
  // 创建与回读串行进行。若回读快照返回前已经收到移窗、替换等通知，
  // 即使旧快照里地址仍然相同，也不能用它确认已在本窗口打开。
  async function verify(id, windowId, url, getTab) {
    reading = { id, windowId, url, stale: false };
    try {
      const tab = await getTab(id);
      await currentWindow();
      return reading.stale ? null : tab;
    } finally {
      reading = null;
    }
  }
  return { check, verify, release };
}
