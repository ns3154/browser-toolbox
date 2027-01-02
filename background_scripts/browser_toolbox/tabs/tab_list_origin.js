// SPDX-License-Identifier: GPL-3.0-or-later
// “刚才浏览”只在这次打开的管理页领取一次；不能从活动标签反推来源。
import { verifyPageSender } from "../page_actions/link_share.js";

const LIFETIME_MS = 30_000;
const ARRIVAL_WAIT_MS = 3_000;
const POPUP_LIFETIME_MS = 120_000;

export class TabListOrigin {
  constructor(api = chrome) {
    this.api = api;
    this.entries = new Map();
    this.attempts = new Set();
    this.waiting = new Map();
    this.popups = new Map();
    this.popupAttempts = new Set();
    this.observing = false;
  }

  observe() {
    if (this.observing) return;
    this.observing = true;
    const api = this.api;
    const hasState = () =>
      this.popupAttempts.size || this.popups.size || this.attempts.size || this.entries.size;
    const changed = (id) => {
      for (const attempt of this.popupAttempts) {
        if (attempt.tabId === id) attempt.invalid = true;
      }
      for (const entry of this.popups.values()) {
        if (entry.source?.id === id) entry.invalid = true;
      }
      for (const attempt of this.attempts) {
        if (attempt.source.id === id) attempt.invalid = true;
      }
      for (const [targetId, entry] of this.entries) {
        if (entry.source.id === id) this.drop(targetId);
      }
    };
    const removed = (id) => {
      if (!hasState()) return;
      changed(id);
      if (this.attempts.size || this.entries.has(id)) this.targetEvent(id, "removed");
    };
    api.tabs?.onRemoved?.addListener(removed);
    api.tabs?.onDetached?.addListener(removed);
    api.tabs?.onAttached?.addListener(changed);
    api.tabs?.onReplaced?.addListener((_added, id) => removed(id));
    api.tabs?.onUpdated?.addListener((id, change) => {
      if (!hasState()) return;
      if (
        change.status === "loading" || change.url != null || change.pendingUrl != null ||
        change.hidden === true || change.discarded === true || change.incognito != null ||
        change.windowId != null
      ) changed(id);
      if (!this.attempts.size && !this.entries.has(id)) return;
      if (change.status === "loading") this.targetEvent(id, "loading");
      if (change.url != null) this.targetEvent(id, "url", { url: change.url });
      if (change.hidden === true || change.incognito != null || change.windowId != null) {
        this.targetEvent(id, "changed");
      }
    });
    const navigated = (kind) => (details) => {
      if (!hasState() || details.frameId !== 0) return;
      changed(details.tabId);
      if (this.attempts.size || this.entries.has(details.tabId)) {
        this.targetEvent(details.tabId, kind, details);
      }
    };
    api.webNavigation?.onBeforeNavigate?.addListener(navigated("before"));
    api.webNavigation?.onCommitted?.addListener(navigated("committed"));
    api.webNavigation?.onHistoryStateUpdated?.addListener(navigated("changed"));
    api.webNavigation?.onReferenceFragmentUpdated?.addListener(navigated("changed"));
    api.permissions?.onRemoved?.addListener((change) => {
      if (!change?.origins?.length && Array.isArray(change?.permissions) &&
        !change.permissions.some((name) => ["tabs", "webNavigation", "scripting"].includes(name))) {
        return;
      }
      // 撤权后即使又获授权，旧弹窗也不能继续原写入。保留标签管理的独立凭据。
      for (const attempt of this.popupAttempts) attempt.permissionRemoved = true;
      for (const entry of this.popups.values()) entry.permissionRemoved = true;
    });
    api.windows?.onRemoved?.addListener((windowId) => {
      for (const attempt of this.popupAttempts) {
        if (attempt.windowId === windowId) attempt.invalid = true;
      }
      for (const entry of this.popups.values()) {
        if (entry.source?.windowId === windowId) entry.invalid = true;
      }
    });
    api.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
      if (!hasState()) return;
      for (const attempt of this.popupAttempts) {
        if (attempt.activations.length >= 128) attempt.invalid = true;
        else attempt.activations.push({ tabId, windowId });
      }
      for (const entry of this.popups.values()) {
        if (entry.source?.windowId === windowId && tabId !== entry.source.id) entry.invalid = true;
      }
      for (const attempt of this.attempts) {
        if (attempt.source.windowId !== windowId) continue;
        // 开页时允许从来源切到新管理页；期间出现第三个标签则整次交接失效。
        if (attempt.targetId == null && tabId !== attempt.source.id) attempt.targetId = tabId;
        else if (attempt.targetId != null && tabId !== attempt.targetId) attempt.invalid = true;
      }
      for (const [id, entry] of this.entries) {
        if (entry.source.windowId === windowId && tabId !== id) this.drop(id);
      }
    });
    api.windows?.onFocusChanged?.addListener((windowId) => {
      if (!hasState()) return;
      for (const attempt of this.popupAttempts) {
        if (attempt.focuses.length >= 128) attempt.invalid = true;
        else attempt.focuses.push(windowId);
      }
      for (const entry of this.popups.values()) {
        if (entry.source && windowId !== entry.source.windowId) entry.invalid = true;
      }
      for (const attempt of this.attempts) {
        if (windowId !== attempt.source.windowId) attempt.invalid = true;
      }
      for (const [id, entry] of this.entries) {
        if (windowId !== entry.source.windowId) this.drop(id);
      }
    });
  }

  async popupContext(sender, path = "pages/action.html") {
    if (
      sender?.id !== this.api.runtime.id || sender.tab ||
      sender.frameId != null && sender.frameId !== 0 ||
      sender.url?.split(/[?#]/, 1)[0] !== this.api.runtime.getURL(path) ||
      sender.documentId != null && (typeof sender.documentId !== "string" || !sender.documentId) ||
      !this.api.runtime.getContexts
    ) return null;
    try {
      const contexts = await this.api.runtime.getContexts(sender.documentId
        ? { documentIds: [sender.documentId] } : { contextTypes: ["POPUP"] });
      if (!Array.isArray(contexts) || !sender.documentId && contexts.length !== 1) return null;
      const matches = contexts.filter((context) =>
        context.contextType === "POPUP" && context.documentUrl === sender.url &&
        typeof context.documentId === "string" && context.documentId &&
        (!sender.documentId || context.documentId === sender.documentId) &&
        typeof context.incognito === "boolean" &&
        (!context.documentLifecycle || context.documentLifecycle === "active")
      );
      return matches.length === 1 ? matches[0] : null;
    } catch (_) {
      return null;
    }
  }

  async popupFocused(sender, context, source) {
    try {
      const [window, last] = await Promise.all([
        this.api.windows.get(source.windowId),
        this.api.windows.getLastFocused({ windowTypes: ["normal"] }),
      ]);
      if (
        window?.id !== source.windowId || window.type !== "normal" ||
        window.incognito !== source.incognito || last?.id !== source.windowId ||
        last.type !== "normal" || last.incognito !== source.incognito
      ) return false;
      if (window.focused === true) return true;
      // 原生弹窗可能暂时持有焦点；复用现有端口挑战，不能只凭“最后聚焦窗口”推断。
      const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
      if (source.incognito || !coordinator?.assertOpeningFocus) return false;
      const frame = await this.api.webNavigation.getFrame({ tabId: source.id, frameId: 0 });
      if (!frame?.documentId || frame.url !== source.url) return false;
      await coordinator.assertOpeningFocus({
        tabId: source.id, windowId: source.windowId, incognito: false,
        documentId: frame.documentId, url: source.url,
      }, { documentId: context.documentId, sender });
      return true;
    } catch (_) {
      return false;
    }
  }

  async bindPopup(sender, tabId, path = "pages/action.html", initialPage = null) {
    if (tabId != null && !Number.isInteger(tabId)) return { ok: false };
    if (initialPage != null && (
      path !== "pages/action.html" || tabId == null || typeof initialPage !== "object" ||
      Array.isArray(initialPage) || !Number.isInteger(initialPage.windowId) ||
      typeof initialPage.documentId !== "string" || !initialPage.documentId ||
      initialPage.documentId.length > 128 ||
      Object.keys(initialPage).some((key) => key !== "windowId" && key !== "documentId")
    )) return { ok: false, code: "INVALID_OPTIONS" };
    // 绑定一开始就会暂存失效事件，监听必须先于首次异步查询。
    this.observe();
    const attempt = {
      tabId, windowId: initialPage?.windowId, invalid: false, activations: [], focuses: [],
    };
    this.popupAttempts.add(attempt);
    let entry;
    try {
      const context = await this.popupContext(sender, path);
      if (!context) return { ok: false, code: "CONTEXT_UNAVAILABLE" };
      if (this.popups.has(context.documentId)) return { ok: false };
      // 即使首次绑定失败也保留占位，避免同一弹窗改用后来的活动页。
      entry = { invalid: true, source: null, expires: Date.now() + POPUP_LIFETIME_MS };
      entry.timer = setTimeout(() => {
        if (this.popups.get(context.documentId) === entry) this.popups.delete(context.documentId);
      }, POPUP_LIFETIME_MS);
      entry.timer?.unref?.();
      this.popups.set(context.documentId, entry);
      if (tabId == null) {
        const window = await this.api.windows.getLastFocused({ windowTypes: ["normal"] });
        if (!window || !Number.isInteger(window.id) || window.type !== "normal" ||
          window.incognito !== context.incognito || window.focused !== true ||
          attempt.focuses.some((id) => id !== window.id) ||
          (await this.popupContext(sender, path))?.documentId !== context.documentId) return { ok: false };
        entry.placement = { windowId: window.id, incognito: context.incognito };
        return { ok: true };
      }
      const tab = await this.api.tabs.get(tabId);
      if (
        !tab || tab.id !== tabId || !Number.isInteger(tab.windowId) ||
        tab.incognito !== context.incognito || tab.active !== true || tab.hidden === true
      ) return { ok: false };
      const source = { id: tab.id, windowId: tab.windowId, incognito: tab.incognito, url: tab.url };
      attempt.windowId = source.windowId;
      const focused = await this.popupFocused(sender, context, source);
      // 兼容页可能没有顶层记录。保留标签管理入口，但绝不拿弹窗文档号代替网页文档号。
      const readDocumentId = async () => {
        const frame = await this.api.webNavigation?.getFrame?.({ tabId, frameId: 0 }).catch(() => null);
        if (
          !frame || frame.url !== source.url ||
          frame.documentLifecycle && frame.documentLifecycle !== "active" ||
          typeof frame.documentId !== "string" || !frame.documentId
        ) return null;
        return frame.documentId;
      };
      const initialDocId = await readDocumentId();
      const current = await this.api.tabs.get(tabId).catch(() => null);
      const afterDocId = await readDocumentId();
      if (
        !focused || (await this.popupContext(sender, path))?.documentId !== context.documentId ||
        this.popups.get(context.documentId) !== entry
      ) return { ok: false };
      entry.popupDocumentId = context.documentId;
      entry.source = source;
      // 网页身份只取自后台两次独立的顶层查询。前端快照只能否决绑定，不能补齐缺少的证明。
      const docChanged = initialDocId !== afterDocId || Boolean(initialPage &&
        (initialPage.documentId !== initialDocId || initialPage.windowId !== source.windowId));
      entry.documentId = docChanged ? null : initialDocId;
      entry.placement = { windowId: source.windowId, incognito: source.incognito };
      entry.invalid = docChanged || attempt.invalid || Date.now() >= entry.expires ||
        attempt.activations.some((event) => event.windowId === source.windowId && event.tabId !== source.id) ||
        attempt.focuses.some((id) => id !== source.windowId) ||
        current?.id !== tab.id || current.windowId !== tab.windowId ||
        current.incognito !== tab.incognito || current.active !== true || current.hidden === true ||
        tab.discarded === true || current.discarded === true ||
        current.url !== tab.url || typeof source.url !== "string" || !source.url ||
        tab.status === "loading" || Boolean(tab.pendingUrl) || current.status === "loading" ||
        Boolean(current.pendingUrl);
      if (!initialPage) return { ok: true };
      if (entry.invalid) return { ok: false, code: "SOURCE_CHANGED" };
      if (attempt.permissionRemoved) return { ok: false, code: "RESTRICTED_PAGE" };
      entry.siteDocumentVerified = true;
      return { ok: true, expires: entry.expires };
    } catch (_) {
      return { ok: false };
    } finally {
      this.popupAttempts.delete(attempt);
    }
  }

  // 页面响应可能很慢。探测前后分别读取当前授权和真实来源，最后再检查原弹窗是否仍在。
  async verifyPageCapability(sender, context, entry, parsedUrl, isStillValid) {
    const { source, documentId } = entry;
    const changed = { ok: false, code: "SOURCE_CHANGED" };
    const restricted = { ok: false, code: "RESTRICTED_PAGE" };
    const inspect = async () => {
      if (entry.permissionRemoved) return restricted;
      if (!isStillValid() || !await this.popupFocused(sender, context, source)) return changed;
      const [tab, frame] = await Promise.all([
        this.api.tabs.get(source.id),
        this.api.webNavigation.getFrame({ tabId: source.id, frameId: 0 }),
      ]);
      if (
        tab?.id !== source.id || tab.windowId !== source.windowId ||
        tab.incognito !== false || tab.active !== true || tab.hidden === true ||
        tab.discarded === true || tab.status === "loading" || tab.pendingUrl || tab.url !== source.url ||
        frame?.documentId !== documentId || frame.url !== source.url ||
        frame.documentLifecycle && frame.documentLifecycle !== "active"
      ) return changed;
      try {
        const permitted = await this.api.permissions.contains({
          origins: [`${parsedUrl.protocol}//${parsedUrl.hostname}/*`],
        });
        if (permitted !== true) return restricted;
      } catch (_) {
        return restricted;
      }
      const popup = await this.popupContext(sender);
      if (entry.permissionRemoved) return restricted;
      if (popup?.documentId !== context.documentId || popup.incognito !== false || !isStillValid()) {
        return changed;
      }
      return { ok: true, tab };
    };
    const before = await inspect();
    if (!before.ok) return before;
    try {
      await this.api.tabs.sendMessage(
        source.id,
        { handler: "isVimiumInstalledInTab" },
        { frameId: 0 },
      );
    } catch (_) {
      return restricted;
    }
    return inspect();
  }

  // 非消费式复核：旧版标签绑定和命令面板绑定都不能用于站点写入。
  async verifyPopupSiteSource(sender, expectedOrigin = null) {
    const context = await this.popupContext(sender);
    if (!context) return { ok: false, code: "PERMISSION_DENIED" };
    const entry = this.popups.get(context.documentId);
    if (!entry?.source || !entry.siteDocumentVerified || !entry.documentId ||
      entry.popupDocumentId !== context.documentId) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    if (entry.source.incognito !== false || context.incognito !== false) {
      return { ok: false, code: "INCOGNITO_UNAVAILABLE" };
    }
    const { source, documentId } = entry;
    const isStillValid = () =>
      !entry.invalid && !entry.permissionRemoved && !entry.claimed && !entry.pageActionPending &&
      Date.now() < entry.expires && this.popups.get(context.documentId) === entry &&
      entry.siteDocumentVerified && entry.popupDocumentId === context.documentId &&
      entry.source === source && entry.documentId === documentId;
    let parsed;
    try {
      parsed = new URL(source.url);
    } catch (_) {
      return { ok: false, code: "INVALID_ORIGIN" };
    }
    if (
      !["http:", "https:"].includes(parsed.protocol) || !parsed.hostname ||
      parsed.hostname.includes("*") || parsed.username || parsed.password
    ) return { ok: false, code: "INVALID_ORIGIN" };
    if (expectedOrigin != null && parsed.origin !== expectedOrigin) {
      return { ok: false, code: "ORIGIN_MISMATCH" };
    }
    try {
      const capability = await this.verifyPageCapability(
        sender, context, entry, parsed, isStillValid,
      );
      if (!capability.ok) return capability;
      if (!isStillValid()) return { ok: false, code: "SOURCE_CHANGED" };
      return {
        ok: true,
        tab: capability.tab,
        url: source.url,
        origin: parsed.origin,
        documentId,
        isStillValid,
      };
    } catch (_) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
  }

  bindPanelPopup(sender, tabId) {
    return this.bindPopup(sender, tabId, "pages/command_center.html");
  }

  async takePanelPopup(sender) {
    const path = "pages/command_center.html";
    const context = await this.popupContext(sender, path);
    const entry = context && this.popups.get(context.documentId);
    if (!entry?.source || !entry.documentId || entry.invalid || entry.claimed ||
      Date.now() >= entry.expires) return null;
    entry.claimed = true;
    let handedOff = false;
    const release = () => {
      if (this.popups.get(context.documentId) === entry) this.popups.delete(context.documentId);
      clearTimeout(entry.timer);
    };
    try {
      const [tab, frame, focused] = await Promise.all([
        this.api.tabs.get(entry.source.id),
        this.api.webNavigation.getFrame({ tabId: entry.source.id, frameId: 0 }),
        this.popupFocused(sender, context, entry.source),
      ]);
      if (
        !focused || entry.invalid || this.popups.get(context.documentId) !== entry ||
        Date.now() >= entry.expires ||
        (await this.popupContext(sender, path))?.documentId !== context.documentId ||
        !await this.sourceValid(entry.source, true, false) || entry.invalid ||
        tab?.id !== entry.source.id || tab.windowId !== entry.source.windowId ||
        tab.incognito !== context.incognito || tab.url !== entry.source.url ||
        frame?.documentId !== entry.documentId || frame.url !== entry.source.url ||
        frame.documentLifecycle && frame.documentLifecycle !== "active"
      ) return null;
      const valid = () => !entry.invalid && Date.now() < entry.expires &&
        this.popups.get(context.documentId) === entry;
      handedOff = true;
      return { tab, documentId: entry.documentId, valid, release };
    } catch (_) {
      return null;
    } finally {
      if (!handedOff) release();
    }
  }

  async openPopup(sender) {
    const context = await this.popupContext(sender);
    const entry = context && this.popups.get(context.documentId);
    if (!entry?.placement || entry.claimed || Date.now() >= entry.expires) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    entry.claimed = true;
    const source = entry.source;
    try {
      const placement = entry.placement;
      const window = await this.api.windows.get(placement.windowId);
      const last = await this.api.windows.getLastFocused({ windowTypes: ["normal"] });
      const focused = source ? await this.popupFocused(sender, context, source) : window?.focused === true;
      if (context.incognito !== placement.incognito || window?.id !== placement.windowId ||
        window.type !== "normal" || window.incognito !== placement.incognito ||
        last?.id !== placement.windowId || last.type !== "normal" ||
        last.incognito !== placement.incognito || !focused ||
        (await this.popupContext(sender))?.documentId !== context.documentId) {
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      const current = source && await this.sourceValid(source, true, false);
      const valid = current && !entry.invalid;
      return await this.open(valid ? source : null, { windowId: placement.windowId, focusVerified: true });
    } finally {
      this.popups.delete(context.documentId);
      clearTimeout(entry.timer);
    }
  }

  async openPanelPopup(sender, source = null, view) {
    const context = await this.popupContext(sender, "pages/command_center.html");
    if (!context) return { ok: false, code: "SOURCE_CHANGED" };
    try {
      const window = await this.api.windows.getLastFocused({ windowTypes: ["normal"] });
      if (!window || window.type !== "normal" || window.incognito !== context.incognito ||
        window.focused !== true || !Number.isInteger(window.id) ||
        (await this.popupContext(sender, "pages/command_center.html"))?.documentId !== context.documentId) {
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      const valid = source && source.windowId === window.id && source.incognito === window.incognito &&
        await this.sourceValid(source, true);
      return this.open(valid ? source : null, { windowId: window.id, view });
    } catch (_) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
  }

  async openPanelTab(owner, source = null, view) {
    if (!Number.isInteger(owner?.id) || !Number.isInteger(owner?.windowId) ||
      typeof owner.incognito !== "boolean") return { ok: false, code: "SOURCE_CHANGED" };
    try {
      const [tab, window] = await Promise.all([
        this.api.tabs.get(owner.id), this.api.windows.get(owner.windowId),
      ]);
      if (tab?.id !== owner.id || tab.windowId !== owner.windowId ||
        tab.incognito !== owner.incognito || window?.id !== owner.windowId ||
        window.type !== "normal" || window.incognito !== owner.incognito || window.focused !== true) {
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      const valid = source && source.id === owner.id && await this.sourceValid(source, true);
      return this.open(valid ? source : null, { windowId: owner.windowId, view });
    } catch (_) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
  }

  targetEvent(id, kind, details = {}) {
    const entry = this.entries.get(id);
    if (!entry && !this.attempts.size) return;
    const event = {
      id,
      kind,
      exactUrl: details.url != null &&
        details.url === this.api.runtime.getURL("pages/tab_list.html"),
      documentId: details.documentId,
    };
    if (entry) return this.applyTargetEvent(id, entry, event);
    for (const attempt of this.attempts) {
      if (attempt.events.length >= 512) attempt.invalid = true;
      else attempt.events.push(event);
    }
  }

  applyTargetEvent(id, entry, event) {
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
    this.drop(id);
  }

  drop(id) {
    const entry = this.entries.get(id);
    if (entry) clearTimeout(entry.timer);
    this.entries.delete(id);
  }

  async sourceValid(source, initially = false, requireFocus = true) {
    try {
      const [tab, window] = await Promise.all([
        this.api.tabs.get(source.id),
        this.api.windows.get(source.windowId),
      ]);
      return tab?.id === source.id && tab.windowId === source.windowId &&
        tab.incognito === source.incognito && tab.hidden !== true && tab.status !== "loading" &&
        !tab.pendingUrl && tab.url === source.url && (!initially || tab.active === true) &&
        window?.id === source.windowId && window.type === "normal" &&
        window.incognito === source.incognito && (!requireFocus || window.focused === true);
    } catch (_) {
      return false;
    }
  }

  async open(tab, { windowId = tab?.windowId, focusVerified = false, view } = {}) {
    // 仅导航到固定管理视图，不登记“刚才浏览”来源，也不接受地址作为授权。
    if (view === "workspace" || view === "duplicates") {
      await this.api.tabs.create({ url: this.api.runtime.getURL("pages/tab_list.html") + "#" + view, windowId });
      return { ok: true };
    }
    let attempt = null;
    if (
      Number.isInteger(tab?.id) && Number.isInteger(tab?.windowId) &&
      typeof tab.incognito === "boolean" && typeof tab.url === "string" && tab.url
    ) {
      // 记录来源之前同步启用监听，异步校验期间的导航和焦点变化不能丢失。
      this.observe();
      const source = { id: tab.id, windowId: tab.windowId, incognito: tab.incognito, url: tab.url };
      attempt = {
        source,
        targetId: null,
        invalid: false,
        events: [],
        expires: Date.now() + LIFETIME_MS,
      };
      this.attempts.add(attempt);
      if (!await this.sourceValid(source, true, !focusVerified)) attempt.invalid = true;
    }
    let page;
    try {
      page = await this.api.tabs.create({
        url: this.api.runtime.getURL("pages/tab_list.html"),
        windowId,
      });
    } catch (_) {
      if (attempt) this.attempts.delete(attempt);
      return { ok: false, code: "COMMAND_UNAVAILABLE" };
    }
    if (!attempt || !Number.isInteger(page?.id)) {
      if (attempt) this.attempts.delete(attempt);
      if (Number.isInteger(page?.id)) this.finishWaiting(page.id, null);
      return { ok: true };
    }
    if (attempt.targetId != null && attempt.targetId !== page.id) attempt.invalid = true;
    attempt.targetId = page.id;
    if (
      attempt.invalid || page.windowId !== attempt.source.windowId ||
      page.incognito !== attempt.source.incognito || Date.now() >= attempt.expires
    ) {
      this.attempts.delete(attempt);
      this.finishWaiting(page.id, null);
      return { ok: true };
    }
    const entry = { source: attempt.source, expires: attempt.expires, claimed: false };
    entry.timer = setTimeout(() => this.drop(page.id), Math.max(0, entry.expires - Date.now()));
    this.entries.set(page.id, entry);
    for (const event of attempt.events) {
      if (event.id === page.id && this.entries.get(page.id) === entry) {
        this.applyTargetEvent(page.id, entry, event);
      }
    }
    const valid = !attempt.invalid && this.entries.get(page.id) === entry &&
      await this.sourceValid(attempt.source);
    this.attempts.delete(attempt);
    if (!valid || attempt.invalid || this.entries.get(page.id) !== entry) {
      this.drop(page.id);
      this.finishWaiting(page.id, null);
      return { ok: true };
    }
    this.finishWaiting(page.id, entry);
    return { ok: true };
  }

  finishWaiting(id, entry) {
    const pending = this.waiting.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.waiting.delete(id);
    pending.resolve(entry);
  }

  async claim(sender) {
    const id = sender?.tab?.id;
    if (
      !Number.isInteger(id) || sender.id !== this.api.runtime.id || sender.frameId !== 0 ||
      sender.url !== this.api.runtime.getURL("pages/tab_list.html") ||
      typeof sender.documentId !== "string" || !sender.documentId
    ) return { ok: false };
    let entry = this.entries.get(id);
    if (!entry) {
      if (this.waiting.has(id)) return { ok: false };
      entry = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiting.delete(id);
          resolve(null);
        }, ARRIVAL_WAIT_MS);
        this.waiting.set(id, { timer, resolve });
      });
    }
    if (!entry || entry.claimed) return { ok: false };
    entry.claimed = true;
    entry.documentId = sender.documentId;
    try {
      const [target, validPage, validSource] = await Promise.all([
        this.api.tabs.get(id),
        verifyPageSender(this.api, sender, "pages/tab_list.html", entry.source),
        this.sourceValid(entry.source),
      ]);
      if (
        this.entries.get(id) !== entry || Date.now() >= entry.expires || !validSource ||
        !validPage ||
        entry.initialDocumentId && entry.initialDocumentId !== sender.documentId ||
        sender.tab.windowId !== entry.source.windowId ||
        sender.tab.incognito !== entry.source.incognito ||
        target?.url !== sender.url || target.windowId !== entry.source.windowId ||
        target.incognito !== entry.source.incognito || target.active !== true
      ) return { ok: false };
      return { ok: true, tabId: entry.source.id };
    } catch (_) {
      return { ok: false };
    } finally {
      this.drop(id);
    }
  }
}
