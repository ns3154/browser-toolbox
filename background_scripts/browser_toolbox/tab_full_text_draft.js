// SPDX-License-Identifier: GPL-3.0-or-later
// 手工稿只在本次已确认的搜索页与新工作台之间交接，不授予网页采集或附件权限。
const PORT = "BrowserToolbox.tabFullTextDraft.v1";
const MAX_BYTES = 512 * 1024;
const LIFETIME_MS = 30000;

export class TabFullTextDraft {
  constructor({ api = chrome, isCurrent, now = Date.now } = {}) {
    this.api = api;
    this.isCurrent = isCurrent;
    this.now = now;
    this.pending = new Set();
    this.targets = new Map();
    api.tabs?.onRemoved?.addListener((tabId) => {
      for (const entry of this.pending) {
        if (entry.source.tab.id === tabId) this.finish(entry, "SOURCE_CHANGED");
        else if (entry.tabId === tabId) this.finish(entry, "DRAFT_UNAVAILABLE");
      }
    });
    api.webNavigation?.onCommitted?.addListener((details) => {
      if (details.frameId !== 0) return;
      for (const entry of this.pending) {
        if (
          entry.source.tab.id === details.tabId && details.documentId !== entry.source.documentId
        ) {
          this.finish(entry, "SOURCE_CHANGED");
          continue;
        }
        if (entry.tabId !== details.tabId) continue;
        // 新标签先打开空白页，只有首个目标文档可领取；刷新或换页撤销。
        if (!entry.documentId && details.url === "about:blank") continue;
        if (
          !entry.documentId && details.url === this.workspaceUrl() &&
          typeof details.documentId === "string" && details.documentId
        ) {
          entry.documentId = details.documentId;
          void this.deliver(entry);
        } else {
          this.finish(entry, entry.incognito ? "INCOGNITO_UNAVAILABLE" : "DRAFT_UNAVAILABLE");
        }
      }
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
      if (
        !tab || tab.windowId !== windowId || typeof tab.incognito !== "boolean" ||
        tab.incognito !== incognito ||
        tab.url !== expectedUrl
      ) return false;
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
    if (!await this.sourceCurrent(entry)) {
      this.finish(entry, "SOURCE_CHANGED");
      return result;
    }
    try {
      const tab = await this.api.tabs.create({
        url: "about:blank",
        active: true,
        windowId: entry.windowId,
      });
      if (entry.finished) return result;
      if (
        !Number.isInteger(tab?.id) || tab.windowId !== entry.windowId ||
        typeof tab.incognito !== "boolean" || tab.incognito !== entry.incognito
      ) {
        this.finish(entry, "SOURCE_CHANGED");
        return result;
      }
      entry.tabId = tab.id;
      this.targets.set(tab.id, entry);
      if (!await this.sourceCurrent(entry)) {
        this.finish(entry, "SOURCE_CHANGED");
        return result;
      }
      const blank = await this.api.tabs.get(tab.id).catch(() => null);
      if (
        entry.finished || this.now() >= entry.deadline || !blank || blank.id !== tab.id ||
        blank.windowId !== entry.windowId || typeof blank.incognito !== "boolean" ||
        blank.incognito !== entry.incognito ||
        blank.url !== "about:blank" || blank.pendingUrl && blank.pendingUrl !== "about:blank"
      ) {
        this.finish(entry, "SOURCE_CHANGED");
        return result;
      }
      entry.phase = "waiting";
      await this.api.tabs.update(tab.id, { url: this.workspaceUrl() });
    } catch (_) {
      this.finish(entry, entry.incognito ? "INCOGNITO_UNAVAILABLE" : "DRAFT_UNAVAILABLE");
    }
    return result;
  }

  connect(port) {
    if (port?.name !== PORT) return false;
    const sender = port.sender;
    const entry = this.targets.get(sender?.tab?.id);
    if (
      !entry || entry.finished || entry.port || sender.id !== this.api.runtime.id ||
      sender.frameId !== 0 || sender.url !== this.workspaceUrl() ||
      typeof sender.documentId !== "string" || !sender.documentId ||
      sender.documentLifecycle && sender.documentLifecycle !== "active" ||
      sender.tab.windowId !== entry.windowId || typeof sender.tab.incognito !== "boolean" ||
      sender.tab.incognito !== entry.incognito
    ) {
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

  async deliver(entry) {
    if (entry.finished || entry.phase !== "waiting" || !entry.hello || !entry.documentId) return;
    // 先占用领取状态，重复 HELLO 或导航事件无法并发领取。
    entry.phase = "claiming";
    if (!await this.sourceCurrent(entry)) {
      this.finish(entry, "SOURCE_CHANGED");
      return;
    }
    if (!await this.receiverCurrent(entry)) {
      this.finish(entry, "DRAFT_UNAVAILABLE");
      return;
    }
    if (!await this.sourceCurrent(entry) || entry.finished || this.now() >= entry.deadline) {
      this.finish(entry, "SOURCE_CHANGED");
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
    if (
      !await this.sourceCurrent(entry) || !await this.receiverCurrent(entry) ||
      !await this.sourceCurrent(entry) || entry.finished || this.now() >= entry.deadline
    ) {
      this.finish(entry, "SOURCE_CHANGED");
      return;
    }
    this.finish(entry, null);
  }

  cancelSource(tabId) {
    for (const entry of this.pending) {
      if (entry.source.tab.id === tabId) this.finish(entry, "SOURCE_CHANGED");
    }
  }

  finish(entry, code, definitelyRejected = false) {
    if (entry.finished) return;
    // 已发送正文但未收到可信确认时，不能断言对方未应用，也不能自动重放。
    if (code && !definitelyRejected && ["delivered", "acknowledging"].includes(entry.phase)) {
      code = "RESULT_UNKNOWN";
    }
    entry.finished = true;
    clearTimeout(entry.timer);
    entry.markdown = null;
    this.pending.delete(entry);
    if (this.targets.get(entry.tabId) === entry) this.targets.delete(entry.tabId);
    const port = entry.port;
    entry.port = null;
    if (port) {
      try {
        port.disconnect();
      } catch (_) { /* 已断开的端口无需再次通知。 */ }
    }
    entry.resolve(code ? { ok: false, code } : { ok: true, code: "OK" });
  }
}
