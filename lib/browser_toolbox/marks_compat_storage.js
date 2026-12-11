// SPDX-License-Identifier: GPL-3.0-or-later
// M2 期间保留旧标记键和无痕持久化契约；它们不属于配置、同步投影或配置备份。
(function () {
  const previous = ["`", "'"];
  const position = (value) =>
    value && Number.isFinite(value.scrollX) &&
    Number.isFinite(value.scrollY) &&
    (value.hash == null || typeof value.hash === "string");

  class PageStorage {
    constructor(page = globalThis) {
      this.page = page;
    }
    key(name) {
      return `vimiumMark|${this.page.location.href.split("#")[0]}|${name}`;
    }
    registers() {
      return this.page.Marks.localRegisters;
    }
    read(name) {
      const raw = this.registers()[name] ?? this.page.localStorage.getItem(this.key(name));
      if (raw == null) return null;
      const value = JSON.parse(raw);
      if (!position(value)) throw new Error("INVALID_MARK_POSITION");
      return value;
    }
    write(name, value) {
      this.page.localStorage.setItem(this.key(name), JSON.stringify(value));
    }
    remember(value) {
      const raw = JSON.stringify(value);
      for (const name of previous) this.registers()[name] = raw;
    }
  }

  class GlobalStorage {
    constructor(api) {
      this.api = api;
    }
    key(name) {
      return `vimiumGlobalMark|${name}`;
    }
    async read(name) {
      const value = (await this.api.storage.local.get(this.key(name)))[this.key(name)];
      if (value == null) return null;
      if (!position(value) || typeof value.url !== "string" || !value.url) {
        throw new Error("INVALID_MARK_POSITION");
      }
      return value;
    }
    sessionId() {
      // 兼容和新版后台共用此实例，同时创建的标记须写入同一个浏览器会话标识。
      if (!this.initializingSession) {
        this.initializingSession = this.loadSessionId().finally(() => { this.initializingSession = null; });
      }
      return this.initializingSession;
    }
    async loadSessionId() {
      const session = this.api.storage.session;
      const { browserToolboxMarkSessionId } = await session.get("browserToolboxMarkSessionId");
      if (browserToolboxMarkSessionId) return browserToolboxMarkSessionId;
      const id = crypto.randomUUID();
      await session.set({ browserToolboxMarkSessionId: id });
      return id;
    }
    async prepare(name, tab, value) {
      return {
        sessionId: await this.sessionId(),
        markName: name,
        url: tab.url.split("#")[0],
        tabId: tab.id,
        scrollX: value.scrollX,
        scrollY: value.scrollY,
      };
    }
    write(name, value) {
      return this.api.storage.local.set({ [this.key(name)]: value });
    }
    async sameSession(value) {
      if (value.sessionId) {
        return value.sessionId ===
          (await this.api.storage.session.get("browserToolboxMarkSessionId")).browserToolboxMarkSessionId;
      }
      // 旧标记没有专用会话标识，只有仍可确认原会话时才复用标签 ID。
      return Boolean(value.vimiumSecret) && value.vimiumSecret ===
        (await this.api.storage.session.get("vimiumSecret")).vimiumSecret;
    }
  }
  globalThis.BrowserToolboxMarksCompatStorage = Object.freeze({
    PageStorage,
    GlobalStorage,
    previous,
    position,
  });
})();
