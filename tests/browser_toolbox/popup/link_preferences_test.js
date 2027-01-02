// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  loadLinkPreferences,
  saveLinkPreferences,
} from "../../../lib/browser_toolbox/links/link_preferences.js";

async function withChrome(chrome, run) {
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const previousBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: chrome });
  Object.defineProperty(globalThis, "browser", { configurable: true, value: undefined });
  try {
    await run();
  } finally {
    if (previousChrome) Object.defineProperty(globalThis, "chrome", previousChrome);
    else delete globalThis.chrome;
    if (previousBrowser) Object.defineProperty(globalThis, "browser", previousBrowser);
    else delete globalThis.browser;
  }
}

function fakeStorage(initial = {}) {
  const data = { ...initial };
  const calls = [];
  return {
    data,
    calls,
    async get(keys) {
      calls.push(["get", [...keys]]);
      return Object.fromEntries(
        keys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]),
      );
    },
    async set(values) {
      calls.push(["set", { ...values }]);
      Object.assign(data, values);
    },
  };
}

Deno.test("普通环境默认单条 Markdown、批量标题，去跟踪关闭", async () => {
  const storage = fakeStorage();
  await withChrome({ storage: { local: storage } }, async () => {
    assert.deepEqual(await loadLinkPreferences("single", false), {
      format: "markdown",
      stripTracking: false,
    });
    assert.deepEqual(await loadLinkPreferences("batch", false), {
      format: "title",
      stripTracking: false,
    });
    assert.equal(storage.calls.filter(([action]) => action === "set").length, 0);
  });
});

Deno.test("单条与批量格式独立，去跟踪共用且只存用户主动设置", async () => {
  const storage = fakeStorage();
  await withChrome({ storage: { local: storage } }, async () => {
    assert.deepEqual(await saveLinkPreferences("single", false, { format: "url" }), {
      format: "url",
      stripTracking: false,
    });
    assert.deepEqual(await loadLinkPreferences("batch", false), {
      format: "title",
      stripTracking: false,
    });
    assert.deepEqual(
      await saveLinkPreferences("batch", false, { format: "markdown", stripTracking: true }),
      { format: "markdown", stripTracking: true },
    );
    assert.deepEqual(await loadLinkPreferences("single", false), {
      format: "url",
      stripTracking: true,
    });
    assert.deepEqual(await loadLinkPreferences("batch", false), {
      format: "markdown",
      stripTracking: true,
    });
    assert.deepEqual(storage.data, {
      browserToolboxLinkCopySingleFormat: "url",
      browserToolboxLinkCopyBatchFormat: "markdown",
      browserToolboxLinkCopyStripTracking: true,
    });
  });
});

Deno.test("无痕、未知环境及未知范围均不访问任何存储", async () => {
  await withChrome({
    get storage() {
      throw new Error("不应访问存储");
    },
  }, async () => {
    for (const incognito of [true, undefined, null, "false", 0]) {
      assert.deepEqual(await loadLinkPreferences("single", incognito), {
        format: "markdown",
        stripTracking: false,
      });
      assert.deepEqual(
        await saveLinkPreferences("batch", incognito, { format: "url", stripTracking: true }),
        { format: "url", stripTracking: true },
      );
      // 调用方界面需自行持有临时值；独立的新界面不能读到它。
      assert.deepEqual(await loadLinkPreferences("batch", incognito), {
        format: "title",
        stripTracking: false,
      });
    }
    assert.deepEqual(await loadLinkPreferences("unknown", false), {
      format: "markdown",
      stripTracking: false,
    });
    assert.deepEqual(await saveLinkPreferences("unknown", false, { format: "url" }), {
      format: "url",
      stripTracking: false,
    });
  });
});

Deno.test("未知字段和非法值不写入，已损坏的存储值回退默认", async () => {
  const storage = fakeStorage({
    browserToolboxLinkCopySingleFormat: "html",
    browserToolboxLinkCopyStripTracking: "true",
  });
  await withChrome({ storage: { local: storage } }, async () => {
    assert.deepEqual(await loadLinkPreferences("single", false), {
      format: "markdown",
      stripTracking: false,
    });
    assert.deepEqual(
      await saveLinkPreferences("single", false, {
        format: "invalid",
        stripTracking: 1,
        title: "禁止存储",
        url: "https://example.test/private",
      }),
      { format: "markdown", stripTracking: false },
    );
    assert.equal(storage.calls.filter(([action]) => action === "set").length, 0);
    assert.equal(JSON.stringify(storage.data).includes("example.test"), false);
  });
});

Deno.test("仅写独立本机键，存储失败向调用方传递", async () => {
  const storage = fakeStorage();
  storage.set = async () => {
    throw new Error("本机存储失败");
  };
  await withChrome({
    storage: {
      local: storage,
      get sync() {
        throw new Error("不应访问同步存储");
      },
      get session() {
        throw new Error("不应访问会话存储");
      },
    },
  }, async () => {
    await assert.rejects(saveLinkPreferences("single", false, { format: "title" }), /本机存储失败/);
    assert.deepEqual(storage.data, {});
  });
});

Deno.test("并发修改不同字段不会覆盖另一项", async () => {
  const storage = fakeStorage();
  await withChrome({ storage: { local: storage } }, async () => {
    await Promise.all([
      saveLinkPreferences("single", false, { format: "title" }),
      saveLinkPreferences("single", false, { stripTracking: true }),
      saveLinkPreferences("batch", false, { format: "url" }),
    ]);
    assert.deepEqual(await loadLinkPreferences("single", false), {
      format: "title",
      stripTracking: true,
    });
    assert.deepEqual(await loadLinkPreferences("batch", false), {
      format: "url",
      stripTracking: true,
    });
  });
});

Deno.test("使用 Firefox 风格的 browser.storage.local", async () => {
  const storage = fakeStorage();
  await withChrome(undefined, async () => {
    Object.defineProperty(globalThis, "browser", {
      configurable: true,
      value: { storage: { local: storage } },
    });
    await saveLinkPreferences("single", false, { format: "title", stripTracking: true });
    assert.deepEqual(await loadLinkPreferences("single", false), {
      format: "title",
      stripTracking: true,
    });
    assert.equal(storage.calls.filter(([action]) => action === "set").length, 1);
  });
});
