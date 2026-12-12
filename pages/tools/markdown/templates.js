// SPDX-License-Identifier: GPL-3.0-or-later
const FIELDS = new Set([
  "id",
  "name",
  "version",
  "scope",
  "includeTitle",
  "includeSource",
  "codeFence",
  "yamlFields",
  "tags",
  "host",
  "path",
  "includeRuleIds",
  "excludeRuleIds",
  "rules",
]);
const ID = /^[A-Za-z0-9_-]{1,32}$/;
const PART =
  /^(?:[a-z][a-z0-9-]*)?(?:#[A-Za-z_][A-Za-z0-9_-]*)?(?:\.[A-Za-z_][A-Za-z0-9_-]*)?(?:\[role=(?:main|article|navigation|complementary|contentinfo|banner|region|group)\])?$/;
const YAML_FIELDS = new Set(["title", "source", "date", "site", "tags"]);
function invalid() {
  throw Object.assign(new Error("INVALID_TEMPLATE"), { code: "INVALID_TEMPLATE" });
}
function validSelector(selector) {
  if (
    typeof selector !== "string" || !selector || selector.length > 160 ||
    selector !== selector.trim() || /[,:\\]/.test(selector) || />\s*>/.test(selector) ||
    /^>|>$/.test(selector)
  ) return false;
  const parts = selector.split(/\s*>\s*|\s+/);
  return parts.length <= 4 && parts.every((part) => part && PART.test(part));
}
export function normalizeTemplate(value = {}) {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((k) => !FIELDS.has(k))
  ) invalid();
  const {
    id = "raw",
    name = "原样整页",
    version = 1,
    scope = "page",
    includeTitle = true,
    includeSource = true,
    codeFence = "backtick",
    yamlFields = [],
    tags = [],
    host = "",
    path = "",
    includeRuleIds = [],
    excludeRuleIds = [],
    rules = [],
  } = value;
  if (
    typeof id !== "string" || !ID.test(id) || typeof name !== "string" || !name.trim() ||
    name.length > 128 || version !== 1 || !["page", "article"].includes(scope) ||
    typeof includeTitle !== "boolean" || typeof includeSource !== "boolean" ||
    !["backtick", "tilde"].includes(codeFence)
  ) invalid();
  if (
    !Array.isArray(yamlFields) || yamlFields.some((x) => !YAML_FIELDS.has(x)) ||
    new Set(yamlFields).size !== yamlFields.length
  ) invalid();
  if (
    !Array.isArray(tags) || tags.length > 20 ||
    tags.some((tag) =>
      typeof tag !== "string" || !tag.trim() || Array.from(tag.trim()).length > 64 ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(tag) ||
      /\$\{|\{\{|<\s*\/?\s*[A-Za-z!][^>]*>/.test(tag)
    )
  ) invalid();
  if (
    typeof host !== "string" ||
    (host &&
      (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes("..") ||
        host.length > 253))
  ) invalid();
  if (
    typeof path !== "string" ||
    (path && (!path.startsWith("/") || /[?#\s\\]/.test(path) || path.length > 512))
  ) invalid();
  if (!Array.isArray(rules) || rules.length > 16) invalid();
  const ids = new Set();
  for (const rule of rules) {
    if (
      !rule || typeof rule !== "object" || Array.isArray(rule) || Object.keys(rule).some((k) =>
        !["id", "selector"].includes(k)
      ) || typeof rule.id !== "string" || !ID.test(rule.id) || ids.has(rule.id) ||
      !validSelector(rule.selector)
    ) invalid();
    ids.add(rule.id);
  }
  for (const list of [includeRuleIds, excludeRuleIds]) {
    if (
      !Array.isArray(list) || new Set(list).size !== list.length ||
      list.some((x) => typeof x !== "string" || !ids.has(x))
    ) invalid();
  }
  return {
    id,
    name,
    version,
    scope,
    includeTitle,
    includeSource,
    codeFence,
    yamlFields: [...yamlFields],
    tags: tags.map((tag) => tag.trim()),
    host,
    path,
    includeRuleIds: [...includeRuleIds],
    excludeRuleIds: [...excludeRuleIds],
    rules: rules.map(({ id, selector }) => ({ id, selector })),
  };
}
export const BUILTIN_TEMPLATES = Object.freeze([
  Object.freeze(normalizeTemplate({ id: "raw", name: "原样整页" })),
  Object.freeze(normalizeTemplate({ id: "article", name: "干净正文", scope: "article" })),
  Object.freeze(normalizeTemplate({ id: "technical", name: "技术文档", scope: "article" })),
  Object.freeze(
    normalizeTemplate({
      id: "note",
      name: "带来源的笔记",
      scope: "article",
      yamlFields: ["title", "source", "date", "site"],
    }),
  ),
]);
export function matchTemplate(items, { host = "", path = "", selectedId } = {}) {
  if (!Array.isArray(items)) invalid();
  const normalized = items.map(normalizeTemplate);
  if (selectedId) {
    const chosen = normalized.find((item) => item.id === selectedId) ||
      BUILTIN_TEMPLATES.find((item) => item.id === selectedId);
    if (chosen) return chosen;
  }
  return normalized.filter((item) =>
    item.host && item.host === host && (!item.path || path.startsWith(item.path))
  ).sort((a, b) => b.path.length - a.path.length)[0] || BUILTIN_TEMPLATES[0];
}
export function templateRulePreview(snapshot, template) {
  const t = normalizeTemplate(template), counts = new Map(t.rules.map((rule) => [rule.id, []]));
  for (const block of snapshot.blocks || []) {
    for (const id of String(block.attrs?.ruleIds || "").split(",")) {
      if (counts.has(id)) counts.get(id).push(block.id);
    }
  }
  return t.rules.map((rule) => ({
    id: rule.id,
    count: counts.get(rule.id).length,
    blockIds: counts.get(rule.id),
    included: t.includeRuleIds.includes(rule.id),
    excluded: t.excludeRuleIds.includes(rule.id),
  }));
}
globalThis.BrowserToolboxMarkdownTemplates = Object.freeze({
  BUILTIN_TEMPLATES,
  normalizeTemplate,
  matchTemplate,
  templateRulePreview,
});
