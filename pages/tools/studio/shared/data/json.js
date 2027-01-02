// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../../../lib/browser_toolbox/tools/document_formatters.js";
import { assertInputBudget, byteLength, diagnostic, LIMITS } from "../limits.js";

const formatter = globalThis.BrowserToolboxDocumentFormatters;
export const MISSING = Object.freeze({ type: "missing" });

export function jsonBudget(...texts) {
  const bytes = assertInputBudget("json.diff", ...texts);
  return { bytes, manual: bytes > LIMITS.manualBytes, confirm: bytes > LIMITS.confirmBytes };
}

// 只沿解析器已验证的节点前进，绝不以 JS 数值重建原文。行号按物理换行计算。
export function parseStrictJson(text, { studio = true } = {}) {
  jsonBudget(text);
  const lineStarts = [0];
  let parsed;
  try {
    parsed = studio ? formatter.parseStudioJsonDocument(text) : formatter.parseJsonDocument(text);
  } catch (error) {
    const limited = error.exceededBudget || error.name === "FormatterBudgetError";
    if (!error.line) {
      if (!limited) throw error;
      throw diagnostic("LIMIT_EXCEEDED");
    }
    let start = 0, line = 1;
    for (const match of text.matchAll(/\r\n?|\n/g)) {
      if (line >= error.line) break;
      start = match.index + match[0].length;
      line++;
    }
    throw Object.assign(diagnostic(limited ? "LIMIT_EXCEEDED" : "INVALID_JSON"), {
      line: error.line,
      column: error.column,
      offset: start + error.column - 1,
    });
  }
  let pos = 0;
  function skip() {
    while (pos < text.length) {
      const c = text[pos];
      if (c === "\r" || c === "\n") {
        if (c === "\r" && text[pos + 1] === "\n") pos++;
        lineStarts.push(++pos);
      } else if (c === " " || c === "\t") pos++;
      else break;
    }
  }
  function visit(node, path) {
    skip();
    node.path = path;
    node.start = pos;
    node.line = lineStarts.length;
    node.column = pos - lineStarts.at(-1) + 1;
    node.type = node.kind === "literal" ? (node.raw === "null" ? "null" : "boolean") : node.kind;
    if (node.kind === "object") {
      pos++;
      const seen = new Map();
      for (const [i, entry] of node.entries.entries()) {
        if (i) {
          skip();
          pos++;
        }
        const child = [...path, entry.keyValue];
        visit(entry.key, child);
        const { start, line, column } = entry.key;
        if (seen.has(entry.keyValue)) {
          throw Object.assign(diagnostic("DUPLICATE_KEY"), {
            key: entry.keyValue,
            firstOffset: seen.get(entry.keyValue),
            offset: start,
            line,
            column,
            path: child,
          });
        }
        seen.set(entry.keyValue, start);
        skip();
        pos++;
        visit(entry.value, child);
      }
      skip();
      pos++;
    } else if (node.kind === "array") {
      pos++;
      for (const [i, item] of node.items.entries()) {
        if (i) {
          skip();
          pos++;
        }
        visit(item, [...path, i]);
      }
      skip();
      pos++;
    } else pos += node.raw.length;
    node.end = pos;
  }
  visit(parsed.root, []);
  skip();
  return { ...parsed, lineStarts };
}

export function jsonText(node) {
  if (node.type === "missing") throw diagnostic("MISSING_VALUE");
  return formatter.renderJsonNode(node, 0, { indent: "", compact: true });
}
export function nodeText(node) {
  if (node.type === "missing") return "";
  return node.kind === "string" ? JSON.parse(node.raw) : jsonText(node);
}

export function columnSlice(
  nodes,
  { rowNumbers = nodes.map((_, i) => i + 1), columnNumber = 1, missingText = "" } = {},
) {
  if (!nodes.length || nodes.length > LIMITS.listItems) throw diagnostic("LIMIT_EXCEEDED");
  if (
    !Number.isSafeInteger(columnNumber) || columnNumber < 1 || rowNumbers.length !== nodes.length ||
    typeof missingText !== "string"
  ) throw diagnostic("INVALID_COLUMN");
  const data = [], missing = [], types = [];
  let bytes = nodes.length - 1;
  for (const [i, node] of nodes.entries()) {
    if (!Number.isSafeInteger(rowNumbers[i]) || rowNumbers[i] <= (rowNumbers[i - 1] ?? 0)) {
      throw diagnostic("INVALID_COLUMN");
    }
    const absent = node.type === "missing";
    const value = absent ? missingText : nodeText(node);
    if ((bytes += byteLength(value)) > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
    data.push(value);
    missing.push(absent);
    types.push(node.type);
  }
  return { kind: "column", data, text: data.join("\n"), missing, types, rowNumbers, columnNumber };
}
