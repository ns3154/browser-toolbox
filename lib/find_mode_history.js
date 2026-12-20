// This // implements find-mode query history as a list of raw queries, most recent first.
// This is under lib/ since it is used by both content scripts and iframes from pages/.
const FindModeHistory = {
  storage: chrome.storage.session,
  key: "findModeRawQueryList",
  max: 50,
  rawQueryList: null,

  async init(inputSettings = null) {
    const generation = this.generation || 0;
    this.isIncognitoMode = chrome.extension.inIncognitoContext;

    if (!this.rawQueryList) {
      if (this.isIncognitoMode) this.key = "findModeRawQueryListIncognito";

      const keys = this.isIncognitoMode ? [this.key, "findModeRawQueryList"] : this.key;
      // 独立输入模式已按文档预读并订阅普通历史，缺省值也属于该快照。
      // 无痕模式仍实时核对两个列表，避免复用过期的首次复制条件。
      const preloaded = !this.isIncognitoMode && inputSettings && Object.hasOwn(inputSettings, this.key) &&
        (inputSettings[this.key] == null || Array.isArray(inputSettings[this.key]));
      const result = preloaded
        ? { [this.key]: inputSettings[this.key]?.slice() }
        : await this.storage.get(keys);
      if (generation !== (this.generation || 0)) return;
      if (this.isIncognitoMode && result[this.key] == null) {
        // 仅首次打开无痕会话时借用普通历史。已有的无痕列表即使为空也保留。
        this.rawQueryList = result.findModeRawQueryList || [];
        this.storage.set({ [this.key]: this.rawQueryList });
      } else {
        this.rawQueryList = result[this.key] || [];
      }
    }

    if (this.storageListener) return;
    this.storageListener = (changes, _area) => {
      if (changes[this.key]) {
        this.rawQueryList = changes[this.key].newValue;
      }
    };
    Utils.sessionChangeEvents().addListener(this.storageListener);
  },

  destroy() {
    this.generation = (this.generation || 0) + 1;
    if (this.storageListener) Utils.sessionChangeEvents().removeListener(this.storageListener);
    this.storageListener = null;
  },

  getQuery(index) {
    if (index == null) index = 0;
    return this.rawQueryList[index] || "";
  },

  async saveQuery(query) {
    if (query.length == 0) return;
    this.rawQueryList = this.refreshRawQueryList(query, this.rawQueryList);
    const newSetting = {};
    newSetting[this.key] = this.rawQueryList;
    await this.storage.set(newSetting);
    // If there are any active incognito-mode tabs, then propagate this query to those tabs too.
    if (!this.isIncognitoMode) {
      const result = await this.storage.get("findModeRawQueryListIncognito");
      if (result.findModeRawQueryListIncognito) {
        await this.storage.set({
          findModeRawQueryListIncognito: this.refreshRawQueryList(
            query,
            result.findModeRawQueryListIncognito,
          ),
        });
      }
    }
  },

  refreshRawQueryList(query, rawQueryList) {
    return ([query].concat(rawQueryList.filter((q) => q !== query))).slice(0, this.max + 1);
  },
};

globalThis.FindModeHistory = FindModeHistory;
