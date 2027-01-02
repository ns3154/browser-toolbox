// BrowserToolbox 存储适配层：集中处理规范键、旧键和迁移备份，不承载配置业务规则。
/**
 * 设置读取结果。
 * @typedef {Object} BrowserToolboxStoredSettings
 * @property {Object} value 原始设置值。
 * @property {boolean} legacy 是否从旧键读取。
 * @property {boolean} canonicalPresent 规范键是否存在。
 */
(function () {
  const valueUtils = globalThis.BrowserToolboxValueUtils;
  const SETTINGS_KEY = "browserToolboxSettings";
  // 旧键只用于读取、备份和兼容迁移，任何新写入都使用 BrowserToolbox 键。
  const LEGACY_SETTINGS_KEY = "openKeyMouseSettings";
  const BACKUP_KEY = "browserToolboxSettingsMigrationBackup";
  const SESSION_KEY = "browserToolboxSessionOverrides";
  const LEGACY_SESSION_KEY = "openKeyMouseSessionOverrides";
  const MAX_SYNC_BYTES = 100 * 1024;
  const MAX_SYNC_ITEM_BYTES = 8 * 1024;

  const STORAGE_KEYS = Object.freeze({
    settings: SETTINGS_KEY,
    legacySettings: LEGACY_SETTINGS_KEY,
    migrationBackup: BACKUP_KEY,
    sessionOverrides: SESSION_KEY,
    legacySessionOverrides: LEGACY_SESSION_KEY,
  });

  /**
   * 按规范键优先、旧键回退选择存储值。
   * @param {Object} values storage.get 返回值。
   * @param {string} canonicalKey 规范键。
   * @param {string} legacyKey 旧键。
   * @returns {{value: Object, legacy: boolean}} 选择结果。
   */
  function preferredValue(values, canonicalKey, legacyKey) {
    if (Object.hasOwn(values, canonicalKey) && values[canonicalKey] != null) {
      return { value: values[canonicalKey], legacy: false };
    }
    if (Object.hasOwn(values, legacyKey) && values[legacyKey] != null) {
      return { value: values[legacyKey], legacy: true };
    }
    return { value: {}, legacy: false };
  }

  /**
   * 计算 JSON 配置的 UTF-8 字节数。
   * @param {unknown} value 待计算值。
   * @returns {number} 字节数。
   */
  function serializedSize(value) {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return 0;
    // Chromium 的存储序列化额外转义这些字符，必须计入配额。
    const escaped = serialized.replace(
      /[<\u2028\u2029]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    return new TextEncoder().encode(escaped).byteLength;
  }

  function serializedItemSize(key, value) {
    return new TextEncoder().encode(key).byteLength + serializedSize(value);
  }

  function syncQuotaError(quota, requiredBytes, limitBytes) {
    const message = quota === "item"
      ? "Toolbox settings exceed the single-item browser sync limit."
      : "The browser sync storage does not have enough space for toolbox settings.";
    return Object.assign(
      new Error(`${message} Disable toolbox settings sync to save locally, or export a backup.`),
      { code: "browser-toolbox-sync-quota", quota, requiredBytes, limitBytes },
    );
  }

  function assertWithinSyncBudget(value, {
    itemLimit = MAX_SYNC_ITEM_BYTES,
    totalLimit = MAX_SYNC_BYTES,
    usedBytes = 0,
    replacedBytes = 0,
  } = {}) {
    // 单项限额包含键名；整个 sync 区域还与 Vimium 的键位、搜索引擎等设置共享总配额。
    const itemBytes = serializedItemSize(SETTINGS_KEY, value);
    if (itemBytes > itemLimit) throw syncQuotaError("item", itemBytes, itemLimit);
    const totalBytes = usedBytes - replacedBytes + itemBytes;
    if (totalBytes > totalLimit) {
      throw syncQuotaError("total", totalBytes, totalLimit);
    }
    return value;
  }

  function conflict() {
    return Object.assign(new Error("CONFIGURATION_EXTERNAL_CONFLICT"), {
      code: "CONFIGURATION_EXTERNAL_CONFLICT",
    });
  }

  // 通知仅在本次操作中有效。缺少移除接口的兼容环境只保留分发器，不保留配置或回调。
  const dispatchers = new WeakMap();
  function subscribe(event, listener) {
    if (!event?.addListener) return () => {};
    if (event.removeListener) {
      event.addListener(listener);
      return () => event.removeListener(listener);
    }
    let listeners = dispatchers.get(event);
    if (!listeners) {
      listeners = new Set();
      dispatchers.set(event, listeners);
      event.addListener((changes, area) => {
        for (const handle of listeners) handle(changes, area);
      });
    }
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function changeOwnedValue(storage, area, key, before, after, onDispatch, pending) {
    return changeOwnedBatch(
      storage,
      area,
      { [key]: before },
      { [key]: after },
      0,
      onDispatch,
      pending,
    );
  }

  // 每个区的通知可能晚于单键读回。终检或异常退出时统一结算，并释放全部监听。
  async function finishChanges(pending) {
    let failure;
    for (const finish of pending.splice(0)) {
      try {
        await finish();
      } catch (error) {
        if (!failure || error.code === "CONFIGURATION_COMPENSATION_PENDING") failure = error;
      }
    }
    if (failure) throw failure;
  }

  // 同一批次只做一次 set 或单键 remove。归属判断覆盖等待存储回执及读回的时间。
  async function changeOwnedBatch(storage, area, before, after, depth = 0, onDispatch, pending) {
    const target = storage[area];
    const same = valueUtils.equalValues;
    const keys = Object.keys(after);
    const read = () => target.get(keys.length === 1 ? keys[0] : keys);
    const observations = new Map(keys.map((key) => [key, { last: before[key] }]));
    let started = false, deferred = false;
    const release = subscribe(storage.onChanged, (changes, name) => {
      if (area !== name) return;
      for (const key of keys) {
        if (!Object.hasOwn(changes, key)) continue;
        const { oldValue, newValue } = changes[key];
        if (same(oldValue, newValue)) continue;
        const seen = observations.get(key);
        if (!started) {
          if (!same(newValue, before[key])) seen.invalid = true;
        } else if (same(newValue, after[key])) {
          // 孤立的旧通知不能证明归属。只有从读到的前像连续变化，再出现本次后像才允许补偿。
          // 读回之后可能混入历史事件，晚到的删除或写入必须接上刚观察到的外部值。
          if (deferred && seen.changed && !same(oldValue, seen.last)) seen.invalid = true;
          seen.applied = true;
        } else if (!seen.applied && same(oldValue, seen.last)) {
          seen.last = newValue;
          seen.changed = true;
        } else {
          seen.invalid = true;
        }
      }
    });
    try {
      const previous = await read();
      if (keys.some((key) => !same(previous[key], before[key]) || observations.get(key).invalid)) {
        throw conflict();
      }
      if (keys.every((key) => same(before[key], after[key]))) return;
      started = true;
      onDispatch?.();
      let failure;
      try {
        if (keys.length === 1 && after[keys[0]] === undefined) await target.remove(keys[0]);
        else await target.set(after);
      } catch (error) {
        failure = error;
      }
      const actual = await read();
      const finish = async () => {
        for (const [key, seen] of observations) {
          if (!seen.changed || !seen.applied || seen.invalid || !same(actual[key], after[key])) {
            continue;
          }
          // 补偿也是一次有前像的写入。仅允许补回被原操作和首次补偿分别挤掉的值，持续竞争时停止。
          try {
            if (depth >= 2) throw new Error("CONFIGURATION_COMPENSATION_PENDING");
            await changeOwnedBatch(
              storage,
              area,
              { [key]: after[key] },
              { [key]: seen.last },
              depth + 1,
            );
          } catch (error) {
            if (error.code !== "CONFIGURATION_EXTERNAL_CONFLICT") {
              error.code = "CONFIGURATION_COMPENSATION_PENDING";
            }
            throw error;
          }
        }
        if (failure) throw failure;
        for (const [key, seen] of observations) {
          if (seen.invalid || seen.changed) throw conflict();
          if (!same(actual[key], after[key])) {
            if (!same(actual[key], before[key])) throw conflict();
            throw Object.assign(new Error("CONFIGURATION_READBACK_FAILED"), {
              code: "CONFIGURATION_READBACK_FAILED",
            });
          }
        }
      };
      // 读回一致且通知链尚未闭合时观察到双区终检，补偿仍须重新读到本次后像。
      if (
        pending && !failure && keys.every((key) => {
          const seen = observations.get(key);
          return !seen.invalid && !(seen.changed && seen.applied) && same(actual[key], after[key]);
        })
      ) {
        pending.push(() => {
          release();
          return finish();
        });
        deferred = true;
      } else {
        await finish();
      }
    } finally {
      if (!deferred) release();
    }
  }

  class SettingsStorage {
    constructor(storage = chrome.storage) {
      this.sync = storage.sync;
      this.local = storage.local;
      this.session = storage.session;
      this.onChanged = storage.onChanged;
    }

    /**
     * 根据设置选择规范存储区域。
     * @param {Object} value 设置值。
     * @returns {"sync"|"local"} 设置区域。
     */
    areaForSettings(value) {
      return value?.general?.browserSyncEnabled === false ? "local" : "sync";
    }

    async assertSyncBudget(value) {
      const limits = {
        itemLimit: this.sync.QUOTA_BYTES_PER_ITEM ?? MAX_SYNC_ITEM_BYTES,
        totalLimit: this.sync.QUOTA_BYTES ?? MAX_SYNC_BYTES,
      };
      assertWithinSyncBudget(value, limits);
      let usedBytes;
      let replacedBytes;
      if (typeof this.sync.getBytesInUse === "function") {
        [usedBytes, replacedBytes] = await Promise.all([
          this.sync.getBytesInUse(null),
          this.sync.getBytesInUse(SETTINGS_KEY),
        ]);
      } else {
        // 不提供计量 API 的兼容环境仍按同一规则检查，不能把其他 sync 键当作空闲空间。
        const values = await this.sync.get(null);
        usedBytes = Object.entries(values).reduce(
          (total, [key, item]) => total + serializedItemSize(key, item),
          0,
        );
        replacedBytes = Object.hasOwn(values, SETTINGS_KEY)
          ? serializedItemSize(SETTINGS_KEY, values[SETTINGS_KEY])
          : 0;
      }
      assertWithinSyncBudget(value, { ...limits, usedBytes, replacedBytes });
    }

    /**
     * 读取规范设置或兼容旧设置键。
     * @returns {Promise<BrowserToolboxStoredSettings>} 存储结果。
     */
    async readSettings() {
      const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
      if (this.sync === globalThis.chrome?.storage?.sync && configuration?.enabled) {
        return (await configuration.read()).toolboxSource;
      }
      const [syncValues, localValues] = await Promise.all([
        this.sync.get([SETTINGS_KEY, LEGACY_SETTINGS_KEY]),
        this.local.get([SETTINGS_KEY, LEGACY_SETTINGS_KEY]),
      ]);
      // 本地设置优先，避免用户关闭同步后又被其他设备的旧同步副本覆盖。
      const candidates = [
        { area: "local", values: localValues },
        { area: "sync", values: syncValues },
      ];
      let selected = null;
      for (const candidate of candidates) {
        if (
          Object.hasOwn(candidate.values, SETTINGS_KEY) &&
          candidate.values[SETTINGS_KEY] !== undefined
        ) {
          selected = {
            area: candidate.area,
            value: candidate.values[SETTINGS_KEY],
            legacy: false,
          };
          break;
        }
      }
      if (!selected) {
        for (const candidate of candidates) {
          if (
            Object.hasOwn(candidate.values, LEGACY_SETTINGS_KEY) &&
            candidate.values[LEGACY_SETTINGS_KEY] !== undefined
          ) {
            selected = {
              area: candidate.area,
              value: candidate.values[LEGACY_SETTINGS_KEY],
              legacy: true,
            };
            break;
          }
        }
      }
      selected ||= { area: null, value: {}, legacy: false };
      return {
        // null、false、空字符串不是首次安装，留给迁移层拒绝，禁止用默认设置覆盖。
        value: selected.value,
        legacy: selected.legacy,
        area: selected.area,
        canonicalPresent: selected.area != null && !selected.legacy,
        locations: {
          sync: {
            canonicalPresent: syncValues[SETTINGS_KEY] !== undefined,
            value: syncValues[SETTINGS_KEY],
          },
          local: {
            canonicalPresent: localValues[SETTINGS_KEY] !== undefined,
            value: localValues[SETTINGS_KEY],
          },
        },
      };
    }

    /**
     * 写入经过上层校验的规范设置。
     * @param {Object} value 设置值。
     * @param {BrowserToolboxStoredSettings|null} expected 迁移前读取的两区原值。
     * @returns {Promise<"sync"|"local">} 实际写入的存储区域。
     */
    async writeSettings(value, expected = null) {
      const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
      if (this.sync === globalThis.chrome?.storage?.sync && configuration?.enabled) {
        const result = await configuration.commit({ toolbox: value });
        return result.toolboxSource.area;
      }
      const area = this.areaForSettings(value);
      const target = area === "local" ? this.local : this.sync;
      if (area === "sync") await this.assertSyncBudget(value);
      const other = area === "local" ? this.sync : this.local;
      const otherArea = area === "local" ? "sync" : "local";
      const same = valueUtils.equalValues;
      const read = async (storage, key = SETTINGS_KEY) => (await storage.get(key))[key];
      // 备份和配额检查均会让出执行权。紧贴写入重新核对两区，不能把新读到的外部值当成自己的前像。
      const [previousTarget, previousOther, legacy] = await Promise.all([
        read(target),
        read(other),
        expected?.legacy ? read(this[expected.area], LEGACY_SETTINGS_KEY) : undefined,
      ]);
      if (
        [previousTarget, previousOther].some((previous) =>
          previous?.schemaVersion > value?.schemaVersion
        )
      ) throw conflict();
      if (
        expected?.locations && (
          (previousOther !== undefined && previousTarget !== undefined &&
            !same(previousOther, previousTarget)) ||
          !same(previousTarget, expected.locations[area].value) ||
          !same(previousOther, expected.locations[otherArea].value) ||
          (expected.legacy && !same(legacy, expected.value))
        )
      ) throw conflict();
      const pending = [];
      let writing = false, removing = false;
      try {
        await changeOwnedValue(this, area, SETTINGS_KEY, previousTarget, value, () => {
          writing = true;
        }, pending);
        // 只有已发出本次变更，才可能取得补偿资格。不得撤销外端抢先写入的同值或删除。
        const [written, remaining] = await Promise.all([read(target), read(other)]);
        if (!same(written, value) || !same(remaining, previousOther)) throw conflict();
        if (previousOther !== undefined) {
          await changeOwnedValue(this, otherArea, SETTINGS_KEY, previousOther, undefined, () => {
            removing = true;
          }, pending);
          const [current, old] = await Promise.all([read(target), read(other)]);
          if (!same(current, value) || old !== undefined) throw conflict();
        }
        await finishChanges(pending);
      } catch (caught) {
        let error = caught;
        try {
          await finishChanges(pending);
        } catch (late) {
          error = late;
        }
        // 只补偿仍是本次写入的值。已切区、已删除或被其他端改写时，禁止用旧快照覆盖。
        try {
          if (writing && same(await read(target), value)) {
            await changeOwnedValue(this, area, SETTINGS_KEY, value, previousTarget);
          }
        } catch (rollbackError) {
          error.rollbackError = rollbackError;
        }
        // remove 可能删除后才抛错。只恢复本次删除的旧副本，不覆盖已经出现的新值。
        try {
          if (removing && previousOther !== undefined && await read(other) === undefined) {
            await changeOwnedValue(this, otherArea, SETTINGS_KEY, undefined, previousOther);
          }
        } catch (rollbackError) {
          if (error.rollbackError) error.rollbackErrors = [error.rollbackError, rollbackError];
          else error.rollbackError = rollbackError;
        }
        throw error;
      }
      this.lastWrite = valueUtils.clone(value);
      return area;
    }

    async writeMigrationBackup(value) {
      if ((await this.local.get(BACKUP_KEY))[BACKUP_KEY] !== undefined) return;
      const before = valueUtils.clone(value);
      await changeOwnedValue(this, "local", BACKUP_KEY, undefined, before);
      if (!valueUtils.equalValues((await this.local.get(BACKUP_KEY))[BACKUP_KEY], before)) {
        throw Object.assign(new Error("CONFIGURATION_READBACK_FAILED"), {
          code: "CONFIGURATION_READBACK_FAILED",
        });
      }
    }

    /**
     * 读取本地资源。
     * @param {string} id 资源键。
     * @returns {Promise<unknown>} 资源或 undefined。
     */
    async readLocalAsset(id) {
      if (typeof id !== "string" || id.length === 0) return undefined;
      const values = await this.local.get(id);
      return values[id];
    }

    async writeLocalAsset(id, asset) {
      if (typeof id !== "string" || id.length === 0) {
        throw new Error("Local asset id must be a non-empty string.");
      }
      await this.local.set({ [id]: asset });
    }

    async removeLocalAsset(id) {
      if (typeof id !== "string" || id.length === 0) return;
      await this.local.remove(id);
    }

    async restoreSettings(value, state, written = this.lastWrite) {
      const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
      if (this.sync === globalThis.chrome?.storage?.sync && configuration?.enabled) {
        if (written === undefined) throw conflict();
        await configuration.commit({ toolbox: value, baseline: { toolbox: written } });
        return;
      }
      if (written === undefined) throw conflict();
      const area = this.areaForSettings(written);
      const other = area === "sync" ? "local" : "sync";
      const locations = typeof state === "boolean"
        ? { sync: { value: state ? value : undefined } }
        : state?.locations;
      const current = await this.readSettings();
      if (
        !valueUtils.equalValues(current.locations[area].value, written) ||
        current.locations[other].canonicalPresent
      ) throw conflict();
      // 先还原被移走的原件，最后才撤回本次写入，避免还原失败时两边都空。
      if (locations?.[other]?.value !== undefined) {
        await changeOwnedValue(this, other, SETTINGS_KEY, undefined, locations[other].value);
      }
      await changeOwnedValue(this, area, SETTINGS_KEY, written, locations?.[area]?.value);
      this.lastWrite = undefined;
    }

    async readSessionOverrides() {
      const values = await this.session.get([SESSION_KEY, LEGACY_SESSION_KEY]);
      const selected = preferredValue(values, SESSION_KEY, LEGACY_SESSION_KEY);
      return { value: selected.value || {}, legacy: selected.legacy };
    }

    async writeSessionOverrides(value) {
      await this.session.set({ [SESSION_KEY]: value });
    }

    async clearSessionOverrides() {
      // 旧会话键只用于兼容迁移；用户明确清除会话覆盖时不能让它再次回退生效。
      await this.session.remove([SESSION_KEY, LEGACY_SESSION_KEY]);
    }

    async getStoredLocale() {
      const stored = await this.readSettings();
      return stored.value?.general?.language;
    }

    async getStoredTheme() {
      const stored = await this.readSettings();
      return stored.value?.general?.theme;
    }
  }

  globalThis.BrowserToolboxStorageKeys = STORAGE_KEYS;
  globalThis.BrowserToolboxSettingsStorage = Object.freeze({
    MAX_SYNC_BYTES,
    MAX_SYNC_ITEM_BYTES,
    STORAGE_KEYS,
    changeOwnedValue,
    changeOwnedBatch,
    finishChanges,
    preferredValue,
    serializedSize,
    serializedItemSize,
    assertWithinSyncBudget,
  });
  globalThis.BrowserToolboxSettingsStorageAdapter = SettingsStorage;
  globalThis.BrowserToolboxSettingsStorageInstance ||= new SettingsStorage();
})();
