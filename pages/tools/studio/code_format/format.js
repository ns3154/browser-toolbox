// SPDX-License-Identifier: GPL-3.0-or-later
import { adapters, highlight, scan } from "./highlight.js";
import { validateXml } from "./xml.js";
import { formatSql } from "./sql.js";
import { byteLength, LIMITS } from "../shared/limits.js";

export const extensions = {
  javascript: "js",
  java: "java",
  css: "css",
  xml: "xml",
  sql: "sql",
  python: "py",
};
export function detect(text, { language, filename = "", hint } = {}) {
  const sample = text.slice(0, 16384).replace(
    /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|-- [^\n]*\n|#[^\n]*\n)+/,
    "",
  );
  const method =
    /^(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|static|final|synchronized)\s+)*(?!function\b|async\b|return\b)[\w$]+(?:<[^;{}]+>)?(?:\[\])?\s+[\w$]+\s*\([^;{}]*\)\s*(?:throws\s+[\w., ]+)?\{/
      .test(sample);
  const manual = language && language !== "auto";
  const ext = filename.split(".").pop().toLowerCase();
  const score = { java: 0, javascript: 0, css: 0, sql: 0, xml: 0 };
  for (const k of Object.keys(score)) {
    if (k === hint) score[k] += 7;
    if (filename && extensions[k] === ext) score[k] += 6;
  }
  if (
    /^(?:select|update|delete|insert|with|in\s*\(|where|create\s+table)\b/i.test(sample) ||
    /^in\s*\(/i.test(sample)
  ) score.sql += 5;
  if (/^<(?:[\w:!?]|\/)/.test(sample)) score.xml += 5;
  if (
    /^@(?:media|supports|layer|import|font-face)\b|^[^{};=]+\{\s*(?:\/\*[\s\S]*?\*\/\s*)?(?:--)?[\w-]+\s*:/i
      .test(sample)
  ) score.css += 5;
  if (
    method ||
    /^(?:package|import java\.|public|private|protected|final|static|void|int|boolean|double|String|System\.|@Override|[\w]+<[^>]+>\s+\w+)/
      .test(sample)
  ) score.java += 5;
  if (
    /^(?:const|let|var|function|export|async|import\s+[{*]|console\.|document\.|window\.)\b|=>/
      .test(sample)
  ) score.javascript += 6;
  const [first, second] = Object.keys(score).sort((a, b) => score[b] - score[a]);
  const kind = manual ? language : first;
  if (
    !Object.hasOwn(score, kind) ||
    !manual && /^(?:def |from \w+ import |import requests\b|print\s*\(|#!.*python)/.test(sample)
  ) throw new SyntaxError("language");
  return {
    language: kind,
    method: kind === "java" && method,
    uncertain: !manual && score[first] === score[second],
    alternative: !manual && score[first] === score[second] ? second : undefined,
  };
}

function spaced(tokens) {
  let result = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], prev = tokens[i - 1], next = tokens[i + 1];
    if (
      t.type === "punct" && t.text === "," && next && next.type !== "space" &&
      !/^[)\]}]$/.test(next.text)
    ) {
      result += ", ";
    } else if (
      t.type === "punct" && /^[+*=/%-]$/.test(t.text) && prev && next &&
      (prev.type !== "punct" || /^[)\]]$/.test(prev.text)) &&
      (next.type !== "punct" || next.text === "(") &&
      !(/^[-+]$/.test(t.text) && /\d[eE]$/.test(prev.text))
    ) {
      result += (prev.type === "space" ? "" : " ") + t.text + (next.type === "space" ? "" : " ");
    } else result += t.text;
  }
  return result;
}
function verify(a, b, js) {
  let j = 0, wasBreak = false;
  for (const token of a) {
    if (token.type === "space") {
      wasBreak ||= /[\r\n\u2028\u2029]/.test(token.text);
      continue;
    }
    let hasBreak = false;
    while (b[j]?.type === "space") hasBreak = /[\r\n\u2028\u2029]/.test(b[j++].text) || hasBreak;
    if (
      token.type !== b[j]?.type || token.text !== b[j].text || js && j > 0 && wasBreak && !hasBreak
    ) throw new SyntaxError("tokens");
    wasBreak = false;
    j++;
  }
  if (b.slice(j).some((t) => t.type !== "space")) throw new SyntaxError("tokens");
}

// 自定义属性值可以是任意令牌序列，保留冒号之后到同层分号或右花括号前的所有空白。
function customProperties(list) {
  const spans = [];
  for (let i = 0; i < list.length; i++) {
    const first = list[i];
    if (first.text !== "-" || list[i + 1]?.text !== "-" || list[i + 1].start !== first.end) {
      continue;
    }
    let j = i + 2;
    while (j < list.length && ![";", ":", "{", "}", "(", ")"].includes(list[j].text)) j++;
    if (list[j]?.text !== ":") {
      i = j - 1;
      continue;
    }
    let depth = 0, k = j + 1;
    for (; k < list.length; k++) {
      const token = list[k].text;
      if (!depth && (token === ";" || token === "}")) break;
      if (["(", "{", "["].includes(token)) depth++;
      if ([")", "}", "]"].includes(token)) depth--;
    }
    if (!list[k]) throw new SyntaxError("CSS");
    spans.push([list[j].end, list[k].start]);
    i = k - 1;
  }
  return spans;
}
function restoreCustom(text, source, output) {
  const from = customProperties(source);
  if (!from.length) return output;
  const to = customProperties(scan(output, "css"));
  if (from.length !== to.length) throw new SyntaxError("CSS");
  const parts = [];
  let cursor = 0;
  for (let i = 0; i < from.length; i++) {
    parts.push(output.slice(cursor, to[i][0]), text.slice(...from[i]));
    cursor = to[i][1];
  }
  return parts.join("") + output.slice(cursor);
}

export function format(text, options = {}) {
  if (byteLength(text) > LIMITS.textBytes) throw new RangeError("size");
  const info = detect(text, options), kind = info.language;
  const indentSize = [2, 4, 8].includes(Number(options.indent)) ? Number(options.indent) : 4;
  const unit = options.indent === "tab" ? "\t" : " ".repeat(indentSize);
  let output;
  if (kind === "sql") output = formatSql(text, unit, options.mode, options.terminate);
  else {
    const source = scan(text, kind);
    if (kind === "xml") validateXml(source);
    const doc = adapters.adapterFor(kind).format(text, {
      studioFragment: true,
      indentSize,
      indent: unit,
    });
    output = kind === "css" ? restoreCustom(text, source, doc.formatted) : doc.formatted;
    if (kind === "java" || kind === "javascript") {
      if (doc.metadata.conservative && !source.some((t) => t.type === "textblock")) {
        throw new SyntaxError("literal");
      }
      output = spaced(scan(output, kind));
    }
    const after = scan(output, kind);
    if (kind === "xml") {
      // 只允许排版器在标签之间增加缩进。原有混合内容由适配器整段原样返回。
      const meaningful = (t) => t.type !== "text" || t.text.trim();
      verify(source.filter(meaningful), after.filter(meaningful), false);
    } else verify(source, after, kind === "javascript");
  }
  if (byteLength(output) > LIMITS.textBytes) throw new RangeError("size");
  return { ...info, output };
}
export function runFormat(text, options) {
  try {
    const result = format(text, options);
    if (byteLength(text) <= LIMITS.manualBytes && byteLength(result.output) <= LIMITS.manualBytes) {
      for (const [name, value] of [["source", text], ["result", result.output]]) {
        const tokens = highlight(value, result.language).filter((t) =>
          !["plain", "space", "punct", "text", "operator"].includes(t.type)
        );
        if (tokens.length <= 10000) result[name] = tokens;
      }
    }
    return result;
  } catch (error) {
    const offset = error.offset;
    let line = 1, last = 0;
    for (let i = 0; i < offset; i++) {
      if (text[i] === "\r" || text[i] === "\n") {
        if (text[i] === "\r" && text[i + 1] === "\n") i++;
        line++;
        last = i + 1;
      }
    }
    return {
      error: error.expected
        ? error.actual ? "Missing" : "Unclosed"
        : error instanceof RangeError || error instanceof adapters.FormatterBudgetError
        ? "Limit"
        : "Invalid",
      offset,
      line,
      column: (offset ?? 0) - last + 1,
      expected: error.expected,
      actual: error.actual,
    };
  }
}
