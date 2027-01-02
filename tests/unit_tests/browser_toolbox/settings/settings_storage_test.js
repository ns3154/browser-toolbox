/**
 * 设置存储适配层的单元测试。
 * 测试输入为规范键、旧键和本地资源，输出为读写及迁移结果断言。
 */
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/settings/settings_storage.js";

context("Settings storage adapter", () => {
  function createQuotaHarness(syncValues = {}, localValues = {}) {
    const writes = [];
    const measurements = [];
    const itemBytes = (key, value) =>
      new TextEncoder().encode(key).length + new TextEncoder().encode(JSON.stringify(value)).length;
    const area = (name, initial) => {
      const values = structuredClone(initial);
      return {
        get(key) {
          return Promise.resolve(
            structuredClone(key == null ? values : key in values ? { [key]: values[key] } : {}),
          );
        },
        set(items) {
          writes.push(`${name}.set`);
          Object.assign(values, structuredClone(items));
          return Promise.resolve();
        },
        remove(key) {
          writes.push(`${name}.remove`);
          delete values[key];
          return Promise.resolve();
        },
        getBytesInUse(key) {
          measurements.push(key);
          return Promise.resolve(
            Object.entries(values).reduce(
              (total, [storedKey, value]) =>
                total + (key == null || key === storedKey ? itemBytes(storedKey, value) : 0),
              0,
            ),
          );
        },
      };
    };
    const sync = area("sync", syncValues);
    sync.QUOTA_BYTES_PER_ITEM = 8192;
    sync.QUOTA_BYTES = 102400;
    const local = area("local", localValues);
    return {
      storage: new BrowserToolboxSettingsStorageAdapter({ sync, local }),
      sync,
      local,
      writes,
      measurements,
    };
  }

  function filledSyncValues(settings, totalBytes) {
    const values = { browserToolboxSettings: settings };
    let remaining = totalBytes - 22 - new TextEncoder().encode(JSON.stringify(settings)).length;
    // 使用多个合法大小的其他设置键占满共享 sync 区域，模拟已有 Vimium 设置占用。
    for (let index = 0; remaining > 0; index++) {
      const key = `other-${index}`;
      const bytes = Math.min(8192, remaining);
      values[key] = "x".repeat(bytes - key.length - 2);
      remaining -= bytes;
    }
    return values;
  }

  async function clearStorage() {
    await chrome.storage.sync.clear();
    await chrome.storage.local.clear();
    await chrome.storage.session.clear();
  }

  should("损坏的规范值保留原样，不回退到另一处旧键或空安装", async () => {
    for (const value of [null, false, "", 0]) {
      await clearStorage();
      await chrome.storage.local.set({ browserToolboxSettings: value });
      await chrome.storage.sync.set({ openKeyMouseSettings: { schemaVersion: 9 } });
      const result = await new BrowserToolboxSettingsStorageAdapter().readSettings();
      assert.equal("local", result.area);
      assert.isTrue(result.locations.local.canonicalPresent);
      assert.equal(value, result.value);
    }
  });

  should("只在首次保存迁移前像，读回不一致时中止", async () => {
    const key = "browserToolboxSettingsMigrationBackup";
    const raw = { schemaVersion: 11, tools: { pinnedIds: [], other: { keep: true } } };
    const h = createQuotaHarness();
    await h.storage.writeMigrationBackup(raw);
    await h.storage.writeMigrationBackup({ schemaVersion: 12 });
    assert.equal(raw, (await h.local.get(null))[key]);
    assert.equal(["local.set"], h.writes);
    const broken = createQuotaHarness();
    broken.local.set = async () => {};
    const [result] = await Promise.allSettled([broken.storage.writeMigrationBackup(raw)]);
    assert.equal("CONFIGURATION_READBACK_FAILED", result.reason?.code);
  });

  should("prefer canonical keys and fall back to legacy keys", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    await chrome.storage.sync.set({
      browserToolboxSettings: { general: { language: "zh_CN" } },
      openKeyMouseSettings: { general: { language: "en" } },
    });
    const canonical = await storage.readSettings();
    assert.isFalse(canonical.legacy);
    assert.isTrue(canonical.canonicalPresent);
    assert.equal("zh_CN", canonical.value.general.language);

    await chrome.storage.sync.remove("browserToolboxSettings");
    const legacy = await storage.readSettings();
    assert.isTrue(legacy.legacy);
    assert.isFalse(legacy.canonicalPresent);
    assert.equal("en", legacy.value.general.language);
  });

  should("write only canonical settings and keep migration backups detached", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    const value = { schemaVersion: 0, nested: { enabled: true } };
    await storage.writeMigrationBackup(value);
    value.nested.enabled = false;
    await storage.writeSettings(value);

    const values = await chrome.storage.sync.get([
      "browserToolboxSettings",
      "openKeyMouseSettings",
    ]);
    const backup = (await chrome.storage.local.get("browserToolboxSettingsMigrationBackup"))
      .browserToolboxSettingsMigrationBackup;
    assert.equal(false, values.browserToolboxSettings.nested.enabled);
    assert.equal(true, backup.nested.enabled);
    assert.equal(undefined, values.openKeyMouseSettings);
  });

  should(
    "store settings locally when browser sync is disabled and move them back safely",
    async () => {
      await clearStorage();
      const storage = new BrowserToolboxSettingsStorageAdapter();
      const localValue = { general: { browserSyncEnabled: false }, value: "local" };
      assert.equal("local", await storage.writeSettings(localValue));
      assert.equal(
        undefined,
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.equal(
        localValue,
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
      );
      const localRead = await storage.readSettings();
      assert.equal("local", localRead.area);
      assert.equal(localValue, localRead.value);

      const syncValue = { general: { browserSyncEnabled: true }, value: "sync" };
      assert.equal("sync", await storage.writeSettings(syncValue));
      assert.equal(
        syncValue,
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.equal(
        undefined,
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
      );
    },
  );

  should("切区写入后及删除回执前出现的外部版本均保留，仅撤回自己的目标值", async () => {
    const key = "browserToolboxSettings";
    for (const stage of ["目标写入", "旧区清理"]) {
      await clearStorage();
      const storage = new BrowserToolboxSettingsStorageAdapter();
      const old = {
        schemaVersion: 11,
        general: { browserSyncEnabled: true },
        tools: { pinnedIds: [] },
      };
      const remote = { ...old, tools: { pinnedIds: ["json.format"] } };
      const draft = {
        schemaVersion: 12,
        general: { browserSyncEnabled: false },
        tools: { pinnedIds: ["image.ocr"] },
      };
      await storage.sync.set({ [key]: old });
      const expected = await storage.readSettings();
      await storage.writeMigrationBackup(old);
      const targetSet = storage.local.set;
      const remove = storage.sync.remove;
      let removes = 0;
      storage.local.set = async function (values) {
        await targetSet.call(this, values);
        if (stage === "目标写入") await storage.sync.set({ [key]: remote });
      };
      storage.sync.remove = async function (keys) {
        removes++;
        await remove.call(this, keys);
        if (stage === "旧区清理") await storage.sync.set({ [key]: remote });
      };
      try {
        const [result] = await Promise.allSettled([storage.writeSettings(draft, expected)]);
        assert.equal("CONFIGURATION_EXTERNAL_CONFLICT", result.reason?.code);
        assert.equal(stage === "目标写入" ? 0 : 1, removes);
        assert.equal(remote, (await storage.sync.get(null))[key]);
        assert.equal({ browserToolboxSettingsMigrationBackup: old }, await storage.local.get(null));
        assert.equal(["image.ocr"], draft.tools.pinnedIds);
      } finally {
        storage.local.set = targetSet;
        storage.sync.remove = remove;
      }
    }
  });

  should("roll back the target area when old-area cleanup fails", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    const original = { general: { browserSyncEnabled: true }, value: "original" };
    await storage.writeSettings(original);
    const originalRemove = chrome.storage.sync.remove;
    chrome.storage.sync.remove = async () => {
      throw new Error("simulated old-area cleanup failure");
    };
    try {
      let failed = false;
      try {
        await storage.writeSettings({ general: { browserSyncEnabled: false }, value: "local" });
      } catch (error) {
        failed = error.message === "simulated old-area cleanup failure";
      }
      assert.isTrue(failed);
      assert.equal(
        original,
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.equal(
        undefined,
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
      );
    } finally {
      chrome.storage.sync.remove = originalRemove;
    }
  });

  should("restore the old area when cleanup deleted before reporting failure", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    const original = { general: { browserSyncEnabled: true }, value: "original" };
    await storage.writeSettings(original);
    const originalRemove = chrome.storage.sync.remove;
    chrome.storage.sync.remove = async function (key) {
      await originalRemove.call(this, key);
      throw new Error("simulated cleanup failure after deletion");
    };
    try {
      let failed = false;
      try {
        await storage.writeSettings({ general: { browserSyncEnabled: false }, value: "local" });
      } catch (error) {
        failed = error.message === "simulated cleanup failure after deletion";
      }
      assert.isTrue(failed);
      assert.equal(
        original,
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.equal(
        undefined,
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
      );
    } finally {
      chrome.storage.sync.remove = originalRemove;
    }
  });

  should("restore both areas when cleanup deleted a pre-existing duplicate", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    const syncOriginal = { general: { browserSyncEnabled: true }, value: "sync-original" };
    const localOriginal = { general: { browserSyncEnabled: false }, value: "local-original" };
    await chrome.storage.sync.set({ browserToolboxSettings: syncOriginal });
    await chrome.storage.local.set({ browserToolboxSettings: localOriginal });
    const originalRemove = chrome.storage.sync.remove;
    chrome.storage.sync.remove = async function (key) {
      await originalRemove.call(this, key);
      throw new Error("simulated duplicate cleanup failure after deletion");
    };
    try {
      let failed = false;
      try {
        await storage.writeSettings({
          general: { browserSyncEnabled: false },
          value: "local-next",
        });
      } catch (error) {
        failed = error.message === "simulated duplicate cleanup failure after deletion";
      }
      assert.isTrue(failed);
      assert.equal(
        syncOriginal,
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.equal(
        localOriginal,
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
      );
    } finally {
      chrome.storage.sync.remove = originalRemove;
    }
  });

  should("restore canonical values in both areas after a failed migration", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    const original = { general: { browserSyncEnabled: false }, value: "original" };
    await storage.writeSettings(original);
    const state = await storage.readSettings();
    await storage.writeSettings({ general: { browserSyncEnabled: true }, value: "changed" });
    await storage.restoreSettings(original, state);

    assert.equal(
      undefined,
      (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
    );
    assert.equal(
      original,
      (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
    );
  });

  should("clear canonical and legacy session overrides together", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    await chrome.storage.session.set({
      browserToolboxSessionOverrides: { mouse: false },
      openKeyMouseSessionOverrides: { rocker: false },
    });

    await storage.clearSessionOverrides();

    const values = await chrome.storage.session.get([
      "browserToolboxSessionOverrides",
      "openKeyMouseSessionOverrides",
    ]);
    assert.equal(undefined, values.browserToolboxSessionOverrides);
    assert.equal(undefined, values.openKeyMouseSessionOverrides);
  });

  should("restore the exact pre-migration state when canonical storage was absent", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    const raw = { schemaVersion: 0, value: "legacy" };
    await storage.writeSettings({ schemaVersion: 4 });
    await storage.restoreSettings(raw, false);
    const values = await chrome.storage.sync.get("browserToolboxSettings");
    assert.equal(undefined, values.browserToolboxSettings);
  });

  should("include the key name at the exact 8192-byte sync item boundary", async () => {
    const { storage, sync, writes } = createQuotaHarness();
    // 键名 22 字节，JSON 包装 12 字节，值最多 8158 个 ASCII 字符。
    const atLimit = { value: "x".repeat(8158) };
    await storage.writeSettings(atLimit);
    assert.equal(8192, await sync.getBytesInUse("browserToolboxSettings"));
    writes.length = 0;
    let error;
    try {
      await storage.writeSettings({ value: "x".repeat(8159) });
    } catch (caught) {
      error = caught;
    }
    assert.equal("browser-toolbox-sync-quota", error.code);
    assert.equal("item", error.quota);
    assert.equal(8193, error.requiredBytes);
    assert.equal(8192, error.limitBytes);
    assert.equal([], writes);
    assert.equal(atLimit, (await sync.get("browserToolboxSettings")).browserToolboxSettings);
  });

  should("enforce item limits using UTF-8 bytes rather than character counts", async () => {
    const { storage, writes } = createQuotaHarness();
    await storage.writeSettings({ value: "中".repeat(2719) + "a" });
    writes.length = 0;
    let error;
    try {
      await storage.writeSettings({ value: "中".repeat(2719) + "aa" });
    } catch (caught) {
      error = caught;
    }
    assert.equal("item", error.quota);
    assert.equal(8193, error.requiredBytes);
    assert.equal([], writes);
    assert.equal(6, BrowserToolboxSettingsStorage.serializedItemSize("键", "a"));
  });

  should(
    "subtract the replaced item and reject shared sync total overflow before writes",
    async () => {
      const original = { value: "old" };
      const { storage, sync, writes, measurements } = createQuotaHarness(
        filledSyncValues(original, 102400),
      );
      await storage.writeSettings({ value: "new" });
      assert.equal(102400, await sync.getBytesInUse(null));
      assert.isTrue(measurements.includes("browserToolboxSettings"));
      writes.length = 0;
      let error;
      try {
        await storage.writeSettings({ value: "grow" });
      } catch (caught) {
        error = caught;
      }
      assert.equal("browser-toolbox-sync-quota", error.code);
      assert.equal("total", error.quota);
      assert.equal(102401, error.requiredBytes);
      assert.equal(102400, error.limitBytes);
      assert.equal([], writes);
      assert.equal(
        { value: "new" },
        (await sync.get("browserToolboxSettings")).browserToolboxSettings,
      );
    },
  );

  should("check shared total usage when the storage API has no byte meter", async () => {
    const { storage, sync, writes } = createQuotaHarness(
      filledSyncValues({ value: "old" }, 102400),
    );
    delete sync.getBytesInUse;
    let error;
    try {
      await storage.writeSettings({ value: "grow" });
    } catch (caught) {
      error = caught;
    }
    assert.equal("total", error.quota);
    assert.equal(102401, error.requiredBytes);
    assert.equal([], writes);
  });

  should(
    "preserve both areas after rejected sync enablement and allow saving locally",
    async () => {
      const originalSync = { value: "synced" };
      const originalLocal = { general: { browserSyncEnabled: false }, value: "local" };
      const { storage, sync, local, writes } = createQuotaHarness(
        { browserToolboxSettings: originalSync },
        { browserToolboxSettings: originalLocal },
      );
      const draft = { general: { browserSyncEnabled: true }, value: "x".repeat(9000) };
      let error;
      try {
        await storage.writeSettings(draft);
      } catch (caught) {
        error = caught;
      }
      assert.equal("item", error.quota);
      assert.equal([], writes);
      assert.equal(originalSync, (await sync.get("browserToolboxSettings")).browserToolboxSettings);
      assert.equal(
        originalLocal,
        (await local.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.equal(9000, draft.value.length);
      draft.general.browserSyncEnabled = false;
      assert.equal("local", await storage.writeSettings(draft));
      assert.equal(draft, (await local.get("browserToolboxSettings")).browserToolboxSettings);
      assert.equal(undefined, (await sync.get("browserToolboxSettings")).browserToolboxSettings);
    },
  );

  should("keep local asset access inside the storage adapter", async () => {
    await clearStorage();
    const storage = new BrowserToolboxSettingsStorageAdapter();
    const asset = "data:image/png;base64,AA==";
    await storage.writeLocalAsset("browserToolboxCursor-test", asset);
    assert.equal(asset, await storage.readLocalAsset("browserToolboxCursor-test"));
    assert.equal(undefined, await storage.readLocalAsset(""));

    await storage.removeLocalAsset("browserToolboxCursor-test");
    assert.equal(undefined, await storage.readLocalAsset("browserToolboxCursor-test"));
    let failed = false;
    try {
      await storage.writeLocalAsset("", asset);
    } catch (error) {
      failed = error.message === "Local asset id must be a non-empty string.";
    }
    assert.isTrue(failed);
  });

  should("measure the sync budget in UTF-8 bytes", () => {
    const ascii = BrowserToolboxSettingsStorage.serializedSize("a");
    const chinese = BrowserToolboxSettingsStorage.serializedSize("中");
    assert.equal(3, ascii);
    assert.equal(5, chinese);
    assert.isTrue(
      BrowserToolboxSettingsStorage.serializedSize({ value: "中".repeat(40000) }) >
        BrowserToolboxSettingsStorage.MAX_SYNC_BYTES,
    );
  });

  should("计算浏览器转义字符的真实容量并在写入前拒绝超额", async () => {
    assert.equal(8, BrowserToolboxSettingsStorage.serializedSize("<"));
    assert.equal(8, BrowserToolboxSettingsStorage.serializedSize("\u2028"));
    assert.equal(8, BrowserToolboxSettingsStorage.serializedSize("\u2029"));
    const { storage, writes } = createQuotaHarness();
    let failure;
    try {
      await storage.writeSettings({ value: "<".repeat(1400) });
    } catch (error) {
      failure = error;
    }
    assert.equal("browser-toolbox-sync-quota", failure?.code);
    assert.equal("item", failure?.quota);
    assert.equal([], writes);
  });
});

context("通知时序", () => {
  const key = "browserToolboxSettings";
  const before = { schemaVersion: 11 };
  const after = { schemaVersion: 12 };
  const future = { schemaVersion: 13 };
  const third = { schemaVersion: 14 };
  const change = BrowserToolboxSettingsStorage.changeOwnedValue;
  for (
    const phase of [
      "调用前",
      "读后写前",
      "写入后",
      "读回前",
      "读回后",
      "删除中",
      "外端删除",
      "第三值",
      "补偿失败",
      "历史通知",
      "迟到通知",
      "无通知接口",
      "重复通知",
    ]
  ) {
    should(phase, async () => {
      const listeners = new Set();
      let value = before, reads = 0, writes = 0, fired = false;
      const notify = (oldValue, newValue) => {
        const item = {};
        if (oldValue !== undefined) item.oldValue = structuredClone(oldValue);
        if (newValue !== undefined) item.newValue = structuredClone(newValue);
        for (const listener of listeners) listener({ [key]: item }, "sync");
      };
      const apply = (next) => {
        const old = value;
        value = next;
        notify(old, next);
      };
      const inject = (next) => {
        fired = true;
        apply(next);
      };
      const mutate = (next) =>
        Promise.try(() => {
          writes++;
          if (writes === 1) {
            if (["删除中", "第三值", "补偿失败"].includes(phase)) inject(future);
            if (phase === "外端删除") inject(undefined);
            if (phase === "历史通知") {
              fired = true;
              notify(future, after);
            }
          } else if (phase === "补偿失败") throw new Error("合成补偿失败");
          apply(next);
          if (writes === 1 && phase === "写入后") inject(future);
          if (phase === "重复通知") notify(before, after);
        });
      const storage = {
        onChanged: phase === "无通知接口" ? undefined : {
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
        },
        sync: {
          get: (keys) =>
            Promise.try(() => {
              assert.isTrue([keys].flat().includes(key));
              reads++;
              if (reads === 2 && phase === "读回前") inject(future);
              const snapshot = value === undefined ? {} : { [key]: structuredClone(value) };
              if (reads === 1 && phase === "读后写前") inject(future);
              if (reads === 2 && phase === "读回后") inject(future);
              if (reads === 3 && phase === "第三值") inject(third);
              return snapshot;
            }),
          set: (items) => mutate(items[key]),
          remove: () => mutate(undefined),
        },
      };
      if (phase === "调用前") inject(future);
      const [result] = await Promise.allSettled([
        change(storage, "sync", key, before, phase === "删除中" ? undefined : after),
      ]);
      assert.equal(0, listeners.size);
      if (phase === "迟到通知") notify(future, after);
      if (["迟到通知", "无通知接口", "重复通知"].includes(phase)) {
        assert.equal("fulfilled", result.status);
        assert.equal(after, value);
        assert.equal(1, writes);
        return;
      }
      assert.isTrue(fired);
      if (phase === "历史通知") {
        assert.equal(after, value);
        assert.equal(1, writes);
        return;
      }
      assert.equal("rejected", result.status);
      if (phase === "补偿失败") {
        assert.equal("合成补偿失败", result.reason.message);
        assert.equal(after, value);
        assert.equal(2, writes);
      } else {
        assert.equal("CONFIGURATION_EXTERNAL_CONFLICT", result.reason.code);
        assert.equal(phase === "第三值" ? third : phase === "外端删除" ? undefined : future, value);
        if (["调用前", "读后写前"].includes(phase)) assert.equal(0, writes);
      }
    });
  }
});

context("后备补偿归属", () => {
  for (const mode of ["外部删除", "外部写入同值"]) {
    should(mode, async () => {
      const key = "browserToolboxSettings";
      const original = { schemaVersion: 11 };
      const draft = { schemaVersion: 12, general: { browserSyncEnabled: false } };
      const values = { sync: original, local: undefined };
      const counts = { sync: 0, local: 0 };
      let hit = false;
      const area = (name) => ({
        get: () =>
          Promise.try(() => {
            const count = ++counts[name];
            if (mode === "外部删除" && name === "sync" && count === 4) {
              hit = true;
              values.sync = undefined;
            }
            if (mode === "外部写入同值" && name === "local" && count === 3) {
              hit = true;
              values.local = structuredClone(draft);
            }
            return values[name] === undefined ? {} : { [key]: structuredClone(values[name]) };
          }),
        set: (items) =>
          Promise.try(() => {
            values[name] = structuredClone(items[key]);
          }),
        remove: () =>
          Promise.try(() => {
            values[name] = undefined;
          }),
      });
      const adapter = new BrowserToolboxSettingsStorageAdapter({
        sync: area("sync"),
        local: area("local"),
      });
      const source = await adapter.readSettings();
      const [result] = await Promise.allSettled([adapter.writeSettings(draft, source)]);
      assert.isTrue(hit);
      assert.equal("CONFIGURATION_EXTERNAL_CONFLICT", result.reason?.code);
      assert.equal(mode === "外部删除" ? undefined : original, values.sync);
      assert.equal(mode === "外部删除" ? undefined : draft, values.local);
    });
  }
});
