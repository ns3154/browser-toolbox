// 原始文档格式化器：只处理明确识别的顶层文本文档，所有展示结果由调用方以文本节点渲染。
(function () {
  const AUTO_MAX_BYTES = 5 * 1024 * 1024;
  const CONFIRM_MAX_BYTES = 10 * 1024 * 1024;
  const MAX_JSON_DEPTH = 96;
  const MAX_JSON_NODES = 200000;
  const MAX_JSON_TOKEN_BYTES = 2 * 1024 * 1024;
  const MAX_JSON_STRING_BYTES = 2 * 1024 * 1024;
  const MAX_MARKUP_DEPTH = 96;
  const MAX_CODE_DEPTH = 96;
  const MAX_FOLD_NODES = 4000;
  const DEFAULT_TIME_BUDGET_MS = 1200;
  const MIME_TYPES = Object.freeze({
    "application/json": "json",
    "text/json": "json",
    "application/xml": "xml",
    "text/xml": "xml",
    "text/css": "css",
    "text/javascript": "javascript",
    "application/javascript": "javascript",
    "application/x-javascript": "javascript",
    "application/ecmascript": "javascript",
    "text/ecmascript": "javascript",
    "application/x-ecmascript": "javascript",
    "text/x-java-source": "java",
    "text/x-java": "java",
  });
  const EXTENSIONS = Object.freeze({
    json: "json",
    xml: "xml",
    xhtml: "xml",
    css: "css",
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    java: "java",
  });

  class FormatterBudgetError extends Error {
    constructor(message) {
      super(message);
      this.name = "FormatterBudgetError";
    }
  }

  function byteLength(value) {
    return new TextEncoder().encode(String(value)).byteLength;
  }

  function documentSizeLimits(kind, configuredAutoBytes = AUTO_MAX_BYTES) {
    const maxBytes = kind === "json" ? MAX_JSON_TOKEN_BYTES : CONFIRM_MAX_BYTES;
    const threshold = Number.isInteger(configuredAutoBytes) ? configuredAutoBytes : AUTO_MAX_BYTES;
    return { autoBytes: Math.max(0, Math.min(threshold, AUTO_MAX_BYTES, maxBytes)), maxBytes };
  }

  function formatLimitBytes(bytes, locale) {
    const mebibytes = bytes / (1024 * 1024);
    return mebibytes > 0 && Number.isInteger(mebibytes)
      ? `${mebibytes} MiB`
      : bytes.toLocaleString(locale?.replaceAll("_", "-"), { style: "unit", unit: "byte" });
  }

  function createBudget({ timeBudgetMs = DEFAULT_TIME_BUDGET_MS, maxNodes = MAX_JSON_NODES } = {}) {
    const started = globalThis.performance?.now?.() ?? Date.now();
    const deadline = started + timeBudgetMs;
    let nodes = 0;
    return {
      check() {
        if ((globalThis.performance?.now?.() ?? Date.now()) > deadline) {
          throw new FormatterBudgetError("格式化超过时间预算。");
        }
      },
      node() {
        nodes++;
        if (nodes > maxNodes) throw new FormatterBudgetError("格式化节点数超过预算。");
        if ((nodes & 1023) === 0) this.check();
      },
      get nodes() {
        return nodes;
      },
    };
  }

  function extensionFromUrl(url) {
    try {
      const pathname = new URL(url || "", "browser-toolbox://local/").pathname;
      const match = pathname.match(/\.([a-z0-9]+)$/i);
      return match?.[1]?.toLowerCase() || "";
    } catch (_) {
      return "";
    }
  }

  function detectDocument({ contentType = "", url = "", source } = {}) {
    const mime = String(contentType).split(";", 1)[0].trim().toLowerCase();
    if (mime === "text/html" || mime === "application/xhtml+xml") return null;
    if (MIME_TYPES[mime]) return MIME_TYPES[mime];
    if (/^application\/[^;]+\+json$/.test(mime)) return "json";
    if (/^application\/[^;]+\+xml$/.test(mime)) return "xml";
    const extension = extensionFromUrl(url);
    if (!EXTENSIONS[extension]) return null;
    if (mime && mime !== "text/plain") {
      return null;
    }
    const kind = EXTENSIONS[extension];
    if (source == null) return kind;
    try {
      if (kind === "json") parseJsonDocument(source);
      else if (kind === "xml") formatXmlDocument(source);
      else validateCodeSource(source, kind);
      return kind;
    } catch (_) {
      return null;
    }
  }

  function assertStringSource(source) {
    if (typeof source !== "string") throw new Error("原始文档必须是字符串。");
    return source;
  }

  function readJsonString(source, start, budget, limit) {
    let index = start + 1;
    let escaped = false;
    while (index < source.length) {
      if (limit === MAX_JSON_STRING_BYTES || (index & 1023) === 0) budget.check();
      if (index - start > limit) throw new FormatterBudgetError("JSON 字符串超过预算。");
      const char = source[index];
      if (char === "\n" || char === "\r") {
        throw Object.assign(new Error("JSON 字符串不能包含未转义换行。"), { offset: index });
      }
      if (escaped) {
        if (
          (char === "u" && !/^[0-9a-f]{4}$/i.test(source.slice(index + 1, index + 5))) ||
          (char !== "u" && !'"\\/bfnrt'.includes(char))
        ) {
          throw Object.assign(new Error("JSON 字符串转义无效。"), { offset: index });
        }
        escaped = false;
        index++;
        continue;
      }
      if (char.charCodeAt(0) < 32) {
        throw Object.assign(new Error("JSON 字符串不能包含未转义的控制字符。"), { offset: index });
      }
      if (char === "\\") {
        escaped = true;
        index++;
        continue;
      }
      if (char === '"') return index + 1;
      index++;
    }
    throw Object.assign(new Error("JSON 字符串未闭合。"), { offset: index });
  }

  function readSingleQuotedJsonString(source, start, budget) {
    let index = start + 1;
    let escaped = false;
    let body = "";
    while (index < source.length) {
      budget.check();
      if (index - start > MAX_JSON_STRING_BYTES) throw new FormatterBudgetError("JSON 字符串超过预算。");
      const char = source[index];
      if (char === "\n" || char === "\r") {
        throw Object.assign(new Error("JSON 字符串不能包含未转义换行。"), { offset: index });
      }
      if (escaped) {
        if (char === "u") {
          const hex = source.slice(index + 1, index + 5);
          if (!/^[0-9a-f]{4}$/i.test(hex)) {
            throw Object.assign(new Error("JSON 字符串转义无效。"), { offset: index });
          }
          body += "\\u" + hex;
          escaped = false;
          index += 5;
          continue;
        }
        if (char === "'") {
          body += "'";
        } else if ('"\\/bfnrt'.includes(char)) {
          body += "\\" + char;
        } else {
          throw Object.assign(new Error("JSON 字符串转义无效。"), { offset: index });
        }
        escaped = false;
        index++;
        continue;
      }
      if (char.charCodeAt(0) < 32) {
        throw Object.assign(new Error("JSON 字符串不能包含未转义的控制字符。"), { offset: index });
      }
      if (char === "\\") {
        escaped = true;
        index++;
        continue;
      }
      if (char === "'") return { end: index + 1, raw: `"${body}"` };
      body += char === '"' ? '\\"' : char;
      index++;
    }
    throw Object.assign(new Error("JSON 字符串未闭合。"), { offset: index });
  }

  function parseJsonDocument(source, options = {}) {
    return parseBoundedJson(source, options, MAX_JSON_TOKEN_BYTES, MAX_JSON_STRING_BYTES);
  }

  // 只给工作台 06–08 的严格入口。固定上限，不透传宽松语法、深度、时间或节点选项。
  function parseStudioJsonDocument(source) {
    return parseBoundedJson(source, Object.create(null), CONFIRM_MAX_BYTES, CONFIRM_MAX_BYTES);
  }

  // 大字符串按码点计数，不为每个字符分配数组槽位。
  function countCodePoints(value) {
    let count = 0;
    for (let i = 0; i < value.length; i++, count++) {
      if (value.codePointAt(i) > 0xffff) i++;
    }
    return count;
  }

  function parseBoundedJson(source, options, maxBytes, stringLimit) {
    source = assertStringSource(source);
    if (source.length > maxBytes || byteLength(source) > maxBytes) {
      throw new FormatterBudgetError("JSON token 总大小超过预算。");
    }
    const started = globalThis.performance?.now?.() ?? Date.now();
    const budget = createBudget(options);
    let index = 0;
    let stringCount = 0;
    let numberCount = 0;
    let keyCount = 0;
    let duplicateKeyCount = 0;
    let booleanCount = 0;
    let nullCount = 0;
    let unsafeNumberCount = 0;
    let stringCharacters = 0;
    let objectCount = 0;
    let arrayCount = 0;
    let maxDepth = 0;
    let normalizedInput = false;
    const duplicateKeyPositions = [];
    const unquotedKeyPattern = /[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*/uy;

    const skipWhitespace = () => {
      while (index < source.length) {
        if (" \t\r\n".includes(source[index])) {
          index++;
        } else if (
          options.allowLineContinuations && source[index] === "\\" &&
          (source[index + 1] === "\n" || source[index + 1] === "\r")
        ) {
          index += source[index + 1] === "\r" && source[index + 2] === "\n" ? 3 : 2;
          normalizedInput = true;
        } else if (options.allowComments && source[index] === "/" && source[index + 1] === "/") {
          index += 2;
          while (index < source.length && source[index] !== "\n" && source[index] !== "\r") {
            budget.check();
            index++;
          }
          normalizedInput = true;
        } else if (options.allowComments && source[index] === "/" && source[index + 1] === "*") {
          const commentStart = index;
          index += 2;
          let closed = false;
          while (index < source.length) {
            budget.check();
            if (source[index] === "*" && source[index + 1] === "/") {
              index += 2;
              closed = true;
              break;
            }
            index++;
          }
          if (!closed) {
            throw Object.assign(new Error("JSON 块注释未闭合。"), { offset: commentStart });
          }
          normalizedInput = true;
        } else {
          break;
        }
      }
    };
    const takeString = () => {
      const start = index;
      let raw;
      if (source[index] === "'" && options.allowSingleQuotedStrings) {
        const parsed = readSingleQuotedJsonString(source, index, budget);
        index = parsed.end;
        raw = parsed.raw;
        normalizedInput = true;
      } else {
        index = readJsonString(source, index, budget, stringLimit);
        raw = source.slice(start, index);
      }
      if (byteLength(raw) > stringLimit) {
        throw new FormatterBudgetError("JSON 字符串超过预算。");
      }
      stringCount++;
      try {
        stringCharacters += countCodePoints(JSON.parse(raw));
      } catch (_) {
        throw new Error("JSON 字符串转义无效。");
      }
      return { kind: "string", raw };
    };
    const takeNumber = () => {
      const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
      numberPattern.lastIndex = index;
      const match = numberPattern.exec(source);
      if (!match) throw new Error("JSON 数字无效。");
      index += match[0].length;
      numberCount++;
      if (
        /^-?(?:0|[1-9]\d*)$/.test(match[0]) &&
        !Number.isSafeInteger(Number(match[0]))
      ) unsafeNumberCount++;
      return { kind: "number", raw: match[0] };
    };
    const takeLiteral = (literal) => {
      if (!source.startsWith(literal, index)) throw new Error("JSON 字面量无效。");
      index += literal.length;
      if (literal === "true" || literal === "false") booleanCount++;
      if (literal === "null") nullCount++;
      return { kind: "literal", raw: literal };
    };

    function parseValue(depth) {
      budget.node();
      budget.check();
      if (depth > (options.maxDepth ?? MAX_JSON_DEPTH)) {
        throw new FormatterBudgetError("JSON 嵌套深度超过预算。");
      }
      maxDepth = Math.max(maxDepth, depth);
      skipWhitespace();
      const char = source[index];
      if (char === '"' || (char === "'" && options.allowSingleQuotedStrings)) return takeString();
      if (char === "-") return takeNumber();
      if (char >= "0" && char <= "9") return takeNumber();
      if (char === "t") return takeLiteral("true");
      if (char === "f") return takeLiteral("false");
      if (char === "n") return takeLiteral("null");
      if (char === "[") return parseArray(depth);
      if (char === "{") return parseObject(depth);
      throw new Error("JSON 值无效。");
    }

    function parseArray(depth) {
      arrayCount++;
      index++;
      const items = [];
      skipWhitespace();
      if (source[index] === "]") {
        index++;
        return { kind: "array", items };
      }
      while (index < source.length) {
        items.push(parseValue(depth + 1));
        skipWhitespace();
        if (source[index] === "]") {
          index++;
          return { kind: "array", items };
        }
        if (source[index] !== ",") throw new Error("JSON 数组缺少逗号。");
        index++;
        skipWhitespace();
        if (options.allowTrailingCommas && source[index] === "]") {
          index++;
          normalizedInput = true;
          return { kind: "array", items };
        }
      }
      throw new Error("JSON 数组未闭合。");
    }

    function parseObject(depth) {
      objectCount++;
      index++;
      const entries = [];
      const keys = new Set();
      skipWhitespace();
      if (source[index] === "}") {
        index++;
        return { kind: "object", entries };
      }
      while (index < source.length) {
        skipWhitespace();
        const keyOffset = index;
        let key;
        if (source[index] === '"' || (source[index] === "'" && options.allowSingleQuotedStrings)) {
          key = takeString();
        } else if (options.allowUnquotedKeys) {
          unquotedKeyPattern.lastIndex = index;
          const match = unquotedKeyPattern.exec(source);
          if (!match) throw new Error("JSON 对象键必须是字符串。");
          index += match[0].length;
          key = { kind: "string", raw: JSON.stringify(match[0]) };
          stringCount++;
          stringCharacters += Array.from(match[0]).length;
          normalizedInput = true;
        } else {
          throw new Error("JSON 对象键必须是字符串。");
        }
        let keyValue;
        try {
          keyValue = JSON.parse(key.raw);
        } catch (_) {
          throw new Error("JSON 对象键无效。");
        }
        keyCount++;
        if (keys.has(keyValue)) {
          duplicateKeyCount++;
          if (duplicateKeyPositions.length < 64) {
            duplicateKeyPositions.push({ key: keyValue, offset: keyOffset });
          }
        }
        keys.add(keyValue);
        skipWhitespace();
        if (source[index] !== ":") throw new Error("JSON 对象键值之间缺少冒号。");
        index++;
        const value = parseValue(depth + 1);
        entries.push({ key, keyValue, value });
        skipWhitespace();
        if (source[index] === "}") {
          index++;
          return { kind: "object", entries };
        }
        if (source[index] !== ",") throw new Error("JSON 对象缺少逗号。");
        index++;
        skipWhitespace();
        if (options.allowTrailingCommas && source[index] === "}") {
          index++;
          normalizedInput = true;
          return { kind: "object", entries };
        }
      }
      throw new Error("JSON 对象未闭合。");
    }

    let root;
    try {
      root = parseValue(0);
      skipWhitespace();
      if (index !== source.length) throw new Error("JSON 文档包含多余内容。");
      if (maxBytes === CONFIRM_MAX_BYTES) budget.check();
    } catch (error) {
      const offset = error.offset ?? index;
      const before = source.slice(0, offset).split(/\r\n|\r|\n/);
      const line = before.length;
      const column = before.at(-1).length + 1;
      const nearby = source.slice(Math.max(0, offset - 24), Math.min(source.length, offset + 24))
        .replace(/[\r\n]+/g, " ");
      throw Object.assign(
        new Error(`${error.message}（第 ${line} 行，第 ${column} 列，附近：${nearby}）`),
        { offset, line, column, exceededBudget: error instanceof FormatterBudgetError },
      );
    }
    return {
      root,
      metadata: {
        bytes: byteLength(source),
        nodes: budget.nodes,
        strings: stringCount,
        numbers: numberCount,
        booleans: booleanCount,
        nulls: nullCount,
        unsafeNumbers: unsafeNumberCount,
        stringCharacters,
        characters: countCodePoints(source),
        objects: objectCount,
        arrays: arrayCount,
        keys: keyCount,
        duplicateKeys: duplicateKeyCount,
        duplicateKeyPositions,
        normalizedInput,
        maxDepth,
        rootType: root.kind,
        parseMs: (globalThis.performance?.now?.() ?? Date.now()) - started,
      },
    };
  }

  function compareCodePoints(left, right) {
    const a = Array.from(left, (char) => char.codePointAt(0));
    const b = Array.from(right, (char) => char.codePointAt(0));
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      if (a[index] !== b[index]) return a[index] - b[index];
    }
    return a.length - b.length;
  }

  function indentText(indent, level) {
    return indent.repeat(level);
  }

  function resolveIndent(options) {
    return options.indent === "\t" ? "\t" : " ".repeat(
      Math.min(8, Math.max(0, Number(options.indentSize ?? 2))),
    );
  }

  function renderJsonNode(node, level, options) {
    const indent = options.indent;
    if (
      options.collapseDepth != null && level >= options.collapseDepth &&
      ((node.kind === "object" && node.entries.length > 0) ||
        (node.kind === "array" && node.items.length > 0))
    ) return node.kind === "object" ? "{…}" : "[…]";
    if (node.kind === "object") {
      if (node.entries.length === 0) return "{}";
      const entries = options.sortOrder && options.sortOrder !== "original"
        ? node.entries.map((entry, index) => ({ entry, index })).sort((a, b) =>
          (options.sortOrder === "descending" ? -1 : 1) * compareCodePoints(a.entry.keyValue, b.entry.keyValue) ||
          a.index - b.index
        ).map(({ entry }) => entry)
        : node.entries;
      if (options.compact) {
        return `{${entries.map((entry) => `${entry.key.raw}:${renderJsonNode(entry.value, level + 1, options)}`).join(",")}}`;
      }
      return [
        "{",
        ...entries.map((entry, index) =>
          `${indentText(indent, level + 1)}${entry.key.raw}: ${
            renderJsonNode(entry.value, level + 1, options)
          }${index === entries.length - 1 ? "" : ","}`
        ),
        `${indentText(indent, level)}}`,
      ].join("\n");
    }
    if (node.kind === "array") {
      if (node.items.length === 0) return "[]";
      if (options.compact) {
        return `[${node.items.map((item) => renderJsonNode(item, level + 1, options)).join(",")}]`;
      }
      return [
        "[",
        ...node.items.map((item, index) =>
          `${indentText(indent, level + 1)}${renderJsonNode(item, level + 1, options)}${
            index === node.items.length - 1 ? "" : ","
          }`
        ),
        `${indentText(indent, level)}]`,
      ].join("\n");
    }
    return node.raw;
  }

  function formatJsonDocument(source, options = {}) {
    const started = globalThis.performance?.now?.() ?? Date.now();
    const parsed = parseJsonDocument(source, options);
    const sortOrder = options.sortOrder || (options.sortKeys ? "ascending" : "original");
    return {
      kind: "json",
      formatted: renderJsonNode(parsed.root, 0, {
        indent: resolveIndent(options),
        sortOrder,
        collapseDepth: options.collapseDepth,
        compact: options.compact === true,
      }),
      metadata: {
        ...parsed.metadata,
        formatMs: (globalThis.performance?.now?.() ?? Date.now()) - started,
        sortOrder,
        collapsed: options.collapseDepth != null,
      },
      root: parsed.root,
    };
  }

  function repairMojibakeText(source) {
    const suspicious = /[ÃÂâðæåç]/;
    if (!suspicious.test(source) || Array.from(source).some((char) => char.codePointAt(0) > 255)) {
      return { changed: false, value: source };
    }
    const bytes = Uint8Array.from(Array.from(source), (char) => char.charCodeAt(0));
    try {
      const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const roundTrip = new TextEncoder().encode(value);
      const reversible = roundTrip.length === bytes.length && roundTrip.every((byte, index) => byte === bytes[index]);
      return value !== source && reversible && !suspicious.test(value)
        ? {
          changed: true,
          value,
          count: Array.from(source).filter((char) => /[ÃÂâðæåç]/.test(char)).length,
          previewBefore: source.slice(0, 240),
          previewAfter: value.slice(0, 240),
        }
        : { changed: false, value: source };
    } catch (_) {
      return { changed: false, value: source };
    }
  }

  function repairMojibake(source) {
    let parsed;
    try {
      parsed = parseJsonDocument(source);
    } catch (_) {
      return { changed: false, value: source };
    }
    let count = 0;
    function repairNode(node) {
      if (node.kind === "string") {
        let value;
        try {
          value = JSON.parse(node.raw);
        } catch (_) {
          return node;
        }
        const repaired = repairMojibakeText(value);
        if (!repaired.changed) return node;
        count++;
        return { ...node, raw: JSON.stringify(repaired.value) };
      }
      if (node.kind === "array") {
        return { ...node, items: node.items.map(repairNode) };
      }
      if (node.kind === "object") {
        return {
          ...node,
          entries: node.entries.map((entry) => {
            let nextKey = entry.key;
            const repaired = repairMojibakeText(entry.keyValue);
            if (repaired.changed) {
              count++;
              nextKey = { ...entry.key, raw: JSON.stringify(repaired.value) };
            }
            return {
              ...entry,
              key: nextKey,
              keyValue: repaired.changed ? repaired.value : entry.keyValue,
              value: repairNode(entry.value),
            };
          }),
        };
      }
      return node;
    }
    const root = repairNode(parsed.root);
    if (count === 0) return { changed: false, value: source };
    const value = renderJsonNode(root, 0, { indent: "", sortOrder: "original", compact: true });
    return {
      changed: true,
      value,
      count,
      previewBefore: String(source).slice(0, 240),
      previewAfter: value.slice(0, 240),
    };
  }

  function scanMarkup(source, budget, studio = false) {
    const tokens = [];
    let index = 0;
    function findSequence(start, sequence) {
      for (let cursor = start; cursor <= source.length - sequence.length; cursor++) {
        if ((cursor & 1023) === 0) budget.check();
        if (source.startsWith(sequence, cursor)) return cursor;
      }
      return -1;
    }
    function findMarkupEnd(start) {
      let quote = "";
      let subsetDepth = 0;
      for (let cursor = start + 1; cursor < source.length; cursor++) {
        if ((cursor & 1023) === 0) budget.check();
        const char = source[cursor];
        if (quote) {
          if (char === quote) quote = "";
          continue;
        }
        if (char === '"' || char === "'") {
          quote = char;
          continue;
        }
        if (source.slice(start, start + 9).toUpperCase() === "<!DOCTYPE") {
          if (char === "[") subsetDepth++;
          else if (char === "]") subsetDepth = Math.max(0, subsetDepth - 1);
        }
        if (char === ">" && subsetDepth === 0) return cursor + 1;
      }
      return -1;
    }
    while (index < source.length) {
      budget.check();
      if (studio && tokens.length >= MAX_JSON_NODES) throw new FormatterBudgetError("标记数量超过预算。");
      const start = index;
      if (source.startsWith("<!--", index)) {
        const end = findSequence(index + 4, "-->");
        if (end < 0) throw new Error("XML 注释未闭合。");
        index = end + 3;
        tokens.push({ type: "comment", raw: source.slice(start, index) });
        continue;
      }
      if (source.startsWith("<![CDATA[", index)) {
        const end = findSequence(index + 9, "]]>");
        if (end < 0) throw new Error("XML CDATA 未闭合。");
        index = end + 3;
        tokens.push({ type: "cdata", raw: source.slice(start, index) });
        continue;
      }
      if (source[index] === "<") {
        index = findMarkupEnd(index);
        if (index < 0) throw new Error("XML 标签未闭合。");
        const raw = source.slice(start, index);
        const tag = /^<\s*(\/?)\s*([\w:.\-\u0080-\u{10ffff}]+)/u.exec(raw);
        tokens.push({
          type: !tag ? "directive" : tag[1] ? "close" : "open",
          name: tag?.[2] || "",
          selfClosing: /\/\s*>$/.test(raw),
          raw,
        });
        continue;
      }
      while (index < source.length && source[index] !== "<") index++;
      tokens.push({ type: "text", raw: source.slice(start, index) });
    }
    return tokens;
  }

  function preservesXmlSpace(tag) {
    if (!tag.includes("xml:space")) return false;
    // 按完整属性取值，避免把其他属性引号中的 xml:space 当成声明。
    for (const [, name, value] of tag.matchAll(/[ \t\r\n]([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
      if (name === "xml:space") return value.slice(1, -1) !== "default";
    }
    return false;
  }

  function formatXmlDocument(source, options = {}) {
    const budget = createBudget(options);
    const tokens = scanMarkup(assertStringSource(source), budget);
    const lines = [];
    const stack = [];
    const indent = resolveIndent(options);
    const maxAllowedDepth = options.maxDepth ?? MAX_MARKUP_DEPTH;
    let rootSeen = false;
    let rootClosed = false;
    let maxDepth = 0;
    let offset = 0;
    for (const token of tokens) {
      budget.node();
      const start = offset;
      offset += token.raw.length;
      const frame = stack.at(-1);
      if (token.type === "close") {
        if (!frame || frame.name !== token.name) {
          throw Object.assign(new Error("XML 标签嵌套不匹配。"), {
            offset: start, expected: frame?.name, actual: token.name,
          });
        }
        stack.pop();
        if (frame.keepSource || frame.lineIndex === lines.length - 1) {
          // 正文可能在最后一个子标签之后才出现。此时整段取回原文，避免缩进混入文本。
          lines.length = frame.lineIndex + 1;
          lines[frame.lineIndex] = indent.repeat(stack.length) + source.slice(frame.start, offset);
        } else {
          lines.push(indent.repeat(stack.length) + token.raw);
        }
        if (stack.length === 0) rootClosed = true;
      } else if (token.type === "open") {
        if (stack.length === 0) {
          if (rootClosed) throw new Error("XML 文档不能包含多个根元素。");
          rootSeen = true;
        }
        const depth = stack.length + 1;
        if (depth > maxAllowedDepth) throw new FormatterBudgetError("XML 嵌套深度超过预算。");
        maxDepth = Math.max(maxDepth, depth);
        lines.push(indent.repeat(stack.length) + token.raw);
        if (!token.selfClosing) {
          stack.push({
            name: token.name,
            start,
            lineIndex: lines.length - 1,
            keepSource: preservesXmlSpace(token.raw),
          });
        } else if (!frame) {
          rootClosed = true;
        }
      } else if (token.type === "text") {
        if (frame) {
          // 元素内的换行和缩进也可能是正文，按原样保留。
          frame.keepSource = true;
        } else if (token.raw.trim()) {
          throw new Error("XML 根元素外不能有文本。");
        }
      } else if (token.type === "cdata") {
        if (!frame) throw new Error("XML CDATA 必须位于元素内部。");
        frame.keepSource = true;
      } else {
        lines.push(indent.repeat(stack.length) + token.raw);
      }
    }
    if (stack.length > 0) {
      throw Object.assign(new Error("XML 标签未闭合。"), {
        offset: source.length, expected: stack.at(-1).name,
      });
    }
    if (!rootSeen) throw new Error("XML 文档缺少根元素。");
    const formatted = lines.join("\n");
    return {
      kind: "xml",
      formatted,
      foldNodes: buildXmlFoldTree(formatted, budget),
      metadata: { bytes: byteLength(source), nodes: tokens.length, maxDepth },
    };
  }

  function buildXmlFoldTree(formattedText, budget = null) {
    let tokens;
    try {
      tokens = scanMarkup(formattedText, budget || createBudget());
    } catch (_) {
      return [];
    }
    const roots = [];
    const stack = [];
    let offset = 0;
    let totalNodes = 0;

    for (const token of tokens) {
      const start = offset;
      const end = offset + token.raw.length;
      offset = end;
      if (token.type === "open" && !token.selfClosing) {
        stack.push({
          name: token.name,
          openText: token.raw,
          openStart: start,
          openEnd: end,
          children: [],
        });
      } else if (token.type === "close") {
        const frame = stack.pop();
        if (!frame || frame.name !== token.name) return [];
        // 仅对跨行 XML 元素生成折叠节点，单行叶节点与自闭合标签保持纯文本。
        const inner = formattedText.slice(frame.openEnd, start);
        if (inner.includes("\n") && totalNodes < MAX_FOLD_NODES) {
          totalNodes++;
          const node = {
            openText: frame.openText,
            closeText: token.raw,
            openStart: frame.openStart,
            openEnd: frame.openEnd,
            closeStart: start,
            closeEnd: end,
            children: frame.children,
          };
          const parent = stack.at(-1);
          if (parent) parent.children.push(node);
          else roots.push(node);
        } else if (frame.children.length > 0) {
          const parent = stack.at(-1);
          if (parent) parent.children.push(...frame.children);
          else roots.push(...frame.children);
        }
      }
    }

    const assignIds = (nodes, prefix, level) => {
      nodes.forEach((node, index) => {
        node.id = `${prefix}.${index}`;
        node.level = level;
        assignIds(node.children, node.id, level + 1);
      });
    };
    assignIds(roots, "xml", 0);
    return roots;
  }

  const CSS_WHITESPACE = /[ \t\n\r\f]/;

  function trimCssLine(line) {
    let start = 0;
    let end = line.length;
    while (start < end && CSS_WHITESPACE.test(line[start])) start++;
    while (end > start && CSS_WHITESPACE.test(line[end - 1])) end--;
    return line.slice(start, end);
  }

  function reindentCodeTokens(tokenList, source, kind, options, budget) {
    const indent = resolveIndent(options);
    const rawLines = String(source).split("\n");
    const lineLeadingClose = new Int32Array(rawLines.length);
    const lineDelta = new Int32Array(rawLines.length);
    const lineHasLeadingNonClose = new Uint8Array(rawLines.length);
    const lineProtected = new Uint8Array(rawLines.length);
    const templateOpeningLines = new Set();
    let lineIndex = 0;

    for (const token of tokenList) {
      budget?.check();
      if (token.type === "whitespace") {
        for (let i = 0; i < token.value.length; i++) {
          if (token.value[i] === "\n") lineIndex++;
        }
        continue;
      }
      if (token.type === "punct") {
        if (token.value === "}" && !lineHasLeadingNonClose[lineIndex]) {
          lineLeadingClose[lineIndex]++;
        } else {
          lineHasLeadingNonClose[lineIndex] = 1;
        }
        if (token.value === "{") lineDelta[lineIndex]++;
        else if (token.value === "}") lineDelta[lineIndex]--;
        continue;
      }
      lineHasLeadingNonClose[lineIndex] = 1;
      if (token.value.includes("\n")) {
        // 首行开头还是代码，行尾空白和 CRLF 已属于模板内容。
        if (token.type === "template") templateOpeningLines.add(lineIndex);
        const parts = token.value.split("\n");
        for (let part = 1; part < parts.length; part++) {
          lineIndex++;
          // 跨行模板字面量或块注释内部续行保持原有缩进，不破坏文本内容。
          if (token.type === "template" && lineIndex < lineProtected.length) {
            lineProtected[lineIndex] = 1;
          }
        }
      }
    }

    const output = [];
    let depth = 0;
    for (let i = 0; i < rawLines.length; i++) {
      budget?.check();
      if (lineProtected[i]) {
        output.push(rawLines[i]);
        depth = Math.max(0, depth + lineDelta[i]);
        continue;
      }
      const trimmed = kind === "css"
        ? trimCssLine(rawLines[i])
        : templateOpeningLines.has(i) ? rawLines[i].trimStart() : rawLines[i].trim();
      if (!trimmed) {
        output.push("");
        continue;
      }
      const leadingClose = lineLeadingClose[i];
      const currentDepth = Math.max(0, depth - leadingClose);
      output.push(`${indent.repeat(currentDepth)}${trimmed}`);
      depth = Math.max(0, currentDepth + lineDelta[i] + leadingClose);
    }
    return output.join("\n");
  }

  const REGEX_PREFIX_KEYWORDS = new Set([
    "return",
    "throw",
    "case",
    "delete",
    "void",
    "typeof",
    "new",
    "in",
    "instanceof",
    "yield",
    "await",
    "else",
    "do",
    "of",
  ]);
  const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
  const CONTINUATION_AFTER_BRACE_KEYWORDS = new Set(["else", "catch", "finally", "while"]);

  function codeLineEnd(text, from, kind = "javascript") {
    const terminator = kind === "java" ? /[\r\n]/g : /[\r\n\u2028\u2029]/g;
    terminator.lastIndex = from;
    return terminator.exec(text)?.index ?? text.length;
  }

  function readQuotedString(text, start, quote, budget) {
    let index = start + 1;
    let escaped = false;
    let multiline = false;
    while (index < text.length) {
      if ((index & 63) === 0) budget?.check();
      if (index - start > MAX_JSON_STRING_BYTES) {
        throw new FormatterBudgetError("源码字符串超过预算。");
      }
      const char = text[index];
      if ("\r\n\f\u2028\u2029".includes(char)) multiline = true;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        return { end: index + 1, multiline };
      }
      index++;
    }
    throw new Error("源码词法结构未闭合。");
  }

  function readRegexLiteral(text, start, budget) {
    let index = start + 1;
    let escaped = false;
    let inCharClass = false;
    while (index < text.length) {
      if ((index & 63) === 0) budget?.check();
      if (index - start > MAX_JSON_STRING_BYTES) {
        throw new FormatterBudgetError("源码正则或字符串超过预算。");
      }
      const char = text[index];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "[") {
        inCharClass = true;
      } else if (char === "]") {
        inCharClass = false;
      } else if (char === "/" && !inCharClass) {
        index++;
        while (/[A-Za-z]/.test(text[index] || "")) index++;
        return index;
      }
      index++;
    }
    throw new Error("源码词法结构未闭合。");
  }

  function readTemplateLiteral(text, start, budget, depth = 0) {
    if (depth > MAX_CODE_DEPTH) throw new FormatterBudgetError("源码嵌套深度超过预算。");
    let index = start + 1;
    let escaped = false;
    while (index < text.length) {
      if ((index & 63) === 0) budget?.check();
      if (index - start > MAX_JSON_STRING_BYTES) {
        throw new FormatterBudgetError("源码字符串超过预算。");
      }
      const char = text[index];
      if (escaped) {
        escaped = false;
        index++;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        index++;
        continue;
      }
      if (char === "`") return index + 1;
      if (char === "$" && text[index + 1] === "{") {
        // 模板插值 ${...} 内可能嵌套对象字面量、字符串、正则或子模板，按平衡大括号扫描。
        index += 2;
        let exprDepth = 1;
        let prevChar = "{";
        while (index < text.length && exprDepth > 0) {
          if ((index & 63) === 0) budget?.check();
          if (index - start > MAX_JSON_STRING_BYTES) {
            throw new FormatterBudgetError("源码字符串超过预算。");
          }
          const inner = text[index];
          const innerNext = text[index + 1];
          if (inner === "/" && innerNext === "*") {
            const close = text.indexOf("*/", index + 2);
            if (close < 0) throw new Error("源码词法结构未闭合。");
            index = close + 2;
            continue;
          }
          if (inner === "/" && innerNext === "/") {
            index = codeLineEnd(text, index + 2);
            continue;
          }
          if (inner === '"' || inner === "'") {
            index = readQuotedString(text, index, inner, budget).end;
            prevChar = inner;
            continue;
          }
          if (inner === "`") {
            index = readTemplateLiteral(text, index, budget, depth + 1);
            prevChar = "`";
            continue;
          }
          if (
            inner === "/" && innerNext !== "/" && innerNext !== "*" &&
            ("=([{,:;!?&|+-*%^~<>".includes(prevChar) ||
              /\b(?:return|throw|case|delete|void|typeof|new|in|instanceof|yield|await|else|do|of)\s*$/
                .test(text.slice(Math.max(start, index - 24), index)))
          ) {
            index = readRegexLiteral(text, index, budget);
            prevChar = "/";
            continue;
          }
          if (inner === "{") exprDepth++;
          else if (inner === "}") exprDepth--;
          if (!/\s/.test(inner)) prevChar = inner;
          index++;
        }
        if (exprDepth !== 0) throw new Error("源码词法结构未闭合。");
        continue;
      }
      index++;
    }
    throw new Error("源码词法结构未闭合。");
  }

  function readCssUrl(text, start, budget) {
    // 仅在独立 url(...) 函数位置匹配，避免误伤包含 url 的类名或自定义属性。
    if (start > 0 && /[-\w$.#\u0080-\uFFFF]/.test(text[start - 1])) return null;
    const match = /^url\(/i.exec(text.slice(start, start + 4));
    if (!match) return null;
    let index = start + match[0].length;
    while (index < text.length && CSS_WHITESPACE.test(text[index])) index++;
    let multiline = false;
    if (text[index] === '"' || text[index] === "'") {
      const quoted = readQuotedString(text, index, text[index], budget);
      multiline = quoted.multiline;
      index = quoted.end;
      while (index < text.length && CSS_WHITESPACE.test(text[index])) index++;
      if (text[index] !== ")") return null;
      return { end: index + 1, multiline };
    }
    let escaped = false;
    while (index < text.length) {
      if ((index & 63) === 0) budget?.check();
      if (index - start > MAX_JSON_STRING_BYTES) {
        throw new FormatterBudgetError("源码字符串超过预算。");
      }
      const char = text[index];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === ")") {
        return { end: index + 1, multiline };
      } else if (char === "\n" || char === "\r") {
        return null;
      }
      index++;
    }
    throw new Error("源码词法结构未闭合。");
  }

  function looksLikeRegexToken(prevTok, prevPrevTok) {
    if (!prevTok) return true;
    if (prevTok.type === "punct") {
      if (prevTok.value === "++" || prevTok.value === "--" || prevTok.value === "]") return false;
      if (prevTok.value === ")" || prevTok.value === "}") return prevTok.statementFollows;
      if (prevTok.value === "=>" || prevTok.value === "??") return true;
      return "=([{,:;!?&|+-*/%^~<>".includes(prevTok.value);
    }
    if (prevTok.type === "word") {
      if (prevPrevTok?.type === "punct" && prevPrevTok.value === ".") return false;
      if (prevTok.value === "default") return prevPrevTok?.value === "export";
      return REGEX_PREFIX_KEYWORDS.has(prevTok.value);
    }
    return false;
  }

  function opensStatementBlock(prevTok, prevPrevTok, parent, lineBreak) {
    if (!prevTok) return true;
    if (prevTok.value === "return" || prevTok.value === "yield") return lineBreak;
    if (prevTok.value === ":") {
      return !prevTok.conditionalColon && (parent == null || (parent.value === "{" && parent.statementFollows));
    }
    if ([";", "{", "}", ")", "=>", "else", "do"].includes(prevTok.value)) return true;
    return !looksLikeRegexToken(prevTok, prevPrevTok);
  }

  function tokenizeCode(text, kind, budget = null, studio = false) {
    const tokens = [];
    const whitespace = kind === "css" ? CSS_WHITESPACE : /\s/;
    const cssEscape = /\\(?:[0-9a-f]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f])/iyu;
    const stack = [];
    const program = { conditionals: 0 };
    let complexLiteral = false;
    let coarseTokenCount = 0;
    let prevSig = null;
    let prevPrevSig = null;
    let lineBreak = false;
    let index = 0;

    const pushSig = (token) => {
      tokens.push(token);
      if (token.type !== "comment") {
        prevPrevSig = prevSig;
        prevSig = token;
        lineBreak = false;
      } else if (/[\r\n\u2028\u2029]/.test(token.value)) {
        lineBreak = true;
      }
    };

    if (kind === "javascript" && text.startsWith("#!")) {
      const end = codeLineEnd(text, 2);
      tokens.push({ type: "comment", lineComment: true, value: text.slice(0, end) });
      index = end;
    }

    while (index < text.length) {
      if (studio && tokens.length >= MAX_JSON_NODES) throw new FormatterBudgetError("源码词法单元超过预算。");
      if (budget && (index & 63) === 0) {
        budget.check();
        budget.node();
        coarseTokenCount++;
      }
      const char = text[index];
      const next = text[index + 1];

      if (whitespace.test(char)) {
        const start = index;
        let hasNewline = false;
        while (index < text.length && whitespace.test(text[index])) {
          const c = text[index];
          if (c === "\n" || c === "\r" || (kind === "javascript" && (c === "\u2028" || c === "\u2029"))) {
            hasNewline = true;
          }
          index++;
        }
        tokens.push({ type: "whitespace", value: text.slice(start, index), hasNewline });
        if (hasNewline) lineBreak = true;
        continue;
      }

      if (kind === "java" && text.startsWith('"""', index)) {
        const end = text.indexOf('"""', index + 3);
        if (end < 0) throw new Error("Java 文本块未闭合。");
        if (end - index > MAX_JSON_STRING_BYTES) {
          throw new FormatterBudgetError("Java 文本块超过预算。");
        }
        complexLiteral = true;
        pushSig({ type: "textblock", value: text.slice(index, end + 3) });
        index = end + 3;
        continue;
      }

      if (char === "/" && next === "*") {
        const close = text.indexOf("*/", index + 2);
        if (close < 0) throw new Error("源码词法结构未闭合。");
        if (close + 2 - index > MAX_JSON_STRING_BYTES) {
          throw new FormatterBudgetError("源码注释或字符串超过预算。");
        }
        pushSig({ type: "comment", lineComment: false, value: text.slice(index, close + 2) });
        index = close + 2;
        continue;
      }

      if ((kind === "javascript" || kind === "java") && char === "/" && next === "/") {
        const end = codeLineEnd(text, index + 2, kind);
        if (end - index > MAX_JSON_STRING_BYTES) {
          throw new FormatterBudgetError("源码注释超过预算。");
        }
        pushSig({ type: "comment", lineComment: true, value: text.slice(index, end) });
        index = end;
        continue;
      }

      if (kind === "css" && (char === "u" || char === "U")) {
        const urlToken = readCssUrl(text, index, budget);
        if (urlToken) {
          if (urlToken.multiline) complexLiteral = true;
          pushSig({ type: "url", value: text.slice(index, urlToken.end) });
          index = urlToken.end;
          continue;
        }
      }

      if (
        kind === "javascript" && char === "/" && next !== "/" && next !== "*" &&
        looksLikeRegexToken(prevSig, prevPrevSig)
      ) {
        const end = readRegexLiteral(text, index, budget);
        pushSig({ type: "regex", value: text.slice(index, end) });
        index = end;
        continue;
      }

      if (char === '"' || char === "'") {
        const quoted = readQuotedString(text, index, char, budget);
        // 跨行引号续行里的空格和原始行尾可能属于字符串语义，标记为保守模式。
        if (quoted.multiline) complexLiteral = true;
        pushSig({ type: "string", value: text.slice(index, quoted.end) });
        index = quoted.end;
        continue;
      }

      if (kind === "javascript" && char === "`") {
        const end = readTemplateLiteral(text, index, budget, 0);
        pushSig({ type: "template", value: text.slice(index, end) });
        index = end;
        continue;
      }

      if (
        kind === "javascript" &&
        ((char === "=" && next === ">") || (char === "+" && next === "+") ||
          (char === "-" && next === "-") ||
          (char === "?" && (next === "?" || (next === "." && !/[0-9]/.test(text[index + 2] || "")))))
      ) {
        pushSig({ type: "punct", value: char + next });
        index += 2;
        continue;
      }

      if (kind === "javascript" && (char === "?" || char === ":")) {
        // 每层括号独立配对三元运算符，避免把它的冒号识别成标签或 switch 分支。
        const level = stack.at(-1) || program;
        const conditionalColon = char === ":" && level.conditionals > 0;
        if (char === "?") level.conditionals++;
        if (conditionalColon) level.conditionals--;
        pushSig({ type: "punct", value: char, conditionalColon });
        index++;
        continue;
      }

      if (kind === "css" && char === "\\") {
        cssEscape.lastIndex = index;
        const escaped = cssEscape.exec(text);
        if (escaped) {
          // 分号、括号和十六进制转义的结束空白都属于同一个 CSS 转义。
          pushSig({ type: "escape", value: escaped[0] });
          index = cssEscape.lastIndex;
          // 转义空格或跨行终止符遇到重新缩进时可能改变选择器，保留原始空白。
          if (/^\\[ \t]$|[\r\n\f]/u.test(escaped[0]) ||
            (/[ \t]$/.test(escaped[0]) && CSS_WHITESPACE.test(text[index] || ""))) complexLiteral = true;
          continue;
        }
      }
      if ("{[(".includes(char)) {
        // 控制语句的右括号后可开始正则，对象字面量的右花括号后则可继续做除法。
        let statementFollows = false;
        if (kind === "javascript" && char === "{") {
          statementFollows = opensStatementBlock(prevSig, prevPrevSig, stack.at(-1), lineBreak);
        } else if (kind === "javascript" && char === "(") {
          statementFollows = prevSig?.type === "word" && CONTROL_PAREN_KEYWORDS.has(prevSig.value) &&
            prevPrevSig?.value !== ".";
        }
        stack.push({ value: char, statementFollows, conditionals: 0 });
        if (stack.length > MAX_CODE_DEPTH) {
          throw new FormatterBudgetError("源码嵌套深度超过预算。");
        }
        pushSig({ type: "punct", value: char });
        index++;
        continue;
      }

      if ("}])".includes(char)) {
        const expected = { "}": "{", "]": "[", ")": "(" }[char];
        const opener = stack.pop();
        if (opener?.value !== expected) throw new Error("源码括号结构无效。");
        pushSig({ type: "punct", value: char, statementFollows: opener.statementFollows });
        index++;
        continue;
      }

      if (/[A-Za-z0-9_$]/.test(char)) {
        const start = index;
        while (index < text.length && /[A-Za-z0-9_$]/.test(text[index])) index++;
        pushSig({ type: "word", value: text.slice(start, index) });
        continue;
      }

      // 转义标识符中的大括号是码点的一部分，保留原文可避免把标识符拆开。
      if (kind === "javascript" && char === "\\") complexLiteral = true;
      pushSig({ type: "punct", value: char });
      index++;
    }

    if (stack.length > 0) throw new Error("源码词法结构未闭合。");
    return { complexLiteral, tokens: coarseTokenCount, tokenList: tokens };
  }

  function detectMinifiedCode(tokenList, text, kind) {
    const rawLines = text.split(/\r?\n/);
    const lineStructural = new Int32Array(rawLines.length);
    const lineCommaBreaks = new Int32Array(rawLines.length);
    const lineHasCode = new Uint8Array(rawLines.length);
    const delimiterStack = [];
    let lineIndex = 0;

    for (const token of tokenList) {
      if (token.type === "whitespace") {
        for (let i = 0; i < token.value.length; i++) {
          if (token.value[i] === "\n") lineIndex++;
        }
        continue;
      }
      if (token.type !== "comment") {
        if (lineIndex < lineHasCode.length) lineHasCode[lineIndex] = 1;
      }
      if (token.type === "punct") {
        const inBlockScope = delimiterStack.length === 0 || delimiterStack.at(-1) === "{";
        if (token.value === "{" || token.value === "(" || token.value === "[") {
          if (token.value === "{" && lineIndex < lineStructural.length) {
            lineStructural[lineIndex]++;
          }
          delimiterStack.push(token.value);
        } else if (token.value === "}" || token.value === ")" || token.value === "]") {
          delimiterStack.pop();
          if (token.value === "}" && lineIndex < lineStructural.length) {
            lineStructural[lineIndex]++;
          }
        } else if (token.value === ";" && inBlockScope && lineIndex < lineStructural.length) {
          lineStructural[lineIndex]++;
        } else if (
          kind === "javascript" && token.value === "," && inBlockScope &&
          lineIndex < lineCommaBreaks.length
        ) {
          lineCommaBreaks[lineIndex]++;
        }
      } else if (token.value.includes("\n")) {
        for (let i = 0; i < token.value.length; i++) {
          if (token.value[i] === "\n") lineIndex++;
        }
      }
    }

    let codeLineCount = 0;
    let totalStructural = 0;
    let maxLineStructural = 0;
    for (let i = 0; i < rawLines.length; i++) {
      if (lineHasCode[i]) codeLineCount++;
      const count = lineStructural[i];
      totalStructural += count;
      if (count > maxLineStructural) maxLineStructural = count;
      if (
        rawLines[i].length >= 200 &&
        (count >= 2 || (kind === "javascript" && lineCommaBreaks[i] >= 4))
      ) {
        return true;
      }
    }
    if (codeLineCount > 0 && codeLineCount <= 3 && maxLineStructural >= 2) return true;
    if (totalStructural >= 6 && codeLineCount > 0 && totalStructural / codeLineCount >= 2.2) {
      return true;
    }
    return false;
  }

  function unminifyCodeTokens(tokenList, kind, options, budget) {
    const indent = resolveIndent(options);
    const out = [];
    const delimiterStack = [];
    let depth = 0;
    let atLineStart = true;
    let pendingSpace = false;
    let lastChar = "";

    const nextSignificantIndex = (fromIndex) => {
      for (let i = fromIndex; i < tokenList.length; i++) {
        if (tokenList[i].type !== "whitespace") return i;
      }
      return -1;
    };

    const hasNewlineBetween = (fromIndex, toIndex) => {
      for (let i = fromIndex; i < toIndex; i++) {
        if (tokenList[i].type === "whitespace" && tokenList[i].hasNewline) return true;
      }
      return false;
    };

    const emitNewline = () => {
      if (!atLineStart) {
        out.push("\n");
        atLineStart = true;
        pendingSpace = false;
        lastChar = "\n";
      }
    };

    const emitRaw = (text) => {
      if (!text) return;
      out.push(text);
      atLineStart = false;
      pendingSpace = false;
      lastChar = text[text.length - 1];
    };

    const beginLineIfNeeded = (avoidLeadingSpace = false) => {
      if (atLineStart) {
        if (depth > 0) out.push(indent.repeat(depth));
        atLineStart = false;
        pendingSpace = false;
        lastChar = depth > 0 ? indent[indent.length - 1] : "";
      } else if (pendingSpace && !avoidLeadingSpace) {
        out.push(" ");
        pendingSpace = false;
        lastChar = " ";
      } else {
        pendingSpace = false;
      }
    };

    for (let index = 0; index < tokenList.length; index++) {
      if ((index & 127) === 0) budget?.check();
      const token = tokenList[index];
      if (token.type === "whitespace") {
        // JS 的原始换行能结束 return、变量声明和后缀表达式，压缩展开时仍须保留。
        if (kind === "javascript" && token.hasNewline) emitNewline();
        else if (!atLineStart) pendingSpace = true;
        continue;
      }

      const nextIndex = nextSignificantIndex(index + 1);
      const nextToken = nextIndex >= 0 ? tokenList[nextIndex] : null;
      const inBlockScope = delimiterStack.length === 0 || delimiterStack.at(-1) === "{";

      if (token.type === "comment") {
        const startedAtLine = atLineStart;
        beginLineIfNeeded(false);
        emitRaw(token.value);
        if (token.lineComment || startedAtLine) {
          if (nextToken) emitNewline();
        }
        continue;
      }

      if (token.type === "punct" && token.value === "{") {
        // 空块 {} 保持在同一行，避免把空规则或空回调拆成空白两行。
        if (nextToken?.type === "punct" && nextToken.value === "}") {
          const needsSpace = !atLineStart && lastChar !== "" && !" ([{=:,!?".includes(lastChar);
          if (needsSpace) pendingSpace = true;
          beginLineIfNeeded(false);
          emitRaw("{}");
          index = nextIndex;
          const afterIndex = nextSignificantIndex(index + 1);
          const afterToken = afterIndex >= 0 ? tokenList[afterIndex] : null;
          const inlineAfterEmpty = kind === "css" ? ";,)]}" : ";,)]}.(";
          if (
            kind !== "javascript" && afterToken && inBlockScope &&
            !(afterToken.type === "punct" && inlineAfterEmpty.includes(afterToken.value)) &&
            !(kind === "java" && afterToken.type === "word" &&
              CONTINUATION_AFTER_BRACE_KEYWORDS.has(afterToken.value))
          ) {
            emitNewline();
          }
          continue;
        }
        const needsSpace = !atLineStart && lastChar !== "" && !" ([{=:,!?".includes(lastChar);
        if (needsSpace) pendingSpace = true;
        beginLineIfNeeded(false);
        emitRaw("{");
        depth++;
        delimiterStack.push("{");
        emitNewline();
        continue;
      }

      if (token.type === "punct" && token.value === "}") {
        depth = Math.max(0, depth - 1);
        if (delimiterStack.at(-1) === "{") delimiterStack.pop();
        emitNewline();
        beginLineIfNeeded(true);
        emitRaw("}");
        if (!nextToken) continue;
        // CSS 中的 `.` 是新类选择器开头，必须换行；JS/Java 中的 `.` 是链式调用，紧跟 `}`。
        const inlineAfterClose = kind === "css" ? ";,)]}" : ";,)]}.";
        if (nextToken.type === "punct" && inlineAfterClose.includes(nextToken.value)) {
          continue;
        }
        if (kind === "javascript" && nextToken.type === "punct" && nextToken.value === "(") {
          continue;
        }
        if (
          (kind === "javascript" || kind === "java") && nextToken.type === "word" &&
          CONTINUATION_AFTER_BRACE_KEYWORDS.has(nextToken.value)
        ) {
          pendingSpace = true;
          continue;
        }
        if (nextToken.type === "comment" && !hasNewlineBetween(index + 1, nextIndex)) {
          pendingSpace = true;
          continue;
        }
        // 右花括号也可能结束表达式或解构。JS 的下一行由原始空白或分号决定。
        if (kind !== "javascript") emitNewline();
        continue;
      }

      if (token.type === "punct" && token.value === ";") {
        beginLineIfNeeded(true);
        emitRaw(";");
        if (inBlockScope) {
          if (
            nextToken &&
            !(nextToken.type === "comment" && nextToken.lineComment &&
              !hasNewlineBetween(index + 1, nextIndex))
          ) {
            emitNewline();
          }
        } else if (
          nextToken && !(nextToken.type === "punct" && ");".includes(nextToken.value))
        ) {
          pendingSpace = true;
        }
        continue;
      }

      if (
        kind === "javascript" && token.type === "punct" && token.value === "," && inBlockScope
      ) {
        beginLineIfNeeded(true);
        emitRaw(",");
        if (
          nextToken &&
          !(nextToken.type === "punct" && nextToken.value === "}") &&
          !(nextToken.type === "comment" && nextToken.lineComment &&
            !hasNewlineBetween(index + 1, nextIndex))
        ) {
          emitNewline();
        }
        continue;
      }

      if (token.type === "punct" && (token.value === "(" || token.value === "[")) {
        delimiterStack.push(token.value);
        beginLineIfNeeded(false);
        emitRaw(token.value);
        continue;
      }

      if (token.type === "punct" && (token.value === ")" || token.value === "]")) {
        delimiterStack.pop();
        beginLineIfNeeded(true);
        emitRaw(token.value);
        continue;
      }

      const avoidLeadingSpace = token.type === "punct" && ",)];".includes(token.value);
      beginLineIfNeeded(avoidLeadingSpace);
      emitRaw(token.value);
    }

    return out.join("").replace(/\n+$/, "");
  }

  function buildCodeFoldTree(formattedText, kind, budget = null) {
    let tokenList;
    try {
      tokenList = tokenizeCode(formattedText, kind, budget || createBudget()).tokenList;
    } catch (_) {
      return [];
    }
    const roots = [];
    const stack = [];
    let offset = 0;
    let totalNodes = 0;

    for (const token of tokenList) {
      const start = offset;
      const end = offset + token.value.length;
      offset = end;
      if (token.type !== "punct") continue;
      if (token.value === "{" || (kind === "javascript" && token.value === "[")) {
        stack.push({
          openChar: token.value,
          closeChar: token.value === "{" ? "}" : "]",
          openStart: start,
          openEnd: end,
          children: [],
        });
      } else if (token.value === "}" || (kind === "javascript" && token.value === "]")) {
        const expectedOpen = token.value === "}" ? "{" : "[";
        if (stack.at(-1)?.openChar !== expectedOpen) continue;
        const frame = stack.pop();
        // 仅对跨行代码块/数组生成折叠节点，单行 {} 或单行数组不增加多余按钮。
        const inner = formattedText.slice(frame.openEnd, start);
        if (inner.includes("\n") && totalNodes < MAX_FOLD_NODES) {
          totalNodes++;
          const node = {
            openText: frame.openChar,
            closeText: frame.closeChar,
            openStart: frame.openStart,
            openEnd: frame.openEnd,
            closeStart: start,
            closeEnd: end,
            children: frame.children,
          };
          const parent = stack.at(-1);
          if (parent) parent.children.push(node);
          else roots.push(node);
        } else if (frame.children.length > 0) {
          const parent = stack.at(-1);
          if (parent) parent.children.push(...frame.children);
          else roots.push(...frame.children);
        }
      }
    }

    const assignIds = (nodes, prefix, level) => {
      nodes.forEach((node, index) => {
        node.id = `${prefix}.${index}`;
        node.level = level;
        assignIds(node.children, node.id, level + 1);
      });
    };
    assignIds(roots, "code", 0);
    return roots;
  }

  function formatCodeDocument(source, kind, options = {}) {
    const text = assertStringSource(source);
    const budget = createBudget(options);
    const scan = scanCodeStructure(text, kind, budget);
    if (
      kind === "java" && !options.studioFragment && text.trim() &&
      !/\b(?:package|import|class|interface|enum|record|public|private|protected|final|static|void)\b/.test(text)
    ) throw new Error("未识别为 Java 源码。");
    if (kind === "css" && text.trim() && !/[{}]|@(?:charset|import|media|supports|layer)\b|\/\*/.test(text)) {
      throw new Error("未识别为 CSS 源码。");
    }
    // 仅工具箱主动选择片段模式。网页文档仍按原有压缩判定处理。
    const unminified = !scan.complexLiteral && (scan.minified === true || options.studioFragment === true);
    const formatted = scan.complexLiteral
      ? text
      : unminified
      ? unminifyCodeTokens(scan.tokenList, kind, options, budget)
      : reindentCodeTokens(scan.tokenList, text, kind, options, budget);
    const foldNodes = scan.complexLiteral ? [] : buildCodeFoldTree(formatted, kind, budget);
    return {
      kind,
      formatted,
      foldNodes,
      metadata: {
        bytes: byteLength(text),
        lines: formatted.split(/\r?\n/).length,
        nodes: scan.tokens,
        conservative: scan.complexLiteral,
        unminified,
      },
    };
  }

  function scanCodeStructure(text, kind, budget = null, studio = false) {
    const result = tokenizeCode(text, kind, budget, studio);
    const minified = !result.complexLiteral && detectMinifiedCode(result.tokenList, text, kind);
    return {
      complexLiteral: result.complexLiteral,
      tokens: result.tokens,
      minified,
      tokenList: result.tokenList,
    };
  }

  function validateCodeSource(source, kind) {
    const text = assertStringSource(source);
    scanCodeStructure(text, kind, createBudget());
    if (
      kind === "java" && text.trim() &&
      !/\b(?:package|import|class|interface|enum|record|public|private|protected|final|static|void)\b/.test(text)
    ) throw new Error("未识别为 Java 源码。");
    if (kind === "css" && text.trim() && !/[{}]|@(?:charset|import|media|supports|layer)\b|\/\*/.test(text)) {
      throw new Error("未识别为 CSS 源码。");
    }
    return true;
  }

  const ADAPTERS = Object.freeze({
    json: Object.freeze({
      id: "json",
      detect: (context) => detectDocument(context) === "json",
      parse: parseJsonDocument,
      format: formatJsonDocument,
      getCapabilities: () => ["format", "sort", "repairMojibake", "metadata", "collapse"],
      dispose() {},
    }),
    xml: Object.freeze({
      id: "xml",
      detect: (context) => detectDocument(context) === "xml",
      format: formatXmlDocument,
      getCapabilities: () => ["format", "metadata"],
      dispose() {},
    }),
    css: Object.freeze({
      id: "css",
      detect: (context) => detectDocument(context) === "css",
      format: (source, options) => formatCodeDocument(source, "css", options),
      getCapabilities: () => ["format", "metadata"],
      dispose() {},
    }),
    javascript: Object.freeze({
      id: "javascript",
      detect: (context) => detectDocument(context) === "javascript",
      format: (source, options) => formatCodeDocument(source, "javascript", options),
      getCapabilities: () => ["format", "metadata"],
      dispose() {},
    }),
    java: Object.freeze({
      id: "java",
      detect: (context) => detectDocument(context) === "java",
      format: (source, options) => formatCodeDocument(source, "java", options),
      getCapabilities: () => ["format", "metadata"],
      dispose() {},
    }),
  });

  function adapterFor(kind) {
    return ADAPTERS[kind] || null;
  }

  function formatDocument(source, kind, options = {}) {
    const adapter = adapterFor(kind);
    if (!adapter) throw new Error("不支持的文档格式。");
    const bytes = byteLength(source);
    if (bytes > CONFIRM_MAX_BYTES) {
      return {
        kind,
        formatted: source,
        metadata: { bytes },
        skipped: true,
        reason: "too-large",
      };
    }
    return adapter.format(source, options);
  }

  globalThis.BrowserToolboxDocumentFormatters = Object.freeze({
    AUTO_MAX_BYTES,
    CONFIRM_MAX_BYTES,
    MAX_JSON_DEPTH,
    MAX_JSON_NODES,
    MAX_JSON_TOKEN_BYTES,
    MAX_JSON_STRING_BYTES,
    MAX_MARKUP_DEPTH,
    MAX_CODE_DEPTH,
    DEFAULT_TIME_BUDGET_MS,
    MIME_TYPES,
    EXTENSIONS,
    FormatterBudgetError,
    byteLength,
    documentSizeLimits,
    formatLimitBytes,
    resolveIndent,
    createBudget,
    detectDocument,
    parseJsonDocument,
    parseStudioJsonDocument,
    formatJsonDocument,
    renderJsonNode,
    compareCodePoints,
    repairMojibake,
    formatXmlDocument,
    formatCodeDocument,
    buildCodeFoldTree,
    buildXmlFoldTree,
    scanMarkup,
    scanCodeStructure,
    validateCodeSource,
    adapterFor,
    formatDocument,
    ADAPTERS,
  });
})();
