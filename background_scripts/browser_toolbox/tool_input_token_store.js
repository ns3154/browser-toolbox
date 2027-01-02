// 工具输入一次性令牌：只在 session storage 保存短期、绑定工具的本地输入。
(function () {
  const registry = globalThis.BrowserToolboxToolRegistry;
  const TOKEN_PREFIX = "browserToolboxToolInput:";
  const TOKEN_BYTES = 16;
  const TTL_MS = 60 * 1000;
  const CLEANUP_INTERVAL_MS = TTL_MS;
  const MAX_STORAGE_BYTES = 1 * 1024 * 1024;
  const tokenPattern = /^[a-f0-9]{32}$/;
  const lockedTokens = new Map();

  // 绑定和消费互斥。撤销立即作废同一令牌的在途快照，直到所有操作结束才解锁。
  function lockToken(token, revoke = false) {
    let lock = lockedTokens.get(token);
    if (lock && !revoke) return null;
    if (!lock) {
      lock = { users: 0, revoked: false };
      lockedTokens.set(token, lock);
    }
    if (revoke) lock.revoked = true;
    lock.users++;
    return lock;
  }

  function unlockToken(token, lock) {
    if (--lock.users === 0) lockedTokens.delete(token);
  }

  function createToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
    return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  }

  function serializedSize(value) {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  }

  function oversized() {
    return Object.assign(new Error("工具输入超过一次性令牌大小限制。"), { code: "LIMIT_EXCEEDED" });
  }

  function assertInput(input, descriptor) {
    if (typeof input !== "string") throw new Error("工具输入必须是字符串。");
    const size = new TextEncoder().encode(input).byteLength;
    if (size > Math.min(descriptor.maxInputBytes, MAX_STORAGE_BYTES)) {
      throw oversized();
    }
    return size;
  }

  class ToolInputTokenStore {
    constructor(
      storage = chrome.storage.session,
      { now = () => Date.now(), cleanupIntervalMs = CLEANUP_INTERVAL_MS } = {},
    ) {
      this.storage = storage;
      this.now = typeof now === "function" ? now : () => Date.now();
      this.cleanupIntervalMs = Math.max(0, cleanupIntervalMs);
      this.lastCleanupAt = null;
      this.cleanupPromise = null;
    }

    async put({ toolId, input, source = "selection", tabId = null, smartSelection = false, menu = null }) {
      const descriptor = registry.get(toolId);
      if (!descriptor || !registry.isActive(toolId) || toolId === "page.markdown" || descriptor.inputMode === "none" ||
        !descriptor.allowedSources.includes(source)) {
        throw new Error("工具或输入来源无效。");
      }
      assertInput(input ?? "", descriptor);
      // 仅在工具输入写入路径按需限频回收过期令牌，既避免长期后台积累，也不拖慢新标签页热路径。
      await this.maybeCleanup();
      const token = createToken();
      const now = this.now();
      const value = {
        token,
        toolId,
        source,
        input: input ?? "",
        tabId: Number.isInteger(tabId) ? tabId : null,
        createdAt: now,
        expiresAt: now + TTL_MS,
      };
      if (smartSelection === true) value.smartSelection = true;
      if (menu) {
        if (smartSelection || source !== "selection" || !Number.isInteger(tabId) ||
          typeof menu.documentId !== "string" || !menu.documentId ||
          typeof menu.configured !== "boolean") throw new Error("无效的菜单来源。");
        value.menu = { documentId: menu.documentId, configured: menu.configured };
      }
      if (serializedSize(value) > MAX_STORAGE_BYTES) {
        throw oversized();
      }
      await this.storage.set({ [`${TOKEN_PREFIX}${token}`]: value });
      return token;
    }

    async bindTarget(token, target) {
      if (!tokenPattern.test(token || "") || !Number.isInteger(target?.tabId) ||
        !Number.isInteger(target?.windowId) || typeof target?.incognito !== "boolean") return false;
      const lock = lockToken(token);
      if (!lock) return false;
      const key = `${TOKEN_PREFIX}${token}`;
      try {
        const value = (await this.storage.get(key))?.[key];
        if (lock.revoked || !value || value.token !== token || value.target ||
          value.expiresAt <= this.now()) return false;
        const bound = { ...value, target: { ...target } };
        if (serializedSize(bound) > MAX_STORAGE_BYTES) {
          await this.storage.remove(key);
          throw oversized();
        }
        await this.storage.set({ [key]: bound });
        if (lock.revoked) {
          // 写入可能在撤销删除之后才生效，解锁前清掉迟到的绑定。
          await this.storage.remove(key);
          return false;
        }
        return true;
      } finally {
        unlockToken(token, lock);
      }
    }

    async discard(token) {
      if (!tokenPattern.test(token || "")) return;
      const lock = lockToken(token, true);
      try {
        await this.storage.remove(`${TOKEN_PREFIX}${token}`);
      } finally {
        unlockToken(token, lock);
      }
    }

    async consume(token, toolId, source = null, authorize = null) {
      if (!tokenPattern.test(token || "") || !registry.has(toolId) && !authorize) return null;
      const lock = lockToken(token);
      if (!lock) return null;
      const key = `${TOKEN_PREFIX}${token}`;
      try {
        const values = await this.storage.get(key);
        if (lock.revoked) return null;
        const value = values?.[key];
        // 未授权的页面不能消费别人的令牌，也不能以错误请求销毁它。
        if (authorize && !await authorize(value)) return null;
        if (lock.revoked) return null;
        // 先删除再返回，令牌即使被页面重复提交也不能再次使用。
        await this.storage.remove(key);
        if (lock.revoked) return null;
        const now = this.now();
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        if (
          value.token !== token || value.toolId !== toolId ||
          (source != null && value.source !== source) ||
          !Number.isFinite(value.createdAt) || !Number.isFinite(value.expiresAt) ||
          value.createdAt > now || value.expiresAt <= now ||
          value.expiresAt - value.createdAt > TTL_MS
        ) return null;
        const descriptor = registry.get(toolId);
        if (!descriptor || !registry.isActive(toolId) || toolId === "page.markdown" || descriptor.inputMode === "none" ||
          !descriptor.allowedSources.includes(value.source) || serializedSize(value) > MAX_STORAGE_BYTES) return null;
        if (typeof value.input !== "string") return null;
        if (value.tabId !== null && !Number.isInteger(value.tabId)) return null;
        try {
          assertInput(value.input, descriptor);
        } catch (_) {
          return null;
        }
        return {
          toolId,
          source: value.source,
          input: value.input,
          tabId: value.tabId,
        };
      } finally {
        unlockToken(token, lock);
      }
    }

    maybeCleanup() {
      if (this.cleanupPromise) return this.cleanupPromise.catch(() => 0);
      const now = this.now();
      if (
        this.lastCleanupAt !== null &&
        now >= this.lastCleanupAt &&
        now - this.lastCleanupAt < this.cleanupIntervalMs
      ) {
        return Promise.resolve(0);
      }
      return this.cleanup().catch(() => 0);
    }

    cleanup(explicitNow) {
      if (explicitNow === undefined) {
        if (this.cleanupPromise) return this.cleanupPromise;
        const promise = this.runCleanup(undefined).finally(() => {
          if (this.cleanupPromise === promise) this.cleanupPromise = null;
        });
        this.cleanupPromise = promise;
        return promise;
      }
      return this.runCleanup(explicitNow);
    }

    async runCleanup(explicitNow) {
      if (!this.storage?.get || !this.storage?.remove) return 0;
      const values = await this.storage.get(null);
      // 未显式指定时钟时在快照读取后采样，避免把读取期间并发写入的有效新令牌误判为未来时间。
      const now = explicitNow === undefined ? this.now() : explicitNow;
      const expired = [];
      for (const [key, value] of Object.entries(values || {})) {
        if (!key.startsWith(TOKEN_PREFIX)) continue;
        const token = key.slice(TOKEN_PREFIX.length);
        // 正在绑定目标或消费中的令牌由持锁路径处理，清理时跳过避免竞态。
        if (lockedTokens.has(token)) continue;
        const descriptor = registry.get(value?.toolId);
        let invalidInput = !descriptor;
        if (descriptor?.inputMode === "none" || value?.toolId === "page.markdown") invalidInput = true;
        else if (descriptor) {
          try {
            assertInput(value.input, descriptor);
          } catch (_) {
            invalidInput = true;
          }
        }
        if (
          !value || typeof value !== "object" || Array.isArray(value) ||
          !Number.isFinite(value.createdAt) || !Number.isFinite(value.expiresAt) ||
          value.createdAt > now || value.expiresAt <= now ||
          value.expiresAt - value.createdAt > TTL_MS ||
          typeof value.token !== "string" || value.token !== token || !tokenPattern.test(value.token) ||
          !descriptor || !registry.isActive(value.toolId) || !descriptor.allowedSources.includes(value.source) ||
          (value.tabId !== null && !Number.isInteger(value.tabId)) || invalidInput
        ) expired.push(key);
      }
      if (expired.length > 0) await this.storage.remove(expired);
      if (explicitNow === undefined) this.lastCleanupAt = now;
      return expired.length;
    }
  }

  globalThis.BrowserToolboxToolInputTokenStore = Object.freeze({
    TOKEN_PREFIX,
    TOKEN_BYTES,
    TTL_MS,
    CLEANUP_INTERVAL_MS,
    MAX_STORAGE_BYTES,
    tokenPattern,
    createToken,
    serializedSize,
    ToolInputTokenStore,
  });
  globalThis.BrowserToolboxToolInputTokenStoreInstance ||= new ToolInputTokenStore();
})();
