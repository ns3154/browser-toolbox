// SPDX-License-Identifier: GPL-3.0-or-later
export function fromHex(hex) {
  if (!/^#[\da-f]{6}$/i.test(hex)) throw new TypeError();
  return [...hex.slice(1).match(/../g).map((v) => parseInt(v, 16)), 255];
}

const hexOf = (channels) =>
  "#" + channels.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
const decimal = (v) => Number(v.toFixed(4));
export function describe([r, g, b, a = 255], base = "#FFFFFF") {
  const raw = [r, g, b];
  const [red, green, blue] = raw.map((v) => v / 255);
  const top = Math.max(red, green, blue), low = Math.min(red, green, blue);
  const d = top - low, l = (top + low) / 2;
  const sector = !d
    ? 0
    : top === red
    ? (green - blue) / d
    : top === green
    ? 2 + (blue - red) / d
    : 4 + (red - green) / d;
  const hue = decimal((sector * 60 + 360) % 360) % 360;
  const saturation = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  const alpha = a === 255 ? "" : ", " + decimal(a / 255);
  const bg = fromHex(base);
  // 只在输出八位 HEX 时舍入，等级计算保留混合通道精度。
  const composite = raw.map((v, i) => (v * a + bg[i] * (255 - a)) / 255);
  const linear = composite.map((v) => v / 255).map((v) =>
    v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  );
  const lum = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  const ratio = 1.05 / (lum + 0.05);
  return {
    hex: hexOf(alpha ? [...raw, a] : raw),
    rgb: (alpha ? "rgba" : "rgb") + "(" + raw.join(", ") + alpha + ")",
    hsl: (alpha ? "hsla" : "hsl") + "(" + hue + ", " + decimal(100 * saturation) + "%, " +
      decimal(100 * l) + "%" + alpha + ")",
    composite: hexOf(composite.map(Math.round)),
    ratio,
    grade: ratio >= 7 ? "AAA" : ratio >= 4.5 ? "AA" : "Fail",
    ink: lum > 0.179 ? "#000" : "#fff",
  };
}
