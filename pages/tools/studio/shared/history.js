// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "./limits.js";

function selection(text, start = 0, end = start, direction) {
  const left = Math.max(0, Math.min(start, text.length));
  const range = { start: left, end: Math.max(left, Math.min(end, text.length)) };
  // 只有显式指定方向的非空选区需要记录活动端，其他调用者保持原有结构。
  if (left !== range.end && (direction === "forward" || direction === "backward")) {
    range.direction = direction;
  }
  return range;
}

function snapshot({ text = "", start, end, direction } = {}) {
  return { text, ...selection(text, start, end, direction) };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

// 独立小缓冲区避免短子串引用整篇旧文。差量可能正好从代理对中间开始，必须无损。
function pack(text) {
  if (text.isWellFormed()) return encoder.encode(text);
  const units = new Uint16Array(text.length);
  for (let i = 0; i < units.length; i++) units[i] = text.charCodeAt(i);
  return units;
}
function unpack(value) {
  if (value instanceof Uint8Array) return decoder.decode(value);
  const chunks = [];
  for (let i = 0; i < value.length; i += 8192) {
    chunks.push(String.fromCharCode(...value.subarray(i, i + 8192)));
  }
  return chunks.join("");
}

// 每条仅存反向操作实际需要的一侧，按两侧较大者预留，保证撤销和重做都不会突破上限。
export function createHistory(
  initial,
  { steps = LIMITS.historySteps, bytes = LIMITS.historyBytes } = {},
) {
  let current = snapshot(initial);
  let saved = current.text;
  const edits = [];
  let cursor = 0, cost = 0, mergeAt = 0;
  function move(direction) {
    const undo = direction < 0;
    const edit = edits[cursor - (undo ? 1 : 0)];
    if (!edit) return null;
    const after = unpack(edit.delta);
    const end = edit.at + edit.length;
    const text = current.text.slice(0, edit.at) + after + current.text.slice(end);
    edit.delta = pack(current.text.slice(edit.at, end));
    edit.length = after.length;
    current = { text, ...(undo ? edit.before : edit.after) };
    cursor += direction;
    mergeAt = 0;
    return { ...current };
  }
  function push(next, { merge = false } = {}) {
    const target = snapshot(next);
    const { text: old } = current;
    const { text } = target;
    if (old === text) {
      current = target;
      return;
    }
    let at = 0;
    const min = Math.min(old.length, text.length);
    while (at < min && old.charCodeAt(at) === text.charCodeAt(at)) at++;
    let tail = 0;
    while (
      tail < min - at &&
      old.charCodeAt(old.length - tail - 1) === text.charCodeAt(text.length - tail - 1)
    ) tail++;
    const remove = old.slice(at, old.length - tail);
    const insert = text.slice(at, text.length - tail);
    const now = Date.now();
    const last = edits[cursor - 1];
    const before = selection(old, current.start, current.end, current.direction);
    const after = selection(text, target.start, target.end, target.direction);
    const delta = pack(remove);
    const change = {
      at,
      delta,
      length: insert.length,
      before,
      after,
      cost: Math.max(delta.byteLength, pack(insert).byteLength),
    };
    // 自定义预算不足时，保留当前内容、选区和重做分支。连续键入也不能吞掉整笔交易。
    if (change.cost > bytes || steps < 1) throw diagnostic("LIMIT_EXCEEDED");
    while (edits.length > cursor) cost -= edits.pop().cost;
    const adjacent = merge && mergeAt && now - mergeAt < 650 && last &&
      last.cost + change.cost <= bytes &&
      before.start === before.end && before.start === last.after.start &&
      before.end === last.after.end;
    if (adjacent && !remove && !last.delta.byteLength && at === last.at + last.length) {
      last.length += insert.length;
      last.after = after;
      last.cost += change.cost;
    } else if (
      adjacent && !insert && !last.length && at + remove.length === last.at &&
      delta instanceof Uint8Array && last.delta instanceof Uint8Array
    ) {
      last.at = at;
      last.delta = pack(remove + unpack(last.delta));
      last.after = after;
      last.cost += change.cost;
    } else {
      edits.push(change);
      cursor++;
    }
    current = target;
    mergeAt = merge ? now : 0;
    cost += change.cost;
    while (edits.length && (cost > bytes || edits.length > steps)) {
      cost -= edits.shift().cost;
      cursor--;
    }
  }
  return {
    get retainedBytes() {
      return edits.reduce((sum, edit) => sum + edit.delta.buffer.byteLength, 0);
    },
    get value() {
      return { ...current };
    },
    get dirty() {
      return current.text !== saved;
    },
    get canUndo() {
      return cursor > 0;
    },
    get canRedo() {
      return cursor < edits.length;
    },
    setSelection(start, end = start, direction) {
      if (current.start !== start || current.end !== end) mergeAt = 0;
      current = snapshot({ text: current.text, start, end, direction });
    },
    push,
    undo: () => move(-1),
    redo: () => move(1),
    markSaved() {
      saved = current.text;
      mergeAt = 0;
    },
    reset(value) {
      current = snapshot(value);
      saved = current.text;
      edits.length = 0;
      cursor = cost = mergeAt = 0;
    },
  };
}
