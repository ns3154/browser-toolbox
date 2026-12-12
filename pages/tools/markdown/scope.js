// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../lib/browser_toolbox/tools/markdown_contract.js";
const KINDS = new Set([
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
const ATTRS = new Set([
  "role",
  "ruleIds",
  "ordered",
  "start",
  "checked",
  "language",
  "display",
  "source",
  "label",
  "partial",
  "nested",
  "complex",
]);
export function fail(code) {
  throw Object.assign(new Error(code), { code });
}
function validateRun(run) {
  if (run == null) return;
  if (!Array.isArray(run)) fail("INVALID_SNAPSHOT");
  for (const p of run) {
    if (
      !p || !INLINE.has(p.kind) || typeof p.text !== "string" ||
      (p.href != null && typeof p.href !== "string") ||
      (p.assetId != null && (!Number.isSafeInteger(p.assetId) || p.assetId < 1))
    ) fail("INVALID_SNAPSHOT");
    if (
      p.marks != null &&
      (!Array.isArray(p.marks) || p.marks.some((x) => !["bold", "italic", "strike"].includes(x)))
    ) fail("INVALID_SNAPSHOT");
  }
}
export function indexSnapshot(snapshot) {
  if (
    !snapshot || snapshot.version !== 1 || !["page", "selection"].includes(snapshot.scope) ||
    !Array.isArray(snapshot.blocks) || !Array.isArray(snapshot.assets) ||
    !Array.isArray(snapshot.warnings)
  ) fail("INVALID_SNAPSHOT");
  const validation = globalThis.BrowserToolboxMarkdownContract.validateSnapshot(snapshot, []);
  if (!validation.ok) {
    fail(validation.errors.includes("LIMIT_EXCEEDED") ? "LIMIT_EXCEEDED" : "INVALID_SNAPSHOT");
  }
  if (
    new TextEncoder().encode(JSON.stringify(snapshot)).length > 2097152 ||
    snapshot.blocks.length > 50000
  ) fail("LIMIT_EXCEEDED");
  const { blocks } = snapshot,
    byId = new Map(),
    children = new Map([[null, []]]),
    depth = new Map(),
    positions = new Map(),
    end = new Map(),
    stack = [];
  let cells = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (
      !b || !Number.isSafeInteger(b.id) || b.id < 1 || byId.has(b.id) || !KINDS.has(b.kind) ||
      (b.parent !== null && !byId.has(b.parent))
    ) fail("INVALID_SNAPSHOT");
    const d = b.parent === null ? 0 : depth.get(b.parent) + 1;
    if (d > 100) fail("LIMIT_EXCEEDED");
    // 父节点离开前序栈后不能再次出现。
    while (stack.length && stack.at(-1) !== b.parent) end.set(stack.pop(), i);
    if (b.parent !== null && stack.at(-1) !== b.parent) fail("INVALID_SNAPSHOT");
    stack.push(b.id);
    if (
      (b.text != null && typeof b.text !== "string") ||
      (b.level != null && (!Number.isInteger(b.level) || b.level < 1 || b.level > 6))
    ) fail("INVALID_SNAPSHOT");
    if (
      b.attrs != null &&
      (typeof b.attrs !== "object" || Array.isArray(b.attrs) ||
        Object.entries(b.attrs).some(([k, v]) =>
          !ATTRS.has(k) || !["string", "number", "boolean"].includes(typeof v)
        ))
    ) fail("INVALID_SNAPSHOT");
    validateRun(b.run);
    if (b.rows != null) {
      if (b.kind !== "table" || !Array.isArray(b.rows)) fail("INVALID_SNAPSHOT");
      for (const row of b.rows) {
        if (!Array.isArray(row)) fail("INVALID_SNAPSHOT");
        for (const c of row) {
          if (
            !c || typeof c.header !== "boolean" || !Number.isInteger(c.rowSpan) ||
            !Number.isInteger(c.colSpan) || c.rowSpan < 1 || c.colSpan < 1
          ) fail("INVALID_SNAPSHOT");
          cells += c.rowSpan * c.colSpan;
          if (cells > 50000) fail("LIMIT_EXCEEDED");
          validateRun(c.run);
        }
      }
    }
    byId.set(b.id, b);
    depth.set(b.id, d);
    positions.set(b.id, i);
    children.get(b.parent).push(b);
    children.set(b.id, []);
  }
  while (stack.length) end.set(stack.pop(), blocks.length);
  const assets = new Map();
  for (const a of snapshot.assets) {
    if (
      !a || !Number.isSafeInteger(a.id) || a.id < 1 || assets.has(a.id) ||
      !["image", "attachment"].includes(a.kind) || typeof a.label !== "string" ||
      !["public", "temporary", "page", "blocked"].includes(a.access) ||
      (a.publicHref != null && typeof a.publicHref !== "string")
    ) fail("INVALID_SNAPSHOT");
    assets.set(a.id, a);
  }
  return { blocks, byId, children, depth, positions, end, assets };
}
function hasRule(b, rules) {
  return typeof b.attrs?.ruleIds === "string" &&
    b.attrs.ruleIds.split(",").some((x) => rules.includes(x));
}
export function articleChoices(index, template = {}) {
  const scores = new Map();
  for (let i = index.blocks.length - 1; i >= 0; i--) {
    const b = index.blocks[i],
      runs = [...(b.run || []), ...(b.rows || []).flatMap((r) => r.flatMap((c) => c.run || []))],
      s = scores.get(b.id) || { total: 0, linked: 0, rich: 0, paragraphs: 0 };
    s.total += (b.text || "").length;
    for (const run of runs) {
      s.total += run.text.length;
      if (run.kind === "link") s.linked += run.text.length;
    }
    if (b.kind === "code" || b.kind === "table") s.rich++;
    if (b.kind === "paragraph") s.paragraphs++;
    scores.set(b.id, s);
    if (b.parent !== null) {
      const p = scores.get(b.parent) || { total: 0, linked: 0, rich: 0, paragraphs: 0 };
      for (const k of Object.keys(p)) p[k] += s[k];
      scores.set(b.parent, p);
    }
  }
  const rules = template.includeRuleIds || [];
  let cs = index.blocks.filter((b) => b.kind === "group" && rules.length && hasRule(b, rules));
  if (!cs.length) {
    cs = index.blocks.filter((b) =>
      b.kind === "group" && ["article", "main"].includes(b.attrs?.role)
    );
  }
  const ids = new Set(cs.map((b) => b.id));
  cs = cs.filter((b) => {
    for (let p = b.parent; p !== null; p = index.byId.get(p).parent) if (ids.has(p)) return false;
    return true;
  });
  return cs.map((b) => {
    const s = scores.get(b.id), effective = Math.max(0, s.total - s.linked);
    return {
      id: b.id,
      score: effective + s.rich * 200 + Math.min(s.paragraphs, 10) * 10,
      label: (b.attrs?.role || "group") + " #" + b.id,
      effective,
      rich: s.rich,
    };
  }).sort((a, b) => b.score - a.score || index.positions.get(a.id) - index.positions.get(b.id));
}
function subtree(index, id, set) {
  const start = index.positions.get(id);
  if (start == null) fail("INVALID_SCOPE");
  for (let i = start; i < index.end.get(id); i++) set.add(index.blocks[i].id);
}
function addAncestors(index, selected) {
  for (const id of [...selected]) {
    for (let p = index.byId.get(id).parent; p !== null; p = index.byId.get(p).parent) {
      selected.add(p);
    }
  }
}
export function selectScope(snapshot, index, spec = {}, template = {}) {
  const kind = spec.kind || snapshot.scope;
  if (
    !["page", "selection", "article", "section", "region", "table"].includes(kind) ||
    (snapshot.scope === "selection" && ["page", "article"].includes(kind))
  ) fail("INVALID_SCOPE");
  const selected = new Set(), warnings = [], candidates = articleChoices(index, template);
  let applyPageExclusions = kind === "page";
  if (kind === "page" || kind === "selection") { for (const b of index.blocks) selected.add(b.id); }
  else if (kind === "article") {
    const choice = spec.blockId != null
      ? candidates.find((c) => c.id === spec.blockId)
      : candidates[0];
    if (spec.blockId != null && !choice) fail("INVALID_SCOPE");
    if (
      !choice ||
      (spec.blockId == null &&
        ((choice.effective < 120 && !choice.rich) ||
          (candidates[1] && candidates[1].score >= choice.score * 0.8)))
    ) {
      warnings.push({ code: "NO_ARTICLE", count: 1 });
      for (const b of index.blocks) selected.add(b.id);
      applyPageExclusions = true;
    } else {
      subtree(index, choice.id, selected);
      for (const b of index.blocks) {
        if (
          selected.has(b.id) && b.id !== choice.id && b.kind === "group" &&
          (["nav", "aside", "header", "footer"].includes(b.attrs?.role) ||
            hasRule(b, template.excludeRuleIds || []))
        ) {
          const removed = new Set();
          subtree(index, b.id, removed);
          for (const id of removed) selected.delete(id);
        }
      }
    }
  } else if (kind === "section") {
    const h = index.byId.get(spec.blockId);
    if (!h || h.kind !== "heading") fail("INVALID_SCOPE");
    const start = index.positions.get(h.id);
    let end = index.blocks.length;
    for (let i = start + 1; i < index.blocks.length; i++) {
      if (index.blocks[i].kind === "heading" && (index.blocks[i].level || 1) <= (h.level || 1)) {
        end = i;
        break;
      }
    }
    for (let i = start; i < end; i++) selected.add(index.blocks[i].id);
  } else if (kind === "region") {
    if (
      !Array.isArray(spec.includeIds) || !spec.includeIds.length ||
      (spec.excludeIds != null && !Array.isArray(spec.excludeIds))
    ) fail("INVALID_SCOPE");
    for (const id of spec.includeIds) subtree(index, id, selected);
    for (const id of spec.excludeIds || []) {
      const removed = new Set();
      subtree(index, id, removed);
      for (const item of removed) selected.delete(item);
    }
  } else {
    const table = index.byId.get(spec.blockId);
    if (!table || table.kind !== "table") fail("INVALID_SCOPE");
    selected.add(table.id);
  }
  if (applyPageExclusions && template.excludeRuleIds?.length) {
    for (const b of index.blocks) {
      if (selected.has(b.id) && b.kind === "group" && hasRule(b, template.excludeRuleIds)) {
        const removed = new Set();
        subtree(index, b.id, removed);
        for (const id of removed) selected.delete(id);
      }
    }
  }
  addAncestors(index, selected);
  const blocks = index.blocks.filter((b) => selected.has(b.id));
  if (!blocks.some((b) => !["group", "list", "item", "quote"].includes(b.kind))) {
    warnings.push({ code: "EMPTY_SCOPE", count: 1 });
  }
  const diff = [],
    names = { heading: "HEADING_REMOVED", table: "TABLE_REMOVED", code: "CODE_REMOVED" };
  for (const b of index.blocks) {
    if (selected.has(b.id)) continue;
    if (names[b.kind]) {
      diff.push({
        code: names[b.kind],
        blockId: b.id,
        count: 1,
        label: (b.run || []).map((r) => r.text).join("").slice(0, 100) || b.text?.slice(0, 100) ||
          b.kind,
      });
    }
    const count = [
      ...(b.run || []),
      ...(b.rows || []).flatMap((row) => row.flatMap((c) => c.run || [])),
    ].filter((r) => r.kind === "image").length;
    if (count) diff.push({ code: "IMAGE_REMOVED", blockId: b.id, count, label: "image" });
  }
  return {
    kind,
    blocks,
    selected,
    warnings,
    diff,
    articleCandidates: candidates.map(({ id, score, label }) => ({ id, score, label })),
  };
}
