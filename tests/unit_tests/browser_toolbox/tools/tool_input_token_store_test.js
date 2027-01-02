import "../../test_helper.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../background_scripts/browser_toolbox/tools/tool_input_token_store.js";

context("BrowserToolbox tool input tokens", () => {
  function fakeStorage() {
    const values = new Map();
    return {
      async set(items) {
        for (const [key, value] of Object.entries(items)) values.set(key, structuredClone(value));
      },
      async get(key) {
        if (key === null) {
          return Object.fromEntries([...values.entries()].map(([name, value]) => [name, structuredClone(value)]));
        }
        return values.has(key) ? { [key]: structuredClone(values.get(key)) } : {};
      },
      async remove(key) {
        for (const item of Array.isArray(key) ? key : [key]) values.delete(item);
      },
      values,
    };
  }

  should("be random, bound to one tool, and single-use", async () => {
    const storage = fakeStorage();
    const store = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage);
    const token = await store.put({
      toolId: "json.format",
      input: '{"safe":true}',
      source: "selection",
      tabId: 7,
    });
    assert.equal(32, token.length);
    assert.isTrue(/^[a-f0-9]+$/.test(token));
    assert.equal(null, await store.consume(token, "text.diff"));
    assert.equal(null, await store.consume(token, "json.format"));

    const next = await store.put({
      toolId: "json.format",
      input: '{"safe":true}',
      source: "selection",
    });
    const consumed = await store.consume(next, "json.format");
    assert.equal(
      { toolId: "json.format", source: "selection", input: '{"safe":true}', tabId: null },
      consumed,
    );
    assert.equal(null, await store.consume(next, "json.format"));
  });

  should("bind the expected source and remove expired or malformed records", async () => {
    const storage = fakeStorage();
    const store = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage);
    const token = await store.put({
      toolId: "json.format",
      input: "{}",
      source: "selection",
    });
    assert.equal(null, await store.consume(token, "json.format", "action"));
    assert.equal(null, await store.consume(token, "json.format", "selection"));
    await storage.set({
      "browserToolboxToolInput:expired": { expiresAt: 1 },
      "browserToolboxToolInput:malformed": "not-an-object",
    });
    assert.equal(2, await store.cleanup(2));
  });

  should("reject input that exceeds the descriptor limit", async () => {
    const storage = fakeStorage();
    const store = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage);
    let failed = false;
    try {
      await store.put({
        toolId: "time.convert",
        input: "x".repeat(65 * 1024),
        source: "selection",
      });
    } catch (_) {
      failed = true;
    }
    assert.isTrue(failed);
  });

  should("bind one target and leave a token untouched when a different page asks for it", async () => {
    const storage = fakeStorage();
    const store = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage);
    const token = await store.put({ toolId: "time.convert", input: "  123\n", smartSelection: true });
    const target = { tabId: 18, windowId: 2, incognito: true };
    assert.isTrue(await store.bindTarget(token, target));
    assert.isFalse(await store.bindTarget(token, { ...target, tabId: 19 }));
    const verify = (value) => value?.target?.tabId === 18 && value.target.incognito && value.smartSelection;
    assert.equal(null, await store.consume(token, "time.convert", "selection", () => false));
    const consumed = await store.consume(token, "time.convert", "selection", verify);
    assert.equal("  123\n", consumed.input);
    assert.equal(null, await store.consume(token, "time.convert", "selection", verify));
  });

  should("refuse expired bound tokens even for their intended page", async () => {
    const storage = fakeStorage();
    const store = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage);
    const token = await store.put({ toolId: "json.format", input: "{}" });
    await store.bindTarget(token, { tabId: 8, windowId: 3, incognito: false });
    const key = `${BrowserToolboxToolInputTokenStore.TOKEN_PREFIX}${token}`;
    const value = storage.values.get(key);
    value.createdAt -= 61000;
    value.expiresAt -= 61000;
    assert.equal(null, await store.consume(token, "json.format", "selection", () => true));
  });

  should("在工具输入写入时按需限频回收过期项，同时保留有效项与其他模块数据", async () => {
    let clock = 100_000;
    let fullScans = 0;
    const base = fakeStorage();
    const storage = {
      ...base,
      async get(key) {
        if (key === null) fullScans++;
        return base.get(key);
      },
    };
    const prefix = BrowserToolboxToolInputTokenStore.TOKEN_PREFIX;
    const ttl = BrowserToolboxToolInputTokenStore.TTL_MS;
    const store = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage, {
      now: () => clock,
      cleanupIntervalMs: ttl,
    });

    // 预置其他模块会话数据、合成过期记录和畸形记录。
    await storage.set({
      browserToolboxStartupSettled: true,
      otherModuleKey: { keep: "synthetic" },
      [`${prefix}${"1".repeat(32)}`]: {
        token: "1".repeat(32),
        toolId: "json.format",
        source: "selection",
        input: "{\"stale\":true}",
        tabId: 1,
        createdAt: clock - ttl - 5000,
        expiresAt: clock - 5000,
      },
      [`${prefix}malformed`]: "invalid",
    });

    // 首次写入触发清理：过期项与畸形项被回收，其他模块键不受影响。
    const first = await store.put({ toolId: "json.format", input: "{\"seq\":1}", source: "selection" });
    assert.equal(1, fullScans);
    assert.isFalse(storage.values.has(`${prefix}${"1".repeat(32)}`));
    assert.isFalse(storage.values.has(`${prefix}malformed`));
    assert.equal(true, storage.values.get("browserToolboxStartupSettled"));
    assert.equal({ keep: "synthetic" }, storage.values.get("otherModuleKey"));

    // 限频窗口内再次写入不扫描全部会话存储，也不会误删未过期有效项。
    clock += 10_000;
    const second = await store.put({ toolId: "json.format", input: "{\"seq\":2}", source: "selection" });
    assert.equal(1, fullScans);
    assert.isTrue(storage.values.has(`${prefix}${first}`));
    assert.isTrue(storage.values.has(`${prefix}${second}`));

    // 有效项可正常消费且仅消费一次。
    const consumedSecond = await store.consume(second, "json.format", "selection");
    assert.equal("{\"seq\":2}", consumedSecond?.input);
    assert.equal(null, await store.consume(second, "json.format", "selection"));

    // 时钟推进超过 TTL 与限频窗口后，未消费的 first 已过期，下次写入应自动回收它。
    clock += ttl;
    const third = await store.put({ toolId: "json.format", input: "{\"seq\":3}", source: "selection" });
    assert.equal(2, fullScans);
    assert.isFalse(storage.values.has(`${prefix}${first}`));
    assert.isTrue(storage.values.has(`${prefix}${third}`));
    assert.equal(true, storage.values.get("browserToolboxStartupSettled"));
    assert.equal({ keep: "synthetic" }, storage.values.get("otherModuleKey"));

    const consumedThird = await store.consume(third, "json.format", "selection");
    assert.equal("{\"seq\":3}", consumedThird?.input);
    assert.equal(null, await store.consume(third, "json.format", "selection"));
  });

  should("并发写入与清理不误删新令牌，且清理异常不阻断有效输入写入与一次性消费", async () => {
    let clock = 500_000;
    const base = fakeStorage();
    let releaseScan;
    let scanEntered;
    const scanStarted = new Promise((resolve) => scanEntered = resolve);
    const scanGate = new Promise((resolve) => releaseScan = resolve);
    let pauseNextScan = true;
    const storage = {
      ...base,
      async get(key) {
        if (key === null && pauseNextScan) {
          pauseNextScan = false;
          scanEntered();
          await scanGate;
        }
        return base.get(key);
      },
    };
    const prefix = BrowserToolboxToolInputTokenStore.TOKEN_PREFIX;
    const ttl = BrowserToolboxToolInputTokenStore.TTL_MS;
    const storeA = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage, {
      now: () => clock,
      cleanupIntervalMs: ttl,
    });
    const storeB = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(storage, {
      now: () => clock,
      cleanupIntervalMs: ttl,
    });
    // 让 storeB 处于限频窗口内以直接执行写入，模拟 cleanup 读取快照期间的并发写入。
    storeB.lastCleanupAt = clock;

    await storage.set({
      [`${prefix}${"2".repeat(32)}`]: {
        token: "2".repeat(32),
        toolId: "json.format",
        source: "selection",
        input: "{}",
        tabId: null,
        createdAt: clock - ttl - 1000,
        expiresAt: clock - 1000,
      },
    });

    const cleanupJob = storeA.cleanup();
    await scanStarted;
    clock += 25;
    const concurrentToken = await storeB.put({
      toolId: "json.format",
      input: "{\"concurrent\":true}",
      source: "selection",
    });
    releaseScan();
    const removedCount = await cleanupJob;
    assert.equal(1, removedCount);
    assert.isFalse(storage.values.has(`${prefix}${"2".repeat(32)}`));
    assert.isTrue(storage.values.has(`${prefix}${concurrentToken}`));
    const consumed = await storeA.consume(concurrentToken, "json.format", "selection");
    assert.equal("{\"concurrent\":true}", consumed?.input);
    assert.equal(null, await storeA.consume(concurrentToken, "json.format", "selection"));

    // cleanup 全量读取失败时，put 仍应正常写入且可一次性消费。
    const flakyStorage = {
      ...base,
      async get(key) {
        if (key === null) throw new Error("session scan failed");
        return base.get(key);
      },
    };
    const flakyStore = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore(flakyStorage, {
      now: () => clock,
      cleanupIntervalMs: ttl,
    });
    const survived = await flakyStore.put({
      toolId: "json.format",
      input: "{\"survived\":true}",
      source: "selection",
    });
    assert.equal("{\"survived\":true}", (await flakyStore.consume(survived, "json.format", "selection"))?.input);
    assert.equal(null, await flakyStore.consume(survived, "json.format", "selection"));
  });
});

context("原生菜单工具票据", () => {
  should("拒绝网页专用入口，保留旧命令票据，只有授权目标可销毁未知工具的票据", async () => {
    const records = {};
    const store = new BrowserToolboxToolInputTokenStore.ToolInputTokenStore({
      get: () => Promise.try(() => structuredClone(records)),
      set: (data) => Promise.try(() => Object.assign(records, data)),
      remove: (key) =>
        Promise.try(() => {
          delete records[key];
        }),
    });
    for (const toolId of ["page.markdown", "password.generate", "missing"]) {
      let rejected = false;
      try { await store.put({ toolId, input: "合成" }); } catch (_) { rejected = true; }
      assert.isTrue(rejected);
    }
    const legacy = await store.put({ toolId: "json.format", input: "{}", source: "command" });
    assert.equal("{}", (await store.consume(legacy, "json.format")).input);
    const token = await store.put({ toolId: "json.format", input: "{}", tabId: 9,
      menu: { documentId: "doc", configured: true, url: "https://example.test/" } });
    assert.equal({ documentId: "doc", configured: true }, Object.values(records)[0].menu);
    assert.equal(null, await store.consume(token, "missing", "selection", () => false));
    assert.equal(1, Object.keys(records).length);
    assert.equal(null, await store.consume(token, "missing", "selection", () => true));
    assert.equal(0, Object.keys(records).length);
  });
});
