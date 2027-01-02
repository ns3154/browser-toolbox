// SPDX-License-Identifier: GPL-3.0-or-later
import { action, node, segments, t } from "./workbench_view.js";
import { mountReading, sendButton } from "./studio/markdown_edit/reading.js";
import { createMarkdownClient } from "./markdown/client.js";
import { createMarkdownConverter } from "./markdown/worker_client.js";
import { createMarkdownDrafts } from "./markdown/drafts.js";
import { connectTabFullTextDraft } from "./markdown/tab_full_text_draft_client.js";
import { renderEditedMarkdown } from "./markdown/editor_preview.js";
import {
  createEditedDraftTracker,
  markPreviewImages,
  prepareEditedDocument,
} from "./markdown/edited_archive.js";
import { createPreviewImageSession } from "./markdown/attachments.js";
import { renderMarkdownPreview } from "./markdown/preview.js";
import { mountTemplateView } from "./markdown/template_view.js";
import { mountArchiveView } from "./markdown/archive_view.js";
import { batchDocumentBytes, exceedsBatchBudget } from "./markdown/batch_budget.js";

const runtime = globalThis.BrowserToolboxToolRuntime;
const key = (name) => `toolMarkdown${name}`;
const label = (name, values) => t(key(name), values);

const RAIL_STORAGE_KEY = "bt.markdown.railExpanded";
const LINE_HEIGHT_PX = 24;
const EDITOR_PAD_TOP = 14;
const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS = Object.freeze({
  brand: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 10V9l2.5 3L12 9v6m3-3 2 2.5L19 12m-2-3v5.5",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18",
  outline: "M4 6h16M4 12h10M4 18h14",
  pages: "M8 4h11v13H8zM5 8v12h11",
  template: "M4 5h16v14H4zM4 10h16M10 10v9",
  options: "M5 6h14M5 12h14M5 18h14M9 4v4m6 2v4m-4 6v4",
  railCollapse: "M19 5v14M14 8l-4 4 4 4M10 12h9",
  railExpand: "M5 5v14M10 8l4 4-4 4M14 12H5",
  chevronLeft: "m14 7-5 5 5 5",
  chevronDown: "m7 9 5 5 5-5",
  chevronUp: "m7 14 5-5 5 5",
  assets: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Zm0 0v6h6M8 13h8M8 17h5",
  terminal: "m5 7 5 5-5 5M12 17h7",
  zoomOut: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 2-4.3-4.3M8 11h6",
  zoomIn: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 2-4.3-4.3M11 8v6M8 11h6",
  focus: "M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-9v4m0-7h.01",
  copy: "M9 9h10v11H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  check: "m5 13 4 4L19 7",
});

function svgIcon(name, className = "md-icon") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICON_PATHS[name] || ICON_PATHS.outline);
  svg.append(path);
  return svg;
}

function localizedText(zh, zhTw, ja, es, en) {
  const locale = String(globalThis.BrowserToolboxI18n?.locale?.() || "en").toLowerCase();
  if (locale.startsWith("zh-tw") || locale.startsWith("zh-hk") || locale.startsWith("zh_tw")) {
    return zhTw;
  }
  if (locale.startsWith("zh")) return zh;
  if (locale.startsWith("ja")) return ja;
  if (locale.startsWith("es")) return es;
  return en;
}

const splitLabel = () => localizedText("双栏", "雙欄", "分割", "Dividido", "Split");
const assetsTabLabel = () => t("markdownExportAssetsTab");
const renderModeLabel = () => localizedText("渲染模式", "渲染模式", "レンダリング", "Render", "Live");
const zoomOutLabel = () => localizedText("缩小预览字号", "縮小預覽字體", "文字を縮小", "Reducir texto", "Zoom out");
const zoomInLabel = () => localizedText("放大预览字号", "放大預覽字體", "文字を拡大", "Aumentar texto", "Zoom in");
const focusModeLabel = () => localizedText("专注模式", "專注模式", "フォーカス", "Enfoque", "Focus mode");
const imageNetworkNotice = () => localizedText(
  "原网页图片自动显示时可能访问图片网站。",
  "原網頁圖片自動顯示時可能連線至圖片網站。",
  "元ページの画像を表示する際、画像サイトに接続する場合があります。",
  "Al mostrar imágenes originales, se puede conectar con sus sitios.",
  "Displaying original images may contact their hosts.",
);
const noAssetsLabel = () => t("markdownExportNoAssets");

function filename(title, suffix) {
  // 以 UTF-16 码元处理，仅过滤 C0 和文件名保留字符，保留中文及代理对。
  const safe = String(title || "selection").replace(/[\\/:*?"<>|]|[^\x20-\uFFFF]/g, " ")
    .replace(/[. ]+$/g, "").trim().slice(0, 100);
  const name = !safe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe) ? "document" : safe;
  return `${name}.${suffix}`;
}

function displayUrl(snapshot) {
  const source = typeof snapshot?.source === "string" ? snapshot.source : snapshot?.source?.url;
  if (source) {
    try {
      const url = new URL(source);
      const path = url.pathname && url.pathname !== "/" ? url.pathname.replace(/\/$/, "") : "";
      return `${url.hostname}${path}`;
    } catch { /* 地址无效时回退标题。 */ }
  }
  return snapshot?.title || "";
}

function displayFileSlug(snapshot) {
  const source = typeof snapshot?.source === "string" ? snapshot.source : snapshot?.source?.url;
  if (source) {
    try {
      const url = new URL(source);
      const seg = url.pathname.split("/").filter(Boolean).pop();
      if (seg) return filename(seg.replace(/\.[^.]+$/, ""), "md");
    } catch { /* 忽略无效地址。 */ }
  }
  return filename(snapshot?.title || "document", "md");
}

function button(name, id, run, primary = false) {
  const glyphs = {
    Copy: "copy",
    Download: "download",
    Zip: "download",
    RestoreOriginal: "restore",
    Clear: "trash",
    Template: "grid",
  };
  return action(key(name), { id, run, primary, glyph: glyphs[name] });
}

function readRailPreference() {
  try {
    const stored = globalThis.localStorage?.getItem(RAIL_STORAGE_KEY);
    if (stored === "0") return false;
    if (stored === "1") return true;
  } catch { /* 忽略本地存储受限。 */ }
  return !globalThis.matchMedia?.("(max-width: 1180px)")?.matches;
}

function writeRailPreference(expanded) {
  try {
    globalThis.localStorage?.setItem(RAIL_STORAGE_KEY, expanded ? "1" : "0");
  } catch { /* 忽略本地存储受限。 */ }
}

function updateLineGutter(gutter, value) {
  const text = String(value || "");
  const count = Math.max(1, text ? text.split(/\r\n|\r|\n/).length : 1);
  const capped = Math.min(5000, count);
  const lines = Array.from({ length: capped }, (_, index) => index + 1);
  if (count > capped) lines.push("…");
  gutter.textContent = lines.join("\n");
  return count;
}

function enhancePreviewCodeBlocks(previewRoot, onCopyCode) {
  for (const pre of previewRoot.querySelectorAll("pre")) {
    if (pre.closest(".md-code-card")) continue;
    const lang = pre.dataset.language || "code";
    const card = node("div", "md-code-card");
    const head = node("div", "md-code-card-head");
    head.append(node("span", "md-code-lang", lang));
    const copyBtn = node("button", "md-code-copy");
    copyBtn.type = "button";
    const iconWrap = node("span", "md-code-copy-icon");
    iconWrap.append(svgIcon("copy", "md-icon"));
    const btnText = node("span", "", label("Copy"));
    copyBtn.append(iconWrap, btnText);
    copyBtn.addEventListener("click", async () => {
      const ok = await onCopyCode(pre.textContent || "");
      if (!ok) return;
      iconWrap.replaceChildren(svgIcon("check", "md-icon"));
      btnText.textContent = t("toolCopied");
      copyBtn.classList.add("is-copied");
      setTimeout(() => {
        if (!copyBtn.isConnected) return;
        iconWrap.replaceChildren(svgIcon("copy", "md-icon"));
        btnText.textContent = label("Copy");
        copyBtn.classList.remove("is-copied");
      }, 1400);
    });
    head.append(copyBtn);
    pre.parentNode?.insertBefore(card, pre);
    card.append(head, pre);
  }
}

export function mountMarkdown(ctx) {
  if (ctx.incoming) return mountReading(ctx);
  const { board, toolbar, footer } = ctx;
  const page = board.closest("main");
  page.classList.add("markdown-page");
  const header = page.querySelector(".workbench-header-actions");
  header.replaceChildren();

  // 顶部集成命令胶囊：来源 URL + 范围切换
  const commandCapsule = node("div", "md-command-capsule");
  const sourceChip = node("div", "md-source-chip");
  sourceChip.append(svgIcon("globe", "md-source-icon"));
  const subtitle = node("span", "md-source-title");
  sourceChip.append(subtitle);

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
  const capsuleSep = node("span", "md-capsule-sep");
  capsuleSep.setAttribute("aria-hidden", "true");
  commandCapsule.append(sourceChip, capsuleSep, scopeGroup.element);

  // 右侧工具与导出操作组
  const headerExport = node("div", "md-header-export");
  const templateButton = button("Template", "markdown-template", () => templateView.open());
  const outputOptions = node("details", "md-output-options");
  const summary = node("summary", "md-options-trigger");
  summary.append(svgIcon("options", "md-icon"), node("span", "", label("Options")));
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

  const download = button("Download", "markdown-download", downloadMarkdown);
  const archive = button("Zip", "markdown-archive", openArchive);
  const copy = button("Copy", "markdown-copy", copyMarkdown, true);
  headerExport.append(templateButton, outputOptions, download, archive, copy);
  header.append(commandCapsule, headerExport);

  // 点击页面空白处或按 Escape 关闭顶部选项弹层
  const onDocumentPointerDown = (event) => {
    if (outputOptions.open && !outputOptions.contains(event.target)) {
      outputOptions.open = false;
    }
  };
  const onDocumentKeyDown = (event) => {
    if (ctx.isCurrent?.() === false) return;
    if (event.key === "Escape" && outputOptions.open) {
      outputOptions.open = false;
      summary.focus({ preventScroll: true });
    }
  };
  document.addEventListener("pointerdown", onDocumentPointerDown);
  document.addEventListener("keydown", onDocumentKeyDown);

  // 主 IDE 工作区骨架：左侧可伸缩导航栏 + 大纲/批量侧栏 + 中央双栏工作区与底部诊断抽屉
  const layout = node("div", "md-layout");

  // 1. 最左侧可折叠导航栏（顶部展开/收缩切换 + 图标+文字 / 仅图标+悬停气泡）
  const rail = node("nav", "md-rail");
  rail.setAttribute("aria-label", label("Outline"));

  const railHead = node("div", "md-rail-head");
  const railToggle = node("button", "md-rail-item md-rail-toggle");
  railToggle.type = "button";
  const railToggleIconWrap = node("span", "md-rail-toggle-icon");
  const railToggleLabel = node("span", "md-rail-label");
  railToggle.append(railToggleIconWrap, railToggleLabel);
  railToggle.addEventListener("click", () => {
    state.railExpanded = !state.railExpanded;
    writeRailPreference(state.railExpanded);
    syncRailState();
  });
  railHead.append(railToggle);

  const railList = node("div", "md-rail-list");
  function railItem(id, iconName, text, onClick) {
    const btn = node("button", "md-rail-item");
    btn.type = "button";
    btn.dataset.rail = id;
    btn.dataset.tooltip = text;
    btn.setAttribute("aria-label", text);
    btn.append(svgIcon(iconName, "md-rail-icon"), node("span", "md-rail-label", text));
    const badge = node("span", "md-rail-badge");
    badge.hidden = true;
    btn.append(badge);
    btn.addEventListener("click", onClick);
    return { button: btn, badge };
  }

  const railOutline = railItem("outline", "outline", label("Outline"), () => {
    outlinePane.open = !outlinePane.open || state.railActive !== "outline";
    state.railActive = "outline";
    syncRailState();
  });
  const railBatch = railItem("batch", "pages", label("Pages"), () => {
    outlinePane.open = true;
    state.railActive = "batch";
    syncRailState();
    batchList.querySelector("button")?.focus();
  });
  const railTemplate = railItem("template", "template", label("Template"), () => {
    templateView.open();
  });
  const railOptions = railItem("options", "options", label("Options"), () => {
    state.drawerTab = "options";
    state.drawerOpen = true;
    state.drawerManual = true;
    syncDrawerState();
  });
  railList.append(
    railOutline.button,
    railBatch.button,
    railTemplate.button,
    railOptions.button,
  );
  rail.append(railHead, railList);

  // 2. 左侧文档大纲 / 批量页面侧栏
  const outlinePane = node("details", "md-side md-outline");
  outlinePane.open = true;
  const outlineSummary = node("summary", "md-side-summary");
  const outlineTitle = node("span", "md-side-title", label("Outline"));
  const outlineCount = node("span", "md-count-badge");
  outlineCount.hidden = true;
  const outlineChevron = svgIcon("chevronLeft", "md-side-chevron");
  outlineSummary.append(outlineTitle, outlineCount, outlineChevron);
  outlinePane.append(outlineSummary);
  const batchHeading = node("h2", "md-side-heading", label("Pages"));
  const batchList = node("div", "md-batch-list");
  const outline = node("div", "md-outline-list");
  outlinePane.append(batchHeading, batchList, outline);

  // 3. 中央主列：左右独立单层头部 + 双栏编辑器/预览 + 底部多标签诊断抽屉
  const workspaceCol = node("div", "md-workspace-col");

  const mainPane = node("section", "md-main");
  mainPane.setAttribute("aria-label", label("Preview"));
  const defaultDesktop = !globalThis.matchMedia?.("(max-width: 960px)")?.matches;
  const resultTabs = segments(
    "markdown-view",
    label("Preview"),
    [
      ["source", label("Source")],
      ["split", splitLabel()],
      ["preview", label("Preview")],
    ],
    defaultDesktop ? "split" : "source",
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
  const regionBanner = node("div", "md-region-banner");
  regionBanner.append(editHint, editControls);

  const batchHint = node("p", "md-batch-hint", label("BatchFrozen"));

  // 双栏容器：左源码（单层头部 + 行号槽 + 当前行高亮） + 右实时预览（单层头部 + 缩放/专注）
  const splitPanes = node("div", "md-split-panes");
  const splitHandle = node("div", "md-resize-handle md-split-handle");
  splitHandle.id = "markdown-split-resizer";
  splitHandle.tabIndex = 0;
  splitHandle.setAttribute("role", "separator");
  splitHandle.setAttribute("aria-orientation", "vertical");
  splitHandle.setAttribute("aria-controls", "markdown-source-pane");
  splitHandle.setAttribute(
    "aria-label",
    localizedText(
      "调整编辑与预览宽度",
      "調整編輯與預覽寬度",
      "編集とプレビューの幅を調整",
      "Ajustar el ancho del editor y la vista previa",
      "Resize editor and preview",
    ),
  );
  splitHandle.title = splitHandle.getAttribute("aria-label");

  // 左栏：源码
  const sourcePane = node("div", "md-pane md-pane-source");
  sourcePane.id = "markdown-source-pane";
  const sourceSubhead = node("div", "md-pane-subhead");
  const sourceTitle = node("span", "md-pane-title", label("Source"));
  const sourceMeta = node("div", "md-source-meta");
  const fileSlug = node("span", "md-file-slug");
  const edited = node("span", "md-edited");
  edited.id = "markdown-edited";
  edited.setAttribute("role", "status");
  edited.setAttribute("aria-live", "polite");
  const editorActions = node("div", "md-editor-actions");
  const restore = node("button", "md-inline-action", label("RestoreOriginal"));
  restore.type = "button";
  restore.id = "markdown-restore-original";
  restore.addEventListener("click", restoreOriginal);
  const clear = node("button", "md-inline-action", label("Clear"));
  clear.type = "button";
  clear.id = "markdown-clear";
  clear.addEventListener("click", clearDraft);
  editorActions.append(restore, clear);
  const send = sendButton(ctx, () => {
    const doc = current();
    if (send.disabled || doc?.composing || state.disposed || state.pending || state.editing ||
      !source || source.value !== drafts.get(doc?.itemId)?.value) return "";
    return source.value;
  });
  if (ctx.handoff && ctx.canHandoff?.("markdown.edit") !== false) {
    send.className = "md-inline-action";
    send.title = t("studio01Send");
    send.setAttribute("aria-label", send.title);
    send.textContent = "↗";
    editorActions.append(send);
  }
  const formatTag = node("span", "md-format-tag", "GFM");
  const sourceTabsSlot = node("div", "md-tabs-slot");
  sourceMeta.append(fileSlug, edited, editorActions, formatTag, sourceTabsSlot);
  sourceSubhead.append(sourceTitle, sourceMeta);

  const editorWrap = node("div", "md-editor-wrap");
  const gutter = node("pre", "md-gutter");
  gutter.setAttribute("aria-hidden", "true");
  gutter.textContent = "1";
  const sourceHost = node("div", "md-source-host");
  const activeLineBar = node("div", "md-active-line");
  activeLineBar.setAttribute("aria-hidden", "true");
  activeLineBar.hidden = true;
  sourceHost.append(activeLineBar);
  editorWrap.append(gutter, sourceHost);
  sourcePane.append(sourceSubhead, editorWrap);

  // 右栏：预览
  const previewPane = node("div", "md-pane md-pane-preview");
  const previewSubhead = node("div", "md-pane-subhead");
  const previewTitleWrap = node("div", "md-pane-title-wrap");
  previewTitleWrap.append(
    node("span", "md-pane-title", `${label("Preview")} · ${renderModeLabel()}`),
  );
  const previewControls = node("div", "md-preview-controls");
  const previewTabsSlot = node("div", "md-tabs-slot");
  previewTabsSlot.append(resultTabs.element);
  const previewTools = node("div", "md-preview-tools");
  const zoomOutBtn = node("button", "md-icon-btn");
  zoomOutBtn.type = "button";
  zoomOutBtn.title = zoomOutLabel();
  zoomOutBtn.setAttribute("aria-label", zoomOutLabel());
  zoomOutBtn.append(svgIcon("zoomOut", "md-icon"));
  zoomOutBtn.addEventListener("click", () => setPreviewZoom(state.previewZoom - 10));

  const zoomInBtn = node("button", "md-icon-btn");
  zoomInBtn.type = "button";
  zoomInBtn.title = zoomInLabel();
  zoomInBtn.setAttribute("aria-label", zoomInLabel());
  zoomInBtn.append(svgIcon("zoomIn", "md-icon"));
  zoomInBtn.addEventListener("click", () => setPreviewZoom(state.previewZoom + 10));

  const focusBtn = node("button", "md-icon-btn");
  focusBtn.type = "button";
  focusBtn.title = focusModeLabel();
  focusBtn.setAttribute("aria-label", focusModeLabel());
  focusBtn.setAttribute("aria-pressed", "false");
  focusBtn.append(svgIcon("focus", "md-icon"));
  focusBtn.addEventListener("click", () => {
    state.focusMode = !state.focusMode;
    page.classList.toggle("is-focus-mode", state.focusMode);
    focusBtn.setAttribute("aria-pressed", String(state.focusMode));
  });

  previewTools.append(zoomOutBtn, zoomInBtn, focusBtn);
  previewControls.append(tableActions, previewTabsSlot, previewTools);
  previewSubhead.append(previewTitleWrap, previewControls);

  const preview = node("div", "md-preview");
  preview.id = "markdown-preview";
  preview.setAttribute("aria-label", label("Preview"));
  const previewWarning = node("p", "md-preview-warning");
  previewWarning.setAttribute("role", "status");
  const previewImageNotice = node("div", "md-preview-image-notice");
  previewImageNotice.setAttribute("role", "note");
  previewImageNotice.append(
    svgIcon("info", "md-preview-notice-icon"),
    node("span", "md-preview-notice-text", imageNetworkNotice()),
  );
  previewImageNotice.hidden = true;
  previewPane.append(previewSubhead, previewImageNotice, preview, previewWarning);

  splitPanes.append(sourcePane, splitHandle, previewPane);

  const editorElements = new Map();
  let source = null;
  const copyFallback = node("textarea", "md-copy-fallback");
  copyFallback.id = "markdown-copy-fallback";
  copyFallback.readOnly = true;
  copyFallback.hidden = true;
  copyFallback.setAttribute("aria-label", label("CopyManualCombined"));
  const empty = node("p", "md-empty");
  const notice = node("p", "md-network-note", label("NetworkNotice"));
  const csvWarning = node("p", "md-table-warning");

  mainPane.append(
    batchHint,
    regionBanner,
    empty,
    splitPanes,
    csvWarning,
    copyFallback,
  );

  // 4. 底部多标签可折叠诊断抽屉（问题与变化 / 附件清单 / 输出选项）
  const drawer = node("section", "md-drawer");
  drawer.setAttribute("aria-label", label("Differences"));
  const drawerHandle = node("div", "md-resize-handle md-drawer-handle");
  drawerHandle.id = "markdown-drawer-resizer";
  drawerHandle.tabIndex = 0;
  drawerHandle.setAttribute("role", "separator");
  drawerHandle.setAttribute("aria-orientation", "horizontal");
  drawerHandle.setAttribute("aria-controls", "markdown-drawer-body");
  drawerHandle.setAttribute(
    "aria-label",
    localizedText(
      "调整下方栏高度",
      "調整下方欄高度",
      "下部パネルの高さを調整",
      "Ajustar la altura del panel inferior",
      "Resize bottom panel",
    ),
  );
  drawerHandle.title = drawerHandle.getAttribute("aria-label");
  const drawerHead = node("div", "md-drawer-head");
  const drawerTabs = node("div", "md-drawer-tabs");
  drawerTabs.setAttribute("role", "tablist");

  const issuesTab = node("button", "md-drawer-tab");
  issuesTab.type = "button";
  issuesTab.setAttribute("role", "tab");
  const issuesDot = node("span", "md-drawer-dot");
  issuesDot.setAttribute("aria-hidden", "true");
  const issuesBadge = node("span", "md-drawer-badge", "0");
  issuesTab.append(issuesDot, node("span", "", label("Differences")), issuesBadge);
  issuesTab.addEventListener("click", () => toggleDrawerTab("issues"));

  const assetsTab = node("button", "md-drawer-tab");
  assetsTab.type = "button";
  assetsTab.setAttribute("role", "tab");
  const assetsBadge = node("span", "md-drawer-badge", "0");
  assetsTab.append(svgIcon("assets", "md-drawer-tab-icon"), node("span", "", assetsTabLabel()), assetsBadge);
  assetsTab.addEventListener("click", () => toggleDrawerTab("assets"));

  const optionsTab = node("button", "md-drawer-tab");
  optionsTab.type = "button";
  optionsTab.setAttribute("role", "tab");
  optionsTab.append(svgIcon("terminal", "md-drawer-tab-icon"), node("span", "", label("Options")));
  optionsTab.addEventListener("click", () => toggleDrawerTab("options"));

  drawerTabs.append(issuesTab, assetsTab, optionsTab);

  const drawerToggle = node("button", "md-drawer-toggle");
  drawerToggle.type = "button";
  const drawerToggleLabel = node("span");
  const drawerToggleIcon = node("span", "md-drawer-toggle-icon");
  drawerToggle.append(drawerToggleLabel, drawerToggleIcon);
  drawerToggle.addEventListener("click", () => {
    state.drawerOpen = !state.drawerOpen;
    state.drawerManual = true;
    syncDrawerState();
  });
  drawerHead.append(drawerTabs, drawerToggle);

  const drawerBody = node("div", "md-drawer-body");
  drawerBody.id = "markdown-drawer-body";
  const differences = node("div", "md-differences");
  const assetsPanel = node("div", "md-assets-panel");
  const drawerOptions = node("div", "md-drawer-options");
  const drawerTitleOption = mirrorOption("IncludeTitle", titleOption.input);
  const drawerSourceOption = mirrorOption("IncludeSource", sourceOption.input);
  const drawerFenceLabel = node("label", "md-option", label("Fence"));
  const drawerFence = node("select", "workbench-select");
  drawerFence.setAttribute("aria-label", label("Fence"));
  for (const [value, text] of [["backtick", "```"], ["tilde", "~~~"]]) {
    const entry = node("option", "", text);
    entry.value = value;
    drawerFence.append(entry);
  }
  drawerFence.addEventListener("change", () => {
    fence.value = drawerFence.value;
    optionsChanged();
  });
  drawerFenceLabel.append(drawerFence);
  drawerOptions.append(drawerTitleOption.element, drawerSourceOption.element, drawerFenceLabel);
  drawerBody.append(differences, assetsPanel, drawerOptions);
  drawer.append(drawerHandle, drawerHead, drawerBody);

  workspaceCol.append(mainPane, drawer);
  layout.append(rail, outlinePane, workspaceCol);

  const compact = globalThis.matchMedia?.("(max-width: 760px)");
  const compactChanged = (event) => {
    outlinePane.open = !event.matches;
    if (event.matches && state.view === "split") {
      state.view = "source";
      resultTabs.set("source");
      updateView();
    }
    syncRailState();
  };

  const dialogs = node("div", "md-dialogs");
  const templateContainer = node("div", "md-template-container");
  const archiveContainer = node("div", "md-archive-container");
  const confirmContainer = node("div", "md-confirm-container");
  dialogs.append(templateContainer, archiveContainer, confirmContainer);
  board.insertBefore(layout, footer);
  board.append(dialogs);

  let activeConfirmClose = null;
  function confirmAction(message, { destructive = false } = {}) {
    if (activeConfirmClose) activeConfirmClose(false);
    return new Promise((resolve) => {
      const priorFocus = document.activeElement;
      const panel = node("section", "md-confirm-dialog");
      panel.setAttribute("role", "alertdialog");
      panel.setAttribute("aria-modal", "true");
      const titleId = "markdown-confirm-title";
      const descId = "markdown-confirm-desc";
      panel.setAttribute("aria-labelledby", titleId);
      panel.setAttribute("aria-describedby", descId);

      const heading = node(
        "h2",
        "md-confirm-title",
        localizedText("确认操作", "確認操作", "確認", "Confirmar", "Confirm"),
      );
      heading.id = titleId;
      const body = node("p", "md-confirm-message", message);
      body.id = descId;

      const actionsBar = node("div", "md-confirm-actions");
      const cancelBtn = node(
        "button",
        "md-dialog-btn",
        localizedText("取消", "取消", "キャンセル", "Cancelar", "Cancel"),
      );
      cancelBtn.type = "button";
      const okBtn = node(
        "button",
        destructive ? "md-dialog-btn is-danger" : "md-dialog-btn is-primary",
        localizedText("确认", "確認", "確認", "Confirmar", "Confirm"),
      );
      okBtn.type = "button";
      actionsBar.append(cancelBtn, okBtn);
      panel.append(heading, body, actionsBar);
      confirmContainer.replaceChildren(panel);

      const finish = (accepted) => {
        if (activeConfirmClose !== finish) return;
        activeConfirmClose = null;
        confirmContainer.removeEventListener("click", onBackdrop);
        panel.removeEventListener("keydown", onKeyDown);
        confirmContainer.replaceChildren();
        if (priorFocus?.isConnected && typeof priorFocus.focus === "function") {
          priorFocus.focus({ preventScroll: true });
        }
        resolve(accepted);
      };
      const onBackdrop = (event) => {
        if (event.target === confirmContainer) finish(false);
      };
      const onKeyDown = (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          finish(false);
        } else if (event.key === "Tab") {
          if (event.shiftKey && document.activeElement === cancelBtn) {
            event.preventDefault();
            okBtn.focus();
          } else if (!event.shiftKey && document.activeElement === okBtn) {
            event.preventDefault();
            cancelBtn.focus();
          }
        }
      };
      activeConfirmClose = finish;
      confirmContainer.addEventListener("click", onBackdrop);
      panel.addEventListener("keydown", onKeyDown);
      cancelBtn.addEventListener("click", () => finish(false));
      okBtn.addEventListener("click", () => finish(true));
      okBtn.focus({ preventScroll: true });
    });
  }

  // 5. 底部极简 IDE 状态栏
  const footSource = node("span", "md-foot-meta-item md-foot-source");
  const footEncoding = node("span", "md-foot-meta-item", "UTF-8");
  const footZoom = node("span", "md-foot-meta-item md-foot-zoom", "100%");
  const back = button("Back", "markdown-back", focusSource);
  const retrySingle = button("Retry", "markdown-retry", () => retryDocument(current()));
  const stop = button("Cancel", "markdown-stop", cancelBatch);
  const footMeta = node("div", "md-foot-actions");
  footMeta.append(footZoom, retrySingle, back, stop);
  const statsNode = footer.querySelector(".workbench-stats");
  footer.insertBefore(footSource, statsNode);
  footer.insertBefore(footEncoding, statsNode);
  footer.insertBefore(notice, statsNode);
  footer.append(footMeta);

  const state = {
    docs: [],
    total: 0,
    active: null,
    mode: "single",
    scope: "page",
    selectedBlock: null,
    template: { includeTitle: true, includeSource: true, codeFence: "backtick" },
    templateEdited: false,
    view: defaultDesktop ? "split" : "source",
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
    previewImages: null,
    copyGeneration: 0,
    previewTimer: null,
    railExpanded: readRailPreference(),
    railActive: "outline",
    drawerTab: "issues",
    drawerOpen: false,
    drawerManual: false,
    issueCount: 0,
    assetCount: 0,
    activeOutlineId: null,
    previewZoom: 100,
    focusMode: false,
    splitRatio: 0.5,
  };

  // 拖动期间捕获指针，避免光标离开细分隔线后中断调整。
  function bindResize(handle, startResize, moveResize) {
    let drag = null;
    handle.addEventListener("pointerdown", (event) => {
      if (drag || !event.isPrimary || event.button !== 0) return;
      drag = { pointerId: event.pointerId, start: startResize(event) };
      handle.setPointerCapture(event.pointerId);
      handle.classList.add("is-dragging");
      event.preventDefault();
    });
    handle.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      moveResize(event, drag.start);
      event.preventDefault();
    });
    const stopResize = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag = null;
      handle.classList.remove("is-dragging");
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    };
    handle.addEventListener("pointerup", stopResize);
    handle.addEventListener("pointercancel", stopResize);
    handle.addEventListener("lostpointercapture", stopResize);
  }

  function setSplitRatio(ratio) {
    state.splitRatio = Math.max(0.2, Math.min(0.8, ratio));
    splitPanes.style.setProperty("--md-source-fr", `${state.splitRatio}fr`);
    splitPanes.style.setProperty("--md-preview-fr", `${1 - state.splitRatio}fr`);
    splitHandle.setAttribute("aria-valuemin", "20");
    splitHandle.setAttribute("aria-valuemax", "80");
    splitHandle.setAttribute("aria-valuenow", String(Math.round(state.splitRatio * 100)));
    splitHandle.setAttribute("aria-valuetext", `${Math.round(state.splitRatio * 100)}%`);
  }

  bindResize(splitHandle, () => null, (event) => {
    const bounds = splitPanes.getBoundingClientRect();
    const handleWidth = splitHandle.getBoundingClientRect().width;
    const available = bounds.width - handleWidth;
    if (available > 0) setSplitRatio((event.clientX - bounds.left - handleWidth / 2) / available);
  });
  splitHandle.addEventListener("keydown", (event) => {
    const next = {
      ArrowLeft: state.splitRatio - 0.05,
      ArrowRight: state.splitRatio + 0.05,
      Home: 0.2,
      End: 0.8,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setSplitRatio(next);
  });
  setSplitRatio(state.splitRatio);

  function drawerLimits() {
    const height = workspaceCol.getBoundingClientRect().height;
    const fixed = drawerHead.getBoundingClientRect().height +
      drawerHandle.getBoundingClientRect().height;
    const max = Math.max(48, Math.floor(Math.min(height * 0.7 - fixed, height - fixed - 160)));
    return { min: Math.min(48, max), max };
  }

  function setDrawerHeight(height) {
    const { min, max } = drawerLimits();
    const next = Math.round(Math.max(min, Math.min(max, height)));
    drawerBody.style.setProperty("--md-drawer-height", `${next}px`);
    drawerHandle.setAttribute("aria-valuemin", String(min));
    drawerHandle.setAttribute("aria-valuemax", String(max));
    drawerHandle.setAttribute("aria-valuenow", String(next));
    drawerHandle.setAttribute("aria-valuetext", `${next} px`);
  }

  bindResize(
    drawerHandle,
    (event) => ({
      y: event.clientY,
      height: state.drawerOpen ? drawerBody.getBoundingClientRect().height : 0,
    }),
    (event, start) => {
      const distance = start.y - event.clientY;
      if (!state.drawerOpen) {
        if (distance <= 0) return;
        state.drawerOpen = true;
        state.drawerManual = true;
        syncDrawerState();
      }
      setDrawerHeight(start.height + distance);
    },
  );
  drawerHandle.addEventListener("keydown", (event) => {
    if (!state.drawerOpen) {
      if (event.key !== "ArrowUp" && event.key !== "End") return;
      state.drawerOpen = true;
      state.drawerManual = true;
      syncDrawerState();
    }
    const { min, max } = drawerLimits();
    const height = drawerBody.getBoundingClientRect().height;
    const next = { ArrowUp: height + 24, ArrowDown: height - 24, Home: min, End: max }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setDrawerHeight(next);
  });

  function toggleDrawerTab(tab) {
    if (state.drawerTab === tab && state.drawerOpen) {
      state.drawerOpen = false;
    } else {
      state.drawerTab = tab;
      state.drawerOpen = true;
    }
    state.drawerManual = true;
    syncDrawerState();
  }

  function setPreviewZoom(next) {
    state.previewZoom = Math.max(80, Math.min(140, next));
    preview.style.setProperty("--md-preview-scale", String(state.previewZoom / 100));
    footZoom.textContent = `${state.previewZoom}%`;
  }

  function updateActiveLine(editor) {
    if (!editor || editor.hidden) {
      activeLineBar.hidden = true;
      return;
    }
    const pos = editor.selectionStart ?? 0;
    const before = editor.value.slice(0, pos);
    const lineIndex = before ? before.split(/\r\n|\r|\n/).length - 1 : 0;
    const top = EDITOR_PAD_TOP + lineIndex * LINE_HEIGHT_PX - editor.scrollTop;
    activeLineBar.style.transform = `translateY(${top}px)`;
    activeLineBar.hidden = false;
  }

  function syncRailState() {
    rail.dataset.expanded = String(state.railExpanded);
    const toggleText = t(state.railExpanded ? "toolCollapse" : "toolExpand");
    railToggleLabel.textContent = toggleText;
    railToggle.dataset.tooltip = toggleText;
    railToggle.setAttribute("aria-label", toggleText);
    railToggle.setAttribute("aria-expanded", String(state.railExpanded));
    railToggleIconWrap.replaceChildren(
      svgIcon(state.railExpanded ? "railCollapse" : "railExpand", "md-rail-icon"),
    );
    railOutline.button.setAttribute(
      "aria-current",
      String(outlinePane.open && state.railActive === "outline"),
    );
    railBatch.button.setAttribute(
      "aria-current",
      String(outlinePane.open && state.railActive === "batch"),
    );
    railOptions.button.setAttribute(
      "aria-current",
      String(state.drawerOpen && state.drawerTab === "options"),
    );
  }

  function syncDrawerState() {
    drawer.dataset.open = String(state.drawerOpen);
    drawerBody.hidden = !state.drawerOpen;
    if (state.drawerOpen) {
      const { min, max } = drawerLimits();
      const currentHeight = Math.round(drawerBody.getBoundingClientRect().height);
      drawerHandle.setAttribute("aria-valuemin", String(min));
      drawerHandle.setAttribute("aria-valuemax", String(max));
      drawerHandle.setAttribute(
        "aria-valuenow",
        String(Math.max(min, Math.min(max, currentHeight))),
      );
      drawerHandle.setAttribute("aria-valuetext", `${currentHeight} px`);
    } else {
      drawerHandle.setAttribute("aria-valuemin", "0");
      drawerHandle.setAttribute("aria-valuemax", String(drawerLimits().max));
      drawerHandle.setAttribute("aria-valuenow", "0");
      drawerHandle.setAttribute("aria-valuetext", "0 px");
    }
    differences.hidden = state.drawerTab !== "issues";
    assetsPanel.hidden = state.drawerTab !== "assets";
    drawerOptions.hidden = state.drawerTab !== "options";
    issuesTab.setAttribute("aria-selected", String(state.drawerTab === "issues"));
    assetsTab.setAttribute("aria-selected", String(state.drawerTab === "assets"));
    optionsTab.setAttribute("aria-selected", String(state.drawerTab === "options"));
    const toggleText = t(state.drawerOpen ? "toolCollapse" : "toolExpand");
    drawerToggleLabel.textContent = toggleText;
    drawerToggle.setAttribute("aria-expanded", String(state.drawerOpen));
    drawerToggleIcon.replaceChildren(
      svgIcon(state.drawerOpen ? "chevronDown" : "chevronUp", "md-icon"),
    );
    issuesDot.dataset.hasIssues = String(state.issueCount > 0);
    issuesBadge.textContent = String(state.issueCount);
    issuesBadge.dataset.hasIssues = String(state.issueCount > 0);
    assetsBadge.textContent = String(state.assetCount);
    syncRailState();
  }

  let drafts = createMarkdownDrafts({ mode: "single" });
  let fullTextDraftClient = null;
  function initializeBlankDraft() {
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
  }

  function acceptFullTextDraft(markdown) {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (
      state.disposed || !doc?.manual || doc.itemId !== "blank" || doc.composing ||
      (doc.revision || 0) !== 0 || draft?.value !== "" || source?.value !== "" ||
      typeof markdown !== "string" || !markdown
    ) return false;
    const ticket = drafts.begin(doc.itemId, ++state.generation);
    if (!drafts.replaceOriginal(doc.itemId, markdown, ticket)) return false;
    // 手工稿没有来源快照、页面图片或附件授权。
    doc.result = { markdown, parts: [], usedAssetIds: [], warnings: [] };
    render();
    return true;
  }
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
      if (state.mode === "batch") state.railActive = "batch";
      drafts = createMarkdownDrafts({ mode: state.mode });
      state.total = Number(total) || 1;
      state.scope = scope === "selection" ? "selection" : scope === "article" ? "article" : "page";
      scopeGroup.set(state.scope);
      if (Array.isArray(items)) {
        state.docs = items.map((item, index) => ({
          itemId: typeof item === "object" ? (item.itemId ?? item.id ?? index) : item,
          title: typeof item === "object" ? item.title : "",
          generation: typeof item === "object" ? item.generation : undefined,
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
        acknowledged: false,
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
      // 保持快照领取有效直到转换结束，提前确认会让客户端丢弃同代来源失效通知。
      else await scheduleConversion();
    },
    onProgress({ itemId, generation } = {}) {
      const doc = state.docs.find((entry) => entry.itemId === itemId);
      if (doc && doc.generation === generation) {
        doc.acknowledged = true;
        state.previewKey = "";
      }
      render();
    },
    onFailure({ itemId, generation, code, retryable } = {}) {
      if (code === "NO_SOURCE") {
        initializeBlankDraft();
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
        if (Number.isInteger(generation)) {
          if (Number.isInteger(doc.generation) && generation < doc.generation) return;
          doc.generation = generation;
        }
        if (state.pending && doc.conversionRequest === state.generation) {
          ++state.generation;
          converter.cancel();
          state.pending = false;
          doc.conversionRequest = null;
        }
        // 失效可能早于转换启动。撤下未产出结果的快照，防止等待确认的任务继续使用它。
        if (doc.status === "received" && !doc.result) {
          doc.snapshot = doc.targets = doc.template = doc.capturedRules = null;
        }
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
      state.previewKey = "";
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

  function mirrorOption(name, primaryInput) {
    const element = node("label", "md-option");
    const input = node("input");
    input.type = "checkbox";
    input.checked = primaryInput.checked;
    element.append(input, node("span", "", label(name)));
    input.addEventListener("change", () => {
      primaryInput.checked = input.checked;
      optionsChanged();
    });
    return { element, input };
  }

  async function optionsChanged() {
    state.approvedDraft = null;
    if (!current()?.manual && !(await approveReplacementAsync())) {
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
    syncOptions();
    scheduleConversion();
  }
  fence.addEventListener("change", optionsChanged);

  function syncOptions() {
    const includeTitle = Boolean(state.template.includeTitle);
    const includeSource = Boolean(state.template.includeSource);
    const fenceValue = state.template.codeFence === "tilde" ? "tilde" : "backtick";
    const selection = selectionOnly();
    titleOption.input.checked = drawerTitleOption.input.checked = includeTitle;
    sourceOption.input.checked = drawerSourceOption.input.checked = includeSource;
    titleOption.input.disabled = drawerTitleOption.input.disabled = selection;
    sourceOption.input.disabled = drawerSourceOption.input.disabled = selection;
    fence.value = drawerFence.value = fenceValue;
  }

  function current() {
    return state.docs.find((doc) => doc.itemId === state.active);
  }
  function needsReplacementApproval() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft?.dirty && !doc?.composing) return false;
    if (
      state.approvedDraft?.itemId === doc.itemId &&
      state.approvedDraft.revision === (doc.revision || 0)
    ) return false;
    return true;
  }
  function approveReplacement() {
    if (!needsReplacementApproval()) return true;
    const doc = current();
    if (!globalThis.confirm(label("UnsavedConfirm"))) return false;
    state.approvedDraft = { itemId: doc.itemId, revision: doc.revision || 0 };
    return true;
  }
  async function approveReplacementAsync() {
    if (!needsReplacementApproval()) return true;
    const doc = current();
    const revision = doc.revision || 0;
    const ok = await confirmAction(label("UnsavedConfirm"));
    if (!ok || state.disposed || current() !== doc || (doc.revision || 0) !== revision) {
      return false;
    }
    state.approvedDraft = { itemId: doc.itemId, revision };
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
      activeLineBar.hidden = true;
      updateLineGutter(gutter, "");
      return;
    }
    let editor = editorElements.get(doc.itemId);
    if (!editor) {
      editor = node("textarea", "md-source");
      editor.spellcheck = false;
      editor.placeholder = label("BlankPlaceholder");
      editor.setAttribute("aria-label", label("Source"));
      editor.value = draft.value;
      editor.addEventListener("scroll", () => {
        gutter.scrollTop = editor.scrollTop;
        updateActiveLine(editor);
      });
      for (const evt of ["click", "keyup", "focus"]) {
        editor.addEventListener(evt, () => updateActiveLine(editor));
      }
      editor.addEventListener("selectionchange", () => {
        if (current() === doc && !state.disposed) ctx.changed?.("selection");
      });
      editor.addEventListener("compositionstart", () => {
        ctx.changed?.();
        send.disabled = true;
        cancelPreviewImages();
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
          cancelPreviewImageIfInvalid(doc);
          ++state.copyGeneration;
          cancelArchive();
        }
        if (current() === doc) {
          updateLineGutter(gutter, editor.value);
          updateActiveLine(editor);
          updateDraftFeedback();
          scheduleDraftPreview();
        }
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
        ctx.changed?.();
        ++state.copyGeneration;
        doc.revision = (doc.revision || 0) + 1;
        doc.editedSinceOriginal = true;
        doc.tracker?.input(editor.value);
        drafts.update(doc.itemId, editor.value);
        cancelPreviewImageIfInvalid(doc);
        state.approvedDraft = null;
        cancelArchive();
        copyFallback.hidden = true;
        if (current() === doc) {
          updateLineGutter(gutter, editor.value);
          updateActiveLine(editor);
          updateDraftFeedback();
          scheduleDraftPreview();
        }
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
    updateLineGutter(gutter, editor.value);
    gutter.scrollTop = editor.scrollTop;
    updateActiveLine(editor);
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

  async function restoreOriginal() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft?.dirty) return;
    const revision = doc.revision || 0;
    if (!(await confirmAction(label("RestoreConfirm")))) return;
    if (state.disposed || current() !== doc || (doc.revision || 0) !== revision) return;
    replaceEditorText(draft.original);
    if (source?.value === draft.original && drafts.get(doc.itemId)?.value === draft.original) {
      resetTracker(doc);
    }
    updateDraftFeedback();
  }

  async function clearDraft() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft || !draft.value) return;
    if (draft.dirty) {
      const revision = doc.revision || 0;
      if (!(await confirmAction(label("ClearConfirm"), { destructive: true }))) return;
      if (state.disposed || current() !== doc || (doc.revision || 0) !== revision) return;
    }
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
  async function confirmPartial() {
    if (incomplete() && !(await confirmAction(label("BatchPartial")))) return false;
    const doc = current();
    if (state.mode === "single" && doc?.status === "failed" && doc.result) {
      const revision = doc.revision || 0;
      const failure = doc.error;
      const accepted = await confirmAction(localizedText(
        "本次转换失败。继续将使用编辑区中上一次成功的草稿及其附件。",
        "本次轉換失敗。繼續將使用編輯區中上一次成功的草稿及其附件。",
        "変換に失敗しました。続行すると、編集欄の前回の草稿と添付ファイルを使用します。",
        "Falló la conversión. Se usará el borrador anterior del editor y sus adjuntos.",
        "Conversion failed. Continuing uses the previous draft in the editor and its attachments.",
      ));
      if (
        !accepted || state.disposed || current() !== doc || (doc.revision || 0) !== revision ||
        doc.status !== "failed" || doc.error !== failure
      ) return false;
    }
    return !state.disposed;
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
    if (!(await approveReplacementAsync())) {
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
        doc.conversionRequest = request;
        const result = await converter.convert({
          snapshot: doc.snapshot,
          selectionSpec: { kind: "page" },
          // 自选预览必须保留自动规则排除的内容，交给用户自行选择。
          template: { ...templateFor(doc), excludeRuleIds: [] },
          locale: globalThis.BrowserToolboxI18n.locale(),
          generation: request,
        });
        if (request !== state.generation || state.disposed) return;
        doc.conversionRequest = null;
        state.regionPreviewBlocks = result.previewBlocks;
        doc.outline = result.outline;
        state.pending = false;
        ctx.status(label("ChooseRegion"));
        render();
        state.previewHandle?.focusFirst();
      } catch (_) {
        if (request !== state.generation || state.disposed) return;
        if (current()) current().conversionRequest = null;
        state.pending = false;
        ctx.status(label("Failed"), { error: true });
        render();
      }
    } else if (scope === "section" || scope === "table") {
      ++state.generation;
      converter.cancel();
      state.pending = false;
      outlinePane.open = true;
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
    doc.conversionRequest = request;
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
      if (request !== state.generation || state.disposed || doc.status !== "received") return;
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
        doc.conversionRequest = null;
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
    if (!(await approveReplacementAsync())) return;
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
      doc.conversionRequest = request;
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
        doc.conversionRequest = null;
      } catch (error) {
        if (request !== state.generation || state.disposed) return;
        state.approvedDraft = null;
        failure = error?.code || "WORKER_FAILED";
        doc.status = "failed";
        doc.error = failure;
        doc.retryable = "convert";
        doc.conversionRequest = null;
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
    send.disabled = !hasOutput || !draft?.value || doc?.composing === true;
    ctx.setDirty?.(!!summary.dirtyCount || state.docs.some((item) => item.composing));
    edited.textContent = draft?.dirty ? label("Edited") : "";
    edited.hidden = !draft?.dirty;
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

  function cancelPreviewImages({ retryOnReturn = false } = {}) {
    const images = state.previewImages;
    if (!images?.session) return;
    const session = images.session;
    if (images.activeId != null && !images.urls.has(images.activeId)) {
      images.attempted.delete(images.activeId);
    }
    images.session = null;
    images.activeId = null;
    images.completedMissingKey = null;
    if (retryOnReturn) images.attempted = new Set(images.urls.keys());
    state.previewKey = "";
    session.destroy();
  }

  function releasePreviewImages() {
    cancelPreviewImages();
    if (state.previewImages) {
      for (const url of state.previewImages.urls.values()) URL.revokeObjectURL(url);
    }
    state.previewImages = null;
  }

  function preparePreviewDocument(doc, draft) {
    if (!doc || doc.manual || !draft || !doc.result || !doc.snapshot || !Array.isArray(doc.targets)) {
      return null;
    }
    if (!doc.tracker && !doc.editedSinceOriginal && draft.value === doc.result.markdown) {
      try {
        doc.tracker = createEditedDraftTracker(doc.result, doc.itemId);
      } catch { /* 无法证明原始片段时只显示占位。 */ }
    }
    const images = state.previewImages;
    const cached = images?.prepared;
    if (
      cached && cached.result === doc.result && cached.tracker === doc.tracker &&
      cached.revision === doc.revision && cached.value === draft?.value
    ) return cached.document;
    try {
      const prepared = prepareEditedDocument({
        ...doc,
        draft: draft.value,
        draftProvenance: doc.tracker?.snapshot(),
      }, globalThis.BrowserToolboxI18n.locale());
      if (images) {
        images.prepared = {
          result: doc.result,
          tracker: doc.tracker,
          revision: doc.revision,
          value: draft.value,
          document: prepared,
        };
      }
      return prepared;
    } catch (_) {
      return null;
    }
  }

  function cancelPreviewImageIfInvalid(doc) {
    const images = state.previewImages;
    if (!images?.session || images.activeId == null || current() !== doc) return;
    const prepared = preparePreviewDocument(doc, drafts.get(doc.itemId));
    if (!prepared?.result?.usedAssetIds?.includes(images.activeId)) cancelPreviewImages();
  }

  function previewImagesFor(doc, draft) {
    const key = `${String(doc.itemId)}:${doc.generation}:${state.generation}`;
    if (state.previewImages?.key !== key) {
      releasePreviewImages();
      state.previewImages = {
        key, urls: new Map(), attempted: new Set(), activeId: null, session: null,
        completedMissingKey: null,
      };
    }
    const images = state.previewImages;
    const prepared = preparePreviewDocument(doc, draft);
    if (
      !prepared || !doc.acknowledged || state.pending || state.editing || state.disconnected ||
      document.hidden || (state.mode === "batch" && state.started)
    ) return { images, prepared };
    const missing = prepared.result.usedAssetIds.filter((id) =>
      !images.urls.has(id) && !images.attempted.has(id)
    );
    const missingKey = JSON.stringify(missing);
    if (!images.session && images.completedMissingKey !== missingKey && missing.length) {
      try {
        const candidate = {
          ...prepared,
          result: { ...prepared.result, usedAssetIds: missing },
        };
        const session = createPreviewImageSession(candidate, {
          readPageImage: (itemId, assetId) => client.image(itemId, assetId),
          onPreviewAttempt({ id }) {
            images.attempted.add(id);
            images.activeId = id;
          },
          shouldPreviewImage({ itemId, id }) {
            if (
              state.disposed || state.previewImages !== images || current()?.itemId !== itemId ||
              state.editing || state.view === "source" || state.disconnected || document.hidden ||
              (state.mode === "batch" && state.started)
            ) return false;
            const latest = current();
            const valid = preparePreviewDocument(latest, drafts.get(itemId));
            return Boolean(valid?.result?.usedAssetIds?.includes(id));
          },
          onPreviewImage({ itemId, id, bytes, mime }) {
            if (
              state.disposed || state.previewImages !== images || images.session !== session ||
              current()?.itemId !== itemId || state.editing || state.view === "source" ||
              state.disconnected || document.hidden || (state.mode === "batch" && state.started)
            ) return;
            const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
            images.activeId = null;
            if (images.urls.has(id)) URL.revokeObjectURL(images.urls.get(id));
            images.urls.set(id, url);
            state.previewKey = "";
            scheduleDraftPreview();
          },
        });
        images.session = session;
        void session.startPreview().catch(() => {}).finally(() => {
          if (images.session !== session) return;
          images.session = null;
          images.activeId = null;
          // 某张图可能在读取期间被编辑暂时移除，之后恢复时仍须允许重新尝试。
          const latest = current();
          const latestDraft = latest && drafts.get(latest.itemId);
          const latestPrepared = latest === doc ? preparePreviewDocument(latest, latestDraft) : null;
          images.completedMissingKey = JSON.stringify(
            (latestPrepared?.result?.usedAssetIds || []).filter((id) =>
              !images.urls.has(id) && !images.attempted.has(id)
            ),
          );
          session.destroy();
        });
      } catch (_) {
        images.completedMissingKey = missingKey;
      }
    }
    return { images, prepared };
  }

  function renderDraftPreview() {
    const doc = current();
    const draft = doc && drafts.get(doc.itemId);
    if (!draft) {
      releasePreviewImages();
      previewImageNotice.hidden = true;
      preview.replaceChildren();
      previewWarning.textContent = "";
      return;
    }
    const cacheKey = `${String(doc.itemId)}:${doc.revision || 0}:${state.generation}`;
    if (state.previewKey === cacheKey) return;
    state.previewKey = cacheKey;
    const { images, prepared } = previewImagesFor(doc, draft);
    previewImageNotice.hidden = !prepared?.snapshot?.assets?.some((asset) =>
      asset.kind === "image" && asset.access === "public" &&
      prepared.result.usedAssetIds.includes(asset.id) &&
      prepared.targets.some((target) => target.id === asset.id && target.loaded === true)
    );
    if (
      doc.snapshot?.scope === "selection" && !doc.editedSinceOriginal && doc.result?.previewBlocks
    ) {
      previewWarning.textContent = "";
      state.previewHandle = renderMarkdownPreview(preview, doc.result.previewBlocks, {
        t,
        resolveImage: (id) => images.urls.get(id),
      });
      enhancePreviewCodeBlocks(preview, (code) => copyDraft(code, ++state.copyGeneration));
      return;
    }
    let marked = null;
    try {
      if (prepared) marked = markPreviewImages(prepared, images.urls);
    } catch { /* 无法证明图片位置时只显示占位。 */ }
    const temporary = node("div");
    let outcome = renderEditedMarkdown(temporary, marked?.text ?? draft.value, {
      t,
      resolveImage: marked?.resolveImage,
    });
    if (marked?.hasMarker(temporary.textContent)) {
      outcome = renderEditedMarkdown(temporary, draft.value, { t });
    }
    preview.replaceChildren(...temporary.childNodes);
    previewWarning.textContent = outcome.ok
      ? ""
      : label(outcome.code === "LIMIT_EXCEEDED" ? "PreviewLimit" : "Failed");
    enhancePreviewCodeBlocks(preview, (code) => copyDraft(code, ++state.copyGeneration));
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
    if (state.editing || current()?.composing) return;
    state.previewTimer = setTimeout(() => {
      if (state.disposed || state.editing || current()?.composing) return;
      renderAssets(current());
      syncDrawerState();
      if (state.view === "preview" || state.view === "split") renderDraftPreview();
    }, 100);
  }

  function updateView() {
    const effective = state.editing ? "preview" : state.view;
    splitPanes.dataset.view = effective;
    splitHandle.hidden = effective !== "split";
    const showSource = !state.editing && (effective === "source" || effective === "split");
    const showPreview = state.editing || effective === "preview" || effective === "split";
    sourcePane.hidden = !showSource;
    sourceHost.hidden = !showSource;
    previewPane.hidden = !showPreview;
    preview.hidden = !showPreview;
    previewWarning.hidden = !showPreview || state.editing;
    if (
      !showPreview || state.pending || state.editing || state.disconnected || document.hidden ||
      (state.mode === "batch" && state.started)
    ) {
      cancelPreviewImages({ retryOnReturn: !showPreview });
      previewImageNotice.hidden = true;
      if (!showPreview || document.hidden) state.previewKey = "";
    }
    resultTabs.element.hidden = state.editing;
    // 在仅源码模式下将视图切换器移至源码栏头部，确保随时可切回双栏或预览
    const targetSlot = effective === "source" ? sourceTabsSlot : previewTabsSlot;
    if (resultTabs.element.parentElement !== targetSlot) {
      targetSlot.append(resultTabs.element);
    }
    if (showPreview && !state.editing) renderDraftPreview();
    if (showSource && source) updateActiveLine(source);
  }

  function renderAssets(doc) {
    assetsPanel.replaceChildren();
    const assets = Array.isArray(doc?.snapshot?.assets) ? doc.snapshot.assets : [];
    const result = doc?.editedSinceOriginal
      ? preparePreviewDocument(doc, drafts.get(doc.itemId))?.result
      : doc?.result;
    const usedIds = new Set(result?.usedAssetIds || []);
    const list = assets.filter((item) => usedIds.has(item.id));
    state.assetCount = list.length;
    if (!list.length) {
      assetsPanel.append(node("p", "md-side-empty", noAssetsLabel()));
      return;
    }
    for (const asset of list.slice(0, 40)) {
      const row = node("div", "md-diff-entry is-info");
      const kind = asset.kind === "image" ? label("Image") : "FILE";
      row.append(node("span", "md-diff-tag is-info", `[${kind}]`));
      const desc = asset.alt || asset.label || asset.src || asset.url || `#${asset.id}`;
      row.append(node("span", "md-diff-text", String(desc)));
      const zipBtn = node("button", "workbench-button", label("Zip"));
      zipBtn.type = "button";
      zipBtn.disabled = archive.disabled;
      zipBtn.addEventListener("click", openArchive);
      row.append(zipBtn);
      assetsPanel.append(row);
    }
  }

  function render() {
    const doc = current();
    const snapshot = doc?.snapshot;
    const result = doc?.result;
    activateEditor(doc);
    const manual = Boolean(doc?.manual);
    const batch = state.mode === "batch";
    page.classList.toggle("is-markdown-manual", manual);
    page.classList.toggle("is-markdown-batch", batch);
    rail.hidden = manual;
    outlinePane.hidden = manual;
    drawer.hidden = manual;
    commandCapsule.hidden = manual;
    toolbar.hidden = true;

    const allowed = !manual && state.mode === "single" && state.scope === "page" &&
      snapshot?.scope === "page" && !state.disconnected && !state.started && !state.pending;
    if (state.rulePreviewAllowed !== allowed) {
      state.rulePreviewAllowed = allowed;
      templateView.setRulePreviewAllowed(allowed);
    }

    const urlText = snapshot ? displayUrl(snapshot) : "";
    subtitle.textContent = urlText;
    subtitle.title = snapshot?.title ? `${snapshot.title}${urlText ? ` — ${urlText}` : ""}` : urlText;
    sourceChip.hidden = !urlText;
    capsuleSep.hidden = !urlText;
    fileSlug.textContent = snapshot ? displayFileSlug(snapshot) : "";
    fileSlug.hidden = !fileSlug.textContent;
    footSource.textContent = urlText;
    footSource.hidden = !urlText;

    notice.textContent = [
      label(manual ? "BlankSaveHint" : "NetworkNotice"),
      state.disconnected ? label("Disconnected") : "",
    ]
      .filter(Boolean).join(" ");

    updateDraftFeedback();
    back.hidden = manual;
    back.disabled = !doc || manual || doc.error === "NO_JOB" || state.disconnected;
    retrySingle.hidden = batch || !doc?.retryable;
    retrySingle.disabled = state.started || (state.disconnected && doc?.retryable !== "convert");
    stop.hidden = state.mode !== "batch" || !state.started;

    templateButton.hidden = batch;
    outputOptions.hidden = batch || manual || state.editing;
    templateButton.disabled = state.editing;
    railBatch.button.hidden = !batch;
    railTemplate.button.hidden = batch;
    railOptions.button.hidden = batch || manual || state.editing;
    optionsTab.hidden = batch || manual || state.editing;
    if ((batch || manual || state.editing) && state.drawerTab === "options") {
      state.drawerTab = "issues";
    }
    if (batch) {
      railBatch.badge.textContent = String(state.total || state.docs.length);
      railBatch.badge.hidden = false;
    } else {
      railBatch.badge.hidden = true;
    }

    batchHint.hidden = !batch;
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
    renderAssets(doc);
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

    regionBanner.hidden = !state.editing;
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
    syncDrawerState();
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
      row.dataset.status = doc.status || "pending";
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
      status.dataset.status = doc.status || "pending";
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
    outlineCount.textContent = String(blocks.length);
    outlineCount.hidden = !blocks.length;
    if (!blocks.length) {
      outline.append(node("p", "md-side-empty", label("NoOutline")));
      return;
    }
    if (state.activeOutlineId === null && blocks.length) {
      state.activeOutlineId = blocks[0].id;
    }
    for (const block of blocks) {
      const title = block.label || (block.kind === "table" ? label("Table") : `#${block.id}`);
      const level = Math.min(4, Number(block.level) || 1);
      const active = state.activeOutlineId === block.id || state.selectedBlock === block.id;
      const item = node("button", "md-list-button md-outline-item");
      item.type = "button";
      item.dataset.blockId = String(block.id);
      item.dataset.kind = block.kind;
      item.dataset.level = String(level);
      item.style.setProperty("--md-outline-level", String(level));
      item.setAttribute("aria-current", String(active));
      item.setAttribute(
        "aria-label",
        `${block.kind === "table" ? label("Table") : label("Section")}: ${title}`,
      );
      if (block.kind === "table") {
        item.append(node("span", "md-outline-tag", "T"));
      } else if (level <= 2) {
        item.append(node("span", "md-outline-caret", "▾"));
      }
      item.append(node("span", "md-outline-text", title));
      if (active) {
        const dot = node("span", "md-outline-dot");
        dot.setAttribute("aria-hidden", "true");
        item.append(dot);
      }
      item.addEventListener("click", async () => {
        state.activeOutlineId = block.id;
        if (
          state.scope === "section" && block.kind === "heading" ||
          state.scope === "table" && block.kind === "table"
        ) {
          if (!(await approveReplacementAsync())) return;
          state.selectedBlock = block.id;
          scheduleConversion();
          if (compact?.matches) {
            outlinePane.open = false;
            scopeGroup.buttons.get(state.scope)?.focus();
          }
        } else {
          if (state.view === "source") {
            state.view = compact?.matches ? "preview" : "split";
            resultTabs.set(state.view);
          }
          updateView();
          renderOutline(current()?.outline);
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
      state.issueCount = 0;
      differences.append(node("p", "md-side-empty", label("EditedDiffHint")));
      syncDrawerState();
      return;
    }
    const mapping = {
      HEADING_REMOVED: "DiffHeading",
      TABLE_REMOVED: "DiffTable",
      CODE_REMOVED: "DiffCode",
      IMAGE_REMOVED: "DiffImage",
    };
    const entries = Array.isArray(result?.diff) ? result.diff : [];
    const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
    const hasCandidates = state.scope === "article" &&
      warnings.some((item) => item.code === "NO_ARTICLE") &&
      Boolean(result?.articleCandidates?.length);
    state.issueCount = entries.length + warnings.length;
    if (!state.drawerManual) {
      state.drawerOpen = state.issueCount > 0 || hasCandidates;
    }
    if (!entries.length && !warnings.length) {
      differences.append(node("p", "md-side-empty", label("NoDifferences")));
      syncDrawerState();
      return;
    }
    for (const entry of entries) {
      const item = node("div", "md-diff-entry");
      item.append(
        node("span", "md-diff-tag is-warn", `[${label(mapping[entry.code] || "WarningGeneric")}]`),
      );
      if (entry.label) item.append(node("span", "md-diff-text", entry.label));
      const locate = button("Locate", undefined, async () => {
        state.approvedDraft = null;
        if (!(await approveReplacementAsync())) return;
        state.scope = "page";
        scopeGroup.set("page");
        if (state.view === "source") {
          state.view = compact?.matches ? "preview" : "split";
          resultTabs.set(state.view);
        }
        state.locate = entry.blockId;
        scheduleConversion();
      });
      locate.disabled = selectionOnly();
      item.append(locate);
      differences.append(item);
    }
    for (const warning of warnings) {
      const row = node("div", "md-diff-entry is-info");
      row.append(node("span", "md-diff-tag is-info", `[${label("Warnings")}]`));
      const description = node("span", "md-warning", warningText(warning));
      if (warning?.code) description.dataset.warning = String(warning.code);
      row.append(description);
      differences.append(row);
    }
    if (hasCandidates) {
      const candidatesWrap = node("div", "md-candidates-wrap");
      candidatesWrap.append(
        node("strong", "md-candidates-title", label("ArticleCandidates")),
        node("span", "md-side-empty", label("ArticleCandidateHint")),
      );
      const candidatesList = node("div", "md-candidates-list");
      for (const candidate of result.articleCandidates) {
        const candidateButton = node("button", "workbench-button", candidateLabel(candidate));
        candidateButton.type = "button";
        candidateButton.addEventListener("click", async () => {
          state.approvedDraft = null;
          if (!(await approveReplacementAsync())) return;
          current().articleBlockId = candidate.id;
          scheduleConversion();
        });
        candidatesList.append(candidateButton);
      }
      candidatesWrap.append(candidatesList);
      differences.append(candidatesWrap);
    }
    syncDrawerState();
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
  async function applyRegion() {
    if (!state.region.include.size) {
      ctx.status(label("SelectionUnavailable"), { warning: true });
      return;
    }
    if (!(await approveReplacementAsync())) return;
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
    state.view = previous?.view || (defaultDesktop ? "split" : "source");
    scopeGroup.set(state.scope);
    resultTabs.set(state.view);
    render();
  }

  async function copyMarkdown() {
    if (!(await confirmPartial())) return;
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
  async function downloadMarkdown() {
    if (!(await confirmPartial())) return;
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
  async function openArchive() {
    if (!(await confirmPartial())) return;
    const docs = docsWithResults().map((doc) => {
      if (!doc.manual && !doc.editedSinceOriginal) return doc;
      let draftProvenance;
      try {
        draftProvenance = doc.tracker?.snapshot();
      } catch { /* 无法证明附件来源时安全降级。 */ }
      return { ...doc, draft: drafts.get(doc.itemId).value, draftProvenance };
    });
    if (!docs.length) return;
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
    if (state.disposed) return;
    globalThis.removeEventListener("pagehide", dispose);
    state.disposed = true;
    ++state.generation;
    if (activeConfirmClose) activeConfirmClose(false);
    cancelArchive();
    releasePreviewImages();
    converter.dispose();
    templateView.dispose();
    client.dispose();
    fullTextDraftClient?.dispose();
    clearTimeout(state.previewTimer);
    drafts.clear();
    editorElements.clear();
    document.removeEventListener("pointerdown", onDocumentPointerDown);
    document.removeEventListener("keydown", onDocumentKeyDown);
    document.removeEventListener("visibilitychange", visibilityChanged);
    globalThis.removeEventListener("beforeunload", beforeUnload);
    compact?.removeEventListener("change", compactChanged);
  }
  function beforeUnload(event) {
    if (!drafts.summary().dirtyCount && !state.docs.some((doc) => doc.composing)) return;
    event.preventDefault();
    event.returnValue = "";
  }
  function visibilityChanged() {
    state.previewKey = "";
    if (document.hidden) {
      cancelPreviewImages({ retryOnReturn: true });
    } else if (!state.disposed) {
      updateView();
    }
  }
  globalThis.addEventListener("beforeunload", beforeUnload);
  globalThis.addEventListener("pagehide", dispose, { once: true });
  document.addEventListener("visibilitychange", visibilityChanged);
  outlinePane.addEventListener("toggle", syncRailState);
  if (compact) {
    compactChanged(compact);
    compact.addEventListener("change", compactChanged);
  }
  syncOptions();
  syncRailState();
  syncDrawerState();
  render();
  return {
    dispose,
    suspend() { cancelPreviewImages({ retryOnReturn: true }); },
    resume() { if (!state.disposed) updateView(); },
    get dirty() { return !!drafts.summary().dirtyCount || state.docs.some((doc) => doc.composing); },
    inspectInput() {
      return { dirty: this.dirty, occupied: !!source?.value, position: source?.selectionEnd ?? 0,
        revision: state.generation + state.copyGeneration, selectionRevision: ctx.revision?.().selection ?? 0 };
    },
    refresh() {
      // 原接口同步启动，成功返回已完成的 Promise，启动异常由调用方等待并捕获。
      return new Promise((resolve) => {
        if (ctx.params.get("source") === "fullTextDraft") {
          initializeBlankDraft();
          fullTextDraftClient = connectTabFullTextDraft({
            apply: acceptFullTextDraft,
            onFailure: (code) => ctx.status(t(code === "DRAFT_REJECTED"
              ? "tabFullTextDraftConflict" : "tabFullTextDraftUnavailable"), { warning: true }),
          });
          return resolve();
        }
        state.started = true;
        ctx.status(label("Loading"));
        client.start();
        resolve();
      });
    },
  };
}
