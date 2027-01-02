// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { jsonBudget } from "../shared/data/index.js";
import { LIMITS } from "../shared/limits.js";

function paint(layer, text, line, simple, node) {
  layer.replaceChildren();
  if (simple) return;
  const rows = text.split("\n");
  for (const [index, source] of rows.entries()) {
    const row = node("div", index + 1 === line ? "s06-highlight" : "");
    row.append(node("span", "s06-ln", index + 1));
    let pos = 0;
    for (
      const m of source.matchAll(
        /"([^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g,
      )
    ) {
      row.append(source.slice(pos, m.index));
      pos = m.index + m[0].length;
      const key = m[0][0] === '"' && /^\s*:/.test(source.slice(pos));
      row.append(node("span", key ? "s06-property" : "s06-literal", m[0]));
    }
    row.append(source.slice(pos));
    layer.append(row);
  }
}

export function editor(ctx, slot, t, other, change, selection) {
  const { node, button } = ctx;
  const history = createHistory({ text: "" });
  const pane = node("section", "s06-pane");
  const meta = node("span", "pane-meta"), head = node("div", "pane-head");
  const area = node("div", "s06-area"), layer = node("div", "s06-layer");
  layer.setAttribute("aria-hidden", "true");
  const input = node("textarea", "s06-" + slot);
  input.wrap = "off";
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("aria-label", t(slot));
  const alert = node("div", "s06-error");
  alert.setAttribute("role", "alert");
  const file = node("input", "s06-file-" + slot);
  file.type = "file";
  file.hidden = true;
  file.accept = ".json,.txt,application/json,text/plain";
  const load = button(t("Import", { s: slot }), () => file.click());
  ctx.actions.append(load, file);
  const undo = button(t("Undo"), () => move(false), { small: true, variant: "ghost" });
  const redo = button(t("Redo"), () => move(true), { small: true, variant: "ghost" });
  const clear = button(t("Clear"), () => replace(null), { small: true, variant: "ghost" });
  const save = button(t("Save"), download, { small: true, variant: "ghost" });
  clear.classList.add("s06-clear-" + slot);
  head.append(node("strong", "pane-title", t(slot)), meta, undo, redo, save, clear);
  area.append(layer, input);
  pane.append(head, area, alert);
  let composing = false, serial = 0, line = 0, simple = false;
  function download() {
    return !!input.value &&
      ctx.download(input.value, slot + ".json", "application/json;charset=utf-8");
  }
  function sync() {
    layer.style.transform = "translate(" + (-input.scrollLeft) + "px," + (-input.scrollTop) + "px)";
  }
  function draw() {
    paint(layer, input.value, line, simple, node);
    area.classList.toggle("s06-simple", simple);
    sync();
  }
  function remember() {
    if (composing || history.value.text !== input.value) return;
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = input;
    const old = history.value;
    if (
      old.start === start && old.end === end &&
      (start === end || (old.direction ?? "none") === direction)
    ) return;
    history.setSelection(start, end, direction);
    selection();
  }
  function restore(state) {
    input.value = state.text;
    input.setSelectionRange(state.start, state.end, state.direction);
    draw();
  }
  function refresh() {
    undo.disabled = !history.canUndo;
    redo.disabled = !history.canRedo;
    clear.disabled = save.disabled = !input.value;
    // 密集短标量也可能生成大量标记，超过着色预算仍保留完整可编辑源码。
    simple = input.value.length > Math.min(LIMITS.manualBytes, 64000) ||
      (input.value.match(/\n/g)?.length ?? 0) > 2000 ||
      (input.value.match(/[,:[{]/g)?.length ?? 0) > 2400;
    line = 0;
    draw();
    change();
  }
  function commit(text, typing = false) {
    try {
      jsonBudget(text, other().value);
      const start = typing ? input.selectionStart : 0, end = typing ? input.selectionEnd : 0;
      history.push({ text, start, end, direction: input.selectionDirection }, {
        merge: typing === "insertText" || typing === "deleteContentBackward",
      });
      if (!typing) {
        input.value = text;
        input.setSelectionRange(0, 0);
      }
      refresh();
      return true;
    } catch {
      restore(history.value);
      ctx.toast(t("Limit"), true);
      return false;
    }
  }
  function move(forward) {
    if (composing) return;
    remember();
    const next = forward ? history.redo() : history.undo();
    if (!next) return;
    try {
      jsonBudget(next.text, other().value);
    } catch {
      if (forward) history.undo();
      else history.redo();
      ctx.toast(t("Limit"), true);
      return;
    }
    simple = true;
    restore(next);
    refresh();
    input.focus();
  }
  async function replace(source) {
    remember();
    const token = ++serial, version = ctx.revision();
    const valid = () => token === serial && ctx.current(version) && !composing;
    try {
      const text = source ? (await ctx.readText(source, { signal: ctx.signal })).text : "";
      if (!valid()) {
        if (ctx.isCurrent()) ctx.toast(t("Changed"), true);
        return;
      }
      jsonBudget(text, other().value);
      const title = source ? t("Import", { s: slot }) : t("Clear");
      if (
        input.value &&
        !await ctx.guard({
          title,
          message: t("Replace", { s: slot, file: source?.name ?? "" }),
          confirm: title,
          download,
        })
      ) return;
      if (valid()) commit(text);
      else if (ctx.isCurrent()) ctx.toast(t("Changed"), true);
    } catch (error) {
      if (valid()) ctx.toast(t(error.code === "LIMIT_EXCEEDED" ? "Limit" : "Failed"), true);
    }
  }
  file.onchange = () => {
    const item = file.files[0];
    file.value = "";
    if (item) replace(item);
  };
  input.onscroll = sync;
  for (const event of ["select", "selectionchange", "keyup", "mouseup"]) {
    input.addEventListener(event, remember);
  }
  input.onkeydown = (e) => {
    if (composing || e.isComposing || !(e.metaKey || e.ctrlKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "z" || key === "y") {
      e.preventDefault();
      move(key === "y" || e.shiftKey);
    }
  };
  input.onbeforeinput = (e) => {
    remember();
    if (["historyUndo", "historyRedo"].includes(e.inputType)) {
      e.preventDefault();
      move(e.inputType === "historyRedo");
    }
  };
  input.oncompositionstart = () => {
    composing = true;
    area.classList.add("s06-simple");
    change();
  };
  input.oncompositionend = () => {
    composing = false;
    commit(input.value, true);
  };
  input.oninput = (e) => {
    if (!composing && !e.isComposing && history.value.text !== input.value) {
      commit(input.value, e.inputType || true);
    }
  };
  function locate(source, focus = false, select = true) {
    if (line !== (source?.line ?? 0)) {
      line = source?.line ?? 0;
      draw();
    }
    if (!source) return;
    if (!select && input === document.activeElement) return;
    if (select) {
      if (focus) input.focus();
      input.setSelectionRange(source.start, source.end);
      remember();
    }
    const height = parseFloat(input.ownerDocument.defaultView.getComputedStyle(input).lineHeight) ||
      20;
    input.scrollTop = Math.max(0, (line - 1) * height - input.clientHeight / 3);
    input.scrollLeft = Math.max(
      0,
      ((source.column ?? 1) - 1) * height * .38 - input.clientWidth / 3,
    );
    sync();
  }
  function error(issue) {
    alert.replaceChildren();
    input.setAttribute("aria-invalid", String(!!issue));
    if (!issue) return;
    if (!issue.line || issue.code === "LIMIT_EXCEEDED") {
      alert.append(t("Limit"));
      return;
    }
    const { line, column, previous, fix, offset } = issue;
    alert.append(t("Error", { line, column }));
    if (issue.key !== undefined) {
      alert.append(
        " · " + t("Repeated") + " " + JSON.stringify(issue.key.slice(0, 120)) +
          (issue.key.length > 120 ? "…" : ""),
      );
    }
    if (fix != null) alert.append(" · " + t("Comma", { n: previous }));
    const start = fix ?? offset;
    const target = {
      start,
      end: start,
      line: previous ?? line,
      column: fix == null ? column : fix - input.value.lastIndexOf("\n", fix - 1),
    };
    alert.append(
      button(t("Locate", { n: target.line }), () => locate(target, true), { small: true }),
    );
    locate(target, false, false);
  }
  undo.disabled =
    redo.disabled =
    save.disabled =
    clear.disabled =
      true;
  draw();
  return {
    pane,
    meta,
    input,
    download,
    commit,
    locate,
    error,
    remember,
    get value() {
      return input.value;
    },
    get composing() {
      return composing;
    },
    get dirty() {
      return composing || history.dirty;
    },
  };
}
