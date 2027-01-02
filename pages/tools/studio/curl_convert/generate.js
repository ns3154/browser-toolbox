// SPDX-License-Identifier: GPL-3.0-or-later
import { generatePython } from "../code_format/python.js";
import { checkedCode, prepareTransfer } from "../shared/handoff/slice.js";
import { assertInputBudget } from "../shared/limits.js";
import { address, jsonBody, MASK, requireSafe, safePair, sensitive } from "./privacy.js";

const lists = ["params", "headers", "cookies", "data"];
export function rows(r) {
  const result = ["method", "url"].map((kind) => ({ kind, key: kind, id: kind, value: r[kind] }));
  for (const kind of lists) {
    const seen = new Map();
    for (const [index, [key, value]] of (r[kind] || []).entries()) {
      const normalized = kind === "headers" ? key.toLowerCase() : key;
      const occurrence = seen.get(normalized) || 0;
      seen.set(normalized, occurrence + 1);
      result.push({ kind, key, index, value, id: JSON.stringify([kind, normalized, occurrence]) });
    }
  }
  if (Object.hasOwn(r, "json")) {
    result.push({ kind: "json", key: "JSON", id: "json", value: JSON.stringify(r.json) });
  }
  if (r.body) result.push({ kind: "body", key: "data", id: "body", value: r.body });
  return result;
}
export function edited(row, value) {
  if (row.kind === "method") {
    requireSafe(/^[a-z]{1,24}$/i.test(value) && !sensitive(value));
    return value.toUpperCase();
  }
  if (row.kind === "url") {
    const parsed = address(value);
    requireSafe(!parsed.query && !parsed.removed, "Address");
    return parsed.base;
  }
  if (row.kind === "json") return JSON.stringify(jsonBody(value));
  requireSafe(lists.includes(row.kind));
  return safePair(row.kind, row.key, value)[1];
}
// 同名项按出现次序匹配。位置或重复次数改变也要求显式选择，不能把修订悄悄移到另一行。
export function reconcile(previous, changes, next) {
  const before = rows(previous),
    after = rows(next),
    fresh = new Map(after.map((row) => [row.id, row]));
  const kept = new Map(), conflicts = [];
  function counts(entries) {
    const sizes = new Map();
    for (const row of entries) {
      const k = group(row);
      sizes.set(k, (sizes.get(k) || 0) + 1);
    }
    return sizes;
  }
  function group(row) {
    return row.kind + ":" + row.key.toLowerCase();
  }
  const oldSize = counts(before), newSize = counts(after);
  for (const row of before) {
    if (!changes.has(row.id)) continue;
    const value = changes.get(row.id), now = fresh.get(row.id);
    if (now?.value === value) continue;
    if (
      !now || now.value !== row.value || row.index !== now.index ||
      oldSize.get(group(row)) !== newSize.get(group(row))
    ) {
      conflicts.push({ row, now, value });
    } else kept.set(row.id, value);
  }
  return { kept, conflicts };
}
function apply(base, changes) {
  const result = structuredClone(base);
  for (const row of rows(base)) {
    if (!changes.has(row.id)) continue;
    const value = edited(row, changes.get(row.id));
    if (row.kind === "json") result.json = jsonBody(value);
    else if (lists.includes(row.kind)) result[row.kind][row.index][1] = value;
    else result[row.kind] = value;
  }
  return result;
}
function literal(v) {
  return JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}
function fetchCode(r, url, headers, body) {
  const duplicate = new Set(headers.map((x) => x[0].toLowerCase())).size !== headers.length;
  const parts = ["method: " + literal(r.method)];
  if (headers.length) {
    const lines = headers.map(([k, v]) =>
      duplicate ? literal([k, v]) : literal(k) + ": " + literal(v)
    );
    parts.push(
      "headers: " + (duplicate ? "[" : "{") + "\n      " + lines.join(",\n      ") + "\n    " +
        (duplicate ? "]" : "}"),
    );
  }
  if (body !== undefined && !["GET", "HEAD"].includes(r.method)) {
    parts.push("body: " + literal(body));
  }
  return "const res = await fetch(\n  " + literal(url) + ",\n  {\n    " + parts.join(",\n    ") +
    "\n  }\n);";
}
function javaCode(r, url, headers, body) {
  const lines = [
    "import java.net.URI;",
    "import java.net.http.HttpClient;",
    "import java.net.http.HttpRequest;",
    "import java.net.http.HttpResponse;",
    "",
    "class Example {",
    "    public static void main(String[] args) throws Exception {",
  ];
  if (r.cookies.length) lines.push('        String cookieHeader = "Cookie";');
  lines.push(
    "        HttpRequest request = HttpRequest.newBuilder()",
    "            .uri(URI.create(" + literal(url) + "))",
  );
  for (const [k, v] of headers) {
    lines.push("            .header(" + literal(k) + ", " + literal(v) + ")");
  }
  if (r.cookies.length) {
    // 每个 Cookie 独立转义，重复项保持顺序，由 Java 以标准分隔符组成一个请求头。
    const pairs = r.cookies.map(([name, value]) => literal(name + "=" + value));
    lines.push('            .header(cookieHeader, String.join("; ", ' + pairs.join(", ") + "))");
  }
  const publisher = body === undefined ? "noBody()" : "ofString(" + literal(body) + ")";
  lines.push(
    "            .method(" + literal(r.method) + ", HttpRequest.BodyPublishers." + publisher + ")",
    "            .build();",
    "        HttpResponse<String> response = HttpClient.newHttpClient()",
    "            .send(request, HttpResponse.BodyHandlers.ofString());",
    "    }",
    "}",
  );
  return lines.join("\n");
}
const forbidden =
  /^(?:accept-charset|accept-encoding|access-control-request-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|permissions-policy|proxy-.*|referer|sec-.*|te|trailer|transfer-encoding|upgrade|via|user-agent)$/i;
const javaRestricted = /^(connection|content-length|expect|host|upgrade)$/i;
export function generate(parsed, changes, language, confirmed = false) {
  requireSafe(!parsed.unknown.length || confirmed, "Confirm");
  const request = apply(parsed.request, changes);
  const { params, method, headers, cookies, data, json } = request;
  const notes = parsed.notes.slice();
  const note = (key, arg = "") => notes.push({ key, arg });
  const query = new URLSearchParams(params).toString();
  const url = request.url + (query ? "?" + query : "");
  const body = data
    ? new URLSearchParams(data).toString()
    : json !== undefined
    ? JSON.stringify(json)
    : request.body;
  let text;
  if (language === "python") {
    for (const list of [headers, cookies]) {
      const seen = new Set();
      for (const [name] of list) {
        const key = list === headers ? name.toLowerCase() : name;
        if (seen.has(key)) note("Dict", name);
        seen.add(key);
      }
    }
    text = generatePython(request);
  } else {
    requireSafe(language === "javascript" || language === "java");
    const js = language === "javascript";
    const included = headers.filter(([name, value]) => {
      if (
        (js ? forbidden : javaRestricted).test(name) ||
        js && /^x-(?:http-)?method(?:-override)?$/i.test(name) &&
          /^(CONNECT|TRACE|TRACK)$/i.test(value)
      ) {
        note("Restricted", name);
        return false;
      }
      return true;
    });
    if (data && !headers.some(([name]) => /^content-type$/i.test(name))) {
      included.push(["Content-Type", "application/x-www-form-urlencoded"]);
    }
    if (js && cookies.length) note("Restricted", "Cookie");
    if (js && body !== undefined && ["GET", "HEAD"].includes(method)) note("NoBody");
    requireSafe(
      !(js && ["CONNECT", "TRACE", "TRACK"].includes(method)) && !(!js && method === "CONNECT"),
      "Method",
    );
    text = js ? fetchCode(request, url, included, body) : javaCode(request, url, included, body);
  }
  assertInputBudget("code.format", text);
  const slice = { kind: "code", redacted: true, language, text, request };
  checkedCode({ ...slice, sourceTool: "curl.convert" });
  return { slice, notes };
}
// 每个出口都用同一份模型重算并核对，随后强制通过真实路由。缺少注册表或未激活不能降级放行。
export function review(parsed, changes, language, confirmed, previous) {
  const result = generate(parsed, changes, language, confirmed);
  if (previous) requireSafe(JSON.stringify(previous) === JSON.stringify(result.slice), "Confirm");
  const checked = prepareTransfer("curl.convert", "code.format", {
    ...result.slice,
    sourceRevision: 0,
    selectionRevision: 0,
  });
  return {
    slice: { kind: "code", redacted: true, language, text: checked.text, request: checked.request },
    notes: result.notes,
  };
}
export { MASK };
