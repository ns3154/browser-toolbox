// SPDX-License-Identifier: GPL-3.0-or-later
import { assertInputBudget, byteLength, diagnostic, LIMITS } from "../shared/limits.js";
import { check, integer, logCount, record } from "../shared/handoff/protocol.js";

export function incoming(slice) {
  if (!slice || slice.slot !== "input" || !slice.text || typeof slice.text !== "string") {
    throw diagnostic("UNSUPPORTED_TYPE");
  }
  assertInputBudget("sql.restore", slice.text);
  const text = slice.text.replace(/\r\n?/g, "\n");
  if (
    slice.sourceTool === "selection" && slice.kind === "text" &&
    byteLength(slice.text) <= LIMITS.selectionBytes &&
    Object.keys(slice).every((k) => ["sourceTool", "slot", "text", "kind"].includes(k))
  ) return { text, raw: slice.text };
  if (
    slice.sourceTool !== "log.view" || slice.kind !== "logLines" ||
    slice.unit && slice.unit !== "lines"
  ) throw diagnostic("UNSUPPORTED_TYPE");
  // W/B 在两端检查路由和完整载荷，这里独立核对实际收到的行段与版本。
  const required = [
    "kind",
    "sourceTool",
    "slot",
    "text",
    "range",
    "count",
    "sourceRevision",
    "selectionRevision",
  ];
  check(record(slice, [...required, "unit", "originLabel"], required));
  const { sourceRevision, selectionRevision } = slice;
  check(integer(sourceRevision) && integer(selectionRevision), "STALE_RESULT");
  check(
    logCount(slice.range) === slice.count &&
      text.split("\n", slice.count + 1).length === slice.count,
  );
  check(
    slice.originLabel === undefined ||
      typeof slice.originLabel === "string" && slice.originLabel.length <= 120 &&
        !/[\r\n]/.test(slice.originLabel),
  );
  const range = structuredClone(slice.range);
  return { text, raw: slice.text, range, sourceRevision, selectionRevision };
}

// 选段、原始行号和手工配对随原稿一起撤销，重做不复用旧的结果授权。
export function documents() {
  let state = { text: "", start: 0, end: 0, choices: new Map() }, mergeAt = 0;
  const past = [], future = [];
  function cost(s) {
    return s.bytes ??= byteLength(s.text) + (s.range?.length ?? 0) * 16 + s.choices.size * 16 +
      [...(s.corrections?.values() ?? [])].reduce((sum, v) => sum + byteLength(v), 0);
  }
  function remember(stack) {
    stack.push(state);
    let size = 0;
    for (let i = stack.length - 1; i >= 0; i--) {
      size += cost(stack[i]);
      if (size > LIMITS.historyBytes || stack.length - i > LIMITS.historySteps) {
        stack.splice(0, i + 1);
        break;
      }
    }
  }
  return {
    get state() {
      return state;
    },
    get undo() {
      return !!past.length;
    },
    get redo() {
      return !!future.length;
    },
    selection(start, end, direction) {
      if (state.start === start && state.end === end && state.direction === direction) return false;
      Object.assign(state, { start, end, direction });
      mergeAt = 0;
      return true;
    },
    put(next, merge = false) {
      assertInputBudget("sql.restore", next.text);
      if (next.corrections) {
        assertInputBudget("sql.restore", [...next.corrections.values()].join("\n"));
      }
      const now = Date.now();
      if (
        !merge || now - mergeAt > 600 || state.start !== state.end ||
        next.start !== state.start + next.text.length - state.text.length
      ) remember(past);
      state = { start: 0, end: 0, choices: new Map(), ...next };
      future.length = 0;
      mergeAt = merge ? now : 0;
    },
    move(redo) {
      const stack = redo ? future : past;
      if (!stack.length) return false;
      remember(redo ? past : future);
      state = stack.pop();
      mergeAt = 0;
      return true;
    },
    clear() {
      past.length = future.length = 0;
      state = { text: "", choices: new Map() };
    },
  };
}
