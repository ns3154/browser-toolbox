// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../../../lib/browser_toolbox/tools/markdown_contract.js";
import { byteLength, diagnostic, LIMITS } from "../limits.js";
import {
  allowed,
  check,
  integer,
  logCount,
  maxBytes,
  record,
  safeCode,
  selectionSlot,
  validateSummary,
} from "./protocol.js";

const common = [
  "kind",
  "sourceTool",
  "slot",
  "sourceRevision",
  "selectionRevision",
  "range",
  "count",
  "unit",
  "originLabel",
];
const contents = {
  text: ["text"],
  json: ["text"],
  markdown: ["text"],
  code: ["text", "language"],
  column: ["text", "data", "missing", "rowNumbers", "columnNumber", "types"],
  logLines: ["text"],
  snapshot: ["data"],
  image: ["data", "width", "height", "merged", "version"],
};
const sensitive =
  /password|passwd|secret|token|authorization|cookie|api[-_]?key|session(?:[-_]?id)?|credential/i;
const placeholder =
  /^(?:Bearer |Basic )?(?:<(?:REDACTED|MASKED)>|\[(?:REDACTED|MASKED)\]|\*{3,}|REDACTED)$/i;

function checkedPair(name, value, force) {
  check(typeof name === "string" && typeof value === "string" && !/[\r\n]/.test(name + value));
  if (force || sensitive.test(name)) check(placeholder.test(value), "REVIEW_REQUIRED");
}

// 请求的正文只接受结构化数据或整块占位符。原命令、冲突副本和临时揭示值没有传输字段。
function checkedBody(value, depth = 0) {
  check(depth <= LIMITS.depth, "LIMIT_EXCEEDED");
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) return;
  if (typeof value === "string") {
    check(!sensitive.test(value) || placeholder.test(value), "REVIEW_REQUIRED");
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkedBody(item, depth + 1);
    return;
  }
  check(value && Object.getPrototypeOf(value) === Object.prototype);
  for (const [name, item] of Object.entries(value)) {
    if (sensitive.test(name)) {
      check(typeof item === "string" && placeholder.test(item), "REVIEW_REQUIRED");
    } else checkedBody(item, depth + 1);
  }
}

function checkedRequest(request) {
  check(
    record(request, ["method", "url", "headers", "params", "cookies", "body", "json", "data"], [
      "method",
      "url",
    ]),
  );
  check(
    typeof request.url === "string" && typeof request.method === "string" &&
      /^[A-Z]{1,24}$/.test(request.method),
  );
  const url = new URL(request.url);
  check(
    ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      !url.hash,
    "REVIEW_REQUIRED",
  );
  for (const pair of url.searchParams) checkedPair(...pair);
  for (const field of ["params", "headers", "cookies"]) {
    if (!Object.hasOwn(request, field)) continue;
    check(Array.isArray(request[field]));
    for (const item of request[field]) {
      const pair = Array.isArray(item)
        ? item
        : record(item, ["name", "value"])
        ? [item.name, item.value]
        : [];
      check(pair.length === 2);
      checkedPair(pair[0], pair[1], field === "cookies");
    }
  }
  for (const field of ["body", "json", "data"]) {
    if (!Object.hasOwn(request, field)) continue;
    const body = request[field];
    if (typeof body === "string" && field !== "json") {
      check(placeholder.test(body), "REVIEW_REQUIRED");
    } else if (field !== "json" && Array.isArray(body)) {
      for (const pair of body) {
        check(Array.isArray(pair) && pair.length === 2);
        checkedPair(...pair);
      }
    } else checkedBody(body);
  }
}

export function checkedCode(slice) {
  if (slice.sourceTool !== "curl.convert") {
    check(["sql", "mysql"].includes(slice.language));
    return;
  }
  check(slice.redacted === true, "REVIEW_REQUIRED");
  check(["javascript", "java", "python"].includes(slice.language));
  if (slice.language === "python" || Object.hasOwn(slice, "request")) checkedRequest(slice.request);
  // 除了生成器的复核标识，拒绝明显残留的凭据或原始命令。不得据此宣称自动脱敏完整。
  const plain = slice.text.replace(/\\(["'])/g, "$1");
  check(!/(?:^|\n)\s*curl\s|https?:\/\/[^\s/?#]+:[^\s/?#]+@/i.test(plain), "REVIEW_REQUIRED");
  const fields =
    /(?:authorization|cookie|api[-_]?key|token|password|passwd|secret|session(?:[-_]?id)?|credential)["']?\s*[:,=]\s*["']?((?:(?:Basic|Bearer) )?[^"'&\s,)}]*)/gi;
  for (const match of plain.matchAll(fields)) {
    let value = match[1];
    try {
      value = decodeURIComponent(value);
    } catch (_) {
      throw diagnostic("REVIEW_REQUIRED");
    }
    check(placeholder.test(value), "REVIEW_REQUIRED");
  }
}

function checkedImage(slice) {
  const { width, height, version, merged, data } = slice;
  check(
    merged === true && integer(version) && data instanceof Blob &&
      Object.getPrototypeOf(data) === Blob.prototype && data.type === "image/png" && data.size > 0,
  );
  check(
    integer(width) && integer(height) && width > 0 && height > 0 &&
      width <= LIMITS.imageSide && height <= LIMITS.imageSide &&
      width * height <= LIMITS.imagePixels && data.size <= LIMITS.imageBytes,
    "LIMIT_EXCEEDED",
  );
}

// 在解码前拒绝动画、隐藏文本、EXIF、附加文件和与声明不符的尺寸。
export async function verifyPixels({ data, width, height }, { signal, authorize } = {}) {
  signal?.throwIfAborted();
  const { runImageTask, verifyBitmap } = await import("../image/index.js");
  await runImageTask(async (active) => {
    await authorize?.();
    active.throwIfAborted();
    check(data instanceof Blob && data.size <= LIMITS.imageBytes, "LIMIT_EXCEEDED");
    const view = new DataView(await data.arrayBuffer());
    check(
      view.byteLength >= 57 && view.getUint32(0) === 0x89504e47 &&
        view.getUint32(4) === 0x0d0a1a0a,
    );
    let end = false, pixels = false;
    for (let offset = 8; offset < view.byteLength;) {
      check(!end && offset + 12 <= view.byteLength);
      const size = view.getUint32(offset);
      const name = String.fromCharCode(...new Uint8Array(view.buffer, offset + 4, 4));
      check(offset + 12 + size <= view.byteLength);
      if (offset === 8) {
        check(
          name === "IHDR" && size === 13 && view.getUint32(16) === width &&
            view.getUint32(20) === height,
        );
      } else if (name === "IDAT") pixels = true;
      else if (name === "IEND") end = size === 0 && pixels;
      else check(["sRGB", "pHYs", "gAMA", "cHRM"].includes(name));
      offset += size + 12;
    }
    check(end && typeof globalThis.createImageBitmap === "function");
    await authorize?.();
    active.throwIfAborted();
    await verifyBitmap(data, width, height, active);
  }, { signal });
}

function countCharacters(text) {
  let n = 0;
  for (const _ of text.replace(/\r\n?/g, "\n")) n++;
  return n;
}

function checkText(slice, target) {
  const { text, kind, range, data } = slice;
  check(typeof text === "string" && (text.length > 0 || kind === "column" && Array.isArray(data)));
  check(byteLength(text) <= maxBytes(target, kind), "LIMIT_EXCEEDED");
  if (kind === "logLines") {
    const count = logCount(range);
    check(slice.count === count && text.split(/\r\n?|\n/, count + 1).length === count);
  } else if (kind === "column") {
    const values = data;
    check(
      Array.isArray(values) && values.length && values.length <= LIMITS.listItems,
      "LIMIT_EXCEEDED",
    );
    // 空串和缺失也占一项。列内换行属于值本身，只有项间分隔符固定为 LF。
    const dense = (array) => {
      if (
        !Array.isArray(array) || array.length !== values.length ||
        Object.keys(array).length !== values.length
      ) return false;
      for (let i = 0; i < array.length; i++) if (!Object.hasOwn(array, i)) return false;
      return true;
    };
    check(dense(values) && values.every((item) => typeof item === "string"));
    check(values.join("\n") === text);
    // 显示值始终保留原文。可选的来源标记不能隐式补齐或改变行序。
    if (slice.missing !== undefined) {
      check(
        dense(slice.missing) &&
          slice.missing.every((flag) => typeof flag === "boolean"),
      );
    }
    if (slice.rowNumbers !== undefined) {
      check(
        dense(slice.rowNumbers) &&
          slice.rowNumbers.every((n, i, rows) => integer(n) && n > (rows[i - 1] ?? 0)),
      );
    }
    if (slice.columnNumber !== undefined) {
      check(integer(slice.columnNumber) && slice.columnNumber > 0);
    }
    if (slice.types !== undefined) {
      check(
        dense(slice.types) &&
          slice.types.every((type, i) =>
            ["missing", "null", "string", "number", "boolean", "object", "array"].includes(type) &&
            (type === "missing") === (slice.missing?.[i] === true) &&
            (values[i] !== "" || type === "missing" || type === "string")
          ),
      );
    }
    slice.count ??= values.length;
    check(slice.count === values.length);
  } else if (kind === "json") {
    check(byteLength(text) <= 2 * 1024 * 1024, "LIMIT_EXCEEDED");
    const parser = globalThis.BrowserToolboxDocumentFormatters;
    check(parser && !parser.parseJsonDocument(text).metadata.duplicateKeys);
  } else if (kind === "code") checkedCode(slice);
  const chars = countCharacters(text);
  slice.count ??= chars;
  if (
    ["char", "chars", "characters", "字符"].includes(slice.unit) ||
    !slice.unit && ["text", "markdown", "code", "json"].includes(kind)
  ) check(chars === slice.count);
}

export function summarize(slice, targetTool) {
  const { sourceTool, kind, slot, count, range, sourceRevision, selectionRevision } = slice;
  const unit = slice.unit ??
    ({ column: "items", logLines: "lines", snapshot: "blocks", image: "images" }[kind] ?? "chars");
  const preview = targetTool === "markdown.edit" &&
      !sensitive.test(slice.text) && !/https?:\/\/|[\w.+-]+@[\w.-]+/i.test(slice.text)
    ? slice.text.slice(0, 320)
    : "";
  const summary = {
    sourceTool,
    targetTool,
    kind,
    slot,
    count,
    unit,
    preview,
    sourceRevision,
    selectionRevision,
  };
  if (typeof slice.text === "string") {
    summary.chars = countCharacters(slice.text);
    summary.lines = 1;
    for (const _ of slice.text.matchAll(/\r\n?|\n/g)) summary.lines++;
  }
  if (range !== undefined) summary.range = structuredClone(range);
  return summary;
}

// 先核对允许的字段，再复制。接收端对重组后的实际内容重复同样的校验。
export function prepareTransfer(sourceTool, targetTool, input) {
  try {
    const kind = input?.kind, slot = input?.slot ?? selectionSlot(targetTool);
    check(typeof kind === "string" && allowed(sourceTool, targetTool, kind, slot));
    const fields = [...common, ...contents[kind]];
    if (sourceTool === "curl.convert") fields.push("redacted", "request");
    check(record(input, fields, ["kind"]));
    check(input.sourceTool === undefined || input.sourceTool === sourceTool, "SOURCE_CHANGED");
    if (kind === "image") checkedImage(input);
    const slice = { ...structuredClone(input), sourceTool, slot };
    check(integer(slice.sourceRevision) && integer(slice.selectionRevision), "STALE_RESULT");
    check(
      slice.originLabel === undefined || typeof slice.originLabel === "string" &&
          slice.originLabel.length <= 120 && !/[\r\n]/.test(slice.originLabel),
    );
    if (kind === "image") {
      slice.count ??= 1;
      check(slice.count === 1);
    } else if (kind === "snapshot") {
      const result = globalThis.BrowserToolboxMarkdownContract.validateSnapshot(slice.data);
      check(
        result.ok,
        result.errors.includes("LIMIT_EXCEEDED") ? "LIMIT_EXCEEDED" : "UNSUPPORTED_TYPE",
      );
      slice.count ??= slice.data.blocks.length;
      check(slice.count === slice.data.blocks.length);
    } else checkText(slice, targetTool);
    validateSummary(summarize(slice, targetTool), false);
    // 本页与跨页共用完整载荷预算，包含重复显示值、行号及所有元数据。
    if (kind !== "image") {
      check(byteLength(JSON.stringify(slice)) <= maxBytes(targetTool, kind), "LIMIT_EXCEEDED");
    }
    return slice;
  } catch (error) {
    throw diagnostic(
      safeCode(error?.code, error?.exceededBudget ? "LIMIT_EXCEEDED" : "UNSUPPORTED_TYPE"),
    );
  }
}
