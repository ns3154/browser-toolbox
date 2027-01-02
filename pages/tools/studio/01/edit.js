// SPDX-License-Identifier: GPL-3.0-or-later
import { assertInputBudget, diagnostic, LIMITS } from "../shared/limits.js";

// 光标与浏览器选区用 UTF-16 偏移，面向人的列数与交接字数使用码点。
export function characters(text) {
  let n = text.length;
  for (let i = 0; i < text.length; i++) {
    if (text.codePointAt(i) > 65535) {
      n--;
      i++;
    }
  }
  return n;
}
export function indexText(text) {
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lines++;
  const starts = new Uint32Array(lines);
  for (let i = 1; i < lines; i++) starts[i] = text.indexOf("\n", starts[i - 1]) + 1;
  function lineAt(position) {
    let lo = 0, hi = lines;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= position) lo = mid;
      else hi = mid;
    }
    return lo + 1;
  }
  function locate(position) {
    const hi = lineAt(position), lo = hi - 1;
    const from = starts[lo], to = hi === lines ? text.length : starts[hi] - 1;
    return {
      line: lo + 1,
      column: characters(text.slice(from, position)) + 1,
      from,
      to,
      preview: text.slice(from, Math.min(from + 160, to)),
    };
  }
  return { starts, lines: text ? lines : 0, chars: characters(text), lineAt, locate };
}

export function insert(text, position, slice, mode) {
  const { kind, sourceTool } = slice;
  const valid = kind === "markdown"
    ? ["link.extract", "page.markdown"]
    : kind === "text"
    ? ["selection", "image.ocr"]
    : [];
  if (
    !valid.includes(sourceTool) || typeof slice.text !== "string" || !slice.text ||
    !["below", "cursor", "append", "replace"].includes(mode)
  ) throw diagnostic("UNSUPPORTED_TYPE");
  if (mode === "replace" && text) throw diagnostic("TARGET_DIRTY");
  if (slice.text.length > LIMITS.markdownBytes) throw diagnostic("LIMIT_EXCEEDED");
  const incoming = slice.text.replace(/\r\n?/g, "\n");
  const last = mode === "append" ? text.length : position;
  const lineEnd = text.indexOf("\n", last);
  const at = mode === "below" && lineEnd >= 0 ? lineEnd : mode === "below" ? text.length : last;
  const prefix = (mode === "below" && text || mode === "append" && text && !text.endsWith("\n"))
    ? "\n"
    : "";
  assertInputBudget("markdown.edit", text, prefix, incoming);
  const chunk = prefix + incoming;
  const next = text.slice(0, at) + chunk + text.slice(at);
  assertInputBudget("markdown.edit", next);
  const end = at + chunk.length;
  return { text: next, start: end, end, first: at + prefix.length, count: characters(incoming) };
}

export function format({ text, start, end }, kind, placeholder) {
  function edit(from, to, value, offset = 0, length = value.length) {
    const next = text.slice(0, from) + value + text.slice(to);
    assertInputBudget("markdown.edit", next);
    return { text: next, start: from + offset, end: from + offset + length };
  }
  if (end - start > LIMITS.manualBytes) throw diagnostic("LIMIT_EXCEEDED");
  const selected = text.slice(start, end);
  const fill = selected || placeholder;
  const wrap = (a, b = a) => edit(start, end, a + fill + b, a.length, fill.length);
  if (kind === "Bold") return wrap("**");
  if (kind === "Italic") return wrap("*");
  if (kind === "Link" || kind === "Image") {
    return wrap(kind === "Image" ? "![" : "[", "](https://)");
  }
  if (["Code", "Table", "Rule"].includes(kind)) {
    const before = start && text[start - 1] !== "\n" ? "\n" : "";
    const after = end < text.length && text[end] !== "\n" ? "\n" : "";
    if (kind === "Rule") {
      return edit(
        start,
        end,
        before + "---\n" + selected + after,
        before.length + 4,
        selected.length,
      );
    }
    if (kind === "Table") {
      let columns = 1, maxColumns = 2, rowCount = 1;
      for (const c of fill) {
        if (c === "\t") maxColumns = Math.max(maxColumns, ++columns);
        if (c === "\n") {
          rowCount++;
          columns = 1;
        }
        if (maxColumns > 1000 || rowCount * maxColumns > LIMITS.snapshotCells) {
          throw diagnostic("LIMIT_EXCEEDED");
        }
      }
      const rows = fill.split("\n").map((line) =>
        line.split("\t").map((cell) => cell.replaceAll("\\", "\\\\").replaceAll("|", "\\|"))
      );
      const width = rows.reduce((n, row) => Math.max(n, row.length), 2);
      if (width > 1000 || width * rows.length > 50000) throw diagnostic("LIMIT_EXCEEDED");
      if (rows.length === 1) rows.push([]);
      rows.splice(1, 0, Array(width).fill("---"));
      const table = rows.map((row) =>
        "| " + Array.from({ length: width }, (_, i) => row[i] || "").join(" | ") + " |"
      ).join("\n");
      return edit(start, end, before + table + after, before.length + 2, rows[0][0].length);
    }
    let size = 3;
    for (const match of fill.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
    const fence = "`".repeat(size);
    return wrap(before + fence + "\n", (fill.endsWith("\n") ? "" : "\n") + fence + after);
  }
  const heading = /^H[1-6]$/.test(kind);
  const prefix = heading
    ? "#".repeat(Number(kind[1])) + " "
    : ({ Quote: "> ", List: "- ", Number: "1. ", Task: "- [ ] " })[kind];
  if (!prefix) throw diagnostic("UNSUPPORTED_TYPE");
  if (!selected) {
    const lead = start && text[start - 1] !== "\n" ? "\n" : "";
    return wrap(lead + prefix, end < text.length && text[end] !== "\n" ? "\n" : "");
  }
  const from = start ? text.lastIndexOf("\n", start - 1) + 1 : 0;
  const newline = text.indexOf("\n", end - 1);
  const to = newline === -1 ? text.length : newline;
  if (to - from > LIMITS.manualBytes) throw diagnostic("LIMIT_EXCEEDED");
  let rowCount = 1;
  for (let i = from; i < to; i++) {
    if (text[i] === "\n" && ++rowCount > LIMITS.previewLines) throw diagnostic("LIMIT_EXCEEDED");
  }
  const rows = text.slice(from, to).split("\n");
  const pattern = heading
    ? /^#{1,6}\s+/
    : ({ Quote: /^> ?/, List: /^[-*+] /, Task: /^[-*+] \[[ xX]\] /, Number: /^\d+[.)] / })[kind];
  const remove = rows.every((line) =>
    heading ? line.trimStart().startsWith(prefix) : pattern.test(line.trimStart())
  );
  const value = rows.map((line, i) => {
    const content = line.trimStart(), indent = line.slice(0, line.length - content.length);
    const mark = kind === "Number" ? String(i + 1) + ". " : prefix;
    const rest = remove || heading
      ? content.replace(pattern, "")
      : kind === "Task"
      ? content.replace(/^[-*+] (?:\[[ xX]\] )?/, "")
      : content;
    return indent + (remove ? "" : mark) + rest;
  }).join("\n");
  return edit(from, to, value);
}

// 两组递增的块边界之间分段插值。首尾强制对应两边可滚动区域的边缘。
export function interpolate(points, offset, reverse = false) {
  const x = reverse ? 1 : 0, y = 1 - x;
  let low = 0, high = points.length - 1;
  if (offset <= 0 || high < 1) return 0;
  if (offset >= points[high][x]) return points[high][y];
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (points[middle][x] <= offset) low = middle;
    else high = middle;
  }
  const a = points[low], b = points[high];
  // 预览可能把共用边界向下取整，差半个 CSS 像素就会落到源码空行。
  // 仅在该边界更近时取同高的最后一项，保留独立段落间的插值。
  if (
    reverse && b[x] - offset <= 0.5 && b[x] - offset < offset - a[x] &&
    points[high + 1]?.[x] === b[x]
  ) {
    while (points[high + 1]?.[x] === b[x]) high++;
    return points[high][y];
  }
  return a[y] + (offset - a[x]) * (b[y] - a[y]) / (b[x] - a[x]);
}
