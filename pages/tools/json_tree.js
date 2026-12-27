// SPDX-License-Identifier: GPL-3.0-or-later
const formatter = globalThis.BrowserToolboxDocumentFormatters;
const MAX_HIGHLIGHTS_PER_TOKEN = 32;
export const MAX_QUERY_LENGTH = 1024;

// 只给容器生成折叠标识。原始序号能区分重复键，也不会随显示排序改变。
export function indexJsonTree(root, sortOrder = "original") {
  const rows = [];
  function visit(value, parent, index, entry, comma) {
    const row = { value, parent, index, entry, comma, start: rows.length };
    rows.push(row);
    const size = value.entries?.length || value.items?.length;
    if (size) {
      row.id = parent ? `${parent.id}.${index}` : "root";
      let order;
      if (value.entries && sortOrder !== "original") {
        const direction = sortOrder === "descending" ? -1 : 1;
        order = value.entries.map((_, i) => i).sort((a, b) =>
          direction * formatter.compareCodePoints(
            value.entries[a].keyValue,
            value.entries[b].keyValue,
          )
        );
      }
      for (let i = 0; i < size; i++) {
        const original = order ? order[i] : i;
        const child = value.entries?.[original];
        visit(child?.value ?? value.items[original], row, original, child, i < size - 1);
      }
    } else if (value.raw == null) {
      // 空容器是叶子值，也可直接搜索 {} 或 []。
      row.token = { kind: "punctuation", raw: value.kind === "object" ? "{}" : "[]" };
    }
    // 半开区间覆盖整棵子树，折叠时直接跳过后代。
    row.end = rows.length;
  }
  if (root) visit(root, null, 0, null, false);
  return rows;
}

export function jsonFieldPath(row, jsonPath = false) {
  const parts = [];
  for (let item = row; item.parent; item = item.parent) {
    if (!item.entry) {
      parts.push(`[${item.index}]`);
      continue;
    }
    const name = item.entry.keyValue;
    // JSONPath 成员名不能包含孤立的代理码元。普通字段路径仍可显示其转义写法。
    if (jsonPath && /[\uD800-\uDFFF]/u.test(name)) return null;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      parts.push((jsonPath || item.parent.parent ? "." : "") + name);
    } else {
      parts.push(`[${JSON.stringify(name)}]`);
    }
  }
  return (jsonPath || !parts.length ? "$" : "") + parts.reverse().join("");
}

export function jsonRawValue(value) {
  if (value.kind === "string") return JSON.parse(value.raw);
  if (value.raw != null) return value.raw;
  // 容器按原始顺序紧凑输出，不能用 JSON.parse 重建而丢失重复键和数字原文。
  return formatter.renderJsonNode(value, 0, { compact: true, sortOrder: "original" });
}

// 匹配解码后的键和值，展示时把 UTF-16 偏移映射回带引号、带转义的原文。
// 每个转义序列只扫描一次，两个 \uXXXX 组成的字符也能完整标记。
function rawRanges(token, text, pattern) {
  let source = 1, decoded = 0;
  function offset(index) {
    if (text === token.raw) return index;
    while (decoded < index) {
      source += token.raw[source] !== "\\" ? 1 : token.raw[source + 1] === "u" ? 6 : 2;
      decoded++;
    }
    return source;
  }
  const ranges = [];
  for (const match of text.matchAll(pattern)) {
    // 超长重复串整段着色，避免一个值生成数十万个 DOM 节点。
    if (ranges.length === MAX_HIGHLIGHTS_PER_TOKEN) return [[0, token.raw.length]];
    ranges.push([offset(match.index), offset(match.index + match[0].length)]);
  }
  return ranges;
}

export function searchJsonTree(rows, query, scope = "all") {
  const matches = [];
  const open = new Set();
  if (!query || query.length > MAX_QUERY_LENGTH) return { matches, open };
  const literal = query.replace(/[$.*+?^{}()|[\]\\]/g, "\\$&");
  const test = new RegExp(literal, "iu");
  const pattern = new RegExp(literal, "giu");
  const escaped = query.includes("\\");
  function matchedText(token, key) {
    if (token?.raw == null || (key == null ? scope === "keys" : scope === "values")) return null;
    const text = key ?? (token.kind === "string" ? JSON.parse(token.raw) : token.raw);
    if (test.test(text)) return text;
    // 也允许直接搜索空引号和粘贴的转义写法，但不把引号当成每个字符串的内容。
    if (
      (query === '""' && token.raw === '""') ||
      (escaped && token.kind === "string" && test.test(token.raw.slice(1, -1)))
    ) {
      return token.raw;
    }
    return null;
  }
  for (const row of rows) {
    if (
      matchedText(row.entry?.key, row.entry?.keyValue) == null &&
      matchedText(row.token ?? row.value) == null
    ) continue;
    matches.push(row);
    for (let item = row.id ? row : row.parent; item && !open.has(item); item = item.parent) {
      open.add(item);
    }
  }
  function ranges(token, key) {
    const text = matchedText(token, key);
    return text == null ? [] : rawRanges(token, text, pattern);
  }
  return { matches, open, ranges };
}

// 搜索覆盖全部节点。只把当前位置附近的行和它们的共同祖先交给 DOM。
export function jsonTreePage(rows, closed, anchor, limit = 3001) {
  const visible = [];
  let position = 0;
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row === anchor) position = visible.length;
    visible.push(row);
    i = row.id && closed(row) ? row.end : i + 1;
    if (visible.length > position + limit && (!anchor || i > anchor.start)) break;
  }
  if (visible.length <= limit) return { page: visible, limited: false };
  const start = position >= limit - 1 ? position - Math.floor(limit / 2) : 0;
  const ancestors = [];
  for (let item = visible[start].parent; item; item = item.parent) ancestors.push(item);
  const page = ancestors.reverse().concat(visible.slice(start, start + limit - ancestors.length));
  return { page, limited: true };
}
