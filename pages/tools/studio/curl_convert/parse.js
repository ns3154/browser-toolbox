// SPDX-License-Identifier: GPL-3.0-or-later
import { assertInputBudget, diagnostic, LIMITS } from "../shared/limits.js";
import { address, jsonBody, MASK, requireSafe, safePair, sensitive } from "./privacy.js";

// 只切分单条命令。单引号中的字符始终按字面量处理，绝不展开变量或读取文件。
function words(text) {
  const result = [];
  let value = "", quote = "", start = -1;
  function end(i) {
    if (start < 0) return;
    requireSafe(result.length < LIMITS.previewLines, "Limit");
    result.push({ value, start, end: i });
    start = -1;
    value = "";
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    if (c === "\\" && quote !== "'" && next === "\n") {
      i++;
      continue;
    }
    if (!quote && /\s/.test(c)) {
      end(i);
      if (c === "\n" && result.length) {
        requireSafe(!text.slice(i).trim(), "Shell");
        break;
      }
      continue;
    }
    if (start < 0) start = i;
    if (c === quote) {
      quote = "";
      continue;
    }
    if (!quote && (c === "'" || c === '"')) {
      quote = c;
      continue;
    }
    if (quote !== "'") {
      requireSafe(!["$", "`"].includes(c) && (quote || !/[;&|<>]/.test(c)), "Shell");
      if (c === "\\") {
        requireSafe(next !== undefined, "Shell");
        if (!quote || ['"', "\\", "$", "`"].includes(next)) {
          value += next;
          i++;
          continue;
        }
      }
    }
    value += c;
  }
  requireSafe(!quote, "Shell");
  end(text.length);
  requireSafe(result.shift()?.value === "curl");
  return result;
}
const options = new Map([
  ["-X", "method"],
  ["--request", "method"],
  ["-H", "headers"],
  ["--header", "headers"],
  ["-b", "cookies"],
  ["--cookie", "cookies"],
  ["--url", "url"],
  ["-d", "form"],
  ["--data", "form"],
  ["--data-raw", "raw"],
  ["--data-urlencode", "encode"],
  ["-F", "multipart"],
  ["--form", "multipart"],
  ["--json", "json"],
]);
function decode(value) {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    throw diagnostic("Encoding");
  }
}
function pairs(text, kind) {
  if (!text) return [];
  const rows = text.split("&", LIMITS.previewLines + 1);
  requireSafe(rows.length <= LIMITS.previewLines, "Limit");
  return rows.map((part) => {
    const i = part.indexOf("=");
    requireSafe(i > 0, "Encoding");
    return safePair(kind, decode(part.slice(0, i)), decode(part.slice(i + 1)));
  });
}
function cookies(value) {
  const items = value.split(";", LIMITS.previewLines + 1);
  requireSafe(items.length <= LIMITS.previewLines, "Limit");
  return items.filter((x) => x.trim()).map((x) => {
    const i = x.indexOf("=");
    requireSafe(i > 0, "Shell");
    return safePair("cookies", x.slice(0, i).trim(), MASK);
  });
}
function formText(items) {
  return new URLSearchParams(items).toString().replaceAll("%3CREDACTED%3E", MASK);
}
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
export function parseCurl(input, onMasked, onLiteral) {
  assertInputBudget("curl.convert", input);
  const text = input.replace(/\r\n?/g, "\n");
  requireSafe(!text.includes("\0"));
  const args = words(text), notes = [], unknown = [], body = [], replacements = [];
  const request = { method: "", url: "", params: [], headers: [], cookies: [] };
  let get = false;
  // 仅为能与源字面量逐字对应的参数提供坐标，复杂 Shell 拼接不推断位置。
  function literal(kind, token, prefix, value) {
    if (!onLiteral) return;
    const pos = token.start + prefix.length, part = text.slice(pos, token.end);
    if (part === value) onLiteral(kind, pos, value);
    else if (part === "'" + value + "'" || part === '"' + value + '"') {
      onLiteral(kind, pos + 1, value);
    }
  }
  function note(key, arg = "") {
    notes.push({ key, arg });
  }
  function change(token, prefix, v, kind) {
    replacements.push([token.start, token.end, prefix + quote(v), kind]);
  }
  for (let i = 0; i < args.length; i++) {
    let token = args[i], value = token.value, prefix = "", type = "url";
    if (value.startsWith("-")) {
      if (["-G", "--get"].includes(value)) {
        get = true;
        continue;
      }
      if (value === "--compressed") {
        note("Compressed");
        continue;
      }
      if (
        [
          "-s",
          "--silent",
          "-L",
          "--location",
          "-i",
          "--include",
          "-k",
          "--insecure",
          "-v",
          "--verbose",
          "--globoff",
          "-g",
        ].includes(value)
      ) {
        note("Ignored", value);
        continue;
      }
      requireSafe(
        !/^(?:--(?:next|upload-file|config|output|data-binary|cookie-jar|proxy|user|netrc|cert|key)(?:=|$)|-[TOKouxc])/
          .test(value),
        "Shell",
      );
      const option = value.startsWith("--") ? value.split("=", 1)[0] : value.slice(0, 2);
      type = options.get(option);
      if (!type) {
        const pos = token.start + 1;
        unknown.push(pos);
        note("Unknown", String(pos));
        change(token, "", "--unknown");
        if (
          !value.includes("=") && args[i + 1] && !args[i + 1].value.startsWith("-") &&
          !/^https?:\/\//i.test(args[i + 1].value)
        ) {
          change(args[++i], "", MASK);
        }
        continue;
      }
      if (value === option) {
        token = args[++i];
        requireSafe(token);
        value = token.value;
      } else {
        prefix = option + (option.startsWith("--") ? "=" : "");
        value = value.slice(prefix.length);
      }
    }
    requireSafe(type === "raw" || !value.startsWith("@"), "Shell");
    const replace = (v) => {
      if (v !== value) change(token, prefix, v, type);
    };
    if (type === "method") {
      requireSafe(!request.method && /^[a-z]{1,24}$/i.test(value) && !sensitive(value));
      request.method = value.toUpperCase();
    } else if (type === "url") {
      requireSafe(!request.url);
      const { base, removed, query } = address(value);
      request.url = base;
      request.params = pairs(query, "params");
      literal("url", token, prefix, value);
      if (removed) note("Removed");
      if (removed || request.params.some(([, v]) => v === MASK)) {
        replace(base + (query ? "?" + formText(request.params) : ""));
      }
    } else if (type === "headers") {
      const index = value.indexOf(":");
      requireSafe(index > 0);
      requireSafe(!/[\r\n]/.test(value));
      const name = value.slice(0, index).trim(), v = value.slice(index + 1).trim();
      if (name.toLowerCase() === "cookie") {
        const list = cookies(v);
        request.cookies.push(...list);
        replace("Cookie: " + list.map((x) => x.join("=")).join("; "));
      } else {
        const pair = safePair("headers", name, v);
        request.headers.push(pair);
        replace(pair.join(": "));
      }
    } else if (type === "cookies") {
      const list = cookies(value);
      request.cookies.push(...list);
      replace(list.map((x) => x.join("=")).join("; "));
    } else body.push({ type, value, replace, token, prefix });
  }
  requireSafe(request.url);
  request.method ||= get || !body.length ? "GET" : "POST";
  if (body.length) {
    const mime = request.headers.filter(([name]) => name.toLowerCase() === "content-type").map(
      (x) => x[1].toLowerCase(),
    );
    requireSafe(new Set(mime).size <= 1, "Ambiguous");
    const first = body[0],
      json = first.type === "json" || mime[0]?.includes("json") || /^\s*[[{]/.test(first.value);
    if (json) {
      requireSafe(
        !get && body.length === 1 && ["raw", "form", "json"].includes(first.type),
        "Ambiguous",
      );
      request.json = jsonBody(first.value);
      literal("json", first.token, first.prefix, first.value);
      first.replace(JSON.stringify(request.json));
      if (!mime.length) {
        request.headers.push(["Content-Type", "application/json"]);
        if (first.type !== "json") note("JsonType");
      }
      if (first.type === "json" && !request.headers.some(([k]) => /^accept$/i.test(k))) {
        request.headers.push(["Accept", "application/json"]);
      }
    } else if (
      mime.length && !mime[0].includes("application/x-www-form-urlencoded") ||
      body.some((x) =>
        ["raw", "form"].includes(x.type) &&
        (!x.value.includes("=") || x.value.startsWith("@") || /^[^=]*[\s:]/.test(x.value))
      )
    ) {
      requireSafe(!get && body.length === 1, "Ambiguous");
      request.body = MASK;
      first.replace(MASK);
      note("Opaque");
    } else {
      const multipart = first.type === "multipart", data = [];
      requireSafe(!multipart || !get, "Ambiguous");
      requireSafe(
        !body.some((item) => item.type === "encode") ||
          !body.some((item) => item.type === "raw" && /[\s#]/.test(item.value)),
        "Ambiguous",
      );
      for (const item of body) {
        const { type, value, replace } = item;
        requireSafe((type === "multipart") === multipart && type !== "json", "Ambiguous");
        if (multipart || type === "encode") {
          const eq = value.indexOf("=");
          requireSafe(eq > 0 && !value.slice(0, eq).includes("@"), "Shell");
          const v = value.slice(eq + 1);
          requireSafe(!multipart || !/^[@<]|;/.test(v), "Shell");
          const pair = safePair(
            "data",
            multipart ? value.slice(0, eq) : decode(value.slice(0, eq)),
            v,
          );
          data.push(pair);
          replace(pair.join("="));
        } else {
          const list = pairs(value, "data");
          data.push(...list);
          replace(formText(list));
        }
      }
      if (multipart) {
        note("Multipart");
        unknown.push(0);
      }
      if (get) request.params.push(...data);
      else request.data = data;
    }
  }
  requireSafe(
    request.params.length + request.headers.length + request.cookies.length +
        (request.data?.length || 0) <= LIMITS.previewLines,
    "Limit",
  );
  let masked = "", offset = 0;
  for (const [from, to, s] of replacements.sort((a, b) => a[0] - b[0])) {
    masked += text.slice(offset, from) + s;
    offset = to;
  }
  masked += text.slice(offset);
  onMasked?.(text, masked, replacements);
  return { request, notes, unknown, masked };
}
