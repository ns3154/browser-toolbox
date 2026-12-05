// SPDX-License-Identifier: GPL-3.0-or-later
// 顶层原始文档美化器按需引导脚本：普通 HTML 网页立即退出，不加载完整解析器与样式。
(function () {
  if (globalThis.__browserToolboxDocumentFormatterRequested) return;
  if (globalThis.BrowserToolboxDocumentFormatterController) return;
  try {
    if (globalThis.top !== globalThis) return;
  } catch (_) {
    return;
  }
  const mime = String(document.contentType || "").split(";", 1)[0].trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml") return;
  const knownMimes = new Set([
    "application/json",
    "text/json",
    "application/xml",
    "text/xml",
    "text/css",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "application/ecmascript",
    "text/ecmascript",
    "application/x-ecmascript",
    "text/x-java-source",
    "text/x-java",
  ]);
  const knownExtensions = new Set(["json", "xml", "xhtml", "css", "js", "mjs", "cjs", "java"]);
  let matched = knownMimes.has(mime) ||
    /^application\/[^;]+\+(?:json|xml)$/.test(mime);
  if (!matched && (!mime || mime === "text/plain")) {
    try {
      const pathname = new URL(location.href || "").pathname;
      const ext = pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() || "";
      matched = knownExtensions.has(ext);
    } catch (_) {
      matched = false;
    }
  }
  if (!matched) return;
  globalThis.__browserToolboxDocumentFormatterRequested = true;
  // 若后台 Service Worker 正在冷启或重载导致首次消息失败，最多短延迟重试一次，避免原始文档漏格式化。
  const requestLoad = (attempt) => {
    if (globalThis.BrowserToolboxDocumentFormatterController) return;
    const retry = () => {
      if (attempt < 1) {
        globalThis.setTimeout(() => requestLoad(attempt + 1), 150);
      } else {
        globalThis.__browserToolboxDocumentFormatterRequested = false;
      }
    };
    try {
      const pending = chrome.runtime.sendMessage({
        handler: "browserToolbox.loadDocumentFormatter",
      });
      if (pending && typeof pending.then === "function") {
        pending.then((reply) => {
          if (reply && reply.ok === false) retry();
        }, retry);
      }
    } catch (_) {
      retry();
    }
  };
  requestLoad(0);
})();
