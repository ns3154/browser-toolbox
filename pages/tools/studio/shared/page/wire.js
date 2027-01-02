// SPDX-License-Identifier: GPL-3.0-or-later
// 每次只放行一块。编码后剩余空间留给序号、任务号和信封。
export const PORT = "BrowserToolbox.toolPageSource.v1";
export const CHUNK = 180 * 1024;
export const MAX_JSON = 10 * 1024 * 1024;
export const MAX_PNG = 32 * 1024 * 1024;
export const error = (code) => Object.assign(new Error(code), { code });
export function check(condition, code = "INVALID_OPTIONS") {
  if (!condition) throw error(code);
}
export const record = (value, allowed) =>
  value && typeof value === "object" &&
  !Array.isArray(value) && Object.keys(value).every((key) => allowed.includes(key));
export const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
export function parse(bytes) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw error("INVALID_OPTIONS");
  }
}
export function frame(message) {
  check(encode(message).length <= 256 * 1024, "LIMIT_EXCEEDED");
  return message;
}
export function base64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(text);
}
export function decode(value) {
  check(typeof value === "string" && value.length <= CHUNK * 4 / 3);
  const raw = atob(value);
  check(btoa(raw) === value);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
export class Parts {
  constructor(size, total, limit) {
    check(Number.isSafeInteger(size) && size > 0 && size <= limit, "LIMIT_EXCEEDED");
    check(total === Math.ceil(size / CHUNK));
    this.bytes = new Uint8Array(size);
    this.total = total;
    this.next = 0;
  }
  add({ seq, data }) {
    check(seq === this.next && seq < this.total);
    const bytes = decode(data);
    const offset = seq * CHUNK;
    check(bytes.length === Math.min(CHUNK, this.bytes.length - offset));
    this.bytes.set(bytes, offset);
    this.next++;
  }
  finish() {
    check(this.next === this.total && this.bytes);
    const result = this.bytes;
    this.bytes = null;
    return result;
  }
}
export function dimensions(bytes) {
  const png = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
  check(bytes.length >= 33 && png.every((n, i) => bytes[i] === n), "UNSUPPORTED_TYPE");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16), height = view.getUint32(20);
  check(
    width && height && width <= 8192 && height <= 8192 &&
      width * height <= 16 * 1024 * 1024,
    "LIMIT_EXCEEDED",
  );
  return { width, height };
}
// 只从原表读取器的有限网格取值，禁止附件、地址、任意命令和原页引用。
export function table(value) {
  check(record(value, ["headers", "values", "title", "rowNumbers", "columnNumbers", "missing"]));
  const { values, headers, title, rowNumbers, columnNumbers, missing } = value;
  const rows = values?.length, cols = values?.[0]?.length;
  check(
    Array.isArray(values) && rows && cols && rows <= 10000 && cols <= 1000 &&
      rows * cols <= 50000,
    "LIMIT_EXCEEDED",
  );
  const matrix = (data, type) =>
    Array.isArray(data) && data.length === rows &&
    data.every((row) =>
      Array.isArray(row) && row.length === cols && row.every((cell) => typeof cell === type)
    );
  const indices = (items, count) =>
    Array.isArray(items) && items.length === count &&
    items.every((n, i) => Number.isSafeInteger(n) && n > 0 && (!i || n > items[i - 1]));
  check(
    matrix(values, "string") && Number.isSafeInteger(headers) && headers >= 0 && headers <= rows &&
      typeof title === "string" && title.length <= 512 &&
      indices(rowNumbers, rows) && indices(columnNumbers, cols) &&
      matrix(missing, "boolean") &&
      missing.every((row, y) => row.every((absent, x) => !absent || values[y][x] === "")),
  );
  return value;
}
export async function snapshotDigest(snapshot) {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  check(bytes.length <= 2097152, "LIMIT_EXCEEDED");
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(".");
}
