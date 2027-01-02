// SPDX-License-Identifier: GPL-3.0-or-later
// 只验证等待契约；真实隐藏页由独立浏览器测试覆盖。
import assert from "node:assert/strict";
import { waitForContentTheme } from "../../e2e/helpers/selection_handoff_theme.js";

async function withDocument(document, run) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  try {
    return await run();
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete globalThis.document;
  }
}

async function captureDiagnostics(run) {
  const previous = console.error;
  const entries = [];
  console.error = (...args) => entries.push(args);
  try {
    await run(entries);
  } finally {
    console.error = previous;
  }
}

function assertWaitOptions(options) {
  assert.equal(options.timeout, 20000);
  assert.ok(
    options.polling === "mutation" ||
      (Number.isFinite(options.polling) && options.polling > 0),
    "隐藏页等待不能依赖动画帧",
  );
}

Deno.test("隐藏页使用非动画帧等待，主题属性出现前后执行原判断", async () => {
  let present = false;
  let waits = 0;
  const document = {
    hidden: true,
    documentElement: {
      hasAttribute(name) {
        assert.equal(name, "data-bt-theme");
        return present;
      },
    },
  };
  const page = {
    waitForFunction(predicate, options) {
      waits++;
      assertWaitOptions(options);
      assert.equal(predicate(), false);
      assert.equal(predicate(), false);
      present = true;
      assert.equal(predicate(), true);
      return Promise.resolve();
    },
  };
  await withDocument(document, () => waitForContentTheme(page));
  assert.equal(waits, 1);
});

Deno.test("主题属性缺失仍失败，诊断保留原异常且不读取或输出隐私数据", async () => {
  const original = new Error("模拟等待超时");
  const privateMarker = "模拟私密标记";
  let waits = 0;
  let diagnostics = 0;
  let privateReads = 0;
  let diagnosticState;
  const document = {
    hidden: true,
    readyState: privateMarker,
    visibilityState: privateMarker,
    hasFocus: () => false,
    documentElement: {
      hasAttribute(name) {
        assert.equal(name, "data-bt-theme");
        return false;
      },
    },
  };
  for (const key of ["URL", "location", "referrer", "title", "body", "getSelection"]) {
    Object.defineProperty(document, key, {
      get() {
        privateReads++;
        throw new Error("诊断读取了非必要的页面数据");
      },
    });
  }
  const page = {
    waitForFunction(predicate, options) {
      waits++;
      assertWaitOptions(options);
      assert.equal(predicate(), false);
      assert.equal(predicate(), false);
      return Promise.reject(original);
    },
    evaluate(predicate) {
      diagnostics++;
      diagnosticState = predicate();
      return Promise.resolve(diagnosticState);
    },
    isClosed: () => false,
    url() {
      privateReads++;
      throw new Error("诊断读取了非必要的页面数据");
    },
  };
  await withDocument(document, () =>
    captureDiagnostics(async (entries) => {
      await assert.rejects(waitForContentTheme(page), (error) => error === original);
      assert.equal(waits, 1);
      assert.equal(diagnostics, 1);
      assert.equal(privateReads, 0);
      assert.equal(diagnosticState?.themePresent, false);
      assert.equal(diagnosticState?.readyState, "unknown");
      assert.equal(entries.length, 1);
      assert.ok(!JSON.stringify(entries).includes(privateMarker));
    }));
});

Deno.test("诊断读取失败时仍抛出最初的等待异常", async () => {
  const original = new Error("模拟等待超时");
  const page = {
    waitForFunction(_predicate, options) {
      assertWaitOptions(options);
      return Promise.reject(original);
    },
    evaluate() {
      return Promise.reject(new Error("模拟诊断读取失败"));
    },
    isClosed() {
      throw new Error("模拟页面关闭状态不可读");
    },
  };
  await captureDiagnostics(async () => {
    await assert.rejects(waitForContentTheme(page), (error) => error === original);
  });
});
