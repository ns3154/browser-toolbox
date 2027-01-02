// SPDX-License-Identifier: GPL-3.0-or-later
import { LIMITS } from "../shared/limits.js";
import {
  formatPath,
  jsonBudget,
  normalizeDecimal,
  parseStrictJson,
  queryPath,
} from "../shared/data/index.js";

function fail(code, offset = 0) {
  throw Object.assign(new Error(code), { code, offset });
}

// 仅切分顶层样例。引号、括号、重复键及数字的合法性仍由共享严格解析器判定。
function* documents(text) {
  let start = -1, depth = 0, string = false, escape = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (start < 0) {
      if (/[ \r\n\t]/.test(c)) continue;
      if (!"{[".includes(c)) fail("OBJECT", i);
      start = i;
    }
    if (string) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') string = false;
    } else if (c === '"') string = true;
    else if ("{[".includes(c)) depth++;
    else if ("}]".includes(c) && !--depth) {
      yield [start, text.slice(start, i + 1)];
      start = -1;
      if (i + 1 < text.length && !/[ \r\n\t]/.test(text[i + 1])) fail("INVALID_JSON", i + 1);
    }
  }
  if (start >= 0) yield [start, text.slice(start)];
}

function numeric(field, raw) {
  const exact = normalizeDecimal(raw);
  if (/[.eE]/.test(raw)) {
    const [base, exp = "0"] = raw.split(/[eE]/);
    field.scale = Math.max(field.scale, (base.split(".")[1]?.length ?? 0) - Number(exp));
    field.precision = Math.max(
      field.precision,
      base.replace(/[-.]/g, "").replace(/^0+/, "").length || 1,
    );
    return "BigDecimal";
  }
  const n = BigInt(exact);
  if (field.min == null || n < BigInt(field.min)) field.min = raw;
  if (field.max == null || n > BigInt(field.max)) field.max = raw;
  if (n > 9007199254740991n || n < -9007199254740991n) field.unsafe = true;
  if (n > 9223372036854775807n || n < -9223372036854775808n) return "BigInteger";
  return n > 2147483647n || n < -2147483648n || /(?:^id$|_id$|Id$|ID$)/.test(field.key)
    ? "Long"
    : "Integer";
}

export function infer(text, path = "$") {
  jsonBudget(text);
  const records = [];
  let count = 0, fields = 0, classes = 0, weight = 0;
  function check(node) {
    if (++count > LIMITS.jsonNodes) fail("LIMIT_EXCEEDED");
    if (node.items) { for (const child of node.items) check(child); }
    if (node.entries) {
      for (const { key, value } of node.entries) {
        check(key);
        check(value);
      }
    }
  }
  for (const [offset, raw] of documents(text)) {
    let root;
    try {
      root = parseStrictJson(raw).root;
    } catch (error) {
      error.offset = (error.offset ?? 0) + offset;
      throw error;
    }
    check(root);
    const matches = queryPath(root, path || "$");
    if (!matches.length) fail("OBJECT", offset);
    for (const match of matches) {
      if (match.items && !match.items.length) fail("OBJECT", offset + match.start);
      for (const node of match.items ?? [match]) {
        if (node.type !== "object") fail("OBJECT", offset + node.start);
        records.push({ node, offset });
      }
    }
  }
  if (!records.length) fail("OBJECT");
  function group(rows, steps) {
    if (++classes > 256) fail("LIMIT_EXCEEDED");
    const groups = new Map();
    for (const [index, { node, offset }] of rows.entries()) {
      for (const { keyValue: key, value } of node.entries) {
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ node: value, offset, index });
      }
    }
    return Array.from(
      groups,
      ([key, values]) => describe(key, values, rows.length, [...steps, key]),
    );
  }
  function describe(key, values, total, steps) {
    const id = formatPath(steps);
    if (++fields > 4096 || key.length > 4096 || (weight += id.length) > LIMITS.manualBytes) {
      fail("LIMIT_EXCEEDED");
    }
    const f = {
      key,
      id,
      total,
      seen: values.length,
      missing: total - values.length,
      nulls: 0,
      scale: 0,
      precision: 0,
      offset: values[0]?.node.start + values[0]?.offset || 0,
      examples: [],
      types: [],
      reasons: [],
    };
    const objects = [], items = [], types = new Set(), signature = [];

    for (const { node, offset, index } of values) {
      const raw = node.raw ?? (node.items ? "[" + node.items.length + "]" : "{}");
      signature.push([index, raw]);
      if (index < 2 && f.examples[index] == null) {
        f.examples[index] = node.items?.length ? "[…]" : node.items ? "[]" : raw.slice(0, 70);
      }
      if (node.type === "null") {
        f.nulls++;
        continue;
      }
      if (node.items) {
        for (const child of node.items) items.push({ node: child, index: items.length, offset });
        types.add("List");
      } else if (node.entries) {
        objects.push({ node, offset });
        types.add("Class");
      } else if (node.type === "number") {
        try {
          types.add(numeric(f, node.raw));
        } catch (error) {
          error.offset = offset + node.start;
          throw error;
        }
      } else types.add(node.type === "boolean" ? "Boolean" : "String");
    }
    f.types = [...types];
    f.nullable = Boolean(f.nulls || f.missing);
    if (f.missing) f.reasons.push("Missing");
    if (!types.size) f.reasons.push("Null");
    const numbers = ["Integer", "Long", "BigInteger", "BigDecimal"];
    const widest = numbers.filter((t) => types.has(t)).at(-1);
    if (widest) {
      for (const t of numbers) types.delete(t);
      types.add(widest);
    }
    if (types.size > 1) f.reasons.push("Conflict");
    f.type = types.size === 1 ? [...types][0] : "Object";
    if (f.type === "Class") f.children = group(objects, steps);
    if (f.type === "List") {
      if (!items.length) f.reasons.push("Empty");
      else {
        f.item = describe(key, items, items.length, [...steps, null]);
        if (f.item.reasons.length) f.reasons.push(...f.item.reasons);
      }
    }
    f.version = JSON.stringify([path, total, signature]);
    return f;
  }
  return { count: records.length, fields: group(records, []) };
}
