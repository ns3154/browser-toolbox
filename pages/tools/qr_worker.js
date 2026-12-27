// SPDX-License-Identifier: GPL-3.0-or-later
import { decodeQr, generateQr } from "./qr_codec.js";
import { readQrImage } from "./qr_image.js";
import { QrError } from "./qr_tool.js";

self.onmessage = async ({ data }) => {
  try {
    let result;
    if (data.mode === "generate") {
      result = generateQr(data.input);
    } else if (data.mode === "decode") {
      result = await readQrImage(data.file);
      result.text = decodeQr(result);
    } else {
      throw new QrError("toolInvalid");
    }
    self.postMessage({ result }, [result.pixels.buffer]);
  } catch (error) {
    // 仅传回固定文案键，文件名、原文、解码异常都不写入日志。
    self.postMessage({ error: error instanceof QrError ? error.messageKey : "toolQrFailed" });
  }
};
