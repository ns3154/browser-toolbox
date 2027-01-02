// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { decodeQr, generateQr } from "../../../pages/tools/qr_codec.js";
import { imageSize, readQrImage, SCAN_SIDE } from "../../../pages/tools/qr_image.js";
import {
  MAX_IMAGE_BYTES,
  MAX_QR_BYTES,
  qrBytes,
  QrError,
  runQrWorker,
} from "../../../pages/tools/qr_tool.js";
import qrcodegen from "../../../vendor/qr/qrcodegen.js";
import jsQR from "../../../vendor/qr/jsqr.js";

function errorKey(messageKey) {
  return (error) => error instanceof QrError && error.messageKey === messageKey;
}

function fixture(size, dark) {
  const width = (size + 8) * 8;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      if (!dark((x >> 3) - 4, (y >> 3) - 4)) continue;
      const offset = 4 * (y * width + x);
      pixels.fill(0, offset, offset + 3);
    }
  }
  return { pixels, width, height: width };
}

Deno.test("二维码跨实现往返保留网址、中文、表情、换行、空格和 UTF-8 声明", () => {
  for (
    const text of [
      "https://example.invalid/路径?颜色=蓝&n=2#位置",
      " \uFEFF中文和𠮷 🛠️\r\nかな\nEspañol  ",
      "javascript:alert('只按文本显示')",
      "001122334455667788",
      "码".repeat(776) + "ab",
    ]
  ) {
    const image = generateQr(text);
    const { pixels, width, height } = image;
    assert.equal(width, height);
    const decoded = jsQR(pixels, width, height);
    assert.equal(decoded.data, text);
    assert.deepEqual(decoded.chunks[0], { type: "eci", assignmentNumber: 26 });
    assert.deepEqual(decoded.binaryData, [...new TextEncoder().encode(text)]);
    assert.equal(decodeQr(image), text);
    const scale = width / (decoded.version * 4 + 17 + 8);
    assert.ok(Number.isInteger(scale));
    assert.ok(pixels.subarray(0, width * 4 * 4 * scale).every((v) => v === 255));
  }
});

Deno.test("识别独立的 Core Image 中文样例，支持反色和旋转", () => {
  // 用 macOS CIQRCodeGenerator 将 UTF-8 原文以 M 级纠错生成，测试运行无需系统框架。
  const rows = [
    "000000000000000000000000000",
    "011111110111111110011111110",
    "010000010000011011010000010",
    "010111010010101110010111010",
    "010111010100011011010111010",
    "010111010101110011010111010",
    "010000010100111010010000010",
    "011111110101010101011111110",
    "000000000110000111000000000",
    "010001011100100100111110010",
    "010101000111101110000001000",
    "010010110010000000111100110",
    "000100100000100110100100000",
    "010010011101001111001101000",
    "011111100101010110001010010",
    "000111011111111101011000110",
    "000000101100101010011010110",
    "011100010000011001111101110",
    "000000000101001101000100000",
    "011111110110000001010111010",
    "010000010010010101000110100",
    "010111010100101111111100110",
    "010111010001010000000000110",
    "010111010011111111000101100",
    "010000010001101010000100100",
    "011111110100011000110101110",
    "000000000000000000000000000",
  ];
  const normal = fixture(rows.length, (x, y) => rows[y]?.[x] === "1");
  assert.equal(decodeQr(normal), "扫码测试 你好!");
  const rotated = fixture(rows.length, (x, y) => rows[x]?.[rows.length - 1 - y] === "1");
  for (let i = 0; i < rotated.pixels.length; i++) {
    if (i % 4 !== 3) rotated.pixels[i] = 255 - rotated.pixels[i];
  }
  assert.equal(decodeQr(rotated), "扫码测试 你好!");
});

Deno.test("二维码按 UTF-8 字节拒绝超限、空输入和孤立代理项，不能截断", () => {
  assert.equal(qrBytes("码".repeat(776) + "ab").length, MAX_QR_BYTES);
  for (const text of ["", undefined, "\uD800", "\uDC00"]) {
    assert.throws(() => generateQr(text), errorKey("toolInvalid"));
  }
  for (const text of ["a".repeat(MAX_QR_BYTES + 1), "码".repeat(777), "😀".repeat(583)]) {
    assert.throws(() => generateQr(text), errorKey("toolQrTextLimit"));
  }
});

Deno.test("拒绝含有不可读字节的混合二维码，避免只显示看似有效的前缀", () => {
  const { QrCode, QrSegment } = qrcodegen;
  const code = QrCode.encodeSegments([
    QrSegment.makeAlphanumeric("HTTPS://EXAMPLE.INVALID/"),
    QrSegment.makeBytes([0xFF, 0xFE]),
  ], QrCode.Ecc.MEDIUM);
  const image = fixture(code.size, (x, y) => code.getModule(x, y));
  assert.throws(() => decodeQr(image), errorKey("toolQrNotText"));
});

Deno.test("识别拒绝空白图、像素长度不匹配、异常尺寸和过大的扫描画布", () => {
  const image = fixture(21, () => false);
  assert.throws(() => decodeQr(image), errorKey("toolQrNotFound"));
  for (const width of [-1, 0, NaN, 1.5, image.width - 1]) {
    assert.throws(() => decodeQr({ ...image, width }), errorKey("toolQrInvalidImage"));
  }
  const width = SCAN_SIDE + 1;
  assert.throws(
    () => decodeQr({ width, height: 1, pixels: new Uint8ClampedArray(width * 4) }),
    errorKey("toolQrImageLimit"),
  );
});

async function toPng({ width, height, pixels }) {
  const canvas = new OffscreenCanvas(width, height);
  const bitmap = await createImageBitmap(new ImageData(pixels, width, height));
  canvas.getContext("bitmaprenderer").transferFromImageBitmap(bitmap);
  return canvas.convertToBlob({ type: "image/png" });
}

Deno.test("本地 Worker 返回真实二维码像素，导出 PNG 的尺寸及文件头可由系统解码", async () => {
  const text = "二维码本地生成🚲";
  const image = await runQrWorker({ mode: "generate", input: text }, new AbortController().signal);
  assert.equal(decodeQr(image), text);
  const blob = await toPng(image);
  const info = imageSize(await blob.arrayBuffer());
  assert.deepEqual(info, { width: image.width, height: image.height, type: "image/png" });
  const bitmap = await createImageBitmap(blob);
  assert.equal(bitmap.width, image.width);
  assert.equal(bitmap.height, image.height);
  bitmap.close();
});

Deno.test("PNG 末尾缺少 1 至 13 字节时，在调用原生解码器前拒绝", async () => {
  const png = await toPng(generateQr("截断尾块 🔎"));
  const buffer = await png.arrayBuffer();
  const invalid = errorKey("toolQrInvalidImage");
  const original = globalThis.createImageBitmap;
  let calls = 0;
  try {
    globalThis.createImageBitmap = () => {
      calls++;
      throw new Error("不完整的 PNG 不能进入原生解码");
    };
    // 依次截去部分或全部 IEND 校验字段、块名、长度，再截去前一块的最后一字节。
    for (let missing = 1; missing <= 13; missing++) {
      const truncated = buffer.slice(0, -missing);
      assert.throws(() => imageSize(truncated), invalid, `尾部缺少 ${missing} 字节`);
      await assert.rejects(readQrImage(new Blob([truncated], { type: "image/png" })), invalid);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.createImageBitmap = original;
  }
  const file = new File([buffer.slice(0, -4)], "合成.png", { type: "image/png" });
  await assert.rejects(
    runQrWorker({ mode: "decode", file }, new AbortController().signal),
    invalid,
  );
});

Deno.test("PNG 只允许一个首块和末块，块长受剩余字节限制，保留分块数据和辅助块", async () => {
  const png = await toPng(generateQr("完整图片"));
  const buffer = await png.arrayBuffer();
  const expected = imageSize(buffer);
  const header = buffer.slice(0, 33);
  const data = buffer.slice(33, -12);
  const end = buffer.slice(-12);
  const invalid = errorKey("toolQrInvalidImage");
  // 合成块都带正确的 CRC，单独检验块长和所在位置。tEXt 记录键 qr 和值 ok。
  const emptyData = Uint8Array.fromHex("000000004944415435af061e");
  const note = Uint8Array.fromHex("00000005744558747172006f6b9733cc29");
  const nonEmptyEnd = Uint8Array.fromHex("0000000149454e4400d11a4fe1");
  const valid = new Blob([header, emptyData, data, note, end], { type: "image/png" });
  assert.deepEqual(imageSize(await valid.arrayBuffer()), expected);
  const bitmap = await createImageBitmap(valid);
  bitmap.close();
  for (
    const parts of [
      [header, end],
      [header, emptyData, end],
      [header, header.slice(8), data, end],
      [header, data, end, end],
      [header, data, end, note],
      [header, data, nonEmptyEnd],
    ]
  ) {
    const bad = await new Blob(parts).arrayBuffer();
    assert.throws(() => imageSize(bad), invalid);
  }
  for (
    const [offset, value] of [
      [8, 12], // 首块长度
      [12, 0x49444154], // 首块不是 IHDR
      [29, 0], // 首块校验字段
      [33, 0xFFFFFFFF], // 中间块长度
      [33, buffer.byteLength - 33 - 12], // 中间块吞掉尾块，文件末尾仍有 IEND 字样
      [buffer.byteLength - 12, 0xFFFFFFFF], // 尾块长度
      [buffer.byteLength - 8, 0x49444154], // 缺少 IEND
      [buffer.byteLength - 4, 0], // 尾块校验字段
    ]
  ) {
    const bad = buffer.slice(0);
    new DataView(bad).setUint32(offset, value);
    assert.throws(() => imageSize(bad), invalid, `偏移 ${offset}`);
  }
});

Deno.test("图片预检区分截断、伪装、动画、过大尺寸和无效压缩数据", async () => {
  const png = await toPng(generateQr("本机图片"));
  const buffer = await png.arrayBuffer();
  const file = (bytes, type = "image/png") => new File([bytes], "test.png", { type });
  const invalid = errorKey("toolQrInvalidImage");
  const format = errorKey("toolQrImageFormat");
  await assert.rejects(readQrImage(file("")), invalid);
  await assert.rejects(readQrImage(file(buffer.slice(0, 31))), invalid);
  await assert.rejects(readQrImage(file(buffer, "image/jpeg")), format);
  await assert.rejects(readQrImage(file("<svg><image href='a'/></svg>")), format);
  await assert.rejects(readQrImage(file("<svg/>", "image/svg+xml")), format);
  await assert.rejects(
    readQrImage(file(new Uint8Array(MAX_IMAGE_BYTES + 1))),
    errorKey("toolFileTooLarge"),
  );
  const edited = (offset, value) => {
    const copy = buffer.slice(0);
    new DataView(copy).setUint32(offset, value);
    return file(copy);
  };
  await assert.rejects(readQrImage(edited(16, 0)), invalid);
  await assert.rejects(readQrImage(edited(16, 9000)), errorKey("toolQrImageLimit"));
  await assert.rejects(readQrImage(edited(37, 0x6163544C)), format);
  await assert.rejects(readQrImage(edited(41, 0xFFFFFFFF)), invalid);
  const large = buffer.slice(0);
  new DataView(large).setUint32(16, 5000);
  new DataView(large).setUint32(20, 5000);
  await assert.rejects(readQrImage(file(large)), errorKey("toolQrImageLimit"));
});

Deno.test("JPEG 跨过元数据读取主帧，WebP 核对扩展画布和实际位流", () => {
  const jpeg = Uint8Array.of(
    255,
    216,
    255,
    225,
    0,
    6,
    255,
    192,
    0,
    0,
    255,
    194,
    0,
    12,
    8,
    0,
    100,
    1,
    44,
    1,
    1,
    17,
    0,
    0,
  );
  assert.deepEqual(imageSize(jpeg.buffer), { type: "image/jpeg", width: 300, height: 100 });
  jpeg[5] = 50;
  assert.throws(() => imageSize(jpeg.buffer), errorKey("toolQrInvalidImage"));
  const webp = new DataView(new ArrayBuffer(44));
  webp.setUint32(0, 0x52494646); // RIFF
  webp.setUint32(4, 36, true);
  webp.setUint32(8, 0x57454250); // WEBP
  webp.setUint32(12, 0x56503858); // VP8X
  webp.setUint32(16, 10, true);
  webp.setUint8(24, 199);
  webp.setUint8(27, 99);
  webp.setUint32(30, 0x5650384C); // VP8L
  webp.setUint32(34, 5, true);
  webp.setUint8(38, 0x2F);
  webp.setUint32(39, (99 << 14) | 199, true);
  assert.deepEqual(imageSize(webp.buffer), { type: "image/webp", width: 200, height: 100 });
  webp.setUint8(24, 200);
  assert.throws(() => imageSize(webp.buffer), errorKey("toolQrInvalidImage"));
  webp.setUint8(20, 2);
  assert.throws(() => imageSize(webp.buffer), errorKey("toolQrImageFormat"));
});

Deno.test("本地 Worker 在撤销时取消，输入和异常图片只回报固定文案键", async () => {
  const controller = new AbortController();
  const request = { mode: "generate", input: "x".repeat(MAX_QR_BYTES) };
  const pending = runQrWorker(request, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(runQrWorker(request, controller.signal), { name: "AbortError" });
  const file = new File(["不是图片"], "私人名称.png", { type: "image/png" });
  await assert.rejects(
    runQrWorker({ mode: "decode", file }, new AbortController().signal),
    (error) => error.message === "toolQrInvalidImage" && errorKey("toolQrInvalidImage")(error),
  );
  await assert.rejects(
    runQrWorker({ ...request, input: request.input + "a" }, new AbortController().signal),
    errorKey("toolQrTextLimit"),
  );
});
