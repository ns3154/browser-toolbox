import "../../test_helper.js";
import "../../../../content_scripts/mouse/context_menu_guard.js";

context("Context menu guard", () => {
  should("keep suppressing the menu after an active gesture is cleaned up", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.activate();
    guard.armForContextMenu();
    guard.deactivate();

    assert.isTrue(guard.shouldSuppress());
    guard.consume();
    assert.isFalse(guard.shouldSuppress());
  });

  should("not arm a second suppression after the menu was handled while active", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.activate();
    guard.consume();
    guard.armForContextMenu();
    guard.deactivate();

    assert.isFalse(guard.shouldSuppress());
  });

  should("expire a delayed suppression without affecting a later ordinary click", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.activate();
    guard.armForContextMenu(-1);
    guard.deactivate();

    assert.isFalse(guard.shouldSuppress());
  });

  should("not arm suppression before a gesture crosses its activation threshold", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.armForContextMenu();

    assert.isFalse(guard.shouldSuppress());
  });

  should("suppress the early menu while a right-button gesture is pending", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.startPendingGesture();

    assert.isTrue(guard.provisional);
    assert.isFalse(guard.earlyContextMenuSuppressed);
    assert.isTrue(guard.shouldSuppress());
    guard.consume();
    assert.isTrue(guard.earlyContextMenuSuppressed);
    assert.isFalse(guard.contextMenuSeen);
    assert.isTrue(guard.shouldSuppress());

    guard.activate();
    assert.isFalse(guard.provisional);
    assert.isTrue(guard.active);
    assert.isFalse(guard.contextMenuSeen);
  });

  should("显式传入的重试范围独立于默认值，仍只能消费一次", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.armNativeMenuRetry({ x: 20, y: 30 }, 200, 1000);
    assert.isTrue(guard.consumeNativeMenuRetry({ x: 23, y: 34 }, 5, 1200));
    assert.isFalse(guard.consumeNativeMenuRetry({ x: 23, y: 34 }, 5, 1200));
    guard.armNativeMenuRetry({ x: 20, y: 30 }, 200, 2000);
    assert.isFalse(guard.consumeNativeMenuRetry({ x: 26, y: 30 }, 5, 2100));
    guard.armNativeMenuRetry({ x: 20, y: 30 }, 200, 3000);
    assert.isFalse(guard.consumeNativeMenuRetry({ x: 20, y: 30 }, 5, 3201));
  });

  should("在松开后恰好 400 毫秒、距松开位置 10 像素时只放行一次", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.armNativeMenuRetry({ x: 20, y: 30 }, undefined, 1000);

    assert.isTrue(guard.consumeNativeMenuRetry({ x: 26, y: 38 }, undefined, 1400));
    assert.isFalse(guard.consumeNativeMenuRetry({ x: 20, y: 30 }, undefined, 1400));
  });

  should("距松开位置超过 10 像素即使未超时也消耗重试机会", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.armNativeMenuRetry({ x: 20, y: 30 }, undefined, 1000);

    assert.isFalse(guard.consumeNativeMenuRetry({ x: 27, y: 38 }, undefined, 1100));
    assert.isFalse(guard.consumeNativeMenuRetry({ x: 20, y: 30 }, undefined, 1101));
  });

  should("松开后 401 毫秒即使原地按下也拒绝并清除重试", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.armNativeMenuRetry({ x: 20, y: 30 }, undefined, 1000);

    assert.isFalse(guard.consumeNativeMenuRetry({ x: 20, y: 30 }, undefined, 1401));
    assert.equal(null, guard.nativeMenuRetryPoint);
    assert.equal(0, guard.nativeMenuRetryUntil);
  });

  should("reset active and delayed suppression after a cancelled session", () => {
    const guard = new BrowserToolboxContextMenuGuard();
    guard.activate();
    guard.armForContextMenu();

    guard.reset();

    assert.isFalse(guard.active);
    assert.isFalse(guard.provisional);
    assert.isFalse(guard.pending);
    assert.isFalse(guard.shouldSuppress());
    assert.isFalse(guard.contextMenuSeen);
    assert.equal(null, guard.nativeMenuRetryPoint);
  });
});
