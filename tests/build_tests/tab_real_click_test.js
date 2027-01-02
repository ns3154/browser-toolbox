// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { clickReal } from "../e2e/helpers/tab_full_text_test_helpers.js";

// 直接运行页面探针的逻辑，只提供内存中的布局读数和事件记录，不启动或连接浏览器。
function fixture(options = {}) {
  const selector = '#tabs .tab-row[data-tab-id="81234567"] details > summary';
  const listeners = new Map();
  const state = {
    now: 0,
    frames: 0,
    calls: [],
    focused: true,
    painted: true,
    blocked: false,
    ...options,
  };
  const box = { x: 94, y: 12, width: 24, height: 24 };
  const header = { closest: (s) => s === ".tab-list-header" ? header : null };
  const row = {
    dataset: { restricted: "true" },
    closest: () => ({ scrollTop: 32 }),
    querySelector: (s) => s === '.tab-badge[data-type="loading"]' && state.loading ? {} : null,
    scrollIntoView({ block }) {
      assert.equal(block, "center");
      state.calls.push("scroll");
      state.scroll?.(state, box);
    },
  };
  const summary = {
    isConnected: true,
    textContent: "私密页面内容",
    closest: (s) => s.endsWith(".tab-row") ? row : null,
    contains(element) {
      return this === element;
    },
    getBoundingClientRect: () => ({ ...box }),
    checkVisibility: (options) => options.contentVisibilityAuto && state.painted,
  };
  state.target = summary;
  const doc = {
    body: {},
    defaultView: { innerWidth: 1440, innerHeight: 1100, outerWidth: 1440, outerHeight: 1080 },
    visibilityState: "visible",
    hasFocus: () => state.focused,
    querySelector(s) {
      assert.equal(s, selector);
      return state.target;
    },
    elementFromPoint(x, y) {
      if (state.blocked) return header;
      return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height
        ? state.target
        : null;
    },
    addEventListener(type, listener, { signal, capture }) {
      assert(capture);
      listeners.set(type, listener);
      signal.addEventListener("abort", () => listeners.delete(type));
    },
  };
  const observe = (type, data) =>
    listeners.get(type)({
      isTrusted: state.untrusted !== type,
      pointerType: "mouse",
      button: 0,
      buttons: 0,
      target: state.target,
      ...data,
    });
  const page = {
    evaluateHandle(probe, input) {
      const handle = probe(input);
      return {
        evaluate: (fn) => fn(handle),
        dispose() {
          state.disposed = true;
          if (state.disposeError) throw state.disposeError;
        },
      };
    },
    mouse: {
      move(x, y) {
        state.calls.push("move");
        if (state.moveError) throw state.moveError;
        const target = state.wrongMove ? header : doc.elementFromPoint(x, y);
        observe("pointermove", { clientX: x, clientY: y, target });
      },
      down() {
        state.calls.push("down");
        observe("pointerdown");
        doc.activeElement = state.target;
      },
      up() {
        state.calls.push("up");
        if (state.upError) throw state.upError;
        if (state.detachedBeforeUp) {
          doc.activeElement = doc.body;
          observe("focusout");
          state.target.isConnected = false;
          doc.activeElement = { tagName: "BUTTON" };
          observe("focusin", { target: doc.activeElement });
          observe("pointerup", { target: header });
          return;
        }
        observe("pointerup");
        observe("click", state.wrongClick ? { target: header } : {});
        if (state.double) observe("click");
        if (state.lostFocus) {
          doc.activeElement = { tagName: "INPUT", value: "私密页面内容" };
          observe("focusout");
          observe("focusin", { target: doc.activeElement });
        }
      },
    },
  };
  state.run = async () => {
    const log = console.log, clock = globalThis.performance;
    const globals = ["document", "requestAnimationFrame"].map((
      key,
    ) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    try {
      globalThis.document = doc;
      globalThis.performance = { now: () => state.now };
      globalThis.requestAnimationFrame = (done) => {
        state.frames++;
        state.frame?.(state, box);
        done(state.now);
      };
      console.log = (_, json) => {
        assert.doesNotMatch(json, /81234567|私密页面内容|\/\//);
        state.trace = JSON.parse(json);
      };
      await clickReal(page, page, selector, { tabMenu: true });
    } finally {
      console.log = log;
      globalThis.performance = clock;
      for (const [key, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      assert.equal(listeners.size, 0);
      assert.equal(state.disposed, true);
    }
  };
  return state;
}

Deno.test("新行被顶栏遮挡或尚未绘制时先滚动，双帧命中后只按放一次", async () => {
  for (const initial of [{ blocked: true }, { painted: false }]) {
    const run = fixture({
      ...initial,
      scroll(state, box) {
        state.blocked = false;
        state.painted = true;
        box.y = 320;
      },
    });
    await run.run();
    assert.deepEqual(run.calls, ["scroll", "move", "move", "down", "up"]);
    assert.equal(run.frames, 2);
    assert.equal(run.trace.first.header, Boolean(initial.blocked));
    assert.equal(run.trace.last.top, 320);
    assert.equal(run.trace.last.moved, true);
    assert.equal(run.trace.last.stable, true);
  }
});

Deno.test("第二帧换节点或偏移半个像素时丢弃旧命中，重新移入当前目标", async () => {
  for (const replace of [true, false]) {
    const run = fixture({
      frame(state, box) {
        if (state.frames !== 2) return;
        if (replace) state.target = { ...state.target };
        else box.x += 0.5;
      },
    });
    await run.run();
    assert.equal(run.frames, 4);
    assert.deepEqual(run.calls, ["move", "move", "move", "move", "down", "up"]);
  }
});

Deno.test("几何命中但可信移动落到别处时，重新定位后仍须收到当前目标的真实移入", async () => {
  const run = fixture({
    wrongMove: true,
    scroll(state, box) {
      state.wrongMove = false;
      box.y = 160;
    },
  });
  await run.run();
  assert.deepEqual(run.calls, ["move", "move", "scroll", "move", "move", "down", "up"]);
  assert.equal(run.trace.firstMiss.hit, true);
  assert.equal(run.trace.firstMiss.received, true);
  assert.equal(run.trace.firstMiss.moved, false);
  assert.equal(run.trace.last.moved, true);
  assert.deepEqual(run.trace.last.viewport, [1440, 1100]);
  assert.deepEqual(run.trace.last.outer, [1440, 1080]);
  assert.equal(run.trace.status, "passed");
});

Deno.test("失焦、遮挡、非可信移入或耗尽 5 秒时不得按下", async () => {
  for (const fault of ["失焦", "遮挡", "非可信", "超时"]) {
    const run = fixture({
      untrusted: fault === "非可信" ? "pointermove" : null,
      frame(state) {
        if (state.frames < 2 && fault !== "非可信") return;
        if (fault === "失焦") state.focused = false;
        if (fault === "遮挡") state.blocked = true;
        state.now = 5000;
      },
    });
    await assert.rejects(run.run(), /已停止点击/);
    assert.deepEqual(run.calls, ["move", "move"]);
    assert.equal(run.trace.last.ready, fault === "超时");
    assert.equal(run.trace.status, "failed");
  }
});

Deno.test("滚动后顶栏仍遮住入口时不得向顶栏移动或点击", async () => {
  const run = fixture({
    blocked: true,
    scroll(state) {
      state.now = 5000;
    },
  });
  await assert.rejects(run.run(), /已停止点击/);
  assert.deepEqual(run.calls, ["scroll"]);
  assert.equal(run.trace.last.header, true);
});

Deno.test("换目标、非可信回执和重复点击都失败，不重试按放", async () => {
  for (const fault of [{ wrongClick: true }, { untrusted: "pointerup" }, { double: true }]) {
    const run = fixture(fault);
    await assert.rejects(run.run(), /可信点击/);
    assert.deepEqual(run.calls, ["move", "move", "down", "up"]);
  }
});

Deno.test("本行收齐指针事件但焦点丢失时报告归属，不补点也不读取内容", async () => {
  const run = fixture({ lostFocus: true });
  await assert.rejects(run.run(), /未获得焦点/);
  assert.deepEqual(run.calls, ["move", "move", "down", "up"]);
  const { receipt } = run.trace;
  assert.deepEqual(receipt.events, ["pointerdown", "pointerup", "click"]);
  assert.equal(receipt.focused, false);
  assert.equal(receipt.focusChanges.at(-1).type, "focusin");
  assert.equal(receipt.final.active, "INPUT");
  assert.equal(receipt.final.foreground && receipt.final.current, true);
});

Deno.test("受限占位行在抬起前被移除，保留失焦和断开证据且不得补点", async () => {
  const run = fixture({ loading: true, detachedBeforeUp: true });
  await assert.rejects(run.run(), /可信点击/);
  assert.deepEqual(run.calls, ["move", "move", "down", "up"]);
  const { last, receipt } = run.trace;
  assert.equal(last.restricted && last.loading && last.stable, true);
  assert.deepEqual(receipt.events, ["pointerdown", "unexpected"]);
  assert.equal(receipt.focused, false);
  assert.equal(receipt.focusChanges[1].connected, true);
  assert.deepEqual(receipt.focusChanges[1].listLines, []);
  assert.equal(receipt.final.foreground, true);
  assert.equal(receipt.final.connected, false);
  assert.equal(receipt.final.active, "BUTTON");
});

Deno.test("真实移动或抬起异常原样传播，停止一切后续输入", async () => {
  const error = new Error("测试连接已中断");
  for (const key of ["moveError", "upError"]) {
    const run = fixture({ [key]: error });
    await assert.rejects(run.run(), (received) => received === error);
    assert.deepEqual(run.calls, key === "moveError" ? ["move"] : ["move", "move", "down", "up"]);
  }
});

Deno.test("清理句柄也出错时仍保留输入失败的原始异常", async () => {
  const moveError = new Error("移动失败"), disposeError = new Error("清理失败");
  const run = fixture({ moveError, disposeError });
  await assert.rejects(run.run(), (e) => e.suppressed === moveError && e.error === disposeError);
  assert.deepEqual(run.calls, ["move"]);
  assert.equal(run.trace.status, "failed");
});

Deno.test("共享的子文档路径也不得把页面异常当作指针移入超时", async () => {
  const error = new Error("子文档已移除");
  const frame = {
    waitForSelector: () => ({ boundingBox: () => ({ x: 10, y: 20 }), hover() {} }),
    evaluate() {},
    waitForFunction() {
      throw error;
    },
  };
  await assert.rejects(clickReal({ mouse: { move() {} } }, frame, "button"), (e) => e === error);
});
