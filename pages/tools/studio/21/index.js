// SPDX-License-Identifier: GPL-3.0-or-later
import { createOcrEngine } from "./engine/index.js";
import { decodeImage, ocrRegion, runImageTask } from "../shared/image/index.js";
import { choose } from "../shared/dialogs.js";
import { checkText, differences, draft, excerpt, lengthOf, output } from "./document.js";
import { regionControls } from "./region.js";
import { receiver } from "./receive.js";

export function mount(ctx) {
  const { node, button } = ctx, t = (id, values) => ctx.t("studio21" + id, values);
  const engine = createOcrEngine();
  let doc = draft(),
    previous = null,
    job = null,
    disposed = false,
    composing = false,
    reason = "",
    revision = 0,
    selectionRevision = 0;
  const kept = [];
  const current = () => !disposed && ctx.isCurrent();
  const dirty = () => [doc, previous, ...kept].some((d) => d?.history.dirty);
  function inspectInput() {
    const { text, start, end } = doc.history.value;
    return {
      dirty: dirty(),
      occupied: Boolean(doc.image || text || dirty()),
      revision,
      selectionRevision,
      start,
      end,
      title: t("Result"),
      preview: excerpt(text, 160),
      modes: [],
    };
  }
  // 原生选择事件可能在交接提交后才入队，不能只看上次缓存的选段。
  function aligned() {
    const { text, start, end } = doc.history.value;
    return editor.value === text && editor.selectionStart === start && editor.selectionEnd === end;
  }
  const incoming = receiver(
    {
      signal: ctx.signal,
      canHandoff: (id) => ctx.canHandoff(id),
      isCurrent: () => current() && !job && !composing && aligned(),
    },
    inspectInput,
    (image) => install(draft(image)),
  );
  function changed(type = "input") {
    if (type === "selection") selectionRevision++;
    else revision++;
    incoming.cancel();
    ctx.changed(type);
    if (job) {
      job = null;
      reason = "Stopped";
    }
    ctx.setDirty(dirty());
  }
  function act(id, key, fn, options = {}) {
    return button(t(key), fn, { id: "s21-" + id, ...options });
  }
  const small = { small: true }, primary = { primary: true };
  const left = ctx.panel(t("Original")), right = ctx.panel(t("Result"), { result: true });
  const empty = node("div", "s21-empty"), card = node("div", "s21-card"), file = node("input");
  file.type = "file";
  file.id = "s21-file";
  file.accept = "image/png,image/jpeg,image/webp";
  file.hidden = true;
  const browse = () => file.click();
  const manual = act("manual", "Manual", () => {
    reason = "";
    doc.manual = true;
    changed();
    render();
    editor.focus();
  });
  card.append(
    node("strong", "", t("Drop")),
    node("p", "", t("Formats")),
    act("import", "Import", browse, primary),
    act("paste", "Paste", paste),
    manual,
  );
  empty.append(card);
  const region = regionControls(ctx, t, () => doc, (r) => {
    doc.retained = false;
    doc.region = r;
    changed("selection");
    reason = "";
    render();
  });
  const scope = ctx.segments(
    t("Scope"),
    [["full", t("Full")], ["local", t("Region")]],
    "full",
    (v) => {
      if (v === "local") region.local();
      else clearRegion();
    },
  );
  function clearRegion() {
    doc.retained = false;
    doc.region = null;
    changed("selection");
    reason = "";
    render();
    scope.buttons.get("full").focus();
  }
  const clearBox = act("clear-region", "ClearBox", clearRegion, small);
  const language = ctx.select(
    t("Language"),
    ["mixed", "zh", "en", "digits"].map((id) => [id, t(id)]),
    "mixed",
    (value) => {
      doc.retained = false;
      doc.language = value;
      changed("options");
      reason = "";
      render();
    },
  );
  language.id = "s21-language";
  const mode = ctx.segments(
    t("Layout"),
    [["lines", t("Lines")], ["merge", t("Merge")]],
    "lines",
    (v) => {
      doc.merge = v === "merge";
      changed("options");
      render();
    },
  );
  mode.element.id = "s21-layout";
  const run = act("run", "Run", () => execute(), primary);
  run.dataset.action = "recognize";
  const stop = act("stop", "Stop", () => {
    cancel();
    reason = "Stopped";
    render();
    (empty.hidden ? resume : manual).focus();
  });
  const swap = act("previous", "UndoReplace", () => exchange());
  const saved = act("draft", "Saved", () => exchange(true));
  const source = node("span"),
    replace = act("change", "Change", browse, { variant: "ghost", small: true });
  const reselect = act("reselect", "Reselect", () => {
    region.local();
    region.details.open = true;
  });
  const stage = node("div", "s21-stage");
  const imageFoot = node("div", "s21-pane-foot");
  imageFoot.append(region.details, reselect);
  stage.append(region.frame, imageFoot);
  left.body.append(stage);
  const splitter = node("div", "s21-divider");
  splitter.tabIndex = 0;
  splitter.setAttribute("role", "separator");
  splitter.setAttribute("aria-orientation", "vertical");
  splitter.setAttribute("aria-label", t("Resize"));
  let width = 50;
  function split(v) {
    width = Math.max(30, Math.min(70, v));
    ctx.board.style.setProperty("--s21-left", width + "%");
    splitter.setAttribute("aria-valuenow", String(width));
  }
  split(width);
  splitter.onkeydown = (e) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      split({ ArrowLeft: width - 5, ArrowRight: width + 5, Home: 30, End: 70 }[e.key]);
    }
  };
  splitter.onpointerdown = (e) => splitter.setPointerCapture(e.pointerId);
  splitter.onpointermove = (e) => {
    if (splitter.hasPointerCapture(e.pointerId)) {
      const b = ctx.board.getBoundingClientRect();
      split(Math.round(100 * (e.clientX - b.left) / b.width));
    }
  };
  const editor = node("textarea", "s21-editor");
  editor.id = "s21-text";
  editor.rows = 2;
  editor.spellcheck = false;
  editor.autocomplete = "off";
  editor.placeholder = t("Manual");
  editor.setAttribute("aria-label", t("Result"));
  const writing = node("div", "s21-writing"), highlight = node("div", "s21-highlight");
  highlight.setAttribute("aria-hidden", "true");
  writing.append(highlight, editor);
  function align() {
    highlight.style.left = editor.clientLeft + "px";
    highlight.style.top = editor.clientTop + "px";
    highlight.style.width = editor.clientWidth + "px";
    highlight.style.height = editor.clientHeight + "px";
    highlight.scrollTop = editor.scrollTop;
    highlight.scrollLeft = editor.scrollLeft;
  }
  const resize = globalThis.ResizeObserver ? new ResizeObserver(align) : null;
  resize?.observe(editor);
  editor.onscroll = align;
  const count = node("span", "s21-count"),
    notice = node("div", "s21-notice"),
    meter = node("progress"),
    phase = node("strong");
  const changes = node("div", "s21-diff"),
    delta = node("div"),
    undo = act("undo", "Undo", () => move(false), small),
    redo = act("redo", "Redo", () => move(true), small);
  changes.append(delta, undo, redo);
  const selected = node("div", "s21-row"),
    summary = node("span"),
    clear = act("clear-selection", "Clear", () => {
      editor.setSelectionRange(editor.selectionEnd, editor.selectionEnd);
      sync();
      editor.focus();
    }, small);
  selected.append(summary, clear);
  const original = node("details", "s21-original"), raw = node("pre"), confidence = node("summary");
  original.append(confidence, raw);
  const preview = node("div", "s21-preview"), previewBody = node("pre");
  preview.append(node("strong", "", t("Preview")), previewBody);
  const tip = node("div", "s21-tip"),
    resume = act("continue", "Continue", () => {
      if (reason === "Stopped") reason = "";
      if (stale() && !doc.retained) {
        doc.retained = true;
        changed("options");
      }
      render();
      editor.focus();
    }, primary);
  const backup = act("backup", "Backup", () => download(true), small);
  const manualRetry = act("retry-manual", "Manual", () => editor.focus(), small);
  const close = act("close", "Close", closeDraft, small);
  notice.setAttribute("role", "status");
  const resumeRow = node("div", "s21-row s21-resume"), retained = node("span");
  resumeRow.append(retained, resume, backup);
  notice.append(phase, stop, meter, manualRetry);
  const textFoot = node("div", "s21-pane-foot"), layout = node("span");
  textFoot.append(layout);
  right.actions.append(count);
  right.body.classList.add("s21-body");
  right.body.append(
    notice,
    writing,
    resumeRow,
    selected,
    preview,
    changes,
    original,
    tip,
    textFoot,
  );
  const save = act("save", "Save", () => {
    sync();
    if (permitted() && !download(false)) ctx.status(t("Failed"), { error: true });
  });
  const copy = act("copy", "Copy", () => copyText(false), { variant: "soft" });
  const all = act("all", "All", () => copyText(true));
  const markdown = act("markdown", "Markdown", () => send("markdown.edit", "input"), primary);
  const batch = act("batch", "Batch", () => send("text.batch", "A"), small);
  const outputs = node("div", "s21-outputs");
  outputs.append(all, markdown, copy);
  ctx.localNote.textContent = t("Local");
  ctx.actions.append(save);
  ctx.toolbar.append(
    scope.element,
    language,
    clearBox,
    mode.element,
    swap,
    saved,
    close,
    run,
  );
  ctx.board.classList.add("s21-board");
  ctx.board.append(file, empty, left.element, splitter, right.element);
  ctx.footer.append(batch);
  const media = globalThis.matchMedia?.("(max-width: 1210px)");
  let compact = false;
  function place() {
    compact = !!media?.matches;
    ctx.title.textContent = t(compact ? "CompactTitle" : "SourceTitle");
    ctx.narrowTitle.textContent = ctx.title.textContent;
    if (compact) {
      ctx.footer.append(outputs);
      right.actions.prepend(batch);
      outputs.append(all, markdown, copy);
      textFoot.append(clear);
    } else {
      ctx.actions.append(outputs);
      ctx.footer.append(batch);
      outputs.append(all, copy, markdown);
      selected.append(clear);
    }
    copy.classList.toggle("btn-soft", !compact);
    copy.classList.toggle("btn-primary", compact);
    markdown.classList.toggle("btn-primary", !compact);
  }
  function resizeLayout() {
    const focus = document.activeElement;
    place();
    render();
    if (focus && ctx.root.contains(focus) && document.activeElement !== focus) {
      focus.focus({ preventScroll: true });
    }
  }
  media?.addEventListener("change", resizeLayout);
  place();
  function range() {
    return {
      text: editor.value,
      start: editor.selectionStart,
      end: editor.selectionEnd,
      direction: editor.selectionDirection,
    };
  }
  function sync() {
    if (disposed || composing || !current()) return;
    const v = doc.history.value;
    if (editor.value !== v.text) return;
    if (v.start !== editor.selectionStart || v.end !== editor.selectionEnd) {
      doc.history.setSelection(
        editor.selectionStart,
        editor.selectionEnd,
        editor.selectionDirection,
      );
      changed("selection");
      render();
    }
  }
  function restore() {
    const { text, start, end } = doc.history.value;
    editor.value = text;
    editor.setSelectionRange(start, end, doc.history.value.direction);
  }
  function edit(e) {
    if (composing || e.isComposing) return;
    if (editor.value === doc.history.value.text) {
      sync();
      render();
      return;
    }
    try {
      checkText(editor.value);
      doc.history.push(range(), {
        merge: e.inputType === "insertText" || e.inputType === "deleteContentBackward",
      });
      changed();
      reason = "";
    } catch {
      restore();
      reason = "Limit";
    }
    render();
  }
  function move(forward) {
    if (composing) return;
    if (forward ? doc.history.redo() : doc.history.undo()) {
      restore();
      changed();
      reason = "";
      render();
      editor.focus();
    }
  }
  editor.addEventListener("compositionstart", () => {
    composing = true;
    changed();
    render();
  });
  editor.addEventListener("compositionend", (e) => {
    composing = false;
    edit(e);
  });
  editor.oninput = edit;
  editor.onbeforeinput = (e) => {
    if (["historyUndo", "historyRedo"].includes(e.inputType)) {
      e.preventDefault();
      move(e.inputType === "historyRedo");
    } else sync();
  };
  editor.onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.isComposing && ["z", "y"].includes(e.key.toLowerCase())) {
      e.preventDefault();
      move(e.shiftKey || e.key.toLowerCase() === "y");
    }
  };
  for (const name of ["select", "selectionchange", "keyup", "pointerup", "blur"]) {
    editor.addEventListener(name, sync);
  }
  function value(all = false) {
    return output(doc.history.value, doc.merge, all);
  }
  function stale() {
    return !!doc.result &&
      (doc.recognizedLanguage !== doc.language ||
        JSON.stringify(doc.recognizedRegion) !== JSON.stringify(doc.region));
  }
  function permitted() {
    return current() && !job && !composing && aligned() && (!stale() || doc.retained);
  }
  editor.addEventListener("copy", (e) => {
    sync();
    if (!permitted()) e.preventDefault();
  });
  function download(full = true) {
    if (!full && !permitted()) return false;
    const text = full ? doc.history.value.text : value();
    return !!text && ctx.download(text, "OCR.txt");
  }
  async function copyText(full) {
    sync();
    if (permitted() && value(full)) await ctx.copy(value(full));
  }
  async function send(id, slot) {
    sync();
    if (!permitted() || !ctx.canHandoff(id) || !value()) return;
    const inputVersion = revision, selectionVersion = selectionRevision;
    const response = await ctx.handoff(id, {
      kind: "text",
      text: value(),
      sourceRevision: revision,
      selectionRevision,
    }, { slot });
    if (
      id === "markdown.edit" && response?.ok === false && response.code === "CANCELLED" &&
      current() && revision === inputVersion && selectionRevision === selectionVersion && aligned()
    ) {
      ctx.toast(t("Preserved"));
    }
  }
  // 移动光标、切换布局和重跑保护复用当前文稿的差异，不保留旧稿引用。
  let cachedText, cachedResult, cachedDiff;
  function correctionList() {
    const { text } = doc.history.value;
    if (cachedText !== text || cachedResult !== doc.result) {
      cachedText = text;
      cachedResult = doc.result;
      cachedDiff = doc.result ? differences(doc.result.text, text) : [];
    }
    return cachedDiff;
  }
  function showChanges(parent, diff) {
    parent.replaceChildren();
    if (!diff) {
      parent.textContent = t("LimitedDiff");
      return;
    }
    if (diff.length) parent.append(t("Corrected") + " ");
    const label = (c) =>
      /^[A-Za-z]$/.test(c) ? t("Letter", { c }) : /^\d$/.test(c) ? t("Digit", { c }) : "";
    const visible = (s) => s.replaceAll("\n", "↵").replaceAll("\t", "⇥") || "∅";
    for (const { before, after, removed, added } of diff) {
      const row = node("span", "s21-change-pair");
      const explain = label(removed) && label(added) && /\d/.test(removed) !== /\d/.test(added);
      row.append(
        node("s", "", visible(before)),
        explain ? " (" + label(removed) + ")" : "",
        " → ",
        node("strong", "", visible(after)),
        explain ? " (" + label(added) + ")" : "",
      );
      parent.append(row);
    }
  }
  function render() {
    const { image, history, result, region: r } = doc;
    const { text, start, end } = history.value;
    const active = !!(image || doc.manual || text), hasSelection = start < end;
    empty.hidden = active;
    ctx.toolbar.hidden = !active && !previous && !kept.length;
    if (!active && notice.parentNode !== empty) empty.prepend(notice);
    if (active && notice.parentNode !== right.body) right.body.prepend(notice);
    const layoutText = t(doc.merge ? "Merge" : "Lines");
    layout.textContent = layoutText;
    const title = compact ? t("Editable") : t("LayoutTitle", { layout: layoutText });
    right.header.querySelector(".pane-title").textContent = title;
    right.element.setAttribute("aria-label", title);
    left.element.hidden = splitter.hidden = !image;
    right.element.hidden = !active;

    clearBox.hidden = !r;
    scope.element.hidden = language.hidden = !image;
    mode.element.hidden = !active;
    language.value = doc.language;
    scope.set(r ? "local" : "full");
    mode.set(doc.merge ? "merge" : "lines");
    region.refresh();
    if (image) {
      const size = image.width + " × " + image.height + " px";
      left.detail.textContent = !compact && r && result && !stale()
        ? t("RegionLines", { n: result.lines.length })
        : size;
      left.detail.classList.toggle("s21-count", compact);
      left.header.querySelector(".pane-title").textContent = compact && image.merged && image.label
        ? t("Original") + " · " + image.label
        : t("Original");
      source.textContent = [image.merged ? "✓ " + t("Merged") : t("Imported"), size, image.label]
        .filter(
          Boolean,
        ).join(" · ");
    } else source.textContent = t("Manual");
    if (active && source.parentNode !== ctx.origin) ctx.origin.replaceChildren(source, replace);
    const reselectParent = image && !compact ? ctx.origin : imageFoot;
    if (reselect.parentNode !== reselectParent) reselectParent.append(reselect);
    reselect.classList.toggle("btn-ghost", !compact);
    reselect.classList.toggle("btn-sm", !compact);
    if (!active) ctx.origin.replaceChildren();
    const outdated = stale(), blocked = outdated && !doc.retained;
    const old = doc.recognizedRegion;
    const origin = outdated
      ? [
        t(doc.retained ? "Using" : "Previous"),
        t(doc.recognizedLanguage),
        old ? old.x + ", " + old.y + " · " + old.width + " × " + old.height + " px" : t("Full"),
      ].join(" · ")
      : "";
    let breaks = 0;
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) breaks++;
    const stats = t("Count", { lines: text ? breaks + 1 : 0, n: lengthOf(text) });
    count.textContent = stats;
    const diff = correctionList();
    highlight.replaceChildren();
    if (!composing && text.length <= 100000 && (hasSelection || diff?.length)) {
      let cursor = 0;
      for (const { from, to } of hasSelection ? [{ from: start, to: end }] : diff) {
        const mark = node(
          "mark",
          hasSelection ? "s21-range" : from === to ? "s21-deleted" : "s21-change",
          text.slice(from, to),
        );
        highlight.append(text.slice(cursor, from), mark);
        cursor = to;
      }
      highlight.append(text.slice(cursor) + "\n");
      align();
    }
    showChanges(delta, diff);
    const undoParent = compact && hasSelection ? selected : changes;
    if (undo.parentNode !== undoParent) undoParent.append(undo, redo);
    changes.hidden = !history.canUndo && !history.canRedo && !history.dirty ||
      !delta.hasChildNodes() && undoParent === selected;
    undo.disabled = !history.canUndo;
    redo.hidden = !history.canRedo;
    selected.hidden = !hasSelection;
    clear.hidden = !hasSelection;
    textFoot.hidden = !compact;
    summary.textContent = hasSelection
      ? t("SelectionCount", { n: lengthOf(text.slice(start, end)) }) +
        (compact ? "" : " · " + excerpt(text.slice(start, end), 80))
      : "";
    preview.hidden = !doc.merge;
    previewBody.textContent = doc.merge ? value(true) : "";
    original.hidden = !result;
    raw.textContent = result?.text ?? "";
    if (result) {
      confidence.textContent = t("Raw", { n: Math.round(result.confidence * 100) }) +
        (result.lines.some((line) => line.symbols.some((s) => s.confidence < .6))
          ? " · " + t("Review")
          : "");
    }
    tip.textContent = outdated
      ? origin
      : hasSelection
      ? t("SelectionScope")
      : stats + " · " + t("Tip", { n: breaks });
    if (text.length > 100000 && diff?.length) {
      tip.textContent += " · " + t("LimitedDiff");
    }
    const currentOutput = value();
    const can = !!currentOutput && !job && !composing && !blocked;
    save.disabled =
      copy.disabled =
      all.disabled =
      markdown.disabled =
      batch.disabled =
        !can;
    all.hidden = !hasSelection;
    copy.textContent = t(hasSelection ? "CopySelection" : "Copy", { n: lengthOf(currentOutput) });
    markdown.hidden = !ctx.canHandoff("markdown.edit");
    batch.hidden = !ctx.canHandoff("text.batch");
    outputs.hidden = save.hidden = !active;
    batch.hidden ||= !active;
    run.hidden = !image || !!job;
    run.disabled = !image || !!job || composing;
    const stopped = !job && reason === "Stopped";
    const runParent = stopped && image ? resumeRow : ctx.toolbar;
    if (run.parentNode !== runParent) {
      if (runParent === resumeRow) resume.before(run);
      else ctx.toolbar.append(run);
    }
    run.classList.toggle("btn-primary", !result && !stopped);
    run.classList.toggle("btn-ghost", !!result && !stopped);
    run.textContent = t(result || stopped ? "Again" : "Run");
    stop.hidden = !job;
    swap.hidden = !previous;
    saved.hidden = !kept.length;
    swap.disabled = saved.disabled = !!job;
    close.hidden = !active;
    close.disabled = !!job || composing;
    saved.textContent = t("Saved") + " (" + kept.length + ")";
    backup.hidden = !outdated || !!job || !text;
    notice.hidden = !reason && !job && !blocked;
    notice.classList.toggle("s21-running", !!job);
    writing.classList.toggle("s21-stopped", stopped);
    resumeRow.hidden = !stopped && !blocked && backup.hidden;
    retained.textContent = stopped && image && r ? t("StoppedImage") : "";
    if (!job) {
      phase.textContent = [reason ? t(reason) : "", blocked ? origin : ""].filter(Boolean).join(
        " · ",
      );
      meter.hidden = true;
    }
    manualRetry.hidden = !active || !reason || reason === "Stopped" || !!job;
    resume.hidden = (reason !== "Stopped" && !blocked) || !!job;
    resume.textContent = t(blocked ? "UseDraft" : "Continue");
    const complete = result && text && !outdated && !reason && !job && !composing;
    const status = complete
      ? (history.dirty ? "✓ " + t("Finished") : t("Recognized")) +
        (compact ? "" : " · " + stats)
      : text
      ? stats
      : image
      ? t("Ready")
      : t("Local");
    ctx.stats(complete && !compact ? t("Sync") : "");
    ctx.status(
      job ? phase.textContent : reason ? t(reason) : outdated ? origin : status,
      {
        ok: !!text && !reason && !outdated && !job && !composing,
        warning: !!outdated || reason === "Stopped",
        error: !!reason && reason !== "Stopped",
      },
    );
  }
  function cancel() {
    job?.cancel();
    job = null;
  }
  function install(next, keep = false) {
    cancel();
    // 同一张图首次得到文字时没有可被覆盖的文稿，保留真正的上一次换图撤销点。
    if (keep) kept.push(doc);
    else if (
      next.image !== doc.image || doc.result || doc.history.value.text || doc.history.dirty
    ) {
      if (previous?.history.dirty) kept.push(previous);
      else if (
        previous?.image && previous.image !== doc.image &&
        !kept.some((d) => d.image === previous.image)
      ) previous.image.close();
      previous = doc.image || doc.manual || doc.history.value.text ? doc : null;
    }
    doc = next;
    reason = "";
    changed();
    restore();
    render();
  }
  function exchange(retained = false) {
    if (job || composing || !current()) return;
    if (retained) {
      const other = kept.pop();
      if (!other) return;
      kept.unshift(doc);
      doc = other;
    } else if (previous) [doc, previous] = [previous, doc];
    reason = "";
    changed();
    restore();
    render();
  }
  async function closeDraft() {
    if (!current() || job || composing) return;
    const before = ctx.revision();
    const yes = await choose({
      title: t("Close"),
      message: t("CloseHint"),
      signal: ctx.signal,
      download: doc.history.value.text ? () => download(true) : undefined,
      options: [{ value: true, text: t("Close"), variant: "danger" }],
    });
    if (!yes || !current() || !ctx.current(before)) return;
    const image = doc.image;
    if (previous) {
      doc = previous;
      previous = null;
    } else doc = kept.pop() ?? draft();
    if (image && image !== doc.image && !kept.some((d) => d.image === image)) image.close();
    reason = "";
    changed();
    restore();
    render();
    (doc.image || doc.manual ? editor : manual).focus();
  }
  async function protect(replacing) {
    if (!doc.history.dirty) return "replace";
    const text = doc.history.value.text;
    const diff = correctionList();
    return await choose({
      title: t(replacing ? "GuardImage" : "GuardRun"),
      message: t("Protect"),
      className: "s21-guard",
      signal: ctx.signal,
      download: () => download(true),
      options: [{ value: "keep", text: t("Keep"), primary: true }, {
        value: "replace",
        text: t("Replace"),
        variant: "danger-outline",
      }],
      content(detail, _finish, controls) {
        controls.firstChild.id = "s21-cancel";
        for (const b of controls.querySelectorAll("[data-choice]")) {
          b.id = "s21-" + b.dataset.choice;
        }
        showChanges(detail, diff);
        detail.append(
          node("pre", "", excerpt(text, 300)),
          button(t("All"), () => ctx.copy(text), { small: true }),
        );
      },
    });
  }
  function failure(error) {
    return ({
      LIMIT_EXCEEDED: "Limit",
      TIMEOUT: "Timeout",
      CANCELLED: "Stopped",
      OCR_UNAVAILABLE: "Unavailable",
      OCR_FAILED: "Failed",
      IMAGE_LOCK_UNAVAILABLE: "Lock",
      IMAGE_UNAVAILABLE: "Invalid",
      INVALID_INPUT: "Invalid",
      ANIMATED_IMAGE: "Animated",
      UNSUPPORTED_TYPE: "Formats",
      STALE_RESULT: "Previous",
    })[error?.code] ?? "Failed";
  }
  function progress(task, { stage, percent }) {
    if (job !== task || !task.current()) return;
    phase.textContent = t(stage) + (Number.isFinite(percent) ? " · " + percent + "%" : "");
    ctx.status(phase.textContent);
    meter.hidden = false;
    meter.max = 100;
    meter.setAttribute("aria-label", t(stage));
    if (Number.isFinite(percent)) meter.value = percent;
    else meter.removeAttribute("value");
  }
  async function execute(blob) {
    if (!current() || composing || (!blob && !doc.image)) return;
    sync();
    const before = ctx.revision();
    const choice = await protect(!!blob);
    if (!choice || !current() || !ctx.current(before) || !aligned()) return;
    incoming.cancel();
    const task = job = ctx.startJob();
    reason = "";
    phase.textContent = t("preparing");
    render();
    progress(task, { stage: "preparing" });
    if (!blob) stop.focus();
    let image;
    try {
      if (blob) {
        image = await runImageTask((signal) => decodeImage(blob, { signal }), {
          signal: task.signal,
        });
        if (!task.current() || task !== job || !aligned()) return;
        install(draft(image), choice === "keep");
        image = null;
        run.focus();
      } else {
        const { image: source, region, language } = doc;
        const result = await runImageTask(async (signal) => {
          const area = ocrRegion(source.canvas, region ?? undefined);
          try {
            return await engine.recognize(area.imageData, {
              signal,
              language,
              onProgress: (info) => progress(task, info),
            });
          } finally {
            area.close();
          }
        }, { signal: task.signal });
        if (!task.current() || task !== job || !aligned()) return;
        if (!result.text.trim()) {
          reason = "Empty";
          return;
        }
        install(draft(source, region, result, language), choice === "keep");
        editor.focus();
      }
    } catch (error) {
      if (task === job && current()) reason = failure(error);
    } finally {
      image?.close();
      if (job === task) {
        cancel();
        if (current()) render();
      }
    }
  }
  async function paste() {
    const version = ctx.revision();
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((type) => file.accept.split(",").includes(type));
        if (!type) continue;
        const blob = await item.getType(type);
        if (current() && ctx.current(version)) await execute(blob);
        return;
      }
    } catch { /* 读取受限时保留原稿，提示用户直接粘贴。 */ }
    if (current() && ctx.current(version)) ctx.status(t("PasteHelp"), { warning: true });
  }
  file.onchange = () => {
    const blob = file.files[0];
    file.value = "";
    if (blob) execute(blob);
  };
  function receiveFile(e) {
    if (!current() || document.querySelector("dialog[open]")) return;
    const files = (e.clipboardData ?? e.dataTransfer)?.files;
    if (e.type === "drop" || files?.length) e.preventDefault();
    if (files?.length === 1) execute(files[0]);
    else if (files?.length) ctx.status(t("One"), { error: true });
  }
  ctx.root.ondragover = (e) => e.preventDefault();
  ctx.root.ondrop = receiveFile;
  document.addEventListener("paste", receiveFile);
  function suspend() {
    incoming.cancel();
    if (job) {
      cancel();
      reason = "Stopped";
      render();
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    document.removeEventListener("paste", receiveFile);
    resize?.disconnect();
    media?.removeEventListener("change", resizeLayout);
    ctx.signal.removeEventListener("abort", dispose);
    cancel();
    incoming.cancel();
    engine.dispose();
    for (const image of new Set([doc, previous, ...kept].map((d) => d?.image))) image?.close();
    kept.length = 0;
    previous = null;
    doc = draft();
    cachedText = cachedResult = cachedDiff = null;
    editor.value = "";
    raw.textContent =
      previewBody.textContent =
      highlight.textContent =
      delta.textContent =
      summary.textContent =
        "";
    region.refresh();
    ctx.root.ondrop = ctx.root.ondragover = null;
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  render();
  return {
    inspectInput,
    prepareInput: incoming.prepareInput,
    acceptInput: incoming.acceptInput,
    get busy() {
      return !!job || composing;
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
    download: () => download(true),
    suspend,
    resume: render,
    dispose,
  };
}
