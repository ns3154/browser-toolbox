// SPDX-License-Identifier: GPL-3.0-or-later
import {
  createWorkspaceService,
  LIMITS,
  WORKSPACE_KEY,
  WorkspaceError,
} from "./workspace_data.js";
import { watchSources } from "./workspace_tabs.js";
import { prepareWorkspaceReview } from "./workspace_validation.js";

const rowMessages = {
  existing: "tabWorkspaceExisting",
  opening: "tabWorkspaceOpening",
  opened: "tabWorkspaceOpened",
  failed: "tabWorkspaceOpenFailed",
  unconfirmed: "tabWorkspaceNotConfirmed",
  stopped: "tabWorkspaceNotRun",
};

export function openWorkspace({ host, getSelection, isPrivate, message, api, onClose }) {
  const doc = host.ownerDocument;
  function node(tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }
  function button(id, label, callback, className) {
    const el = node("button", className, label);
    el.type = "button";
    if (id) el.id = "workspace-" + id;
    el.addEventListener("click", () => {
      if (el.isConnected && dialog.contains(el) && !el.disabled) callback();
    });
    return el;
  }
  function line(...children) {
    const el = node("div", "tw-line");
    el.append(...children);
    return el;
  }
  const dialog = node("dialog");
  dialog.id = "workspace-dialog";
  dialog.setAttribute("aria-labelledby", "workspace-heading");
  const title = node("h2", "", message("toolWorkspace"));
  title.id = "workspace-heading";
  const dismiss = button("close", "×", close);
  dismiss.setAttribute("aria-label", message("close"));
  const header = node("header");
  header.append(title, dismiss);
  const panel = node("div", "tw-panel");
  const status = node("p");
  status.id = "workspace-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const stop = button("stop", message("tabFullTextStop"), () => {
    stopped = true;
    stop.disabled = true;
  });
  stop.hidden = true;
  const footer = node("footer");
  footer.append(status, stop);
  dialog.append(header, panel, footer);
  host.append(dialog);

  let closed = false, busy = false, stopped = false, unwatch = null, focusTarget = null;
  let shown = null, pendingChange = false, storageNotified = false;
  const available = () => !closed && dialog.isConnected && dialog.open && isPrivate() === false;
  const service = createWorkspaceService({
    api, isPrivate: () => !available(), storageChanged: () => storageNotified,
  });
  function clearSources() {
    unwatch?.();
    unwatch = null;
  }
  function close() {
    if (closed) return;
    closed = stopped = true;
    api.storage.onChanged?.removeListener(onStored);
    shown = null;
    clearSources();
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
    dialog.remove();
    onClose();
  }
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("close", close);

  function report(text = "", problem = false) {
    status.textContent = text;
    status.classList.toggle("tw-warning", problem);
  }
  function screen(heading, ...children) {
    clearSources();
    title.textContent = heading;
    panel.replaceChildren(...children);
    panel.scrollTop = 0;
    report();
    focusTarget = panel.querySelector("input[type=text], button:not(:disabled)") || dismiss;
  }
  function discardChanged() {
    shown = null;
    screen(message("toolWorkspace"), button("refresh", message("command_reload"), refresh));
    report(message("tabWorkspaceChanged"), true);
  }
  function onStored(changes, area) {
    if (area !== "local" || !Object.hasOwn(changes, WORKSPACE_KEY)) return;
    if (!available()) return close();
    // 普通写入依据锁内新读到的值。即使变回界面原值，也不能拿中间状态覆盖它。
    if (busy) storageNotified = true;
    if (shown && service.matches(shown, changes[WORKSPACE_KEY].newValue)) return;
    if (busy) {
      // 只记变化，不保留通知里的原始记录。恢复和待写入的删除意图立即失效。
      pendingChange = true;
      stopped = true;
      return;
    }
    if (!shown) return;
    discardChanged();
    focusTarget.focus();
  }
  async function run(action, allowCancel = false) {
    if (!available()) return close();
    if (busy) return;
    const origin = doc.activeElement;
    const initial = shown;
    storageNotified = false;
    busy = true;
    panel.inert = !allowCancel;
    focusTarget = null;
    panel.setAttribute("aria-busy", "true");
    report();
    try {
      await action();
      if (available() && pendingChange && shown && shown !== initial) {
        // 本页写入也可能先收到通知。重新检查整份清单，期间再有变化则要求手动刷新。
        pendingChange = false;
        showList(await service.inspect(), status.textContent);
      }
    } catch (error) {
      if (!available()) return;
      const key = error instanceof WorkspaceError ? error.message : "tabWorkspaceReadFailed";
      if (
        allowCancel || [
          "tabWorkspacePrivate",
          "tabWorkspaceInvalidData",
          "tabWorkspaceChanged",
          "tabManageChanged",
          "tabWorkspaceUnverified",
          "tabWorkspaceReadFailed",
        ].includes(key)
      ) {
        shown = null;
        screen(message("toolWorkspace"), button("refresh", message("command_reload"), refresh));
      }
      if (key === "tabWorkspaceInvalidName" || key === "tabWorkspaceNameTaken") {
        focusTarget = panel.querySelector("#workspace-name");
      }
      report(message(key, { max: LIMITS.tabs, groups: LIMITS.groups, length: LIMITS.name }), true);
    } finally {
      if (pendingChange && shown) discardChanged();
      pendingChange = false;
      busy = panel.inert = false;
      panel.removeAttribute("aria-busy");
      stop.hidden = true;
      if (!available()) close();
      else {
        const target = focusTarget || (panel.contains(origin) ? origin : dismiss);
        target.focus();
        if (target.id === "workspace-name") target.select();
      }
    }
  }

  const refresh = () => run(async () => showList(await service.inspect()));
  const back = () => button("back", message("smartSelectionBack"), refresh);
  function skippedNotice({ skipped, containers }) {
    const other = skipped - containers;
    return [
      containers && message("tabWorkspaceReviewContainers", { count: containers }),
      other && message("tabWorkspaceReviewSkipped", { count: other }),
    ].filter(Boolean).join(" ");
  }
  function isolationNotice(groups) {
    const count = groups.filter((group) => group.invalid).length;
    return count ? [node("p", "tw-warning", message("tabWorkspaceIsolation", { count }))] : [];
  }
  function showList(groups, notice) {
    if (!available()) return;
    shown = groups;
    const start = button("new", message("tabWorkspaceNew"), () =>
      run(async () => {
        const selection = await getSelection();
        if (!available() || selection === null) return;
        const draft = prepareWorkspaceReview(selection);
        if (!draft.items.length) {
          return report([message("tabWorkspaceNoSafeTabs"), skippedNotice(draft)].join(" "), true);
        }
        showDraft(groups, draft);
      }), "tw-primary");
    const warnings = isolationNotice(groups);
    start.disabled = warnings.length > 0 || groups.length >= LIMITS.groups;
    const list = node("ul", "tw-list");
    list.id = "workspace-list";
    for (const [i, group] of groups.entries()) {
      if (group.invalid) {
        const index = i + 1;
        const row = node("li", "tw-line tw-invalid");
        const label = node("span", "tw-warning", message("tabWorkspaceInvalidGroup", { index }));
        label.id = "workspace-invalid-" + index;
        const remove = button("", message("tabWorkspaceRemoveInvalid"), () =>
          confirmInvalid(group, index), "tw-danger");
        remove.dataset.workspaceAction = "remove-invalid";
        remove.setAttribute("aria-describedby", label.id);
        row.append(label, remove);
        list.append(row);
        continue;
      }
      const entry = button("", "", () => showPreview(group), "tw-entry");
      entry.dataset.workspaceAction = "preview";
      entry.append(
        node("bdi", "", group.name),
        node("span", "tw-muted", message("tabWorkspaceCount", { count: group.urls.length })),
        node("span", "tw-link", message("tabManagePreview")),
      );
      const row = node("li");
      row.append(entry);
      list.append(row);
    }
    screen(
      message("toolWorkspace"),
      line(
        start,
        node(
          "span",
          "tw-muted",
          message("tabWorkspaceUsage", { count: groups.length, groups: LIMITS.groups }),
        ),
      ),
      node("p", "tw-muted", message("tabWorkspaceLocal", { max: LIMITS.tabs })),
      ...warnings,
      groups.length ? list : node("p", "tw-empty", message("tabWorkspaceEmpty")),
    );
    if (notice) report(notice);
    else if (start.disabled && !warnings.length) {
      report(message("tabWorkspaceGroupLimit", { groups: LIMITS.groups }), true);
    }
  }

  function confirmInvalid(handle, index) {
    if (busy || !available() || shown?.[index - 1] !== handle) return;
    const cancel = button("cancel-remove-invalid", message("cancel"), () => {
      if (busy) discardChanged();
      else refresh();
    });
    const warning = node("p", "tw-warning", message("tabWorkspaceConfirmRemoveInvalid", { index }));
    warning.id = "workspace-invalid-warning";
    const stale = () =>
      !available() || pendingChange || shown?.[index - 1] !== handle ||
      !confirm.isConnected || !panel.contains(confirm);
    const confirm = button("confirm-remove-invalid", message("tabWorkspaceRemoveInvalid"), () => {
      if (busy || stale()) return;
      // 确认只能消费一次。等待锁和写前复核期间仍可取消，失败后必须重新读取。
      confirm.disabled = true;
      cancel.focus();
      run(async () => {
        const groups = await service.removeInvalid(handle, stale);
        if (panel.contains(confirm)) showList(groups, message("tabWorkspaceDeleted"));
      }, true);
    }, "tw-danger");
    cancel.setAttribute("aria-describedby", warning.id);
    confirm.setAttribute("aria-describedby", warning.id);
    screen(message("tabWorkspaceInvalidGroup", { index }), warning, line(cancel, confirm));
    cancel.focus();
  }

  function nameField(value) {
    const label = node("label", "tw-name", message("tabWorkspaceName"));
    const input = node("input");
    input.id = "workspace-name";
    input.type = "text";
    input.value = value;
    input.maxLength = LIMITS.name;
    input.autocomplete = "off";
    input.spellcheck = false;
    label.append(input);
    return { label, input };
  }
  function saveButton(input, action) {
    const save = button("save", message("save"), () => run(action), "tw-primary");
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        save.click();
      }
    });
    return save;
  }

  // 清单只有文本与复选框。仅在确认恢复后打开选中页，预览不创建链接或加载图标。
  function checklist(urls, existing, submit) {
    const list = node("ol", "tw-list");
    list.id = "workspace-items";
    const toggle = node("input");
    toggle.type = "checkbox";
    toggle.id = "workspace-all";
    const all = node("label", "tw-all");
    const count = node("span");
    all.append(toggle, count);
    const entries = urls.map((url) => {
      const row = node("li");
      const label = node("label", "tw-item");
      const check = node("input");
      check.type = "checkbox";
      check.disabled = existing.has(url);
      check.checked = !check.disabled;
      const address = node("bdi", "tw-url", url);
      address.dir = "ltr";
      const state = node("span", "tw-state", check.disabled ? message(rowMessages.existing) : "");
      label.append(check, address, state);
      row.append(label);
      list.append(row);
      return { check, state };
    });
    const selected = () => entries.map(({ check }) => check.checked && !check.disabled);
    function update() {
      const ready = entries.filter(({ check }) => !check.disabled).length;
      const checked = selected().filter(Boolean).length;
      toggle.disabled = ready === 0;
      toggle.checked = ready > 0 && checked === ready;
      toggle.indeterminate = checked > 0 && checked < ready;
      count.textContent = message("tabWorkspaceSelect", { count: checked, total: urls.length });
      submit.disabled = checked === 0;
    }
    toggle.addEventListener("change", () => {
      for (const { check } of entries) if (!check.disabled) check.checked = toggle.checked;
      update();
    });
    list.addEventListener("change", update);
    update();
    return {
      all,
      list,
      pick: (items) =>
        items.filter((_, i) => entries[i].check.checked && !entries[i].check.disabled),
      finish(results) {
        for (const [i, url] of urls.entries()) {
          const result = results.get(url);
          if (!result) continue;
          const { check, state } = entries[i];
          state.textContent = message(rowMessages[result]);
          state.classList.toggle("tw-warning", result === "unconfirmed" || result === "failed");
          check.disabled = true;
          check.checked = false;
        }
        update();
      },
    };
  }

  function showDraft(groups, draft) {
    shown = null;
    let number = 1, name;
    do {
      name = message("tabWorkspaceDefault", { number: number++ });
    } while (groups.some((group) => group.name === name) && number <= LIMITS.groups);
    const { label, input } = nameField(name);
    let stale = false;
    const submit = saveButton(input, async () => {
      const items = checks.pick(draft.items);
      const groups = await service.save(items, input.value, () => stale);
      showList(groups, message("tabWorkspaceSaved", { count: items.length }));
    });
    const checks = checklist(draft.items.map((item) => item.url), new Set(), submit);
    screen(
      message("tabWorkspaceNew"),
      label,
      node(
        "p",
        "tw-muted",
        [
          message("tabWorkspaceReview"),
          skippedNotice(draft),
          draft.duplicates && message("tabWorkspaceReviewDuplicates", { count: draft.duplicates }),
        ].filter(Boolean).join(" "),
      ),
      checks.all,
      checks.list,
      line(button("cancel", message("cancel"), refresh), submit),
    );
    unwatch = watchSources(api, draft.items, () => {
      stale = true;
      screen(message("toolWorkspace"), back());
      report(message("tabManageChanged"), true);
      if (!busy) focusTarget.focus();
    });
  }

  function showPreview(group) {
    run(async () => {
      const existing = await service.preview(group);
      if (!available()) return;
      const restore = button("restore", message("tabWorkspaceRestore"), () =>
        run(async () => {
          stopped = false;
          stop.disabled = stop.hidden = false;
          const results = await service.restore(group, checks.pick(group.urls), {
            stopped: () => stopped || !available(),
            progress: (count, total) => report(message("tabWorkspaceProgress", { count, total })),
          });
          if (!available()) return;
          checks.finish(results);
          const counts = {
            existing: 0,
            opening: 0,
            opened: 0,
            stopped: 0,
            failed: 0,
            unconfirmed: 0,
          };
          for (const value of results.values()) counts[value]++;
          report(message("tabWorkspaceResult", counts), counts.failed + counts.unconfirmed > 0);
          focusTarget = panel.querySelector("#workspace-refresh");
        }), "tw-primary");
      const checks = checklist(group.urls, existing, restore);
      const warnings = isolationNotice(shown);
      const actions = line(back());
      if (!warnings.length) {
        actions.append(
          button("rename", message("tabWorkspaceRename"), () => edit(group, false)),
          button("delete", message("tabWorkspaceDelete"), () => edit(group, true), "tw-danger"),
        );
      }
      screen(
        group.name,
        actions,
        ...warnings,
        node("p", "tw-muted", message("tabWorkspaceRestoreHint")),
        checks.all,
        checks.list,
        line(button("refresh", message("command_reload"), () => showPreview(group)), restore),
      );
    });
  }

  function edit(group, deleting) {
    run(() => {
      const cancel = button("cancel", message("cancel"), () => showPreview(group));
      if (deleting) {
        const confirm = button(
          "confirm-delete",
          message("tabWorkspaceDelete"),
          () =>
            run(async () => {
              showList(await service.remove(group), message("tabWorkspaceDeleted"));
            }),
          "tw-danger",
        );
        screen(
          group.name,
          node("p", "", message("tabWorkspaceConfirmDelete", { count: group.urls.length })),
          line(cancel, confirm),
        );
        focusTarget = cancel;
      } else {
        const { label, input } = nameField(group.name);
        const save = saveButton(input, async () => {
          showList(await service.rename(group, input.value), message("tabWorkspaceRenamed"));
        });
        screen(message("tabWorkspaceRename"), label, line(cancel, save));
      }
    });
  }

  dialog.showModal();
  api.storage.onChanged?.addListener(onStored);
  refresh();
  return { close };
}
