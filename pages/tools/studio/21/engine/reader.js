// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "../../shared/limits.js";
import { describe } from "./features.js";
import { validateRegion } from "./index.js";

const CUT = 96;
function prepare({ width, height, data }) {
  const ink = new Uint8Array(width * height);
  const histogram = new Uint32Array(256);
  // 对大面积透明的图层按可见笔画选择底色，兼容白色字的透明贴图。
  let weight = 0, light = 0;
  for (let p = 0; p < data.length; p += 4) {
    const alpha = data[p + 3];
    weight += alpha;
    light += alpha * (data[p] + data[p + 1] + data[p + 2]);
  }
  const matte = weight < ink.length * 128 && light > weight * 3 * 128 ? 0 : 255;
  for (let i = 0; i < ink.length; i++) {
    const p = 4 * i;
    const gray = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) / 256;
    ink[i] = Math.round(matte + (gray - matte) * data[p + 3] / 255);
    histogram[ink[i]]++;
  }
  let background = 0;
  for (let i = 1; i < 256; i++) if (histogram[i] > histogram[background]) background = i;
  // 紧贴实心遮盖框选时，面积最大的颜色可能是前景。四边一致时用边框估计底色。
  const border = new Uint32Array(256);
  for (let x = 0; x < width; x++) {
    border[ink[x]]++;
    border[ink[ink.length - width + x]]++;
  }
  for (let y = 0; y < height; y++) {
    border[ink[y * width]]++;
    border[ink[(y + 1) * width - 1]]++;
  }
  const dominant = border.findIndex((n) => n >= 0.85 * 2 * (width + height));
  if (dominant >= 0) background = dominant;
  const sign = background > 127 ? -1 : 1;
  let range = 0, count = 0;
  for (let i = sign === 1 ? 255 : 0; i !== background; i -= sign) {
    count += histogram[i];
    if (count >= Math.max(3, ink.length * .0001)) {
      range = Math.abs(i - background);
      break;
    }
  }
  const rows = new Uint16Array(height);
  if (range >= 25) {
    for (let i = 0; i < ink.length; i++) {
      ink[i] = Math.max(0, Math.min(255, Math.round(sign * (ink[i] - background) * 255 / range)));
      if (ink[i] >= CUT) rows[Math.floor(i / width)]++;
    }
  }
  // 先移除宽实心色块和横线，防止遮盖条把相邻文本连成一个行带。
  for (const [a, b] of runs(rows)) {
    const h = b - a;
    for (
      const [x, end] of runs(
        ink.subarray((a + (h >> 1)) * width, (a + (h >> 1) + 1) * width).map((v) =>
          Number(v >= CUT)
        ),
      )
    ) {
      if (end - x < 3 * h) continue;
      for (let y = a; y < b; y++) {
        let filled = 0;
        for (let i = x; i < end; i++) if (ink[y * width + i] >= CUT) filled++;
        if (filled >= (end - x) * .91) {
          rows[y] -= filled;
          ink.fill(0, y * width + x, y * width + end);
        }
      }
    }
  }
  return { ink, rows };
}

function runs(values) {
  const result = [];
  let start = -1;
  for (let i = 0; i <= values.length; i++) {
    if (values[i] && start < 0) start = i;
    if (!values[i] && start >= 0) {
      result.push([start, i]);
      start = -1;
    }
  }
  return result;
}
function bands(rows) {
  const result = [];
  for (const [top, end] of runs(rows)) {
    const prev = result.at(-1);
    const h = end - top;
    if (
      prev && top - prev[1] <= Math.min(h, prev[1] - prev[0]) * .95 &&
      Math.min(h, prev[1] - prev[0]) < Math.max(h, prev[1] - prev[0]) * .32
    ) prev[1] = end;
    else result.push([top, end]);
  }
  return result.filter(([a, b]) => b - a >= 6);
}

function average(items) {
  return items.reduce((v, item) => v + item.confidence, 0) / Math.max(1, items.length);
}
// 同一行远隔的两栏可能使用不同字号。各自计算紧框与基线，再按横坐标拼接。
function readLine(ink, width, top, end, language, classify) {
  const columns = new Uint8Array(width);
  for (let y = top; y < end; y++) {
    for (let x = 0; x < width; x++) {
      if (ink[y * width + x] >= CUT) columns[x] = 1;
    }
  }
  const groups = [];
  for (const [a, b] of runs(columns)) {
    const prev = groups.at(-1);
    if (prev && a - prev[1] < 2 * (end - top)) prev[1] = b;
    else groups.push([a, b]);
  }
  const parts = [];
  for (const [a, b] of groups) {
    let low = end, high = top;
    for (let y = top; y < end; y++) {
      for (let x = a; x < b; x++) {
        if (ink[y * width + x] >= CUT) {
          low = Math.min(low, y);
          high = Math.max(high, y + 1);
          break;
        }
      }
    }
    if (high - low < 6) continue;
    const part = language === "en"
      ? upright(ink, width, low, high, a, b, classify)
      : readGroup(ink, width, low, high, language, classify, a, b);
    if (part) parts.push(part);
  }
  if (!parts.length) return;
  const symbols = parts.flatMap((part) => part.symbols);
  const x = symbols[0].box.x;
  const last = symbols.at(-1).box;
  return {
    text: parts.map((part) => part.text).join(" "),
    box: { x, y: top, width: last.x + last.width - x, height: end - top },
    symbols,
    confidence: average(symbols),
  };
}

// 英文斜体的竖笔会跨列。比较几种斜率下列投影的集中程度，只有显著改善才纠斜。
// 只重采样当前文字带。返回的字框要反向映射为选区内的轴对齐包围盒。
function upright(ink, width, top, end, left, limit, classify) {
  const height = end - top;
  const padding = Math.ceil(height * .32) + 1;
  const stride = limit - left + padding * 2;
  const projection = new Float64Array(stride);
  let best = 0, slope = 0;
  for (const angle of [0, .12, .16, .2, .24, .28, .32]) {
    projection.fill(0);
    for (let y = top; y < end; y++) {
      const shift = angle * (y - top - height / 2);
      const offset = Math.floor(shift);
      const fraction = shift - offset;
      for (let x = left; x < limit; x++) {
        const v = ink[y * width + x];
        const i = x - left + padding + offset;
        projection[i] += v * (1 - fraction);
        projection[i + 1] += v * fraction;
      }
    }
    let score = 0;
    for (const v of projection) score += v * v;
    if (!angle) best = score * 1.018;
    else if (score > best) {
      best = score;
      slope = angle;
    }
  }
  if (!slope) return readGroup(ink, width, top, end, "en", classify, left, limit);
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const shift = slope * (y - height / 2);
    for (let x = 0; x < stride; x++) {
      const u = x - padding - shift + left;
      const i = Math.floor(u);
      const row = (y + top) * width;
      const a = i >= left && i < limit ? ink[row + i] : 0;
      const b = i + 1 >= left && i + 1 < limit ? ink[row + i + 1] : 0;
      pixels[y * stride + x] = Math.round(a + (b - a) * (u - i));
    }
  }
  const part = readGroup(pixels, stride, 0, height, "en", classify, 0, stride);
  if (!part) return;
  for (const { box } of part.symbols) {
    const origin = box.x - padding + left - slope * (box.y - height / 2);
    const x = Math.max(left, Math.floor(origin - slope * (box.height - 1)));
    box.width = Math.min(limit, Math.ceil(origin + box.width)) - x;
    box.x = x;
    box.y += top;
  }
  return part;
}

function readGroup(ink, width, top, end, language, classify, left, limit) {
  const height = end - top;
  const counts = new Uint16Array(width);
  const first = new Uint16Array(width).fill(end), last = new Uint16Array(width);
  for (let y = top; y < end; y++) {
    for (let x = left; x < limit; x++) {
      if (ink[y * width + x] < CUT) continue;
      counts[x]++;
      first[x] = Math.min(first[x], y);
      last[x] = y + 1;
    }
  }
  const pieces = [];
  const english = language === "en";
  const seam = new Float32Array(width);
  // 连写或贴合的英文字母可能没有空白列。沿相邻列的墨迹交集找局部谷底，
  // 保留为可选切口，后续由整段匹配代价决定是否真切开。
  if (english) {
    for (let i = left + 1; i < limit; i++) {
      for (let y = top; y < end; y++) {
        const j = y * width + i;
        seam[i] += Math.min(ink[j], ink[j - 1]) / 255;
      }
    }
  }
  const hasHan = language === "zh" || language === "mixed";
  for (const [a, b] of runs(counts)) {
    if (b - a > height * 2 && counts.slice(a, b).every((n) => n >= height * .87)) continue;
    let l = a;
    if (english && b - a > height * .53) {
      const margin = Math.max(1, Math.round(height * .12));
      for (let i = a + margin; i <= b - margin; i++) {
        if (
          i - l < margin || seam[i] > height * .23 || seam[i] > seam[i - 1] || seam[i] > seam[i + 1]
        ) continue;
        if (seam[i] === seam[i + 1] && counts[i] > counts[i - 1]) continue;
        pieces.push([l, i]);
        l = i;
      }
    }
    while (b - l > height * (hasHan ? 1.17 : 1.12)) {
      let cut = l + 1, score = Infinity;
      const target = hasHan ? 1.07 : .66;
      for (
        let i = l + Math.ceil(height * .33);
        i < Math.min(l + height * 1.25, b - height * .16);
        i++
      ) {
        const s = counts[i] + counts[i - 1] + height * .72 * Math.abs((i - l) / height - target);
        if (s < score) {
          score = s;
          cut = i;
        }
      }
      pieces.push([l, cut]);
      l = cut;
    }
    if (language === "digits" && b - l > height * .79) {
      for (let i = l + Math.ceil(height * .23); i < b - height * .2; i++) {
        if (counts[i] <= height * .05 && counts[i - 1] + counts[i + 1] <= height * .28) {
          pieces.push([l, i]);
          l = i;
          break;
        }
      }
    }
    pieces.push([l, b]);
  }
  if (!pieces.length) return;
  const bottoms = pieces.map(([a, b]) => Math.max(...last.subarray(a, b))).sort((a, b) => a - b);
  const descent = (end - bottoms[Math.floor(bottoms.length / 2)]) / height;
  const line = { y: top, height, scale: hasHan ? 1.1 : (1 - descent) * 1.35, descent };
  // 多个分离的偏旁可组成同一个字，比较相邻切法的整行代价。
  const path = [{ cost: 0 }];
  for (let i = 0; i < pieces.length; i++) {
    const x = pieces[i][0];
    let y = end, bottom = top;
    for (let j = i; j < Math.min(pieces.length, i + (english ? 8 : hasHan ? 5 : 1)); j++) {
      const right = pieces[j][1];
      if (english && j > i && pieces[j][0] !== pieces[j - 1][1]) break;
      if (j > i && (right - x > height * 1.22 || pieces[j][0] - pieces[j - 1][1] > height * .21)) {
        break;
      }
      for (let u = pieces[j][0]; u < right; u++) {
        y = Math.min(y, first[u]);
        bottom = Math.max(bottom, last[u]);
      }
      const box = { x, y, width: right - x, height: bottom - y };
      const symbol = classify(describe(ink, width, box), box, line, language);
      const cost = path[i].cost +
        (english
          ? symbol.cost * box.width / height +
            (i && pieces[i - 1][1] === x ? 1.1 + seam[x] * 9 / height : 0)
          : symbol.cost + 2.5 + (j - i) * 3.5 +
            (j > i && right - x > height * 1.09 ? 9 : 0));
      if (!path[j + 1] || path[j + 1].cost > cost) path[j + 1] = { cost, symbol, prev: i };
    }
  }
  const symbols = [];
  for (let i = pieces.length; i > 0; i = path[i].prev) {
    const { text, box, confidence, cost } = path[i].symbol;
    if (cost < 29) symbols.push({ text, box, confidence });
  }
  if (!symbols.length) return;
  symbols.reverse();
  // 等宽英文内的留白可能比比例字体更宽，结合行内常见字距判断词界。
  let space = height * (language === "digits" ? .45 : language === "zh" ? .36 : .27);
  if (english && symbols.length >= 5) {
    const gaps = symbols.slice(1).map(({ box }, i) =>
      box.x - symbols[i].box.x - symbols[i].box.width
    ).sort((a, b) => a - b);
    space = Math.max(height * .22, gaps[Math.floor(gaps.length / 2)] + height * .14);
  }
  let text = "", right = 0;
  for (const symbol of symbols) {
    const { box } = symbol;
    if (text && box.x - right > space) text += " ";
    text += symbol.text;
    right = box.x + box.width;
  }
  return { text, symbols };
}

export function readPixels(region, match, progress = () => {}) {
  const { width, language } = region;
  validateRegion(region, language);
  const { ink, rows } = prepare(region);
  const ranges = bands(rows);
  const lines = [];
  let work = 0, previous = 0;
  function classify(...args) {
    if (++work > LIMITS.listItems) throw diagnostic("LIMIT_EXCEEDED");
    return match(...args);
  }
  progress(0);
  for (let i = 0; i < ranges.length; i++) {
    const line = readLine(ink, width, ...ranges[i], language, classify);
    if (line) lines.push(line);
    const percent = Math.floor((i + 1) * 100 / ranges.length);
    if (percent > previous) progress(percent);
    previous = percent;
  }
  return { text: lines.map((l) => l.text).join("\n"), lines, confidence: average(lines) };
}
