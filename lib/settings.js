// The possible destinations for new tabs opened using Vimium's `createTab` command.
const newTabDestinations = {
  browserNewTabPage: "browserNewTabPage",
  vimiumNewTabPage: "vimiumNewTabPage",
  customUrl: "customUrl",
};

const vimiumNewTabPageUrl = "https://vimium.github.io/new-tab/";

// settingsVersion 记录的是 Vimium 设置迁移兼容版本，与 BrowserToolbox 预发布版本号分开。
const vimiumSettingsVersion = "2.4.2";

const defaultOptions = {
  scrollStepSize: 60,
  smoothScroll: true,
  keyMappings: "# Insert your preferred key mappings here.",
  linkHintCharacters: "sadfjklewcmpgh",
  linkHintNumbers: "0123456789",
  filterLinkHints: false,
  hideHud: false,
  userDefinedLinkHintCss: `\
div > .vimiumHintMarker {
/* linkhint boxes */
background: -webkit-gradient(linear, left top, left bottom, color-stop(0%,#FFF785),
  color-stop(100%,#FFC542));
border: 1px solid #E3BE23;
}

div > .vimiumHintMarker span {
/* linkhint text */
color: black;
font-weight: bold;
font-size: 12px;
}

div > .vimiumHintMarker > .matchingCharacter {
}\
`,
  // Default exclusion rules.
  exclusionRules: [
    // Disable Vimium on Gmail.
    {
      passKeys: "",
      pattern: "https?://mail.google.com/*",
    },
  ],

  // NOTE: If a page contains both a single angle-bracket link and a double angle-bracket link,
  // then in most cases the single bracket link will be "prev/next page" and the double bracket
  // link will be "first/last page", so we put the single bracket first in the pattern string so
  // that it gets searched for first.

  // "\bprev\b,\bprevious\b,\bback\b,<,‹,←,«,≪,<<"
  previousPatterns: "prev,previous,back,older,<,\u2039,\u2190,\xab,\u226a,<<",
  // "\bnext\b,\bmore\b,>,›,→,»,≫,>>"
  nextPatterns: "next,more,newer,>,\u203a,\u2192,\xbb,\u226b,>>",
  // default/fall back search engine
  searchUrl: "https://www.google.com/search?q=",
  // put in an example search engine
  // 根域名不匹配上游在线联想适配器，默认规则只在用户提交搜索时访问 Google。
  searchEngines: "g: https://google.com/search?q=%s Google",
  newTabDestination: newTabDestinations.vimiumNewTabPage,
  newTabCustomUrl: "",
  openVomnibarOnNewTabPage: true,
  grabBackFocus: false,
  regexFindMode: false,
  waitForEnterForFilteredHints: true,
  helpDialog_showAdvancedCommands: false,
  ignoreKeyboardLayout: false,
};

/*
 * This class fetches and exposes the view over Vimium's settings data, which is stored in
 * chrome.storage. It merges the user's customizations into the default setting values.
 * It dispatches the "change" event when the settings have been changed.
 */
const Settings = {
  _settings: null,
  _chromeStorageListenerInstalled: false,

  defaultOptions,
  newTabDestinations,
  vimiumNewTabPageUrl,

  async onLoaded() {
    if (!this.isLoaded()) {
      // 同一文档的启动订阅共用尚未完成的只读请求；失败后允许重新读取，显式热更新仍走load。
      if (!this._initialLoading) {
        const loading = this.load().finally(() => {
          if (this._initialLoading === loading) this._initialLoading = null;
        });
        this._initialLoading = loading;
      }
      await this._initialLoading;
    }
  },

  async chromeStorageOnChanged(_changes, area) {
    // We store data with keys [settings-v1, ...] into the local storage. Only broadcast an event if
    // the object stored with the settings key has changed.
    // We only store settings in the sync area, so storage.sync changes must be settings changes.
    const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
    const committed = _changes.browserToolboxKeyboardMigrationState?.newValue;
    if (configuration?.enabled && area === "local" && committed?.phase === "COMMITTED") {
      configuration.minimumRevision = committed.revision;
    }
    if (
      area == "sync" || area === "local" && configuration?.enabled &&
        (_changes.browserToolboxKeyboardSettings || _changes.browserToolboxKeyboardMigrationState)
    ) {
      try {
        await this.load();
        this.lastSettingsErrorCode = null;
        this.dispatchEvent("change");
      } catch (failure) {
        // 异步外部通知失败时保留原快照；错误代码可诊断，不把失败当作缺省设置发布。
        this.lastSettingsErrorCode = failure.code || "SETTINGS_READ_FAILED";
      }
    }
  },

  async load() {
    // NOTE(philc): If we change the schema of the settings object in a backwards-incompatible way,
    // then we can fetch the whole storage object here and migrate any old settings the user has to
    // the new schema.
    if (!this._chromeStorageListenerInstalled) {
      this._chromeStorageListenerInstalled = true;
      const listener = (changes, area) => this.chromeStorageOnChanged(changes, area);
      chrome.storage.onChanged.addListener(listener);
      globalThis.BrowserToolboxDocumentResources?.add(() => {
        chrome.storage.onChanged.removeListener(listener);
        this._chromeStorageListenerInstalled = false;
      });
    }

    const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
    // 仅隔离运行时按需读取，设置页编辑和导出仍获取完整配置。
    const keyboardOnly = globalThis.BrowserToolboxRuntimePlans?.COMPILED_CANARY === true;
    const snapshot = configuration?.enabled ? await configuration.read({ keyboardOnly }) : null;
    let result = snapshot ? snapshot.keyboard : await chrome.storage.sync.get(null);
    if (snapshot) this.configurationRevision = snapshot.revision;
    result = this.migrateSettingsIfNecessary(result);
    result["settingsVersion"] = vimiumSettingsVersion;
    this._settings = Object.assign(globalThis.structuredClone(defaultOptions), result);
  },

  isLoaded() {
    return this._settings != null;
  },

  get(key) {
    if (!this.isLoaded()) {
      throw new Error(`Getting the setting ${key} before settings have been loaded.`);
    }
    const value = this._settings[key], type = typeof value;
    // 不可变标量可直接返回；启动逐字段读取无需重复克隆，数组和对象仍与调用者隔离。
    if (value == null || type === "string" || type === "number" || type === "boolean") return value;
    return globalThis.structuredClone(value);
  },

  async set(key, value) {
    if (!this.isLoaded()) {
      throw new Error(`Writing the setting ${key} before settings have been loaded.`);
    }
    const next = this.getSettings();
    next[key] = value;
    await this.setSettings(next, { touchedKeys: [key] });
  },

  getSettings() {
    return globalThis.structuredClone(this._settings);
  },

  migratePre2_0(settings) {
    // Prior to Vimium version 2.0.0:
    // - In chrome.storages.sync, the value of each setting was encoded as a JSON string using
    //   JSON.stringify. This was probably an artifact of originally using localStorage, but is no
    //   longer necessary now that chrome.storage exists and can store objects. Note that when
    //   exporting a backup of settings on the options page, the values were not encoded as JSON
    //   strings.
    // - We only stored the settingsVersion key in the JSON payload when a user exported a backup of
    //   their settings. It wasn't set when writing the settings to chrome.storage.sync.

    // NOTE(philc): We want to migrate settings which have JSON-encoded values. Based on the notes
    // above, that should mean we only need to migrate if the settings object is missing a
    // "settingsVersion" key.
    const shouldMigrate = settings["settingsVersion"] == null;
    if (!shouldMigrate) return settings;

    // Migration for v2.0.0: decode all values so that they're not JSON string encoded.
    const newSettings = {};
    for (const [k, v] of Object.entries(settings)) {
      // Most pre-2.0 settings were strings, but the global marks were stored as native values. See
      // #4323. So check the setting value's type before migrating.
      if (typeof v === "string") {
        newSettings[k] = JSON.parse(v);
      } else {
        newSettings[k] = v;
      }
    }
    // This key is no longer stored in our settings, but rather chrome.storage.session.
    delete newSettings.passNextKeyKeys;
    return newSettings;
  },

  migratePre2_4(settings) {
    const version = settings["settingsVersion"];
    // In 2.4 we added some new settings which control the URL that new tabs are opened in.
    const shouldMigrate = version && (Utils.compareVersions(version, "2.4") < 0);
    if (!shouldMigrate) return settings;
    const previousDefaultNewTabUrl = "about:newtab";
    if (!settings.newTabUrl || settings.newTabUrl == previousDefaultNewTabUrl) {
      // newTabUrl was absent (user never changed from the default, so it was pruned from storage)
      // or was explicitly set to the browser's default new tab URL.
      settings.newTabDestination = newTabDestinations.browserNewTabPage;
    } else if (settings.newTabUrl == "pages/blank.html") {
      // This was meant to be used as a blank page, but we no longer include this page in Vimium.
      // We use "vimium.github.io/new-tab/" instead.
      settings.newTabDestination = newTabDestinations.vimiumNewTabPage;
    } else if (settings.newTabUrl) {
      // It's some other custom URL the user has set.
      settings.newTabDestination = newTabDestinations.customUrl;
      settings.newTabCustomUrl = settings.newTabUrl;
    }
    delete settings.newTabUrl;
    return settings;
  },

  migratePre2_4_1(settings) {
    // In migratePre2_4, there was a bug: pre-2.4 users who had never changed their newTabUrl (which
    // defaulted to "about:newtab") were incorrectly given newTabDestination = "vimiumNewTabPage".
    // Fix this by setting newTabDestination = "browserNewTabPage" for any 2.4.0 user who hasn't set
    // their newTabDestination to something other than "vimiumNewTabPage" (the default value).
    const version = settings["settingsVersion"];
    // Only run this for users that went through the buggy 2.4.0 migration (version >= "2.4" but <
    // "2.4.1"). Users upgrading directly from pre-2.4 are handled correctly by the (since
    // corrected) migratePre2_4 and should not have this fixup applied.
    const shouldMigrate = version &&
      (Utils.compareVersions(version, "2.4") >= 0) &&
      (Utils.compareVersions(version, "2.4.1") < 0);
    if (!shouldMigrate) return settings;
    const dest = settings.newTabDestination;
    if (!dest || dest == newTabDestinations.vimiumNewTabPage) {
      settings.newTabDestination = newTabDestinations.browserNewTabPage;
    }
    return settings;
  },

  // Returns a settings object and performs any migrations required if the settings object is from
  // an older version of Vimium.
  migrateSettingsIfNecessary(settings) {
    settings = this.migratePre2_0(settings);
    settings = this.migratePre2_4(settings);
    settings = this.migratePre2_4_1(settings);
    return settings;
  },

  async setSettings(settings, { touchedKeys, baseline, beforeImport = false } = {}) {
    settings = this.migrateSettingsIfNecessary(globalThis.structuredClone(settings));
    const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
    if (configuration?.enabled) {
      const keys = touchedKeys ||
        Object.keys(defaultOptions).filter((key) => Object.hasOwn(settings, key));
      const legacyPatch = Object.fromEntries(keys.map((key) => [key, settings[key]]));
      const input = {
        legacyPatch,
        baseline: {
          keyboard: baseline === undefined ? this.getSettings() : structuredClone(baseline),
        },
      };
      const result = await (beforeImport
        ? configuration.importConfiguration(input)
        : configuration.commit(input));
      this._settings = result.keyboard;
      this.dispatchEvent("change");
      return;
    }
    if (baseline !== undefined || beforeImport) {
      throw Object.assign(new Error("CONFIGURATION_UNAVAILABLE"), {
        code: "CONFIGURATION_UNAVAILABLE",
      });
    }
    settings["settingsVersion"] = vimiumSettingsVersion;
    const result = this.pruneOutDefaultValues(settings);
    // If, after pruning, some keys were removed because their values are now equal to the default
    // values, then explicitly clear those from storage. Otherwise they will remain.
    // NOTE(philc): This kind of sharp edge is a reason to switch to storing the settings object as
    // one big object, rather than as top-level keys in chrome.storage. The tradeoff is that each
    // value in chrome-storage has a maximum size.
    const resultKeys = Object.keys(result);
    const removedKeys = Object.keys(settings).filter((key) => !resultKeys.includes(key));
    await chrome.storage.sync.remove(removedKeys);
    await chrome.storage.sync.set(result);
    await this.load();
  },

  // Returns a new object, removing the keys from `settings` which are equal to the default values
  // for those keys.
  pruneOutDefaultValues(settings) {
    const clonedSettings = globalThis.structuredClone(settings);
    for (const [k, v] of Object.entries(settings)) {
      if (JSON.stringify(v) == JSON.stringify(defaultOptions[k])) {
        delete clonedSettings[k];
      }
    }
    return clonedSettings;
  },

  // Used only by tests.
  async clear() {
    this._settings = null;
    await chrome.storage.sync.clear();
  },
};

Object.assign(Settings, EventDispatcher);

globalThis.Settings = Settings;
