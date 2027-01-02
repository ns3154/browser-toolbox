// SPDX-License-Identifier: GPL-3.0-or-later
// 公开 iframe 在授权前只显示静态内容，不初始化键盘、设置和后台动作。
(function () {
  const component = globalThis.isVimiumUIComponent ||
    /^(?:chrome|moz)-extension:$/.test(globalThis.location?.protocol || "") &&
      ["/pages/hud_page.html", "/pages/vomnibar_page.html", "/pages/command_panel_page.html", "/pages/help_dialog_page.html", "/pages/smart_selection_page.html", "/pages/highlight_input.html"]
        .includes(
          location.pathname,
        );
  let resolve;
  const ready = component && (!globalThis.location?.protocol?.startsWith("moz-extension") ||
      ["/pages/smart_selection_page.html", "/pages/highlight_input.html"].includes(globalThis.location?.pathname)) &&
      !globalThis.isUnitTests && !globalThis.vimiumDomTestsAreRunning
    ? new Promise((done) => resolve = done)
    : Promise.resolve();
  globalThis.BrowserToolboxUIAuthorization = {
    ready,
    session: null,
    componentId() {
      if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = bytes[6] & 15 | 64;
      bytes[8] = bytes[8] & 63 | 128;
      const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
    accept(session) {
      this.session = session;
      resolve?.(session);
      resolve = null;
    },
  };
})();
