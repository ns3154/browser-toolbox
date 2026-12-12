// SPDX-License-Identifier: GPL-3.0-or-later
import { mountDiff } from "./diff_workspace.js";
import { mountId, mountPassword } from "./generator_workspace.js";
import { mountJson } from "./json_workspace.js";
import { mountConfig } from "./properties_yaml_view.js";
import { mountTable } from "./table_workspace.js";
import { node, t } from "./workbench_view.js";

const views = {
  "json.format": mountJson,
  "config.convert": mountConfig,
  "table.convert": mountTable,
  "text.diff": mountDiff,
  "time.convert": async (ctx) => (await import("./time_workspace.js")).mountTime(ctx),
  "page.markdown": async (ctx) => (await import("./markdown_workspace.js")).mountMarkdown(ctx),
  "id.generate": mountId,
  "password.generate": mountPassword,
};

export async function mountWorkbench(descriptor, implementation, params, consumeInput, acknowledgeInput = () => {},
  { root = document, initialInput, signal, isCurrent = () => true } = {}) {
  const template = root.querySelector("#tool-workbench-template");
  const page = template.content.firstElementChild.cloneNode(true);
  root.querySelector("main[data-tool-page]").replaceWith(page);
  if (root === document) {
    document.body.className = "tool-workbench-document";
    document.body.dataset.toolId = descriptor.id;
  }
  globalThis.BrowserToolboxI18n.apply(page);
  page.querySelector("#tool-title").textContent = document.title = t(descriptor.titleKey);
  const toolbar = page.querySelector("#tool-controls");
  const board = page.querySelector("#tool-workspace");
  const footer = page.querySelector(".workbench-foot");
  const statusText = page.querySelector("#tool-status");
  const stats = page.querySelector(".workbench-stats");
  const notification = page.querySelector(".workbench-toast");
  let toastTimer;
  signal?.addEventListener("abort", () => clearTimeout(toastTimer), { once: true });
  function toast(text, error = false) {
    if (signal?.aborted || !isCurrent()) return;
    clearTimeout(toastTimer);
    notification.textContent = text;
    notification.classList.toggle("is-error", error);
    toastTimer = setTimeout(() => notification.textContent = "", 2100);
  }
  const ctx = {
    descriptor,
    implementation,
    params,
    signal,
    toolbar,
    board,
    footer,
    toast,
    status(text, { ok = false, error = false, warning = false } = {}) {
      statusText.textContent = text;
      statusText.dataset.state = error ? "error" : warning ? "warning" : ok ? "valid" : "";
    },
    stats(...values) {
      stats.replaceChildren(...values.filter(Boolean).map((value) => node("span", "", value)));
    },
    async copy(text) {
      if (!text || signal?.aborted || !isCurrent()) return;
      const success = await globalThis.BrowserToolboxToolRuntime.copyText(text, { signal });
      if (signal?.aborted || !isCurrent()) return false;
      toast(t(success ? "toolCopied" : "toolCopyUnavailable"), !success);
      return success;
    },
  };
  const view = await views[descriptor.id](ctx);
  if (signal?.aborted || !isCurrent()) throw new Error("CANCELLED");
  toolbar.hidden = !toolbar.childElementCount;
  let invalidToken = false;
  if (typeof initialInput === "string") {
    if (!view.input?.set) throw new Error("INPUT_UNAVAILABLE");
    view.input.set(initialInput);
  } else if (descriptor.id !== "page.markdown" && params.get("inputToken") && view.input) {
    const consumed = await consumeInput();
    invalidToken = !consumed || consumed.toolId !== descriptor.id;
    if (!invalidToken) {
      view.input.set(consumed.input ?? "");
      await acknowledgeInput();
    }
  }
  await view.refresh();
  if (signal?.aborted || !isCurrent()) throw new Error("CANCELLED");
  const notice = descriptor.id === "page.markdown" ? null : params.get("notice");
  if (invalidToken) ctx.status(t("toolTokenInvalid"), { error: true });
  else if (notice === "empty-selection") ctx.status(t("toolEmptySelection"));
  else if (notice === "selection-too-large") {
    ctx.status(t("toolSelectionTooLarge"), { error: true });
  }
}
