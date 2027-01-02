// SPDX-License-Identifier: GPL-3.0-or-later

// 前提是整稿已由旧解析器验过。按源字符跳过注释及带转义的字符串，
// 不在格式化结果中搜索同名、同值的片段。对象的键即使像值也不允许选中。
export function isValueRange(source, start, end) {
  while (start < end && " \t\r\n".includes(source[start])) start++;
  while (start < end && " \t\r\n".includes(source[end - 1])) end--;
  if (start === end) return false;
  let i = 0, depth = 0, found = false, previous = "";
  const parents = [];
  const word = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*|-?[0-9.eE+-]+/uy;
  while (i < source.length) {
    const from = i, c = source[i++];
    if (" \t\r\n".includes(c)) continue;
    if (c === "\\" && source[i] === "\n") {
      i++;
      continue;
    }
    if (c === "/" && source[i] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && source[i] === "*") {
      const close = source.indexOf("*/", i + 1);
      if (close < 0) return false;
      i = close + 2;
      continue;
    }
    if (from === start) {
      if (!["", "[", ",", ":"].includes(previous)) return false;
      if (previous === "," && parents.at(-1) === "{") return false;
      found = true;
    }
    if (!found && from > start) return false;
    if (c === '"' || c === "'") {
      while (i < source.length) {
        const char = source[i++];
        if (char === "\\") i++;
        else if (char === c) break;
      }
    } else if (!"[]{}:,".includes(c)) {
      word.lastIndex = from;
      if (!word.test(source)) return false;
      i = word.lastIndex;
    }
    if (found) {
      if (c === "[" || c === "{") depth++;
      if (c === "]" || c === "}") depth--;
      if (depth === 0) return i === end;
      if (i >= end) return false;
    }
    if (c === "[" || c === "{") parents.push(c);
    if (c === "]" || c === "}") parents.pop();
    previous = c;
  }
  return false;
}
