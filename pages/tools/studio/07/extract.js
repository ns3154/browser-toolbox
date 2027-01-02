// SPDX-License-Identifier: GPL-3.0-or-later
import {
  columnSlice,
  formatPath,
  getNode,
  jsonText,
  MISSING,
  nodeText,
  normalizeDecimal,
  parsePath,
  parseStrictJson,
  queryPath,
  writeCsv,
} from "../shared/data/index.js";
import { assertInputBudget, byteLength, diagnostic, LIMITS } from "../shared/limits.js";

// 比较键包含类型。结构值递归规范化数字，原始输出始终从解析节点读取。
function identity(node) {
  switch (node.type) {
    case "number":
      return ["number", normalizeDecimal(node.raw)];
    case "object":
      return [
        "object",
        node.entries.map((e) => [e.keyValue, identity(e.value)]).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0
        ),
      ];
    case "array":
      return ["array", node.items.map(identity)];
    default:
      return [node.type, nodeText(node)];
  }
}
function pathAt(text, index) {
  try {
    return parsePath(text);
  } catch (e) {
    throw Object.assign(e, {
      index,
      fragment: text.slice(e.offset, e.offset + 16),
      column: e.offset + 1,
    });
  }
}
function budget(bytes) {
  if (bytes > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
}
function describe(root, base) {
  const fields = new Map(), tokens = [], baseName = formatPath(base);
  let remaining = LIMITS.textBytes;
  function visit(n) {
    if (remaining < 0 || tokens.length >= 3000) return;
    if (n.type === "array") {
      for (const item of n.items) {
        visit(item);
        if (remaining < 0 || tokens.length >= 3000) break;
      }
    } else if (n.type === "object") {
      for (const e of n.entries) {
        const path = e.value.path.map((k, i) =>
          typeof k === "number" && typeof base[i] !== "number" ? null : k
        );
        const name = formatPath(path);
        if ((remaining -= name.length) < 0) return;
        if (fields.size < 80 && name !== baseName) fields.set(name, e.keyValue);
        tokens.push({ start: e.key.start, end: e.key.end, type: "key", path: name });
        visit(e.value);
        if (remaining < 0 || tokens.length >= 3000) break;
      }
    } else tokens.push({ start: n.start, end: n.end, type: n.type });
  }
  visit(root);
  return { fields: [...fields], tokens };
}
export function extract(
  {
    text,
    paths,
    record = "",
    selected = 0,
    keyColumn = selected,
    mode = "keep",
    choices = null,
    missing = "blank",
    placeholder = "",
    blankNull = false,
    protect = true,
    separator = ",",
    format = "lines",
  },
) {
  assertInputBudget("json.extract", ...paths, record, placeholder, separator);
  const { root } = parseStrictJson(text);
  const parsed = paths.map(pathAt);
  const first = parsed[0], auto = first.slice(0, first.lastIndexOf(null) + 1);
  const base = record ? pathAt(record, -1) : auto;
  if (!record && auto.filter((k) => k === null).length > 1) {
    throw Object.assign(diagnostic("EXPAND"), { fragment: formatPath(auto) });
  }
  const relative = parsed.map((path) => {
    if (base.some((k, i) => path[i] !== k) || path.slice(base.length).includes(null)) {
      throw diagnostic("UNALIGNED");
    }
    return path.slice(base.length);
  });
  const names = relative.map((path, i) =>
    path.length === 1 && typeof path[0] === "string"
      ? path[0]
      : formatPath(path.length ? path : parsed[i])
  );
  if (new Set(names).size !== names.length) {
    relative.forEach((path, i) => names[i] = formatPath(path));
  }
  if (new Set(names).size !== names.length || !parsed[selected]) throw diagnostic("UNALIGNED");
  const records = queryPath(root, base);
  if (
    records.length + 1 > LIMITS.tableRows || (records.length + 1) * paths.length > LIMITS.tableCells
  ) throw diagnostic("LIMIT_EXCEEDED");
  const summary = {
    base: formatPath(base),
    names,
    hits: paths.map(() => 0),
    aligned: records.length,
    absent: 0,
    ...(text.length <= LIMITS.manualBytes ? describe(root, base) : { fields: [], tokens: [] }),
  };
  const placeholderBytes = missing === "custom" ? byteLength(placeholder) : 0;
  let bytes = 0;
  const groups = new Map(), seen = new Set(), rows = [], duplicates = new Map();
  let comparisonBytes = 0;
  for (const [index, recordNode] of records.entries()) {
    const nodes = relative.map((path, i) => {
      const n = getNode(recordNode, path);
      if (n === MISSING) summary.absent++;
      else summary.hits[i]++;
      bytes += n === MISSING ? placeholderBytes : n.end - n.start;
      budget(bytes);
      return n;
    });
    if (missing === "skip" && nodes.includes(MISSING)) continue;
    const row = {
      num: index + 1,
      parent: recordNode.path.filter((k) => typeof k === "number"),
      nodes,
      line: recordNode.line,
    };
    const ids = nodes.map(identity),
      key = JSON.stringify(ids[mode === "key" ? keyColumn : selected]),
      whole = mode === "keep" ? "" : JSON.stringify(ids);
    comparisonBytes += key.length + whole.length;
    // 比较键含类型与结构描述，限制扩展后的临时存储。
    if (comparisonBytes > LIMITS.textBytes * 4) throw diagnostic("LIMIT_EXCEEDED");
    if (duplicates.has(key)) {
      summary.duplicateCount = (summary.duplicateCount ?? 0) + 1;
      summary.duplicate ??= nodeText(nodes[selected]).slice(0, 60);
    } else duplicates.set(key, index);
    if (mode === "row" && seen.has(whole)) continue;
    if (mode === "row") seen.add(whole);
    if (mode === "key") {
      if (!groups.has(key)) groups.set(key, new Map());
      const variants = groups.get(key);
      if (!variants.has(whole)) variants.set(whole, row);
    }
    rows.push(row);
  }
  const conflicts = [], keep = new Set();
  for (const variants of groups.values()) {
    const numbers = Array.from(variants.values(), (r) => r.num);
    if (numbers.length === 1) keep.add(numbers[0]);
    else {
      if (choices) {
        const choice = choices[conflicts.length];
        if (!numbers.includes(choice)) throw diagnostic("STALE_RESULT");
        keep.add(choice);
      }
      conflicts.push(numbers);
    }
  }
  const pending = conflicts.length > 0 && !choices;
  // 冲突待选期间不提前去掉任何一行，包括完全相同的行。
  const output = mode === "key" && !pending ? rows.filter((r) => keep.has(r.num)) : rows;
  const missingText = missing === "custom" ? placeholder : "";
  const display = (n) =>
    n === MISSING ? missingText : n.type === "null" && blankNull ? "" : nodeText(n);
  const table = output.map((r) => r.nodes.map(display));
  const csv = writeCsv([names, ...table], { protect });
  const slice = output.length
    ? columnSlice(output.map((r) => r.nodes[selected]), {
      rowNumbers: output.map((r) => r.num),
      columnNumber: selected + 1,
      missingText,
    })
    : null;
  const values = table.map((row) => row[selected]);
  let copy;
  if (format === "json") {
    let size = 2;
    const keys = names.map((name) => JSON.stringify(name)), lengths = keys.map(byteLength);
    const parts = output.map(({ nodes }) => {
      const parts = [];
      nodes.forEach((n, i) => {
        if (n !== MISSING) {
          const key = keys[i];
          size += lengths[i] + 2;
          budget(size);
          const raw = jsonText(n);
          size += byteLength(raw);
          budget(size);
          parts.push(key + ":" + raw);
        }
      });
      return "{" + parts.join(",") + "}";
    });
    copy = "[" + parts.join(",") + "]";
  } else if (format === "table") {
    copy = writeCsv([names, ...table], { delimiter: "\t", protect }).text;
  } else {
    const joiner = format === "join" ? separator : "\n";
    budget(Math.max(0, values.length - 1) * byteLength(joiner));
    copy = values.join(joiner);
  }
  assertInputBudget("json.extract", copy);
  return {
    ...summary,
    csv,
    slice,
    copy,
    pending,
    conflicts,
    after: groups.size,
    values,
    rows: output.map(({ num, parent, line, nodes }, i) => ({
      num,
      parent,
      line,
      cells: table[i],
      types: nodes.map((n) => n.type),
      starts: nodes.map((n) => n.start),
    })),
  };
}

export function calculate(options) {
  try {
    return { result: extract(options) };
  } catch (e) {
    const { code = "INVALID_JSON", line, column, index, fragment, offset } = e;
    return { error: { code, line, column, index, fragment, offset } };
  }
}
