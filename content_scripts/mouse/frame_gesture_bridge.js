// Frame 只发送方向摘要，不发送鼠标坐标；手势期间使用短生命周期 Port 绑定会话。
(function () {
  const GESTURE_PORT_NAME = "browserToolbox.gesture";
  const GESTURE_READY_TIMEOUT_MS = 2000;
  const MAX_TRANSIENT_RETRIES = 1;
  const TRANSIENT_RETRY_DELAY_MS = 40;

  class FrameGestureBridge {
    constructor({
      runtimeApi = globalThis.chrome?.runtime,
      retryDelayMs = TRANSIENT_RETRY_DELAY_MS,
      readyTimeoutMs = GESTURE_READY_TIMEOUT_MS,
    } = {}) {
      this.runtimeApi = runtimeApi;
      this.retryDelayMs = retryDelayMs;
      this.readyTimeoutMs = readyTimeoutMs;
      this.requestId = null;
      this.lastDirection = null;
      this.port = null;
      this.readyPromise = Promise.resolve(true);
      this.resolveReady = null;
      this.readyTimer = null;
      this.retryTimer = null;
      this.messageListener = null;
      this.disconnectListener = null;
      this.sessionToken = 0;
      this.accepted = false;
      this.rejected = false;
      this.droppedAfterAccept = false;
      this.retriesUsed = 0;
      this.recoveryUsed = false;
      this.closedByCaller = false;
    }

    hasLiveRuntimeId() {
      return typeof this.runtimeApi?.id === "string" && this.runtimeApi.id.length > 0;
    }

    start(requestId) {
      this.close();
      this.sessionToken += 1;
      this.requestId = requestId;
      this.lastDirection = null;
      this.accepted = false;
      this.rejected = false;
      this.droppedAfterAccept = false;
      this.retriesUsed = 0;
      this.recoveryUsed = false;
      this.closedByCaller = false;
      this.beginReadyWait();
      this.openPort(this.sessionToken);
    }

    beginReadyWait() {
      this.clearReadyTimer();
      this.readyPromise = new Promise((resolve) => {
        this.resolveReady = resolve;
        // Service Worker 冷启动可能与配置读取并行发生，给首个手势留出完整的启动窗口。
        this.readyTimer = setTimeout(() => {
          this.finishReady(false);
          this.detachPort();
        }, this.readyTimeoutMs);
      });
    }

    openPort(token) {
      if (token !== this.sessionToken || !this.requestId || this.closedByCaller) return;
      this.detachPort();
      try {
        const port = this.runtimeApi?.connect?.({ name: GESTURE_PORT_NAME });
        if (
          !port?.postMessage ||
          !port.onMessage?.addListener ||
          !port.onDisconnect?.addListener
        ) throw new Error("Gesture Port is unavailable.");
        this.port = port;
        // 已关闭通道的迟到消息/断开回调不能清除下一次手势的新通道。
        this.messageListener = (message) => {
          if (this.port === port && token === this.sessionToken) this.handleMessage(message);
        };
        this.disconnectListener = () => {
          if (this.port === port && token === this.sessionToken) this.handleDisconnect(token);
        };
        port.onMessage.addListener(this.messageListener);
        port.onDisconnect.addListener(this.disconnectListener);
        port.postMessage({
          handler: "browserToolbox.gestureStart",
          requestId: this.requestId,
        });
        if (this.lastDirection) {
          port.postMessage({
            handler: "browserToolbox.gestureUpdate",
            requestId: this.requestId,
            direction: this.lastDirection,
          });
        }
      } catch (_) {
        this.handleDisconnect(token);
      }
    }

    waitUntilReady() {
      return this.readyPromise;
    }

    async ensureReadyForDispatch() {
      const ready = await this.waitUntilReady();
      if (ready && this.port && !this.droppedAfterAccept) return true;
      // 握手成功后若 Service Worker 在手势绘制期间休眠断开，抬手前用同一 requestId 重建一次会话。
      if (
        !this.droppedAfterAccept ||
        this.rejected ||
        this.closedByCaller ||
        this.recoveryUsed ||
        !this.requestId ||
        !this.hasLiveRuntimeId()
      ) {
        return ready && Boolean(this.port);
      }
      this.recoveryUsed = true;
      this.droppedAfterAccept = false;
      this.accepted = false;
      this.beginReadyWait();
      this.openPort(this.sessionToken);
      return await this.waitUntilReady();
    }

    update(direction) {
      if (!this.requestId || direction === this.lastDirection) return;
      this.lastDirection = direction;
      if (!this.port) return;
      try {
        this.port.postMessage({
          handler: "browserToolbox.gestureUpdate",
          requestId: this.requestId,
          direction,
        });
      } catch (_) {
        this.handleDisconnect(this.sessionToken);
      }
    }

    finish(pattern) {
      this.closedByCaller = true;
      if (this.requestId && this.port) {
        try {
          this.port.postMessage({
            handler: "browserToolbox.gestureFinish",
            requestId: this.requestId,
            pattern,
          });
        } catch (_) {
          // Port 已失效时仍需关闭本地引用，避免下次手势复用旧会话。
        }
      }
      this.close();
    }

    cancel() {
      this.closedByCaller = true;
      if (this.requestId && this.port) {
        try {
          this.port.postMessage({
            handler: "browserToolbox.gestureCancel",
            requestId: this.requestId,
          });
        } catch (_) {
          // Port 已失效时 Service Worker 会通过 onDisconnect 清理对应会话。
        }
      }
      this.close();
    }

    clearReadyTimer() {
      if (this.readyTimer != null) {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
      }
    }

    clearRetryTimer() {
      if (this.retryTimer != null) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
    }

    detachPort() {
      const port = this.port;
      this.port = null;
      port?.onMessage?.removeListener?.(this.messageListener);
      port?.onDisconnect?.removeListener?.(this.disconnectListener);
      this.messageListener = this.disconnectListener = null;
      try {
        port?.disconnect?.();
      } catch (_) {
        // 关闭失效 Port 不应阻断本地手势状态清理。
      }
    }

    close() {
      this.closedByCaller = true;
      this.clearRetryTimer();
      this.finishReady(false);
      this.detachPort();
      this.requestId = null;
      this.lastDirection = null;
      this.accepted = false;
      this.rejected = false;
      this.droppedAfterAccept = false;
    }

    handleMessage(message) {
      if (!this.requestId || !message || typeof message !== "object") return;
      if (typeof message.accepted === "boolean") {
        if (message.accepted) {
          this.accepted = true;
          this.droppedAfterAccept = false;
        } else {
          // 服务端显式拒绝（如维护暂停或越权）时必须立即终止，绝不触发重连重试。
          this.rejected = true;
        }
        this.finishReady(message.accepted);
      }
    }

    handleDisconnect(token) {
      if (token !== this.sessionToken || this.closedByCaller) return;
      this.detachPort();
      if (this.rejected || !this.requestId) {
        this.close();
        return;
      }
      if (this.accepted) {
        // 握手成功后在抬手前断连：保留 requestId，交由抬手阶段按需重建会话。
        if (this.hasLiveRuntimeId()) {
          this.droppedAfterAccept = true;
        } else {
          this.close();
        }
        return;
      }
      // 仅当扩展本身仍存活（存在有效 runtime.id）且处于首次握手期时，才对 SW 休眠瞬断重试一次。
      if (this.hasLiveRuntimeId() && this.retriesUsed < MAX_TRANSIENT_RETRIES && this.resolveReady) {
        this.retriesUsed += 1;
        this.clearRetryTimer();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (token === this.sessionToken && !this.closedByCaller && this.resolveReady) {
            this.openPort(token);
          }
        }, this.retryDelayMs);
        return;
      }
      this.close();
    }

    finishReady(accepted) {
      if (!this.resolveReady) return;
      this.clearReadyTimer();
      const resolve = this.resolveReady;
      this.resolveReady = null;
      resolve(accepted);
    }
  }

  globalThis.BrowserToolboxFrameGestureBridge = FrameGestureBridge;
})();
