// SPDX-License-Identifier: GPL-3.0-or-later
import {
  formatPath,
  jsonBudget,
  nodeText,
  normalizeDecimal,
  parsePath,
  parseStrictJson,
  writeCsv,
} from "../shared/data/index.js";
import { byteLength, diagnostic, LIMITS } from "../shared/limits.js";

function problem(text, error) {
  const { line, column, offset, key, code } = error;
  const issue = { line, column, offset, key, code };
  if (code === "INVALID_JSON" && text[offset] === "{") {
    const left = text.slice(0, offset).trimEnd();
    if (left.endsWith("}")) {
      issue.fix = left.length;
      issue.previous = line - (text.slice(left.length, offset).match(/\r\n?|\n/g)?.length ?? 0);
    }
  }
  return issue;
}

function scalar(node) {
  return node.type === "number" ? normalizeDecimal(node.raw) : nodeText(node);
}

function match(path, pattern) {
  return pattern.length === path.length &&
    pattern.every((p, i) => p === null ? typeof path[i] === "number" : p === path[i]);
}

export function compare({ A, B, field = "", ignore = "" }) {
  jsonBudget(A, B);
  jsonBudget(field, ignore);
  const texts = { A, B }, errors = {}, roots = {};
  for (const slot of ["A", "B"]) {
    try {
      if (texts[slot].trim()) roots[slot] = parseStrictJson(texts[slot]).root;
    } catch (error) {
      errors[slot] = problem(texts[slot], error);
    }
  }
  if (!roots.A || !roots.B) return { errors };
  const unique = new Map();
  for (const line of ignore.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const path = parsePath(line.trim());
    unique.set(formatPath(path), path);
  }
  const patterns = Array.from(unique.values());
  if (
    field &&
    patterns.some((p) => p.at(-1) === field && (p.at(-2) === null || typeof p.at(-2) === "number"))
  ) {
    throw diagnostic("KEY_IGNORED");
  }
  const ignored = (node) => node && patterns.some((p) => match(node.path, p));
  const changes = [], groups = [], same = [], unchanged = [], orders = [];
  const counts = { value: 0, type: 0, added: 0, removed: 0 };
  let nodes = 0, bytes = 0, pending = 0;
  function reserve(n) {
    bytes += n;
    if (bytes > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
  }
  function source(slot, node) {
    if (!node) return null;
    const path = formatPath(node.path);
    const { type, start, end, line, column } = node;
    const raw = texts[slot].slice(start, end);
    reserve(byteLength(path) + byteLength(raw));
    return { type, start, end, line, column, path, raw };
  }
  function row(kind, path, a, b) {
    reserve(byteLength(path));
    return { kind, path: path.replace(/^\$\./, ""), A: source("A", a), B: source("B", b) };
  }
  function group(kind, path, aa, bb) {
    const item = { kind, path, A: [], B: [], reference: null };
    for (const [slot, list] of [["A", aa], ["B", bb]]) {
      // 对侧唯一行只作参照，不计入重复原行，也不判为新增或删除。
      if (kind === "duplicate" && list.length === 1) {
        item.reference = { slot, source: source(slot, list[0]) };
      } else {
        item[slot] = list.map((n) => source(slot, n));
        pending += list.length;
      }
    }
    groups.push(item);
  }
  function align(a, b, path) {
    const index = new Map(), summary = { path, A: [], B: [], moved: false };
    for (const [slot, array] of [["A", a], ["B", b]]) {
      const missing = [], invalid = [];
      for (const record of array.items) {
        const key = record.entries?.find((e) => e.keyValue === field)?.value;
        if (!key) {
          if (!ignored(record)) missing.push(record);
          continue;
        }
        if (key.items || key.entries) {
          if (!ignored(record)) invalid.push(record);
          continue;
        }
        const id = key.type + ":" + scalar(key);
        if (summary[slot].length < 5) summary[slot].push(key.raw.slice(0, 60));
        if (!index.has(id)) index.set(id, { A: [], B: [], label: key.raw });
        index.get(id)[slot].push(record);
      }
      for (const [kind, list] of [["missing", missing], ["invalid", invalid]]) {
        if (list.length) group(kind, path, slot === "A" ? list : [], slot === "B" ? list : []);
      }
    }
    let previous = -1;
    for (const { A: aa, B: bb, label } of index.values()) {
      const business = path + "[" + formatPath([field]).replace(/^\$\.?/, "") + "=" + label + "]";
      if (aa.length > 1 || bb.length > 1) {
        if (aa.every(ignored) && bb.every(ignored)) continue;
        group("duplicate", business, aa, bb);
        continue;
      }
      // 按真实索引忽略整行时先找出对应记录，避免把另一侧误判为单边变化。
      if (ignored(aa[0]) || ignored(bb[0])) continue;
      if (aa.length && bb.length) {
        const position = bb[0].path.at(-1);
        if (position < previous) summary.moved = true;
        previous = position;
      }
      const before = changes.length + groups.length;
      visit(aa[0], bb[0], business);
      if (before === changes.length + groups.length) unchanged.push(business.replace(/^\$\./, ""));
    }
    orders.push(summary);
  }
  function visit(a, b, path) {
    if (++nodes > LIMITS.jsonNodes) throw diagnostic("LIMIT_EXCEEDED");
    if (ignored(a) || ignored(b)) return;
    let kind;
    if (!a) kind = "added";
    else if (!b) kind = "removed";
    else if (a.type !== b.type) kind = "type";
    else if (a.type === "object" && (a.entries.length || b.entries.length)) {
      const left = new Map(a.entries.map((e) => [e.keyValue, e.value]));
      const right = new Map(b.entries.map((e) => [e.keyValue, e.value]));
      for (const key of new Set([...left.keys(), ...right.keys()])) {
        visit(left.get(key), right.get(key), path + formatPath([key]).slice(1));
      }
      return;
    } else if (a.type === "array" && (a.items.length || b.items.length)) {
      if (field) align(a, b, path);
      else {
        for (let i = 0; i < Math.max(a.items.length, b.items.length); i++) {
          visit(a.items[i], b.items[i], path + "[" + i + "]");
        }
      }
      return;
    } else if (scalar(a) !== scalar(b)) kind = "value";
    if (kind) {
      counts[kind]++;
      changes.push(row(kind, path, a, b));
    } else same.push(row("same", path, a, b));
  }
  visit(roots.A, roots.B, "$");
  return {
    field,
    ignore: patterns.map(formatPath),
    changes,
    counts,
    groups,
    pending,
    same,
    unchanged,
    orders,
  };
}

export function report(result) {
  const { field, ignore, counts, changes, groups, pending, orders } = result;
  if (!changes) throw diagnostic("INVALID_JSON");
  const text = JSON.stringify(
    {
      field,
      ignore,
      counts,
      changes,
      pending,
      groups,
      moved: orders.filter((o) => o.moved).map((o) => o.path),
    },
    null,
    2,
  );
  if (byteLength(text) > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
  return text;
}

// CSV 只含已确认项，异常及其参照单独保留在完整 JSON 报告中。
export function confirmedCsv(result, labels) {
  function* rows() {
    yield labels.headers;
    for (const { kind, path, A, B } of result.changes) {
      yield [
        labels[kind],
        path,
        A?.path ?? "",
        B?.path ?? "",
        A?.raw ?? labels.absent,
        B?.raw ?? labels.absent,
      ];
    }
  }
  return writeCsv(rows(), { protect: true });
}
