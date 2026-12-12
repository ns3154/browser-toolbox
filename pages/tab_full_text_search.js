// SPDX-License-Identifier: GPL-3.0-or-later
import "../lib/browser_toolbox/tools/smart_selection.js";
import {
  acceptPage,
  beginRetry,
  createSession,
  hasUnexported,
  invalidatePage,
  markExported,
  safeSpans,
  sameSession,
  selectedInOrder,
  selectVisible,
  stopSession,
  validateQuery,
  visibleBlocks,
} from "./tab_full_text_search/state.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const t = (suffix) => globalThis.BrowserToolboxI18n?.message(`tabFullText${suffix}`) || suffix;
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
const button = (action, label) => {
  const node = el("button", "", label);
  node.type = "button";
  node.dataset.action = action;
  return node;
};
const reasons = {
  UNLOADED: "Unloaded",
  RESTRICTED: "Restricted",
  DISABLED: "Disabled",
  SOURCE_CHANGED: "SourceChanged",
  LIMIT: "Limit",
  TIMEOUT: "Timeout",
  PERMISSION_DENIED: "PermissionDenied",
  CANCELLED: "Cancelled",
  DOCUMENT_ID_UNAVAILABLE: "DocumentIdUnavailable",
  UNSUPPORTED: "Unsupported",
  RESULT_UNKNOWN: "ResultUnknown",
  INVALID_OPTIONS: "InvalidOptions",
  BUSY: "Busy",
  SESSION_ENDED: "SessionEnded",
  NO_SOURCE: "NoSource",
  NOT_FOUND: "NotFound",
  FAILED: "Failed",
};
const reason = (code) => t(`Reason${reasons[code] || "Failed"}`);
const nodes = {
  form: $("#search-form"),
  query: $("#search-query"),
  scope: $("#search-scope"),
  scopeValue: $("#search-scope-value"),
  matchCase: $("#search-match-case"),
  submit: $("#search-submit"),
  stop: $("#search-stop"),
  offer: $("#selection-offer"),
  offerMessage: $("#selection-offer-message"),
  handoffSlot: $("#handoff-slot"),
  handoffOffer: $("#handoff-offer"),
  handoffStatus: $("#handoff-status"),
  handoffRules: $("#handoff-rules"),
  message: $("#search-message"),
  stale: $("#search-stale"),
  results: $("#search-results"),
  matched: $("#matched-pages"),
  unfinished: $("#unfinished-results"),
  unfinishedPages: $("#unfinished-pages"),
  unfinishedSummary: $("#unfinished-summary"),
  unfinishedCounts: $("#unfinished-counts"),
  unfinishedReasons: $("#unfinished-reasons"),
  progress: $("#search-progress"),
  summary: $("#search-summary"),
  empty: $("#search-empty"),
  selectVisible: $("#select-visible"),
  selected: $("#selected-count"),
  selectionStatus: $("#selection-status"),
  preview: $("#preview-excerpts"),
  edit: $("#edit-draft"),
  clear: $("#clear-results"),
  replace: $("#replace-dialog"),
  replaceWarning: $("#replace-warning"),
  extract: $("#extract-dialog"),
  extractStatus: $("#extract-status"),
  failures: $("#extract-failures"),
  content: $("#extract-content"),
  partial: $(".partial-actions"),
};
let port, session = null, preview = null, requestNumber = 0, operation = 0, pendingReplace = null;
let previewRequestedIds = new Set();
let ready = false, busy = false, disconnected = false, composing = false;
let activitySeq = 0,
  selectionRevision = 0,
  idleTimer = null,
  heartbeatTimer = null,
  heartbeatPending = false;
let activityTimer = null, lastHeartbeat = 0;
let startingId = null;
let handoff = null, handoffTimer = null, handoffBusy = false, handoffInput = null;
let handoffDraftPending = false;
let initialForm = null;
const seenHandoffs = new Map(), rejectedHandoffs = new Map();
let handoffSaturationUntil = 0;
let formRevision = 0;
let userFormTouched = false, noticeReturnFocus = null;
const cancelledStartIds = new Set(), pendingStartCancelIds = new Set();
const requests = new Map();
const pageElements = new Map();
let refreshFrame = 0;
let initialFocusPending = true, initialFocusReady = false, initialFocusSawVisible = false;
let initialFocusTimer = null;

function cancelInitialFocus() {
  if (!initialFocusPending) return;
  initialFocusPending = false;
  clearTimeout(initialFocusTimer);
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "input", "change"]) {
    document.removeEventListener(type, cancelInitialFocusOnUser, true);
  }
  document.removeEventListener("focusin", cancelInitialFocusOnElement, true);
  document.removeEventListener("visibilitychange", onInitialVisibility);
  window.removeEventListener("focus", tryInitialFocus);
  window.removeEventListener("blur", onInitialBlur);
}
function cancelInitialFocusOnUser(event) {
  if (event.isTrusted) cancelInitialFocus();
}
function cancelInitialFocusOnElement(event) {
  if (event.target !== document.body && event.target !== document.documentElement) {
    cancelInitialFocus();
  }
}
function onInitialVisibility() {
  if (!initialFocusReady) return;
  if (document.visibilityState === "visible") {
    initialFocusSawVisible = true;
    tryInitialFocus();
  } else if (initialFocusSawVisible) cancelInitialFocus();
}
function onInitialBlur() {
  if (initialFocusReady) cancelInitialFocus();
}
function tryInitialFocus() {
  if (!initialFocusPending || !initialFocusReady) return;
  const active = document.activeElement;
  if (
    !ready || disconnected || busy || session || nodes.query.value ||
    (active !== document.body && active !== document.documentElement)
  ) {
    cancelInitialFocus();
    return;
  }
  if (document.visibilityState !== "visible" || !document.hasFocus()) return;
  // 首次聚焦后撤销全部监听；复用、返回和稍后的重新激活都不能再改变焦点。
  cancelInitialFocus();
  nodes.query.focus({ preventScroll: true });
}
function watchInitialFocus() {
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "input", "change"]) {
    document.addEventListener(type, cancelInitialFocusOnUser, { capture: true, passive: true });
  }
  document.addEventListener("focusin", cancelInitialFocusOnElement, true);
  document.addEventListener("visibilitychange", onInitialVisibility);
  window.addEventListener("focus", tryInitialFocus);
  window.addEventListener("blur", onInitialBlur);
}

function rpc(action, payload = {}, timeout = 30000, onId = null) {
  if (!port || disconnected) return Promise.resolve({ ok: false, code: "SESSION_ENDED" });
  const id = `r${++requestNumber}`;
  onId?.(id);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      requests.delete(id);
      resolve({ ok: false, code: "RESULT_UNKNOWN" });
    }, timeout);
    requests.set(id, { resolve, timer });
    try {
      port.postMessage({ id, action, ...payload });
    } catch (_) {
      clearTimeout(timer);
      requests.delete(id);
      resolve({ ok: false, code: "SESSION_ENDED" });
    }
  });
}
function identity(s = session) {
  return { sessionId: s.sessionId, generation: s.generation };
}
function still(s) {
  return s && s === session && s.live && !disconnected;
}
function showHandoffRules(visible) {
  if (nodes.handoffRules.hidden === !visible) return;
  nodes.handoffRules.hidden = !visible;
  // 隐藏的元素仍可能被读作输入框描述，只有等待确认的预填内容才关联交接说明。
  nodes.query.setAttribute(
    "aria-describedby",
    visible ? "search-message handoff-rules" : "search-message",
  );
}
function disableAfterDisconnect(message = "Disconnected") {
  if (disconnected) return;
  const handoffPending = Boolean(handoff) || nodes.handoffOffer.dataset.state === "unconfirmed";
  clearTimeout(handoffTimer);
  handoffTimer = null;
  if (handoff?.returnFocus) noticeReturnFocus = handoff.returnFocus;
  if (handoff?.claimed) handoff.claimed.query = "";
  if (handoff) {
    handoff.claimed = null;
    handoff.guard = null;
  }
  handoff = null;
  handoffBusy = false;
  handoffInput = null;
  handoffDraftPending = false;
  seenHandoffs.clear();
  rejectedHandoffs.clear();
  handoffSaturationUntil = 0;
  disconnected = true;
  cancelInitialFocus();
  startingId = null;
  cancelledStartIds.clear();
  pendingStartCancelIds.clear();
  clearTimeout(idleTimer);
  clearInterval(heartbeatTimer);
  clearTimeout(activityTimer);
  if (refreshFrame) cancelAnimationFrame(refreshFrame);
  refreshFrame = 0;
  pageElements.clear();
  try {
    port?.disconnect();
  } catch (_) { /* 端口可能已关闭。 */ }
  operation++;
  for (const pending of requests.values()) {
    clearTimeout(pending.timer);
    pending.resolve({ ok: false, code: "SESSION_ENDED" });
  }
  requests.clear();
  if (session) {
    session.live = false;
    session.pages.clear();
    session.selected.clear();
  }
  session = null;
  previewRequestedIds.clear();
  nodes.query.value = "";
  resizeQuery();
  pendingReplace = null;
  if (nodes.replace.open) nodes.replace.close();
  nodes.offer.hidden = true;
  nodes.offerMessage.textContent = "";
  showHandoffRules(false);
  if (handoffPending) showHandoffUnconfirmed();
  else nodes.handoffOffer.hidden = true;
  $("#selected-scope-count").textContent = "";
  nodes.stale.hidden = true;
  preview = null;
  nodes.content.value = "";
  nodes.failures.replaceChildren();
  if (nodes.extract.open) nodes.extract.close();
  if (handoffPending) placeHandoff();
  nodes.matched.replaceChildren();
  nodes.unfinishedPages.replaceChildren();
  nodes.unfinishedReasons.replaceChildren();
  nodes.unfinishedCounts.replaceChildren();
  nodes.unfinishedSummary.textContent = "";
  nodes.unfinished.hidden = true;
  nodes.summary.replaceChildren();
  nodes.empty.hidden = true;
  nodes.message.textContent = t(message);
  nodes.progress.textContent = t(message);
  setState("disconnected");
  refreshControls();
}
function setState(state) {
  document.body.dataset.sessionState = state;
  nodes.results.dataset.state = state;
}
function showMessage(code) {
  nodes.message.textContent = reason(code);
}
function edited() {
  if (!session) return false;
  const old = session.submitted;
  return nodes.query.value !== (old.displayQuery ?? old.query) || nodes.scope.value !== old.scope ||
    nodes.matchCase.checked !== old.matchCase ||
    (old.scope === "selected" && old.selectionRevision !== selectionRevision);
}
function refreshStale() {
  nodes.stale.hidden = !session || !edited();
}
function refreshControls() {
  const live = Boolean(session?.live && !disconnected);
  const selected = live ? session.selected.size : 0;
  const shown = live
    ? [...session.pages.values()].flatMap((page) => visibleBlocks(session, page))
    : [];
  nodes.selected.textContent = `${t("Selected")} ${selected}`;
  nodes.selectVisible.disabled = !shown.length || busy || handoffBusy;
  nodes.results.inert = busy || handoffBusy;
  nodes.selectVisible.checked = Boolean(
    shown.length && shown.every((block) => session.selected.has(block.blockId)),
  );
  nodes.selectVisible.indeterminate = Boolean(
    shown.some((block) => session.selected.has(block.blockId)) && !nodes.selectVisible.checked,
  );
  const selectionStatus = selected > 100 ? t("SelectionLimit") : "";
  if (nodes.selectionStatus.textContent !== selectionStatus) {
    nodes.selectionStatus.textContent = selectionStatus;
  }
  nodes.preview.disabled = !selected || selected > 100 || busy || handoffBusy || !live;
  nodes.edit.disabled = !selected || selected > 100 || busy || handoffBusy || !live;
  nodes.clear.disabled = !session || busy || handoffBusy || disconnected;
  nodes.submit.disabled = !ready || !nodes.scope.value || busy || handoffBusy || disconnected;
  nodes.query.readOnly = handoffBusy;
  nodes.scope.disabled = handoffBusy;
  nodes.matchCase.disabled = handoffBusy;
  nodes.scopeValue.textContent = nodes.scope.selectedOptions[0]?.textContent || "";
  for (const item of $$("button", nodes.offer)) item.disabled = busy || handoffBusy || disconnected;
  const searching = live && [...session.pages.values()].some((page) => page.status === "pending");
  refreshHandoff(searching || Boolean(startingId));
  for (const dialog of [nodes.replace, nodes.extract]) {
    for (const child of dialog.children) {
      if (child !== nodes.handoffOffer) child.inert = handoffBusy;
    }
  }
  nodes.stop.hidden = !searching && !startingId;
  nodes.stop.disabled = disconnected || handoffBusy || pendingStartCancelIds.has(startingId) ||
    cancelledStartIds.has(startingId) || (busy && !startingId);
  refreshStale();
}
function withStableViewport(update, { restoreFocus = true } = {}) {
  // 只测量视口内的少数锚点；流式结果不应反复测量整份列表。
  const active = document.activeElement;
  const focusKey = active?.dataset.focusKey;
  const focusPage = active?.closest?.(".result-page")?.dataset.pageId;
  // 首屏还停在表单时以页首为准，避免迟到结果把搜索框推离视口。
  if (!focusPage && globalThis.scrollY === 0) {
    update();
    return;
  }
  const height = document.documentElement.clientHeight;
  const width = document.documentElement.clientWidth;
  const resultsRect = nodes.results.getBoundingClientRect();
  const x = Math.max(0, Math.min(width - 1, resultsRect.left + resultsRect.width / 2));
  const candidates = [active?.closest?.(".result-page")];
  for (const fraction of [.25, .5, .75]) {
    candidates.push(
      document.elementFromPoint(x, Math.max(0, Math.min(height - 1, height * fraction)))?.closest?.(
        ".result-page",
      ),
    );
  }
  const anchors = [];
  for (const node of new Set(candidates.filter(Boolean))) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > 0 && rect.top < height) {
      anchors.push({ node, pageId: node.dataset.pageId, top: rect.top });
    }
  }
  update();
  for (const anchor of anchors) {
    const current = anchor.node.isConnected ? anchor.node : pageElements.get(anchor.pageId);
    if (!current?.isConnected) continue;
    const difference = current.getBoundingClientRect().top - anchor.top;
    if (Math.abs(difference) > .5) window.scrollBy(0, difference);
    break;
  }
  if (restoreFocus && focusKey && !active.isConnected) {
    const candidate = $$("[data-focus-key]", pageElements.get(focusPage) || nodes.results)
      .find((item) => item.dataset.focusKey === focusKey);
    candidate?.focus({ preventScroll: true });
  }
}
function setFocusKey(node, ...keys) {
  node.dataset.focusKey = keys.join(":");
  return node;
}
function appendSnippet(parent, snippet) {
  const text = typeof snippet.text === "string" ? snippet.text : "";
  const line = el("p", "snippet");
  let cursor = 0;
  for (const span of safeSpans(text, snippet.spans)) {
    line.append(document.createTextNode(text.slice(cursor, span.start)));
    line.append(el("mark", "", text.slice(span.start, span.end)));
    cursor = span.end;
  }
  line.append(document.createTextNode(text.slice(cursor)));
  parent.append(line);
}
function renderPage(page) {
  const article = el("article", "result-page");
  article.dataset.pageId = page.pageId;
  article.dataset.status = page.status;
  const head = el("div", "page-head"), info = el("div");
  info.append(el("h3", "page-title", page.title || t("ReasonFailed")));
  if (page.url) info.append(el("p", "page-url", page.url));
  const suffix = page.status === "pending"
    ? t("Searching")
    : page.status === "partial"
    ? t("PagePartial")
    : page.status === "skipped"
    ? t("PageSkipped")
    : page.status === "failed"
    ? t("PageFailed")
    : page.status === "cancelled"
    ? t("PageCancelled")
    : t("Complete");
  const lower = page.status === "partial" ? `${t("LowerBound")} ` : "";
  const matchCount = ["complete", "partial"].includes(page.status)
    ? ` · ${t("Hits")} ${lower}${page.matchCount || 0}`
    : "";
  info.append(
    el(
      "p",
      `page-meta ${page.reason ? "page-status" : ""}`,
      `${suffix}${page.reason ? ` · ${reason(page.reason)}` : ""}${matchCount}`,
    ),
  );
  const actions = el("div", "page-actions");
  if (["partial", "failed", "skipped", "cancelled"].includes(page.status)) {
    const retry = setFocusKey(button("retry-page", t("Retry")), page.pageId, "retry");
    retry.dataset.pageId = page.pageId;
    actions.append(retry);
  }
  head.append(info, actions);
  article.append(head);
  for (const block of visibleBlocks(session, page)) {
    const row = setFocusKey(el("div", "result-block"), page.pageId, block.blockId, "row");
    row.dataset.blockId = block.blockId;
    row.tabIndex = 0;
    const check = setFocusKey(el("input"), page.pageId, block.blockId, "check");
    check.type = "checkbox";
    check.dataset.role = "select-block";
    check.dataset.blockId = block.blockId;
    check.checked = session.selected.has(block.blockId);
    check.setAttribute("aria-label", t("SelectBlock"));
    const details = el("div");
    for (const snippet of block.snippets || []) appendSnippet(details, snippet);
    const hitActions = el("div", "hit-actions");
    const hits = Array.isArray(block.hitIds) ? block.hitIds : [];
    if (hits.length > 1) {
      const choices = setFocusKey(el("select"), page.pageId, block.blockId, "hits");
      choices.dataset.role = "hit-index";
      choices.setAttribute("aria-label", t("HitChoice"));
      hits.forEach((hitId, index) => {
        const option = el("option", "", `${index + 1} / ${hits.length}`);
        option.value = hitId;
        choices.append(option);
      });
      if (hits.includes(session.hitChoices.get(block.blockId))) {
        choices.value = session.hitChoices.get(block.blockId);
      }
      choices.dataset.blockId = block.blockId;
      hitActions.append(choices);
    }
    if (hits.length) {
      const locate = setFocusKey(
        button("locate", t("Locate")),
        page.pageId,
        block.blockId,
        "locate",
      );
      locate.dataset.pageId = page.pageId;
      locate.dataset.attemptId = String(page.attemptId);
      locate.dataset.hitId = hits[0];
      hitActions.append(locate);
    }
    details.append(hitActions);
    row.append(check, details);
    article.append(row);
  }
  if ((page.blocks || []).length > 3) {
    const expanded = session.expanded.has(page.pageId);
    const more = setFocusKey(
      button("show-more", expanded ? t("ShowLess") : t("ShowAll")),
      page.pageId,
      "more",
    );
    more.className = "show-more";
    more.dataset.pageId = page.pageId;
    more.setAttribute("aria-expanded", String(expanded));
    article.append(more);
  }
  return article;
}
function destination(page) {
  if (page.status === "pending" || (page.status === "complete" && !(page.blocks || []).length)) {
    return null;
  }
  return (page.blocks || []).length ? nodes.matched : nodes.unfinishedPages;
}
function insertInOrder(container, article, pageId) {
  const index = session.order.get(pageId);
  const next = [...container.children].find((child) =>
    session.order.get(child.dataset.pageId) > index
  );
  container.insertBefore(article, next || null);
  pageElements.set(pageId, article);
}
function updatePage(pageId, options) {
  const page = session?.pages.get(pageId);
  if (!page) return;
  const old = pageElements.get(pageId);
  const target = destination(page);
  withStableViewport(() => {
    if (!target) {
      old?.remove();
      pageElements.delete(pageId);
    } else if (old?.parentElement === target) {
      const article = renderPage(page);
      old.replaceWith(article);
      pageElements.set(pageId, article);
    } else {
      old?.remove();
      insertInOrder(target, renderPage(page), pageId);
    }
  }, options);
}
function renderAll() {
  pageElements.clear();
  nodes.matched.replaceChildren();
  nodes.unfinishedPages.replaceChildren();
  for (const page of session.pages.values()) {
    const target = destination(page);
    if (target) {
      const article = renderPage(page);
      target.append(article);
      pageElements.set(page.pageId, article);
    }
  }
  nodes.empty.hidden = true;
  refreshSummary();
  refreshControls();
}
function refreshSummary() {
  if (!session?.live) return;
  const pages = [...session.pages.values()], counts = session.counts;
  const pending = pages.filter((p) => p.status === "pending").length;
  const omitted = counts?.omittedLimit ?? session.omittedLimit ?? 0;
  const complete = pages.filter((page) => page.status === "complete").length;
  const partial = pages.filter((page) => page.status === "partial").length;
  const skipped = pages.filter((page) => page.status === "skipped").length + omitted;
  const failed = pages.filter((page) => page.status === "failed").length;
  const cancelled = pages.filter((page) => page.status === "cancelled").length;
  const incomplete = partial + skipped + failed + cancelled;
  const matched = pages.filter((page) => (page.blocks || []).length > 0).length;
  const blocks = pages.reduce((n, page) => n + (page.blocks || []).length, 0);
  const hits = pages.reduce((n, page) => n + (page.matchCount || 0), 0);
  const total = counts?.total ?? pages.length + omitted;
  const state = pending
    ? "searching"
    : session.stopped
    ? "stopped"
    : incomplete
    ? "partial"
    : "complete";
  setState(state);
  const progress = t(
    state === "searching"
      ? "Searching"
      : state === "stopped"
      ? "Stopped"
      : state === "partial"
      ? "Partial"
      : "Complete",
  );
  if (nodes.progress.textContent !== progress) nodes.progress.textContent = progress;
  const low = pending || incomplete ? `${t("LowerBound")} ` : "";
  const group = (items) => {
    const row = el("div", "summary-group");
    row.append(...items.map(([label, value]) => el("span", "", `${t(label)} ${value}`)));
    return row;
  };
  const summaryGroups = [];
  if (complete || partial) {
    summaryGroups.push(
      group([["MatchedPages", `${low}${matched}`], ["MatchedBlocks", `${low}${blocks}`], [
        "Hits",
        `${low}${hits}`,
      ]]),
    );
  }
  summaryGroups.push(
    group([["Candidates", total], [
      "Processed",
      complete + partial + skipped - omitted + failed + cancelled,
    ], ["CompletePages", complete]]),
  );
  nodes.summary.replaceChildren(...summaryGroups);
  nodes.unfinishedCounts.replaceChildren(
    ...[["PartialPages", partial], ["Skipped", skipped], ["FailedPages", failed], [
      "CancelledPages",
      cancelled,
    ]].map(([label, value]) => el("span", "", `${t(label)} ${value}`)),
  );
  const reasonsByCode = new Map();
  for (const page of pages) {
    if (!["partial", "skipped", "failed", "cancelled"].includes(page.status)) continue;
    const code = page.reason || (page.status === "cancelled" ? "CANCELLED" : "FAILED");
    reasonsByCode.set(code, (reasonsByCode.get(code) || 0) + 1);
  }
  if (omitted) reasonsByCode.set("LIMIT", (reasonsByCode.get("LIMIT") || 0) + omitted);
  nodes.unfinishedReasons.replaceChildren(
    ...[...reasonsByCode].map(([code, count]) => el("li", "", `${reason(code)} · ${count}`)),
  );
  if (omitted) nodes.unfinishedReasons.append(el("li", "", `${t("OmittedLimit")} ${omitted}`));
  nodes.unfinished.hidden = !incomplete;
  nodes.unfinishedSummary.textContent = `${t("UnfinishedPages")} ${incomplete}`;
  if (!pending && !matched) {
    nodes.empty.hidden = false;
    nodes.empty.replaceChildren(
      el(
        "strong",
        "",
        t(!(complete || partial) ? "NoEligible" : incomplete ? "NoResultsPartial" : "NoResults"),
      ),
    );
  } else nodes.empty.hidden = true;
}
function scheduleRefresh() {
  if (refreshFrame) return;
  refreshFrame = requestAnimationFrame(() => {
    refreshFrame = 0;
    refreshSummary();
    refreshControls();
  });
}
function onPush(message) {
  if (!sameSession(session, message)) return;
  if (startingId && message.type !== "sessionEnded") return;
  if (message.type === "pageResult" && acceptPage(session, message)) {
    updatePage(message.page.pageId);
  } else if (message.type === "invalidated") {
    const affected = (session.pages.get(message.pageId)?.blocks || []).some((block) =>
      previewRequestedIds.has(block.blockId)
    );
    if (!invalidatePage(session, message)) return;
    if (nodes.extract.open && affected) {
      operation++;
      previewBusy = false;
      preview ||= { validBlockIds: [], failures: [], draftUnknown: false };
      preview.valid = false;
      preview.markdown = "";
      nodes.content.value = "";
      nodes.extractStatus.textContent = t("SourceChanged");
      updatePreviewControls();
    }
    updatePage(message.pageId);
  } else if (message.type === "progress") {
    session.counts = message.counts;
  } else if (message.type === "sessionEnded") {
    disableAfterDisconnect(message.reason === "TIMEOUT" ? "Expired" : "Disconnected");
    return;
  }
  scheduleRefresh();
}
function showSelectionOffer(count) {
  withStableViewport(() => {
    nodes.offerMessage.textContent = `${t("SelectionOffered")} · ${count}`;
    nodes.offer.hidden = false;
  });
}

function showHandoffUnconfirmed() {
  const wasFocused = nodes.handoffOffer.contains(document.activeElement);
  placeHandoff();
  nodes.handoffOffer.hidden = false;
  nodes.handoffOffer.dataset.state = "unconfirmed";
  nodes.handoffStatus.textContent = t("HandoffUnconfirmed");
  for (const item of $$("button", nodes.handoffOffer)) {
    item.hidden = item.dataset.action !== "dismiss-handoff";
  }
  if (wasFocused && document.hasFocus() && document.visibilityState === "visible") {
    $('[data-action="dismiss-handoff"]', nodes.handoffOffer).focus({ preventScroll: true });
  }
}

function dismissHandoffNotice() {
  if (handoff || nodes.handoffOffer.dataset.state !== "unconfirmed") return;
  const restore = nodes.handoffOffer.contains(document.activeElement) && document.hasFocus() &&
      document.visibilityState === "visible"
    ? noticeReturnFocus?.deref()
    : null;
  noticeReturnFocus = null;
  nodes.handoffOffer.hidden = true;
  nodes.handoffOffer.dataset.state = "idle";
  nodes.handoffStatus.textContent = "";
  nodes.handoffSlot.append(nodes.handoffOffer);
  if (restore?.isConnected) restore.focus({ preventScroll: true });
}

function resizeQuery() {
  let rows = 1;
  for (const char of nodes.query.value) {
    if (char === "\n" && ++rows === 6) break;
  }
  nodes.query.rows = rows;
}

function placeHandoff() {
  // 已打开的模态预览位于顶层，交接选择必须出现在该预览中，保留时不关闭预览。
  const parent = nodes.extract.open
    ? nodes.extract
    : nodes.replace.open
    ? nodes.replace
    : nodes.handoffSlot;
  if (nodes.handoffOffer.parentElement !== parent) parent.prepend(nodes.handoffOffer);
}

function searchingNow() {
  return Boolean(
    startingId || session?.live &&
        [...session.pages.values()].some((page) => page.status === "pending"),
  );
}

function hasHandoffConflict() {
  const draftChanged = session ? edited() : Boolean(
    nodes.query.value || initialForm &&
        (nodes.scope.value !== initialForm.scope ||
          nodes.matchCase.checked !== initialForm.matchCase),
  );
  return Boolean(
    searchingNow() || busy || composing || draftChanged || session?.selected.size ||
      userFormTouched &&
        [nodes.query, nodes.scope, nodes.matchCase].includes(document.activeElement) ||
      nodes.replace.open || nodes.extract.open,
  );
}

function refreshHandoff(searching = searchingNow()) {
  if (!handoff) return;
  placeHandoff();
  const offered = handoff.phase === "offered";
  nodes.handoffOffer.hidden = false;
  nodes.handoffOffer.dataset.state = handoff.phase;
  nodes.handoffStatus.textContent = offered
    ? `${t("HandoffConflict")}${searching ? ` ${t("HandoffSearching")}` : ""}`
    : t("HandoffReceiving");
  const keep = $('[data-action="keep-handoff"]', nodes.handoffOffer);
  const accept = $('[data-action="accept-handoff"]', nodes.handoffOffer);
  $('[data-action="dismiss-handoff"]', nodes.handoffOffer).hidden = true;
  keep.hidden = false;
  keep.disabled = disconnected;
  accept.hidden = !offered;
  accept.disabled = disconnected || busy || handoffBusy || Boolean(startingId) || composing;
}

function finishHandoff(record, { unconfirmed = false } = {}) {
  if (!record || handoff !== record) return false;
  const focused = nodes.handoffOffer.contains(document.activeElement) && document.hasFocus() &&
    document.visibilityState === "visible";
  const returnFocus = record.returnFocus;
  clearTimeout(handoffTimer);
  handoffTimer = null;
  if (record.claimed) record.claimed.query = "";
  record.claimed = null;
  record.guard = null;
  handoff = null;
  handoffBusy = false;
  if (unconfirmed) {
    noticeReturnFocus = returnFocus;
    showHandoffUnconfirmed();
  } else {
    nodes.handoffOffer.hidden = true;
    nodes.handoffSlot.append(nodes.handoffOffer);
    nodes.handoffOffer.dataset.state = "idle";
    nodes.handoffStatus.textContent = "";
  }
  refreshControls();
  if (!unconfirmed && record.restoreFocus && focused) {
    const previous = returnFocus?.deref();
    if (previous?.isConnected) previous.focus({ preventScroll: true });
  }
  return true;
}

async function rejectHandoff(record, unconfirmed = false) {
  if (record) record.restoreFocus = !unconfirmed;
  if (!finishHandoff(record, { unconfirmed })) return;
  // 放弃是一次性动作，迟到的领取或确认回执不能重新应用该交接。
  if (disconnected) return;
  const result = await rpc("rejectHandoff", { requestId: record.requestId }, 5000);
  if (!result.ok && !handoff && !disconnected) showHandoffUnconfirmed();
}

function sameHandoffContext(record) {
  const guard = record.guard;
  return Boolean(
    guard && guard.sessionId === (session?.sessionId ?? null) &&
      guard.generation === (session?.generation ?? null) && guard.operation === operation &&
      guard.formRevision === formRevision &&
      guard.selected.size === (session?.selected.size || 0) &&
      [...(session?.selected || [])].every((id) => guard.selected.has(id)),
  );
}

function focusHandoffOffer(record) {
  if (!document.hasFocus() || document.visibilityState !== "visible") return;
  const active = document.activeElement;
  if (
    active?.isContentEditable ||
    active?.matches?.(
      "input:not([type=checkbox]):not([type=radio]), textarea:not([readonly]), select",
    )
  ) return;
  if (active?.isConnected && typeof WeakRef === "function") {
    record.returnFocus = new WeakRef(active);
  }
  $('[data-action="keep-handoff"]', nodes.handoffOffer).focus({ preventScroll: true });
}

async function receiveHandoff(record, explicitlyAccepted = false) {
  if (
    !record || handoff !== record || record.phase !== "offered" || disconnected ||
    handoffBusy || busy || startingId || composing
  ) return;
  if (!explicitlyAccepted && hasHandoffConflict()) {
    refreshHandoff();
    return;
  }
  if (Date.now() >= record.expiresAt) {
    rejectHandoff(record, true);
    return;
  }
  record.phase = "receiving";
  record.guard = {
    sessionId: session?.sessionId ?? null,
    generation: session?.generation ?? null,
    operation,
    formRevision,
    selected: new Set(session?.selected || []),
  };
  handoffBusy = true;
  refreshControls();
  const claimed = await rpc(
    "claimHandoff",
    { requestId: record.requestId },
    Math.max(1, record.expiresAt - Date.now()),
  );
  if (handoff !== record || disconnected) return;
  const value = claimed.value;
  if (value && typeof value === "object") record.claimed = value;
  const current = $('#search-scope option[value="current"]');
  const mode = globalThis.BrowserToolboxSmartSelectionCore?.classifyLocalSearch(value?.query)?.mode;
  if (
    !claimed.ok || typeof value?.query !== "string" ||
    typeof value.autoStart !== "boolean" || value.expiresAt !== record.expiresAt ||
    Date.now() >= record.expiresAt || !validateQuery(value.query).ok ||
    !["auto", "confirm"].includes(mode) || !current || current.disabled ||
    !sameHandoffContext(record)
  ) {
    rejectHandoff(record, true);
    return;
  }
  // 候选只放在本次调用的内存中；确认回执前不改变用户可见的旧草稿。
  const acknowledged = await rpc(
    "ackHandoff",
    { requestId: record.requestId },
    Math.max(1, record.expiresAt - Date.now()),
  );
  if (handoff !== record || disconnected) return;
  if (!acknowledged.ok || Date.now() >= record.expiresAt || !sameHandoffContext(record)) {
    rejectHandoff(record, true);
    return;
  }
  nodes.query.value = value.query;
  nodes.scope.value = "current";
  resizeQuery();
  const autoStart = value.autoStart && mode === "auto";
  handoffDraftPending = true;
  handoffInput = {
    text: value.query,
    display: nodes.query.value,
    replaceConfirmed: explicitlyAccepted,
    sessionId: session?.sessionId ?? null,
    generation: session?.generation ?? null,
    selected: new Set(session?.selected || []),
    matchCase: nodes.matchCase.checked,
    operation: null,
  };
  showHandoffRules(!autoStart);
  const focusInput = document.hasFocus() && document.visibilityState === "visible" &&
    (nodes.handoffOffer.contains(document.activeElement) ||
      document.activeElement === document.body ||
      document.activeElement === document.documentElement);
  finishHandoff(record);
  if (explicitlyAccepted && nodes.extract.open) closePreview();
  if (explicitlyAccepted && nodes.replace.open) {
    pendingReplace = null;
    nodes.replace.close();
  }
  handoffInput.operation = operation;
  userFormTouched = false;
  refreshStale();
  if (autoStart) void start({ replaceConfirmed: explicitlyAccepted });
  else {
    $("#search-label").scrollIntoView?.({ block: "start", inline: "nearest", behavior: "auto" });
    if (focusInput) nodes.query.focus({ preventScroll: true });
  }
}

function offerHandoff(message) {
  const { requestId, expiresAt } = message || {};
  if (
    typeof requestId !== "string" || !requestId || requestId.length > 128 ||
    !Number.isSafeInteger(expiresAt)
  ) return;
  const now = Date.now();
  for (const cache of [seenHandoffs, rejectedHandoffs]) {
    for (const [id, until] of cache) if (until <= now) cache.delete(id);
  }
  if (seenHandoffs.has(requestId) || rejectedHandoffs.has(requestId)) return;
  if (expiresAt <= now) {
    if (!handoff && now - expiresAt < 1000) showHandoffUnconfirmed();
    return;
  }
  if (expiresAt > now + 31000) {
    if (!disconnected) void rpc("rejectHandoff", { requestId }, 5000);
    if (!handoff) showHandoffUnconfirmed();
    return;
  }
  if (seenHandoffs.size >= 256 || now < handoffSaturationUntil) {
    if (rejectedHandoffs.size < 256) rejectedHandoffs.set(requestId, expiresAt + 30000);
    else handoffSaturationUntil = Math.max(handoffSaturationUntil, expiresAt);
    if (!disconnected) void rpc("rejectHandoff", { requestId }, 5000);
    if (!handoff) showHandoffUnconfirmed();
    return;
  }
  seenHandoffs.set(requestId, expiresAt + 30000);
  if (handoff) {
    void rpc("rejectHandoff", { requestId }, 5000);
    return;
  }
  if (!ready || disconnected) {
    if (!disconnected) void rpc("rejectHandoff", { requestId }, 5000);
    showHandoffUnconfirmed();
    return;
  }
  cancelInitialFocus();
  const record = handoff = { requestId, expiresAt, phase: "offered" };
  handoffTimer = setTimeout(() => rejectHandoff(record, true), expiresAt - Date.now());
  if (hasHandoffConflict()) {
    refreshHandoff();
    focusHandoffOffer(record);
  } else void receiveHandoff(record);
}

function connect() {
  try {
    port = chrome.runtime.connect({ name: "browser-toolbox.tab-full-text-search.v1" });
    port.onMessage.addListener((message) => {
      const pending = requests.get(message?.id);
      if (pending) {
        requests.delete(message.id);
        clearTimeout(pending.timer);
        pending.resolve(message);
      } else if (message?.type === "selectionOffered") {
        showSelectionOffer(message.count || 0);
      } else if (message?.type === "handoffOffered") {
        offerHandoff(message);
      } else if (message?.type === "handoffFailed") {
        if (handoff?.requestId === message.requestId) {
          finishHandoff(handoff, {
            unconfirmed: true,
          });
        }
      } else if (message?.type === "sessionEnded" && !session) {
        disableAfterDisconnect(message.reason === "TIMEOUT" ? "Expired" : "Disconnected");
      } else if (message?.type) onPush(message);
    });
    port.onDisconnect.addListener(() => disableAfterDisconnect());
  } catch (_) {
    disableAfterDisconnect();
  }
}
function scheduleActivity() {
  if (activityTimer || disconnected) return;
  const delay = Math.max(0, 1000 - (Date.now() - lastHeartbeat));
  activityTimer = setTimeout(() => {
    activityTimer = null;
    void sendHeartbeat();
  }, delay);
}
async function sendHeartbeat() {
  if (disconnected || heartbeatPending) return;
  heartbeatPending = true;
  lastHeartbeat = Date.now();
  const sent = activitySeq;
  const result = await rpc("heartbeat", { activitySeq: sent }, 15000);
  heartbeatPending = false;
  if (!result.ok) disableAfterDisconnect(result.code === "TIMEOUT" ? "Expired" : "Disconnected");
  else if (sent !== activitySeq) scheduleActivity();
}
function trackUserActivity(event) {
  if (!event.isTrusted || disconnected) return;
  if (
    [nodes.query, nodes.scope, nodes.matchCase].includes(event.target) &&
    ["pointerdown", "keydown", "input", "change"].includes(event.type)
  ) userFormTouched = true;
  activitySeq++;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => disableAfterDisconnect("Expired"), 10 * 60 * 1000);
  scheduleActivity();
}
function startLifetime() {
  idleTimer = setTimeout(() => disableAfterDisconnect("Expired"), 10 * 60 * 1000);
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "input", "change"]) {
    document.addEventListener(type, trackUserActivity, { capture: true, passive: true });
  }
  heartbeatTimer = setInterval(sendHeartbeat, 20000);
}
async function initialize() {
  await Promise.all([
    globalThis.BrowserToolboxI18n?.applyStoredLocale(document),
    globalThis.BrowserToolboxTheme?.applyStoredTheme(document),
  ]);
  globalThis.BrowserToolboxTheme?.watchTheme(document);
  connect();
  if (!disconnected) startLifetime();
  const result = await rpc("init");
  if (!result.ok) {
    disableAfterDisconnect();
    refreshControls();
    return;
  }
  const {
    scopes = [],
    selectedCount = 0,
    hasSelected = false,
    hasSourceWindow = false,
    offeredSelectedCount = 0,
  } = result.value || {};
  for (const option of nodes.scope.options) {
    option.disabled = option.value ? !scopes.includes(option.value) : true;
  }
  const all = $('#search-scope option[value="all"]');
  all.textContent = t(
    chrome.extension?.inIncognitoContext ? "ScopeAllIncognito" : "ScopeAllNormal",
  );
  if (hasSelected && scopes.includes("selected")) {
    selectionRevision++;
    nodes.scope.value = "selected";
  } else if (hasSourceWindow && scopes.includes("current")) nodes.scope.value = "current";
  else nodes.scope.value = "";
  $("#selected-scope-count").textContent = selectedCount
    ? `${t("ScopeSelectedCount")} ${selectedCount}`
    : "";
  if (offeredSelectedCount > 0) showSelectionOffer(offeredSelectedCount);
  ready = Boolean(scopes.length);
  initialForm = { scope: nodes.scope.value, matchCase: nodes.matchCase.checked };
  if (!ready) nodes.message.textContent = t("ScopeMissing");
  refreshControls();
  // 保留原 init 握手；只有受控页面初始化完毕才声明一次性交接能力。
  if (ready) void rpc("helloHandoff", {}, 5000);
  if (ready && initialFocusPending) {
    // 后台只在新文档通过认证并激活后才确认 init；短暂等待浏览器派发焦点事件。
    initialFocusReady = true;
    initialFocusSawVisible = document.visibilityState === "visible";
    initialFocusTimer = setTimeout(cancelInitialFocus, 1000);
    tryInitialFocus();
  } else cancelInitialFocus();
}
function confirmReplacement(action, { allSelected = false } = {}) {
  if (hasUnexported(session) || allSelected && session?.selected.size) {
    nodes.replaceWarning.textContent = t(allSelected ? "HandoffReplaceWarning" : "DiscardWarning");
    pendingReplace = action;
    nodes.replace.showModal();
    if (handoff) refreshHandoff();
  } else void action();
}
async function start({ replaceConfirmed = false } = {}) {
  const raw = handoffInput?.display === nodes.query.value ? handoffInput.text : nodes.query.value;
  const selectedUnchanged = handoffInput?.sessionId === (session?.sessionId ?? null) &&
    handoffInput?.generation === (session?.generation ?? null) &&
    handoffInput?.operation === operation &&
    (session?.selected.size || 0) === handoffInput?.selected.size &&
    [...(session?.selected || [])].every((id) => handoffInput.selected.has(id));
  const previouslyConfirmed = Boolean(
    handoffInput?.replaceConfirmed && selectedUnchanged &&
      handoffInput.display === nodes.query.value && nodes.scope.value === "current" &&
      handoffInput.matchCase === nodes.matchCase.checked,
  );
  const checked = validateQuery(raw);
  if (!checked.ok) {
    nodes.message.textContent = t(checked.code === "required" ? "QueryRequired" : "QueryTooLong");
    nodes.query.focus();
    return;
  }
  if (!nodes.scope.value) {
    nodes.message.textContent = t("ChooseScope");
    nodes.scope.focus();
    return;
  }
  const options = {
    query: checked.query,
    scope: nodes.scope.value,
    matchCase: nodes.matchCase.checked,
  };
  const displayQuery = nodes.query.value;
  const run = async () => {
    handoffInput = null;
    handoffDraftPending = false;
    showHandoffRules(false);
    userFormTouched = false;
    busy = true;
    // 用户确认替换后，旧代次不再能定位或导出；启动失败也不恢复旧结果。
    operation++;
    if (session) session.live = false;
    session = null;
    preview = null;
    previewRequestedIds.clear();
    pageElements.clear();
    nodes.matched.replaceChildren();
    nodes.unfinishedPages.replaceChildren();
    nodes.unfinishedReasons.replaceChildren();
    nodes.unfinishedCounts.replaceChildren();
    nodes.unfinishedSummary.textContent = "";
    nodes.unfinished.hidden = true;
    nodes.summary.replaceChildren();
    nodes.empty.hidden = true;
    nodes.message.textContent = "";
    nodes.progress.textContent = t("Searching");
    setState("starting");
    let requestId;
    const result = await rpc("start", options, 30000, (id) => {
      requestId = id;
      startingId = id;
      refreshControls();
    });
    const cancelled = cancelledStartIds.delete(requestId);
    startingId = null;
    if (disconnected) {
      busy = false;
      refreshControls();
      return;
    }
    if (!result.ok) {
      busy = false;
      if (cancelled && result.code === "CANCELLED") {
        nodes.progress.textContent = t("Stopped");
        setState("stopped");
      } else if (["RESULT_UNKNOWN", "SESSION_ENDED"].includes(result.code)) {
        try {
          port?.disconnect();
        } catch (_) { /* 连接可能已先关闭。 */ }
        disableAfterDisconnect();
      } else {
        nodes.progress.textContent = "";
        setState("idle");
        nodes.empty.hidden = false;
        nodes.empty.replaceChildren(el("strong", "", t("EmptyTitle")), el("p", "", t("EmptyHint")));
        showMessage(result.code);
      }
      refreshControls();
      return;
    }
    operation++;
    preview = null;
    session = createSession(result.value, { ...options, displayQuery, selectionRevision });
    if (cancelled) {
      // 启动与取消交错时，对已创建的会话立即发送常规取消。
      const stopping = rpc("cancel", identity(session));
      stopSession(session);
      renderAll();
      const stopped = await stopping;
      if (still(session) && !stopped.ok) showMessage(stopped.code);
    } else renderAll();
    busy = false;
    refreshControls();
  };
  if (replaceConfirmed || previouslyConfirmed) void run();
  else confirmReplacement(run, { allSelected: handoffDraftPending });
}
async function clear() {
  confirmReplacement(async () => {
    if (handoffInput) handoffInput.replaceConfirmed = false;
    handoffDraftPending = false;
    const old = session;
    operation++;
    session = null;
    preview = null;
    pageElements.clear();
    nodes.matched.replaceChildren();
    nodes.unfinishedPages.replaceChildren();
    nodes.unfinishedReasons.replaceChildren();
    nodes.unfinishedCounts.replaceChildren();
    nodes.unfinishedSummary.textContent = "";
    nodes.unfinished.hidden = true;
    nodes.summary.replaceChildren();
    nodes.progress.textContent = "";
    nodes.message.textContent = "";
    nodes.empty.hidden = false;
    nodes.empty.replaceChildren(el("strong", "", t("EmptyTitle")), el("p", "", t("EmptyHint")));
    setState("idle");
    refreshControls();
    if (old?.live) await rpc("dispose", identity(old));
  });
}
async function retry(pageId) {
  const old = session, previous = old?.pages.get(pageId);
  if (!still(old) || !previous || busy) return;
  // 用户确认重试时立即撤销旧段与勾选；失败也不能复活旧结果。
  const temporaryAttempt = `retry-${requestNumber + 1}`;
  beginRetry(old, pageId, temporaryAttempt);
  old.counts = null;
  operation++;
  busy = true;
  updatePage(pageId);
  refreshSummary();
  refreshControls();
  const result = await rpc("retry", { ...identity(old), pageId });
  busy = false;
  if (!still(old)) return;
  if (!result.ok) {
    const page = old.pages.get(pageId);
    if (page?.attemptId === temporaryAttempt) {
      old.pages.set(pageId, { ...page, status: "failed", reason: result.code || "FAILED" });
    }
    showMessage(result.code);
  } else beginRetry(old, pageId, result.value?.attemptId);
  updatePage(pageId);
  refreshSummary();
  refreshControls();
}
async function locate(target) {
  const old = session, page = old?.pages.get(target.dataset.pageId);
  if (!still(old) || !page || String(page.attemptId) !== target.dataset.attemptId) return;
  const selectedHit = $('[data-role="hit-index"]', target.parentElement)?.value ||
    target.dataset.hitId;
  const result = await rpc("locate", {
    ...identity(old),
    pageId: page.pageId,
    attemptId: page.attemptId,
    hitId: selectedHit,
  });
  if (still(old) && !result.ok) showMessage(result.code);
}
function syncSelectionControls() {
  for (const input of $$('[data-role="select-block"]', nodes.results)) {
    input.checked = session.selected.has(input.dataset.blockId);
  }
}
function changeSelection(input) {
  if (!session?.live) return;
  if (input.checked) session.selected.add(input.dataset.blockId);
  else session.selected.delete(input.dataset.blockId);
  operation++;
  refreshControls();
}
let previewBusy = false;
function updatePreviewControls() {
  const allowed = Boolean(
    preview?.valid && preview.validBlockIds.length &&
      (!preview.failures.length || preview.acceptPartial) && !previewBusy && still(session),
  );
  for (const name of ["copy-extract", "download-extract", "open-draft"]) {
    $(`[data-action="${name}"]`, nodes.extract).disabled = !allowed ||
      (name === "open-draft" && preview?.draftUnknown);
  }
  $("[data-action=select-text]", nodes.extract).disabled = !nodes.content.value;
  nodes.partial.hidden = !preview || (!preview.failures.length && preview.valid);
  for (const control of $$("button", nodes.partial)) control.disabled = previewBusy;
}
function showPreview(value) {
  preview = {
    previewId: value.previewId,
    markdown: value.markdown || "",
    validBlockIds: value.validBlockIds || [],
    failures: value.failures || [],
    acceptPartial: false,
    valid: Boolean(value.previewId),
    draftUnknown: false,
    sourceOmitted: Boolean(value.sourceOmitted),
  };
  nodes.content.value = preview.markdown;
  nodes.failures.replaceChildren(...preview.failures.map((failure, index) => {
    const page = [...session.pages.values()].find((item) =>
      (item.blocks || []).some((block) => block.blockId === failure.blockId)
    );
    const position = page
      ? (page.blocks || []).findIndex((block) => block.blockId === failure.blockId) + 1
      : index + 1;
    return el(
      "li",
      "",
      `${page?.title || t("ReasonFailed")} · ${t("MatchedBlocks")} ${position} · ${
        reason(failure.reason)
      }`,
    );
  }));
  nodes.extractStatus.textContent = !preview.validBlockIds.length
    ? t("ExtractNone")
    : preview.failures.length
    ? `${t("ExtractPartial")} · ${t("Selected")} ${preview.validBlockIds.length}`
    : "";
  if (value.sourceOmitted) nodes.extractStatus.textContent += ` ${t("SourceOmitted")}`;
  updatePreviewControls();
}
async function extract() {
  const old = session, ids = selectedInOrder(old);
  if (!still(old) || !ids.length) return;
  if (ids.length > 100) {
    nodes.message.textContent = t("SelectionLimit");
    return;
  }
  if (!nodes.extract.open) nodes.extract.showModal();
  if (handoff) refreshHandoff();
  const current = ++operation;
  previewRequestedIds = new Set(ids);
  preview = null;
  previewBusy = true;
  nodes.content.value = "";
  nodes.failures.replaceChildren();
  nodes.extractStatus.textContent = t("Loading");
  updatePreviewControls();
  const result = await rpc("extract", { ...identity(old), blockIds: ids });
  if (current !== operation || !still(old) || !nodes.extract.open) return;
  previewBusy = false;
  if (!result.ok) {
    nodes.extractStatus.textContent = reason(result.code);
    preview = { valid: false, validBlockIds: [], failures: [], draftUnknown: false };
    updatePreviewControls();
    return;
  }
  showPreview(result.value || {});
}
function samePreview(value) {
  return value?.markdown === preview.markdown &&
    JSON.stringify(value.validBlockIds || []) === JSON.stringify(preview.validBlockIds) &&
    JSON.stringify(value.failures || []) === JSON.stringify(preview.failures) &&
    Boolean(value.sourceOmitted) === preview.sourceOmitted;
}
async function exportPreview(action) {
  const old = session, currentPreview = preview, current = operation;
  if (
    !still(old) || !currentPreview?.valid || previewBusy ||
    !currentPreview.validBlockIds.length ||
    (currentPreview.failures.length && !currentPreview.acceptPartial)
  ) return;
  previewBusy = true;
  nodes.extractStatus.textContent = t("Loading");
  updatePreviewControls();
  const args = {
    ...identity(old),
    previewId: currentPreview.previewId,
    acceptPartial: currentPreview.acceptPartial,
  };
  const verified = await rpc("confirmExtract", args);
  if (current !== operation || !still(old) || !nodes.extract.open || preview !== currentPreview) {
    return;
  }
  if (!verified.ok || !samePreview(verified.value)) {
    previewBusy = false;
    currentPreview.valid = false;
    currentPreview.markdown = "";
    nodes.content.value = "";
    nodes.extractStatus.textContent = verified.code === "SOURCE_CHANGED" || verified.ok
      ? t("SourceChanged")
      : reason(verified.code);
    updatePreviewControls();
    return;
  }
  if (action === "open-draft") {
    const result = await rpc("openDraft", args, 35000);
    if (current !== operation || !still(old) || !nodes.extract.open || preview !== currentPreview) {
      return;
    }
    previewBusy = false;
    if (!result.ok) {
      if (result.code === "RESULT_UNKNOWN") currentPreview.draftUnknown = true;
      if (result.code === "SOURCE_CHANGED") {
        currentPreview.valid = false;
        currentPreview.markdown = "";
        nodes.content.value = "";
      }
      nodes.extractStatus.textContent = result.code === "RESULT_UNKNOWN"
        ? t("OutcomeUnknown")
        : reason(result.code);
      updatePreviewControls();
      return;
    }
    markExported(old, currentPreview.validBlockIds);
    nodes.extractStatus.textContent = t("DraftOpened");
  } else if (action === "copy-extract") {
    try {
      await navigator.clipboard.writeText(verified.value.markdown);
      if (
        current !== operation || !still(old) || !nodes.extract.open || preview !== currentPreview
      ) return;
      markExported(old, currentPreview.validBlockIds);
      nodes.extractStatus.textContent = t("Copied");
    } catch (_) {
      if (
        current !== operation || !still(old) || !nodes.extract.open || preview !== currentPreview
      ) return;
      nodes.extractStatus.textContent = t("CopyFailed");
      nodes.content.focus();
      nodes.content.select();
    }
    previewBusy = false;
  } else {
    let url;
    try {
      url = URL.createObjectURL(
        new Blob([verified.value.markdown], { type: "text/markdown;charset=utf-8" }),
      );
      const link = el("a");
      link.href = url;
      link.download = "browser-toolbox-excerpts.md";
      document.body.append(link);
      link.click();
      link.remove();
      nodes.extractStatus.textContent = t("DownloadStarted");
    } catch (_) {
      nodes.extractStatus.textContent = t("ActionFailed");
    } finally {
      if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    previewBusy = false;
  }
  updatePreviewControls();
  refreshControls();
}
function closePreview() {
  operation++;
  previewRequestedIds.clear();
  preview = null;
  previewBusy = false;
  nodes.content.value = "";
  nodes.failures.replaceChildren();
  if (nodes.extract.open) nodes.extract.close();
  if (handoff) refreshHandoff();
  else if (!nodes.handoffOffer.hidden) placeHandoff();
}
nodes.form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!composing && !busy && !handoffBusy && ready && !disconnected) void start();
});
nodes.query.addEventListener("compositionstart", () => {
  composing = true;
  refreshControls();
});
nodes.query.addEventListener("compositionend", () => {
  composing = false;
  refreshControls();
});
for (const field of [nodes.query, nodes.scope, nodes.matchCase]) {
  field.addEventListener("input", () => {
    formRevision++;
    dismissHandoffNotice();
    if (field === nodes.query) {
      handoffInput = null;
      showHandoffRules(false);
      resizeQuery();
    } else if (handoffInput) handoffInput.replaceConfirmed = false;
    refreshStale();
  });
  field.addEventListener("change", () => {
    formRevision++;
    dismissHandoffNotice();
    if (handoffInput && field !== nodes.query) handoffInput.replaceConfirmed = false;
    refreshStale();
    refreshControls();
  });
}
nodes.query.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (composing || event.isComposing || event.keyCode === 229)) {
    event.preventDefault();
    return;
  }
  if (
    event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
  ) {
    event.preventDefault();
    if (!busy && !handoffBusy && ready && !disconnected && !event.repeat) void start();
    return;
  }
  if (event.key === "ArrowDown" && !event.isComposing && !nodes.query.value.includes("\n")) {
    const first = $(".result-block");
    if (first) {
      event.preventDefault();
      first.focus();
    }
  }
});
nodes.stop.addEventListener("click", async () => {
  if (startingId) {
    const requestId = startingId;
    if (pendingStartCancelIds.has(requestId) || cancelledStartIds.has(requestId)) return;
    cancelledStartIds.add(requestId);
    pendingStartCancelIds.add(requestId);
    refreshControls();
    const result = await rpc("cancelStart", { requestId });
    pendingStartCancelIds.delete(requestId);
    if (!disconnected && startingId === requestId && !result.ok && result.code !== "NOT_FOUND") {
      showMessage(result.code);
    }
    refreshControls();
    return;
  }
  const old = session;
  if (!still(old)) return;
  // 先让后台停止派发，再批量绘制尚未完成的页面。
  const cancelling = rpc("cancel", identity(old));
  const pending = [...old.pages.values()].filter((page) => page.status === "pending").map((page) =>
    page.pageId
  );
  stopSession(old);
  old.counts = null;
  withStableViewport(() => {
    for (const id of pending) {
      insertInOrder(nodes.unfinishedPages, renderPage(old.pages.get(id)), id);
    }
  });
  refreshSummary();
  refreshControls();
  const result = await cancelling;
  if (still(old) && !result.ok) showMessage(result.code);
});
nodes.clear.addEventListener("click", () => void clear());
nodes.handoffOffer.addEventListener("click", (event) => {
  const action = event.target.closest("button")?.dataset.action;
  if (action === "keep-handoff" && handoff) rejectHandoff(handoff);
  else if (action === "accept-handoff" && handoff) void receiveHandoff(handoff, true);
  else if (action === "dismiss-handoff") dismissHandoffNotice();
});
nodes.offer.addEventListener("click", async (event) => {
  const action = event.target.closest("button")?.dataset.action;
  if (!["accept-selection", "keep-selection"].includes(action) || busy || disconnected) return;
  busy = true;
  refreshControls();
  const result = await rpc(action === "accept-selection" ? "acceptSelected" : "rejectSelected");
  busy = false;
  if (disconnected) {
    refreshControls();
    return;
  }
  if (!result.ok) {
    showMessage(result.code);
    refreshControls();
    return;
  }
  withStableViewport(() => {
    nodes.offer.hidden = true;
  });
  if (action === "accept-selection") {
    $('#search-scope option[value="selected"]').disabled = false;
    nodes.scope.value = "selected";
    selectionRevision++;
    $("#selected-scope-count").textContent = `${t("ScopeSelectedCount")} ${
      result.value?.selectedCount || 0
    }`;
    ready = true;
  }
  refreshControls();
});
nodes.replace.addEventListener("click", (event) => {
  const action = event.target.closest("button")?.dataset.action;
  if (action === "cancel-replace") {
    pendingReplace = null;
    nodes.replace.close();
    if (handoff) refreshHandoff();
    else if (!nodes.handoffOffer.hidden) placeHandoff();
  }
  if (action === "confirm-replace") {
    const next = pendingReplace;
    pendingReplace = null;
    nodes.replace.close();
    if (handoff) refreshHandoff();
    else if (!nodes.handoffOffer.hidden) placeHandoff();
    if (next) void next();
  }
});
nodes.replace.addEventListener("cancel", () => {
  pendingReplace = null;
});
for (const dialog of [nodes.replace, nodes.extract]) {
  dialog.addEventListener("close", () => {
    if (handoff) refreshHandoff();
    else if (!nodes.handoffOffer.hidden) placeHandoff();
  });
}
nodes.results.addEventListener("change", (event) => {
  if (event.target.matches('[data-role="select-block"]')) changeSelection(event.target);
  if (event.target.matches('[data-role="hit-index"]') && session?.live) {
    session.hitChoices.set(event.target.dataset.blockId, event.target.value);
  }
});
nodes.results.addEventListener("click", (event) => {
  const target = event.target.closest("button[data-action]");
  if (!target || !session?.live) return;
  if (target.dataset.action === "locate") void locate(target);
  if (target.dataset.action === "retry-page") void retry(target.dataset.pageId);
  if (target.dataset.action === "show-more") {
    const id = target.dataset.pageId;
    const expanded = session.expanded.has(id);
    const keyboard = event.detail === 0;
    const visibleCount = visibleBlocks(session, session.pages.get(id)).length;
    if (expanded) session.expanded.delete(id);
    else session.expanded.add(id);
    updatePage(id, { restoreFocus: !keyboard });
    refreshControls();
    if (keyboard) {
      // 键盘展开后从新增段落继续阅读，收起后回到同组按钮，避免焦点留在屏外。
      const article = pageElements.get(id);
      const next = expanded
        ? $('[data-action="show-more"]', article)
        : $$(".result-block", article)[visibleCount];
      next?.focus({ preventScroll: true });
      next?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }
});
nodes.results.addEventListener("keydown", (event) => {
  const row = event.target.closest(".result-block");
  if (!row || event.target !== row || event.isComposing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const rows = $$(".result-block"), index = rows.indexOf(row);
    const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) {
      event.preventDefault();
      next.focus();
    }
  } else if (event.key === " ") {
    event.preventDefault();
    const input = $('[data-role="select-block"]', row);
    input.checked = !input.checked;
    changeSelection(input);
  } else if (event.key === "Enter") {
    const locateButton = $('[data-action="locate"]', row);
    if (locateButton) {
      event.preventDefault();
      void locate(locateButton);
    }
  }
});
nodes.selectVisible.addEventListener("change", () => {
  selectVisible(session, nodes.selectVisible.checked);
  operation++;
  syncSelectionControls();
  refreshControls();
});
nodes.preview.addEventListener("click", () => void extract());
nodes.edit.addEventListener("click", () => void extract());
nodes.extract.addEventListener("cancel", () => {
  closePreview();
});
nodes.extract.addEventListener("click", (event) => {
  const action = event.target.closest("button")?.dataset.action;
  if (action === "close-extract") closePreview();
  else if (action === "select-text") {
    nodes.content.focus();
    nodes.content.select();
  } else if (action === "retry-extract") void extract();
  else if (action === "remove-invalid" && preview) {
    for (const failure of preview.failures) session.selected.delete(failure.blockId);
    syncSelectionControls();
    refreshControls();
    if (session.selected.size) void extract();
    else closePreview();
  } else if (action === "use-valid-only" && preview?.validBlockIds.length) {
    preview.acceptPartial = true;
    nodes.extractStatus.textContent = t("UseValidOnly");
    updatePreviewControls();
  } else if (["copy-extract", "download-extract", "open-draft"].includes(action)) {
    void exportPreview(action);
  }
});
window.addEventListener("pagehide", () => {
  cancelInitialFocus();
  clearTimeout(handoffTimer);
  if (handoff?.claimed) handoff.claimed.query = "";
  if (handoff) {
    handoff.claimed = null;
    handoff.guard = null;
  }
  handoff = null;
  handoffInput = null;
  handoffDraftPending = false;
  noticeReturnFocus = null;
  seenHandoffs.clear();
  rejectedHandoffs.clear();
  handoffSaturationUntil = 0;
  clearTimeout(idleTimer);
  clearInterval(heartbeatTimer);
  clearTimeout(activityTimer);
  operation++;
  if (session?.live && port && !disconnected) {
    try {
      port.postMessage({ id: `r${++requestNumber}`, action: "dispose", ...identity() });
    } catch (_) { /* 已断开时无需重放。 */ }
  }
  try {
    port?.disconnect();
  } catch (_) { /* 浏览器可能已先关闭端口。 */ }
});
watchInitialFocus();
void initialize();
