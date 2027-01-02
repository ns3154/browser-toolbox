/**
 * 跨 frame 手势桥接器的单元测试。
 * 测试输入为模拟指针事件，输出为 runtime 消息序列断言。
 */
import "../../test_helper.js";
import "../../../../content_scripts/mouse/frame_gesture_bridge.js";

context("Frame gesture bridge", () => {
  should("旧通道已排队的消息和断开不能批准或清除新的手势", async () => {
    const ports = [createPort(), createPort()];
    const bridge = new BrowserToolboxFrameGestureBridge({
      runtimeApi: { connect: () => ports.shift() },
    });
    bridge.start("synthetic-first");
    const lateMessage = bridge.messageListener;
    const lateDisconnect = bridge.disconnectListener;
    bridge.start("synthetic-second");
    const currentPort = bridge.port;
    lateMessage({ accepted: true });
    lateDisconnect();
    assert.equal(currentPort, bridge.port);
    assert.equal("synthetic-second", bridge.requestId);
    assert.isTrue(bridge.resolveReady != null);
    currentPort.emitMessage({ accepted: true });
    assert.isTrue(await bridge.waitUntilReady());
    bridge.close();
  });
  function createPort() {
    const messageListeners = [];
    const disconnectListeners = [];
    return {
      messages: [],
      disconnected: false,
      onMessage: {
        addListener(listener) {
          messageListeners.push(listener);
        },
      },
      onDisconnect: {
        addListener(listener) {
          disconnectListeners.push(listener);
        },
      },
      postMessage(message) {
        this.messages.push(message);
      },
      disconnect() {
        this.disconnected = true;
        for (const listener of disconnectListeners) listener();
      },
      emitMessage(message) {
        for (const listener of messageListeners) listener(message);
      },
    };
  }

  should("use one short-lived Port for the complete gesture", async () => {
    const port = createPort();
    let connectOptions;
    const runtimeApi = {
      connect(options) {
        connectOptions = options;
        return port;
      },
    };
    const bridge = new BrowserToolboxFrameGestureBridge({ runtimeApi });

    bridge.start("request-1234");
    assert.equal({ name: "browserToolbox.gesture" }, connectOptions);
    assert.equal(
      { handler: "browserToolbox.gestureStart", requestId: "request-1234" },
      port.messages[0],
    );
    port.emitMessage({ accepted: true });
    assert.isTrue(await bridge.waitUntilReady());

    bridge.update("R");
    bridge.update("R");
    bridge.update("D");
    assert.equal(3, port.messages.length);
    assert.equal(
      { handler: "browserToolbox.gestureUpdate", requestId: "request-1234", direction: "R" },
      port.messages[1],
    );
    assert.equal(
      { handler: "browserToolbox.gestureUpdate", requestId: "request-1234", direction: "D" },
      port.messages[2],
    );

    bridge.finish(["R", "D"]);
    assert.equal(
      { handler: "browserToolbox.gestureFinish", requestId: "request-1234", pattern: ["R", "D"] },
      port.messages[3],
    );
    assert.isTrue(port.disconnected);
  });

  should("clear the local session when the Service Worker disconnects", async () => {
    const port = createPort();
    const bridge = new BrowserToolboxFrameGestureBridge({ runtimeApi: { connect: () => port } });
    bridge.start("request-5678");
    const ready = bridge.waitUntilReady();
    port.disconnect();

    assert.isFalse(await ready);
    bridge.update("R");
    assert.equal(1, port.messages.length);
  });

  should("存活扩展遇到 Service Worker 首次握手瞬断时自动重连并补发方向", async () => {
    const firstPort = createPort();
    const secondPort = createPort();
    const ports = [firstPort, secondPort];
    let connectCount = 0;
    const bridge = new BrowserToolboxFrameGestureBridge({
      runtimeApi: {
        id: "bt-live-ext",
        connect: () => {
          connectCount += 1;
          return ports.shift();
        },
      },
      retryDelayMs: 5,
    });

    bridge.start("request-retry-1");
    const ready = bridge.waitUntilReady();
    // 模拟 Service Worker 冷启交界瞬间断开首条 Port，同时用户已开始移动。
    firstPort.disconnect();
    bridge.update("L");

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(2, connectCount);
    assert.equal(
      { handler: "browserToolbox.gestureStart", requestId: "request-retry-1" },
      secondPort.messages[0],
    );
    assert.equal(
      { handler: "browserToolbox.gestureUpdate", requestId: "request-retry-1", direction: "L" },
      secondPort.messages[1],
    );
    secondPort.emitMessage({ accepted: true });
    assert.isTrue(await ready);
    assert.isTrue(await bridge.ensureReadyForDispatch());
    bridge.finish(["L"]);
  });

  should("服务端显式拒绝手势时绝不重连", async () => {
    const firstPort = createPort();
    const secondPort = createPort();
    let connectCount = 0;
    const bridge = new BrowserToolboxFrameGestureBridge({
      runtimeApi: {
        id: "bt-live-ext",
        connect: () => {
          connectCount += 1;
          return connectCount === 1 ? firstPort : secondPort;
        },
      },
      retryDelayMs: 5,
    });

    bridge.start("request-rejected");
    firstPort.emitMessage({ accepted: false });
    firstPort.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.isFalse(await bridge.waitUntilReady());
    assert.isFalse(await bridge.ensureReadyForDispatch());
    assert.equal(1, connectCount);
  });

  should("握手成功后在抬手前 Port 断开时通过 ensureReadyForDispatch 用同一 requestId 恢复会话", async () => {
    const firstPort = createPort();
    const secondPort = createPort();
    const ports = [firstPort, secondPort];
    let connectCount = 0;
    const bridge = new BrowserToolboxFrameGestureBridge({
      runtimeApi: {
        id: "bt-live-ext",
        connect: () => {
          connectCount += 1;
          return ports.shift();
        },
      },
      retryDelayMs: 5,
    });

    bridge.start("request-mid-drop");
    firstPort.emitMessage({ accepted: true });
    assert.isTrue(await bridge.waitUntilReady());
    bridge.update("D");
    // 模拟用户在绘制轨迹期间 Service Worker 休眠导致 Port 断开。
    firstPort.disconnect();
    assert.equal(null, bridge.port);

    const recoverPromise = bridge.ensureReadyForDispatch();
    await Promise.resolve();
    assert.equal(2, connectCount);
    assert.equal(
      { handler: "browserToolbox.gestureStart", requestId: "request-mid-drop" },
      secondPort.messages[0],
    );
    assert.equal(
      { handler: "browserToolbox.gestureUpdate", requestId: "request-mid-drop", direction: "D" },
      secondPort.messages[1],
    );
    secondPort.emitMessage({ accepted: true });
    assert.isTrue(await recoverPromise);
    bridge.finish(["D"]);
  });

  should("扩展上下文已卸载（runtime.id 为空）时立即失败且不重连", async () => {
    const port = createPort();
    let connectCount = 0;
    const bridge = new BrowserToolboxFrameGestureBridge({
      runtimeApi: {
        id: undefined,
        connect: () => {
          connectCount += 1;
          return port;
        },
      },
      retryDelayMs: 5,
    });

    bridge.start("request-orphan");
    const ready = bridge.waitUntilReady();
    port.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.isFalse(await ready);
    assert.equal(1, connectCount);
  });
});
