// SPDX-License-Identifier: GPL-3.0-or-later
// V6 布局原子合并、规则并发冲突、受限持久站点开关与创建凭据保护专项单元测试。
import "../../test_helper.js";
import "../../../../lib/settings.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/protocol/command_definitions.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/shared/regex_safety.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../../background_scripts/browser_toolbox/settings/configuration_writer.js";

const config = BrowserToolboxConfigurationStore;
const schema = BrowserToolboxSettingsSchema;
const clone = (value) => structuredClone(value);
const siteProof = (url, overrides = {}) => ({
  ok: true,
  origin: new URL(url).origin,
  url,
  documentId: "doc-1",
  isStillValid: () => true,
  ...overrides,
});

function makeHarness(initial = {}) {
  const listeners = new Set();
  const storage = { onChanged: { addListener: (listener) => listeners.add(listener) } };
  for (const name of ["sync", "local", "session"]) {
    const values = clone(initial[name] || {});
    storage[name] = {
      values,
      QUOTA_BYTES: name === "sync" ? 102400 : 10 * 1024 * 1024,
      QUOTA_BYTES_PER_ITEM: 8192,
      MAX_ITEMS: 512,
      async get(keys) {
        if (keys == null) return clone(values);
        const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
        const out = {};
        for (const key of list) {
          if (Object.hasOwn(values, key)) out[key] = clone(values[key]);
          else if (keys && typeof keys === "object" && !Array.isArray(keys) && Object.hasOwn(keys, key)) {
            out[key] = clone(keys[key]);
          }
        }
        return out;
      },
      async set(entries) {
        const changes = {};
        for (const [key, value] of Object.entries(entries)) {
          const oldValue = values[key];
          values[key] = clone(value);
          changes[key] = { oldValue, newValue: clone(value) };
        }
        for (const listener of listeners) listener(changes, name);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const changes = {};
        for (const key of list) {
          if (!Object.hasOwn(values, key)) continue;
          const oldValue = values[key];
          delete values[key];
          changes[key] = { oldValue };
        }
        for (const listener of listeners) listener(changes, name);
      },
      async getBytesInUse(keys) {
        const list = keys == null ? Object.keys(values) : Array.isArray(keys) ? keys : [keys];
        return list.reduce(
          (sum, key) => sum + (Object.hasOwn(values, key) ? config.itemBytes(key, values[key]) : 0),
          0,
        );
      },
    };
  }
  const create = () =>
    new config.ConfigurationWriter({
      storage,
      defaults: () => clone(Settings.defaultOptions),
      migrateLegacy: (value) => clone(value),
      validateLegacy: () => {},
      migrateToolbox: (value) => BrowserToolboxSettingsMigrations.migrate(value),
      validateToolbox: (value) => BrowserToolboxSettingsValidator.assertValid(value),
    });
  return { storage, create };
}

async function expectCode(promise, code) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.isTrue(Boolean(caught), `expected error ${code}, got none`);
  assert.equal(code, caught.code);
  return caught;
}

context("V6 popup layout atomic merge and restricted site toggle", () => {
  should("preserve missing popup when saving unrelated field and reject concurrent popup conflicts", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    assert.isFalse(Object.hasOwn(initial.toolboxSource.value.tools, "popup"));

    // 修改无关字段不得补写 tools.popup，也不得给无 ID 历史规则补 ID。
    const baseToolbox = clone(initial.toolboxSource.value);
    const noIdRule = { matchType: "glob", pattern: "https://legacy-noid.test/*", enabled: false, modules: {} };
    baseToolbox.siteRules = [...baseToolbox.siteRules, noIdRule];
    const seeded = await writer.commit({
      legacyPatch: {},
      toolbox: baseToolbox,
      baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
    });
    assert.isFalse(Object.hasOwn(seeded.toolboxSource.value.tools, "popup"));
    assert.isFalse(Object.hasOwn(seeded.toolboxSource.value.siteRules.at(-1), "id"));

    // 并发冲突：两个编辑器各自把 popup 改成不同预设，后提交者必须被拒绝。
    const first = clone(seeded.toolboxSource.value);
    first.tools.popup = { preset: "minimal" };
    first.tools.pinnedIds = [];
    await writer.commit({
      legacyPatch: {},
      toolbox: first,
      baseline: { keyboard: seeded.keyboard, toolbox: seeded.toolboxSource.value },
    });

    const second = clone(seeded.toolboxSource.value);
    second.tools.popup = { preset: "clipper" };
    second.tools.pinnedIds = ["page.markdown"];
    await expectCode(
      writer.commit({
        legacyPatch: {},
        toolbox: second,
        baseline: { keyboard: seeded.keyboard, toolbox: seeded.toolboxSource.value },
      }),
      "browser-toolbox-settings-conflict",
    );
  });

  should("enforce popup site rule creation, credentialed restore, restart protection, and complex blocking", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const origin = "https://demo.test";
    const verifySource = async () => siteProof(`${origin}/home`);

    // 1. 首次关闭创建 popup-site- 规则并登记内存凭据。
    const offResult = await writer.setPopupSiteEnabled({
      origin,
      enabled: false,
      expectedRevision: initial.revision,
      verifySource,
    });
    assert.isFalse(offResult.unchanged);
    assert.isTrue(offResult.createdRuleId.startsWith("popup-site-"));
    const createdRule = offResult.toolbox.siteRules.find((r) => r.id === offResult.createdRuleId);
    assert.isTrue(writer.hasPopupCreatedRule(createdRule));

    // 2. 相同后台实例恢复启用时允许移除该规则。
    const onResult = await writer.setPopupSiteEnabled({
      origin,
      enabled: true,
      expectedRevision: offResult.revision,
      verifySource,
    });
    assert.equal(offResult.createdRuleId, onResult.removedRuleId);
    assert.equal(undefined, onResult.toolbox.siteRules.find((r) => r.id === offResult.createdRuleId));

    // 3. 再次关闭后模拟后台重启（新实例内存凭据为空），恢复必须转管理。
    const offAgain = await writer.setPopupSiteEnabled({
      origin,
      enabled: false,
      expectedRevision: onResult.revision,
      verifySource,
    });
    const restartedWriter = h.create();
    const err = await expectCode(
      restartedWriter.setPopupSiteEnabled({
        origin,
        enabled: true,
        expectedRevision: offAgain.revision,
        verifySource,
      }),
      "MANAGE_REQUIRED",
    );
    assert.equal("CONFIRM_RESTORE_REQUIRED", err.reason);

    // 4. 会话暂停时必须锁定。
    await expectCode(
      restartedWriter.setPopupSiteEnabled({
        origin,
        enabled: false,
        expectedRevision: offAgain.revision,
        verifySource,
        isSessionPaused: () => true,
      }),
      "LOCKED_BY_SCOPE",
    );
  });

  should("update ordinary user exact rule in place and reject same-origin path exceptions", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const userRule = {
      id: "user-exact-1",
      matchType: "glob",
      pattern: "https://user-site.test/*",
      enabled: true,
      modules: { mouse: false },
      notes: "keep me",
    };
    const pathRule = {
      id: "path-exc-1",
      matchType: "glob",
      pattern: "https://complex.test/work/*",
      enabled: true,
      modules: {},
    };
    const next = clone(initial.toolboxSource.value);
    next.siteRules = [...next.siteRules, userRule, pathRule];
    const saved = await writer.commit({
      legacyPatch: {},
      toolbox: next,
      baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
    });

    // 普通用户规则仅原位修改 enabled，保留全部其他字段。
    const toggled = await writer.setPopupSiteEnabled({
      origin: "https://user-site.test",
      enabled: false,
      expectedRevision: saved.revision,
      verifySource: async () => siteProof("https://user-site.test/page"),
    });
    const updatedRule = toggled.toolbox.siteRules.find((r) => r.id === "user-exact-1");
    assert.equal(false, updatedRule.enabled);
    assert.equal({ mouse: false }, updatedRule.modules);
    assert.equal("keep me", updatedRule.notes);

    // 存在未命中当前路径的同源例外时拒绝写入。
    const complexErr = await expectCode(
      writer.setPopupSiteEnabled({
        origin: "https://complex.test",
        enabled: false,
        expectedRevision: toggled.revision,
        verifySource: async () => siteProof("https://complex.test/home"),
      }),
      "MANAGE_REQUIRED",
    );
    assert.equal("SAME_ORIGIN_EXCEPTION", complexErr.reason);
  });

  should("reject siteRules concurrent overwrite even when preferIncoming is enabled", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const byPopup = await writer.setPopupSiteEnabled({
      origin: "https://concurrent.test",
      enabled: false,
      expectedRevision: initial.revision,
      verifySource: async () => siteProof("https://concurrent.test/"),
    });
    const bySettings = clone(initial.toolboxSource.value);
    bySettings.siteRules = [
      ...bySettings.siteRules,
      { id: "settings-new", matchType: "glob", pattern: "https://other.test/*", enabled: false, modules: {} },
    ];
    await expectCode(
      writer.commit({
        legacyPatch: {},
        toolbox: bySettings,
        baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
      }),
      "browser-toolbox-settings-conflict",
    );
    assert.isTrue(Boolean(byPopup.createdRuleId));
  });

  should("reject schema9 projection when tools.popup is present", () => {
    const h = makeHarness();
    const writer = h.create();
    const before = clone(schema.DEFAULT_SETTINGS);
    const after = clone(schema.DEFAULT_SETTINGS);
    before.tools.popup = { preset: "developer" };
    assert.isFalse(writer.schema9PreservesNewFields(before, after));
  });

  // P1-1: 最终核验在首次持久写入前拒绝时，绝不进入 recover() 补写，零持久写入且无成功通知。
  should("P1-1: final verifyBeforeWrite rejection leaves zero persistent writes and no recoverable tx", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const seededToolbox = clone(initial.toolboxSource.value);
    const userRule = {
      id: "exact-p1-1",
      matchType: "glob",
      pattern: "https://p1-1.test/*",
      enabled: true,
      modules: {},
    };
    seededToolbox.siteRules = [...seededToolbox.siteRules, userRule];
    const seeded = await writer.commit({
      legacyPatch: {},
      toolbox: seededToolbox,
      baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
    });

    const page = "https://p1-1.test/doc";
    const cases = [
      { label: "SOURCE_CHANGED", outcome: { ok: false, code: "SOURCE_CHANGED" }, expectedCode: "SOURCE_CHANGED" },
      { label: "PERMISSION_DENIED", outcome: { ok: false, code: "PERMISSION_DENIED" }, expectedCode: "PERMISSION_DENIED" },
      { label: "PAUSED", outcome: { ok: false, code: "LOCKED_BY_SCOPE" }, expectedCode: "LOCKED_BY_SCOPE" },
      { label: "THROWS", throws: true, expectedCode: "SOURCE_CHANGED" },
      { label: "初次证明失效", invalidateFirst: true, outcome: siteProof(page), expectedCode: "SOURCE_CHANGED" },
      { label: "最终证明失效", outcome: siteProof(page, { isStillValid: () => false }), expectedCode: "SOURCE_CHANGED" },
      { label: "同址文档更换", outcome: siteProof(page, { documentId: "doc-2" }), expectedCode: "SOURCE_CHANGED" },
      { label: "等待期间会话暂停", pause: true, outcome: siteProof(page), expectedCode: "LOCKED_BY_SCOPE" },
    ];

    for (const c of cases) {
      let notifications = 0;
      const w = h.create();
      w.onCommit = () => { notifications += 1; };
      await w.read();
      const beforeLocal = clone(h.storage.local.values);
      const beforeSync = clone(h.storage.sync.values);
      let callCount = 0;
      await expectCode(
        w.setPopupSiteEnabled({
          origin: "https://p1-1.test",
          enabled: false,
          expectedRevision: seeded.revision,
          isSessionPaused: () => c.pause && callCount === 2,
          verifySource: async () => {
            callCount += 1;
            if (callCount === 1) {
              return siteProof(page, { isStillValid: () => !c.invalidateFirst || callCount === 1 });
            }
            if (c.throws) throw new Error("boom");
            return c.outcome;
          },
        }),
        c.expectedCode,
      );
      assert.equal(2, callCount);
      assert.equal(0, notifications, `${c.label}: must not emit onCommit`);
      assert.equal(beforeLocal, h.storage.local.values, `${c.label}: local storage must be unchanged`);
      assert.equal(beforeSync, h.storage.sync.values, `${c.label}: sync storage must be unchanged`);
      const restarted = h.create();
      const reread = await restarted.read();
      assert.equal(seeded.revision, reread.revision, `${c.label}: revision must not advance`);
      const rule = reread.toolboxSource.value.siteRules.find((r) => r.id === "exact-p1-1");
      assert.equal(true, rule.enabled, `${c.label}: rule enabled must remain true`);
    }

    // 对照：核验通过后发生真实写入中断，恢复协议仍能把合法事务完整提交一次。
    let commitCount = 0;
    const interrupted = h.create();
    interrupted.onCommit = () => { commitCount += 1; };
    let injected = false;
    interrupted.afterStep = async () => {
      if (!injected) {
        injected = true;
        throw Object.assign(new Error("crash"), { simulatedTermination: true });
      }
    };
    const interruption = await expectCode(
      interrupted.setPopupSiteEnabled({
        origin: "https://p1-1.test",
        enabled: false,
        expectedRevision: seeded.revision,
        verifySource: async () => siteProof(page),
      }),
      undefined,
    );
    assert.isTrue(interruption.simulatedTermination);
    const recoveredWriter = h.create();
    let recoveredCommits = 0;
    recoveredWriter.onCommit = () => { recoveredCommits += 1; };
    const afterRecovery = await recoveredWriter.read();
    assert.equal(seeded.revision + 1, afterRecovery.revision);
    assert.equal(false, afterRecovery.toolboxSource.value.siteRules.find((r) => r.id === "exact-p1-1").enabled);
    assert.equal(1, recoveredCommits);
    assert.equal(0, commitCount);
  });

  // P1-2: 外部 sync 冲突触发 CONFIGURATION_EXTERNAL_CONFLICT 后，弹窗切换本站必须拒绝，不得吸收或覆盖外部值。
  should("P1-2: reject popup toggle when external sync conflict is pending", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const seededToolbox = clone(initial.toolboxSource.value);
    seededToolbox.mouse.enabled = true;
    seededToolbox.siteRules = [
      ...seededToolbox.siteRules,
      { id: "p1-2-rule", matchType: "glob", pattern: "https://p1-2.test/*", enabled: true, modules: {} },
    ];
    const seeded = await writer.commit({
      legacyPatch: {},
      toolbox: seededToolbox,
      baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
    });

    // 外部直接修改 storage.sync，仅把 mouse.enabled 设为 false。
    const externalToolbox = clone(h.storage.sync.values[config.KEYS.toolbox]);
    externalToolbox.mouse.enabled = false;
    h.storage.sync.values[config.KEYS.toolbox] = externalToolbox;

    await writer.read();
    const previewAfterExternal = await writer.preview();
    assert.equal("CONFIGURATION_EXTERNAL_CONFLICT", previewAfterExternal.code);

    const beforeLocal = clone(h.storage.local.values);
    const beforeSync = clone(h.storage.sync.values);
    await expectCode(
      writer.setPopupSiteEnabled({
        origin: "https://p1-2.test",
        enabled: false,
        expectedRevision: seeded.revision,
        verifySource: async () => siteProof("https://p1-2.test/home"),
      }),
      "CONFIGURATION_EXTERNAL_CONFLICT",
    );
    assert.equal(beforeLocal, h.storage.local.values);
    assert.equal(beforeSync, h.storage.sync.values);
    // 验证外部值仍为 false，已提交快照仍为 true，revision 未涨。
    assert.equal(false, h.storage.sync.values[config.KEYS.toolbox].mouse.enabled);
    const reread = await writer.read();
    assert.equal(seeded.revision, reread.revision);
    assert.equal(true, reread.toolboxSource.value.mouse.enabled);
    assert.equal(true, reread.toolboxSource.value.siteRules.find((r) => r.id === "p1-2-rule").enabled);
  });

  // P2-1: 缺 ID 或跨站重复 ID 的旧精确规则必须转管理，不改值、不补 ID、不提版本。
  should("P2-1: reject popup toggle on exact rule with missing ID or cross-site duplicate ID", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const next = clone(initial.toolboxSource.value);
    next.siteRules = [
      ...next.siteRules,
      { matchType: "glob", pattern: "https://noid-site.test/*", enabled: true, modules: {} },
      { id: "dup-id", matchType: "glob", pattern: "https://dup-a.test/*", enabled: true, modules: {} },
      { id: "dup-id", matchType: "glob", pattern: "https://dup-b.test/*", enabled: false, modules: {} },
      { id: "unrelated-regex", matchType: "regex", pattern: "^https://other-only\\.example/", enabled: false, modules: {} },
    ];
    const saved = await writer.commit({
      legacyPatch: {},
      toolbox: next,
      baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
    });

    const missingErr = await expectCode(
      writer.setPopupSiteEnabled({
        origin: "https://noid-site.test",
        enabled: false,
        expectedRevision: saved.revision,
        verifySource: async () => siteProof("https://noid-site.test/"),
      }),
      "MANAGE_REQUIRED",
    );
    assert.equal("MISSING_RULE_ID", missingErr.reason);

    const dupErr = await expectCode(
      writer.setPopupSiteEnabled({
        origin: "https://dup-a.test",
        enabled: false,
        expectedRevision: saved.revision,
        verifySource: async () => siteProof("https://dup-a.test/"),
      }),
      "MANAGE_REQUIRED",
    );
    assert.equal("DUPLICATE_RULE_ID", dupErr.reason);

    // 确认未补 ID、未提版本。
    const reread = await writer.read();
    assert.equal(saved.revision, reread.revision);
    assert.isFalse(Object.hasOwn(reread.toolboxSource.value.siteRules.find((r) => r.pattern === "https://noid-site.test/*"), "id"));

    // 无关站点的正则不得误锁正常站点。
    const okToggle = await writer.setPopupSiteEnabled({
      origin: "https://clean-site.test",
      enabled: false,
      expectedRevision: saved.revision,
      verifySource: async () => siteProof("https://clean-site.test/"),
    });
    assert.isTrue(Boolean(okToggle.createdRuleId));

    // 重复请求同一目标幂等无写入。
    const idempotent = await writer.setPopupSiteEnabled({
      origin: "https://clean-site.test",
      enabled: false,
      expectedRevision: okToggle.revision,
      verifySource: async () => siteProof("https://clean-site.test/"),
    });
    assert.isTrue(idempotent.unchanged);
    assert.equal(okToggle.revision, idempotent.revision);
  });

  // T3: 同步单项 8191/8192/8193 字节边界、9 条合成规则 + 极客改名、超额保留原值。
  should("T3: enforce 8191/8192/8193 sync item byte quota and preserve original config on overflow", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const makeToolboxWithSize = (targetBytes) => {
      const box = clone(initial.toolboxSource.value);
      box.general.browserSyncEnabled = true;
      box.tools.popup = { preset: "geekCompact", overrides: { "tool:json.format": { label: "格式化" } } };
      box.tools.pinnedIds = ["json.format", "codec.transform", "time.convert", "text.diff", "config.convert", "id.generate", "qr.code"];
      // 设计样例在默认规则上再追加 9 条，保留原有规则才能按整项复算。
      const firstSample = box.siteRules.length;
      for (let i = 0; i < 9; i += 1) {
        box.siteRules.push({
          id: `popup-site-00000000-0000-4000-8000-00000000000${i}`,
          matchType: "glob",
          pattern: `https://sample-${i}.test/*`,
          enabled: false,
          modules: {},
        });
      }
      const baseBytes = config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(box));
      const pad = targetBytes - baseBytes - 20;
      if (pad > 0) {
        box.siteRules[firstSample].notes = "a".repeat(pad);
        let cur = config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(box));
        while (cur < targetBytes) {
          box.siteRules[firstSample].notes += "a";
          cur = config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(box));
        }
        while (cur > targetBytes && box.siteRules[firstSample].notes.length > 0) {
          box.siteRules[firstSample].notes = box.siteRules[firstSample].notes.slice(0, -1);
          cur = config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(box));
        }
      }
      return box;
    };

    const nineRuleBox = makeToolboxWithSize(0);
    assert.equal(7707, config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(nineRuleBox)));
    assert.equal(
      { bytes: 7707, limitBytes: 8192, remainingBytes: 485 },
      writer.estimateToolboxSyncBytes(nineRuleBox),
    );
    const savedNine = await writer.commit({
      legacyPatch: {},
      toolbox: nineRuleBox,
      baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
    });
    assert.equal(initial.revision + 1, savedNine.revision);
    assert.equal(7707, await h.storage.sync.getBytesInUse(config.KEYS.toolbox));
    assert.equal(nineRuleBox.tools.popup, savedNine.toolboxSource.value.tools.popup);
    assert.equal(nineRuleBox.siteRules, savedNine.toolboxSource.value.siteRules);

    const b8191 = makeToolboxWithSize(8191);
    assert.equal(8191, config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(b8191)));
    const saved8191 = await writer.commit({
      legacyPatch: {},
      toolbox: b8191,
      baseline: { keyboard: savedNine.keyboard, toolbox: savedNine.toolboxSource.value },
    });
    assert.equal(savedNine.revision + 1, saved8191.revision);

    const b8192 = makeToolboxWithSize(8192);
    assert.equal(8192, config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(b8192)));
    const saved8192 = await writer.commit({
      legacyPatch: {},
      toolbox: b8192,
      baseline: { keyboard: saved8191.keyboard, toolbox: saved8191.toolboxSource.value },
    });
    assert.equal(saved8191.revision + 1, saved8192.revision);

    const b8193 = makeToolboxWithSize(8193);
    assert.equal(8193, config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(b8193)));
    assert.equal(-1, writer.estimateToolboxSyncBytes(b8193).remainingBytes);
    const beforeOverflow = clone(saved8192.toolboxSource.value);
    const err = await expectCode(
      writer.commit({
        legacyPatch: {},
        toolbox: b8193,
        baseline: { keyboard: saved8192.keyboard, toolbox: saved8192.toolboxSource.value },
      }),
      "browser-toolbox-sync-quota",
    );
    assert.equal("item", err.quota);
    const afterOverflow = await writer.read();
    assert.equal(saved8192.revision, afterOverflow.revision);
    assert.equal(beforeOverflow, afterOverflow.toolboxSource.value);
    assert.isTrue(afterOverflow.toolboxSource.value.general.browserSyncEnabled !== false);
  });

  should("整项估算和预检共用浏览器实际单项限额，缺省时回退到 8192", async () => {
    const h = makeHarness();
    const writer = h.create();
    const initial = await writer.read();
    const toolbox = clone(initial.toolboxSource.value);
    toolbox.tools.popup = { preset: "minimal" };
    toolbox.tools.pinnedIds = [];
    const bytes = config.itemBytes(config.KEYS.toolbox, writer.cleanToolbox(toolbox));
    h.storage.sync.QUOTA_BYTES_PER_ITEM = bytes - 1;
    const estimate = writer.estimateToolboxSyncBytes(toolbox);
    assert.equal(-1, estimate.remainingBytes);
    const failure = await expectCode(writer.commit({
      legacyPatch: {},
      toolbox,
      baseline: { keyboard: initial.keyboard, toolbox: initial.toolboxSource.value },
    }), "browser-toolbox-sync-quota");
    assert.equal(estimate.limitBytes, failure.limitBytes);
    assert.equal(estimate.bytes, failure.requiredBytes);
    delete h.storage.sync.QUOTA_BYTES_PER_ITEM;
    assert.equal(8192, writer.estimateToolboxSyncBytes(toolbox).limitBytes);
  });

  // P1-3 & P1-4: TabListOrigin 顶层页面能力核验、同地址重载失效与非消费式复核不破坏标签管理一次性凭据。
  should("P1-3 & P1-4: TabListOrigin verifies page capability, catches same-URL reload, and never consumes tab list claim", async () => {
    const { TabListOrigin } = await import("../../../../background_scripts/browser_toolbox/tabs/tab_list_origin.js");
    const makeEv = () => {
      const s = new Set();
      return { addListener: (f) => s.add(f), removeListener: (f) => s.delete(f), fire: (...a) => s.forEach((f) => f(...a)) };
    };
    const state = {
      url: "https://cap.test/page",
      docId: "doc-1",
      sendMsgOk: true,
      permitted: true,
      tabActive: true,
      winFocused: true,
      frameCalls: 0,
      reloadOnSecondFrame: false,
    };
    const popupUrl = "chrome-extension://test/pages/action.html";
    const api = {
      runtime: {
        id: "test",
        getURL: (p) => `chrome-extension://test/${p}`,
        getContexts: async ({ documentIds }) => [{
          contextType: "POPUP",
          documentId: documentIds?.[0] || "popup-doc-1",
          documentUrl: popupUrl,
          incognito: false,
          documentLifecycle: "active",
        }],
      },
      tabs: {
        onRemoved: makeEv(),
        onDetached: makeEv(),
        onReplaced: makeEv(),
        onUpdated: makeEv(),
        onActivated: makeEv(),
        get: async (id) => ({
          id,
          windowId: 1,
          incognito: false,
          active: state.tabActive,
          hidden: false,
          status: "complete",
          url: state.url,
        }),
        sendMessage: async () => {
          if (!state.sendMsgOk) throw new Error("No content script");
          return { ok: true };
        },
        create: async () => ({ id: 99 }),
      },
      windows: {
        onFocusChanged: makeEv(),
        get: async (id) => ({ id, type: "normal", incognito: false, focused: state.winFocused }),
        getLastFocused: async () => ({ id: 1, type: "normal", incognito: false, focused: state.winFocused }),
      },
      permissions: {
        contains: async () => state.permitted,
      },
      webNavigation: {
        onBeforeNavigate: makeEv(),
        onCommitted: makeEv(),
        onHistoryStateUpdated: makeEv(),
        onReferenceFragmentUpdated: makeEv(),
        getFrame: async () => {
          state.frameCalls += 1;
          if (state.reloadOnSecondFrame && state.frameCalls === 2) {
            state.docId = "doc-2";
          }
          return { documentId: state.docId, url: state.url, documentLifecycle: "active" };
        },
      },
    };
    const sender = { id: "test", url: popupUrl, documentId: "popup-doc-1", frameId: 0 };
    const originSvc = new TabListOrigin(api);
    const initialPage = { windowId: 1, documentId: "doc-1" };
    assert.isTrue((await originSvc.bindPopup(sender, 7, "pages/action.html", initialPage)).ok);

    // 正常 HTTPS 页通过核验。
    const okRes = await originSvc.verifyPopupSiteSource(sender, "https://cap.test");
    assert.isTrue(okRes.ok);
    assert.equal("https://cap.test", okRes.origin);

    // 非消费式复核后，标签管理一次性凭据仍未被消费。
    const entry = originSvc.popups.get("popup-doc-1");
    assert.isFalse(Boolean(entry.claimed));

    // 无响应 HTTPS 页必须返回 RESTRICTED_PAGE。
    state.sendMsgOk = false;
    const restrictedRes = await originSvc.verifyPopupSiteSource(sender, "https://cap.test");
    assert.isFalse(restrictedRes.ok);
    assert.equal("RESTRICTED_PAGE", restrictedRes.code);
    state.sendMsgOk = true;

    // 权限丢失必须返回 RESTRICTED_PAGE。
    state.permitted = false;
    const noPermRes = await originSvc.verifyPopupSiteSource(sender, "https://cap.test");
    assert.isFalse(noPermRes.ok);
    assert.equal("RESTRICTED_PAGE", noPermRes.code);
    state.permitted = true;

    // 普通标签页伪造 sender 必须返回 PERMISSION_DENIED。
    const forgedSender = { id: "test", url: popupUrl, tab: { id: 9 }, documentId: "tab-doc", frameId: 0 };
    const forgedRes = await originSvc.verifyPopupSiteSource(forgedSender, "https://cap.test");
    assert.isFalse(forgedRes.ok);
    assert.equal("PERMISSION_DENIED", forgedRes.code);

    // 后台捕获期间发生同地址重载（doc-1 -> doc-2）必须标记 invalid。
    const api2 = { ...api, runtime: { ...api.runtime, getContexts: async () => [{
      contextType: "POPUP",
      documentId: "popup-doc-2",
      documentUrl: popupUrl,
      incognito: false,
      documentLifecycle: "active",
    }] } };
    state.frameCalls = 0;
    state.docId = "doc-1";
    state.reloadOnSecondFrame = true;
    const sender2 = { id: "test", url: popupUrl, documentId: "popup-doc-2", frameId: 0 };
    const originSvc2 = new TabListOrigin(api2);
    const changed = await originSvc2.bindPopup(sender2, 7, "pages/action.html", initialPage);
    assert.isFalse(changed.ok);
    assert.equal("SOURCE_CHANGED", changed.code);
    assert.isTrue(originSvc2.popups.get("popup-doc-2").invalid);
    clearTimeout(entry.timer);
    clearTimeout(originSvc2.popups.get("popup-doc-2").timer);
  });
});
