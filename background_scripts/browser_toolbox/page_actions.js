// SPDX-License-Identifier: GPL-3.0-or-later
// 只有原生弹窗绑定的活动文档可以收到对应工具。脚本路径永远由本地白名单决定。
const actions = Object.freeze({
  tables: {
    prefix: "pageTables",
    files: ["pages/tools/table_tool.js", "content_scripts/browser_toolbox/page_tables.js"],
  },
  images: {
    prefix: "pageImages",
    files: ["lib/browser_toolbox/tools/zip.js", "content_scripts/browser_toolbox/page_images.js"],
  },
  highlight: {
    prefix: "pageHighlight",
    files: [
      "content_scripts/browser_toolbox/highlight_input.js",
      "content_scripts/browser_toolbox/page_highlight.js",
    ],
  },
});
const changed = { ok: false, code: "SOURCE_CHANGED" };

export async function openPageAction(request, sender, { origin, capture, repository }) {
  if (
    !request || typeof request.action !== "string" || !Object.hasOwn(actions, request.action) ||
    Object.keys(request).some((key) => !["handler", "action", "documentId"].includes(key)) ||
    typeof request.documentId !== "string" || !request.documentId || request.documentId.length > 128
  ) return { ok: false, code: "INVALID_OPTIONS" };

  const context = await origin.popupContext(sender);
  if (!context || context.incognito !== false) return { ok: false, code: "RESTRICTED_PAGE" };
  const binding = origin.popups.get(context.documentId);
  const source = binding?.source;
  const valid = () =>
    source && source.incognito === false && !binding.invalid &&
    !binding.claimed && Date.now() < binding.expires &&
    origin.popups.get(context.documentId) === binding;
  if (!valid() || binding.pageActionPending) return changed;
  binding.pageActionPending = true;
  try {
    const { prefix, files } = actions[request.action];
    const verify = async () => {
      const [{ tab, frame }, popup, focused] = await Promise.all([
        capture.current(source.id),
        origin.popupContext(sender),
        origin.popupFocused(sender, context, source),
      ]);
      if (
        !valid() || popup?.documentId !== context.documentId || !focused ||
        tab.id !== source.id || tab.windowId !== source.windowId || tab.incognito !== false ||
        tab.active !== true || tab.hidden === true || tab.pendingUrl || tab.url !== source.url ||
        frame.documentId !== request.documentId
      ) throw new Error("SOURCE_CHANGED");
      const settings = repository.getEffectiveSettings(tab.url);
      if (settings.tools?.enabled !== true || settings.effectiveModules?.enabled !== true) {
        throw Object.assign(new Error("TOOLS_DISABLED"), { code: "TOOLS_DISABLED" });
      }
      return settings.general;
    };
    await verify();
    const ref = { tabId: source.id, documentId: request.documentId };
    // 第一段只登记模块，第二次复查后才读取页面。文档标识与路径均不能跟随导航。
    await capture.execute(ref, {
      // 新授予权限或刚安装时，当前文档可能尚未收到预装的主题工具。
      files: [
        "lib/browser_toolbox/theme.js",
        "content_scripts/browser_toolbox/page_actions.js",
        ...files,
      ],
    });
    const settings = await verify();
    const messages = globalThis.BrowserToolboxI18n.pageMessages(prefix, settings.language);
    const shown = await capture.execute(ref, {
      func: (url, action, theme, messages, documentId) => {
        if (
          globalThis !== globalThis.top || location.href !== url || document.hidden ||
          document.prerendering
        ) return false;
        // 早于安装或授权就已打开的标签可能没有运行时。只提示用户保存后刷新，不能自动重载。
        if (action === "highlight") {
          const host = globalThis.BrowserToolboxRuntimeHostInstance;
          if (
            host?.context?.documentId !== documentId || host.context.incognito !== false ||
            !Number.isSafeInteger(host.runtimeEpoch) || host.runtimeEpoch < 1 ||
            !globalThis.BrowserToolboxUIAuthorization?.componentId ||
            !globalThis.BrowserToolboxMessageProtocol?.envelope
          ) return "PAGE_RELOAD_REQUIRED";
        }
        return globalThis.BrowserToolboxPageActions.open(action, theme, messages);
      },
      args: [source.url, request.action, settings.theme, messages, request.documentId],
    });
    if (shown === "PAGE_RELOAD_REQUIRED" && request.action === "highlight") {
      return { ok: false, code: "PAGE_RELOAD_REQUIRED" };
    }
    if (shown !== true) return changed;
    binding.claimed = true;
    return { ok: true };
  } catch (error) {
    if (["RESTRICTED_PAGE", "TOOLS_DISABLED"].includes(error?.code)) {
      return { ok: false, code: error.code };
    }
    return changed;
  } finally {
    binding.pageActionPending = false;
  }
}
