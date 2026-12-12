// SPDX-License-Identifier: GPL-3.0-or-later
// 划词授权只保存在本次端口会话；正文不写入日志、地址或长期存储。
const PORT_NAME = "browser-toolbox.smart-selection.v1";
const MAX_BYTES = 64 * 1024;
const RECEIPT_TIMEOUT = 10000;
const LOCAL_VERIFY_TIMEOUT = 5000;
const LOCAL_HANDOFF_TIMEOUT = 30000;
const TOOL_IDS = new Set([
  "json.format",
  "codec.transform",
  "time.convert",
  "config.convert",
  "table.convert",
  "text.diff",
]);
const EMBEDDED_TOOL_IDS = new Set(["json.format", "codec.transform", "time.convert", "text.diff"]);
const fail = (code) => Object.assign(new Error(code), { code });

export class SmartSelectionCoordinator {
  constructor(
    {
      api = chrome,
      repository,
      authority,
      tokenStore,
      launcher,
      paused = () => false,
      localSearch = null,
      isSensitive = (text) =>
        globalThis.BrowserToolboxSmartSelectionCore?.isSensitive?.(text) !== false,
      timeout = RECEIPT_TIMEOUT,
      localVerifyTimeout = LOCAL_VERIFY_TIMEOUT,
      localHandoffTimeout = LOCAL_HANDOFF_TIMEOUT,
    } = {},
  ) {
    Object.assign(this, {
      api,
      repository,
      authority,
      tokenStore,
      launcher,
      paused,
      localSearch,
      isSensitive,
      timeout,
      localVerifyTimeout,
      localHandoffTimeout,
    });
    this.pending = new Map();
  }

  async verify(sender, identity, expected = null, requireActive = true) {
    if (
      this.authority.role(sender) !== "content" || sender.frameId !== 0 ||
      !sender.tab || !Number.isInteger(sender.tab.id) || this.paused(sender.tab.id)
    ) throw fail("PERMISSION_DENIED");
    const record = await this.authority.verify(identity, sender);
    if (record.component || record.frameId !== 0) throw fail("PERMISSION_DENIED");
    const [tab, frame] = await Promise.all([
      this.api.tabs.get(sender.tab.id),
      this.api.webNavigation.getFrame({ tabId: sender.tab.id, frameId: 0 }),
    ]);
    if (
      !tab || tab.discarded || tab.status === "loading" || !frame ||
      frame.documentId !== sender.documentId ||
      frame.documentLifecycle && frame.documentLifecycle !== "active" ||
      !/^https?:\/\//i.test(tab.url || "") || frame.url !== tab.url ||
      tab.windowId !== sender.tab.windowId ||
      Boolean(tab.incognito) !== (sender.tab.incognito === true) ||
      expected && (expected.url !== tab.url || expected.windowId !== tab.windowId ||
          expected.incognito !== Boolean(tab.incognito) || expected.documentId !== frame.documentId)
    ) {
      throw fail("SOURCE_CHANGED");
    }
    if (requireActive) {
      const window = await this.api.windows.get(tab.windowId);
      if (!tab.active || !window?.focused) throw fail("SOURCE_CHANGED");
    }
    await this.repository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
    const settings = this.repository.getEffectiveSettings(tab.url);
    if (
      settings?.tools?.enabled !== true || settings?.tools?.smartSelection?.enabled !== true ||
      settings?.effectiveModules?.enabled !== true ||
      settings?.effectiveModules?.smartSelection !== true
    ) {
      throw fail("TOOLS_DISABLED");
    }
    if (this.paused(tab.id)) throw fail("STALE_RUNTIME");
    return tab;
  }

  connect(port) {
    if (port.name !== PORT_NAME) return false;
    const sender = port.sender || {};
    if (this.authority.role(sender) !== "content" || sender.frameId !== 0) {
      port.disconnect();
      return true;
    }
    const session = {
      alive: true,
      binding: null,
      seen: new Set(),
      committed: new Set(),
      busy: false,
      localController: new AbortController(),
      localVerifications: new Map(),
      localQueued: 0,
      port,
    };
    let queue = Promise.resolve();
    port.onDisconnect.addListener(() => {
      session.alive = false;
      session.localController.abort();
      for (const pending of session.localVerifications.values()) {
        clearTimeout(pending.timer);
        pending.resolve(false);
      }
      session.localVerifications.clear();
      for (const [token, pending] of this.pending) {
        if (pending.session === session) {
          this.pending.delete(token);
          clearTimeout(pending.timer);
          this.tokenStore.discard(token).catch(() => {});
          pending.resolve(false);
        }
      }
      session.binding = null;
    });
    port.onMessage.addListener((request) => {
      if (request?.type === "cancelLocalSelection") {
        if (Object.keys(request).length === 1 && (session.localBusy || session.localQueued > 0)) {
          session.localController.abort();
        }
        return;
      }
      // 复核回复不能排在正在等待它的交接动作之后。
      if (request?.type === "localSelectionVerified") {
        if (
          Object.keys(request).some((key) => !["type", "nonce", "ok"].includes(key)) ||
          typeof request.nonce !== "string" || typeof request.ok !== "boolean"
        ) return;
        const pending = session.localVerifications.get(request.nonce);
        if (!pending) return;
        session.localVerifications.delete(request.nonce);
        clearTimeout(pending.timer);
        pending.resolve(request.ok);
        return;
      }
      const localRequest = request?.action === "localSearch";
      if (localRequest) session.localQueued++;
      queue = queue.then(async () => {
        if (
          !session.alive || typeof request?.id !== "string" || !request.id ||
          request.id.length > 128 ||
          session.seen.has(request.id) || session.seen.size >= 64
        ) return;
        session.seen.add(request.id);
        let result;
        try {
          result = await this.handle(session, sender, request);
        } catch (error) {
          result = { ok: false, code: error?.code || "ACTION_FAILED" };
        }
        if (session.alive) {
          const activation = result.activation;
          delete result.activation;
          try {
            port.postMessage({ id: request.id, ...result });
            if (activation) {
              const activate = activation.kind === "search"
                ? this.activateSearch.bind(this)
                : this.activateReceived.bind(this);
              activate(activation).catch(() => {});
            }
          } catch (_) { /* 已断开的端口不再重发。 */ }
        }
      }).catch(() => {}).finally(() => {
        if (localRequest) session.localQueued--;
      });
    });
    return true;
  }

  async handle(session, sender, request) {
    const { action, selectionId, generation, identity, text } = request;
    if (
      !["source", "openTool", "prepareSearch", "search", "localSearch"].includes(action) ||
      typeof selectionId !== "string" || !selectionId || selectionId.length > 128 ||
      !Number.isSafeInteger(generation) || generation < 1 || typeof text !== "string" ||
      !text || text.length > MAX_BYTES || new TextEncoder().encode(text).byteLength > MAX_BYTES
    ) throw fail("INVALID_OPTIONS");
    if (
      action === "localSearch" &&
      Object.keys(request).some((key) =>
        !["id", "action", "selectionId", "generation", "identity", "text"].includes(key)
      )
    ) throw fail("INVALID_OPTIONS");
    if (action === "localSearch" && session.localController?.signal.aborted) {
      throw fail(session.committed.has("localSearch") ? "RESULT_UNKNOWN" : "CANCELLED");
    }
    if (!session.binding && action !== "source") throw fail("STALE_SELECTION");
    const previous = session.binding;
    if (
      previous && (previous.selectionId !== selectionId || previous.generation !== generation ||
        previous.text !== text || previous.identity.documentId !== identity?.documentId ||
        previous.identity.runtimeEpoch !== identity?.runtimeEpoch ||
        previous.identity.incognito !== identity?.incognito)
    ) {
      throw fail("STALE_SELECTION");
    }
    const tab = action === "localSearch"
      ? await this.verifyLocalDocument(session, sender, identity, previous?.source, true)
      : await this.verify(sender, identity, previous?.source);
    if (!session.alive) throw fail("CANCELLED");
    if (!previous) {
      session.binding = {
        selectionId,
        generation,
        identity: { ...identity },
        text,
        source: {
          url: tab.url,
          windowId: tab.windowId,
          incognito: Boolean(tab.incognito),
          documentId: sender.documentId,
        },
      };
    }
    if (action === "source") {
      const sensitive = this.isSensitive(text);
      const classification = sensitive
        ? { mode: "blocked" }
        : globalThis.BrowserToolboxSmartSelectionCore?.classifyLocalSearch?.(text) ||
          { mode: "blocked" };
      const localSearchAvailable = await this.canUseLocalSearch(tab);
      if (!session.alive) throw fail("CANCELLED");
      return {
        ok: true,
        ...(sensitive
          ? { title: null, url: null, omitted: null, changed: false }
          : globalThis.BrowserToolboxSelectionQuote.cleanSource(tab.title, tab.url)),
        sensitive,
        searchEngine: "browser-default",
        searchAvailable: Boolean(this.api.search?.query),
        localSearchAvailable,
        localSearchMode: classification.mode,
      };
    }
    if (action === "localSearch") return await this.openLocalSearch(session, sender, tab, text);
    if (action === "prepareSearch" || action === "search") {
      if (!text.trim() || this.isSensitive(text)) throw fail("PERMISSION_DENIED");
      if (!this.api.search?.query) throw fail("SEARCH_UNAVAILABLE");
      if (session.committed.has("search")) throw fail("RESULT_UNKNOWN");
      if (action === "prepareSearch") {
        session.confirmation = crypto.randomUUID();
        return {
          ok: true,
          confirmation: session.confirmation,
          text,
          searchEngine: "browser-default",
        };
      }
      if (!session.confirmation || request.confirmation !== session.confirmation) {
        throw fail("PERMISSION_DENIED");
      }
      session.confirmation = null;
      session.committed.add(action);
      const target = await this.api.tabs.create({
        url: "about:blank",
        active: false,
        windowId: tab.windowId,
        index: tab.index == null ? undefined : tab.index + 1,
      });
      const blankTarget = {
        tabId: target.id,
        windowId: target.windowId,
        incognito: target.incognito === true,
        index: target.index,
      };
      let submitted = false;
      try {
        if (
          target.windowId !== tab.windowId || Boolean(target.incognito) !== Boolean(tab.incognito)
        ) throw fail("SOURCE_CHANGED");
        await this.verify(sender, identity, session.binding.source);
        if (!session.alive) throw fail("CANCELLED");
        // 只对创建后仍未被用户移动、激活或导航的空白标签提交搜索。
        const blank = await this.api.tabs.get(target.id).catch(() => null);
        if (!session.alive) throw fail("CANCELLED");
        if (!globalThis.BrowserToolboxToolLauncher.isUntouchedBlankTab(blank, blankTarget)) {
          throw fail("SOURCE_CHANGED");
        }
        submitted = true;
        await this.api.search.query({ text, tabId: target.id });
        await this.verify(sender, identity, session.binding.source);
        const current = await this.api.tabs.get(target.id);
        if (
          !session.alive || current.windowId !== tab.windowId ||
          Boolean(current.incognito) !== Boolean(tab.incognito) || current.active
        ) throw fail("RESULT_UNKNOWN");
        return {
          ok: true,
          activation: {
            kind: "search",
            sender,
            identity: { ...identity },
            source: session.binding.source,
            target: {
              tabId: current.id,
              windowId: current.windowId,
              incognito: Boolean(current.incognito),
              url: current.pendingUrl || current.url,
            },
          },
        };
      } catch (error) {
        if (submitted) throw fail("RESULT_UNKNOWN");
        const current = await this.api.tabs.get(target.id).catch(() => null);
        if (globalThis.BrowserToolboxToolLauncher.isUntouchedBlankTab(current, blankTarget)) {
          await this.api.tabs.remove(target.id).catch(() => {});
        }
        throw error;
      }
    }
    if (session.committed.has(action)) throw fail("RESULT_UNKNOWN");
    const descriptor = globalThis.BrowserToolboxToolRegistry.get(request.toolId);
    if (
      !TOOL_IDS.has(request.toolId) || !descriptor?.allowedSources.includes("selection") ||
      descriptor.inputMode === "none"
    ) throw fail("INVALID_OPTIONS");
    if (tab.incognito === true && !EMBEDDED_TOOL_IDS.has(request.toolId)) {
      throw fail("INVALID_OPTIONS");
    }
    session.committed.add(action);
    if (tab.incognito === true) {
      // spanning 无痕不能打开扩展顶层页；一次授权只交给当前已核验的私有会话。
      return { ok: true, embedded: true, toolId: request.toolId, receiptId: crypto.randomUUID() };
    }
    const token = await this.tokenStore.put({
      toolId: request.toolId,
      input: text,
      source: "selection",
      tabId: tab.id,
      smartSelection: true,
    });
    if (!session.alive) {
      await this.tokenStore.discard(token);
      throw fail("CANCELLED");
    }
    let resolve;
    const receipt = new Promise((done) => resolve = done);
    const pending = {
      session,
      sender,
      identity: { ...identity },
      source: session.binding.source,
      toolId: request.toolId,
      target: null,
      documentId: null,
      resolve,
      timer: null,
    };
    this.pending.set(token, pending);
    try {
      const opened = await this.launcher.open(request.toolId, {
        token,
        source: "selection",
        tab,
        active: false,
        onBound: (target) => {
          pending.target = target;
        },
        beforeNavigate: async () => {
          await this.verify(sender, identity, pending.source);
          if (!session.alive || this.pending.get(token) !== pending) throw fail("CANCELLED");
        },
      });
      if (!opened?.ok) throw fail(opened?.code || "ACTION_FAILED");
      pending.timer = setTimeout(() => resolve(false), this.timeout);
      const confirmed = await receipt;
      if (!confirmed) throw fail("RESULT_UNKNOWN");
      return {
        ok: true,
        activation: {
          sender,
          identity: { ...identity },
          source: pending.source,
          target: pending.target,
          receiver: pending.receiver,
          documentId: pending.documentId,
          toolId: request.toolId,
          token,
        },
      };
    } finally {
      clearTimeout(pending.timer);
      this.pending.delete(token);
      await this.tokenStore.discard(token).catch(() => {});
    }
  }

  async canUseLocalSearch(tab) {
    if (
      tab?.incognito !== false || typeof this.localSearch?.canReceiveSelection !== "function" ||
      typeof this.localSearch?.openSelection !== "function"
    ) return false;
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => this.localSearch.canReceiveSelection({ tab })).then((value) =>
          value === true
        ),
        new Promise((resolve) => timer = setTimeout(() => resolve(false), 2000)),
      ]);
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async verifyLocalSelection(session, sender, requireActive) {
    if (
      typeof requireActive !== "boolean" || !session.alive || !session.binding ||
      !session.port || session.localController?.signal.aborted
    ) throw fail("CANCELLED");
    const binding = session.binding;
    await this.verifyLocalDocument(
      session,
      sender,
      binding.identity,
      binding.source,
      requireActive,
    );
    if (!session.alive || session.localController.signal.aborted) throw fail("CANCELLED");
    const nonce = crypto.randomUUID();
    const verified = await new Promise((resolve) => {
      const finish = (value) => {
        session.localController.signal.removeEventListener("abort", aborted);
        resolve(value);
      };
      const timer = setTimeout(() => {
        session.localVerifications.delete(nonce);
        finish(null);
      }, this.localVerifyTimeout);
      const aborted = () => {
        clearTimeout(timer);
        session.localVerifications.delete(nonce);
        finish(null);
      };
      session.localController.signal.addEventListener("abort", aborted, { once: true });
      session.localVerifications.set(nonce, { resolve: finish, timer });
      if (session.localController.signal.aborted) return aborted();
      try {
        session.port.postMessage({ type: "verifyLocalSelection", nonce, requireActive });
      } catch (_) {
        clearTimeout(timer);
        session.localVerifications.delete(nonce);
        finish(null);
      }
    });
    if (!session.alive || session.localController.signal.aborted) throw fail("CANCELLED");
    if (verified === null) throw fail("RESULT_UNKNOWN");
    if (verified !== true || session.binding !== binding) throw fail("STALE_SELECTION");
    await this.verifyLocalDocument(
      session,
      sender,
      binding.identity,
      binding.source,
      requireActive,
    );
    if (!session.alive || session.binding !== binding || session.localController.signal.aborted) {
      throw fail("CANCELLED");
    }
    return true;
  }

  async verifyLocalDocument(session, sender, identity, expected, requireActive) {
    const signal = session.localController?.signal;
    if (!signal || signal.aborted || !session.alive) throw fail("CANCELLED");
    let timer, onAbort;
    try {
      return await Promise.race([
        this.verify(sender, identity, expected, requireActive),
        new Promise((_, reject) => {
          onAbort = () => reject(fail("CANCELLED"));
          signal.addEventListener("abort", onAbort, { once: true });
          timer = setTimeout(() => reject(fail("RESULT_UNKNOWN")), this.localVerifyTimeout);
          if (signal.aborted) onAbort();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async openLocalSearch(session, sender, tab, text) {
    if (session.committed.has("localSearch") || session.localBusy) throw fail("RESULT_UNKNOWN");
    const classification = globalThis.BrowserToolboxSmartSelectionCore?.classifyLocalSearch?.(text);
    if (
      this.isSensitive(text) || !classification ||
      !["auto", "confirm"].includes(classification.mode) || typeof classification.query !== "string"
    ) {
      throw fail("PERMISSION_DENIED");
    }
    if (tab.incognito !== false || !session.port || !session.localController) {
      throw fail("SEARCH_UNAVAILABLE");
    }
    session.localBusy = true;
    let timer, onAbort;
    try {
      if (!await this.canUseLocalSearch(tab)) throw fail("SEARCH_UNAVAILABLE");
      if (!session.alive || session.localController.signal.aborted) throw fail("CANCELLED");
      session.committed.add("localSearch");
      const binding = session.binding;
      const work = Promise.resolve().then(() =>
        this.localSearch.openSelection({
          tab,
          documentId: sender.documentId,
          selectionId: binding.selectionId,
          generation: binding.generation,
          query: classification.query,
          autoStart: classification.mode === "auto",
          verifySource: (requireActive) =>
            this.verifyLocalSelection(session, sender, requireActive),
          signal: session.localController.signal,
        })
      ).catch(() => ({ ok: false, code: "RESULT_UNKNOWN" }));
      const result = await Promise.race([
        work,
        new Promise((resolve) => {
          onAbort = () => resolve({ ok: false, code: "RESULT_UNKNOWN" });
          session.localController.signal.addEventListener("abort", onAbort, { once: true });
          if (session.localController.signal.aborted) onAbort();
        }),
        new Promise((resolve) =>
          timer = setTimeout(() => {
            session.localController.abort();
            resolve({ ok: false, code: "RESULT_UNKNOWN" });
          }, this.localHandoffTimeout)
        ),
      ]);
      if (!session.alive) throw fail("CANCELLED");
      if (session.localController.signal.aborted) return { ok: false, code: "RESULT_UNKNOWN" };
      if (result?.ok === true) return { ok: true };
      const failure = result?.code === "DISABLED" ? "TOOLS_DISABLED" : result?.code;
      const code = [
          "SOURCE_CHANGED",
          "STALE_SELECTION",
          "TOOLS_DISABLED",
          "CANCELLED",
          "PERMISSION_DENIED",
          "INCOGNITO_UNAVAILABLE",
          "SEARCH_UNAVAILABLE",
          "RESULT_UNKNOWN",
        ]
          .includes(failure)
        ? failure
        : "RESULT_UNKNOWN";
      return { ok: false, code };
    } finally {
      clearTimeout(timer);
      if (onAbort) session.localController.signal.removeEventListener("abort", onAbort);
      session.localBusy = false;
    }
  }

  async activateSearch({ sender, identity, source, target }) {
    await this.verify(sender, identity, source);
    const current = await this.api.tabs.get(target.tabId);
    if (
      !current || current.active || current.windowId !== target.windowId ||
      Boolean(current.incognito) !== target.incognito ||
      (current.pendingUrl || current.url) !== target.url
    ) return;
    await this.verify(sender, identity, source);
    await this.api.tabs.update(target.tabId, { active: true });
  }

  async activateReceived(
    { sender, identity, source, target, receiver, documentId, toolId, token },
  ) {
    // 回执已发出后仅在用户仍停留来源时切换，不能把已离开的窗口重新带回前台。
    await this.verify(sender, identity, source);
    const [tab] = await Promise.all([
      this.api.tabs.get(target.tabId),
      this.authority.active(receiver),
    ]);
    let url;
    try {
      url = new URL(tab.url);
    } catch (_) {
      return;
    }
    if (
      tab.active || tab.windowId !== target.windowId ||
      Boolean(tab.incognito) !== target.incognito ||
      receiver?.documentId !== documentId ||
      url.href.split(/[?#]/)[0] !== this.api.runtime.getURL("pages/tools/index.html") ||
      url.searchParams.get("tool") !== toolId || url.searchParams.get("inputToken") !== token
    ) return;
    await this.verify(sender, identity, source);
    await this.api.tabs.update(target.tabId, { active: true });
  }

  async authorizeInput(token, value, sender) {
    if (
      !value?.target || !sender?.tab || sender.frameId !== 0 || sender.id !== this.api.runtime.id ||
      sender.tab.id !== value.target.tabId || sender.tab.windowId !== value.target.windowId ||
      (sender.tab.incognito === true) !== value.target.incognito || !sender.documentId
    ) return false;
    let page;
    try {
      page = new URL(sender.url);
    } catch (_) {
      return false;
    }
    if (
      page.href.split(/[?#]/)[0] !== this.api.runtime.getURL("pages/tools/index.html") ||
      page.searchParams.get("inputToken") !== token ||
      page.searchParams.get("tool") !== value.toolId ||
      page.searchParams.get("source") !== value.source
    ) return false;
    try {
      await this.authority.active(sender);
      const tab = await this.api.tabs.get(sender.tab.id);
      if (
        !tab || tab.windowId !== value.target.windowId ||
        Boolean(tab.incognito) !== value.target.incognito ||
        tab.url !== sender.url
      ) return false;
      const pending = this.pending.get(token);
      if (pending) {
        if (
          !pending.session.alive || pending.toolId !== value.toolId ||
          pending.target?.tabId !== sender.tab.id
        ) return false;
        await this.verify(pending.sender, pending.identity, pending.source);
        if (!pending.session.alive || this.pending.get(token) !== pending) return false;
      } else if (value.smartSelection === true) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  received(token, sender) {
    const pending = this.pending.get(token);
    if (pending?.session.alive && !pending.documentId) {
      pending.documentId = sender.documentId;
      pending.receiver = sender;
    }
  }

  async acknowledge(token, sender) {
    const pending = this.pending.get(token);
    if (
      !pending || !pending.session.alive || !pending.documentId ||
      pending.documentId !== sender.documentId ||
      sender.frameId !== 0 || sender.tab?.id !== pending.target?.tabId ||
      Boolean(sender.tab?.incognito) !== pending.target?.incognito
    ) return false;
    try {
      await this.authority.active(sender);
      await this.verify(pending.sender, pending.identity, pending.source);
      if (!pending.session.alive || this.pending.get(token) !== pending) return false;
      pending.resolve(true);
      return true;
    } catch (_) {
      return false;
    }
  }
}

export { PORT_NAME, TOOL_IDS };
