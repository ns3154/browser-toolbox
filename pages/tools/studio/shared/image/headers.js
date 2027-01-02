// SPDX-License-Identifier: GPL-3.0-or-later
import { LIMITS } from "../limits.js";
import { dimensions, requireImage as check } from "./budget.js";

function tag(v, p, n = 4) {
  check(p + n <= v.byteLength);
  return String.fromCharCode(...new Uint8Array(v.buffer, p, n));
}
function exif(v, start, end, state) {
  if (end - start >= 6 && tag(v, start, 6) === "Exif\0\0") start += 6;
  check(start + 8 <= end);
  const order = tag(v, start, 2), le = order === "II";
  check((le || order === "MM") && v.getUint16(start + 2, le) === 42);
  const dir = start + v.getUint32(start + 4, le);
  check(dir >= start + 8 && dir + 2 <= end);
  const count = v.getUint16(dir, le);
  check(dir + 2 + count * 12 <= end);
  for (let i = 0; i < count; i++) {
    const p = dir + 2 + i * 12;
    if (v.getUint16(p, le) !== 274) continue;
    check(!state.orientation && v.getUint16(p + 2, le) === 3 && v.getUint32(p + 4, le) === 1);
    state.orientation = v.getUint16(p + 8, le);
    check(state.orientation >= 1 && state.orientation <= 8);
    state.patch = { start: p + 8, end: p + 10, bytes: le ? [1, 0] : [0, 1] };
  }
}
function png(v, state, merged) {
  check(v.byteLength >= 33 && v.getUint32(4) === 0x0d0a1a0a);
  let pixels = false;
  for (let p = 8; p + 12 <= v.byteLength;) {
    const n = v.getUint32(p), name = tag(v, p + 4), end = p + 12 + n;
    check(end <= v.byteLength);
    if (merged && p !== 8) {
      check(["IDAT", "IEND", "sRGB", "pHYs", "gAMA", "cHRM"].includes(name), "UNSUPPORTED_TYPE");
    }
    check(!["acTL", "fcTL", "fdAT"].includes(name), "ANIMATED_IMAGE");
    if (p === 8) {
      check(name === "IHDR" && n === 13);
      state.rawWidth = v.getUint32(16);
      state.rawHeight = v.getUint32(20);
      dimensions(state.rawWidth, state.rawHeight);
    } else if (name === "IDAT") pixels ||= n > 0;
    else if (name === "IEND") {
      check(n === 0 && pixels && end === v.byteLength);
      return;
    } else if (name === "eXIf") {
      exif(v, p + 8, end - 4, state);
      // 删除整个方向块，避免改写后校验和失效。
      if (state.orientation) state.patch = { start: p, end, bytes: [] };
    } else check(name !== "IHDR");
    p = end;
  }
  check(false);
}

function jpeg(v, state) {
  let p = 2;
  while (p < v.byteLength) {
    check(v.getUint8(p++) === 255);
    while (p < v.byteLength && v.getUint8(p) === 255) p++;
    check(p + 3 <= v.byteLength);
    const marker = v.getUint8(p++), n = v.getUint16(p), end = p + n;
    check(n >= 2 && end <= v.byteLength);
    if (marker === 0xda) {
      check(state.rawWidth && end < v.byteLength);
      return;
    }
    if (marker === 0xe1 && n >= 8 && tag(v, p + 2, 6) === "Exif\0\0") exif(v, p + 2, end, state);
    if (marker === 0xe2 && n >= 6) check(tag(v, p + 2) !== "MPF\0", "UNSUPPORTED_TYPE");
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      check([0xc0, 0xc1, 0xc2].includes(marker), "UNSUPPORTED_TYPE");
      check(n >= 8 && !state.rawWidth);
      state.rawHeight = v.getUint16(p + 3);
      state.rawWidth = v.getUint16(p + 5);
      dimensions(state.rawWidth, state.rawHeight);
    }
    p = end;
  }
  check(false);
}
function webp(v, state) {
  check(v.byteLength >= 20 && v.getUint32(4, true) + 8 === v.byteLength && tag(v, 8) === "WEBP");
  const u24 = (p) => v.getUint16(p, true) + 65536 * v.getUint8(p + 2);
  let extended = false, frame = false;
  for (let p = 12; p < v.byteLength;) {
    check(p + 8 <= v.byteLength);
    const name = tag(v, p), n = v.getUint32(p + 4, true), a = p + 8, end = a + n;
    check(end + (n % 2) <= v.byteLength);
    check(name !== "ANIM" && name !== "ANMF", "ANIMATED_IMAGE");
    if (name === "EXIF") exif(v, a, end, state);
    if (name === "VP8X") {
      check(p === 12 && n === 10);
      check(!(v.getUint8(a) & 2), "ANIMATED_IMAGE");
      state.rawWidth = 1 + u24(a + 4);
      state.rawHeight = 1 + u24(a + 7);
      dimensions(state.rawWidth, state.rawHeight);
      extended = true;
    }
    if (name === "VP8 " || name === "VP8L") {
      check(!frame);
      frame = true;
      let w, h;
      if (name === "VP8 ") {
        check(n >= 10 && u24(a + 3) === 0x2a019d);
        w = v.getUint16(a + 6, true) & 16383;
        h = v.getUint16(a + 8, true) & 16383;
      } else {
        check(n >= 5 && v.getUint8(a) === 47);
        const bits = v.getUint32(a + 1, true);
        w = 1 + (bits & 16383);
        h = 1 + ((bits >>> 14) & 16383);
      }
      dimensions(w, h);
      check(!extended || (state.rawWidth === w && state.rawHeight === h));
      state.rawWidth = w;
      state.rawHeight = h;
    }
    p = end + (n % 2);
  }
  check(frame);
}

export async function imageSource(blob, merged = false) {
  check(blob instanceof Blob && blob.size >= 4);
  check(blob.size <= LIMITS.imageBytes, "LIMIT_EXCEEDED");
  const v = new DataView(await blob.arrayBuffer());
  const state = {};
  if (v.getUint32(0) === 0x89504e47) {
    state.type = "image/png";
    png(v, state, merged);
  } else if (v.getUint16(0) === 0xffd8) {
    state.type = "image/jpeg";
    jpeg(v, state);
  } else if (tag(v, 0) === "RIFF") {
    state.type = "image/webp";
    webp(v, state);
  } else check(false, "UNSUPPORTED_TYPE");
  const { rawWidth, rawHeight, type, orientation = 1, patch } = state;
  const [width, height] = orientation >= 5 ? [rawHeight, rawWidth] : [rawWidth, rawHeight];
  // 统一先解出存储顺序，再由画布应用一次方向。文件扩展名和声明类型不参与解码。
  const source = patch
    ? new Blob([blob.slice(0, patch.start), new Uint8Array(patch.bytes), blob.slice(patch.end)], {
      type,
    })
    : blob.slice(0, blob.size, type);
  return { source, info: { type, rawWidth, rawHeight, width, height, orientation } };
}
export async function inspectImage(blob) {
  return (await imageSource(blob)).info;
}
