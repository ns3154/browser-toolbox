// SPDX-License-Identifier: GPL-3.0-or-later
import { renderParts } from "./serialize.js";

const encoder = new TextEncoder();
const MAX_ZIP = 96 * 1024 * 1024;
const MAX_DOCUMENTS = 20;
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const MAX_DOCUMENT_TOTAL = 16 * 1024 * 1024;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;

export function safeDocumentName(value) {
  let name = String(value || "").normalize("NFKC").replace(/[\u0000-\u001f\u007f/\\<>:"|?*]/g, "_")
    .trim().replace(/[. ]+$/g, "");
  name = Array.from(name).slice(0, 80).join("").replace(/[. ]+$/g, "");
  if (!name || name === "." || name === "..") name = "document";
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
  return name;
}

function validPath(path) {
  return typeof path === "string" && path.length <= 512 && !/[\u0000-\u001f\u007f\\]/.test(path) &&
    !path.startsWith("/") &&
    !path.split("/").some((part) => !part || part === "." || part === "..");
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function header(size, fields) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  for (const [offset, value, width] of fields) {
    if (width === 2) view.setUint16(offset, value, true);
    else view.setUint32(offset, value, true);
  }
  return bytes;
}

/** ZIP32 STORE：仅写内部生成的路径，不读取或解包外来归档。 */
export function writeZip(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 65535) {
    throw new Error("ZIP_ENTRIES");
  }
  const chunks = [];
  const central = [];
  const paths = new Set();
  let offset = 0;
  for (const entry of entries) {
    if (!validPath(entry.path) || paths.has(entry.path) || !(entry.bytes instanceof Uint8Array)) {
      throw new Error("ZIP_PATH");
    }
    paths.add(entry.path);
    const name = encoder.encode(entry.path);
    const bytes = entry.bytes;
    if (name.length > 65535 || bytes.length > 0xffffffff) throw new Error("ZIP_LIMIT");
    // 超限在计算 CRC 及写入任何大块之前拒绝。
    if (offset + 30 + name.length + bytes.length > MAX_ZIP) throw new Error("ZIP_LIMIT");
    const crc = crc32(bytes);
    const local = header(30, [
      [0, 0x04034b50, 4],
      [4, 20, 2],
      [6, 0x800, 2],
      [8, 0, 2],
      [10, 0, 2],
      [12, 33, 2],
      [14, crc, 4],
      [18, bytes.length, 4],
      [22, bytes.length, 4],
      [26, name.length, 2],
      [28, 0, 2],
    ]);
    const directory = header(46, [
      [0, 0x02014b50, 4],
      [4, 20, 2],
      [6, 20, 2],
      [8, 0x800, 2],
      [10, 0, 2],
      [12, 0, 2],
      [14, 33, 2],
      [16, crc, 4],
      [20, bytes.length, 4],
      [24, bytes.length, 4],
      [28, name.length, 2],
      [30, 0, 2],
      [32, 0, 2],
      [34, 0, 2],
      [36, 0, 2],
      [38, 0, 4],
      [42, offset, 4],
    ]);
    chunks.push(local, name, bytes);
    central.push(directory, name);
    offset += local.length + name.length + bytes.length;
    if (offset > MAX_ZIP || offset > 0xffffffff) throw new Error("ZIP_LIMIT");
  }
  const centralSize = central.reduce((total, chunk) => total + chunk.length, 0);
  const end = header(22, [
    [0, 0x06054b50, 4],
    [4, 0, 2],
    [6, 0, 2],
    [8, entries.length, 2],
    [10, entries.length, 2],
    [12, centralSize, 4],
    [16, offset, 4],
    [20, 0, 2],
  ]);
  if (offset + centralSize + end.length > MAX_ZIP) throw new Error("ZIP_LIMIT");
  return [...chunks, ...central, end];
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}

/** 只接收转换片段和已校验的附件字节；原始 URL 不进入 Worker 或清单。 */
export function buildArchive(
  { docs, results, mode = "separate", failedDocuments = 0, locale = "en" },
) {
  if (
    !Array.isArray(docs) || !docs.length || docs.length > MAX_DOCUMENTS ||
    !Array.isArray(results) ||
    !["separate", "merged"].includes(mode) || !Number.isSafeInteger(failedDocuments) ||
    failedDocuments < 0 || failedDocuments > MAX_DOCUMENTS
  ) throw new Error("DOCUMENT_LIMIT");
  const entries = [];
  const documents = [];
  const assets = [];
  const uniqueAssets = [];
  const byHash = new Map();
  const byDoc = new Map();
  let attachmentBytes = 0;
  for (const result of results) {
    if (!Number.isSafeInteger(result?.id) || result.id < 1) throw new Error("INVALID_ASSET");
    if (!byDoc.has(result.itemId)) byDoc.set(result.itemId, new Map());
    if (byDoc.get(result.itemId).has(result.id)) throw new Error("INVALID_ASSET");
    byDoc.get(result.itemId).set(result.id, result);
  }
  let complete = failedDocuments === 0;
  let totalDocumentBytes = 0;
  let nextAsset = 1;
  const merged = [];
  const seenDocs = new Set();
  for (let docIndex = 0; docIndex < docs.length; docIndex++) {
    const doc = docs[docIndex];
    if (
      !doc || seenDocs.has(doc.itemId) || !Array.isArray(doc.parts) ||
      !Array.isArray(doc.usedAssetIds)
    ) throw new Error("INVALID_DOCUMENT");
    const editedImages = doc.editedArchive?.images || 0;
    const editedHtml = doc.editedArchive?.html || 0;
    if (
      !Number.isSafeInteger(editedImages) || editedImages < 0 ||
      !Number.isSafeInteger(editedHtml) || editedHtml < 0
    ) throw new Error("INVALID_DOCUMENT");
    if (editedImages || editedHtml) complete = false;
    seenDocs.add(doc.itemId);
    const path = docs.length === 1
      ? `${safeDocumentName(doc.title)}.md`
      : mode === "merged"
      ? "merged.md"
      : `pages/${String(docIndex + 1).padStart(3, "0")}.md`;
    const rewrites = Object.create(null);
    const ids = new Set();
    for (const id of doc.usedAssetIds) {
      if (!Number.isSafeInteger(id) || id < 1 || ids.has(id)) throw new Error("INVALID_ASSET");
      ids.add(id);
      const result = byDoc.get(doc.itemId)?.get(id);
      let state = result?.state || "missing";
      let reason = "";
      let assetPath;
      if (state === "saved") {
        if (
          !(result.bytes instanceof Uint8Array) || !result.bytes.length ||
          result.bytes.length > 16 * 1024 * 1024 ||
          !/^[a-f0-9]{64}$/.test(result.sha256 || "") ||
          !/^(?:png|jpg|gif|webp|avif|pdf|txt|csv)$/.test(result.extension || "") ||
          typeof result.mime !== "string"
        ) throw new Error("INVALID_ASSET");
        let stored = (byHash.get(result.sha256) || []).find((entry) =>
          sameBytes(entry.bytes, result.bytes)
        );
        if (!stored) {
          attachmentBytes += result.bytes.length;
          if (attachmentBytes > MAX_ASSET_BYTES) throw new Error("TOTAL_LIMIT");
          const sequence = String(nextAsset++).padStart(4, "0");
          const prefix = result.mime.startsWith("image/") ? "img" : "file";
          stored = {
            path: `assets/${prefix}-${sequence}.${result.extension}`,
            bytes: result.bytes,
          };
          if (!byHash.has(result.sha256)) byHash.set(result.sha256, []);
          byHash.get(result.sha256).push(stored);
          uniqueAssets.push(stored);
        }
        assetPath = stored.path;
        rewrites[id] = {
          status: "saved",
          path: path.startsWith("pages/") ? `../${assetPath}` : `./${assetPath}`,
        };
        if (result.static) complete = false;
      } else if (state === "excluded") {
        rewrites[id] = { status: "excluded" };
      } else {
        state = state === "canceled" ? "canceled" : "missing";
        reason =
          /^(?:HTTP_\d{3}|NO_PERMISSION|CANCELED|TIMEOUT|ITEM_LIMIT|TOTAL_LIMIT|TYPE_MISMATCH|INVALID_DATA|UNSUPPORTED_DATA|STATIC_UNAVAILABLE|BLOCKED|REQUEST_FAILED)$/
              .test(result?.reason || "")
            ? result.reason
            : "NOT_SAVED";
        rewrites[id] = { status: "failed" };
        complete = false;
      }
      const manifestAsset = {
        document: docIndex + 1,
        id,
        state,
        ...(assetPath
          ? {
            path: assetPath,
            mime: result.mime,
            bytes: result.bytes.length,
            sha256: result.sha256,
            static: result.static === true,
          }
          : {}),
        ...(reason ? { reason } : {}),
      };
      assets.push(manifestAsset);
    }
    const markdown = renderParts(doc.parts, rewrites);
    if (typeof markdown !== "string") throw new Error("INVALID_DOCUMENT");
    const bytes = encoder.encode(markdown);
    if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error("DOCUMENT_LIMIT");
    totalDocumentBytes += bytes.length;
    if (totalDocumentBytes > MAX_DOCUMENT_TOTAL) throw new Error("DOCUMENT_LIMIT");
    documents.push({
      id: docIndex + 1,
      path,
      ...(editedImages ? { unarchivedImages: editedImages } : {}),
      ...(editedHtml ? { escapedHtml: editedHtml } : {}),
    });
    if (docs.length > 1 && mode === "merged") merged.push(markdown);
    else entries.push({ path, bytes });
  }
  if (merged.length) {
    entries.push({ path: "merged.md", bytes: encoder.encode(merged.join("\n\n---\n\n")) });
  }
  if (docs.length > 1 && mode === "separate") {
    const title =
      { en: "Documents", zh_CN: "文档", zh_TW: "文件", ja: "文書", es: "Documentos" }[locale] ||
      "Documents";
    const index = [
      `# ${title}`,
      "",
      ...documents.map((document) =>
        `- [${String(document.id).padStart(3, "0")}](./${document.path})`
      ),
      "",
    ].join("\n");
    entries.push({ path: "index.md", bytes: encoder.encode(index) });
  }
  entries.push(...uniqueAssets);
  const manifest = { version: 1, complete, documents, failedDocuments, assets };
  entries.push({
    path: "manifest.json",
    bytes: encoder.encode(JSON.stringify(manifest, null, 2) + "\n"),
  });
  const entryPaths = new Set(entries.map((entry) => entry.path));
  if (assets.some((asset) => asset.path && !entryPaths.has(asset.path))) {
    throw new Error("MISSING_ENTRY");
  }
  return { chunks: writeZip(entries), manifest };
}
