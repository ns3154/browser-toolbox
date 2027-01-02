// SPDX-License-Identifier: GPL-3.0-or-later
import { assertInputBudget, byteLength, diagnostic, LIMITS } from "../shared/limits.js";

export const defaults = {
  scope: "Both",
  split: "Mixed",
  delimiter: "|",
  trim: true,
  drop: true,
  unique: true,
  ignore: false,
  find: "",
  replacement: "",
  casing: "Keep",
  filter: "",
  sort: "Original",
  prefix: "",
  suffix: "",
  quote: "None",
  join: "CommaSpace",
  separator: "",
  op: "ListA",
  sql: "Number",
  escape: "Ask",
};
export const operations = [
  "ListA",
  "Intersection",
  "Union",
  "OnlyA",
  "OnlyB",
  "Difference",
  "ListB",
];
const limit = (ok) => {
  if (!ok) throw diagnostic("LIMIT_EXCEEDED");
};
const check = (ok) => {
  if (!ok) throw diagnostic("UNSUPPORTED_TYPE");
};
export const occupied = (s) => !!(s.text || s.cells?.length);
const keyOf = (r, o) =>
  r.type === "missing" || r.type === "null"
    ? r.type
    : "v:" + (o.ignore ? r.value.toLowerCase() : r.value);

export function records(source, slot, o) {
  if (source.cells) return source.cells.map((cell, i) => ({ ...cell, slot, index: i + 1 }));
  const sep =
    { Mixed: /,|\r\n?|\n/, Comma: ",", Lines: /\r\n?|\n/, Tab: "\t", Custom: o.delimiter }[o.split];
  if (!source.text) return [];
  if (!sep) throw diagnostic("Delimiter");
  const parts = source.text.split(sep, LIMITS.listItems + 1);
  limit(parts.length <= LIMITS.listItems);
  let start = 0;
  return parts.map((value, i) => {
    const row = { value, index: i + 1, slot, start, type: "string" };
    start += value.length;
    start += typeof sep === "string" ? sep.length : source.text.startsWith("\r\n", start) ? 2 : 1;
    return row;
  });
}

export function receive(slice, old, mode, o) {
  const { sourceTool: from, kind, text, slot } = slice;
  check(
    ["A", "B"].includes(slot) && typeof text === "string" && ["append", "replace"].includes(mode),
  );
  check(
    kind === "text"
      ? ["selection", "image.ocr", "regex.test"].includes(from)
      : kind === "column" && ["json.extract", "regex.test"].includes(from),
  );
  check(
    Object.keys(slice).every((k) =>
      [
        "sourceTool",
        "kind",
        "text",
        "slot",
        "sourceRevision",
        "selectionRevision",
        "originLabel",
        "count",
        "unit",
        "range",
        ...(kind === "column" ? ["data", "missing", "types", "rowNumbers", "columnNumber"] : []),
      ].includes(k)
    ),
  );
  assertInputBudget("text.batch", text);
  let src = { text };
  if (kind === "column") {
    const data = slice.data;
    check(Array.isArray(data) && data.length > 0);
    limit(data.length <= LIMITS.listItems);
    check(slice.count === undefined || slice.count === data.length);
    for (const arr of [slice.types, slice.rowNumbers, slice.missing]) {
      check(arr === undefined || (Array.isArray(arr) && arr.length === data.length));
    }
    const column = slice.columnNumber;
    check(column === undefined || (Number.isSafeInteger(column) && column > 0));
    let previous = 0, bytes = 0;
    src.cells = Array.from(data, (value, i) => {
      check(typeof value === "string");
      limit((bytes += byteLength(value)) <= LIMITS.textBytes);
      const missing = slice.missing === undefined ? false : slice.missing[i];
      const type = slice.types === undefined ? (missing ? "missing" : "string") : slice.types[i];
      const row = slice.rowNumbers === undefined ? i + 1 : slice.rowNumbers[i];
      check(
        (value !== "" || type === "string" || type === "missing") && typeof missing === "boolean" &&
          missing === (type === "missing") &&
          ["missing", "null", "string", "number", "boolean", "object", "array"].includes(type) &&
          Number.isSafeInteger(row) && row > previous,
      );
      previous = row;
      return { value, missing, type, row, column };
    });
    check(data.join("\n") === text);
  } else {
    check(text.length > 0);
    if (
      slice.count !== undefined &&
      (!slice.unit || ["char", "chars", "characters", "字符"].includes(slice.unit))
    ) {
      let count = 0;
      for (const _ of text.replace(/\r\n?/g, "\n")) count++;
      check(slice.count === count);
    }
  }
  if (mode === "append" && occupied(old)) {
    const combined = old.text + "\n" + text;
    if (src.cells || old.cells) {
      const cells = [...records(old, slot, o), ...records(src, slot, o)];
      limit(cells.length <= LIMITS.listItems);
      src = { text: combined, cells };
    } else src = { text: combined };
  }
  return src;
}

function substitute(value, o) {
  if (!o.find) return value;
  const delta = o.replacement.length - o.find.length;
  if (delta > 0) {
    let len = value.length;
    for (let i = value.indexOf(o.find); i !== -1; i = value.indexOf(o.find, i + o.find.length)) {
      limit((len += delta) <= LIMITS.textBytes);
    }
  }
  return value.replaceAll(o.find, () => o.replacement);
}

const mysqlEscapes = {
  "\\": "\\",
  "\0": "0",
  "\b": "b",
  "\t": "t",
  "\n": "n",
  "\r": "r",
  "\x1a": "Z",
};

export function condition(rows, o) {
  if (!rows.length) return { text: "", issue: "Empty" };
  const leading = rows.some((r) => /^[+-]?0\d/.test(r.value));
  const risky = rows.some((r) => /[\\\p{Cc}]/u.test(r.value));
  const strings = o.sql === "String";
  const parts = [];
  let bytes = 5;
  for (const r of rows) {
    const v = r.value;
    if (r.type === "missing" || r.type === "null") {
      return { text: "", issue: "NonValue", row: r.row, leading };
    }
    let part = v;
    if (!strings) {
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v)) {
        return { text: "", issue: "InvalidNumber", row: r.row ?? r.index, leading };
      }
    } else {
      if (risky && o.escape === "Ask") return { text: "", issue: "Ambiguous", risky, leading };
      // 只对 MySQL 明确定义的转义写出反斜线。其余控制字符不能原样拼入 SQL。
      if (risky) {
        let unsupported = false;
        part = v.replace(/[\\\p{Cc}]/gu, (c) => {
          if (o.escape === "Literal" && c === "\\") return c;
          const code = mysqlEscapes[c];
          if (o.escape !== "MySQL" || !code) unsupported = true;
          return code ? "\\" + code : c;
        });
        if (unsupported) return { text: "", issue: "Control", risky, leading };
      }
      part = "'" + part.replaceAll("'", "''") + "'";
    }
    if ((bytes += byteLength(part) + (parts.length ? 2 : 0)) > LIMITS.textBytes) {
      return { text: "", issue: "Limit" };
    }
    parts.push(part);
  }
  return {
    text: "IN (" + parts.join(", ") + ")",
    leading,
    risky,
    quoted: strings && rows.some((r) => r.value.includes("'")),
  };
}

export function calculate({ A, B, o }) {
  assertInputBudget("text.batch", A.text, B.text);
  const steps = [], info = {}, duplicates = [], ranges = [];
  const step = (slot, label, before, after) => steps.push({ slot, label, before, after });
  const rawA = records(A, "A", o), rawB = records(B, "B", o);
  limit(rawA.length + rawB.length <= LIMITS.listItems);
  function process(rows, slot) {
    const applies = ("List" + slot === o.scope || slot === o.scope) ||
      slot !== "Result" && o.scope === "Both";
    const meta = info[slot] = { before: rows.length, removed: 0, missing: 0, nulls: 0, empty: 0 };
    if (slot !== "Result" && rows.length) step(slot, "Split", 1, rows.length);
    for (const r of rows) {
      if (r.type === "missing") meta.missing++;
      else if (r.type === "null") meta.nulls++;
      else if (r.value === "") meta.empty++;
    }
    function run(label, fn) {
      const before = rows.length;
      rows = fn(rows);
      step(slot, label, before, rows.length);
    }
    function map(label, fn) {
      let bytes = 0;
      run(label, (list) =>
        list.map((r) => {
          if (r.type === "missing" || r.type === "null") return r;
          const value = fn(r.value);
          limit((bytes += byteLength(value)) <= LIMITS.textBytes);
          return { ...r, value };
        }));
    }
    if (applies && rows.length) {
      if (o.trim) map("Trim", (v) => v.trim());
      if (o.find) map("Replace", (v) => substitute(v, o));
      if (o.casing !== "Keep") {
        map("Case", (v) => o.casing === "Upper" ? v.toUpperCase() : v.toLowerCase());
      }
      if (o.drop) run("Drop", (list) => list.filter((r) => r.type !== "missing" && r.value !== ""));
      if (o.filter) run("Filter", (list) => list.filter((r) => r.value.includes(o.filter)));
    }
    // 位置以 textarea 的 UTF-16 值为准。列交接只在展示文本与原列逐项一致时定位。
    const source = slot === "A" ? A : B;
    const raw = slot === "A" ? rawA : rawB;
    const column = source.cells && slot !== "Result" &&
      source.cells.map((c) => c.value).join("\n") === source.text;
    let offset = 0, cursor = 0;
    function locate(r) {
      if (
        slot === "Result" || source.text.length > LIMITS.manualBytes || (source.cells && !column)
      ) return;
      const original = raw[r.index - 1];
      if (column) {
        while (cursor < r.index - 1) offset += raw[cursor++].value.length + 1;
      }
      const text = original.value;
      const value = o.trim ? text.trim() : text;
      if (!value) return;
      const start = (column ? offset : original.start) +
        (o.trim ? text.length - text.trimStart().length : 0);
      ranges.push({ slot, start, end: start + value.length });
    }
    const index = new Map();
    for (const r of rows) {
      const key = keyOf(r, o), prior = index.get(key);
      if (prior) {
        prior.count++;
        if (applies && o.unique && duplicates.length < 100) {
          locate(r);
          duplicates.push({
            slot,
            index: r.index,
            first: prior.index,
            value: r.value,
            start: r.start,
          });
        }
      } else index.set(key, { ...r, count: 1 });
    }
    if (applies && o.unique && meta.before) {
      meta.removed = rows.length - index.size;
      run("Unique", () => [...index.values()]);
    }
    meta.after = rows.length;
    return { rows, index };
  }
  const a = process(rawA, "A"), b = process(rawB, "B");
  const sets = {
    ListA: a.rows,
    ListB: b.rows,
    Intersection: [],
    OnlyA: [],
    OnlyB: [],
    Union: [...a.index.values()],
  };
  for (const [k, r] of a.index) (b.index.has(k) ? sets.Intersection : sets.OnlyA).push(r);
  for (const [k, r] of b.index) {
    if (!a.index.has(k)) {
      sets.OnlyB.push(r);
      sets.Union.push(r);
    }
  }
  sets.Difference = sets.OnlyA.concat(sets.OnlyB);
  const counts = Object.fromEntries(operations.map((k) => [k, sets[k].length]));
  let rows = sets[o.op];
  step(
    "Result",
    o.op,
    o.op === "ListA"
      ? a.rows.length
      : o.op === "ListB"
      ? b.rows.length
      : a.rows.length + b.rows.length,
    rows.length,
  );
  if (o.scope === "Result") rows = process(rows, "Result").rows;
  if (o.sort !== "Original") {
    const dir = o.sort === "Asc" ? 1 : -1;
    rows.sort((x, y) => dir * (x.value < y.value ? -1 : x.value > y.value ? 1 : 0));
    step("Result", "Sort", rows.length, rows.length);
  }
  const quote = { None: "", Single: "'", Double: '"' }[o.quote];
  const sep = { CommaSpace: ", ", Lines: "\n", Tab: "\t", Comma: ",", Custom: o.separator }[o.join];
  const decoration = byteLength(o.prefix + o.suffix + quote + quote);
  let bytes = decoration * rows.length + byteLength(sep) * Math.max(0, rows.length - 1);
  let listBytes = Math.max(0, rows.length - 1);
  for (const r of rows) {
    const n = byteLength(r.value);
    limit((bytes += n) <= LIMITS.textBytes && (listBytes += n) <= LIMITS.textBytes);
  }
  if (decoration) step("Result", "Decorate", rows.length, rows.length);
  step("Result", "Join", rows.length, rows.length ? 1 : 0);
  const joined = rows.map((r) => o.prefix + quote + r.value + quote + o.suffix).join(sep);
  return {
    rows,
    info,
    counts,
    steps,
    duplicates,
    ranges,
    trimmed: o.trim && rawA.some((r) => r.value !== r.value.trim()),
    examples: {
      leading: rows.find((r) => /^[+-]?0\d/.test(r.value) && r.value.length <= 80)?.value,
      quoted: rows.find((r) =>
        r.value.includes("'") && !/[\\\p{Cc}]/u.test(r.value) && r.value.length <= 80
      )?.value,
    },
    bytes,
    joined,
    list: rows.map((r) => r.value).join("\n"),
    sql: condition(rows, o),
  };
}
