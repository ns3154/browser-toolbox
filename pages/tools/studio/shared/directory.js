// SPDX-License-Identifier: GPL-3.0-or-later
import { choose } from "./dialogs.js";
import { t } from "./ui.js";
import { diagnostic } from "./limits.js";

export function activeTool(id) {
  const registry = globalThis.BrowserToolboxToolRegistry;
  return registry.isActive(id);
}

// 目录只拿公开元数据。先结束目录的焦点限制，再打开原网页选择器。
export async function directory(ctx) {
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort();
  if (ctx.signal?.aborted) return null;
  ctx.signal?.addEventListener("abort", cancel, { once: true });
  let id;
  try {
    id = await choose({
      title: t("allTools"),
      className: "studio-directory",
      signal,
      content(container, onOpen) {
        globalThis.BrowserToolboxToolCatalog.mount(container, {
          onOpen,
          signal,
          localize: t,
          mode: "workbench",
        });
        container.querySelector('input[type="search"],input[type="text"]')?.setAttribute(
          "autofocus",
          "",
        );
      },
    });
  } finally {
    ctx.signal?.removeEventListener("abort", cancel);
    cancel();
  }
  if (!id || ctx.signal?.aborted) return null;
  if (activeTool(id)) return id;
  if (!["page:tables", "page:images", "page:highlight"].includes(id)) {
    throw diagnostic("UNSUPPORTED_TYPE");
  }
  const { openPageActionFromDirectory } = await import("./page/page_source.js");
  const result = await openPageActionFromDirectory(id, { signal: ctx.signal });
  if (!result.ok && result.code !== "CANCELLED") ctx.status(result.message, { error: true });
  return null;
}

export function openSeparate(id) {
  if (!activeTool(id)) return;
  const path = "pages/tools/index.html?tool=" + encodeURIComponent(id) + "&source=settings";
  document.defaultView.open(chrome.runtime.getURL(path), "_blank", "noopener");
}
