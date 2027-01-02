// SPDX-License-Identifier: GPL-3.0-or-later
// 仅供 11 和 02 共用的占位符请求排版。不解析 Python，不执行代码，不读取网址。
import { byteLength, LIMITS } from "../shared/limits.js";

export function generatePython(request, unit = "    ") {
  if (!["  ", "    ", "        ", "\t"].includes(unit)) throw new TypeError("indent");
  const { url, method } = request;
  if (!/^[A-Z]{1,24}$/.test(method) || typeof url !== "string") throw new TypeError("request");
  const chunks = [];
  let remaining = LIMITS.textBytes, nodes = 0, buffer = "";
  // 先扣预算再收集文本。递归时只记录当前位置，不层层拼接整棵子树。
  function append(s) {
    if (s.length > remaining || (remaining -= byteLength(s)) < 0) throw new RangeError("size");
    buffer += s;
    if (buffer.length >= 16384) {
      chunks.push(buffer);
      buffer = "";
    }
  }
  function quote(value) {
    if (typeof value !== "string" || value.length + 2 > remaining) throw new RangeError("string");
    append('"');
    for (let i = 0; i < value.length;) {
      let end = Math.min(i + 4096, value.length);
      if (
        end < value.length && value.charCodeAt(end - 1) >= 0xd800 &&
        value.charCodeAt(end - 1) <= 0xdbff
      ) end--;
      append(
        JSON.stringify(value.slice(i, end)).slice(1, -1).replace(
          /[\u2028\u2029]/g,
          (c) => c === "\u2028" ? "\\u2028" : "\\u2029",
        ),
      );
      i = end;
    }
    append('"');
  }
  function literal(value, depth) {
    if (depth > LIMITS.depth || ++nodes > LIMITS.jsonNodes) throw new RangeError("depth");
    if (value === null) return append("None");
    if (typeof value === "boolean") return append(value ? "True" : "False");
    if (typeof value === "string") return quote(value);
    if (Number.isFinite(value)) return append(String(value));
    if (typeof value !== "object") throw new TypeError("body");
    const array = Array.isArray(value);
    append(array ? "[" : "{");
    let empty = true;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      empty = false;
      append("\n" + unit.repeat(depth + 1));
      if (!array) {
        quote(key);
        append(": ");
      }
      literal(value[key], depth + 1);
      append(",");
    }
    if (!empty) append("\n" + unit.repeat(depth));
    append(array ? "]" : "}");
  }
  append("import requests\n\nresponse = requests.request(\n" + unit + "method=");
  quote(method);
  append(",\n" + unit + "url=");
  quote(url);
  append(",\n");
  for (const field of ["params", "headers", "cookies", "data"]) {
    const items = request[field];
    if (!Array.isArray(items) || !items.length) continue;
    const dict = field === "headers" || field === "cookies";
    append(unit + field + "=" + (dict ? "dict([" : "[") + "\n");
    for (const pair of items) {
      if (++nodes > LIMITS.jsonNodes) throw new RangeError("nodes");
      const [name, value] = Array.isArray(pair) ? pair : [pair.name, pair.value];
      append(unit.repeat(2) + "(");
      quote(name);
      append(", ");
      quote(value);
      append("),\n");
    }
    append(unit + (dict ? "])," : "],") + "\n");
  }
  const bodies = ["json", "data", "body"].filter((k) => Object.hasOwn(request, k));
  if (bodies.length > 1) throw new TypeError("body");
  const key = bodies[0];
  if (key && !(key === "data" && Array.isArray(request.data))) {
    append(unit + (key === "json" ? "json" : "data") + "=");
    literal(request[key], 1);
    append(",\n");
  }
  append(")");
  chunks.push(buffer);
  return chunks.join("");
}

export function reflowPython(request, text, indent) {
  if (generatePython(request) !== text) throw new SyntaxError("python");
  if (!["2", "4", "8", "tab"].includes(indent)) throw new TypeError("indent");
  return generatePython(request, indent === "tab" ? "\t" : " ".repeat(Number(indent)));
}
