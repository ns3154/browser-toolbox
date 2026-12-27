// SPDX-License-Identifier: GPL-3.0-or-later
import { checkImageFile, MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE, QrError } from "./qr_tool.js";

export const SCAN_SIDE = 1600;

function dimensions(type, width, height) {
  if (!width || !height) throw new QrError("toolQrInvalidImage");
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || width * height > MAX_IMAGE_PIXELS) {
    throw new QrError("toolQrImageLimit");
  }
  return { type, width, height };
}

// 只复核固定长度的 IHDR 和 IEND。CRC 覆盖块名和内容，压缩数据仍由原生解码器验证。
function validPngBoundaryCrc(view, start, end) {
  let crc = 0xFFFFFFFF;
  for (let i = start + 4; i < end - 4; i++) {
    crc ^= view.getUint8(i);
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return ((crc ^ 0xFFFFFFFF) >>> 0) === view.getUint32(end - 4);
}

function pngSize(view) {
  if (view.byteLength < 33 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) {
    throw new QrError("toolQrInvalidImage");
  }
  const size = dimensions("image/png", view.getUint32(16), view.getUint32(20));
  if (!validPngBoundaryCrc(view, 8, 33)) throw new QrError("toolQrInvalidImage");
  let hasData = false;
  // 块长不含长度、块名和 CRC。先扣除这 12 字节，空块也必须向前推进。
  for (let i = 33; i + 12 <= view.byteLength;) {
    const length = view.getUint32(i);
    if (length > view.byteLength - i - 12) break;
    const end = i + 12 + length;
    const chunk = view.getUint32(i + 4);
    if (chunk === 0x49484452) break; // IHDR 只能出现在首块
    if (chunk === 0x6163544C) throw new QrError("toolQrImageFormat"); // acTL
    if (chunk === 0x49444154 && length > 0) hasData = true; // IDAT
    if (chunk === 0x49454E44) { // IEND
      if (!hasData || length !== 0 || end !== view.byteLength) break;
      if (!validPngBoundaryCrc(view, i, end)) break;
      return size;
    }
    i = end;
  }
  throw new QrError("toolQrInvalidImage");
}

function jpegSize(view) {
  // 宽高在帧头中。按段长跳过 EXIF 等内容，避免将内嵌缩略图当作主图。
  let i = 2;
  while (i + 4 <= view.byteLength && view.getUint8(i) === 0xFF) {
    while (i < view.byteLength && view.getUint8(i) === 0xFF) i++;
    if (i + 3 > view.byteLength) break;
    const marker = view.getUint8(i++);
    if (marker === 0xDA || marker === 0xD9) break;
    const length = view.getUint16(i);
    if (length < 2 || i + length > view.byteLength) break;
    if (marker >= 0xC0 && marker <= 0xC2 && length >= 8) {
      return dimensions("image/jpeg", view.getUint16(i + 5), view.getUint16(i + 3));
    }
    i += length;
  }
  throw new QrError("toolQrInvalidImage");
}

function webpSize(view) {
  const type = "image/webp";
  if (view.getUint32(4, true) + 8 !== view.byteLength) throw new QrError("toolQrInvalidImage");
  let canvas;
  for (let i = 12; i + 8 <= view.byteLength;) {
    const chunk = view.getUint32(i);
    const length = view.getUint32(i + 4, true);
    i += 8;
    if (i + length > view.byteLength) break;
    if (chunk === 0x56503858 && length === 10) { // VP8X
      if (view.getUint8(i) & 2) throw new QrError("toolQrImageFormat");
      const u24 = (offset) => view.getUint16(offset, true) + view.getUint8(offset + 2) * 65536;
      canvas = dimensions(type, u24(i + 4) + 1, u24(i + 7) + 1);
    }
    let size;
    if (chunk === 0x5650384C && length >= 5 && view.getUint8(i) === 0x2F) { // VP8L
      const bits = view.getUint32(i + 1, true);
      size = dimensions(type, (bits & 0x3FFF) + 1, ((bits >>> 14) & 0x3FFF) + 1);
    } else if (chunk === 0x56503820 && length >= 10) { // VP8
      if ((view.getUint32(i + 2) & 0xFFFFFF) !== 0x9D012A) break;
      size = dimensions(
        type,
        view.getUint16(i + 6, true) & 0x3FFF,
        view.getUint16(i + 8, true) & 0x3FFF,
      );
    }
    if (size) {
      if (canvas && (size.width !== canvas.width || size.height !== canvas.height)) break;
      return size;
    }
    i += length + (length & 1);
  }
  throw new QrError("toolQrInvalidImage");
}

// 在分配原图像素之前核对真实格式和尺寸，不能只信文件后缀或 MIME。
export function imageSize(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 24) throw new QrError("toolQrInvalidImage");
  const signature = view.getUint32(0);
  if (signature === 0x89504E47 && view.getUint32(4) === 0x0D0A1A0A) return pngSize(view);
  if (view.getUint16(0) === 0xFFD8) return jpegSize(view);
  if (signature === 0x52494646 && view.getUint32(8) === 0x57454250) return webpSize(view);
  throw new QrError("toolQrImageFormat");
}

export async function readQrImage(file) {
  checkImageFile(file);
  let bitmap;
  try {
    const buffer = await file.arrayBuffer();
    const size = imageSize(buffer);
    if (file.type && size.type !== file.type) throw new QrError("toolQrImageFormat");
    bitmap = await createImageBitmap(new Blob([buffer], { type: size.type }));
    const source = dimensions(size.type, bitmap.width, bitmap.height);
    // 原生解码可能按 EXIF 方向交换宽高。
    if (
      !(source.width === size.width && source.height === size.height) &&
      !(source.width === size.height && source.height === size.width)
    ) throw new QrError("toolQrInvalidImage");
    const longest = Math.max(source.width, source.height);
    const scale = longest > SCAN_SIDE ? SCAN_SIDE / longest : Math.max(1, Math.ceil(192 / longest));
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const context = new OffscreenCanvas(width, height).getContext("2d", { alpha: false });
    if (!context) throw new QrError("toolQrFailed");
    // 透明底按白色处理。小图按整数倍放大，避免二维码的黑白边界变模糊。
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = scale < 1;
    context.drawImage(bitmap, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    return { pixels, width, height, source };
  } catch (error) {
    if (error instanceof QrError) throw error;
    throw new QrError("toolQrInvalidImage");
  } finally {
    bitmap?.close();
  }
}
