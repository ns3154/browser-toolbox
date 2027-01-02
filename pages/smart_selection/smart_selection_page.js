// SPDX-License-Identifier: GPL-3.0-or-later
// 公开页面仅在完成父文档授权后处理短期选区，动作均等待来源文档逐次许可。
import "../../lib/i18n.js";
import "../../lib/browser_toolbox/shared/theme.js";
import * as messenger from "../ui_component_messenger.js";

const main = document.getElementById("selection");
const i18n = globalThis.BrowserToolboxI18n;
const t = (key) => i18n.message(key);
const toolTitles = {
  "json.format": "toolJsonFormat",
  "codec.transform": "toolCodecTransform",
  "time.convert": "toolTimeConvert",
  "text.diff": "toolTextDiff",
};
const statusKeys = {
  needsTimeZone: "smartSelectionStatusNeedsTimeZone",
  ambiguousTime: "smartSelectionStatusAmbiguousTime",
  invalidTime: "smartSelectionStatusInvalidTime",
  tooLarge: "smartSelectionStatusTooLarge",
  recognitionLimit: "smartSelectionStatusRecognitionLimit",
  outputLimit: "smartSelectionStatusOutputLimit",
  unavailable: "smartSelectionStatusUnavailable",
};
const kindKeys = {
  text: "smartSelectionKindText",
  timestamp: "smartSelectionKindTimestamp",
  date: "smartSelectionKindDate",
  json: "smartSelectionKindJson",
  url: "smartSelectionKindUrl",
  percent: "smartSelectionKindPercent",
  unicode: "smartSelectionKindUnicode",
  base64: "smartSelectionKindBase64",
};
let session = null, loadPromise = null, composing = false;

function element(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text != null) item.textContent = text;
  return item;
}
function button(action, key, variant, primary = false) {
  const item = element("button", primary ? "primary" : "", t(key));
  item.type = "button";
  item.dataset.action = action;
  if (variant) item.dataset.variant = variant;
  return item;
}
function compactIconButton(item, key, iconClass) {
  const label = t(key);
  item.setAttribute("aria-label", label);
  item.setAttribute("title", label);
  item.className += " icon-only";
  const icon = element("span", iconClass);
  icon.setAttribute("aria-hidden", "true");
  item.replaceChildren(icon);
}
function line(label, value, full = false, limited = false) {
  const result = element("section", "result");
  result.append(element("div", "label", t(label)));
  const preview = element("pre", `preview ${full ? "full" : "summary"}`, value);
  preview.tabIndex = full ? 0 : -1;
  result.append(preview);
  if (!full) {
    const notice = element("p", "meta fold-notice", t("smartSelectionPreviewTruncated"));
    notice.hidden = !limited;
    if (limited) preview.dataset.limited = "true";
    result.append(notice);
  }
  return result;
}
function localOriginal(s) {
  const section = element("section", "local-search-original");
  const context = element("div", "local-search-context");
  context.append(element("p", "meta local-search-scope", t("smartSelectionLocalScope")));
  context.append(line("smartSelectionOriginal", s.raw.slice(0, 2048), false, s.raw.length > 2048));
  section.append(context);
  if (s.raw !== s.raw.trim()) {
    section.append(element("p", "meta local-search-trim-hint", t("smartSelectionLocalTrimHint")));
  }
  if (s.localSearchMode === "confirm") {
    section.append(
      element("p", "status local-search-confirm-hint", t("smartSelectionLocalConfirmHint")),
    );
  }
  const details = element("details", "local-search-original");
  details.hidden = true;
  details.append(element("summary", "", t("smartSelectionLocalExpandOriginal")));
  const original = element("pre", "preview full", s.raw);
  original.tabIndex = 0;
  details.append(original);
  section.append(details);
  details.addEventListener("toggle", () => requestAnimationFrame(size));
  return section;
}
function localSearchAvailable(s) {
  return s.localSearchAvailable && !s.incognito && !s.sensitive && !s.localOutcomeUnknown &&
    ["auto", "confirm"].includes(s.localSearchMode);
}
function canDecodeUrl(value) {
  try {
    return /%[\da-f]{2}/i.test(value) && decodeURIComponent(value) !== value;
  } catch (_) {
    return false;
  }
}
function size() {
  if (!session) return;
  for (const preview of main.querySelectorAll(".preview.summary")) {
    const notice = preview.parentElement.querySelector(".fold-notice");
    if (notice) {
      notice.hidden = preview.dataset.limited !== "true" &&
        preview.scrollHeight <= preview.clientHeight + 1;
      const original = preview.closest("section.local-search-original");
      const details = original?.querySelector(":scope > details.local-search-original");
      if (details) details.hidden = notice.hidden;
    }
  }
  const height = Math.ceil(main.scrollHeight + 2);
  messenger.postMessage({ name: "smartSelectionSize", interactionId: session.id, height });
}
function revealFocus(target) {
  if (!target || !main.contains(target)) return;
  const container = main.getBoundingClientRect();
  const top = container.top + main.clientTop;
  const bottom = top + main.clientHeight;
  // 焦点环包含 2px 轮廓及 2px 偏移，不能只让按钮边框进入视口。
  const gap = 4;
  let rect = target.getBoundingClientRect();
  if (rect.top - gap < top) main.scrollTop -= top - (rect.top - gap);
  else if (rect.bottom + gap > bottom) main.scrollTop += rect.bottom + gap - bottom;
  for (
    const selector of [
      ":scope > header",
      ":scope > .local-search-outcome",
      ":scope > section.local-search-original > .local-search-context",
    ]
  ) {
    const pinned = main.querySelector(selector);
    if (!pinned || pinned.contains(target) || getComputedStyle(pinned).position !== "sticky") {
      continue;
    }
    if (target.closest("header")) {
      main.scrollTop = 0;
      return;
    }
    const bounds = pinned.getBoundingClientRect();
    rect = target.getBoundingClientRect();
    const horizontalOverlap = rect.left < bounds.right && rect.right > bounds.left;
    const visible = bounds.top < bottom && bounds.bottom > top;
    if (
      horizontalOverlap && visible && rect.top - gap < bounds.bottom &&
      rect.bottom + gap > bounds.top
    ) {
      // 粘性元素位于 padding 内，直接比较实际矩形而非猜测其吸顶坐标。
      main.scrollTop -= bounds.bottom - (rect.top - gap);
    }
  }
}
function render({ focus = false, focusAction = null } = {}) {
  if (!session) {
    main.replaceChildren();
    return;
  }
  const s = session;
  main.setAttribute("aria-busy", s.busy ? "true" : "false");
  main.dataset.mode = s.mode;
  main.dataset.kind = s.analysis?.kind || "text";
  const header = element("header");
  const compactPlain = s.mode === "main" && innerWidth <= 240 && s.analysis?.kind === "text" &&
    !s.analysis.results?.length && localSearchAvailable(s);
  main.dataset.compactLocal = compactPlain ? "true" : "false";
  if (compactPlain) header.className = "local-search-compact-header";
  let heading = t(
    s.mode === "quote"
      ? "smartSelectionQuotePreview"
      : s.mode === "search"
      ? "smartSelectionSearch"
      : kindKeys[s.analysis?.kind] || "smartSelectionTitle",
  );
  if (s.analysis?.kind === "timestamp" && !["quote", "search"].includes(s.mode)) {
    heading += ` · ${
      t(
        (s.analysis.unit === "seconds" || !s.analysis.unit && s.raw.trim().length === 10)
          ? "smartSelectionTimestampSeconds"
          : "smartSelectionTimestampMilliseconds",
      )
    }`;
  }
  header.append(element("h1", "", heading));
  const close = button("close", "smartSelectionClose");
  close.className = "close";
  close.textContent = "×";
  close.setAttribute("aria-label", t("smartSelectionClose"));
  header.append(close);
  const content = [header],
    actions = element("div", compactPlain ? "actions local-search-compact-actions" : "actions");
  const stored = !s.incognito && !s.sensitive && s.diffAvailable && s.hasOriginal;
  const notice = stored && (s.mode === "main" || s.mode === "more")
    ? element("p", "stored-notice", t("selectionStoredInWindow"))
    : null;
  notice?.setAttribute("role", "status");
  let contextualOriginal = null;
  if (s.mode === "quote") {
    content.push(element("p", "status warning", t("smartSelectionQuoteWarning")));
    if (s.sourceOmitted) content.push(element("p", "status", t("smartSelectionSourceOmitted")));
    content.push(line("smartSelectionQuotePreview", s.quote, true));
    actions.append(button("confirmCopy", "smartSelectionConfirmCopy", null, true));
    if (s.clipAvailable && !s.incognito && !s.sensitive) {
      actions.append(button("addClip", "tabFullTextAddClips"));
    }
    actions.append(button("back", "smartSelectionBack"));
  } else if (s.mode === "search") {
    content.push(element("p", "status warning", t("smartSelectionSearchPreview")));
    content.push(line("smartSelectionOriginal", s.searchText, true));
    actions.append(
      button("confirmSearch", "smartSelectionConfirmSearch", null, true),
      button("back", "smartSelectionBack"),
    );
  } else if (s.mode === "manual" || s.mode === "original") {
    content.push(line(s.manualLabel || "smartSelectionOriginal", s.manualText ?? s.raw, true));
    if (s.mode === "manual") {
      content.push(element("p", "status warning", t("smartSelectionCopyFailed")));
      actions.append(button("selectText", "smartSelectionSelectText"));
    }
    actions.append(button("back", "smartSelectionBack"));
  } else if (s.mode === "zone") {
    content.push(element("p", "status", t("smartSelectionChooseZone")));
    actions.append(
      button("applyZone", "smartSelectionSystemZone", "system"),
      button("applyZone", "smartSelectionUtcZone", "utc"),
      button("back", "smartSelectionBack"),
    );
  } else if (s.mode === "more") {
    if (localSearchAvailable(s)) {
      contextualOriginal = localOriginal(s);
      content.push(contextualOriginal);
    } else if (s.localSearchAvailable && (s.sensitive || s.localSearchMode === "blocked")) {
      content.push(
        element("p", "status warning local-search-blocked", t("smartSelectionLocalBlocked")),
      );
    }
    const stats = s.analysis?.stats;
    if (stats) {
      content.push(
        element(
          "p",
          "meta",
          `${t("smartSelectionCount")}: ${stats.count} ${
            t(stats.unit === "grapheme" ? "smartSelectionGraphemes" : "smartSelectionCodePoints")
          } · ${stats.lines} ${t("smartSelectionLines")}`,
        ),
      );
    }
    actions.append(button("viewOriginal", "smartSelectionViewOriginal"));
    if (!s.sensitive) {
      actions.append(button("quote", "smartSelectionQuote"));
      if (s.searchAvailable) actions.append(button("search", "smartSelectionSearch"));
      if (localSearchAvailable(s)) {
        actions.append(button("localSearch", "smartSelectionLocalSearch"));
      }
    }
    for (const result of s.analysis?.results || []) {
      const copy = button("copyResult", "smartSelectionCopyResult", result.id);
      copy.textContent += ` · ${t(result.labelKey)}`;
      actions.append(copy);
      const view = button("viewResult", "smartSelectionViewResult", result.id);
      view.textContent += ` · ${t(result.labelKey)}`;
      actions.append(view);
    }
    if (s.analysis?.kind === "base64" && !s.analysis.results?.length) {
      actions.append(button("confirmBase64", "smartSelectionExpandBase64"));
    }
    if (s.analysis?.kind === "url" && canDecodeUrl(s.raw.trim())) {
      actions.append(button("confirmUrlDecode", "smartSelectionViewUrlDecode"));
    }
    if (s.analysis?.status === "needsTimeZone") {
      actions.append(button("chooseZone", "smartSelectionChooseZone"));
    }
    for (const id of s.analysis?.toolIds || []) {
      if (toolTitles[id]) actions.append(button("openTool", toolTitles[id], id));
    }
    if (!s.incognito && !s.sensitive) {
      if (s.clipAvailable) actions.append(button("addClip", "tabFullTextAddClips"));
      if (s.diffAvailable) {
        const group = element("div", "diff-actions");
        if (notice) {
          group.append(
            notice,
            button("compareOriginal", "smartSelectionCompareOriginal"),
            button("clearOriginal", "smartSelectionClearOriginal"),
          );
        } else group.append(button("markOriginal", "smartSelectionMarkOriginal"));
        actions.append(group);
      }
    }
    actions.append(button("back", "smartSelectionBack"));
  } else {
    if (s.sensitive) content.push(element("p", "status warning", t("smartSelectionSensitive")));
    if (!s.sensitive && s.analysis?.results?.length) {
      for (const result of s.analysis.results) {
        content.push(
          line(result.labelKey, result.value.slice(0, 2048), false, result.value.length > 2048),
        );
      }
    } else if (!s.sensitive) {
      contextualOriginal = localSearchAvailable(s) ? localOriginal(s) : null;
      content.push(
        contextualOriginal ||
          line("smartSelectionOriginal", s.raw.slice(0, 2048), false, s.raw.length > 2048),
      );
    }
    if (s.localSearchAvailable && (s.sensitive || s.localSearchMode === "blocked")) {
      content.push(
        element("p", "status warning local-search-blocked", t("smartSelectionLocalBlocked")),
      );
    }
    if (s.analysis?.stats && (s.raw.length > 200 || s.analysis.stats.lines > 3)) {
      const stats = s.analysis.stats;
      content.push(
        element(
          "p",
          "meta",
          `${t("smartSelectionCount")}: ${stats.count} ${
            t(stats.unit === "grapheme" ? "smartSelectionGraphemes" : "smartSelectionCodePoints")
          } · ${stats.lines} ${t("smartSelectionLines")}`,
        ),
      );
    }
    if (s.analysis?.status && statusKeys[s.analysis.status]) {
      content.push(element("p", "status", t(statusKeys[s.analysis.status])));
    }
    if (!s.sensitive && s.analysis?.results?.length) {
      const result = s.analysis.results[0];
      actions.append(button("copyResult", "smartSelectionCopyResult", result.id, true));
    }
    const originalCopy = button(
      "copyOriginal",
      "smartSelectionCopyOriginal",
      null,
      !s.analysis?.results?.length,
    );
    if (compactPlain) compactIconButton(originalCopy, "smartSelectionCopyOriginal", "copy-icon");
    actions.append(originalCopy);
    if (!s.sensitive && !s.analysis?.results?.length) {
      if (compactPlain) actions.append(button("localSearch", "smartSelectionLocalSearch"));
      const quote = button("quote", "smartSelectionQuote");
      if (compactPlain) compactIconButton(quote, "smartSelectionQuote", "quote-icon");
      actions.append(quote);
      if (!compactPlain && localSearchAvailable(s)) {
        actions.append(button("localSearch", "smartSelectionLocalSearch"));
      }
    }
    if (notice) {
      content.push(notice);
      if (!compactPlain) actions.append(button("compareOriginal", "smartSelectionCompareOriginal"));
    }
    actions.append(button("more", "smartSelectionMore"));
  }
  const unknownOutcome = s.status === "smartSelectionLocalOutcomeUnknown";
  const status = s.status
    ? element("p", unknownOutcome ? "status local-search-outcome" : "status", t(s.status))
    : null;
  if (status && !unknownOutcome) {
    status.setAttribute("role", "status");
    content.push(status);
  }
  s.compactActions = s.mode === "main" && innerWidth <= 240;
  s.compactLocal = innerWidth <= 240 && Boolean(contextualOriginal);
  if (s.compactLocal) contextualOriginal.append(actions);
  else if (s.compactActions) content.splice(1, 0, actions);
  else content.push(actions);
  if (unknownOutcome) {
    status.setAttribute("role", "status");
    content.splice(1, 0, status);
  }
  main.replaceChildren(...content);
  if (focus) {
    const candidates = [...main.querySelectorAll("button[data-action]")];
    const target = focusAction
      ? candidates.find((item) =>
        item.dataset.action === focusAction.action &&
        (item.dataset.variant || null) === focusAction.variant
      ) || actions.querySelector("button")
      : actions.querySelector("button");
    target?.focus({ preventScroll: true });
    revealFocus(target);
  }
  requestAnimationFrame(size);
}
function send(action, variant) {
  if (!session || session.busy && !["back", "close", "closeWorkbench"].includes(action)) return;
  session.actionVersion++;
  session.busy = true;
  if (action === "localSearch" || action === "addClip" || action === "compareOriginal") {
    session.status = action === "localSearch"
      ? "smartSelectionLocalPending"
      : "smartSelectionLoading";
    for (const item of main.querySelectorAll("button[data-action]")) {
      if (item.dataset.action === action) item.setAttribute("aria-disabled", "true");
    }
    const status = element("p", "status local-search-pending", t(session.status));
    status.setAttribute("role", "status");
    main.append(status);
    requestAnimationFrame(size);
  }
  messenger.postMessage({
    name: "smartSelectionAction",
    interactionId: session.id,
    action,
    variant: variant || null,
  });
}
async function ensureCore() {
  if (!loadPromise) {
    loadPromise = (async () => {
      await import("../../lib/browser_toolbox/tools/document_formatters.js");
      await import("../tools/json_tool.js");
      await import("../tools/codec_tool.js");
      await import("../tools/time_tool.js");
      await import("../../lib/browser_toolbox/tools/smart_selection.js");
      await import("../../lib/browser_toolbox/tools/selection_quote.js");
    })();
  }
  return loadPromise;
}
async function analyze(options, version = session?.actionVersion) {
  const s = session;
  await ensureCore();
  if (s !== session || s.actionVersion !== version) return false;
  const analysis = await BrowserToolboxSmartSelectionCore.analyze(s.raw, options);
  if (s !== session || s.actionVersion !== version) return false;
  s.analysis = analysis;
  s.sensitive = s.sensitive || analysis.sensitive;
  return true;
}
async function copy(value, label) {
  const s = session;
  const version = s.actionVersion;
  s.busy = true;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("CLIPBOARD_UNAVAILABLE");
    await navigator.clipboard.writeText(value);
    if (session === s && s.actionVersion === version) {
      messenger.postMessage({ name: "smartSelectionCopied", interactionId: s.id });
    }
  } catch (_) {
    if (session !== s || s.actionVersion !== version) return;
    s.busy = false;
    s.mode = "manual";
    s.manualText = value;
    s.manualLabel = label;
    render({ focus: true });
  }
}
function unmountWorkbench(s) {
  const workbench = s?.workbench;
  if (!workbench) return;
  s.workbench = null;
  workbench.controls?.remove();
  try {
    Promise.resolve(workbench.module?.unmountSelectionWorkbench?.()).catch(() => {});
  } catch (_) {}
  document.body.classList.remove("smart-selection-workbench-open");
  main.hidden = false;
}
async function openWorkbench(data) {
  const s = session;
  if (!s) return;
  if (
    !s.incognito || chrome.extension?.inIncognitoContext !== true || s.workbench ||
    !data.embedded ||
    !s.analysis?.toolIds?.includes(data.toolId) || !toolTitles[data.toolId] ||
    typeof data.receiptId !== "string" || !data.receiptId || data.receiptId.length > 128
  ) {
    if (typeof data.receiptId === "string" && data.receiptId.length <= 128) {
      messenger.postMessage({
        name: "smartSelectionWorkbenchFailed",
        interactionId: s.id,
        receiptId: data.receiptId,
        toolId: data.toolId,
      });
    }
    return;
  }
  const controls = element("div", "smart-selection-workbench-controls");
  const title = element(
    "span",
    "",
    `${t("smartSelectionOpenTool")} · ${t(toolTitles[data.toolId])}`,
  );
  const loading = element("span", "smart-selection-workbench-loading", t("smartSelectionLoading"));
  loading.setAttribute("role", "status");
  title.append(" ", loading);
  controls.append(
    title,
    button("closeWorkbench", "smartSelectionClose"),
  );
  document.body.prepend(controls);
  document.body.classList.add("smart-selection-workbench-open");
  main.hidden = true;
  const workbench = s.workbench = {
    toolId: data.toolId,
    receiptId: data.receiptId,
    controls,
    module: null,
  };
  const current = () => session === s && s.workbench === workbench;
  try {
    const module = await import("../tools/index.js");
    if (!current()) return;
    workbench.module = module;
    const ok = await module.mountSelectionWorkbench({
      toolId: workbench.toolId,
      input: s.raw,
      isCurrent: current,
    });
    if (!current()) {
      await module.unmountSelectionWorkbench();
      return;
    }
    if (ok) loading.remove();
    messenger.postMessage({
      name: ok ? "smartSelectionWorkbenchReady" : "smartSelectionWorkbenchFailed",
      interactionId: s.id,
      receiptId: workbench.receiptId,
      toolId: workbench.toolId,
    });
  } catch (_) {
    if (current()) {
      messenger.postMessage({
        name: "smartSelectionWorkbenchFailed",
        interactionId: s.id,
        receiptId: workbench.receiptId,
        toolId: workbench.toolId,
      });
    }
  }
}
async function grant(data) {
  const s = session;
  if (!s || data.interactionId !== s.id) return;
  s.busy = false;
  if (!data.ok) {
    if (data.action === "localSearch" && data.status === "smartSelectionLocalOutcomeUnknown") {
      s.localOutcomeUnknown = true;
    }
    s.status = data.status || "smartSelectionActionFailed";
    if (data.action === "localSearch" && s.status === "smartSelectionLocalOutcomeUnknown") {
      render({
        focus: true,
        focusAction: { action: s.mode === "more" ? "viewOriginal" : "copyOriginal", variant: null },
      });
    } else render();
    return;
  }
  s.status = null;
  switch (data.action) {
    case "close":
      session = null;
      main.replaceChildren();
      return;
    case "more":
      s.mode = "more";
      break;
    case "back":
      s.mode = "main";
      break;
    case "viewOriginal":
      s.mode = "original";
      s.manualText = null;
      s.manualLabel = "smartSelectionOriginal";
      break;
    case "viewResult": {
      const result = s.analysis?.results?.find((item) => item.id === data.variant);
      if (result) {
        s.mode = "original";
        s.manualText = result.value;
        s.manualLabel = result.labelKey;
      }
      break;
    }
    case "quote": {
      const result = BrowserToolboxSelectionQuote.create(s.raw, data.source);
      if (!result.text) {
        s.status = "smartSelectionActionFailed";
        break;
      }
      s.quote = result.text;
      s.sourceOmitted = Boolean(result.omitted || !data.source?.url);
      s.mode = "quote";
      break;
    }
    case "search":
      s.searchText = data.text;
      s.mode = "search";
      break;
    case "chooseZone":
      s.mode = "zone";
      break;
    case "applyZone":
      s.busy = true;
      if (
        !await analyze({
          timeZone: data.variant === "utc"
            ? "UTC"
            : Intl.DateTimeFormat().resolvedOptions().timeZone,
        })
      ) return;
      s.busy = false;
      s.mode = "main";
      break;
    case "confirmBase64":
      s.busy = true;
      if (!await analyze({ confirmBase64: true })) return;
      s.busy = false;
      s.mode = "main";
      break;
    case "confirmUrlDecode":
      s.busy = true;
      if (!await analyze({ confirmUrlDecode: true })) return;
      s.busy = false;
      s.mode = "main";
      break;
    case "copyOriginal":
      return copy(s.raw, "smartSelectionOriginal");
    case "copyResult": {
      const result = s.analysis?.results?.find((item) => item.id === data.variant);
      if (result) return copy(result.value, result.labelKey);
      s.status = "smartSelectionActionFailed";
      break;
    }
    case "confirmCopy":
      return copy(s.quote, "smartSelectionQuotePreview");
    case "selectText": {
      const preview = main.querySelector(".preview");
      if (preview) {
        const range = document.createRange();
        range.selectNodeContents(preview);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return;
    }
    case "openTool":
      if (data.embedded === true) return openWorkbench(data);
      return;
    case "confirmSearch":
      return;
  }
  render({ focus: true });
}

document.addEventListener("compositionstart", () => composing = true);
document.addEventListener("compositionend", () => composing = false);
document.addEventListener("focusin", (event) => revealFocus(event.target));
document.addEventListener("click", (event) => {
  if (!event.isTrusted || composing) return;
  const item = event.target.closest("button[data-action]");
  if (session?.workbench) {
    if (
      item?.dataset.action === "closeWorkbench" &&
      item.closest(".smart-selection-workbench-controls")
    ) {
      send("closeWorkbench");
    }
    return;
  }
  if (item && main.contains(item) && !item.disabled) {
    send(item.dataset.action, item.dataset.variant);
  }
});
document.addEventListener("keydown", (event) => {
  if (!event.isTrusted || event.isComposing || composing || event.keyCode === 229) return;
  if (session?.workbench) {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      send("closeWorkbench");
    }
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    const expanded = main.querySelector("details.local-search-original[open]");
    if (expanded) {
      expanded.open = false;
      expanded.querySelector("summary")?.focus({ preventScroll: true });
      requestAnimationFrame(size);
      return;
    }
    send(session?.mode === "main" ? "close" : "back");
  } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    const buttons = [...main.querySelectorAll("button:not(:disabled)")];
    const index = buttons.indexOf(document.activeElement);
    if (index >= 0 && buttons.length) {
      event.preventDefault();
      buttons[
        (index + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1) + buttons.length) %
        buttons.length
      ].focus();
    }
  }
});

messenger.registerHandler(async ({ data }) => {
  if (data?.name === "activate" && typeof data.raw === "string") {
    const current = session = {
      id: data.interactionId,
      raw: data.raw,
      incognito: data.incognito === true,
      sensitive: data.sensitive === true,
      searchAvailable: data.searchAvailable === true,
      localSearchAvailable: data.localSearchAvailable === true &&
        ["auto", "confirm", "blocked"].includes(data.localSearchMode),
      localSearchMode: data.localSearchMode,
      clipAvailable: data.clipAvailable === true,
      diffAvailable: data.diffAvailable === true,
      hasOriginal: data.hasOriginal === true,
      mode: "main",
      analysis: null,
      busy: false,
      actionVersion: 0,
      status: null,
    };
    i18n.setLocale(data.language);
    BrowserToolboxTheme.applyTheme(data.theme, document);
    document.documentElement.lang = i18n.locale().replaceAll("_", "-");
    main.replaceChildren(element("p", "status", t("smartSelectionLoading")));
    try {
      if (!await analyze()) return;
      if (session === current) render({ focus: data.focus === true });
    } catch (_) {
      if (session === current) {
        current.analysis = { kind: "text", results: [], toolIds: [] };
        current.status = "smartSelectionActionFailed";
        render({ focus: data.focus === true });
      }
    }
  } else if (data?.name === "smartSelectionGrant") await grant(data);
  else if (data?.name === "smartSelectionLocalCapability" && data.interactionId === session?.id) {
    const current = session;
    current.localSearchAvailable = data.available === true &&
      ["auto", "confirm", "blocked"].includes(data.mode);
    current.localSearchMode = data.mode;
    current.clipAvailable = data.clipAvailable === true;
    current.diffAvailable = data.diffAvailable === true;
    current.hasOriginal = data.hasOriginal === true;
    const focused = document.activeElement;
    const focusAction = focused?.dataset?.action
      ? { action: focused.dataset.action, variant: focused.dataset.variant || null }
      : null;
    render({ focus: Boolean(focusAction), focusAction });
  } else if (
    data?.name === "smartSelectionWorkbenchAbort" && data.interactionId === session?.id &&
    data.receiptId === session?.workbench?.receiptId
  ) {
    const current = session;
    unmountWorkbench(current);
    current.mode = "more";
    current.busy = false;
    current.status = data.status || "smartSelectionActionFailed";
    render({ focus: true });
  } else if (data?.name === "hidden" && data.interactionId === session?.id) {
    unmountWorkbench(session);
    session = null;
    main.replaceChildren();
  }
});
messenger.init();
window.addEventListener("blur", (event) => {
  if (!event.isTrusted) return;
  const current = session;
  setTimeout(() => {
    if (current && session === current && !document.hasFocus()) {
      messenger.postMessage({ name: "smartSelectionFocusLost", interactionId: current.id });
    }
  }, 0);
});
window.addEventListener("pagehide", () => {
  if (session) unmountWorkbench(session);
  session = null;
  main.replaceChildren();
});
window.addEventListener("resize", () => {
  if (!session?.analysis || session.workbench) return;
  const compact = session.mode === "main" && innerWidth <= 240;
  const compactLocal = innerWidth <= 240 && localSearchAvailable(session) &&
    (session.mode === "more" || session.mode === "main" && !session.analysis?.results?.length);
  if (compact !== session.compactActions || compactLocal !== session.compactLocal) {
    const focused = document.activeElement;
    const focusAction = focused?.dataset?.action
      ? { action: focused.dataset.action, variant: focused.dataset.variant || null }
      : null;
    render({ focus: Boolean(focusAction), focusAction });
  } else {
    revealFocus(document.activeElement);
    requestAnimationFrame(size);
  }
});
