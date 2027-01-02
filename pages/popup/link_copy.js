// SPDX-License-Identifier: GPL-3.0-or-later
import { buildLinkOutput } from "../../lib/browser_toolbox/links/smart_links.js";
import { saveLinkPreferences } from "../../lib/browser_toolbox/links/link_preferences.js";

const FORMATS = ["url", "title", "markdown"];
const INVALID_REASONS = new Set(["closed", "navigated", "invalid"]);
const REASONS = new Set([
  "invalid",
  "restricted",
  "malformed",
  "credentials",
  "session",
  "signature",
  "callback",
  "path",
  "nested",
  "title",
  "tracking",
  "merged",
]);
let nextId = 0;
let operationOwner = null;

function message(suffix, values = {}) {
  const key = `linkCopy${suffix}`;
  let value = globalThis.BrowserToolboxI18n?.message(key) ||
    globalThis.chrome?.i18n?.getMessage?.(key) || key;
  for (const [name, replacement] of Object.entries(values)) {
    value = value.replaceAll(`{${name}}`, String(replacement));
  }
  return value;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(action, text) {
  const node = element("button", "", text);
  node.type = "button";
  node.dataset.action = action;
  return node;
}

function formatLabel(format) {
  return message(
    format === "url" ? "FormatUrl" : format === "title" ? "FormatTitle" : "FormatMarkdown",
  );
}

function safeContextLabel(value) {
  if (typeof value !== "string" || value.length > 80) return "";
  const translated = (key) =>
    globalThis.BrowserToolboxI18n?.message(key) ||
    globalThis.chrome?.i18n?.getMessage?.(key) || "";
  const current = translated("tabManageCurrentWindow");
  const template = translated("tabManageWindowNumber");
  const collapsed = translated("tabManageGroupCollapsed");
  const parts = value.split(" · ");
  if (parts.length > 2 || parts.length === 2 && (!collapsed || parts[1] !== collapsed)) return "";
  const pieces = template.split("{number}");
  const windowNumber = pieces.length === 2 && parts[0].startsWith(pieces[0]) &&
    parts[0].endsWith(pieces[1]) &&
    parts[0].slice(pieces[0].length, parts[0].length - pieces[1].length || undefined);
  if ((!current || parts[0] !== current) && !/^[1-9][0-9]{0,5}$/.test(windowNumber || "")) {
    return "";
  }
  return value;
}

function snapshot(item) {
  const value = item && typeof item === "object" ? item : {};
  const result = {
    title: typeof value.title === "string" ? value.title : "",
    url: typeof value.url === "string" ? value.url : "",
    invalid: value.invalid === true,
    invalidReason: INVALID_REASONS.has(value.invalidReason) ? value.invalidReason : "invalid",
    // 仅接受固定的本地化窗口模板和折叠文案，不接受页面或用户自定义文字。
    contextLabel: safeContextLabel(value.contextLabel),
    hasContextLabel: Object.hasOwn(value, "contextLabel"),
  };
  if (result.invalid) {
    result.title = "";
    result.url = "";
    result.contextLabel = "";
  }
  for (const key of ["id", "tabId", "windowId"]) {
    if (Object.hasOwn(value, key)) result[key] = value[key];
  }
  return result;
}

// 只接受原位置的来源；地址或身份改变时不采用新页面。
function checkedItems(original, latest) {
  if (!Array.isArray(latest) || latest.length !== original.length) return null;
  return latest.map((item, index) => {
    const before = original[index];
    const current = snapshot(item);
    const changedIdentity = ["id", "tabId", "windowId"].some((key) =>
      Object.hasOwn(before, key) && Object.hasOwn(current, key) && before[key] !== current[key]
    );
    if (before.invalid || current.invalid || changedIdentity || current.url !== before.url) {
      const invalidReason = current.invalid && current.invalidReason !== "invalid"
        ? current.invalidReason
        : before.invalid && before.invalidReason !== "invalid"
        ? before.invalidReason
        : !current.invalid && !before.invalid && !changedIdentity && current.url !== before.url
        ? "navigated"
        : "invalid";
      // 失效来源不可在同一次操作中恢复，也不能保留旧标题与旧地址。
      return original[index] = { title: "", url: "", invalid: true, invalidReason };
    }
    return {
      title: current.title,
      url: before.url,
      invalid: false,
      contextLabel: current.hasContextLabel ? current.contextLabel : before.contextLabel,
    };
  });
}

function signature(result) {
  return JSON.stringify([
    result.text,
    result.count,
    result.cleaned,
    result.removed,
    result.excluded,
    result.merged,
    result.review,
    result.tooLarge,
    result.rows.map((
      { index, title, host, url, status, reason, invalidReason, start, end },
    ) => [index, title, host, url, status, reason, invalidReason, start, end]),
  ]);
}

/** 创建可嵌入管理页、弹窗或独立预览页的复制交互。 */
export function createLinkCopy(options = {}) {
  const scope = options.scope === "batch" ? "batch" : "single";
  // 未知隐私环境与无痕一样，不访问持久化偏好。
  const canPersist = options.incognito === false;
  const id = ++nextId;
  const owner = {};
  let generation = 0;
  let state = null;
  let busy = false;
  let destroyed = false;
  let previousFocus = null;
  let toastTimer = null;
  let saveQueue = Promise.resolve();
  let manualCopyAttempt = 0;
  let manualCopyPermit = null;

  const dialog = element("dialog", "bt-link-copy");
  dialog.setAttribute("aria-labelledby", `bt-link-copy-title-${id}`);
  const header = element("header", "bt-link-copy__header");
  const heading = element("h2", "", message("Heading"));
  heading.id = `bt-link-copy-title-${id}`;
  const headerTitle = element("div", "bt-link-copy__heading");
  const subtitle = element("span", "bt-link-copy__subtitle");
  headerTitle.append(heading, subtitle);
  const format = element("div", "bt-link-copy__format");
  format.setAttribute("role", "group");
  format.setAttribute("aria-label", message("FormatLabel"));
  const formatButtons = [];
  for (const value of FORMATS) {
    const choice = button("format", formatLabel(value));
    choice.dataset.format = value;
    choice.addEventListener("click", () => {
      if (state && !busy) {
        setPreferences({ format: value });
        refreshResult();
      }
    });
    formatButtons.push(choice);
    format.append(choice);
  }
  const reset = button("reset", message("Reset"));
  const close = button("close", "×");
  close.setAttribute("aria-label", message("Close"));
  header.append(headerTitle, format, close);

  const notice = element("p", "bt-link-copy__notice");
  notice.setAttribute("role", "status");
  notice.setAttribute("aria-live", "polite");
  const body = element("div", "bt-link-copy__body");
  const audit = element("section", "bt-link-copy__audit");
  audit.setAttribute("aria-label", message("AuditLabel"));
  const filters = element("div", "bt-link-copy__filters");
  const all = button("filter-all", "");
  const cleaned = button("filter-cleaned", "");
  const skipped = button("filter-skipped", "");
  filters.append(all, cleaned, skipped);
  const search = element("input", "bt-link-copy__search");
  search.type = "search";
  search.placeholder = message("SearchPlaceholder");
  search.setAttribute("aria-label", message("SearchLabel"));
  const filterNote = element("p", "bt-link-copy__hint", message("FilterHint"));
  const list = element("div", "bt-link-copy__list");
  audit.append(filters, search, filterNote, list);

  const output = element("section", "bt-link-copy__output");
  output.setAttribute("aria-label", message("OutputLabel"));
  const controls = element("div", "bt-link-copy__controls");
  const stripLabel = element("label", "bt-link-copy__check");
  const strip = element("input");
  strip.type = "checkbox";
  stripLabel.append(strip, document.createTextNode(message("StripTracking")));
  const mergeLabel = element("label", "bt-link-copy__check");
  const merge = element("input");
  merge.type = "checkbox";
  mergeLabel.append(merge, document.createTextNode(message("MergeOnce")));
  const selectAll = button("select-all", message("SelectAll"));
  controls.append(stripLabel, mergeLabel, reset, selectAll);
  const outputNote = element("div", "bt-link-copy__output-note");
  const currentMatch = element("span", "bt-link-copy__current");
  const stats = element("span", "bt-link-copy__stats");
  const scrollHint = element("span", "bt-link-copy__scroll-hint", message("ScrollHint"));
  outputNote.append(currentMatch, stats, scrollHint);
  const textView = element("pre", "bt-link-copy__text");
  textView.setAttribute("aria-label", message("OutputLabel"));
  textView.tabIndex = 0;
  const manual = element("div", "bt-link-copy__manual");
  const manualDescription = element("p", "bt-link-copy__manual-description");
  const manualBar = element("div", "bt-link-copy__manual-bar");
  const manualSelected = element("span", "bt-link-copy__manual-selected");
  const manualHint = element("span", "bt-link-copy__manual-shortcut");
  const shortcutPrefix = element("span", "", message("ManualPress"));
  const shortcutModifier = element("kbd", "bt-link-copy__key");
  const shortcutKey = element("kbd", "bt-link-copy__key", "C");
  const shortcutSuffix = element("span", "", message("ManualCopyKey"));
  manualHint.append(shortcutPrefix, shortcutModifier, shortcutKey, shortcutSuffix);
  const textarea = element("textarea", "bt-link-copy__textarea");
  textarea.readOnly = true;
  textarea.setAttribute("aria-label", message("ManualTextLabel"));
  manualBar.append(manualSelected, manualHint);
  manual.append(manualDescription, manualBar, textarea);
  output.append(controls, textView, outputNote, manual);
  body.append(audit, output);

  const footer = element("footer", "bt-link-copy__footer");
  const summary = element("p", "bt-link-copy__summary");
  summary.setAttribute("aria-live", "polite");
  const footerActions = element("div", "bt-link-copy__actions");
  const recheck = button("recheck", message("Recheck"));
  const copy = button("copy", "");
  const back = button("back", message("ReturnAdjust"));
  const closeFooter = button("close-footer", message("Close"));
  footerActions.append(recheck, back, closeFooter, copy);
  footer.append(summary, footerActions);
  dialog.append(header, notice, body, footer);

  const toast = element("div", "bt-link-copy__toast");
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.hidden = true;
  document.body.append(dialog, toast);

  function notify(text, success = false) {
    try {
      options.onStatus?.(text);
    } catch (_) { /* 宿主回调不能阻断复制流程。 */ }
    toast.textContent = text;
    toast.classList.toggle("is-success", success);
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
      toast.textContent = "";
    }, 4000);
  }

  function setPreferences(patch) {
    if (!state) return;
    Object.assign(state, patch);
    const prefs = { format: state.format, stripTracking: state.stripTracking };
    try {
      options.onPreferences?.(prefs);
    } catch (_) { /* 偏好通知不改变复制资格。 */ }
    if (canPersist) {
      // 串行保存，避免快速切换时较早的异步写入覆盖最后一次选择。
      saveQueue = saveQueue.then(() => saveLinkPreferences(scope, false, patch)).catch(() => {
        if (!destroyed) notify(message("PreferenceSaveFailed"));
      });
    }
  }

  function calculate(items) {
    const result = buildLinkOutput(items, {
      format: state.format,
      stripTracking: state.stripTracking,
      merge: state.merge,
      includeReviewDetails: true,
    });
    for (const row of result.rows) {
      row.contextLabel = row.status !== "excluded" ? items[row.index]?.contextLabel || "" : "";
    }
    // 需复核的条目也可能同时去除了跟踪参数，筛选时不能遗漏这些条目。
    result.cleanedIndices = new Set();
    if (state.stripTracking && result.cleaned) {
      const original = buildLinkOutput(items, {
        format: state.format,
        stripTracking: false,
        merge: false,
      });
      for (const row of result.rows) {
        if (
          row.status !== "excluded" && row.status !== "merged" &&
          original.rows[row.index]?.url !== row.url
        ) result.cleanedIndices.add(row.index);
      }
    }
    return result;
  }

  function rowReason(row) {
    if (row.invalidReason === "closed") return message("ReasonClosed");
    if (row.invalidReason === "navigated") return message("ReasonNavigated");
    const code = REASONS.has(row.reason) ? row.reason : "";
    return code ? message(`Reason${code[0].toUpperCase()}${code.slice(1)}`) : "";
  }

  function changeDetails(row) {
    const removed = row.removedKeys?.length
      ? message("RemovedKeys", { keys: row.removedKeys.join(", ") })
      : "";
    // 保留的片段只来自已经过风险检查的最终网址，核对信息也不截断。
    const retained = row.keptParts?.length
      ? message("KeptParts", { parts: row.keptParts.join(", ") })
      : "";
    const reason = row.reason === "tracking" && removed ? "" : rowReason(row);
    return [removed, retained, reason].filter(Boolean).join(" · ");
  }

  function rowDetails(row) {
    return [row.removedKeys?.length ? "" : row.host, changeDetails(row), row.contextLabel].filter(
      Boolean,
    ).join(" · ");
  }

  function renderCurrent(result) {
    const row = result?.rows.find((entry) => entry.index === state.currentIndex);
    currentMatch.textContent = row && !["excluded", "merged"].includes(row.status)
      ? message("CurrentMatch", {
        number: `#${String(row.index + 1).padStart(2, "0")}`,
        detail: changeDetails(row) || message("StatusKept"),
      })
      : "";
  }

  function renderRows(result) {
    list.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase();
    for (const row of result?.rows || []) {
      const isSkipped = row.status === "excluded" || row.status === "merged";
      if (state.filter === "cleaned" && !result.cleanedIndices.has(row.index)) continue;
      if (state.filter === "skipped" && !isSkipped) continue;
      const title = typeof row.title === "string" ? row.title : "";
      const host = typeof row.host === "string" ? row.host : "";
      if (query && !`${title} ${host}`.toLocaleLowerCase().includes(query)) continue;
      const details = rowDetails(row);
      const item = button("locate", "");
      item.className = `bt-link-copy__row bt-link-copy__row--${
        row.invalidReason ? "invalid" : row.status
      }`;
      item.classList.toggle("is-current", row.index === state.currentIndex && !isSkipped);
      item.dataset.index = String(row.index);
      item.setAttribute(
        "aria-label",
        [
          message("ItemNumber", { number: row.index + 1 }),
          title || host || message("UnavailableItem"),
          row.removedKeys?.length && host !== title ? host : "",
          details,
        ].filter(Boolean).join(" · "),
      );
      const number = element(
        "span",
        "bt-link-copy__number",
        `#${String(row.index + 1).padStart(2, "0")}`,
      );
      const name = element(
        "strong",
        "bt-link-copy__row-title",
        title || host || message("UnavailableItem"),
      );
      const detail = element("span", "bt-link-copy__row-detail", details);
      const statusName = row.invalidReason || row.status;
      const status = element(
        "span",
        "bt-link-copy__badge",
        message(`Status${statusName[0].toUpperCase()}${statusName.slice(1)}`),
      );
      item.append(number, name, status, detail);
      item.addEventListener("click", () => {
        const target = textView.querySelector(`[data-index="${row.index}"]`);
        if (target) {
          for (const node of list.querySelectorAll(".is-current")) {
            node.classList.remove("is-current");
          }
          item.classList.add("is-current");
          for (const node of textView.querySelectorAll(".is-current")) {
            node.classList.remove("is-current");
          }
          target.classList.add("is-current");
          state.currentIndex = row.index;
          renderCurrent(result);
          target.scrollIntoView?.({ block: "nearest" });
          textView.focus();
        }
      });
      list.append(item);
    }
  }

  function renderText(result) {
    textView.replaceChildren();
    if (!result || result.tooLarge) return;
    let cursor = 0;
    for (const row of result.rows) {
      if (["excluded", "merged"].includes(row.status)) continue;
      const { start, end } = row;
      if (
        !Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end <= start ||
        end > result.text.length
      ) continue;
      const separator = element(
        "span",
        "bt-link-copy__separator",
        result.text.slice(cursor, start),
      );
      textView.append(separator);
      const span = element("span", "bt-link-copy__text-row");
      if (
        Number.isInteger(row.urlStart) && Number.isInteger(row.urlEnd) &&
        row.urlStart >= start && row.urlEnd <= end
      ) {
        span.append(document.createTextNode(result.text.slice(start, row.urlStart)));
        const url = result.text.slice(row.urlStart, row.urlEnd);
        let cursor = 0;
        const partStart = url.indexOf("?") >= 0 ? url.indexOf("?") : url.indexOf("#");
        for (const part of row.outputKeptParts || []) {
          const at = partStart >= 0 ? url.indexOf(part, Math.max(cursor, partStart)) : -1;
          if (!part || at < 0) continue;
          span.append(document.createTextNode(url.slice(cursor, at)));
          span.append(element("span", "bt-link-copy__kept-part", part));
          cursor = at + part.length;
        }
        span.append(document.createTextNode(url.slice(cursor)));
        span.append(document.createTextNode(result.text.slice(row.urlEnd, end)));
      } else {
        span.textContent = result.text.slice(start, end);
      }
      span.dataset.index = String(row.index);
      span.dataset.label = `#${String(row.index + 1).padStart(2, "0")}`;
      span.classList.toggle("is-current", row.index === state.currentIndex);
      textView.append(span);
      cursor = end;
    }
    const separator = element("span", "bt-link-copy__separator", result.text.slice(cursor));
    textView.append(separator);
  }

  function render() {
    if (!state || destroyed) return;
    const result = state.stale ? null : state.result;
    const invalidRows = state.stale
      ? state.original.flatMap((item, index) =>
        item.invalid
          ? [{
            index,
            title: "",
            host: "",
            status: "excluded",
            reason: "invalid",
            invalidReason: item.invalidReason || "invalid",
          }]
          : []
      )
      : [];
    const changedCount = state.items?.filter((item) => item.invalid).length || 0;
    const validCount = state.original.length - changedCount;
    subtitle.textContent = message("FilterAll", { count: state.original.length });
    for (const choice of formatButtons) {
      choice.setAttribute("aria-pressed", String(choice.dataset.format === state.format));
      choice.disabled = busy;
    }
    strip.checked = state.stripTracking;
    merge.checked = state.merge;
    for (const control of [strip, merge, reset]) control.disabled = busy;
    all.textContent = message("FilterAll", {
      count: state.stale ? state.original.length : result?.rows.length || 0,
    });
    cleaned.textContent = message("FilterCleaned", { count: result?.cleaned || 0 });
    skipped.textContent = message("FilterSkipped", {
      count: state.stale ? invalidRows.length : (result?.excluded || 0) + (result?.merged || 0),
    });
    for (const [node, value] of [[all, "all"], [cleaned, "cleaned"], [skipped, "skipped"]]) {
      node.setAttribute("aria-pressed", String(state.filter === value));
      node.disabled = !result || busy;
    }
    search.disabled = !result || busy;
    search.hidden = state.original.length <= 10;
    filterNote.hidden = state.original.length <= 10;
    notice.textContent = changedCount && result
      ? message("ChangedBanner", {
        selected: state.original.length,
        valid: validCount,
        changed: changedCount,
      })
      : state.notice || "";
    notice.hidden = !notice.textContent;
    renderRows(state.stale ? { rows: invalidRows, cleanedIndices: new Set() } : result);
    renderText(result);
    renderCurrent(result);
    stats.textContent = result && !result.tooLarge
      ? message("TextStats", {
        count: result.count,
        format: formatLabel(state.format),
        bytes: new TextEncoder().encode(result.text).length,
      })
      : "";
    scrollHint.hidden = !result || result.count <= 10 ||
      textView.scrollHeight <= textView.clientHeight;
    if (changedCount && result) currentMatch.textContent = message("ChangedReselect");
    const manualVisible = state.manual && result && !result.tooLarge;
    dialog.classList.toggle("is-manual", Boolean(manualVisible));
    dialog.classList.toggle("is-manual-failure", Boolean(manualVisible && state.manualFailed));
    dialog.classList.toggle("is-large", state.original.length > 10);
    dialog.classList.toggle(
      "is-changed",
      Boolean(changedCount) || state.notice === message("ChangedReview"),
    );
    heading.textContent = manualVisible
      ? message(state.manualFailed ? "WriteFailed" : "ManualTextLabel")
      : message("Heading");
    if (
      manualVisible &&
      (state.manualReady || state.manualFailed && state.notice === message("WriteFailed"))
    ) {
      notice.hidden = true;
    }
    if (manualVisible && selectAll.parentNode !== manualBar) manualBar.prepend(selectAll);
    else if (!manualVisible && selectAll.parentNode !== controls) controls.append(selectAll);
    manual.hidden = !manualVisible;
    textView.hidden = Boolean(manualVisible);
    const manualText = manualVisible ? result.text : "";
    if (textarea.value !== manualText) textarea.value = manualText;
    manualDescription.hidden = !state.manualFailed;
    manualDescription.textContent = manualVisible && state.manualFailed
      ? message("ManualDescription", {
        count: result.count,
        format: formatLabel(state.format),
        removed: result.removed,
      })
      : "";
    manualSelected.textContent = message("ManualSelected", { count: result?.count || 0 });
    manualSelected.hidden = !state.manualReady;
    shortcutModifier.textContent = /mac|iphone|ipad/i.test(globalThis.navigator?.platform || "")
      ? "⌘"
      : "Ctrl";
    selectAll.disabled = !result || result.tooLarge || !result.count || busy;
    recheck.hidden = !state.stale;
    recheck.disabled = busy || typeof state.revalidate !== "function";
    back.hidden = !manualVisible;
    back.disabled = busy;
    closeFooter.textContent = message(
      manualVisible ? "Close" : changedCount ? "ReturnReselect" : "ReturnAdjust",
    );
    copy.hidden = Boolean(state.manual) || state.stale;
    copy.disabled = !result || !result.count || result.tooLarge || busy;
    copy.textContent = message(result?.excluded || result?.merged ? "CopyValid" : "CopyCount", {
      count: result?.count || 0,
    });
    if (state.stale) {
      summary.textContent = [
        message("StaleSummary"),
        invalidRows.length ? message("FilterSkipped", { count: invalidRows.length }) : "",
      ].filter(Boolean).join(" · ");
    } else if (!result) summary.textContent = message("Checking");
    else if (result.tooLarge) summary.textContent = message("TooLarge");
    else if (changedCount) {
      const counts = { selected: state.original.length, valid: validCount, changed: changedCount };
      const template = message("ChangedSummary");
      summary.replaceChildren();
      let position = 0;
      for (const match of template.matchAll(/\{(selected|valid|changed)\}/g)) {
        summary.append(document.createTextNode(template.slice(position, match.index)));
        summary.append(
          element("span", `bt-link-copy__summary-${match[1]}`, String(counts[match[1]])),
        );
        position = match.index + match[0].length;
      }
      summary.append(document.createTextNode(template.slice(position)));
    } else if (!result.count) summary.textContent = message("NoValid");
    else {
      summary.replaceChildren();
      const parts = [
        ["available", message("SummaryAvailable", { count: result.count })],
        ["cleaned", message("SummaryCleaned", { count: result.cleaned })],
        ["skipped", message("SummarySkipped", { count: result.excluded })],
      ];
      if (result.merged) parts.push(["merged", message("SummaryMerged", { count: result.merged })]);
      for (const [index, [kind, text]] of parts.entries()) {
        if (index) summary.append(document.createTextNode(" · "));
        summary.append(element("span", `bt-link-copy__summary-${kind}`, text));
      }
    }
  }

  function openDialog() {
    if (dialog.open) return;
    const hadFocus = document.hasFocus();
    previousFocus = document.activeElement;
    try {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } catch (_) {
      dialog.setAttribute("open", "");
    }
    dialog.setAttribute("aria-modal", "true");
    if (hadFocus) close.focus();
  }

  function closeDialog() {
    const mayRestore = dialog.contains(document.activeElement) ||
      document.activeElement === document.body;
    const onClose = state?.onClose;
    generation++;
    state = null;
    textarea.value = "";
    textView.replaceChildren();
    list.replaceChildren();
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    if (mayRestore && document.hasFocus() && previousFocus?.isConnected) previousFocus.focus?.();
    previousFocus = null;
    onClose?.();
  }

  async function verify(token, current) {
    if (typeof current.revalidate !== "function") return null;
    let latest;
    try {
      latest = await current.revalidate();
    } catch (_) {
      return null;
    }
    if (destroyed || generation !== token || state !== current) return null;
    return checkedItems(current.original, latest);
  }

  function failVerification(current) {
    current.stale = true;
    current.result = null;
    current.manual = false;
    current.manualFailed = false;
    current.manualReady = false;
    current.notice = message("VerifyFailed");
    openDialog();
    render();
  }

  async function withLock(work) {
    if (busy || operationOwner || destroyed || !state) {
      if (!destroyed) notify(message("Busy"));
      return { status: "busy" };
    }
    busy = true;
    operationOwner = owner;
    const current = state;
    const token = generation;
    render();
    try {
      return await work(token, current);
    } catch (_) {
      if (!destroyed && generation === token && state === current) failVerification(current);
      return { status: "unavailable" };
    } finally {
      busy = false;
      if (operationOwner === owner) operationOwner = null;
      if (!destroyed && state) render();
    }
  }

  async function writeResult(token, current, result) {
    // 一旦 writeText 已交给浏览器就无法撤销，调用前最后一次核对代次。
    if (destroyed || token !== generation || state !== current) return { status: "stale" };
    try {
      if (!document.hasFocus()) throw new Error("document not focused");
      if (!globalThis.navigator?.clipboard?.writeText) throw new Error("clipboard unavailable");
      await globalThis.navigator.clipboard.writeText(result.text);
    } catch (_) {
      if (destroyed || token !== generation || state !== current) return { status: "stale" };
      current.manual = true;
      current.manualFailed = true;
      current.manualReady = false;
      current.notice = message("WriteFailed");
      openDialog();
      render();
      return { status: "manual" };
    }
    if (destroyed || token !== generation || state !== current) return { status: "stale" };
    const status = message("Copied", {
      count: result.count,
      format: formatLabel(current.format),
      removed: result.removed,
    });
    if (dialog.open) closeDialog();
    else {
      generation++;
      state = null;
    }
    notify(status, true);
    return { status: "copied" };
  }

  async function run(
    { items, format: initialFormat, stripTracking, preview = false, revalidate, onClose } = {},
  ) {
    if (destroyed || busy || operationOwner) {
      if (!destroyed) notify(message("Busy"));
      return { status: "busy" };
    }
    if (dialog.open) closeDialog();
    generation++;
    state = {
      original: Array.isArray(items)
        ? items.map((item) => {
          const source = snapshot(item);
          if (scope !== "batch") source.contextLabel = "";
          return source;
        })
        : [],
      format: FORMATS.includes(initialFormat)
        ? initialFormat
        : scope === "batch"
        ? "title"
        : "markdown",
      stripTracking: stripTracking === true,
      revalidate,
      onClose,
      merge: false,
      filter: "all",
      result: null,
      stale: false,
      manual: false,
      manualFailed: false,
      manualReady: false,
      notice: "",
      currentIndex: null,
    };
    search.value = "";
    return await withLock(async (token, current) => {
      const latest = await verify(token, current);
      if (generation !== token || state !== current || destroyed) return { status: "stale" };
      if (!latest) {
        failVerification(current);
        return { status: "unavailable" };
      }
      current.items = latest;
      current.result = calculate(latest);
      const changed = latest.some((item, index) =>
        item.invalid || item.title !== current.original[index].title
      );
      if (
        preview || changed || current.result.review || current.result.excluded ||
        current.result.merged || current.result.tooLarge || !current.result.count
      ) {
        current.notice = changed ? message("ChangedReview") : "";
        openDialog();
        return { status: "preview" };
      }
      const confirmed = await verify(token, current);
      if (generation !== token || state !== current || destroyed) return { status: "stale" };
      if (!confirmed) {
        failVerification(current);
        return { status: "unavailable" };
      }
      const finalResult = calculate(confirmed);
      if (signature(finalResult) !== signature(current.result)) {
        current.items = confirmed;
        current.result = finalResult;
        current.notice = message("ChangedReview");
        openDialog();
        return { status: "preview" };
      }
      return await writeResult(token, current, finalResult);
    });
  }

  function invalidate(invalidIndices = []) {
    generation++;
    if (!state || destroyed) return;
    // 失效事件先同步清空旧输出，再允许用户主动重新核实。
    for (const index of invalidIndices) {
      if (Number.isInteger(index) && index >= 0 && index < state.original.length) {
        state.original[index] = { title: "", url: "", invalid: true, invalidReason: "invalid" };
      }
    }
    state.stale = true;
    state.result = null;
    state.items = null;
    state.manual = false;
    state.manualFailed = false;
    state.manualReady = false;
    state.notice = message("StaleNotice");
    state.filter = "all";
    state.currentIndex = null;
    search.value = "";
    textarea.value = "";
    const selection = document.getSelection?.();
    if (
      selection && (dialog.contains(selection.anchorNode) || dialog.contains(selection.focusNode))
    ) {
      selection.removeAllRanges();
    }
    textView.replaceChildren();
    list.replaceChildren();
    openDialog();
    render();
  }

  async function revalidateDisplayed(mode) {
    return await withLock(async (token, current) => {
      const oldSignature = current.result ? signature(current.result) : null;
      const latest = await verify(token, current);
      if (destroyed || token !== generation || current !== state) return { status: "stale" };
      if (!latest) {
        failVerification(current);
        return { status: "unavailable" };
      }
      const result = calculate(latest);
      current.items = latest;
      current.result = result;
      current.stale = false;
      current.manualReady = false;
      const changed = oldSignature !== null && signature(result) !== oldSignature;
      if (mode === "recheck" || changed) {
        current.manual = false;
        current.manualFailed = false;
        current.notice = message("ChangedReview");
        return { status: "preview" };
      }
      if (result.tooLarge || !result.count) return { status: "unavailable" };
      if (mode === "select") {
        current.manual = true;
        current.manualReady = document.hasFocus();
        current.notice = message(current.manualReady ? "ManualReady" : "FocusLost");
        render();
        if (current.manualReady) {
          textarea.focus();
          textarea.select();
          return { status: "selected" };
        }
        return { status: "manual" };
      }
      return await writeResult(token, current, result);
    });
  }

  function sameManualSelection(token, current, selected, attempt) {
    return !destroyed && generation === token && state === current && dialog.open &&
      busy && operationOwner === owner && manualCopyAttempt === attempt &&
      current.manual && current.manualReady && !current.stale &&
      current.result === selected.result && current.format === selected.format &&
      current.stripTracking === selected.stripTracking && current.merge === selected.merge &&
      !current.result.tooLarge && current.result.count > 0 && !manual.hidden &&
      document.hasFocus() && document.activeElement === textarea &&
      textarea.value === selected.value && current.result.text === selected.value &&
      textarea.selectionStart === selected.start && textarea.selectionEnd === selected.end &&
      textarea.selectionDirection === selected.direction;
  }

  async function verifyManualSelection(token, current, selected, attempt) {
    if (!sameManualSelection(token, current, selected, attempt)) return false;
    const latest = await verify(token, current);
    if (destroyed || generation !== token || state !== current) return false;
    if (!latest) {
      failVerification(current);
      return false;
    }
    const result = calculate(latest);
    current.items = latest;
    if (
      signature(result) !== selected.signature ||
      result.rows.some((row, index) =>
        row.contextLabel !== selected.result.rows[index]?.contextLabel
      )
    ) {
      // 复核发现预览变化时先展示新结果，不能沿用原选区复制。
      current.result = result;
      current.stale = false;
      current.manual = false;
      current.manualFailed = false;
      current.manualReady = false;
      current.notice = message("ChangedReview");
      return false;
    }
    return sameManualSelection(token, current, selected, attempt);
  }

  function copyManualSynchronously(token, current, selected, attempt) {
    if (!sameManualSelection(token, current, selected, attempt)) return;
    const permit = { token, current, selected, attempt, used: false };
    let copied = false;
    // 许可仅在本次同步命令期间有效，且只放行一次匹配的原生复制事件。
    manualCopyPermit = permit;
    try {
      copied = document.execCommand?.("copy") === true && permit.used;
    } catch (_) { /* 浏览器可能禁用同步复制命令。 */ } finally {
      manualCopyPermit = null;
    }
    if (
      !copied && !destroyed && generation === token && state === current && dialog.open &&
      current.manual && !current.stale && manualCopyAttempt === attempt
    ) {
      current.manualFailed = true;
      current.notice = message("WriteFailed");
      notify(message("WriteFailed"));
    }
  }

  async function copyManualSelection(token, current, selected, attempt) {
    if (!await verifyManualSelection(token, current, selected, attempt)) return;
    if (current.manualFailed || typeof globalThis.navigator?.clipboard?.writeText !== "function") {
      copyManualSynchronously(token, current, selected, attempt);
      return;
    }
    try {
      // 写入已交给浏览器后无法撤销，因此调用前最后核对会话与选区。
      if (!sameManualSelection(token, current, selected, attempt)) return;
      await globalThis.navigator.clipboard.writeText(selected.text);
    } catch (_) {
      // 异步拒绝期间来源可能已经变化，回退前必须重新读取并比较。
      if (await verifyManualSelection(token, current, selected, attempt)) {
        copyManualSynchronously(token, current, selected, attempt);
      }
    }
  }

  function refreshResult() {
    if (!state || state.stale || !state.items) {
      render();
      return;
    }
    try {
      state.result = calculate(state.items);
      state.manual = false;
      state.manualFailed = false;
      state.manualReady = false;
      state.notice = "";
    } catch (_) {
      failVerification(state);
    }
    render();
  }

  strip.addEventListener("change", () => {
    if (state && !busy) {
      setPreferences({ stripTracking: strip.checked });
      refreshResult();
    }
  });
  merge.addEventListener("change", () => {
    if (state && !busy) {
      state.merge = merge.checked;
      refreshResult();
    }
  });
  reset.addEventListener("click", () => {
    if (!state || busy) return;
    setPreferences({ format: scope === "batch" ? "title" : "markdown", stripTracking: false });
    refreshResult();
  });
  for (const [node, value] of [[all, "all"], [cleaned, "cleaned"], [skipped, "skipped"]]) {
    node.addEventListener("click", () => {
      if (state && !busy) {
        state.filter = value;
        render();
      }
    });
  }
  search.addEventListener("input", () => {
    if (state && !busy) renderRows(state.result);
  });
  selectAll.addEventListener("click", () => {
    void revalidateDisplayed("select");
  });
  recheck.addEventListener("click", () => {
    void revalidateDisplayed("recheck");
  });
  copy.addEventListener("click", () => {
    void revalidateDisplayed("copy");
  });
  back.addEventListener("click", () => {
    if (!state || busy) return;
    state.manual = false;
    state.manualFailed = false;
    state.manualReady = false;
    state.notice = "";
    render();
  });
  close.addEventListener("click", closeDialog);
  closeFooter.addEventListener("click", closeDialog);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog();
  });
  dialog.addEventListener("copy", (event) => {
    if (manualCopyPermit) {
      const { token, current, selected, attempt } = manualCopyPermit;
      if (
        !manualCopyPermit.used && !event.defaultPrevented && event.target === textarea &&
        sameManualSelection(token, current, selected, attempt)
      ) {
        manualCopyPermit.used = true;
        return;
      }
      event.preventDefault();
      return;
    }
    if (
      event.target !== textarea || !state?.manualReady || state.stale || state.result?.tooLarge ||
      busy
    ) {
      event.preventDefault();
      if (busy && event.target === textarea && typeof state?.revalidate === "function") {
        manualCopyAttempt++;
      }
      return;
    }
    if (typeof state.revalidate !== "function") return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    const current = state;
    const result = current.result;
    const start = textarea.selectionStart, end = textarea.selectionEnd;
    if (
      operationOwner || !dialog.open || !current.manual || !result?.count || result.tooLarge ||
      manual.hidden || !document.hasFocus() || document.activeElement !== textarea ||
      textarea.value !== result.text || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end <= start || end > textarea.value.length
    ) return;
    const selected = {
      start,
      end,
      direction: textarea.selectionDirection,
      value: textarea.value,
      text: textarea.value.slice(start, end),
      result,
      format: current.format,
      stripTracking: current.stripTracking,
      merge: current.merge,
      signature: signature(result),
    };
    const attempt = ++manualCopyAttempt;
    void withLock((token, ownerState) => copyManualSelection(token, ownerState, selected, attempt));
  });

  function destroy() {
    if (destroyed) return;
    if (dialog.open) closeDialog();
    generation++;
    destroyed = true;
    state = null;
    clearTimeout(toastTimer);
    dialog.remove();
    toast.remove();
  }
  return { run, invalidate, destroy };
}
