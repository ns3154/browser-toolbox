// 摇杆手势只在第二个按键按下且首键物理状态仍保持按下时完成，未完成组合不抑制原生点击。
(function () {
  const BUTTON_MASKS = Object.freeze({ 0: 1, 2: 2 });

  function isButtonPressed(button, buttons) {
    const mask = BUTTON_MASKS[button] || 0;
    return mask !== 0 && (buttons & mask) !== 0;
  }

  class RockerGestureController {
    constructor() {
      this.held = null;
      this.suppressed = false;
    }

    pointerDown(button, buttons) {
      if (button !== 0 && button !== 2) return null;
      if (this.held == null) {
        this.held = button;
        this.suppressed = false;
        return null;
      }
      if (this.held === button) {
        // 再次收到同键按下说明上一次抬键事件已丢失，清掉残留抑制标记后重新追踪。
        this.suppressed = false;
        return null;
      }
      if (Number.isInteger(buttons) && !isButtonPressed(this.held, buttons)) {
        // 首键在当前物理按键掩码中已松开（例如原生右键菜单吞掉了 mouseup），重置陈旧状态而非误触发摇杆。
        this.held = button;
        this.suppressed = false;
        return null;
      }
      const result = this.held === 2 && button === 0
        ? "HOLD_RIGHT_THEN_CLICK_LEFT"
        : this.held === 0 && button === 2
        ? "HOLD_LEFT_THEN_CLICK_RIGHT"
        : null;
      if (result) this.suppressed = true;
      return result;
    }

    pointerUp(button, buttons) {
      const suppressed = this.suppressed;
      if (
        button === this.held ||
        (this.held != null && Number.isInteger(buttons) && !isButtonPressed(this.held, buttons))
      ) {
        this.held = null;
      }
      if (this.suppressed && this.held == null) this.suppressed = false;
      return suppressed;
    }

    cancel() {
      this.held = null;
      this.suppressed = false;
    }
  }

  globalThis.BrowserToolboxRockerGestureController = RockerGestureController;
})();
