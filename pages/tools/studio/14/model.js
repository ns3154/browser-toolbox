// SPDX-License-Identifier: GPL-3.0-or-later
import {
  formatPath,
  nodeText,
  parsePath,
  parseStrictJson,
  parseTable,
  writeCsv,
} from "../shared/data/index.js";
import { runRegex } from "../shared/regex/index.js";
import { assertInputBudget, diagnostic, LIMITS } from "../shared/limits.js";
import { integer, logCount, validId } from "../shared/handoff/protocol.js";

export const rules = ["Email", "Phone", "Cookie", "Token", "Card"];
const newline = /\r\n?|\n/g;
export function receive(slice, o, state) {
  if (
    !o || o.mode !== "replace" || o.slot !== "input" || slice?.slot !== "input" ||
    !validId(o.transferId) || o.signal?.aborted || state.revision !== o.targetRevision ||
    state.selectionRevision !== o.selectionRevision || !slice.text
  ) throw diagnostic("TARGET_CHANGED");
  assertInputBudget("data.mask", slice.text);
  if (slice.kind === "text" && slice.sourceTool === "selection") {
    return { text: slice.text, format: "Text" };
  }
  if (
    slice.kind !== "logLines" || slice.sourceTool !== "log.view" ||
    !integer(slice.sourceRevision) || !integer(slice.selectionRevision) ||
    slice.unit !== undefined && slice.unit !== "lines" || logCount(slice.range) !== slice.count ||
    slice.text.split(newline, slice.count + 1).length !== slice.count
  ) throw diagnostic("UNSUPPORTED_TYPE");
  const numbers = [];
  for (const [first, last] of slice.range) for (let n = first; n <= last; n++) numbers.push(n);
  return { text: slice.text, numbers, format: "Log" };
}

const detectors = [
  ["Email", /[a-z0-9.!#$%&'*+/?^_{|}~-]{1,128}@[a-z0-9.-]{1,253}\.[a-z]{2,63}\b/gi],
  ["Phone", /(?<!\d)(?:(?:\+?86[- ]?)?1[3-9]\d{9}|\+\d{1,3}(?:[ -]?\d){7,12})(?!\d)/g],
  ["Card", /(?<!\d)(?:\d{17}[\dXx]|(?:\d[ -]?){12,18}\d)(?!\d)/g],
  ["Token", /\b(?:Bearer|Basic)[ \t]+[^\s,;"']+|\b(?:sk[-_]|ghp_|eyJ)[\w.~+/-]{6,}={0,2}/gi],
];
function fieldType(name, options) {
  const key = name.toLowerCase().replace(/[-_ ]/g, "");
  if (options.active.includes("Cookie") && /^(?:set)?cookie[s]?$/.test(key)) return "Cookie";
  if (
    options.active.includes("Token") &&
    /^(?:(?:proxy)?authorization|.*token|(?:x)?apikey|password|secret|clientsecret|sessionid)$/
      .test(key)
  ) return "Token";
  if (options.names.has(name.toLowerCase())) return "Field";
}

function replacement(hit, strategy, substitute) {
  const { type, value, group } = hit;
  if (type === "Token" || type === "Cookie") return "[REDACTED_" + type.toUpperCase() + "]";
  if ((type === "Field" || type === "Pattern") && substitute) return substitute;
  if (type === "Field" || type === "Pattern" || hit.conflict) return "[MASKED_FIELD]";
  if (strategy === "Whole") return "[REDACTED_" + type.toUpperCase() + "]";
  if (type === "Phone" && /^1\d{10}$/.test(value)) {
    return value.slice(0, 3) + "****" + value.slice(-4);
  }
  if (strategy === "Alias" && type !== "Phone") return type.toUpperCase() + "_" + group;
  if (type === "Email") return value[0] + "***" + value.slice(value.indexOf("@"));
  return value.slice(0, 2) + "****" + value.slice(-4);
}

function offsetMap(raw, csv) {
  const positions = [0];
  for (let i = 0; i < raw.length;) {
    if (csv && raw.startsWith('""', i)) i += 2;
    else if (!csv && raw[i] === "\\") i += raw[i + 1] === "u" ? 6 : 2;
    else i++;
    positions.push(i);
  }
  return positions;
}

// 按标量的真实字符检测，映射回原输入区间。非命中片段不经过数值转换或 JSON 重排。
function unitsFor(text, options) {
  const units = [];
  let jsonStart = -1, table;
  const add = (start, end, value, path = [], kind = "text", key = "") => {
    units.push({ start, end, value, path, kind, key, matches: [] });
  };
  function json(base) {
    jsonStart = base;
    const { root } = parseStrictJson(text.slice(base), { studio: false });
    function visit(n, inherited) {
      const key = typeof n.path.at(-1) === "string" ? n.path.at(-1) : "";
      const explicit = options.paths.some((p) =>
        p.length === n.path.length && p.every((v, i) => v === null || v === n.path[i])
      );
      const type = fieldType(key, options) || inherited || (explicit ? "Field" : undefined);
      if (n.entries) { for (const e of n.entries) visit(e.value, type); }
      else if (n.items) { for (const item of n.items) visit(item, type); }
      else {
        const q = Number(n.type === "string");
        add(
          base + n.start + q,
          base + n.end - q,
          nodeText(n),
          n.path,
          q ? "string" : "scalar",
          key,
        );
        units.at(-1).forced = type;
      }
    }
    visit(root);
  }
  if (options.format === "Json") json(0);
  else if (["Csv", "Tsv"].includes(options.format)) {
    const delimiter = options.format === "Csv" ? "," : "\t";
    const { headers, rows, issues, bom } = parseTable(text, { delimiter });
    if (issues.length) throw Object.assign(diagnostic("INVALID_CSV"), { line: issues[0].line });
    table = { rows: [headers, ...rows], delimiter, bom };
    let pos = Number(bom);
    for (const [r, row] of table.rows.entries()) {
      for (const [c, cell] of row.entries()) {
        const quoted = text[pos] === '"';
        const start = pos + Number(quoted);
        const end = start + (quoted ? cell.replaceAll('"', '""').length : cell.length);
        add(start, end, cell, [r, c], "cell", r ? headers[c] : "");
        pos = end + Number(quoted);
        pos += text.startsWith("\r\n", pos) ? 2 : 1;
      }
    }
  } else if (options.format === "Request") {
    const split = /\r?\n\r?\n/.exec(text);
    const headers = text.slice(0, split?.index ?? text.length);
    let first = true, isJson = false;
    for (const m of headers.matchAll(/[^\r\n]+/g)) {
      const pair = /^([^:\s]+):[ \t]*(.*)$/.exec(m[0]);
      if (!pair) {
        if (!first || !/^[A-Z]+ \S+(?: HTTP\/[\d.]+)?$/.test(m[0])) {
          throw diagnostic("INVALID_REQUEST");
        }
        add(m.index, m.index + m[0].length, m[0]);
      } else {
        const [, key, value] = pair;
        if (/^content-type$/i.test(key) && /json/i.test(value)) isJson = true;
        add(m.index + m[0].length - value.length, m.index + m[0].length, value, [key], "text", key);
      }
      first = false;
    }
    if (split) {
      const at = split.index + split[0].length, body = text.slice(at);
      if (isJson || /^\s*[[{]/.test(body)) json(at);
      else add(at, text.length, body);
    }
  } else add(0, text.length, text);
  return { units, table, jsonStart };
}

function collect(units, options, custom) {
  let index = 0, base = 0, count = 0;
  for (const unit of units) {
    const { value, key } = unit;
    const add = (type, a, b, priority = 1) => {
      if (a === b) return;
      if (++count > LIMITS.regexMatches) throw diagnostic("LIMIT_EXCEEDED");
      if (unit.kind === "scalar") {
        a = 0;
        b = value.length;
      }
      unit.matches.push({ type, a, b, priority });
    };
    const forced = unit.forced || fieldType(key, options);
    if (forced) add(forced, 0, value.length, 4);
    if (unit.kind === "text") {
      let consumed = 0;
      for (
        const m of value.matchAll(/(?:^|[\s?&,;{(])["']?([\w.-]{1,128})["']?[ \t]*[:=][ \t]*/gm)
      ) {
        if (m.index < consumed) continue;
        const type = fieldType(m[1], options);
        if (!type) continue;
        let start = m.index + m[0].length;
        const quote = value[start];
        const quoted = quote === '"' || quote === "'";
        if (quoted) start++;
        let end = start;
        // 引号前的反斜杠两两消耗，转义引号属于值。缺失闭引号时保守遮至文末。
        const stop = type === "Cookie" ? /[\r\n]/ : type === "Token" ? /[\r\n&,;]/ : /[\s&,;})]/;
        while (end < value.length) {
          if (quoted && value[end] === "\\") {
            end = Math.min(end + 2, value.length);
            continue;
          }
          if (quoted ? value[end] === quote : stop.test(value[end])) break;
          end++;
        }
        consumed = end;
        add(type, start, end, 3);
      }
    }
    for (const [type, regex] of detectors) {
      if (options.active.includes(type)) {
        for (const m of value.matchAll(regex)) add(type, m.index, m.index + m[0].length);
      }
    }
    while (index < custom.length && custom[index].start <= base + value.length) {
      const { start, end } = custom[index++];
      if (start === end || start < base || end > base + value.length) {
        throw diagnostic("INVALID_PATTERN");
      }
      add("Pattern", start - base, end - base, 2);
    }
    base += value.length + 1;
  }
}

function coalesce(matches) {
  const out = [];
  for (const m of matches.sort((a, b) => a.a - b.a || b.priority - a.priority || b.b - a.b)) {
    const prev = out.at(-1);
    if (!prev || prev.b <= m.a) {
      out.push(m);
      continue;
    }
    if (prev.type !== m.type || prev.a !== m.a || prev.b !== m.b) prev.conflict = true;
    if (m.priority > prev.priority) {
      prev.type = m.type;
      prev.priority = m.priority;
    }
    prev.b = Math.max(prev.b, m.b);
  }
  return out;
}

export async function analyze(
  text,
  {
    format = "Text",
    strategy = "Partial",
    active = rules,
    fields = "",
    pattern = "",
    substitute = "",
    numbers,
    signal,
  } = {},
) {
  assertInputBudget("data.mask", text);
  if (substitute.length > 128 || /[\r\n]/.test(substitute)) throw diagnostic("INVALID_PATTERN");
  const names = new Set(), paths = [];
  if (fields.length > LIMITS.regexUnits || pattern.length > LIMITS.regexUnits) {
    throw diagnostic("LIMIT_EXCEEDED");
  }
  for (const name of fields.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)) {
    if (name.startsWith("$")) paths.push(parsePath(name));
    else names.add(name.toLowerCase());
  }
  if (paths.length > 32) throw diagnostic("LIMIT_EXCEEDED");
  const options = { format, names, paths, active };
  const { units, table, jsonStart } = unitsFor(text, options);
  let custom = [];
  if (pattern) {
    const result = await runRegex({
      text: units.map((u) => u.value).join("\n"),
      pattern,
      flags: "g",
    }, { signal });
    if (result.truncated) throw diagnostic("LIMIT_EXCEEDED");
    custom = result.matches;
  }
  if (signal?.aborted) throw diagnostic("CANCELLED");
  collect(units, options, custom);
  const hits = [], groups = new Map(), counts = new Map();
  let line = 1, last = 0;
  for (const unit of units) {
    const { kind, start, end, path, value } = unit;
    if (!unit.matches.length) continue;
    const map = end - start === value.length
      ? null
      : offsetMap(text.slice(start, end), kind === "cell");
    for (const m of coalesce(unit.matches)) {
      const raw = value.slice(m.a, m.b);
      const key = m.type + "\0" + raw;
      if (!groups.has(key)) {
        const id = (counts.get(m.type) || 0) + 1;
        counts.set(m.type, id);
        groups.set(key, id);
      }
      const from = start + (map ? map[m.a] : m.a), to = start + (map ? map[m.b] : m.b);
      for (const _ of text.slice(last, from).matchAll(newline)) line++;
      last = from;
      const hit = {
        ...m,
        cell: kind === "cell" ? path : null,
        start: from,
        end: to,
        line: numbers?.[line - 1] ?? line,
        path: path.length ? formatPath(path) : "",
        kind,
        value: raw,
        group: groups.get(key),
        strategy,
        id: hits.length,
      };
      hit.replacement = replacement(hit, strategy, substitute);
      if (hit.replacement === hit.value) throw diagnostic("INVALID_PATTERN");
      hits.push(hit);
    }
  }
  return { text, hits, numbers, format, table, jsonStart, lines: text.split(newline).length };
}

export function renderOutput(plan, exceptions = new Set(), protect = true) {
  const { hits, text, table, jsonStart } = plan;
  if (table) return tableOutput(plan, exceptions, protect);
  let cursor = 0, output = "";
  const marks = [];
  for (const hit of hits) {
    output += text.slice(cursor, hit.start);
    const kept = exceptions.has(hit.id);
    let value = kept ? text.slice(hit.start, hit.end) : hit.replacement;
    if (!kept) {
      if (hit.kind === "string") value = JSON.stringify(value).slice(1, -1);
      if (hit.kind === "scalar") value = JSON.stringify(value);
    }
    marks.push({ start: output.length, end: output.length + value.length, kept, hit });
    output += value;
    cursor = hit.end;
  }
  output += text.slice(cursor);
  assertInputBudget("data.mask", output);
  if (jsonStart >= 0) {
    const base = jsonStart === 0 ? 0 : output.search(/\r?\n\r?\n/);
    if (base < 0) throw diagnostic("INVALID_REQUEST");
    parseStrictJson(output.slice(base), { studio: false });
  }
  return { output, marks, riskCount: 0 };
}

// 先在解码后的单元格中应用替换，再由共用写入器决定引号、转义和防护。
// 高亮按实际输出重新定位，包括单元格内成对引号和防公式前缀。
function tableOutput({ table, hits }, exceptions, protect) {
  const { delimiter, bom, rows } = table;
  let i = 0;
  const marks = [];
  const encodedLength = (v) => v.replaceAll('"', '""').length;
  const changed = rows.map((row, r) =>
    row.map((cell, c) => {
      let value = "", at = 0, len = 0;
      while (hits[i]?.cell[0] === r && hits[i].cell[1] === c) {
        const h = hits[i++], kept = exceptions.has(h.id);
        const prefix = cell.slice(at, h.a);
        const patch = kept ? h.value : h.replacement;
        value += prefix + patch;
        len += encodedLength(prefix);
        marks.push({ start: len, end: len + encodedLength(patch), kept, hit: h });
        len += encodedLength(patch);
        at = h.b;
      }
      return value + cell.slice(at);
    })
  );
  const { text: output, riskCount } = writeCsv(changed, { delimiter, bom, protect });
  assertInputBudget("data.mask", output);
  const checked = parseTable(output, { delimiter, header: false });
  if (i !== hits.length || checked.rows.length !== rows.length || checked.issues.length) {
    throw diagnostic("INVALID_CSV");
  }
  let pos = Number(bom);
  i = 0;
  for (const [r, row] of checked.rows.entries()) {
    for (const [c, cell] of row.entries()) {
      if (row.length !== rows[r].length) throw diagnostic("INVALID_CSV");
      const q = Number(output[pos] === '"');
      while (marks[i]?.hit.cell[0] === r && marks[i].hit.cell[1] === c) {
        const mark = marks[i++], offset = pos + q + cell.length - changed[r][c].length;
        mark.start += offset;
        mark.end += offset;
      }
      pos += q * 2 + encodedLength(cell) + (c === row.length - 1 ? 2 : 1);
    }
  }
  if (i !== marks.length) throw diagnostic("INVALID_CSV");
  return { output, marks, riskCount };
}
