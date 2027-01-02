// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { byteLength, diagnostic, LIMITS } from "../shared/limits.js";

export function draft(image = null, region = null, result = null, language = "mixed") {
  const text = result?.text ?? "";
  checkText(text);
  return {
    image,
    region,
    result,
    language,
    recognizedRegion: region,
    recognizedLanguage: language,
    history: createHistory({ text }),
    merge: false,
    manual: false,
  };
}
export function checkText(text) {
  if (text.length > LIMITS.textBytes || byteLength(text) > LIMITS.textBytes) {
    throw diagnostic("LIMIT_EXCEEDED");
  }
}
export function lengthOf(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    count++;
    if (text.codePointAt(i) > 0xffff) i++;
  }
  return count;
}
export function output({ text, start, end }, merge, all = false) {
  const value = !all && start < end ? text.slice(start, end) : text;
  return merge ? value.replace(/\n(?:[ \t]*\n)*/g, (part) => part === "\n" ? " " : part) : value;
}

// DOM 偏移按 UTF-16，比较和摘要截断按完整码点。
function next(s, i) {
  return i + (s.codePointAt(i) > 0xffff ? 2 : 1);
}
function prev(s, i) {
  return i - (i >= 2 && s.codePointAt(i - 2) > 0xffff ? 2 : 1);
}
export function excerpt(text, max) {
  if (text.length <= max) return text;
  let i = 0;
  while (i < text.length && max-- > 0) i = next(text, i);
  return text.slice(0, i) + (i < text.length ? "…" : "");
}

function describe(original, text, { a, b, from, to }) {
  // 分别从原稿和校正版取词，避免同一词内的另一处校正混入原文。
  function fragment(s, i, j) {
    const left = s.slice(Math.max(0, i - 20), i).match(/[\w.-]*$/)[0];
    const right = s.slice(j, j + 20).match(/^[\w.-]*/)[0];
    return left + excerpt(s.slice(i, j), 60) + right;
  }
  const before = original.slice(a, b), after = text.slice(from, to);
  return {
    before: fragment(original, a, b),
    after: fragment(text, from, to),
    from,
    to,
    removed: excerpt(before, 2),
    added: excerpt(after, 2),
  };
}

// 有界 Myers。每条对角线只保留走得最远的路径，共享已完成的修改段。
// 大段单次增删直接定位。多处大改超出预算时明确提示，绝不把中间未改文字涂满。
export function differences(original, text) {
  if (original === text) return [];
  let start = 0, end = original.length, limit = text.length;
  while (start < end && start < limit && original.codePointAt(start) === text.codePointAt(start)) {
    start = next(text, start);
  }
  while (end > start && limit > start) {
    const a = prev(original, end), b = prev(text, limit);
    if (original.codePointAt(a) !== text.codePointAt(b)) break;
    end = a;
    limit = b;
  }
  if (start === end || start === limit) {
    return [describe(original, text, { a: start, b: end, from: start, to: limit })];
  }
  let front = new Map([[0, { x: start, y: start, path: null }]]);
  let budget = original.length + text.length + 250000;
  for (let depth = 1; depth <= 160; depth++) {
    const step = new Map();
    for (let k = -depth; k <= depth; k += 2) {
      const del = front.get(k - 1), ins = front.get(k + 1);
      const remove = del && del.x < end && (!ins || ins.y >= limit || del.x >= ins.x);
      if (!remove && (!ins || ins.y >= limit)) continue;
      const { x: a, y: from, path: old } = remove ? del : ins;
      let x = remove ? next(original, a) : a;
      let y = remove ? from : next(text, from);
      const path = old && old.b === a && old.to === from
        ? { ...old, b: x, to: y }
        : { a, from, b: x, to: y, previous: old };
      while (x < end && y < limit && original.codePointAt(x) === text.codePointAt(y)) {
        if (--budget < 0) return null;
        x = next(original, x);
        y = next(text, y);
      }
      if (x === end && y === limit) {
        const changes = [];
        for (let p = path; p; p = p.previous) changes.push(describe(original, text, p));
        return changes.reverse();
      }
      step.set(k, { x, y, path });
    }
    front = step;
  }
  return null;
}

// 旧调用方只接收一个摘要，沿用首处的字段约定，绝不跨过未改动内容。
export function correction(original, text) {
  const first = differences(original, text)?.[0];
  if (!first) return null;
  const { before, after, from, to } = first;
  return { before, after, from, to };
}
