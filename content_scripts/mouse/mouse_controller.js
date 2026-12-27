// 鼠标输入总控制器。它只识别输入并生成 Invocation，不直接调用 tabs/windows API。
(function () {
  const invocationApi = globalThis.BrowserToolboxCommandInvocation;
  const protocol = globalThis.BrowserToolboxMessageProtocol;
  const repository = globalThis.BrowserToolboxSettingsRepositoryInstance;
  const runtimeSettings = globalThis.BrowserToolboxSettingsRuntimeClientInstance;
  const recognizer = globalThis.BrowserToolboxGestureRecognizer;
  const NATIVE_MENU_RETRY_MS = 400;
  const NATIVE_MENU_RETRY_DISTANCE_PX = 10;
  const NATIVE_MENU_CLICK_MAX_MS = 320;
  const NATIVE_MENU_CLICK_MAX_MOVE_PX = 6;
  const UNRECOGNIZED_HUD_MS = 1200;
  const MENU_HINT_MS = 2400;
  const retryHintDocuments = new WeakSet();
  const SMART_LINK_CONTEXT_MS = 10000;

  function trusted(event) {
    return globalThis.isUnitTests || event.isTrusted === true;
  }

  function editorInput(event) {
    const isEditor = globalThis.BrowserToolboxDragContextClassifier?.isEditorTarget;
    if (!isEditor) return false;
    const path = event.composedPath?.();
    return path?.length ? path.some(isEditor) : isEditor(event.target);
  }

  function localizedMessage(key, fallback) {
    const i18n = globalThis.BrowserToolboxI18n;
    return i18n?.hasMessage?.(key) ? i18n.message(key) : fallback;
  }

  function commandHudLabel(binding) {
    const commandName = binding?.commandName;
    if (typeof commandName !== "string" || commandName.length === 0) return "";
    const key = commandName === "reload" && binding.options?.hard === true
      ? "command_reloadHard"
      : `command_${commandName.replaceAll(".", "_")}`;
    return localizedMessage(key, commandName);
  }

  function pageContext(extra = {}) {
    return Object.assign({
      pageUrl: globalThis.location?.href || "",
      topFrame: globalThis.window?.top === globalThis.window,
    }, extra);
  }

  class MouseController {
    constructor(doc = globalThis.document) {
      this.document = doc;
      this.gesture = null;
      this.gestureRequestId = null;
      this.drag = null;
      this.settings = null;
      this.overlay = null;
      this.hudGeneration = 0;
      this.unrecognizedTimer = null;
      this.guard = null;
      this.wheel = null;
      this.rocker = null;
      this.bridge = null;
      this.cursor = null;
      this.settingsListener = null;
      this.nativeDragTarget = null;
      this.nativeDragAttribute = null;
      this.gestureTimeoutId = null;
      this.lastGestureMatch = null;
      this.lastDragMatch = null;
      this.pendingDragPointerDown = null;
      this.pendingDragMouseDown = null;
      this.inputPointerDown = null;
      this.inputMouseDown = null;
      this.pageOwnsInput = false;
      this.smartSelectionDragCaptured = false;
      this.captureElement = null;
      this.capturePointerId = null;
      this.renderFrameId = null;
      this.pendingRender = null;
      this.pageshowListener = () => {
        if (!this.initialized || this.listeners.length === 0) this.init();
      };
      this.suppressClickUntil = 0;
      this.skipNextRockerRightDown = false;
      this.listeners = [];
      this.initialized = false;
      this.initializing = false;
      this.settingsReady = false;
      this.settingsLoadPromise = null;
      this.smartLinkContext = null;
      this.smartLinkTimer = null;
      globalThis.addEventListener?.("pageshow", this.pageshowListener, true);
    }

    async init() {
      const currentDocument = globalThis.document;
      if (this.initializing) return;
      if (
        this.initialized && this.document === currentDocument && this.listeners.length > 0
      ) return;
      if (this.initialized) this.destroy();
      this.document = currentDocument;
      if ((!repository && !runtimeSettings) || !this.document?.addEventListener) return;
      this.initializing = true;
      this.initialized = true;
      this.settingsReady = false;
      try {
        // 先用同步可得的默认快照挂载监听器，再等待 Service Worker 返回完整设置。
        // 冷启动期间浏览器仍会派发首个 pointerdown/contextmenu，不能让异步配置读取挡住输入层。
        this.settings = this.bootstrapSettings();
        if (!this.settings) {
          this.initialized = false;
          return;
        }
        this.overlay = new globalThis.BrowserToolboxGestureOverlay(this.document);
        this.overlay.setTheme?.(this.settings?.general?.theme);
        this.guard = new globalThis.BrowserToolboxContextMenuGuard();
        this.wheel = new globalThis.BrowserToolboxWheelGestureController();
        this.rocker = new globalThis.BrowserToolboxRockerGestureController();
        this.cursor = new globalThis.BrowserToolboxCursorController(this.document);
        this.installListeners();
        this.settingsListener = (settings) => {
          this.settings = settings;
          if (!this.showCommandHud() || !this.effective("mouse")) this.clearUnrecognizedHud();
          if (!this.smartLinkContextEnabled()) this.clearSmartLinkContext();
          this.overlay?.setTheme?.(this.settings?.general?.theme);
          this.drag?.updateSettings(this.settings.superDrag);
          if (!this.effective("mouse") && this.gesture) this.cancelAll("settings-disabled");
          if (this.drag && !this.effective("superDrag")) this.cancelSuperDrag();
          if (this.smartSelectionDragCaptured && !this.smartSelectionEnabled()) {
            globalThis.BrowserToolboxSmartSelection?.cancelDrag();
            this.smartSelectionDragCaptured = false;
          }
          this.applyCursor().catch(() => {});
        };
        if (runtimeSettings) runtimeSettings.addEventListener(this.settingsListener, { readonly: true });
        else repository.addEventListener(this.settingsListener);
        this.settingsLoadPromise = this.refreshSettings();
        await this.settingsLoadPromise.catch(() => {});
        this.settingsReady = true;
        this.applyCursor();
      } finally {
        this.settingsReady = true;
        this.initializing = false;
      }
    }

    bootstrapSettings() {
      const url = globalThis.location?.href || "";
      try {
        const settings = runtimeSettings?.getSettings?.({ readonly: true });
        if (settings) return settings;
      } catch (_) {
        // 运行时客户端尚未准备好时继续尝试本地缓存。
      }
      try {
        const settings = repository?.getEffectiveSettings?.(url);
        if (settings) return settings;
      } catch (_) {
        // 本地仓库读取失败时交给异步刷新流程处理。
      }
      return null;
    }

    async refreshSettings() {
      const url = globalThis.location?.href || "";
      if (runtimeSettings) this.settings = await runtimeSettings.ensureLoaded(url, { readonly: true });
      else if (repository) {
        await repository.ensureLoaded();
        this.settings = repository.getEffectiveSettings(url);
      }
      this.drag?.updateSettings(this.settings?.superDrag);
      this.overlay?.setTheme?.(this.settings?.general?.theme);
      return this.settings;
    }

    isExtensionContextValid() {
      const runtime = globalThis.chrome?.runtime;
      if (!runtime) return true;
      if (typeof runtime.id === "string" && runtime.id.length > 0) return true;
      // 单元测试的 chrome.runtime 桩默认不含 id 属性；仅在真实运行态或测试显式置空 id 时视为失联。
      if (globalThis.isUnitTests && !Object.hasOwn(runtime, "id")) return true;
      return false;
    }

    teardownIfContextInvalidated() {
      if (this.isExtensionContextValid()) return false;
      // 扩展更新、禁用或卸载后旧内容脚本已成孤儿：立即卸载全部监听器，避免继续画轨迹却无法执行或误吞右键。
      this.destroy();
      return true;
    }

    effective(moduleName) {
      return this.isExtensionContextValid() &&
        globalThis.BrowserToolboxRuntimeHostInstance?.maintenancePaused !== true &&
        this.settings?.effectiveModules?.[moduleName] !== false &&
        this.settings?.general?.enabled !== false;
    }

    smartSelectionEnabled() {
      return this.effective("smartSelection") && this.settings?.tools?.enabled !== false &&
        this.settings?.tools?.smartSelection?.enabled !== false;
    }

    smartLinkContextEnabled() {
      return this.settingsReady && this.effective("enabled") &&
        this.settings?.tools?.enabled === true &&
        this.settings?.tools?.contextMenu?.enabled === true;
    }

    clearSmartLinkContext() {
      this.smartLinkContext = null;
      if (this.smartLinkTimer != null) clearTimeout(this.smartLinkTimer);
      this.smartLinkTimer = null;
    }

    captureSmartLinkContext(event) {
      if (!trusted(event) || event.button !== 2 || event.defaultPrevented ||
        !this.smartLinkContextEnabled() || this.document?.visibilityState !== "visible" ||
        globalThis.window?.top !== globalThis.window) return;
      const target = event.target;
      if (!target) return;
      const path = typeof event.composedPath === "function" ? event.composedPath() : [target];
      const protectedSelector = "form, input, textarea, select, option, button, [contenteditable], " +
        "[inert], [hidden], [aria-hidden='true' i], [role='textbox' i], [role='searchbox' i], " +
        ".vimium-reset, .monaco-editor, .CodeMirror, .ace_editor, .cm-editor, img, picture, svg, canvas";
      // 路径可能跨过 shadow root；只检查 target.closest 会漏掉宿主和外层表单。
      for (const node of [target, ...path]) {
        if (node?.isContentEditable || node?.matches?.(protectedSelector) ||
          node?.closest?.(protectedSelector)) return;
        if (node?.nodeType === 1) {
          const style = this.document.defaultView?.getComputedStyle?.(node);
          if (style && (style.display === "none" || style.visibility === "hidden" ||
            style.visibility === "collapse" || style.contentVisibility === "hidden" ||
            style.opacity !== "" && Number(style.opacity) === 0)) return;
        }
      }
      const anchor = path.find((node) => node?.tagName?.toLowerCase() === "a" && node.href) ||
        target.closest?.("a[href]");
      if (!anchor || anchor.isConnected === false || !anchor.getClientRects?.().length) return;
      const style = this.document.defaultView?.getComputedStyle?.(anchor);
      if (style && (style.display === "none" || style.visibility !== "visible" || style.opacity === "0")) return;
      const raw = typeof anchor.innerText === "string" ? anchor.innerText : "";
      if (!raw || raw.length > 300 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(raw)) return;
      const title = raw.replace(/\s+/gu, " ").trim();
      const url = anchor.href;
      if (!title || /(?:https?:\/\/|www\.)/iu.test(title) || title === url ||
        /^[^\s/]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/iu.test(title)) return;
      const pageUrl = this.document.location?.href;
      if (typeof pageUrl !== "string" || typeof url !== "string") return;
      this.smartLinkContext = { title, url, pageUrl, expires: Date.now() + SMART_LINK_CONTEXT_MS };
      this.smartLinkTimer = setTimeout(() => this.clearSmartLinkContext(), SMART_LINK_CONTEXT_MS);
    }

    consumeSmartLinkContext(url) {
      const candidate = this.smartLinkContext;
      this.clearSmartLinkContext();
      if (!candidate || !this.smartLinkContextEnabled() || Date.now() >= candidate.expires ||
        candidate.pageUrl !== this.document.location?.href || candidate.url !== url ||
        this.document.visibilityState !== "visible" || globalThis.window?.top !== globalThis.window) return null;
      return { title: candidate.title };
    }

    async waitForSettings() {
      if (!this.settingsReady && this.settingsLoadPromise) {
        await this.settingsLoadPromise.catch(() => {});
      }
      return this.settings;
    }

    showCommandHud() {
      return this.settings?.general?.showHud !== false &&
        this.settings?.mouse?.showCommandHud !== false;
    }

    clearUnrecognizedHud() {
      // 即使提示还在等待桥接结果，也让旧手势失去显示资格。
      this.hudGeneration++;
      if (this.unrecognizedTimer == null) return;
      clearTimeout(this.unrecognizedTimer);
      this.unrecognizedTimer = null;
      this.overlay?.hide();
    }

    showBriefHud(generation, message, duration = UNRECOGNIZED_HUD_MS) {
      if (
        generation !== this.hudGeneration || this.gesture || this.drag ||
        !this.showCommandHud() || !this.effective("mouse")
      ) return false;
      // 抬手已清空轨迹和取消目标，计时器只管理这次文字提示。
      this.overlay.setHud(message, true);
      this.unrecognizedTimer = setTimeout(() => {
        if (generation === this.hudGeneration) this.clearUnrecognizedHud();
      }, duration);
      return true;
    }

    showUnrecognizedHud(generation) {
      this.showBriefHud(
        generation,
        globalThis.BrowserToolboxI18n?.message?.("gestureUnrecognized") || "Gesture not recognized",
      );
    }

    showNativeMenuRetryHint() {
      if (retryHintDocuments.has(this.document)) return;
      const message = localizedMessage("mouseNativeMenuRetryHint", "Right-click twice quickly for the browser menu.");
      if (this.showBriefHud(this.hudGeneration, message, MENU_HINT_MS)) retryHintDocuments.add(this.document);
    }

    updateGestureFeedback(
      result,
      point,
      cancelHovered = this.overlay?.isCancelPoint(point) === true,
    ) {
      const match = recognizer.find(result.pattern, this.settings.mouse.bindings);
      if (match.exact) {
        this.lastGestureMatch = {
          pattern: match.pattern.slice(),
          binding: match.exact,
        };
      }
      this.overlay?.setCancelHover(cancelHovered);
      if (this.showCommandHud() && match.pattern.length > 0) {
        const displayMatch = cancelHovered && this.lastGestureMatch
          ? this.lastGestureMatch
          : { pattern: match.pattern, binding: match.exact };
        this.overlay.setGesture(
          displayMatch.pattern,
          commandHudLabel(displayMatch.binding),
          {
            cancelLabel: localizedMessage("cancel", "Cancel"),
            cancelHovered,
          },
        );
      }
      return { cancelHovered, match };
    }

    updateDragFeedback(result, point) {
      const match = recognizer.find(
        result.pattern,
        this.drag.settings?.bindings,
        this.drag.context?.type,
      );
      const cancelHovered = this.overlay?.isCancelPoint(point) === true;
      if (match.exact) {
        this.lastDragMatch = { pattern: match.pattern.slice(), binding: match.exact };
      }
      this.overlay?.setCancelHover(cancelHovered);
      if (this.showCommandHud() && match.pattern.length > 0) {
        const displayMatch = cancelHovered && this.lastDragMatch
          ? this.lastDragMatch
          : { pattern: match.pattern, binding: match.exact };
        this.overlay.setGesture(displayMatch.pattern, commandHudLabel(displayMatch.binding), {
          cancelLabel: localizedMessage("cancel", "Cancel"),
          cancelHovered,
        });
      }
    }

    captureGesturePointer(event) {
      if (this.captureElement || !Number.isInteger(event?.pointerId)) return;
      const target = typeof event.target?.setPointerCapture === "function"
        ? event.target
        : this.document?.documentElement;
      if (typeof target?.setPointerCapture !== "function") return;
      try {
        target.setPointerCapture(event.pointerId);
        this.captureElement = target;
        this.capturePointerId = event.pointerId;
      } catch (_) {
        // 合成事件或已脱离文档的节点不支持指针捕获时降级为普通文档监听。
        this.captureElement = null;
        this.capturePointerId = null;
      }
    }

    releaseGesturePointer() {
      const element = this.captureElement;
      const pointerId = this.capturePointerId;
      this.captureElement = null;
      this.capturePointerId = null;
      if (element == null || pointerId == null) return;
      try {
        if (element.hasPointerCapture?.(pointerId)) {
          element.releasePointerCapture(pointerId);
        }
      } catch (_) {
        // 节点已卸载或指针已释放时静默忽略。
      }
    }

    activateGestureFeedback(event, result) {
      this.captureGesturePointer(event);
      if (
        this.gestureButton() === 0 &&
        !event?.target?.closest?.("input, textarea, [contenteditable]") &&
        !globalThis.DomUtils?.isEditable?.(event?.target)
      ) {
        // 左键手势越过激活阈值后清除按下瞬间产生的非编辑选区，避免后续手势误触原生拖拽。
        const selection = this.document.defaultView?.getSelection?.();
        if (selection && !selection.isCollapsed) selection.removeAllRanges();
      }
      if (this.settings.mouse.suppressContextMenuAfterActivation !== false) {
        this.guard.activate();
      }
      // 进入 ACTIVE 后才展示取消圆圈与轨迹层，避免普通右键点击或双击菜单闪现取消按钮。
      this.overlay.showCancel({ label: localizedMessage("cancel", "Cancel") });
      if (this.settings.mouse.showTrail) {
        this.overlay.show();
        if (result.points?.length) this.overlay.draw(result.points);
      }
    }

    scheduleGestureRender(result, point) {
      this.pendingRender = { result, point };
      if (typeof globalThis.requestAnimationFrame !== "function") {
        this.flushGestureRender();
        return;
      }
      if (this.renderFrameId != null) return;
      this.renderFrameId = globalThis.requestAnimationFrame(() => {
        this.renderFrameId = null;
        this.flushGestureRender();
      });
    }

    cancelPendingGestureRender() {
      if (this.renderFrameId != null) {
        globalThis.cancelAnimationFrame?.(this.renderFrameId);
        this.renderFrameId = null;
      }
      this.pendingRender = null;
    }

    flushGestureRender() {
      const pending = this.pendingRender;
      this.pendingRender = null;
      if (!pending || !this.gesture?.isActive()) return;
      const { result, point } = pending;
      // 先读取取消按钮命中状态再更新 HUD，避免同帧读写交错引发强制同步回流。
      const cancelHovered = this.overlay?.isCancelPoint(point) === true;
      if (this.settings?.mouse?.showTrail) this.overlay.draw(result.points);
      this.updateGestureFeedback(result, point, cancelHovered);
    }

    cancelFromTarget(event) {
      this.clearGestureTimeout();
      this.cancelPendingGestureRender();
      this.releaseGesturePointer();
      event.preventDefault();
      event.stopPropagation();
      this.gesture?.cancel("cancel-target");
      this.bridge?.cancel();
      this.bridge = null;
      this.gesture = null;
      this.gestureRequestId = null;
      this.lastGestureMatch = null;
      if (
        event.button === 2 &&
        this.settings.mouse.suppressContextMenuAfterActivation !== false
      ) {
        // 进入取消目标代表本次输入已经被手势层接管；抬键后的 contextmenu 仍需一次性拦截。
        this.guard.activate();
        this.guard.armForContextMenu();
        this.guard.deactivate();
      } else {
        this.guard.reset();
      }
      this.overlay.hide();
    }

    gestureButton() {
      const button = this.settings?.mouse?.triggerButton;
      return Number.isInteger(button) && [0, 1, 2].includes(button) ? button : 2;
    }

    installListeners() {
      const capture = { capture: true, passive: false };
      this.listen("pointerdown", (event) => this.onPointerDown(event), capture);
      this.listen("mousedown", (event) => this.onMouseDown(event), capture);
      const bubbleTarget = this.document.defaultView?.addEventListener
        ? this.document.defaultView
        : this.document;
      const bubble = { capture: false, passive: false };
      const onPointerDownBubble = (event) => this.onPointerDownBubble(event);
      const onMouseDownBubble = (event) => this.onMouseDownBubble(event);
      bubbleTarget.addEventListener("pointerdown", onPointerDownBubble, bubble);
      bubbleTarget.addEventListener("mousedown", onMouseDownBubble, bubble);
      this.listeners.push(() => {
        bubbleTarget.removeEventListener("pointerdown", onPointerDownBubble, bubble);
        bubbleTarget.removeEventListener("mousedown", onMouseDownBubble, bubble);
      });
      this.listen("pointermove", (event) => this.onPointerMove(event), capture);
      this.listen("pointerup", (event) => this.onPointerUp(event), capture);
      this.listen("mouseup", (event) => this.onMouseUp(event), capture);
      this.listen("pointercancel", (event) => this.onPointerCancel(event), capture);
      this.listen("dragstart", (event) => this.onDragStart(event), capture);
      this.listen("selectstart", (event) => {
        if (this.gesture?.isActive() && this.gestureButton() === 0 ||
            trusted(event) && this.shouldBlockSmartDragSelection()) {
          event.preventDefault();
        }
      }, capture);
      this.listen("click", (event) => this.onClick(event), capture);
      this.listen("contextmenu", (event) => this.onContextMenu(event), capture);
      this.listen("wheel", (event) => this.onWheel(event), { capture: true, passive: false });
      this.listen("keydown", (event) => this.onKeyDown(event), capture);
      const blurTarget = this.document.defaultView;
      if (blurTarget?.addEventListener) {
        const onPageHide = () => {
          this.clearSmartLinkContext();
          this.clearUnrecognizedHud();
        };
        blurTarget.addEventListener("pagehide", onPageHide, true);
        this.listeners.push(() => blurTarget.removeEventListener("pagehide", onPageHide, true));
        const onWindowBlur = () => {
          // Chrome 在超级拖拽起始阶段可能短暂触发页面失焦，保留已分类的拖拽会话。
          if (this.drag) return;
          this.cancelAll("blur");
        };
        blurTarget.addEventListener("blur", onWindowBlur, false);
        this.listeners.push(() => blurTarget.removeEventListener("blur", onWindowBlur, false));
      } else {
        this.listen("blur", (event) => {
          if (this.drag) return;
          if (
            event?.target &&
            event.target !== this.document &&
            event.target !== this.document.defaultView &&
            event.target !== globalThis
          ) return;
          this.cancelAll("blur");
        }, { capture: true, passive: true });
      }
      this.listen("visibilitychange", () => {
        if (this.document.visibilityState !== "visible") this.cancelAll("hidden");
      }, { capture: true, passive: true });
    }

    listen(name, listener, options) {
      this.document.addEventListener(name, listener, options);
      this.listeners.push(() => this.document.removeEventListener(name, listener, options));
    }

    shouldBlockSmartDragSelection() {
      if (!this.drag?.active || !this.smartSelectionDragCaptured || !this.smartSelectionEnabled() ||
          this.drag.context?.type !== "SELECTED_TEXT") return false;
      const session = this.drag.session;
      const points = session?.sampler?.getPoints?.() || [];
      const last = points.at(-1);
      if (!last || this.overlay?.isCancelPoint(last) === true) return false;
      let pattern = session.lastPattern || [];
      if (!pattern.length && points.length > 1) {
        const first = points[0];
        const direction = globalThis.BrowserToolboxDirectionQuantizer?.quantize(
          last.x - first.x, last.y - first.y, this.drag.settings?.directionMode,
        );
        pattern = direction ? [direction] : [];
      }
      return pattern.length === 1 && pattern[0] === "U" &&
        recognizer.find(pattern, this.drag.settings?.bindings, "SELECTED_TEXT").exact?.commandName ===
          "BrowserToolbox.smartSelectionFromDrag";
    }

    yieldToPage(event, checkEditor = false) {
      // 页面可能在捕获之后取消按下并截断冒泡。下一次输入仍须复查原事件。
      if (this.pageOwnsInput) return true;
      if (!event.defaultPrevented && !this.inputPointerDown?.defaultPrevented &&
          !this.inputMouseDown?.defaultPrevented && !(checkEditor && editorInput(event))) return false;
      if (this.gesture || this.drag) {
        this.cancelAll("page-input");
      } else {
        this.inputPointerDown = null;
        this.inputMouseDown = null;
        this.skipNextRockerRightDown = false;
        this.guard?.reset();
        this.rocker?.cancel();
        this.wheel?.reset();
      }
      this.pageOwnsInput = !!event.buttons;
      return true;
    }

    onPointerDown(event) {
      if (this.teardownIfContextInvalidated()) return;
      if (!trusted(event) || event.pointerType && event.pointerType !== "mouse") return;
      this.clearUnrecognizedHud();
      this.clearSmartLinkContext();
      this.skipNextRockerRightDown = false;
      if (this.gesture?.isActive() || this.drag?.active) {
        if (event.defaultPrevented) return;
      } else {
        this.pageOwnsInput = false;
        this.inputPointerDown = null;
        this.inputMouseDown = null;
        if (this.yieldToPage(event, true)) return;
        this.inputPointerDown = event;
      }
      if (!this.gesture) {
        // 上一次已完成轨迹可能等待浏览器补发 contextmenu；新的鼠标输入开始时丢弃过期的一次性保护。
        this.guard?.clearPending();
      }
      const gestureButton = this.gestureButton();
      const isRightGesture = event.button === 2 && gestureButton === 2;
      const capturesEarlyContextMenu = isRightGesture &&
        this.settings.mouse.suppressContextMenuAfterActivation !== false;
      if (
        capturesEarlyContextMenu &&
        this.guard?.consumeNativeMenuRetry(
          { x: event.clientX, y: event.clientY },
          NATIVE_MENU_RETRY_DISTANCE_PX,
        )
      ) {
        // 第一次轻点已经证明用户没有画轨迹；近距离双击右键的第二次输入直接交给浏览器，
        // 同时跳过紧随其后的右键 mousedown 摇杆追踪，避免原生菜单吞掉 mouseup 后残留按住态。
        this.rocker?.cancel();
        this.skipNextRockerRightDown = true;
        this.inputPointerDown = null;
        return;
      }
      if (!isRightGesture) this.guard?.clearNativeMenuRetry();
      if (
        this.gesture?.isActive() &&
        (event.button === gestureButton || event.button === 0 || event.button === 2)
      ) {
        // ACTIVE 轨迹已经接管输入，避免第二个鼠标键再启动超级拖拽或其他组合。
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.button === gestureButton && this.effective("mouse")) {
        this.clearGestureTimeout();
        this.cancelPendingGestureRender();
        this.releaseGesturePointer();
        this.gesture = new globalThis.BrowserToolboxGestureSession(this.settings.mouse);
        this.gesture.start({ x: event.clientX, y: event.clientY }, event.timeStamp || Date.now());
        this.lastGestureMatch = null;
        // 候选阶段只建立菜单保护和桥接，不闪现取消目标，避免轻点/双击右键弹出菜单时出现视觉闪烁。
        if (capturesEarlyContextMenu) this.guard?.startPendingGesture();
        this.bridge = new globalThis.BrowserToolboxFrameGestureBridge();
        const invocation = invocationApi.createInvocation(
          "__gesture__",
          {},
          { type: "mouseGesture" },
          pageContext(),
          1,
        );
        this.gestureRequestId = invocation.requestId;
        this.bridge.start(invocation.requestId);
        this.scheduleGestureTimeout();
        return;
      }
      if (event.button === 0 && gestureButton !== 0 && this.effective("superDrag")) {
        globalThis.BrowserToolboxSmartSelection?.cancelDrag();
        this.smartSelectionDragCaptured = false;
        const selection = globalThis.BrowserToolboxDragContextClassifier.selectedTextAtTarget(
          this.document.defaultView?.getSelection?.(),
          event.target,
          event.composedPath?.(),
          { x: event.clientX, y: event.clientY },
        );
        this.lastDragMatch = null;
        this.pendingDragPointerDown = null;
        this.pendingDragMouseDown = null;
        this.drag = new globalThis.BrowserToolboxSuperDragController(this.settings.superDrag);
        if (!this.drag.pointerDown(event, selection, event.dataTransfer, this.cursor?.style)) {
          this.drag = null;
        } else {
          const needsSelection = this.drag.context?.type === "SELECTED_TEXT" &&
            this.smartSelectionEnabled() && this.settings?.superDrag?.bindings?.some((binding) =>
              binding.enabled !== false && binding.context === "SELECTED_TEXT" &&
              binding.commandName === "BrowserToolbox.smartSelectionFromDrag"
            );
          if (needsSelection) {
            this.smartSelectionDragCaptured =
              globalThis.BrowserToolboxSmartSelection?.captureDrag(event) === true;
            // 部分文档不支持划词，其他方向的已有超级拖拽仍可继续。
          }
          // 捕获阶段只进入超级拖拽候选态并保留事件传播，让页面自带的放大图片平移处理器优先声明接管。
          this.pendingDragPointerDown = event;
          this.suppressNativeDrag(event.target, this.drag.context?.type);
        }
      }
    }

    pageClaimedPointer(event) {
      if (!event) return false;
      if (event.defaultPrevented) return true;
      if (!Number.isInteger(event.pointerId)) return false;
      const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
      return path.some((node) =>
        node !== this.captureElement &&
        typeof node?.hasPointerCapture === "function" &&
        node.hasPointerCapture(event.pointerId)
      );
    }

    cancelSuperDrag() {
      globalThis.BrowserToolboxSmartSelection?.cancelDrag();
      this.smartSelectionDragCaptured = false;
      this.drag?.cancel();
      this.restoreNativeDrag();
      this.drag = null;
      this.lastDragMatch = null;
      this.pendingDragPointerDown = null;
      this.pendingDragMouseDown = null;
      if (!this.gesture) this.overlay?.hide();
    }

    onPointerDownBubble(event) {
      if (this.inputPointerDown === event && this.yieldToPage(event)) return;
      if (!trusted(event) || event.button !== 0 || !this.drag || this.drag.active) return;
      if (this.pendingDragPointerDown !== event) return;
      this.pendingDragPointerDown = null;
      if (this.pageClaimedPointer(event)) {
        // 页面在 pointerdown 阶段声明了自定义拖动或指针捕获，放弃超级拖拽候选态。
        this.cancelSuperDrag();
      }
    }

    onMouseDown(event) {
      if (this.teardownIfContextInvalidated()) return;
      if (!trusted(event)) return;
      if (this.gesture?.isActive() || this.drag?.active) {
        if (event.defaultPrevented) return;
      } else {
        if (this.yieldToPage(event, true)) return;
        this.inputMouseDown = event;
      }
      if (this.drag && !this.drag.active && event.button === 0) {
        if (this.pageClaimedPointer(this.pendingDragPointerDown)) {
          this.cancelSuperDrag();
        } else {
          this.pendingDragPointerDown = null;
          this.pendingDragMouseDown = event;
        }
      }
      if (this.skipNextRockerRightDown && event.button === 2) {
        // 本次右键已在 pointerdown 阶段放行给原生菜单，不能再写入摇杆按住态。
        this.skipNextRockerRightDown = false;
        this.inputMouseDown = null;
        return;
      }
      const gestureButton = this.gestureButton();
      if (
        this.gesture?.isActive() &&
        (event.button === gestureButton || event.button === 0 || event.button === 2)
      ) {
        // ACTIVE 轨迹已经接管输入；此时第二个鼠标键不能再触发摇杆组合。
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!this.effective("rocker")) return;
      const sequence = this.rocker.pointerDown(event.button, event.buttons);
      if (!sequence) return;
      const binding = this.settings.rocker.bindings.find((item) =>
        item.enabled !== false && item.sequence === sequence
      );
      if (!binding) return;
      event.preventDefault();
      event.stopPropagation();
      this.dispatchBinding(
        binding,
        "rocker",
        pageContext({ pointer: { x: event.clientX, y: event.clientY } }),
      );
      this.cancelAll("rocker", { preserveRocker: true });
    }

    onMouseDownBubble(event) {
      if (this.inputMouseDown === event && this.yieldToPage(event)) return;
      if (!trusted(event) || event.button !== 0 || !this.drag || this.drag.active) return;
      if (this.pendingDragMouseDown !== event) return;
      this.pendingDragMouseDown = null;
      if (event.defaultPrevented) {
        // 页面在 mousedown 阶段阻止默认行为（如放大图片拖拽平移），立即退让给页面。
        this.cancelSuperDrag();
        return;
      }
      if (this.drag.context?.type === "IMAGE") {
        // 页面未接管该图片的 mousedown；冒泡阶段再阻止默认行为，避免 Chrome 启动原生图片拖拽或选区。
        this.inputMouseDown = null;
        event.preventDefault();
      }
    }

    onPointerMove(event) {
      if (this.teardownIfContextInvalidated()) return;
      if (!trusted(event)) return;
      if (!this.gesture && !this.drag && !this.inputPointerDown && !this.inputMouseDown &&
          !event.buttons) return;
      if (this.yieldToPage(event)) return;
      // 首次移动已确认按下结果，后续轨迹不再持有起点事件和页面节点。
      this.inputPointerDown = null;
      this.inputMouseDown = null;
      if (this.gesture) {
        const rawEvents = typeof event.getCoalescedEvents === "function"
          ? event.getCoalescedEvents()
          : null;
        const samples = rawEvents && rawEvents.length > 0 ? rawEvents : [event];
        let result;
        if (typeof this.gesture.moveBatch === "function") {
          result = this.gesture.moveBatch(
            samples.map((sample) => ({
              x: sample.clientX,
              y: sample.clientY,
              t: sample.timeStamp || event.timeStamp || Date.now(),
            })),
            event.timeStamp || Date.now(),
          );
        } else {
          let activatedInBatch = false;
          for (const sample of samples) {
            result = this.gesture.move(
              { x: sample.clientX, y: sample.clientY },
              sample.timeStamp || event.timeStamp || Date.now(),
            );
            if (result.activated) activatedInBatch = true;
          }
          if (activatedInBatch && result) result.activated = true;
        }
        if (result.activated) {
          this.activateGestureFeedback(event, result);
          event.preventDefault();
          event.stopPropagation();
        }
        if (this.gesture.isActive()) {
          event.preventDefault();
          event.stopPropagation();
          this.bridge?.update(result.pattern.at(-1));
          // 高频指针事件合帧渲染，避免同帧重复绘制与强制回流。
          this.scheduleGestureRender(result, { x: event.clientX, y: event.clientY });
        }
      }
      if (this.drag) {
        if (
          this.pageClaimedPointer(this.pendingDragPointerDown) ||
          this.pendingDragMouseDown?.defaultPrevented
        ) {
          this.cancelSuperDrag();
        } else {
          this.pendingDragPointerDown = null;
          this.pendingDragMouseDown = null;
        }
      }
      if (this.drag) {
        if (this.smartSelectionDragCaptured) {
          if (globalThis.BrowserToolboxSmartSelection?.moveDrag(event) !== true) {
            this.smartSelectionDragCaptured = false;
          }
        }
        const result = this.drag.pointerMove(event);
        if (this.drag.active) {
          event.preventDefault();
          event.stopPropagation();
          if (result.activated) {
            this.overlay.showCancel({ label: localizedMessage("cancel", "Cancel") });
          }
          this.overlay.show();
          this.overlay.draw(result.points);
          this.updateDragFeedback(result, { x: event.clientX, y: event.clientY });
        }
      }
    }

    async onPointerUp(event) {
      if (this.teardownIfContextInvalidated()) return;
      if (!trusted(event)) return;
      const yielded = this.yieldToPage(event);
      this.inputPointerDown = null;
      this.inputMouseDown = null;
      this.pageOwnsInput = false;
      if (yielded) return;
      this.wheel?.release(event.button);
      let completionPromise = null;
      if (this.gesture && event.button === this.gestureButton()) {
        this.cancelPendingGestureRender();
        this.releaseGesturePointer();
        if (
          this.gesture.isActive() &&
          this.overlay?.isCancelPoint({ x: event.clientX, y: event.clientY })
        ) {
          this.cancelFromTarget(event);
          return;
        }
        this.clearGestureTimeout();
        const bridge = this.bridge;
        const gestureRequestId = this.gestureRequestId;
        const result = this.gesture.end(event.timeStamp || Date.now());
        // 只有拦下早到菜单的普通轻点才可重试。滚轮命令不移动指针，也可能以候选态抬键。
        const shouldArmNativeMenuRetry = result.state === "NATIVE_CONTEXT_MENU" &&
          event.button === 2 &&
          !this.gesture.rightWheelCommandDispatched &&
          this.settings.mouse.suppressContextMenuAfterActivation !== false &&
          this.guard?.earlyContextMenuSuppressed === true &&
          (result.durationMs ?? 0) <= NATIVE_MENU_CLICK_MAX_MS &&
          (result.maxDistancePx ?? 0) <= NATIVE_MENU_CLICK_MAX_MOVE_PX;
        if (
          result.state === "COMPLETED" &&
          this.settings.mouse.suppressContextMenuAfterActivation !== false
        ) {
          this.guard.armForContextMenu();
        } else {
          this.guard.reset();
        }
        // 在任何 await 之前同步清空会话和覆盖层，防止连续手势的 pointerdown 被上一轮异步收尾覆盖。
        this.bridge = null;
        this.gesture = null;
        this.gestureRequestId = null;
        this.lastGestureMatch = null;
        if (result.state !== "COMPLETED") {
          bridge?.cancel();
          this.overlay.hide();
          if (shouldArmNativeMenuRetry) {
            // 首次右键轻点不伪造菜单，只给下一次近距离右键保留一个短暂的原生菜单入口。
            this.guard.armNativeMenuRetry(
              { x: event.clientX, y: event.clientY },
              NATIVE_MENU_RETRY_MS,
            );
            this.showNativeMenuRetryHint();
          }
        } else {
          event.preventDefault();
          event.stopPropagation();
          this.overlay.hide();
          const pointerPoint = { x: event.clientX, y: event.clientY };
          const generation = this.hudGeneration;
          completionPromise = (async () => {
            const settings = await this.waitForSettings();
            if (this.teardownIfContextInvalidated()) {
              bridge?.cancel();
              return;
            }
            const mouseEnabled = this.effective("mouse");
            const bridgeReady = bridge?.ensureReadyForDispatch
              ? mouseEnabled && await bridge.ensureReadyForDispatch()
              : bridge?.waitUntilReady
              ? mouseEnabled && await bridge.waitUntilReady()
              : mouseEnabled;
            const match = mouseEnabled
              ? recognizer.find(result.pattern, settings?.mouse?.bindings || [])
              : { exact: null };
            if (bridgeReady && match.exact) {
              const dispatchResult = await this.dispatchBinding(
                match.exact,
                "mouseGesture",
                pageContext({ pointer: pointerPoint }),
                gestureRequestId,
              );
              if (
                dispatchResult?.code === invocationApi.ERROR_CODES.EXTENSION_CONTEXT_LOST ||
                !this.isExtensionContextValid()
              ) {
                bridge?.cancel();
                this.destroy();
                return;
              }
            } else if (!bridgeReady) {
              bridge?.cancel();
              if (!this.isExtensionContextValid()) {
                this.destroy();
                return;
              }
            }
            bridge?.finish(result.pattern);
            if (!this.gesture) this.guard.deactivate();
            if (bridgeReady && !match.exact) this.showUnrecognizedHud(generation);
          })();
        }
      }
      if (this.drag && event.button === 0) {
        if (
          this.pageClaimedPointer(this.pendingDragPointerDown) ||
          this.pendingDragMouseDown?.defaultPrevented
        ) {
          this.cancelSuperDrag();
        } else {
          this.pendingDragPointerDown = null;
          this.pendingDragMouseDown = null;
          const cancelled = this.drag.active &&
            this.overlay?.isCancelPoint({ x: event.clientX, y: event.clientY }) === true;
          let result = null;
          if (cancelled) this.drag.cancel();
          else result = this.drag.pointerUp(event.timeStamp || Date.now());
          const smartBinding = result?.binding?.commandName === "BrowserToolbox.smartSelectionFromDrag";
          const descriptor = smartBinding &&
            globalThis.BrowserToolboxCommandDefinitions?.getCommand(result.binding.commandName);
          const validSmartBinding = smartBinding && result?.active === true && this.smartSelectionDragCaptured &&
            this.smartSelectionEnabled() && this.effective("superDrag") &&
            result.context?.type === "SELECTED_TEXT" && result.binding.enabled !== false &&
            typeof globalThis.BrowserToolboxPageExecutor === "function" &&
            invocationApi.validateCommandMetadata(descriptor, {
              source: "superDrag", contextType: result.context.type,
              options: result.binding.options || {},
            }).ok && globalThis.BrowserToolboxSmartSelection?.finishDrag(event) === true;
          if (cancelled || result?.active && (!smartBinding || validSmartBinding)) {
            event.preventDefault();
            event.stopPropagation();
            this.suppressClickUntil = Date.now() + 500;
            if (result?.binding) {
              if (smartBinding) {
                // 调用由页面执行器校验的本地命令，仅携带类型，不传分类截断文本。
                const invocation = invocationApi.createInvocation(result.binding.commandName,
                  result.binding.options || {}, { type: "superDrag" },
                  pageContext({ selectionContext: "SELECTED_TEXT" }), 1);
                Promise.resolve(globalThis.BrowserToolboxPageExecutor(invocation)).catch(() => {
                  globalThis.BrowserToolboxSmartSelection?.cancelDrag();
                });
              } else {
                globalThis.BrowserToolboxSmartSelection?.cancelDrag();
                this.dispatchBinding(result.binding, "superDrag", pageContext(result.context));
              }
            }
          }
          if (!result?.binding || cancelled || !result?.active || smartBinding && !validSmartBinding) {
            globalThis.BrowserToolboxSmartSelection?.cancelDrag();
          }
          this.smartSelectionDragCaptured = false;
          this.restoreNativeDrag();
          this.drag = null;
          this.lastDragMatch = null;
          this.overlay.hide();
        }
      }
      if (this.rocker?.pointerUp(event.button, event.buttons)) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (completionPromise) await completionPromise;
    }

    onMouseUp(event) {
      this.wheel?.release(event.button);
      if (!trusted(event) || !this.rocker?.pointerUp(event.button, event.buttons) ||
          event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
    }

    onContextMenu(event) {
      if (this.teardownIfContextInvalidated()) return;
      // 每次菜单事件都替换旧候选；被手势拦截或键盘呼出的菜单不留下链接文字。
      this.clearSmartLinkContext();
      // 仅可信输入能触发候选早拦；保留已完成轨迹的一次性延迟菜单保护。
      if (!trusted(event) && !this.guard?.pending) return;
      if (this.yieldToPage(event, !this.guard?.pending && !this.gesture?.isActive() && !this.drag?.active)) return;
      if (this.gestureButton() === 2 && event.button === 0) {
        // 键盘呼出原生菜单也会接管后续鼠标焦点，清理未完成的摇杆状态但不拦截菜单本身。
        if (!event.defaultPrevented) this.rocker?.cancel();
        return;
      }
      if (this.guard?.shouldSuppress()) {
        if (this.guard.provisional && event.button !== 2) return;
        if (
          this.guard.provisional &&
          this.gesture?.state === "PENDING" &&
          this.gestureButton() === 2
        ) {
          // contextmenu 自带的可信坐标可能已经越过阈值，先补采样再决定是否进入 ACTIVE。
          const result = this.gesture.move(
            { x: event.clientX, y: event.clientY },
            event.timeStamp || Date.now(),
          );
          if (result.activated) {
            this.activateGestureFeedback(event, result);
            this.updateGestureFeedback(result, { x: event.clientX, y: event.clientY });
            this.bridge?.update(result.pattern.at(-1));
          }
        }
        event.preventDefault();
        if (!event.defaultPrevented) {
          // 不可取消的菜单已经交给浏览器，不能为它登记重试或显示提示。
          this.cancelAll("native-context-menu");
          return;
        }
        event.stopPropagation();
        this.guard.consume();
        return;
      }
      if (
        trusted(event) &&
        !event.defaultPrevented &&
        event.button === 2 &&
        this.gesture &&
        this.gesture.state === "PENDING" &&
        this.gestureButton() === 2
      ) {
        const result = this.gesture.contextMenu(
          { x: event.clientX, y: event.clientY },
          event.timeStamp || Date.now(),
        );
        if (result.state === "ACTIVE") {
          // 浏览器可能先送达已位移坐标的 contextmenu；此时轨迹已经越过阈值，按 ACTIVE 处理。
          if (this.settings.mouse.suppressContextMenuAfterActivation !== false) {
            event.preventDefault();
            event.stopPropagation();
            this.guard.consume();
          } else {
            this.rocker?.cancel();
          }
          this.activateGestureFeedback(event, result);
          this.updateGestureFeedback(result, { x: event.clientX, y: event.clientY });
          this.bridge?.update(result.pattern.at(-1));
          return;
        }
        if (result.state === "NATIVE_CONTEXT_MENU") {
          // 未越过阈值的菜单进入终态；原生菜单会消费后续鼠标抬起事件，必须同步清理摇杆状态。
          this.gesture = null;
          this.cancelAll("native-context-menu");
          this.captureSmartLinkContext(event);
          return;
        } else if (result.state === "CANCELLED") {
          this.cancelAll("timeout");
          return;
        }
      }
      // 凡未被阻止的原生右键菜单都将接管输入，清理摇杆按住态避免下一次左键点击误触发后退。
      if (!event.defaultPrevented) {
        this.rocker?.cancel();
        this.captureSmartLinkContext(event);
      }
    }

    onDragStart(event) {
      // 只有已越过超级拖拽阈值或处于左键鼠标手势中才接管，避免破坏文件上传和普通原生拖拽。
      if (!this.drag?.active && !(this.gesture && this.gestureButton() === 0)) return;
      event.preventDefault();
      event.stopPropagation();
    }

    onPointerCancel(event) {
      // Chrome 在原生拖拽开始前可能先发 pointercancel；超级拖拽仍需让 dragstart 进入接管逻辑。
      if (this.drag && ["LINK", "IMAGE"].includes(this.drag.context?.type)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      this.cancelAll("pointercancel");
    }

    onClick(event) {
      // pointerup 后浏览器仍可能为链接生成 click；只抑制本次已接管的超级拖拽。
      if (Date.now() > this.suppressClickUntil) {
        this.suppressClickUntil = 0;
        return;
      }
      this.suppressClickUntil = 0;
      event.preventDefault();
      event.stopPropagation();
    }

    onWheel(event) {
      if (this.teardownIfContextInvalidated()) return;
      if (!trusted(event) || !this.effective("wheel")) return;
      if (this.yieldToPage(event, !!event.buttons)) return;
      const result = this.wheel.handle({
        buttons: event.buttons,
        deltaY: event.deltaY,
        now: Date.now(),
        settings: this.settings.wheel,
      });
      if (!result) return;
      const binding = this.settings.wheel.bindings.find((item) =>
        item.enabled !== false && item.button === result.button &&
        item.direction === result.direction
      );
      if (!binding) return;
      // 仅标记本次按下，保留原有菜单保护与滚轮累计、连发、释放流程。
      if (result.button === "RIGHT_BUTTON" && this.gesture?.state === "PENDING") {
        this.gesture.rightWheelCommandDispatched = true;
      }
      event.preventDefault();
      event.stopPropagation();
      this.dispatchBinding(
        binding,
        "wheel",
        pageContext({ pointer: { x: event.clientX, y: event.clientY } }),
      );
    }

    onKeyDown(event) {
      if (this.teardownIfContextInvalidated()) return;
      if (trusted(event)) this.clearSmartLinkContext();
      if (event.key === "Escape") this.clearUnrecognizedHud();
      if (event.key === "Escape" && (this.gesture?.isActive() || this.drag?.active)) {
        event.preventDefault();
        this.cancelAll("escape");
      } else if (event.key === "Escape" && trusted(event) && this.gesture?.state === "PENDING" &&
        this.guard?.earlyContextMenuSuppressed) {
        // 早到菜单虽已被拦截，轨迹尚未激活。只撤销候选，仍把 Escape 交给网页。
        this.cancelAll("escape");
      }
    }

    cancelAll(reason, { preserveRocker = false } = {}) {
      this.inputPointerDown = null;
      this.inputMouseDown = null;
      this.pageOwnsInput = false;
      this.clearUnrecognizedHud();
      if (reason !== "native-context-menu") this.clearSmartLinkContext();
      globalThis.BrowserToolboxSmartSelection?.cancelDrag();
      this.smartSelectionDragCaptured = false;
      this.clearGestureTimeout();
      this.cancelPendingGestureRender();
      this.releaseGesturePointer();
      this.gesture?.cancel(reason);
      this.drag?.cancel();
      this.restoreNativeDrag();
      this.bridge?.cancel();
      this.bridge = null;
      this.gesture = null;
      this.gestureRequestId = null;
      this.lastGestureMatch = null;
      this.lastDragMatch = null;
      this.pendingDragPointerDown = null;
      this.pendingDragMouseDown = null;
      this.drag = null;
      this.suppressClickUntil = 0;
      this.skipNextRockerRightDown = false;
      this.guard?.reset();
      if (!preserveRocker) this.rocker?.cancel();
      this.wheel?.reset();
      this.overlay?.hide();
    }

    scheduleGestureTimeout() {
      this.clearGestureTimeout();
      const maxDurationMs = this.settings?.mouse?.maxDurationMs;
      if (!Number.isFinite(maxDurationMs) || typeof globalThis.setTimeout !== "function") return;
      this.gestureTimeoutId = globalThis.setTimeout(() => {
        this.gestureTimeoutId = null;
        if (this.gesture) this.cancelAll("timeout");
      }, maxDurationMs);
    }

    clearGestureTimeout() {
      if (this.gestureTimeoutId == null) return;
      globalThis.clearTimeout?.(this.gestureTimeoutId);
      this.gestureTimeoutId = null;
    }

    async dispatchBinding(binding, sourceType, context, requestId = null) {
      if (sourceType === "mouseGesture" && binding?.commandName === "BrowserToolbox.copyPageLink" &&
        (!globalThis.window || globalThis.window.top !== globalThis.window)) {
        // 子框架无法证明开始手势时的顶层文档；先拒绝，不能把之后查询到的新文档当成来源。
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.COMMAND_CANCELLED);
      }
      const invocation = invocationApi.createInvocation(
        binding.commandName,
        binding.options || {},
        { type: sourceType, bindingId: binding.id, pattern: recognizer.format(binding.pattern) },
        context,
        1,
      );
      if (requestId) invocation.requestId = requestId;
      try {
        return await chrome.runtime.sendMessage({ handler: "browserToolbox.invoke", invocation });
      } catch (_) {
        if (!this.isExtensionContextValid()) this.destroy();
        return invocationApi.createResult(false, invocationApi.ERROR_CODES.EXTENSION_CONTEXT_LOST);
      }
    }

    suppressNativeDrag(target, contextType) {
      if (!target || !["LINK", "IMAGE"].includes(contextType)) return;
      const selector = contextType === "IMAGE" ? "img[src], picture img" : "a[href], area[href]";
      const element = target.closest?.(selector);
      if (!element) return;
      this.nativeDragTarget = element;
      this.nativeDragAttribute = element.getAttribute("draggable");
      element.setAttribute("draggable", "false");
    }

    restoreNativeDrag() {
      if (!this.nativeDragTarget) return;
      if (this.nativeDragAttribute == null) this.nativeDragTarget.removeAttribute("draggable");
      else this.nativeDragTarget.setAttribute("draggable", this.nativeDragAttribute);
      this.nativeDragTarget = null;
      this.nativeDragAttribute = null;
    }

    async applyCursor() {
      this.cursor?.clear();
      if (!repository || !this.settings?.cursor?.enabled || !this.settings.cursor.localAssetId) {
        return false;
      }
      try {
        const asset = await repository.readLocalAsset(this.settings.cursor.localAssetId);
        return this.cursor?.apply(this.settings.cursor, asset) || false;
      } catch (_) {
        return false;
      }
    }

    destroy() {
      this.clearSmartLinkContext();
      this.cancelAll("destroy");
      for (const remove of this.listeners) remove();
      this.listeners = [];
      if (runtimeSettings) runtimeSettings.removeEventListener(this.settingsListener);
      else repository?.removeEventListener?.(this.settingsListener);
      this.settingsListener = null;
      this.overlay?.destroy();
      this.initialized = false;
      this.settingsReady = false;
      this.settingsLoadPromise = null;
    }
  }

  globalThis.BrowserToolboxMouseController = MouseController;

  if (
    !globalThis.vimiumDomTestsAreRunning && !globalThis.location?.search?.includes("dom_tests=true")
  ) {
    globalThis.BrowserToolboxMouseControllerInstance ||= new MouseController();
    globalThis.BrowserToolboxMouseControllerInstance.init();
  }
})();
