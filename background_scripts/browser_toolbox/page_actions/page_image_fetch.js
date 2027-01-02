// SPDX-License-Identifier: GPL-3.0-or-later
// 「提取图片」后台跨源公开 HTTPS 图片受控拉取服务。仅复用既有站点访问权，不新增权限。

export const PAGE_IMAGE_FETCH_LIMITS = Object.freeze({
  MAX_ITEM_BYTES: 16 * 1024 * 1024,
  TIMEOUT_MS: 15000,
  MAX_REDIRECTS: 3,
  MAX_GRANTS: 32,
  GRANT_TTL_MS: 30 * 60 * 1000,
});

const BLOCKED_HOST_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "lan",
  "home",
  "home.arpa",
  "localdomain",
  "corp",
  "intranet",
  "test",
  "invalid",
  "example",
];

const REJECTED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/plain",
  "application/json",
  "text/xml",
  "application/xml",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FETCH_REQUEST_KEYS = new Set(["handler", "grant", "url", "maxBytes"]);
const REVOKE_REQUEST_KEYS = new Set(["handler", "grant"]);
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const AVIF_BRANDS = new Set(["avif", "avis", "mif1"]);

// 仅校验 URL 语法与公开域名规则；最终 DNS 解析仍受浏览器与系统网络边界约束。
export function inspectPageImageUrl(raw) {
  if (
    typeof raw !== "string" || !raw.length || raw.length > 8192 ||
    // deno-lint-ignore no-control-regex
    /[\u0000-\u0020\u007f\\]/.test(raw)
  ) return null;

  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    return null;
  }

  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (
    !host || host.endsWith(".") || host.includes(":") || host.includes("[") || host.includes("]")
  ) {
    return null;
  }

  const labels = host.split(".");
  if (
    labels.length < 2 ||
    labels.some((label) => !HOST_LABEL_PATTERN.test(label)) ||
    /^\d+(?:\.\d+){3}$/.test(host) ||
    /^\d+$/.test(labels[labels.length - 1]) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  ) return null;

  // 去掉 #hash，保留原始查询串顺序与编码以兼容真实 CDN 签名/裁剪参数。
  const hashIndex = raw.indexOf("#");
  const requestUrl = hashIndex < 0 ? raw : raw.slice(0, hashIndex);
  return { host, origin: url.origin, requestUrl };
}

function asciiAt(bytes, start, length) {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

// 拒绝非位图声明类型，并严格按真实二进制魔数识别受支持位图格式。
export function validateImageBytes(bytes, contentType) {
  if (
    !(bytes instanceof Uint8Array) || !bytes.length ||
    bytes.length > PAGE_IMAGE_FETCH_LIMITS.MAX_ITEM_BYTES
  ) return null;

  const mime = String(contentType || "").split(";", 1)[0].trim().toLowerCase();
  if (REJECTED_CONTENT_TYPES.has(mime)) return null;

  if (
    bytes.length >= 33 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
    asciiAt(bytes, 12, 4) === "IHDR"
  ) return { mime: "image/png", ext: "png" };

  if (
    bytes.length >= 12 &&
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  ) return { mime: "image/jpeg", ext: "jpg" };

  if (bytes.length >= 14) {
    const header = asciiAt(bytes, 0, 6);
    if (header === "GIF87a" || header === "GIF89a") {
      return { mime: "image/gif", ext: "gif" };
    }
  }

  if (
    bytes.length >= 20 &&
    asciiAt(bytes, 0, 4) === "RIFF" &&
    asciiAt(bytes, 8, 4) === "WEBP"
  ) return { mime: "image/webp", ext: "webp" };

  if (
    bytes.length >= 24 &&
    asciiAt(bytes, 4, 4) === "ftyp" &&
    AVIF_BRANDS.has(asciiAt(bytes, 8, 4))
  ) return { mime: "image/avif", ext: "avif" };

  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mime: "image/bmp", ext: "bmp" };
  }

  if (
    bytes.length >= 22 &&
    bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00
  ) return { mime: "image/x-icon", ext: "ico" };

  return null;
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    let binary = "";
    for (let i = 0; i < chunk.length; i++) binary += String.fromCharCode(chunk[i]);
    parts.push(binary);
  }
  return btoa(parts.join(""));
}

function createGrantToken() {
  const random = globalThis.crypto.getRandomValues(new Uint8Array(24));
  return Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hasOnlyKeys(obj, allowedKeys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  return Object.keys(obj).every((key) => allowedKeys.has(key));
}

async function readBytesWithLimit(response, limit, signal) {
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        if (signal.aborted) {
          throw Object.assign(new Error("ABORTED"), { name: "AbortError" });
        }
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > limit) {
          void reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > limit) return null;
  return bytes;
}

export class PageImageFetchService {
  constructor({ api = chrome, repository, isPaused = () => false, now = Date.now } = {}) {
    this.api = api;
    this.repository = repository;
    this.isPaused = isPaused;
    this.now = now;
    this.grants = new Map();
    this.#bindListeners();
  }

  #bindListeners() {
    const api = this.api;
    const revokeTab = (tabId) => {
      if (!this.grants.size) return;
      for (const [token, record] of this.grants) {
        if (record.tabId === tabId) this.grants.delete(token);
      }
    };

    // 标签关闭、分离、替换或导航时立即吊销绑定 grant，防止跨文档复用。
    api.tabs?.onRemoved?.addListener((tabId) => revokeTab(tabId));
    api.tabs?.onDetached?.addListener((tabId) => revokeTab(tabId));
    api.tabs?.onReplaced?.addListener((_addedTabId, removedTabId) => revokeTab(removedTabId));
    api.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
      if (
        changeInfo?.url != null ||
        changeInfo?.status === "loading" ||
        changeInfo?.discarded === true ||
        changeInfo?.frozen === true
      ) revokeTab(tabId);
    });
    api.webNavigation?.onBeforeNavigate?.addListener((details) => {
      if (details?.frameId === 0) revokeTab(details.tabId);
    });
    api.permissions?.onRemoved?.addListener((change) => {
      if (
        change && !change.origins?.length && Array.isArray(change.permissions) &&
        !change.permissions.some((name) => ["tabs", "webNavigation", "scripting"].includes(name))
      ) return;
      this.grants.clear();
    });
  }

  #pruneExpired() {
    const current = this.now();
    for (const [token, record] of this.grants) {
      if (current >= record.expires) this.grants.delete(token);
    }
  }

  issue(ref) {
    if (
      !Number.isSafeInteger(ref?.tabId) || ref.tabId < 0 ||
      !Number.isSafeInteger(ref?.windowId) || ref.windowId < 0 ||
      typeof ref?.documentId !== "string" || !ref.documentId || ref.documentId.length > 128 ||
      typeof ref?.url !== "string" || !ref.url || ref.url.length > 8192
    ) return null;

    this.#pruneExpired();
    while (this.grants.size >= PAGE_IMAGE_FETCH_LIMITS.MAX_GRANTS) {
      const oldest = this.grants.keys().next().value;
      if (oldest === undefined) break;
      this.grants.delete(oldest);
    }

    const token = createGrantToken();
    this.grants.set(token, {
      tabId: ref.tabId,
      windowId: ref.windowId,
      documentId: ref.documentId,
      url: ref.url,
      expires: this.now() + PAGE_IMAGE_FETCH_LIMITS.GRANT_TTL_MS,
    });
    return token;
  }

  // 供后台在页面注入失败时回收刚签发的 grant。
  revokeByToken(token) {
    if (typeof token === "string") this.grants.delete(token);
  }

  #matchSender(token, sender) {
    if (typeof token !== "string" || !token || token.length > 128) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    const record = this.grants.get(token);
    if (!record) return { ok: false, code: "SOURCE_CHANGED" };
    if (this.now() >= record.expires) {
      this.grants.delete(token);
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    if (!sender || typeof sender !== "object") {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    if (sender.tab?.incognito === true) {
      return { ok: false, code: "RESTRICTED_PAGE" };
    }
    if (
      sender.id !== this.api.runtime?.id ||
      sender.frameId !== 0 ||
      sender.tab?.incognito !== false ||
      sender.tab?.id !== record.tabId ||
      sender.tab?.windowId !== record.windowId ||
      sender.documentId !== record.documentId ||
      sender.url !== record.url ||
      (sender.documentLifecycle && sender.documentLifecycle !== "active")
    ) return { ok: false, code: "SOURCE_CHANGED" };
    return { ok: true, record };
  }

  async #hasOriginPermission(origin) {
    try {
      return await this.api.permissions?.contains?.({ origins: [`${origin}/*`] }) === true;
    } catch (_) {
      return false;
    }
  }

  revoke(request, sender) {
    if (!hasOnlyKeys(request, REVOKE_REQUEST_KEYS) || typeof request.grant !== "string") {
      return { ok: false, code: "INVALID_OPTIONS" };
    }
    const matched = this.#matchSender(request.grant, sender);
    if (!matched.ok) return matched;
    this.grants.delete(request.grant);
    return { ok: true };
  }

  async fetchImage(request, sender) {
    if (
      !hasOnlyKeys(request, FETCH_REQUEST_KEYS) ||
      typeof request.grant !== "string" ||
      typeof request.url !== "string"
    ) return { ok: false, code: "INVALID_OPTIONS" };

    if (
      request.maxBytes !== undefined &&
      (typeof request.maxBytes !== "number" || !Number.isSafeInteger(request.maxBytes) ||
        request.maxBytes <= 0)
    ) return { ok: false, code: "INVALID_OPTIONS" };

    const limit = Math.min(
      request.maxBytes || PAGE_IMAGE_FETCH_LIMITS.MAX_ITEM_BYTES,
      PAGE_IMAGE_FETCH_LIMITS.MAX_ITEM_BYTES,
    );

    const matched = this.#matchSender(request.grant, sender);
    if (!matched.ok) return matched;
    const { record } = matched;

    if (this.isPaused(record.tabId)) {
      return { ok: false, code: "TOOLS_DISABLED" };
    }

    await this.repository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);

    let tab;
    try {
      tab = await this.api.tabs.get(record.tabId);
    } catch (_) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }
    if (tab?.incognito === true) {
      return { ok: false, code: "RESTRICTED_PAGE" };
    }
    if (
      !tab || tab.id !== record.tabId || tab.windowId !== record.windowId ||
      tab.incognito !== false || tab.active !== true || tab.hidden === true ||
      tab.discarded === true || tab.frozen === true || tab.pendingUrl || tab.url !== record.url
    ) return { ok: false, code: "SOURCE_CHANGED" };

    if (this.grants.get(request.grant) !== record || this.now() >= record.expires) {
      return { ok: false, code: "SOURCE_CHANGED" };
    }

    const settings = this.repository.getEffectiveSettings(record.url);
    if (
      settings.tools?.enabled !== true ||
      settings.effectiveModules?.enabled === false ||
      this.repository.sessionOverrides?.enabled === false
    ) return { ok: false, code: "TOOLS_DISABLED" };

    let current = inspectPageImageUrl(request.url);
    if (!current) return { ok: false, code: "RESTRICTED_PAGE" };
    if (!(await this.#hasOriginPermission(current.origin))) {
      return { ok: false, code: "RESTRICTED_PAGE" };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, PAGE_IMAGE_FETCH_LIMITS.TIMEOUT_MS);

    try {
      let finalResponse = null;
      for (let redirects = 0;; redirects++) {
        // 每一跳请求前复核授权仍有效且未暂停，避免竞态吊销后继续发包。
        if (this.grants.get(request.grant) !== record || this.now() >= record.expires) {
          return { ok: false, code: "SOURCE_CHANGED" };
        }
        if (this.isPaused(record.tabId)) {
          return { ok: false, code: "TOOLS_DISABLED" };
        }

        // deno-fmt-ignore
        const response = await fetch(current.requestUrl, { method: "GET", credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", cache: "no-store", signal: controller.signal });

        if (REDIRECT_STATUSES.has(response.status)) {
          void response.body?.cancel?.().catch(() => {});
          if (redirects >= PAGE_IMAGE_FETCH_LIMITS.MAX_REDIRECTS) {
            return { ok: false, code: "RESTRICTED_PAGE" };
          }
          const location = response.headers?.get?.("location");
          if (!location) return { ok: false, code: "RESTRICTED_PAGE" };
          let nextUrl;
          try {
            nextUrl = new URL(location, current.requestUrl).href;
          } catch (_) {
            return { ok: false, code: "RESTRICTED_PAGE" };
          }
          const next = inspectPageImageUrl(nextUrl);
          if (!next) return { ok: false, code: "RESTRICTED_PAGE" };
          if (!(await this.#hasOriginPermission(next.origin))) {
            return { ok: false, code: "RESTRICTED_PAGE" };
          }
          current = next;
          continue;
        }

        finalResponse = response;
        break;
      }

      if (!finalResponse || !finalResponse.ok || finalResponse.type === "opaque") {
        return { ok: false, code: "FETCH_FAILED" };
      }

      const contentLength = finalResponse.headers?.get?.("content-length");
      if (
        contentLength && /^\d+$/.test(contentLength.trim()) &&
        Number(contentLength.trim()) > limit
      ) {
        controller.abort();
        void finalResponse.body?.cancel?.().catch(() => {});
        return { ok: false, code: "LIMIT_EXCEEDED" };
      }

      const bytes = await readBytesWithLimit(finalResponse, limit, controller.signal);
      if (!bytes) {
        controller.abort();
        return { ok: false, code: "LIMIT_EXCEEDED" };
      }

      const validated = validateImageBytes(bytes, finalResponse.headers?.get?.("content-type"));
      if (!validated) return { ok: false, code: "INVALID_IMAGE" };

      return {
        ok: true,
        mime: validated.mime,
        ext: validated.ext,
        base64: bytesToBase64(bytes),
      };
    } catch (_) {
      if (timedOut) return { ok: false, code: "TIMEOUT" };
      return { ok: false, code: "FETCH_FAILED" };
    } finally {
      clearTimeout(timer);
    }
  }
}
