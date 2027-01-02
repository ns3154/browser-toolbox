// SPDX-License-Identifier: GPL-3.0-or-later
import { button, node, t } from "./ui.js";

export const label = (name, values) => t("studioShared" + name, values);
export const toolName = (id) => t(globalThis.BrowserToolboxToolRegistry.get(id).titleKey);

// 只允许一个交互中的确认框。失效、断线、Esc 和显式取消均不执行默认动作。
export function choose(
  { title, message, content, options, download, signal, cancelText, className = "" },
) {
  if (signal?.aborted || document.querySelector("dialog.studio-dialog[open]")) {
    return Promise.resolve(false);
  }
  const previous = document.activeElement;
  const dialog = node("dialog", "studio-dialog " + className);
  const heading = node("h2", "", title);
  heading.id = "studio-dialog-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  dialog.append(heading);
  if (message) {
    const info = node("p", "", message);
    info.id = "studio-dialog-description";
    dialog.setAttribute("aria-describedby", info.id);
    dialog.append(info);
  }
  const detail = node("div", "studio-dialog-content");
  const controls = node("div", "studio-dialog-buttons");
  const status = node("div", "studio-dialog-status");
  status.setAttribute("role", "status");
  dialog.append(detail, status, controls);
  return new Promise((resolve) => {
    let closed = false, downloading = false, failed = false;
    function finish(result) {
      if (closed || downloading && result || failed && result === "replace") return;
      closed = true;
      signal?.removeEventListener("abort", cancel);
      dialog.close?.();
      dialog.remove();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      resolve(result);
    }
    const cancel = () => finish(false);
    signal?.addEventListener("abort", cancel, { once: true });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      cancel();
    });
    dialog.addEventListener("close", cancel);
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        cancel();
      }
      if (event.key !== "Tab") return;
      const items = [...dialog.querySelectorAll("button, input, a[href], select, [tabindex='0']")]
        .filter((item) => !item.disabled && !item.closest("[hidden]"));
      const first = items[0], last = items.at(-1);
      if (document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    });
    const back = button(cancelText || t("cancel"), cancel);
    controls.append(back);
    if (download) {
      const save = button(label("DownloadFirst"), async () => {
        downloading = save.disabled = true;
        try {
          failed = await download() !== true;
          status.textContent = label(failed ? "DownloadFailed" : "DownloadStarted");
        } catch {
          failed = true;
          status.textContent = label("DownloadFailed");
        } finally {
          downloading = save.disabled = false;
          if (!closed) save.focus();
        }
      }, { variant: "soft" });
      controls.append(save);
    }
    for (const { value, text, primary, variant, destination } of options ?? []) {
      const option = button(text, () => finish(value), { primary, variant });
      if (typeof value === "string") option.dataset.choice = value;
      if (destination) option.dataset.destination = destination;
      controls.append(option);
    }
    content?.(detail, finish, controls, status);
    document.body.append(dialog);
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute("open", "");
    (dialog.querySelector("[autofocus]") ?? back).focus();
  });
}

export function guard({
  title,
  message,
  confirm,
  download,
  filename,
  stats,
  browserNote,
  preview,
  continueText,
  downloadText,
}, signal) {
  return choose({
    title,
    message,
    signal,
    className: "studio-guard",
    content(body, finish, controls, status) {
      const dialog = body.closest("dialog");
      const back = controls.firstElementChild;
      const proceed = button(confirm, () => {
        if (!proceed.disabled) finish(true);
      }, { variant: "danger" });
      controls.append(proceed);
      if (filename || stats) {
        const current = node("p", "studio-guard-current");
        if (filename) current.append(node("bdi", "", filename));
        if (stats) current.append(node("strong", "", stats));
        body.append(current);
      }
      if (preview) body.append(node("pre", "studio-preview", preview));
      if (browserNote) body.append(node("p", "studio-guard-note", browserNote));
      if (!download) return;
      const save = button(downloadText || label("DownloadFirst"), async () => {
        if (save.disabled) return;
        // 从开始导出到明确成功前，只能取消或在失败后重试，不能借旧按钮继续。
        save.disabled = proceed.disabled = true;
        status.dataset.state = "pending";
        status.textContent = label("StartingDownload");
        let started = false;
        try {
          started = await download() === true;
        } catch { /* 统一显示失败，不展示异常或原文。 */ }
        if (!dialog.isConnected || signal?.aborted) return;
        if (!started) {
          status.dataset.state = "error";
          status.textContent = label("DownloadFailed");
          save.disabled = false;
          save.focus();
          return;
        }
        dialog.classList.add("studio-guard-retained");
        dialog.querySelector("h2").textContent = label("KeepDraft");
        const description = dialog.querySelector("#studio-dialog-description");
        if (description) description.textContent = filename || title;
        body.replaceChildren();
        status.dataset.state = "valid";
        status.textContent = label("DownloadStarted");
        status.after(node("p", "studio-guard-kept", label("NoAutoDiscard")));
        back.textContent = label("ContinueEditing");
        save.remove();
        proceed.textContent = continueText || confirm;
        proceed.disabled = false;
        back.focus();
      }, { variant: "soft" });
      controls.insertBefore(save, proceed);
    },
  });
}

export function transferLabel(summary) {
  const { sourceTool, targetTool, slot, count, unit, range } = summary;
  const parts = [toolName(sourceTool), "→", toolName(targetTool)];
  if (slot === "A" || slot === "B") parts.push(slot);
  if (slot === "sample") parts.push(label("Sample"));
  if (Array.isArray(range)) {
    const spans = summary.kind === "logLines" ? range : [range];
    parts.push(label(summary.kind === "logLines" ? "Range" : "Offsets", {
      range: spans.map(([a, b]) => a === b ? a : a + "–" + b).join(", "),
    }));
  }
  const key = ({
    items: "Items",
    lines: "Lines",
    blocks: "Blocks",
    images: "Images",
    chars: "Chars",
    char: "Chars",
    characters: "Chars",
    "字符": "Chars",
  })[
    unit ??
      ({ column: "items", logLines: "lines", snapshot: "blocks", image: "images" })[
        summary.kind
      ] ?? "chars"
  ] ?? "Items";
  if (Number.isSafeInteger(count)) parts.push("·", label(key, { count }));
  return parts.join(" ");
}

export async function inspectTransfer(summary, state, download) {
  const { signal, preview, targetTool, sourceTool } = summary;
  if (signal?.aborted) return false;
  if (!state.occupied && !state.dirty) return { mode: "replace" };
  const editor = targetTool === "markdown.edit";
  const modes = (editor ? ["below", "cursor", "append"] : ["append"])
    .filter((mode) => state.modes?.includes(mode));
  modes.push("new");
  if (!editor) modes.push("replace");
  const { line, column, lines, chars } = state;
  const title = state.title || toolName(targetTool);
  const extra = state.endsInNewline || !lines ? 0 : 1;
  const details = {
    below: label(summary.lines ? "BelowRange" : "AfterLine", {
      line,
      first: line + 1,
      last: line + summary.lines,
    }),
    cursor: label(column ? "AtColumn" : "AtCursor", { line, column }),
    append: editor && typeof state.endsInNewline === "boolean" && Number.isInteger(lines)
      ? label("AppendPosition", { line: Math.max(1, lines + extra), count: extra })
      : label(lines ? "AfterLast" : "AtEnd", { lines }),
    new: label("KeepOriginal"),
    replace: label("ReplaceHint", { title }),
  };
  const names = {
    below: "Below",
    cursor: "Cursor",
    append: "Append",
    new: "New",
    replace: "Replace",
  };
  let selected = modes[0];
  const result = await choose({
    title: label(state.dirty ? "Unsaved" : "Occupied", { title }),
    message: transferLabel(summary) +
      (editor && summary.lines ? " · " + label("Lines", { count: summary.lines }) : ""),
    download: editor ? undefined : download,
    signal,
    cancelText: label("CancelReturn", { name: toolName(sourceTool) }),
    content(body, finish, controls, status) {
      if (line != null) {
        body.append(
          node(
            "p",
            "",
            label("Line", { line, preview: String(state.preview ?? "").slice(0, 160) }),
          ),
        );
      }
      if (preview) body.append(node("pre", "studio-preview", preview.slice(0, 320)));
      const cards = node("div", "studio-cards");
      const confirm = button("", () => finish(selected), { primary: true });
      function set(value) {
        selected = value;
        for (const card of cards.children) {
          card.setAttribute("aria-pressed", String(card.dataset.choice === value));
        }
        status.textContent = details[value];
        confirm.textContent = label(
          value === "new" ? "Create" : value === "replace" ? "ConfirmReplace" : "Insert",
        );
        confirm.className = "btn " + (value === "replace" ? "btn-danger-outline" : "btn-primary");
      }
      for (const mode of modes) {
        const card = button("", () => set(mode));
        card.className = "studio-card";
        card.dataset.choice = mode;
        card.append(node("strong", "", label(names[mode])), node("span", "", details[mode]));
        cards.append(card);
      }
      body.append(cards);
      if (Number.isInteger(lines) && Number.isInteger(chars)) {
        body.append(node("p", "", label("Draft", { lines, chars })));
      }
      controls.append(confirm);
      set(selected);
    },
  });
  if (result === "new") return { ok: false, code: "NEW_INSTANCE" };
  return result ? { mode: result } : false;
}
