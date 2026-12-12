// SPDX-License-Identifier: GPL-3.0-or-later
import { fail } from "./scope.js";
import { markdownStrings } from "./strings.js";
function gridTable(table) {
  const rows = table.rows || [], grid = rows.map(() => []), origins = [];
  let width = 0, spanned = false, conflict = false;
  for (let r = 0; r < rows.length; r++) {
    let col = 0;
    for (const cell of rows[r]) {
      while (grid[r][col]) col++;
      if (r + cell.rowSpan > rows.length) conflict = true;
      width = Math.max(width, col + cell.colSpan);
      if (width * rows.length > 50000) fail("LIMIT_EXCEEDED");
      const origin = { cell, row: r, col };
      origins.push(origin);
      if (cell.rowSpan > 1 || cell.colSpan > 1) spanned = true;
      for (let y = r; y < Math.min(rows.length, r + cell.rowSpan); y++) {
        for (let x = col; x < col + cell.colSpan; x++) {
          if (grid[y][x]) {
            conflict = true;
          } else grid[y][x] = origin;
        }
      }
      col += cell.colSpan;
    }
  }
  return { rows, grid, origins, width, spanned, conflict };
}
function escapedParts(parts) {
  return parts.map((p) =>
    typeof p === "string" ? p.replace(/\|/g, "\\|").replace(/\r?\n/g, " ") : { ...p, table: true }
  );
}
function joinParts(items, sep) {
  const out = [];
  items.forEach((p, i) => {
    if (i) out.push(sep);
    out.push(...p);
  });
  return out;
}
function simpleText(cell) {
  return (cell?.run || []).map((p) => p.kind === "break" ? "\n" : p.text).join("");
}
function delimited(rows, delimiter) {
  return rows.map((row) =>
    row.map((value) => {
      const s = String(value);
      return s.includes(delimiter) || /["\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join(delimiter)
  ).join("\n");
}
export function renderTable(table, renderRun, locale = "en") {
  const labels = markdownStrings(locale);
  const g = gridTable(table), warnings = [], parts = [];
  const complex =
    !!(table.attrs?.nested || table.attrs?.partial || table.attrs?.complex || g.conflict);
  const originalRows = g.conflict
    ? g.rows.map((row) => row.map(simpleText))
    : g.rows.map((_, row) =>
      Array.from({ length: g.width }, (_, col) => {
        const origin = g.grid[row][col];
        return origin && origin.row === row && origin.col === col ? simpleText(origin.cell) : "";
      })
    );
  if (originalRows.some((row) => row.some((value) => /^[\t\r ]*[=+\-@]/.test(value)))) {
    warnings.push({ code: "SPREADSHEET_FORMULA", blockId: table.id, count: 1 });
  }
  if (complex) {
    warnings.push({ code: "TABLE_SIMPLIFIED", blockId: table.id, count: 1 });
    for (const { cell, row, col } of g.origins) {
      if (parts.length) parts.push("\n");
      parts.push(
        `- ${labels.cell(row + 1, col + 1)} (${cell.rowSpan}×${cell.colSpan}): `,
        ...renderRun(cell.run || []),
      );
    }
  } else if (g.width) {
    let headerRows = 0;
    while (
      headerRows < g.rows.length && g.rows[headerRows].length &&
      g.rows[headerRows].every((cell) => cell.header)
    ) headerRows++;
    const headers = [];
    for (let col = 0; col < g.width; col++) {
      const seen = new Set(), layers = [];
      for (let row = 0; row < headerRows; row++) {
        const origin = g.grid[row][col];
        if (origin && !seen.has(origin)) {
          seen.add(origin);
          layers.push(escapedParts(renderRun(origin.cell.run || [])));
        }
      }
      headers.push(layers.length ? joinParts(layers, " / ") : [labels.column(col + 1)]);
    }
    const line = (cells) => ["| ", ...joinParts(cells, " | "), " |"];
    parts.push(...line(headers), "\n", ...line(Array.from({ length: g.width }, () => ["---"])));
    for (let row = headerRows; row < g.rows.length; row++) {
      const cells = [];
      for (let col = 0; col < g.width; col++) {
        const origin = g.grid[row][col];
        cells.push(
          origin && origin.row === row && origin.col === col
            ? escapedParts(renderRun(origin.cell.run || []))
            : [""],
        );
      }
      parts.push("\n", ...line(cells));
    }
    if (g.spanned) {
      const spans = g.origins.filter(({ cell }) => cell.rowSpan > 1 || cell.colSpan > 1);
      warnings.push({ code: "TABLE_SPANS_EXPANDED", blockId: table.id, count: spans.length });
      parts.push(
        `\n\n${labels.spans}: `,
        spans.map(({ cell, row, col }) =>
          `${labels.cell(row + 1, col + 1)} (${cell.rowSpan}×${cell.colSpan})`
        ).join("; "),
      );
    }
  }
  return { parts, csv: delimited(originalRows, ","), tsv: delimited(originalRows, "\t"), warnings };
}
