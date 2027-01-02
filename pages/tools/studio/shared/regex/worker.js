// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../../../lib/browser_toolbox/shared/regex_safety.js";
import { byteLength, diagnostic, LIMITS } from "../limits.js";

// 只在补一个右圆括号即可编译且能唯一定位的情况下给出修复建议。
function unmatched(pattern, flags) {
  const stack = [];
  let bracket = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") i++;
    else if (bracket) bracket = ch !== "]";
    else if (ch === "[") bracket = true;
    else if (ch === "(") stack.push(i);
    else if (ch === ")" && stack.pop() === undefined) return;
  }
  if (stack.length !== 1 || bracket) return;
  try {
    new RegExp(pattern + ")", flags);
    return stack[0];
  } catch {
    return;
  }
}

// 按 JS 替换语义逐段写出，避免 $'、$前缀及嵌套捕获先拼出超大字符串。
function substitute(template, m, text, append) {
  const token = /\$(?:[$&`']|\d{1,2}|<[^>]*>)/g;
  let last = 0;
  for (let part; (part = token.exec(template)) !== null;) {
    append(template.slice(last, part.index));
    last = part.index + part[0].length;
    const key = part[0].slice(1);
    if (key === "$") append("$");
    else if (key === "&") append(m[0]);
    else if (key === "`") append(text.slice(0, m.index));
    else if (key === "'") append(text.slice(m.index + m[0].length));
    else if (key[0] === "<") {
      if (m.groups) append(m.groups[key.slice(1, -1)] ?? "");
      else {
        // 没有命名组时尖括号内仍可能包含另一个替换标记。
        append("$");
        last = token.lastIndex = part.index + 1;
      }
    } else if (+key > 0 && +key < m.length) append(m[+key] ?? "");
    else if (key.length === 2 && +key[0] > 0 && +key[0] < m.length) {
      append(m[+key[0]] ?? "");
      append(key[1]);
    } else append(part[0]);
  }
  append(template.slice(last));
}

function compute({ pattern, flags = "g", text, replacement, group = 1 }) {
  if (
    typeof pattern !== "string" || typeof flags !== "string" || !/^[gims]*$/.test(flags) ||
    typeof text !== "string" || !Number.isInteger(group) || group < 0
  ) throw diagnostic("SYNTAX");
  if (
    pattern.length > LIMITS.regexUnits || byteLength(text) > LIMITS.textBytes ||
    (replacement !== undefined && byteLength(replacement) > LIMITS.textBytes)
  ) throw diagnostic("LIMIT_EXCEEDED");
  let regex;
  try {
    regex = new RegExp(pattern, flags + "d");
  } catch {
    throw Object.assign(diagnostic("SYNTAX"), { offset: unmatched(pattern, flags) });
  }
  if (globalThis.BrowserToolboxRegexSafety.analyze(pattern).code === "complexity") {
    self.postMessage({ risk: true });
  }
  const start = performance.now(), matches = [], extracted = [], pieces = [];
  let selected = 0, bytes = 0, cursor = 0, truncated = false;
  function charge(value) {
    if (
      value.length > LIMITS.textBytes - bytes || (bytes += byteLength(value)) > LIMITS.textBytes
    ) {
      throw diagnostic("LIMIT_EXCEEDED");
    }
  }
  function append(value) {
    if (!value) return;
    charge(value);
    pieces.push(value);
    if (pieces.length >= 8192) pieces.splice(0, pieces.length, pieces.join(""));
  }
  try {
    for (let m; (m = regex.exec(text)) !== null;) {
      if (matches.length >= LIMITS.regexMatches) {
        truncated = true;
        break;
      }
      // 为区间元数据预留空间，限制大量空捕获的结构化克隆。
      bytes += m.length * 96;
      if (bytes > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
      const groups = m.indices.map((pair, i) => {
        if (!pair) return null;
        charge(m[i]);
        return { start: pair[0], end: pair[1], value: m[i] };
      });
      matches.push({ ...groups[0], groups });
      if (replacement !== undefined) {
        selected = group < groups.length ? group : 0;
        if (groups[selected]) {
          charge(groups[selected].value);
          if (extracted.length) charge("\n");
          extracted.push(groups[selected].value);
        }
        append(text.slice(cursor, m.index));
        substitute(replacement, m, text, append);
        cursor = m.index + m[0].length;
      }
      if (!regex.global) break;
      // 仅开放 gims，空匹配按非 Unicode 模式推进一个 UTF-16 单元。
      if (!m[0].length) regex.lastIndex++;
    }
    if (!truncated && replacement !== undefined) append(text.slice(cursor));
  } catch (error) {
    if (error.code !== "LIMIT_EXCEEDED") throw error;
    truncated = true;
  }
  return {
    matches,
    selected,
    truncated,
    extracted: truncated ? [] : extracted,
    replaced: truncated || replacement === undefined ? null : pieces.join(""),
    ms: performance.now() - start,
  };
}
self.onmessage = ({ data }) => {
  try {
    self.postMessage({ result: compute(data) });
  } catch (error) {
    self.postMessage({
      code: error.code === "SYNTAX" || error.code === "LIMIT_EXCEEDED"
        ? error.code
        : "WORKER_ERROR",
      offset: error.offset,
    });
  }
};
