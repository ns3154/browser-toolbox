// SPDX-License-Identifier: GPL-3.0-or-later
// 由工具栏或已确认的网页动作按需注入。第二次打开先清理上一面板，不能在普通页面常驻监听。
(function () {
  if (globalThis.BrowserToolboxPageActions) return;
  let active = null;
  const styles = `
    /* 固定定位的百分比会扣除网页自身的滚动条，窄屏仍保留两侧和底部间距。 */
    :host { all: initial !important; display:flex !important; position:fixed !important;
      flex-direction:column !important;
      inset:12px 12px auto auto !important; z-index:2147483647 !important;
      width:min(var(--bt-panel-width), calc(100% - 24px)) !important;
      max-height:calc(100% - 24px) !important; overflow:visible !important;
      direction:ltr !important; writing-mode:horizontal-tb !important; }
    * { box-sizing:border-box; min-width:0; }
    [hidden] { display:none !important; }
    .bt-shell { display:flex; flex-direction:column; min-height:0;
      background:var(--bt-surface-card); color:var(--bt-text); border:1px solid var(--bt-border);
      border-radius:14px; overflow:hidden; box-shadow:var(--bt-shadow);
      font:400 13px/1.5 system-ui,sans-serif; overflow-wrap:anywhere; text-align:start; }
    .bt-heading { display:flex; flex:none; align-items:center; gap:10px; padding:9px 14px;
      background:var(--bt-surface-subtle); border-bottom:1px solid var(--bt-border); }
    .bt-heading strong { font-size:14px; flex:1; }
    .bt-heading button { font:400 20px/1 system-ui,sans-serif; padding:0; width:29px;
      background:transparent; border-color:transparent; }
    main { padding:14px; overflow:auto; overscroll-behavior:contain; }
    button, input, select, textarea { font:inherit; color:inherit; max-width:100%;
      accent-color:var(--bt-accent); }
    button, select, textarea, input:not([type=checkbox],[type=radio],[type=range],[type=color]) {
      background:var(--bt-surface-card); border:1px solid var(--bt-border); border-radius:7px;
      min-height:30px; padding:5px 9px; }
    button, select { cursor:pointer; }
    button { font-weight:550; line-height:1.35; }
    button.primary { background:var(--bt-accent); border-color:var(--bt-accent);
      color:var(--bt-accent-contrast); }
    button:hover:not(:disabled,.primary), button[aria-pressed=true] {
      border-color:var(--bt-accent); background:var(--bt-accent-soft); }
    button.primary:hover:not(:disabled) { filter:brightness(.92); }
    :disabled { opacity:.55; cursor:not-allowed; }
    :focus-visible { outline:2px solid var(--bt-accent); outline-offset:2px; }
    label { display:inline-flex; align-items:center; gap:5px; }
    p { margin:0; }
    textarea { resize:vertical; width:100%; }
    .muted, [role=status] { color:var(--bt-muted); font-size:12px; }
    .row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
    .stack { display:grid; gap:10px; }
    @media (forced-colors: active) { .bt-shell, button { border-color:ButtonText; } }
  `;

  function applyPalette(shell, theme) {
    const dark = globalThis.BrowserToolboxTheme.isDarkMode();
    const colors = globalThis.BrowserToolboxTheme.getPalette(theme, dark);
    const values = {
      text: colors.text,
      muted: colors.muted,
      accent: colors.accent,
      border: colors.border,
      "accent-contrast": dark ? "#0c1420" : "#fff",
      "accent-soft": "color-mix(in srgb, var(--bt-accent) 12%, var(--bt-surface-card))",
      "surface-card": dark ? colors.bg : "#fff",
      "surface-subtle": dark
        ? "color-mix(in srgb, var(--bt-text) 5%, var(--bt-surface-card))"
        : colors.bg,
      danger: dark ? "#ffada7" : "#b42318",
      shadow: colors.shadow,
    };
    for (const [key, value] of Object.entries(values)) {
      shell.style.setProperty("--bt-" + key, value);
    }
    shell.style.colorScheme = dark ? "dark" : "light";
  }

  async function open(action, theme, messages, grant, fetchGrant = null) {
    const choice = {
      tables: [globalThis.BrowserToolboxPageTables, "pageActionTables", 740],
      images: [globalThis.BrowserToolboxPageImages, "pageActionImages", 640],
      highlight: [globalThis.BrowserToolboxPageHighlight, "pageActionHighlight", 386],
    }[action];
    if (!choice?.[0]?.open || !document.body || document.hidden || globalThis.top !== globalThis) {
      return false;
    }
    active?.close();
    const [tool, titleKey, width] = choice;
    const message = (key, values = {}) =>
      (messages[key] || key).replace(/\{(\w+)\}/g, (match, name) => String(values[name] ?? match));
    const controller = new AbortController();
    const { signal } = controller;
    const originalFocus = document.activeElement;
    const url = location.href;
    const host = document.createElement("div");
    host.style.setProperty("--bt-panel-width", width + "px", "important");
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = styles;
    const shell = document.createElement("section");
    shell.className = "bt-shell";
    shell.lang = messages.languageTag || "en";
    shell.setAttribute("role", "dialog");
    shell.setAttribute("aria-labelledby", "bt-heading");
    applyPalette(shell, theme);
    const header = document.createElement("div");
    header.className = "bt-heading";
    const title = document.createElement("strong");
    title.id = "bt-heading";
    title.textContent = message(titleKey);
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.textContent = "×";
    dismiss.setAttribute("aria-label", message("close"));
    const root = document.createElement("main");
    header.append(title, dismiss);
    shell.append(header, root);
    shadow.append(style, shell);

    function close() {
      if (signal.aborted) return;
      const restore = document.activeElement === host;
      // 直接移除仍聚焦的跨来源输入框会让键盘焦点落到浏览器工具栏。先交还给当前文档。
      if (restore && document.hasFocus() && shadow.activeElement?.localName === "iframe") {
        dismiss.focus({ preventScroll: true });
      }
      active = null;
      controller.abort();
      host.remove();
      if (restore && originalFocus?.isConnected) originalFocus.focus?.({ preventScroll: true });
    }
    active = { close };
    try {
      const parent = document.documentElement;
      parent.append(host);
      // 只处理面板内的按键。回到网页时 Vimium 的所有默认和自定义映射照常生效。
      const stack = globalThis.handlerStack;
      if (stack?.push && stack?.remove) {
        const pass = (event) =>
          event.target === host ? stack.passEventToPage : stack.continueBubbling;
        const id = stack.push({
          _name: "BrowserToolboxPageActions",
          keydown: pass,
          keypress: pass,
          keyup: pass,
        });
        signal.addEventListener("abort", () => stack.remove(id), { once: true });
      }
      shadow.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
          event.preventDefault();
          close();
        }
      }, { signal });
      for (
        const type of ["keyup", "keypress", "click", "input", "change", "pointerdown", "pointerup"]
      ) {
        shadow.addEventListener(type, (event) => event.stopPropagation(), { signal });
      }
      dismiss.addEventListener("click", close, { signal });
      const observer = new MutationObserver(() => {
        if (host.parentNode !== parent || !host.isConnected) close();
      });
      observer.observe(parent, { childList: true });
      observer.observe(document, { childList: true });
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
      globalThis.addEventListener("pagehide", close, { signal });
      globalThis.addEventListener("hashchange", close, { signal });
      globalThis.addEventListener("popstate", close, { signal });
      globalThis.navigation?.addEventListener("currententrychange", () => {
        if (location.href !== url) close();
      }, { signal });
      const onSettings = (request) => {
        if (
          request?.type === "browserToolbox.settingsChanged" ||
          request?.handler === "checkEnabledAfterURLChange"
        ) close();
      };
      globalThis.chrome?.runtime?.onMessage?.addListener(onSettings);
      signal.addEventListener("abort", () => {
        globalThis.chrome?.runtime?.onMessage?.removeListener(onSettings);
      }, { once: true });
      globalThis.matchMedia("(prefers-color-scheme: dark)").addEventListener(
        "change",
        () => applyPalette(shell, theme),
        { signal },
      );
      // 原生弹窗会暂时持有窗口焦点。只在启动期间因页面隐藏撤销，已打开的面板可随标签切回。
      const cancelHiddenStart = () => {
        if (document.hidden) close();
      };
      document.addEventListener("visibilitychange", cancelHiddenStart, { signal });
      const bridge = globalThis.BrowserToolboxPageSourceExport;
      // 授权只属于本次面板。后台重启或注册失败时，旧提取和高亮仍可独立使用。
      const transfer = bridge?.bind(action, grant) === true
        ? {
          register(kind, options) {
            try {
              return bridge.register(kind, options);
            } catch (_) {
              return false;
            }
          },
          prepare: (kind, version) => bridge.prepare(kind, version),
          withdraw: bridge.withdraw,
          send: bridge.send,
        }
        : null;
      // 仅提取图片且持有本次后台授权时暴露按需拉取回调，面板关闭时立即吊销授权。
      const fetchImage = action === "images" && typeof fetchGrant === "string" && fetchGrant
        ? async (imageUrl, { maxBytes, signal: reqSignal } = {}) => {
          if (signal.aborted || reqSignal?.aborted || typeof imageUrl !== "string" || !imageUrl) {
            return null;
          }
          try {
            const payload = {
              handler: "browserToolbox.pageImageFetch",
              grant: fetchGrant,
              url: imageUrl,
              ...(maxBytes ? { maxBytes } : {}),
            };
            const send = globalThis.chrome?.runtime?.sendMessage?.(payload);
            if (!send) return null;
            let onAbort;
            const aborted = new Promise((resolve) => {
              onAbort = () => resolve(null);
              signal.addEventListener("abort", onAbort, { once: true });
              reqSignal?.addEventListener("abort", onAbort, { once: true });
            });
            let res;
            try {
              const pending = Promise.resolve(send).catch(() => null);
              res = await Promise.race([pending, aborted]);
            } finally {
              signal.removeEventListener("abort", onAbort);
              reqSignal?.removeEventListener("abort", onAbort);
            }
            if (
              signal.aborted || reqSignal?.aborted || res?.ok !== true ||
              typeof res.base64 !== "string" || !res.mime || !res.ext
            ) return null;
            const binary = globalThis.atob(res.base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            return { bytes, mime: res.mime, ext: res.ext };
          } catch (_) {
            return null;
          }
        }
        : null;
      if (fetchImage) {
        signal.addEventListener("abort", () => {
          try {
            const revoke = globalThis.chrome?.runtime?.sendMessage?.({
              handler: "browserToolbox.pageImageRevoke",
              grant: fetchGrant,
            });
            revoke?.catch?.(() => {});
          } catch (_) {
            // 关闭面板时忽略后台已退出或通道断开的异常。
          }
        }, { once: true });
      }
      const ready = await tool.open({ root, host, message, close, signal, transfer, fetchImage });
      document.removeEventListener("visibilitychange", cancelHiddenStart);
      if (signal.aborted || document.hidden || !host.isConnected || location.href !== url) {
        close();
        return false;
      }
      // 等待工具就绪时，网页和面板内的新焦点均优先于默认焦点。
      if (document.activeElement === originalFocus && !shadow.activeElement) {
        if (ready?.focus) ready.focus();
        else {
          const first = root.querySelector(
            "input:enabled, textarea:enabled, button:enabled, select:enabled",
          );
          (first || dismiss).focus({ preventScroll: true });
        }
      }
      return true;
    } catch (_) {
      close();
      return false;
    }
  }
  globalThis.BrowserToolboxPageActions = Object.freeze({ open });
})();
