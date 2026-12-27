// SPDX-License-Identifier: GPL-3.0-or-later
import qrcodegen from "../../vendor/qr/qrcodegen.js";
import jsQR from "../../vendor/qr/jsqr.js";
import { SCAN_SIDE } from "./qr_image.js";
import { qrBytes, QrError } from "./qr_tool.js";

export function generateQr(text) {
  const { QrCode, QrSegment } = qrcodegen;
  const bytes = qrBytes(text);
  const code = QrCode.encodeSegments(
    [QrSegment.makeEci(26), QrSegment.makeBytes(bytes)],
    QrCode.Ecc.MEDIUM,
  );
  // 四周各留四个白色模块。按模块整数倍生成真实像素，预览和导出共用同一张图。
  const margin = 4;
  const modules = code.size + 2 * margin;
  const scale = Math.ceil(768 / modules);
  const width = modules * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < code.size; y++) {
    const row = (margin + y) * scale * width * 4;
    for (let x = 0; x < code.size; x++) {
      if (!code.getModule(x, y)) continue;
      const start = row + (margin + x) * scale * 4;
      for (let i = start; i < start + scale * 4; i += 4) {
        pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
      }
    }
    for (let i = 1; i < scale; i++) {
      pixels.copyWithin(row + i * width * 4, row, row + width * 4);
    }
  }
  return { pixels, width, height: width };
}

export function decodeQr({ pixels, width, height }) {
  if (
    !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
    !(pixels instanceof Uint8ClampedArray) || pixels.length !== width * height * 4
  ) throw new QrError("toolQrInvalidImage");
  if (width > SCAN_SIDE || height > SCAN_SIDE) throw new QrError("toolQrImageLimit");
  const code = jsQR(pixels, width, height, { inversionAttempts: "attemptBoth" });
  if (!code) throw new QrError("toolQrNotFound");
  // jsQR 遇到无效 UTF-8 字节段会返回空串。拒绝把缺了一段的结果显示成完整网址。
  if (
    !code.data ||
    code.chunks.some((segment) =>
      (segment.type === "byte" && segment.bytes.length && !segment.text) ||
      (segment.type === "eci" && segment.assignmentNumber !== 26)
    )
  ) throw new QrError("toolQrNotText");
  return code.data;
}
