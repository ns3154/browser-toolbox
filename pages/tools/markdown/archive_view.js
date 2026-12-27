// SPDX-License-Identifier: GPL-3.0-or-later
import { createAttachmentSession } from "./attachments.js";
import { safeDocumentName } from "./archive.js";
import { prepareEditedDocument } from "./edited_archive.js";

const fallback = {
  markdownZipTitle: "Export ZIP",
  markdownZipDescription:
    "Only selected resources are requested after confirmation. Hosts can see your IP and the request time. Cookies and referrers are not sent; redirects are not followed.",
  markdownZipLimits:
    "Up to 200 attachments, 16 MiB each, 64 MiB total. Some sites may block access.",
  markdownZipSelect: "Select attachments",
  markdownZipLocal: "Local or unavailable resource",
  markdownZipImage: "Image",
  markdownZipFile: "File",
  markdownZipTemporary: "Temporary link",
  markdownZipPage: "Page image or embedded data",
  markdownZipBlocked: "Unavailable",
  markdownZipStart: "Download selected attachments",
  markdownZipCancel: "Cancel download",
  markdownZipRetry: "Retry failed items",
  markdownZipSave: "Save ZIP",
  markdownZipSavePartial: "Save partial ZIP",
  markdownZipSeparate: "Separate documents",
  markdownZipMerged: "Merge documents",
  markdownExportSelected: "Selected",
  markdownZipSaved: "Saved",
  markdownZipFailed: "Not saved",
  markdownZipExcluded: "Excluded",
  markdownZipPending: "Waiting",
  markdownZipCanceled: "Canceled",
  markdownZipStatic: "Static copy; animation or metadata may be lost",
  markdownZipUseStatic: "Save a static copy of the displayed image",
  markdownZipDocument: "Document",
  markdownZipSummary: "Attachments: saved / selected; excluded; unavailable",
  markdownZipEmpty: "No attachments in this range. You can still save the document.",
  markdownZipInProgress: "Downloading selected attachments…",
  markdownZipReady: "Review the results, then save the ZIP.",
  markdownZipPartlyReady:
    "Some items are unavailable or are static copies. Review the results before saving a partial ZIP.",
  markdownZipBuilding: "Building ZIP…",
  markdownZipInitiated: "Download initiated.",
  markdownZipBuildFailed: "Could not build the ZIP.",
  markdownZipClose: "Close",
  markdownZipNoPermission: "Site permission is unavailable.",
  markdownZipHttp: "The server did not provide this file.",
  markdownZipRequestFailed: "Request failed or was blocked.",
  markdownZipTypeMismatch: "The file type or contents did not pass validation.",
  markdownZipItemLimit: "This file exceeds the size limit.",
  markdownZipTotalLimit: "The download limit was reached.",
  markdownZipStaticUnavailable: "A readable static copy is unavailable.",
  markdownZipCanceledReason: "Canceled by the user.",
  markdownZipTimeout: "The request timed out.",
  markdownZipUnknownFailure: "Could not save this item.",
  markdownZipMissingDocuments: "Some selected pages were not collected.",
  markdownZipEditedImages:
    "New or changed images are shown without automatic loading and are not archived",
  markdownZipEditedHtml: "HTML markup is shown as text to prevent automatic loading",
  markdownZipEditedInvalidated:
    "Original attachment references changed, removed, or could not be verified; they will not be downloaded",
};

function message(t, key) {
  const value = typeof t === "function" ? t(key) : "";
  return typeof value === "string" && value && value !== key ? value : fallback[key] || key;
}

function reasonKey(reason) {
  if (/^HTTP_\d{3}$/.test(reason)) return "markdownZipHttp";
  return ({
    NO_PERMISSION: "markdownZipNoPermission",
    REQUEST_FAILED: "markdownZipRequestFailed",
    TYPE_MISMATCH: "markdownZipTypeMismatch",
    ITEM_LIMIT: "markdownZipItemLimit",
    TOTAL_LIMIT: "markdownZipTotalLimit",
    STATIC_UNAVAILABLE: "markdownZipStaticUnavailable",
    CANCELED: "markdownZipCanceledReason",
    TIMEOUT: "markdownZipTimeout",
    BLOCKED: "markdownZipBlocked",
  })[reason] || "markdownZipUnknownFailure";
}

function append(parent, tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function isClick(event) {
  return event instanceof Event && event.type === "click" && event.isTrusted === true;
}

// 同一次下载的多个引用只复制一次。转移副本，让打包失败后的重试仍能读取原件。
export function prepareArchiveTransfer(results) {
  const copies = new Map();
  const entries = results.map((result) => {
    const { bytes } = result;
    if (!bytes) return result;
    if (!copies.has(bytes)) copies.set(bytes, bytes.slice());
    return { ...result, bytes: copies.get(bytes) };
  });
  return { entries, transfers: Array.from(copies.values(), (copy) => copy.buffer) };
}

/** 受信工作台每次范围变化都销毁并重建；展示清单本身不启动任何请求。 */
export function mountArchiveView(
  { container, docs, t, readPageImage, onSave, failedDocuments = 0, locale = "en" },
) {
  if (!container || !Array.isArray(docs) || typeof onSave !== "function") {
    throw new Error("INVALID_ARCHIVE_VIEW");
  }
  docs = docs.map((doc) => Object.hasOwn(doc, "draft") ? prepareEditedDocument(doc, locale) : doc);
  const edited = docs.reduce((total, doc) => ({
    images: total.images + (doc.editedArchive?.images || 0),
    html: total.html + (doc.editedArchive?.html || 0),
    invalidated: total.invalidated + (doc.editedArchive?.invalidated || 0),
  }), { images: 0, html: 0, invalidated: 0 });
  let destroyed = false;
  let started = false;
  let running = false;
  let worker = null;
  let requestId = 0;
  let latest = [];
  const text = (key) => message(t, key);
  const previousFocus = document.activeElement;
  const panel = append(container, "section", "", "markdown-archive");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.tabIndex = -1;
  panel.setAttribute("aria-labelledby", "markdown-archive-title");
  const title = append(panel, "h2", text("markdownZipTitle"));
  title.id = "markdown-archive-title";
  append(panel, "p", text("markdownZipDescription"));
  append(panel, "p", text("markdownZipLimits"));
  for (
    const [count, key] of [[edited.images, "markdownZipEditedImages"], [
      edited.html,
      "markdownZipEditedHtml",
    ], [edited.invalidated, "markdownZipEditedInvalidated"]]
  ) {
    if (count) append(panel, "p", `${text(key)}: ${count}`, "markdown-archive-warning");
  }
  if (failedDocuments) {
    append(
      panel,
      "p",
      `${text("markdownZipMissingDocuments")} (${failedDocuments})`,
      "markdown-archive-warning",
    );
  }
  const options = append(panel, "fieldset", "", "markdown-archive-documents");
  append(options, "legend", text("markdownZipTitle"));
  const separateLabel = append(options, "label", "");
  const separate = document.createElement("input");
  separate.type = "radio";
  separate.name = "markdown-archive-mode";
  separate.value = "separate";
  separate.checked = true;
  separateLabel.append(separate, document.createTextNode(text("markdownZipSeparate")));
  const mergedLabel = append(options, "label", "");
  const merged = document.createElement("input");
  merged.type = "radio";
  merged.name = "markdown-archive-mode";
  merged.value = "merged";
  mergedLabel.append(merged, document.createTextNode(text("markdownZipMerged")));
  options.hidden = docs.length < 2;
  const list = append(panel, "fieldset", "", "markdown-archive-list");
  append(list, "legend", text("markdownZipSelect"));
  const summary = append(panel, "p", "", "markdown-archive-summary");
  const live = append(panel, "p", "", "markdown-archive-live");
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");
  const actions = append(panel, "div", "", "markdown-archive-actions");
  const start = append(actions, "button", text("markdownZipStart"));
  const cancel = append(actions, "button", text("markdownZipCancel"));
  const retry = append(actions, "button", text("markdownZipRetry"));
  const save = append(actions, "button", text("markdownZipSave"));
  const close = append(actions, "button", text("markdownZipClose"));
  start.id = "markdown-zip-start";
  cancel.id = "markdown-zip-cancel";
  retry.id = "markdown-zip-retry";
  save.id = "markdown-zip-save";
  close.id = "markdown-zip-close";
  for (const button of [start, cancel, retry, save, close]) button.type = "button";
  const itemControls = new Map();
  const groups = new Map();
  const keyOf = (item) => `${String(item.itemId)}\u0000${item.id}`;
  let session;
  function renderStatus(plan, state) {
    if (destroyed) return;
    latest = plan;
    running = state.running;
    const selected = plan.filter((item) => item.selected).length;
    const saved = plan.filter((item) => item.state === "saved").length;
    const missing =
      plan.filter((item) =>
        item.selected && (item.state === "missing" || item.state === "canceled")
      ).length;
    const excluded = plan.filter((item) => !item.selected && item.allowed).length;
    const blocked = plan.filter((item) => !item.allowed).length;
    // 确认前只统计可勾选项，开始后以本次选中的附件为保存目标。
    const progress = started
      ? `${text("markdownZipSaved")} ${saved}/${selected} · ${text("markdownZipFailed")} ${missing}`
      : `${text("markdownExportSelected")} ${selected}/${plan.length - blocked}`;
    summary.textContent = `${progress} · ${text("markdownZipExcluded")} ${excluded} · ${
      text("markdownZipBlocked")
    } ${blocked}`;
    for (const item of plan) {
      const control = itemControls.get(keyOf(item));
      if (!control) continue;
      control.checkbox.checked = item.selected;
      control.checkbox.disabled = started || !item.allowed || running;
      control.row.dataset.state = item.state;
      control.staticButton.hidden = !started || !item.selected || !item.canUseStatic ||
        !["missing", "canceled"].includes(item.state);
      control.staticButton.disabled = running;
      let statusKey = !item.allowed
        ? "markdownZipBlocked"
        : item.state === "saved"
        ? "markdownZipSaved"
        : item.state === "missing"
        ? "markdownZipFailed"
        : item.state === "canceled"
        ? "markdownZipCanceled"
        : item.selected
        ? "markdownZipPending"
        : "markdownZipExcluded";
      control.status.textContent = text(statusKey) +
        (item.static ? ` · ${text("markdownZipStatic")}` : "") +
        (item.reason && item.reason !== "BLOCKED" ? ` · ${text(reasonKey(item.reason))}` : "");
    }
    for (const [host, group] of groups) {
      const items = plan.filter((item) => (item.host || "") === host && item.allowed);
      const count = items.filter((item) => item.selected).length;
      group.checkbox.checked = items.length > 0 && count === items.length;
      group.checkbox.indeterminate = count > 0 && count < items.length;
      group.checkbox.disabled = started || running || !items.length;
    }
    const partial = failedDocuments > 0 || edited.images > 0 || edited.html > 0 ||
      plan.some((item) => item.state === "missing" || item.state === "canceled" || item.static);
    start.hidden = started;
    cancel.hidden = !running;
    retry.hidden = !started || running ||
      !plan.some((item) =>
        item.selected && (item.state === "missing" || item.state === "canceled")
      );
    save.hidden = !started || running;
    save.textContent = text(partial ? "markdownZipSavePartial" : "markdownZipSave");
    separate.disabled = merged.disabled = running;
    if (!started && !plan.length) live.textContent = text("markdownZipEmpty");
    else if (running) live.textContent = text("markdownZipInProgress");
    else if (started) {
      live.textContent = text(partial ? "markdownZipPartlyReady" : "markdownZipReady");
    }
  }
  try {
    session = createAttachmentSession(docs, { readPageImage, onChange: renderStatus });
  } catch (error) {
    panel.remove();
    throw error;
  }
  const initial = session.plan();
  for (const item of initial) {
    const host = item.host || "";
    if (!groups.has(host)) {
      const section = append(list, "div", "", "markdown-archive-domain-group");
      const heading = append(section, "label", "", "markdown-archive-domain");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      heading.append(checkbox, document.createTextNode(host || text("markdownZipLocal")));
      checkbox.addEventListener("change", () => {
        const selected = checkbox.checked;
        for (
          const current of session.plan().filter((candidate) =>
            (candidate.host || "") === host && candidate.allowed
          )
        ) session.select(current.itemId, current.id, selected);
      });
      groups.set(host, { checkbox, section });
    }
    const row = append(groups.get(host).section, "div", "", "markdown-archive-item");
    row.dataset.assetId = String(item.id);
    const label = append(row, "label", "");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const kind = text(item.kind === "image" ? "markdownZipImage" : "markdownZipFile");
    const access = item.access === "temporary"
      ? ` · ${text("markdownZipTemporary")}`
      : item.access === "page" || (!item.host && item.canUseStatic)
      ? ` · ${text("markdownZipPage")}`
      : "";
    const docNumber = docs.findIndex((doc) => doc.itemId === item.itemId) + 1;
    label.append(
      checkbox,
      document.createTextNode(
        `${docs.length > 1 ? `${text("markdownZipDocument")} ${docNumber} · ` : ""}${
          item.fileType ? `${kind} (${item.fileType})` : kind
        } #${item.id}${item.label ? ` · ${item.label}` : ""}${access}`,
      ),
    );
    const status = append(row, "span", "", "markdown-archive-item-status");
    const staticButton = append(row, "button", text("markdownZipUseStatic"));
    staticButton.type = "button";
    staticButton.addEventListener("click", (event) => {
      if (isClick(event)) void session.useStatic(event, item.itemId, item.id);
    });
    checkbox.addEventListener(
      "change",
      () => session.select(item.itemId, item.id, checkbox.checked),
    );
    itemControls.set(keyOf(item), { checkbox, status, row, staticButton });
  }
  renderStatus(initial, { running: false });
  start.addEventListener("click", (event) => {
    if (!isClick(event)) return;
    started = true;
    void session.run(event);
  });
  cancel.addEventListener("click", (event) => {
    if (isClick(event)) session.cancel();
  });
  retry.addEventListener("click", (event) => {
    if (isClick(event)) void session.run(event, { retry: true });
  });
  close.addEventListener("click", (event) => {
    if (isClick(event)) destroy();
  });
  const onBackdropClick = (event) => {
    if (event.target === container && isClick(event)) destroy();
  };
  container.addEventListener("click", onBackdropClick);
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      destroy();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [
      ...panel.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex="0"]'),
    ]
      .filter((element) => element.getClientRects().length);
    if (!focusable.length) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  save.addEventListener("click", (event) => {
    if (!isClick(event) || running || destroyed || worker) return;
    const { entries, transfers } = prepareArchiveTransfer(session.results());
    const payload = {
      docs: docs.map((doc) => ({
        itemId: doc.itemId,
        title: doc.snapshot.title || "document",
        parts: doc.result.parts,
        usedAssetIds: doc.result.usedAssetIds,
        editedArchive: doc.editedArchive,
      })),
      results: entries,
      mode: merged.checked ? "merged" : "separate",
      failedDocuments,
      locale,
    };
    live.textContent = text("markdownZipBuilding");
    save.disabled = retry.disabled = true;
    const id = ++requestId;
    try {
      worker = new Worker(new URL("./archive_worker.js", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) => {
        if (destroyed || data?.requestId !== id) return;
        worker.terminate();
        worker = null;
        save.disabled = retry.disabled = false;
        if (data.type !== "BUILT" || !Array.isArray(data.chunks)) {
          live.textContent = text("markdownZipBuildFailed");
          return;
        }
        const blob = new Blob(data.chunks, { type: "application/zip" });
        try {
          onSave(
            blob,
            `${safeDocumentName(docs.length === 1 ? docs[0].snapshot.title : "documents")}.zip`,
          );
          live.textContent = text("markdownZipInitiated");
          session.destroy();
          save.disabled = retry.disabled = true;
        } catch (_) {
          live.textContent = text("markdownZipBuildFailed");
        }
      };
      worker.onerror = () => {
        worker?.terminate();
        worker = null;
        if (!destroyed) {
          save.disabled = retry.disabled = false;
          live.textContent = text("markdownZipBuildFailed");
        }
      };
      worker.postMessage({ type: "BUILD", requestId: id, payload }, transfers);
    } catch (_) {
      worker?.terminate();
      worker = null;
      save.disabled = retry.disabled = false;
      live.textContent = text("markdownZipBuildFailed");
    }
  });
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    container.removeEventListener("click", onBackdropClick);
    worker?.terminate();
    worker = null;
    session.destroy();
    panel.remove();
    if (previousFocus?.isConnected && typeof previousFocus.focus === "function") {
      previousFocus.focus();
    }
  }
  queueMicrotask(() => {
    if (!destroyed) panel.focus();
  });
  return Object.freeze({ destroy });
}
