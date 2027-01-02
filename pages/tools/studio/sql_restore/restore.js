// SPDX-License-Identifier: GPL-3.0-or-later
import { placeholderOffsets } from "../shared/mysql/index.js";
import { assertInputBudget, diagnostic, LIMITS } from "../shared/limits.js";

function literal(value, type) {
  if (type === "null") return value === "" ? "null" : null;
  if (/^(?:Byte|Short|Integer|Long|BigInteger|Int)$/i.test(type)) {
    return /^[+-]?\d+$/.test(value) ? value : null;
  }
  if (/^(?:Float|Double|BigDecimal|Decimal)$/i.test(type)) {
    return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? value : null;
  }
  if (/^Boolean$/i.test(type)) return /^(true|false)$/i.test(value) ? value.toLowerCase() : null;
  if (
    /^(String|Character|Char|Date|Time|Timestamp|LocalDate(Time)?|LocalTime|Instant|OffsetDateTime)$/i
      .test(type) &&
    !/[\\\p{Cc}]/u.test(value)
  ) return "'" + value.replaceAll("'", "''") + "'";
  return null;
}

// MyBatis 在每个值后标注类型。只有完整尾标或裸 null 后才可能开始下一项。
export function parameters(text) {
  const values = [];
  let start = 0;
  const ends = /\(([\w.$[\]]{1,100})\)|null/g;
  for (const match of text.matchAll(ends)) {
    const end = match.index + match[0].length;
    if (!match[1] && match.index !== start) continue;
    if (end !== text.length && text[end] !== ",") continue;
    const value = text.slice(start, match.index), type = match[1] ?? "null";
    values.push({
      start,
      end,
      value,
      type,
      raw: text.slice(start, end),
      sql: match[1] === "null" ? null : literal(value, type),
    });
    if (values.length > LIMITS.listItems) throw diagnostic("LIMIT_EXCEEDED");
    if (end === text.length) return values;
    start = end + 1 + Number(text[end + 1] === " ");
    if (start === text.length) break;
  }
  if (text) values.push({ start, end: text.length, raw: text.slice(start), type: "", sql: null });
  return values;
}

function identify(prefix) {
  const tags = [...prefix.matchAll(/\[([^\[\]]{1,256})\]/g)].map((m) => m[1]);
  const request = /\b(?:request(?:Id)?|req(?:Id)?|trace(?:Id)?|rid)\s*[:=]\s*([^\s,\]]+)/i.exec(
    prefix,
  )?.[1];
  const thread = /\bthread(?:Id)?\s*[:=]\s*([^\s,\]]+)/i.exec(prefix)?.[1];
  const statement = /\b(?:statement(?:Id)?|stmt(?:Id)?|sqlId)\s*[:=]\s*([^\s,\]]+)/i.exec(prefix)
    ?.[1];
  const plain = tags.filter((x) =>
    !/[=:]/.test(x) && !/^(?:debug|info|trace|warn|error)$/i.test(x)
  );
  const req = plain.find((x) => /^(?:t|req|trace|request|rid)[-_]/i.test(x));
  return {
    thread: thread ?? plain.find((x) => x !== req),
    request: request ?? req ?? plain[1],
    statement,
    time: prefix.match(/\b\d\d:\d\d:\d\d(?:[.,]\d+)?/)?.[0],
  };
}

export function conflict(a, b) {
  return ["request", "thread", "statement"].some((k) => a[k] && b[k] && a[k] !== b[k]);
}
function resolve(template, param, manual) {
  const values = param?.values ?? [];
  let offsets = [], problem = "";
  try {
    offsets = placeholderOffsets(template.body);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw diagnostic("LIMIT_EXCEEDED");
    problem = "Syntax";
  }
  if (!template.body.trim()) problem = "Syntax";
  if (!problem) {
    if (!param) problem = "Unpaired";
    else if (
      !param.corrected &&
      values.some((v) => v.value?.includes(","))
    ) problem = "Ambiguous";
    else if (values.some((v) => v.sql === null)) problem = "Unsafe";
    else if (values.length < offsets.length) problem = "Missing";
    else if (values.length > offsets.length) problem = "Extra";
  }
  let replaced = 0, start = 0;
  const parts = [];
  for (const [i, pos] of offsets.entries()) {
    if (problem === "Ambiguous" && values.length !== offsets.length) break;
    const value = values[i]?.sql;
    if (value === null) break;
    if (value === undefined) break;
    parts.push(template.body.slice(start, pos), value);
    replaced++;
    start = pos + 1;
  }
  parts.push(template.body.slice(start));
  return { template, param, manual, offsets, problem, replaced, sql: parts.join("") };
}

// 先依据双方共有的强标识分流，流内一个模板和一个随后出现的参数才是唯一解。
// 弱证据不能消耗其他请求尚未处理的记录，手工确认也不触发自动消歧。
function pair(batch, groups, used) {
  const matches = new Map(), blocked = new Set();
  const positions = new Map(batch.map((r, i) => [r, i]));
  const free = (r) => !blocked.has(r) && !matches.has(r) && !used.has(r.line);
  const lone = batch.length === 2 && batch[0].template && !batch[1].template;
  const noId = (r) => !r.request && !r.thread && !r.statement;
  const multiple = batch.filter((r) => r.template).length > 1;
  for (
    const keys of [
      ["request", "thread", "statement"],
      ["request", "statement"],
      ["request", "thread"],
      ["thread", "statement"],
      ["request"],
      ["statement"],
      ["thread"],
      [],
    ]
  ) {
    const streams = new Map();
    for (const r of batch) {
      if (!free(r) || !keys.every((k) => r[k])) continue;
      if (!keys.length && !lone && !noId(r)) continue;
      const key = JSON.stringify(keys.map((k) => r[k]));
      if (!streams.has(key)) streams.set(key, []);
      streams.get(key).push(r);
    }
    for (const stream of streams.values()) {
      let i = 0;
      while (i < stream.length) {
        if (!stream[i].template) {
          i++;
          continue;
        }
        const start = i;
        while (i < stream.length && stream[i].template) i++;
        const pivot = i;
        while (i < stream.length && !stream[i].template) i++;
        if (i === pivot) continue;
        const a = stream[start], b = stream[pivot];
        if (
          pivot - start !== 1 || i - pivot !== 1 || conflict(a, b) ||
          !lone && !multiple && !a.request && !a.statement ||
          !keys.length && !lone && positions.get(b) !== positions.get(a) + 1
        ) {
          for (let j = start; j < i; j++) blocked.add(stream[j]);
          continue;
        }
        matches.set(a, b);
        used.add(b.line);
      }
    }
  }
  for (const a of batch) if (a.template) groups.push(resolve(a, matches.get(a), false));
}

// 校正按用户指定的一行一值读取，不再从逗号推断边界。校正值仍须经过同样的类型检查。
function corrected(text) {
  const rows = text.split("\n", LIMITS.listItems + 1);
  if (rows.length > LIMITS.listItems) throw diagnostic("LIMIT_EXCEEDED");
  return rows.map((raw) => {
    const match = /\(([\w.$[\]]{1,100})\)$/.exec(raw);
    const type = raw === "null" ? "null" : match?.[1] ?? "";
    const value = match ? raw.slice(0, match.index) : "";
    return { raw, type, value, sql: match?.[1] === "null" ? null : literal(value, type) };
  });
}

export function restore(text, range, choices = new Map(), corrections = new Map()) {
  assertInputBudget("sql.restore", text);
  text = text.replace(/\r\n?/g, "\n");
  let segment = 0, index = 0, start = 0, line = range?.[0][0] ?? 1;
  const groups = [], used = new Set(), params = new Map();
  let batch = [], items = 0;
  function flush() {
    if (batch.length) pair(batch, groups, used);
    batch = [];
  }
  for (const match of text.matchAll(/[^\n]+|\n/g)) {
    const raw = match[0];
    if (raw === "\n") {
      index++;
      start = match.index + 1;
      if (range && line === range[segment][1]) {
        flush();
        segment++;
        line = range[segment]?.[0];
      } else line++;
      continue;
    }
    const marker = /(?:^|\s|==>)(Preparing|Parameters)\s*:[ \t]?/i.exec(raw);
    if (!marker) continue;
    const bodyAt = marker.index + marker[0].length, body = raw.slice(bodyAt);
    const template = marker[1].toLowerCase() === "preparing";

    const record = {
      ...identify(raw.slice(0, marker.index)),
      raw,
      line,
      index,
      segment,
      start,
      bodyAt,
      body,
      template,
    };
    if (!template) {
      record.corrected = corrections.has(line);
      record.values = record.corrected
        ? corrected(corrections.get(line))
        : parameters(body.trimEnd());
      params.set(line, record);
      items += record.values.length;
    }
    if (++items > LIMITS.listItems) throw diagnostic("LIMIT_EXCEEDED");
    batch.push(record);
  }
  flush();
  for (const [i, g] of groups.entries()) {
    const a = g.template, b = params.get(choices.get(a.line));
    if (!g.param && b && b.segment === a.segment && b.line > a.line && !used.has(b.line)) {
      groups[i] = resolve(a, b, true);
      used.add(b.line);
    }
  }
  for (const p of params.values()) {
    if (!used.has(p.line)) groups.push({ param: p, problem: "Orphan", sql: p.raw });
  }
  groups.sort((a, b) => (a.template ?? a.param).line - (b.template ?? b.param).line);
  const confirmed = groups.filter((g) => !g.problem);
  assertInputBudget("sql.restore", groups.map((g) => g.sql).join("\n\n"));
  return { groups, confirmed, lines: text ? index + 1 : 0 };
}

export function output(result, label = "") {
  const parts = result.confirmed.map((g) => g.sql);
  if (label) {
    for (const g of result.groups) {
      if (g.problem) {
        const lines = [g.template?.line, g.param?.line].filter(Boolean).join(", ");
        parts.push("-- " + label + " [" + lines + "]\n-- " + g.sql.replaceAll("\n", "\n-- "));
      }
    }
  }
  const text = parts.join("\n\n");
  assertInputBudget("sql.restore", text);
  return text;
}
