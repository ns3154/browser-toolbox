// SPDX-License-Identifier: GPL-3.0-or-later
// 搜索数据只在当前端口会话内存中保存；目标由浏览器原生文档身份授权。
import { SelectionClips } from "../smart_selection/selection_clips.js";

const UI_PORT = "browser-toolbox.tab-full-text-search.v1";
const SCANNER_PORT = "browser-toolbox.tab-full-text-search.scanner.v1";
const POPUP_FOCUS_PORT = "browser-toolbox.tab-full-text-search.popup-focus.v1";
const UI_PAGE = "pages/tab_full_text_search.html";
const SCANNER = "content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js";
const HANDOFF_LIMIT = 30000;
// 沿用结果页倒计时的一秒刻度，识别整秒级逆向偏移，不给墙钟期限加时。
const IDLE_CLOCK_STEP = 1000;
const MAX_BYTES = 2 * 1024 * 1024, CHUNK_BYTES = 64 * 1024, EXTRACT_BYTES = 512 * 1024;
const encoder = new TextEncoder();
const size = (value) =>
  encoder.encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength;
const fail = (code) => Object.assign(new Error(code), { code });
const freshId = () => crypto.randomUUID();
const validId = (id) => typeof id === "string" && id.length > 0 && id.length <= 128;
const validHttp = (url) => typeof url === "string" && /^https?:\/\//i.test(url);
const settingsAllow = (s) =>
  s?.tools?.enabled === true && s?.tools?.tabFullTextSearch?.enabled === true &&
  s?.effectiveModules?.enabled === true && s?.effectiveModules?.tabFullTextSearch === true;
function matchesRemovedOrigin(url, patterns) {
  if (!patterns.length) return true;
  let target;
  try {
    target = new URL(url);
  } catch (_) {
    return true;
  }
  return patterns.some((pattern) => {
    if (pattern === "<all_urls>") return true;
    const match = /^(\*|https?|file):\/\/([^/]+)\//i.exec(pattern);
    if (!match) return true;
    const scheme = match[1].toLowerCase(),
      host = match[2].toLowerCase(),
      actual = target.hostname.toLowerCase();
    const hostMatches = host === "*" || host.startsWith("*.") &&
        (actual === host.slice(2) || actual.endsWith(`.${host.slice(2)}`)) ||
      actual === host;
    return (scheme === "*" || `${scheme}:` === target.protocol) && hostMatches;
  });
}
const codeOf = (error) =>
  [
      "UNLOADED",
      "RESTRICTED",
      "DISABLED",
      "SOURCE_CHANGED",
      "LIMIT",
      "TIMEOUT",
      "PERMISSION_DENIED",
      "CANCELLED",
      "DOCUMENT_ID_UNAVAILABLE",
      "UNSUPPORTED",
      "RESULT_UNKNOWN",
      "INVALID_OPTIONS",
      "BUSY",
      "SESSION_ENDED",
      "NO_SOURCE",
      "NOT_FOUND",
      "FAILED",
      "INCOGNITO_UNAVAILABLE",
      "TOOLS_DISABLED",
      "DRAFT_EXPIRED",
      "DRAFT_REJECTED",
      "DRAFT_UNAVAILABLE",
    ].includes(error?.code)
    ? error.code
    : "FAILED";

export class TabFullTextSearchCoordinator {
  constructor(
    {
      api = chrome,
      repository,
      paused = () => false,
      now = Date.now,
      monotonicNow = () => performance.now(),
      pageTimeout = 3000,
      searchTimeout = 30000,
      idleTimeout = 600000,
      openingTimeout = 10000,
      openingCleanupTimeout = 1000,
      lateOpeningTimeout = 30000,
      popupProofTimeout = 2500,
      handoffTimeout = HANDOFF_LIMIT,
    } = {},
  ) {
    Object.assign(this, {
      api,
      repository,
      paused,
      now,
      monotonicNow,
      pageTimeout,
      searchTimeout,
      idleTimeout,
      openingTimeout,
      openingCleanupTimeout,
      lateOpeningTimeout,
      popupProofTimeout,
      handoffTimeout,
    });
    this.pages = new Map();
    this.expiredDocuments = new Map();
    this.opening = new Map();
    this.openingAttempts = new Set();
    this.waiting = new Map();
    this.popupBindings = new Map();
    this.popupGrants = new WeakMap();
    this.popupFocusPorts = new Map();
    this.popupFocusWaiters = new Map();
    this.popupFocusPending = new Set();
    this.focusWaiters = new Set();
    this.selectionHandoffs = new Map();
    this.selectionSeen = new Map();
    this.selectionSignals = new WeakMap();
    this.clipRuleIds = new Map();
    this.clipRuleSequence = 0;
    this.draft = null;
    api.tabs?.onRemoved?.addListener((id) => {
      this.cancelSelectionForTab(id, "SOURCE_CHANGED");
      this.abortOpeningForTab(id);
      this.invalidateTab(id, null, true);
    });
    api.tabs?.onMoved?.addListener((id, info) => {
      this.cancelSelectionForTab(id, "SOURCE_CHANGED");
      this.abortOpeningForTab(id);
      // 同窗排序不更换已绑定或刚过期的文档。跨窗和未知窗口仍然撤销。
      const page = this.pages.get(id);
      const bound = page?.port ? page : this.expiredDocuments.get(id);
      this.invalidateTab(id, bound && info?.windowId === bound.windowId ? bound : null);
    });
    api.tabs?.onDetached?.addListener((id) => {
      this.cancelSelectionForTab(id, "SOURCE_CHANGED");
      this.abortOpeningForTab(id);
      this.invalidateTab(id, null, true);
    });
    api.tabs?.onReplaced?.addListener((_added, removed) => {
      this.cancelSelectionForTab(removed, "SOURCE_CHANGED");
      this.abortOpeningForTab(removed);
      this.invalidateTab(removed, null, true);
    });
    api.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
      for (const handoff of this.selectionHandoffs.values()) {
        if (handoff.source.windowId !== windowId) continue;
        const expected = handoff.dispatched ? handoff.page?.tabId : handoff.source.tabId;
        if (tabId !== expected) this.finishSelection(handoff, "SOURCE_CHANGED");
      }
      for (const opening of this.openingAttempts) {
        if (opening.windowId !== windowId) continue;
        if (opening.tabId == null && tabId !== opening.sourceTabId) {
          this.markOpeningTouched(opening, tabId);
        }
        if (
          opening.activationDispatched ? tabId === opening.tabId : tabId === opening.sourceTabId
        ) continue;
        if (tabId === opening.tabId) opening.taken = true;
        opening.abort("SOURCE_CHANGED");
      }
    });
    api.windows?.onFocusChanged?.addListener((windowId) => {
      for (const handoff of this.selectionHandoffs.values()) {
        if (windowId !== handoff.source.windowId) this.finishSelection(handoff, "SOURCE_CHANGED");
      }
      for (const wake of [...this.focusWaiters]) wake();
      for (const opening of this.openingAttempts) {
        if (windowId === opening.windowId) continue;
        // 派发激活前失焦即撤销；派发后只能通过受控目标重新核验完成交接。
        if (windowId === -1 && opening.popupAuthority && opening.activationDispatched) {
          opening.needsFocusCheck = true;
        } else opening.abort("SOURCE_CHANGED");
      }
    });
    api.permissions?.onRemoved?.addListener((change) => this.permissionRemoved(change));
    api.tabs?.onUpdated?.addListener((id, change, tab) => {
      if (change?.discarded || change?.status === "loading" || change?.url) {
        this.cancelSelectionForTab(id, "SOURCE_CHANGED");
      }
      // 旧页即使同址刷新后又取消导航，也不能再次取得重开资格。
      const navigating = tab?.pendingUrl != null || change?.pendingUrl != null;
      if (navigating) this.expiredDocuments.delete(id);
      for (const opening of this.openingAttempts) {
        if (navigating && opening.source?.freshSearch && id === opening.sourceTabId) {
          opening.abort("SOURCE_CHANGED");
        }
        if (
          id === opening.sourceTabId &&
          (change?.discarded || change?.status === "loading" || change?.url)
        ) opening.abort("SOURCE_CHANGED");
        // 用户发起的导航可能尚未提交。即使随后取消，也不能再把标签当成自有占位页。
        const pending = tab?.pendingUrl ?? change?.pendingUrl;
        const claimed = change?.pinned || change?.discarded ||
          pending && pending !== "about:blank" || change?.url && change.url !== "about:blank";
        if (opening.tabId == null && id !== opening.sourceTabId && claimed) {
          this.markOpeningTouched(opening, id);
        }
        if (id !== opening.tabId) continue;
        if (
          opening.created && !opening.navigating && claimed ||
          change?.discarded || change?.url && change.url !== this.api.runtime.getURL(UI_PAGE) &&
            (change.url !== "about:blank" || opening.documentId) ||
          opening.documentReady && change?.status === "loading"
        ) {
          opening.taken = true;
          opening.abort("SOURCE_CHANGED");
        }
        opening.wake?.();
      }
      if (this.pages.has(id)) return;
      if (change?.discarded || change?.status === "loading" || change?.url) {
        this.invalidateTab(id, null, false, change.url);
      }
    });
    api.webNavigation?.onCommitted?.addListener(({ tabId, frameId, documentId, url }) => {
      if (frameId !== 0) return;
      for (const handoff of this.selectionHandoffs.values()) {
        if (
          tabId === handoff.source.tabId &&
          (documentId !== handoff.source.documentId || url !== handoff.source.url)
        ) {
          this.finishSelection(handoff, "SOURCE_CHANGED");
        } else if (
          tabId === handoff.page?.tabId &&
          (documentId !== handoff.targetDocumentId || url !== this.api.runtime.getURL(UI_PAGE))
        ) {
          this.finishSelection(handoff, "RESULT_UNKNOWN");
        }
      }
      for (const opening of this.openingAttempts) {
        if (
          tabId === opening.sourceTabId &&
          (documentId !== opening.sourceDocumentId || url !== opening.sourceUrl)
        ) opening.abort("SOURCE_CHANGED");
        if (opening.tabId == null && tabId !== opening.sourceTabId && url !== "about:blank") {
          this.markOpeningTouched(opening, tabId);
        }
        if (tabId === opening.tabId) {
          const resultUrl = this.api.runtime.getURL(UI_PAGE);
          if (
            url === "about:blank" && opening.blankDocumentId && opening.blankDocumentId !== documentId ||
            url !== "about:blank" && url !== resultUrl || opening.documentId &&
              (url !== resultUrl || documentId !== opening.documentId)
          ) {
            opening.taken = true;
            opening.abort("SOURCE_CHANGED");
          } else if (url === resultUrl && validId(documentId)) opening.documentId = documentId;
          else if (url === "about:blank" && validId(documentId)) opening.blankDocumentId = documentId;
          opening.wake?.();
        }
      }
      const page = this.pages.get(tabId);
      if (page) {
        if (!page.firstDocumentId && url === "about:blank") {
          // 新建空白页的首个提交不授予结果文档权限。
        } else if (url === this.api.runtime.getURL(UI_PAGE) && validId(documentId)) {
          if (page.firstDocumentId && page.firstDocumentId !== documentId) {
            this.closePage(page, "SOURCE_CHANGED");
          } else {
            page.firstDocumentId = documentId;
            if (page.pendingPort) this.activateUiPort(page, page.pendingPort);
          }
        } else {
          this.closePage(page, "SOURCE_CHANGED");
        }
      }
      this.invalidateTab(tabId, page, false, url);
    });
    repository?.addEventListener?.(() => {
      this.policyChanged();
      this.settingsChanged();
    });
  }

  async settings(url = "") {
    await this.repository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
    const s = this.repository.getEffectiveSettings(url);
    return settingsAllow(s);
  }

  async canReceiveSelection({ tab } = {}) {
    try {
      if (
        !tab || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId) ||
        tab.incognito !== false || tab.active !== true || !validHttp(tab.url) ||
        typeof this.api.tabs?.create !== "function" ||
        typeof this.api.tabs?.update !== "function" ||
        typeof this.api.webNavigation?.getFrame !== "function"
      ) return false;
      const found = await this.selectionSnapshot(tab.id);
      if (
        found.tab.windowId !== tab.windowId || found.tab.url !== tab.url ||
        found.tab.incognito !== false || found.tab.active !== true ||
        found.tab.pendingUrl && found.tab.pendingUrl !== found.tab.url
      ) return false;
      const window = await this.api.windows.get(tab.windowId);
      if (
        !window?.focused || window.incognito !== false || window.type && window.type !== "normal"
      ) {
        return false;
      }
      if (this.selectionHandoffs.has(tab.windowId) || this.opening.has(tab.windowId)) return false;
      for (const page of this.pages.values()) {
        if (
          page.alive && page.sourceWindowId === tab.windowId &&
          (!page.port || page.handoffReady !== page.port)
        ) return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async selectionSnapshot(tabId, expected = null) {
    const found = await this.snapshot(tabId, expected, { metadataOnly: true });
    if (this.paused(tabId) || !await this.settings("")) throw fail("DISABLED");
    const settings = this.repository.getEffectiveSettings(found.tab.url);
    if (
      settings?.tools?.smartSelection?.enabled !== true ||
      settings?.effectiveModules?.smartSelection !== true
    ) throw fail("DISABLED");
    const url = new URL(found.tab.url);
    let permitted = false;
    try {
      permitted = await this.api.permissions.contains({
        origins: [`${url.protocol}//${url.hostname}/*`],
      });
    } catch (_) { /* 权限状态不可确认时拒绝交接。 */ }
    if (!permitted) throw fail("PERMISSION_DENIED");
    if (this.paused(tabId)) throw fail("DISABLED");
    return found;
  }

  finishSelection(handoff, code = null) {
    if (!handoff?.alive) return;
    handoff.alive = false;
    clearTimeout(handoff.timer);
    handoff.signal.removeEventListener("abort", handoff.onAbort);
    if (this.selectionHandoffs.get(handoff.source.windowId) === handoff) {
      this.selectionHandoffs.delete(handoff.source.windowId);
    }
    if (handoff.page?.port === handoff.port) {
      const ended = handoff.page.handoffEnded ||= new Map();
      for (const [id, item] of ended) if (item.expiresAt <= this.now()) ended.delete(id);
      if (ended.size >= 32) ended.delete(ended.keys().next().value);
      ended.set(handoff.id, { code: code || "NOT_FOUND", expiresAt: this.now() + HANDOFF_LIMIT });
    }
    if (code && handoff.offered && code !== "CANCELLED" && handoff.page?.port === handoff.port) {
      this.post(handoff.page, { type: "handoffFailed", requestId: handoff.id, code });
    }
    // 原文只在待领取内存中存在；成功、撤销和超时均立即释放。
    handoff.query = "";
    handoff.clipText = "";
    if (code) handoff.opening?.abort(code);
    handoff.resolve(code ? { ok: false, code } : { ok: true });
  }

  cancelSelectionForTab(tabId, code) {
    for (const handoff of this.selectionHandoffs.values()) {
      if (handoff.source.tabId === tabId) this.finishSelection(handoff, code);
      else if (handoff.page?.tabId === tabId) this.finishSelection(handoff, "RESULT_UNKNOWN");
    }
  }

  async verifySelectionSource(handoff, requireActive) {
    await handoff.guard(() => handoff.verifySource(requireActive));
    const { tab } = await handoff.guard(() =>
      this.selectionSnapshot(handoff.source.tabId, handoff.source)
    );
    if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw fail("SOURCE_CHANGED");
    if (handoff.clipText) {
      if (!settingsAllow(this.repository.getEffectiveSettings(tab.url))) throw fail("DISABLED");
      handoff.clipTitle = tab.title;
    }
    if (requireActive) {
      const window = await handoff.guard(() => this.api.windows.get(tab.windowId));
      if (
        !tab.active || !window?.focused || window.incognito !== false ||
        window.type && window.type !== "normal"
      ) throw fail("SOURCE_CHANGED");
    }
  }

  async verifySelectionTarget(handoff) {
    const page = handoff.page;
    if (
      !handoff.alive || !page?.alive || this.pages.get(page.tabId) !== page ||
      page.port !== handoff.port || page.documentId !== handoff.targetDocumentId ||
      page.sourceWindowId !== handoff.source.windowId
    ) throw fail("RESULT_UNKNOWN");
    await this.verifySelectionSource(handoff, false);
    await handoff.guard(() => this.verifyUi(page));
    const window = await handoff.guard(() => this.api.windows.get(page.windowId));
    const tab = await handoff.guard(() => this.api.tabs.get(page.tabId));
    if (
      !handoff.alive || page.port !== handoff.port ||
      page.documentId !== handoff.targetDocumentId ||
      tab.id !== page.tabId || tab.windowId !== handoff.source.windowId ||
      tab.incognito !== false ||
      tab.active !== true || tab.url !== this.api.runtime.getURL(UI_PAGE) ||
      tab.pendingUrl && tab.pendingUrl !== tab.url ||
      !window?.focused || window.incognito !== false || window.type && window.type !== "normal"
    ) throw fail("SOURCE_CHANGED");
  }

  selectionForPage(page, requestId, states) {
    if (!validId(requestId)) throw fail("INVALID_OPTIONS");
    const handoff = this.selectionHandoffs.get(page.sourceWindowId);
    if (
      !handoff || handoff.id !== requestId || handoff.page !== page ||
      handoff.port !== page.port || page.handoffReady !== page.port
    ) {
      const ended = page.handoffEnded?.get(requestId);
      throw fail(ended && ended.expiresAt > this.now() ? ended.code : "NOT_FOUND");
    }
    if (!handoff.alive || this.now() >= handoff.expiresAt) {
      this.finishSelection(handoff, "RESULT_UNKNOWN");
      throw fail("RESULT_UNKNOWN");
    }
    if (!states.includes(handoff.state)) throw fail("NOT_FOUND");
    return handoff;
  }

  async prepareSelectionTarget(handoff, page, reused) {
    if (
      !handoff.alive || !page?.alive || !page.port || !validId(page.documentId) ||
      page.windowId !== handoff.source.windowId ||
      page.sourceWindowId !== handoff.source.windowId ||
      reused && page.handoffReady !== page.port
    ) throw fail("RESULT_UNKNOWN");
    handoff.page = page;
    handoff.port = page.port;
    handoff.targetDocumentId = page.documentId;
    await this.verifySelectionSource(handoff, true);
    // 授权来源只为本次预期切页保留选区证明；切走或超时仍会撤销。
    await this.verifySelectionSource(handoff, false);
  }

  async openSelection(
    { tab, documentId, selectionId, generation, query, autoStart, verifySource, signal, clipText } =
      {},
  ) {
    const core = globalThis.BrowserToolboxSmartSelectionCore;
    if (clipText !== undefined) {
      // 摘录完整保留原文，不能沿用查询的去空白、自动搜索和短词预算。
      if (
        query !== undefined || autoStart !== undefined || typeof clipText !== "string" ||
        clipText.length > CHUNK_BYTES || !clipText.trim() || size(clipText) > CHUNK_BYTES ||
        core?.isSensitive?.(clipText) !== false
      ) return { ok: false, code: "INVALID_OPTIONS" };
    } else {
      const classification = core?.classifyLocalSearch?.(query);
      if (
        typeof query !== "string" || !query || query !== query.trim() || [...query].length > 512 ||
        size(query) > 2048 || typeof autoStart !== "boolean" || !classification ||
        classification.mode === "blocked" || classification.query !== query ||
        autoStart && classification.mode !== "auto"
      ) return { ok: false, code: "INVALID_OPTIONS" };
    }
    if (
      !tab || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId) ||
      tab.incognito !== false || !validHttp(tab.url) || !validId(documentId) ||
      !validId(selectionId) || !Number.isSafeInteger(generation) || generation < 1 ||
      typeof verifySource !== "function" ||
      !signal || typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function" ||
      typeof signal.removeEventListener !== "function"
    ) return { ok: false, code: "INVALID_OPTIONS" };
    if (signal.aborted) return { ok: false, code: "RESULT_UNKNOWN" };
    if (
      this.selectionHandoffs.has(tab.windowId) || this.selectionHandoffs.size >= 32 ||
      this.opening.has(tab.windowId)
    ) return { ok: false, code: "BUSY" };
    const now = this.now();
    for (const [key, expires] of this.selectionSeen) {
      if (expires <= now) this.selectionSeen.delete(key);
    }
    const key = `${tab.id}:${documentId}:${selectionId}:${generation}`;
    const signalSeen = this.selectionSignals.get(signal) || new Set();
    if (this.selectionSeen.has(key) || signalSeen.has(key)) {
      return { ok: false, code: "RESULT_UNKNOWN" };
    }
    if (this.selectionSeen.size >= 1024 || signalSeen.size >= 32) {
      return { ok: false, code: "BUSY" };
    }
    this.selectionSeen.set(key, now + 600000);
    signalSeen.add(key);
    this.selectionSignals.set(signal, signalSeen);
    const handoff = {
      id: freshId(),
      alive: true,
      source: { tabId: tab.id, windowId: tab.windowId, url: tab.url, incognito: false, documentId },
      selectionId,
      generation,
      query,
      clipText,
      autoStart,
      verifySource,
      signal,
      expiresAt: now + Math.min(HANDOFF_LIMIT, this.handoffTimeout),
      state: "opening",
      offered: false,
      page: null,
      port: null,
      targetDocumentId: null,
      opening: null,
      dispatched: false,
    };
    query = "";
    clipText = "";
    handoff.done = new Promise((resolve) => handoff.resolve = resolve);
    handoff.guard = async (operation) => {
      if (!handoff.alive || signal.aborted || this.now() >= handoff.expiresAt) {
        throw fail("RESULT_UNKNOWN");
      }
      const result = await Promise.race([
        Promise.resolve().then(() => {
          if (!handoff.alive || signal.aborted || this.now() >= handoff.expiresAt) {
            throw fail("RESULT_UNKNOWN");
          }
          return operation();
        }),
        handoff.done.then((result) => {
          throw fail(result.code || "RESULT_UNKNOWN");
        }),
      ]);
      // 异步回包可能晚于期限，即使计时器尚未被调度也不能继续交接。
      if (!handoff.alive || signal.aborted || this.now() >= handoff.expiresAt) {
        this.finishSelection(handoff, "RESULT_UNKNOWN");
        throw fail("RESULT_UNKNOWN");
      }
      return result;
    };
    handoff.onAbort = () => this.finishSelection(handoff, "RESULT_UNKNOWN");
    signal.addEventListener("abort", handoff.onAbort, { once: true });
    handoff.timer = setTimeout(
      () => this.finishSelection(handoff, "RESULT_UNKNOWN"),
      Math.min(HANDOFF_LIMIT, this.handoffTimeout),
    );
    this.selectionHandoffs.set(tab.windowId, handoff);
    if (signal.aborted) this.finishSelection(handoff, "RESULT_UNKNOWN");
    try {
      await this.verifySelectionSource(handoff, true);
      if (!await handoff.guard(() => this.canReceiveSelectionForHandoff(tab, handoff))) {
        throw fail("DISABLED");
      }
      const opened = await handoff.guard(() =>
        this.openPage(handoff.source, null, tab.windowId, undefined, null, handoff)
      );
      handoff.opening = null;
      if (!opened?.ok) {
        throw fail(
          ["SOURCE_CHANGED", "DISABLED", "PERMISSION_DENIED", "BUSY"].includes(opened?.code)
            ? opened.code
            : "RESULT_UNKNOWN",
        );
      }
      const page = handoff.page;
      if (!page?.alive || page.port !== handoff.port) throw fail("RESULT_UNKNOWN");
      if (page.handoffReady !== page.port) {
        await handoff.guard(() =>
          new Promise((resolve) => {
            handoff.onHello = resolve;
            if (page.handoffReady === page.port) resolve();
          })
        );
      }
      await this.verifySelectionTarget(handoff);
      if (this.now() >= handoff.expiresAt) throw fail("RESULT_UNKNOWN");
      if (this.expireIfIdle(page)) throw fail("TIMEOUT");
      if (handoff.clipText) {
        // 点击“加入”已明确授权。独立追加，不替换查询、结果、勾选或编辑中的备注。
        let value;
        try {
          const tab = {
            id: handoff.source.tabId,
            title: handoff.clipTitle,
            url: handoff.source.url,
            incognito: false,
          };
          const piece = this.clipPieceFactory(tab, true)(handoff.clipText);
          this.revokeClips(page, this.clipRevocationTest());
          const clips = page.clips ||= new SelectionClips();
          value = clips.add([piece]);
        } catch (error) {
          this.post(page, { type: "clipsFailed", code: codeOf(error) });
          this.finishSelection(handoff, codeOf(error));
          return await handoff.done;
        }
        if (!this.touch(page)) throw fail("TIMEOUT");
        const sent = this.post(page, { type: "clipsAdded", value, idleDeadline: page.idleDeadline });
        this.finishSelection(handoff, sent ? null : "RESULT_UNKNOWN");
        return await handoff.done;
      }
      handoff.state = "offered";
      handoff.offered = true;
      if (
        !this.post(page, {
          type: "handoffOffered",
          requestId: handoff.id,
          expiresAt: handoff.expiresAt,
        })
      ) {
        throw fail("RESULT_UNKNOWN");
      }
      return await handoff.done;
    } catch (error) {
      const code =
        ["SOURCE_CHANGED", "DISABLED", "PERMISSION_DENIED", "BUSY", "CANCELLED"].includes(
            error?.code,
          )
          ? error.code
          : "RESULT_UNKNOWN";
      this.finishSelection(handoff, code);
      return await handoff.done;
    }
  }

  async canReceiveSelectionForHandoff(tab, handoff) {
    if (this.selectionHandoffs.get(tab.windowId) !== handoff) return false;
    const found = await this.selectionSnapshot(tab.id, handoff.source);
    return found.tab.active === true && found.tab.incognito === false;
  }

  connectPopupFocus(port) {
    if (this.popupFocusPending.size >= 16) {
      port.disconnect();
      return;
    }
    const record = { port, sender: port.sender || {}, alive: true, pending: new Map() };
    this.popupFocusPending.add(record);
    const close = () => {
      if (!record.alive) return;
      record.alive = false;
      clearTimeout(record.timer);
      this.popupFocusPending.delete(record);
      if (this.popupFocusPorts.get(record.documentId) === record) {
        this.popupFocusPorts.delete(record.documentId);
      }
      for (const pending of record.pending.values()) {
        clearTimeout(pending.timer);
        pending.resolve(false);
      }
      record.pending.clear();
      for (const opening of this.openingAttempts) {
        if (opening.popupAuthority?.record !== record) continue;
        if (!opening.activationDispatched) opening.abort("SOURCE_CHANGED");
        else opening.needsFocusCheck = true;
      }
    };
    port.onDisconnect.addListener(close);
    port.onMessage.addListener((message) => {
      if (
        !record.alive || !message || message.type !== "proof" ||
        Object.keys(message).some((key) => !["type", "id"].includes(key))
      ) return;
      const pending = record.pending.get(message.id);
      if (!pending) return;
      record.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve(true);
    });
    record.timer = setTimeout(() => {
      close();
      try {
        port.disconnect();
      } catch (_) { /* 已断开。 */ }
    }, this.popupProofTimeout);
    this.popupContext(record.sender).then((context) => {
      if (!record.alive) return;
      if (!context || this.popupFocusPorts.has(context.documentId)) {
        close();
        port.disconnect();
        return;
      }
      clearTimeout(record.timer);
      this.popupFocusPending.delete(record);
      record.documentId = context.documentId;
      this.popupFocusPorts.set(record.documentId, record);
      try {
        port.postMessage({ type: "ready" });
      } catch (_) {
        close();
        return;
      }
      for (const wake of this.popupFocusWaiters.get(record.documentId) || []) wake(record);
      this.popupFocusWaiters.delete(record.documentId);
    }).catch(() => {
      close();
      try {
        port.disconnect();
      } catch (_) { /* 已断开。 */ }
    });
  }

  async popupFocusPort(authority) {
    if (!authority || !validId(authority.documentId)) return null;
    if (authority.record) return authority.record.alive ? authority.record : null;
    let record = this.popupFocusPorts.get(authority.documentId);
    if (!record) {
      record = await new Promise((resolve) => {
        const waiters = this.popupFocusWaiters.get(authority.documentId) || new Set();
        const wake = (value) => {
          clearTimeout(timer);
          waiters.delete(wake);
          if (!waiters.size) this.popupFocusWaiters.delete(authority.documentId);
          resolve(value || null);
        };
        const timer = setTimeout(() => wake(null), this.popupProofTimeout);
        waiters.add(wake);
        this.popupFocusWaiters.set(authority.documentId, waiters);
      });
    }
    if (!record?.alive || record.documentId !== authority.documentId) return null;
    authority.record = record;
    return record;
  }

  async provePopupFocus(authority, source, target = null) {
    if (!authority || authority.cancelled) throw fail("SOURCE_CHANGED");
    const record = await this.popupFocusPort(authority);
    if (authority.cancelled || !record || record.pending.size >= 4) throw fail("SOURCE_CHANGED");
    const context = await this.popupContext(authority.sender);
    if (
      authority.cancelled || !record.alive || !context ||
      context.documentId !== authority.documentId
    ) {
      throw fail("SOURCE_CHANGED");
    }
    const identity = (item) => ({
      tabId: item.tabId,
      windowId: item.windowId,
      documentId: item.documentId,
      incognito: false,
    });
    const id = freshId();
    // 每次挑战只接受对应的一次回执；超时或端口断连后旧回执不再有效。
    const accepted = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        record.pending.delete(id);
        resolve(false);
      }, this.popupProofTimeout);
      record.pending.set(id, { resolve, timer });
      try {
        record.port.postMessage({
          type: "challenge",
          id,
          source: identity(source),
          ...(target ? { target: identity(target) } : {}),
        });
      } catch (_) {
        clearTimeout(timer);
        record.pending.delete(id);
        resolve(false);
      }
    });
    if (!accepted || authority.cancelled || !record.alive) throw fail("SOURCE_CHANGED");
    if (validHttp(source.url)) await this.snapshot(source.tabId, source, { metadataOnly: true });
    else {
      const tab = await this.popupExtensionTab(identity(source), { requireActive: !target });
      if (source.url && tab.url !== source.url) throw fail("SOURCE_CHANGED");
    }
    if (target) {
      const page = this.pages.get(target.tabId);
      if (!page || page.documentId !== target.documentId || page.windowId !== source.windowId) {
        throw fail("SOURCE_CHANGED");
      }
      await this.verifyUi(page);
    }
    const [after, last, window, active, currentSource] = await Promise.all([
      this.popupContext(authority.sender),
      this.api.windows.getLastFocused({ windowTypes: ["normal"] }),
      this.api.windows.get(source.windowId),
      this.api.tabs.query({ active: true, windowId: source.windowId }),
      this.api.tabs.get(source.tabId),
    ]);
    if (
      authority.cancelled || !record.alive ||
      this.popupFocusPorts.get(authority.documentId) !== record ||
      !after || after.documentId !== authority.documentId || last?.id !== source.windowId ||
      last.incognito !== false || last.type && last.type !== "normal" ||
      window?.incognito !== false || window.type && window.type !== "normal" ||
      active.length !== 1 || active[0].id !== (target?.tabId ?? source.tabId) ||
      active[0].active !== true || active[0].windowId !== source.windowId ||
      active[0].incognito !== false ||
      active[0].url !== (target ? this.api.runtime.getURL(UI_PAGE) : source.url) ||
      active[0].pendingUrl && active[0].pendingUrl !== active[0].url ||
      currentSource?.id !== source.tabId || currentSource.windowId !== source.windowId ||
      currentSource.incognito !== false || currentSource.url !== source.url ||
      currentSource.pendingUrl && currentSource.pendingUrl !== currentSource.url
    ) throw fail("SOURCE_CHANGED");
  }

  async waitNormalFocus(windowId) {
    let timer, wake, expired = false;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve(false);
      }, this.popupProofTimeout);
    });
    try {
      while (!expired) {
        const changed = new Promise((resolve) => {
          wake = resolve;
          this.focusWaiters.add(wake);
        });
        const window = await Promise.race([this.api.windows.get(windowId), timeout]);
        if (
          window?.focused === true && window.incognito === false &&
          (!window.type || window.type === "normal")
        ) return true;
        if (expired) return false;
        await Promise.race([changed, timeout]);
        this.focusWaiters.delete(wake);
        wake = null;
      }
      return false;
    } finally {
      clearTimeout(timer);
      this.focusWaiters.delete(wake);
    }
  }

  async assertOpeningFocus(source, authority, target = null) {
    if (!target && authority?.record && !authority.record.alive) throw fail("SOURCE_CHANGED");
    if (!target && authority) {
      const context = await this.popupContext(authority.sender);
      if (
        !context || context.documentId !== authority.documentId || authority.cancelled ||
        authority.record && (!authority.record.alive ||
            this.popupFocusPorts.get(authority.documentId) !== authority.record)
      ) {
        throw fail("SOURCE_CHANGED");
      }
    }
    const window = await this.api.windows.get(source.windowId);
    if (!window || window.incognito !== false || window.type && window.type !== "normal") {
      throw fail("SOURCE_CHANGED");
    }
    if (window.focused === true) return "normal";
    if (!authority) throw fail("SOURCE_CHANGED");
    // 目标激活后弹窗可能自然关闭，只等待宿主真正恢复焦点，不主动抢焦点。
    if (target && authority.record && !authority.record.alive) {
      if (await this.waitNormalFocus(source.windowId)) return "normal";
      throw fail("SOURCE_CHANGED");
    }
    try {
      await this.provePopupFocus(authority, source, target);
      return "popup";
    } catch (error) {
      if (
        target && (!authority.record || !authority.record.alive) &&
        await this.waitNormalFocus(source.windowId)
      ) return "normal";
      throw error;
    }
  }

  beginOpening(source, entry, windowId, popupAuthority = null) {
    const expected = source?.tabId != null ? source : entry;
    const opening = {
      sourceTabId: expected?.tabId,
      sourceDocumentId: expected?.documentId,
      sourceUrl: expected?.url,
      windowId,
      tabId: null,
      reason: null,
      taken: false,
      documentReady: false,
      initRequest: null,
      wake: null,
      touchedTabs: new Set(),
      popupAuthority,
      source: expected,
    };
    opening.cancelled = new Promise((resolve) => {
      opening.abort = (reason) => {
        if (opening.reason) {
          if (opening.cleaningBlank && opening.taken) opening.wake?.();
          return;
        }
        opening.reason = reason;
        resolve(reason);
        opening.wake?.();
      };
    });
    opening.guard = async (operation) => {
      if (opening.reason) throw fail(opening.reason);
      const promise = Promise.resolve().then(async () => {
        if (opening.reason) throw fail(opening.reason);
        if (
          !opening.activationDispatched && opening.popupAuthority?.record &&
          !opening.popupAuthority.record.alive
        ) throw fail("SOURCE_CHANGED");
        while (opening.needsFocusCheck) {
          opening.needsFocusCheck = false;
          const page = opening.targetActivated && this.pages.get(opening.tabId);
          const target = page && {
            tabId: page.tabId,
            windowId: page.windowId,
            documentId: page.documentId,
            incognito: false,
          };
          await this.assertOpeningFocus(opening.source, opening.popupAuthority, target || null);
          if (opening.reason) throw fail(opening.reason);
        }
        return operation();
      });
      return await Promise.race([
        promise,
        opening.cancelled.then((reason) => {
          throw fail(reason);
        }),
      ]);
    };
    opening.timer = setTimeout(() => opening.abort("TIMEOUT"), this.openingTimeout);
    opening.timer?.unref?.();
    this.openingAttempts.add(opening);
    return opening;
  }

  markOpeningTouched(opening, tabId) {
    if (opening.touchedTabs.size >= 1024) opening.unknownTouched = true;
    else opening.touchedTabs.add(tabId);
  }

  abortOpeningForTab(tabId) {
    for (const opening of this.openingAttempts) {
      if (opening.tabId == null && tabId !== opening.sourceTabId) {
        this.markOpeningTouched(opening, tabId);
      }
      if (tabId !== opening.sourceTabId && tabId !== opening.tabId) continue;
      if (tabId === opening.tabId) opening.taken = true;
      opening.abort("SOURCE_CHANGED");
    }
  }

  isPendingBlank(tab, expected) {
    return tab?.id === expected.tabId && tab.windowId === expected.windowId &&
      tab.index === expected.index && tab.active === false && tab.incognito === false &&
      !tab.discarded && !tab.pinned && tab.url === "" &&
      tab.pendingUrl === "about:blank" && tab.status === "loading";
  }

  async waitOpeningBlank(opening, expected, source, entry, popupAuthority) {
    for (;;) {
      // 先登记唤醒再读快照，避免 tabs.get 往返期间漏掉首次空白文档提交。
      const changed = new Promise((resolve) => opening.wake = resolve);
      const tab = await opening.guard(() => this.api.tabs.get(expected.tabId));
      if (
        !tab || tab.discarded || opening.taken || opening.unknownTouched ||
        opening.touchedTabs.has(expected.tabId) || opening.documentId
      ) throw fail("SOURCE_CHANGED");
      if (tab.pinned) throw fail("SOURCE_CHANGED");
      if (globalThis.BrowserToolboxToolLauncher.isUntouchedBlankTab(tab, expected)) {
        opening.wake = null;
        return;
      }
      // Chrome 可先返回空字符串和指向 about:blank 的 pendingUrl。只等这个占位状态，
      // 不重发创建或导航，不接受其他空地址，沿用原打开超时和失焦撤销。
      if (!this.isPendingBlank(tab, expected)) throw fail("SOURCE_CHANGED");
      await opening.guard(() => changed);
      await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
    }
  }

  async waitOpeningDocument(page, opening, expected) {
    const url = this.api.runtime.getURL(UI_PAGE);
    for (;;) {
      const changed = new Promise((resolve) => opening.wake = resolve);
      const tab = await opening.guard(() => this.api.tabs.get(page.tabId));
      if (
        !page.alive || this.pages.get(page.tabId) !== page || tab.id !== expected.tabId ||
        tab.windowId !== expected.windowId || tab.incognito !== false ||
        tab.index !== expected.index || tab.active !== false || tab.discarded ||
        tab.url !== "about:blank" && tab.url !== url ||
        tab.url === "about:blank" && page.firstDocumentId && tab.pendingUrl !== url ||
        tab.pendingUrl && tab.pendingUrl !== url
      ) throw fail("SOURCE_CHANGED");
      if (
        tab.url === url && tab.status === "complete" && page.port && opening.initRequest &&
        page.documentId && page.documentId === page.firstDocumentId
      ) {
        opening.documentReady = true;
        opening.wake = null;
        return;
      }
      await opening.guard(() => changed);
    }
  }

  // 取消不能继续导航，也不阻塞调用方。只在原观察窗口内复核迟到的首个空白文档。
  async watchCancelledBlank(opening, expected) {
    opening.cleaningBlank = true;
    const finish = () => {
      if (!opening.cleaningBlank) return;
      opening.cleaningBlank = false;
      opening.wake?.();
      opening.wake = null;
      this.openingAttempts.delete(opening);
    };
    const timer = setTimeout(finish, this.openingCleanupTimeout);
    timer?.unref?.();
    const owned = () => opening.cleaningBlank && this.openingAttempts.has(opening) &&
      !opening.taken && !opening.unknownTouched && !opening.documentId &&
      !opening.touchedTabs.has(expected.tabId);
    try {
      // 登记后立即重读，补上首次清理读取与登记之间可能已送达的提交事件。
      while (owned()) {
        const changed = new Promise((resolve) => opening.wake = resolve);
        const tab = await this.api.tabs.get(expected.tabId);
        if (!owned()) return;
        if (this.isPendingBlank(tab, expected)) {
          await changed;
          continue;
        }
        if (
          !tab?.pinned && !tab?.discarded &&
          globalThis.BrowserToolboxToolLauncher.isUntouchedBlankTab(tab, expected)
        ) {
          if (tab.pendingUrl) {
            await changed;
            continue;
          }
          await this.api.tabs.remove?.(expected.tabId);
        }
        return;
      }
    } catch (_) { /* 无法确认归属时保留标签。 */ }
    finally {
      clearTimeout(timer);
      finish();
    }
  }

  async cleanupOpeningTarget(opening, created, page = null) {
    if (
      !created || opening.taken || opening.unknownTouched ||
      opening.touchedTabs.has(created.id) || !this.openingAttempts.has(opening)
    ) return;
    const expected = {
      tabId: created.id,
      windowId: opening.windowId,
      incognito: false,
      index: created.index,
    };
    opening.tabId ??= created.id;
    let currentAttempt = true, timer;
    const cleanup = async () => {
      const current = await this.api.tabs.get(created.id);
      if (!currentAttempt || current?.discarded || current?.pinned) return;
      if (!opening.navigating && (this.isPendingBlank(current, expected) ||
        current?.pendingUrl && globalThis.BrowserToolboxToolLauncher.isUntouchedBlankTab(current, expected))) {
        void this.watchCancelledBlank(opening, expected);
        return;
      }
      let untouched = !opening.documentId &&
        globalThis.BrowserToolboxToolLauncher.isUntouchedBlankTab(current, expected);
      if (
        !untouched && !opening.revealed && page?.documentId &&
        page.documentId === page.firstDocumentId && current.id === expected.tabId &&
        current.windowId === expected.windowId && current.index === expected.index &&
        current.incognito === false && current.active === false && !current.discarded &&
        current.status === "complete" && current.url === this.api.runtime.getURL(UI_PAGE) &&
        (!current.pendingUrl || current.pendingUrl === current.url)
      ) {
        await this.extensionDocument(created.id, page.documentId, this.api.runtime.getURL(UI_PAGE));
        if (!currentAttempt) return;
        const latest = await this.api.tabs.get(created.id);
        if (!currentAttempt) return;
        untouched = latest.id === expected.tabId && latest.windowId === expected.windowId &&
          latest.index === expected.index && latest.incognito === false &&
          latest.active === false &&
          !latest.discarded && latest.status === "complete" && latest.url === current.url &&
          (!latest.pendingUrl || latest.pendingUrl === latest.url);
      }
      if (
        currentAttempt && this.openingAttempts.has(opening) && untouched &&
        !opening.taken && !opening.unknownTouched &&
        !opening.touchedTabs.has(created.id)
      ) {
        await this.api.tabs.remove?.(created.id);
      }
    };
    try {
      await Promise.race([
        cleanup(),
        new Promise((resolve) => timer = setTimeout(resolve, this.openingCleanupTimeout)),
      ]);
    } catch (_) { /* 不能证明仍是未接管的标签时保留。 */ }
    currentAttempt = false;
    clearTimeout(timer);
  }

  async snapshot(tabId, expected = null, { metadataOnly = false } = {}) {
    if (!Number.isInteger(tabId)) throw fail("INVALID_OPTIONS");
    let tab;
    try {
      tab = await this.api.tabs.get(tabId);
    } catch (_) {
      throw fail("SOURCE_CHANGED");
    }
    if (!tab || tab.incognito === true) {
      throw fail(tab?.incognito ? "INCOGNITO_UNAVAILABLE" : "SOURCE_CHANGED");
    }
    if (tab.discarded || tab.status === "loading") throw fail("UNLOADED");
    if (!validHttp(tab.url)) throw fail("RESTRICTED");
    if (size(tab.url) > 4096) throw fail("LIMIT");
    let frame;
    try {
      frame = await this.api.webNavigation.getFrame({ tabId, frameId: 0 });
    } catch (_) { /* 拒绝不可验证身份。 */ }
    if (!frame || typeof frame.documentId !== "string") throw fail("DOCUMENT_ID_UNAVAILABLE");
    if (frame.documentLifecycle && frame.documentLifecycle !== "active" || frame.url !== tab.url) {
      throw fail("SOURCE_CHANGED");
    }
    if (
      expected && (expected.tabId !== tab.id || expected.windowId !== tab.windowId ||
        expected.incognito !== (tab.incognito === true) || expected.url !== tab.url ||
        expected.documentId !== frame.documentId)
    ) {
      throw fail("SOURCE_CHANGED");
    }
    // 入口只绑定窗口和文档；是否读取正文由各目标在提交后单独判断。
    if (metadataOnly) return { tab, documentId: frame.documentId };
    let permitted = false;
    try {
      const url = new URL(tab.url);
      permitted = await this.api.permissions.contains({
        origins: [`${url.protocol}//${url.hostname}/*`],
      });
    } catch (_) { /* 无法验证权限即拒绝。 */ }
    if (!permitted) throw fail("PERMISSION_DENIED");
    if (this.paused(tabId) || !await this.settings(tab.url) || this.paused(tabId)) {
      throw fail("DISABLED");
    }
    return { tab, documentId: frame.documentId };
  }

  ref({ tab, documentId }) {
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      incognito: tab.incognito === true,
      url: tab.url,
      documentId,
    };
  }

  async extensionDocument(tabId, documentId, expectedUrl) {
    let frame = null;
    try {
      frame = await this.api.webNavigation.getFrame({ tabId, frameId: 0 });
    } catch (_) { /* 允许原生上下文证明扩展文档。 */ }
    if (
      frame &&
      (frame.documentId !== documentId ||
        frame.documentLifecycle && frame.documentLifecycle !== "active")
    ) {
      throw fail("SOURCE_CHANGED");
    }
    if (frame?.documentId === documentId) return true;
    if (!this.api.runtime.getContexts) throw fail("DOCUMENT_ID_UNAVAILABLE");
    const contexts = await this.api.runtime.getContexts({ documentIds: [documentId] });
    if (
      !contexts.some((context) =>
        context.documentId === documentId && context.tabId === tabId &&
        context.frameId === 0 && context.incognito === false &&
        context.documentUrl?.split(/[?#]/)[0] === expectedUrl
      )
    ) {
      throw fail("SOURCE_CHANGED");
    }
    return true;
  }

  async verifyUi(page) {
    if (this.expireIfIdle(page)) throw fail("TIMEOUT");
    if (!page.alive || !page.port || !page.documentId) throw fail("SESSION_ENDED");
    let tab;
    try {
      tab = await this.api.tabs.get(page.tabId);
    } catch (_) {
      throw fail("SESSION_ENDED");
    }
    if (
      !tab || tab.incognito || tab.windowId !== page.windowId ||
      tab.url?.split(/[?#]/)[0] !== this.api.runtime.getURL(UI_PAGE)
    ) {
      throw fail("SESSION_ENDED");
    }
    await this.extensionDocument(page.tabId, page.documentId, this.api.runtime.getURL(UI_PAGE));
    if (!await this.settings("")) throw fail("DISABLED");
    if (this.expireIfIdle(page)) throw fail("TIMEOUT");
    if (!page.alive) throw fail("SESSION_ENDED");
    return tab;
  }

  async restartExpired(sender) {
    const tab = sender?.tab, expired = this.expiredDocuments.get(tab?.id);
    if (
      !expired || sender.id !== this.api.runtime.id || sender.frameId !== 0 ||
      sender.documentId !== expired.documentId || sender.url !== this.api.runtime.getURL(UI_PAGE) ||
      tab.url !== sender.url || tab.incognito !== false || tab.windowId !== expired.windowId ||
      this.pages.has(tab.id)
    ) return { ok: false, code: "PERMISSION_DENIED" };
    // 同步消费一次性入口。后续仍须经过打开流程的原生文档、焦点、设置和新端口校验。
    this.expiredDocuments.delete(tab.id);
    if (tab.pendingUrl != null) return { ok: false, code: "PERMISSION_DENIED" };
    return await this.openPage(null, null, tab.windowId, {
      tabId: tab.id,
      windowId: tab.windowId,
      documentId: sender.documentId,
      url: sender.url,
      incognito: false,
      freshSearch: true,
    });
  }

  async openCommand({ tab, sender, popupSource, showClips = false } = {}) {
    if (popupSource !== undefined) {
      if (
        tab != null || !popupSource || typeof popupSource !== "object" ||
        !this.popupGrants.has(popupSource)
      ) {
        return { ok: false, code: "PERMISSION_DENIED" };
      }
      const grant = this.popupGrants.get(popupSource);
      this.popupGrants.delete(popupSource);
      try {
        if (grant.expires < this.now()) throw fail("PERMISSION_DENIED");
        const context = await this.popupContext(sender);
        if (!context || context.documentId !== grant.documentId) throw fail("PERMISSION_DENIED");
        const authority = { documentId: context.documentId, sender };
        const bound = await this.popupSource(popupSource.source, authority);
        if ((bound.entry ? "extension" : "http") !== popupSource.kind) throw fail("SOURCE_CHANGED");
        if ((bound.entry?.url || bound.url) !== grant.expectedUrl) throw fail("SOURCE_CHANGED");
        return this.openPage(bound, null, bound.windowId, bound.entry, authority, null, showClips);
      } catch (error) {
        return { ok: false, code: codeOf(error) };
      }
    }
    if (tab?.incognito === true || sender?.tab?.incognito === true) {
      return { ok: false, code: "INCOGNITO_UNAVAILABLE" };
    }
    let source = null;
    if (tab && Number.isInteger(tab.id)) {
      try {
        const found = await this.snapshot(
          tab.id,
          tab.documentId ? { ...tab, tabId: tab.id } : null,
          { metadataOnly: true },
        );
        if (
          sender?.url && validHttp(sender.url) &&
          (sender.tab?.id !== tab.id || sender.documentId !== found.documentId)
        ) throw fail("SOURCE_CHANGED");
        if (tab.windowId !== found.tab.windowId) throw fail("SOURCE_CHANGED");
        source = this.ref(found);
      } catch (error) {
        return { ok: false, code: error?.code === "DISABLED" ? "TOOLS_DISABLED" : codeOf(error) };
      }
    }
    let placement = source?.windowId, entry = null;
    if (placement == null && sender?.tab?.id != null) {
      try {
        const owner = await this.api.tabs.get(sender.tab.id);
        if (owner.incognito || owner.windowId !== sender.tab.windowId) throw fail("SOURCE_CHANGED");
        await this.extensionDocument(owner.id, sender.documentId, sender.url?.split(/[?#]/)[0]);
        placement = owner.windowId;
        entry = {
          tabId: owner.id,
          windowId: owner.windowId,
          url: owner.url,
          documentId: sender.documentId,
          incognito: false,
        };
      } catch (_) {
        return { ok: false, code: "SOURCE_CHANGED" };
      }
    }
    return this.openPage(source, null, placement, entry, null, null, showClips);
  }

  async popupContext(sender) {
    if (
      sender?.id !== this.api.runtime.id || sender.tab ||
      sender.frameId != null && sender.frameId !== 0 ||
      sender.documentId != null && !validId(sender.documentId) ||
      ![
        this.api.runtime.getURL("pages/action.html"),
        this.api.runtime.getURL("pages/command_center.html"),
      ]
        .includes(sender.url?.split(/[?#]/)[0]) ||
      !this.api.runtime.getContexts
    ) return null;
    try {
      const hasDocumentId = validId(sender.documentId);
      const contexts = await this.api.runtime.getContexts(
        hasDocumentId ? { documentIds: [sender.documentId] } : { contextTypes: ["POPUP"] },
      );
      // Chrome 的 popup 消息可能没有 documentId；仅有唯一原生 popup 时才能证明所属文档。
      if (!hasDocumentId && contexts.length !== 1) return null;
      const matches = contexts.filter((item) =>
        validId(item.documentId) &&
        (!hasDocumentId || item.documentId === sender.documentId) && item.contextType === "POPUP" &&
        item.incognito === false &&
        item.documentUrl?.split(/[?#]/)[0] === sender.url?.split(/[?#]/)[0]
      );
      return matches.length === 1 ? matches[0] : null;
    } catch (_) {
      return null;
    }
  }

  async openPopup({ source, sender } = {}) {
    if (
      sender?.id !== this.api.runtime.id ||
      sender.url?.split(/[?#]/)[0] !== this.api.runtime.getURL("pages/action.html") ||
      sender.tab || sender.frameId != null && sender.frameId !== 0
    ) return { ok: false, code: "PERMISSION_DENIED" };
    const context = await this.popupContext(sender);
    if (!context || context.contextType !== "POPUP" || source?.incognito === true) {
      return { ok: false, code: "INCOGNITO_UNAVAILABLE" };
    }
    if (!source || !Number.isInteger(source.tabId)) return { ok: false, code: "NO_SOURCE" };
    try {
      const authority = { documentId: context.documentId, sender };
      const ref = await this.popupSource(source, authority);
      return this.openPage(ref, null, ref.windowId, ref.entry, authority);
    } catch (error) {
      return { ok: false, code: codeOf(error) };
    }
  }

  async popupSource(source, authority = null, { deferFocus = false } = {}) {
    if (
      !source ||
      Object.keys(source).some((key) =>
        !["tabId", "windowId", "url", "incognito", "documentId"].includes(key)
      ) ||
      source.incognito !== false || !Number.isInteger(source.tabId) ||
      !Number.isInteger(source.windowId) || !validId(source.documentId) ||
      Object.hasOwn(source, "url") && !validHttp(source.url)
    ) throw fail("SOURCE_CHANGED");
    const [active] = await this.api.tabs.query({ active: true, windowId: source.windowId });
    const window = await this.api.windows.get(source.windowId);
    if (
      !window || window.incognito !== false || window.type && window.type !== "normal" ||
      active?.id !== source.tabId
    ) throw fail("SOURCE_CHANGED");
    if (deferFocus && window.focused !== true) {
      const last = await this.api.windows.getLastFocused({ windowTypes: ["normal"] });
      if (
        last?.id !== source.windowId || last.incognito !== false ||
        last.type && last.type !== "normal"
      ) throw fail("SOURCE_CHANGED");
    }
    if (Object.hasOwn(source, "url")) {
      const ref = this.ref(await this.snapshot(source.tabId, source, { metadataOnly: true }));
      if (!deferFocus) await this.assertOpeningFocus(ref, authority);
      return ref;
    }
    const tab = await this.popupExtensionTab(source);
    const entry = { ...source, url: tab.url, popupExtension: true };
    if (!deferFocus) await this.assertOpeningFocus(entry, authority);
    return { windowId: source.windowId, entry };
  }

  async popupExtensionTab(source, { requireActive = true } = {}) {
    if (!this.api.runtime.getContexts) throw fail("DOCUMENT_ID_UNAVAILABLE");
    let tab, contexts, frame;
    try {
      [tab, contexts, frame] = await Promise.all([
        this.api.tabs.get(source.tabId),
        this.api.runtime.getContexts({ documentIds: [source.documentId] }),
        this.api.webNavigation.getFrame({ tabId: source.tabId, frameId: 0 }).catch(() => null),
      ]);
    } catch (_) {
      throw fail("DOCUMENT_ID_UNAVAILABLE");
    }
    if (
      !tab || tab.id !== source.tabId || tab.windowId !== source.windowId ||
      tab.incognito !== false || requireActive && tab.active !== true || tab.discarded ||
      tab.status === "loading" ||
      typeof tab.url !== "string" || tab.pendingUrl && tab.pendingUrl !== tab.url
    ) throw fail("SOURCE_CHANGED");
    let url, own;
    try {
      url = new URL(tab.url);
      own = new URL(this.api.runtime.getURL(""));
    } catch (_) {
      throw fail("SOURCE_CHANGED");
    }
    if (url.protocol !== own.protocol || url.host !== own.host || url.username || url.password) {
      throw fail("SOURCE_CHANGED");
    }
    if (!Array.isArray(contexts) || contexts.length !== 1) throw fail("DOCUMENT_ID_UNAVAILABLE");
    const context = contexts[0];
    if (
      context.documentId !== source.documentId || context.contextType !== "TAB" ||
      context.tabId !== source.tabId || context.windowId !== source.windowId ||
      context.frameId !== 0 || context.incognito !== false ||
      context.documentUrl !== tab.url ||
      context.documentLifecycle && context.documentLifecycle !== "active"
    ) {
      throw fail("SOURCE_CHANGED");
    }
    if (
      frame && (frame.documentId !== source.documentId || frame.url !== tab.url ||
        frame.frameId != null && frame.frameId !== 0 ||
        frame.documentLifecycle && frame.documentLifecycle !== "active")
    ) throw fail("SOURCE_CHANGED");
    return tab;
  }

  async bindPopupPanel({ sender, source } = {}) {
    const context = await this.popupContext(sender);
    if (
      !context || context.contextType !== "POPUP" || sender.url?.split(/[?#]/)[0] !==
        this.api.runtime.getURL("pages/command_center.html")
    ) return { ok: false, code: "INCOGNITO_UNAVAILABLE" };
    if (!source) return { ok: false, code: "NO_SOURCE" };
    try {
      // 面板初始化只保存原生核验过的引用；执行 ft 时再确认焦点，不阻塞其他命令。
      const ref = await this.popupSource(source, { documentId: context.documentId, sender }, {
        deferFocus: true,
      });
      const kind = ref.entry ? "extension" : "http";
      const boundSource = kind === "extension"
        ? {
          tabId: source.tabId,
          windowId: source.windowId,
          documentId: source.documentId,
          incognito: false,
        }
        : ref;
      const previous = this.popupBindings.get(context.documentId);
      clearTimeout(previous?.timer);
      while (this.popupBindings.size >= 128) {
        const oldest = this.popupBindings.keys().next().value;
        clearTimeout(this.popupBindings.get(oldest)?.timer);
        this.popupBindings.delete(oldest);
      }
      const entry = {
        kind,
        source: boundSource,
        expectedUrl: ref.entry?.url || ref.url,
        expires: this.now() + 120000,
      };
      entry.timer = setTimeout(() => {
        if (this.popupBindings.get(context.documentId) === entry) {
          this.popupBindings.delete(context.documentId);
        }
      }, 120000);
      entry.timer?.unref?.();
      this.popupBindings.set(context.documentId, entry);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: codeOf(error) };
    }
  }

  async takePopupPanel({ sender } = {}) {
    const context = await this.popupContext(sender);
    const entry = context && this.popupBindings.get(context.documentId);
    if (!entry || context.contextType !== "POPUP" || entry.expires < this.now()) return null;
    this.popupBindings.delete(context.documentId);
    clearTimeout(entry.timer);
    try {
      const bound = await this.popupSource(entry.source, {
        documentId: context.documentId,
        sender,
      });
      if ((bound.entry ? "extension" : "http") !== entry.kind) return null;
      if ((bound.entry?.url || bound.url) !== entry.expectedUrl) return null;
      const grant = Object.freeze({ kind: entry.kind, source: Object.freeze({ ...entry.source }) });
      this.popupGrants.set(grant, {
        documentId: context.documentId,
        expectedUrl: entry.expectedUrl,
        expires: this.now() + 10000,
      });
      return grant;
    } catch (_) {
      return null;
    }
  }

  async openSelected({ sender, items } = {}) {
    if (
      sender?.id !== this.api.runtime.id || sender.frameId !== 0 ||
      sender.url !== this.api.runtime.getURL("pages/tab_list.html") ||
      !Number.isInteger(sender.tab?.id) || !validId(sender.documentId)
    ) return { ok: false, code: "PERMISSION_DENIED" };
    if (sender.tab.incognito) return { ok: false, code: "INCOGNITO_UNAVAILABLE" };
    if (!Array.isArray(items) || !items.length || items.length > 5000) {
      return { ok: false, code: "INVALID_OPTIONS" };
    }
    try {
      const owner = await this.api.tabs.get(sender.tab.id);
      if (owner.incognito || owner.windowId !== sender.tab.windowId || owner.url !== sender.url) {
        throw fail("PERMISSION_DENIED");
      }
      await this.extensionDocument(owner.id, sender.documentId, sender.url);
      const selected = [], seen = new Set();
      let bytes = 0;
      for (const item of items) {
        if (
          !item || Object.keys(item).some((key) =>
            !["tabId", "windowId", "url", "incognito", "documentId"].includes(key)
          ) ||
          seen.has(item.tabId)
        ) {
          throw fail("INVALID_OPTIONS");
        }
        seen.add(item.tabId);
        if (
          !Number.isInteger(item.tabId) || !Number.isInteger(item.windowId) ||
          item.incognito !== false ||
          !validHttp(item.url) || !validId(item.documentId) || size(item.url) > 4096
        ) {
          throw fail("INVALID_OPTIONS");
        }
        let tab = null, frame = null;
        try {
          [tab, frame] = await Promise.all([
            this.api.tabs.get(item.tabId),
            this.api.webNavigation.getFrame({ tabId: item.tabId, frameId: 0 }),
          ]);
        } catch (_) {
          /* 失效项在提交后单独跳过。 */
        }
        const same = tab?.url === item.url && tab.windowId === item.windowId &&
          tab.incognito === false &&
          frame?.documentId === item.documentId;
        const source = same
          ? globalThis.BrowserToolboxSelectionQuote.cleanSource(tab.title || "", item.url)
          : null;
        const ref = {
          tabId: item.tabId,
          windowId: item.windowId,
          incognito: false,
          url: item.url,
          documentId: item.documentId,
          index: same ? tab.index : selected.length,
          title: (source?.title || "").slice(0, 512),
        };
        bytes += size(ref);
        if (bytes > MAX_BYTES / 2) {
          throw fail("LIMIT");
        }
        selected.push(ref);
      }
      return this.openPage({
        windowId: owner.windowId,
        entry: {
          tabId: owner.id,
          windowId: owner.windowId,
          url: owner.url,
          documentId: sender.documentId,
          incognito: false,
        },
      }, selected);
    } catch (error) {
      return { ok: false, code: error?.code === "DISABLED" ? "TOOLS_DISABLED" : codeOf(error) };
    }
  }

  async verifyOpeningSource(
    source,
    entry = source?.entry,
    { allowOwnResult = false, popupAuthority = null } = {},
  ) {
    const expected = source?.tabId != null ? source : entry;
    if (
      !expected || !Number.isInteger(expected.tabId) || !Number.isInteger(expected.windowId) ||
      expected.incognito !== false || !validId(expected.documentId)
    ) throw fail("NO_SOURCE");
    let tab;
    if (source?.tabId != null) {
      ({ tab } = await this.snapshot(expected.tabId, expected, { metadataOnly: true }));
    } else if (expected.popupExtension === true) {
      tab = await this.popupExtensionTab({
        tabId: expected.tabId,
        windowId: expected.windowId,
        documentId: expected.documentId,
        incognito: false,
      }, { requireActive: !allowOwnResult });
      if (tab.url !== expected.url) throw fail("SOURCE_CHANGED");
    } else {
      tab = await this.api.tabs.get(expected.tabId);
      if (
        expected.freshSearch && (tab?.id !== expected.tabId || tab.pendingUrl != null) ||
        !tab || tab.windowId !== expected.windowId || tab.incognito !== false ||
        tab.url !== expected.url
      ) {
        throw fail("SOURCE_CHANGED");
      }
      await this.extensionDocument(tab.id, expected.documentId, expected.url.split(/[?#]/)[0]);
    }
    const [current, window] = await Promise.all([
      this.api.tabs.get(tab.id),
      this.api.windows.get(expected.windowId),
    ]);
    if (
      expected.freshSearch && (current?.id !== expected.tabId || current.pendingUrl != null) ||
      !current || current.windowId !== expected.windowId || current.incognito !== false ||
      current.url !== expected.url || !window ||
      window.incognito !== false || window.type && window.type !== "normal"
    ) throw fail("SOURCE_CHANGED");
    let target = null;
    if (current.active !== true) {
      if (!allowOwnResult) throw fail("SOURCE_CHANGED");
      const [active] = await this.api.tabs.query({ active: true, windowId: expected.windowId });
      const own = this.pages.get(active?.id);
      if (
        !own?.alive || own.windowId !== expected.windowId || active.incognito !== false ||
        active.active !== true ||
        (active.pendingUrl || active.url) !== this.api.runtime.getURL(UI_PAGE)
      ) {
        throw fail("SOURCE_CHANGED");
      }
      target = {
        tabId: own.tabId,
        windowId: own.windowId,
        documentId: own.documentId,
        incognito: false,
      };
    }
    await this.assertOpeningFocus(expected, popupAuthority, target);
  }

  async openPage(
    source,
    selected,
    placementWindowId = source?.windowId,
    entry = source?.entry,
    popupAuthority = null,
    selectionHandoff = null,
    showClips = false,
  ) {
    // 从结果页自身发起时只允许复用本人，不能误激活同窗另一份结果。
    const ownResult = entry?.popupExtension === true &&
        entry.url?.split(/[?#]/)[0] === this.api.runtime.getURL(UI_PAGE)
      ? entry.tabId
      : null;
    const key = entry?.freshSearch
      ? Symbol()
      : ownResult == null
      ? source?.windowId ?? `unbound:${placementWindowId}`
      : `own-result:${ownResult}:${entry.documentId}`;
    const pending = this.opening.get(key);
    if (pending) {
      if (selectionHandoff || showClips) return { ok: false, code: "BUSY" };
      if (!await this.settings("")) return { ok: false, code: "TOOLS_DISABLED" };
      try {
        await this.verifyOpeningSource(source, entry, { allowOwnResult: true, popupAuthority });
      } catch (error) {
        return { ok: false, code: codeOf(error) };
      }
      const result = await pending.task;
      if (!result.ok || !selected?.length) return result;
      const page = pending.page;
      if (!page || page.openingRevision !== pending.pageRevision) {
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      try {
        await this.verifyOpeningSource(source, entry, { allowOwnResult: true, popupAuthority });
        const [active] = await this.api.tabs.query({ active: true, windowId: page.windowId });
        if (
          this.pages.get(page.tabId) !== page || !page.alive ||
          page.openingRevision !== pending.pageRevision || active?.id !== page.tabId ||
          active.incognito !== false ||
          (active.pendingUrl || active.url) !== this.api.runtime.getURL(UI_PAGE)
        ) {
          throw fail("SOURCE_CHANGED");
        }
      } catch (error) {
        return { ok: false, code: codeOf(error) };
      }
      page.proposedSelected = selected;
      this.post(page, { type: "selectionOffered", count: selected.length });
      return { ok: true, reused: true };
    }
    // 从首次异步读取设置开始观察来源，避免切走再返回后误执行旧意图。
    const opening = this.beginOpening(source, entry, placementWindowId, popupAuthority);
    if (selectionHandoff) selectionHandoff.opening = opening;
    const record = { task: null, page: null, pageRevision: 0 };
    const task = (async () => {
      try {
        if (!await opening.guard(() => this.settings(""))) {
          return { ok: false, code: "TOOLS_DISABLED" };
        }
        if (popupAuthority) {
          // 即使主窗已聚焦，也绑定同一弹窗端口；关闭弹窗会撤销未完成的打开。
          const port = await opening.guard(() => this.popupFocusPort(popupAuthority));
          const context = await opening.guard(() => this.popupContext(popupAuthority.sender));
          if (
            !port || !port.alive || !context || context.documentId !== popupAuthority.documentId
          ) {
            throw fail("SOURCE_CHANGED");
          }
        }
      } catch (error) {
        return { ok: false, code: codeOf(error) };
      }
      for (const page of entry?.freshSearch ? [] : this.pages.values()) {
        if (ownResult != null) {
          if (
            !page.alive || page.tabId !== ownResult || page.windowId !== entry.windowId ||
            !page.port || page.documentId !== entry.documentId
          ) continue;
        } else if (
          !page.alive || page.sourceWindowId !== (source?.windowId ?? null) ||
          source?.windowId == null && page.windowId !== placementWindowId
        ) continue;
        // 未绑定或仍在打开的页面不能接收定位消息，也不能因此提前激活。
        if (showClips && (page.opening || !page.port || !page.documentId)) {
          return { ok: false, code: "BUSY" };
        }
        try {
          if (page.port) await opening.guard(() => this.verifyUi(page));
          else {
            const existing = await opening.guard(() => this.api.tabs.get(page.tabId));
            if (
              existing.incognito || existing.windowId !== page.windowId ||
              (existing.pendingUrl || existing.url) !== this.api.runtime.getURL(UI_PAGE)
            ) {
              throw fail("SOURCE_CHANGED");
            }
          }
        } catch (error) {
          if (opening.reason) return { ok: false, code: opening.reason };
          this.closePage(page, "SOURCE_CHANGED");
          continue;
        }
        try {
          await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
          opening.tabId = page.tabId;
          if (selectionHandoff) {
            await opening.guard(() => this.prepareSelectionTarget(selectionHandoff, page, true));
            await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
            await opening.guard(() => this.verifyUi(page));
            if (
              !selectionHandoff.alive || page.port !== selectionHandoff.port ||
              page.documentId !== selectionHandoff.targetDocumentId
            ) throw fail("RESULT_UNKNOWN");
          }
          await opening.guard(() => {
            if (selectionHandoff) {
              if (!selectionHandoff.alive) throw fail("RESULT_UNKNOWN");
              selectionHandoff.dispatched = true;
            }
            opening.activationDispatched = true;
            return this.api.tabs.update(page.tabId, { active: true });
          });
          opening.targetActivated = true;
          const target = {
            tabId: page.tabId,
            windowId: page.windowId,
            documentId: page.documentId,
            incognito: false,
          };
          for (;;) {
            await opening.guard(() =>
              this.assertOpeningFocus(opening.source, popupAuthority, target)
            );
            if (page.port) await opening.guard(() => this.verifyUi(page));
            const current = await opening.guard(() => this.api.tabs.get(page.tabId));
            if (opening.needsFocusCheck) continue;
            if (
              !page.alive || this.pages.get(page.tabId) !== page || !current?.active ||
              current.windowId !== page.windowId || current.incognito !== false ||
              (current.pendingUrl || current.url) !== this.api.runtime.getURL(UI_PAGE)
            ) throw fail("SOURCE_CHANGED");
            break;
          }
          if (selectionHandoff) {
            await opening.guard(() => this.verifySelectionTarget(selectionHandoff));
          }
          if (selected?.length) {
            page.proposedSelected = selected;
            this.post(page, { type: "selectionOffered", count: selected.length });
          }
          page.openingRevision = (page.openingRevision || 0) + 1;
          record.page = page;
          record.pageRevision = page.openingRevision;
          return { ok: true, reused: true };
        } catch (error) {
          return { ok: false, code: codeOf(error) };
        }
      }
      let tab, page, expected;
      try {
        const options = { url: "about:blank", active: false };
        if (!Number.isInteger(placementWindowId)) return { ok: false, code: "NO_SOURCE" };
        await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
        const placement = await opening.guard(() => this.api.windows.get(placementWindowId));
        if (placement.incognito !== false || placement.type && placement.type !== "normal") {
          return { ok: false, code: "INCOGNITO_UNAVAILABLE" };
        }
        options.windowId = placementWindowId;
        tab = await opening.guard(() => {
          opening.creating = true;
          return this.api.tabs.create(options).then(async (created) => {
            opening.created = created;
            if (opening.finished && opening.reason) {
              await this.cleanupOpeningTarget(opening, created);
            }
            return created;
          }).finally(() => {
            opening.creating = false;
            if (opening.finished) {
              clearTimeout(opening.lateTimer);
              if (!opening.cleaningBlank) this.openingAttempts.delete(opening);
            }
          });
        });
        if (!tab || tab.incognito || tab.windowId !== placementWindowId) {
          return { ok: false, code: "INCOGNITO_UNAVAILABLE" };
        }
        opening.tabId = tab.id;
        page = {
          alive: true,
          tabId: tab.id,
          windowId: tab.windowId,
          sourceWindowId: source?.windowId ?? null,
          selected,
          proposedSelected: null,
          documentId: null,
          port: null,
          generation: 0,
          session: null,
          seen: new Set(),
          timer: null,
          opening,
        };
        this.pages.set(tab.id, page);
        this.touch(page);
        expected = { tabId: tab.id, windowId: tab.windowId, incognito: false, index: tab.index };
        await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
        await this.waitOpeningBlank(opening, expected, source, entry, popupAuthority);
        if (entry?.freshSearch) {
          await opening.guard(() => this.verifyOpeningSource(source, entry));
        }
        // 先让已登记的后台页完成文档和端口绑定，再根据同一次打开的意图激活。
        await opening.guard(() => {
          opening.navigating = true;
          return this.api.tabs.update(tab.id, { url: this.api.runtime.getURL(UI_PAGE) });
        });
        await this.waitOpeningDocument(page, opening, expected);
        await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
        await opening.guard(() => this.verifyUi(page));
        await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
        let current = await opening.guard(() => this.api.tabs.get(tab.id));
        if (
          !page.alive || this.pages.get(tab.id) !== page || current.id !== expected.tabId ||
          current.windowId !== expected.windowId || current.incognito !== false ||
          current.index !== expected.index || current.active !== false || current.discarded ||
          current.status !== "complete" || current.url !== this.api.runtime.getURL(UI_PAGE) ||
          current.pendingUrl && current.pendingUrl !== current.url
        ) throw fail("SOURCE_CHANGED");
        if (selectionHandoff) {
          await opening.guard(() => this.prepareSelectionTarget(selectionHandoff, page, false));
          await opening.guard(() => this.verifyOpeningSource(source, entry, { popupAuthority }));
          current = await opening.guard(() => this.api.tabs.get(tab.id));
          if (
            !selectionHandoff.alive || page.port !== selectionHandoff.port ||
            page.documentId !== selectionHandoff.targetDocumentId ||
            current.windowId !== expected.windowId ||
            current.index !== expected.index || current.incognito !== false ||
            current.active !== false ||
            current.url !== this.api.runtime.getURL(UI_PAGE) ||
            current.pendingUrl && current.pendingUrl !== current.url
          ) throw fail("SOURCE_CHANGED");
        }
        if (entry?.freshSearch) {
          await opening.guard(() => this.verifyOpeningSource(source, entry));
        }
        opening.revealed = true;
        await opening.guard(() => {
          if (selectionHandoff) {
            if (!selectionHandoff.alive) throw fail("RESULT_UNKNOWN");
            selectionHandoff.dispatched = true;
          }
          opening.activationDispatched = true;
          return this.api.tabs.update(tab.id, { active: true });
        });
        opening.targetActivated = true;
        await opening.guard(() => this.verifyUi(page));
        const target = {
          tabId: page.tabId,
          windowId: page.windowId,
          documentId: page.documentId,
          incognito: false,
        };
        const request = opening.initRequest;
        const { value } = await opening.guard(() => this.handle(page, request));
        for (;;) {
          const focus = await opening.guard(() =>
            this.assertOpeningFocus(opening.source, popupAuthority, target)
          );
          // 激活后旧页不再是活动标签，放行初始化前仍需核对原文档及待提交导航。
          if (entry?.freshSearch) {
            await opening.guard(() =>
              this.extensionDocument(entry.tabId, entry.documentId, entry.url)
            );
          }
          const [activated, window, previous] = await opening.guard(() =>
            Promise.all([
              this.api.tabs.get(tab.id),
              this.api.windows.get(expected.windowId),
              ...(entry?.freshSearch ? [this.api.tabs.get(entry.tabId)] : []),
            ])
          );
          if (
            entry?.freshSearch &&
            (previous?.id !== entry.tabId || previous.windowId !== entry.windowId ||
              previous.incognito !== false || previous.url !== entry.url || previous.pendingUrl != null)
          ) throw fail("SOURCE_CHANGED");
          if (opening.reason) throw fail(opening.reason);
          if (opening.needsFocusCheck) continue;
          if (
            !page.alive || this.pages.get(tab.id) !== page || activated.id !== expected.tabId ||
            activated.windowId !== expected.windowId || activated.incognito !== false ||
            activated.index !== expected.index || activated.active !== true ||
            activated.discarded ||
            activated.status !== "complete" || activated.url !== this.api.runtime.getURL(UI_PAGE) ||
            activated.pendingUrl && activated.pendingUrl !== activated.url ||
            window?.focused !== true && (focus !== "popup" || !popupAuthority?.record?.alive) ||
            window.incognito !== false ||
            window.type && window.type !== "normal"
          ) throw fail("SOURCE_CHANGED");
          break;
        }
        if (selectionHandoff) {
          await opening.guard(() => this.verifySelectionTarget(selectionHandoff));
        }
        // 初次 init 回执在激活成功后放行，避免页面在后台初始化时抢焦点。
        page.lastRequest = Number(request.id.slice(1));
        if (!this.touch(page)) throw fail("TIMEOUT");
        page.opening = null;
        this.post(page, { id: request.id, ok: true, value, idleDeadline: page.idleDeadline });
        page.openingRevision = (page.openingRevision || 0) + 1;
        record.page = page;
        record.pageRevision = page.openingRevision;
        return { ok: true, reused: false };
      } catch (error) {
        const code = codeOf(error);
        if (page) this.closePage(page, code);
        if (tab || opening.created) {
          await this.cleanupOpeningTarget(opening, tab || opening.created, page);
        }
        return { ok: false, code };
      }
    })();
    record.task = task;
    this.opening.set(key, record);
    try {
      const result = await task;
      if (result.ok && showClips) {
        // 最后一次异步读取也可能跨过期限。通知前同步复核，不续期、不重放。
        const page = record.page;
        if (this.expireIfIdle(page) || !this.post(page, { type: "showClips" })) {
          return { ok: false, code: "SESSION_ENDED" };
        }
      }
      return result;
    } finally {
      if (this.opening.get(key) === record) this.opening.delete(key);
      if (popupAuthority) popupAuthority.cancelled = true;
      clearTimeout(opening.timer);
      if (!opening.cleaningBlank) opening.wake = null;
      opening.finished = true;
      if (opening.creating) {
        opening.lateTimer = setTimeout(() => {
          opening.unknownTouched = true;
          this.openingAttempts.delete(opening);
        }, this.lateOpeningTimeout);
        opening.lateTimer?.unref?.();
      } else if (!opening.cleaningBlank) this.openingAttempts.delete(opening);
    }
  }

  idleClock() {
    // 先读单调时钟再读墙钟。保存基准时顺序相反，避免两次采样间的暂停被误算为回拨。
    return { ticks: this.monotonicNow(), now: this.now() };
  }

  expireIfIdle(page, { ticks, now } = this.idleClock()) {
    if (!page.alive || page.idleDeadline == null) return false;
    // 先排除明确倒走或相对本轮最大时差落后整秒的情况。迟到的回调也不能补发资格。
    if (now < page.idleLastWall || now - ticks <= page.idleOffset - IDLE_CLOCK_STEP) {
      this.closePage(page, "SESSION_ENDED");
      return true;
    }
    // 睡眠期间单调时钟可能停走。唤醒后的第一条消息也必须先核对墙钟期限。
    if (now >= page.idleDeadline) {
      this.closePage(page, "TIMEOUT");
      return true;
    }
    page.idleLastWall = now;
    page.idleOffset = Math.max(page.idleOffset, now - this.monotonicNow());
    return false;
  }

  touch(page) {
    const clock = this.idleClock();
    if (!page.alive || this.expireIfIdle(page, clock)) return false;
    page.idleDeadline = clock.now + this.idleTimeout;
    page.idleLastWall = clock.now;
    page.idleOffset = clock.now - this.monotonicNow();
    clearTimeout(page.timer);
    // 被续期替换的回调不得关闭新会话。当前回调若早到，只等原期限剩余的时间。
    const arm = (delay) => {
      const timer = setTimeout(() => {
        if (!page.alive || page.timer !== timer) return;
        const sample = this.idleClock();
        if (!this.expireIfIdle(page, sample)) arm(page.idleDeadline - sample.now);
      }, delay);
      page.timer = timer;
      timer?.unref?.();
    };
    arm(this.idleTimeout);
    // 真实活动或成功追加时，同步续期仍在使用的来源。
    const session = page.session;
    if (!session || session.dead) return true;
    for (const row of session.pages) {
      if (!row.port) continue;
      try {
        row.port.postMessage({
          action: "activity",
          sessionId: session.id,
          generation: session.generation,
          pageId: row.pageId,
          attemptId: row.attemptId,
        });
      } catch (_) { /* 已断开的来源由端口监听器单独处理。 */ }
    }
    return true;
  }
  post(page, message) {
    try {
      if (page.alive && page.port) {
        page.port.postMessage(message);
        return true;
      }
    } catch (_) { /* 断连不重放。 */ }
    return false;
  }

  connect(port) {
    if (port.name === POPUP_FOCUS_PORT) {
      this.connectPopupFocus(port);
      return true;
    }
    if (port.name === SCANNER_PORT) return this.connectScanner(port);
    if (port.name !== UI_PORT) return false;
    const sender = port.sender || {}, page = this.pages.get(sender.tab?.id);
    if (
      !page || !page.alive || page.port || page.pendingPort || sender.id !== this.api.runtime.id ||
      sender.frameId !== 0 ||
      sender.tab?.incognito === true || sender.tab?.windowId !== page.windowId ||
      sender.url !== this.api.runtime.getURL(UI_PAGE) || !validId(sender.documentId) ||
      page.firstDocumentId && page.firstDocumentId !== sender.documentId
    ) {
      port.disconnect();
      return true;
    }
    page.pendingPort = port;
    page.pendingMessages = [];
    port.onDisconnect.addListener(() => {
      // 页面本地倒计时可能先到，由后台按自己的期限判定是否真正过期。
      if (!this.expireIfIdle(page)) this.closePage(page, "SESSION_ENDED");
    });
    port.onMessage.addListener((request) => {
      if (page.port === port) return this.receiveUi(page, request);
      if (
        !page.alive || page.pendingPort !== port || page.pendingMessages.length ||
        request?.action !== "init" || !/^r[1-9]\d{0,14}$/.test(request?.id || "") ||
        Object.keys(request).some((key) => !["id", "action"].includes(key))
      ) {
        this.closePage(page, "PERMISSION_DENIED");
        return;
      }
      page.pendingMessages.push(request);
    });
    if (page.firstDocumentId) this.activateUiPort(page, port);
    else {
      page.pendingTimer = setTimeout(() => this.closePage(page, "DOCUMENT_ID_UNAVAILABLE"), 5000);
      page.pendingTimer?.unref?.();
    }
    return true;
  }

  activateUiPort(page, port) {
    if (
      !page.alive || page.pendingPort !== port || page.firstDocumentId !== port.sender?.documentId
    ) {
      this.closePage(page, "SOURCE_CHANGED");
      return;
    }
    clearTimeout(page.pendingTimer);
    page.pendingTimer = null;
    page.documentId = page.firstDocumentId;
    page.port = port;
    page.sender = port.sender;
    page.pendingPort = null;
    const messages = page.pendingMessages;
    page.pendingMessages = [];
    for (const request of messages) this.receiveUi(page, request);
    page.opening?.wake?.();
  }

  receiveUi(page, request) {
    const opening = page.opening;
    if (!opening) return this.uiMessage(page, request);
    if (
      !page.alive || opening.initRequest || request?.action !== "init" ||
      !/^r[1-9]\d{0,14}$/.test(request?.id || "") ||
      !Number.isSafeInteger(Number(request.id.slice(1))) ||
      Object.keys(request).some((key) => !["id", "action"].includes(key))
    ) {
      this.closePage(page, "PERMISSION_DENIED");
      return;
    }
    opening.initRequest = request;
    opening.wake?.();
  }

  async uiMessage(page, request) {
    if (!page.alive || this.expireIfIdle(page) || !/^r[1-9]\d{0,14}$/.test(request?.id || "")) {
      return;
    }
    const sequence = Number(request.id.slice(1));
    if (!Number.isSafeInteger(sequence) || sequence <= (page.lastRequest || 0)) return;
    page.lastRequest = sequence;
    const schemas = {
      init: [],
      helloHandoff: [],
      claimHandoff: ["requestId"],
      ackHandoff: ["requestId"],
      rejectHandoff: ["requestId"],
      heartbeat: ["activitySeq"],
      acceptSelected: [],
      rejectSelected: [],
      start: ["scope", "query", "matchCase"],
      cancelStart: ["requestId"],
      cancel: ["sessionId", "generation"],
      dispose: ["sessionId", "generation"],
      retry: ["sessionId", "generation", "pageId"],
      locate: ["sessionId", "generation", "pageId", "attemptId", "hitId"],
      extract: ["sessionId", "generation", "blockIds"],
      confirmExtract: ["sessionId", "generation", "previewId", "acceptPartial"],
      openDraft: ["sessionId", "generation", "previewId", "acceptPartial"],
      addClips: ["sessionId", "generation", "previewId", "acceptPartial"],
      editClips: ["version", "clipId", "command"],
      previewClips: ["version", "notes"],
      confirmClips: ["version", "previewId"],
      openClipsDraft: ["version", "previewId"],
    };
    const fields = Object.hasOwn(schemas, request.action) ? schemas[request.action] : null;
    if (!fields || Object.keys(request).some((key) => !["id", "action", ...fields].includes(key))) {
      this.post(page, { id: request.id, ok: false, code: "INVALID_OPTIONS" });
      return;
    }
    if (request.action === "heartbeat") {
      if (!Number.isSafeInteger(request.activitySeq) || request.activitySeq < 0) {
        this.post(page, { id: request.id, ok: false, code: "INVALID_OPTIONS" });
        return;
      }
      if (request.activitySeq > (page.activitySeq || 0)) {
        page.activitySeq = request.activitySeq;
        if (!this.touch(page)) return;
      }
    }
    // 首次绑定建立期限。后续刷新、自动拒绝交接等消息本身不代表用户操作。
    if (page.idleDeadline == null && !this.touch(page)) return;
    if (request.action === "cancelStart") {
      const pending = page.pendingStart;
      if (!validId(request.requestId) || !pending || pending.id !== request.requestId) {
        this.post(page, { id: request.id, ok: false, code: "NOT_FOUND" });
        return;
      }
      pending.cancelled = true;
      pending.abort();
      if (pending.session && page.session === pending.session) {
        this.stop(pending.session, "CANCELLED");
      }
      this.post(page, { id: request.id, ok: true, value: {} });
      return;
    }
    let pending = null;
    if (request.action === "start") {
      if (page.pendingStart) {
        this.post(page, { id: request.id, ok: false, code: "BUSY" });
        return;
      }
      // 用户已确认替换；即使新范围失效也不能让旧任务继续运行。
      if (page.session) {
        this.disposeSession(page.session);
        page.session = null;
      }
      try {
        this.validateStart(page, request);
      } catch (error) {
        this.post(page, { id: request.id, ok: false, code: codeOf(error) });
        return;
      }
      pending = { id: request.id, cancelled: false, session: null, abort: null };
      pending.gate = new Promise((resolve) => pending.abort = resolve);
      page.pendingStart = pending;
    }
    let uiVerified = false;
    try {
      await (pending
        ? Promise.race([
          this.verifyUi(page),
          pending.gate.then(() => {
            throw fail("CANCELLED");
          }),
        ])
        : this.verifyUi(page));
      uiVerified = true;
      if (pending?.cancelled) throw fail("CANCELLED");
      const { value, after, handoff } = await this.handle(page, request);
      if (pending?.cancelled) throw fail("CANCELLED");
      if (!page.alive || this.expireIfIdle(page)) return;
      if (
        handoff && (!handoff.alive || handoff.page !== page || handoff.port !== page.port ||
          this.now() >= handoff.expiresAt)
      ) {
        this.finishSelection(handoff, "RESULT_UNKNOWN");
        throw fail("RESULT_UNKNOWN");
      }
      const reply = { id: request.id, ok: true, value };
      if (["init", "heartbeat", "addClips"].includes(request.action)) {
        reply.idleDeadline = page.idleDeadline;
      }
      const sent = this.post(page, reply);
      if (request.action === "helloHandoff" && sent) {
        page.handoffReady = page.port;
        const waiting = this.selectionHandoffs.get(page.sourceWindowId);
        if (waiting?.page === page && waiting.port === page.port) waiting.onHello?.();
      }
      if (request.action === "ackHandoff" && handoff) {
        this.finishSelection(handoff, sent ? null : "RESULT_UNKNOWN");
      } else if (request.action === "claimHandoff" && handoff && !sent) {
        this.finishSelection(handoff, "RESULT_UNKNOWN");
      }
      if (after) {
        setTimeout(() => {
          if (page.alive) after();
        }, 0);
      }
    } catch (error) {
      if (pending?.session && page.session === pending.session) {
        this.disposeSession(pending.session);
        page.session = null;
      }
      if (!uiVerified && ["helloHandoff", "claimHandoff", "ackHandoff"].includes(request.action)) {
        const handoff = this.selectionHandoffs.get(page.sourceWindowId);
        if (
          handoff?.page === page && handoff.port === page.port &&
          (request.action === "helloHandoff" || handoff.id === request.requestId)
        ) {
          const code = ["SOURCE_CHANGED", "DISABLED", "PERMISSION_DENIED"].includes(error?.code)
            ? error.code
            : "RESULT_UNKNOWN";
          this.finishSelection(handoff, code);
        }
      }
      this.post(page, { id: request.id, ok: false, code: codeOf(error) });
    } finally {
      if (pending && page.pendingStart === pending) page.pendingStart = null;
    }
  }

  async handle(page, request) {
    switch (request.action) {
      case "init":
        return {
          value: {
            hasSourceWindow: Number.isInteger(page.sourceWindowId),
            hasSelected: Boolean(page.selected?.length),
            selectedCount: page.selected?.length || 0,
            offeredSelectedCount: page.proposedSelected?.length || 0,
            scopes: [
              ...(Number.isInteger(page.sourceWindowId) ? ["current"] : []),
              "all",
              ...(page.selected?.length ? ["selected"] : []),
            ],
          },
        };
      case "heartbeat":
        return { value: {} };
      case "helloHandoff":
        return { value: {} };
      case "claimHandoff": {
        const handoff = this.selectionForPage(page, request.requestId, ["offered"]);
        handoff.state = "claiming";
        try {
          await this.verifySelectionTarget(handoff);
          if (!handoff.alive || handoff.state !== "claiming") throw fail("RESULT_UNKNOWN");
          const value = {
            query: handoff.query,
            autoStart: handoff.autoStart,
            expiresAt: handoff.expiresAt,
          };
          handoff.query = "";
          handoff.state = "claimed";
          return { value, handoff };
        } catch (error) {
          this.finishSelection(
            handoff,
            ["SOURCE_CHANGED", "DISABLED", "PERMISSION_DENIED"].includes(error?.code)
              ? error.code
              : "RESULT_UNKNOWN",
          );
          throw error;
        }
      }
      case "ackHandoff": {
        const handoff = this.selectionForPage(page, request.requestId, ["claimed"]);
        handoff.state = "acking";
        try {
          await this.verifySelectionTarget(handoff);
          if (!handoff.alive || handoff.state !== "acking") throw fail("RESULT_UNKNOWN");
          return { value: {}, handoff };
        } catch (error) {
          this.finishSelection(
            handoff,
            ["SOURCE_CHANGED", "DISABLED", "PERMISSION_DENIED"].includes(error?.code)
              ? error.code
              : "RESULT_UNKNOWN",
          );
          throw error;
        }
      }
      case "rejectHandoff": {
        const handoff = this.selectionForPage(page, request.requestId, [
          "offered",
          "claiming",
          "claimed",
          "acking",
        ]);
        this.finishSelection(handoff, "CANCELLED");
        return { value: {} };
      }
      case "acceptSelected":
        if (!page.proposedSelected?.length) throw fail("NOT_FOUND");
        page.selected = page.proposedSelected;
        page.proposedSelected = null;
        return { value: { selectedCount: page.selected.length } };
      case "rejectSelected":
        page.proposedSelected = null;
        return { value: {} };
      case "start":
        return await this.start(page, request);
      case "cancel":
        this.stop(this.requireSession(page, request), "CANCELLED");
        return { value: {} };
      case "dispose":
        this.disposeSession(this.requireSession(page, request));
        page.session = null;
        return { value: {} };
      case "retry":
        return await this.retry(page, request);
      case "locate":
        return { value: await this.locate(page, request) };
      case "extract":
        return { value: await this.extract(page, request) };
      case "confirmExtract":
        return { value: await this.confirmExtract(page, request) };
      case "openDraft":
        return { value: await this.openDraft(page, request) };
      case "addClips":
        return { value: await this.addClips(page, request) };
      case "editClips":
        return { value: this.currentClips(page).edit(request) };
      case "previewClips":
        return { value: this.currentClips(page).prepare(request) };
      case "confirmClips":
        return { value: this.currentClips(page).confirm(request) };
      case "openClipsDraft": {
        const clips = this.currentClips(page);
        clips.confirm(request);
        return {
          value: await this.sendDraft(page, clips.id, clips.version, clips.preview, () =>
            clips.confirm(request)),
        };
      }
      default:
        throw fail("INVALID_OPTIONS");
    }
  }

  requireSession(page, request) {
    if (
      !validId(request.sessionId) || !Number.isSafeInteger(request.generation) ||
      request.generation < 1
    ) {
      throw fail("INVALID_OPTIONS");
    }
    const session = page.session;
    if (
      !session || session.dead || session.id !== request.sessionId ||
      session.generation !== request.generation
    ) throw fail("SESSION_ENDED");
    return session;
  }

  validateStart(page, request) {
    const query = typeof request.query === "string" ? request.query.trim() : "";
    if (
      !query || [...query].length > 512 || size(query) > 2048 ||
      typeof request.matchCase !== "boolean" ||
      !["current", "all", "selected"].includes(request.scope)
    ) throw fail("INVALID_OPTIONS");
    if (request.scope === "current" && !Number.isInteger(page.sourceWindowId)) {
      throw fail("NO_SOURCE");
    }
    if (request.scope === "selected" && !page.selected?.length) throw fail("NO_SOURCE");
    return query;
  }

  async start(page, request) {
    const query = this.validateStart(page, request);
    if (page.session) this.disposeSession(page.session);
    const session = {
      id: freshId(),
      generation: ++page.generation,
      page,
      query,
      matchCase: request.matchCase,
      scope: request.scope,
      dead: false,
      stopped: false,
      pages: [],
      pending: [],
      running: 0,
      bytes: size(query) + 512,
      reserved: 0,
      blockCount: 0,
      blockIds: new Set(),
      hitIds: new Set(),
      omittedLimit: 0,
      locateSeq: 0,
      preview: null,
      timer: null,
    };
    page.session = session;
    if (page.pendingStart && page.pendingStart.id === request.id) {
      page.pendingStart.session = session;
    }
    const cancelled = new Promise((resolve) => session.cancelStart = resolve);
    const stage = (promise) =>
      Promise.race([
        promise,
        cancelled.then(() => {
          throw fail(session.stopReason || "CANCELLED");
        }),
      ]);
    // 总时限覆盖候选枚举，浏览器 API 挂起时也能撤销本次启动。
    session.timer = setTimeout(() => this.stop(session, "TIMEOUT"), this.searchTimeout);
    session.timer?.unref?.();
    let tabs;
    try {
      tabs = request.scope === "selected"
        ? page.selected.map((item) => ({
          id: item.tabId,
          windowId: item.windowId,
          url: item.url,
          index: item.index,
          title: item.title,
          _selection: item,
        }))
        : await stage(this.api.tabs.query(
          request.scope === "current"
            ? { windowId: page.sourceWindowId }
            : { windowType: "normal" },
        ));
    } catch (error) {
      if (page.session === session) {
        this.disposeSession(session);
        page.session = null;
      }
      throw fail(error?.code || "FAILED");
    }
    if (session.dead || page.session !== session) throw fail("CANCELLED");
    const windows = new Map();
    if (request.scope === "selected") {
      let ordered;
      try {
        ordered = await stage(this.api.tabs.query({ windowType: "normal" }));
      } catch (error) {
        if (page.session === session) {
          this.disposeSession(session);
          page.session = null;
        }
        throw fail(error?.code || "FAILED");
      }
      if (session.dead || page.session !== session) throw fail("CANCELLED");
      for (const tab of ordered) {
        if (!tab.incognito && !windows.has(tab.windowId)) windows.set(tab.windowId, windows.size);
      }
    }
    for (const tab of tabs) {
      if (
        tab.incognito === true || tab.id === page.tabId || typeof tab.url === "string" &&
          /^(?:chrome|moz|safari|edge)-extension:/i.test(tab.url)
      ) continue;
      const ref = tab._selection || null, windowId = ref?.windowId ?? tab.windowId;
      if (!windows.has(windowId)) windows.set(windowId, windows.size);
      const rawUrl = ref?.url ?? tab.url ?? "";
      let source = validHttp(rawUrl)
        ? globalThis.BrowserToolboxSelectionQuote.cleanSource(tab.title || "", rawUrl)
        : { title: "", url: "", host: "", omitted: "invalidUrl" };
      if (size(source) > 4096) {
        source = {
          title: source.host || "",
          url: "",
          host: source.host || "",
          omitted: "invalidUrl",
        };
      }
      const row = {
        pageId: freshId(),
        attemptId: 1,
        tabId: tab.id,
        windowId,
        windowOrder: windows.get(windowId),
        tabOrder: tab.index ?? session.pages.length,
        expected: ref,
        originalUrl: rawUrl,
        source,
        status: "pending",
        reason: null,
        blocks: [],
        matchCount: 0,
        port: null,
        waiting: null,
        timer: null,
        reserve: 0,
        chunkBytes: 0,
        live: false,
        pendingRpc: new Map(),
      };
      if (tab.discarded || tab.status === "loading") {
        row.status = "skipped";
        row.reason = "UNLOADED";
      } else if (!validHttp(rawUrl)) {
        row.status = "skipped";
        row.reason = "RESTRICTED";
      }
      const weight = size(this.publicPage(row)) + size(ref || {}) + size(rawUrl);
      if (session.bytes + weight + CHUNK_BYTES > MAX_BYTES) {
        session.omittedLimit++;
        continue;
      }
      session.bytes += weight;
      session.pages.push(row);
      if (row.status === "pending") {
        row.baseline = ref
          ? Promise.resolve(ref)
          : this.api.webNavigation.getFrame({ tabId: row.tabId, frameId: 0 })
            .then((frame) =>
              frame?.documentId && frame.url === rawUrl &&
                (!frame.documentLifecycle || frame.documentLifecycle === "active")
                ? {
                  tabId: row.tabId,
                  windowId,
                  incognito: false,
                  url: rawUrl,
                  documentId: frame.documentId,
                }
                : null
            ).catch(() => null);
        session.pending.push(row);
      }
    }
    session.pages.sort((a, b) => a.windowOrder - b.windowOrder || a.tabOrder - b.tabOrder);
    session.pending = session.pages.filter((row) => row.status === "pending");
    if (!session.pages.length && !session.omittedLimit) session.query = "";
    return {
      value: {
        sessionId: session.id,
        generation: session.generation,
        pages: session.pages.map((item) => this.publicPage(item)),
        omittedLimit: session.omittedLimit,
      },
      after: () => {
        this.progress(session);
        this.pump(session);
      },
    };
  }

  publicPage(row) {
    return {
      pageId: row.pageId,
      attemptId: row.attemptId,
      windowOrder: row.windowOrder,
      tabOrder: row.tabOrder,
      title: row.source?.title || "",
      url: row.source?.url || "",
      source: row.source,
      status: row.status,
      reason: row.reason,
      blocks: row.blocks,
      matchCount: row.matchCount,
    };
  }

  counts(session) {
    const counts = {
      total: session.pages.length + session.omittedLimit,
      pending: 0,
      complete: 0,
      partial: 0,
      skipped: session.omittedLimit,
      failed: 0,
      cancelled: 0,
      matched: 0,
      omittedLimit: session.omittedLimit,
    };
    for (const row of session.pages) {
      counts[row.status]++;
      if ((row.status === "complete" || row.status === "partial") && row.matchCount > 0) {
        counts.matched++;
      }
    }
    return counts;
  }

  progress(session) {
    if (!session.dead) {
      this.post(session.page, {
        type: "progress",
        sessionId: session.id,
        generation: session.generation,
        counts: this.counts(session),
      });
    }
  }

  emitPage(session, row) {
    if (!session.dead) {
      this.post(session.page, {
        type: "pageResult",
        sessionId: session.id,
        generation: session.generation,
        page: this.publicPage(row),
      });
    }
    this.progress(session);
  }

  pump(session) {
    if (session.dead || session.stopped) return;
    while (session.running < 4 && session.pending.length) {
      const row = session.pending.shift();
      if (row.status !== "pending") continue;
      if (session.bytes + session.reserved + CHUNK_BYTES > MAX_BYTES) {
        row.status = "partial";
        row.reason = "LIMIT";
        this.emitPage(session, row);
        continue;
      }
      row.reserve = CHUNK_BYTES;
      session.reserved += row.reserve;
      row.live = true;
      session.running++;
      const attempt = row.attemptId;
      row.cancelGate = new Promise((resolve) => row.cancelStage = resolve);
      row.timer = setTimeout(
        () => this.finish(session, row, "partial", "TIMEOUT", attempt),
        this.pageTimeout,
      );
      row.timer?.unref?.();
      this.runPage(session, row, attempt).catch((error) =>
        this.finish(session, row, "skipped", codeOf(error), attempt)
      );
    }
    if (!session.running && !session.pending.some((row) => row.status === "pending")) {
      clearTimeout(session.timer);
      session.timer = null;
    }
  }

  async runPage(session, row, attempt = row.attemptId) {
    const current = () =>
      row.live && row.attemptId === attempt && !session.dead && !session.stopped;
    const gate = row.cancelGate;
    const stage = (promise) =>
      Promise.race([
        promise,
        gate.then(() => {
          throw fail("CANCELLED");
        }),
      ]);
    const baseline = await stage(row.baseline);
    if (!current()) return;
    if (!baseline) throw fail("DOCUMENT_ID_UNAVAILABLE");
    const found = await stage(this.snapshot(row.tabId, baseline));
    if (!current()) return;
    if (found.tab.windowId !== row.windowId) throw fail("SOURCE_CHANGED");
    row.expected = this.ref(found);
    const key = `${row.tabId}:${found.documentId}`,
      waiting = { session, row, key, attempt, resolve: null };
    const connected = new Promise((resolve) => waiting.resolve = resolve);
    row.waiting = waiting;
    const list = this.waiting.get(key) || [];
    list.push(waiting);
    this.waiting.set(key, list);
    try {
      await stage(
        this.api.scripting.executeScript({
          target: { tabId: row.tabId, documentIds: [found.documentId] },
          files: [SCANNER],
          world: "ISOLATED",
        }),
      );
    } catch (error) {
      if (error?.code === "CANCELLED") throw error;
      throw fail("PERMISSION_DENIED");
    }
    if (!current()) return;
    const port = await stage(connected);
    if (!port || !current()) {
      port?.disconnect();
      return;
    }
    await stage(this.snapshot(row.tabId, row.expected));
    if (!current()) return;
    const locale = await stage(
      this.repository.getStoredLocale?.().catch(() => null) || Promise.resolve(null),
    );
    if (!current()) return;
    globalThis.BrowserToolboxI18n?.setLocale?.(locale || "auto");
    const labels = Object.fromEntries(
      [
        ["previous", "tabFullTextPrevious"],
        ["next", "tabFullTextNext"],
        ["return", "tabFullTextReturn"],
        ["close", "tabFullTextClose"],
        ["navigationFailed", "tabFullTextNavigationFailed"],
      ].map((
        [key, name],
      ) => [
        key,
        globalThis.BrowserToolboxI18n?.message?.(name) || this.api.i18n?.getMessage?.(name) || name,
      ]),
    );
    port.postMessage({
      id: freshId(),
      action: "start",
      sessionId: session.id,
      generation: session.generation,
      pageId: row.pageId,
      attemptId: attempt,
      query: session.query,
      matchCase: session.matchCase,
      labels,
      limits: { nodes: 50000, bytes: 2097152, hits: 100, ms: 3000, chunkBytes: CHUNK_BYTES },
    });
  }

  connectScanner(port) {
    const sender = port.sender || {}, tabId = sender.tab?.id;
    if (
      sender.id !== this.api.runtime.id || sender.frameId !== 0 || sender.tab?.incognito === true ||
      !Number.isInteger(tabId) || !validId(sender.documentId) || !validHttp(sender.url)
    ) {
      port.disconnect();
      return true;
    }
    const key = `${tabId}:${sender.documentId}`, list = this.waiting.get(key) || [];
    let wait;
    while (list.length && !wait) {
      const next = list.shift();
      if (
        next.row.live && next.row.attemptId === next.attempt && !next.session.dead &&
        !next.session.stopped &&
        next.row.expected?.windowId === sender.tab.windowId && next.row.expected?.url === sender.url
      ) wait = next;
    }
    if (!list.length) this.waiting.delete(key);
    if (!wait) {
      port.disconnect();
      return true;
    }
    const { session, row, attempt } = wait;
    row.port = port;
    row.waiting = null;
    port.onMessage.addListener((message) =>
      this.scannerMessage(session, row, port, attempt, message)
    );
    port.onDisconnect.addListener(() => {
      if (row.port !== port || row.attemptId !== attempt) return;
      row.port = null;
      for (const pending of row.pendingRpc.values()) {
        clearTimeout(pending.timer);
        pending.reject(fail("SOURCE_CHANGED"));
      }
      row.pendingRpc.clear();
      if (row.live) this.finish(session, row, "failed", "SOURCE_CHANGED", attempt);
      else if (!session.dead && ["complete", "partial"].includes(row.status)) {
        this.invalidateRow(session, row, "SOURCE_CHANGED");
      }
    });
    wait.resolve(port);
    return true;
  }

  scannerMessage(session, row, port, attempt, message) {
    if (
      session.dead || row.port !== port || row.attemptId !== attempt || !message ||
      typeof message !== "object"
    ) return;
    if (validId(message.id) && row.pendingRpc.has(message.id)) {
      const pending = row.pendingRpc.get(message.id);
      row.pendingRpc.delete(message.id);
      clearTimeout(pending.timer);
      message.ok ? pending.resolve(message.value) : pending.reject(fail(codeOf(message)));
      return;
    }
    if (["previous", "next", "return", "close"].includes(message.action)) {
      this.control(session, row, message.action).catch((error) => {
        if (session.dead || row.port !== port || row.attemptId !== attempt) return;
        try {
          port.postMessage({
            action: "controlError",
            sessionId: session.id,
            generation: session.generation,
            pageId: row.pageId,
            attemptId: attempt,
            code: codeOf(error),
          });
        } catch (_) { /* 原页已断开。 */ }
      });
      return;
    }
    if (
      !row.live || session.stopped || message.sessionId !== session.id ||
      message.generation !== session.generation ||
      message.pageId !== row.pageId || message.attemptId !== attempt
    ) return;
    if (message.action === "pageChunk" || message.type === "pageChunk") {
      this.acceptChunk(session, row, message);
      return;
    }
    if (message.action === "pageResult" || message.type === "pageResult") {
      const status =
        ["complete", "partial", "skipped", "failed", "cancelled"].includes(message.status)
          ? message.status
          : "failed";
      const reason = message.reason ? codeOf({ code: message.reason }) : null;
      const hits = row.blocks.reduce((n, block) => n + block.hitIds.length, 0);
      if (!Number.isInteger(message.matchCount) || message.matchCount !== hits) {
        this.finish(session, row, "failed", "FAILED", attempt);
        return;
      }
      row.matchCount = hits;
      this.finish(session, row, status, reason, attempt);
    }
  }

  acceptChunk(session, row, message) {
    let accepted = false;
    try {
      const blocks = message.blocks, weight = size(message);
      if (
        !validId(message.chunkId) || !Array.isArray(blocks) || !blocks.length ||
        weight > CHUNK_BYTES ||
        session.blockCount + blocks.length > 1000 ||
        session.bytes + session.reserved + weight > MAX_BYTES
      ) throw fail("LIMIT");
      // 只暂存本片编号；已有结果直接查集合，避免每片复制整轮搜索的编号。
      const blockIds = new Set();
      const hitIds = new Set();
      const pageHits = new Set(row.blocks.flatMap((block) => block.hitIds));
      for (const block of blocks) {
        if (
          !validId(block?.blockId) || session.blockIds.has(block.blockId) ||
          blockIds.has(block.blockId) || !Array.isArray(block.hitIds) ||
          !block.hitIds.length || !Array.isArray(block.snippets)
        ) throw fail("FAILED");
        blockIds.add(block.blockId);
        const blockHits = new Set();
        for (const hitId of block.hitIds) {
          if (!validId(hitId) || session.hitIds.has(hitId) || hitIds.has(hitId)) {
            throw fail("FAILED");
          }
          hitIds.add(hitId);
          blockHits.add(hitId);
          pageHits.add(hitId);
        }
        let points = 0;
        for (const snippet of block.snippets) {
          if (typeof snippet?.text !== "string" || !Array.isArray(snippet.spans)) {
            throw fail("FAILED");
          }
          points += [...snippet.text].length;
          for (const span of snippet.spans) {
            if (
              !blockHits.has(span.hitId) || !Number.isInteger(span.start) ||
              !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start ||
              span.end > snippet.text.length
            ) throw fail("FAILED");
          }
        }
        if (points > 240) throw fail("LIMIT");
      }
      if (pageHits.size > 100) throw fail("LIMIT");
      session.bytes += weight;
      row.chunkBytes += weight;
      session.blockCount += blocks.length;
      for (const block of blocks) {
        session.blockIds.add(block.blockId);
        for (const hitId of block.hitIds) session.hitIds.add(hitId);
      }
      row.blocks.push(...blocks);
      row.matchCount = pageHits.size;
      accepted = true;
    } catch (_) { /* 异常分片不进入结果。 */ }
    try {
      row.port?.postMessage({
        action: "chunkAck",
        sessionId: session.id,
        generation: session.generation,
        pageId: row.pageId,
        attemptId: row.attemptId,
        chunkId: message.chunkId,
        accepted,
      });
    } catch (_) { /* 断连不重发。 */ }
    if (!accepted) this.finish(session, row, "partial", "LIMIT", row.attemptId);
  }

  finish(session, row, status, reason, attempt = row.attemptId) {
    if (!row.live || row.attemptId !== attempt) return;
    row.cancelStage?.();
    row.cancelStage = null;
    if (reason === "TIMEOUT" && row.port) {
      try {
        row.port.postMessage({
          id: freshId(),
          action: "cancel",
          sessionId: session.id,
          generation: session.generation,
          pageId: row.pageId,
          attemptId: attempt,
        });
      } catch (_) { /* 已断开。 */ }
    }
    if (!["complete", "partial"].includes(status)) this.clearBlocks(session, row);
    row.live = false;
    clearTimeout(row.timer);
    row.timer = null;
    session.running = Math.max(0, session.running - 1);
    session.reserved = Math.max(0, session.reserved - row.reserve);
    row.reserve = 0;
    if (row.waiting) {
      const list = this.waiting.get(row.waiting.key) || [],
        left = list.filter((item) => item !== row.waiting);
      if (left.length) this.waiting.set(row.waiting.key, left);
      else this.waiting.delete(row.waiting.key);
      row.waiting.resolve(null);
      row.waiting = null;
    }
    row.status = status;
    row.reason = reason;
    if (!["complete", "partial"].includes(status) || !row.port) {
      if (row.port) {
        const port = row.port;
        row.port = null;
        port.disconnect();
      }
    }
    this.emitPage(session, row);
    this.pump(session);
  }

  rpc(session, row, action, payload = {}) {
    if (!row.port || session.dead) return Promise.reject(fail("SOURCE_CHANGED"));
    const id = freshId(), attempt = row.attemptId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        row.pendingRpc.delete(id);
        reject(fail("TIMEOUT"));
      }, this.pageTimeout);
      timer?.unref?.();
      row.pendingRpc.set(id, { resolve, reject, timer });
      try {
        row.port.postMessage({
          id,
          action,
          sessionId: session.id,
          generation: session.generation,
          pageId: row.pageId,
          attemptId: attempt,
          ...payload,
        });
      } catch (_) {
        clearTimeout(timer);
        row.pendingRpc.delete(id);
        reject(fail("SOURCE_CHANGED"));
      }
    });
  }

  clearBlocks(session, row) {
    for (const block of row.blocks) {
      session.blockIds?.delete(block.blockId);
      for (const hit of block.hitIds) session.hitIds?.delete(hit);
    }
    session.blockCount = Math.max(0, session.blockCount - row.blocks.length);
    session.bytes = Math.max(0, session.bytes - (row.chunkBytes || 0));
    row.chunkBytes = 0;
    row.blocks = [];
    row.matchCount = 0;
  }

  releaseRow(session, row) {
    const port = row.port;
    if (port) {
      // 发送释放时来源可能同步断开，先解除行绑定，避免回调重复失效和清理。
      row.port = null;
      try {
        port.postMessage({
          id: freshId(),
          action: "dispose",
          sessionId: session.id,
          generation: session.generation,
          pageId: row.pageId,
          attemptId: row.attemptId,
        });
      } catch (_) { /* 文档已断开。 */ }
      try {
        port.disconnect();
      } catch (_) { /* 来源已先行断开。 */ }
    }
    for (const pending of row.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.reject(fail("CANCELLED"));
    }
    row.pendingRpc.clear();
  }

  stop(session, reason) {
    if (session.dead || session.stopped) return;
    session.stopped = true;
    session.stopReason = reason;
    session.cancelStart?.();
    session.cancelStart = null;
    session.locateSeq++;
    clearTimeout(session.timer);
    session.timer = null;
    for (const row of session.pages) {
      if (row.status !== "pending") continue;
      if (row.port) {
        try {
          row.port.postMessage({
            id: freshId(),
            action: "cancel",
            sessionId: session.id,
            generation: session.generation,
            pageId: row.pageId,
            attemptId: row.attemptId,
          });
        } catch (_) { /* 已断开。 */ }
      }
      this.clearBlocks(session, row);
      if (row.live) this.finish(session, row, "cancelled", reason, row.attemptId);
      else {
        row.status = "cancelled";
        row.reason = reason;
        this.emitPage(session, row);
      }
      this.releaseRow(session, row);
    }
    session.pending = [];
    this.progress(session);
  }

  disposeSession(session) {
    if (!session || session.dead) return;
    this.stop(session, "CANCELLED");
    session.dead = true;
    session.locateSeq++;
    clearTimeout(session.timer);
    session.query = "";
    session.preview = null;
    this.draft?.cancelSource?.(session.page.tabId);
    for (const row of session.pages) {
      this.releaseRow(session, row);
      row.blocks = [];
    }
    session.pages = [];
    session.pending = [];
  }

  closePage(page, reason) {
    if (!page?.alive) return;
    for (const handoff of this.selectionHandoffs.values()) {
      if (handoff.page === page) this.finishSelection(handoff, "RESULT_UNKNOWN");
    }
    // 只保留过期文档身份，不保留端口、来源或任何搜索数据。后台重启后失效。
    const restartAllowed = reason === "TIMEOUT" && !page.opening && !!page.port &&
      validId(page.documentId) && page.idleDeadline != null && this.now() >= page.idleDeadline;
    if (restartAllowed) {
      this.expiredDocuments.set(page.tabId, {
        documentId: page.documentId,
        windowId: page.windowId,
      });
    }
    page.opening?.abort(reason);
    this.post(page, {
      type: "sessionEnded",
      sessionId: page.session?.id || null,
      generation: page.session?.generation || 0,
      reason,
      restartAllowed,
    });
    page.alive = false;
    if (page.pendingStart) {
      page.pendingStart.cancelled = true;
      page.pendingStart.abort();
      page.pendingStart = null;
    }
    clearTimeout(page.timer);
    clearTimeout(page.pendingTimer);
    this.disposeSession(page.session);
    page.clips?.dispose();
    page.clips = null;
    this.draft?.cancelSource?.(page.tabId);
    this.pages.delete(page.tabId);
    if (!this.pages.size) this.clipRuleIds.clear();
    const port = page.port;
    const pendingPort = page.pendingPort;
    page.port = null;
    page.pendingPort = null;
    page.pendingMessages = [];
    try {
      port?.disconnect();
      pendingPort?.disconnect();
    } catch (_) { /* 已断开。 */ }
  }

  invalidateRow(session, row, reason) {
    if (session.dead) return;
    const attempt = row.attemptId;
    if (
      session.preview &&
      row.blocks.some((block) => session.preview.blockIds.includes(block.blockId))
    ) {
      session.preview = null;
      this.draft?.cancelSource?.(session.page.tabId);
    }
    if (
      session.extracting && row.blocks.some((block) => session.extracting.ids.has(block.blockId))
    ) {
      session.previewRevision = (session.previewRevision || 0) + 1;
    }
    session.locateSeq++;
    this.clearBlocks(session, row);
    if (row.live) this.finish(session, row, "failed", reason, attempt);
    this.releaseRow(session, row);
    row.status = "failed";
    row.reason = reason;
    this.post(session.page, {
      type: "invalidated",
      sessionId: session.id,
      generation: session.generation,
      pageId: row.pageId,
      attemptId: attempt,
      reason,
    });
    this.progress(session);
  }

  invalidateTab(tabId, exceptDocument = null, permanentlyChanged = false, newUrl = null) {
    if (this.expiredDocuments.get(tabId) !== exceptDocument) this.expiredDocuments.delete(tabId);
    const own = this.pages.get(tabId);
    if (own && own !== exceptDocument && own.documentId) this.closePage(own, "SOURCE_CHANGED");
    for (const page of this.pages.values()) {
      const session = page.session;
      if (!session || session.dead) continue;
      for (const row of session.pages) {
        if (row.tabId === tabId) {
          if (permanentlyChanged || newUrl && newUrl !== row.originalUrl) row.irrecoverable = true;
          if (row.status !== "failed") this.invalidateRow(session, row, "SOURCE_CHANGED");
        }
      }
    }
  }

  permissionRemoved(change) {
    const origins = Array.isArray(change?.origins) ? change.origins : [];
    const relevant = origins.length || !Array.isArray(change?.permissions) ||
      change.permissions.includes("scripting");
    if (relevant) {
      this.expiredDocuments.clear();
      for (const handoff of this.selectionHandoffs.values()) {
        if (matchesRemovedOrigin(handoff.source.url, origins)) {
          this.finishSelection(handoff, "PERMISSION_DENIED");
        }
      }
      for (const page of this.pages.values()) {
        this.revokeClips(page, (piece) => matchesRemovedOrigin(piece.policyUrl, origins));
        const session = page.session;
        if (!session || session.dead) continue;
        for (const row of session.pages) {
          if (
            ["pending", "complete", "partial"].includes(row.status) &&
            validHttp(row.originalUrl) && matchesRemovedOrigin(row.originalUrl, origins)
          ) {
            this.invalidateRow(session, row, "PERMISSION_DENIED");
          }
        }
      }
    }
    this.settingsChanged();
  }

  policyChanged() {
    try {
      const globallyEnabled = settingsAllow(this.repository.getEffectiveSettings(""));
      for (const handoff of this.selectionHandoffs.values()) {
        const source = this.repository.getEffectiveSettings(handoff.source.url);
        if (
          !globallyEnabled || this.paused(handoff.source.tabId) ||
          source?.tools?.smartSelection?.enabled !== true ||
          source?.effectiveModules?.smartSelection !== true ||
          handoff.clipText && !settingsAllow(source)
        ) {
          this.finishSelection(handoff, "DISABLED");
        }
      }
      if (!globallyEnabled) {
        for (const opening of this.openingAttempts) opening.abort("DISABLED");
      }
      for (const page of [...this.pages.values()]) {
        if (!globallyEnabled) {
          this.closePage(page, "DISABLED");
          continue;
        }
        this.revokeClips(page, this.clipRevocationTest());
        const session = page.session;
        if (!session || session.dead) continue;
        for (const row of session.pages) {
          if (
            ["pending", "complete", "partial"].includes(row.status) && (this.paused(row.tabId) ||
              !settingsAllow(this.repository.getEffectiveSettings(row.originalUrl)))
          ) {
            this.invalidateRow(session, row, "DISABLED");
          }
        }
      }
    } catch (_) { /* 后续异步复核继续采用失败关闭策略。 */ }
  }

  async settingsChanged() {
    if (this.expiredDocuments.size && !await this.settings("").catch(() => false)) {
      this.expiredDocuments.clear();
    }
    for (const page of [...this.pages.values()]) {
      if (!await this.settings("").catch(() => false)) {
        this.closePage(page, "DISABLED");
        continue;
      }
      const session = page.session;
      if (!session || session.dead) continue;
      for (const row of session.pages) {
        if (!row.expected || row.status === "failed") continue;
        try {
          await this.snapshot(row.tabId, row.expected);
        } catch (error) {
          this.invalidateRow(session, row, codeOf(error));
        }
      }
    }
  }

  async retry(page, request) {
    const session = this.requireSession(page, request),
      row = session.pages.find((item) => item.pageId === request.pageId);
    if (!row || row.status === "pending") throw fail(row ? "BUSY" : "NOT_FOUND");
    const attempt = row.attemptId, found = await this.snapshot(row.tabId);
    if (session.dead || page.session !== session || row.attemptId !== attempt) {
      throw fail("CANCELLED");
    }
    if (
      row.irrecoverable || found.tab.windowId !== row.windowId || found.tab.url !== row.originalUrl
    ) throw fail("SOURCE_CHANGED");
    this.releaseRow(session, row);
    if (
      session.preview &&
      row.blocks.some((block) => session.preview.blockIds.includes(block.blockId))
    ) {
      session.preview = null;
      this.draft?.cancelSource?.(page.tabId);
    }
    this.clearBlocks(session, row);
    row.expected = this.ref(found);
    row.baseline = Promise.resolve(row.expected);
    row.attemptId++;
    row.status = "pending";
    row.reason = null;
    row.live = false;
    session.stopped = false;
    session.pending.push(row);
    if (!session.timer) {
      session.timer = setTimeout(() => this.stop(session, "TIMEOUT"), this.searchTimeout);
      session.timer?.unref?.();
    }
    return {
      value: { pageId: row.pageId, attemptId: row.attemptId },
      after: () => {
        this.progress(session);
        this.pump(session);
      },
    };
  }

  orderedHits(session) {
    return session.pages.flatMap((row) =>
      ["complete", "partial"].includes(row.status) && row.port
        ? row.blocks.flatMap((block) => block.hitIds.map((hitId) => ({ row, hitId })))
        : []
    );
  }

  visual(session, row, sequence, action, payload = {}) {
    const previous = row.visualQueue || Promise.resolve();
    const task = previous.catch(() => {}).then(() => {
      if (session.dead || session.locateSeq !== sequence) throw fail("CANCELLED");
      return this.rpc(session, row, action, payload);
    });
    row.visualQueue = task;
    return task;
  }

  async locate(page, request, fromRow = null) {
    const session = this.requireSession(page, request),
      row = session.pages.find((item) => item.pageId === request.pageId);
    if (
      !row || row.attemptId !== request.attemptId || !row.port ||
      !row.blocks.some((block) => block.hitIds.includes(request.hitId))
    ) throw fail("NOT_FOUND");
    const sequence = ++session.locateSeq, attempt = row.attemptId;
    const hits = this.orderedHits(session),
      index = hits.findIndex((item) => item.row === row && item.hitId === request.hitId);
    if (index < 0) throw fail("NOT_FOUND");
    try {
      await this.snapshot(row.tabId, row.expected);
      if (session.dead || session.locateSeq !== sequence || row.attemptId !== attempt) {
        throw fail("CANCELLED");
      }
      await this.visual(session, row, sequence, "locate", {
        hitId: request.hitId,
        navigation: { hasPrevious: index > 0, hasNext: index < hits.length - 1 },
      });
      await this.snapshot(row.tabId, row.expected);
      const origin = fromRow ? await this.api.tabs.get(fromRow.tabId) : await this.verifyUi(page);
      const originWindow = await this.api.windows.get(origin.windowId);
      if (
        session.dead || session.locateSeq !== sequence || row.attemptId !== attempt ||
        !origin.active || !originWindow.focused
      ) {
        if (session.locateSeq === sequence) {
          this.visual(session, row, sequence, "clear").catch(() => {});
        }
        throw fail("CANCELLED");
      }
      // 新目标核验成功后才清理旧控件；失败时原页仍可提示并返回结果。
      if (session.located && session.located !== row && session.located.port) {
        await this.visual(session, session.located, sequence, "clear");
      }
      if (
        session.dead || session.locateSeq !== sequence ||
        !(await this.api.windows.get(origin.windowId)).focused
      ) {
        throw fail("CANCELLED");
      }
      await this.api.tabs.update(row.tabId, { active: true });
      await this.snapshot(row.tabId, row.expected);
      const stillFocused = await this.api.windows.get(origin.windowId);
      if (session.dead || session.locateSeq !== sequence || !stillFocused.focused) {
        throw fail("CANCELLED");
      }
      await this.api.windows.update(row.windowId, { focused: true });
      session.located = row;
      session.currentHit = request.hitId;
      return { located: true };
    } catch (error) {
      if (
        ["SOURCE_CHANGED", "DISABLED", "PERMISSION_DENIED"].includes(error?.code) &&
        !session.dead && row.attemptId === attempt
      ) this.invalidateRow(session, row, error.code);
      throw error;
    }
  }

  async control(session, row, action) {
    if (session.dead || session.located !== row || !row.port) return;
    if (action === "close") {
      session.located = null;
      session.currentHit = null;
      session.locateSeq++;
      return;
    }
    const current = await this.snapshot(row.tabId, row.expected);
    const window = await this.api.windows.get(current.tab.windowId);
    if (!current.tab.active || !window.focused || session.dead) return;
    if (action === "return") {
      const sequence = ++session.locateSeq;
      const pageTab = await this.verifyUi(session.page);
      const [sourceTab, sourceWindow] = await Promise.all([
        this.api.tabs.get(row.tabId),
        this.api.windows.get(row.windowId),
      ]);
      if (
        session.dead || session.located !== row || session.locateSeq !== sequence ||
        !sourceTab.active || !sourceWindow.focused
      ) return;
      await this.api.tabs.update(pageTab.id, { active: true });
      if (
        session.dead || session.locateSeq !== sequence ||
        !(await this.api.windows.get(row.windowId)).focused
      ) return;
      await this.api.windows.update(pageTab.windowId, { focused: true });
      return;
    }
    const hits = this.orderedHits(session),
      currentIndex = hits.findIndex((item) =>
        item.row === row && item.hitId === session.currentHit
      );
    const next = hits[currentIndex + (action === "next" ? 1 : -1)];
    if (!next || currentIndex < 0) return;
    await this.locate(session.page, {
      sessionId: session.id,
      generation: session.generation,
      pageId: next.row.pageId,
      attemptId: next.row.attemptId,
      hitId: next.hitId,
    }, row);
  }

  async gather(session, blockIds, clips = null) {
    if (
      !Array.isArray(blockIds) || !blockIds.length || blockIds.length > 100 ||
      blockIds.some((id) => !validId(id)) || new Set(blockIds).size !== blockIds.length
    ) throw fail("INVALID_OPTIONS");
    const selected = new Set(blockIds), ordered = [];
    for (const row of session.pages) {
      for (const block of row.blocks) {
        if (selected.has(block.blockId)) ordered.push({ row, blockId: block.blockId });
      }
    }
    if (ordered.length !== selected.size) throw fail("NOT_FOUND");
    const texts = new Map(), failures = [], validBlockIds = [];
    let remaining = EXTRACT_BYTES, sourceOmitted = false;
    for (const row of session.pages) {
      const ids = ordered.filter((item) => item.row === row).map((item) => item.blockId);
      if (!ids.length) continue;
      const attempt = row.attemptId;
      try {
        const source = await this.snapshot(row.tabId, row.expected);
        if (session.dead || row.attemptId !== attempt || !row.port) throw fail("SOURCE_CHANGED");
        const value = await this.rpc(session, row, "extract", {
          blockIds: ids,
          maxBytes: remaining,
        });
        await this.snapshot(row.tabId, row.expected);
        if (
          session.dead || row.attemptId !== attempt || !Array.isArray(value?.blocks) ||
          !Array.isArray(value?.failures)
        ) throw fail("SOURCE_CHANGED");
        const found = new Map();
        for (const item of value.blocks) {
          if (
            !ids.includes(item?.blockId) || found.has(item.blockId) ||
            typeof item.text !== "string" || size(item.text) > 16384
          ) throw fail("FAILED");
          found.set(item.blockId, item.text);
        }
        const failed = new Map(
          value.failures.filter((item) => ids.includes(item?.blockId))
            .map((item) => [item.blockId, codeOf({ code: item.reason })]),
        );
        const makePiece = clips && this.clipPieceFactory(source.tab);
        for (const id of ids) {
          if (!found.has(id)) {
            failures.push({ blockId: id, reason: failed.get(id) || "FAILED" });
            continue;
          }
          const piece = makePiece?.(found.get(id));
          const quote = piece
            ? { text: piece.markdown, omitted: !piece.url }
            : globalThis.BrowserToolboxSelectionQuote.create(found.get(id), {
              title: source.tab.title,
              url: source.tab.url,
            });
          const cost = size(quote.text) + (texts.size ? 2 : 0);
          if (!quote.text || cost > remaining) {
            failures.push({ blockId: id, reason: "LIMIT" });
            continue;
          }
          if (piece) clips.push(piece);
          remaining -= cost;
          texts.set(id, quote.text);
          validBlockIds.push(id);
          if (quote.omitted) sourceOmitted = true;
        }
      } catch (error) {
        for (const id of ids) failures.push({ blockId: id, reason: codeOf(error) });
      }
    }
    if (session.dead) throw fail("SESSION_ENDED");
    return {
      markdown: ordered.map((item) => texts.get(item.blockId)).filter(Boolean).join("\n\n"),
      validBlockIds,
      failures,
      sourceOmitted,
    };
  }

  async extract(page, request) {
    const session = this.requireSession(page, request);
    const revision = session.previewRevision = (session.previewRevision || 0) + 1;
    session.extracting = {
      revision,
      ids: new Set(Array.isArray(request.blockIds) ? request.blockIds : []),
    };
    session.preview = null;
    this.draft?.cancelSource?.(page.tabId);
    let result;
    try {
      result = await this.gather(session, request.blockIds);
    } finally {
      if (session.extracting?.revision === revision) session.extracting = null;
    }
    if (session.dead || page.session !== session || session.previewRevision !== revision) {
      throw fail("SESSION_ENDED");
    }
    const previewId = result.markdown ? freshId() : null;
    if (previewId) {
      session.preview = {
        id: previewId,
        blockIds: [...request.blockIds],
        result,
        inFlight: false,
        unknown: false,
      };
    }
    return { previewId, ...result };
  }

  async confirmExtract(page, request, clips = null) {
    if (!validId(request.previewId) || typeof request.acceptPartial !== "boolean") {
      throw fail("INVALID_OPTIONS");
    }
    const session = this.requireSession(page, request), preview = session.preview;
    if (!preview || preview.id !== request.previewId) throw fail("SOURCE_CHANGED");
    if (preview.result.failures.length && request.acceptPartial !== true) {
      throw fail("INVALID_OPTIONS");
    }
    const result = await this.gather(session, preview.blockIds, clips);
    if (
      session.dead || page.session !== session || session.preview !== preview ||
      JSON.stringify(result) !== JSON.stringify(preview.result)
    ) throw fail("SOURCE_CHANGED");
    return result;
  }

  clipRuleVersion(siteRules, policyUrl, fromSelection) {
    // 仅给当前配置中的权限规则编号。摘录只记编号和顺序，不保存原始网址或规则文本。
    const previous = this.clipRuleIds.get(fromSelection);
    const current = new Map(), ids = [];
    const origin = new URL(policyUrl).origin.toLowerCase();
    for (const rule of siteRules || []) {
      const search = rule.modules?.tabFullTextSearch;
      const selection = fromSelection ? rule.modules?.smartSelection : undefined;
      if (rule.enabled == null && search == null && selection == null) continue;
      const type = rule.matchType || "glob";
      const key = JSON.stringify([type, rule.pattern, rule.enabled, search, selection]);
      const id = current.get(key) ?? previous?.get(key) ?? ++this.clipRuleSequence;
      current.set(key, id);
      // 只排除明确属于其他站点的规则。通配域名或正则无法靠脱敏后的地址排除。
      const fixed = type === "glob" && /^https?:\/\/[^/*?#@]+(?=\/)/i.exec(rule.pattern);
      if (!fixed || fixed[0].toLowerCase() === origin) ids.push(id);
    }
    this.clipRuleIds.set(fromSelection, current);
    return ids.join(",");
  }

  clipPieceFactory(tab, fromSelection = false) {
    const settings = this.repository.getEffectiveSettings(tab.url);
    if (
      this.paused(tab.id) || !settingsAllow(settings) ||
      fromSelection && (settings.tools.smartSelection?.enabled !== true ||
          settings.effectiveModules.smartSelection !== true)
    ) throw fail("DISABLED");
    let version;
    return (text) => {
      const piece = SelectionClips.piece(text, tab, fromSelection);
      if (piece.redacted) {
        version ??= this.clipRuleVersion(settings.siteRules, piece.policyUrl, fromSelection);
        piece.policyVersion = version;
      }
      return piece;
    };
  }

  clipRevocationTest() {
    // 同一页多个段落只解析一次站点配置。每次操作重新创建，不能跨授权变更缓存。
    const rules = new Map();
    let siteRules;
    return (piece) => {
      if (this.paused(piece.tabId)) return true;
      if (!rules.has(piece.policyUrl)) {
        const settings = this.repository.getEffectiveSettings(piece.policyUrl);
        siteRules ??= settings?.siteRules || [];
        rules.set(piece.policyUrl, {
          search: settingsAllow(settings),
          selection: settings?.tools?.smartSelection?.enabled === true &&
            settings?.effectiveModules?.smartSelection === true,
        });
      }
      const rule = rules.get(piece.policyUrl);
      if (!rule.search || piece.fromSelection && !rule.selection) return true;
      if (!piece.redacted) return false;
      // 被删去的路径或参数可能正好命中新规则，无法再证明原地址获准时撤销该片段。
      const key = piece.fromSelection ? "selectionVersion" : "searchVersion";
      rule[key] ??= this.clipRuleVersion(siteRules, piece.policyUrl, piece.fromSelection);
      return piece.policyVersion !== rule[key];
    };
  }

  revokeClips(page, revoked) {
    const clips = page.clips;
    if (!clips?.groups.length) return;
    const groups = clips.groups.map((group) => group.filter((piece) => !revoked(piece)))
      .filter((group) => group.length);
    if (groups.flat().length === clips.groups.flat().length) return;
    if (clips.preview?.inFlight) this.draft?.cancelSource?.(page.tabId);
    clips.preview = null;
    this.post(page, { type: "clipsRevoked", value: clips.replace(groups) });
  }

  currentClips(page) {
    if (this.expireIfIdle(page)) throw fail("TIMEOUT");
    if (!page.alive || !page.clips || page.sender?.tab?.incognito !== false) {
      throw fail("SESSION_ENDED");
    }
    this.revokeClips(page, this.clipRevocationTest());
    return page.clips;
  }

  async addClips(page, request) {
    const session = this.requireSession(page, request), preview = session.preview;
    if (!preview || preview.added || preview.adding) throw fail("SOURCE_CHANGED");
    preview.adding = true;
    try {
      const pieces = [];
      const result = await this.confirmExtract(page, request, pieces);
      await this.verifyUi(page);
      const revoked = this.clipRevocationTest();
      if (
        !result.markdown || session.preview !== preview || session !== page.session ||
        pieces.length !== result.validBlockIds.length || pieces.some(revoked)
      ) {
        throw fail("SOURCE_CHANGED");
      }
      this.revokeClips(page, revoked);
      const clips = page.clips ||= new SelectionClips();
      const value = clips.add(pieces);
      if (!this.touch(page)) throw fail("TIMEOUT");
      preview.added = true;
      return value;
    } finally {
      preview.adding = false;
    }
  }

  async draftCurrent({ sender, sessionId, generation, previewId }) {
    const page = this.pages.get(sender?.tab?.id),
      session = page?.session,
      preview = session?.preview;
    if (page?.clips?.id === sessionId && page.sender?.documentId === sender?.documentId) {
      try {
        await this.verifyUi(page);
        const clips = this.currentClips(page);
        return clips.preview?.inFlight === true && clips.version === generation &&
          clips.preview.id === previewId;
      } catch (_) {
        return false;
      }
    }
    if (
      !page?.alive || page.sender?.documentId !== sender.documentId || !session || session.dead ||
      session.id !== sessionId || session.generation !== generation || preview?.id !== previewId
    ) return false;
    try {
      await this.verifyUi(page);
      for (const row of session.pages) {
        if (row.blocks.some((block) => preview.blockIds.includes(block.blockId))) {
          await this.snapshot(row.tabId, row.expected);
        }
      }
      const current = await this.gather(session, preview.blockIds);
      return page.alive && page.session === session && session.preview === preview &&
        JSON.stringify(current) === JSON.stringify(preview.result);
    } catch (_) {
      return false;
    }
  }

  async openDraft(page, request) {
    if (!this.draft) throw fail("UNSUPPORTED");
    const session = this.requireSession(page, request), preview = session.preview;
    if (!preview || preview.id !== request.previewId) throw fail("SOURCE_CHANGED");
    return await this.sendDraft(page, session.id, session.generation, preview, async () => {
      const result = await this.confirmExtract(page, request);
      if (session.preview !== preview) throw fail("SOURCE_CHANGED");
      return result;
    });
  }

  async sendDraft(page, sessionId, generation, preview, confirm) {
    if (!this.draft) throw fail("UNSUPPORTED");
    if (preview.unknown) throw fail("RESULT_UNKNOWN");
    if (preview.inFlight) throw fail("BUSY");
    preview.inFlight = true;
    try {
      const result = await confirm();
      if (!result.markdown) throw fail("SOURCE_CHANGED");
      const outcome = await this.draft.open({
        sender: page.sender,
        markdown: result.markdown,
        sessionId,
        generation,
        previewId: preview.id,
      });
      if (!outcome?.ok) {
        if (!outcome?.code || outcome.code === "RESULT_UNKNOWN") preview.unknown = true;
        throw fail(outcome?.code || "RESULT_UNKNOWN");
      }
      return {};
    } finally {
      preview.inFlight = false;
    }
  }
}
