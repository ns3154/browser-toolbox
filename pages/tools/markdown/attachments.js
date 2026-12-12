// SPDX-License-Identifier: GPL-3.0-or-later
// 按已交接的编号读取资源；ZIP 须确认，预览仅自动读取符合条件的原图。
import "../../../lib/browser_toolbox/tools/markdown_contract.js";

const { sensitiveKey, sensitiveRoute } = globalThis.BrowserToolboxMarkdownContract;
const MAX_ITEMS = 200;
const MAX_ITEM_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_STATIC_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
const FILE_TYPES = new Set(["application/pdf", "text/plain", "text/csv", "application/csv"]);
const ACCESS_TYPES = new Set(["public", "temporary", "page", "blocked"]);
const SIGNATURE_KEY =
  /^(?:signature|sig|x-amz-signature|x-goog-signature|x-amz-security-token|x-goog-credential|x-amz-credential|policy|key-pair-id)$/i;

export const attachmentLimits = Object.freeze({
  MAX_ITEMS,
  MAX_ITEM_BYTES,
  MAX_TOTAL_BYTES,
  MAX_STATIC_BYTES,
  TIMEOUT_MS,
});

// 不依赖 DNS 推测公网；浏览器和系统仍负责最终地址的网络阻断。
export function inspectAttachmentUrl(raw, access) {
  if (typeof raw !== "string" || raw.length > 8192 || /[\u0000-\u0020\u007f\\]/.test(raw)) {
    return null;
  }
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const labels = host.split(".");
  if (
    url.protocol !== "https:" || url.username || url.password || url.port ||
    !host || host.endsWith(".") || labels.length < 2 ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    /^\d+(?:\.\d+){3}$/.test(host) ||
    ["localhost", "local", "internal", "lan", "home", "home.arpa", "test", "invalid", "example"]
      .some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  ) return null;
  if (sensitiveRoute(url.pathname) || sensitiveRoute(url.hash)) return null;
  let signature = false;
  for (const [key] of url.searchParams) {
    if (SIGNATURE_KEY.test(key)) {
      if (access !== "temporary") return null;
      if (
        /^(?:x-amz-signature|x-goog-signature|signature|sig)$/i.test(key) &&
        url.searchParams.get(key)?.trim()
      ) signature = true;
    } else if (sensitiveKey(key)) return null;
  }
  const expires = [...url.searchParams.keys()].some((key) =>
    /^(?:x-amz-expires|x-goog-expires|expires|expiry)$/i.test(key) &&
    url.searchParams.get(key)?.trim()
  );
  if (access !== "public" && (access !== "temporary" || !signature || !expires)) return null;
  // 使用原始字节顺序和编码，不把签名参数序列化到结果中。
  const hash = raw.indexOf("#");
  return { host, origin: url.origin, requestUrl: hash < 0 ? raw : raw.slice(0, hash) };
}

function starts(bytes, signature) {
  return signature.every((value, index) => bytes[index] === value);
}

function pngComplete(bytes) {
  if (!starts(bytes, [137, 80, 78, 71, 13, 10, 26, 10]) || bytes.length < 57) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let header = false;
  let data = false;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    if (length > bytes.length - offset - 12) return false;
    const name = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (
      !header &&
      (name !== "IHDR" || length !== 13 || !view.getUint32(offset + 8) ||
        !view.getUint32(offset + 12))
    ) return false;
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(offset + 4, offset + 8 + length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    if (((crc ^ 0xffffffff) >>> 0) !== view.getUint32(offset + 8 + length)) return false;
    header = true;
    if (name === "IDAT") data = true;
    offset += length + 12;
    if (name === "IEND") return data && length === 0 && offset === bytes.length;
  }
  return false;
}

export function validateAttachmentBytes(bytes, contentType, kind) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_ITEM_BYTES) return null;
  const mime = String(contentType || "").split(";", 1)[0].trim().toLowerCase();
  if (kind === "image") {
    if (!IMAGE_TYPES.has(mime)) return null;
    const ascii = (start, length) => String.fromCharCode(...bytes.subarray(start, start + length));
    const valid = (mime === "image/png" && pngComplete(bytes)) ||
      (mime === "image/jpeg" && starts(bytes, [255, 216, 255]) && bytes.length >= 12 &&
        bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217) ||
      (mime === "image/gif" && ["GIF87a", "GIF89a"].includes(ascii(0, 6)) && bytes.length >= 14 &&
        bytes[bytes.length - 1] === 59 && (bytes[6] || bytes[7]) && (bytes[8] || bytes[9])) ||
      (mime === "image/webp" && bytes.length >= 20 && ascii(0, 4) === "RIFF" &&
        ascii(8, 4) === "WEBP" &&
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8 ===
          bytes.length) ||
      (mime === "image/avif" && bytes.length >= 24 && ascii(4, 4) === "ftyp" &&
        ["avif", "avis"].includes(ascii(8, 4)) &&
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0) <=
          bytes.length);
    return valid
      ? {
        mime,
        extension: {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/gif": "gif",
          "image/webp": "webp",
          "image/avif": "avif",
        }[mime],
      }
      : null;
  }
  if (kind !== "attachment" || !FILE_TYPES.has(mime)) return null;
  if (mime === "application/pdf") {
    const prefix = new TextDecoder("ascii").decode(bytes.subarray(0, 8));
    const tail = new TextDecoder("ascii").decode(bytes.subarray(Math.max(0, bytes.length - 1024)));
    return /^%PDF-[12]\.\d/.test(prefix) && /%%EOF\s*$/.test(tail)
      ? { mime, extension: "pdf" }
      : null;
  }
  let value;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (_) {
    return null;
  }
  if (
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) ||
    /<\s*(?:!doctype\s+html|html\b|script\b|svg\b)/i.test(value)
  ) return null;
  return {
    mime: mime === "application/csv" ? "text/csv" : mime,
    extension: mime === "text/plain" ? "txt" : "csv",
  };
}

function decodeBase64(value, maxBytes) {
  if (
    typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4 + 4 ||
    !/^[a-z0-9+/]*={0,2}$/i.test(value)
  ) throw new Error("INVALID_DATA");
  const binary = atob(value);
  if (!binary.length || binary.length > maxBytes) throw new Error("ITEM_LIMIT");
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function decodeDataImage(href) {
  const match = /^data:(image\/(?:png|jpeg|gif|webp|avif));base64,([a-z0-9+/=]+)$/i.exec(
    href || "",
  );
  if (!match) throw new Error("UNSUPPORTED_DATA");
  return {
    mime: match[1].toLowerCase(),
    bytes: decodeBase64(match[2], MAX_ITEM_BYTES),
    static: false,
  };
}

function decodePageImage(result) {
  if (
    !result || result.static !== true || result.mime !== "image/png" ||
    !Number.isInteger(result.width) || !Number.isInteger(result.height) ||
    result.width < 1 || result.height < 1 || result.width * result.height > 4000000 ||
    !Array.isArray(result.chunks) || result.chunks.length > 65
  ) throw new Error("STATIC_UNAVAILABLE");
  const chunks = result.chunks.map((chunk) => decodeBase64(chunk, 65536));
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (!length || length > MAX_STATIC_BYTES) throw new Error("ITEM_LIMIT");
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { mime: "image/png", bytes, static: true };
}

async function browserHasPermission(origin, signal) {
  const api = globalThis.browser || globalThis.chrome;
  if (!api?.permissions?.contains || signal.aborted) return false;
  // 权限接口不接收 signal。超时或关闭后放弃等待，迟到的授权不能触发下载。
  let onAbort;
  const canceled = new Promise((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const permission = api.permissions.contains({ origins: [`${origin}/*`] });
    return await Promise.race([permission, canceled]) === true;
  } catch (_) {
    return false;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function readResponse(response, reserve, signal) {
  if (
    !response || !response.ok || response.redirected || response.type === "opaque" ||
    !response.body?.getReader
  ) throw new Error(response?.status ? `HTTP_${response.status}` : "REQUEST_FAILED");
  const lengthText = response.headers.get("content-length");
  if (lengthText && /^\d+$/.test(lengthText) && Number(lengthText) > MAX_ITEM_BYTES) {
    throw new Error("ITEM_LIMIT");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      if (signal.aborted) throw new Error("CANCELED");
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error("REQUEST_FAILED");
      size += value.byteLength;
      if (size > MAX_ITEM_BYTES) throw new Error("ITEM_LIMIT");
      reserve(value.byteLength);
      chunks.push(value);
    }
    if (signal.aborted) throw new Error("CANCELED");
  } catch (error) {
    // 流的取消回调可能长期不结束；无需等待它才能中止请求并报告失败。
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, mime: response.headers.get("content-type") || "", static: false };
}

function isTrustedClick(event) {
  return typeof Event !== "undefined" && event instanceof Event && event.isTrusted === true &&
    event.type === "click";
}

function visibleLabel(value) {
  const label = String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  // 附件描述可能本身就是带签名的网址；此处不把地址或凭据展示在清单中。
  if (
    /(?:https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|cn)\/)/i.test(label) ||
    (label.includes("#/") && sensitiveRoute(label)) ||
    label.split(/[?&#;\s]/).some((part) => {
      const equal = part.indexOf("=");
      return equal > 0 &&
        (sensitiveKey(part.slice(0, equal)) || /^x-(?:amz|goog)-/i.test(part));
    })
  ) return "";
  return Array.from(label).slice(0, 120).join("");
}

function attachmentFileType(href, label) {
  let path = "";
  try {
    path = new URL(href).pathname;
  } catch (_) { /* 没有目标时只使用已裁剪标题。 */ }
  return /\.(pdf|txt|csv)$/i.exec(path)?.[1]?.toUpperCase() ||
    /\.(pdf|txt|csv)$/i.exec(label)?.[1]?.toUpperCase() || "";
}

/** docs 只能来自已经绑定工作台的快照和转换结果；不从 Markdown 或消息读取下载地址。 */
export function createAttachmentSession(docs, options = {}) {
  return createSession(docs, options, false);
}

export function createPreviewImageSession(doc, options = {}) {
  if (
    typeof options.readPageImage !== "function" || typeof options.shouldPreviewImage !== "function"
  ) {
    throw new Error("INVALID_PREVIEW_SOURCE");
  }
  return createSession([doc], options, true);
}

function createSession(
  docs,
  {
    readPageImage,
    onChange = () => {},
    onPreviewImage = () => {},
    onPreviewAttempt = () => {},
    shouldPreviewImage = () => false,
  } = {},
  previewMode,
) {
  if (!Array.isArray(docs) || !docs.length || docs.length > 20) throw new Error("DOCUMENT_LIMIT");
  const records = [];
  const usedDocIds = new Set();
  for (const doc of docs) {
    if (
      !doc || usedDocIds.has(doc.itemId) || !Array.isArray(doc.snapshot?.assets) ||
      !Array.isArray(doc.targets) || !Array.isArray(doc.result?.usedAssetIds)
    ) throw new Error("INVALID_DOCUMENT");
    usedDocIds.add(doc.itemId);
    const targets = new Map();
    for (const target of doc.targets) {
      if (!Number.isSafeInteger(target?.id) || target.id < 1 || targets.has(target.id)) {
        throw new Error("INVALID_TARGET");
      }
      targets.set(target.id, target);
    }
    const assets = new Map();
    for (const asset of doc.snapshot.assets) {
      if (!Number.isSafeInteger(asset?.id) || asset.id < 1 || assets.has(asset.id)) {
        throw new Error("INVALID_ASSET");
      }
      assets.set(asset.id, asset);
    }
    let sourceHost = "";
    try {
      sourceHost = new URL(doc.snapshot.source).hostname.toLowerCase();
    } catch (_) { /* 选区可以没有来源。 */ }
    const labels = new Map();
    if (Array.isArray(doc.result.parts)) {
      for (const part of doc.result.parts) {
        if (
          part && typeof part === "object" && part.type === "asset" && Number.isSafeInteger(part.id)
        ) {
          labels.set(part.id, (labels.get(part.id) || "") + String(part.label || ""));
        }
      }
    }
    const seen = new Set();
    for (const id of doc.result.usedAssetIds) {
      if (!Number.isSafeInteger(id) || seen.has(id)) continue;
      seen.add(id);
      const asset = assets.get(id);
      const target = targets.get(id);
      if (
        !asset || !["image", "attachment"].includes(asset.kind) || !ACCESS_TYPES.has(asset.access)
      ) throw new Error("INVALID_ASSET");
      if (previewMode && asset.kind !== "image") continue;
      const label = visibleLabel(labels.get(id) || asset.label);
      const fileType = asset.kind === "attachment" ? attachmentFileType(target?.href, label) : "";
      // 受限目标本来就可能没有交接；只列未保存，绝不从公开文本反推目标。
      if (!target) {
        const canUseStatic = asset.kind === "image" && typeof readPageImage === "function";
        records.push({
          itemId: doc.itemId,
          id,
          kind: asset.kind,
          label,
          fileType,
          access: asset.access,
          host: "",
          selected: previewMode && canUseStatic,
          allowed: canUseStatic,
          canUseStatic,
          state: canUseStatic ? "pending" : "missing",
          reason: canUseStatic ? "" : "BLOCKED",
          static: false,
          target: "",
          info: null,
          result: null,
        });
        if (records.length > MAX_ITEMS) throw new Error("ASSET_LIMIT");
        continue;
      }
      if (
        asset.kind !== target.kind || asset.access !== target.access ||
        typeof target.href !== "string"
      ) throw new Error("INVALID_TARGET");
      const urlInfo = inspectAttachmentUrl(target.href, asset.access);
      const pageAllowed = asset.access === "page" && asset.kind === "image" &&
        /^(?:data:|blob:)/i.test(target.href);
      const staticAllowed = asset.kind === "image" && target.loaded === true &&
        typeof readPageImage === "function";
      const allowed = Boolean(urlInfo || pageAllowed || staticAllowed);
      const previewInfo = previewMode && asset.access === "public" && target.loaded === true
        ? urlInfo
        : null;
      const selected = previewMode
        ? Boolean(target.loaded === true && (previewInfo || pageAllowed || staticAllowed))
        : Boolean(
          urlInfo && asset.access === "public" && asset.kind === "image" &&
            (target.loaded === true || sourceHost === urlInfo.host),
        );
      records.push({
        itemId: doc.itemId,
        id,
        kind: asset.kind,
        label,
        fileType,
        access: asset.access,
        host: urlInfo?.host || "",
        selected,
        allowed,
        canUseStatic: staticAllowed,
        state: allowed ? "pending" : "missing",
        reason: allowed ? "" : "BLOCKED",
        static: false,
        target: previewMode && asset.access !== "page" ? "" : target.href,
        info: previewMode ? previewInfo : urlInfo,
        result: null,
      });
      if (records.length > MAX_ITEMS) throw new Error("ASSET_LIMIT");
    }
  }
  let controller = null;
  let running = false;
  let destroyed = false;
  let generation = 0;
  let totalRead = 0;
  const successfulUrls = new Map();
  const failedUrls = new Map();

  const publicPlan = () =>
    records.map((
      {
        itemId,
        id,
        kind,
        label,
        fileType,
        access,
        host,
        selected,
        allowed,
        canUseStatic,
        state,
        reason,
        static: isStatic,
        result,
      },
    ) => ({
      itemId,
      id,
      kind,
      label,
      fileType,
      access,
      host,
      selected,
      allowed,
      canUseStatic,
      state,
      reason,
      static: isStatic,
      bytes: result?.bytes.byteLength || 0,
    }));
  const notify = () => {
    if (!destroyed) onChange(publicPlan(), { running });
  };
  const reserve = (count) => {
    totalRead += count;
    if (totalRead > MAX_TOTAL_BYTES) throw new Error("TOTAL_LIMIT");
  };
  const readStatic = (record, signal) =>
    Promise.race([
      readPageImage(record.itemId, record.id),
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("CANCELED")), { once: true })
      ),
    ]);
  function select(itemId, id, selected) {
    if (
      previewMode || destroyed || running ||
      records.some((record) =>
        record.state === "saved" || record.state === "canceled" ||
        (record.state === "missing" && record.reason !== "BLOCKED")
      )
    ) return false;
    const record = records.find((candidate) => candidate.itemId === itemId && candidate.id === id);
    if (!record?.allowed) return false;
    record.selected = selected === true;
    notify();
    return true;
  }
  function cancel() {
    generation++;
    controller?.abort();
    controller = null;
    running = false;
    for (const record of records) {
      if (record.selected && record.state === "pending") {
        record.state = "canceled";
        record.reason = "CANCELED";
      }
    }
    notify();
  }
  async function run(event, { retry = false } = {}) {
    if (previewMode || !isTrustedClick(event)) return false;
    return await runSelected({ retry });
  }
  async function startPreview() {
    if (!previewMode) return false;
    return await runSelected();
  }
  async function runSelected({ retry = false } = {}) {
    if (destroyed || running) return false;
    running = true;
    const current = ++generation;
    failedUrls.clear();
    // 一轮中复用已读取的网络响应，但每个资源仍须按自己的类型独立校验。
    const downloadedUrls = new Map();
    for (const record of records) {
      if (
        !record.selected || !record.allowed ||
        (retry && !["missing", "canceled"].includes(record.state)) ||
        (!retry && record.state !== "pending")
      ) continue;
      if (previewMode) {
        let allowed = false;
        try {
          allowed = shouldPreviewImage({ itemId: record.itemId, id: record.id }) === true;
        } catch (_) { /* 当前草稿无法核实时不读取。 */ }
        if (!allowed) continue;
      }
      record.state = "pending";
      record.reason = "";
      notify();
      controller = new AbortController();
      const thisController = controller;
      if (previewMode) {
        try {
          onPreviewAttempt({ itemId: record.itemId, id: record.id });
        } catch (_) { /* 记录失败不会扩大读取范围。 */ }
      }
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        thisController.abort();
      }, TIMEOUT_MS);
      let networkKey = null;
      try {
        let value;
        if (previewMode && record.canUseStatic && !record.target.startsWith("data:")) {
          try {
            value = decodePageImage(await readStatic(record, thisController.signal));
            reserve(value.bytes.byteLength);
          } catch (error) {
            if (error?.code !== "IMAGE_CROSS_ORIGIN" || !record.info) throw error;
          }
        }
        if (!value && record.info) {
          const key = record.info.requestUrl;
          value = successfulUrls.get(key) || downloadedUrls.get(key);
          if (!value) {
            const failure = failedUrls.get(key);
            if (failure) throw new Error(failure);
            networkKey = key;
            if (!(await browserHasPermission(record.info.origin, thisController.signal))) {
              throw new Error("NO_PERMISSION");
            }
            if (thisController.signal.aborted || current !== generation) {
              throw new Error("CANCELED");
            }
            // deno-fmt-ignore
            const response = await fetch(record.info.requestUrl, { method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", signal: thisController.signal });
            value = await readResponse(response, reserve, thisController.signal);
            downloadedUrls.set(key, value);
          }
        } else if (!value && record.target.startsWith("data:")) {
          value = decodeDataImage(record.target);
          reserve(value.bytes.byteLength);
        } else if (!value) {
          if (typeof readPageImage !== "function") throw new Error("STATIC_UNAVAILABLE");
          value = decodePageImage(await readStatic(record, thisController.signal));
          reserve(value.bytes.byteLength);
        }
        if (thisController.signal.aborted || current !== generation || destroyed) {
          throw new Error("CANCELED");
        }
        const checked = validateAttachmentBytes(value.bytes, value.mime, record.kind);
        if (!checked) throw new Error("TYPE_MISMATCH");
        const digest = await crypto.subtle.digest("SHA-256", value.bytes);
        if (thisController.signal.aborted || current !== generation || destroyed) {
          throw new Error("CANCELED");
        }
        // 页面画布仅代表当前元素，不能按 URL 共享给其他图片。
        if (record.info && !value.static) successfulUrls.set(record.info.requestUrl, value);
        const sha256 = Array.from(
          new Uint8Array(digest),
          (byte) => byte.toString(16).padStart(2, "0"),
        ).join("");
        record.result = {
          bytes: value.bytes,
          mime: checked.mime,
          extension: checked.extension,
          sha256,
        };
        record.static = value.static;
        record.state = "saved";
        if (previewMode) {
          try {
            onPreviewImage({
              itemId: record.itemId,
              id: record.id,
              bytes: value.bytes,
              mime: checked.mime,
            });
          } catch (_) { /* 预览更新失败不扩大读取范围。 */ }
        }
      } catch (error) {
        if (current !== generation || destroyed) break;
        const reason = thisController.signal.aborted
          ? (timedOut ? "TIMEOUT" : "CANCELED")
          : String(error?.message || "REQUEST_FAILED");
        record.state = reason === "CANCELED" ? "canceled" : "missing";
        record.reason =
          /^(?:HTTP_\d{3}|NO_PERMISSION|CANCELED|TIMEOUT|ITEM_LIMIT|TOTAL_LIMIT|TYPE_MISMATCH|INVALID_DATA|UNSUPPORTED_DATA|STATIC_UNAVAILABLE)$/
              .test(reason)
            ? reason
            : "REQUEST_FAILED";
        if (networkKey) {
          // 响应头或状态已拒绝时，正文可能仍在接收，保留失败原因后立即停止请求。
          if (!thisController.signal.aborted) thisController.abort();
          failedUrls.set(networkKey, record.reason);
        }
      } finally {
        clearTimeout(timeout);
        if (controller === thisController) controller = null;
        notify();
      }
    }
    if (current === generation && !destroyed) {
      running = false;
      notify();
    }
    return current === generation && !destroyed;
  }
  function results() {
    if (destroyed || running) throw new Error("SESSION_BUSY");
    return records.map(({ itemId, id, selected, state, reason, static: isStatic, result }) => ({
      itemId,
      id,
      state: !selected && state !== "missing" ? "excluded" : state,
      reason: !selected && state !== "missing" ? "" : reason,
      static: isStatic,
      ...(result || {}),
    }));
  }
  function destroy() {
    cancel();
    destroyed = true;
    for (const record of records) {
      record.target = "";
      record.info = null;
      record.result = null;
    }
    successfulUrls.clear();
    failedUrls.clear();
  }
  async function useStatic(event, itemId, id) {
    if (previewMode || !isTrustedClick(event) || destroyed || running) return false;
    const record = records.find((item) => item.itemId === itemId && item.id === id);
    if (
      !record || !record.selected || !record.canUseStatic ||
      !["missing", "canceled"].includes(record.state)
    ) return false;
    running = true;
    const current = ++generation;
    record.state = "pending";
    record.reason = "";
    controller = new AbortController();
    const thisController = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      thisController.abort();
    }, TIMEOUT_MS);
    notify();
    try {
      const value = decodePageImage(await readStatic(record, thisController.signal));
      if (thisController.signal.aborted || current !== generation || destroyed) {
        throw new Error("CANCELED");
      }
      reserve(value.bytes.byteLength);
      const checked = validateAttachmentBytes(value.bytes, value.mime, record.kind);
      if (!checked) throw new Error("TYPE_MISMATCH");
      const digest = await crypto.subtle.digest("SHA-256", value.bytes);
      if (thisController.signal.aborted || current !== generation || destroyed) {
        throw new Error("CANCELED");
      }
      record.result = {
        bytes: value.bytes,
        mime: checked.mime,
        extension: checked.extension,
        sha256: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
          .join(""),
      };
      record.static = true;
      record.state = "saved";
      record.reason = "";
    } catch (error) {
      if (current === generation && !destroyed) {
        const reason = timedOut
          ? "TIMEOUT"
          : thisController.signal.aborted
          ? "CANCELED"
          : String(error?.message || "STATIC_UNAVAILABLE");
        record.state = reason === "CANCELED" ? "canceled" : "missing";
        record.reason =
          /^(?:TIMEOUT|CANCELED|ITEM_LIMIT|TOTAL_LIMIT|TYPE_MISMATCH|INVALID_DATA|STATIC_UNAVAILABLE)$/
              .test(reason)
            ? reason
            : "STATIC_UNAVAILABLE";
      }
    } finally {
      clearTimeout(timeout);
      if (controller === thisController) controller = null;
      if (current === generation && !destroyed) {
        running = false;
        notify();
      }
    }
    return current === generation && !destroyed && record.state === "saved";
  }
  return Object.freeze({
    plan: publicPlan,
    select,
    run,
    startPreview,
    useStatic,
    cancel,
    results,
    destroy,
  });
}
