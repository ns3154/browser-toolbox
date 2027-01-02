// SPDX-License-Identifier: GPL-3.0-or-later
import { buildLinkOutput, inspectDisplayLink } from "../../lib/browser_toolbox/links/smart_links.js";
import { selectableTab } from "./model.js";

export const LIMITS = Object.freeze({
  groups: 20,
  tabs: 50,
  name: 60,
  urlBytes: 4096,
  totalBytes: 512 * 1024,
});
const encoder = new TextEncoder();
export const withinBudget = (groups) =>
  encoder.encode(JSON.stringify(groups)).length <= LIMITS.totalBytes;

export class WorkspaceError extends Error {}
export function fail(key) {
  throw new WorkspaceError(key);
}

function visibleRegularTab(tab) {
  return Number.isSafeInteger(tab?.id) && tab.id >= 0 && Number.isSafeInteger(tab.windowId) &&
    tab.windowId >= 0 && tab.incognito === false &&
    (tab.hidden === undefined || tab.hidden === false);
}

function defaultContainer(tab) {
  return tab.cookieStoreId == null || tab.cookieStoreId === "firefox-default";
}

export function ordinaryTab(tab) {
  return visibleRegularTab(tab) && defaultContainer(tab);
}

export function prepareWorkspaceReview(tabs) {
  const draft = prepareWorkspace(tabs);
  // 容器是跳过总数的子集。无痕、隐藏和身份不明的页只记为不可用。
  const containers = tabs.filter((tab) =>
    visibleRegularTab(tab) && !defaultContainer(tab) &&
    typeof tab.cookieStoreId === "string" && tab.cookieStoreId.length > 0
  ).length;
  return { ...draft, containers };
}

// 工作区比分享更严格。一次性参数及路径只用于本批检查，绝不拼回输出链接。
const temporaryField =
  /(?:^|[?#&;/\s"'=])(?:code|state|key|pwd|pass|ticket|otp|pin|nonce|auth[-_]?code|reset[-_]?code|verification[-_]?code|samlresponse|relaystate|access[-_]?key[-_]?id)["']?\s*(?:[=:]\s*["']?([^?#&;\s"']*)|\/([^?#&;/\s"']*))|\/(?:magic[-_]?link|reset[-_]?password|password[-_]?reset|verify[-_]?email|sign[-_]?in|log[-_]?in|oauth2?|callback)\/([^?#&;/\s"']*)/gi;
const controls = /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u;
const encoded = /%[0-9a-f]{2}/i;
const titleField = /(?:^|[?#&;/\s"'=])([\w-]+)["']?\s*[:=]\s*["']?([^?#&;/\s"']+)/g;
const invalidNamePart = /[\p{Cf}\u034f]|:\/\/|^(?:data|javascript|mailto|file|blob):/iu;
const batchChecks = new WeakMap();

function inspectTemporary(text, remember, kind = "url") {
  let value = text, unsafe = false;
  for (let depth = 0; depth <= 3; depth++) {
    if (controls.test(value) || kind === "name" && invalidNamePart.test(value)) unsafe = true;
    for (const match of value.matchAll(temporaryField)) {
      unsafe = true;
      const part = match[1] || match[2] || match[3];
      if (part) remember("token", part, depth);
    }
    if (kind === "title") {
      // 共享库能识别敏感标题，但跨条目比对的来源是网址字段。仅提取明确赋值，
      // 保留原参数名交给共享库判定，不把整段标题带进草稿。
      for (const match of value.matchAll(titleField)) remember(match[1], match[2], depth);
    }
    if (!encoded.test(value)) return unsafe;
    try {
      value = decodeURIComponent(value);
    } catch (_) {
      return true;
    }
  }
  return true;
}

function safeRows(items, checks) {
  // 超长页也要参与整批凭据检查。先收集一次性值，再借助共享处理器检查
  // 路径、域名、标题、嵌套编码和跨项回显。附加行只参与检查，不展示或落盘。
  const skipped = new Set(), fields = new URLSearchParams(), seen = new Set();
  let complete = true;
  function add(key, value) {
    // 键只含单词字符和连字符，等号可唯一分隔键和值。
    const pair = key + "=" + value;
    if (seen.has(pair)) return;
    seen.add(pair);
    fields.append(key, value);
  }
  function remember(key, value, depth) {
    if (!complete) return;
    // 先还原值，再编码为检查字段。否则多包一层会超出共享检查的解码上限，
    // 一个坏字段也可能使同一检查行内的其余值失效。
    try {
      for (; depth < 3 && encoded.test(value); depth++) value = decodeURIComponent(value);
    } catch (_) {
      complete = false;
      return;
    }
    add(key, value);
    if (value.includes("+")) add(key, value.replaceAll("+", " "));
    complete = !encoded.test(value) && seen.size <= 256;
  }
  for (const [index, item] of items.entries()) {
    if (!/^https?:\/\/[^/?#]/i.test(item.url)) skipped.add(index);
    if (inspectTemporary(item.url, remember)) skipped.add(index);
    if (typeof item.title === "string") {
      if (item.title.length > 16 * 1024) return [];
      if (inspectTemporary(item.title, remember, "title")) skipped.add(index);
    }
    if (!complete) return [];
  }
  const input = items.slice();
  if (seen.size) {
    // 仅在内存里把检查字段交给共享处理器，不访问网址。
    input.push({ url: new URL(items[0].url).origin + "/?" + fields });
  }
  const { rows, tooLarge } = buildLinkOutput(input, {
    format: "url",
    stripTracking: false,
    merge: false,
  });
  // 无法解析的复合参数可能连带掩盖其他凭据，不能将未检查的内容当成安全输入。
  if (
    tooLarge ||
    rows.some(({ index, reason }) => reason === "malformed" && /[=@?#]/.test(input[index].url))
  ) return [];
  const safe = rows.filter(({ index, status, url }) =>
    index < items.length && !skipped.has(index) && status === "kept" &&
    url === items[index].url && encoder.encode(url).length <= LIMITS.urlBytes
  );
  if (checks) {
    for (const { index, status } of rows) {
      if (status !== "kept") checks.push({ url: input[index].url });
    }
  }
  return safe;
}

export function prepareWorkspace(tabs) {
  if (!Array.isArray(tabs) || !tabs.length) fail("tabWorkspaceNoSelection");
  if (tabs.length > LIMITS.tabs) fail("tabWorkspaceTabLimit");
  let remaining = LIMITS.totalBytes;
  const candidates = tabs.filter((tab) => {
    if (
      !ordinaryTab(tab) || typeof tab.url !== "string" || tab.pendingUrl || tab.status === "loading"
    ) return false;
    // 对整批检查设上界，不能只跳过无法检查的来源然后放行其余地址。
    if (tab.url.length > remaining) fail("tabWorkspaceSizeLimit");
    remaining -= encoder.encode(tab.url).length;
    if (remaining < 0) fail("tabWorkspaceSizeLimit");
    return selectableTab(tab);
  });
  const checks = [];
  const rows = safeRows(candidates, checks);
  const seen = new Set(), items = [];
  for (const { index, url } of rows) {
    if (seen.has(url)) continue;
    seen.add(url);
    const { id, windowId, cookieStoreId } = candidates[index];
    const item = { id, windowId, cookieStoreId, url };
    // 勾选子集仍属于同一批。检查材料只在草稿存活期间可用，不附在预览或记录上。
    if (checks.length) batchChecks.set(item, checks);
    items.push(item);
  }
  return { items, skipped: tabs.length - rows.length, duplicates: rows.length - items.length };
}

export function validName(name, url, item) {
  if (
    typeof name !== "string" || !name.length || name.length > LIMITS.name || name !== name.trim() ||
    !/[\p{L}\p{N}\p{P}\p{S}]/u.test(
      name.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, ""),
    ) ||
    inspectTemporary(name, () => {}, "name")
  ) return false;
  const checks = batchChecks.get(item);
  const checked = checks
    ? buildLinkOutput([{ url, title: name }, ...checks], { format: "url" }).rows[0]
    : inspectDisplayLink({ url, title: name });
  return checked.status === "kept" && checked.title === name;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalid = () => fail("tabWorkspaceInvalidData");

// 删除一组时其余异常组也要原样写回。序列化之前排除会被省略、替换或执行的值。
export function checkSnapshot(raw) {
  // V1 是 JSON 树，引用环和跨记录共用的对象都不能无损写回。
  const seen = new Set();
  let remaining = LIMITS.totalBytes;
  function visit(value) {
    // 先按最小长度限制遍历量，最终仍按完整 JSON 的 UTF-8 字节数判定。
    remaining -= typeof value === "string" ? value.length + 2 : 1;
    if (remaining < 0) invalid();
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (Number.isFinite(value) && !Object.is(value, -0)) return;
    if (typeof value !== "object" || seen.has(value)) invalid();
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalid();
    const keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1) invalid();
    seen.add(value);
    for (const [index, key] of keys.entries()) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || array && key !== String(index)) invalid();
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field.enumerable || !Object.hasOwn(field, "value")) invalid();
      if (!array) remaining -= key.length + 3;
      visit(field.value);
    }
  }
  visit(raw);
  if (!withinBudget(raw)) invalid();
}

function oversizedUrl(url) {
  return typeof url === "string" &&
    (url.length > LIMITS.urlBytes || encoder.encode(url).length > LIMITS.urlBytes);
}

function inspectGroup(group, names) {
  const { id, name, urls } = group;
  if (
    Object.keys(group).length !== 3 || !Object.hasOwn(group, "name") ||
    !Object.hasOwn(group, "urls") || typeof name !== "string" || names.get(name) !== 1 ||
    !Array.isArray(urls) || !urls.length || urls.some((url) => typeof url !== "string") ||
    new Set(urls).size !== urls.length
  ) return null;
  try {
    if (!validName(name, urls[0]) || safeRows(urls.map((url) => ({ url }))).length !== urls.length) {
      return null;
    }
    return { id, name, urls: urls.slice() };
  } catch (_) {
    // 地址解析错误可能带出输入内容，异常组只返回占位。
    return null;
  }
}

export function inspectGroups(raw) {
  try {
    if (!Array.isArray(raw) || raw.length > LIMITS.groups) invalid();
    checkSnapshot(raw);
    const ids = new Set(), names = new Map();
    for (const group of raw) {
      if (!group || Array.isArray(group) || !Object.hasOwn(group, "id")) invalid();
      const { id, name, urls } = group;
      if (typeof id !== "string" || !uuid.test(id) || ids.has(id)) invalid();
      ids.add(id);
      if (typeof name === "string") {
        if (name.length > LIMITS.name) invalid();
        // 先计数再逐组检查，重名的双方都不能恢复。
        names.set(name, (names.get(name) ?? 0) + 1);
      }
      if (Array.isArray(urls) && (urls.length > LIMITS.tabs || urls.some(oversizedUrl))) invalid();
    }
    return raw.map((group) => inspectGroup(group, names));
  } catch (_) {
    invalid();
  }
}

export function parseGroups(raw) {
  const groups = inspectGroups(raw);
  if (groups.includes(null)) invalid();
  return groups;
}
