import "../../test_helper.js";
import "../../../../content_scripts/mouse/rocker_gesture_controller.js";

context("Rocker gesture controller", () => {
  should("recognize both button orders and cancel incomplete input", () => {
    const controller = new BrowserToolboxRockerGestureController();
    assert.equal(null, controller.pointerDown(2));
    assert.equal("HOLD_RIGHT_THEN_CLICK_LEFT", controller.pointerDown(0));
    assert.isTrue(controller.pointerUp(0));
    assert.isTrue(controller.pointerUp(2));
    assert.equal(null, controller.pointerDown(0));
    assert.equal("HOLD_LEFT_THEN_CLICK_RIGHT", controller.pointerDown(2));
  });

  should("ignore invalid or repeated buttons and clear suppression", () => {
    const controller = new BrowserToolboxRockerGestureController();
    assert.equal(null, controller.pointerDown(1));
    assert.equal(null, controller.pointerDown(2));
    assert.equal(null, controller.pointerDown(2));
    assert.isFalse(controller.pointerUp(0));
    controller.cancel();
    assert.isFalse(controller.pointerUp(2));
    assert.equal(null, controller.pointerDown(0));
    assert.equal("HOLD_LEFT_THEN_CLICK_RIGHT", controller.pointerDown(2));
    assert.isTrue(controller.pointerUp(2));
    assert.isTrue(controller.pointerUp(0));
  });

  should("reset stale held button when buttons bitmask shows previous button was released", () => {
    const controller = new BrowserToolboxRockerGestureController();
    assert.equal(null, controller.pointerDown(2, 2));
    // 模拟原生右键菜单吞掉右键抬起事件后，用户直接左键点击页面按钮（buttons 仅包含左键 1）。
    assert.equal(null, controller.pointerDown(0, 1));
    assert.equal(0, controller.held);
    assert.isFalse(controller.suppressed);
    assert.isFalse(controller.pointerUp(0, 0));
    assert.equal(null, controller.held);

    // 反向也同理：左键残留后单按右键（buttons=2）不应误触发前进。
    assert.equal(null, controller.pointerDown(0, 1));
    assert.equal(null, controller.pointerDown(2, 2));
    assert.equal(2, controller.held);
    assert.isFalse(controller.pointerUp(0, 0));
    assert.equal(null, controller.held);

    // 真正按住右键再点左键（buttons=3）仍应触发摇杆后退，并抑制对应抬键。
    assert.equal(null, controller.pointerDown(2, 2));
    assert.equal("HOLD_RIGHT_THEN_CLICK_LEFT", controller.pointerDown(0, 3));
    assert.isTrue(controller.pointerUp(0, 2));
    assert.equal(2, controller.held);
    assert.isTrue(controller.pointerUp(2, 0));
    assert.equal(null, controller.held);
    assert.isFalse(controller.pointerUp(2, 0));

    // 真正按住左键再点右键（buttons=3）仍应触发摇杆前进。
    assert.equal(null, controller.pointerDown(0, 1));
    assert.equal("HOLD_LEFT_THEN_CLICK_RIGHT", controller.pointerDown(2, 3));
    assert.isTrue(controller.pointerUp(2, 1));
    assert.isTrue(controller.pointerUp(0, 0));
  });
});
