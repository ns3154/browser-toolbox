// SPDX-License-Identifier: GPL-3.0-or-later
import { assertInputBudget, diagnostic } from "../shared/limits.js";

const tracking =
  /^(?:utm_[a-z0-9_]+|gclid|dclid|fbclid|msclkid|yclid|gbraid|wbraid|mc_cid|mc_eid|_ga|igshid)$/i;
const signature =
  /(?:^|[-_])(?:sig|sign|signature|hmac|token|policy|expires|auth|authorization|credential|key-pair-id|accesskeyid|ossaccesskeyid|security-token)$/i;

export function draft(raw = "") {
  return { raw, form: false, changes: {}, added: 0 };
}

function decode(raw, form) {
  if (!raw.includes("%") && !form) return raw;
  try {
    return decodeURIComponent(form ? raw.replaceAll("+", " ") : raw);
  } catch {
    return null;
  }
}

function encode(text, form) {
  if (!text.isWellFormed()) throw diagnostic("INVALID_INPUT");
  const value = encodeURIComponent(text);
  return form ? value.replaceAll("%20", "+") : value;
}

function fields(part, form) {
  const at = part.indexOf("=");
  const key = at < 0 ? part : part.slice(0, at);
  const value = at < 0 ? "" : part.slice(at + 1);
  const name = decode(key, form);
  const decoded = decode(value, form);
  return {
    key,
    value,
    equals: at >= 0,
    name: name ?? key,
    decoded: decoded ?? value,
    badName: name === null,
    badValue: decoded === null,
  };
}

// 结构只校验一次。展示和重组都从原串取值，避免默认端口、点路径和转义被 URL 标准化。
function split(raw) {
  if (
    !raw || raw.trim() !== raw || /[\r\n\t]/.test(raw) || !raw.isWellFormed() || !URL.canParse(raw)
  ) return null;
  const hashAt = raw.indexOf("#");
  const hash = hashAt < 0 ? "" : raw.slice(hashAt);
  const before = raw.slice(0, raw.length - hash.length);
  const at = before.indexOf("?");
  const base = at < 0 ? before : before.slice(0, at);
  const scheme = base.slice(0, base.indexOf(":"));
  const rest = base.slice(scheme.length + 1);
  const authority = rest.startsWith("//") ? rest.slice(2).split("/", 1)[0] : "";
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  const portAt = host.lastIndexOf(":");
  const hasPort = portAt > host.lastIndexOf("]");
  const hostname = hasPort ? host.slice(0, portAt) : host;
  if (/^(https?|wss?|ftp)$/i.test(scheme) && (!hostname || rest.includes("\\"))) return null;
  return {
    scheme,
    hostname,
    port: hasPort ? host.slice(portAt + 1) : "",
    path: rest.startsWith("//") ? rest.slice(2 + authority.length) : rest,
    hash,
    base,
    hasQuery: at >= 0,
    query: at < 0 ? "" : before.slice(at + 1),
  };
}

export function parse(state) {
  assertInputBudget("url.parse", state.raw);
  const parts = split(state.raw);
  if (!parts) return null;
  const original = parts.query ? parts.query.split("&") : [];
  // 最大输入可能完全由 & 组成。仅保留原段、计数和索引，可见行按需展开。
  const length = original.length + state.added;
  const ranks = new Uint32Array(length), counts = new Map(), matches = [], kept = [];
  let signed = false, malformed = false, modified = 0, removed = 0, cleaned = 0;
  const empty = fields("", false);
  for (let i = 0; i < length; i++) {
    const id = i + 1, patch = state.changes[id], part = patch?.part ?? original[i];
    const field = part ? fields(part, state.form) : empty;
    const { name } = field;
    ranks[i] = (counts.get(name) ?? 0) + 1;
    counts.set(name, ranks[i]);
    if (name) signed ||= signature.test(name);
    if (patch && original[i]) signed ||= signature.test(fields(original[i], state.form).name);
    malformed ||= field.badName || field.badValue;
    if (patch?.deleted) {
      removed++;
      if (patch.deleted === "tracking") cleaned++;
    } else {
      kept.push(part);
      if (name && tracking.test(name)) matches.push(id);
      if (part !== original[i]) modified++;
    }
  }
  const url = parts.base +
    (kept.length || parts.hasQuery && !original.length ? "?" + kept.join("&") : "") + parts.hash;
  assertInputBudget("url.parse", url);
  function row(id) {
    const source = original[id - 1], patch = state.changes[id], part = patch?.part ?? source;
    const current = fields(part, state.form);
    const old = source === undefined
      ? null
      : source === part
      ? current
      : fields(source, state.form);
    return {
      ...current,
      id,
      part,
      source,
      old,
      occurrence: ranks[id - 1],
      deleted: patch?.deleted,
    };
  }
  function range(start, size) {
    return Array.from({ length: Math.min(size, length - start) }, (_, i) => row(start + i + 1));
  }
  function json(limit = kept.length) {
    return JSON.stringify(
      kept.slice(0, limit).map((part) => {
        const { name, decoded } = part ? fields(part, state.form) : empty;
        return [name, decoded];
      }),
    );
  }
  return {
    ...parts,
    row,
    range,
    length,
    matches,
    counts,
    signed,
    malformed,
    modified,
    removed,
    cleaned,
    total: original.length,
    kept: kept.length,
    url,
    json,
  };
}

export function edit(state, row, { name, decoded, equals }) {
  const key = row?.name === name ? row.key : encode(name, state.form);
  const value = row?.decoded === decoded ? row.value : encode(decoded, state.form);
  const part = key + (equals ? "=" + value : "");
  if (!row && !part) throw diagnostic("INVALID_INPUT");
  const id = row?.id ?? parse(state).length + 1;
  const changes = { ...state.changes };
  if (part === row?.source) delete changes[id];
  else changes[id] = { part };
  return { ...state, changes, added: state.added + (row ? 0 : 1) };
}

// 删除只留下标记，恢复删除仍保留该行此前的编辑。还原编辑单独清除补丁。
export function changeRows(state, rows, action) {
  const changes = { ...state.changes };
  for (const { id, part, source } of rows) {
    if (action === "reset" || action === "restore" && source === part) delete changes[id];
    else changes[id] = { part, deleted: action === "restore" ? undefined : action };
  }
  return { ...state, changes };
}
