// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { safeFilename } from "../shared/files.js";
import { assertInputBudget, LIMITS } from "../shared/limits.js";
import { format, indexText, insert } from "./edit.js";
import { renderer, splitter } from "./view.js";

export function mount(ctx) {
  const { node, button, board, toolbar, actions, origin } = ctx;
  const label = (key, values) => ctx.t("studio01" + key, values);
  const history = createHistory({ text: "" });
  const name = node("input", "s01-name");
  name.value = label("Untitled");
  name.autocomplete = "off";
  name.spellcheck = false;
  name.maxLength = 96;
  name.setAttribute("aria-label", label("Name"));
  const dirtyTag = node("span", "tag tag-warn", label("Dirty"));
  ctx.left.append(node("span", "v-div"), name, dirtyTag);
  const pane = node("div", "s01-pane"), source = node("textarea", "s01-source");
  const mirror = node("div", "s01-mirror"), gutter = node("div", "s01-gutter");
  for (const el of [mirror, gutter]) el.setAttribute("aria-hidden", "true");
  source.placeholder = label("Hint");
  source.setAttribute("aria-label", label("Source"));
  source.spellcheck = false;
  source.wrap = "off";
  source.autocomplete = "off";
  source.autocapitalize = "off";
  pane.append(gutter, mirror, source);
  const handle = node("div", "s01-handle"),
    preview = node("div", "s01-preview"),
    doc = node("article", "s01-doc");
  preview.tabIndex = 0;
  preview.setAttribute("aria-label", label("Preview"));
  const empty = node("div", "s01-empty");
  preview.append(doc, empty);
  board.classList.add("s01-board");
  board.append(pane, handle, preview);
  splitter(ctx, handle, board, label);
  const view = renderer(ctx, { source, preview, doc, mirror, gutter, board }, label);
  const file = node("input");
  file.type = "file";
  file.id = "s01-file";
  file.accept = ".md";
  file.hidden = true;
  const pick = () => {
    file.value = "";
    file.click();
  };
  const command = (key, run, opts = {}) =>
    button(label(key), run, { id: "s01-" + key.toLowerCase(), ...opts });
  const upload = command("Import", pick);
  const copy = command("CopySource", async () => {
    const version = revision;
    if (!await ctx.copy(history.value.text) && version === revision && active()) {
      if (pane.hidden) mode("source");
      source.focus();
      source.select();
    }
  });
  const save = command("Download", download, { primary: true });
  actions.append(file, upload, copy, save);
  empty.append(
    node("strong", "", label("Live")),
    button(label("ImportLocal"), pick),
    button(label("Paste"), () => {
      if (pane.hidden) mode("split");
      source.focus();
      ctx.toast(label("PasteHint"));
    }),
  );
  const tabs = ctx.segments(
    label("Mode"),
    [["source", label("Source")], ["split", label("Split")], ["preview", label("Preview")]],
    "split",
    mode,
  );
  const sync = command("Sync", () => {
    const next = sync.getAttribute("aria-pressed") !== "true";
    sync.setAttribute("aria-pressed", String(next));
    view.setSync(next);
  });
  sync.setAttribute("aria-pressed", "true");
  ctx.center.append(tabs.element, sync);
  toolbar.classList.add("s01-toolbar");
  const undo = tool("Undo", "↶", () => move(-1)), redo = tool("Redo", "↷", () => move(1));
  const headings = ctx.select(
    label("Heading"),
    [["", "H"], ...Array.from({ length: 6 }, (_, i) => ["H" + (i + 1), "H" + (i + 1)])],
    "",
    (kind) => {
      if (kind) applyFormat(kind);
      headings.value = "";
    },
  );
  headings.id = "s01-heading";
  const headingMenu = node("span", "s01-heading-menu");
  headingMenu.append(headings);
  toolbar.append(node("span", "v-div"), headingMenu);
  const formats = new Map();
  for (
    const [key, glyph] of [
      ["Bold", "B"],
      ["Italic", "I"],
      ["Quote", "“"],
      ["List", "•"],
      ["Number", "1."],
      ["Task", "☑"],
      ["Link"],
      ["Image"],
      ["Table"],
      ["Rule", "—"],
      ["Code", "</>"],
    ]
  ) {
    if (key === "List" || key === "Link") toolbar.append(node("span", "v-div"));
    formats.set(key, tool(key, glyph || label(key), () => applyFormat(key)));
  }
  const clear = tool("Clear", label("Clear"), clearText);
  function tool(key, text, run) {
    const control = button(text, run, {
      id: "s01-" + key.toLowerCase(),
      title: label(key),
      variant: "ghost",
    });
    control.setAttribute("aria-label", label(key));
    if (["Undo", "Redo", "Task"].includes(key)) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 20 20");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute(
        "d",
        key === "Task"
          ? "M5 3h10q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM6.5 10l2.5 2.5 4.5-5"
          : "M7 4 3 8l4 4M3 8h8q5 0 5 5v3",
      );
      svg.append(path);
      control.replaceChildren(svg);
    }
    toolbar.append(control);
    return control;
  }
  let revision = 0,
    selectionRevision = 0,
    index = indexText(""),
    timer,
    composing = false,
    disposed = false,
    suspended = false;
  let selection = currentSelection(),
    activeTask = 0,
    redoTask = 0,
    inserted = null,
    redoInsert = null,
    pending = false;
  let previewStatus = "Live", eol = "\n", bom = false, baseName = name.value, readId = 0;
  const receipts = new Set();
  const active = () => !disposed && !suspended && ctx.isCurrent();
  const dirty = () => history.dirty || composing || name.value !== baseName;
  function title() {
    const value = name.value.trim() || label("Untitled");
    return safeFilename(/\.md$/i.test(value) ? value : value + ".md", "text/markdown");
  }
  function caret() {
    return source.selectionDirection === "backward" ? source.selectionStart : source.selectionEnd;
  }
  function inspectInput() {
    const position = caret();
    return {
      dirty: dirty(),
      occupied: !!history.value.text || dirty(),
      title: title(),
      revision,
      selectionRevision,
      position,
      start: source.selectionStart,
      end: source.selectionEnd,
      ...index.locate(position),
      lines: index.lines,
      chars: index.chars,
      endsInNewline: history.value.text.endsWith("\n"),
      modes: ["below", "cursor", "append"],
    };
  }
  function mode(value) {
    if (previewStatus === "PreviewLimit") value = "source";
    view.stop();
    tabs.set(value);
    board.dataset.mode = value;
    pane.hidden = toolbar.hidden = value === "preview";
    preview.hidden = value === "source";
    sync.hidden = handle.hidden = value !== "split";
    paint();
  }
  const win = source.ownerDocument.defaultView;
  let paintFrame = null, revealRevision = null;
  function cancelPaint() {
    if (paintFrame !== null) win.cancelAnimationFrame(paintFrame);
    paintFrame = revealRevision = null;
  }
  // 输入、选区变化和滚动共享本帧的最终视口。只在主动批量替换后定位光标。
  function schedulePaint() {
    if (paintFrame !== null || suspended || disposed || composing) return;
    paintFrame = win.requestAnimationFrame(() => {
      paintFrame = null;
      const locate = revealRevision === selectionRevision;
      revealRevision = null;
      if (!active() || composing || pane.hidden) return;
      if (locate) reveal(caret());
      else paint();
    });
  }
  function paint() {
    if (!disposed && !suspended && !pane.hidden && !composing) {
      view.paint(index, index.lineAt(caret()), inserted);
    }
  }
  function feedback(deferPaint = false) {
    if (disposed) return;
    const info = inspectInput();
    ctx.setDirty(info.dirty);
    dirtyTag.hidden = !info.dirty;
    name.style.setProperty(
      "--s01-name-width",
      Math.max(
        10,
        Math.min(
          27,
          Array.from(name.value).reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 1.8 : 1), 1),
        ),
      ) + "ch",
    );
    name.title = info.title;
    if (info.lines) ctx.stats(label("Position", info), "·", label("Totals", info));
    else ctx.stats(label("Counts", info));
    const row = info.preview;
    const task = /^\s*(?:[-+*]|\d+[.)])\s+\[[ xX]\]\s/.test(row);
    for (
      const [key, pressed] of [
        ["Task", task],
        ["List", !task && /^\s*[-+*]\s/.test(row)],
        ["Number", !task && /^\s*\d+[.)]\s/.test(row)],
        ["Quote", /^\s*>/.test(row)],
      ]
    ) formats.get(key).setAttribute("aria-pressed", String(pressed));
    const status = pending ? "Pending" : previewStatus;
    const local = status === "Updated" && activeTask && doc.querySelector(".s01-updated");
    ctx.status(label(local ? "Local" : status), {
      warning: status === "PreviewLimit" || status === "Plain",
      ok: status === "Updated",
    });
    undo.disabled = !history.canUndo || composing;
    redo.disabled = !history.canRedo || composing;
    copy.disabled = clear.disabled = !info.chars || composing;
    save.disabled = composing;
    empty.hidden = !!info.chars;
    if (pending || deferPaint) schedulePaint();
    else paint();
  }
  function currentSelection() {
    const { selectionStart: start, selectionEnd: end, selectionDirection } = source;
    // 折叠光标没有选区方向。平台默认值不同，只有非折叠选区的方向会改变落点。
    return [start, end, start === end ? "none" : selectionDirection];
  }
  function remember(event) {
    if (disposed || suspended || composing || source.value !== history.value.text) return;
    const next = currentSelection();
    if (next.some((v, i) => v !== selection[i])) {
      selection = next;
      history.setSelection(...next);
      selectionRevision++;
      ctx.changed("selection");
      feedback(!!event);
    }
  }
  const selectionEvents = ["selectionchange", "select", "keyup", "click", "beforeinput", "blur"];
  for (const type of selectionEvents) source.addEventListener(type, remember);
  source.addEventListener("scroll", schedulePaint);
  function previewNow() {
    clearTimeout(timer);
    if (!active() || composing) return;
    const task = activeTask;
    const top = preview.scrollTop;
    previewStatus = index.lines > LIMITS.previewLines
      ? "PreviewLimit"
      : view.render(history.value.text, task);
    if (!index.chars) previewStatus = "Live";
    pending = doc.inert = false;
    doc.removeAttribute("aria-busy");
    if (previewStatus === "PreviewLimit") {
      view.clear();
      mode("source");
    }
    for (const [key, control] of tabs.buttons) {
      control.disabled = key !== "source" && previewStatus === "PreviewLimit";
    }
    preview.scrollTop = top;
    feedback();
  }
  function invalidate(immediate) {
    clearTimeout(timer);
    pending = doc.inert = true;
    doc.setAttribute("aria-busy", "true");
    if (immediate) previewNow();
    else {
      feedback();
      if (!composing) timer = setTimeout(previewNow, 200);
    }
  }
  function reveal(position) {
    const { height, pad } = view.metrics();
    const line = index.lineAt(position) - 1;
    const top = line * height + pad;
    view.revealColumn(index.starts[line], index.starts[line + 1], position);
    if (top < source.scrollTop || top + height > source.scrollTop + source.clientHeight) {
      source.scrollTop = Math.max(0, top - source.clientHeight / 2);
    }
    paint();
  }
  function update({ text, start, end, direction }, immediate = true, notice = null) {
    revision++;
    ctx.changed();
    index = indexText(text);
    if (immediate) cancelPaint();
    const top = immediate ? source.scrollTop : 0, left = immediate ? source.scrollLeft : 0;
    if (source.value !== text) source.value = text;
    if (
      source.selectionStart !== start || source.selectionEnd !== end ||
      (start !== end && direction && source.selectionDirection !== direction)
    ) {
      source.setSelectionRange(start, end, direction ?? "none");
    }
    selection = currentSelection();
    selectionRevision++;
    ctx.changed("selection");
    inserted = notice;
    origin.replaceChildren();
    ctx.strip.classList.toggle("s01-done", !!notice);
    if (notice) {
      origin.append(
        node(
          "strong",
          "",
          label("Inserted", notice) + (notice.moved ? " " + label("Moved", notice) : ""),
        ),
        command("UndoInsert", () => move(-1), { small: true }),
      );
    }
    invalidate(immediate);
    if (immediate) {
      source.scrollTop = top;
      source.scrollLeft = left;
      reveal(notice ? notice.firstOffset : caret());
    }
  }
  function push(next, { merge = false, immediate = true, notice = null, task = 0 } = {}) {
    assertInputBudget("markdown.edit", next.text);
    history.push(next, { merge });
    redoInsert = null;
    activeTask = task;
    redoTask = 0;
    update(history.value, immediate, notice);
  }
  function move(direction) {
    if (composing || !active()) return;
    remember();
    const next = direction < 0 ? history.undo() : history.redo();
    if (!next) return;
    const notice = direction > 0 ? redoInsert : null;
    redoInsert = direction < 0 ? inserted : null;
    const task = direction > 0 ? redoTask : 0;
    redoTask = direction < 0 ? activeTask : 0;
    activeTask = task;
    update(next, true, notice);
    if (!pane.hidden) source.focus({ preventScroll: true });
  }
  function limit() {
    ctx.toast(label("Limit"), true);
  }
  function applyFormat(kind) {
    if (composing || !active()) return;
    remember();
    try {
      push(format(history.value, kind, label(kind[0] === "H" ? "Heading" : kind)));
      source.focus({ preventScroll: true });
    } catch {
      limit();
    }
  }
  function type(event) {
    if (composing) return;
    if (source.value === history.value.text) {
      remember();
      return;
    }
    try {
      const [start, end, direction] = currentSelection();
      push({ text: source.value, start, end, direction }, {
        merge: ["insertText", "deleteContentBackward"].includes(event.inputType),
        immediate: false,
      });
    } catch {
      const old = history.value;
      source.value = old.text;
      source.setSelectionRange(old.start, old.end, old.direction ?? "none");
      invalidate(true);
      limit();
    }
  }
  function beginComposition() {
    remember();
    composing = true;
    board.classList.add("s01-ime");
    invalidate(false);
  }
  function endComposition(event) {
    composing = false;
    board.classList.remove("s01-ime");
    if (source.value === history.value.text) invalidate(false);
    else type(event);
  }
  source.addEventListener("compositionstart", beginComposition);
  source.addEventListener("compositionend", endComposition);
  source.oninput = type;
  source.addEventListener("beforeinput", (event) => {
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      event.preventDefault();
      move(event.inputType === "historyUndo" ? -1 : 1);
      return;
    }
    // 大段纯文本一次替换选区，避免浏览器逐行执行编辑命令。组合输入和
    // 不可取消的事件仍由浏览器提交，避免重复插入或破坏候选词。
    if (
      !event.cancelable || event.defaultPrevented || event.isComposing || composing ||
      !active() || source.disabled || source.readOnly ||
      !["insertText", "insertFromPaste"].includes(event.inputType) ||
      typeof event.data !== "string" || event.data.length < 4096 ||
      source.value !== history.value.text
    ) return;
    event.preventDefault();
    const data = event.data.replace(/\r\n?/g, "\n");
    const { selectionStart: start, selectionEnd: end, value } = source;
    const text = value.slice(0, start) + data + value.slice(end);
    const position = start + data.length;
    try {
      push({ text, start: position, end: position }, { immediate: false });
      revealRevision = selectionRevision;
    } catch (error) {
      if (error.code !== "LIMIT_EXCEEDED") throw error;
      limit();
    }
  });
  ctx.root.addEventListener("keydown", (event) => {
    if (
      event.isComposing || composing || !active() || !(event.ctrlKey || event.metaKey) ||
      event.altKey || event.target === name
    ) return;
    const key = event.key.toLowerCase();
    if (!["z", "y", "s", "b", "i"].includes(key)) return;
    event.preventDefault();
    if (key === "s") download();
    else if (key === "z" || key === "y") move(key === "y" || event.shiftKey ? 1 : -1);
    else if (!pane.hidden) applyFormat(key === "b" ? "Bold" : "Italic");
  });
  doc.addEventListener("change", (event) => {
    const box = event.target;
    if (doc.inert || !box.matches("input[data-line]") || !active()) return;
    remember();
    const line = Number(box.dataset.line), from = index.starts[line - 1];
    const text = history.value.text;
    const row = text.slice(from, index.starts[line] ?? text.length);
    const mark = /^(?:[ \t]*>)*[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[([ xX])\]/.exec(row);
    if (!mark) {
      box.checked = !box.checked;
      return;
    }
    const at = from + mark[0].length - 2;
    const pos = from + row.replace(/\n$/, "").length;
    push({
      text: text.slice(0, at) + (box.checked ? "x" : " ") + text.slice(at + 1),
      start: pos,
      end: pos,
    }, { task: line });
    doc.querySelector('input[data-line="' + line + '"]')?.focus({ preventScroll: true });
  });
  doc.addEventListener("click", async (event) => {
    const control = event.target.closest(".s01-copy-code");
    if (!control || doc.inert || !active()) return;
    const version = revision, code = control.closest(".s01-block").querySelector("code");
    const ok = await ctx.copy(code.textContent);
    if (version !== revision || !active()) return;
    if (ok) {
      control.textContent = label("Copied");
      control.classList.add("s01-copied");
    } else doc.ownerDocument.getSelection()?.selectAllChildren(code);
  });
  name.oninput = () => {
    if (!active()) return;
    revision++;
    ctx.changed("options");
    feedback();
  };
  name.onchange = () => {
    if (!active()) return;
    name.value = title();
    feedback();
  };
  function download() {
    if (disposed || composing) return false;
    const data = (bom ? "\uFEFF" : "") + history.value.text.replaceAll("\n", eol);
    const ok = ctx.download(data, title(), "text/markdown;charset=utf-8");
    if (active()) ctx.toast(label(ok ? "Started" : "Failed"), !ok);
    return ok;
  }
  async function guard(kind, extra = {}) {
    if (!active() || composing) return false;
    if (!dirty() && kind !== "Clear") return true;
    remember();
    const info = { ...inspectInput(), ...extra };
    const range = currentSelection();
    const current = () =>
      active() && !composing && revision === info.revision &&
      selectionRevision === info.selectionRevision && source.value === history.value.text &&
      currentSelection().every((value, i) => value === range[i]) &&
      (!extra.current || extra.current());
    return await ctx.guard({
      title: label(kind + "Title", info),
      message: label(info.dirty ? kind + "Warning" : "ClearSaved"),
      filename: info.title,
      stats: label("Counts", info),
      preview: extra.note,
      browserNote: label("BrowserNote"),
      downloadText: label("DownloadDraft"),
      continueText: label(kind === "Leave" ? "LeaveConfirm" : "Continue" + kind),
      confirm: label(kind + "Confirm"),
      download: () => current() && download(),
    }) && current();
  }
  async function clearText() {
    if (await guard("Clear")) push({ text: "", start: 0, end: 0 });
  }
  let leaving = false;
  ctx.left.addEventListener("click", async (event) => {
    const link = event.target.closest("a.studio-catalog,a.studio-brand");
    if (
      !link || !dirty() || leaving || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.altKey
    ) return;
    event.preventDefault();
    if (await guard("Leave")) {
      leaving = true;
      try {
        link.click();
      } finally {
        leaving = false;
      }
    }
  });
  async function load(files) {
    const id = ++readId;
    if (!active() || composing) return;
    ctx.clearToast();
    const selected = files?.[0];
    if (files?.length !== 1 || !selected?.name.match(/\.md$/i)) {
      ctx.toast(label("Invalid"), true);
      return;
    }
    const job = ctx.startJob();
    try {
      const data = await ctx.readText(selected, {
        maxBytes: LIMITS.markdownBytes,
        signal: job.signal,
      });
      if (id !== readId || !job.current()) return;
      assertInputBudget("markdown.edit", data.text);
      const incoming = safeFilename(selected.name, "text/markdown");
      const sample = Array.from(data.text.slice(0, 320)).slice(0, 160).join("");
      const note = label("Incoming", { ...indexText(data.text), sample });
      const current = () => job.current() && id === readId;
      if (!await guard("Replace", { incoming, note, current }) || !current()) return;
      history.reset({ text: data.text, start: 0, end: 0 });
      name.value = baseName = incoming;
      eol = data.eol;
      bom = data.bom;
      activeTask = redoTask = 0;
      redoInsert = null;
      source.scrollTop = source.scrollLeft = preview.scrollTop = 0;
      ctx.clearToast();
      update(history.value);
      if (!pane.hidden) source.focus({ preventScroll: true });
    } catch (error) {
      if (active() && id === readId && error.code !== "CANCELLED") {
        ctx.toast(label(error.code === "LIMIT_EXCEEDED" ? "Limit" : "Invalid"), true);
      }
    }
  }
  file.onchange = () => load(file.files);
  ctx.root.addEventListener("dragover", (event) => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  });
  ctx.root.addEventListener("drop", (event) => {
    if (event.dataTransfer.files.length) {
      event.preventDefault();
      load(event.dataTransfer.files);
    }
  });
  function acceptInput(slice, options = {}) {
    const {
      mode: placement = "replace",
      transferId,
      targetRevision,
      selectionRevision: expected,
      slot,
      signal,
    } = options;
    if (!active() || signal?.aborted || composing || source.value !== history.value.text) {
      return { ok: false, code: "TARGET_CHANGED" };
    }
    remember();
    if (
      targetRevision != null && targetRevision !== revision ||
      expected != null && expected !== selectionRevision ||
      transferId && receipts.has(transferId)
    ) return { ok: false, code: "TARGET_CHANGED" };
    if (slot && slot !== "input" || slice?.slot && slice.slot !== "input") {
      return { ok: false, code: "UNSUPPORTED_TYPE" };
    }
    if (placement === "replace" && dirty()) return { ok: false, code: "TARGET_DIRTY" };
    const before = inspectInput();
    try {
      const next = insert(history.value.text, before.position, slice, placement);
      const after = indexText(next.text);
      const first = after.locate(next.first).line, last = after.locate(next.end).line;
      const notice = placement === "replace" ? null : {
        first,
        last,
        firstOffset: next.first,
        count: next.count,
        origin: slice.sourceTool === "image.ocr" ? "OCR" : label("Source"),
        moved: placement === "below" && before.line < before.lines,
        old: before.line + 1,
        next: last + 1,
      };
      if (pane.hidden) mode("split");
      push(next, { notice });
      if (transferId) receipts.add(transferId);
      return true;
    } catch (error) {
      return { ok: false, code: error.code || "UNSUPPORTED_TYPE" };
    }
  }
  function suspend() {
    suspended = true;
    cancelPaint();
    clearTimeout(timer);
    readId++;
    view.stop();
  }
  function dispose() {
    if (disposed) return;
    suspend();
    disposed = true;
    for (const type of selectionEvents) source.removeEventListener(type, remember);
    source.removeEventListener("scroll", schedulePaint);
    source.removeEventListener("compositionstart", beginComposition);
    source.removeEventListener("compositionend", endComposition);
    source.oninput =
      file.onchange =
      name.oninput =
      name.onchange =
        null;
    view.dispose();
    receipts.clear();
    history.reset({ text: "" });
    source.value = name.value = "";
    mirror.replaceChildren();
    file.value = "";
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  mode("split");
  feedback();
  return {
    acceptInput,
    inspectInput,
    download,
    suspend,
    dispose,
    saveState: () => ({
      top: source.scrollTop,
      left: source.scrollLeft,
      preview: preview.scrollTop,
    }),
    restoreState(state) {
      source.scrollTop = state.top;
      source.scrollLeft = state.left;
      preview.scrollTop = state.preview;
    },
    resume() {
      if (disposed) return;
      suspended = false;
      if (pending) previewNow();
      else feedback();
    },
    get dirty() {
      return dirty();
    },
    get revision() {
      return revision;
    },
    get selectionRevision() {
      return selectionRevision;
    },
  };
}
