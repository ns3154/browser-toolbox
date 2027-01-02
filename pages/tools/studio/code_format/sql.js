// SPDX-License-Identifier: GPL-3.0-or-later
import { scanMysql } from "../shared/mysql/index.js";

const keywords = new Set(
  ("select distinct all from where join left right outer inner cross on as group by having order asc desc limit offset insert into values update set delete in and or not null is like between exists case when then else end union with recursive using for true false")
    .split(" "),
);
const clauses = new Set(
  "select from where group having order limit left right inner cross join set values union".split(
    " ",
  ),
);
function tokens(text) {
  const list = scanMysql(text).filter((t) => t.type !== "space");
  for (let i = 0; i < list.length; i++) {
    const t = list[i], prev = list[i - 1], key = t.text.toLowerCase();
    // 限定名、变量和显式别名即使重名也不能改写。
    if (
      t.type === "word" && keywords.has(key) &&
      !(prev?.type === "number" && prev.end === t.start) &&
      !(list[i + 1]?.text === "." && list[i + 1]?.start === t.end) &&
      ![".", "@", ":"].includes(prev?.text) && prev?.key !== "as" &&
      !(["left", "right"].includes(key) && list[i + 1]?.text === "(")
    ) {
      t.key = key;
    }
  }
  return list;
}
export function formatSql(text, unit, mode, terminate) {
  const list = tokens(text);
  // 存储过程分隔符、模板和非 MySQL 参数语法不做推测性重排。
  if (
    list.some((t, i) =>
      t.type === "word" && t.text.toLowerCase() === "delimiter" ||
      t.type === "operator" && ["{", "}", "\\"].includes(t.text) ||
      t.text === ":" && list[i + 1]?.text === ":" ||
      t.text === "%" && list[i + 1]?.text === "(" && t.end === list[i + 1].start
    )
  ) throw new SyntaxError("SQL");
  const stack = [], parts = [];
  let line = true, last, previous, level = 0;
  const tail = list.findLastIndex((t) => t.type !== "comment");
  if (tail < 0) throw new SyntaxError("SQL");
  if (terminate && list[tail].text !== ";") {
    list.splice(tail + 1, 0, { type: "operator", text: ";" });
  }
  function newline() {
    if (!line) parts.push("\n");
    line = true;
  }
  // 先匹配括号，再决定子查询、IN 和多字段 SELECT 的换行位置。
  const selects = new Map();
  for (let i = 0; i < list.length; i++) {
    const t = list[i], depth = stack.length;
    if (t.key === "select") selects.set(depth, t);
    if (t.key === "from" || t.text === ";" || t.text === ")") selects.delete(depth);
    if (t.text === "," && selects.has(depth)) selects.get(depth).multi = true;
    if (t.text === "(") {
      if (depth >= 96) throw new RangeError("SQL");
      t.block = list[i + 1]?.key === "select" || list[i - 1]?.key === "in" && i > 1;
      stack.push(t);
    } else if (t.text === ")") {
      const open = stack.pop();
      if (!open) throw Object.assign(new SyntaxError("SQL"), { offset: t.start });
      t.close = open.block;
    }
  }
  if (stack.length) throw Object.assign(new SyntaxError("SQL"), { offset: stack.at(-1).start });
  for (const t of list) {
    const { text: raw, key } = t;
    const word = key && mode !== "keep" ? (mode === "lower" ? key : key.toUpperCase()) : raw;
    if (t.close) {
      level--;
      newline();
    }
    const logical = key === "and" || key === "or";
    if (
      logical ||
      clauses.has(key) &&
        !(key === "join" && ["left", "right", "inner", "outer", "cross"].includes(previous?.key))
    ) newline();
    const touching = previous && previous.end === t.start;
    if (t.type === "word" && previous?.type === "number" && touching && t.key) {
      throw new SyntaxError("SQL");
    }
    const tight = [",", ";", ")", "."].includes(raw) || ["(", ".", "@"].includes(last) ||
      (raw === "(" && !previous?.key && previous?.type === "word" && touching) ||
      (touching &&
        (t.type === "string" && previous.type === "word" && !previous.key || last === ":" ||
          last === "@" ||
          t.type === "number" && ["-", "+"].includes(last) ||
          previous.type === "number" && t.type === "word"));
    if (line) parts.push(unit.repeat(level + (logical || previous?.multi ? 1 : 0)));
    else if (!tight) parts.push(" ");
    parts.push(word);
    line = false;
    if (t.block) level++;
    if (t.block || t.multi || raw === ";" || t.type === "comment" && !raw.startsWith("/*")) {
      newline();
    }
    last = raw;
    previous = t;
  }
  const result = parts.join("").replace(/\n$/, "");
  const after = tokens(result);
  if (
    list.length !== after.length || list.some((t, i) =>
      t.type !== after[i].type ||
      (t.key ? t.key !== after[i].key : t.text !== after[i].text)
    )
  ) throw new SyntaxError("SQL");
  return result;
}
