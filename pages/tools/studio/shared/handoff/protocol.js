// SPDX-License-Identifier: GPL-3.0-or-later
// 后台和两端共用同一份路由与消息约束。原网页的表格和图片只经受限来源通道。
import { byteLength, diagnostic, inputLimit, LIMITS } from "../limits.js";

export const PORT_NAME = "BrowserToolbox.toolHandoff.v1";
export const PART_BYTES = 180 * 1024; // Base64 与信封计入 256 KiB。
const routes = [
  ["json.format", ["json.diff", "json.extract", "json.entity"], ["json"]],
  ["regex.test", ["text.batch"], ["column", "text"]],
  ["json.extract", ["text.batch"], ["column"]],
  ["image.ocr", ["text.batch", "markdown.edit"], ["text"]],
  ["text.batch", ["code.format"], ["code"]],
  ["sql.restore", ["code.format"], ["code"]],
  ["curl.convert", ["code.format"], ["code"]],
  ["log.view", ["sql.restore", "data.mask"], ["logLines"]],
  ["page.outline", ["page.read"], ["snapshot"]],
  ["page.read", ["page.markdown"], ["snapshot"]],
  ["page.markdown", ["markdown.edit"], ["markdown"]],
  ["link.extract", ["markdown.edit"], ["markdown"]],
  ["page.capture", ["color.pick", "image.compress", "image.ocr"], ["image"]],
];

export function selectionSlot(toolId) {
  if (["text.batch", "json.diff", "table.compare"].includes(toolId)) return "A";
  if (["regex.test", "json.entity"].includes(toolId)) return "sample";
  return "input";
}

export function allowed(source, target, kind, slot, remote = false) {
  const registry = globalThis.BrowserToolboxToolRegistry;
  return registry?.isActive(source) && registry.isActive(target) &&
    (slot === selectionSlot(target) || slot === "B" && selectionSlot(target) === "A") &&
    routes.some(([from, to, kinds]) =>
      from === source && to.includes(target) && (kind === undefined || kinds.includes(kind)) &&
      !(remote && kinds.includes("image"))
    );
}

export function maxBytes(targetTool, kind) {
  if (kind === "snapshot") return LIMITS.snapshotBytes;
  if (kind === "image") return LIMITS.imageBytes;
  return Math.min(
    inputLimit(targetTool),
    globalThis.BrowserToolboxToolRegistry?.get(targetTool)?.maxInputBytes ?? LIMITS.textBytes,
  );
}

export const validId = (id) =>
  typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
export const integer = (n) => Number.isSafeInteger(n) && n >= 0;
export function check(ok, code = "UNSUPPORTED_TYPE") {
  if (!ok) throw diagnostic(code);
}

export function record(value, fields, required = fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).every((key) => fields.includes(key)) &&
    required.every((key) => Object.hasOwn(value, key));
}

export const codes = Object.freeze({
  NEW_INSTANCE: "studioHandoffNewInstance",
  SOURCE_CHANGED: "studioHandoffSourceChanged",
  SELECTION_LOST: "studioHandoffSelectionLost",
  STALE_RESULT: "studioHandoffStaleResult",
  TARGET_DIRTY: "studioHandoffTargetDirty",
  TARGET_CHANGED: "studioHandoffTargetChanged",
  TRANSFER_EXPIRED: "studioHandoffExpired",
  LIMIT_EXCEEDED: "studioHandoffLimit",
  UNSUPPORTED_TYPE: "studioHandoffUnsupported",
  REVIEW_REQUIRED: "studioHandoffReview",
  CANCELLED: "studioHandoffCancelled",
  TIMEOUT: "studioHandoffTimeout",
  PERMISSION_DENIED: "studioHandoffDenied",
  DISCONNECTED: "studioHandoffDisconnected",
  RECEIPT_UNKNOWN: "studioHandoffUnknown",
  TOOLS_DISABLED: "studioHandoffDisabled",
});
export const safeCode = (code, fallback = "UNSUPPORTED_TYPE") =>
  typeof code === "string" && Object.hasOwn(codes, code) ? code : fallback;

export function logCount(range) {
  check(Array.isArray(range) && range.length && range.length <= LIMITS.logLines);
  let last = 0, count = 0;
  for (const pair of range) {
    check(Array.isArray(pair) && pair.length === 2 && pair.every(integer));
    const [first, end] = pair;
    check(last < first && first <= end && end <= LIMITS.logLines);
    count += end - first + 1;
    last = end;
  }
  return count;
}

export function validateSummary(summary, remote) {
  const fields = [
    "sourceTool",
    "targetTool",
    "kind",
    "slot",
    "sourceRevision",
    "selectionRevision",
    "count",
    "unit",
    "preview",
  ];
  check(record(summary, [...fields, "range", "lines", "chars"], fields));
  const { sourceTool, targetTool, slot, kind, count, unit, preview, range } = summary;
  check(typeof kind === "string" && allowed(sourceTool, targetTool, kind, slot, remote));
  check(integer(summary.sourceRevision) && integer(summary.selectionRevision) && integer(count));
  check(
    typeof unit === "string" && unit.length <= 32 && typeof preview === "string" &&
      preview.length <= 320 && (!preview || targetTool === "markdown.edit"),
  );
  if (kind !== "snapshot" && kind !== "image") {
    check(integer(summary.lines) && summary.lines > 0 && integer(summary.chars));
  }
  if (kind === "logLines") check(logCount(range) === count && summary.lines === count);
  else if (range !== undefined) {
    check(
      Array.isArray(range) && range.length === 2 && range.every(integer) && range[0] <= range[1],
    );
  }
}

export function validateSize(summary, bytes, parts) {
  check(
    integer(bytes) && bytes > 0 && bytes <= maxBytes(summary.targetTool, summary.kind) &&
      parts === Math.ceil(bytes / PART_BYTES),
    "LIMIT_EXCEEDED",
  );
}

// 每帧只允许该状态所需的字段。正文和错误堆栈不能混入路由、确认或失败回执。
const frames = {
  register: "toolId receiver",
  registered: "instanceId",
  list: "requestId targetTool slot",
  describe: "requestId slot",
  unavailable: "requestId",
  described: "requestId title dirty revision selectionRevision",
  listed: "requestId items",
  offer:
    "requestId descriptionId targetInstance targetRevision targetSelectionRevision summary bytes parts",
  offered: "requestId transferId",
  inspect: "transferId descriptionId summary bytes parts targetRevision targetSelectionRevision",
  approve: "transferId",
  chunk: "transferId index data",
  next: "transferId index",
  ready: "transferId",
  commit: "transferId",
  applied: "transferId",
  cancel: "transferId code",
  withdraw: "requestId",
  result: "transferId ok code",
  rejected: "requestId code",
  query: "requestId transferId",
  receipt: "requestId ok code",
};
export function validateFrame(message) {
  check(typeof message?.type === "string" && Object.hasOwn(frames, message.type));
  check(record(message, ["type", ...frames[message.type].split(" ")]));
  check(byteLength(JSON.stringify(message)) <= LIMITS.chunkBytes, "LIMIT_EXCEEDED");
  for (const key of ["requestId", "descriptionId", "transferId", "targetInstance", "instanceId"]) {
    if (Object.hasOwn(message, key)) check(validId(message[key]));
  }
  for (
    const key of [
      "revision",
      "selectionRevision",
      "targetRevision",
      "targetSelectionRevision",
      "index",
    ]
  ) {
    if (Object.hasOwn(message, key)) check(integer(message[key]));
  }
  if ("receiver" in message) check(typeof message.receiver === "boolean");
  if ("ok" in message) check(typeof message.ok === "boolean");
  if ("code" in message) {
    check(
      message.ok
        ? message.code === "OK"
        : Object.hasOwn(codes, message.code) && typeof message.code === "string",
    );
  }
  if ("summary" in message) {
    validateSummary(message.summary, true);
    validateSize(message.summary, message.bytes, message.parts);
  }
}

export function write(port, message) {
  validateFrame(message);
  try {
    port.postMessage(message);
  } catch (_) {
    throw diagnostic("DISCONNECTED");
  }
}

export function encodePart(buffer, index) {
  const part = buffer.subarray(index * PART_BYTES, (index + 1) * PART_BYTES);
  let value = "";
  for (let i = 0; i < part.byteLength; i += 8192) {
    value += String.fromCharCode(...part.subarray(i, i + 8192));
  }
  return btoa(value);
}

export function decodePart(data, index, bytes) {
  const length = Math.min(PART_BYTES, bytes - index * PART_BYTES);
  check(length > 0 && typeof data === "string" && data.length === 4 * Math.ceil(length / 3));
  const raw = atob(data);
  check(raw.length === length && btoa(raw) === data);
  return raw;
}
