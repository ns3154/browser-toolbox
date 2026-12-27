// SPDX-License-Identifier: GPL-3.0-or-later
// 手工稿只在本次已确认的搜索页与新工作台之间交接，不授予网页采集或附件权限。
const PORT = "BrowserToolbox.tabFullTextDraft.v1";
const MAX_BYTES = 512 * 1024;
const LIFETIME_MS = 30000;
const BLANK = "about:blank";

function sent(entry) {
  return entry.phase === "delivered" || entry.phase === "acknowledging";
}

function matchesTargetIdentity(tab, entry) {
  return tab?.id === entry.tabId && tab.windowId === entry.windowId &&
    tab.incognito === entry.incognito && tab.index === entry.index &&
    tab.pinned === false && tab.discarded === false && !tab.frozen;
}

// 发送前必须在前台。发送后用户可切回结果页，仍只认原文档的回执。
function matchesTarget(tab, entry) {
  return matchesTargetIdentity(tab, entry) && (tab.active === true || sent(entry));
}

function isPendingBlank(tab) {
  return tab.url === "" && tab.pendingUrl === BLANK && tab.status === "loading";
}

// 激活事件可能晚于创建回执或快照。只在身份和首次空白状态均正确时，将单独失焦归为交接取消。
function openingError(tab, entry, allowPending) {
  if (
    entry.target.taken || !matchesTargetIdentity(tab, entry) ||
    (tab.url !== BLANK || tab.pendingUrl) && !(allowPending && isPendingBlank(tab))
  ) return "SOURCE_CHANGED";
  if (tab.active === false || entry.target.lostFocus) return "DRAFT_UNAVAILABLE";
  return tab.active === true ? null : "SOURCE_CHANGED";
}

function matchesDocumentTab(tab, id, url, windowId, incognito) {
  return tab?.id === id && tab.windowId === windowId && tab.incognito === incognito &&
    tab.url === url && !tab.pendingUrl && !tab.discarded && !tab.frozen;
}

export class TabFullTextDraft {
  constructor({ api = chrome, isCurrent, now = Date.now } = {}) {
    this.api = api;
    this.isCurrent = isCurrent;
    this.now = now;
    this.pending = new Set();
    this.targets = new Map();
    // 创建回执可能晚于事件。只暂存各标签的状态标记，移回、切回或取消导航不恢复资格。
    const observe = (tabId, accept = () => false, sourceChanged = true) => {
      for (const entry of this.pending) {
        if (entry.source.tab.id === tabId) {
          if (sourceChanged) this.finish(entry, "SOURCE_CHANGED");
        } else if (entry.tabId === tabId) {
          if (accept(entry, entry.target)) entry.wake?.();
          else this.finish(entry, "DRAFT_UNAVAILABLE");
        } else if (entry.creating) {
          const state = entry.creating.get(tabId) || {};
          if (entry.creating.size >= 256 && !entry.creating.has(tabId)) {
            this.finish(entry, "DRAFT_UNAVAILABLE");
            continue;
          }
          if (!accept(entry, state)) state.taken = true;
          entry.creating.set(tabId, state);
        }
      }
    };
    const invalidateTab = (tabId) => observe(tabId);
    api.tabs?.onRemoved?.addListener(invalidateTab);
    api.tabs?.onDetached?.addListener(invalidateTab);
    api.tabs?.onAttached?.addListener(invalidateTab);
    api.tabs?.onMoved?.addListener(invalidateTab);
    api.tabs?.onReplaced?.addListener((added, removed) => {
      invalidateTab(removed);
      invalidateTab(added);
    });
    api.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
      for (const entry of this.pending) {
        if (entry.windowId !== windowId || sent(entry)) continue;
        if (entry.creating) entry.activated ??= tabId;
        const expected = entry.tabId ?? entry.activated ?? entry.source.tab.id;
        if (tabId !== expected) {
          // 创建前切走的是来源，创建后失去前台的是目标。后者应停止发送并保留原摘录预览。
          const openingTarget = entry.tabId != null || entry.creating != null;
          this.finish(entry, openingTarget ? "DRAFT_UNAVAILABLE" : "SOURCE_CHANGED");
        }
      }
    });
    api.tabs?.onUpdated?.addListener((id, change, tab) => {
      if (!this.pending.size) return;
      const unavailable = change.discarded || change.frozen || tab?.discarded || tab?.frozen;
      observe(
        id,
        (entry, state) => {
          const opening = entry.phase === "opening";
          const expected = opening ? BLANK : this.workspaceUrl();
          // 发出导航后、工作台提交前，浏览器仍可能报告上一张已提交的空白页。
          const leavingBlank = !opening && !entry.documentId && tab?.url === BLANK;
          if (
            unavailable || change.pinned || tab?.pinned ||
            tab?.windowId != null && tab.windowId !== entry.windowId ||
            tab?.incognito != null && tab.incognito !== entry.incognito ||
            tab?.index != null && entry.index != null && tab.index !== entry.index ||
            [change.url, change.pendingUrl, tab?.pendingUrl].some((url) =>
              url && url !== expected
            ) ||
            tab?.url && tab.url !== expected && !leavingBlank ||
            state.complete && change.status === "loading"
          ) return false;
          if (tab?.active === false && !sent(entry)) {
            if (!entry.creating) return false;
            // 回执到达前还不知道目标编号。先记住失焦，切回也不能恢复交接。
            state.lostFocus = true;
          }
          if (change.status === "complete" && tab?.url === expected) state.complete = true;
          return true;
        },
        unavailable || Boolean(change.url || change.pendingUrl || tab?.pendingUrl) ||
          change.status === "loading",
      );
    });
    api.webNavigation?.onBeforeNavigate?.addListener(({ tabId, frameId, url }) => {
      if (frameId !== 0) return;
      observe(tabId, (entry, state) => {
        const expected = entry.phase === "opening" ? BLANK : this.workspaceUrl();
        if (url !== expected || state.started || state.committed || state.complete) return false;
        state.started = true;
        return true;
      });
    });
    api.webNavigation?.onCommitted?.addListener((details) => {
      const { tabId, frameId, url, documentId, documentLifecycle } = details;
      if (frameId !== 0) return;
      observe(tabId, (entry, state) => {
        if (state.committed || documentLifecycle && documentLifecycle !== "active") return false;
        state.committed = true;
        // 只在主动派发导航后接收首个工作台文档，先行到达的同址文档也必须拒绝。
        if (entry.phase === "opening") return url === BLANK;
        if (url !== this.workspaceUrl() || typeof documentId !== "string" || !documentId) {
          return false;
        }
        entry.documentId = documentId;
        void this.deliver(entry);
        return true;
      });
    });
  }

  workspaceUrl() {
    const url = new URL(this.api.runtime.getURL("pages/tools/index.html"));
    url.searchParams.set("tool", "page.markdown");
    url.searchParams.set("source", "fullTextDraft");
    return url.href;
  }

  validSource(sender) {
    return sender?.id === this.api.runtime.id && sender.frameId === 0 &&
      Number.isInteger(sender.tab?.id) && Number.isInteger(sender.tab?.windowId) &&
      typeof sender.tab?.incognito === "boolean" &&
      typeof sender.documentId === "string" && Boolean(sender.documentId) &&
      (!sender.documentLifecycle || sender.documentLifecycle === "active") &&
      sender.url === this.api.runtime.getURL("pages/tab_full_text_search.html");
  }

  async currentDocument(sender, expectedUrl, windowId, incognito) {
    try {
      const tab = await this.api.tabs.get(sender.tab.id);
      if (!matchesDocumentTab(tab, sender.tab.id, expectedUrl, windowId, incognito)) return false;
      const frame = await this.api.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() =>
        null
      );
      // 原生 frame 已返回冲突身份或非活动状态时，不允许其他上下文覆盖该结论。
      if (
        frame && (frame.documentId && frame.documentId !== sender.documentId ||
          frame.url && frame.url !== expectedUrl ||
          frame.documentLifecycle && frame.documentLifecycle !== "active")
      ) return false;
      if (
        frame?.documentId === sender.documentId && frame.url === expectedUrl &&
        (!frame.documentLifecycle || frame.documentLifecycle === "active")
      ) return true;
      if (!this.api.runtime.getContexts) return false;
      const contexts = await this.api.runtime.getContexts({ documentIds: [sender.documentId] });
      return contexts.some((context) =>
        context.documentId === sender.documentId && context.tabId === tab.id &&
        context.frameId === 0 && context.incognito === incognito &&
        context.documentUrl === expectedUrl
      );
    } catch (_) {
      return false;
    }
  }

  async sourceCurrent(entry) {
    if (entry.finished || this.now() >= entry.deadline || typeof this.isCurrent !== "function") {
      return false;
    }
    const current = await this.currentDocument(
      entry.source,
      this.api.runtime.getURL("pages/tab_full_text_search.html"),
      entry.windowId,
      entry.incognito,
    );
    if (!current || entry.finished || this.now() >= entry.deadline) return false;
    try {
      return await this.isCurrent({
            sender: entry.source,
            sessionId: entry.sessionId,
            generation: entry.generation,
            previewId: entry.previewId,
          }) === true && !entry.finished && this.now() < entry.deadline;
    } catch (_) {
      return false;
    }
  }

  async open({ sender, markdown, sessionId, generation, previewId } = {}) {
    if (
      !this.validSource(sender) || typeof markdown !== "string" || !markdown ||
      markdown.length > MAX_BYTES || new TextEncoder().encode(markdown).byteLength > MAX_BYTES ||
      typeof sessionId !== "string" || !sessionId || !Number.isSafeInteger(generation) ||
      typeof previewId !== "string" || !previewId
    ) return { ok: false, code: "INVALID_OPTIONS" };
    if (this.pending.size >= 32) return { ok: false, code: "LIMIT_EXCEEDED" };
    const entry = {
      source: sender,
      markdown,
      sessionId,
      generation,
      previewId,
      windowId: sender.tab.windowId,
      incognito: sender.tab.incognito === true,
      deadline: this.now() + LIFETIME_MS,
      finished: false,
      phase: "opening",
      tabId: null,
      documentId: null,
      port: null,
      hello: false,
    };
    const result = new Promise((resolve) => entry.resolve = resolve);
    this.pending.add(entry);
    entry.timer = setTimeout(() => this.finish(entry, "DRAFT_EXPIRED"), LIFETIME_MS);
    entry.timer?.unref?.();
    // 浏览器回执可能迟到，取消和过期必须能直接结束调用并释放正文。
    void this.openTarget(entry).catch(() =>
      this.finish(entry, entry.incognito ? "INCOGNITO_UNAVAILABLE" : "DRAFT_UNAVAILABLE")
    );
    return await result;
  }

  async openTarget(entry) {
    if (!await this.sourceCurrent(entry) || entry.finished) {
      return this.finish(entry, "SOURCE_CHANGED");
    }
    // 搜索页首次核验期间可能已经切走，端口快照和登记后的激活事件都不能证明仍在前台。
    // 只在创建前要求来源激活。新标签创建后由它接替前台位置。
    const { tab: source, url } = entry.source;
    const current = await this.api.tabs.get(source.id).catch(() => null);
    if (entry.finished) return;
    if (this.now() >= entry.deadline) return this.finish(entry, "DRAFT_EXPIRED");
    if (
      current?.active !== true ||
      !matchesDocumentTab(current, source.id, url, entry.windowId, entry.incognito)
    ) return this.finish(entry, "SOURCE_CHANGED");
    entry.creating = new Map();
    const tab = await this.api.tabs.create({ url: BLANK, active: true, windowId: entry.windowId });
    if (entry.finished) return;
    if (
      !Number.isInteger(tab?.id) || tab.id === entry.source.tab.id || this.targets.has(tab.id) ||
      !Number.isInteger(tab.index) || tab.index < 0 ||
      entry.activated != null && entry.activated !== tab.id
    ) return this.finish(entry, "SOURCE_CHANGED");
    entry.tabId = tab.id;
    entry.index = tab.index;
    entry.target = entry.creating.get(tab.id) || {};
    entry.creating = null;
    const pending = isPendingBlank(tab);
    const initialError = openingError(tab, entry, pending);
    if (initialError) return this.finish(entry, initialError);
    this.targets.set(tab.id, entry);
    while (!entry.finished) {
      if (!await this.sourceCurrent(entry)) {
        return this.finish(
          entry,
          this.now() >= entry.deadline ? "DRAFT_EXPIRED" : "SOURCE_CHANGED",
        );
      }
      if (entry.finished) return;
      // 先登记再读，避免首次提交在 tabs.get 往返期间丢失。每次唤醒都重新核验来源。
      const changed = new Promise((resolve) => entry.wake = resolve);
      const blank = await this.api.tabs.get(tab.id);
      if (entry.finished) return;
      if (this.now() >= entry.deadline) return this.finish(entry, "DRAFT_EXPIRED");
      const error = openingError(blank, entry, pending);
      if (error) return this.finish(entry, error);
      if (blank.url === BLANK && !blank.pendingUrl) {
        entry.wake = null;
        entry.target = {};
        entry.phase = "navigating";
        await this.api.tabs.update(tab.id, { url: this.workspaceUrl() });
        if (entry.finished) return;
        entry.phase = "waiting";
        return this.deliver(entry);
      }
      await changed;
    }
  }

  connect(port) {
    if (port?.name !== PORT) return false;
    const sender = port.sender;
    const entry = this.targets.get(sender?.tab?.id);
    if (
      !entry || entry.finished || entry.port ||
      sender.id !== this.api.runtime.id ||
      sender.frameId !== 0 || sender.url !== this.workspaceUrl() ||
      typeof sender.documentId !== "string" || !sender.documentId ||
      sender.documentLifecycle && sender.documentLifecycle !== "active" ||
      sender.tab.windowId !== entry.windowId || typeof sender.tab.incognito !== "boolean" ||
      sender.tab.incognito !== entry.incognito
    ) {
      port.disconnect();
      return true;
    }
    // 尚未请求工作台导航就出现了同标签的顶层工作台，不能再接管这个标签。
    if (entry.phase === "opening") {
      this.finish(entry, "DRAFT_UNAVAILABLE");
      port.disconnect();
      return true;
    }
    entry.port = port;
    entry.receiver = sender;
    port.onMessage.addListener((message) => {
      if (!message || typeof message !== "object" || entry.finished) return;
      if (message.type === "HELLO" && message.version === 1 && !entry.hello) {
        entry.hello = true;
        void this.deliver(entry);
      } else if (message.type === "ACK" && entry.phase === "delivered") {
        entry.phase = "acknowledging";
        void this.acknowledge(entry);
      } else if (message.type === "REJECT") {
        this.finish(entry, "DRAFT_REJECTED", true);
      } else if (message.type === "UNKNOWN" && entry.phase === "delivered") {
        this.finish(entry, "RESULT_UNKNOWN");
      } else {
        this.finish(entry, "INVALID_OPTIONS");
      }
    });
    port.onDisconnect.addListener(() => this.finish(entry, "DRAFT_UNAVAILABLE"));
    return true;
  }

  async receiverCurrent(entry) {
    return entry.documentId && entry.receiver?.documentId === entry.documentId &&
      await this.currentDocument(
        entry.receiver,
        this.workspaceUrl(),
        entry.windowId,
        entry.incognito,
      );
  }

  async deliveryError(entry) {
    if (!await this.sourceCurrent(entry)) return "SOURCE_CHANGED";
    if (!await this.receiverCurrent(entry)) return "DRAFT_UNAVAILABLE";
    if (!await this.sourceCurrent(entry)) return "SOURCE_CHANGED";
    // 等待来源复核时工作台可能已被移走，不能只依赖端口建立时的窗口快照。
    const tab = await this.api.tabs.get(entry.tabId).catch(() => null);
    if (
      !matchesTarget(tab, entry) || tab.url !== this.workspaceUrl() || tab.pendingUrl
    ) return "DRAFT_UNAVAILABLE";
    return null;
  }

  async deliver(entry) {
    if (entry.finished || entry.phase !== "waiting" || !entry.hello || !entry.documentId) return;
    // 先占用领取状态，重复 HELLO 或导航事件无法并发领取。
    entry.phase = "claiming";
    const error = await this.deliveryError(entry);
    if (error || entry.finished || this.now() >= entry.deadline) {
      this.finish(entry, error || "DRAFT_EXPIRED");
      return;
    }
    const markdown = entry.markdown;
    entry.markdown = null;
    entry.phase = "delivered";
    try {
      entry.port.postMessage({ type: "DRAFT", markdown });
    } catch (_) {
      this.finish(entry, "DRAFT_UNAVAILABLE");
    }
  }

  async acknowledge(entry) {
    const error = await this.deliveryError(entry);
    this.finish(entry, error || (this.now() >= entry.deadline ? "DRAFT_EXPIRED" : null));
  }

  cancelSource(tabId) {
    for (const entry of this.pending) {
      if (entry.source.tab.id === tabId) this.finish(entry, "SOURCE_CHANGED");
    }
  }

  finish(entry, code, definitelyRejected = false) {
    if (entry.finished) return;
    // 已发送正文但未收到可信确认时，不能断言对方未应用，也不能自动重放。
    if (code && !definitelyRejected && sent(entry)) {
      code = "RESULT_UNKNOWN";
    }
    entry.finished = true;
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.creating = null;
    entry.target = null;
    entry.wake?.();
    entry.wake = null;
    entry.markdown = null;
    this.pending.delete(entry);
    if (this.targets.get(entry.tabId) === entry) this.targets.delete(entry.tabId);
    const port = entry.port;
    entry.port = null;
    entry.receiver = null;
    if (port) {
      try {
        port.disconnect();
      } catch (_) { /* 已断开的端口无需再次通知。 */ }
    }
    entry.resolve(code ? { ok: false, code } : { ok: true, code: "OK" });
  }
}
