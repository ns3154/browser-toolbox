// SPDX-License-Identifier: GPL-3.0-or-later
import { buildArchive } from "./archive.js";

self.onmessage = ({ data }) => {
  if (!data || data.type !== "BUILD" || !Number.isSafeInteger(data.requestId)) return;
  try {
    const { chunks, manifest } = buildArchive(data.payload);
    // 相同底层缓冲区只转移一次，避免重复转移导致消息失败。
    const buffers = [...new Set(chunks.map((chunk) => chunk.buffer))];
    self.postMessage({ type: "BUILT", requestId: data.requestId, chunks, manifest }, buffers);
  } catch (error) {
    const code =
      /^(?:ZIP_ENTRIES|ZIP_PATH|ZIP_LIMIT|DOCUMENT_LIMIT|INVALID_DOCUMENT|INVALID_ASSET|TOTAL_LIMIT|MISSING_ENTRY)$/
          .test(error?.message || "")
        ? error.message
        : "ARCHIVE_FAILED";
    self.postMessage({ type: "FAILED", requestId: data.requestId, code });
  }
};
