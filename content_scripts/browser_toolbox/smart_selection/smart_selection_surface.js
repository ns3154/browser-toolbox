// SPDX-License-Identifier: GPL-3.0-or-later
// 此控制器只拥有当前文档的一次选区交互；每个异步边界都重新检查代次与来源。
(function () {
  const source = globalThis.BrowserToolboxSmartSelectionSource;
  const settingsClient = globalThis.BrowserToolboxSettingsRuntimeClientInstance;
  const tools = new Set(["json.format", "codec.transform", "time.convert", "text.diff"]);
  const results = new Set(["localTime", "utc", "jsonFormatted", "jsonCompact", "decoded"]);
  const allowedTriggers = new Set(["drag", "panel", "keyboard", "contextMenu"]);
  const maxBytes = 64 * 1024;
  let drag = null, dragTimer = null, panel = null, active = null, generation = 0, composing = false;
  let pendingLocalNotice = false, releaseOriginal = null;

  function retainOriginal(port) {
    // 关闭浮窗后只保留短期保活通道，不保留选区或 DOM。后台超时、清除和成功领取都会断开。
    releaseOriginal?.();
    const release = () => {
      if (releaseOriginal !== release) return;
      releaseOriginal = null;
      clearInterval(heartbeat);
      clearTimeout(timeout);
      try {
        port.disconnect();
      } catch (_) { /* 已断开。 */ }
    };
    const heartbeat = setInterval(() => {
      try {
        port.postMessage({ type: "diffKeepAlive" });
      } catch (_) {
        release();
      }
    }, 20000);
    const timeout = setTimeout(release, 10 * 60 * 1000);
    releaseOriginal = release;
    port.onDisconnect.addListener(release);
  }

  function topDocument() {
    try {
      return window.top === window && /^https?:$/.test(location.protocol) && !document.prerendering;
    } catch (_) {
      return false;
    }
  }
  function hostIdentity() {
    const host = globalThis.BrowserToolboxRuntimeHostInstance;
    if (
      !host || host.disposed || host.suspended || host.state !== "active" ||
      !host.context?.documentId
    ) return null;
    return {
      documentId: host.context.documentId,
      runtimeEpoch: host.runtimeEpoch,
      incognito: host.context.incognito === true,
    };
  }
  function identityMatches(session) {
    const current = hostIdentity();
    return current && current.documentId === session.identity.documentId &&
      current.runtimeEpoch === session.identity.runtimeEpoch &&
      current.incognito === session.identity.incognito;
  }
  function settingsAllow(settings, trigger) {
    return Boolean(
      settings && settings.general?.enabled !== false &&
        settings.effectiveModules?.enabled !== false &&
        settings.effectiveModules?.smartSelection !== false && settings.tools?.enabled !== false &&
        settings.tools?.smartSelection?.enabled !== false &&
        (trigger !== "contextMenu" || settings.tools?.contextMenu?.enabled !== false &&
            settings.tools?.smartSelection?.contextMenu !== false),
    );
  }
  function localSearchAllowed(settings) {
    // 来源站点的搜索规则只约束它作为目标时的读取，不阻止查询其他标签。
    return Boolean(
      settings && settings.general?.enabled !== false &&
        settings.effectiveModules?.enabled !== false && settings.tools?.enabled !== false &&
        settings.tools?.tabFullTextSearch?.enabled === true,
    );
  }
  function localSearchTextAllowed(text) {
    if (typeof text !== "string") return false;
    const query = text.trim();
    return Boolean(
      query && query.length <= 1024 && Array.from(query).length <= 512 &&
        new TextEncoder().encode(query).byteLength <= 2048,
    );
  }
  function notify(key) {
    try {
      globalThis.HUD?.show?.(BrowserToolboxI18n.message(key), 3000);
    } catch (_) { /* 忽略不可用的提示组件。 */ }
  }
  function notifyLocalUnknown() {
    if (document.hidden || !document.hasFocus()) {
      // 只保留提示标记，不保留选区、正文或可重用交接授权。
      pendingLocalNotice = true;
      return;
    }
    pendingLocalNotice = false;
    notify("smartSelectionLocalOutcomeUnknown");
  }
  function focusedComponent(session) {
    return Boolean(
      session.ui?.iframeElement && session.ui.shadowDOM?.activeElement === session.ui.iframeElement,
    );
  }
  function valid(session, { focus = true } = {}) {
    if (
      !session || active !== session || session.closed || generation !== session.generation ||
      !topDocument() ||
      !identityMatches(session) || document.hidden || focus && !document.hasFocus() ||
      !settingsAllow(settingsClient?.getSettings?.({ readonly: true }), session.trigger)
    ) return false;
    return source.valid(session.snapshot, document, {
      allowCollapsed: focusedComponent(session) &&
        sameFocusCollapse(session, window.getSelection()),
    }) && Boolean(source.anchor(session.snapshot, window));
  }
  function cancelLocalHandoff(session) {
    const handoff = session?.localHandoff;
    if (!handoff || handoff.cancelled || handoff.finished) return;
    handoff.cancelled = true;
    clearTimeout(handoff.timer);
    // 先取走尚未投递的选区变更，再释放本次交接的观察器。
    if (session.snapshot) {
      source.valid(session.snapshot, document, { allowCollapsed: true });
      source.unwatchHandoff(session.snapshot);
    }
    try {
      session.port?.postMessage({ type: "cancelLocalSelection" });
    } catch (_) { /* 端口断开也会撤销交接。 */ }
  }
  function localHandoffValid(session, requireActive) {
    const handoff = session?.localHandoff;
    const settings = settingsClient?.getSettings?.({ readonly: true });
    if (
      !handoff || handoff.cancelled || !session || session.closed || active !== session ||
      generation !== session.generation || Date.now() > handoff.expiresAt || !topDocument() ||
      !identityMatches(session) || !settingsAllow(settings, session.trigger) ||
      !localSearchAllowed(settings) || session.sensitive ||
      (handoff.addClip
        ? settings.effectiveModules?.tabFullTextSearch !== true || !session.snapshot?.text?.trim()
        : !localSearchTextAllowed(session.snapshot?.text))
    ) return false;
    if (requireActive) return valid(session);
    if (!handoff.armed) return valid(session);
    return source.valid(session.snapshot, document, {
      allowCollapsed: handoff.focusCollapse &&
        sameFocusCollapse(session, window.getSelection()),
    }) && (handoff.hidden || document.hidden || !document.hasFocus() ||
      Boolean(source.anchor(session.snapshot, window)));
  }
  function inBackgroundHandoff(session) {
    return session.localHandoff?.armed &&
      (session.localHandoff.hidden || document.hidden || !document.hasFocus());
  }
  function concealHandoff(session) {
    if (!session?.localHandoff?.armed || !localHandoffValid(session, false)) return false;
    session.localHandoff.hidden = true;
    if (session.ui?.iframeElement) {
      session.ui.iframeElement.style.visibility = "hidden";
      session.ui.iframeElement.style.pointerEvents = "none";
    }
    return true;
  }
  function closeSession(session, { restore = false } = {}) {
    if (!session || session.closed) return;
    const restoreElement = restore && focusedComponent(session) && valid(session)
      ? session.previousElement
      : null;
    cancelLocalHandoff(session);
    session.closed = true;
    session.cancelOpen?.();
    clearTimeout(session.readyTimer);
    clearTimeout(session.workbench?.timer);
    if (active === session) {
      active = null;
      generation++;
    }
    session.ui?.destroy();
    source.release(session.snapshot);
    for (const pending of session.pending?.values() || []) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    session.pending?.clear();
    try {
      session.port?.disconnect();
    } catch (_) { /* 端口可能已断开。 */ }
    session.snapshot = null;
    if (
      restoreElement?.isConnected && document.hasFocus() &&
      typeof restoreElement.focus === "function"
    ) {
      try {
        restoreElement.focus({ preventScroll: true });
      } catch (_) { /* 不改变其他窗口的焦点。 */ }
    }
  }
  function cancelDrag() {
    clearTimeout(dragTimer);
    dragTimer = null;
    drag?.cleanup?.();
    source.release(drag?.snapshot);
    drag = null;
  }
  function cancelPanel(interactionId) {
    if (!panel || interactionId && panel.interactionId !== interactionId) return;
    clearTimeout(panel.timer);
    panel.cleanup?.();
    source.release(panel.snapshot);
    panel = null;
  }
  function captureDrag(event) {
    cancelDrag();
    if (
      !event?.isTrusted || event.button !== 0 ||
      event.pointerType && event.pointerType !== "mouse" ||
      bypassed(event) || !topDocument() || !hostIdentity() || !settingsClient?.settings ||
      !document.hasFocus() ||
      !settingsAllow(settingsClient.getSettings({ readonly: true }), "drag")
    ) return false;
    const snapshot = source.current(document, { watch: true });
    if (!snapshot || !source.pointInside(snapshot, event, document)) {
      source.release(snapshot);
      return false;
    }
    drag = {
      snapshot,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      carets: [],
      moved: false,
      finished: false,
    };
    rememberCaret(drag, event);
    const entry = drag;
    const changed = () => {
      if (drag !== entry) return;
      const selection = window.getSelection();
      if (
        !source.valid(entry.snapshot, document, {
          allowCollapsed: sameDragCollapse(entry, selection),
          maxAge: 30000,
        })
      ) cancelDrag();
    };
    document.addEventListener("selectionchange", changed);
    entry.cleanup = () => document.removeEventListener("selectionchange", changed);
    dragTimer = setTimeout(cancelDrag, 30000);
    return true;
  }
  function rememberCaret(entry, event) {
    try {
      const point = document.caretPositionFromPoint?.(event.clientX, event.clientY);
      const range = !point && document.caretRangeFromPoint?.(event.clientX, event.clientY);
      const node = point?.offsetNode || range?.startContainer;
      const offset = point?.offset ?? range?.startOffset;
      if (node && Number.isInteger(offset)) {
        entry.carets.push({ node, offset });
        if (entry.carets.length > 64) entry.carets.shift();
      }
    } catch (_) { /* 无法验证落点则不能恢复折叠选区。 */ }
  }
  function sameDragCollapse(entry, selection, lastOnly = false) {
    const carets = lastOnly ? entry.carets.slice(-1) : entry.carets;
    return Boolean(
      selection?.rangeCount === 1 && selection.isCollapsed &&
        carets.some((caret) =>
          selection.anchorNode === caret.node && selection.anchorOffset === caret.offset
        ),
    );
  }
  function bypassed(event) {
    const modifier =
      settingsClient?.getSettings?.({ readonly: true })?.superDrag?.nativeBypassModifier || "Alt";
    return event
      ?.[{ Alt: "altKey", Control: "ctrlKey", Meta: "metaKey", Shift: "shiftKey" }[modifier]] ===
      true;
  }
  function finishDrag(event) {
    const entry = drag;
    if (
      !entry || entry.finished || !event?.isTrusted || event.button !== 0 ||
      event.pointerId !== entry.pointerId || !entry.moved || bypassed(event) ||
      !document.hasFocus() ||
      !hostIdentity() || !settingsAllow(settingsClient?.getSettings?.({ readonly: true }), "drag")
    ) return false;
    rememberCaret(entry, event);
    const selection = window.getSelection();
    if (
      !source.valid(entry.snapshot, document, {
        allowCollapsed: sameDragCollapse(entry, selection, true),
        maxAge: 30000,
      })
    ) return false;
    entry.finished = true;
    return true;
  }
  function moveDrag(event) {
    const entry = drag;
    if (!entry || !event?.isTrusted || event.pointerId !== entry.pointerId) return false;
    if (bypassed(event) || !(event.buttons & 1)) {
      cancelDrag();
      return false;
    }
    rememberCaret(entry, event);
    const threshold =
      settingsClient?.getSettings?.({ readonly: true })?.superDrag?.activationDistancePx || 10;
    if (Math.hypot(event.clientX - entry.startX, event.clientY - entry.startY) >= threshold) {
      entry.moved = true;
    }
    return true;
  }
  function capturePanel(interactionId) {
    cancelPanel();
    if (
      !topDocument() || !hostIdentity() || !settingsClient?.settings || !document.hasFocus() ||
      !settingsAllow(settingsClient.getSettings({ readonly: true }), "panel") ||
      typeof interactionId !== "string" || !interactionId || interactionId.length > 128
    ) return false;
    const snapshot = source.current(document, { deferText: true });
    if (!snapshot) return false;
    const entry = panel = { interactionId, snapshot };
    const cancelOnPointer = (event) => {
      if (event.isTrusted && panel === entry) cancelPanel(interactionId);
    };
    const cancelOnKey = (event) => {
      if (event.isTrusted && !event.isComposing && event.key !== ":" && panel === entry) {
        cancelPanel(interactionId);
      }
    };
    const selectionChanged = () => {
      if (panel !== entry) return;
      const current = window.getSelection();
      if (
        !current || current.isCollapsed && !sameFocusCollapse(entry, current) ||
        !current.isCollapsed && !source.valid(snapshot, document)
      ) cancelPanel(interactionId);
    };
    document.addEventListener("pointerdown", cancelOnPointer, true);
    document.addEventListener("keydown", cancelOnKey, true);
    document.addEventListener("selectionchange", selectionChanged);
    entry.cleanup = () => {
      document.removeEventListener("pointerdown", cancelOnPointer, true);
      document.removeEventListener("keydown", cancelOnKey, true);
      document.removeEventListener("selectionchange", selectionChanged);
    };
    entry.timer = setTimeout(() => cancelPanel(interactionId), 30000);
    return true;
  }
  function beforePanelFocus(interactionId, component) {
    const entry = panel;
    if (
      !entry || entry.interactionId !== interactionId ||
      component?.interactionId !== interactionId ||
      !source.valid(entry.snapshot, document, { maxAge: 30000 })
    ) return;
    entry.focusing = component;
  }
  function afterPanelFocus(interactionId, component) {
    const entry = panel;
    if (!entry || entry.interactionId !== interactionId || entry.focusing !== component) return;
    entry.focusing = null;
    const current = window.getSelection();
    if (
      component.shadowDOM?.activeElement !== component.iframeElement || !current?.isCollapsed ||
      current.rangeCount !== 1
    ) return;
    entry.focusCollapse = { node: current.anchorNode, offset: current.anchorOffset };
  }
  function sameFocusCollapse(entry, selection) {
    return Boolean(
      entry.focusCollapse && selection?.rangeCount === 1 && selection.isCollapsed &&
        selection.anchorNode === entry.focusCollapse.node &&
        selection.anchorOffset === entry.focusCollapse.offset,
    );
  }
  function consume(trigger, interactionId, selectionText) {
    let snapshot;
    if (trigger === "drag") {
      const entry = drag;
      drag = null;
      clearTimeout(dragTimer);
      dragTimer = null;
      entry?.cleanup?.();
      if (!entry?.finished) {
        source.release(entry?.snapshot);
        return null;
      }
      snapshot = entry.snapshot;
      if (
        !source.materialize(
          snapshot,
          document,
          sameDragCollapse(entry, window.getSelection(), true),
        )
      ) {
        source.release(snapshot);
        return null;
      }
    } else if (trigger === "panel") {
      if (!panel || panel.interactionId !== interactionId) return null;
      const entry = panel;
      panel = null;
      clearTimeout(entry.timer);
      entry.cleanup();
      snapshot = entry.snapshot;
      const selection = window.getSelection();
      if (!source.materialize(snapshot, document, sameFocusCollapse(entry, selection))) {
        source.release(snapshot);
        return null;
      }
    } else snapshot = source.current(document);
    if (
      !snapshot || !source.valid(snapshot, document, { maxAge: 30000 }) ||
      trigger === "contextMenu" &&
        (typeof selectionText !== "string" || selectionText !== snapshot.text)
    ) {
      source.release(snapshot);
      return null;
    }
    return snapshot;
  }
  function connect(session) {
    const port = chrome.runtime.connect({ name: "browser-toolbox.smart-selection.v1" });
    session.port = port;
    session.pending = new Map();
    port.onMessage.addListener((message) => {
      if (message?.type === "verifyLocalSelection") {
        if (
          typeof message.nonce !== "string" || !message.nonce || message.nonce.length > 128 ||
          typeof message.requireActive !== "boolean"
        ) return;
        const ok = session.diffPending
          ? message.requireActive && !session.sensitive && valid(session)
          : localHandoffValid(session, message.requireActive);
        if (ok && !message.requireActive && !session.localHandoff.armed) {
          // 后台已准备激活目标，只有这一次交接可跨越随后的切焦。
          session.localHandoff.focusCollapse = focusedComponent(session) &&
            sameFocusCollapse(session, window.getSelection());
          session.localHandoff.armed = true;
        }
        try {
          port.postMessage({ type: "localSelectionVerified", nonce: message.nonce, ok });
        } catch (_) { /* 断连时后台会撤销本次交接。 */ }
        if (!ok && session.localHandoff && !session.localHandoff.cancelled) {
          cancelLocalHandoff(session);
          if (
            !document.hidden && document.hasFocus() && valid(session) &&
            !localSearchAllowed(settingsClient?.getSettings?.({ readonly: true }))
          ) {
            session.actionVersion++;
            session.busy = false;
            updateLocalCapability(session, null);
            deny(session, "localSearch");
          } else closeSession(session);
        }
        return;
      }
      const request = session.pending.get(message?.id);
      if (!request) return;
      session.pending.delete(message.id);
      clearTimeout(request.timer);
      request.resolve(message);
    });
    port.onDisconnect.addListener(() => {
      const unknown = session.localHandoff && !session.localHandoff.cancelled &&
        !session.localHandoff.finished;
      for (const request of session.pending.values()) {
        clearTimeout(request.timer);
        request.resolve(null);
      }
      session.pending.clear();
      if (!session.closed) closeSession(session);
      if (unknown) notifyLocalUnknown();
    });
  }
  function request(session, action, fields = {}, timeout = 10000) {
    if (session.closed || !session.port) return Promise.resolve(null);
    const id = BrowserToolboxCommandInvocation.requestId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        resolve(null);
      }, timeout);
      session.pending.set(id, { resolve, timer });
      try {
        session.port.postMessage({
          id,
          action,
          selectionId: session.selectionId,
          generation: session.generation,
          identity: session.identity,
          ...fields,
        });
      } catch (_) {
        clearTimeout(timer);
        session.pending.delete(id);
        resolve(null);
      }
    });
  }
  async function checkSource(session) {
    if (!valid(session)) return null;
    const response = await request(session, "source", { text: session.snapshot.text });
    if (!response?.ok || !valid(session)) return null;
    session.sensitive = session.sensitive || response.sensitive === true;
    updateLocalCapability(session, response);
    return response;
  }
  function updateLocalCapability(session, info) {
    const modes = new Set(["auto", "confirm", "blocked"]);
    const available = info?.localSearchAvailable === true && modes.has(info.localSearchMode) &&
      typeof source.watchHandoff === "function" && typeof source.unwatchHandoff === "function" &&
      !session.localSearchAttempted &&
      !session.identity.incognito &&
      localSearchAllowed(settingsClient?.getSettings?.({ readonly: true }));
    const mode = available
      ? session.sensitive || !localSearchTextAllowed(session.snapshot?.text)
        ? "blocked"
        : info.localSearchMode
      : "blocked";
    const clipAvailable = available && !session.sensitive && info?.clipAvailable === true;
    const diffAvailable = !session.sensitive && !session.identity.incognito &&
      info?.diffAvailable === true;
    const markId = diffAvailable && typeof info.markId === "string" ? info.markId : null;
    if (
      session.localSearchAvailable === available && session.localSearchMode === mode &&
      session.clipAvailable === clipAvailable &&
      (!info || session.diffAvailable === diffAvailable && session.markId === markId)
    ) return;
    session.clipAvailable = clipAvailable;
    if (info) {
      session.diffAvailable = diffAvailable;
      session.markId = markId;
    }
    session.localSearchAvailable = available;
    session.localSearchMode = mode;
    session.ui?.postMessage({
      name: "smartSelectionLocalCapability",
      interactionId: session.selectionId,
      available,
      mode,
      clipAvailable,
      diffAvailable: session.diffAvailable,
      hasOriginal: Boolean(session.markId),
    });
  }
  function position(session, height = session.height || 200) {
    // 目标切页后仍可能收到上一帧的尺寸或滚动通知。只复核原选区，不再定位隐藏浮窗。
    if (inBackgroundHandoff(session)) {
      if (!localHandoffValid(session, false)) closeSession(session);
      return false;
    }
    if (!valid(session, { focus: false })) {
      closeSession(session);
      return false;
    }
    const viewport = source.viewport(window);
    if (session.workbench) {
      const margin = Math.min(
        8,
        Math.max(0, (viewport.width - 1) / 2),
        Math.max(0, (viewport.height - 1) / 2),
      );
      const style = session.ui.iframeElement.style;
      style.setProperty("--bt-selection-left", `${margin}px`);
      style.setProperty("--bt-selection-top", `${margin}px`);
      style.setProperty("--bt-selection-width", `${Math.max(1, viewport.width - 2 * margin)}px`);
      style.setProperty("--bt-selection-height", `${Math.max(1, viewport.height - 2 * margin)}px`);
      return true;
    }
    const anchor = source.anchor(session.snapshot, window);
    if (!anchor) {
      closeSession(session);
      return false;
    }
    const margin = Math.min(
      8,
      Math.max(0, (viewport.width - 1) / 2),
      Math.max(0, (viewport.height - 1) / 2),
    );
    const gap = 6, width = Math.min(380, Math.max(1, viewport.width - margin * 2));
    const below = Math.max(0, viewport.height - anchor.bottom - gap - margin);
    let above = Math.max(0, anchor.selectionTop - gap - margin);
    // 选区铺满视口时，优先让末尾片段可见；浮窗可覆盖较早的片段以保持可操作。
    const upperAnchor = below < 80 && above < 80 ? anchor.top : anchor.selectionTop;
    above = Math.max(0, upperAnchor - gap - margin);
    const useBelow = height <= below || below >= above;
    const available = useBelow ? below : above;
    if (available < 1) {
      closeSession(session);
      return false;
    }
    const actualHeight = Math.max(1, Math.min(height, available));
    const left = Math.max(margin, Math.min(anchor.left, viewport.width - width - margin));
    const top = useBelow ? anchor.bottom + gap : upperAnchor - gap - actualHeight;
    const style = session.ui.iframeElement.style;
    style.setProperty("--bt-selection-left", `${left}px`);
    style.setProperty("--bt-selection-top", `${top}px`);
    style.setProperty("--bt-selection-height", `${actualHeight}px`);
    style.setProperty("--bt-selection-width", `${width}px`);
    return true;
  }
  function grant(session, action, extra = {}) {
    if (active !== session || session.closed) return;
    session.ui?.postMessage({
      name: "smartSelectionGrant",
      interactionId: session.selectionId,
      action,
      ok: true,
      ...extra,
    });
  }
  function deny(session, action, status = "smartSelectionActionFailed") {
    if (active !== session || session.closed) return;
    session.ui?.postMessage({
      name: "smartSelectionGrant",
      interactionId: session.selectionId,
      action,
      ok: false,
      status,
    });
  }
  function abortWorkbench(session, receiptId, status = "smartSelectionOutcomeUnknown") {
    const workbench = session.workbench;
    if (!workbench || workbench.receiptId !== receiptId || active !== session || session.closed) {
      return;
    }
    clearTimeout(workbench.timer);
    session.workbench = null;
    session.toolOutcomeUnknown = true;
    session.ui.iframeElement.classList.remove("browser-toolbox-smart-selection-workbench-frame");
    if (!position(session)) return;
    session.ui.postMessage({
      name: "smartSelectionWorkbenchAbort",
      interactionId: session.selectionId,
      receiptId,
      status,
    });
  }
  async function action(session, data) {
    if (active !== session || session.closed || data.interactionId !== session.selectionId) return;
    const action = data.action, variant = data.variant;
    if (action === "close" || action === "closeWorkbench") {
      session.actionVersion++;
      closeSession(session, { restore: true });
      return;
    }
    if (!valid(session)) {
      closeSession(session);
      return;
    }
    if (action === "back" && session.busy) {
      session.actionVersion++;
      if (session.localHandoff && !session.localHandoff.finished) {
        const outcomeUnknown = session.localHandoff.armed;
        cancelLocalHandoff(session);
        if (!valid(session)) {
          closeSession(session);
          return;
        }
        session.localOutcomeUnknown = outcomeUnknown;
        session.busy = false;
        updateLocalCapability(session, null);
        grant(session, "back");
        if (outcomeUnknown) deny(session, "localSearch", "smartSelectionLocalOutcomeUnknown");
        return;
      }
      if (session.effectPending) {
        closeSession(session);
        return;
      }
      session.busy = false;
      grant(session, "back");
      return;
    }
    if (session.busy || composing) return;
    const allowed = new Set([
      "more",
      "back",
      "close",
      "viewOriginal",
      "viewResult",
      "quote",
      "confirmCopy",
      "search",
      "confirmSearch",
      "localSearch",
      "addClip",
      "markOriginal",
      "clearOriginal",
      "compareOriginal",
      "chooseZone",
      "applyZone",
      "confirmBase64",
      "confirmUrlDecode",
      "copyOriginal",
      "copyResult",
      "openTool",
      "selectText",
    ]);
    if (
      !allowed.has(action) ||
      ["copyResult", "viewResult"].includes(action) && !results.has(variant) ||
      action === "openTool" && !tools.has(variant) ||
      action === "applyZone" && !["system", "utc"].includes(variant)
    ) return;
    session.busy = true;
    const actionVersion = ++session.actionVersion;
    const current = () =>
      active === session && !session.closed && session.actionVersion === actionVersion;
    const markId = session.markId;
    try {
      const fresh = await checkSource(session);
      if (!current()) return;
      if (!fresh) {
        closeSession(session);
        return;
      }
      if (
        ["quote", "search", "confirmCopy", "confirmSearch", "localSearch", "addClip"].includes(
          action,
        ) &&
        session.sensitive
      ) {
        deny(session, action, action === "localSearch" ? "smartSelectionLocalBlocked" : undefined);
        return;
      }
      if (["markOriginal", "clearOriginal", "compareOriginal"].includes(action)) {
        if (
          !session.diffAvailable || session.sensitive || session.identity.incognito ||
          session.outcomeUnknown || session.markId !== markId ||
          (action === "markOriginal" ? !!markId : !markId)
        ) {
          deny(session, action, "smartSelectionInvalidSelection");
          return;
        }
        session.effectPending = session.diffPending = true;
        const result = await request(session, action, {
          text: session.snapshot.text,
          ...(markId ? { markId } : {}),
        }, 30000);
        session.effectPending = session.diffPending = false;
        if (!current()) return;
        if (!result?.ok || !valid(session)) {
          session.outcomeUnknown = !result || result.code === "RESULT_UNKNOWN";
          deny(
            session,
            action,
            session.outcomeUnknown
              ? "smartSelectionOutcomeUnknown"
              : "smartSelectionInvalidSelection",
          );
          return;
        }
        if (action === "markOriginal") {
          retainOriginal(session.port);
          session.port = null;
        }
        closeSession(session, { restore: action !== "compareOriginal" });
        session.ui = session.previousElement = session.focusCollapse = null;
        if (action === "markOriginal") notify("smartSelectionMarkedOriginal");
        if (action === "clearOriginal") notify("smartSelectionClearedOriginal");
        return;
      }
      if (action === "localSearch" || action === "addClip") {
        const addClip = action === "addClip";
        if (
          !session.localSearchAvailable || session.localOutcomeUnknown ||
          (addClip ? !session.clipAvailable : session.localSearchMode === "blocked" ||
            !localSearchTextAllowed(session.snapshot.text))
        ) {
          deny(
            session,
            action,
            session.localOutcomeUnknown
              ? "smartSelectionLocalOutcomeUnknown"
              : "smartSelectionLocalBlocked",
          );
          return;
        }
        const handoff = session.localHandoff = {
          addClip,
          armed: false,
          hidden: false,
          cancelled: false,
          finished: false,
          expiresAt: Date.now() + 30000,
        };
        if (
          !source.watchHandoff(session.snapshot, document, () => {
            if (active === session && session.localHandoff === handoff) closeSession(session);
          })
        ) {
          session.localHandoff = null;
          deny(session, action, "smartSelectionInvalidSelection");
          return;
        }
        session.localSearchAttempted = true;
        handoff.timer = setTimeout(() => {
          if (active !== session || session.closed || handoff.finished || handoff.cancelled) return;
          session.localOutcomeUnknown = true;
          cancelLocalHandoff(session);
          if (handoff.hidden || document.hidden || !document.hasFocus()) {
            notifyLocalUnknown();
            closeSession(session);
          } else if (!valid(session)) {
            closeSession(session);
          } else {
            session.actionVersion++;
            session.busy = false;
            deny(session, "localSearch", "smartSelectionLocalOutcomeUnknown");
          }
        }, 30000);
        const result = await request(
          session,
          action,
          { text: session.snapshot.text },
          35000,
        );
        if (!current()) return;
        if (!localHandoffValid(session, false)) {
          closeSession(session);
          return;
        }
        if (!result || result.code === "RESULT_UNKNOWN" || result.ok && !handoff.armed) {
          session.localOutcomeUnknown = true;
          cancelLocalHandoff(session);
        }
        handoff.finished = true;
        clearTimeout(handoff.timer);
        source.unwatchHandoff(session.snapshot);
        if (!result?.ok || session.localOutcomeUnknown) {
          updateLocalCapability(session, null);
          if (handoff.hidden || document.hidden || !document.hasFocus()) {
            if (result?.code !== "CANCELLED" || session.localOutcomeUnknown) notifyLocalUnknown();
            closeSession(session);
          } else if (result?.code === "CANCELLED" && !session.localOutcomeUnknown) {
            grant(session, "back");
          } else {
            deny(
              session,
              action,
              session.localOutcomeUnknown
                ? "smartSelectionLocalOutcomeUnknown"
                : "smartSelectionActionFailed",
            );
          }
          return;
        }
        closeSession(session);
        return;
      }
      if (action === "quote") {
        session.quoteSource = JSON.stringify([
          fresh.title,
          fresh.url,
          fresh.host,
          fresh.omitted,
          fresh.changed,
        ]);
        grant(session, action, {
          source: {
            title: fresh.title,
            url: fresh.url,
            host: fresh.host,
            omitted: fresh.omitted,
            changed: fresh.changed,
          },
        });
        return;
      }
      if (
        action === "confirmCopy" && (!session.quoteSource ||
          session.quoteSource !==
            JSON.stringify([fresh.title, fresh.url, fresh.host, fresh.omitted, fresh.changed]))
      ) {
        session.quoteSource = null;
        deny(session, action, "smartSelectionInvalidSelection");
        return;
      }
      if (action === "search") {
        if (!fresh.searchAvailable || session.outcomeUnknown) {
          deny(session, action);
          return;
        }
        const prepared = await request(session, "prepareSearch", { text: session.snapshot.text });
        if (!current()) return;
        if (
          !valid(session) || !prepared?.ok || prepared.text !== session.snapshot.text ||
          typeof prepared.confirmation !== "string"
        ) {
          deny(session, action);
          return;
        }
        session.confirmation = prepared.confirmation;
        grant(session, action, { text: prepared.text });
        return;
      }
      if (action === "confirmSearch" && !session.confirmation) {
        deny(session, action);
        return;
      }
      if (action === "openTool" || action === "confirmSearch") {
        if (session.outcomeUnknown || action === "openTool" && session.toolOutcomeUnknown) {
          deny(session, action, "smartSelectionOutcomeUnknown");
          return;
        }
        const fields = action === "openTool"
          ? { toolId: variant, text: session.snapshot.text }
          : { text: session.snapshot.text, confirmation: session.confirmation };
        session.confirmation = null;
        session.effectPending = true;
        const result = await request(
          session,
          action === "openTool" ? "openTool" : "search",
          fields,
          30000,
        );
        session.effectPending = false;
        if (session.closed) {
          try {
            session.port.disconnect();
          } catch (_) {}
          return;
        }
        if (!current()) return;
        if (!result?.ok) {
          deny(
            session,
            action,
            result?.code === "RESULT_UNKNOWN" || !result
              ? "smartSelectionOutcomeUnknown"
              : "smartSelectionActionFailed",
          );
          if (!result || result.code === "RESULT_UNKNOWN") session.outcomeUnknown = true;
          return;
        }
        if (action === "openTool" && result.embedded === true) {
          if (
            !session.identity.incognito || result.toolId !== variant ||
            typeof result.receiptId !== "string" || !result.receiptId ||
            result.receiptId.length > 128 ||
            !valid(session)
          ) {
            deny(session, action);
            return;
          }
          const receiptId = result.receiptId;
          session.workbench = { toolId: variant, receiptId, state: "opening" };
          session.ui.iframeElement.classList.add("browser-toolbox-smart-selection-workbench-frame");
          if (!position(session)) return;
          session.workbench.timer = setTimeout(() => abortWorkbench(session, receiptId), 15000);
          grant(session, action, { embedded: true, toolId: variant, receiptId });
          return;
        }
        closeSession(session);
        return;
      }
      grant(session, action, { variant });
    } catch (_) {
      deny(session, action);
    } finally {
      if (current()) session.busy = false;
    }
  }
  async function open(options = {}) {
    const { trigger, interactionId, selectionText } = options;
    if (!allowedTriggers.has(trigger) || !topDocument() || trigger === "keyboard" && composing) {
      return false;
    }
    // 面板和拖拽引用在首次等待之前一次性消费，旧关闭消息不能取消新会话。
    const snapshot = consume(trigger, interactionId, selectionText);
    if (!snapshot) {
      notify("smartSelectionInvalidSelection");
      return false;
    }
    if (new TextEncoder().encode(snapshot.text).byteLength > maxBytes) {
      source.release(snapshot);
      notify("smartSelectionStatusTooLarge");
      return false;
    }
    closeSession(active);
    cancelDrag();
    cancelPanel();
    const identity = hostIdentity();
    if (!identity) {
      source.release(snapshot);
      return false;
    }
    const session = active = {
      snapshot,
      trigger,
      identity,
      selectionId: BrowserToolboxCommandInvocation.requestId(),
      generation: ++generation,
      previousElement: snapshot.previousElement,
      sensitive: false,
      closed: false,
      busy: false,
      actionVersion: 0,
      ui: null,
    };
    session.cancelled = new Promise((resolve) => session.cancelOpen = () => resolve(false));
    try {
      connect(session);
      const settings = await Promise.race([
        settingsClient.ensureLoaded(location.href, { readonly: true }),
        session.cancelled,
      ]);
      if (!settingsAllow(settings, trigger) || !valid(session)) {
        closeSession(session);
        return false;
      }
      const info = await checkSource(session);
      if (!info || !valid(session)) {
        closeSession(session);
        return false;
      }
      const ui = session.ui = new UIComponent();
      session.readyTimer = setTimeout(() => {
        if (active === session) closeSession(session);
      }, 15000);
      const loaded = await Promise.race([
        ui.load(
          "pages/smart_selection_page.html",
          "browser-toolbox-smart-selection-frame",
          ({ data }) => {
            if (active !== session || !data || data.interactionId !== session.selectionId) return;
            if (data.name === "smartSelectionSize" && Number.isFinite(data.height)) {
              if (session.workbench) return;
              session.height = Math.min(800, Math.max(80, data.height));
              if (position(session, session.height)) {
                clearTimeout(session.readyTimer);
                if (!session.readyScheduled) {
                  session.readyScheduled = true;
                  // 布局稳定前保持不可命中，避免用户点击尚未定位的界面。
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => {
                      if (active === session && !session.closed) {
                        ui.iframeElement.classList.remove(
                          "browser-toolbox-smart-selection-loading",
                        );
                      }
                    })
                  );
                }
              }
            } else if (data.name === "smartSelectionFocusLost") {
              setTimeout(() => {
                if (active === session && (!document.hasFocus() || document.hidden)) {
                  if (!concealHandoff(session)) closeSession(session);
                }
              }, 0);
            } else if (
              data.name === "smartSelectionWorkbenchReady" ||
              data.name === "smartSelectionWorkbenchFailed"
            ) {
              const workbench = session.workbench;
              if (
                !workbench || workbench.state !== "opening" ||
                data.receiptId !== workbench.receiptId ||
                data.toolId !== workbench.toolId || !session.identity.incognito
              ) return;
              if (data.name === "smartSelectionWorkbenchFailed") {
                abortWorkbench(session, workbench.receiptId, "smartSelectionActionFailed");
              } else if (valid(session)) {
                clearTimeout(workbench.timer);
                workbench.state = "ready";
                ui.postMessage({
                  name: "smartSelectionWorkbenchAccepted",
                  interactionId: session.selectionId,
                  receiptId: workbench.receiptId,
                });
              } else closeSession(session);
            } else if (data.name === "smartSelectionCopied") {
              closeSession(session, { restore: true });
              notify("smartSelectionCopied");
            } else if (data.name === "smartSelectionAction") action(session, data);
          },
        ).then(() => true),
        session.cancelled,
      ]);
      if (!loaded || session.closed) return false;
      const hide = ui.hide.bind(ui);
      ui.hide = async (...args) => {
        const result = await hide(...args);
        if (active === session) closeSession(session);
        return result;
      };
      ui.smartSelectionFocus = {
        before() {
          session.focusing = valid(session) && source.valid(session.snapshot, document);
        },
        after() {
          const selection = window.getSelection();
          if (
            session.focusing && focusedComponent(session) && selection?.isCollapsed &&
            selection.rangeCount === 1
          ) {
            session.focusCollapse = { node: selection.anchorNode, offset: selection.anchorOffset };
          }
          session.focusing = false;
        },
      };
      if (!valid(session) || ui.disposed || !position(session)) {
        closeSession(session);
        return false;
      }
      ui.iframeElement.classList.add("browser-toolbox-smart-selection-loading");
      const focus = trigger === "keyboard" || trigger === "panel";
      const shown = await Promise.race([
        ui.show({
          name: "activate",
          interactionId: session.selectionId,
          raw: snapshot.text,
          incognito: session.identity.incognito,
          sensitive: session.sensitive,
          searchAvailable: info.searchAvailable === true,
          localSearchAvailable: session.localSearchAvailable === true,
          localSearchMode: session.localSearchMode,
          clipAvailable: session.clipAvailable,
          diffAvailable: session.diffAvailable,
          hasOriginal: Boolean(session.markId),
          focus,
          language: settings.general?.language || "auto",
          theme: settings.general?.theme,
        }, { focus }),
        session.cancelled,
      ]);
      const bounds = ui.iframeElement.getBoundingClientRect();
      if (
        !shown || !valid(session) || getComputedStyle(ui.iframeElement).display === "none" ||
        bounds.width <= 0 || bounds.height <= 0
      ) {
        closeSession(session);
        return false;
      }
      return true;
    } catch (_) {
      closeSession(session);
      return false;
    }
  }
  function close() {
    closeSession(active);
    cancelDrag();
    cancelPanel();
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (
      message?.handler !== "browserToolbox.openSmartSelection" ||
      sender?.id !== chrome.runtime.id ||
      message.trigger !== "contextMenu"
    ) return false;
    if (message.selectionTooLarge === true) {
      notify("smartSelectionStatusTooLarge");
      respond({ ok: false });
      return false;
    }
    open({ trigger: "contextMenu", selectionText: message.selectionText }).then((ok) =>
      respond({ ok })
    ).catch(() => respond({ ok: false }));
    return true;
  });
  globalThis.BrowserToolboxSmartSelection = Object.freeze({
    captureDrag,
    cancelDrag,
    moveDrag,
    finishDrag,
    capturePanel,
    cancelPanel,
    beforePanelFocus,
    afterPanelFocus,
    open,
    close,
  });

  // 子帧无法建立划词会话。顶层预渲染页激活后仍需这些监听。
  if (globalThis.top !== globalThis) return;
  document.addEventListener("pointerdown", (event) => {
    if (!event.isTrusted) return;
    if (active) closeSession(active);
    if (drag) cancelDrag();
  }, true);
  document.addEventListener("compositionstart", () => {
    composing = true;
  }, true);
  document.addEventListener("compositionend", () => {
    composing = false;
  }, true);
  window.addEventListener("keydown", (event) => {
    if (event.isTrusted && drag) cancelDrag();
    if (
      !event.isTrusted || event.isComposing || composing || event.keyCode === 229 ||
      event.key !== "Escape" || !active || focusedComponent(active)
    ) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    closeSession(active);
  }, true);
  document.addEventListener("selectionchange", () => {
    const session = active;
    if (session) {
      queueMicrotask(() => {
        if (active !== session) return;
        if (
          inBackgroundHandoff(session)
            ? !localHandoffValid(session, false)
            : !valid(session, { focus: false })
        ) {
          closeSession(session);
        }
      });
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      cancelDrag();
      cancelPanel();
      if (active && !concealHandoff(active)) closeSession(active);
    } else if (active?.localHandoff?.hidden) {
      // 用户返回原页表示目标切换已被打断，不复用旧授权或抢回焦点。
      closeSession(active);
      notifyLocalUnknown();
    } else if (pendingLocalNotice) {
      notifyLocalUnknown();
    }
  });
  window.addEventListener("pagehide", () => {
    releaseOriginal?.();
    close();
  });
  window.addEventListener("focus", () => {
    if (pendingLocalNotice) notifyLocalUnknown();
  });
  window.addEventListener("blur", () => {
    const session = active;
    setTimeout(() => {
      if (!document.hasFocus()) {
        cancelDrag();
        cancelPanel();
      }
      if (session && active === session && !document.hasFocus()) {
        if (!concealHandoff(session)) closeSession(session);
      }
    }, 0);
  });
  for (const type of ["scroll", "resize"]) {
    window.addEventListener(type, () => {
      if (active?.ui?.showing) position(active);
    }, true);
  }
  settingsClient?.addEventListener?.((settings) => {
    if (
      drag && (!settingsAllow(settings, "drag") || settings.effectiveModules?.superDrag === false ||
        settings.superDrag?.enabled === false)
    ) cancelDrag();
    if (panel && !settingsAllow(settings, "panel")) cancelPanel();
    if (releaseOriginal && !settingsAllow(settings)) releaseOriginal();
    if (active && !settingsAllow(settings, active.trigger)) close();
    else if (active && !localSearchAllowed(settings)) {
      const session = active;
      if (session.localHandoff && !session.localHandoff.finished) {
        cancelLocalHandoff(session);
        if (session.localHandoff.hidden) {
          closeSession(session);
          return;
        }
        if (!valid(session)) {
          closeSession(session);
          return;
        }
        session.actionVersion++;
        session.busy = false;
        deny(session, "localSearch");
      }
      updateLocalCapability(session, null);
    }
  }, { readonly: true });
})();
