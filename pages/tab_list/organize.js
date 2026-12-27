// SPDX-License-Identifier: GPL-3.0-or-later
import { batchProtection, createTabBatchClient, TAB_BATCH_LIMIT } from "./batch_client.js";
import { snapshot } from "./model.js";
import {
  bulkCloseRows, canRestoreRecent, chooseDuplicate, countRows, displayRows, duplicateRequest, duplicateReview, previewStamp,
  windowSummaries,
} from "./organize_model.js";
import { createOrganizeView } from "./organize_view.js";

export function createOrganizer(options) {
  const { api, generation, message, state, refresh, finish, organize, locateSource,
    createClient = createTabBatchClient } = options;
  const view = createOrganizeView(options);
  const { dialog, cancel, confirm, skip, undo } = view;
  let current = null;
  const client = createClient(api, {
    generation, originId: () => state().originId,
    onProgress(result) {
      if (current?.phase !== "running" || !result?.ok) return;
      current.progress = result;
      view.progress(current, result);
    },
  });

  function close() {
    if (current?.phase === "checking" || current?.phase === "preview") client.cancel();
    current = null;
    view.close();
    undo.hidden = !client.canUndo;
  }

  function reset() {
    current = null;
    client.disconnect();
    view.close();
    undo.hidden = true;
  }

  function error(task, key = "tabBatchReasonUnavailable") {
    if (current !== task) return;
    if (task.phase === "checking" || task.phase === "preview") client.cancel();
    current = { phase: "error", action: task.action, previousUnconfirmed: task.previousUnconfirmed };
    view.error(current, key);
  }

  // 冲突标题不能写入快照。只撤销 previewStamp 依赖该标题的检查或预览，移动会列出所有候选窗口的活动页。
  function invalidatePreviewTitle(id) {
    const task = current;
    if (!Number.isInteger(id) || !task || (task.phase !== "checking" && task.phase !== "preview")) return;
    if (task.items.some((item) => !item.invalid && item.tabId === id) ||
        task.action === "move" && [...windowSummaries(state()).values()].some(({ active }) => active?.id === id)) {
      error(task, "commandCenterScopeChanged");
    }
  }

  // 预览时来源失效就废弃整次授权。执行后原生事件会移动或删除行，此时只刷新可安全展示的结果。
  function sync() {
    const task = current;
    if (!task) return;
    if (task.phase === "checking" || task.phase === "preview") {
      if (!task.stamp || task.stamp !== previewStamp(task, state(), generation)) {
        error(task, "commandCenterScopeChanged");
      }
    } else if (task.phase === "paused" || task.phase === "done") view.redact(task);
  }

  async function checked(task) {
    if (!await refresh() || current !== task) {
      if (current === task) error(task, "tabManageContextUnavailable");
      return false;
    }
    sync();
    return current === task;
  }

  async function preview(task, focus, direct = false) {
    task.phase = "checking";
    task.plan = null;
    view.checking(task);
    try {
      if (!await checked(task)) return;
      const request = task.review ? duplicateRequest(task.review) :
        { items: task.items.filter((item) => !task.omit.has(item.tabId)) };
      if (!request) { error(task, "tabBatchReasonKeep"); return; }
      const count = request.items.length;
      if (task.items.length > TAB_BATCH_LIMIT && !task.review) { error(task, "tabBatchReasonLimit"); return; }
      let rows = [];
      if (count > 0 && count <= TAB_BATCH_LIMIT) {
        const plan = await client.preview(task.action, request.items, {
          keep: request.keep, includeIds: [...task.include], targetWindowId: task.targetWindowId,
        });
        if (current !== task) return;
        sync();
        if (current !== task) return;
        if (!plan?.ok) { error(task, plan?.reasonKey); return; }
        if (plan.phase !== "preview" || plan.action !== task.action || plan.rows?.length !== count ||
            plan.rows.some((row, i) => row.tabId !== request.items[i].tabId)) {
          error(task); return;
        }
        task.plan = plan;
        rows = plan.rows;
      } else {
        client.cancel();
        if (count) rows = request.items.map(({ tabId }) => ({ tabId, status: "ready" }));
      }
      task.phase = "preview";
      task.rows = displayRows(task, rows);
      task.counts = countRows(task.rows);
      task.overLimit = count > TAB_BATCH_LIMIT;
      // 普通静音直接执行。有失效或受保护项时先让用户核对，失败项的重试也必须明确确认。
      if (direct && ["mute", "unmute"].includes(task.action) && task.counts.ready &&
          !task.counts.invalid && !task.counts.protected) {
        await run(task, "start");
      } else view.preview(task, focus);
    } catch (_) { error(task); }
  }

  function open(action, items, all = false, retry = null) {
    if (current || !state().context) return;
    const initial = state();
    const task = {
      action, owner: initial.context, all, items: items.map((item) => ({ ...item })),
      include: new Set(), omit: new Set(), serial: 0, phase: "checking",
      view: initial.view, previousUnconfirmed: retry?.previousUnconfirmed,
      targetWindowId: retry?.targetWindowId ?? "new",
    };
    current = task;
    if (action === "more") {
      task.phase = "menu";
      view.menu(task);
      return;
    }
    if (action === "undo") return run(task, "undo");
    if (action === "closeDuplicates") {
      task.review = retry?.review || duplicateReview(initial, generation, batchProtection);
      task.items = task.review.groups.flatMap((group) => group.members);
    } else if (action === "close") {
      task.bulk = bulkCloseRows(task.items, initial, batchProtection);
      task.omit = new Set(task.bulk.keys());
    }
    task.byId = new Map(task.items.map((item) => [item.tabId, item]));
    task.stamp = previewStamp(task, initial, generation);
    if (!task.items.length || !task.stamp) { error(task, "tabManageChanged"); return; }
    return preview(task, null, !retry);
  }

  // 先锁住确认按钮，再做最后一次实时范围检查。停止优先于旧的回执，任何路径都不会重发写请求。
  async function run(task, method) {
    if (task !== current) return;
    const serial = ++task.serial;
    try {
      if (method === "start") {
        if (!task.plan || !task.counts.ready || task.phase !== "preview") return;
        task.phase = "checking";
        view.checking(task);
        if (!await checked(task)) return;
      }
      task.phase = "running";
      task.stopping = method === "stop";
      view.progress(task, task.progress);
      const result = await client[method](method === "start" ? task.plan : undefined);
      if (current !== task || serial !== task.serial) return;
      if (!result?.ok || !["paused", "done"].includes(result.phase)) {
        error(task, result?.reasonKey); return;
      }
      task.phase = result.phase;
      task.progress = result;
      task.rows = displayRows(task, result.rows);
      task.counts = countRows(task.rows);
      if (task.action === "undo") {
        // 撤销由后台持有原始身份。仅为已核实恢复的页取当前展示信息，不缓存上一批的标题和网址。
        task.byId = new Map();
        const { tabsById } = state();
        for (const { tabId, status } of result.rows) {
          const tab = tabsById.get(tabId);
          if (tab && (status === "success" || status === "satisfied")) {
            task.byId.set(tabId, snapshot(tab, generation(tabId)));
          }
        }
      }
      task.plan = null;
      if (task.phase === "done" && task.action !== "undo") finish(task.items, result.rows);
      if (current === task) view.result(task, client.canUndo);
    } catch (_) { if (serial === task.serial) error(task); }
  }

  function retryFailed(task) {
    if (task.owner !== state().context || task.action === "close" && task.view !== state().view) {
      error(task, "commandCenterScopeChanged"); return;
    }
    // 只认后台明确失败的回执。未决请求可能稍后生效，仅沿用风险提示，不沿用写入授权。
    const failed = new Set(task.progress.rows.filter((row) => row.status === "failed").map((row) => row.tabId));
    const items = task.items.filter((item) => failed.has(item.tabId));
    if (!items.length || task.action === "undo") return;
    const retry = {
      targetWindowId: task.progress.targetWindowId ?? task.targetWindowId,
      previousUnconfirmed: task.previousUnconfirmed || Boolean(task.counts.unconfirmed),
    };
    if (task.review) {
      // 失败复查仍以原组和原保留项为准。不得通过重新推荐把保留页变成待关页。
      const { groups, kept, locked } = task.review;
      retry.review = {
        groups: groups.filter((group) => group.members.some((item) => failed.has(item.tabId)))
          .map((group) => ({ ...group, members: group.members.filter((item) =>
            failed.has(item.tabId) || kept.has(item.tabId)) })),
        kept: new Set(kept), locked: new Map(locked), fixed: new Set(kept),
      };
    }
    close();
    void open(task.action, items, task.all, retry);
  }

  async function restoreRecent(task, button) {
    if (task.restoreRequested || !canRestoreRecent(task, state()) || !dialog.open) return;
    // 最近关闭项由浏览器决定。先消耗这次点击，防止双击恢复另一个标签或窗口。
    task.restoreRequested = true;
    button.disabled = true;
    const owner = task.owner;
    try {
      const win = await api.windows.get(owner.windowId);
      const tab = await api.tabs.getCurrent();
      const live = state();
      const page = dialog.ownerDocument.defaultView;
      const url = api.runtime.getURL("pages/tab_list.html");
      if (task !== current || !dialog.open || !button.isConnected) return;
      if (!canRestoreRecent(task, live) || !page || page.top !== page || page.location.href !== url ||
          win?.id !== owner.windowId || win.type !== "normal" || win.incognito !== false || win.focused !== true ||
          tab?.id !== owner.tabId || tab.windowId !== owner.windowId || tab.incognito !== false ||
          tab.url !== url || tab.pendingUrl || tab.status === "loading" || tab.active !== true ||
          tab.hidden === true || live.browserKind !== "chromium" && tab.hidden !== false) {
        view.note.textContent = message("tabOrganizeRestoreFailed");
        return;
      }
      await api.sessions.restore(null);
      if (task === current) view.note.textContent = message("tabOrganizeRestoreRequested");
    } catch (_) {
      if (task === current) view.note.textContent = message("tabOrganizeRestoreFailed");
    }
  }

  function dismiss() {
    const task = current;
    if (!task) return;
    if (task.phase === "running" || task.phase === "paused") {
      if (!task.stopping) void run(task, "stop");
    } else close();
  }
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); dismiss(); });
  cancel.addEventListener("click", dismiss);
  view.dismiss.addEventListener("click", dismiss);
  skip.addEventListener("click", () => {
    if (current?.phase === "paused") void run(current, "skip");
  });
  confirm.addEventListener("click", () => {
    const task = current;
    if (!task || confirm.disabled) return;
    if (task.phase === "preview") void run(task, "start");
    else if (task.phase === "paused") void run(task, "recheck");
    else if (task.phase === "done" && ["mute", "unmute"].includes(task.action) && client.canUndo) {
      close(); void open("undo", []);
    }
  });
  dialog.addEventListener("change", (event) => {
    const input = event.target, task = current;
    if (task?.phase !== "preview") return;
    if (task.action === "move" && input.name === "organize-window") {
      task.targetWindowId = input.value === "new" ? "new" : Number(input.value);
      void preview(task, '[name="organize-window"]:checked');
    } else if (task.action === "close" && input.dataset.closeId) {
      const id = Number(input.dataset.closeId);
      const row = task.rows.find((row) => row.tabId === id);
      if (!row || (!row.canInclude && !["ready", "kept"].includes(row.status))) return;
      if (input.checked) {
        task.omit.delete(id);
        if (row.canInclude) task.include.add(id);
      } else {
        task.include.delete(id);
        if (task.bulk.has(id) || !row.canInclude && !row.included) task.omit.add(id);
      }
      void preview(task, '[data-close-id="' + id + '"]');
    }
  });
  dialog.addEventListener("click", async (event) => {
    const button = event.target.closest("button"), task = current;
    if (!button || button.disabled || !task) return;
    const { batchAction, locateId, keepId, removeId } = button.dataset;
    if (task.phase === "menu" && batchAction) {
      close(); void organize(batchAction);
    } else if (task.phase === "done" && button.id === "organize-retry") retryFailed(task);
    else if (task.phase === "done" && button.id === "organize-restore") {
      if (event.isTrusted) await restoreRecent(task, button);
    } else if (locateId && task.byId?.has(Number(locateId))) {
      try { await locateSource(task.byId.get(Number(locateId))); }
      catch (_) { if (task === current) view.note.textContent = message("tabManageChanged"); }
    } else if (task.phase === "preview" && task.review && (keepId || removeId)) {
      const id = Number(keepId || removeId);
      if (task.review.fixed?.has(id) || !chooseDuplicate(task.review, id, Boolean(keepId))) {
        view.note.textContent = message("tabOrganizeLastKeep"); return;
      }
      void preview(task, '[data-' + (keepId ? "keep" : "remove") + '-id="' + id + '"]');
    }
  });
  return { open, reset, sync, invalidatePreviewTitle, busy: () => Boolean(current) };
}
