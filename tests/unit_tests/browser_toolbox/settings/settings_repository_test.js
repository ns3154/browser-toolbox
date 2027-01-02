import "../../test_helper.js";
import { deepStrictEqual } from "node:assert/strict";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/shared/regex_safety.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../lib/browser_toolbox/settings/settings_policy.js";
import "../../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../../lib/browser_toolbox/settings/settings_storage.js";
import "../../../../lib/browser_toolbox/settings/vimium_settings_adapter.js";
import "../../../../lib/browser_toolbox/settings/settings_repository.js";

context("Settings repository", () => {
  async function clearStorage() {
    await chrome.storage.sync.clear();
    await chrome.storage.local.clear();
    await chrome.storage.session.clear();
    chrome.storage.onChanged.func = undefined;
  }

  should("load migrated defaults and return defensive clones", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    const beforeLoad = repository.getSettings();
    beforeLoad.general.enabled = false;
    assert.isTrue(repository.getSettings().general.enabled);

    const loaded = await repository.load(BrowserToolboxCommandRegistry);
    assert.equal(12, loaded.schemaVersion);
    assert.isTrue(loaded.general.enabled);
    assert.isTrue(repository.listenerInstalled);
    assert.equal(
      {},
      (await chrome.storage.local.get("browserToolboxSettingsMigrationBackup"))[
        "browserToolboxSettingsMigrationBackup"
      ],
    );
    const physical = (await chrome.storage.sync.get(null)).browserToolboxSettings;
    assert.equal(12, physical.schemaVersion);
    assert.equal(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS, physical);
    assert.equal(loaded, physical);
    assert.isFalse(Object.hasOwn(physical.tools, "popup"));
    assert.equal(repository.settings, await repository.ensureLoaded(BrowserToolboxCommandRegistry));
    repository.installListener(BrowserToolboxCommandRegistry);
  });

  for (const phase of ["已有12切区", "双区11与13", "10迁移会话失败"]) {
    should(`后备物理基线：${phase}不得清除另一端 13`, async () => {
      await clearStorage();
      const key = "browserToolboxSettings";
      const initial = structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
      const future = { ...structuredClone(initial), schemaVersion: 13 };
      const storage = new BrowserToolboxSettingsStorageAdapter();
      const repository = new BrowserToolboxSettingsRepository(storage);
      const inject = () => storage.sync.set({ [key]: future });
      if (phase === "双区11与13") {
        initial.schemaVersion = 11;
        initial.general.browserSyncEnabled = false;
        await storage.local.set({ [key]: initial });
        await inject();
      } else {
        if (phase === "10迁移会话失败") {
          initial.schemaVersion = 10;
          delete initial.tools.tabFullTextSearch;
          storage.readSessionOverrides = async () => {
            await inject();
            throw new Error("合成会话读取失败");
          };
        }
        await storage.sync.set({ [key]: initial });
      }
      const run = async () => {
        const draft = await repository.load(BrowserToolboxCommandRegistry);
        if (phase === "已有12切区") await inject();
        draft.general.enabled = false;
        draft.general.browserSyncEnabled = false;
        await repository.setSettings(draft, BrowserToolboxCommandRegistry);
      };
      const [result] = await Promise.allSettled([run()]);
      assert.equal(13, (await storage.sync.get(key))[key]?.schemaVersion);
      assert.equal("rejected", result.status);
      assert.equal(phase === "10迁移会话失败" ? "合成会话读取失败" : "CONFIGURATION_EXTERNAL_CONFLICT",
        result.reason.code || result.reason.message);
      deepStrictEqual((await storage.local.get(key))[key], phase === "双区11与13" ? initial : undefined);
    });
  }

  should("合法 11 仅浏览或重启保持缺失、空数组、旧六项和自定义顺序，备份零写入", async () => {
    const schema = BrowserToolboxSettingsSchema;
    for (const ids of [undefined, [], schema.DEFAULT_ACTION_TOOL_IDS, ["qr.code", "table.convert"]]) {
      await clearStorage();
      const original = schema.clone(schema.DEFAULT_SETTINGS);
      original.schemaVersion = 11;
      if (ids === undefined) delete original.tools.pinnedIds;
      else original.tools.pinnedIds = [...ids];
      await chrome.storage.sync.set({ browserToolboxSettings: original });
      const storage = Object.create(BrowserToolboxSettingsStorageInstance);
      const calls = [];
      for (const method of ["writeSettings", "writeMigrationBackup", "restoreSettings"]) {
        storage[method] = async (...args) => {
          calls.push(method);
          return await BrowserToolboxSettingsStorageInstance[method](...args);
        };
      }
      for (let index = 0; index < 2; index++) {
        const repository = new BrowserToolboxSettingsRepository(storage);
        const loaded = await repository.load(BrowserToolboxCommandRegistry);
        assert.equal({ ...original, schemaVersion: 12 }, loaded);
        assert.equal(original, (await chrome.storage.sync.get(null)).browserToolboxSettings);
        assert.equal({}, await chrome.storage.local.get(null));
        assert.equal([], calls);
      }
    }
  });

  should("后备仓库撤销不写，首次修改保留真实旧档，并拒绝覆盖其他端更改", async () => {
    const key = "browserToolboxSettings";
    for (const conflict of [false, true]) {
      await clearStorage();
      const old = BrowserToolboxSettingsSchema.clone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
      old.schemaVersion = 11;
      delete old.tools.pinnedIds;
      await chrome.storage.sync.set({ [key]: old });
      const repository = new BrowserToolboxSettingsRepository();
      const draft = await repository.load(BrowserToolboxCommandRegistry);
      await repository.setSettings(draft, BrowserToolboxCommandRegistry);
      assert.equal(old, (await chrome.storage.sync.get(null))[key]);
      assert.equal({}, await chrome.storage.local.get(null));
      draft.tools.pinnedIds = ["image.compress"];
      chrome.storage.onChanged.func = undefined;
      const remote = structuredClone(old);
      remote.tools.pinnedIds = [];
      if (conflict) await chrome.storage.sync.set({ [key]: remote });
      const [result] = await Promise.allSettled([repository.setSettings(draft, BrowserToolboxCommandRegistry)]);
      if (conflict) assert.equal("CONFIGURATION_EXTERNAL_CONFLICT", result.reason?.code);
      else {
        // 合并默认字段后对象键的插入顺序会变，严格比较完整对象及所有数组的顺序。
        deepStrictEqual(result.value, draft);
        assert.equal(["image.compress"], result.value.tools.pinnedIds);
      }
      deepStrictEqual((await chrome.storage.sync.get(null))[key], conflict ? remote : draft);
      assert.equal(conflict ? undefined : old, (await chrome.storage.local.get(null)).browserToolboxSettingsMigrationBackup);
    }
  });

  for (const stage of ["备份", "第二次配额检查", "写目标区后"]) {
    for (const switchArea of [false, true]) {
      should(`11 首次保存期间${stage}遇外部${switchArea ? "切区" : "更新"}，保留原件、外部值和草稿`, async () => {
        await clearStorage();
        const key = "browserToolboxSettings";
        const old = structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
        old.schemaVersion = 11;
        old.tools.pinnedIds = [];
        const remote = structuredClone(old);
        remote.general.browserSyncEnabled = !switchArea;
        remote.tools.pinnedIds = ["qr.code"];
        await chrome.storage.sync.set({ [key]: old });
        const storage = new BrowserToolboxSettingsStorageAdapter();
        const repository = new BrowserToolboxSettingsRepository(storage);
        const draft = await repository.load(BrowserToolboxCommandRegistry);
        chrome.storage.onChanged.func = undefined;
        draft.tools.pinnedIds = ["data.mask"];
        const expected = structuredClone(draft);
        let injected = false;
        async function inject() {
          if (injected) return;
          injected = true;
          if (switchArea) {
            await chrome.storage.local.set({ [key]: remote });
            await chrome.storage.sync.remove(key);
          } else {
            await chrome.storage.sync.set({ [key]: remote });
          }
        }
        const backup = storage.writeMigrationBackup.bind(storage);
        storage.writeMigrationBackup = async (raw) => {
          await backup(raw);
          if (stage === "备份") await inject();
        };
        let checks = 0;
        const budget = storage.assertSyncBudget.bind(storage);
        storage.assertSyncBudget = async (value) => {
          await budget(value);
          if (++checks === 2 && stage === "第二次配额检查") await inject();
        };
        const set = storage.sync.set;
        storage.sync.set = async function (items) {
          await set.call(this, items);
          if (stage === "写目标区后" && items[key]?.schemaVersion === 12) await inject();
        };
        try {
          const [result] = await Promise.allSettled([repository.setSettings(draft, BrowserToolboxCommandRegistry)]);
          const sync = (await chrome.storage.sync.get(null))[key];
          const local = await chrome.storage.local.get(null);
          assert.isTrue(injected);
          deepStrictEqual(draft, expected);
          deepStrictEqual(local.browserToolboxSettingsMigrationBackup, old);
          deepStrictEqual(sync, switchArea ? undefined : remote);
          deepStrictEqual(local[key], switchArea ? remote : undefined);
          assert.equal("CONFIGURATION_EXTERNAL_CONFLICT", result.reason?.code);
          deepStrictEqual(repository.getSettings(), { ...old, schemaVersion: 12 });
        } finally {
          storage.sync.set = set;
        }
      });
    }
  }

  should("拒绝高版本、畸形版本和非法旧布局时不生成备份、不覆盖旧备份、不执行恢复写入", async () => {
    for (const raw of [
      { schemaVersion: 13 }, { schemaVersion: "11" }, { schemaVersion: 11.5 },
      { schemaVersion: 11, tools: { pinnedIds: ["code.format"] } },
      { schemaVersion: 11, tools: { popup: { preset: "minimal", future: true } } },
      { schemaVersion: 12, tools: { contextMenu: { enabled: false, toolIds: ["image.ocr"] } } },
    ]) {
      await clearStorage();
      const backup = { browserToolboxSettingsMigrationBackup: { schemaVersion: 9 } };
      await chrome.storage.sync.set({ browserToolboxSettings: raw });
      await chrome.storage.local.set(backup);
      const storage = Object.create(BrowserToolboxSettingsStorageInstance);
      const calls = [];
      for (const method of ["writeSettings", "writeMigrationBackup", "restoreSettings"]) {
        storage[method] = async (...args) => {
          calls.push(method);
          return await BrowserToolboxSettingsStorageInstance[method](...args);
        };
      }
      const repo = new BrowserToolboxSettingsRepository(storage);
      let rejected = false;
      try {
        await repo.load(BrowserToolboxCommandRegistry);
      } catch {
        rejected = true;
      }
      assert.isTrue(rejected);
      assert.equal([], calls);
      assert.equal(backup, await chrome.storage.local.get(null));
      assert.equal(raw, (await chrome.storage.sync.get(null)).browserToolboxSettings);
    }
  });

  should("ignore object key order when deciding whether to create a backup", async () => {
    await clearStorage();
    const defaults = BrowserToolboxSettingsSchema.clone(
      BrowserToolboxSettingsSchema.DEFAULT_SETTINGS,
    );
    const reordered = Object.fromEntries(Object.entries(defaults).reverse());
    await chrome.storage.sync.set({ browserToolboxSettings: reordered });

    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);

    const local = await chrome.storage.local.get("browserToolboxSettingsMigrationBackup");
    assert.equal(undefined, local.browserToolboxSettingsMigrationBackup);
  });

  should("move a migrated sync-disabled configuration into local storage", async () => {
    await clearStorage();
    await chrome.storage.sync.set({
      browserToolboxSettings: { general: { browserSyncEnabled: false } },
    });

    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);

    assert.equal("local", repository.storageArea);
    assert.isFalse(repository.getSettings().general.browserSyncEnabled);
    assert.equal(
      undefined,
      (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
    );
    assert.isFalse(
      (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings.general
        .browserSyncEnabled,
    );
  });

  should("deduplicate concurrent initial loads in one context", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    const originalGet = chrome.storage.sync.get;
    let readCount = 0;
    chrome.storage.sync.get = async function (...args) {
      // 只统计一次初始化所需的规范/旧键联合读取；写入失败回滚会额外读取目标键。
      if (Array.isArray(args[0]) && args[0].includes("openKeyMouseSettings")) readCount++;
      await Promise.resolve();
      return originalGet.apply(this, args);
    };
    try {
      const [first, second] = await Promise.all([
        repository.ensureLoaded(BrowserToolboxCommandRegistry),
        repository.ensureLoaded(BrowserToolboxCommandRegistry),
      ]);
      assert.isTrue(first === second);
      assert.equal(1, readCount);
    } finally {
      chrome.storage.sync.get = originalGet;
    }
  });

  should("read the canonical locale before the legacy locale", async () => {
    await clearStorage();
    await chrome.storage.sync.set({
      browserToolboxSettings: { general: { language: "zh_CN" } },
      openKeyMouseSettings: { general: { language: "en" } },
    });
    const repository = new BrowserToolboxSettingsRepository();
    assert.equal("zh_CN", await repository.getStoredLocale());
  });

  should("fall back to the legacy locale inside the repository", async () => {
    await clearStorage();
    await chrome.storage.sync.set({ openKeyMouseSettings: { general: { language: "en" } } });
    const repository = new BrowserToolboxSettingsRepository();
    assert.equal("en", await repository.getStoredLocale());
  });

  should("refresh Vimium search engines before reading them", async () => {
    const calls = [];
    const repository = new BrowserToolboxSettingsRepository({}, {
      async load() {
        calls.push("load");
      },
      get(name) {
        calls.push(name);
        return name === "searchEngines" ? "local: https://example.com/search?q=%s Local" : null;
      },
    });
    assert.equal(
      "local: https://example.com/search?q=%s Local",
      await repository.getSearchEngines(),
    );
    assert.equal(["load", "searchEngines"], calls);
  });

  should("apply sync, session, site and Vimium exclusion state", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);
    const events = [];
    const listener = (settings) => events.push(settings);
    repository.addEventListener(listener);

    const next = BrowserToolboxSettingsSchema.clone(
      BrowserToolboxSettingsSchema.DEFAULT_SETTINGS,
    );
    next.siteRules = [{
      pattern: "^https://example\\.com/.*$",
      matchType: "regex",
      modules: { mouse: false },
    }];
    next.exclusionRules = [{ pattern: "https://example.com/*", passKeys: "" }];
    await chrome.storage.sync.set({ browserToolboxSettings: next });
    const sessionChanged = new Promise((resolve) => {
      const onSessionChange = () => {
        if (repository.sessionOverrides.mouse !== true) return;
        repository.removeEventListener(onSessionChange);
        resolve();
      };
      repository.addEventListener(onSessionChange);
    });
    await chrome.storage.session.set({
      browserToolboxSessionOverrides: { mouse: true, cursor: false, ignored: true },
    });
    await sessionChanged;
    const originalSettings = globalThis.Settings;
    globalThis.Settings = undefined;
    try {
      const effective = repository.getEffectiveSettings("https://example.com/page");
      assert.isTrue(effective.effectiveModules.mouse);
      assert.isFalse(effective.effectiveModules.keyboard);
      assert.isFalse(effective.effectiveModules.cursor);
      assert.isTrue(events.length >= 2);
      effective.general.enabled = false;
      effective.siteRules[0].modules.mouse = true;
      effective.exclusionRules.length = 0;
      const reread = repository.getEffectiveSettings("https://example.com/page");
      assert.isTrue(reread.general.enabled);
      assert.isFalse(reread.siteRules[0].modules.mouse);
      assert.isFalse(reread.effectiveModules.keyboard);

      globalThis.Settings = {
        isLoaded: () => true,
        get: () => [{ pattern: "https://example.com/*", passKeys: "j" }],
      };
      assert.isTrue(
        repository.getEffectiveSettings("https://example.com/page").effectiveModules.keyboard,
      );

      globalThis.Settings = {
        isLoaded: () => {
          throw new Error("not ready");
        },
      };
      assert.isFalse(
        repository.getEffectiveSettings("https://example.com/page").effectiveModules.keyboard,
      );
    } finally {
      globalThis.Settings = originalSettings;
    }
    repository.removeEventListener(listener);
  });

  should("make the global enabled flag override every module", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);
    await repository.update((settings) => {
      settings.general.enabled = false;
      return settings;
    }, BrowserToolboxCommandRegistry);
    await repository.setSessionOverrides({ mouse: true, keyboard: true });
    const modules = repository.getEffectiveSettings("https://example.com/").effectiveModules;
    assert.isFalse(modules.enabled);
    for (const name of BrowserToolboxModuleRegistry.ids({ siteRule: true })) {
      assert.isFalse(modules[name]);
    }
  });

  should("migrate legacy storage keys without deleting the source values", async () => {
    await clearStorage();
    const legacy = BrowserToolboxSettingsSchema.clone(
      BrowserToolboxSettingsSchema.DEFAULT_SETTINGS,
    );
    legacy.mouse.bindings[11].commandName = "OpenKeyMouse.newWindow";
    await chrome.storage.sync.set({ openKeyMouseSettings: legacy });
    await chrome.storage.session.set({
      openKeyMouseSessionOverrides: { mouse: false },
    });

    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);

    assert.equal(
      "BrowserToolbox.newWindow",
      repository.getSettings().mouse.bindings[11].commandName,
    );
    assert.equal({ mouse: false }, repository.sessionOverrides);
    assert.equal(
      "BrowserToolbox.newWindow",
      (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings.mouse
        .bindings[11].commandName,
    );
    assert.equal(
      legacy,
      (await chrome.storage.sync.get("openKeyMouseSettings")).openKeyMouseSettings,
    );
    assert.equal(
      { mouse: false },
      (await chrome.storage.session.get("browserToolboxSessionOverrides"))
        .browserToolboxSessionOverrides,
    );
    assert.equal(
      legacy,
      (await chrome.storage.local.get("browserToolboxSettingsMigrationBackup"))
        .browserToolboxSettingsMigrationBackup,
    );
  });

  should("弹窗读取旧快照时会话已恢复，不把暂停状态带回界面", async () => {
    await clearStorage();
    const key = "browserToolboxSessionOverrides";
    await chrome.storage.session.set({ [key]: { enabled: false } });
    const storage = Object.create(BrowserToolboxSettingsStorageInstance);
    const read = storage.readSessionOverrides.bind(storage);
    let initial = true;
    storage.readSessionOverrides = async () => {
      const before = await read();
      if (initial) {
        initial = false;
        await chrome.storage.session.remove(key);
        await chrome.storage.onChanged.call(key, undefined, "session");
      }
      return before;
    };
    const reader = new BrowserToolboxSettingsRepository(storage, undefined, {
      migrateLegacySession: false,
    });
    await reader.load(BrowserToolboxCommandRegistry);
    assert.equal({}, reader.sessionOverrides);
    assert.equal({}, await chrome.storage.session.get(null));
  });

  should("首次会话读失败不留下临时监听，下一次加载仍可接收暂停和恢复", async () => {
    await clearStorage();
    const storage = Object.create(BrowserToolboxSettingsStorageInstance);
    const observers = new Set();
    storage.session = Object.create(chrome.storage.session);
    storage.session.browserToolboxChanges = {
      addListener: (listener) => observers.add(listener),
      removeListener: (listener) => observers.delete(listener),
    };
    storage.readSessionOverrides = () => Promise.reject(new Error("首次读取失败"));
    const reader = new BrowserToolboxSettingsRepository(storage);
    const [first] = await Promise.allSettled([reader.ensureLoaded(BrowserToolboxCommandRegistry)]);
    assert.equal("rejected", first.status);
    assert.equal("首次读取失败", first.reason.message);
    assert.equal(0, observers.size);
    assert.isFalse(Boolean(chrome.storage.onChanged.func));
    assert.isFalse(reader.listenerInstalled);
    assert.equal(null, reader.settings);
    delete storage.readSessionOverrides;
    await reader.ensureLoaded(BrowserToolboxCommandRegistry);
    assert.equal(1, observers.size);
    const key = "browserToolboxSessionOverrides";
    storage.session.store[key] = { enabled: false };
    await [...observers][0]({ [key]: { newValue: storage.session.store[key] } }, "session");
    assert.equal({ enabled: false }, reader.sessionOverrides);
    delete storage.session.store[key];
    await chrome.storage.onChanged.call(key, undefined, "session");
    assert.equal({}, reader.sessionOverrides);
  });

  should("加载后迟到的旧会话键仅由后台迁移，规范键优先并保留旧值", async () => {
    await clearStorage();
    const reader = new BrowserToolboxSettingsRepository(undefined, undefined, {
      migrateLegacySession: false,
    });
    await reader.load(BrowserToolboxCommandRegistry);
    const legacy = "openKeyMouseSessionOverrides";
    const key = "browserToolboxSessionOverrides";
    const session = chrome.storage.session;
    const listener = chrome.storage.onChanged;
    const value = { mouse: false };
    await session.set({ [legacy]: value });
    await listener.call(legacy, value, "session");
    assert.equal(value, reader.sessionOverrides);
    assert.equal(undefined, (await session.get(key))[key]);
    await session.clear();
    const writer = new BrowserToolboxSettingsRepository();
    await writer.load(BrowserToolboxCommandRegistry);
    // 先放入原始存储，再单独等候同一个真实监听器返回，避免依赖微任务顺序。
    session.store[legacy] = value;
    await listener.call(legacy, value, "session");
    assert.equal({ [key]: value, [legacy]: value }, await session.get([key, legacy]));
    await writer.setSessionOverrides({ cursor: false });
    await listener.call(legacy, value, "session");
    assert.equal({ cursor: false }, (await session.get(key))[key]);
    assert.equal({ cursor: false }, writer.sessionOverrides);
  });

  should("旧会话迁移排队期间已经清空时不得重新写入", async () => {
    await clearStorage();
    const writer = new BrowserToolboxSettingsRepository();
    await writer.load(BrowserToolboxCommandRegistry);
    const legacy = "openKeyMouseSessionOverrides";
    const session = chrome.storage.session;
    const value = { enabled: false };
    session.store[legacy] = value;
    let resume;
    writer.sessionWrites = new Promise((resolve) => resume = resolve);
    const clearing = writer.clearSessionOverrides();
    const pending = chrome.storage.onChanged.call(legacy, value, "session");
    const queued = writer.sessionWrites;
    await new Promise((resolve) => {
      writer.addEventListener(() => resolve());
    });
    assert.isTrue(queued !== writer.sessionWrites);
    resume();
    await Promise.all([clearing, pending]);
    assert.equal({}, writer.sessionOverrides);
    assert.equal({}, await session.get(null));
  });

  should("clear a migrated legacy session override without restoring it on reload", async () => {
    await clearStorage();
    await chrome.storage.session.set({ openKeyMouseSessionOverrides: { mouse: false } });

    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);
    await repository.clearSessionOverrides();

    assert.equal({}, repository.sessionOverrides);
    const stored = await chrome.storage.session.get([
      "browserToolboxSessionOverrides",
      "openKeyMouseSessionOverrides",
    ]);
    assert.equal(undefined, stored.browserToolboxSessionOverrides);
    assert.equal(undefined, stored.openKeyMouseSessionOverrides);
    assert.isTrue(
      repository.getEffectiveSettings("https://example.com/").effectiveModules.mouse,
    );
  });

  should("persist validated settings and session overrides", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);
    let eventCount = 0;
    const listener = () => eventCount++;
    repository.addEventListener(listener);

    const updated = await repository.update((settings) => {
      settings.general.enabled = false;
    }, BrowserToolboxCommandRegistry);
    assert.isFalse(updated.general.enabled);
    const withCursor = await repository.update((settings) => {
      settings.cursor.enabled = true;
      return settings;
    }, BrowserToolboxCommandRegistry);
    assert.isTrue(withCursor.cursor.enabled);
    assert.isTrue(eventCount >= 2);

    const oversized = BrowserToolboxSettingsSchema.clone(withCursor);
    oversized.keyboard.keyMappings = "x".repeat(101 * 1024);
    let oversizedError = false;
    try {
      await repository.setSettings(oversized, BrowserToolboxCommandRegistry);
    } catch (_) {
      oversizedError = true;
    }
    assert.isTrue(oversizedError);

    let invalidError = false;
    try {
      await repository.setSessionOverrides({ mouse: "yes" });
    } catch (_) {
      invalidError = true;
    }
    assert.isTrue(invalidError);
    await repository.setSessionOverrides({ mouse: false, cursor: true });
    assert.equal({ mouse: false, cursor: true }, repository.sessionOverrides);
    await repository.clearSessionOverrides();
    assert.equal({}, repository.sessionOverrides);
    repository.removeEventListener(listener);
  });

  should(
    "toggle the configured storage area without leaving a duplicate canonical value",
    async () => {
      await clearStorage();
      const repository = new BrowserToolboxSettingsRepository();
      await repository.load(BrowserToolboxCommandRegistry);

      await repository.update((settings) => {
        settings.general.browserSyncEnabled = false;
        return settings;
      }, BrowserToolboxCommandRegistry);
      assert.equal(
        undefined,
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.isFalse(
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings.general
          .browserSyncEnabled,
      );

      await repository.update((settings) => {
        settings.general.browserSyncEnabled = true;
        return settings;
      }, BrowserToolboxCommandRegistry);
      assert.equal(
        undefined,
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.isTrue(
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings.general
          .browserSyncEnabled,
      );
      // 存储 change 监听是异步的；等待它处理跨区域写入的过渡事件，确认旧值不会写回。
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(
        undefined,
        (await chrome.storage.local.get("browserToolboxSettings")).browserToolboxSettings,
      );
      assert.isTrue(
        (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings.general
          .browserSyncEnabled,
      );
    },
  );

  should("expose local asset access through the repository facade", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    const asset = "data:image/png;base64,AA==";
    await repository.writeLocalAsset("browserToolboxCursor-test", asset);
    assert.equal(asset, await repository.readLocalAsset("browserToolboxCursor-test"));
    await repository.removeLocalAsset("browserToolboxCursor-test");
    assert.equal(undefined, await repository.readLocalAsset("browserToolboxCursor-test"));
  });

  should("keep the last valid memory snapshot when storage write fails", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);
    const before = repository.getSettings();
    const originalSet = chrome.storage.sync.set;
    chrome.storage.sync.set = async () => {
      throw new Error("simulated storage failure");
    };
    try {
      let failed = false;
      try {
        await repository.update((settings) => {
          settings.general.enabled = false;
        }, BrowserToolboxCommandRegistry);
      } catch (error) {
        failed = error.message === "simulated storage failure";
      }
      assert.isTrue(failed);
      assert.equal(before, repository.getSettings());
    } finally {
      chrome.storage.sync.set = originalSet;
    }
  });

  should("keep session overrides when clearing storage fails", async () => {
    await clearStorage();
    const repository = new BrowserToolboxSettingsRepository();
    await repository.load(BrowserToolboxCommandRegistry);
    await repository.setSessionOverrides({ mouse: false });
    const originalRemove = chrome.storage.session.remove;
    chrome.storage.session.remove = async () => {
      throw new Error("simulated session clear failure");
    };
    try {
      let failed = false;
      try {
        await repository.clearSessionOverrides();
      } catch (error) {
        failed = error.message === "simulated session clear failure";
      }
      assert.isTrue(failed);
      assert.equal({ mouse: false }, repository.sessionOverrides);
    } finally {
      chrome.storage.session.remove = originalRemove;
    }
  });

  should("增强写入排队后按存储中的最新站点和暂停状态裁决", async () => {
    await clearStorage();
    const repo = new BrowserToolboxSettingsRepository();
    const registry = BrowserToolboxCommandRegistry;
    await repo.ensureLoaded(registry);
    const tab = { url: "https://example.com/", windowId: 3 };
    stub(chrome.tabs, "get", () => Promise.resolve({ ...tab }));
    const apply = () => repo.updateSessionOverrides((current) => ({ ...current, mouse: false }),
      { enhancementTab: { id: 7, ...tab }, registry });
    const saved = repo.getSettings();
    saved.siteRules = [{ pattern: "https://example.com/*", enabled: false }];
    let duringRead;
    stub(repo.storage, "readSettings", () => {
      duringRead?.();
      return Promise.resolve({ value: saved });
    });
    assert.equal("SITE_DISABLED", await apply().then(() => "", (error) => error.message));
    assert.equal({}, (await repo.storage.readSessionOverrides()).value || {});
    for (const update of [{ url: "https://next.test/" }, { pendingUrl: tab.url }, { windowId: 4 }]) {
      const original = { ...tab };
      duringRead = () => Object.assign(tab, update);
      assert.equal("SOURCE_CHANGED", await apply().then(() => "", (error) => error.message));
      assert.equal({}, (await repo.storage.readSessionOverrides()).value || {});
      delete tab.pendingUrl;
      Object.assign(tab, original);
    }
    duringRead = null;
    saved.siteRules = [];
    // 两次读取均得到新的可用站点时，仍须拒绝原站点发来的旧请求。
    const changed = apply();
    tab.url = "https://next.test/";
    assert.equal("SOURCE_CHANGED", await changed.then(() => "", (error) => error.message));
    assert.equal({}, (await repo.storage.readSessionOverrides()).value || {});
    tab.url = "https://example.com/";
    const pause = repo.setSessionOverrides({ enabled: false });
    const queued = apply();
    await pause;
    assert.equal("SESSION_PAUSED", await queued.then(() => "", (error) => error.message));
    assert.equal({ enabled: false }, (await repo.storage.readSessionOverrides()).value);
    await repo.clearSessionOverrides();
    await apply();
    assert.equal({ mouse: false }, (await repo.storage.readSessionOverrides()).value);
  });

  for (const [name, area, key, overrides] of [
    ["旧会话暂停", "session", "openKeyMouseSessionOverrides", { enabled: false }],
    ["规范会话变化", "session", "browserToolboxSessionOverrides", { cursor: false }],
    ["规范会话暂停", "session", "browserToolboxSessionOverrides", { enabled: false }],
    ["规范站点停用", "sync", "browserToolboxSettings"],
    ["本机站点停用", "local", "browserToolboxSettings"],
    ["旧键站点停用", "sync", "openKeyMouseSettings"],
  ]) {
    should("增强第二次读取标签期间拒绝过期写入并允许恢复：" + name, async () => {
      await clearStorage();
      const { onChanged, session, sync } = chrome.storage;
      const listeners = new Set();
      const writes = [];
      // 原桩只存一个回调。按快照分发，避免临时监听覆盖仓库的常驻监听。
      stub(onChanged, "addListener", (fn) => listeners.add(fn));
      stub(onChanged, "removeListener", (fn) => listeners.delete(fn));
      onChanged.func = (changes, source) => {
        const next = changes.browserToolboxSessionOverrides?.newValue;
        if (source === "session" && next) writes.push(structuredClone(next));
        return Promise.all([...listeners].map((fn) => fn(changes, source)));
      };
      const registry = BrowserToolboxCommandRegistry;
      const repo = new BrowserToolboxSettingsRepository();
      const tab = { id: 7, windowId: 3, url: "https://example.com/" };
      const apply = () => repo.updateSessionOverrides(
        (current) => ({ ...current, mouse: false }),
        { enhancementTab: tab, registry },
      );
      let calls = 0;
      let enter;
      let release;
      const entered = new Promise((resolve) => enter = resolve);
      const gate = new Promise((resolve) => release = resolve);
      stub(chrome.tabs, "get", async () => {
        if (++calls === 2) {
          enter(true);
          await gate;
        }
        return { ...tab };
      });
      try {
        // 旧站点键须独立生效，避免空库首次加载生成的规范键遮蔽旧键。
        if (key === "openKeyMouseSettings") repo.installListener(registry);
        else await repo.ensureLoaded(registry);
        const permanent = [...listeners];
        const checkListeners = () => {
          assert.equal(permanent.length, listeners.size);
          for (const fn of permanent) assert.isTrue(listeners.has(fn));
        };
        assert.isTrue(permanent.length > 0);
        const original = repo.getSettings();
        const disabled = repo.getSettings();
        // 本机用例显式关闭同步，否则仓库会将配置纠正回同步区。
        if (area === "local") disabled.general.browserSyncEnabled = false;
        disabled.siteRules = [{ pattern: "https://example.com/*", enabled: false }];
        const result = Promise.allSettled([apply()]);
        assert.isTrue(await Promise.race([entered, result.then(() => false)]));
        const value = overrides || disabled;
        chrome.storage[area].store[key] = structuredClone(value);
        // 旧键迁移排在当前写入之后，先发通知再放行，不能在此等待迁移。
        const notified = onChanged.call(key, value, area);
        release();
        const [outcome] = await result;
        await notified;
        await repo.reloadPromise;
        await repo.sessionWrites;
        assert.equal("rejected", outcome.status);
        assert.isFalse(writes.some((entry) => Object.hasOwn(entry, "mouse")));
        assert.equal(overrides || {}, (await repo.storage.readSessionOverrides()).value);
        assert.equal(overrides || {}, repo.sessionOverrides);
        assert.equal(value, (await chrome.storage[area].get(key))[key]);
        checkListeners();

        // 站点仍停用时也能独立暂停、恢复会话。恢复不得顺带解除站点规则。
        if (!overrides) {
          await repo.setSessionOverrides({ enabled: false });
          assert.equal({ enabled: false }, (await repo.storage.readSessionOverrides()).value);
        }
        await repo.clearSessionOverrides();
        assert.equal({}, await session.get(null));
        assert.equal({}, repo.sessionOverrides);
        if (!overrides) {
          assert.equal(disabled.siteRules, (await repo.storage.readSettings()).value.siteRules);
          if (area === "local") await chrome.storage.local.remove(key);
          await sync.set({ browserToolboxSettings: original });
          await repo.reloadPromise;
        }
        await apply();
        assert.equal({ mouse: false }, (await repo.storage.readSessionOverrides()).value);
        assert.equal({ mouse: false }, repo.sessionOverrides);
        checkListeners();
      } finally {
        release();
        listeners.clear();
        onChanged.func = undefined;
      }
    });
  }

  should("增强写入遇到未完成事务或配置代次变化时拒绝，不阻断下一条请求", async () => {
    await clearStorage();
    const registry = BrowserToolboxCommandRegistry;
    const repo = new BrowserToolboxSettingsRepository();
    await repo.ensureLoaded(registry);
    const tab = { id: 7, windowId: 3, url: "https://example.com/" };
    const keys = { state: "browserToolboxKeyboardMigrationState", index: "browserToolboxKeyboardSettings" };
    const prefix = "browserToolboxKeyboardData:";
    stub(globalThis, "BrowserToolboxConfigurationStore", { KEYS: keys, CHUNK_PREFIX: prefix });
    stub(globalThis, "BrowserToolboxConfigurationClientInstance", { enabled: false });
    const writer = { busy: false };
    stub(globalThis, "BrowserToolboxConfigurationWriterInstance", writer);
    let notify;
    let reads = 0;
    let updates = 0;
    stub(chrome.tabs, "get", () => {
      if (++reads === 2) notify?.();
      return Promise.resolve({ ...tab });
    });
    const apply = () => repo.updateSessionOverrides((current) => {
      updates++;
      return { ...current, mouse: false };
    }, { enhancementTab: tab, registry });
    for (const key of [keys.state, keys.index, prefix + "draft:toolbox:0", "busy", "start"]) {
      reads = 0;
      writer.busy = key === "start";
      notify = () => {
        if (key === "busy") writer.busy = true;
        else chrome.storage.onChanged.call(key, undefined, "local");
      };
      assert.equal("SOURCE_CHANGED", await apply().then(() => "", (error) => error.message));
      assert.equal({}, (await repo.storage.readSessionOverrides()).value);
      assert.equal(0, updates);
      assert.equal(key === "start" ? 1 : 2, reads);
    }
    writer.busy = false;
    reads = 0;
    notify = () => chrome.storage.onChanged.call("browserToolboxCursor-local", undefined, "local");
    await apply();
    assert.equal(1, updates);
    assert.equal({ mouse: false }, (await repo.storage.readSessionOverrides()).value);
  });

  should("按顺序合并会话开关，单次写入失败后仍可恢复和继续修改", async () => {
    await clearStorage();
    const repo = new BrowserToolboxSettingsRepository();
    await repo.ensureLoaded();
    const apply = (patch) => repo.updateSessionOverrides((overrides) => ({ ...overrides, ...patch }));
    const results = await Promise.allSettled([
      apply({ mouse: false }), apply({ keyboard: "错误" }), apply({ wheel: false, rocker: false }),
    ]);
    assert.equal(["fulfilled", "rejected", "fulfilled"], results.map((entry) => entry.status));
    assert.equal({ mouse: false, wheel: false, rocker: false }, (await repo.storage.readSessionOverrides()).value);
    await Promise.all([repo.clearSessionOverrides(), apply({ superDrag: false })]);
    assert.equal({ superDrag: false }, repo.sessionOverrides);
  });

  should("restore raw settings when migration or validation fails", async () => {
    await clearStorage();
    const raw = { schemaVersion: 99, unexpected: "preserve" };
    await chrome.storage.sync.set({ browserToolboxSettings: raw });
    const repository = new BrowserToolboxSettingsRepository();
    let failed = false;
    try {
      await repository.load(BrowserToolboxCommandRegistry);
    } catch (error) {
      failed = error.message.includes("Unsupported schema version");
    }
    assert.isTrue(failed);
    assert.equal(
      raw,
      (await chrome.storage.sync.get("browserToolboxSettings"))["browserToolboxSettings"],
    );
  });
});
