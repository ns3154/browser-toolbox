// SPDX-License-Identifier: GPL-3.0-or-later

// 入口常驻。只有用户打开工作区后才加载业务模块、检查窗口和读取本机记录。
export function mountWorkspace(
  { root, getSelection, isPrivate, message, api = globalThis.browser ?? globalThis.chrome },
) {
  const doc = root.ownerDocument;
  if (!doc.getElementById("workspace-styles")) {
    const link = doc.createElement("link");
    link.id = "workspace-styles";
    link.rel = "stylesheet";
    link.href = new URL("./workspace.css", import.meta.url).href;
    doc.head.append(link);
  }
  const button = doc.createElement("button");
  button.type = "button";
  button.id = "tab-workspaces";
  button.textContent = message("toolWorkspace");
  button.setAttribute("aria-haspopup", "dialog");
  if (isPrivate() !== false) {
    button.disabled = true;
    button.title = message("tabWorkspacePrivate");
    button.setAttribute("aria-label", button.textContent + " · " + button.title);
  }
  root.append(button);

  let destroyed = false, loading = false, active = null;
  async function open() {
    if (destroyed || loading || active || isPrivate() !== false) return;
    loading = true;
    button.setAttribute("aria-busy", "true");
    try {
      const { openWorkspace } = await import("./workspace_dialog.js");
      if (destroyed || isPrivate() !== false) return;
      button.textContent = message("toolWorkspace");
      active = openWorkspace({
        host: root.closest(".tab-list-shell") || doc.body,
        getSelection,
        isPrivate,
        message,
        api,
        onClose() {
          active = null;
          if (!destroyed && button.isConnected) button.focus({ preventScroll: true });
        },
      });
    } catch (_) {
      if (!destroyed) button.textContent = message("tabFullTextRetry");
    } finally {
      loading = false;
      button.removeAttribute("aria-busy");
    }
  }
  button.addEventListener("click", open);
  return {
    open,
    destroy() {
      destroyed = true;
      active?.close();
      button.remove();
    },
  };
}
