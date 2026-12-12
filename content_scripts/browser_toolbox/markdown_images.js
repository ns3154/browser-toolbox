// SPDX-License-Identifier: GPL-3.0-or-later
// 仅对本次已读取且仍属于原文档的图片生成可读的静态副本。
(function () {
  if (globalThis.BrowserToolboxMarkdownImages) return;
  const MAX_PIXELS = 4000000, MAX_BYTES = 4 * 1024 * 1024, CHUNK = 64 * 1024;
  const failure = (code) => Object.assign(new Error(code), { code });
  async function capture({ captureId, assetId, expectedDocumentMarker } = {}) {
    const reader = globalThis.BrowserToolboxMarkdownReader;
    if (!reader || typeof captureId !== "string" || !Number.isSafeInteger(assetId) || assetId < 1) {
      throw failure("IMAGE_UNAVAILABLE");
    }
    const image = reader.imageElement({ captureId, assetId, expectedDocumentMarker });
    const width = image.naturalWidth, height = image.naturalHeight;
    if (width * height > MAX_PIXELS) throw failure("LIMIT_EXCEEDED");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw failure("IMAGE_UNAVAILABLE");
    let blob;
    try {
      context.drawImage(image, 0, 0);
      blob = await new Promise((resolve, reject) => {
        try {
          canvas.toBlob(resolve, "image/png");
        } catch (error) {
          reject(error);
        }
      });
    } catch (error) {
      if (error?.name === "SecurityError") {
        if (reader.imageElement({ captureId, assetId, expectedDocumentMarker }) !== image) {
          throw failure("SOURCE_CHANGED");
        }
        throw failure("IMAGE_CROSS_ORIGIN");
      }
      throw failure("IMAGE_UNAVAILABLE");
    }
    if (!blob || blob.type !== "image/png") throw failure("IMAGE_UNAVAILABLE");
    if (blob.size > MAX_BYTES) throw failure("LIMIT_EXCEEDED");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      let binary = "";
      for (const byte of bytes.subarray(offset, offset + CHUNK)) {
        binary += String.fromCharCode(byte);
      }
      chunks.push(btoa(binary));
    }
    if (
      reader.imageElement({ captureId, assetId, expectedDocumentMarker }) !== image ||
      image.naturalWidth !== width || image.naturalHeight !== height
    ) throw failure("SOURCE_CHANGED");
    return { mime: "image/png", width, height, chunks, static: true };
  }
  globalThis.BrowserToolboxMarkdownImages = Object.freeze({ capture });
})();
