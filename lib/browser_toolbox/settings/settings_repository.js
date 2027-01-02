// 配置仓库：配置按用户选择进入 sync 或 local，指针等本地资源进入 local，会话覆盖进入 session。
/**
 * 仓库对外返回的有效设置快照。
 * @typedef {Object} BrowserToolboxRepositorySettings
 * @property {Object} settings 规范设置。
 * @property {Object<string, boolean>} sessionOverrides 会话覆盖。
 */
(function () {
  const schema = globalThis.BrowserToolboxSettingsSchema;
  const migrations = globalThis.BrowserToolboxSettingsMigrations;
  const validator = globalThis.BrowserToolboxSettingsValidator;
  const policy = globalThis.BrowserToolboxSettingsPolicy;
  const storage = globalThis.BrowserToolboxSettingsStorageInstance;
  const vimiumSettings = globalThis.BrowserToolboxVimiumSettingsAdapterInstance;
  const storageKeys = globalThis.BrowserToolboxStorageKeys;
  const SETTINGS_KEY = storageKeys.settings;
  const LEGACY_SETTINGS_KEY = storageKeys.legacySettings;
  const SESSION_KEY = storageKeys.sessionOverrides;

  class SettingsRepository {
    constructor(storageAdapter = storage, vimiumSettingsAdapter = vimiumSettings, { migrateLegacySession = true } = {}) {
      this.storage = storageAdapter;
      this.vimiumSettings = vimiumSettingsAdapter;
      this.settings = null;
      this.sessionOverrides = {};
      this.sessionWrites = Promise.resolve();
      this.sessionVersion = 0;
      this.enhancementVersion = 0;
      this.migrateLegacySession = migrateLegacySession;
      this.listenerInstalled = false;
      this.loadingPromise = null;
      this.reloadPromise = null;
      this.reloadQueued = false;
      this.storageArea = null;
      this.physicalSource = null;
      this.deferredSource = null;
      this.listeners = new Set();
    }

    // 不用新的读盘结果替代编辑时的前像。跨区保存成功后只有目标区应存在规范键。
    writtenSource(value) {
      const area = this.storage.areaForSettings(value);
      const locations = {};
      for (const name of ["sync", "local"]) {
        locations[name] = { canonicalPresent: name === area, value: name === area ? schema.clone(value) : undefined };
      }
      return { area, locations, legacy: false, canonicalPresent: true, value: locations[area].value };
    }

    /**
     * 读取、逐级迁移、校验并缓存设置。
     * @param {Object} registry 命令注册表。
     * @returns {Promise<Object>} 有效设置快照。
     */
    async load(registry) {
      this.upgradeQuota = null;
      const stored = await this.storage.readSettings();
      const raw = stored.value === undefined ? {} : stored.value;
      const previousSettings = this.settings;
      let migrated;
      let needsMigration = stored.legacy;
      let migrationWritten = false;
      try {
        migrated = migrations.migrate(raw);
        // Chrome storage 可能重排对象键；只比较实际值，避免把规范配置误写成迁移备份。
        needsMigration ||= !migrations.isVersionOnlyUpgrade(raw, migrated) &&
          !globalThis.BrowserToolboxValueUtils.equalValues(raw, migrated);
        // 旧版本可能把 browserSyncEnabled=false 错写进 sync；首次读取时搬到 local。
        const expectedArea = this.storage.areaForSettings(migrated);
        needsMigration ||= stored.area != null && stored.area !== expectedArea;
        const validation = validator.validate(migrated, registry);
        if (!validation.ok) throw new Error(validation.errors.join("\n"));
        // 未通过校验时没有任何写操作，也不能用原值覆盖先前的迁移备份。
        if (needsMigration) {
          if (expectedArea === "sync") await this.storage.assertSyncBudget?.(migrated);
          await this.storage.writeMigrationBackup(raw);
          await this.storage.writeSettings(migrated, stored);
          migrationWritten = true;
        }
        // 首读只标记会话变更，避免在设置尚未就绪时启动并行加载或发布旧快照。
        const events = this.listenerInstalled ? [] : [
          chrome.storage?.onChanged, this.storage.session?.browserToolboxChanges,
        ].filter((event) => event?.addListener);
        let changed;
        const observe = (changes, area) => {
          if (this.isSessionChange(changes, area)) changed = true;
        };
        try {
          for (const event of events) event.addListener(observe);
          do {
            changed = false;
            const version = this.sessionVersion;
            const storedSession = await this.storage.readSessionOverrides();
            if (changed) continue;
            const next = policy.validateSessionOverrides(storedSession.value || {});
            // 只有后台可以迁移。队列执行时还会重新确认旧键是否仍然生效。
            if (storedSession.legacy && this.migrateLegacySession) {
              await this.updateSessionOverrides((current) => current, { migrateOnly: true });
            }
            if (!changed && this.sessionVersion === version) this.sessionOverrides = next;
          } while (changed);
          this.settings = validation.value;
          this.storageArea = expectedArea;
          this.installListener(registry);
        } finally {
          for (const event of events) event.removeListener(observe);
        }
        // 仅缓存当前读结果的升级提示，不将其写入用户设置或导出文件。
        this.physicalSource = needsMigration ? this.writtenSource(migrated) : schema.clone(stored);
        this.deferredSource = !needsMigration && migrations.isVersionOnlyUpgrade(raw, migrated)
          ? schema.clone(stored) : null;
        this.upgradeQuota = stored.upgradeQuota || null;
        return this.getSettings();
      } catch (error) {
        if (migrationWritten) {
          try {
            await this.storage.restoreSettings(raw, stored, migrated);
          } catch (_) {
            // 保留原始错误；下次启动仍会重新执行校验和迁移。
          }
        }
        this.settings = previousSettings;
        throw error;
      }
    }

    isSessionChange(changes, area) {
      const sessionArea = this.storage.session === this.storage.local ? "local" : "session";
      return area === sessionArea && Boolean(changes[SESSION_KEY] || changes[storageKeys.legacySessionOverrides]);
    }

    installListener(registry) {
      if (this.listenerInstalled || !chrome.storage?.onChanged?.addListener) return;
      this.listenerInstalled = true;
      const listener = async (changes, area) => {
        // 先记录事件再进行异步重读。会话迁移可能排在增强写入后，不能让旧请求抢先覆盖暂停。
        const sessionChanged = this.isSessionChange(changes, area);
        const store = globalThis.BrowserToolboxConfigurationStore;
        if (
          sessionChanged ||
          (area === "sync" || area === "local") && (changes[SETTINGS_KEY] || changes[LEGACY_SETTINGS_KEY]) ||
          area === "local" && store?.KEYS && (
            changes[store.KEYS.state] || changes[store.KEYS.index] ||
            Object.keys(changes).some((key) => key.startsWith(store.CHUNK_PREFIX))
          )
        ) this.enhancementVersion++;
        if (
          globalThis.BrowserToolboxConfigurationClientInstance?.enabled && area === "local" &&
          changes.browserToolboxKeyboardMigrationState?.newValue?.phase === "COMMITTED"
        ) {
          this.scheduleReload(registry);
        }
        if (
          (area === "sync" || area === "local") &&
          (changes[SETTINGS_KEY] || changes[LEGACY_SETTINGS_KEY])
        ) {
          if (globalThis.BrowserToolboxConfigurationClientInstance?.enabled) {
            this.scheduleReload(registry);
            return;
          }
          const canonicalChange = changes[SETTINGS_KEY];
          const legacyChange = changes[LEGACY_SETTINGS_KEY];
          const change = canonicalChange || legacyChange;
          const nextValue = change?.newValue;
          const expectedArea = nextValue == null
            ? this.storageArea
            : this.storage.areaForSettings(nextValue);
          // 同步/本地切换涉及两个 storage area，统一重读可避免先到达的事件覆盖真实来源。
          if (
            legacyChange || area !== this.storageArea || expectedArea !== area || nextValue == null
          ) {
            this.scheduleReload(registry);
          } else {
            try {
              this.settings = validator.assertValid(migrations.migrate(nextValue), registry);
              this.storageArea = expectedArea;
              this.physicalSource = this.writtenSource(nextValue);
              this.deferredSource = migrations.isVersionOnlyUpgrade(nextValue, this.settings)
                ? this.physicalSource : null;
              this.emit();
            } catch (error) {
              // 外部设备配置可能被写坏；保留最后一份有效内存快照。
              this.lastError = error;
            }
          }
        }
        if (sessionChanged) {
          try {
            // 延迟送达的旧事件只触发重读，不能覆盖随后已经成功写入的开关。
            const version = ++this.sessionVersion;
            const stored = await this.storage.readSessionOverrides();
            if (this.sessionVersion === version) {
              this.applySessionOverrides(policy.validateSessionOverrides(stored.value || {}));
              // 旧键可能在初次加载后才到达。仅后台排队迁移，执行时再查规范键和清除状态。
              if (stored.legacy && this.migrateLegacySession) {
                await this.updateSessionOverrides((current) => current, { migrateOnly: true });
              }
            }
          } catch (error) {
            this.lastError = error;
          }
        }
      };
      chrome.storage.onChanged.addListener(listener);
      this.storage.session?.browserToolboxChanges?.addListener(listener);
      globalThis.BrowserToolboxDocumentResources?.add(() => {
        chrome.storage.onChanged.removeListener(listener);
        this.storage.session?.browserToolboxChanges?.removeListener(listener);
        this.listenerInstalled = false;
      });
    }

    scheduleReload(registry) {
      this.reloadQueued = true;
      if (this.reloadPromise) return this.reloadPromise;
      const reload = async () => {
        while (this.reloadQueued) {
          this.reloadQueued = false;
          try {
            await this.load(registry);
            this.emit();
          } catch (error) {
            this.lastError = error;
          }
        }
      };
      const promise = reload().finally(() => {
        if (this.reloadPromise === promise) this.reloadPromise = null;
      });
      this.reloadPromise = promise;
      return promise;
    }

    /**
     * 只在尚未加载时初始化仓库。
     * @param {Object} registry 命令注册表。
     * @returns {Promise<Object>} 当前设置。
     */
    async ensureLoaded(registry) {
      if (!this.settings) {
        if (!this.loadingPromise) {
          this.loadingPromise = this.load(registry).finally(() => {
            this.loadingPromise = null;
          });
        }
        await this.loadingPromise;
      }
      return this.settings;
    }

    // 页面只需要读取语言或主题偏好时，由仓库统一处理规范键和旧键的兼容优先级。
    async getStoredLocale() {
      return this.storage.getStoredLocale();
    }

    async getStoredTheme() {
      return this.storage.getStoredTheme();
    }

    async readLocalAsset(id) {
      return this.storage.readLocalAsset(id);
    }

    async writeLocalAsset(id, asset) {
      return this.storage.writeLocalAsset(id, asset);
    }

    async removeLocalAsset(id) {
      return this.storage.removeLocalAsset(id);
    }

    getSettings() {
      return schema.clone(this.settings || schema.DEFAULT_SETTINGS);
    }

    /**
     * 计算指定顶层 URL 的有效配置。
     * @param {string} [url] 顶层页面 URL。
     * @returns {Object} 带有效模块状态的设置。
     */
    getEffectiveSettings(url = "", sessionOverrides = this.sessionOverrides) {
      // 策略入口先深拷贝再应用站点规则，避免每个 frame 先在仓库重复复制一次。
      const settings = this.settings || schema.DEFAULT_SETTINGS;
      let exclusionRules = null;
      try {
        if (this.vimiumSettings?.isLoaded?.()) {
          exclusionRules = this.vimiumSettings.get("exclusionRules");
        }
      } catch (_) {
        // Vimium 设置尚未加载时，继续使用 BrowserToolbox 备份中的规则。
      }
      return policy.withEffectiveSettings(settings, url, {
        exclusionRules,
        sessionOverrides,
      });
    }

    async getSearchEngines() {
      try {
        // 搜索引擎由 Vimium 独立保存；命令可能紧跟设置页保存执行，先刷新避免读取旧缓存。
        await this.vimiumSettings?.load?.();
      } catch (_) {
        // 外部设置不可用时继续尝试读取已有内存快照和导入配置副本。
      }
      try {
        const value = this.vimiumSettings?.get?.("searchEngines");
        if (typeof value === "string") return value;
      } catch (_) {
        // 外部设置不可用时回退到导入配置中的只读副本。
      }
      const value = this.getSettings().searchEngines;
      return typeof value === "string" ? value : "";
    }

    /**
     * 校验并持久化规范设置。
     * @param {Object} settings 新设置。
     * @param {Object} registry 命令注册表。
     * @returns {Promise<Object>} 已保存设置。
     */
    async setSettings(settings, registry) {
      const migrated = migrations.migrate(settings);
      const validation = validator.validate(migrated, registry);
      if (!validation.ok) throw new Error(validation.errors.join("\n"));
      const previous = this.settings;
      try {
        const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
        if (this.storage.sync === globalThis.chrome?.storage?.sync && configuration?.enabled) {
          const result = await configuration.commit({
            toolbox: validation.value,
            baseline: { toolbox: previous },
          });
          this.settings = result.toolboxSource.value;
          this.storageArea = result.toolboxSource.area;
          this.deferredSource = null;
          this.upgradeQuota = null;
          this.emit();
          return this.getSettings();
        }
        // 未启用统一客户端的存储适配器也要在首次实际修改时备份 11 的原文。
        const original = this.deferredSource;
        const expected = this.physicalSource;
        const locations = expected?.locations;
        if (locations?.local.canonicalPresent && locations.sync.canonicalPresent &&
          !globalThis.BrowserToolboxValueUtils.equalValues(locations.local.value, locations.sync.value)) {
          throw Object.assign(new Error("CONFIGURATION_EXTERNAL_CONFLICT"), { code: "CONFIGURATION_EXTERNAL_CONFLICT" });
        }
        if (original) {
          const same = globalThis.BrowserToolboxValueUtils.equalValues;
          if (same(previous, validation.value)) return this.getSettings();
          if (this.storage.areaForSettings(validation.value) === "sync") {
            await this.storage.assertSyncBudget?.(validation.value);
          }
          const latest = await this.storage.readSettings();
          if (!same(latest, original)) {
            throw Object.assign(new Error("CONFIGURATION_EXTERNAL_CONFLICT"), { code: "CONFIGURATION_EXTERNAL_CONFLICT" });
          }
          await this.storage.writeMigrationBackup(original.value);
        }
        await this.storage.writeSettings(validation.value, expected);
        this.physicalSource = this.writtenSource(validation.value);
        this.deferredSource = null;
      } catch (error) {
        this.settings = previous;
        throw error;
      }
      this.settings = validation.value;
      this.storageArea = this.storage.areaForSettings(validation.value);
      this.upgradeQuota = null;
      this.emit();
      return this.getSettings();
    }

    /**
     * 基于当前设置执行一次受控更新。
     * @param {function(Object): (Object|Promise<Object>)} mutator 更新函数。
     * @param {Object} registry 命令注册表。
     * @returns {Promise<Object>} 已保存设置。
     */
    async update(mutator, registry) {
      const next = this.getSettings();
      const result = await mutator(next);
      return this.setSettings(result || next, registry);
    }

    applySessionOverrides(next) {
      this.sessionVersion++;
      if (!globalThis.BrowserToolboxValueUtils.equalValues(next, this.sessionOverrides)) {
        this.sessionOverrides = next;
        this.emit();
      }
    }

    updateSessionOverrides(update, { migrateOnly = false, enhancementTab, registry } = {}) {
      // 后台按到达顺序执行读取、合并、写入。失败只影响本次操作，后续操作重新读盘。
      const write = this.sessionWrites.then(async () => {
        const version = this.enhancementVersion;
        const stored = await this.storage.readSessionOverrides();
        const current = policy.validateSessionOverrides(stored.value || {});
        if (migrateOnly && !stored.legacy) return current;
        if (enhancementTab) {
          // 排队期间可能已暂停或修改站点规则。只读最新配置，不触发迁移写回。
          if (current.enabled === false) throw new Error("SESSION_PAUSED");
          const tab = await chrome.tabs.get(enhancementTab.id);
          if (!tab?.url || tab.pendingUrl || tab.url !== enhancementTab.url ||
            tab.windowId !== enhancementTab.windowId) throw new Error("SOURCE_CHANGED");
          // 事务执行中读取配置可能仍返回上次提交的快照，不能据此批准增强。
          const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
          if (writer?.busy) throw new Error("SOURCE_CHANGED");
          const source = await this.storage.readSettings();
          const checked = validator.validate(migrations.migrate(source.value), registry);
          // 读取配置期间标签可能已开始导航。只在原网页仍有效时写入会话覆盖。
          const latest = await chrome.tabs.get(enhancementTab.id);
          if (
            latest?.url !== tab.url || latest.pendingUrl || latest.windowId !== tab.windowId ||
            version !== this.enhancementVersion || writer?.busy
          ) {
            throw new Error("SOURCE_CHANGED");
          }
          if (!checked.ok || !policy.resolveEffectiveModules(checked.value, latest.url).enabled) {
            throw new Error("SITE_DISABLED");
          }
        }
        const result = update(current);
        const next = result === null ? {} : policy.validateSessionOverrides(result, { strict: true });
        if (result === null) await this.storage.clearSessionOverrides();
        else await this.storage.writeSessionOverrides(next);
        this.applySessionOverrides(next);
        return next;
      });
      this.sessionWrites = write.catch(() => {});
      return write;
    }

    async setSessionOverrides(overrides) {
      const next = policy.validateSessionOverrides(overrides, { strict: true });
      return this.updateSessionOverrides(() => next);
    }

    clearSessionOverrides() {
      return this.updateSessionOverrides(() => null);
    }

    addEventListener(listener) {
      this.listeners.add(listener);
    }

    removeEventListener(listener) {
      this.listeners.delete(listener);
    }

    emit() {
      for (const listener of this.listeners) listener(this.getSettings());
    }
  }

  globalThis.BrowserToolboxSettingsRepository = SettingsRepository;
  globalThis.BrowserToolboxSettingsRepositoryInstance ||= new SettingsRepository(storage, vimiumSettings, {
    migrateLegacySession: false,
  });
})();
