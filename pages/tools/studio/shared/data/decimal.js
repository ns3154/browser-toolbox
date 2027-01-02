// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic } from "../limits.js";

// 限制展开前的原文和展开后的位数，先检查指数，再做十进制移位。
export const DECIMAL_LIMITS = Object.freeze({ digits: 4096, exponent: 1024 });
function parse(text) {
  if (typeof text !== "string") throw diagnostic("INVALID_DECIMAL");
  if (text.length > DECIMAL_LIMITS.digits + 16) throw diagnostic("DECIMAL_LIMIT");
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw diagnostic("INVALID_DECIMAL");
  const [, sign, integer, fraction = "", exp = "0"] = match;
  const exponent = Number(exp);
  const scale = fraction.length - exponent;
  if (
    Math.abs(exponent) > DECIMAL_LIMITS.exponent ||
    integer.length + fraction.length + Math.max(0, -scale) > DECIMAL_LIMITS.digits ||
    scale >= DECIMAL_LIMITS.digits
  ) throw diagnostic("DECIMAL_LIMIT");
  return {
    n: BigInt((sign === "-" ? "-" : "") + integer + fraction) * 10n ** BigInt(Math.max(0, -scale)),
    scale: Math.max(0, scale),
  };
}
function render({ n, scale }) {
  if (n === 0n) return "0";
  const digits = (n < 0n ? -n : n).toString().padStart(scale + 1, "0");
  if (digits.length > DECIMAL_LIMITS.digits) throw diagnostic("DECIMAL_LIMIT");
  let end = digits.length;
  const point = end - scale;
  while (end > point && digits[end - 1] === "0") end--;
  return (n < 0n ? "-" : "") + digits.slice(0, point) +
    (end > point ? "." + digits.slice(point, end) : "");
}
function difference(b, a) {
  const left = parse(b), right = parse(a);
  const scale = Math.max(left.scale, right.scale);
  const units = ({ n, scale: s }) => n * 10n ** BigInt(scale - s);
  return { n: units(left) - units(right), scale };
}
export const normalizeDecimal = (text) => render(parse(text));
export const subtractDecimal = (b, a) => render(difference(b, a));
export function compareDecimal(a, b) {
  const { n } = difference(a, b);
  return n < 0n ? -1 : n > 0n ? 1 : 0;
}
export function withinTolerance(b, a, tolerance) {
  if (parse(tolerance).n < 0n) throw diagnostic("INVALID_DECIMAL");
  return compareDecimal(subtractDecimal(b, a).replace(/^-/, ""), tolerance) <= 0;
}
