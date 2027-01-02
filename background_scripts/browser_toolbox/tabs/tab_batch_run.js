// SPDX-License-Identifier: GPL-3.0-or-later
import { closing, muting, validBatchId } from "../../../lib/browser_toolbox/tabs/tab_batch.js";
import {
  desiredState, inventory, mark, matchesTab, muteStamp, normalWindow, reviewRow, satisfied,
} from "./tab_batch_plan.js";

export async function bounded(operation, ms) {
  let timer;
  try {
    return await Promise.race([
      operation, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function stop(plan, reason) {
  plan.stopped = true;
  plan.stopReason = reason;
}

async function inspect(session, plan, row) {
  const { api } = session, { item } = row;
  const windows = new Set([item.windowId, ...row.keep.map((entry) => entry.windowId)]);
  if (validBatchId(plan.targetWindowId)) windows.add(plan.targetWindowId);
  const needsCounts = closing(plan.action) || plan.action === "move";
  const [allowed, tab, data] = await Promise.all([
    session.authorized(plan.action !== "move" || !plan.hasMoved),
    api.tabs.get(item.tabId).catch(() => null),
    needsCounts ? inventory(session, windows.size > 4 ? null : [...windows]) :
      api.windows.get(item.windowId).catch(() => null),
  ]);
  if (!allowed || plan.lostActivity) return stop(plan, "changed");
  if (plan.targetGone || validBatchId(plan.targetWindowId) && !data.normal.has(plan.targetWindowId)) {
    return stop(plan, "target");
  }
  if (!needsCounts) {
    const normal = new Set();
    if (normalWindow(data, item.windowId, plan.incognito)) normal.add(item.windowId);
    return { tab, catalog: { normal, byId: new Map([[item.tabId, tab]]), counts: new Map(), groups: new Map() } };
  }
  return { tab, catalog: data };
}

async function readTab(session, id) {
  return await bounded(session.api.tabs.get(id), session.timeout.read).catch(() => null);
}

async function verifyClose(session, plan, row) {
  const { item, removal } = row;
  const current = await readTab(session, item.tabId);
  if (removal.response === "rejected" && matchesTab(item, current, session.kind)) {
    mark(row, "failed", "refused");
  } else {
    if (current && removal.response === "accepted") removal.wasStillOpen = true;
    // 移除事件、接口回执、实际不存在三者须一致。已确认仍在后再由外部关闭不记功。
    if (!current && !item.invalid && removal.response === "accepted" &&
        removal.removed && !removal.wasStillOpen) {
      const remaining = await bounded(session.api.tabs.query({ windowId: item.windowId }),
        session.timeout.read).catch(() => null);
      if (Array.isArray(remaining) && remaining.some((tab) => tab.id === item.tabId)) {
        removal.wasStillOpen = true;
      } else if (!item.invalid && !removal.wasStillOpen && Array.isArray(remaining)) {
        mark(row, "success");
        return;
      }
    }
    mark(row, "unconfirmed", "pending");
  }
  // 未决项只可复查、跳过或终止，不在后台轮询，也绝不重发 remove。
  plan.paused = row;
}

async function closeTab(session, plan, row) {
  // 先登记再发出请求，以免漏掉同步移除事件。超时只结束等待，绝不撤销保护。
  const removal = row.removal = session.pending.begin(row.item.tabId);
  let pending;
  const refused = () => {
    removal.response = "rejected";
    removal.release();
  };
  try {
    pending = Promise.resolve(session.api.tabs.remove(row.item.tabId)).then(
      () => { removal.response = "accepted"; },
      refused,
    );
  } catch {
    refused();
  }
  await bounded(pending, session.timeout.close).catch(() => {});
  await verifyClose(session, plan, row);
}

function write(session, plan, item) {
  const { api } = session, { action, targetWindowId } = plan;
  if (action === "discard") return api.tabs.discard(item.tabId);
  if (action === "move") {
    if (targetWindowId === "new") {
      const options = { tabId: item.tabId, incognito: plan.incognito, type: "normal" };
      if (session.kind === "chromium") options.focused = false;
      return api.windows.create(options);
    }
    return api.tabs.move(item.tabId, { windowId: targetWindowId, index: -1 });
  }
  const property = muting(action) ? "muted" : "pinned";
  return api.tabs.update(item.tabId, { [property]: desiredState(action, item) });
}

async function movedToTarget(session, plan, row, tab, response) {
  const { item } = row, { api } = session;
  const created = plan.targetWindowId === "new";
  if (created) {
    if (!normalWindow(response, response?.id, plan.incognito) || response.id === item.windowId) return false;
    plan.targetWindowId = response.id;
  }
  const destination = plan.targetWindowId;
  if (row.attached != null && row.attached !== destination ||
      !matchesTab(item, tab, session.kind, { windowId: destination })) return false;
  const [win, tabs] = await bounded(Promise.all([
    api.windows.get(destination), api.tabs.query({ windowId: destination }),
  ]), session.timeout.read);
  if (!normalWindow(win, destination, plan.incognito) || plan.targetGone || item.invalid ||
      !matchesTab(item, tabs.find((entry) => entry.id === item.tabId), session.kind,
        { windowId: destination })) return false;
  if (created && tabs.length !== 1) return false;
  if (tabs.some((other) => other.index > tab.index)) return false;
  plan.hasMoved = true;
  return true;
}

function rememberMute(session, plan, row, tab) {
  const { item } = row, info = tab.mutedInfo;
  // 本批首次达到目标就作废上批令牌，即使本次已被用户接管、没有可撤销项。
  if (session.undo?.token !== plan.undoToken) session.undo = null;
  if (session.closed || item.muteEvents > 1 || info.reason && info.reason !== "extension" ||
      info.extensionId && info.extensionId !== session.api.runtime.id) return false;
  session.undo ??= { token: plan.undoToken, items: [] };
  session.undo.items.push({
    ...item, muteChanged: false, muteEvents: 0, restoreMuted: !info.muted, muteStamp: muteStamp(tab),
  });
  return true;
}

async function changeTab(session, plan, row) {
  const { action } = plan, { item } = row;
  let rejected = false, response;
  // 尚未返回的移窗同样可能稍后搬走来源窗的保底页。
  const moving = action === "move" ? session.pending.begin(item.tabId) : null;
  try {
    let pending = Promise.resolve(write(session, plan, item)).catch(() => { rejected = true; });
    if (moving) pending = pending.finally(moving.release);
    response = await bounded(pending, session.timeout.write).catch(() => {
      stop(plan, "unconfirmed");
    });
  } catch {
    moving?.release();
    rejected = true;
  }
  if (plan.stopReason === "unconfirmed") return mark(row, "unconfirmed", "unconfirmed");

  // 无返回值时只回查原 ID。新 ID 必须同时匹配返回值和本次操作期间的替换事件。
  const id = action === "discard" && validBatchId(response?.id) ? response.id : item.tabId;
  const tab = await readTab(session, id);
  const unchanged = matchesTab(item, tab, session.kind);
  if (rejected) {
    if (action === "move" && (plan.targetWindowId === "new" || !unchanged)) stop(plan, "target");
    if (unchanged && !satisfied(plan, item, tab)) return mark(row, "failed", "refused");
    return mark(row, "unconfirmed", "unconfirmed");
  }
  if (action === "move") {
    if (!await movedToTarget(session, plan, row, tab, response).catch(() => false)) {
      stop(plan, "target");
      return mark(row, "unconfirmed", "target");
    }
  } else {
    const replacement = id !== item.tabId;
    if (replacement && row.replacement !== id || !replacement && row.replacement != null ||
        !matchesTab(item, tab, session.kind, { id }) || !satisfied(plan, item, tab)) {
      return mark(row, "unconfirmed", "unconfirmed");
    }
    if (muting(action) && action !== "undo" && !rememberMute(session, plan, row, tab)) {
      return mark(row, "unconfirmed", "unconfirmed");
    }
  }
  mark(row, "success");
}

export async function advanceBatch(session, plan, type) {
  session.progress(plan);
  if (plan.paused) {
    // 离开提示可能激活目标页。切回管理页这件事本身不解除暂停，必须再次收到
    // “跳过”或“复查”，且核实当前文档、活动页和窗口焦点直到本次检查结束都没变。
    const revision = plan.activityRevision;
    const returned = await bounded(session.authorized(true, true), session.timeout.read)
      .catch(() => false);
    if (!returned || plan.stopped || revision !== plan.activityRevision) return;
    plan.lostActivity = false;
    const row = plan.paused;
    plan.paused = null;
    if (type === "recheck") {
      plan.current = row;
      await verifyClose(session, plan, row);
      plan.current = null;
      if (plan.paused) return;
    }
  }
  for (const row of plan.rows) {
    if (plan.stopped || session.closed) break;
    if (row.status !== "ready" && row.status !== "satisfied" || row.checked) continue;
    if (row.item.invalid || row.keep.some((kept) => kept.invalid)) {
      mark(row, "invalid", row.item.invalid ? "changed" : "keep");
      continue;
    }
    const revision = row.item.revision;
    // 每次异步复核单独记录成员变动。上一行成功造成的移除不影响下一行的新快照。
    const changed = closing(plan.action) || plan.action === "move" ? new Set() : null;
    plan.changedMembers = changed;
    const data = await bounded(inspect(session, plan, row), session.timeout.read);
    plan.changedMembers = null;
    if (!data || plan.stopped || session.closed) break;
    if (plan.lostActivity || plan.targetGone) return stop(plan, plan.targetGone ? "target" : "changed");
    row.checked = true;
    row.checkedRevision = revision;
    reviewRow(plan, row, data.catalog, data.tab, session);
    if (row.status !== "ready") continue;
    const staleCount = changed?.size && [...changed].some((id) =>
      data.catalog.byId.get(id)?.windowId === row.item.windowId);
    if (staleCount || revision !== row.item.revision || muting(plan.action) && row.item.muteChanged) {
      mark(row, "invalid", "changed");
      continue;
    }
    // 从最后一次资格判断到发出写入不再让出事件循环，避免复核与调用间插入另一项。
    plan.current = row;
    if (closing(plan.action)) await closeTab(session, plan, row);
    else await changeTab(session, plan, row);
    plan.current = null;
    if (closing(plan.action) && plan.lostActivity && plan.rows.some((entry) => entry.status === "ready")) {
      plan.paused = row;
    }
    if (plan.paused) return;
    session.progress(plan);
  }
}
