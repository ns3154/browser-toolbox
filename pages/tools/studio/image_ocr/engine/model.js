// SPDX-License-Identifier: GPL-3.0-or-later
import { BINS, BLOCKS } from "./features.js";
import { MODEL_DATA, MODEL_SHA256 } from "./model_data.js";

const START = 256 * BINS;
const STEP = BLOCKS + 5;
const HAN = START + 657 * STEP;

export async function loadModel(source = MODEL_DATA) {
  // 直接逐字节写入，避免先建立百万项的普通数组。
  const raw = atob(source);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (
    bytes.length !== HAN + 20992 * STEP ||
    Array.from(digest, (v) => v.toString(16).padStart(2, "0")).join("") !== MODEL_SHA256
  ) {
    throw new Error("OCR_UNAVAILABLE");
  }
  const table = new Float32Array(BLOCKS * 256);
  const centers = Float32Array.from(bytes.subarray(0, START), (v) => v / 255);
  // 每个网格只需比较 256 个中心，再按原型索引累加，避免展开全部汉字特征。
  return function match(vector, box, line, language) {
    for (let k = 0; k < BLOCKS; k++) {
      for (let i = 0; i < 256; i++) {
        let sum = 0;
        for (let b = 0; b < BINS; b++) {
          const d = vector[k * BINS + b] - centers[i * BINS + b];
          sum += d * d;
        }
        table[k * 256 + i] = sum;
      }
    }
    const aspect = Math.log(box.width / box.height);
    const relative = box.height / line.height;
    const bottom = (line.y + line.height - box.y - box.height) / line.height;
    const chinese = (language === "zh" || language === "mixed") &&
      (relative > .46 || box.width > line.height * .73) && box.width > line.height * .44;
    let best = Infinity, second = Infinity, label = 0;
    for (let j = START; j < (chinese ? bytes.length : HAN); j += STEP) {
      const cp = bytes[j] + 256 * bytes[j + 1];
      if (language === "en" && cp >= 0x3000) continue;
      if (
        language === "digits" && (cp < 48 || cp > 57) && !"+-.,%".includes(String.fromCharCode(cp))
      ) continue;
      const delta = aspect - (bytes[j + 2] - 128) / 40;
      let cost = (relative < .33 ? 28 : 9) * delta * delta;
      if (cost > second + 1.2) continue;
      const size = bytes[j + 3] / 192;
      const base = (bytes[j + 4] - 128) / 192;
      const scale = line.scale;
      cost += (language === "en" ? 52 : 16) * (relative - size * scale) ** 2 +
        14 * (bottom + base * scale - line.descent) ** 2;
      if (j >= HAN && language === "zh") cost -= 1.2;
      for (let k = 0; k < BLOCKS; k++) {
        cost += table[k * 256 + bytes[j + 5 + k]];
        if ((k & 15) === 15 && cost >= second) break;
      }
      if (cost < best) {
        if (cp !== label) second = best;
        best = cost;
        label = cp;
      } else if (cp !== label && cost < second) second = cost;
    }
    return {
      text: String.fromCharCode(label),
      box,
      cost: best,
      confidence: Math.min(1, Math.exp(-best / 22)) * (1 - .5 * Math.exp((best - second) / 2)),
    };
  };
}
