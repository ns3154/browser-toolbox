// 工具页共享运行时：输入、输出、复制和下载都留在本地扩展页面内。
(function () {
  const MAX_RENDER_BYTES = 10 * 1024 * 1024;

  function byteLength(value) {
    return new TextEncoder().encode(String(value)).byteLength;
  }

  function inputError(key, fallback) {
    try {
      const message = globalThis.BrowserToolboxI18n?.message?.(key);
      if (typeof message === "string" && message.trim() && message !== key) {
        return new Error(message);
      }
    } catch (_) {
      // 旧版语言目录或尚未初始化的语言服务仍使用原有报错。
    }
    return new Error(fallback);
  }

  function assertInput(input, descriptor) {
    if (typeof input !== "string") {
      throw inputError("toolWorkbenchInputTextRequired", "工具输入必须是文本。");
    }
    if (byteLength(input) > Math.min(descriptor.maxInputBytes, MAX_RENDER_BYTES)) {
      throw inputError("toolWorkbenchInputLimit", "输入超过此工具的本地大小限制。");
    }
    return input;
  }

  // 读取文件时暂缓选区回填。编辑、换文件或退出会立即唤醒等待者，迟到的读取不得写入。
  function createFileRead() {
    let pending = null, release;
    function finish(request = pending) {
      if (!pending || pending !== request) return;
      pending = null;
      release();
      release = null;
    }
    return {
      start() {
        finish();
        pending = new Promise((resolve) => release = resolve);
        return pending;
      },
      get pending() {
        return pending;
      },
      finish,
    };
  }

  async function copyText(value, { signal } = {}) {
    if (signal?.aborted) return false;
    const text = String(value);
    try {
      await navigator.clipboard.writeText(text);
      return !signal?.aborted;
    } catch (_) {
      // 选区授权撤销后，不再把迟到的失败转成第二次复制。
      if (signal?.aborted) return false;
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.setAttribute("aria-hidden", "true");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.append(textarea);
      textarea.select();
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch (_) {
        copied = false;
      }
      textarea.remove();
      return copied;
    }
  }

  function downloadText(value, filename, mime = "text/plain;charset=utf-8") {
    downloadBytes(String(value), filename, mime);
  }

  function downloadBytes(value, filename, mime = "application/octet-stream") {
    const blob = new Blob([value], { type: mime });
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
    // 点击返回时浏览器可能还未读取 Blob，给下载留出接管时间。
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function randomBytes(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
  }

  globalThis.BrowserToolboxToolRuntime = Object.freeze({
    MAX_RENDER_BYTES,
    byteLength,
    assertInput,
    createFileRead,
    copyText,
    downloadText,
    downloadBytes,
    randomBytes,
  });
})();
