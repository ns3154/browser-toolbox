// SPDX-License-Identifier: GPL-3.0-or-later
import { action, node, segments, t } from "./workbench_view.js";
import { createMarkdownClient } from "./markdown/client.js";
import { createMarkdownConverter } from "./markdown/worker_client.js";
import { createMarkdownDrafts } from "./markdown/drafts.js";
import { renderEditedMarkdown } from "./markdown/editor_preview.js";
import { createEditedDraftTracker } from "./markdown/edited_archive.js";
import { renderMarkdownPreview } from "./markdown/preview.js";
import { mountTemplateView } from "./markdown/template_view.js";
import { mountArchiveView } from "./markdown/archive_view.js";
import { batchDocumentBytes, exceedsBatchBudget } from "./markdown/batch_budget.js";

const runtime = globalThis.BrowserToolboxToolRuntime;
const key = (name) => `toolMarkdown${name}`;
const label = (name, values) => t(key(name), values);

function filename(title, suffix) {
  const safe = String(title || "selection").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/[. ]+$/g, "").trim().slice(0, 100);
  const name = !safe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe) ? "document" : safe;
  return `${name}.${suffix}`;
}

function displaySource(snapshot) {
  const source = typeof snapshot.source === "string" ? snapshot.source : snapshot.source?.url;
  let domain = "";
  try {
    domain = source ? new URL(source).hostname : "";
  } catch { /* 地址无效时只显示标题。 */ }
  return [snapshot.title, domain].filter(Boolean).join(" · ");
}

function button(name, id, run, primary = false) {
  const glyphs = {
    Copy: "copy",
    Download: "download",
    Zip: "download",
    RestoreOriginal: "restore",
  };
  return action(key(name), { id, run, primary, glyph: glyphs[name] });
}

export function mountMarkdown(ctx) {
  const { board, toolbar, footer } = ctx;
  const page = board.closest("main");
  page.classList.add("markdown-page");
  const header = page.querySelector(".workbench-header-actions");
  header.replaceChildren();
  const subtitle = node("span", "md-source-title");
  const copy = button("Copy", "markdown-copy", copyMarkdown, true);
  const download = button("Download", "markdown-download", downloadMarkdown);
  const archive = button("Zip", "markdown-archive", openArchive);
  header.append(subtitle, copy, download, archive);

  const scopeGroup = segments(
    "markdown-scope",
    label("Scope"),
    [
      ["page", label("Page")],
      ["article", label("Article")],
      ["selection", label("Selection")],
      ["section", label("Section")],
      ["region", label("Region")],
      ["table", label("Table")],
    ],
    "page",
    chooseScope,
  );
  scopeGroup.element.id = "markdown-scopes";
  const templateButton = button("Template", "markdown-template", () => templateView.open());
  const outputOptions = node("details", "md-output-options");
  const summary = node("summary", "", label("Options"));
  const optionsPanel = node("div", "md-options-panel");
  const titleOption = option("IncludeTitle", "markdown-include-title", true);
  const sourceOption = option("IncludeSource", "markdown-include-source", true);
  const fenceLabel = node("label", "md-option", label("Fence"));
  const fence = node("select", "workbench-select");
  fence.id = "markdown-code-fence";
  for (const [value, text] of [["backtick", "```"], ["tilde", "~~~"]]) {
    const entry = node("option", "", text);
    entry.value = value;
    fence.append(entry);
  }
  fenceLabel.append(fence);
  optionsPanel.append(titleOption.element, sourceOption.element, fenceLabel);
  outputOptions.append(summary, optionsPanel);
  toolbar.append(scopeGroup.element, templateButton, outputOptions);

  const layout = node("div", "md-layout");
  const outlinePane = node("details", "md-side md-outline");
  outlinePane.open = true;
  outlinePane.append(node("summary", "", label("Outline")));
  const batchHeading = node("h2", "md-side-heading", label("Pages"));
  const batchList = node("div", "md-batch-list");
  const outline = node("div", "md-outline-list");
  outlinePane.append(batchHeading, batchList, outline);
  const mainPane = node("section", "md-main");
  mainPane.setAttribute("aria-label", label("Preview"));
  const mainHead = node("div", "md-main-head");
  const resultTabs = segments(
    "markdown-view",
    label("Preview"),
    [
      ["source", label("Source")],
      ["preview", label("Preview")],
    ],
    "source",
    (mode) => {
      state.view = mode;
      updateView();
    },
  );
  resultTabs.element.id = "markdown-view-tabs";
  const tableActions = node("div", "md-table-actions");
  const csv = button("Csv", "markdown-csv", () => saveTable("csv"));
  const tsv = button("Tsv", "markdown-tsv", () => saveTable("tsv"));
  tableActions.append(csv, tsv);
  const editControls = node("div", "md-region-controls");
  const modeSelect = node("select", "workbench-select");
  modeSelect.id = "markdown-region-mode";
  modeSelect.setAttribute("aria-label", label("Scope"));
  for (const [value, name] of [["include", "Include"], ["exclude", "Exclude"]]) {
    const item = node("option", "", label(name));
    item.value = value;
    modeSelect.append(item);
  }
  const parent = button("Parent", "markdown-region-parent", chooseParent);
  const undo = button("Undo", "markdown-region-undo", undoRegion);
  const apply = button("Apply", "markdown-region-apply", applyRegion, true);
  const cancel = button("Cancel", "markdown-region-cancel", cancelRegion);
  editControls.append(modeSelect, parent, undo, apply, cancel);
  const editHint = node("p", "md-region-hint", label("ChooseRegion"));
  const batchHint = node("p", "md-region-hint", label("BatchFrozen"));
  const sourceHost = node("div", "md-source-host");
  const editorElements = new Map();
  let source = null;
  const edited = node("span", "md-edited");
  edited.id = "markdown-edited";
  edited.setAttribute("role", "status");
  edited.setAttribute("aria-live", "polite");
  const editorActions = node("div", "md-editor-actions");
  const restore = button("RestoreOriginal", "markdown-restore-original", restoreOriginal);
  const clear = button("Clear", "markdown-clear", clearDraft);
  editorActions.append(restore, clear);
  const copyFallback = node("textarea", "md-copy-fallback");
  copyFallback.id = "markdown-copy-fallback";
  copyFallback.readOnly = true;
  copyFallback.hidden = true;
  copyFallback.setAttribute("aria-label", label("CopyManualCombined"));
  const preview = node("div", "md-preview");
  preview.id = "markdown-preview";
  preview.setAttribute("aria-label", label("Preview"));
  const previewWarning = node("p", "md-preview-warning");
  previewWarning.setAttribute("role", "status");
  const empty = node("p", "md-empty");
  const notice = node("p", "md-network-note", label("NetworkNotice"));
  const csvWarning = node("p", "md-table-warning");
  mainHead.append(resultTabs.element, edited, editorActions, tableActions);
  mainPane.append(
    mainHead,
    batchHint,
    editHint,
    editControls,
    empty,
    sourceHost,
    preview,
    previewWarning,
    csvWarning,
    notice,
    copyFallback,
  );
  const diffPane = node("details", "md-side md-diff");
  diffPane.open = true;
  diffPane.append(node("summary", "", label("Differences")));
  const differences = node("div", "md-differences");
  diffPane.append(differences);
  const compact = globalThis.matchMedia?.("(max-width: 760px)");
  const compactChanged = (event) => {
    outlinePane.open = !event.matches;
    diffPane.open = !event.matches;
  };
  if (compact) {
    compactChanged(compact);
    compact.addEventListener("change", compactChanged);
  }
  layout.append(outlinePane, mainPane, diffPane);
  const dialogs = node("div", "md-dialogs");
  const templateContainer = node("div", "md-template-container");
  const archiveContainer = node("div", "md-archive-container");
  dialogs.append(templateContainer, archiveContainer);
  board.insertBefore(layout, footer);
  board.append(dialogs);
  const back = button("Back", "markdown-back", focusSource);
  const retrySingle = button("Retry", "markdown-retry", () => retryDocument(current()));
  const stop = button("Cancel", "markdown-stop", cancelBatch);
  footer.append(retrySingle, back, stop);

  const state = {
    docs: [],
    total: 0,
    active: null,
    mode: "single",
    scope: "page",
    selectedBlock: null,
    template: { includeTitle: true, includeSource: true, codeFence: "backtick" },
    templateEdited: false,
    view: "source",
    generation: 0,
    pending: false,
    started: false,
    disconnected: false,
    batchBytes: 0,
    failed: 0,
    editing: false,
    region: { include: new Set(), exclude: new Set(), history: [], current: null },
    regionPreviewBlocks: [],
    previewHandle: null,
    archiveView: null,
    locate: null,
    disposed: false,
    rulePreviewAllowed: null,
    approvedDraft: null,
    previewKey: "",
    copyGeneration: 0,
    previewTimer: null,
  };
  let drafts = createMarkdownDrafts({ mode: "single" });
  const converter = createMarkdownConverter();
  const templateView = mountTemplateView(templateContainer, {
    beforeChange() {
      state.approvedDraft = null;
      return current()?.manual || approveReplacement();
    },
    onPreviewDraft(template) {
      const doc = current();
      if (
        state.mode !== "single" || doc?.manual || state.scope !== "page" ||
        doc?.snapshot?.scope !== "page" ||
        state.disconnected || state.started || state.pending
      ) {
        return Promise.reject(
          Object.assign(new Error("RESTRICTED_PAGE"), { code: "RESTRICTED_PAGE" }),
        );
      }
      return client.previewRules(doc.itemId, {
        rules: template.rules || [],
        excludeRuleIds: template.excludeRuleIds || [],
      });
    },
    onChange(template) {
      if (state.mode === "batch") return;
      state.template = { ...template };
      state.templateEdited = true;
      if (selectionOnly()) {
        state.template.includeTitle = false;
        state.template.includeSource = false;
      }
      syncOptions();
      if (
        state.mode !== "batch" && template.scope && !selectionOnly() &&
        ["page", "article"].includes(template.scope)
      ) {
        state.scope = template.scope;
        scopeGroup.set(state.scope);
      }
      scheduleConversion();
    },
    source: null,
  });
  const client = createMarkdownClient({
    source: ctx.params.get("source"),
    onReady({ mode, scope, total, items } = {}) {
      state.mode = mode === "batch" || Number(total) > 1 ? "batch" : "single";
      drafts = createMarkdownDrafts({ mode: state.mode });
      state.total = Number(total) || 1;
      state.scope = scope === "selection" ? "selection" : scope === "article" ? "article" : "page";
      scopeGroup.set(state.scope);
      if (Array.isArray(items)) {
        state.docs = items.map((item, index) => ({
          itemId: typeof item === "object" ? (item.itemId ?? item.id ?? index) : item,
          title: typeof item === "object" ? item.title : "",
          status: "pending",
        }));
      }
      ctx.status(label("Loading"));
      render();
    },
    async onSnapshot({ itemId, generation, snapshot, targets, template, capturedRules }) {
      let doc = state.docs.find((entry) => entry.itemId === itemId);
      if (!doc) {
        doc = { itemId };
        state.docs.push(doc);
      }
      Object.assign(doc, {
        generation,
        snapshot,
        targets,
        template,
        capturedRules,
        status: "received",
        result: null,
        outline: null,
      });
      const first = state.active === null;
      if (first) state.active = itemId;
      if (first && template && !state.templateEdited) {
        state.template = { ...template };
        if (
          state.mode !== "batch" && snapshot.scope !== "selection" &&
          ["page", "article"].includes(template.scope)
        ) {
          state.scope = template.scope;
          scopeGroup.set(state.scope);
        }
      }
      if (snapshot.scope === "selection") {
        state.scope = "selection";
        scopeGroup.set("selection");
        state.template.includeTitle = false;
        state.template.includeSource = false;
      }
      if (first) setTemplateSource(doc);
      syncOptions();
      if (state.mode === "batch") await convertBatchDocument(doc);
      else scheduleConversion();
    },
    onProgress() {
      render();
    },
    onFailure({ itemId, code, retryable } = {}) {
      if (code === "NO_SOURCE") {
        state.started = false;
        state.mode = "single";
        state.total = 1;
        state.active = "blank";
        state.docs = [{
          itemId: "blank",
          manual: true,
          status: "ready",
          snapshot: { version: 1, scope: "page", title: "", assets: [] },
          targets: [],
          result: { markdown: "", parts: [], usedAssetIds: [], warnings: [] },
        }];
        const ticket = drafts.begin("blank", ++state.generation);
        drafts.replaceOriginal("blank", "", ticket);
        ctx.status("");
        render();
        source?.focus();
        return;
      }
      if (code === "DISCONNECTED") {
        state.disconnected = true;
        state.started = false;
        for (const item of state.docs) {
          if (item.status === "pending") {
            item.status = "failed";
            item.error = "DISCONNECTED";
            item.retryable = false;
          }
        }
        if (current()?.snapshot) setTemplateSource(current());
        ctx.status(label("Disconnected"), { warning: true });
        render();
        return;
      }
      const doc = state.docs.find((entry) => entry.itemId === itemId);
      if (doc) {
        doc.status = "failed";
        doc.error = code;
        doc.retryable = retryable === true;
        if (state.active === null) state.active = itemId;
        empty.textContent = failureText(code);
        ctx.status(failureText(code), { error: code !== "NO_JOB" });
      } else if (code === "NO_JOB") {
        state.started = false;
        empty.textContent = label("NoSource");
        ctx.status(label("NoSource"));
      } else {
        state.disconnected = code === "DISCONNECTED";
        state.started = false;
        ctx.status(failureText(code), { error: true });
      }
      state.failed = state.docs.filter((entry) => entry.status === "failed").length;
      render();
    },
    onDone() {
      state.started = false;
      if (state.mode === "batch" && docsWithResults().length) {
        ctx.status(label("Ready"), { ok: true });
      }
      render();
    },
  });

  function option(name, id, checked) {
    const element = node("label", "md-option");
    const input = node("input");
    input.type = "checkbox";
    input.id = id;
    input.checked = checked;
    element.append(input, node("span", "", label(name)));
    input.addEventListener("change", optionsChanged);
    return { element, input };
  }

  function optionsChanged() {
    state.approvedDraft = null;
    if (!current()?.manual && !approveReplacement()) {
      syncOptions();
      return;
    }
    state.templateEdited = true;
    state.template = {
      ...state.template,
      includeTitle: titleOption.input.checked,
      includeSource: sourceOption.input.checked,
      codeFence: fence.value,
    };
    scheduleConversion();
  }
  fence.addEventListener("change", optionsChanged);

  function syncOptions() {
    titleOption.input.checked = Boolean(state.template.includeTitle);
    sourceOption.input.checked = Boolean(state.template.includeSource);
    const selection = selectionOnly();
    titleOption.input.disabled = selection;
    sourceOption.input.disabled = selection;
    fence.value = state.template.codeFence === "tilde" ? "tilde" : "backtick";
  }
  function current() {
    return state.docs.find((doc) => doc.itemId === state.active);
  }
  function approveReplacement() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft?.dirty && !doc?.composing) return true;
    if (
      state.approvedDraft?.itemId === doc.itemId &&
      state.approvedDraft.revision === (doc.revision || 0)
    ) return true;
    if (!globalThis.confirm(label("UnsavedConfirm"))) return false;
    state.approvedDraft = { itemId: doc.itemId, revision: doc.revision || 0 };
    return true;
  }

  function activateEditor(doc) {
    const draft = doc && drafts.get(doc.itemId);
    if (!draft) {
      if (source) {
        source.hidden = true;
        source.removeAttribute("id");
      }
      source = null;
      return;
    }
    let editor = editorElements.get(doc.itemId);
    if (!editor) {
      editor = node("textarea", "md-source");
      editor.spellcheck = false;
      editor.placeholder = label("BlankPlaceholder");
      editor.setAttribute("aria-label", label("Source"));
      editor.value = draft.value;
      editor.addEventListener("compositionstart", () => {
        doc.composing = true;
        doc.revision = (doc.revision || 0) + 1;
        drafts.touch(doc.itemId);
        state.approvedDraft = null;
        ++state.copyGeneration;
      });
      editor.addEventListener("compositionend", () => {
        doc.composing = false;
        if (drafts.get(doc.itemId)?.value !== editor.value) {
          doc.revision = (doc.revision || 0) + 1;
          doc.editedSinceOriginal = true;
          doc.tracker?.input(editor.value);
          drafts.update(doc.itemId, editor.value);
          ++state.copyGeneration;
          cancelArchive();
        }
        if (current() === doc) updateDraftFeedback();
        if (current() === doc) scheduleDraftPreview();
      });
      editor.addEventListener("beforeinput", (event) => {
        doc.tracker?.beforeInput({
          start: editor.selectionStart,
          end: editor.selectionEnd,
          inputType: event.inputType,
          value: editor.value,
        });
      });
      editor.addEventListener("input", () => {
        ++state.copyGeneration;
        doc.revision = (doc.revision || 0) + 1;
        doc.editedSinceOriginal = true;
        doc.tracker?.input(editor.value);
        drafts.update(doc.itemId, editor.value);
        state.approvedDraft = null;
        cancelArchive();
        copyFallback.hidden = true;
        if (current() === doc) updateDraftFeedback();
        if (current() === doc) scheduleDraftPreview();
      });
      editorElements.set(doc.itemId, editor);
      sourceHost.append(editor);
    }
    if (source !== editor) {
      ++state.copyGeneration;
      if (source) {
        source.hidden = true;
        source.removeAttribute("id");
      }
      source = editor;
      source.id = "markdown-source";
    }
    if (!doc.composing && editor.value !== draft.value) editor.value = draft.value;
    editor.hidden = false;
  }

  function replaceEditorText(value) {
    const doc = current();
    if (!doc || !source) return;
    source.focus();
    source.setSelectionRange(0, source.value.length);
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, value);
    } catch { /* 使用标准文本框回退。 */ }
    if (!inserted) {
      source.setRangeText(value, 0, source.value.length, "end");
      source.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function restoreOriginal() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft?.dirty || !globalThis.confirm(label("RestoreConfirm"))) return;
    replaceEditorText(draft.original);
    if (source?.value === draft.original && drafts.get(doc.itemId)?.value === draft.original) {
      resetTracker(doc);
    }
    updateDraftFeedback();
  }

  function clearDraft() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft || !draft.value) return;
    if (draft.dirty && !globalThis.confirm(label("ClearConfirm"))) return;
    replaceEditorText("");
  }

  function resetTracker(doc) {
    doc.editedSinceOriginal = false;
    try {
      doc.tracker = doc.manual ? null : createEditedDraftTracker(doc.result, doc.itemId);
    } catch {
      doc.tracker = null;
    }
  }

  function selectionOnly() {
    return state.scope === "selection" || current()?.snapshot?.scope === "selection";
  }
  function docsWithResults() {
    return state.docs.filter((doc) => doc.result && drafts.get(doc.itemId));
  }
  function incomplete() {
    return state.mode === "batch" && docsWithResults().length < state.total;
  }
  function confirmPartial() {
    return !incomplete() || globalThis.confirm(label("BatchPartial"));
  }
  function combined() {
    return docsWithResults().map((doc) => drafts.get(doc.itemId).value).join("\n\n---\n\n");
  }
  function cancelArchive() {
    state.archiveView?.destroy();
    state.archiveView = null;
    archiveContainer.replaceChildren();
  }

  async function chooseScope(scope) {
    if (selectionOnly() && scope !== "selection") return;
    state.approvedDraft = null;
    if (!approveReplacement()) {
      scopeGroup.set(state.scope);
      return;
    }
    if (scope === "region") {
      state.previousRegionView = {
        scope: state.scope,
        selectedBlock: state.selectedBlock,
        view: state.view,
      };
    }
    cancelArchive();
    state.scope = scope;
    state.selectedBlock = null;
    state.editing = scope === "region";
    state.region = { include: new Set(), exclude: new Set(), history: [], current: null };
    if (scope === "region") {
      const request = ++state.generation;
      converter.cancel();
      state.pending = true;
      state.regionPreviewBlocks = [];
      state.view = "preview";
      resultTabs.set("preview");
      ctx.status(label("Converting"));
      render();
      try {
        const doc = current();
        const result = await converter.convert({
          snapshot: doc.snapshot,
          selectionSpec: { kind: "page" },
          template: templateFor(doc),
          locale: globalThis.BrowserToolboxI18n.locale(),
          generation: request,
        });
        if (request !== state.generation || state.disposed) return;
        state.regionPreviewBlocks = result.previewBlocks;
        doc.outline = result.outline;
        state.pending = false;
        ctx.status(label("ChooseRegion"));
        render();
        state.previewHandle?.focusFirst();
      } catch (_) {
        if (request !== state.generation || state.disposed) return;
        state.pending = false;
        ctx.status(label("Failed"), { error: true });
        render();
      }
    } else if (scope === "section" || scope === "table") {
      ++state.generation;
      converter.cancel();
      state.pending = false;
      if (compact?.matches) outlinePane.open = true;
      render();
      outline.querySelector("button")?.focus();
    } else scheduleConversion();
  }

  function selectionSpec(doc) {
    if (state.scope === "article" && Number.isInteger(doc?.articleBlockId)) {
      return { kind: "article", blockId: doc.articleBlockId };
    }
    if (state.scope === "section" || state.scope === "table") {
      return { kind: state.scope, blockId: state.selectedBlock };
    }
    if (state.scope === "region") {
      return {
        kind: "region",
        includeIds: [...state.region.include],
        excludeIds: [...state.region.exclude],
      };
    }
    return { kind: state.scope };
  }

  function setTemplateSource(doc) {
    let url;
    try {
      url = new URL(doc?.snapshot?.source);
    } catch { /* 选区与无来源页面没有地址。 */ }
    templateView.setSource({
      host: url?.hostname || "",
      path: url?.pathname || "",
      snapshot: doc?.snapshot,
      capturedRules: doc?.capturedRules || [],
      allowRulePreview: !doc?.manual && state.mode === "single" && state.scope === "page" &&
        doc?.snapshot?.scope === "page" && !state.disconnected && !state.started && !state.pending,
    });
  }

  function templateFor(doc) {
    const template = {
      ...(state.templateEdited ? state.template : doc.template || state.template),
    };
    if (doc.snapshot.scope === "selection") {
      template.includeTitle = false;
      template.includeSource = false;
    }
    // 不把另一份采集规则的同名编号误当成当前模板的命中。
    if (JSON.stringify(template.rules || []) !== JSON.stringify(doc.capturedRules || [])) {
      template.rules = [];
      template.includeRuleIds = [];
      template.excludeRuleIds = [];
    }
    return template;
  }

  function failureText(code) {
    const keys = {
      NO_JOB: "NoSource",
      SOURCE_CHANGED: "SourceChanged",
      SELECTION_LOST: "SelectionLost",
      RESTRICTED_PAGE: "Restricted",
      TOOLS_DISABLED: "ToolsDisabled",
      LIMIT_EXCEEDED: "Limit",
      CANCELLED: "Canceled",
      DISCONNECTED: "Disconnected",
      JOB_EXPIRED: "SourceChanged",
    };
    return label(keys[code] || "Failed");
  }

  async function convertBatchDocument(doc) {
    const request = ++state.generation;
    const ticket = drafts.begin(doc.itemId, request);
    state.pending = true;
    ctx.status(label("Converting"));
    render();
    try {
      const result = await converter.convert({
        snapshot: doc.snapshot,
        selectionSpec: selectionSpec(doc),
        template: templateFor(doc),
        namespace: `p${state.docs.indexOf(doc) + 1}`,
        locale: globalThis.BrowserToolboxI18n.locale(),
        generation: request,
      });
      if (request !== state.generation || state.disposed) return;
      const bytes = batchDocumentBytes(result, doc.snapshot, doc.targets);
      if (exceedsBatchBudget(state.batchBytes, doc.accountedBytes || 0, bytes)) {
        throw Object.assign(new Error("LIMIT_EXCEEDED"), { code: "LIMIT_EXCEEDED" });
      }
      state.batchBytes += bytes - (doc.accountedBytes || 0);
      doc.accountedBytes = bytes;
      doc.result = {
        markdown: result.markdown,
        parts: result.parts,
        usedAssetIds: result.usedAssetIds,
        warnings: result.warnings,
      };
      doc.status = "ready";
      doc.retryable = false;
      drafts.replaceOriginal(doc.itemId, result.markdown, ticket);
      ++state.copyGeneration;
      resetTracker(doc);
      state.previewKey = "";
    } catch (error) {
      if (request !== state.generation || state.disposed) return;
      doc.result = null;
      doc.status = "failed";
      doc.error = error?.code || "WORKER_FAILED";
      doc.retryable = false;
      ctx.status(failureText(doc.error), { error: true });
    } finally {
      if (request === state.generation && !state.disposed) {
        // 批量仅保留输出片段和附件清单，不保留每页的原始块树。
        if (doc.status === "ready") {
          const { version, scope, title, source, assets } = doc.snapshot;
          doc.snapshot = { version, scope, title, source, assets };
        } else {
          doc.snapshot = null;
          doc.targets = null;
        }
        doc.template = null;
        doc.capturedRules = null;
        state.pending = false;
        render();
      }
    }
  }

  function cancelBatch() {
    ++state.generation;
    converter.cancel();
    cancelArchive();
    client.cancel();
    state.started = false;
    state.pending = false;
    state.disconnected = true;
    for (const doc of state.docs) {
      if (doc.status !== "ready" && doc.status !== "failed") {
        doc.status = "failed";
        doc.error = "CANCELLED";
        doc.snapshot = null;
        doc.targets = null;
        doc.retryable = false;
      }
    }
    ctx.status(label("Canceled"), { warning: true });
    render();
  }

  function retryDocument(doc) {
    if (!doc?.retryable || state.started) return;
    if (doc.retryable === "convert") {
      scheduleConversion();
      return;
    }
    if (state.disconnected) return;
    doc.status = "pending";
    state.started = true;
    ctx.status(label("Loading"));
    client.retry(doc.itemId);
    render();
  }

  async function scheduleConversion() {
    if (current()?.manual) {
      render();
      return;
    }
    if (!approveReplacement()) return;
    cancelArchive();
    const request = ++state.generation;
    converter.cancel();
    if (!state.docs.some((doc) => doc.snapshot)) {
      render();
      return;
    }
    if ((state.scope === "section" || state.scope === "table") && state.selectedBlock === null) {
      render();
      return;
    }
    state.pending = true;
    ctx.status(label("Converting"));
    render();
    let failure = null;
    for (const [index, doc] of state.docs.entries()) {
      if (!doc.snapshot) continue;
      const revision = doc.revision || 0;
      const approved = state.approvedDraft?.itemId === doc.itemId &&
        state.approvedDraft.revision === revision;
      const ticket = drafts.begin(doc.itemId, request);
      try {
        const result = await converter.convert({
          snapshot: doc.snapshot,
          selectionSpec: selectionSpec(doc),
          template: templateFor(doc),
          namespace: state.mode === "batch" ? `p${index + 1}` : undefined,
          locale: globalThis.BrowserToolboxI18n.locale(),
          generation: request,
        });
        if (request !== state.generation || state.disposed) return;
        drafts.replaceOriginal(doc.itemId, result.markdown, ticket);
        ++state.copyGeneration;
        if (approved && (doc.revision || 0) === revision) drafts.restore(doc.itemId);
        doc.result = result;
        doc.outline = result.outline;
        doc.status = "ready";
        state.previewKey = "";
        if ((doc.revision || 0) === revision && drafts.get(doc.itemId)?.value === result.markdown) {
          resetTracker(doc);
        } else {
          doc.tracker = null;
          doc.editedSinceOriginal = true;
        }
        state.approvedDraft = null;
      } catch (error) {
        if (request !== state.generation || state.disposed) return;
        state.approvedDraft = null;
        failure = error?.code || "WORKER_FAILED";
        doc.status = "failed";
        doc.error = failure;
        doc.retryable = "convert";
      }
    }
    if (request !== state.generation || state.disposed) return;
    state.pending = false;
    if (failure) ctx.status(failureText(failure), { error: true });
    else {ctx.status(label(docsWithResults().length ? "Ready" : "Empty"), {
        ok: Boolean(docsWithResults().length),
      });}
    render();
    if (state.locate !== null) {
      const id = state.locate;
      state.locate = null;
      state.previewHandle?.focusBlock(id);
    }
  }

  function updateDraftFeedback() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    const summary = drafts.summary();
    const withinLimit = summary.withinLimit && (state.mode !== "batch" ||
      summary.bytes + Math.max(0, docsWithResults().length - 1) * "\n\n---\n\n".length <=
        summary.limit);
    const hasOutput = !state.pending && !state.editing &&
      !(state.mode === "batch" && state.started) &&
      docsWithResults().length > 0 && withinLimit &&
      !((state.scope === "section" || state.scope === "table") && state.selectedBlock === null);
    copy.disabled = download.disabled = archive.disabled = !hasOutput;
    edited.textContent = draft?.dirty ? label("Edited") : "";
    restore.disabled = !draft?.dirty;
    clear.disabled = !draft?.value;
    const staleTable = Boolean(draft?.dirty && doc?.result?.tableData);
    csv.disabled = staleTable || doc?.status !== "ready" || !doc?.result?.tableData?.csv;
    tsv.disabled = staleTable || doc?.status !== "ready" || !doc?.result?.tableData?.tsv;
    csvWarning.textContent = staleTable
      ? label("EditTableStale")
      : (doc?.result?.tableData?.warnings || []).map(warningText).join(" ");
    if (draft && !withinLimit) ctx.status(label("EditLimit"), { error: true });
    else if (footer.querySelector("#tool-status")?.textContent === label("EditLimit")) {
      ctx.status(label(draft?.dirty ? "Edited" : "Ready"));
    }
    if (doc && doc.lastDirty !== Boolean(draft?.dirty)) {
      doc.lastDirty = Boolean(draft?.dirty);
      renderDifferences(doc.result);
      if (state.mode !== "batch") {
        if (draft?.dirty || !doc.result?.stats) ctx.stats();
        else ctx.stats(label("Stats", doc.result.stats));
      }
    }
  }

  function renderDraftPreview() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft) {
      preview.replaceChildren();
      previewWarning.textContent = "";
      return;
    }
    const cacheKey = `${String(doc.itemId)}:${doc.revision || 0}:${state.generation}`;
    if (state.previewKey === cacheKey) return;
    state.previewKey = cacheKey;
    if (
      doc.snapshot?.scope === "selection" && !doc.editedSinceOriginal && doc.result?.previewBlocks
    ) {
      previewWarning.textContent = "";
      state.previewHandle = renderMarkdownPreview(preview, doc.result.previewBlocks, { t });
      return;
    }
    const outcome = renderEditedMarkdown(preview, draft.value, { t });
    previewWarning.textContent = outcome.ok
      ? ""
      : label(outcome.code === "LIMIT_EXCEEDED" ? "PreviewLimit" : "Failed");
    state.previewHandle = {
      focusBlock(id) {
        const entry = doc.outline?.find((item) => item.id === id);
        if (!entry) return false;
        const nodes = entry.kind === "table"
          ? [...preview.querySelectorAll("table")]
          : [...preview.querySelectorAll("h1,h2,h3,h4,h5,h6")];
        const sameHeadings = entry.kind === "heading"
          ? nodes.filter((item) => item.textContent.trim() === entry.label.trim())
          : [];
        const headingOrdinal = (doc.outline || []).filter((item) =>
          item.kind === "heading" &&
          item.label.trim() === entry.label.trim()
        ).findIndex((item) => item.id === id);
        const match = entry.kind === "table"
          ? (nodes.length === 1 ? nodes[0] : nodes[
            (doc.outline || []).filter((item) => item.kind === "table").findIndex((item) =>
              item.id === id
            )
          ])
          : sameHeadings.length === 1
          ? sameHeadings[0]
          : sameHeadings[headingOrdinal];
        if (!match) return false;
        match.scrollIntoView({ block: "center" });
        return true;
      },
    };
  }

  function scheduleDraftPreview() {
    clearTimeout(state.previewTimer);
    if (state.view !== "preview" || state.editing || current()?.composing) return;
    state.previewTimer = setTimeout(() => {
      if (!state.disposed && state.view === "preview" && !state.editing) renderDraftPreview();
    }, 100);
  }

  function updateView() {
    sourceHost.hidden = state.view !== "source" || state.editing;
    preview.hidden = state.view !== "preview" && !state.editing;
    previewWarning.hidden = state.view !== "preview" || state.editing;
    resultTabs.element.hidden = state.editing;
    if (state.view === "preview" && !state.editing) renderDraftPreview();
  }

  function render() {
    const doc = current();
    const snapshot = doc?.snapshot;
    const result = doc?.result;
    activateEditor(doc);
    const manual = Boolean(doc?.manual);
    page.classList.toggle("is-markdown-manual", manual);
    outlinePane.hidden = diffPane.hidden = manual;
    if (manual && templateButton.parentElement !== editorActions) {
      editorActions.prepend(templateButton);
    } else if (!manual && templateButton.parentElement !== toolbar) {
      toolbar.insertBefore(templateButton, outputOptions);
    }
    toolbar.hidden = manual;
    const allowed = !manual && state.mode === "single" && state.scope === "page" &&
      snapshot?.scope === "page" && !state.disconnected && !state.started && !state.pending;
    if (state.rulePreviewAllowed !== allowed) {
      state.rulePreviewAllowed = allowed;
      templateView.setRulePreviewAllowed(allowed);
    }
    subtitle.textContent = snapshot ? displaySource(snapshot) : "";
    notice.textContent = [
      label(manual ? "BlankSaveHint" : "NetworkNotice"),
      state.disconnected ? label("Disconnected") : "",
    ]
      .filter(Boolean).join(" ");
    const batch = state.mode === "batch";
    updateDraftFeedback();
    back.hidden = manual;
    back.disabled = !doc || manual || doc.error === "NO_JOB" || state.disconnected;
    retrySingle.hidden = batch || !doc?.retryable;
    retrySingle.disabled = state.started || (state.disconnected && doc?.retryable !== "convert");
    stop.hidden = state.mode !== "batch" || !state.started;
    templateButton.hidden = outputOptions.hidden = batch;
    if (manual) outputOptions.hidden = true;
    templateButton.disabled = state.editing;
    if (state.editing) outputOptions.hidden = true;
    batchHint.hidden = !batch;
    resultTabs.buttons.get("preview").hidden = false;
    scopeGroup.element.hidden = Boolean(doc?.manual);
    for (const [id, element] of scopeGroup.buttons) {
      const selection = selectionOnly();
      element.hidden = selection ? id !== "selection" : id === "selection" ||
        (batch && id !== state.scope);
      element.disabled = !snapshot || batch;
    }
    batchHeading.hidden = batchList.hidden = !batch;
    renderBatch();
    renderOutline(doc?.outline);
    renderDifferences(result);
    tableActions.hidden = state.scope !== "table" || !result?.tableData;
    empty.hidden = Boolean(snapshot);
    if (!snapshot) {
      empty.textContent = doc?.status === "failed"
        ? failureText(doc.error)
        : state.disconnected
        ? label("Disconnected")
        : empty.textContent || label("Loading");
    }
    if (state.scope === "section" && state.selectedBlock === null) {
      empty.hidden = false;
      empty.textContent = label("ChooseHeading");
    } else if (state.scope === "table" && state.selectedBlock === null) {
      empty.hidden = false;
      empty.textContent = label("ChooseTable");
    } else if (snapshot && doc?.status === "failed") {
      empty.hidden = false;
      empty.textContent = failureText(doc.error);
    } else if (
      result?.warnings?.some((item) => item.code === "EMPTY_SCOPE") &&
      !drafts.get(doc.itemId)?.dirty
    ) {
      empty.hidden = false;
      empty.textContent = label("Empty");
    } else if (snapshot && !result && !state.pending && !state.editing) {
      empty.hidden = false;
      empty.textContent = label("Empty");
    }
    editControls.hidden = editHint.hidden = !state.editing;
    undo.disabled = !state.region.history.length;
    parent.disabled = state.region.current === null;
    apply.disabled = !state.region.include.size;
    if (state.editing) {
      state.previewKey = "";
      state.previewHandle = renderMarkdownPreview(preview, state.regionPreviewBlocks, {
        editable: true,
        selected: (id) => state.region.include.has(id) || state.region.exclude.has(id),
        onCurrent: (id) => {
          state.region.current = id;
          parent.disabled = false;
        },
        onToggle: toggleRegion,
        onApply: applyRegion,
        onCancel: cancelRegion,
        t,
      });
    }
    updateView();
    if (batch) {
      ctx.stats(label("BatchStatus", { done: docsWithResults().length, total: state.total }));
    } else if (result?.stats && !drafts.get(doc.itemId)?.dirty) {
      ctx.stats(label("Stats", result.stats));
    } else ctx.stats();
  }

  function renderBatch() {
    batchList.replaceChildren();
    for (const [index, doc] of state.docs.entries()) {
      const row = node("div", "md-batch-row");
      const title = node(
        "button",
        "md-list-button",
        `${index + 1}. ${doc.snapshot?.title || doc.title || label("Page")}`,
      );
      title.type = "button";
      title.setAttribute("aria-current", String(doc.itemId === state.active));
      title.addEventListener("click", () => {
        state.active = doc.itemId;
        render();
      });
      row.append(title);
      const stateName = doc.status === "ready"
        ? "PageReady"
        : doc.status === "failed"
        ? "PageFailed"
        : "PagePending";
      const status = node("span", "md-batch-status", label(stateName));
      row.append(status);
      if (doc.status === "failed" && doc.retryable) {
        const retry = button("Retry", `markdown-retry-${index}`, () => retryDocument(doc));
        retry.disabled = state.started || state.disconnected;
        row.append(retry);
      }
      batchList.append(row);
    }
  }

  function renderOutline(entries) {
    outline.replaceChildren();
    const blocks = (entries || []).filter((block) => ["heading", "table"].includes(block.kind));
    if (!blocks.length) {
      outline.append(node("p", "md-side-empty", label("NoOutline")));
      return;
    }
    for (const block of blocks) {
      const title = block.label || (block.kind === "table" ? label("Table") : `#${block.id}`);
      const item = node("button", "md-list-button", title);
      item.type = "button";
      item.dataset.blockId = String(block.id);
      item.style.setProperty("--md-outline-level", String(Math.min(4, Number(block.level) || 1)));
      item.setAttribute(
        "aria-label",
        `${block.kind === "table" ? label("Table") : label("Section")}: ${title}`,
      );
      item.addEventListener("click", () => {
        if (
          state.scope === "section" && block.kind === "heading" ||
          state.scope === "table" && block.kind === "table"
        ) {
          if (!approveReplacement()) return;
          state.selectedBlock = block.id;
          scheduleConversion();
          if (compact?.matches) {
            outlinePane.open = false;
            scopeGroup.buttons.get(state.scope)?.focus();
          }
        } else {
          state.view = "preview";
          resultTabs.set("preview");
          updateView();
          if (!state.previewHandle?.focusBlock(block.id)) {
            ctx.status(label("PreviewLocateMissing"), { warning: true });
          }
        }
      });
      outline.append(item);
    }
  }

  function renderDifferences(result) {
    differences.replaceChildren();
    if (current() && drafts.get(current().itemId)?.dirty) {
      differences.append(node("p", "md-side-empty", label("EditedDiffHint")));
      return;
    }
    const mapping = {
      HEADING_REMOVED: "DiffHeading",
      TABLE_REMOVED: "DiffTable",
      CODE_REMOVED: "DiffCode",
      IMAGE_REMOVED: "DiffImage",
    };
    const entries = Array.isArray(result?.diff) ? result.diff : [];
    if (!entries.length) differences.append(node("p", "md-side-empty", label("NoDifferences")));
    for (const entry of entries) {
      const item = node("div", "md-diff-entry");
      item.append(node("strong", "", label(mapping[entry.code] || "WarningGeneric")));
      if (entry.label) item.append(node("p", "", entry.label));
      const locate = button("Locate", undefined, () => {
        state.approvedDraft = null;
        if (!approveReplacement()) return;
        state.scope = "page";
        scopeGroup.set("page");
        state.view = "preview";
        resultTabs.set("preview");
        state.locate = entry.blockId;
        scheduleConversion();
      });
      locate.disabled = selectionOnly();
      item.append(locate);
      differences.append(item);
    }
    if (result?.warnings?.length) {
      differences.append(node("h2", "md-side-heading", label("Warnings")));
      for (const warning of result.warnings) {
        const description = node("p", "md-warning", warningText(warning));
        if (warning?.code) description.dataset.warning = String(warning.code);
        differences.append(description);
      }
    }
    if (
      state.scope === "article" && result?.warnings?.some((item) => item.code === "NO_ARTICLE") &&
      result.articleCandidates?.length
    ) {
      differences.append(node("h2", "md-side-heading", label("ArticleCandidates")));
      differences.append(node("p", "md-side-empty", label("ArticleCandidateHint")));
      for (const candidate of result.articleCandidates) {
        const candidateButton = node("button", "md-list-button", candidateLabel(candidate));
        candidateButton.type = "button";
        candidateButton.addEventListener("click", () => {
          state.approvedDraft = null;
          if (!approveReplacement()) return;
          current().articleBlockId = candidate.id;
          scheduleConversion();
        });
        differences.append(candidateButton);
      }
    }
  }

  function candidateLabel(candidate) {
    const blocks = current()?.snapshot?.blocks || [];
    const byId = new Map(blocks.map((block) => [block.id, block]));
    const heading = (current()?.outline || []).find((entry) => {
      if (entry.kind !== "heading") return false;
      for (
        let parent = byId.get(entry.id)?.parent;
        parent != null;
        parent = byId.get(parent)?.parent
      ) {
        if (parent === candidate.id) return true;
      }
      return false;
    });
    return heading?.label || `${label("RegionGroup")} #${candidate.id}`;
  }

  function warningText(warning) {
    const mapping = {
      NO_ARTICLE: "WarningNoArticle",
      EMPTY_SCOPE: "WarningEmptyScope",
      MATH_SOURCE_MISSING: "WarningMath",
      TABLE_SIMPLIFIED: "WarningTable",
      TABLE_SPANS_EXPANDED: "WarningSpan",
      SPREADSHEET_FORMULA: "WarningFormula",
      ASSET_MISSING: "WarningAsset",
      ASSET_UNAVAILABLE_IN_MD: "WarningAsset",
    };
    return label(mapping[warning?.code] || "WarningGeneric");
  }

  function rememberRegion() {
    state.region.history.push({
      include: [...state.region.include],
      exclude: [...state.region.exclude],
    });
  }
  function toggleRegion(id) {
    rememberRegion();
    const target = state.region[modeSelect.value];
    const other = state.region[modeSelect.value === "include" ? "exclude" : "include"];
    if (target.has(id)) target.delete(id);
    else {
      other.delete(id);
      target.add(id);
    }
    undo.disabled = false;
    apply.disabled = !state.region.include.size;
    state.previewHandle?.refreshSelection();
  }
  function chooseParent() {
    const block = current()?.snapshot?.blocks?.find((entry) => entry.id === state.region.current);
    if (Number.isInteger(block?.parent)) {
      state.region.current = block.parent;
      toggleRegion(block.parent);
      state.previewHandle?.focusBlock(block.parent);
    }
  }
  function undoRegion() {
    const previous = state.region.history.pop();
    if (!previous) return;
    state.region.include = new Set(previous.include);
    state.region.exclude = new Set(previous.exclude);
    undo.disabled = !state.region.history.length;
    apply.disabled = !state.region.include.size;
    state.previewHandle?.refreshSelection();
  }
  function applyRegion() {
    if (!state.region.include.size) {
      ctx.status(label("SelectionUnavailable"), { warning: true });
      return;
    }
    if (!approveReplacement()) return;
    state.editing = false;
    scheduleConversion();
  }
  function cancelRegion() {
    ++state.generation;
    converter.cancel();
    state.pending = false;
    state.approvedDraft = null;
    state.editing = false;
    const previous = state.previousRegionView;
    state.scope = previous?.scope || (selectionOnly() ? "selection" : "page");
    state.selectedBlock = previous?.selectedBlock ?? null;
    state.view = previous?.view || "source";
    scopeGroup.set(state.scope);
    resultTabs.set(state.view);
    render();
  }

  async function copyMarkdown() {
    if (!confirmPartial()) return;
    const value = combined();
    const request = ++state.copyGeneration;
    const success = await copyDraft(value, request);
    if (request !== state.copyGeneration || state.disposed) return;
    ctx.toast(t(success ? "toolCopied" : "toolCopyUnavailable"), !success);
    if (success) {
      copyFallback.hidden = true;
      return;
    }
    copyFallback.value = value;
    copyFallback.hidden = false;
    copyFallback.focus();
    copyFallback.select();
    ctx.status(label("CopyManualCombined"), { warning: true });
  }
  async function copyDraft(value, request) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      if (request !== state.copyGeneration || state.disposed) return false;
      const previous = document.activeElement;
      const input = node("textarea");
      input.value = value;
      input.readOnly = true;
      input.setAttribute("aria-hidden", "true");
      input.style.position = "fixed";
      input.style.opacity = "0";
      document.body.append(input);
      input.select();
      let success = false;
      try {
        success = document.execCommand("copy");
      } catch { /* 保留手动复制入口。 */ }
      input.remove();
      if (request === state.copyGeneration && previous?.isConnected) {
        previous.focus({ preventScroll: true });
      }
      return success;
    }
  }
  function downloadMarkdown() {
    if (!confirmPartial()) return;
    const value = combined();
    runtime.downloadText(
      value,
      filename(state.mode === "batch" ? "pages" : current()?.snapshot?.title, "md"),
      "text/markdown;charset=utf-8",
    );
    ctx.status(label("ExportStarted"));
  }
  function saveTable(format) {
    if (drafts.get(current()?.itemId)?.dirty || current()?.status !== "ready") return;
    const value = current()?.result?.tableData?.[format];
    if (!value) return;
    runtime.downloadText(
      value,
      filename(current()?.snapshot?.title || "table", format),
      format === "csv" ? "text/csv;charset=utf-8" : "text/tab-separated-values;charset=utf-8",
    );
    ctx.status(label("ExportStarted"));
  }
  async function focusSource(event) {
    if (!event?.isTrusted) return;
    try {
      await client.focusSource(current()?.itemId);
    } catch {
      ctx.status(label("SourceChanged"), { error: true });
    }
  }
  function openArchive() {
    const docs = docsWithResults().map((doc) => {
      if (!doc.manual && !doc.editedSinceOriginal) return doc;
      let draftProvenance;
      try {
        draftProvenance = doc.tracker?.snapshot();
      } catch { /* 无法证明附件来源时安全降级。 */ }
      return { ...doc, draft: drafts.get(doc.itemId).value, draftProvenance };
    });
    if (!docs.length || !confirmPartial()) return;
    cancelArchive();
    try {
      state.archiveView = mountArchiveView({
        container: archiveContainer,
        docs,
        t,
        locale: globalThis.BrowserToolboxI18n.locale(),
        failedDocuments: Math.max(0, state.total - docs.length),
        readPageImage: (itemId, assetId) => client.image(itemId, assetId),
        onSave: (blob, name) => {
          runtime.downloadBytes(blob, name, "application/zip");
          ctx.status(label("ExportStarted"));
        },
      });
    } catch (error) {
      archiveContainer.replaceChildren();
      ctx.status(label(error?.message === "ASSET_LIMIT" ? "ArchiveLimit" : "Failed"), {
        error: true,
      });
    }
  }

  function dispose() {
    state.disposed = true;
    ++state.generation;
    cancelArchive();
    converter.dispose();
    templateView.dispose();
    client.dispose();
    clearTimeout(state.previewTimer);
    drafts.clear();
    editorElements.clear();
    globalThis.removeEventListener("beforeunload", beforeUnload);
    compact?.removeEventListener("change", compactChanged);
  }
  function beforeUnload(event) {
    if (!drafts.summary().dirtyCount && !state.docs.some((doc) => doc.composing)) return;
    event.preventDefault();
    event.returnValue = "";
  }
  globalThis.addEventListener("beforeunload", beforeUnload);
  globalThis.addEventListener("pagehide", dispose, { once: true });
  syncOptions();
  render();
  return {
    async refresh() {
      state.started = true;
      ctx.status(label("Loading"));
      client.start();
    },
  };
}
