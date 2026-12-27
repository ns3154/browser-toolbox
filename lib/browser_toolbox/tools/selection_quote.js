// SPDX-License-Identifier: GPL-3.0-or-later
// 引文仅处理调用方已核验的文本和来源，不读取页面、不请求网址。
(function () {
  const MAX_INPUT_BYTES = 64 * 1024;
  const MAX_OUTPUT_BYTES = 512 * 1024;
  const MAX_SOURCE_BYTES = 16 * 1024;
  const encoder = new TextEncoder();
  // 查询名允许前后缀，路径段只匹配完整字段，保留 session-notes 等公开目录。
  const sensitiveName =
    /(?:token|(?:access|refresh|auth|id)[-_]?token|secret|(?:client|api)[-_]?secret|password|passwd|authorization|auth|api[-_]?key|access[-_]?key|private[-_]?key|secret[-_]?key|credential|signature|sig|session[-_]?id|session|jwt|code|state|key|sid)/;
  const sensitiveSegment = new RegExp(`^${sensitiveName.source}$`, "i");
  const sensitiveKey = new RegExp(`^policy$|(?:^|[-_.])${sensitiveName.source}(?:$|[-_.])`, "i");
  const opaque = (value) =>
    /(?:^|\.)eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+/.test(value) ||
    /^[A-Za-z0-9_~+=/-]{48,}$/.test(value);
  const bytesOf = (value) => encoder.encode(value).length;

  function decodeForInspection(value) {
    let result = value;
    for (let i = 0; i < 2 && /%[\da-f]{2}/i.test(result); i++) result = decodeURIComponent(result);
    return result;
  }

  function dangerousPart(value) {
    return opaque(value) || /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(value) ||
      /(?:^|[?&#;])policy=/i.test(value) ||
      /(?:^|[?&;/\s"'])(?:token|(?:access|refresh|auth|id)[-_]?token|secret|(?:client|api)[-_]?secret|password|passwd|authorization|credential|signature|sig|session[-_]?id|session|jwt|api[-_]?key|access[-_]?key|private[-_]?key|secret[-_]?key|code|state|key|sid)["']?\s*[:=]/i
        .test(value) ||
      /-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i.test(
        value,
      ) ||
      /\b(?:gh[pousr]_|sk-(?:proj-)?|sk_(?:live|test)_|xox[baprs]-|AIza)[A-Za-z0-9_-]{16,}\b/.test(
        value,
      ) ||
      /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:$|[^A-Za-z0-9_-])/
        .test(value);
  }

  function escapeMarkdown(value) {
    // 先转义 HTML，再转义 Markdown 标点，避免正文或标题形成链接、图片和标签。
    const escaped = value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/[\\`*_{}\[\]()#+.!|~\-]/g, "\\$&");
    let result = "", start = 0;
    for (let i = 0; i < escaped.length; i++) {
      const unit = escaped.charCodeAt(i);
      if ((unit < 32 && unit !== 9 && unit !== 10 && unit !== 13) || unit === 127) {
        result += escaped.slice(start, i) + `&#${unit};`;
        start = i + 1;
      }
    }
    return result + escaped.slice(start);
  }

  function hasControlOrSpace(value) {
    for (const char of value) {
      const point = char.codePointAt(0);
      if (point <= 32 || point === 127) return true;
    }
    return false;
  }

  function validHost(host) {
    if (
      typeof host !== "string" || !host || host.length > 255 ||
      hasControlOrSpace(host) || /[@/?#\\]/.test(host)
    ) {
      return "";
    }
    for (const protocol of ["http", "https"]) {
      try {
        const parsed = new URL(`${protocol}://${host}/`);
        if (
          parsed.host === host && !parsed.username && !parsed.password && parsed.pathname === "/"
        ) {
          return host;
        }
      } catch (_) { /* 另一种协议可能保留其默认端口。 */ }
    }
    return "";
  }

  function source(rawTitle, rawUrl) {
    if (
      typeof rawUrl !== "string" || !/^https?:\/\//i.test(rawUrl) ||
      rawUrl.length > MAX_SOURCE_BYTES || hasControlOrSpace(rawUrl) ||
      bytesOf(rawUrl) > MAX_SOURCE_BYTES
    ) {
      return { url: "", title: "", host: "", omitted: "invalidUrl", changed: false };
    }
    let url;
    try {
      url = new URL(rawUrl);
    } catch (_) {
      return { url: "", title: "", host: "", omitted: "invalidUrl", changed: false };
    }
    if (!/^(?:http|https):$/.test(url.protocol) || !url.hostname) {
      return { url: "", title: "", host: "", omitted: "invalidUrl", changed: false };
    }
    const safeHost = url.host;
    let changed = false;
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
      changed = true;
    }
    for (const [key, value] of [...url.searchParams]) {
      let inspectedKey, inspectedValue;
      try {
        inspectedKey = decodeForInspection(key);
        inspectedValue = decodeForInspection(value);
      } catch (_) {
        inspectedKey = null;
        inspectedValue = null;
      }
      if (
        inspectedKey === null || inspectedValue === null || sensitiveKey.test(inspectedKey) ||
        opaque(inspectedValue) || dangerousPart(inspectedValue) || /%[\da-f]{2}/i.test(inspectedKey)
      ) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    if (url.hash) {
      let fragment;
      try {
        fragment = decodeForInspection(url.hash.slice(1));
      } catch (_) {
        fragment = null;
      }
      const pieces = fragment?.split(/[?&;#/]/) || [];
      if (
        fragment === null || dangerousPart(fragment) || /%[\da-f]{2}/i.test(fragment) ||
        pieces.some((piece, index) => {
          if (index > 0 && piece && sensitiveSegment.test(pieces[index - 1])) return true;
          const equal = piece.indexOf("=");
          return equal >= 0 &&
            (sensitiveKey.test(piece.slice(0, equal)) || opaque(piece.slice(equal + 1)));
        })
      ) {
        url.hash = "";
        changed = true;
      }
    }
    let path;
    try {
      path = /%(?![\da-f]{2})/i.test(url.pathname) ? null : decodeForInspection(url.pathname);
    } catch (_) {
      path = null;
    }
    const parts = path?.split(/[/?#]/) || [];
    const unsafePath = path === null || /%[\da-f]{2}/i.test(path) || dangerousPart(path) ||
      parts.some((part, index) =>
        opaque(part) || (index > 0 && sensitiveSegment.test(parts[index - 1]) && Boolean(part))
      );

    let title = typeof rawTitle === "string" && rawTitle.length <= MAX_SOURCE_BYTES &&
        bytesOf(rawTitle) <= MAX_SOURCE_BYTES
      ? rawTitle.replace(/[\r\n\t]+/g, " ").trim()
      : "";
    let inspectedTitle = title;
    try {
      inspectedTitle = decodeForInspection(title);
    } catch (_) {
      title = "";
    }
    // 一旦来源删掉任意隐私字段，标题可能只重复其中一部分，统一回退主机名。
    if (!title || changed || dangerousPart(inspectedTitle)) {
      title = safeHost;
    }
    if (unsafePath) {
      return { url: "", title: safeHost, host: safeHost, omitted: "unsafePath", changed: true };
    }
    return { url: url.href, title, host: safeHost, omitted: null, changed };
  }

  function markdownTarget(url) {
    // URL 只在最终输出时转义一次，不能让括号、反斜杠或实体逃出目标。
    return url.replace(
      /[()<>\\\s]/g,
      (char) => char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char),
    ).replace(/&/g, "&amp;");
  }

  function create(raw, input = {}) {
    if (typeof raw !== "string") throw new TypeError("INVALID_INPUT");
    if (raw.length > MAX_INPUT_BYTES || bytesOf(raw) > MAX_INPUT_BYTES) {
      return { text: "", omitted: "inputLimit" };
    }
    if (!input || typeof input !== "object") input = {};
    let info = source(input.title, input.url);
    if (!input.url && input.omitted === "unsafePath") {
      const host = validHost(input.host);
      // 不信任空网址旁的任意标题；仅允许安全来源的规范主机名作为纯文本。
      if (host) info = { url: "", title: host, host, omitted: "unsafePath", changed: true };
    }
    const lines = raw.split(/\r\n|\r|\n/).map((line) => line ? `> ${escapeMarkdown(line)}` : ">");
    if (info.title) {
      lines.push(
        ">",
        info.url
          ? `> — [${escapeMarkdown(info.title)}](${markdownTarget(info.url)})`
          : `> — ${escapeMarkdown(info.title)}`,
      );
    }
    const text = lines.join("\n");
    if (bytesOf(text) > MAX_OUTPUT_BYTES) return { text: "", omitted: "outputLimit" };
    return { text, omitted: info.omitted };
  }

  globalThis.BrowserToolboxSelectionQuote = Object.freeze({
    create,
    cleanSource: source,
    escapeMarkdown,
    MAX_INPUT_BYTES,
    MAX_OUTPUT_BYTES,
  });
})();
