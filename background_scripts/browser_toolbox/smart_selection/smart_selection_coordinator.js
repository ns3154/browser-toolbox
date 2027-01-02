// SPDX-License-Identifier: GPL-3.0-or-later
// 划词授权只保存在本次端口会话；正文不写入日志、地址或长期存储。
const PORT_NAME = "browser-toolbox.smart-selection.v1";
const MAX_BYTES = 64 * 1024;
const RECEIPT_TIMEOUT = 10000;
const LOCAL_VERIFY_TIMEOUT = 5000;
const LOCAL_HANDOFF_TIMEOUT = 30000;
const MARK_LIFETIME = 10 * 60 * 1000;
const DIFF_ACTIONS = new Set(["markOriginal", "clearOriginal", "compareOriginal"]);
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
    this.originals = new Map();
    this.permissionEpoch = 0;
    this.activating = new Set();
    // 回执后的激活跨越两次来源校验。移窗、切走后即使位置恢复也不能抢回焦点。
    const cancelActivation = (id) => {
      for (const item of this.activating) {
        if (id === item.sender.tab.id || id === item.target.tabId) this.activating.delete(item);
      }
    };
    const forgetTab = (tabId, navigating = false) => {
      if (!navigating) cancelActivation(tabId);
      for (const mark of this.originals.values()) {
        if (mark.sender.tab.id === tabId) this.clearOriginal(mark);
      }
      // 接收方首次加载本来就要导航。绑定后任一端移窗或换页，旧消息里的窗口快照立即失效。
      for (const pending of this.pending.values()) {
        if (
          pending.mark &&
          (pending.sender.tab.id === tabId || pending.mark.sender.tab.id === tabId ||
            pending.target?.tabId === tabId && (!navigating || pending.authorized))
        ) {
          pending.revoked = true;
          pending.resolve(false);
        }
      }
    };
    api.tabs?.onRemoved?.addListener((id) => forgetTab(id));
    api.tabs?.onDetached?.addListener((id) => forgetTab(id));
    api.tabs?.onAttached?.addListener(cancelActivation);
    api.tabs?.onMoved?.addListener(cancelActivation);
    api.tabs?.onReplaced?.addListener((added, removed) => {
      cancelActivation(added);
      forgetTab(removed);
    });
    api.tabs?.onActivated?.addListener(({ tabId, windowId }) => {
      for (const item of this.activating) {
        if (item.source.windowId === windowId && item.sender.tab.id !== tabId) {
          this.activating.delete(item);
        }
      }
    });
    api.tabs?.onHighlighted?.addListener(({ tabIds }) => {
      for (const item of this.activating) {
        if (tabIds.includes(item.target.tabId)) this.activating.delete(item);
      }
    });
    api.webNavigation?.onBeforeNavigate?.addListener(({ tabId, frameId, url }) => {
      if (frameId !== 0) return;
      for (const item of this.activating) {
        if (
          tabId === item.sender.tab.id ||
          tabId === item.target.tabId && (!item.target.loading || url !== item.url)
        ) {
          this.activating.delete(item);
        }
      }
    });
    api.windows?.onFocusChanged?.addListener((windowId) => {
      for (const item of this.activating) {
        if (item.source.windowId !== windowId) this.activating.delete(item);
      }
    });
    api.tabs?.onUpdated?.addListener((tabId, change, tab) => {
      if (change.url || change.discarded || change.status === "loading") forgetTab(tabId, true);
      for (const item of this.activating) {
        const url = tab?.pendingUrl || change.pendingUrl || change.url;
        // 接收方在回执后通过 replaceState 删除 inputToken 不应中断激活；有 pendingUrl 时仍按新导航处理。
        // 部分 Chrome 版本在 replaceState 时会连带派发 status: "loading" 与 change.url === cleanUrl，仅此时放行该加载态。
        const isCleanReplaceState = Boolean(item.cleanUrl) && !tab?.pendingUrl &&
          !change.pendingUrl && change.url === item.cleanUrl;
        const allowedTargetUrl = url === item.url || isCleanReplaceState;
        if (
          tabId === item.sender.tab.id &&
            (url || change.status === "loading" || change.discarded) ||
          tabId === item.target.tabId && (change.discarded || change.pinned || change.frozen ||
              url && !allowedTargetUrl ||
              change.status === "loading" && !item.target.loading && !isCleanReplaceState)
        ) this.activating.delete(item);
      }
    });
    api.permissions?.onRemoved?.addListener(() => {
      // 空白目标观察器要等首次来源校验后才建立。此间发生的撤权同样使旧授权失效。
      this.permissionEpoch++;
      for (const mark of this.originals.values()) this.clearOriginal(mark);
    });
    repository?.addEventListener?.(() => {
      for (const mark of this.originals.values()) {
        void this.verifyOriginal(mark).catch(() => {});
      }
    });
  }

  currentOriginal(windowId) {
    const mark = this.originals.get(windowId);
    if (mark && Date.now() >= mark.expiresAt) {
      this.clearOriginal(mark);
      return null;
    }
    return mark || null;
  }

  clearOriginal(mark) {
    if (!mark || this.originals.get(mark.source.windowId) !== mark) return;
    this.originals.delete(mark.source.windowId);
    clearTimeout(mark.timer);
    mark.text = "";
    try {
      mark.port.disconnect();
    } catch (_) { /* 来源已断开。 */ }
  }

  async verifyOriginal(mark) {
    if (!mark || this.currentOriginal(mark.source.windowId) !== mark) throw fail("SOURCE_CHANGED");
    try {
      const tab = await this.verify(mark.sender, mark.identity, mark.source, false);
      if (
        tab.incognito !== false ||
        this.currentOriginal(mark.source.windowId) !== mark
      ) throw fail("SOURCE_CHANGED");
    } catch (error) {
      // 文档失效可能早于标签事件，复核失败时立即清除旧原文。
      this.clearOriginal(mark);
      throw error;
    }
  }

  async diffAction(session, sender, tab, request) {
    if (
      tab.incognito !== false || sender.tab.incognito !== false ||
      !Number.isInteger(tab.windowId) ||
      !request.text.trim() || this.isSensitive(request.text)
    ) throw fail("PERMISSION_DENIED");
    await this.verifyLocalSelection(session, sender, true, session.portController.signal);
    if (!session.alive || !session.binding) throw fail("CANCELLED");
    const mark = this.currentOriginal(tab.windowId);
    if (request.action === "markOriginal") {
      if (mark || request.markId !== undefined || this.originals.size >= 32) throw fail("BUSY");
      const original = {
        id: crypto.randomUUID(),
        sender,
        source: session.binding.source,
        identity: session.binding.identity,
        text: session.binding.text,
        port: session.port,
        expiresAt: Date.now() + MARK_LIFETIME,
      };
      // 从选区交互切换为只保活的原文端口。原文只存在后台内存，不经过普通工具存储。
      this.originals.set(tab.windowId, original);
      session.original = original;
      session.binding = null;
      original.timer = setTimeout(() => this.clearOriginal(original), MARK_LIFETIME);
      original.timer?.unref?.();
      return { ok: true };
    }
    if (!mark || request.markId !== mark.id) throw fail("SOURCE_CHANGED");
    if (request.action === "clearOriginal") {
      this.clearOriginal(mark);
      return { ok: true };
    }
    await this.verifyOriginal(mark);
    if (!session.alive || mark.claimed) throw fail("BUSY");
    mark.claimed = true;
    try {
      return await this.openTool(session, sender, tab, "text.diff", mark);
    } finally {
      mark.claimed = false;
    }
  }

  // 读取目标会让出执行权。派发前再同步核实本机开关和撤权状态，中间不再等待浏览器。
  checkEnabled(tabId, { url, permissionEpoch }) {
    if (permissionEpoch !== this.permissionEpoch) throw fail("PERMISSION_DENIED");
    const settings = this.repository.getEffectiveSettings(url);
    if (
      settings?.tools?.enabled !== true || settings?.tools?.smartSelection?.enabled !== true ||
      settings?.effectiveModules?.enabled !== true ||
      settings?.effectiveModules?.smartSelection !== true
    ) throw fail("TOOLS_DISABLED");
    if (this.paused(tabId)) throw fail("STALE_RUNTIME");
  }

  async verify(sender, identity, expected = null, requireActive = true) {
    const permissionEpoch = expected?.permissionEpoch ?? this.permissionEpoch;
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
      !tab || tab.id !== sender.tab.id || tab.discarded || tab.frozen || tab.status === "loading" ||
      !frame ||
      tab.pendingUrl && tab.pendingUrl !== tab.url ||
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
    this.checkEnabled(tab.id, { url: tab.url, permissionEpoch });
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
      // 只有端口断开才取消原文操作和空白目标等待。返回菜单只撤销本地搜索或摘录。
      portController: new AbortController(),
      localVerifications: new Map(),
      localQueued: 0,
      port,
    };
    let queue = Promise.resolve();
    port.onDisconnect.addListener(() => {
      session.alive = false;
      this.clearOriginal(session.original);
      session.localController.abort();
      session.portController.abort();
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
      if (session.original) return;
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
      const localRequest = ["localSearch", "addClip"].includes(request?.action);
      if (localRequest) session.localQueued++;
      queue = queue.then(async () => {
        if (
          !session.alive || session.original || typeof request?.id !== "string" || !request.id ||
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
    const local = action === "localSearch" || action === "addClip";
    const diff = DIFF_ACTIONS.has(action);
    if (
      !local && !diff && !["source", "openTool", "prepareSearch", "search"].includes(action) ||
      typeof selectionId !== "string" || !selectionId || selectionId.length > 128 ||
      !Number.isSafeInteger(generation) || generation < 1 || typeof text !== "string" ||
      !text || text.length > MAX_BYTES || new TextEncoder().encode(text).byteLength > MAX_BYTES
    ) throw fail("INVALID_OPTIONS");
    if (
      (local || diff) &&
      Object.keys(request).some((key) =>
        !["id", "action", "selectionId", "generation", "identity", "text"].includes(key) &&
        !(diff && key === "markId")
      )
    ) throw fail("INVALID_OPTIONS");
    if (local && session.localController?.signal.aborted) {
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
    const tab = local || diff
      ? await this.verifyLocalDocument(
        session,
        sender,
        identity,
        previous?.source,
        true,
        diff ? session.portController.signal : session.localController.signal,
      )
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
          permissionEpoch: this.permissionEpoch,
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
      const diffAvailable = !sensitive && !!text.trim() && tab.incognito === false &&
        sender.tab.incognito === false && Number.isInteger(tab.windowId);
      const clipAvailable = diffAvailable && localSearchAvailable &&
        this.repository.getEffectiveSettings(tab.url)?.effectiveModules?.tabFullTextSearch === true;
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
        clipAvailable,
        diffAvailable,
        markId: diffAvailable ? this.currentOriginal(tab.windowId)?.id || null : null,
      };
    }
    if (local) return await this.openLocalSearch(session, sender, tab, text, action === "addClip");
    if (diff) return await this.diffAction(session, sender, tab, request);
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
      let submitted = false;
      try {
        const target = await globalThis.BrowserToolboxToolLauncher.useBlankTab(this.api, tab, {
          signal: session.portController?.signal,
          beforeNavigate: async () => {
            if (!session.alive) throw fail("CANCELLED");
            await this.verify(sender, identity, session.binding.source);
            if (!session.alive) throw fail("CANCELLED");
          },
          checkBeforeSubmit: () => {
            if (!session.alive || !session.binding) throw fail("CANCELLED");
            this.checkEnabled(tab.id, session.binding.source);
          },
          submit: ({ tabId }) => {
            submitted = true;
            return this.api.search.query({ text, tabId });
          },
        });
        await this.verify(sender, identity, session.binding.source);
        const current = await this.api.tabs.get(target.tabId);
        if (!session.alive || !this.sameInactiveTarget(current, target)) {
          throw fail("RESULT_UNKNOWN");
        }
        return {
          ok: true,
          activation: {
            kind: "search",
            sender,
            identity: { ...identity },
            source: session.binding.source,
            target: {
              ...target,
              url: current.pendingUrl || current.url,
              loading: Boolean(current.pendingUrl || current.status === "loading"),
            },
          },
        };
      } catch (error) {
        if (submitted) throw fail("RESULT_UNKNOWN");
        if (!session.alive) throw fail("CANCELLED");
        if (error?.message === "TARGET_CHANGED") throw fail("SOURCE_CHANGED");
        throw error;
      }
    }
    return await this.openTool(session, sender, tab, request.toolId);
  }

  async openTool(session, sender, tab, toolId, mark = null) {
    const action = "openTool";
    const { identity, text } = session.binding;
    if (session.committed.has(action)) throw fail("RESULT_UNKNOWN");
    const descriptor = globalThis.BrowserToolboxToolRegistry.get(toolId);
    if (
      !TOOL_IDS.has(toolId) || !descriptor?.allowedSources.includes("selection") ||
      descriptor.inputMode === "none"
    ) throw fail("INVALID_OPTIONS");
    if (tab.incognito === true && !EMBEDDED_TOOL_IDS.has(toolId)) {
      throw fail("INVALID_OPTIONS");
    }
    session.committed.add(action);
    if (tab.incognito === true) {
      // spanning 无痕不能打开扩展顶层页；一次授权只交给当前已核验的私有会话。
      return { ok: true, embedded: true, toolId, receiptId: crypto.randomUUID() };
    }
    const token = await this.tokenStore.put({
      toolId,
      input: mark ? "" : text,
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
      mark,
      sender,
      identity: { ...identity },
      source: session.binding.source,
      toolId,
      target: null,
      documentId: null,
      resolve,
      timer: null,
    };
    this.pending.set(token, pending);
    const checkBeforeSubmit = () => {
      if (pending.revoked || !session.alive || this.pending.get(token) !== pending) {
        throw fail("CANCELLED");
      }
      this.checkEnabled(tab.id, pending.source);
      if (mark) {
        if (this.currentOriginal(tab.windowId) !== mark) throw fail("SOURCE_CHANGED");
        this.checkEnabled(mark.sender.tab.id, mark.source);
      }
    };
    try {
      const opened = await this.launcher.open(toolId, {
        token,
        source: "selection",
        tab,
        active: false,
        signal: session.portController?.signal,
        onBound: (target) => {
          pending.target = target;
        },
        beforeNavigate: async () => {
          await this.verify(sender, identity, pending.source);
          if (mark) await this.verifyOriginal(mark);
          checkBeforeSubmit();
        },
        checkBeforeSubmit,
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
          toolId,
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

  async verifyLocalSelection(
    session,
    sender,
    requireActive,
    signal = session.localController.signal,
  ) {
    if (
      typeof requireActive !== "boolean" || !session.alive || !session.binding ||
      !session.port || signal.aborted
    ) throw fail("CANCELLED");
    const binding = session.binding;
    await this.verifyLocalDocument(
      session,
      sender,
      binding.identity,
      binding.source,
      requireActive,
      signal,
    );
    if (!session.alive || signal.aborted) throw fail("CANCELLED");
    const nonce = crypto.randomUUID();
    const verified = await new Promise((resolve) => {
      const finish = (value) => {
        signal.removeEventListener("abort", aborted);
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
      signal.addEventListener("abort", aborted, { once: true });
      session.localVerifications.set(nonce, { resolve: finish, timer });
      if (signal.aborted) return aborted();
      try {
        session.port.postMessage({ type: "verifyLocalSelection", nonce, requireActive });
      } catch (_) {
        clearTimeout(timer);
        session.localVerifications.delete(nonce);
        finish(null);
      }
    });
    if (!session.alive || signal.aborted) throw fail("CANCELLED");
    if (verified === null) throw fail("RESULT_UNKNOWN");
    if (verified !== true || session.binding !== binding) throw fail("STALE_SELECTION");
    await this.verifyLocalDocument(
      session,
      sender,
      binding.identity,
      binding.source,
      requireActive,
      signal,
    );
    if (!session.alive || session.binding !== binding || signal.aborted) {
      throw fail("CANCELLED");
    }
    return true;
  }

  async verifyLocalDocument(session, sender, identity, expected, requireActive, signal) {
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

  async openLocalSearch(session, sender, tab, text, addClip = false) {
    if (session.committed.has("localSearch") || session.localBusy) throw fail("RESULT_UNKNOWN");
    const classification = globalThis.BrowserToolboxSmartSelectionCore?.classifyLocalSearch?.(text);
    if (
      this.isSensitive(text) || !text.trim() ||
      addClip &&
        this.repository.getEffectiveSettings(tab.url)?.effectiveModules?.tabFullTextSearch !==
          true ||
      !addClip && (!classification || !["auto", "confirm"].includes(classification.mode) ||
          typeof classification.query !== "string")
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
          ...(addClip ? { clipText: text } : {
            query: classification.query,
            autoStart: classification.mode === "auto",
          }),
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
          "LIMIT",
          "BUSY",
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

  sameInactiveTarget(tab, target) {
    return tab?.id === target.tabId && tab.active === false &&
      tab.windowId === target.windowId && tab.incognito === target.incognito &&
      (!Number.isInteger(target.index) || tab.index === target.index) &&
      !tab.pinned && !tab.discarded && !tab.frozen && !tab.highlighted;
  }

  async activateTarget(item) {
    const { sender, identity, source, target, receiver, url, cleanUrl } = item;
    // 仅在调用方显式传入 cleanUrl 时放宽为原地址或移除 inputToken 后的地址，不放宽搜索激活。
    const hasCleanUrl = typeof cleanUrl === "string" && cleanUrl.length > 0;
    const matchesUrl = (value) => value === url || (hasCleanUrl && value === cleanUrl);
    const matchesReceiverUrl = (value) =>
      value === receiver.url || (hasCleanUrl && value === cleanUrl);
    this.activating.add(item);
    try {
      await this.verify(sender, identity, source);
      const matches = async () => {
        const [tab] = await Promise.all([
          this.api.tabs.get(target.tabId),
          receiver && this.authority.active(receiver),
        ]);
        return this.activating.has(item) && this.sameInactiveTarget(tab, target) &&
          matchesUrl(tab.pendingUrl || tab.url) &&
          (!receiver ||
            matchesReceiverUrl(tab.url) && (!tab.pendingUrl || tab.pendingUrl === tab.url));
      };
      if (!url || !await matches()) return;
      await this.verify(sender, identity, source);
      if (!await matches() || !this.activating.has(item)) return;
      this.checkEnabled(sender.tab.id, source);
      await this.api.tabs.update(target.tabId, { active: true });
    } finally {
      this.activating.delete(item);
    }
  }

  activateSearch(item) {
    return this.activateTarget({ ...item, url: item.target.url });
  }

  async activateReceived(item) {
    const { receiver, documentId, toolId, token } = item;
    let url;
    try {
      url = new URL(receiver.url);
    } catch (_) {
      return;
    }
    if (
      receiver?.documentId !== documentId ||
      url.href.split(/[?#]/)[0] !== this.api.runtime.getURL("pages/tools/index.html") ||
      url.searchParams.get("tool") !== toolId || url.searchParams.get("inputToken") !== token
    ) return;
    // 工具页在 acknowledge 完成后会通过 history.replaceState 移除 inputToken，这里预计算对应地址。
    url.searchParams.delete("inputToken");
    await this.activateTarget({ ...item, url: receiver.url, cleanUrl: url.href });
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
          !pending.session.alive || pending.revoked || pending.toolId !== value.toolId ||
          pending.target?.tabId !== sender.tab.id
        ) return false;
        await this.verify(pending.sender, pending.identity, pending.source);
        if (pending.mark) {
          if (
            pending.authorized || value.input !== "" || value.smartSelection !== true ||
            value.toolId !== "text.diff" || value.source !== "selection" ||
            value.target.incognito !== false || value.tabId !== pending.sender.tab.id ||
            sender.tab.incognito !== false || sender.tab.windowId !== pending.source.windowId ||
            pending.target.windowId !== pending.source.windowId ||
            pending.target.incognito !== false
          ) return false;
          await this.verifyOriginal(pending.mark);
          await this.verifyLocalSelection(
            pending.session,
            pending.sender,
            true,
            pending.session.portController.signal,
          );
          const [target] = await Promise.all([
            this.api.tabs.get(sender.tab.id),
            this.authority.active(sender),
          ]);
          if (
            pending.authorized || target?.url !== sender.url ||
            target.pendingUrl && target.pendingUrl !== target.url ||
            target.windowId !== pending.source.windowId || target.incognito !== false ||
            this.currentOriginal(pending.source.windowId) !== pending.mark
          ) return false;
          pending.authorized = { documentId: sender.documentId, url: sender.url };
        }
        if (pending.revoked || !pending.session.alive || this.pending.get(token) !== pending) {
          return false;
        }
      } else if (value.smartSelection === true) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  received(token, sender, consumed) {
    const pending = this.pending.get(token);
    if (
      pending?.mark &&
      (pending.revoked || pending.receiving || !pending.session.alive || pending.documentId ||
        !pending.authorized || pending.authorized.documentId !== sender?.documentId ||
        sender.id !== this.api.runtime.id || sender.frameId !== 0 ||
        pending.authorized.url !== sender.url ||
        sender?.tab?.id !== pending.target?.tabId || sender.tab.incognito !== false ||
        sender.tab.windowId !== pending.source.windowId || consumed?.toolId !== "text.diff" ||
        consumed.source !== "selection" || consumed.input !== "" ||
        consumed.tabId !== pending.sender.tab.id ||
        this.currentOriginal(pending.source.windowId) !== pending.mark)
    ) return null;
    if (pending?.mark) {
      // 先占用唯一一次签发，异步复核期间不可重复领取或提前确认。
      pending.receiving = true;
      return this.receiveDiff(token, pending, sender, consumed);
    }
    if (pending?.session.alive && !pending.documentId) {
      pending.documentId = sender.documentId;
      pending.receiver = sender;
    }
    return consumed;
  }

  async verifyDiffDocuments(pending, sender) {
    await Promise.all([
      this.verifyOriginal(pending.mark),
      this.verify(pending.sender, pending.identity, pending.source),
      this.authority.active(sender),
    ]);
    const target = await this.api.tabs.get(sender.tab.id);
    if (
      target?.id !== pending.target.tabId || target.windowId !== pending.source.windowId ||
      target.incognito !== false || target.url !== sender.url ||
      target.pendingUrl && target.pendingUrl !== target.url
    ) throw fail("SOURCE_CHANGED");
  }

  diffCurrent(token, pending) {
    return !pending.revoked && this.pending.get(token) === pending && pending.session.alive &&
      !!pending.session.binding &&
      this.currentOriginal(pending.source.windowId) === pending.mark;
  }

  async receiveDiff(token, pending, sender, consumed) {
    try {
      // 令牌删除会让出执行权，签发前重新核对两个来源文档和工作台当前位置。
      await this.verifyDiffDocuments(pending, sender);
      if (!this.diffCurrent(token, pending)) return null;
      pending.documentId = sender.documentId;
      pending.receiver = sender;
      return {
        ...consumed,
        input: {
          kind: "selectionDiff",
          left: pending.mark.text,
          right: pending.session.binding.text,
        },
      };
    } catch (_) {
      return null;
    } finally {
      if (!pending.documentId) pending.resolve(false);
    }
  }

  async acknowledge(token, sender) {
    const pending = this.pending.get(token);
    if (
      !pending || pending.revoked || !pending.session.alive || !pending.documentId ||
      pending.documentId !== sender.documentId ||
      sender.frameId !== 0 || sender.tab?.id !== pending.target?.tabId ||
      pending.mark && (sender.id !== this.api.runtime.id || sender.url !== pending.authorized.url ||
          sender.tab.windowId !== pending.source.windowId || sender.tab.incognito !== false) ||
      Boolean(sender.tab?.incognito) !== pending.target?.incognito
    ) return false;
    try {
      if (pending.mark) {
        await this.verifyDiffDocuments(pending, sender);
        if (!this.diffCurrent(token, pending)) return false;
        this.clearOriginal(pending.mark);
      } else {
        await this.authority.active(sender);
        await this.verify(pending.sender, pending.identity, pending.source);
        if (!pending.session.alive || this.pending.get(token) !== pending) return false;
      }
      pending.resolve(true);
      return true;
    } catch (_) {
      return false;
    }
  }
}

export { PORT_NAME, TOOL_IDS };
