import "../../test_helper.js";
import "../../../../content_scripts/mouse/wheel_gesture_controller.js";

context("Wheel gesture controller", () => {
  should("accumulate a threshold and respect cooldown", () => {
    const controller = new BrowserToolboxWheelGestureController();
    const settings = { enabled: true, threshold: 80, cooldownMs: 180 };
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 40, now: 1000, settings }));
    assert.equal(
      { button: "RIGHT_BUTTON", direction: "DOWN" },
      controller.handle({ buttons: 2, deltaY: 50, now: 1000, settings }),
    );
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 100, now: 1100, settings }));
    assert.equal(
      { button: "RIGHT_BUTTON", direction: "UP" },
      controller.handle({ buttons: 2, deltaY: -180, now: 1300, settings }),
    );
  });

  should("handle all held buttons, invalid input and continuous accumulation", () => {
    const controller = new BrowserToolboxWheelGestureController();
    const settings = {
      enabled: true,
      threshold: 80,
      cooldownMs: 180,
      continuousTabSwitching: true,
    };
    assert.equal(null, controller.handle({ buttons: 0, deltaY: 100, now: 1, settings }));
    assert.equal(null, controller.handle({ buttons: 1, deltaY: Number.NaN, now: 1, settings }));
    assert.equal(
      { button: "LEFT_BUTTON", direction: "UP" },
      controller.handle({
        buttons: 1,
        deltaY: -100,
        now: 1000,
        settings,
      }),
    );
    assert.equal(
      { button: "MIDDLE_BUTTON", direction: "DOWN" },
      controller.handle({
        buttons: 4,
        deltaY: 100,
        now: 1000,
        settings,
      }),
    );
    assert.equal(
      { button: "RIGHT_BUTTON", direction: "DOWN" },
      controller.handle({
        buttons: 2,
        deltaY: 100,
        now: 1000,
        settings,
      }),
    );
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 100, now: 1100, settings }));
    assert.equal(
      null,
      controller.handle({ buttons: 2, deltaY: 100, now: 1100, settings: { enabled: false } }),
    );
    controller.reset();
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 1, now: 1, settings }));
  });

  should("clear accumulation and cooldown when a physical button is released", () => {
    const controller = new BrowserToolboxWheelGestureController();
    const settings = { enabled: true, threshold: 80, cooldownMs: 180 };
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 40, now: 1000, settings }));
    controller.release(2);
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 40, now: 1001, settings }));
    assert.equal(
      { button: "RIGHT_BUTTON", direction: "DOWN" },
      controller.handle({ buttons: 2, deltaY: 40, now: 1002, settings }),
    );
    controller.release(2);
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 40, now: 1003, settings }));
    controller.handle({ buttons: 2, deltaY: 40, now: 1004, settings });
    assert.equal(null, controller.handle({ buttons: 0, deltaY: 0, now: 1005, settings }));
    assert.equal(null, controller.handle({ buttons: 2, deltaY: 40, now: 1006, settings }));
    assert.equal("RIGHT_BUTTON", BrowserToolboxWheelButtonName(2));
  });

  for (
    const { buttons, button, releaseButton } of [
      { buttons: 1, button: "LEFT_BUTTON", releaseButton: 0 },
      { buttons: 2, button: "RIGHT_BUTTON", releaseButton: 2 },
    ]
  ) {
    for (const continuousTabSwitching of [false, true]) {
      const mode = continuousTabSwitching ? "连续模式" : "普通模式";

      should(`${button} ${mode} 冷却期累计后换向时执行当前方向`, () => {
        const controller = new BrowserToolboxWheelGestureController();
        const settings = { enabled: true, threshold: 80, cooldownMs: 180, continuousTabSwitching };
        const handle = (deltaY, now) => controller.handle({ buttons, deltaY, now, settings });

        assert.equal({ button, direction: "DOWN" }, handle(100, 1000));
        assert.equal(null, handle(100, 1050));
        assert.equal(null, handle(100, 1100));
        assert.equal({ button, direction: "UP" }, handle(-100, 1900));
        assert.equal({ button, direction: "DOWN" }, handle(100, 2100));
      });

      should(`${button} ${mode} 在冷却期换向后仍须达到新方向阈值`, () => {
        const controller = new BrowserToolboxWheelGestureController();
        const settings = { enabled: true, threshold: 80, cooldownMs: 180, continuousTabSwitching };
        const handle = (deltaY, now) => controller.handle({ buttons, deltaY, now, settings });

        assert.equal({ button, direction: "DOWN" }, handle(80, 1000));
        assert.equal(null, handle(60, 1050));
        assert.equal(null, handle(-40, 1100));
        assert.equal(null, handle(-39, 1180));
        assert.equal({ button, direction: "UP" }, handle(-1, 1181));
      });

      should(`${button} ${mode} 水平滚动不触发冷却期积压且保留同向累计`, () => {
        const controller = new BrowserToolboxWheelGestureController();
        const settings = { enabled: true, threshold: 80, cooldownMs: 180, continuousTabSwitching };
        const handle = (deltaY, now) => controller.handle({ buttons, deltaY, now, settings });

        assert.equal({ button, direction: "DOWN" }, handle(80, 1000));
        assert.equal(null, handle(100, 1050));
        assert.equal(null, handle(0, 1100));
        assert.equal(null, handle(0, 1180));
        assert.equal(null, handle(0, 1181));
        assert.equal({ button, direction: "DOWN" }, handle(1, 1182));
      });

      should(`${button} ${mode} 水平滚动后换向不执行积压的旧方向`, () => {
        const controller = new BrowserToolboxWheelGestureController();
        const settings = { enabled: true, threshold: 80, cooldownMs: 180, continuousTabSwitching };
        const handle = (deltaY, now) => controller.handle({ buttons, deltaY, now, settings });

        assert.equal({ button, direction: "DOWN" }, handle(80, 1000));
        assert.equal(null, handle(100, 1050));
        assert.equal(null, handle(0, 1180));
        assert.equal(null, handle(-79, 1181));
        assert.equal({ button, direction: "UP" }, handle(-1, 1182));
      });

      should(`${button} ${mode} 松键和无按键事件清除余量及冷却`, () => {
        const controller = new BrowserToolboxWheelGestureController();
        const settings = { enabled: true, threshold: 80, cooldownMs: 180, continuousTabSwitching };
        const handle = (deltaY, now) => controller.handle({ buttons, deltaY, now, settings });

        assert.equal({ button, direction: "DOWN" }, handle(100, 1000));
        assert.equal(null, handle(100, 1050));
        controller.release(releaseButton);
        assert.equal(null, handle(-79, 1100));
        assert.equal({ button, direction: "UP" }, handle(-1, 1101));
        assert.equal(null, handle(-60, 1110));
        assert.equal(null, controller.handle({ buttons: 0, deltaY: 0, now: 1111, settings }));
        assert.equal(null, handle(79, 1112));
        assert.equal({ button, direction: "DOWN" }, handle(1, 1113));
      });

      should(`${button} ${mode} 同方向小步累计并保留既有余量语义`, () => {
        const controller = new BrowserToolboxWheelGestureController();
        const settings = { enabled: true, threshold: 80, cooldownMs: 180, continuousTabSwitching };
        const handle = (deltaY, now) => controller.handle({ buttons, deltaY, now, settings });

        assert.equal({ button, direction: "DOWN" }, handle(180, 1000));
        assert.equal(null, handle(30, 1100));
        assert.equal(null, handle(continuousTabSwitching ? 29 : 49, 1180));
        assert.equal({ button, direction: "DOWN" }, handle(1, 1181));
        assert.equal({ button, direction: "DOWN" }, handle(200, 1361));
        assert.equal(null, handle(continuousTabSwitching ? 39 : 79, 1541));
        assert.equal({ button, direction: "DOWN" }, handle(1, 1542));
      });
    }
  }

  should("未达到阈值时换向也从新方向重新累计", () => {
    const controller = new BrowserToolboxWheelGestureController();
    const settings = { enabled: true, threshold: 80, cooldownMs: 180 };
    const handle = (deltaY, now) => controller.handle({ buttons: 2, deltaY, now, settings });

    assert.equal(null, handle(60, 1000));
    assert.equal(null, handle(0, 1001));
    assert.equal(null, handle(-1, 1002));
    assert.equal(null, handle(-78, 1003));
    assert.equal({ button: "RIGHT_BUTTON", direction: "UP" }, handle(-1, 1004));
  });

  should("水平滚动不清除未达到阈值的同向小步累计", () => {
    const controller = new BrowserToolboxWheelGestureController();
    const settings = { enabled: true, threshold: 80, cooldownMs: 180 };
    const handle = (deltaY, now) => controller.handle({ buttons: 1, deltaY, now, settings });

    assert.equal(null, handle(30, 1000));
    assert.equal(null, handle(0, 1001));
    assert.equal(null, handle(49, 1002));
    assert.equal({ button: "LEFT_BUTTON", direction: "DOWN" }, handle(1, 1003));
  });

  should("零冷却连续模式换向不受上一次动作余量影响", () => {
    const controller = new BrowserToolboxWheelGestureController();
    const settings = { enabled: true, threshold: 80, cooldownMs: 0, continuousTabSwitching: true };
    const handle = (deltaY, now) => controller.handle({ buttons: 1, deltaY, now, settings });

    assert.equal({ button: "LEFT_BUTTON", direction: "DOWN" }, handle(100, 1000));
    assert.equal(null, handle(-60, 1001));
    assert.equal({ button: "LEFT_BUTTON", direction: "UP" }, handle(-20, 1002));
  });

  should("左右键分别保存方向和累计值", () => {
    const controller = new BrowserToolboxWheelGestureController();
    const settings = { enabled: true, threshold: 80, cooldownMs: 180 };
    const handle = (buttons, deltaY, now) => controller.handle({ buttons, deltaY, now, settings });

    assert.equal(null, handle(1, 50, 1000));
    assert.equal(null, handle(2, -40, 1001));
    assert.equal(null, handle(1, -50, 1002));
    assert.equal({ button: "RIGHT_BUTTON", direction: "UP" }, handle(2, -40, 1003));
    assert.equal({ button: "LEFT_BUTTON", direction: "UP" }, handle(1, -30, 1004));
  });
});
