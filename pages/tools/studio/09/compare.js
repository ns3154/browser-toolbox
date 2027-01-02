// SPDX-License-Identifier: GPL-3.0-or-later
import {
  compareDecimal,
  normalizeDecimal,
  parseTable,
  subtractDecimal,
  withinTolerance,
  writeCsv,
} from "../shared/data/index.js";
import { table } from "../shared/page/wire.js";
import { assertInputBudget, byteLength, diagnostic, LIMITS } from "../shared/limits.js";

export const sides = ["A", "B"];
export function draft(text = "", name = "") {
  return {
    text,
    name,
    header: true,
    delimiter:
      /\.tsv$/i.test(name) || (!/\.csv$/i.test(name) && text.split(/\r?\n/, 1)[0].includes("\t"))
        ? "\t"
        : ",",
  };
}
export function fromPage(value) {
  const page = table(value);
  return {
    ...draft(writeCsv(page.values, { protect: false }).text, page.title),
    delimiter: ",",
    header: page.headers > 0,
    page,
  };
}
function read(input, side) {
  const { text, header, delimiter, page } = input;
  let parsed;
  try {
    parsed = parseTable(text, { header, delimiter });
  } catch (e) {
    throw Object.assign(e, { side });
  }
  const { columns, rows, rowNumbers, issues } = parsed;
  if (issues.length) throw Object.assign(diagnostic("WIDTH"), { side, ...issues[0] });
  const skip = header ? (page?.headers || 1) : 0;
  if (page) {
    table(page);
    if (
      rows.length + (header ? 1 : 0) !== page.values.length ||
      columns.length !== page.columnNumbers.length
    ) throw diagnostic("SOURCE_CHANGED");
    columns.forEach((col, x) => {
      col.number = page.columnNumbers[x];
      col.name = skip
        ? page.values.slice(0, skip).map((r) => r[x]).join(" / ")
        : String(col.number);
      col.label = col.name + " [" + col.number + "]";
    });
  } else columns.forEach((c) => c.number = c.index + 1);
  const records = (page ? page.values.slice(skip) : rows).map((values, i) => ({
    side,
    line: page ? page.rowNumbers[i + skip] : rowNumbers[i],
    values: page ? values.map((v, x) => page.missing[i + skip][x] ? null : v) : values,
  }));
  return { columns, records, count: records.length + skip, name: input.name };
}
export function readBoth(inputs) {
  assertInputBudget("table.compare", inputs.A.text, inputs.B.text);
  const A = read(inputs.A, "A"), B = read(inputs.B, "B");
  checkSize(A, B);
  return { A, B };
}
function checkSize(A, B) {
  if (
    A.count + B.count > LIMITS.tableRows ||
    A.count * A.columns.length + B.count * B.columns.length > LIMITS.tableCells
  ) throw diagnostic("LIMIT_EXCEEDED");
}
export function initial(tables) {
  const n = Math.min(...sides.map((s) => tables[s].columns.length));
  const monetary = sides.some((s) =>
    /^(?:金额|金額|amount|price|total|importe)$/iu.test(tables[s].columns[1]?.name.trim())
  );
  return [
    { A: 0, B: 0, type: "key" },
    ...(n > 1 ? [{ A: 1, B: 1, type: monetary ? "money" : "text", tolerance: "0.00" }] : []),
  ];
}
// 列重排时仅保留能唯一定位的旧映射，禁止把旧列号无声套在新标题上。
export function remap(previous, tables, mapping) {
  if (!mapping) return initial(tables);
  if (!previous) return mapping;
  return mapping.map((pair) => {
    const next = { ...pair };
    for (const s of sides) {
      const old = previous[s].columns[pair[s]];
      const list = tables[s].columns;
      const exact = list[pair[s]];
      if (!old || old.name !== exact?.name || old.number !== exact.number) {
        const hits = list.filter((x) => x.name === old?.name);
        next[s] = hits.length === 1 ? hits[0].index : -1;
      }
    }
    return next;
  });
}
export function money(value, sign = false) {
  const n = normalizeDecimal(value), [whole, frac = ""] = n.split(".");
  return (sign && compareDecimal(n, "0") > 0 ? "+" : "") + whole + "." + frac.padEnd(2, "0");
}
export function reconcile(tables, mapping, { trim = true, fold = false } = {}) {
  const keys = mapping.filter((m) => m.type === "key"),
    fields = mapping.filter((m) => m.type !== "key");
  if (
    !keys.length || sides.some((s) => new Set(mapping.map((m) => m[s])).size !== mapping.length)
  ) throw diagnostic("MAPPING");
  for (const m of mapping) {
    if (
      !["key", "money", "text"].includes(m.type) ||
      sides.some((s) => !Number.isInteger(m[s]) || !tables[s].columns[m[s]])
    ) throw diagnostic("MAPPING");
    if (m.type === "money") {
      try {
        if (compareDecimal(m.tolerance, "0") < 0) throw diagnostic("TOLERANCE");
      } catch {
        throw diagnostic("TOLERANCE");
      }
    }
  }
  const clean = (v) => trim ? v.trim() : v;
  const norm = (v) => fold ? clean(v).toLowerCase() : clean(v);
  const result = [], groups = new Map();
  const review = (row, reason, index = 1, total = 1) =>
    result.push({ kind: "Review", reason, [row.side]: row, index, total });
  for (const side of sides) {
    for (const row of tables[side].records) {
      const parts = keys.map((m) => row.values[m[side]]);
      if (parts.some((v) => v === null || !clean(v))) {
        review(row, "Missing");
        continue;
      }
      const id = JSON.stringify(parts.map(norm));
      if (!groups.has(id)) groups.set(id, { A: [], B: [] });
      groups.get(id)[side].push(row);
    }
  }
  let bytes = 0;
  for (const group of groups.values()) {
    if (group.A.length > 1 || group.B.length > 1) {
      for (const s of sides) {
        group[s].forEach((r, i) =>
          review(r, group[s].length > 1 ? "Duplicate" : "Candidate", i + 1, group[s].length)
        );
      }
      continue;
    }
    const A = group.A[0], B = group.B[0];
    let invalid = false;
    const changes = fields.map((m) => {
      const a = A?.values[m.A], b = B?.values[m.B];
      let delta = "", different = a !== b;
      if (m.type === "money") {
        try {
          if (A && B) {
            delta = money(subtractDecimal(clean(b), clean(a)), true);
            different = !withinTolerance(clean(b), clean(a), m.tolerance);
          } else normalizeDecimal(clean(A ? a : b));
        } catch {
          invalid = true;
        }
      } else if (a != null && b != null) different = norm(a) !== norm(b);
      bytes += delta.length;
      if (bytes > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
      return { a, b, delta, different };
    });
    if (invalid) {
      for (const r of [A, B]) if (r) review(r, "Invalid");
      continue;
    }
    const kind = !A
      ? "OnlyB"
      : !B
      ? "OnlyA"
      : changes.some((x) => x.different)
      ? "Changed"
      : "Same";
    result.push({ A, B, kind, reason: kind + "Note", changes });
  }
  // 原行排序独立于配对顺序，复核时按表名和物理行号定位。
  const reviewRows = result.filter((r) => r.kind === "Review").sort((x, y) =>
    Number(!x.A) - Number(!y.A) || (x.A ?? x.B).line - (y.A ?? y.B).line
  );
  return {
    keys,
    fields,
    tables,
    rows: result.filter((r) => r.kind !== "Review").concat(reviewRows),
  };
}

export function calculate({ inputs, previous, mapping, options, inspect, validate }) {
  if (validate) {
    const { side, next, kept } = validate;
    const incoming = read(next, side);
    // 另一栏还可能在键入，只有其已能解析时才计入行列合计。
    if (kept.text) {
      let prior;
      try {
        prior = read(kept, side === "A" ? "B" : "A");
      } catch (e) {
        if (e.code === "LIMIT_EXCEEDED") throw e;
      }
      if (prior) checkSize(incoming, prior);
    }
    return true;
  }
  const tables = readBoth(inputs);
  const pairs = remap(previous, tables, mapping);
  if (inspect) return { tables, pairs };
  try {
    return { ...reconcile(tables, pairs, options), pairs };
  } catch (e) {
    if (e.code === "MAPPING" || e.code === "TOLERANCE") return { tables, pairs, error: e.code };
    throw e;
  }
}
export function filterRows(rows, kind) {
  if (kind === "All") return rows;
  return rows.filter((r) =>
    kind === "Diff" ? ["OnlyA", "OnlyB", "Changed"].includes(r.kind) : r.kind === kind
  );
}
export function reason(r, t) {
  return t(r.reason, { i: r.index, n: r.total });
}
// 仅导出已选范围。按列保留原始词法，另列列出缺失位置，空字符串不充当缺失标记。
export function exportRows(report, rows, t, format = "csv") {
  const { tables, fields } = report;
  const titles = [
    t("State"),
    t("Reason"),
    ...sides.map((s) => t("Line", { s })),
    ...sides.map((s) => t("Absent", { s })),
  ];
  if (
    format !== "json" &&
    (rows.length + 1) *
          (titles.length + tables.A.columns.length + tables.B.columns.length + fields.length) >
      LIMITS.tableCells
  ) throw diagnostic("LIMIT_EXCEEDED");
  const cols = sides.flatMap((s) => tables[s].columns.map((c) => ({ s, ...c })));
  const header = [
    ...titles,
    ...cols.map((c) => c.name + " [" + c.s + " " + c.number + "]"),
    ...fields.map((m) => t("Delta") + " [" + tables.A.columns[m.A].number + "]"),
  ];
  if (!rows.length || rows.length + 1 > LIMITS.tableRows) throw diagnostic("LIMIT_EXCEEDED");
  if (format === "json") {
    const meta = Object.fromEntries(
      sides.map((s) => [s, { name: tables[s].name, columns: tables[s].columns }]),
    );
    const out = [JSON.stringify({ meta, mapping: report.pairs }).slice(0, -1) + ',"rows":['];
    let bytes = byteLength(out[0]) + 2;
    rows.forEach((r, i) => {
      const part = (i ? "," : "") + JSON.stringify(r);
      bytes += byteLength(part);
      if (bytes > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
      out.push(part);
    });
    return { text: out.join("") + "]}", riskCount: 0 };
  }

  function* records() {
    yield header;
    for (const r of rows) {
      yield [
        t(r.kind),
        reason(r, t),
        ...sides.map((s) => r[s]?.line ?? ""),
        ...sides.map((s) =>
          r[s]?.values.flatMap((v, i) => v === null ? [tables[s].columns[i].number] : []).join(
            " ",
          ) ?? ""
        ),
        ...cols.map((c) => r[c.s]?.values[c.index] ?? ""),
        ...fields.map((_, i) => r.changes?.[i].delta ?? ""),
      ];
    }
  }
  return writeCsv(records(), { protect: format !== "raw" });
}
