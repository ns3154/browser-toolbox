// SPDX-License-Identifier: GPL-3.0-or-later
import { renderParts } from "./serialize.js";
import "../../../lib/browser_toolbox/tools/zip.js";

export const { writeZip } = globalThis.BrowserToolboxZip;

const encoder = new TextEncoder();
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
