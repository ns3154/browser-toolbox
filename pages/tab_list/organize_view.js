// SPDX-License-Identifier: GPL-3.0-or-later
import { batchReasonKey } from "./batch_client.js";
import { matchesSnapshot } from "./model.js";
import { canRestoreRecent, countRows, displayRows, windowSummaries } from "./organize_model.js";

const actionKeys = {
  more: "tabOrganizeActions", mute: "tabOrganizeMute", unmute: "tabOrganizeUnmute",
  pin: "tabOrganizePin", unpin: "tabOrganizeUnpin", discard: "tabOrganizeDiscard",
  move: "tabOrganizeMove", close: "tabOrganizeClose", closeDuplicates: "tabManageDuplicate",
  undo: "tabOrganizeUndoMute",
};
const statusKeys = {
  ready: "tabOrganizeReady", satisfied: "tabOrganizeSatisfied", protected: "tabOrganizeProtected",
  kept: "tabOrganizeKeep", invalid: "tabOrganizeInvalid", failed: "tabOrganizeFailed",
  unconfirmed: "tabOrganizeUnconfirmed", unexecuted: "tabOrganizeUnexecuted", success: "tabOrganizeSuccess",
};
const closing = (task) => task.action === "close" || task.action === "closeDuplicates";
const position = (number) => "#" + String(number).padStart(2, "0");

export function createOrganizeView({ api, message: m, element: el, localIcon, state, generation, safeFor, windowLabel }) {
  const dialog = document.querySelector("#organize-dialog");
  const get = (id) => dialog.querySelector("#organize-" + id);
  const title = get("title"), count = get("count"), warning = get("warning"), summary = get("summary");
  const rows = get("rows"), destination = get("destination"), note = get("note"), body = get("body");
  const dismiss = get("dismiss"), cancel = get("cancel"), confirm = get("confirm"), skip = get("skip");
  const undo = document.querySelector("#undo-tab-mute");
  let accessTime = null;
  const totalLabel = (task, total) => !total ? "" :
    m(task.action === "closeDuplicates" ? "tabManagePageCountCompact" : "tabManageSelectedCountCompact", { count: total });
  const button = (text, className) => {
    const node = el("button", className, text);
    node.type = "button";
    return node;
  };
  function warn(task, ...messages) {
    if (task.previousUnconfirmed) messages.push(m("tabOrganizePreviousUnconfirmed"));
    warning.textContent = messages.filter(Boolean).join(" ");
    warning.hidden = !warning.textContent;
  }
  function show(task, heading, total) {
    dialog.dataset.phase = task.phase;
    dialog.dataset.action = task.action;
    title.textContent = heading;
    count.textContent = totalLabel(task, total);
    body.inert = false;
    body.removeAttribute("aria-busy");
    destination.hidden = true;
    note.textContent = "";
    warn(task);
    rows.replaceChildren(); summary.replaceChildren(); destination.replaceChildren();
    dismiss.hidden = false;
    cancel.disabled = false;
    cancel.textContent = m("cancel");
    skip.hidden = confirm.hidden = confirm.disabled = true;
    confirm.classList.remove("organize-danger");
    if (!dialog.open) { dialog.showModal(); cancel.focus({ preventScroll: true }); }
  }
  function close() {
    if (dialog.open) dialog.close();
    rows.replaceChildren(); summary.replaceChildren(); destination.replaceChildren();
    count.textContent = note.textContent = warning.textContent = "";
    delete dialog.dataset.phase;
    if (document.activeElement === document.body) document.querySelector("#query")?.focus({ preventScroll: true });
  }
  function menu(task) {
    show(task, m("tabOrganizeActions"), state().selected.size);
    const grid = el("div", "organize-menu");
    for (const name of ["mute", "unmute", "pin", "unpin", "move", "discard"]) {
      const control = button(m(actionKeys[name]));
      const icon = localIcon({ mute: "muted", unmute: "playing", pin: "pinned", unpin: "pinned",
        move: "duplicate", discard: "sleeping" }[name]);
      if (icon) control.prepend(icon);
      control.dataset.batchAction = name;
      grid.append(control);
    }
    rows.append(grid);
    grid.firstElementChild.focus();
  }
  function error(task, key) {
    show(task, m(actionKeys[task.action]), 0);
    warn(task, m(key));
    cancel.textContent = m("linkCopyReturnAdjust");
    cancel.focus();
  }
  function checking(task) {
    if (!dialog.open) show(task, m(actionKeys[task.action]), task.items.length);
    dialog.dataset.phase = "checking";
    body.inert = true;
    body.setAttribute("aria-busy", "true");
    confirm.disabled = true;
    note.textContent = m("markdownBatchChecking");
  }
  function label(task, status) {
    if (closing(task) && status === "success") return m("linkCopyStatusClosed");
    if (closing(task) && status === "ready" && task.phase === "preview") return m("tabOrganizePendingClose");
    return m(statusKeys[status]);
  }
  function counters(task, counts) {
    for (const status of Object.keys(statusKeys)) {
      if (!counts[status]) continue;
      const badge = el("span", "organize-badge", label(task, status) + " " + counts[status]);
      badge.dataset.status = status;
      summary.append(badge);
    }
  }
  function liveTab(task, id) {
    const item = task.byId?.get(id);
    const tab = state().tabsById.get(id);
    return matchesSnapshot(item, tab, generation(id)) ? tab : null;
  }
  function locate(id) {
    const control = button(m("tabOrganizeLocate") + " ↗", "organize-locate");
    control.dataset.locateId = String(id);
    return control;
  }
  function statusBadge(task, row) {
    const badge = el("span", "organize-badge", label(task, row.status));
    badge.dataset.status = row.status;
    return badge;
  }
  function stateLabels(tab) {
    return [tab.active && m("tabOrganizeActive"), tab.audible && m("tabManagePlaying"),
      tab.id === state().originId && m("tabManageRecentOrigin"), tab.pinned && m("tabManagePinned"),
      tab.discarded && m("tabManageSleeping"), tab.groupId >= 0 && m("tabManageGrouped"),
      tab.splitViewId >= 0 && m("tabManageSplit")].filter(Boolean);
  }
  function reasonText(row) {
    return row.reason ? m(row.reasonKey || batchReasonKey(row.reason)) : "";
  }
  function rowNode(row) {
    const root = el("div", "organize-row");
    root.dataset.status = row.status;
    root.dataset.batchId = String(row.tabId);
    return root;
  }
  function ordinaryRow(task, row, index) {
    const root = rowNode(row);
    // 后台可能先于本页收到导航、隐藏或关闭事件。失效来源不能继续使用列表的旧展示数据。
    const tab = row.status === "invalid" || closing(task) && row.status === "success" ?
      null : liveTab(task, row.tabId);
    const safe = tab ? safeFor(tab) : null;
    const name = safe?.title || position(index + 1);
    const closePreview = task.action === "close" && task.phase === "preview";
    // 同名同站的页面仍可能属于不同章节。只展示通过快照与安全检查的地址，序号取自所在窗口。
    const sourceLabel = [tab && windowLabel(tab.windowId),
      closePreview && Number.isInteger(tab?.index) && tab.index >= 0 && position(tab.index + 1)]
      .filter(Boolean).join(" · ");
    const address = closePreview ? safe?.url : safe?.parsedUrl?.host || safe?.host;
    const addressId = "organize-address-" + index;
    if (closePreview) {
      if (row.canInclude || row.status === "ready" || row.status === "kept") {
        const input = el("input");
        input.type = "checkbox";
        input.checked = row.status === "ready";
        input.dataset.closeId = String(row.tabId);
        input.setAttribute("aria-label", [m("command_removeTab"), name, sourceLabel, reasonText(row)]
          .filter(Boolean).join(" · "));
        if (address) input.setAttribute("aria-describedby", addressId);
        root.append(input);
      } else root.append(localIcon("lock"));
    } else root.append(el("span", "organize-number", position(index + 1)));
    const detail = el("div", "organize-detail");
    const identity = el("div", "organize-identity");
    identity.append(el("strong", "", safe ? name : m("tabManageScopeSourceUnavailable")));
    if (address) {
      const text = el("small", "", address);
      text.dir = "ltr";
      if (closePreview) text.id = addressId;
      identity.append(text);
    }
    detail.append(identity);
    const status = el("div", "organize-disposition");
    status.append(statusBadge(task, row));
    if (tab) {
      let source = sourceLabel;
      if (task.phase === "preview" && task.action === "move" && row.status === "ready") {
        source += " → " + (task.targetWindowId === "new" ? m("tabOrganizeNewWindow") : windowLabel(task.targetWindowId));
      }
      const labels = task.phase === "preview" ? stateLabels(tab) : [];
      identity.append(el("span", "organize-source", [source, ...labels].join(" · ")));
      if (row.status === "unconfirmed") status.append(locate(tab.id));
    }
    const reason = reasonText(row);
    if (reason) detail.append(el("span", "organize-reason", reason));
    if (task.phase === "preview" && (row.canInclude && row.status === "protected" ||
        task.bulk?.has(row.tabId) && row.status === "kept")) {
      status.append(el("small", "", m("tabOrganizeOptIn")));
    }
    root.append(detail, status);
    return root;
  }
  function destinationOptions(task) {
    const group = el("fieldset"), windows = windowSummaries(state());
    group.append(el("legend", "", m("tabOrganizeDestination")));
    const choices = el("div", "organize-windows");
    for (const [id, entry] of [["new", null], ...windows]) {
      const option = el("label"), radio = el("input");
      radio.type = "radio"; radio.name = "organize-window"; radio.value = String(id);
      radio.checked = id === task.targetWindowId;
      const text = el("span");
      const name = entry ? [windowLabel(id), entry.active && safeFor(entry.active).title].filter(Boolean).join(" · ") :
        m("tabOrganizeNewWindow");
      text.append(el("strong", "", name), el("small", "", entry ?
        m("tabOrganizeAppend", { count: entry.count }) : m("tabOrganizeFirstTab")));
      option.append(radio, text);
      choices.append(option);
    }
    group.append(choices); destination.append(group); destination.hidden = false;
    const changes = new Map();
    for (const row of task.rows) {
      if (row.status !== "ready") continue;
      const source = task.byId.get(row.tabId).windowId;
      changes.set(source, (changes.get(source) || 0) - 1);
    }
    if (task.counts.ready) changes.set(task.targetWindowId, task.counts.ready);
    for (const [id, delta] of changes) {
      const before = windows.get(id)?.count || 0;
      const name = id === "new" ? m("tabOrganizeNewWindow") : windowLabel(id);
      summary.append(el("span", "organize-delta", name + " · " + before + " → " + (before + delta)));
    }
  }
  function duplicateRows(task) {
    accessTime ??= new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
      dateStyle: "short", timeStyle: "short",
    });
    const byId = new Map(task.rows.map((row) => [row.tabId, row]));
    for (const group of task.review.groups) {
      const card = el("section", "organize-group");
      const firstId = group.members[0].tabId;
      // 后台已判失效时，不能从本页还没刷新的首个标签取分组地址。
      const first = byId.get(firstId)?.status === "invalid" ? null : liveTab(task, firstId);
      const header = el("header");
      const suggested = new Set(group.suggested);
      const kept = group.members.filter((item) => task.review.kept.has(item.tabId)).length;
      const pending = group.members.filter((item) => byId.get(item.tabId)?.status === "ready").length;
      const info = [
        m("tabManagePageCountCompact", { count: group.members.length }),
        m("tabOrganizeKeep") + " " + (group.members.length - pending),
        m("tabOrganizePendingClose") + " " + pending,
        group.outside && m("tabManageOutsideCount", { count: group.outside }),
      ].filter(Boolean);
      header.append(el("strong", "", first ? safeFor(first).url : m("tabManageChanged")),
        el("span", "", info.join(" · ")));
      card.append(header);
      for (const { tabId } of group.members) {
        const item = byId.get(tabId), tab = item.status === "invalid" ? null : liveTab(task, tabId);
        const row = rowNode(item), detail = el("div", "organize-detail");
        const name = tab ? safeFor(tab).title : m("tabManageChanged");
        detail.append(el("strong", "", name));
        if (tab) {
          const time = Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 && tab.lastAccessed < 8.64e15 ?
            accessTime.format(tab.lastAccessed) : "";
          detail.append(el("small", "", [windowLabel(tab.windowId), position(tab.index + 1),
            time, ...stateLabels(tab), suggested.has(tab.id) && !task.review.locked.has(tab.id) &&
              m("tabOrganizeSuggested")].filter(Boolean).join(" · ")));
        }
        if (item.reason) detail.append(el("span", "organize-reason", reasonText(item)));
        row.append(detail);
        if (tab) row.append(locate(tabId));
        if (item.status === "protected" || task.review.fixed?.has(tabId)) {
          const locked = el("span", "organize-locked", m("tabOrganizeLocked"));
          locked.prepend(localIcon("lock")); row.append(locked);
        } else if (item.status === "kept" || item.status === "ready") {
          const controls = el("div", "tab-list-segment");
          controls.setAttribute("role", "group");
          const source = tab ? [windowLabel(tab.windowId), position(tab.index + 1)] : [];
          controls.setAttribute("aria-label", [name, ...source].join(" · "));
          const keep = button(m("tabOrganizeKeep")), remove = button(m("tabOrganizePendingClose"));
          keep.dataset.keepId = remove.dataset.removeId = String(tabId);
          keep.setAttribute("aria-pressed", String(item.status === "kept"));
          remove.setAttribute("aria-pressed", String(item.status === "ready"));
          if (item.status === "kept" && kept === 1) {
            remove.setAttribute("aria-disabled", "true");
            remove.title = m("tabOrganizeLastKeep");
          }
          controls.append(keep, remove); row.append(controls);
        } else row.append(statusBadge(task, item));
        card.append(row);
      }
      rows.append(card);
    }
  }
  function preview(task, focus) {
    const scroll = focus ? body.scrollTop : 0;
    const total = task.items.length, ready = task.counts.ready || 0;
    show(task, m(actionKeys[task.action]), total);
    const risk = {
      pin: "tabOrganizePinNote", unpin: "tabOrganizePinNote", discard: "tabOrganizeDiscardNote",
      move: "tabOrganizeMoveNote", close: "tabOrganizeCloseNote", closeDuplicates: "tabOrganizeCloseNote",
    }[task.action];
    warn(task, risk && m(risk), task.review && m("tabOrganizeDuplicateNote"),
      task.bulk?.size && m("tabOrganizeBulkCloseNote"));
    if (task.action === "move") destinationOptions(task);
    counters(task, task.counts);
    if (task.review) {
      duplicateRows(task);
      cancel.textContent = m("linkCopyReturnAdjust");
    } else {
      const groups = task.action === "move" ? [true, false] : [null];
      for (const readyOnly of groups) {
        const entries = task.rows.map((row, index) => ({ row, index })).filter(({ row }) =>
          readyOnly === null || (row.status === "ready") === readyOnly);
        if (!entries.length) continue;
        const card = el("section", "organize-group");
        if (readyOnly !== null) card.append(el("header", "", m(readyOnly ? "tabOrganizeMoveOrder" : "tabOrganizeNoMove")));
        for (const { row, index } of entries) card.append(ordinaryRow(task, row, index));
        rows.append(card);
      }
    }
    note.textContent = task.overLimit ? m("tabBatchReasonLimit") :
      !ready ? m("tabOrganizeNoReady") : task.review ? m("tabOrganizeKeepRule") :
      total > ready ? m("tabOrganizeSkipped", { count: total - ready }) : "";
    confirm.hidden = false;
    confirm.disabled = !ready || !task.plan || task.overLimit;
    confirm.classList.toggle("organize-danger", closing(task));
    confirm.textContent = closing(task) ? m("tabOrganizeCloseCount", { count: ready }) :
      m("tabOrganizeConfirmCount", { action: m(actionKeys[task.action]), count: ready });
    body.scrollTop = scroll;
    (focus && dialog.querySelector(focus) || cancel).focus({ preventScroll: true });
  }
  function progress(task, result) {
    if (!dialog.open || dialog.dataset.phase !== "running") {
      show(task, m("tabOrganizeRunning"), task.items.length);
      dismiss.hidden = true;
      cancel.textContent = m("tabOrganizeStop");
      note.textContent = m("tabOrganizeStopNote");
      const progress = el("progress");
      progress.setAttribute("aria-label", m(actionKeys[task.action]));
      rows.append(progress);
      cancel.focus();
    }
    cancel.disabled = Boolean(task.stopping);
    if (!result) return;
    const completed = displayRows(task, result.rows, result.phase);
    const counts = countRows(completed);
    const progress = rows.querySelector("progress");
    progress.max = Math.max(counts.total, 1);
    progress.value = counts.total - (counts.ready || 0) - (counts.unexecuted || 0);
    count.textContent = totalLabel(task, counts.total);
    summary.replaceChildren();
    counters(task, counts);
  }
  function result(task, canUndo) {
    const paused = task.phase === "paused";
    const progress = task.progress;
    const heading = paused ? "tabOrganizePaused" : progress.stopped ? "tabOrganizeStopped" : "tabOrganizeResult";
    show(task, m(heading) + " · " + m(actionKeys[task.action]), task.rows.length);
    counters(task, task.counts);
    if (!paused && task.counts.unconfirmed) warn(task, m("tabOrganizeUnconfirmedNote"));
    const groups = new Map();
    const exceptions = [];
    for (const [index, row] of task.rows.entries()) {
      const line = ordinaryRow(task, row, index);
      if (["success", "satisfied", "protected", "kept"].includes(row.status)) {
        if (!groups.has(row.status)) {
          const detail = el("details", "organize-group");
          detail.append(el("summary", "", label(task, row.status) + " · " +
            m("tabManagePageCountCompact", { count: task.counts[row.status] })));
          groups.set(row.status, detail);
        }
        groups.get(row.status).append(line);
      } else if (row.tabId === progress.pausedTabId) exceptions.unshift(line);
      else exceptions.push(line);
    }
    rows.append(...groups.values(), ...exceptions);
    if (paused) {
      dismiss.hidden = true;
      cancel.textContent = m("tabOrganizeStop");
      note.textContent = m("tabOrganizeStopNote");
      // 当前项决定复查文案，已跳过的未确认请求只追加一次独立提醒。
      const current = task.rows.find((row) => row.tabId === progress.pausedTabId);
      const succeeded = current?.status === "success";
      const refused = current?.status === "failed" && current.reason === "refused";
      const pending = task.rows.some((row) => row !== current && row.status === "unconfirmed");
      warn(task, m(succeeded ? "tabOrganizeResumeNote" : refused ? "tabOrganizeRefusedNote" : "tabOrganizePausedNote"),
        pending && m("tabOrganizeUnconfirmedNote"));
      skip.hidden = succeeded;
      confirm.hidden = confirm.disabled = false;
      confirm.classList.add("organize-danger");
      confirm.textContent = m(succeeded ? "tabOrganizeResumeClose" :
        refused ? "tabOrganizeRecheckRefused" : "tabOrganizeRecheckContinue");
    } else {
      cancel.textContent = m("close");
      if (task.counts.failed && task.action !== "undo") {
        const retry = button(m("tabOrganizeReviewFailed", { count: task.counts.failed }));
        retry.id = "organize-retry"; rows.append(retry);
      }
      if (canUndo && task.counts.success && ["mute", "unmute"].includes(task.action)) {
        confirm.textContent = m("tabOrganizeUndoMute");
        confirm.hidden = confirm.disabled = false;
      }
      if (canRestoreRecent(task, state()) && typeof api.sessions?.restore === "function") {
        const restore = button(m("tabOrganizeRestoreRecent"));
        restore.id = "organize-restore";
        restore.setAttribute("aria-describedby", note.id);
        rows.append(restore);
        note.textContent = m("tabOrganizeRestoreScope");
      } else if (closing(task) && task.counts.success) note.textContent = m("tabOrganizeStopNote");
    }
    body.scrollTop = 0;
    cancel.focus({ preventScroll: true });
  }
  function redact(task) {
    // 移窗、隐藏、导航或换容器后只保留序号、结果和原因，不能从旧快照找回标题。
    for (const row of rows.querySelectorAll("[data-batch-id]")) {
      const id = Number(row.dataset.batchId), tab = liveTab(task, id);
      const identity = row.querySelector(".organize-identity");
      if (!identity || tab && (tab.title || "") === task.byId.get(id)?.title) continue;
      identity.textContent = m("tabManageScopeSourceUnavailable");
      row.querySelector(".organize-locate")?.remove();
    }
  }
  return { dialog, dismiss, cancel, confirm, skip, note, undo, close, menu, error, checking, preview, progress, result, redact };
}
