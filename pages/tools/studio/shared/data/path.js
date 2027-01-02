// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "../limits.js";
import { MISSING } from "./json.js";

const name = /^[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*$/u;
function validate(path) {
  if (
    !Array.isArray(path) || path.length > LIMITS.depth ||
    !path.every((step) =>
      step === null || typeof step === "string" || Number.isSafeInteger(step) && step >= 0
    )
  ) throw diagnostic("INVALID_PATH");
  return path;
}
export function formatPath(path) {
  return "$" +
    validate(path).map((step) =>
      step === null
        ? "[*]"
        : typeof step === "number"
        ? "[" + step + "]"
        : name.test(step)
        ? "." + step
        : "[" + JSON.stringify(step) + "]"
    ).join("");
}

export function parsePath(text) {
  let i = 0;
  const steps = [];
  const field = /[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*/uy;
  function fail(unsupported = false) {
    throw Object.assign(diagnostic(unsupported ? "UNSUPPORTED_PATH" : "INVALID_PATH"), {
      offset: i,
    });
  }
  if (typeof text !== "string" || text[0] !== "$") fail();
  i++;
  while (i < text.length) {
    if (steps.length >= LIMITS.depth) fail();
    if (text[i] === ".") {
      i++;
      field.lastIndex = i;
      const match = field.exec(text);
      if (!match) fail(text[i] === "." || text[i] === "*");
      steps.push(match[0]);
      i = field.lastIndex;
      continue;
    }
    if (text[i] !== "[") fail(text[i] === "(");
    i++;
    const quote = text[i];
    if (quote === "*") {
      steps.push(null);
      i++;
    } else if (quote === '"' || quote === "'") {
      i++;
      let value = "";
      while (i < text.length && text[i] !== quote) {
        if (text.charCodeAt(i) < 32) fail();
        if (text[i] !== "\\") {
          value += text[i++];
          continue;
        }
        const length = text[i + 1] === "u" ? 6 : 2;
        if (quote === "'" && text[i + 1] === "'") value += "'";
        else {
          try {
            value += JSON.parse('"' + text.slice(i, i + length) + '"');
          } catch {
            fail();
          }
        }
        i += length;
      }
      if (text[i] !== quote) fail();
      i++;
      steps.push(value);
    } else {
      const start = i;
      while (i < text.length && text[i] >= "0" && text[i] <= "9") i++;
      if (i === start) fail(["?", "(", ":", "-", "@"].includes(text[i]));
      const n = Number(text.slice(start, i));
      if (!Number.isSafeInteger(n) || i - start > 1 && text[start] === "0") {
        i = start;
        fail();
      }
      steps.push(n);
    }
    if (text[i] !== "]") fail(text[i] === "," || text[i] === ":");
    i++;
  }
  return steps;
}

function child(node, step) {
  if (typeof step === "number" && node.type === "array" && Object.hasOwn(node.items, step)) {
    return node.items[step];
  }
  if (typeof step === "string" && node.type === "object") {
    return node.entries.find((e) => e.keyValue === step)?.value ?? MISSING;
  }
  return MISSING;
}
export function getNode(root, path) {
  return validate(path).reduce(child, root);
}
export function queryPath(root, path) {
  let current = [root];
  for (const step of typeof path === "string" ? parsePath(path) : validate(path)) {
    const next = [];
    for (const node of current) {
      if (step === null) {
        if (node.type === "array") { for (const item of node.items) next.push(item); }
      } else {
        const value = child(node, step);
        if (value.type !== "missing") next.push(value);
      }
    }
    current = next;
  }
  return current;
}
