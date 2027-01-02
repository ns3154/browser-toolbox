/**
 * 鼠标控制器启动时序测试。
 * 验证配置请求尚未返回时，首个指针事件也已经进入输入层。
 */
import "../../test_helper.js";
import * as jsdom from "jsdom";
import "../../../../content_scripts/mouse/context_menu_guard.js";
import "../../../../content_scripts/mouse/drag_context_classifier.js";
import "../../../../content_scripts/mouse/path_sampler.js";
import "../../../../content_scripts/mouse/direction_quantizer.js";
import "../../../../content_scripts/mouse/gesture_session.js";
import "../../../../content_scripts/mouse/rocker_gesture_controller.js";
import "../../../../content_scripts/mouse/wheel_gesture_controller.js";

const ContextMenuGuard = globalThis.BrowserToolboxContextMenuGuard;
const RealGestureSession = globalThis.BrowserToolboxGestureSession;
const RealRockerGestureController = globalThis.BrowserToolboxRockerGestureController;
const RealWheelGestureController = globalThis.BrowserToolboxWheelGestureController;

const previousGlobals = new Map([
  ["BrowserToolboxCommandInvocation", globalThis.BrowserToolboxCommandInvocation],
  ["BrowserToolboxMessageProtocol", globalThis.BrowserToolboxMessageProtocol],
  ["BrowserToolboxSettingsRepositoryInstance", globalThis.BrowserToolboxSettingsRepositoryInstance],
  [
    "BrowserToolboxSettingsRuntimeClientInstance",
    globalThis.BrowserToolboxSettingsRuntimeClientInstance,
  ],
  ["BrowserToolboxGestureRecognizer", globalThis.BrowserToolboxGestureRecognizer],
  ["BrowserToolboxMouseController", globalThis.BrowserToolboxMouseController],
  ["BrowserToolboxPageExecutor", globalThis.BrowserToolboxPageExecutor],
  ["vimiumDomTestsAreRunning", globalThis.vimiumDomTestsAreRunning],
]);

let resolveSettings;
const loadingSettings = new Promise((resolve) => resolveSettings = resolve);
const runtimeSettings = {
  getSettings: () => bootstrapSettings,
  ensureLoaded: () => loadingSettings,
  addEventListener: (listener) => runtimeSettings.listeners.add(listener),
  removeEventListener: (listener) => runtimeSettings.listeners.delete(listener),
  listeners: new Set(),
};
const bootstrapSettings = {
  general: { enabled: true, showHud: false },
  mouse: {
    enabled: true,
    triggerButton: 2,
    activationDistancePx: 10,
    sampleDistancePx: 4,
    minimumSegmentDistancePx: 18,
    turnHysteresisDegrees: 18,
    maxSegments: 8,
    maxDurationMs: 2500,
    showTrail: false,
    showCommandHud: false,
    suppressContextMenuAfterActivation: true,
    bindings: [],
  },
  superDrag: { enabled: false },
  wheel: { enabled: false, bindings: [] },
  rocker: { enabled: false, bindings: [] },
  cursor: { enabled: false },
  effectiveModules: { mouse: true, superDrag: false, wheel: false, rocker: false, cursor: false },
};

globalThis.BrowserToolboxCommandInvocation = {
  ERROR_CODES: {},
  createInvocation: () => ({ requestId: "mouse-controller-test" }),
};
globalThis.BrowserToolboxMessageProtocol = { validate: () => false };
globalThis.BrowserToolboxSettingsRepositoryInstance = null;
globalThis.BrowserToolboxSettingsRuntimeClientInstance = runtimeSettings;
const testRecognizer = { find: () => ({ exact: null }), format: () => "" };
globalThis.BrowserToolboxGestureRecognizer = testRecognizer;
globalThis.vimiumDomTestsAreRunning = true;
await import("../../../../content_scripts/mouse/mouse_controller.js");
const MouseController = globalThis.BrowserToolboxMouseController;

for (const [name, value] of previousGlobals) {
  if (value === undefined) delete globalThis[name];
  else globalThis[name] = value;
}

class TestDocument {
  constructor() {
    this.listeners = new Map();
    this.visibilityState = "visible";
    this.defaultView = { getSelection: () => ({ toString: () => "" }) };
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(type, listeners.filter((item) => item !== listener));
  }

  dispatch(type, event) {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

class TestOverlay {
  showCancel() {}
  hide() {}
  destroy() {}
  isCancelPoint() {
    return false;
  }
}

class TestWheel {
  release() {}
  reset() {}
}

class TestRocker {
  pointerDown() {
    return null;
  }
  pointerUp() {
    return false;
  }
  cancel() {}
}

class TestCursor {
  clear() {}
}

class TestBridge {
  start() {}
  update() {}
  waitUntilReady() {
    return Promise.resolve(true);
  }
  cancel() {}
  finish() {}
}

class TestSession {
  constructor() {
    this.state = "IDLE";
  }

  start() {
    this.state = "PENDING";
  }

  isActive() {
    return this.state === "ACTIVE";
  }
  cancel() {
    this.state = "CANCELLED";
  }
}

context("Mouse controller", () => {
  should("install listeners before the first settings request settles", async () => {
    const globals = new Map([
      ["BrowserToolboxCommandInvocation", globalThis.BrowserToolboxCommandInvocation],
      ["BrowserToolboxMessageProtocol", globalThis.BrowserToolboxMessageProtocol],
      [
        "BrowserToolboxSettingsRepositoryInstance",
        globalThis.BrowserToolboxSettingsRepositoryInstance,
      ],
      [
        "BrowserToolboxSettingsRuntimeClientInstance",
        globalThis.BrowserToolboxSettingsRuntimeClientInstance,
      ],
      ["BrowserToolboxGestureRecognizer", globalThis.BrowserToolboxGestureRecognizer],
      ["BrowserToolboxGestureOverlay", globalThis.BrowserToolboxGestureOverlay],
      ["BrowserToolboxWheelGestureController", globalThis.BrowserToolboxWheelGestureController],
      ["BrowserToolboxRockerGestureController", globalThis.BrowserToolboxRockerGestureController],
      ["BrowserToolboxCursorController", globalThis.BrowserToolboxCursorController],
      ["BrowserToolboxFrameGestureBridge", globalThis.BrowserToolboxFrameGestureBridge],
      ["BrowserToolboxGestureSession", globalThis.BrowserToolboxGestureSession],
      ["BrowserToolboxI18n", globalThis.BrowserToolboxI18n],
      ["document", globalThis.document],
      ["location", globalThis.location],
    ]);
    const document = new TestDocument();
    const actualSettings = structuredClone(bootstrapSettings);
    globalThis.BrowserToolboxCommandInvocation = {
      ERROR_CODES: {},
      createInvocation: () => ({ requestId: "mouse-controller-test" }),
    };
    globalThis.BrowserToolboxMessageProtocol = { validate: () => false };
    globalThis.BrowserToolboxSettingsRepositoryInstance = null;
    globalThis.BrowserToolboxSettingsRuntimeClientInstance = runtimeSettings;
    globalThis.BrowserToolboxGestureRecognizer = {
      find: () => ({ exact: null }),
      format: () => "",
    };
    globalThis.BrowserToolboxGestureOverlay = TestOverlay;
    globalThis.BrowserToolboxWheelGestureController = TestWheel;
    globalThis.BrowserToolboxRockerGestureController = TestRocker;
    globalThis.BrowserToolboxCursorController = TestCursor;
    globalThis.BrowserToolboxFrameGestureBridge = TestBridge;
    globalThis.BrowserToolboxGestureSession = TestSession;
    globalThis.BrowserToolboxI18n = { hasMessage: () => false };
    globalThis.document = document;
    globalThis.location = { href: "https://example.test/" };

    const controller = new MouseController(document);
    try {
      const initialization = controller.init();
      assert.isTrue(controller.initializing);
      assert.isTrue(controller.listeners.length > 0);

      const event = {
        button: 2,
        buttons: 2,
        pointerType: "mouse",
        clientX: 20,
        clientY: 30,
        timeStamp: 1,
        isTrusted: true,
        preventDefault() {},
        stopPropagation() {},
      };
      document.dispatch("pointerdown", event);
      assert.equal("PENDING", controller.gesture?.state);

      resolveSettings(actualSettings);
      await initialization;
      assert.isTrue(controller.settingsReady);
      assert.equal(actualSettings, controller.settings);
    } finally {
      controller.destroy();
      for (const [name, value] of globals) {
        if (value === undefined) delete globalThis[name];
        else globalThis[name] = value;
      }
    }
  });

  async function withControllerHarness(fn, windowEvents = false) {
    const globals = new Map([
      ["BrowserToolboxCommandInvocation", globalThis.BrowserToolboxCommandInvocation],
      ["BrowserToolboxMessageProtocol", globalThis.BrowserToolboxMessageProtocol],
      [
        "BrowserToolboxSettingsRepositoryInstance",
        globalThis.BrowserToolboxSettingsRepositoryInstance,
      ],
      [
        "BrowserToolboxSettingsRuntimeClientInstance",
        globalThis.BrowserToolboxSettingsRuntimeClientInstance,
      ],
      ["BrowserToolboxContextMenuGuard", globalThis.BrowserToolboxContextMenuGuard],
      ["BrowserToolboxGestureRecognizer", globalThis.BrowserToolboxGestureRecognizer],
      ["BrowserToolboxGestureOverlay", globalThis.BrowserToolboxGestureOverlay],
      ["BrowserToolboxWheelGestureController", globalThis.BrowserToolboxWheelGestureController],
      ["BrowserToolboxRockerGestureController", globalThis.BrowserToolboxRockerGestureController],
      ["BrowserToolboxCursorController", globalThis.BrowserToolboxCursorController],
      ["BrowserToolboxFrameGestureBridge", globalThis.BrowserToolboxFrameGestureBridge],
      ["BrowserToolboxGestureSession", globalThis.BrowserToolboxGestureSession],
      ["BrowserToolboxI18n", globalThis.BrowserToolboxI18n],
      ["document", globalThis.document],
      ["location", globalThis.location],
      ["requestAnimationFrame", globalThis.requestAnimationFrame],
      ["cancelAnimationFrame", globalThis.cancelAnimationFrame],
    ]);
    const document = new TestDocument();
    if (windowEvents) {
      document.defaultView.addEventListener = document.addEventListener.bind(document);
      document.defaultView.removeEventListener = document.removeEventListener.bind(document);
    }
    const overlayLog = { showCancelCalls: 0, showCalls: 0, drawCalls: [], hideCalls: 0 };
    class TrackingOverlay extends TestOverlay {
      showCancel() {
        overlayLog.showCancelCalls += 1;
      }
      show() {
        overlayLog.showCalls += 1;
      }
      draw(points) {
        overlayLog.drawCalls.push(points.slice());
      }
      hide() {
        overlayLog.hideCalls += 1;
      }
      setCancelHover() {}
      setGesture() {}
      setHud() {}
    }
    const pendingRafs = new Map();
    let nextRafId = 1;
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      pendingRafs.delete(id);
    };
    globalThis.BrowserToolboxCommandInvocation = {
      ERROR_CODES: {},
      createInvocation: () => ({ requestId: "mouse-controller-test" }),
    };
    globalThis.BrowserToolboxMessageProtocol = { validate: () => false };
    globalThis.BrowserToolboxSettingsRepositoryInstance = null;
    globalThis.BrowserToolboxSettingsRuntimeClientInstance = runtimeSettings;
    globalThis.BrowserToolboxContextMenuGuard = ContextMenuGuard;
    globalThis.BrowserToolboxGestureRecognizer = {
      find: () => ({ exact: null, pattern: [] }),
      format: () => "",
    };
    globalThis.BrowserToolboxGestureOverlay = TrackingOverlay;
    globalThis.BrowserToolboxWheelGestureController = TestWheel;
    globalThis.BrowserToolboxRockerGestureController = TestRocker;
    globalThis.BrowserToolboxCursorController = TestCursor;
    globalThis.BrowserToolboxFrameGestureBridge = TestBridge;
    globalThis.BrowserToolboxGestureSession = RealGestureSession;
    globalThis.BrowserToolboxI18n = { hasMessage: () => false };
    globalThis.document = document;
    globalThis.location = { href: "https://example.test/" };

    const controller = new MouseController(document);
    await controller.init();
    controller.settings = structuredClone(bootstrapSettings);
    controller.settings.mouse.showTrail = true;
    try {
      await fn({
        controller,
        document,
        overlayLog,
        pendingRafs,
        flushRaf() {
          const entries = [...pendingRafs.entries()];
          pendingRafs.clear();
          for (const [, cb] of entries) cb(0);
        },
      });
    } finally {
      controller.destroy();
      for (const [name, value] of globals) {
        if (value === undefined) delete globalThis[name];
        else globalThis[name] = value;
      }
    }
  }

  function pointerEvent(overrides = {}) {
    let defaultPrevented = false;
    let propagationStopped = false;
    return {
      button: 2,
      buttons: 2,
      pointerId: 1,
      pointerType: "mouse",
      clientX: 100,
      clientY: 100,
      timeStamp: 1000,
      isTrusted: true,
      get defaultPrevented() {
        return defaultPrevented;
      },
      get propagationStopped() {
        return propagationStopped;
      },
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {
        propagationStopped = true;
      },
      ...overrides,
    };
  }

  function prepareUnknownGesture(controller) {
    controller.settings.general.showHud = true;
    controller.settings.mouse.showCommandHud = true;
    globalThis.BrowserToolboxI18n.message = (key) => key;
    const state = { text: "", trail: false, shown: 0 };
    controller.overlay.draw = () => state.trail = true;
    controller.overlay.hide = () => {
      state.text = "";
      state.trail = false;
    };
    controller.overlay.setHud = (text, visible) => {
      if (visible) {
        state.text = text;
        state.shown++;
      }
    };
    return state;
  }

  function finishUnknownGesture(controller, ready) {
    controller.onPointerDown(pointerEvent());
    if (ready) controller.bridge.waitUntilReady = () => ready;
    controller.onPointerMove(pointerEvent({ clientX: 160, timeStamp: 1030 }));
    return controller.onPointerUp(pointerEvent({ buttons: 0, clientX: 160, timeStamp: 1060 }));
  }

  should("未识别手势抬手立即收起轨迹，文字跨事件循环短显后自动消失", async () => {
    await withControllerHarness(async ({ controller, pendingRafs }) => {
      const state = prepareUnknownGesture(controller);
      const done = finishUnknownGesture(controller);
      assert.equal(null, controller.gesture);
      assert.equal(null, controller.gestureTimeoutId);
      assert.equal(0, pendingRafs.size);
      assert.isFalse(state.trail);
      await done;
      assert.isFalse(controller.guard.active);
      assert.isTrue(controller.guard.pending);
      assert.equal("gestureUnrecognized", state.text);
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      await wait(50);
      assert.equal("gestureUnrecognized", state.text);
      await wait(1200);
      assert.equal("", state.text);
      assert.equal(null, controller.unrecognizedTimer);
    });
  });

  should("新手势替换提示，迟到的桥接和旧计时回调不能更改新提示", async () => {
    await withControllerHarness(async ({ controller }) => {
      const state = prepareUnknownGesture(controller);
      let release;
      const delayed = finishUnknownGesture(controller, new Promise((resolve) => release = resolve));
      const original = globalThis.setTimeout;
      let stale;
      try {
        globalThis.setTimeout = (callback, delay, ...args) => {
          if (delay === 1200) stale = callback;
          return original(callback, delay, ...args);
        };
        await finishUnknownGesture(controller);
      } finally {
        globalThis.setTimeout = original;
      }
      const next = finishUnknownGesture(controller);
      assert.equal("", state.text);
      await next;
      release(true);
      await delayed;
      stale();
      assert.equal(2, state.shown);
      assert.equal("gestureUnrecognized", state.text);
    });
  });

  should("关闭任一提示开关均不显示，取消、失焦、退出及卸载立即清理", async () => {
    await withControllerHarness(async ({ controller, document }) => {
      const state = prepareUnknownGesture(controller);
      controller.settings.general.showHud = false;
      await finishUnknownGesture(controller);
      controller.settings.general.showHud = true;
      controller.settings.mouse.showCommandHud = false;
      await finishUnknownGesture(controller);
      assert.equal(0, state.shown);
      controller.settings.mouse.showCommandHud = true;
      const escape = pointerEvent({ key: "Escape" });
      for (const type of ["pointercancel", "blur", "keydown", "pagehide"]) {
        await finishUnknownGesture(controller);
        assert.equal("gestureUnrecognized", state.text);
        document.dispatch(type, type === "keydown" ? escape : pointerEvent());
        assert.equal("", state.text);
        assert.equal(null, controller.unrecognizedTimer);
      }
      assert.isFalse(escape.defaultPrevented);
      await finishUnknownGesture(controller);
      controller.destroy();
      assert.equal("", state.text);
      assert.equal(null, controller.unrecognizedTimer);
    }, true);
  });

  should(
    "defer cancel overlay and pointer capture until activation, and ignore child blur",
    async () => {
      await withControllerHarness(async ({ controller, document, overlayLog, flushRaf }) => {
        const captured = [];
        const released = [];
        const target = {
          setPointerCapture: (id) => captured.push(id),
          hasPointerCapture: (id) => captured.includes(id) && !released.includes(id),
          releasePointerCapture: (id) => released.push(id),
        };
        document.dispatch("pointerdown", pointerEvent({ target, pointerId: 7, timeStamp: 1000 }));
        assert.equal("PENDING", controller.gesture?.state);
        assert.equal(0, overlayLog.showCancelCalls);
        assert.equal([], captured);

        document.dispatch(
          "pointermove",
          pointerEvent({
            target,
            pointerId: 7,
            clientX: 140,
            clientY: 100,
            timeStamp: 1020,
            getCoalescedEvents: () => [
              { clientX: 115, clientY: 100, timeStamp: 1010 },
              { clientX: 140, clientY: 100, timeStamp: 1020 },
            ],
          }),
        );
        assert.equal("ACTIVE", controller.gesture?.state);
        assert.equal(1, overlayLog.showCancelCalls);
        assert.equal([7], captured);

        // 页面内部子元素失焦不应中断激活中的鼠标手势。
        document.dispatch("blur", { target: { nodeName: "INPUT" } });
        assert.equal("ACTIVE", controller.gesture?.state);

        flushRaf();
        assert.isTrue(overlayLog.drawCalls.length >= 1);

        await controller.onPointerUp(
          pointerEvent({ target, pointerId: 7, clientX: 140, clientY: 100, timeStamp: 1030 }),
        );
        assert.equal([7], released);
        assert.equal(null, controller.gesture);
      });
    },
  );

  should("可重试的早拦轻点每文档只提示一次，放行或关闭短显不消耗机会", async () => {
    await withControllerHarness(async ({ controller, overlayLog }) => {
      const hud = prepareUnknownGesture(controller);
      globalThis.BrowserToolboxI18n.hasMessage = (key) => key === "mouseNativeMenuRetryHint";
      async function click(x, menu, duration = 70) {
        controller.onPointerDown(pointerEvent({ clientX: x }));
        if (menu) controller.onContextMenu(menu);
        await controller.onPointerUp(pointerEvent({
          clientX: x, buttons: 0, timeStamp: 1000 + duration,
        }));
      }
      await click(100, null);
      await click(100, pointerEvent({ preventDefault() {} }));
      assert.equal(null, controller.guard.nativeMenuRetryPoint);
      await click(100, pointerEvent(), 321);
      controller.settings.mouse.showCommandHud = false;
      await click(100, pointerEvent());
      assert.equal(0, hud.shown);
      controller.settings.mouse.showCommandHud = true;
      controller.settings.general.showHud = false;
      await click(125, pointerEvent({ clientX: 125 }));
      assert.equal(0, hud.shown);
      controller.settings.general.showHud = true;
      await click(150, pointerEvent({ clientX: 150 }));
      assert.equal("mouseNativeMenuRetryHint", hud.text);
      assert.isTrue(controller.unrecognizedTimer != null);
      assert.equal(0, overlayLog.showCancelCalls);
      const retry = pointerEvent({ clientX: 150 });
      await click(150, retry);
      assert.isFalse(retry.defaultPrevented);
      assert.equal("", hud.text);
      assert.equal(null, controller.unrecognizedTimer);
      controller.destroy();
      await controller.init();
      controller.settings = structuredClone(bootstrapSettings);
      const again = prepareUnknownGesture(controller);
      await click(100, pointerEvent());
      assert.isTrue(controller.guard.nativeMenuRetryPoint != null);
      assert.equal(0, again.shown);
    });
  });

  should("早拦后右键滚轮命令或 Escape 取消不登记重试，普通轻点仍能首次提示并放行菜单", async () => {
    let now = 10000;
    stub(Date, "now", () => now);
    for (const kind of ["matched", "escape", "unbound", "cancelled", "belowThreshold", "click"]) {
      await withControllerHarness(async ({ controller }) => {
        const hud = prepareUnknownGesture(controller);
        globalThis.BrowserToolboxI18n.hasMessage = (key) => key === "mouseNativeMenuRetryHint";
        controller.wheel = new RealWheelGestureController();
        controller.settings.effectiveModules.wheel = true;
        controller.settings.wheel = {
          enabled: true,
          threshold: 80,
          cooldownMs: 180,
          continuousTabSwitching: false,
          bindings: [{
            enabled: true, button: "RIGHT_BUTTON", direction: "DOWN", commandName: "scrollToBottom",
          }],
        };
        const calls = [];
        controller.dispatchBinding = (binding, source) => {
          calls.push([binding.commandName, source]);
        };
        async function press(mode) {
          const before = calls.length;
          controller.onPointerDown(pointerEvent({ timeStamp: now }));
          now += 10;
          const menu = pointerEvent({ timeStamp: now });
          controller.onContextMenu(menu);
          const intercepted = mode !== "retry";
          assert.equal(intercepted, menu.defaultPrevented);
          assert.equal(intercepted, menu.propagationStopped);
          assert.equal(intercepted, controller.guard.earlyContextMenuSuppressed);
          now += 10;
          if (mode === "escape") {
            assert.equal("PENDING", controller.gesture.state);
            const escape = pointerEvent({ key: "Escape", timeStamp: now });
            controller.onKeyDown(escape);
            assert.isFalse(escape.defaultPrevented);
            assert.isFalse(escape.propagationStopped);
            assert.equal(null, controller.gesture);
            assert.equal(null, controller.bridge);
            assert.isFalse(controller.guard.shouldSuppress());
          } else if (mode !== "click" && mode !== "retry") {
            const deltaY = mode === "unbound" ? -80 : mode === "belowThreshold" ? 79 : 80;
            const wheel = pointerEvent({ button: -1, deltaY, timeStamp: now });
            if (mode === "cancelled") wheel.preventDefault();
            controller.onWheel(wheel);
            assert.equal(mode === "matched" || mode === "cancelled", wheel.defaultPrevented);
            assert.equal(mode === "matched", wheel.propagationStopped);
          }
          assert.equal(before + (mode === "matched" ? 1 : 0), calls.length);
          now += 50;
          await controller.onPointerUp(pointerEvent({ buttons: 0, timeStamp: now }));
          assert.equal(null, controller.gesture);
          assert.equal(null, controller.bridge);
          assert.equal(null, controller.gestureTimeoutId);
          assert.isFalse(controller.guard.shouldSuppress());
          assert.isFalse(hud.trail);
        }

        await press(kind);
        const expected = kind === "matched" ? [["scrollToBottom", "wheel"]] : [];
        assert.equal(expected, calls);
        if (kind === "matched" || kind === "escape" || kind === "cancelled") {
          assert.equal(null, controller.guard.nativeMenuRetryPoint);
          assert.equal(0, controller.guard.nativeMenuRetryUntil);
          assert.equal(0, hud.shown);
          assert.equal(null, controller.unrecognizedTimer);
          now += 30;
          await press("click");
        }
        assert.equal({ x: 100, y: 100 }, controller.guard.nativeMenuRetryPoint);
        assert.equal(now + 400, controller.guard.nativeMenuRetryUntil);
        assert.equal(1, hud.shown);
        assert.equal("mouseNativeMenuRetryHint", hud.text);
        now += 30;
        await press("retry");
        assert.equal(expected, calls);
        assert.equal(null, controller.guard.nativeMenuRetryPoint);
        assert.equal("", hud.text);
        assert.equal(null, controller.unrecognizedTimer);
        now += 30;
        await press("matched");
        assert.equal([...expected, ["scrollToBottom", "wheel"]], calls);
        assert.equal(null, controller.guard.nativeMenuRetryPoint);
        assert.equal(1, hud.shown);
      });
    }
  });

  should("控制器从抬键位置开始重试，提示可见也不延长 400 毫秒或扩大 10 像素", async () => {
    let now = 10000;
    stub(Date, "now", () => now);
    for (const [elapsed, dx, dy, passed] of [[400, 6, 8, true], [401, 0, 0, false], [300, 7, 8, false]]) {
      await withControllerHarness(async ({ controller, pendingRafs }) => {
        const hud = prepareUnknownGesture(controller);
        let draws = 0;
        controller.overlay.draw = () => draws++;
        controller.onPointerDown(pointerEvent());
        controller.onContextMenu(pointerEvent());
        controller.onPointerMove(pointerEvent({ clientX: 106, timeStamp: 1150 }));
        await controller.onPointerUp(pointerEvent({ clientX: 106, buttons: 0, timeStamp: 1320 }));
        assert.equal(1, hud.shown);
        assert.equal(0, draws);
        assert.equal(0, pendingRafs.size);
        assert.equal(null, controller.gesture);
        assert.equal(null, controller.gestureTimeoutId);
        assert.equal(null, controller.bridge);
        assert.equal(now + 400, controller.guard.nativeMenuRetryUntil);
        now += elapsed;
        controller.onPointerDown(pointerEvent({ clientX: 106 + dx, clientY: 100 + dy }));
        assert.equal(passed ? null : "PENDING", controller.gesture?.state ?? null);
        if (passed) {
          controller.onMouseDown(pointerEvent({ clientX: 106 + dx, clientY: 100 + dy }));
          assert.equal(null, controller.inputPointerDown);
          assert.equal(null, controller.inputMouseDown);
        }
        assert.equal(null, controller.guard.nativeMenuRetryPoint);
        assert.equal("", hud.text);
      });
    }
  });

  should("轻提示计时结束只收起文字，不恢复已过期的重试和手势", async () => {
    await withControllerHarness(async ({ controller }) => {
      const hud = prepareUnknownGesture(controller);
      let finishHint;
      const original = globalThis.setTimeout;
      controller.onPointerDown(pointerEvent());
      controller.onContextMenu(pointerEvent());
      try {
        globalThis.setTimeout = (callback, delay, ...args) => {
          if (delay === 2400) finishHint = callback;
          return original(callback, delay, ...args);
        };
        await controller.onPointerUp(pointerEvent({ buttons: 0, timeStamp: 1080 }));
      } finally {
        globalThis.setTimeout = original;
      }
      assert.equal(1, hud.shown);
      const guard = controller.guard;
      assert.isFalse(guard.consumeNativeMenuRetry({ x: 100, y: 100 }, 10, guard.nativeMenuRetryUntil + 1));
      finishHint();
      assert.equal("", hud.text);
      assert.equal(null, controller.unrecognizedTimer);
      assert.equal(null, guard.nativeMenuRetryPoint);
      assert.equal(null, controller.gesture);
      assert.equal(null, controller.bridge);
    });
  });

  should("首次按下移动超过 6 像素再回原点不可重试，也不显示轻点提示", async () => {
    await withControllerHarness(async ({ controller }) => {
      const hud = prepareUnknownGesture(controller);
      controller.onPointerDown(pointerEvent());
      controller.onContextMenu(pointerEvent());
      controller.onPointerMove(pointerEvent({ clientX: 107, timeStamp: 1070 }));
      controller.onPointerMove(pointerEvent({ clientX: 100, timeStamp: 1100 }));
      await controller.onPointerUp(pointerEvent({ buttons: 0, timeStamp: 1140 }));
      assert.equal(null, controller.guard.nativeMenuRetryPoint);
      assert.equal(0, hud.shown);
    });
  });

  should("页面取消按下、移动或菜单时，连同截断冒泡的候选一起清理", async () => {
    await withControllerHarness(async ({ controller }) => {
      controller.rocker = new RealRockerGestureController();
      controller.settings.effectiveModules.rocker = true;
      for (const phase of ["before", "bubble", "pointer", "mouse", "move", "menu"]) {
        const down = pointerEvent();
        if (phase === "before") down.preventDefault();
        controller.onPointerDown(down);
        if (phase === "bubble" || phase === "pointer") down.preventDefault();
        if (phase === "bubble") {
          controller.onPointerDownBubble(down);
          assert.equal(null, controller.gesture);
        }
        const mouse = pointerEvent();
        controller.onMouseDown(mouse);
        if (phase === "mouse") mouse.preventDefault();
        if (phase === "move") {
          const move = pointerEvent({ clientX: 160 });
          move.preventDefault();
          controller.onPointerMove(move);
          assert.isFalse(move.propagationStopped);
        }
        const menu = pointerEvent();
        if (phase === "menu") menu.preventDefault();
        controller.onContextMenu(menu);
        assert.isFalse(menu.propagationStopped);
        assert.equal(null, controller.gesture);
        assert.equal(null, controller.bridge);
        assert.equal(null, controller.gestureTimeoutId);
        assert.equal(null, controller.rocker.held);
        assert.isFalse(controller.guard.shouldSuppress());
        await controller.onPointerUp(pointerEvent({ buttons: 0 }));
        assert.equal(null, controller.guard.nativeMenuRetryPoint);
      }
    });
  });

  should("编辑器路径和已取消组合不触发摇杆或滚轮，普通画布和链接仍可画轨迹", async () => {
    await withControllerHarness(async ({ controller }) => {
      controller.rocker = new RealRockerGestureController();
      controller.settings.effectiveModules.rocker = true;
      controller.settings.effectiveModules.wheel = true;
      controller.settings.rocker.bindings = [
        { sequence: "HOLD_RIGHT_THEN_CLICK_LEFT", commandName: "goBack" },
      ];
      const calls = [];
      controller.wheel.handle = () => {
        calls.push("wheel");
        return null;
      };
      controller.dispatchBinding = () => calls.push("rocker");
      const doc = new jsdom.JSDOM(
        "<a href='/link'>链接</a><canvas></canvas>" +
          "<div class='cm-editor'></div><div contenteditable='plaintext-only'></div>",
      ).window.document;
      for (const editor of doc.querySelectorAll("div")) {
        const child = editor.appendChild(doc.createElement("span"));
        const path = { target: child, composedPath: () => [child, editor, doc.body] };
        controller.onPointerDown(pointerEvent(path));
        controller.onMouseDown(pointerEvent(path));
        assert.equal(null, controller.gesture);
        assert.equal(null, controller.rocker.held);
        await controller.onPointerUp(pointerEvent({ buttons: 0 }));
        controller.onWheel(pointerEvent(path));
        controller.onPointerDown(pointerEvent());
        controller.onMouseDown(pointerEvent());
        const second = pointerEvent({ ...path, button: 0, buttons: 3 });
        controller.onMouseDown(second);
        assert.isFalse(second.defaultPrevented);
        assert.equal(null, controller.rocker.held);
      }
      for (const kind of ["wheel", "rocker"]) {
        controller.onPointerDown(pointerEvent());
        controller.onMouseDown(pointerEvent());
        const cancelled = pointerEvent({ button: 0, buttons: 3 });
        cancelled.preventDefault();
        if (kind === "wheel") controller.onWheel(cancelled);
        else controller.onMouseDown(cancelled);
        assert.isFalse(cancelled.propagationStopped);
        assert.equal(null, controller.rocker.held);
      }
      assert.equal([], calls);
      for (const target of doc.querySelectorAll("a, canvas")) {
        controller.onPointerDown(pointerEvent({ target }));
        controller.onWheel(pointerEvent({ target }));
        controller.onPointerMove(pointerEvent({ target, clientX: 160 }));
        assert.equal("ACTIVE", controller.gesture?.state);
        const extra = pointerEvent({ button: 0, buttons: 3 });
        controller.onMouseDown(extra);
        assert.isTrue(extra.defaultPrevented);
        controller.onPointerMove(pointerEvent({ target, clientX: 180 }));
        assert.equal("ACTIVE", controller.gesture?.state);
        controller.cancelAll("test");
      }
      assert.equal(["wheel", "wheel"], calls);
    });
  });

  should(
    "arm native menu retry only for crisp early-suppressed clicks and pass second click through",
    async () => {
      await withControllerHarness(async ({ controller, document }) => {
        document.dispatch(
          "pointerdown",
          pointerEvent({ clientX: 50, clientY: 60, timeStamp: 1000 }),
        );
        const firstMenu = pointerEvent({ clientX: 50, clientY: 60, timeStamp: 1002 });
        document.dispatch("contextmenu", firstMenu);
        assert.isTrue(firstMenu.defaultPrevented);

        await controller.onPointerUp(
          pointerEvent({ clientX: 52, clientY: 61, timeStamp: 1090 }),
        );
        assert.isTrue(controller.guard.nativeMenuRetryPoint != null);

        document.dispatch(
          "pointerdown",
          pointerEvent({ clientX: 53, clientY: 62, timeStamp: 1200 }),
        );
        assert.equal(null, controller.gesture);
        const secondMenu = pointerEvent({ clientX: 53, clientY: 62, timeStamp: 1202 });
        document.dispatch("contextmenu", secondMenu);
        assert.isFalse(secondMenu.defaultPrevented);
      });
    },
  );

  should(
    "not arm native menu retry after a long hold or when no early contextmenu fired",
    async () => {
      await withControllerHarness(async ({ controller, document }) => {
        // 没有早到的 contextmenu（如 Windows/Linux）时，抬键后不启用双击重试。
        document.dispatch(
          "pointerdown",
          pointerEvent({ clientX: 50, clientY: 60, timeStamp: 1000 }),
        );
        await controller.onPointerUp(
          pointerEvent({ clientX: 50, clientY: 60, timeStamp: 1060 }),
        );
        assert.equal(null, controller.guard.nativeMenuRetryPoint);

        // 长按犹豫（> 320ms）即使拦过早到菜单，也不应启用双击重试以防打断紧随的手势。
        document.dispatch(
          "pointerdown",
          pointerEvent({ clientX: 50, clientY: 60, timeStamp: 2000 }),
        );
        document.dispatch(
          "contextmenu",
          pointerEvent({ clientX: 50, clientY: 60, timeStamp: 2002 }),
        );
        await controller.onPointerUp(
          pointerEvent({ clientX: 50, clientY: 60, timeStamp: 2450 }),
        );
        assert.equal(null, controller.guard.nativeMenuRetryPoint);
      });
    },
  );

  should(
    "not trigger rocker goBack after native context menu passthrough loses right mouseup",
    async () => {
      await withControllerHarness(async ({ controller, document }) => {
        const dispatched = [];
        controller.rocker = new RealRockerGestureController();
        controller.settings.effectiveModules.rocker = true;
        controller.settings.rocker = {
          enabled: true,
          bindings: [
            {
              id: "rocker-right-left",
              enabled: true,
              sequence: "HOLD_RIGHT_THEN_CLICK_LEFT",
              commandName: "goBack",
              options: {},
            },
          ],
        };
        controller.dispatchBinding = (binding, sourceType) => {
          dispatched.push({ commandName: binding.commandName, sourceType });
          return Promise.resolve({ ok: true });
        };

        // 1. 模拟 macOS 首次右键轻点被早拦后，第二次右键放行原生菜单（如搜索框右键粘贴）。
        document.dispatch(
          "pointerdown",
          pointerEvent({ button: 2, buttons: 2, clientX: 80, clientY: 90, timeStamp: 1000 }),
        );
        document.dispatch(
          "mousedown",
          pointerEvent({ button: 2, buttons: 2, clientX: 80, clientY: 90, timeStamp: 1001 }),
        );
        document.dispatch(
          "contextmenu",
          pointerEvent({ button: 2, buttons: 2, clientX: 80, clientY: 90, timeStamp: 1002 }),
        );
        await controller.onPointerUp(
          pointerEvent({ button: 2, buttons: 0, clientX: 80, clientY: 90, timeStamp: 1080 }),
        );
        document.dispatch(
          "mouseup",
          pointerEvent({ button: 2, buttons: 0, clientX: 80, clientY: 90, timeStamp: 1081 }),
        );
        assert.isTrue(controller.guard.nativeMenuRetryPoint != null);

        document.dispatch(
          "pointerdown",
          pointerEvent({ button: 2, buttons: 2, clientX: 81, clientY: 91, timeStamp: 1180 }),
        );
        document.dispatch(
          "mousedown",
          pointerEvent({ button: 2, buttons: 2, clientX: 81, clientY: 91, timeStamp: 1181 }),
        );
        const secondMenu = pointerEvent({
          button: 2,
          buttons: 2,
          clientX: 81,
          clientY: 91,
          timeStamp: 1182,
        });
        document.dispatch("contextmenu", secondMenu);
        assert.isFalse(secondMenu.defaultPrevented);
        assert.equal(null, controller.rocker.held);

        // 原生菜单消费了右键抬起事件，紧接着左键点击搜索按钮（buttons=1）不得误触发 goBack。
        const searchDown = pointerEvent({
          button: 0,
          buttons: 1,
          clientX: 260,
          clientY: 90,
          timeStamp: 2400,
        });
        document.dispatch("pointerdown", searchDown);
        document.dispatch("mousedown", searchDown);
        await controller.onPointerUp(
          pointerEvent({ button: 0, buttons: 0, clientX: 260, clientY: 90, timeStamp: 2450 }),
        );
        document.dispatch(
          "mouseup",
          pointerEvent({ button: 0, buttons: 0, clientX: 260, clientY: 90, timeStamp: 2451 }),
        );
        assert.isFalse(searchDown.defaultPrevented);
        assert.equal([], dispatched);

        // 2. 关闭右键菜单抑制时，原生菜单放行后同样不得遗留 rocker 按住态。
        controller.settings.mouse.suppressContextMenuAfterActivation = false;
        document.dispatch(
          "pointerdown",
          pointerEvent({ button: 2, buttons: 2, clientX: 80, clientY: 90, timeStamp: 3000 }),
        );
        document.dispatch(
          "mousedown",
          pointerEvent({ button: 2, buttons: 2, clientX: 80, clientY: 90, timeStamp: 3001 }),
        );
        const nativeMenu = pointerEvent({
          button: 2,
          buttons: 2,
          clientX: 80,
          clientY: 90,
          timeStamp: 3002,
        });
        document.dispatch("contextmenu", nativeMenu);
        assert.isFalse(nativeMenu.defaultPrevented);
        assert.equal(null, controller.rocker.held);

        const secondSearchDown = pointerEvent({
          button: 0,
          buttons: 1,
          clientX: 260,
          clientY: 90,
          timeStamp: 3500,
        });
        document.dispatch("pointerdown", secondSearchDown);
        document.dispatch("mousedown", secondSearchDown);
        await controller.onPointerUp(
          pointerEvent({ button: 0, buttons: 0, clientX: 260, clientY: 90, timeStamp: 3550 }),
        );
        document.dispatch(
          "mouseup",
          pointerEvent({ button: 0, buttons: 0, clientX: 260, clientY: 90, timeStamp: 3551 }),
        );
        assert.isFalse(secondSearchDown.defaultPrevented);
        assert.equal([], dispatched);

        // 3. 真正按住右键再点左键（buttons=3）仍应正常触发摇杆后退。
        controller.settings.mouse.suppressContextMenuAfterActivation = true;
        document.dispatch(
          "pointerdown",
          pointerEvent({ button: 2, buttons: 2, clientX: 120, clientY: 120, timeStamp: 4000 }),
        );
        document.dispatch(
          "mousedown",
          pointerEvent({ button: 2, buttons: 2, clientX: 120, clientY: 120, timeStamp: 4001 }),
        );
        const suppressedMenu = pointerEvent({
          button: 2,
          buttons: 2,
          clientX: 120,
          clientY: 120,
          timeStamp: 4002,
        });
        document.dispatch("contextmenu", suppressedMenu);
        assert.isTrue(suppressedMenu.defaultPrevented);
        const rockerLeftDown = pointerEvent({
          button: 0,
          buttons: 3,
          clientX: 120,
          clientY: 120,
          timeStamp: 4050,
        });
        document.dispatch("pointerdown", rockerLeftDown);
        document.dispatch("mousedown", rockerLeftDown);
        assert.isTrue(rockerLeftDown.defaultPrevented);
        assert.equal([{ commandName: "goBack", sourceType: "rocker" }], dispatched);
      });
    },
  );

  should(
    "yield image super drag when page handles pointerdown or mousedown, and keep normal image drag working",
    async () => {
      await withControllerHarness(async ({ controller }) => {
        const savedClassifier = globalThis.BrowserToolboxDragContextClassifier;
        const savedSuperDrag = globalThis.BrowserToolboxSuperDragController;
        const dispatched = [];
        try {
          controller.dispatchBinding = (binding, sourceType, context) => {
            dispatched.push({
              commandName: binding.commandName,
              sourceType,
              contextType: context.type,
            });
          };
          controller.settings.effectiveModules.superDrag = true;
          controller.settings.superDrag = {
            enabled: true,
            nativeBypassModifier: "Alt",
            bindings: [
              {
                id: "drag-image-download",
                context: "IMAGE",
                pattern: ["D", "R"],
                commandName: "BrowserToolbox.downloadImage",
                options: {},
              },
            ],
          };
          globalThis.BrowserToolboxDragContextClassifier = {
            selectedTextAtTarget: () => "",
          };
          globalThis.BrowserToolboxSuperDragController = class FakeSuperDrag {
            constructor(settings) {
              this.settings = settings;
              this.context = null;
              this.active = false;
              this.cancelled = false;
            }
            pointerDown() {
              this.context = { type: "IMAGE", imageUrl: "https://example.test/photo.png" };
              return true;
            }
            pointerMove() {
              this.active = true;
              return { activated: true, points: [{ x: 0, y: 0 }, { x: 40, y: 40 }], pattern: ["D", "R"] };
            }
            pointerUp() {
              return {
                active: this.active,
                context: this.context,
                pattern: ["D", "R"],
                binding: this.settings.bindings[0],
              };
            }
            cancel() {
              this.cancelled = true;
              this.active = false;
            }
          };

          const makeImage = () => {
            const attrs = new Map();
            const capturedIds = new Set();
            const img = {
              closest: (selector) => selector.includes("img") ? img : null,
              getAttribute: (name) => attrs.has(name) ? attrs.get(name) : null,
              setAttribute: (name, value) => attrs.set(name, value),
              removeAttribute: (name) => attrs.delete(name),
              setPointerCapture: (id) => capturedIds.add(id),
              hasPointerCapture: (id) => capturedIds.has(id),
            };
            return img;
          };

          // 1. 页面在 mousedown 阶段 preventDefault（如放大图片拖拽平移）时，应退让并恢复 draggable。
          const panImage = makeImage();
          const down1 = pointerEvent({ button: 0, buttons: 1, target: panImage, pointerId: 11 });
          controller.onPointerDown(down1);
          assert.isFalse(down1.defaultPrevented);
          assert.isFalse(down1.propagationStopped);
          assert.equal("false", panImage.getAttribute("draggable"));
          controller.onPointerDownBubble(down1);

          const mouseDown1 = pointerEvent({ button: 0, buttons: 1, target: panImage });
          controller.onMouseDown(mouseDown1);
          mouseDown1.preventDefault();
          controller.onMouseDownBubble(mouseDown1);
          assert.equal(null, controller.drag);
          assert.equal(null, panImage.getAttribute("draggable"));

          const move1 = pointerEvent({ button: 0, buttons: 1, clientX: 160, clientY: 160, target: panImage });
          controller.onPointerMove(move1);
          await controller.onPointerUp(pointerEvent({ button: 0, buttons: 0, target: panImage }));
          assert.isFalse(move1.defaultPrevented);
          assert.equal([], dispatched);

          // 2. 页面在 pointerdown 阶段声明指针捕获（即使未 preventDefault）也应退让。
          const captureImage = makeImage();
          const down2 = pointerEvent({
            button: 0,
            buttons: 1,
            target: captureImage,
            pointerId: 12,
            composedPath: () => [captureImage],
          });
          controller.onPointerDown(down2);
          captureImage.setPointerCapture(12);
          controller.onPointerDownBubble(down2);
          assert.equal(null, controller.drag);
          assert.equal(null, captureImage.getAttribute("draggable"));

          // 3. 页面即使在 mousedown 同时调用 stopPropagation + preventDefault，首次 pointermove 也应退让。
          const stopImage = makeImage();
          const down3 = pointerEvent({ button: 0, buttons: 1, target: stopImage, pointerId: 13 });
          controller.onPointerDown(down3);
          controller.onPointerDownBubble(down3);
          const mouseDown3 = pointerEvent({ button: 0, buttons: 1, target: stopImage });
          controller.onMouseDown(mouseDown3);
          mouseDown3.preventDefault();
          mouseDown3.stopPropagation();
          controller.onPointerMove(
            pointerEvent({ button: 0, buttons: 1, clientX: 180, clientY: 180, target: stopImage }),
          );
          await controller.onPointerUp(pointerEvent({ button: 0, buttons: 0, target: stopImage }));
          assert.equal(null, controller.drag);
          assert.equal([], dispatched);

          // 4. 页面未接管的普通图片：冒泡阶段阻止原生图片拖拽，拖完后正常派发下载图片命令。
          const normalImage = makeImage();
          const down4 = pointerEvent({ button: 0, buttons: 1, target: normalImage, pointerId: 14 });
          controller.onPointerDown(down4);
          controller.onPointerDownBubble(down4);
          const mouseDown4 = pointerEvent({ button: 0, buttons: 1, target: normalImage });
          controller.onMouseDown(mouseDown4);
          controller.onMouseDownBubble(mouseDown4);
          assert.isTrue(mouseDown4.defaultPrevented);
          controller.onPointerMove(
            pointerEvent({ button: 0, buttons: 1, clientX: 160, clientY: 160, target: normalImage }),
          );
          await controller.onPointerUp(
            pointerEvent({ button: 0, buttons: 0, clientX: 160, clientY: 160, target: normalImage }),
          );
          assert.equal(null, normalImage.getAttribute("draggable"));
          assert.equal(
            [{
              commandName: "BrowserToolbox.downloadImage",
              sourceType: "superDrag",
              contextType: "IMAGE",
            }],
            dispatched,
          );
        } finally {
          if (savedClassifier === undefined) delete globalThis.BrowserToolboxDragContextClassifier;
          else globalThis.BrowserToolboxDragContextClassifier = savedClassifier;
          if (savedSuperDrag === undefined) delete globalThis.BrowserToolboxSuperDragController;
          else globalThis.BrowserToolboxSuperDragController = savedSuperDrag;
        }
      });
    },
  );

  should("扩展更新成孤儿脚本（chrome.runtime.id 失效）时自动卸载并放行原生右键", async () => {
    await withControllerHarness(async ({ controller, document: doc }) => {
      const hadId = Object.hasOwn(globalThis.chrome.runtime, "id");
      const savedId = globalThis.chrome.runtime.id;
      try {
        globalThis.chrome.runtime.id = undefined;
        assert.isFalse(controller.isExtensionContextValid());
        const down = pointerEvent({ button: 2, buttons: 2, clientX: 20, clientY: 20 });
        controller.onPointerDown(down);
        assert.isFalse(controller.initialized);
        assert.equal(0, controller.listeners.length);
        assert.equal(null, controller.gesture);
        assert.isFalse(down.defaultPrevented);
        const menu = pointerEvent({ button: 2, buttons: 0, clientX: 20, clientY: 20 });
        doc.dispatch("contextmenu", menu);
        assert.isFalse(menu.defaultPrevented);
      } finally {
        if (hadId) globalThis.chrome.runtime.id = savedId;
        else delete globalThis.chrome.runtime.id;
      }
    });
  });

  should("手势抬手阶段优先通过 bridge.ensureReadyForDispatch 自愈并执行命令", async () => {
    await withControllerHarness(async ({ controller }) => {
      let ensureCalled = 0;
      const dispatched = [];
      const binding = { id: "g-left", pattern: ["L"], commandName: "goBack", options: {} };
      controller.settings.mouse.bindings = [binding];
      controller.dispatchBinding = (matchedBinding, sourceType) => {
        dispatched.push({ commandName: matchedBinding.commandName, sourceType });
        return Promise.resolve({ ok: true, code: "OK" });
      };
      const savedFind = testRecognizer.find;
      const savedBridge = globalThis.BrowserToolboxFrameGestureBridge;
      const savedSession = globalThis.BrowserToolboxGestureSession;
      try {
        globalThis.BrowserToolboxGestureSession = RealGestureSession;
        testRecognizer.find = (pattern) => ({
          pattern,
          exact: pattern.join("") === "L" ? binding : null,
        });
        globalThis.BrowserToolboxFrameGestureBridge = class RecoveringBridge {
          start() {}
          update() {}
          waitUntilReady() {
            return Promise.resolve(false);
          }
          ensureReadyForDispatch() {
            ensureCalled += 1;
            return Promise.resolve(true);
          }
          cancel() {}
          finish() {}
        };

        controller.onPointerDown(
          pointerEvent({ button: 2, buttons: 2, clientX: 200, clientY: 120, timeStamp: 100 }),
        );
        controller.onPointerMove(
          pointerEvent({ button: 2, buttons: 2, clientX: 120, clientY: 120, timeStamp: 130 }),
        );
        await controller.onPointerUp(
          pointerEvent({ button: 2, buttons: 0, clientX: 120, clientY: 120, timeStamp: 160 }),
        );
        assert.equal(1, ensureCalled);
        assert.equal([{ commandName: "goBack", sourceType: "mouseGesture" }], dispatched);
      } finally {
        testRecognizer.find = savedFind;
        globalThis.BrowserToolboxFrameGestureBridge = savedBridge;
        globalThis.BrowserToolboxGestureSession = savedSession;
      }
    });
  });
});
