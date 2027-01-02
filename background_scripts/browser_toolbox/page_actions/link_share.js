// SPDX-License-Identifier: GPL-3.0-or-later
// 单条分享只绑定本次来源与接收页；后台重启后内存消失，不恢复旧任务。
import { buildLinkOutput } from "../../../lib/browser_toolbox/links/smart_links.js";
import { loadLinkPreferences } from "../../../lib/browser_toolbox/links/link_preferences.js";

const LIFETIME_MS = 30_000;
const ARRIVAL_WAIT_MS = 3_000;
const OPENING_FOCUS_WAIT_MS = 1_500;
const FAILED = Object.freeze({ ok: false, code: "SOURCE_CHANGED" });

export async function verifyPageSender(api, sender, path, source) {
  if (
    sender?.id !== api.runtime.id || sender.frameId !== 0 ||
    sender.url !== api.runtime.getURL(path) ||
    !Number.isInteger(sender.tab?.id) || sender.tab.windowId !== source.windowId ||
    sender.tab.incognito !== source.incognito || typeof sender.documentId !== "string" ||
    !sender.documentId
  ) return false;
  try {
    const tab = await api.tabs.get(sender.tab.id);
    if (
      tab?.url !== sender.url || tab.windowId !== source.windowId ||
      tab.incognito !== source.incognito || tab.active !== true
    ) {
      return false;
    }
    if (api.runtime.getContexts) {
      const contexts = await api.runtime.getContexts({ documentIds: [sender.documentId] });
      const matches = contexts.filter((context) =>
        context.contextType === "TAB" &&
        context.documentId === sender.documentId &&
        context.tabId === sender.tab.id && context.frameId === 0 &&
        context.documentUrl === sender.url &&
        context.windowId === source.windowId && context.incognito === source.incognito &&
        (!context.documentLifecycle || context.documentLifecycle === "active")
      );
      return matches.length === 1;
    }
    // 旧浏览器用浏览器签发的 sender 文档身份和标签事件复核；不要求扩展页出现在 webNavigation。
    return true;
  } catch (_) {
    return false;
  }
}

export class LinkShare {
  constructor(api = chrome, dependencies = {}) {
    this.api = api;
    this.dependencies = dependencies;
    this.sources = new Set();
    this.opening = new Set();
    this.entries = new Map();
    this.waiting = new Map();
    this.focusWaiters = new Set();
    this.observing = false;
  }

  observe() {
    if (this.observing) return;
    this.observing = true;
    const api = this.api;
    const hasState = () =>
      this.sources.size || this.opening.size || this.entries.size || this.focusWaiters.size;
    const changed = (tabId) => {
      if (!hasState()) return;
      this.sourceChanged(tabId);
      if (this.opening.size || this.entries.has(tabId)) this.targetEvent(tabId, "removed");
    };
    api.tabs?.onRemoved?.addListener(changed);
    api.tabs?.onDetached?.addListener(changed);
    api.tabs?.onReplaced?.addListener((_added, removed) => changed(removed));
    api.tabs?.onUpdated?.addListener((id, change) => {
      if (!hasState()) return;
      if (
        change.status === "loading" || change.url != null || change.pendingUrl != null ||
        change.hidden === true || change.incognito != null || change.windowId != null
      ) this.sourceChanged(id);
      else if (change.title != null) this.titleChanged(id);
      if (!this.opening.size && !this.entries.has(id)) return;
      if (change.status === "loading") this.targetEvent(id, "loading");
      if (change.url != null) this.targetEvent(id, "url", { url: change.url });
      if (change.hidden === true || change.incognito != null || change.windowId != null) {
        this.targetEvent(id, "changed");
      }
    });
    const navigated = (kind) => (details) => {
      if (!hasState() || details.frameId !== 0) return;
      this.sourceChanged(details.tabId);
      if (this.opening.size || this.entries.has(details.tabId)) {
        this.targetEvent(details.tabId, kind, details);
      }
    };
    api.webNavigation?.onBeforeNavigate?.addListener(navigated("before"));
    api.webNavigation?.onCommitted?.addListener(navigated("committed"));
    api.webNavigation?.onHistoryStateUpdated?.addListener(navigated("changed"));
    api.webNavigation?.onReferenceFragmentUpdated?.addListener(navigated("changed"));
    api.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
      if (!hasState()) return;
      for (const source of [...this.sources]) {
        if (source.windowId !== windowId) continue;
        if (source.openingPage) {
          const attempt = source.openingPage;
          if (tabId !== source.id && attempt.targetId == null) attempt.targetId = tabId;
          else if (attempt.targetId != null && tabId !== attempt.targetId) attempt.invalid = true;
          if (attempt.expectedId != null && tabId !== source.id && tabId !== attempt.expectedId) {
            attempt.invalid = true;
          }
        } else if (source.retained) {
          const target = [...this.entries].find(([, entry]) => entry.source === source)?.[0];
          if (tabId !== target) this.sourceChanged(source.id);
        } else if (tabId !== source.id) this.sourceChanged(source.id);
      }
      for (const wake of [...this.focusWaiters]) wake();
    });
    api.windows?.onFocusChanged?.addListener((windowId) => {
      if (!hasState()) return;
      for (const source of [...this.sources]) {
        if (source.windowId === windowId) continue;
        if (windowId === (api.windows.WINDOW_ID_NONE ?? -1) && source.openingPage) {
          // 浏览器创建本次预览页时可能短暂报告无焦点；完成交接前必须核实焦点已经归还。
          source.openingPage.focusGap = true;
        } else this.sourceChanged(source.id);
      }
      for (const wake of [...this.focusWaiters]) wake();
    });
  }

  sourceChanged(tabId) {
    for (const source of this.sources) if (source.id === tabId) source.valid = false;
    for (const [id, entry] of this.entries) {
      if (entry.source.id === tabId) this.revoke(id);
    }
  }

  titleChanged(tabId) {
    for (const source of this.sources) if (source.id === tabId) source.titleRevision++;
  }

  targetEvent(tabId, kind, details = {}) {
    const entry = this.entries.get(tabId);
    if (!entry && !this.opening.size) return;
    const exactUrl = details.url != null &&
      details.url === this.api.runtime.getURL("pages/link_share.html");
    const event = { kind, exactUrl, documentId: details.documentId };
    if (entry) return this.applyTargetEvent(tabId, entry, event);
    // 只在等待 create 返回期间缓存事件，不保留其他标签的地址或历史。
    for (const attempt of this.opening) {
      if (attempt.events.length >= 512) attempt.invalid = true;
      else attempt.events.push({ tabId, ...event });
    }
  }

  applyTargetEvent(tabId, entry, event) {
    if (
      event.kind === "committed" && event.exactUrl && !entry.committed &&
      (!entry.documentId || event.documentId === entry.documentId)
    ) {
      entry.committed = true;
      entry.initialDocumentId = event.documentId || null;
      return;
    }
    if (!entry.claimed && event.kind === "before" && event.exactUrl && !entry.before) {
      entry.before = true;
      return;
    }
    if (!entry.claimed && event.kind === "loading" && !entry.loading) {
      entry.loading = true;
      return;
    }
    if (!entry.claimed && event.kind === "url" && event.exactUrl && !entry.urlObserved) {
      entry.urlObserved = true;
      return;
    }
    this.revoke(tabId);
  }

  revoke(tabId) {
    const entry = this.entries.get(tabId);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.finishReady?.(false);
    this.entries.delete(tabId);
    this.sources.delete(entry.source);
  }

  async waitForOpeningFocus(source, attempt, page) {
    const deadline = Date.now() + OPENING_FOCUS_WAIT_MS;
    while (source.valid && !attempt.invalid) {
      const [current, target, window] = await Promise.all([
        this.checkSource(source, { focused: false }),
        this.api.tabs.get(page.id).catch(() => null),
        this.api.windows.get(source.windowId).catch(() => null),
      ]);
      if (!current || !target || target.id !== page.id || target.windowId !== source.windowId ||
        target.incognito !== source.incognito || !window || window.incognito !== source.incognito ||
        window.type !== "normal" || !source.valid || attempt.invalid) return false;
      if (window.focused === true && target.active === true &&
        (attempt.targetId == null || attempt.targetId === page.id)) return true;
      if (window.focused !== true && !attempt.focusGap || Date.now() >= deadline) return false;
      await new Promise((resolve) => {
        let timer;
        const wake = () => {
          clearTimeout(timer);
          this.focusWaiters.delete(wake);
          resolve();
        };
        this.focusWaiters.add(wake);
        timer = setTimeout(wake, Math.min(50, Math.max(0, deadline - Date.now())));
      });
    }
    return false;
  }

  async checkSource(source, { focused = true } = {}) {
    if (!source.valid) return null;
    try {
      const [tab, window, frame] = await Promise.all([
        this.api.tabs.get(source.id),
        this.api.windows.get(source.windowId),
        this.api.webNavigation.getFrame({ tabId: source.id, frameId: 0 }),
      ]);
      if (
        !source.valid ||
        !tab || tab.id !== source.id || tab.windowId !== source.windowId ||
        tab.incognito !== source.incognito || tab.hidden === true || tab.discarded === true ||
        tab.status === "loading" || tab.pendingUrl || tab.url !== source.url ||
        !window || window.id !== source.windowId || window.type !== "normal" ||
        window.incognito !== source.incognito || focused && window.focused !== true ||
        !frame || frame.documentId !== source.documentId || frame.url !== source.url ||
        frame.documentLifecycle && frame.documentLifecycle !== "active"
      ) return null;
      return tab;
    } catch (_) {
      return null;
    }
  }

  async open({ tab, documentId, item, preview = false, isPage = false, sourceGuard = null } = {}) {
    if (
      !Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId) ||
      typeof tab.incognito !== "boolean" || typeof tab.url !== "string" ||
      typeof documentId !== "string" || !documentId ||
      typeof item?.url !== "string" || typeof item?.title !== "string" ||
      item.url.length > 2_000_000 || item.title.length > 100_000
    ) return FAILED;
    if (isPage && item.url !== tab.url) return FAILED;
    // 来源一旦进入内存就需要监听失效，必须在首次异步检查之前启用。
    this.observe();
    const source = {
      id: tab.id,
      windowId: tab.windowId,
      incognito: tab.incognito,
      url: tab.url,
      documentId,
      valid: true,
      titleRevision: 0,
      retained: false,
    };
    this.sources.add(source);
    try {
      if (sourceGuard && !sourceGuard()) return FAILED;
      const current = await this.checkSource(source, { focused: true });
      if (!current || current.active !== true) return FAILED;
      const titleRevision = source.titleRevision;
      const original = { title: isPage ? current.title || "" : item.title, url: item.url };
      const build = this.dependencies.build || buildLinkOutput;
      const load = this.dependencies.load || loadLinkPreferences;
      let preferences;
      try {
        preferences = await load("single", source.incognito);
      } catch (_) {
        // 偏好不可读时必须交给用户核对，不能按猜测值直接写剪贴板。
        preferences = { format: "markdown", stripTracking: false };
        preview = true;
      }
      const output = build([original], { ...preferences, merge: false });
      const fresh = await this.checkSource(source, { focused: true });
      if (!fresh || fresh.active !== true || fresh.title !== current.title ||
        source.titleRevision !== titleRevision) {
        return FAILED;
      }
      if (
        !preview && current.active === true && output.count === 1 && !output.excluded &&
        !output.review && !output.tooLarge && output.text
      ) {
        const formatKey = {
          url: "linkCopyFormatUrl",
          title: "linkCopyFormatTitle",
          markdown: "linkCopyFormatMarkdown",
        }[preferences.format];
        const message = this.dependencies.message ||
          ((key) => globalThis.BrowserToolboxI18n?.message?.(key) || key);
        const successText = message("linkShareCopied")
          .replace("{format}", message(formatKey || "linkCopyFormatMarkdown"))
          .replace("{removed}", String(output.removed || 0));
        let receipt;
        try {
          receipt = await this.api.tabs.sendMessage(source.id, {
            handler: "browserToolbox.writeSmartLink",
            text: output.text,
            successText,
          }, { documentId: source.documentId });
        } catch (_) { /* 无可信回执时由接收页提供用户主动操作。 */ }
        const afterWrite = await this.checkSource(source, { focused: true });
        if (!afterWrite || afterWrite.active !== true || source.titleRevision !== titleRevision) {
          return FAILED;
        }
        if (receipt?.ok === true) return { ok: true, code: "OK" };
      }
      const beforePreview = await this.checkSource(source, { focused: true });
      if (!beforePreview || beforePreview.active !== true) return FAILED;
      return await this.openPage(source, original, preferences, isPage);
    } finally {
      if (!source.retained) this.sources.delete(source);
    }
  }

  async openPage(source, item, preferences, isPage) {
    const expires = Date.now() + LIFETIME_MS;
    let page;
    const attempt = { events: [], invalid: false, targetId: null };
    source.openingPage = attempt;
    this.opening.add(attempt);
    try {
      page = await this.api.tabs.create({
        url: this.api.runtime.getURL("pages/link_share.html"),
        windowId: source.windowId,
      });
    } catch (_) {
      source.openingPage = null;
      return { ok: false, code: "COMMAND_UNAVAILABLE" };
    } finally {
      this.opening.delete(attempt);
    }
    if (!Number.isInteger(page?.id)) {
      source.openingPage = null;
      return FAILED;
    }
    attempt.expectedId = page.id;
    if (
      attempt.invalid || attempt.targetId != null && attempt.targetId !== page.id ||
      page.windowId !== source.windowId || page.incognito !== source.incognito ||
      Date.now() >= expires
    ) {
      source.openingPage = null;
      this.finishWaiting(page.id, null);
      return FAILED;
    }
    const entry = { source, item, preferences, isPage, expires, claimed: false, documentId: null };
    entry.ready = new Promise((resolve) => { entry.finishReady = resolve; });
    entry.timer = setTimeout(() => this.revoke(page.id), Math.max(0, expires - Date.now()));
    this.entries.set(page.id, entry);
    source.retained = true;
    for (const event of attempt.events) {
      if (event.tabId === page.id && this.entries.get(page.id) === entry) {
        this.applyTargetEvent(page.id, entry, event);
      }
    }
    const ready = await this.waitForOpeningFocus(source, attempt, page);
    source.openingPage = null;
    if (!ready || this.entries.get(page.id) !== entry || Date.now() >= expires) {
      this.revoke(page.id);
      this.finishWaiting(page.id, null);
      return FAILED;
    }
    entry.finishReady(true);
    this.finishWaiting(page.id, entry);
    return { ok: true, code: "INTERACTION_OPENED" };
  }

  finishWaiting(tabId, entry) {
    const pending = this.waiting.get(tabId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.waiting.delete(tabId);
    pending.resolve(entry);
  }

  async receiver(sender, entry) {
    if (
      !entry || Date.now() >= entry.expires ||
      entry.initialDocumentId && entry.initialDocumentId !== sender?.documentId
    ) return false;
    return await verifyPageSender(this.api, sender, "pages/link_share.html", entry.source);
  }

  async claim(sender) {
    const id = sender?.tab?.id;
    if (
      !Number.isInteger(id) || sender.id !== this.api.runtime.id || sender.frameId !== 0 ||
      sender.url !== this.api.runtime.getURL("pages/link_share.html")
    ) return FAILED;
    let entry = this.entries.get(id);
    if (!entry) {
      if (this.waiting.has(id)) return FAILED;
      entry = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiting.delete(id);
          resolve(null);
        }, ARRIVAL_WAIT_MS);
        this.waiting.set(id, { resolve, timer });
      });
    }
    if (!entry || entry.claimed) return FAILED;
    // 先占用领取权，再等待复核，防止两个并发消息领取同一份数据。
    entry.claimed = true;
    entry.documentId = sender.documentId;
    if (!await entry.ready || this.entries.get(id) !== entry) return FAILED;
    if (!await this.receiver(sender, entry)) {
      this.revoke(id);
      return FAILED;
    }
    const current = await this.checkSource(entry.source);
    if (!current || this.entries.get(id) !== entry || Date.now() >= entry.expires) {
      this.revoke(id);
      return FAILED;
    }
    const item = entry.isPage ? { ...entry.item, title: current.title || "" } : { ...entry.item };
    return {
      ok: true,
      items: [item],
      preferences: entry.preferences,
      sourceTabId: entry.source.id,
      incognito: entry.source.incognito,
      expires: entry.expires,
    };
  }

  async revalidate(sender) {
    const id = sender?.tab?.id, entry = this.entries.get(id);
    if (
      !entry?.claimed || entry.documentId !== sender.documentId ||
      !await this.receiver(sender, entry)
    ) {
      return FAILED;
    }
    const current = await this.checkSource(entry.source);
    if (!current || this.entries.get(id) !== entry || Date.now() >= entry.expires) {
      this.revoke(id);
      return FAILED;
    }
    return {
      ok: true,
      items: [entry.isPage ? { ...entry.item, title: current.title || "" } : { ...entry.item }],
    };
  }
}
