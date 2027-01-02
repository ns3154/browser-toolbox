// SPDX-License-Identifier: GPL-3.0-or-later
import { LIMITS } from "../shared/limits.js";
import { parseCurl } from "./parse.js";
import { MASK, requireSafe } from "./privacy.js";

// 只保存两套坐标，不把原文带进解析快照或撤销栈。规范化后的参数按分隔符分别定位。
export function offsets(raw, masked, replacements) {
  const spans = [];
  // 仅按两边共有的结构分隔点切开，避免把中间的普通字段也映射成一整段凭据。
  function cuts(s) {
    const result = [];
    for (const match of s.matchAll(/[?&]|;\s*|,\s*(?="(?:[^"\\]|\\.)*"\s*:)/g)) {
      requireSafe(result.length < LIMITS.previewLines, "Limit");
      result.push(match.index + match[0].length);
    }
    return result;
  }
  function add(a, b, x, y) {
    const part = masked.slice(x, y);
    const first = part.indexOf(MASK), last = part.lastIndexOf(MASK);
    const left = first < 0 ? y : x + first;
    const right = last < 0 ? x : x + last + MASK.length;
    while (a < b && x < left && raw[a] === masked[x]) {
      a++;
      x++;
    }
    while (a < b && y > Math.max(x, right) && raw[b - 1] === masked[y - 1]) {
      b--;
      y--;
    }
    if (a !== b || x !== y) spans.push([a, b, x, y]);
  }
  let delta = 0;
  for (const [a, b, value, kind] of replacements) {
    const x = a + delta, y = x + value.length;
    delta = y - b;
    const old = raw.slice(a, b);

    // 网址编码可能与值遮盖紧邻。只有两边键名可逐字验证时，才能在等号前分开两类坐标。
    const segment = (i, end, j, tail) => {
      if (kind === "url" && i > a && /[?&]/.test(raw[i - 1]) && masked[j - 1] === raw[i - 1]) {
        const name = raw.slice(i, end).match(/^([\p{L}\p{M}\p{N}_.-]+)=/u)?.[1];
        if (name) {
          const encoded = encodeURIComponent(name);
          if (
            name !== encoded && masked.startsWith(encoded + "=", j) && j + encoded.length < tail
          ) {
            add(i, i + name.length, j, j + encoded.length);
            i += name.length;
            j += encoded.length;
          }
        }
      }
      add(i, end, j, tail);
    };
    const src = cuts(old), dst = cuts(value);
    let i = a, j = x;
    if (src.length === dst.length) {
      for (let k = 0; k < src.length; k++) {
        segment(i, a + src[k], j, x + dst[k]);
        i = a + src[k];
        j = x + dst[k];
      }
    }
    segment(i, b, j, y);
  }
  return spans;
}

export function translate(spans, position, reverse = false) {
  let delta = 0;
  for (const span of spans) {
    const [a, b, x, y] = reverse ? [span[2], span[3], span[0], span[1]] : span;
    if (position < a) break;
    if (position < b) return x + Math.round((position - a) * (y - x) / (b - a));
    delta = y - b;
  }
  return position + delta;
}

// 优先用输入前的选区消除重复字符歧义。退格、删除整词和无 beforeinput 的替换按实际差量处理。
export function difference(old, next, before, caret) {
  let start = 0, end = old.length, tail = next.length;
  const limit = before ? Math.min(before.start, caret) : Math.min(old.length, next.length);
  while (start < limit && old[start] === next[start]) start++;
  const left = before ? before.end : start;
  const right = before ? caret : start;
  while (end > left && tail > right && old[end - 1] === next[tail - 1]) {
    end--;
    tail--;
  }
  return { start, end, insert: next.slice(start, tail) };
}

// 编辑可能使旧的敏感字段改名或失去分隔符。残留的原值不能因此变成普通字段。
export function retained(spans, start, end, size, masked = "") {
  const delta = start + size - end, keep = [];
  for (const [a, b, x, y] of spans) {
    // 归一化也会产生差量，不能用这种差量证明原凭据仍被隐藏。解析暂时失败时继续携带保护标志。
    const hidden = typeof x === "boolean" ? x : masked.slice(x, y).includes(MASK);
    if (a < start && b > a) keep.push([a, Math.min(start, b), hidden]);
    if (b > end && b > a) keep.push([Math.max(a, end) + delta, b + delta, hidden]);
  }
  return keep;
}
export function covered(keep, spans, masked = "") {
  let i = 0;
  for (const [a, b, hidden] of keep) {
    while (i < spans.length && spans[i][1] <= a) i++;
    if (!spans[i] || spans[i][0] > a || spans[i][1] < b) return false;
    if (hidden && !masked.slice(spans[i][2], spans[i][3]).includes(MASK)) return false;
  }
  return true;
}

// 在解析器确认的 URL 查询或 JSON 顶层属性里按序号定位。绝不从占位符和凭据值里搜索键名。
function locateKey(text, start, end) {
  let found;
  parseCurl(text, undefined, (kind, pos, value) => {
    if (start < pos || end > pos + value.length) return;
    let index = 0;
    function visit(a, b) {
      if (a <= start && end <= b) found = { kind, index, a, b };
      index++;
    }
    if (kind === "url") {
      const base = value.split("#", 1)[0];
      const q = base.indexOf("?");
      if (q < 0) return;
      let at = pos + q + 1;
      for (const part of base.slice(q + 1).split("&")) {
        visit(at, at + part.indexOf("="));
        at += part.length + 1;
      }
    } else {
      let depth = 0;
      for (const m of value.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
        const token = m[0];
        if (token[0] !== '"') depth += token === "{" || token === "[" ? 1 : -1;
        else if (depth === 1 && /^\s*:/.test(value.slice(m.index + token.length))) {
          visit(pos + m.index + 1, pos + m.index + token.length - 1);
        }
      }
    }
  });
  return found;
}

// 仅给可由两边公开键名精确还原的局部编辑建双向坐标。原稿和遮盖稿必须指向同一完整键。
function publicKey(raw, masked, spans, start, end) {
  // 包括零长插入点在内，触碰占位段两端也不尝试复用。单纯编码的公开键另验完整字面量。
  if (spans.some(([a, b, x, y]) => a <= end && b >= start && masked.slice(x, y).includes(MASK))) {
    return null;
  }
  const field = locateKey(raw, start, end);
  if (!field) return null;
  const { kind, index, a, b } = field;
  const name = raw.slice(a, b);
  if (!/^[\p{L}\p{M}\p{N}_.-]+$/u.test(name)) return null;
  const x = translate(spans, a);
  const visible = locateKey(masked, x, x);
  if (!visible || visible.a !== x || visible.kind !== kind || visible.index !== index) return null;
  const display = masked.slice(x, visible.b);
  const encoded = display !== name;
  if (encoded && (kind !== "url" || encodeURIComponent(name) !== display)) return null;
  const offset = (p) => x + (encoded ? encodeURIComponent(raw.slice(a, p)).length : p - a);
  return { kind, index, range: [offset(start), offset(end), encoded] };
}

export function keyEdit(raw, masked, spans, text, display, mapping, [start, end, tail]) {
  if (spans.some(([a, b]) => a < end && b > start)) return null;
  if (raw.slice(0, start) !== text.slice(0, start) || raw.slice(end) !== text.slice(tail)) {
    return null;
  }
  try {
    const old = publicKey(raw, masked, spans, start, end);
    const next = old && publicKey(text, display, mapping, start, tail);
    if (!next || old.kind !== next.kind || old.index !== next.index) return null;
    return [start, end, tail, old.range, next.range];
  } catch {
    return null;
  }
}

export function applyKeyEdit(raw, display, [start, end, tail, old, next], redo) {
  const [x, y, encoded] = redo ? next : old;
  const part = display.slice(x, y);
  return raw.slice(0, start) + (encoded ? decodeURIComponent(part) : part) +
    raw.slice(redo ? end : tail);
}
