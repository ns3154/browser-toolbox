// SPDX-License-Identifier: GPL-3.0-or-later
import { fail, indexSnapshot, selectScope } from "./scope.js";
import { renderTable } from "./tables.js";
import { normalizeTemplate } from "./templates.js";
import { markdownStrings } from "./strings.js";
const SECRET =
  /(?:^|[_-])(?:token|secret|signature|sig|credential|password|passwd|api[_-]?key|authorization|auth|access[_-]?key|private[_-]?key|session|jwt)(?:$|[_-])/i;
function sensitiveFragment(hash) {
  try {
    return decodeURIComponent(hash.slice(1)).split(/[?&;]/).some((part) =>
      SECRET.test(part.split("=", 1)[0])
    );
  } catch {
    return true;
  }
}
function sensitiveAssetLabel(value) {
  let text = String(value || "");
  for (let i = 0; i < 2; i++) {
    text = text.replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
  }
  text = text.replace(/&amp;/gi, "&").replace(/\s+/g, "");
  return /(?:^|[?&#;])(?:token|secret|signature|sig|credential|password|passwd|authorization|auth|api[-_]?key|access[-_]?key|private[-_]?key|session|jwt|x-amz-[\w-]+|x-goog-[\w-]+)=/i
    .test(text);
}
function labelsRequiringRedaction(index) {
  const fragments = new Map();
  for (const asset of index.assets.values()) fragments.set(asset.id, [asset.label]);
  for (const block of index.blocks) {
    const runs = [
      ...(block.run || []),
      ...(block.rows || []).flatMap((row) => row.flatMap((cell) => cell.run || [])),
    ];
    for (const run of runs) {
      if (fragments.has(run.assetId)) fragments.get(run.assetId).push(run.text);
    }
  }
  return new Set(
    [...fragments].filter(([, parts]) =>
      parts.some(sensitiveAssetLabel) || sensitiveAssetLabel(parts.slice(1).join(""))
    ).map(([id]) => id),
  );
}
function sanitizeAssetLabels(snapshot, redacted, labels) {
  if (!redacted.size) return snapshot;
  const names = new Map(snapshot.assets.map((asset) => [
    asset.id,
    asset.kind === "image" ? labels.image : labels.attachment,
  ]));
  const cleanRun = (run) => {
    let previous = null;
    return run.flatMap((part) => {
      if (!redacted.has(part.assetId)) {
        previous = null;
        return [part];
      }
      if (previous === part.assetId) return [];
      previous = part.assetId;
      return [{ ...part, text: names.get(part.assetId) }];
    });
  };
  return {
    ...snapshot,
    assets: snapshot.assets.map((asset) =>
      redacted.has(asset.id) ? { ...asset, label: names.get(asset.id) } : asset
    ),
    blocks: snapshot.blocks.map((block) => ({
      ...block,
      ...(block.run ? { run: cleanRun(block.run) } : {}),
      ...(block.rows
        ? {
          rows: block.rows.map((row) =>
            row.map((cell) => ({
              ...cell,
              run: cleanRun(cell.run),
            }))
          ),
        }
        : {}),
    })),
  };
}
export function safeHref(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    if (sensitiveFragment(url.hash)) return "";
    for (const key of url.searchParams.keys()) {
      if (SECRET.test(key) || /^x-amz-/i.test(key) || /^x-goog-/i.test(key)) return "";
    }
    return url.href.replace(
      /[()<>|\\ ]/g,
      (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
    );
  } catch {
    return "";
  }
}
function shareableHref(value) {
  const safe = safeHref(value);
  if (!safe) return "";
  const host = new URL(safe).hostname.toLowerCase();
  if (
    !host.includes(".") || host.includes(":") || /^\d+(?:\.\d+){3}$/.test(host) ||
    /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example)$/.test(host)
  ) return "";
  return safe;
}
function sourceHref(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET.test(key) || /^x-amz-/i.test(key) || /^x-goog-/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    if (sensitiveFragment(url.hash)) url.hash = "";
    return safeHref(url.href);
  } catch {
    return "";
  }
}
export function formatLocalDate(date = new Date()) {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
function escapeText(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/([`*_[\]<>#])/g, "\\$1")
    .replace(/~{2,}/g, (value) => value.replace(/~/g, "\\~"))
    .replace(/&(?=(?:#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);)/g, "\\&")
    .replace(/^( {0,3})([-+])(?=\s|[-+]*\s*$)/gm, "$1\\$2")
    .replace(/^( {0,3}\d{1,9})([.)])(?=\s)/gm, "$1\\$2");
}
function escapeMath(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(
    /\$/g,
    "\\$",
  );
}
function normalizedRuns(runs) {
  const normalized = (runs || []).map((run) => ({
    ...run,
    text: ["text", "link"].includes(run.kind) ? run.text.replace(/[\t\r\n\f ]+/g, " ") : run.text,
  }));
  for (const run of normalized) {
    if (run.kind !== "text") break;
    run.text = run.text.replace(/^ +/, "");
    if (run.text) break;
  }
  for (let i = normalized.length - 1; i >= 0; i--) {
    const run = normalized[i];
    if (run.kind !== "text") break;
    run.text = run.text.replace(/ +$/, "");
    if (run.text) break;
  }
  for (let i = 1; i < normalized.length; i++) {
    const before = normalized[i - 1], after = normalized[i];
    if (
      ["text", "link"].includes(before.kind) && ["text", "link"].includes(after.kind) &&
      before.text.endsWith(" ")
    ) after.text = after.text.replace(/^ +/, "");
  }
  const merged = [];
  for (const run of normalized) {
    if (run.kind === "text" && !run.text) continue;
    const previous = merged.at(-1);
    if (
      run.kind === "text" && previous?.kind === "text" &&
      JSON.stringify(run.marks || []) === JSON.stringify(previous.marks || [])
    ) previous.text += run.text;
    else merged.push(run);
  }
  return merged;
}
function labelText(s) {
  return escapeText(s).replace(/\r?\n/g, " ");
}
function relativeAsset(path) {
  return typeof path === "string" && /^(?:\.\/|\.\.\/)assets\/[A-Za-z0-9._-]+$/.test(path) &&
    !path.includes("..", path.indexOf("assets/"));
}
function closingLinkLength(text) {
  if (!text.startsWith("](")) return 0;
  let depth = 1, quote = "";
  for (let i = 2; i < text.length && !/[\r\n]/.test(text[i]); i++) {
    const char = text[i];
    if (char === "\\") i++;
    else if (quote) {
      if (char === quote) quote = "";
    } else if ((char === '"' || char === "'") && /\s/.test(text[i - 1])) quote = char;
    else if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return i + 1;
  }
  return 0;
}
export function renderParts(parts, rewrites = null) {
  if (!Array.isArray(parts)) fail("INVALID_PARTS");
  const fragments = new Map();
  for (const part of parts) {
    if (part && typeof part === "object" && part.type === "asset") {
      if (!fragments.has(part.id)) fragments.set(part.id, []);
      fragments.get(part.id).push(String(part.label || ""));
    }
  }
  const redacted = new Set(
    [...fragments].filter(([, labels]) =>
      labels.some(sensitiveAssetLabel) || sensitiveAssetLabel(labels.join(""))
    ).map(([id]) => id),
  );
  let afterLink = "";
  const rendered = parts.map((part) => {
    if (typeof part === "string") {
      if (!afterLink) return part;
      const original = afterLink;
      afterLink = "";
      const closing = closingLinkLength(part);
      return closing ? part.slice(0, closing) + original + part.slice(closing) : original + part;
    }
    if (
      !part || part.type !== "asset" || !Number.isSafeInteger(part.id) ||
      !["image", "attachment"].includes(part.kind)
    ) fail("INVALID_PARTS");
    const labels = markdownStrings(part.locale);
    const kind = part.kind === "image" ? labels.image : labels.attachment;
    const separator = labels.locale.startsWith("zh") ? "" : " ";
    const colon = labels.locale.startsWith("zh") ? "：" : ": ";
    let label = labelText(redacted.has(part.id) ? kind : part.label || kind);
    if (part.table) label = label.replace(/\|/g, "\\|");
    const remote = part.access === "public"
      ? safeHref(part.href)
      : part.access === "blocked"
      ? shareableHref(part.href)
      : "";
    if (rewrites === null) {
      if (remote) return `${part.kind === "image" ? "!" : ""}[${label}](${remote})`;
      return `[${kind}${separator}${labels.unavailable}${colon}${label}]`;
    }
    const entry = rewrites[part.id];
    if (entry?.status === "saved") {
      if (!relativeAsset(entry.path)) fail("INVALID_ASSET_PATH");
      return `${part.kind === "image" ? "!" : ""}[${label}](${entry.path})`;
    }
    if (!entry || !["failed", "excluded", "cancelled"].includes(entry.status)) {
      fail("INVALID_ASSET_RESULT");
    }
    const original = remote ? ` ([${labels.original}](${remote}))` : "";
    if (part.linkedImage) {
      afterLink = original;
      return `[${kind}${separator}${labels.missing}${colon}${label}]`;
    }
    return `[${kind}${separator}${labels.missing}${colon}${label}]` + original;
  }).join("");
  return rendered + afterLink;
}
function join(parts, separator = "\n\n") {
  const out = [];
  parts.filter((x) => x.length).forEach((x, i) => {
    if (i) out.push(separator);
    out.push(...x);
  });
  return out;
}
function prefix(parts, first, rest = first) {
  const out = [];
  let start = true, ever = false;
  for (const part of parts) {
    if (typeof part !== "string") {
      if (start) {
        out.push(ever ? rest : first);
        start = false;
        ever = true;
      }
      out.push(part);
      continue;
    }
    const lines = part.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (start && (lines[i] || i < lines.length - 1)) {
        out.push(ever ? rest : first);
        start = false;
        ever = true;
      }
      if (lines[i]) out.push(lines[i]);
      if (i < lines.length - 1) {
        out.push("\n");
        start = true;
      }
    }
  }
  return out;
}
function codeSpan(text) {
  let n = 1;
  for (const match of text.matchAll(/`+/g)) n = Math.max(n, match[0].length + 1);
  const fence = "`".repeat(n),
    pad = /^`|`$/.test(text) || (/^ | $/.test(text) && /[^ \r\n]/.test(text)) ? " " : "";
  return fence + pad + text + pad + fence;
}
function fenceCode(text, language, style) {
  const mark = style === "tilde" ? "~" : "`";
  const re = style === "tilde" ? /~+/g : /`+/g;
  let n = 3;
  for (const match of text.matchAll(re)) n = Math.max(n, match[0].length + 1);
  const fence = mark.repeat(n),
    lang = /^[A-Za-z0-9_+.-]{1,32}$/.test(language || "") ? language : "";
  return fence + lang + "\n" + text + (text.endsWith("\n") ? "" : "\n") + fence;
}
function footnoteLabel(run) {
  try {
    return decodeURIComponent((run.href || "").replace(/^#/, ""));
  } catch {
    return "";
  }
}
function previewBlock(b) {
  const cleanRun = (run) =>
    (run || []).map((r) => ({
      kind: r.kind,
      text: r.text,
      ...(r.marks ? { marks: [...r.marks] } : {}),
      ...(r.assetId ? { assetId: r.assetId } : {}),
      ...(typeof r.source === "boolean" ? { source: r.source } : {}),
    }));
  return {
    id: b.id,
    parent: b.parent,
    kind: b.kind,
    ...(b.level ? { level: b.level } : {}),
    ...(b.text != null ? { text: b.text } : {}),
    ...(b.run ? { run: cleanRun(b.run) } : {}),
    ...(b.attrs ? { attrs: { ...b.attrs } } : {}),
    ...(b.rows
      ? {
        rows: b.rows.map((row) =>
          row.map((c) => ({
            header: c.header,
            rowSpan: c.rowSpan,
            colSpan: c.colSpan,
            run: cleanRun(c.run),
          }))
        ),
      }
      : {}),
  };
}
export function convertSnapshot(
  { snapshot, selectionSpec = {}, template = {}, generation = 0, namespace = "", locale = "en" } =
    {},
) {
  const labels = markdownStrings(locale);
  const initialIndex = indexSnapshot(snapshot);
  const safeSnapshot = sanitizeAssetLabels(
    snapshot,
    labelsRequiringRedaction(initialIndex),
    labels,
  );
  const index = safeSnapshot === snapshot ? initialIndex : indexSnapshot(safeSnapshot),
    settings = normalizeTemplate(template),
    scope = selectScope(safeSnapshot, index, selectionSpec, settings);
  if (namespace && !/^[A-Za-z0-9_-]{1,32}$/.test(namespace)) fail("INVALID_NAMESPACE");
  const warnings = [
    ...snapshot.warnings.map((w) => ({
      code: String(w.code || "UNKNOWN").slice(0, 80),
      ...(Number.isSafeInteger(w.blockId) ? { blockId: w.blockId } : {}),
      count: Number.isSafeInteger(w.count) ? w.count : 1,
    })),
    ...scope.warnings,
  ];
  const defs = new Map();
  for (const block of scope.blocks) {
    if (block.kind === "footnote" && typeof block.attrs?.label === "string") {
      defs.set(block.attrs.label, block);
    }
  }
  const notes = new Map();
  for (const block of scope.blocks) {
    const runs = [
      ...(block.run || []),
      ...(block.rows || []).flatMap((row) => row.flatMap((cell) => cell.run || [])),
    ];
    for (const run of runs) {
      if (run.kind === "noteRef") {
        const label = footnoteLabel(run);
        if (defs.has(label) && !notes.has(label)) {
          notes.set(label, (namespace ? namespace + "-" : "") + (notes.size + 1));
        }
      }
    }
  }
  const used = new Set();
  function runParts(runs) {
    const out = [];
    const normalized = normalizedRuns(runs);
    for (const [runIndex, original] of normalized.entries()) {
      let run = original, leading = "", trailing = "";
      if (run.kind === "text" && run.marks?.length) {
        leading = /^ */.exec(run.text)[0];
        trailing = leading.length === run.text.length ? "" : / *$/.exec(run.text)[0];
        run = { ...run, text: run.text.slice(leading.length, run.text.length - trailing.length) };
      }
      let p = [];
      if (run.kind === "break") p = ["  \n"];
      else if (run.kind === "code") p = [codeSpan(run.text)];
      else if (run.kind === "math") {
        p = [run.source === false ? escapeText(run.text) : "$" + escapeMath(run.text) + "$"];
      } else if (run.kind === "noteRef") {
        const note = notes.get(footnoteLabel(run));
        p = [note ? `[^${note}]` : escapeText(run.text)];
      } else if ((run.kind === "image" || run.kind === "link") && run.assetId != null) {
        const asset = index.assets.get(run.assetId);
        if (asset) {
          used.add(asset.id);
          const href = asset.access === "public"
            ? safeHref(asset.publicHref)
            : asset.access === "blocked"
            ? shareableHref(asset.publicHref)
            : "";
          p = [{
            type: "asset",
            id: asset.id,
            kind: asset.kind,
            label: run.text || asset.label,
            href,
            access: asset.access,
            locale: labels.locale,
          }];
          const linkedHref = run.kind === "image" ? safeHref(run.href) : "";
          if (linkedHref) {
            p = ["[", { ...p[0], linkedImage: true }, `](${linkedHref})`];
          }
          if (!href) {
            warnings.push({ code: "ASSET_UNAVAILABLE_IN_MD", blockId: currentBlock, count: 1 });
          }
        } else {
          p = [escapeText(run.text)];
          warnings.push({ code: "ASSET_MISSING", blockId: currentBlock, count: 1 });
        }
      } else if (run.kind === "link") {
        const href = safeHref(run.href);
        p = [href ? `[${labelText(run.text)}](${href})` : escapeText(run.text)];
      } else {
        let value = escapeText(run.text);
        const next = normalized[runIndex + 1];
        if (
          run.kind === "text" && !run.marks?.length && value.endsWith("!") &&
          !next?.marks?.length &&
          ((next?.kind === "link" && (next.assetId != null || safeHref(next.href))) ||
            (next?.kind === "image" && safeHref(next.href)))
        ) value = value.slice(0, -1) + "\\!";
        p = [value];
      }
      if (run.text || run.kind !== "text") {
        for (const mark of run.marks || []) {
          const marker = { bold: "**", italic: "*", strike: "~~" }[mark];
          p = [marker, ...p, marker];
        }
      }
      if (leading) out.push(leading);
      if (run.kind !== "text" || run.text) out.push(...p);
      if (trailing) out.push(trailing);
    }
    return out;
  }
  let currentBlock = 0, tableData;
  function children(block) {
    return (index.children.get(block.id) || []).filter((child) => scope.selected.has(child.id));
  }
  function wrapsListItem(block) {
    while (block.kind === "group") {
      const inner = index.children.get(block.id) || [];
      if (inner.length !== 1) return false;
      block = inner[0];
    }
    return block.kind === "item";
  }
  function render(block) {
    currentBlock = block.id;
    const content = () => join([runParts(block.run), ...children(block).map(render)]);
    if (block.kind === "group" || block.kind === "item") return content();
    if (block.kind === "heading") {
      return ["#".repeat(block.level || 1) + " ", ...runParts(block.run)];
    }
    if (block.kind === "paragraph") return runParts(block.run);
    if (block.kind === "code") {
      return [fenceCode(block.text || "", block.attrs?.language, settings.codeFence)];
    }
    if (block.kind === "math") {
      return [
        block.attrs?.source === false
          ? escapeText(block.text || "")
          : "$$\n" + escapeMath(block.text || "") + "\n$$",
      ];
    }
    if (block.kind === "rule") return ["---"];
    if (block.kind === "quote") return prefix(content(), "> ");
    if (block.kind === "list") {
      let n = Number.isSafeInteger(block.attrs?.start) ? block.attrs.start : 1;
      let previous = null, delimiter = ".";
      const out = [];
      for (const item of index.children.get(block.id) || []) {
        if (!scope.selected.has(item.id)) {
          if (block.attrs?.ordered && wrapsListItem(item)) n++;
          continue;
        }
        const body = render(item);
        if (!body.some((part) => typeof part !== "string" || /\S/.test(part))) continue;
        if (block.attrs?.ordered && previous !== null && n !== previous + 1) {
          // 不连续编号需要切成不同的 Markdown 列表，否则后续号码会被忽略。
          delimiter = delimiter === "." ? ")" : ".";
        }
        let marker = block.attrs?.ordered ? `${n}${delimiter} ` : "- ";
        if (block.attrs?.ordered) previous = n++;
        if (typeof item.attrs?.checked === "boolean") {
          marker += item.attrs.checked ? "[x] " : "[ ] ";
        }
        if (out.length) out.push("\n");
        out.push(...prefix(body, marker, " ".repeat(marker.length)));
      }
      return out;
    }
    if (block.kind === "table") {
      const table = renderTable(block, runParts, labels.locale);
      warnings.push(...table.warnings);
      if (scope.kind === "table" && block.id === selectionSpec.blockId) {
        tableData = { csv: table.csv, tsv: table.tsv, warnings: table.warnings };
      }
      return table.parts;
    }
    if (block.kind === "footnote") {
      const note = notes.get(block.attrs?.label);
      return note ? prefix(content(), `[^${note}]: `, "    ") : content();
    }
    return [];
  }
  const roots = (index.children.get(null) || []).filter((block) => scope.selected.has(block.id));
  const body = join(roots.map(render));
  const source = sourceHref(snapshot.source || ""),
    title = typeof snapshot.title === "string" ? snapshot.title : "";
  const pre = [];
  const values = {
    title,
    source,
    date: formatLocalDate(),
    site: source ? new URL(source).hostname : "",
    tags: settings.tags,
  };
  const yaml = settings.yamlFields.filter((key) =>
    Array.isArray(values[key]) ? values[key].length > 0 : Boolean(values[key])
  );
  if (yaml.length) {
    pre.push([
      "---\n",
      ...yaml.flatMap((
        key,
      ) => [
        `${key}: ${
          JSON.stringify(values[key]).replace(
            /[<>&]/g,
            (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
          )
        }\n`,
      ]),
      "---",
    ]);
  }
  const firstHeading = scope.blocks.find((b) => b.kind === "heading" && b.level === 1);
  const firstText = (firstHeading?.run || []).map((r) => r.text).join("").trim();
  if (settings.includeTitle && title && firstText !== title.trim()) {
    pre.push(["# " + escapeText(title)]);
  }
  if (settings.includeSource && source) {
    pre.push([`${labels.source}: [${labelText(source)}](${source})`]);
  }
  const parts = body.length ? join([...pre, body]) : [];
  if (parts.length) parts.push("\n");
  const markdown = renderParts(parts);
  if (new TextEncoder().encode(markdown).length > 5 * 1024 * 1024) fail("LIMIT_EXCEEDED");
  const outline = index.blocks.filter((b) => b.kind === "heading" || b.kind === "table").map((
    b,
  ) => ({
    id: b.id,
    kind: b.kind,
    label: (b.run || []).map((r) => r.text).join("").slice(0, 120) ||
      (b.kind === "table" ? labels.table + " #" + b.id : labels.heading + " #" + b.id),
    ...(b.kind === "heading" ? { level: b.level || 1 } : {}),
  }));
  const stats = {
    blocks: scope.blocks.length,
    headings: scope.blocks.filter((b) => b.kind === "heading").length,
    tables: scope.blocks.filter((b) => b.kind === "table").length,
    code: scope.blocks.filter((b) => b.kind === "code").length,
    images: parts.filter((p) => typeof p !== "string" && p.kind === "image").length,
    characters: markdown.length,
  };
  return {
    generation,
    markdown,
    parts,
    previewBlocks: scope.blocks.map(previewBlock),
    usedAssetIds: [...used],
    warnings,
    stats,
    outline,
    diff: scope.diff,
    articleCandidates: scope.articleCandidates,
    ...(tableData ? { tableData } : {}),
  };
}
