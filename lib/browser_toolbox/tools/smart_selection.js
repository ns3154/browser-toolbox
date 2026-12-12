// SPDX-License-Identifier: GPL-3.0-or-later
// 智能划词只识别完整输入；转换器、页面和用户动作由调用方单独授权。
(function () {
  const MAX_INPUT_BYTES = 64 * 1024;
  const MAX_RECOGNITION_BYTES = 4 * 1024;
  const MAX_OUTPUT_BYTES = 16 * 1024;
  const MAX_JSON_DEPTH = 32;
  const MAX_JSON_NODES = 2048;
  const MAX_LOCAL_QUERY_POINTS = 512;
  const MAX_LOCAL_QUERY_BYTES = 2048;
  const MAX_AUTO_QUERY_POINTS = 128;
  const MAX_AUTO_QUERY_BYTES = 512;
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

  function containsSecret(raw) {
    return /-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----/i.test(raw) ||
      /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/.test(raw) ||
      /\b(?:gh[pousr]_|sk-(?:proj-)?|sk_(?:live|test)_|xox[baprs]-|AIza)[A-Za-z0-9_-]{16,}\b/.test(
        raw,
      ) ||
      /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:$|[^A-Za-z0-9_-])/
        .test(raw) ||
      /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i.test(raw) ||
      /(?:^|[^A-Za-z0-9_])(?:api[_-]?key|(?:access|refresh|auth|id)[_-]?token|(?:client|api)[_-]?secret|private[_-]?key|secret[_-]?key|session[_-]?id|token|secret|password|passwd|authorization|credential|signature|sig|session|jwt)["']?\s*[:=]\s*["']?[^\s"'&,}]{3,}/i
        .test(raw);
  }

  function isSensitive(raw) {
    return checkSensitive(raw, 0);
  }

  function checkSensitive(raw, depth) {
    if (typeof raw !== "string") return true;
    // 无法完整检查的内容宁可降级，不能把前缀当成全部内容。
    if (raw.length > MAX_INPUT_BYTES) return true;
    let inspected = raw;
    for (let i = 0; i <= 2; i++) {
      if (containsSecret(inspected)) return true;
      if (
        i === 2 || inspected.length > MAX_RECOGNITION_BYTES ||
        !/%[\da-f]{2}/i.test(inspected)
      ) break;
      try {
        inspected = decodeURIComponent(inspected);
      } catch (_) {
        break;
      }
    }
    const value = raw.trim();
    // 明确的凭据经过 Base64 包装后也应降级；普通长文本不会因为长度被判成密钥。
    if (
      depth < 2 && value.length <= MAX_RECOGNITION_BYTES &&
      bytesOf(value) <= MAX_RECOGNITION_BYTES &&
      /\\u/i.test(value) &&
      /^(?:[^\\]|\\u[\da-f]{4}|\\u\{[\da-f]{1,6}\})+$/i.test(value)
    ) {
      try {
        const decoded = value.replace(
          /\\u([\da-f]{4})|\\u\{([\da-f]{1,6})\}/gi,
          (_whole, unit, point) =>
            unit
              ? String.fromCharCode(Number.parseInt(unit, 16))
              : String.fromCodePoint(Number.parseInt(point, 16)),
        );
        if (!hasUnpairedSurrogate(decoded) && checkSensitive(decoded, depth + 1)) return true;
      } catch (_) { /* 无效转义不触发展开。 */ }
    }
    if (
      depth < 2 && value.length >= 4 && value.length <= MAX_RECOGNITION_BYTES &&
      value.length % 4 === 0 &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/.test(value)
    ) {
      try {
        const binary = atob(value);
        if (btoa(binary) === value) {
          const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            Uint8Array.from(binary, (char) => char.charCodeAt(0)),
          );
          if (checkSensitive(decoded, depth + 1)) return true;
        }
      } catch (_) { /* 二进制或非完整编码继续按原文检查。 */ }
    }
    if (!/^https?:\/\//i.test(value) || /\s/.test(value)) return false;
    try {
      const url = new URL(value);
      if (url.username || url.password) return true;
      for (const [key, parameter] of url.searchParams) {
        const name = /%[\da-f]{2}/i.test(key) ? decodeURIComponent(key) : key;
        if (sensitiveKey.test(name) || opaque(parameter)) return true;
      }
      let fragment = url.hash.slice(1);
      let path = url.pathname;
      for (let i = 0; i < 2; i++) {
        if (/%[\da-f]{2}/i.test(fragment)) fragment = decodeURIComponent(fragment);
        if (/%[\da-f]{2}/i.test(path)) path = decodeURIComponent(path);
      }
      if (
        fragment && (opaque(fragment) || fragment.split(/[?&;#/]/).some((part, index, parts) => {
          if (index > 0 && part && sensitiveSegment.test(parts[index - 1])) return true;
          const equal = part.indexOf("=");
          return equal >= 0 &&
            (sensitiveKey.test(part.slice(0, equal)) || opaque(part.slice(equal + 1)));
        }))
      ) return true;
      return path.split(/[/?#]/).some((part, index, parts) =>
        opaque(part) || (index > 0 && sensitiveSegment.test(parts[index - 1]) && Boolean(part))
      );
    } catch (_) {
      // 网址格式不完整时不提供外部分享，避免把无法核对的内容当作安全地址。
      return true;
    }
  }

  function countText(raw) {
    let count = 0;
    let unit = "grapheme";
    try {
      if (typeof Intl.Segmenter !== "function") throw new Error("unavailable");
      for (
        const _segment of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(raw)
      ) count++;
    } catch (_) {
      unit = "codePoint";
      count = Array.from(raw).length;
    }
    return { count, unit, lines: raw === "" ? 0 : raw.split(/\r\n|\r|\n/).length };
  }

  function hasUnpairedSurrogate(value) {
    for (let i = 0; i < value.length; i++) {
      const unit = value.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(++i);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    }
    return false;
  }

  // 只决定交接方式；查询始终使用原选区去首尾空白的副本，不采用识别或解码结果。
  function classifyLocalSearch(raw) {
    if (
      typeof raw !== "string" || raw.length > MAX_INPUT_BYTES || hasUnpairedSurrogate(raw) ||
      isSensitive(raw)
    ) return { mode: "blocked" };
    const query = raw.trim();
    const points = Array.from(query).length;
    const bytes = bytesOf(query);
    if (
      !points || points > MAX_LOCAL_QUERY_POINTS || bytes > MAX_LOCAL_QUERY_BYTES ||
      isSensitive(query)
    ) {
      return { mode: "blocked" };
    }
    const errorCode =
      /^(?:(?:(?:HTTP|ERROR|ERR)[\s:_-]*)?\d{3}|\[\s*(?:(?:HTTP|ERROR|ERR)[\s:_-]*)?\d{3}\s*\])$/i
        .test(query) ||
      /^(?:ERR(?:OR)?[_-])[A-Z0-9_-]{1,80}$/i.test(query);
    const structured = !errorCode && (/[\[\]{}<>]/.test(query) ||
      /^["']?[\w.-]+["']?\s*=\s*\S/.test(query) ||
      /^["']?[\w.-]+["']?\s*:\s*(?:[\[{"']|\S+\s*[,;}])/.test(query));
    const ambiguous = /\\|%(?:[\da-z]{1,2}|$)/i.test(query) ||
      !errorCode && /^[A-Za-z][A-Za-z\d+.-]*:/.test(query) ||
      /^(?:[A-Za-z][A-Za-z\d+.-]*:\/\/|www\.|[\w.-]+\.[a-z]{2,}(?:[/?#:]|$))/i.test(query) ||
      query.length >= 8 &&
        /^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)$/.test(query) ||
      query.length >= 16 && /^(?:[A-Za-z\d+/]{4})+$/.test(query);
    const confirm = points > MAX_AUTO_QUERY_POINTS || bytes > MAX_AUTO_QUERY_BYTES ||
      /[\t\r\n\u2028\u2029]/u.test(raw) || !readable(raw) || structured || ambiguous;
    return { mode: confirm ? "confirm" : "auto", query };
  }

  function readable(value) {
    for (const char of value) {
      const point = char.codePointAt(0);
      if (
        (point < 32 && point !== 9 && point !== 10 && point !== 13) ||
        (point >= 127 && point <= 159) || point === 0xfffd
      ) return false;
    }
    return true;
  }

  function utcFromParts(parts) {
    const date = new Date(0);
    date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
    date.setUTCHours(parts.hour, parts.minute, parts.second, parts.millisecond);
    return date.getTime();
  }

  function parseDate(value) {
    const match =
      /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/i
        .exec(value);
    if (!match) return null;
    const parts = {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] || 0),
      minute: Number(match[5] || 0),
      second: Number(match[6] || 0),
      millisecond: Number((match[7] || "").padEnd(3, "0")),
    };
    if (
      parts.year < 1 || parts.month < 1 || parts.month > 12 || parts.day < 1 ||
      parts.hour > 23 || parts.minute > 59 || parts.second > 59
    ) return null;
    const date = new Date(utcFromParts(parts));
    if (
      date.getUTCFullYear() !== parts.year || date.getUTCMonth() + 1 !== parts.month ||
      date.getUTCDate() !== parts.day
    ) return null;
    const zone = match[8] || "";
    if (zone && zone.toUpperCase() !== "Z") {
      const hours = Number(zone.slice(1, 3)), minutes = Number(zone.slice(4, 6));
      if (hours > 23 || minutes > 59) return null;
    }
    // RFC 3339 的 -00:00 表示偏移未知，不能按 UTC 猜测。
    return { parts, zone: zone === "-00:00" ? "" : zone };
  }

  function zonedParts(formatter, milliseconds) {
    const fields = Object.fromEntries(
      formatter.formatToParts(milliseconds).map(({ type, value }) => [type, value]),
    );
    return {
      year: Number(fields.year),
      month: Number(fields.month),
      day: Number(fields.day),
      hour: Number(fields.hour),
      minute: Number(fields.minute),
      second: Number(fields.second),
      millisecond: ((milliseconds % 1000) + 1000) % 1000,
    };
  }

  function resolveZone(parts, timeZone) {
    let formatter;
    try {
      formatter = new Intl.DateTimeFormat("en-CA-u-ca-gregory-nu-latn", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
    } catch (_) {
      return { status: "invalidTime" };
    }
    const wanted = utcFromParts(parts);
    const offsets = new Set();
    // 在目标日期前后取样各可能偏移，再反向验证，能区分跳过与重复的墙上时间。
    for (let hours = -48; hours <= 48; hours += 6) {
      const sample = wanted + hours * 3600000;
      const local = zonedParts(formatter, sample);
      offsets.add(utcFromParts(local) - sample);
    }
    const matches = [];
    for (const offset of offsets) {
      const instant = wanted - offset;
      const actual = zonedParts(formatter, instant);
      if (Object.keys(parts).every((key) => actual[key] === parts[key])) matches.push(instant);
    }
    if (matches.length === 0) return { status: "invalidTime" };
    if (matches.length > 1) return { status: "ambiguousTime" };
    return { status: "ok", milliseconds: matches[0] };
  }

  function localResult(milliseconds) {
    const tool = globalThis.BrowserToolboxTimeTool;
    const local = tool.formatLocalDate(milliseconds);
    const date = new Date(milliseconds);
    // 历史时区偏移可能包含秒，getTimezoneOffset 只给整分钟。
    const offset = (utcFromParts({
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      second: date.getSeconds(),
      millisecond: date.getMilliseconds(),
    }) - milliseconds) / 1000;
    const sign = offset < 0 ? "-" : "+";
    const amount = Math.abs(offset);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
    const seconds = amount % 60 ? `:${String(amount % 60).padStart(2, "0")}` : "";
    const text = `${local} UTC${sign}${String(Math.floor(amount / 3600)).padStart(2, "0")}:${
      String(Math.floor(amount / 60) % 60).padStart(2, "0")
    }${seconds} (${zone})`;
    let utc;
    try {
      utc = tool.run(String(milliseconds), { mode: "unixMillisecondsToIso" }).output;
    } catch (_) {
      // 现有转换器另设了较窄限幅；完整毫秒整数仍可由 Date 无损表示。
      utc = new Date(milliseconds).toISOString();
    }
    return [
      { id: "localTime", labelKey: "smartSelectionResultLocalTime", value: text },
      { id: "utc", labelKey: "smartSelectionResultUtc", value: utc },
    ];
  }

  function stripJsonWhitespace(source) {
    let output = "", inString = false, escaped = false;
    for (const char of source) {
      if (inString) {
        output += char;
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
        output += char;
      } else if (!" \r\n\t".includes(char)) output += char;
    }
    return output;
  }

  function depthWithinBudget(source) {
    let depth = 0, inString = false, escaped = false;
    for (const char of source) {
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === "{" || char === "[") {
        if (++depth > MAX_JSON_DEPTH) return false;
      } else if (char === "}" || char === "]") depth--;
    }
    return true;
  }

  function result(id, labelKey, value) {
    return { id, labelKey, value };
  }

  async function analyze(raw, options = {}) {
    if (typeof raw !== "string") throw new TypeError("INVALID_INPUT");
    // UTF-8 字节数不会小于 UTF-16 代码单元数，先拒绝明显超限的输入。
    const bytes = raw.length > MAX_INPUT_BYTES ? null : bytesOf(raw);
    const base = {
      kind: "text",
      sensitive: false,
      results: [],
      toolIds: [],
      stats: null,
      bytes,
      status: "ok",
    };
    if (bytes === null || bytes > MAX_INPUT_BYTES) {
      return { ...base, sensitive: true, status: "tooLarge" };
    }
    base.stats = countText(raw);
    base.sensitive = isSensitive(raw);
    if (base.sensitive) return base;
    const value = raw.trim();
    if (!value) return base;
    const looksJson = value.startsWith("{") || value.startsWith("[");
    const looksTime = /^\d{10}$|^\d{13}$|^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/i.test(value);
    const looksCodec = /%[\da-f]{2}|\\u[\da-f{]/i.test(value);
    if (bytes > MAX_RECOGNITION_BYTES) {
      // 这里只识别完整字符形态，不解码超出即时预算的 Base64。
      const looksBase64 = value.length % 4 === 0 &&
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/.test(
          value,
        );
      base.toolIds = looksJson
        ? ["json.format"]
        : looksTime
        ? ["time.convert"]
        : looksCodec || looksBase64
        ? ["codec.transform"]
        : [];
      base.status = "recognitionLimit";
      return base;
    }
    const time = globalThis.BrowserToolboxTimeTool;
    const codec = globalThis.BrowserToolboxCodecTool;
    const formatter = globalThis.BrowserToolboxDocumentFormatters;

    if (looksJson) {
      base.toolIds = ["json.format"];
      if (!depthWithinBudget(value)) return { ...base, status: "recognitionLimit" };
      try {
        JSON.parse(value);
      } catch (_) {
        return base;
      }
      base.kind = "json";
      if (!formatter) return { ...base, status: "unavailable" };
      try {
        const parsed = formatter.parseJsonDocument(value, {
          maxDepth: MAX_JSON_DEPTH,
          maxNodes: MAX_JSON_NODES,
        });
        if (parsed.root.kind !== "object" && parsed.root.kind !== "array") return base;
        const compact = formatter.renderJsonNode(parsed.root, 0, {
          indent: "  ",
          sortOrder: "original",
          compact: true,
        });
        const formatted = formatter.renderJsonNode(parsed.root, 0, {
          indent: "  ",
          sortOrder: "original",
          compact: false,
        });
        if (compact !== stripJsonWhitespace(value) || stripJsonWhitespace(formatted) !== compact) {
          return base;
        }
        if (bytesOf(compact) > MAX_OUTPUT_BYTES || bytesOf(formatted) > MAX_OUTPUT_BYTES) {
          return { ...base, status: "outputLimit" };
        }
        base.results = [
          result("jsonFormatted", "smartSelectionResultJsonFormatted", formatted),
          result("jsonCompact", "smartSelectionResultJsonCompact", compact),
        ];
      } catch (error) {
        if (error?.exceededBudget) base.status = "recognitionLimit";
      }
      return base;
    }
    if (/^\d{10}$|^\d{13}$/.test(value)) {
      base.kind = "timestamp";
      base.toolIds = ["time.convert"];
      if (!time) return { ...base, status: "unavailable" };
      try {
        const mode = value.length === 10 ? "unixSecondsToIso" : "unixMillisecondsToIso";
        let milliseconds;
        try {
          milliseconds = time.run(value, { mode }).metadata.milliseconds;
        } catch (_) {
          // 10/13 位整数均小于安全整数上限，适配转换器的额外限幅。
          milliseconds = Number(value) * (value.length === 10 ? 1000 : 1);
        }
        base.results = localResult(milliseconds);
        base.unit = value.length === 10 ? "seconds" : "milliseconds";
      } catch (_) {
        return { ...base, kind: "text" };
      }
      return base;
    }
    const date = parseDate(value);
    if (date) {
      base.kind = "date";
      base.toolIds = ["time.convert"];
      if (!date.zone && !options.timeZone) return { ...base, status: "needsTimeZone" };
      let resolved;
      if (date.zone) {
        let offset = 0;
        if (date.zone.toUpperCase() !== "Z") {
          offset = (Number(date.zone.slice(1, 3)) * 60 + Number(date.zone.slice(4, 6))) *
            (date.zone[0] === "-" ? -1 : 1);
        }
        resolved = { status: "ok", milliseconds: utcFromParts(date.parts) - offset * 60000 };
      } else {
        resolved = resolveZone(date.parts, options.timeZone);
      }
      if (resolved.status !== "ok") return { ...base, status: resolved.status };
      if (!time) return { ...base, status: "unavailable" };
      try {
        base.results = localResult(resolved.milliseconds);
      } catch (_) {
        base.status = "invalidTime";
      }
      return base;
    }
    // 混合编码可能有多种解释，不能只解开其中一层。
    if (value.includes("%") && /\\u/i.test(value)) {
      base.toolIds = ["codec.transform"];
      return base;
    }
    if (/^https?:\/\/\S+$/i.test(value)) {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return base;
        base.kind = "url";
        if (/%[\da-f]{2}/i.test(value)) {
          base.toolIds = ["codec.transform"];
          if (options.confirmUrlDecode === true && codec) {
            const decoded = await codec.run(value, { mode: "urlDecode" });
            if (isSensitive(decoded.output)) {
              return { ...base, sensitive: true, results: [], toolIds: [] };
            }
            if (bytesOf(decoded.output) <= MAX_OUTPUT_BYTES) {
              base.results = [result("decoded", "smartSelectionResultDecoded", decoded.output)];
            } else base.status = "outputLimit";
          }
        }
        return base;
      } catch (_) {
        return base;
      }
    }
    if (/%[\da-f]{2}/i.test(value)) {
      base.toolIds = ["codec.transform"];
      if (!codec) return { ...base, status: "unavailable" };
      try {
        const decoded = await codec.run(value, { mode: "urlDecode" });
        if (isSensitive(decoded.output)) {
          return { ...base, sensitive: true, results: [], toolIds: [] };
        }
        if (bytesOf(decoded.output) > MAX_OUTPUT_BYTES) return { ...base, status: "outputLimit" };
        base.kind = "percent";
        base.results = [result("decoded", "smartSelectionResultDecoded", decoded.output)];
      } catch (_) { /* 转义残缺时保留原文。 */ }
      return base;
    }
    if (/\\u/i.test(value)) {
      base.toolIds = ["codec.transform"];
      if (!codec) return { ...base, status: "unavailable" };
      if (!/^(?:[^\\]|\\u[\da-f]{4}|\\u\{[\da-f]{1,6}\})+$/i.test(value)) return base;
      try {
        const decoded = await codec.run(value, { mode: "unicodeEscapeDecode" });
        if (hasUnpairedSurrogate(decoded.output)) return base;
        if (isSensitive(decoded.output)) {
          return { ...base, sensitive: true, results: [], toolIds: [] };
        }
        if (bytesOf(decoded.output) > MAX_OUTPUT_BYTES) return { ...base, status: "outputLimit" };
        base.kind = "unicode";
        base.results = [result("decoded", "smartSelectionResultDecoded", decoded.output)];
      } catch (_) { /* 不对非法转义做局部替换。 */ }
      return base;
    }
    if (
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/.test(value)
    ) {
      if (!codec) return base;
      try {
        const decoded = await codec.run(value, { mode: "base64Decode" });
        if (
          codec.encodeBase64(decoded.output) !== value ||
          !readable(decoded.output) ||
          hasUnpairedSurrogate(decoded.output) || !/\S/u.test(decoded.output)
        ) return base;
        if (isSensitive(decoded.output)) return { ...base, sensitive: true };
        base.kind = "base64";
        base.toolIds = ["codec.transform"];
        if (options.confirmBase64 === true) {
          if (bytesOf(decoded.output) > MAX_OUTPUT_BYTES) return { ...base, status: "outputLimit" };
          base.results = [result("decoded", "smartSelectionResultDecoded", decoded.output)];
        }
      } catch (_) { /* 二进制、无效 UTF-8 或残缺 Base64 均保留原文。 */ }
    }
    return base;
  }

  globalThis.BrowserToolboxSmartSelectionCore = Object.freeze({
    analyze,
    isSensitive,
    classifyLocalSearch,
    MAX_INPUT_BYTES,
    MAX_RECOGNITION_BYTES,
    MAX_OUTPUT_BYTES,
    MAX_JSON_DEPTH,
    MAX_JSON_NODES,
    MAX_LOCAL_QUERY_POINTS,
    MAX_LOCAL_QUERY_BYTES,
  });
})();
