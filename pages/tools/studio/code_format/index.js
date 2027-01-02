// SPDX-License-Identifier: GPL-3.0-or-later
import { generatePython } from "./python.js";
import { checkTarget, createDraft } from "./draft.js";
import { prepareTransfer } from "../shared/handoff/slice.js";
import { byteLength, LIMITS } from "../shared/limits.js";
import { addedParameter, indentPicker } from "./options.js";
import { editor, split } from "./editor.js";

const names = { javascript: "JavaScript", css: "CSS", java: "Java", xml: "XML", sql: "SQL" };
const suffix = (kind) => ({ javascript: "js", python: "py" })[kind] || kind || "txt";
const count = (text) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};
export function mount(ctx) {
  const { node, button } = ctx;
  const t = (key, values) => ctx.t("studio02" + key, values);
  const history = createDraft();
  let timer,
    deadline,
    worker,
    serial = 0,
    revision = 0,
    selectionRevision = 0,
    disposed = false,
    paused = false;
  let composing = false,
    valid = null,
    request = null,
    pythonEdited = false,
    filename = "",
    origin = "",
    readId = 0;
  const alive = () => !disposed && !paused && ctx.isCurrent() && !ctx.signal.aborted;
  const source = ctx.panel(t("Source"), { subtitle: t("Compare") });
  const result = ctx.panel(t("Result"), { result: true });
  const left = editor(ctx, source, true, t("Source")),
    right = editor(ctx, result, false, t("Result"));
  const input = left.area;
  input.placeholder = t("Placeholder");
  split(ctx, source, result);
  ctx.localNote.textContent = t("Local");
  const control = (id, key, fn, variant = "ghost") =>
    button(t(key), fn, { small: true, id: "s02-" + id, variant });
  const label = (key) => node("span", "ctrl-label", t(key));
  function toggle(id, key, initial, onchange) {
    const el = node("input");
    el.type = "checkbox";
    el.checked = initial;
    el.id = "s02-" + id;
    const box = node("label", "s02-toggle");
    box.append(t(key), el);
    el.onchange = onchange;
    return { el, box };
  }
  const badge = node("span", "tag tag-ok");
  const languages = ctx.segments(
    t("Language"),
    [["auto", t("Auto")], ...Object.entries(names)],
    "auto",
    () => {
      if (request || pythonEdited) {
        languages.set("auto");
        return;
      }
      update("options");
    },
  );
  languages.element.id = "s02-language";
  const indent = ctx.select(
    t("Indent"),
    [...["2", "4", "8"].map((n) => [n, t("Spaces", { n })]), ["tab", "Tab"]],
    "4",
    () => update("options"),
  );
  indent.id = "s02-indent";
  const casing = ctx.segments(
    t("Case"),
    [["upper", t("Upper")], ["lower", t("Lower")], ["keep", t("Keep")]],
    "upper",
    () => update("options"),
  );
  casing.element.id = "s02-case";
  const terminate = toggle("terminate", "Terminate", false, () => update("options"));
  const sql = node("div", "s02-sql");
  sql.append(casing.element, node("span", "tag", "MySQL"), terminate.box);
  const auto = toggle("auto", "Automatic", true, () => {
    if (auto.el.checked && !valid) run();
    else if (!auto.el.checked) clearTimeout(timer);
  });
  const go = button(t("Format"), () => run(), { primary: true, id: "s02-format" });
  const stop = control("stop", "Stop", () => {
    cancel();
    fail({ error: "Stopped" });
  }, "danger-outline");
  const wrap = control("wrap", "Wrap", () => setWrap(!wrapped), "soft");
  const scroll = control("scroll", "Scroll", () => setWrap(false), "");
  const modes = node("div", "s02-modes");
  const copyAll = button(t("CopyAll"), async () => {
    const version = revision;
    if (input.value && !await ctx.copy(input.value) && alive() && version === revision) {
      input.focus();
      input.select();
      ctx.status(t("CopyFailed"), { error: true });
    }
  }, { small: true, primary: true, id: "s02-copy-all" });
  copyAll.title = t("Source");
  copyAll.setAttribute("aria-label", t("CopyAll") + " · " + t("Source"));
  modes.append(wrap, scroll);
  let wrapped = true;
  function syncModes() {
    const wide = left.longLine || right.longLine || !wrapped || left.lines > 4096;
    modes.classList.toggle("seg", wide);
    scroll.hidden = !wide;
    copyAll.hidden = !wide || !input.value;
    for (const [el, active] of [[wrap, wrapped], [scroll, !wrapped]]) {
      el.setAttribute("aria-pressed", String(active));
      el.classList.toggle("active", wide && active);
      el.classList.toggle("seg-item", wide);
      el.classList.toggle("btn", !wide);
      el.classList.toggle("btn-sm", !wide);
    }
    wrap.classList.toggle("btn-soft", !wide && wrapped);
    wrap.textContent = (!wide && wrapped ? "✓ " : "") + t("Wrap");
  }
  function setWrap(value) {
    wrapped = value;
    syncModes();
    for (const side of [left, right]) side.setWrap(value);
  }
  function checkWrap() {
    wrap.disabled = !left.canWrap || !right.canWrap;
    wrap.title = wrap.disabled ? t("Horizontal") : "";
    if (wrap.disabled && wrapped) setWrap(false);
    syncModes();
  }
  setWrap(true);
  const group = node("div", "s02-run");
  group.append(auto.box, stop, go);
  ctx.toolbar.append(
    label("Language"),
    languages.element,
    badge,
    node("span", "v-div"),
    label("Indent"),
    indentPicker(ctx, indent),
    modes,
    copyAll,
    sql,
    group,
  );
  const hint = node("span"), message = node("span", "s02-note");
  ctx.origin.classList.add("s02-origin");
  const size = node("span", "tag tag-info s02-size");
  ctx.origin.append(hint, size, message);
  const added = node("span", "tag tag-info s02-added");
  const updated = node("span", "tag tag-ok s02-updated", t("Updated"));
  source.detail.after(added);
  result.detail.after(updated);
  let previousJava = "", hasOutput = false, edited = false;
  function showHint(language) {
    hint.textContent = filename ||
      (origin
        ? t(origin)
        : language === "java" || (!input.value && language === "auto")
        ? t("Hint")
        : t("Compare"));
  }
  const alert = node("div", "s02-alert");
  alert.setAttribute("role", "status");
  result.element.insertBefore(alert, result.body);
  const copy = control("copy", "Copy", async () => {
    const snapshot = valid;
    if (snapshot && !await ctx.copy(snapshot.output) && valid === snapshot && alive()) {
      const range = document.createRange();
      range.selectNodeContents(right.area);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      ctx.status(t("CopyFailed"), { error: true });
    }
  }, "soft");
  const download = control("download", "Download", () => {
    if (valid) save(valid.output, "formatted." + suffix(valid.language));
  }, "");
  result.actions.append(copy, download);
  function save(text, name) {
    try {
      if (ctx.download(text, name)) return true;
    } catch { /* 统一提示可重试。 */ }
    ctx.toast(t("DownloadFailed"), true);
    return false;
  }
  function draft() {
    return save(
      input.value,
      "source." + suffix(valid?.language || (languages.value === "auto" ? "txt" : languages.value)),
    );
  }
  async function protect(key, name = "") {
    return !input.value ||
      await ctx.guard({
        title: t(key),
        message: t("Replace", { name }),
        confirm: t(key),
        download: draft,
      });
  }
  const file = node("input");
  file.type = "file";
  file.hidden = true;
  file.onchange = async () => {
    const selected = file.files[0];
    file.value = "";
    if (!selected) return;
    const id = ++readId, version = revision;
    try {
      const { text } = await ctx.readText(selected);
      if (!alive() || id !== readId || version !== revision) return;
      if (
        !await protect("Import", selected.name) || !alive() || id !== readId || version !== revision
      ) return;
      replace(text, "", selected.name);
    } catch {
      if (alive() && id === readId) ctx.toast(t("ReadFailed"), true);
    }
  };
  async function paste() {
    selection();
    const version = revision, id = ++readId, selected = selectionRevision;
    const start = input.selectionStart, end = input.selectionEnd;
    const unchanged = () =>
      alive() && version === revision && id === readId && selected === selectionRevision &&
      input.selectionStart === start && input.selectionEnd === end && !composing;
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !unchanged()) return;
      if (start !== end && !await protect("Paste")) return;
      if (!unchanged()) return;
      const value = text.replace(/\r\n?/g, "\n");
      apply(input.value.slice(0, start) + value + input.value.slice(end), start + value.length);
    } catch {
      if (alive()) {
        input.focus();
        ctx.toast(t("ManualPaste"), true);
      }
    }
  }
  function move(redo) {
    if (composing) return;
    const value = redo ? history.redo() : history.undo();
    if (value) {
      input.value = value.text;
      input.setSelectionRange(value.start, value.end);
      origin = filename = "";
      request = null;
      pythonEdited = value.controlled;
      update();
    }
  }
  const undo = control("undo", "Undo", () => move(false)),
    redo = control("redo", "Redo", () => move(true));
  const clear = control("clear", "Clear", async () => {
    const version = revision;
    if (
      (input.value || pythonEdited) && await protect("Clear") && alive() && version === revision
    ) replace("");
  });
  const more = node("details", "s02-more");
  const summary = node("summary", "btn btn-sm btn-ghost", t("More"));
  more.append(
    summary,
    control("import", "Import", () => file.click()),
    control("draft", "Draft", draft),
    undo,
    redo,
  );
  more.addEventListener("click", (e) => {
    if (e.target.closest("button")) more.open = false;
  });
  more.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      more.open = false;
      summary.focus();
    }
  });
  source.actions.append(file, more, control("paste", "Paste", paste), clear);
  function record(text, start, end = start, merge = false) {
    history.push({ text, start, end }, merge);
  }
  function apply(text, pos) {
    try {
      record(text, pos);
      input.value = text;
      input.setSelectionRange(pos, pos);
      update();
    } catch {
      ctx.toast(t("Limit"), true);
    }
  }
  function replace(text, from = "", name = "", lang = "auto", python = null) {
    text = text.replace(/\r\n?/g, "\n");
    history.setSelection(input.selectionStart, input.selectionEnd);
    history.push({ text, start: text.length, end: text.length }, false, !!python);
    request = python;
    pythonEdited = false;
    filename = name;
    origin = from;
    languages.set(lang);
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    input.scrollTop = input.scrollLeft = 0;
    update("input", true);
  }
  function selection() {
    if (history.value.start === input.selectionStart && history.value.end === input.selectionEnd) {
      return;
    }
    history.setSelection(input.selectionStart, input.selectionEnd);
    selectionRevision++;
    ctx.changed("selection");
  }
  input.addEventListener("select", selection);
  input.addEventListener("selectionchange", selection);
  input.addEventListener("beforeinput", (e) => {
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      e.preventDefault();
      move(e.inputType === "historyRedo");
    } else selection();
  });
  input.addEventListener("compositionstart", () => {
    composing = true;
    cancel();
    invalidate();
  });
  input.addEventListener("compositionend", () => {
    composing = false;
    edit(false);
  });
  function edit(merge) {
    try {
      record(input.value, input.selectionStart, input.selectionEnd, merge);
    } catch {
      const old = history.value;
      input.value = old.text;
      input.setSelectionRange(old.start, old.end);
      ctx.toast(t("Limit"), true);
      return;
    }
    update();
  }
  input.oninput = (e) => {
    if (!composing) edit(["insertText", "deleteContentBackward"].includes(e.inputType));
  };
  ctx.root.addEventListener("keydown", (e) => {
    if (composing || e.isComposing || !(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === "enter") {
      e.preventDefault();
      run();
    } else if (key === "z" || key === "y") {
      e.preventDefault();
      move(key === "y" || e.shiftKey);
    } else if (key === "s") {
      e.preventDefault();
      draft();
    }
  });
  function cancel() {
    serial++;
    clearTimeout(timer);
    clearTimeout(deadline);
    worker?.terminate();
    worker = null;
    stop.hidden = true;
    go.disabled = false;
    right.area.removeAttribute("aria-busy");
  }
  function stats() {
    ctx.stats(
      t("Source") + " " + t("Counts", { lines: left.lines, n: count(input.value) }),
      valid ? t("Result") + " " + t("Counts", { lines: right.lines, n: count(valid.output) }) : "",
    );
  }
  function invalidate() {
    ctx.clearToast?.();
    updated.hidden = true;
    valid = null;
    copy.disabled = download.disabled = true;
    copy.textContent = t("Copy");
    download.textContent = t("Download");
    alert.replaceChildren();
    const stale = hasOutput && !!input.value;
    result.detail.classList.toggle("tag", stale);
    result.detail.classList.toggle("tag-warn", stale);
    right.area.inert = stale;
    right.area.classList.toggle("s02-stale", stale);
    result.detail.textContent = stale ? t("Stale") : "";
    go.textContent = t(stale ? "Again" : "Format");
    go.disabled = !input.value.trim() || composing;
    badge.hidden = true;
  }
  function update(type = "input", received = false) {
    cancel();
    revision++;
    ctx.changed(type);
    ctx.setDirty(history.dirty);
    if (type === "input" && !received && request) {
      pythonEdited = true;
      request = null;
    }
    invalidate();
    for (const item of languages.buttons.values()) item.disabled = !!request || pythonEdited;
    left.paint(input.value);
    if (!input.value) {
      right.paint("");
      hasOutput = false;
      previousJava = "";
    }
    edited = hasOutput && (edited || type === "input");
    source.detail.textContent = t(edited ? "Edited" : "Compare");
    const name = edited && previousJava && ["auto", "java"].includes(languages.value)
      ? addedParameter(previousJava, input.value)
      : "";
    added.hidden = !name;
    added.textContent = name ? t("AddedParameter", { name }) : "";
    checkWrap();
    stats();
    sql.hidden = languages.value !== "sql";
    undo.disabled = !history.canUndo;
    redo.disabled = !history.canRedo;
    clear.disabled = !input.value && !pythonEdited;
    showHint(languages.value);
    message.textContent = t("OnlyCode");
    const large = byteLength(input.value) > LIMITS.manualBytes || left.lines > 4096;
    const enteringLarge = large && !auto.el.disabled;
    auto.el.disabled = large;
    size.hidden = !large;
    if (large) {
      hint.textContent = t("Large");
      size.textContent = t("LargeDetail", {
        lines: left.lines.toLocaleString(document.documentElement.lang || undefined),
        indent: indent.selectedOptions[0].textContent,
      });
      auto.el.checked = false;
      if (enteringLarge && wrapped) setWrap(false);
      message.textContent = "";
    }
    if (!input.value.trim()) {
      go.textContent = t("Format");
      ctx.status(t("Placeholder"));
      return;
    }
    if (pythonEdited) {
      go.disabled = true;
      fail({ error: "PythonOnly" });
      return;
    }
    ctx.status(t(large ? "Large" : "Pending"), { warning: true });
    if (auto.el.checked && !composing && alive()) timer = setTimeout(run, 190);
  }
  function fail(data) {
    right.paint("");
    checkWrap();
    alert.replaceChildren();
    result.detail.textContent = hasOutput ? t("Cleared") : "";
    right.area.inert = false;
    right.area.classList.remove("s02-stale");
    hasOutput = edited = false;
    previousJava = "";
    source.detail.textContent = t("Compare");
    added.hidden = true;
    const msg = t(data.error, data);
    ctx.status(msg, { error: true });
    alert.append(node("span", "", msg));
    if (data.offset != null) {
      alert.append(control("locate", "Locate", () => {
        input.focus();
        input.setSelectionRange(data.offset, data.offset);
        input.scrollTop = Math.max(0, (data.line - 3) * 26);
      }));
    }
    stats();
  }
  function commit(data) {
    if (data.error) {
      fail(data);
      return;
    }
    updated.hidden = !hasOutput || auto.el.checked || auto.el.disabled;
    hasOutput = !!data.output;
    edited = false;
    previousJava = data.method ? input.value.slice(0, 2048) : "";
    added.hidden = true;
    source.detail.textContent = t("Compare");
    result.detail.classList.remove("tag", "tag-warn");
    if (!auto.el.disabled) showHint(data.language);
    valid = data;
    left.paint(input.value, data.source);
    right.paint(data.output, data.result);
    checkWrap();
    right.area.inert = false;
    right.area.classList.remove("s02-stale");
    const lang = data.language === "python" ? t("Python") : names[data.language];
    const description = lang + (data.method ? " · " + t("Method") : "");
    badge.hidden = false;
    badge.textContent = languages.value === "auto"
      ? t("Detected", { lang: description })
      : description;
    sql.hidden = data.language !== "sql";
    result.detail.textContent = lang + " · " + indent.selectedOptions[0].textContent +
      (data.source?.some((s) => s.type === "comment") ? " · " + t("Comments") : "");
    copy.disabled = download.disabled = false;
    copy.textContent = t("CopyCount", { n: count(data.output) });
    download.textContent = t("Download") + " ." + suffix(data.language);
    go.textContent = t("Format");
    alert.replaceChildren();
    if (data.uncertain) {
      const other = data.alternative;
      const sample = Array.from(input.value.slice(0, 128).trim().replace(/\s+/g, " "));
      const snippet = sample.slice(0, 50).join("") +
        (sample.length > 50 || input.value.length > 128 ? "…" : "");
      const detail = node(
        "div",
        "s02-uncertain",
        t("Alternatives", {
          snippet,
          first: lang,
          second: names[other],
        }),
      );
      const choose = (kind) => {
        languages.set(kind);
        languages.buttons.get(kind).focus();
        update("options");
        run();
      };
      const choices = node("div", "s02-choices");
      const picker = ctx.select(
        t("OtherLanguage"),
        [
          ["", t("OtherLanguage")],
          ...Object.entries(names).filter(([id]) => id !== other && id !== data.language),
        ],
        "",
        choose,
      );
      picker.id = "s02-other";
      picker.options[0].disabled = true;
      choices.append(
        button(t("SwitchTo", { lang: names[other] }), () => choose(other), {
          small: true,
          primary: true,
        }),
        button(t("KeepLanguage", { lang }), () => choose(data.language), { small: true }),
        picker,
      );
      detail.append(choices);
      alert.append(detail, node("div", "s02-lock", t("ManualChoice")));
    }
    stats();
    ctx.status(t("Done", { lang: description }), { ok: true });
  }
  async function run() {
    if (!alive() || !input.value.trim() || composing) return;
    cancel();
    invalidate();
    if (pythonEdited) {
      go.disabled = true;
      fail({ error: "PythonOnly" });
      return;
    }
    const current = serial;
    if (
      byteLength(input.value) > LIMITS.confirmBytes &&
      !await ctx.guard({ title: t("Format"), message: t("Confirm"), confirm: t("Format") })
    ) return;
    if (!alive() || serial !== current) return;
    go.disabled = true;
    stop.hidden = false;
    right.area.setAttribute("aria-busy", "true");
    ctx.status(t("Busy"));
    const finish = (data) => {
      if (serial !== current || !alive()) return;
      cancel();
      commit(data);
    };
    try {
      worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      deadline = setTimeout(() => finish({ error: "Timeout" }), LIMITS.parseMs);
      worker.onmessage = (e) => finish(e.data);
      worker.onerror = worker.onmessageerror = () => finish({ error: "Failed" });
      worker.postMessage({
        text: input.value,
        request,
        options: {
          language: languages.value,
          filename,
          indent: indent.value,
          mode: casing.value,
          terminate: terminate.el.checked,
        },
      });
    } catch {
      finish({ error: "Failed" });
    }
  }
  function dispose() {
    disposed = true;
    cancel();
    left.dispose();
    right.dispose();
    request = null;
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  update();
  return {
    get revision() {
      return revision;
    },
    get selectionRevision() {
      return selectionRevision;
    },
    get dirty() {
      return history.dirty;
    },
    inspectInput() {
      return {
        occupied: !!input.value,
        dirty: history.dirty,
        revision,
        selectionRevision,
        title: filename || t("Source"),
        modes: [],
        lines: left.lines,
        chars: count(input.value),
        start: input.selectionStart,
        end: input.selectionEnd,
      };
    },
    acceptInput(slice, options = {}) {
      const reject = (code) => ({ ok: false, code });
      if (!alive() || composing) return reject("TARGET_CHANGED");
      selection();
      const refusal = checkTarget(
        { revision, selectionRevision, occupied: !!input.value },
        options,
      );
      if (refusal) return reject(refusal);
      if (!slice?.text || typeof slice.text !== "string") return reject("UNSUPPORTED_TYPE");
      if (input.value && slice.sourceTool === "selection") return reject("TARGET_DIRTY");
      try {
        if (slice.sourceTool === "selection" && slice.kind === "text") {
          replace(slice.text, "Selection");
        } else {
          const item = prepareTransfer(slice.sourceTool, "code.format", slice);
          const lang = item.language === "mysql" ? "sql" : item.language;
          if (lang === "python" && generatePython(item.request) !== item.text) {
            return reject("REVIEW_REQUIRED");
          }
          replace(
            item.text,
            lang === "sql" ? item.sourceTool === "text.batch" ? "Batch" : "Restore" : "Curl",
            "",
            lang === "python" ? "auto" : lang,
            lang === "python" ? item.request : null,
          );
        }
        return true;
      } catch (e) {
        return reject(e.code || (e instanceof RangeError ? "LIMIT_EXCEEDED" : "UNSUPPORTED_TYPE"));
      }
    },
    download: draft,
    suspend() {
      paused = true;
      readId++;
      cancel();
    },
    resume() {
      paused = false;
      if (!valid && auto.el.checked) run();
    },
    dispose,
  };
}
