// SPDX-License-Identifier: GPL-3.0-or-later
// 网页内容跨越扩展边界前必须通过同一套有限结构校验。
(function () {
  const VERSION = 1;
  const LIMITS = Object.freeze({
    nodes: 50000,
    depth: 100,
    tableCells: 50000,
    snapshotBytes: 2 * 1024 * 1024,
    durationMs: 5000,
    imagePixels: 4000000,
    imageBytes: 4 * 1024 * 1024,
    rules: 16,
  });
  const BLOCKS = new Set([
    "group",
    "heading",
    "paragraph",
    "list",
    "item",
    "quote",
    "code",
    "table",
    "math",
    "footnote",
    "rule",
  ]);
  const INLINE = new Set(["text", "code", "link", "image", "math", "break", "noteRef"]);
  const ROLES = new Set([
    "article",
    "main",
    "nav",
    "aside",
    "header",
    "footer",
    "section",
    "group",
  ]);
  const MARKS = new Set(["bold", "italic", "strike"]);
  const ACCESS = new Set(["public", "temporary", "page", "blocked"]);
  const KINDS = new Set(["image", "attachment"]);
  const ATTRS = Object.freeze({
    group: { role: "role", ruleIds: "rules" },
    list: { ordered: "boolean", start: "start" },
    item: { checked: "boolean" },
    code: { language: "language" },
    table: { partial: "boolean", nested: "boolean", complex: "boolean" },
    math: { display: "boolean", source: "boolean" },
    footnote: { label: "label" },
  });
  // 查询名允许前后缀，路径段只匹配完整字段，保留 session-notes 等公开目录。
  const sensitiveName =
    /(?:token|(?:access|refresh|auth|id)[-_]?token|secret|(?:client|api)[-_]?secret|password|passwd|authorization|auth|api[-_]?key|access[-_]?key|private[-_]?key|secret[-_]?key|credential|signature|sig|session[-_]?id|session|jwt|code|state|key|sid)/;
  const sensitiveSegment = new RegExp(`^${sensitiveName.source}$`, "i");
  const SENSITIVE = new RegExp(`^policy$|(?:^|[-_.])${sensitiveName.source}(?:$|[-_.])`, "i");
  function record(value, allowed, required = []) {
    return !!value && typeof value === "object" && !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null) &&
      Object.keys(value).every((key) => allowed.includes(key)) &&
      required.every((key) => Object.hasOwn(value, key));
  }
  function integer(value, min, max) {
    return Number.isSafeInteger(value) && value >= min && value <= max;
  }
  function sensitiveKey(key) {
    try {
      // URLSearchParams 已解码一次，继续核对二次编码的参数名。
      return SENSITIVE.test(/%[\da-f]{2}/i.test(key) ? decodeURIComponent(key) : key);
    } catch (_) {
      return true;
    }
  }
  function sensitiveRoute(value) {
    try {
      for (let i = 0; i < 2 && /%[\da-f]{2}/i.test(value); i++) value = decodeURIComponent(value);
      // 单页应用的片段也可能包含路径参数，如 #/session/标识。
      return value.split(/[?&;#/]/).some((part, index, parts) =>
        (index > 0 && Boolean(part) && sensitiveSegment.test(parts[index - 1])) ||
        (part.includes("=") && sensitiveKey(part.split("=", 1)[0]))
      );
    } catch (_) {
      return true;
    }
  }
  function publicUrl(value) {
    if (typeof value !== "string" || value.length > 16384) return false;
    try {
      const url = new URL(value);
      return (url.protocol === "https:" || url.protocol === "http:") && !url.username &&
        !url.password &&
        !Array.from(url.searchParams.keys()).some(sensitiveKey) &&
        !sensitiveRoute(url.pathname) && !sensitiveRoute(url.hash);
    } catch (_) {
      return false;
    }
  }
  function checkAttrs(kind, attrs) {
    if (!record(attrs, Object.keys(ATTRS[kind] || {}))) return false;
    return Object.entries(attrs).every(([key, value]) => {
      const type = ATTRS[kind][key];
      if (type === "boolean") return typeof value === "boolean";
      if (type === "role") return ROLES.has(value);
      if (type === "rules") {
        return typeof value === "string" &&
          /^(?:[A-Za-z0-9_-]{1,32})(?:,[A-Za-z0-9_-]{1,32}){0,15}$/.test(value);
      }
      if (type === "language") {
        return typeof value === "string" && /^[A-Za-z0-9_+.-]{1,32}$/.test(value);
      }
      if (type === "label") {
        return typeof value === "string" && /^[A-Za-z0-9:_.-]{1,100}$/.test(value);
      }
      if (type === "start") return integer(value, 0, 1000000);
      return false;
    });
  }
  function validateSnapshot(snapshot, targets = []) {
    const errors = [];
    const fail = (code) => {
      if (!errors.includes(code)) errors.push(code);
    };
    if (
      !record(snapshot, ["version", "scope", "title", "source", "blocks", "assets", "warnings"], [
        "version",
        "scope",
        "blocks",
        "assets",
        "warnings",
      ])
    ) return { ok: false, errors: ["INVALID_SNAPSHOT"] };
    if (snapshot.version !== VERSION || !["page", "selection"].includes(snapshot.scope)) {
      fail("INVALID_VERSION_OR_SCOPE");
    }
    if (
      snapshot.scope === "selection" &&
      (Object.hasOwn(snapshot, "title") || Object.hasOwn(snapshot, "source"))
    ) fail("SELECTION_METADATA");
    if (
      snapshot.title !== undefined &&
      (typeof snapshot.title !== "string" || snapshot.title.length > 4096)
    ) fail("INVALID_TITLE");
    if (snapshot.source !== undefined && !publicUrl(snapshot.source)) fail("INVALID_SOURCE");
    if (
      !Array.isArray(snapshot.blocks) || snapshot.blocks.length > LIMITS.nodes ||
      !Array.isArray(snapshot.assets) || snapshot.assets.length > LIMITS.nodes ||
      !Array.isArray(snapshot.warnings) || snapshot.warnings.length > LIMITS.nodes ||
      !Array.isArray(targets) || targets.length > LIMITS.nodes
    ) return { ok: false, errors: ["INVALID_COLLECTION"] };
    const assets = new Map();
    for (const asset of snapshot.assets) {
      if (
        !record(asset, ["id", "kind", "label", "publicHref", "access"], [
          "id",
          "kind",
          "label",
          "access",
        ]) || !integer(asset.id, 1, LIMITS.nodes) || assets.has(asset.id) ||
        !KINDS.has(asset.kind) || !ACCESS.has(asset.access) || typeof asset.label !== "string" ||
        asset.label.length > 4096 ||
        (asset.publicHref !== undefined && !publicUrl(asset.publicHref)) ||
        ((asset.access === "temporary" || asset.access === "page") &&
          asset.publicHref !== undefined)
      ) {
        fail("INVALID_ASSET");
        continue;
      }
      assets.set(asset.id, asset);
    }
    const ids = new Set();
    const depths = new Map();
    let cells = 0;
    const checkRun = (run) => {
      if (!Array.isArray(run) || run.length > LIMITS.nodes) {
        fail("INVALID_RUN");
        return;
      }
      for (const part of run) {
        if (
          !record(part, ["kind", "text", "marks", "href", "assetId", "source"], ["kind", "text"]) ||
          !INLINE.has(part.kind) || typeof part.text !== "string" ||
          part.text.length > LIMITS.snapshotBytes
        ) {
          fail("INVALID_INLINE");
          continue;
        }
        if (
          part.marks !== undefined &&
          (!Array.isArray(part.marks) || part.marks.length > MARKS.size ||
            new Set(part.marks).size !== part.marks.length || part.marks.some((mark) =>
              !MARKS.has(mark)
            ))
        ) fail("INVALID_MARKS");
        if (
          part.source !== undefined && (part.kind !== "math" || typeof part.source !== "boolean")
        ) fail("INVALID_INLINE");
        if (
          part.href !== undefined &&
          !((["link", "image"].includes(part.kind) && publicUrl(part.href)) ||
            (part.kind === "noteRef" && /^#[A-Za-z0-9:_.-]{1,100}$/.test(part.href)))
        ) fail("INVALID_HREF");
        if (
          part.assetId !== undefined &&
          (!assets.has(part.assetId) || !["link", "image"].includes(part.kind) ||
            (part.kind === "image") !== (assets.get(part.assetId).kind === "image"))
        ) fail("INVALID_ASSET_REF");
        if (part.kind === "image" && part.assetId === undefined) fail("INVALID_ASSET_REF");
      }
    };
    for (const block of snapshot.blocks) {
      if (
        !record(block, ["id", "parent", "kind", "level", "run", "text", "attrs", "rows"], [
          "id",
          "parent",
          "kind",
        ]) || !integer(block.id, 1, LIMITS.nodes) || ids.has(block.id) || !BLOCKS.has(block.kind) ||
        !(block.parent === null || ids.has(block.parent))
      ) {
        fail("INVALID_BLOCK");
        continue;
      }
      const depth = block.parent === null ? 1 : depths.get(block.parent) + 1;
      if (depth > LIMITS.depth) fail("INVALID_DEPTH");
      ids.add(block.id);
      depths.set(block.id, depth);
      if (block.kind === "heading" ? !integer(block.level, 1, 6) : block.level !== undefined) {
        fail("INVALID_LEVEL");
      }
      if (block.attrs !== undefined && !checkAttrs(block.kind, block.attrs)) fail("INVALID_ATTRS");
      if (
        block.text !== undefined &&
        (typeof block.text !== "string" || !["code", "math"].includes(block.kind))
      ) fail("INVALID_TEXT");
      if (block.run !== undefined) {
        if (!["paragraph", "heading", "footnote"].includes(block.kind)) fail("INVALID_RUN");
        checkRun(block.run);
      }
      if (block.rows !== undefined) {
        if (
          block.kind !== "table" || !Array.isArray(block.rows) ||
          block.rows.length > LIMITS.tableCells
        ) {
          fail("INVALID_ROWS");
          continue;
        }
        for (const row of block.rows) {
          if (!Array.isArray(row) || row.length > LIMITS.tableCells) {
            fail("INVALID_ROWS");
            continue;
          }
          for (const cell of row) {
            if (
              !record(cell, ["header", "rowSpan", "colSpan", "run"], [
                "header",
                "rowSpan",
                "colSpan",
                "run",
              ]) || typeof cell.header !== "boolean" ||
              !integer(cell.rowSpan, 1, LIMITS.tableCells) ||
              !integer(cell.colSpan, 1, LIMITS.tableCells)
            ) {
              fail("INVALID_CELL");
              continue;
            }
            cells += cell.rowSpan * cell.colSpan;
            if (cells > LIMITS.tableCells) fail("LIMIT_EXCEEDED");
            checkRun(cell.run);
          }
        }
      }
    }
    for (const warning of snapshot.warnings) {
      if (
        !record(warning, ["code", "blockId", "count"], ["code", "count"]) ||
        typeof warning.code !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(warning.code) ||
        !integer(warning.count, 1, LIMITS.nodes) ||
        (warning.blockId !== undefined && !ids.has(warning.blockId))
      ) fail("INVALID_WARNING");
    }
    const targetsSeen = new Set();
    for (const target of targets) {
      if (
        !record(target, ["id", "kind", "href", "access", "loaded"], [
          "id",
          "kind",
          "href",
          "access",
          "loaded",
        ]) || !assets.has(target.id) || targetsSeen.has(target.id) ||
        target.kind !== assets.get(target.id).kind ||
        target.access !== assets.get(target.id).access ||
        !["public", "temporary", "page"].includes(target.access) ||
        typeof target.href !== "string" || target.href.length > LIMITS.snapshotBytes ||
        typeof target.loaded !== "boolean"
      ) {
        fail("INVALID_TARGET");
        continue;
      }
      if (target.access === "public" && !publicUrl(target.href)) fail("INVALID_TARGET");
      if (target.access === "temporary" && !/^https:\/\//i.test(target.href)) {
        fail("INVALID_TARGET");
      }
      if (
        target.access === "page" &&
        !/^(?:data:image\/(?:png|jpeg|gif|webp);base64,|blob:)/i.test(target.href)
      ) fail("INVALID_TARGET");
      targetsSeen.add(target.id);
    }
    try {
      if (
        new TextEncoder().encode(JSON.stringify({ snapshot, targets })).byteLength >
          LIMITS.snapshotBytes
      ) fail("LIMIT_EXCEEDED");
    } catch (_) {
      fail("INVALID_SERIALIZATION");
    }
    return { ok: errors.length === 0, errors };
  }
  globalThis.BrowserToolboxMarkdownContract = Object.freeze({
    VERSION,
    LIMITS,
    validateSnapshot,
    sensitiveKey,
    sensitiveRoute,
    publicUrl,
  });
})();
