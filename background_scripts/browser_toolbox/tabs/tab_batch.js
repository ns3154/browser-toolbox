// SPDX-License-Identifier: GPL-3.0-or-later
import {
  batchError, batchRequestError, closing, TAB_BATCH_PORT, validBatchId,
} from "../../../lib/browser_toolbox/tabs/tab_batch.js";
import { createPlan, inventory, mark, normalWindow, publicState, reviewRow } from "./tab_batch_plan.js";
import { advanceBatch, bounded } from "./tab_batch_run.js";

const PATH = "pages/tab_list.html";
const PLAN_TTL = 120_000;
const installations = new WeakMap();
const ticket = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  (byte) => byte.toString(16).padStart(2, "0")).join("");

function accepts(api, sender, kind) {
  return sender?.id === api.runtime.id && sender.frameId === 0 &&
    sender.url === api.runtime.getURL(PATH) && validBatchId(sender.tab?.id) &&
    validBatchId(sender.tab?.windowId) && typeof sender.tab.incognito === "boolean" &&
    (!sender.documentLifecycle || sender.documentLifecycle === "active") &&
    (typeof sender.documentId === "string" && sender.documentId.length > 0 ||
      kind === "firefox" && sender.documentId == null);
}

// 已经发给浏览器的请求可能比端口活得更久。每个隐私环境只留编号和回执状态，
// 不保留任务、管理页或标签快照。最后一个请求解除保护时一并撤掉监听。
function pendingTabs(tabs) {
  const records = new Map();
  const removed = (id) => {
    if (!records.delete(id) || records.size) return;
    tabs.onRemoved.removeListener?.(removed);
    tabs.onReplaced?.removeListener?.(replaced);
  };
  const replaced = (_added, oldId) => removed(oldId);
  return {
    has: (id) => records.has(id),
    seen(id) {
      const record = records.get(id);
      if (record?.response === "accepted") record.wasStillOpen = true;
    },
    begin(id) {
      if (records.has(id)) throw new Error("该标签仍有未决请求");
      if (!records.size) {
        tabs.onRemoved.addListener(removed);
        tabs.onReplaced?.addListener?.(replaced);
      }
      const record = {
        response: "waiting", removed: false,
        release() {
          // 原页消失后的迟到回执不能解除另一笔请求的保护。
          if (records.get(id) === record) removed(id);
        },
      };
      records.set(id, record);
      return record;
    },
  };
}

// 只为当前连接的管理页保留预览、正在执行的清单和最近一次静音回执。
// 断连或后台重启后没有可重建的票据，也没有可以自动继续的队列。
class BatchSession {
  constructor(service, port) {
    this.api = service.api;
    this.kind = service.kind;
    this.locks = service.locks;
    this.timeout = service.timeout;
    this.port = port;
    const { id, windowId, incognito } = port.sender.tab;
    this.source = { id, windowId, incognito, documentId: port.sender.documentId };
    this.pending = service.pending.get(incognito);
    this.cleanup = [];
    this.sequence = 0;
    this.listen(port.onDisconnect, () => this.disconnect());
    this.listen(port.onMessage, (message) => this.receive(message));
    this.observe();
  }

  listen(event, handler) {
    if (!event?.addListener) return;
    event.addListener(handler);
    this.cleanup.push(() => event.removeListener?.(handler));
  }

  disconnect() {
    if (this.closed) return;
    this.closed = true;
    for (const clean of this.cleanup) clean();
    this.cleanup.length = 0;
    this.undo = null;
    this.dropPreview();
    if (this.plan) this.stop(this.plan);
    try { this.port.disconnect(); } catch { /* 对端已经离开。 */ }
  }

  // 扩展页没有可用的 getFrame 时，以浏览器签发的文档、端口和生命周期事件核对。
  async authorized(requireActive = true, requireFocus = false) {
    if (this.closed) return false;
    const { api, source } = this;
    try {
      const [tab, win, contexts] = await Promise.all([
        api.tabs.get(source.id), api.windows.get(source.windowId),
        source.documentId && api.runtime.getContexts
          ? api.runtime.getContexts({ documentIds: [source.documentId] }) : null,
      ]);
      if (this.closed || tab?.id !== source.id || tab.url !== api.runtime.getURL(PATH) ||
          tab.windowId !== source.windowId || tab.incognito !== source.incognito ||
          tab.pendingUrl || tab.status === "loading" || tab.hidden === true ||
          this.kind === "firefox" && tab.hidden !== false ||
          requireActive && tab.active !== true || requireFocus && win?.focused !== true ||
          !normalWindow(win, source.windowId, source.incognito)) return false;
      if (!source.documentId || !api.runtime.getContexts) return true;
      return Array.isArray(contexts) && contexts.length === 1 && contexts.every((context) =>
        context.contextType === "TAB" && context.tabId === source.id && context.frameId === 0 &&
        context.documentUrl === tab.url && context.documentId === source.documentId &&
        context.incognito === source.incognito && context.windowId === source.windowId &&
        (!context.documentLifecycle || context.documentLifecycle === "active")
      );
    } catch {
      return false;
    }
  }

  observe() {
    const { tabs, webNavigation, windows } = this.api;
    // 复核期间未选页也可能离开窗口、隐藏或退组。事件有时只给编号，
    // 派发前再与本次实际计数的成员相交，不让无关窗口的变化影响当前行。
    const membershipChanged = (id) => this.plan?.changedMembers?.add(id);
    const invalidate = (id) => {
      if (id === this.source.id) return this.disconnect();
      const item = this.plan?.watched.get(id);
      if (item) item.invalid = true;
      const undo = this.undo?.items.find((entry) => entry.tabId === id);
      if (undo) undo.invalid = true;
      const row = this.plan?.current;
      if (row?.replacement === id) row.item.invalid = true;
    };
    for (const name of ["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated"]) {
      this.listen(webNavigation?.[name], (event) => {
        if (event.frameId === 0) invalidate(event.tabId);
      });
    }
    this.listen(tabs.onUpdated, (id, changes, tab) => {
      if (tab?.incognito == null || tab.incognito === this.source.incognito) this.pending.seen(id);
      if ("groupId" in changes || "hidden" in changes || "windowId" in changes ||
          "incognito" in changes || tab?.hidden) membershipChanged(id);
      const item = this.plan?.watched.get(id);
      if (changes.status === "loading" || "url" in changes || "pendingUrl" in changes ||
          "incognito" in changes || "cookieStoreId" in changes || "windowId" in changes ||
          "hidden" in changes || tab?.hidden || tab?.pendingUrl || tab?.status === "loading" ||
          item && tab?.url != null && tab.url !== item.url) {
        invalidate(id);
        return;
      }
      if ("mutedInfo" in changes) {
        const undo = this.undo?.items.find((entry) => entry.tabId === id);
        if (undo) undo.muteChanged = true;
        if (item) {
          if (this.plan.current?.item === item) item.muteEvents = (item.muteEvents || 0) + 1;
          else item.muteChanged = true;
        }
      }
      if (item && ["pinned", "groupId", "splitViewId", "active", "audible", "mutedInfo",
        "discarded", "autoDiscardable", "sharingState"]
        .some((key) => key in changes)) item.revision = (item.revision || 0) + 1;
    });
    const leftPage = () => {
      this.dropPreview();
      if (!this.plan || this.plan.action === "move") return;
      this.plan.lostActivity = true;
      this.plan.activityRevision = (this.plan.activityRevision || 0) + 1;
    };
    this.listen(tabs.onActivated, ({ tabId, windowId }) => {
      this.pending.seen(tabId);
      const item = this.plan?.watched.get(tabId);
      if (item) item.revision = (item.revision || 0) + 1;
      if (windowId === this.source.windowId && tabId !== this.source.id) leftPage();
    });
    this.listen(tabs.onMoved, (id) => this.pending.seen(id));
    this.listen(windows.onFocusChanged, (id) => {
      if (id !== this.source.windowId && closing(this.plan?.action)) leftPage();
    });
    this.listen(tabs.onRemoved, (id, info) => {
      membershipChanged(id);
      const row = this.plan?.current || this.plan?.paused;
      if (row?.item.tabId === id && row.removal && !info?.isWindowClosing &&
          info?.windowId === row.item.windowId) {
        row.removal.removed = true;
      } else invalidate(id);
    });
    this.listen(tabs.onReplaced, (added, removed) => {
      membershipChanged(removed);
      const plan = this.plan, row = plan?.current;
      // 只允许本次休眠用确定的一跳替换关系复核结果，不转移后续写入授权。
      if (row?.item.tabId === removed && plan.action === "discard" && row.replacement == null &&
          validBatchId(added) && added !== this.source.id && !plan.watched.has(added)) {
        row.replacement = added;
      } else {
        invalidate(removed);
        invalidate(added);
      }
    });
    const moved = (id, info, detached) => {
      membershipChanged(id);
      const plan = this.plan, row = plan?.current;
      if (plan?.action === "move" && row?.item.tabId === id) {
        if (detached && !row.detached && info?.oldWindowId === row.item.windowId) {
          row.detached = true;
          return;
        }
        if (!detached && row.attached == null && validBatchId(info?.newWindowId) &&
            (plan.targetWindowId === "new" || plan.targetWindowId === info.newWindowId)) {
          row.attached = info.newWindowId;
          return;
        }
      }
      invalidate(id);
    };
    this.listen(tabs.onDetached, (id, info) => moved(id, info, true));
    this.listen(tabs.onAttached, (id, info) => moved(id, info, false));
    this.listen(windows.onRemoved, (id) => {
      if (id === this.source.windowId) return this.disconnect();
      if (this.plan?.targetWindowId === id) this.plan.targetGone = true;
      for (const item of this.plan?.watched.values() || []) {
        if (item.windowId === id) item.invalid = true;
      }
    });
  }

  send(message) {
    if (this.closed) return;
    try { this.port.postMessage(message); } catch { this.disconnect(); }
  }

  progress(plan) {
    this.send({ type: "progress", state: publicState(plan, this.undo) });
  }

  async receive(message) {
    const requestId = message?.requestId;
    if (!validBatchId(requestId) || requestId <= this.sequence) {
      this.send({ requestId, result: batchError("expired") });
      return;
    }
    this.sequence = requestId;
    let result;
    try {
      result = await this.handle(message);
    } catch {
      result = batchError("unavailable");
    }
    this.send({ requestId, result });
  }

  dropPreview() {
    if (this.plan?.phase !== "preview") return;
    clearTimeout(this.plan.timer);
    this.plan = null;
  }

  async preview(message) {
    this.dropPreview();
    const error = batchRequestError(message);
    if (error) return batchError(error);
    const { incognito } = this.source;
    const plan = this.plan = createPlan({ ...message, incognito }, ticket());
    plan.expires = Date.now() + PLAN_TTL;
    plan.timer = setTimeout(() => {
      if (this.plan === plan) this.dropPreview();
    }, PLAN_TTL);
    plan.timer?.unref?.();
    const [allowed, catalog] = await bounded(Promise.all([
      this.authorized(), inventory(this),
    ]), this.timeout.read);
    if (this.plan !== plan) return batchError("expired");
    if (!allowed || plan.targetGone || plan.action === "move" &&
        plan.targetWindowId !== "new" && !catalog.normal.has(plan.targetWindowId)) {
      this.dropPreview();
      return batchError(allowed ? "target" : "changed");
    }
    for (const row of plan.rows) {
      reviewRow(plan, row, catalog, catalog.byId.get(row.item.tabId), this);
    }
    plan.ready = plan.rows.some((row) => row.status === "ready");
    return publicState(plan, this.undo);
  }

  handle(message) {
    const { type, token } = message;
    let plan = this.plan;
    if (plan && plan.phase !== "preview") {
      if (token !== plan.token) return batchError("busy");
      if (type === "stop") return this.stop(plan);
      if (plan.phase !== "paused" || !["recheck", "skip"].includes(type)) return batchError("busy");
      return this.advance(plan, type);
    }
    if (type === "preview") return this.preview(message);
    if (type === "cancel") {
      this.dropPreview();
      return { ok: true };
    }
    if (type === "undo") {
      if (!this.undo || token !== this.undo.token) return batchError("undo");
      this.dropPreview();
      plan = createPlan({ action: "undo", items: this.undo.items, incognito: this.source.incognito }, token);
    } else if (type === "start") {
      if (!plan?.ready || plan.token !== token || Date.now() >= plan.expires) return batchError("expired");
      this.dropPreview();
    } else return batchError("expired");

    // 在首个 await 前抢占同一隐私环境的写锁，冲突立即拒绝，暂停期间继续持锁。
    if (this.locks.has(plan.incognito)) return batchError("busy");
    this.locks.set(plan.incognito, plan);
    plan.undoToken = ticket();
    this.plan = plan;
    if (type === "undo") this.undo = null;
    return this.advance(plan, type);
  }

  advance(plan, type) {
    plan.phase = "running";
    plan.running = advanceBatch(this, plan, type).catch(() => {
      if (plan.current) mark(plan.current, "unconfirmed", "unconfirmed");
      plan.stopped = true;
      plan.stopReason = "unavailable";
    }).then(() => {
      if (!plan.stopped && plan.paused) {
        plan.phase = "paused";
        return publicState(plan, this.undo);
      }
      return this.finish(plan);
    });
    return plan.running;
  }

  stop(plan) {
    plan.stopped = true;
    return plan.phase === "paused" ? this.finish(plan) : plan.running;
  }

  finish(plan) {
    plan.phase = "done";
    plan.paused = null;
    for (const row of plan.rows) {
      if (row.status === "ready") mark(row, "unexecuted", plan.stopReason || "stopped");
      if (row.status !== "satisfied") continue;
      // 预览时已满足不代表收尾时仍然满足。未完成复核的行保留在原选择中。
      if (row.item.invalid || row.checked && row.checkedRevision !== row.item.revision) {
        mark(row, "invalid", "changed");
      } else if (!row.checked) mark(row, "unexecuted", plan.stopReason || "stopped");
    }
    if (this.locks.get(plan.incognito) === plan) this.locks.delete(plan.incognito);
    if (this.plan === plan) this.plan = null;
    return publicState(plan, this.undo);
  }
}

export function registerTabBatch(api, options = {}) {
  if (installations.has(api)) return installations.get(api);
  const service = {
    api, locks: new Map(),
    pending: new Map([[false, pendingTabs(api.tabs)], [true, pendingTabs(api.tabs)]]),
    kind: api.runtime.getURL("").startsWith("moz-extension:") ? "firefox" : "chromium",
    timeout: { read: 5000, write: 5000, close: 1500, ...options.timeout },
  };
  const connect = (port) => {
    if (port?.name !== TAB_BATCH_PORT) return;
    if (!accepts(api, port.sender, service.kind) || !api.tabs?.onUpdated?.addListener ||
        !api.tabs?.onRemoved?.addListener || !api.tabs?.onDetached?.addListener ||
        !api.tabs?.onActivated?.addListener || !api.windows?.onRemoved?.addListener) {
      port.disconnect();
      return;
    }
    new BatchSession(service, port);
  };
  api.runtime.onConnect.addListener(connect);
  installations.set(api, connect);
  return connect;
}

if (globalThis.chrome?.runtime?.onConnect?.addListener && globalThis.chrome.runtime.getURL) {
  registerTabBatch(globalThis.chrome);
}
