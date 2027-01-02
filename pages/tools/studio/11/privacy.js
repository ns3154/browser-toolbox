// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../../lib/browser_toolbox/tools/document_formatters.js";
import { diagnostic, LIMITS } from "../shared/limits.js";

export const MASK = "<REDACTED>";
export function requireSafe(ok, code = "Invalid") {
  if (!ok) throw diagnostic(code);
}
// 百分号、JSON 转义和分隔符不影响凭据名判定。解码只用来识别，不能改变普通字段值。
function normalize(input) {
  let text = input.normalize("NFKC");
  for (let i = 0; i < 4; i++) {
    let decoded = text;
    try {
      decoded = decodeURIComponent(text);
    } catch { /* 仍检查可辨认的转义字节。 */ }
    const next = decoded.replace(
      /\\u([\da-f]{4})|\\x([\da-f]{2})|%([\da-f]{2})/gi,
      (_, a, b, c) => String.fromCharCode(parseInt(a || b || c, 16)),
    );
    if (next === text) break;
    text = next;
  }
  return text.toLowerCase().replace(/[^a-z0-9%密码密钥口令牌凭证碼金鑰憑證文认認私]/g, "");
}
export function sensitive(text) {
  return /auth|cookie|token|passwd|password|passphrase|pwd|secret|key|session|credential|bearer|csrf|xsrf|signature|jwt|private|accessid|clientid|sid$|^sig$|^pin$|^code$|^otp$|^pass$|accesscode|passcode|securitycode|refreshticket|loginid|accesssignature|密文|认证|認證|私钥|私鑰|密码|密钥|口令|令牌|凭证|密碼|金鑰|憑證|%/
    .test(normalize(text)) || /密码|密钥|口令|令牌|凭证|密碼|金鑰|憑證/.test(text);
}
export function obscure(value) {
  return sensitive(value) ||
    /basic\s|(?:https?:)?\/\/|@|[\r\n]|eyJ[\w-]+\.|[a-zA-Z\d_-]{32}|\\(?:u|x)|%25/i.test(value);
}
function uncertain(name) {
  return !/^[a-zA-Z0-9_.[\]-]+$/.test(name) &&
      !/^(?:状态|狀態|页码|頁碼|格式|数量|數量|名称|名稱|订单|訂單|描述|备注|備註)$/.test(name) ||
    /^(?:user|login|email|phone|mobile|pwd|pass|xsrf|hash|sign|ticket|nonce|jwt|sso|密文|认证|認證|私钥|私鑰|パスワード|暗証番号)$/i
      .test(name);
}
export function cleanValue(name, value, kind) {
  if (kind === "cookies") return MASK;
  if (/^authorization$|^proxy-authorization$/i.test(name)) {
    return (/^bearer\s/i.test(value) ? "Bearer " : /^basic\s/i.test(value) ? "Basic " : "") + MASK;
  }
  if (sensitive(name) || uncertain(name) || obscure(value)) return MASK;
  if (
    kind === "headers" &&
    !/^(?:accept(?:-language|-encoding)?|content-type|cache-control|pragma|user-agent|host|connection|content-length|x-requested-with|range|dnt|if-modified-since)$/i
      .test(name)
  ) return MASK;
  return value;
}
export function safePair(kind, name, value) {
  requireSafe(name.length > 0 && !/[\r\n\0]/.test(name + value));
  requireSafe(
    kind === "headers" || kind === "cookies"
      ? /^[\w!#$%&'*+.^|~-]+$/.test(name)
      : !/[\s:=@&?\\/#]/.test(name),
  );
  return [name, cleanValue(name, value, kind)];
}
export function address(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw diagnostic("Invalid");
  }
  requireSafe(["http:", "https:"].includes(url.protocol) && !/[\\\r\n]/.test(text));
  requireSafe(
    url.pathname.split("/", LIMITS.previewLines + 1).length <= LIMITS.previewLines,
    "Limit",
  );
  const parts = url.pathname.split("/");
  let mask = false;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (mask || obscure(part) || /[;=]|%(?:2f|3d|3b|40|3a)/i.test(part)) {
      parts[i] = "REDACTED";
      mask = true;
    }
  }
  const base = url.origin + parts.join("/");
  return {
    base,
    removed: !!(url.username || url.password || url.hash || mask),
    query: url.search.slice(1),
  };
}
export function jsonBody(text) {
  let parsed;
  try {
    parsed = globalThis.BrowserToolboxDocumentFormatters.parseStudioJsonDocument(text);
  } catch {
    throw diagnostic("JsonError");
  }
  requireSafe(!parsed.metadata.duplicateKeys && !parsed.metadata.unsafeNumbers, "Loss");
  function read(node) {
    if (node.kind === "object") {
      return Object.fromEntries(node.entries.map(({ keyValue: key, value }) => {
        requireSafe(!/[\r\n\0]|(?:https?:)?\/\/|@/.test(key), "JsonError");
        return [key, sensitive(key) || uncertain(key) ? MASK : read(value)];
      }));
    }
    if (node.kind === "array") return node.items.map(read);
    const v = JSON.parse(node.raw);
    if (typeof v === "number") {
      requireSafe(
        Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)) &&
          String(v) === node.raw,
        "Loss",
      );
    }
    if (typeof v === "string" && obscure(v)) return MASK;
    return v;
  }
  const result = read(parsed.root);
  requireSafe(result !== null, "Loss");
  return result;
}
