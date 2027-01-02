// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../table_tool.js";
import { byteLength, diagnostic, LIMITS } from "../limits.js";

function delimiterCheck(delimiter) {
  if (delimiter !== "," && delimiter !== "\t") throw diagnostic("INVALID_DELIMITER");
}

export function parseTable(text, { delimiter = ",", header = true } = {}) {
  delimiterCheck(delimiter);
  if (byteLength(text) > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
  const bom = text.startsWith("\uFEFF");
  let rows;
  try {
    rows = globalThis.BrowserToolboxTableTool.parseDelimited(text, delimiter);
  } catch (error) {
    throw Object.assign(error, {
      code: error.messageKey === "toolTableLimit" ? "LIMIT_EXCEEDED" : "INVALID_CSV",
    });
  }
  const headers = header ? rows.shift() : Array.from(rows[0], (_, i) => String(i + 1));
  const seen = new Map();
  for (const key of headers) seen.set(key, (seen.get(key) ?? 0) + 1);
  const columns = headers.map((name, index) => ({
    index,
    name,
    label: !name || seen.get(name) > 1 ? name + " [" + (index + 1) + "]" : name,
  }));
  if (new Set(columns.map((c) => c.label)).size !== columns.length) {
    for (const column of columns) column.label = "[" + (column.index + 1) + "] " + column.name;
  }
  // 原解析器保留引用内换行。每条记录另占一个行尾，CRLF 只计一次。
  const issues = [], rowNumbers = [];
  let line = 1;
  function advance(row) {
    for (const cell of row) for (const _ of cell.matchAll(/\r\n?|\n/g)) line++;
    line++;
  }
  if (header) advance(headers);
  for (const row of rows) {
    rowNumbers.push(line);
    if (row.length !== headers.length) {
      issues.push({ line, expected: headers.length, actual: row.length });
    }
    advance(row);
  }
  return { headers, rows, rowNumbers, columns, issues, bom };
}

export function isFormulaRisk(text) {
  return /^[\s\p{Cc}\p{Cf}]*[=+@\-＝＋＠－]/u.test(text) || /^[\s\p{Cf}]*[\p{Cc}]/u.test(text);
}

export function writeCsv(rows, { delimiter = ",", protect = true, bom = false } = {}) {
  delimiterCheck(delimiter);
  let riskCount = 0, cells = 0, bytes = bom ? 3 : 0;
  const lines = [];
  for (const row of rows) {
    if (lines.length >= LIMITS.tableRows || (cells += row.length) > LIMITS.tableCells) {
      throw diagnostic("LIMIT_EXCEEDED");
    }
    if (lines.length) bytes += 2;
    const values = [];
    for (const cell of row) {
      let text = String(cell);
      if (isFormulaRisk(text)) {
        riskCount++;
        if (protect) text = "'" + text;
      }
      if (
        text.includes(delimiter) || /["\r\n]/.test(text) || row.length === 1 && text === "" ||
        !lines.length && !values.length && text.startsWith("\uFEFF")
      ) {
        text = '"' + text.replaceAll('"', '""') + '"';
      }
      bytes += byteLength(text) + (values.length ? 1 : 0);
      if (bytes > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
      values.push(text);
    }
    lines.push(values.join(delimiter));
  }
  return { text: (bom ? "\uFEFF" : "") + lines.join("\r\n"), riskCount };
}
