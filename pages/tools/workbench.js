// SPDX-License-Identifier: GPL-3.0-or-later
import { mountDiff } from "./diff_workspace.js";
import { mountId, mountPassword } from "./generator_workspace.js";
import { mountJson } from "./json_workspace.js";
import { mountConfig } from "./properties_yaml_view.js";
import { mountQr } from "./qr_workspace.js";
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
  "qr.code": mountQr,
};

export async function mountWorkbench(descriptor, implementation, params, consumeInput, acknowledgeInput = () => {},
  { root = document, initialInput, signal, isCurrent = () => true, studio, onMounted } = {}) {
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
    ...studio,
    root: page,
    isCurrent,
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
    async copy(text, { allowEmpty = false } = {}) {
      if ((!text && !(allowEmpty && text === "")) || signal?.aborted || !isCurrent()) return;
      const success = await globalThis.BrowserToolboxToolRuntime.copyText(text, { signal });
      if (signal?.aborted || !isCurrent()) return false;
      toast(t(success ? "toolCopied" : "toolCopyUnavailable"), !success);
      return success;
    },
  };
  function ensureCurrent() {
    if (signal?.aborted || !isCurrent()) throw new Error("CANCELLED");
  }
  const view = await views[descriptor.id](ctx);
  ensureCurrent();
  onMounted?.(view, ctx);
  toolbar.hidden = !toolbar.childElementCount;
  let invalidToken = false;
  let refreshed = false;
  if (typeof initialInput === "string") {
    if (!view.input?.set) throw new Error("INPUT_UNAVAILABLE");
    view.input.set(initialInput);
  } else if (descriptor.id !== "page.markdown" && params.get("inputToken") && view.input) {
    // 共享编辑框会在输入、清空和文件导入成功时更新版本。多栏及专用工具由整个视图记录。
    const currentRevision = () => view.interactionRevision ?? view.input.interactionRevision;
    const revision = currentRevision();
    let consumed;
    try {
      consumed = await consumeInput();
    } catch (error) {
      ensureCurrent();
      if (currentRevision() !== revision || view.input.pendingFile) return view;
      throw error;
    }
    ensureCurrent();
    invalidToken = !consumed || consumed.toolId !== descriptor.id;
    // 选择文件不等于导入成功。读取失败且没有其他编辑时，仍可使用本次取回的选区。
    while (!invalidToken && currentRevision() === revision && view.input.pendingFile) {
      // 正在读一侧的文件时，另一侧的编辑也能结束交接等待，但不取消对方的文件导入。
      let edited;
      const change = new Promise((resolve) => edited = resolve);
      page.addEventListener("input", edited);
      try {
        await Promise.race([view.input.pendingFile, change]);
      } finally {
        page.removeEventListener("input", edited);
      }
      ensureCurrent();
    }
    if (currentRevision() !== revision || view.input.pendingFile) {
      // 智能划词收到确认会尝试激活，双侧对比还会清除标记的原文。未填入时不能确认。
      // 二维码不参与智能划词，沿用有效选区只确认一次的约定。
      if (!invalidToken && descriptor.id === "qr.code") {
        await acknowledgeInput();
        ensureCurrent();
      }
      return view;
    }
    if (!invalidToken) {
      view.input.set(consumed.input ?? "");
      const appliedRevision = currentRevision();
      // 预填就刷新，避免回执迟到阻塞拨时或重置树的搜索位置。二维码继续等确认后才生成。
      refreshed = descriptor.id !== "qr.code";
      if (refreshed) await Promise.all([view.refresh(), acknowledgeInput()]);
      else await acknowledgeInput();
      ensureCurrent();
      if (currentRevision() !== appliedRevision) return view;
    }
  }
  if (!refreshed) await view.refresh();
  ensureCurrent();
  const notice = descriptor.id === "page.markdown" ? null : params.get("notice");
  if (invalidToken) ctx.status(t("toolTokenInvalid"), { error: true });
  else if (notice) {
    const { selectionNoticeKey } = await import("./studio/shared/handoff/index.js");
    ensureCurrent();
    const key = selectionNoticeKey(notice);
    if (key) ctx.status(t(key), { error: notice === "selection-too-large" || notice === "selection-unavailable" });
  }
  return view;
}
