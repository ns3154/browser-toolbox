// SPDX-License-Identifier: GPL-3.0-or-later
import { assertInputBudget, diagnostic, LIMITS } from "../shared/limits.js";

export const blank = Object.freeze({
  pattern: "",
  sample: "",
  replacement: "",
  flags: "g",
  group: 1,
});
export const lf = (text) => text.replace(/\r\n?/g, "\n");

// 浏览器文本框统一换行。只替换实际编辑的片段，保留两端原始换行。
export function editText(raw, value) {
  if (!raw.includes("\r")) return value;
  const old = lf(raw);
  let a = 0, b = 0;
  while (a < old.length && old[a] === value[a]) a++;
  while (
    b < Math.min(old.length, value.length) - a &&
    old[old.length - b - 1] === value[value.length - b - 1]
  ) b++;
  return raw.slice(0, rawIndex(raw, a)) + value.slice(a, value.length - b) +
    raw.slice(rawIndex(raw, old.length - b));
}
export function rawIndex(text, index) {
  if (!text.includes("\r\n")) return index;
  let i = 0;
  for (; i < text.length && index-- > 0; i++) if (text[i] === "\r" && text[i + 1] === "\n") i++;
  return i;
}

// 这里只扫描分隔符和括号，不编译或执行输入。
export function scan(text) {
  let bracket = false;
  const stack = [], pairs = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (bracket) bracket = c !== "]";
    else if (c === "[") bracket = true;
    else if (c === "/" && text[0] === "/" && i > 0) {
      const flags = text.slice(i + 1);
      if (i > 1 && /^[gims]*$/.test(flags) && new Set(flags).size === flags.length) {
        return { literal: { pattern: text.slice(1, i), flags }, pairs };
      }
      return { pairs };
    } else if (c === "(") stack.push(i);
    else if (c === ")" && stack.length === 1) pairs.push([stack.pop(), i + 1]);
    else if (c === ")") stack.pop();
  }
  return { pairs };
}

export function validate(state) {
  if (state.pattern.length > LIMITS.regexUnits) throw diagnostic("LIMIT_EXCEEDED");
  return assertInputBudget("regex.test", state.pattern, state.sample, state.replacement);
}

// 多栏操作（包括清空、粘贴字面量和接收）作为单笔撤销，保存输入框及光标。
export function history() {
  let current = blank, caret = { field: "sample", start: 0, end: 0 }, last = 0;
  const past = [], future = [];
  function move(from, to) {
    const item = from.pop();
    if (!item) return;
    to.push(item);
    last = 0;
    const undo = from === past;
    current = undo ? item.before : item.after;
    caret = undo ? item.oldCaret : item.newCaret;
    return caret;
  }
  return {
    get value() {
      return current;
    },
    get dirty() {
      return Object.keys(blank).some((k) => current[k] !== blank[k]);
    },
    get canUndo() {
      return !!past.length;
    },
    get canRedo() {
      return !!future.length;
    },
    get caret() {
      return caret;
    },
    select(value) {
      caret = value;
    },
    undo: () => move(past, future),
    redo: () => move(future, past),
    push(next, position = caret, merge = false) {
      const bytes = validate(next), now = Date.now(), previous = past.at(-1);
      if (Object.keys(blank).every((k) => current[k] === next[k])) return false;
      if (
        merge && previous && now - last < 650 && position.field === caret.field &&
        caret.field === previous.newCaret.field && caret.start === caret.end &&
        caret.start === previous.newCaret.end
      ) {
        previous.after = next;
        previous.newCaret = position;
        previous.cost = Math.max(previous.cost, bytes);
      } else {
        past.push({
          before: current,
          after: next,
          oldCaret: caret,
          newCaret: position,
          cost: Math.max(validate(current), bytes),
        });
      }
      future.length = 0;
      current = next;
      caret = position;
      last = merge ? now : 0;
      let cost = past.reduce((sum, item) => sum + item.cost, 0);
      while (cost > LIMITS.historyBytes || past.length > LIMITS.historySteps) {
        cost -= past.shift().cost;
      }
      return true;
    },
  };
}
