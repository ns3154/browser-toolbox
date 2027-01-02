// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { LIMITS } from "../shared/limits.js";
import { jsonBudget } from "../shared/data/index.js";
import { archive, generate, version } from "./generate.js";
import { codeView, reviewTable } from "./view.js";

export function mount(ctx) {
  const { node, button, select, segments } = ctx;
  const t = (key, values) => ctx.t("studio08" + key, values);
  const btn = (id, key, run, extra = {}) =>
    button(t(key), run, { id: "s08-" + id, small: true, ...extra });
  const history = createHistory({ text: "" }), edits = new Map(), received = new Set();
  let abortValidation,
    model,
    result,
    worker,
    timer,
    deadline,
    composing = false,
    disposed = false,
    paused = false,
    review = false,
    allFields = false;
  let rowLimit = 60;
  let revision = 0,
    selectionRevision = 0,
    selection = "0-0-",
    active = 0,
    lang = "java",
    issue,
    request = 0;
  const options = { java: true, kt: true, ts: false };
  const source = node("textarea", "s08-source"), overlay = node("div", "code-area s08-overlay");
  source.wrap = "off";
  source.spellcheck = false;
  source.autocomplete = "off";
  source.placeholder = t("Paste");
  source.setAttribute("aria-label", t("Samples"));
  overlay.setAttribute("aria-hidden", "true");
  const left = node("section", "s08-left"), right = node("section", "s08-right");
  const editor = node("div", "s08-editor"),
    leftHead = node("div", "pane-head"),
    rightHead = node("div", "pane-head white");
  const warning = node("div", "s08-warning"),
    code = node("div", "code-area out s08-code"),
    fileList = node("div", "s08-files");
  code.tabIndex = 0;
  code.setAttribute("aria-label", t("Preview"));
  const card = node("section", "s08-card"), tools = node("div", "pane-actions");
  const run = btn("run", "Run", () => start(true)),
    stop = btn("stop", "Stop", () => {
      cancel();
      ctx.status(t("Stopped"), { warning: true });
    });
  const undo = btn("undo", "Undo", () => move(false)), redo = btn("redo", "Redo", () => move(true));
  const clear = btn("clear", "Clear", async () => {
    const v = revision;
    if (
      await ctx.guard({
        title: t("Clear"),
        message: t("Replace"),
        confirm: t("Clear"),
        download,
      }) && v === revision && ctx.isCurrent()
    ) write("");
  });
  const save = btn("save", "Source", download);
  const reviewBtn = btn("review", "Review", () => toggle(true), { variant: "soft" });
  const back = btn("back", "Back", () => toggle(false));
  const current = btn("download", "Files", () => output("file"), { small: false }),
    zip = btn("zip", "Zip", () => output("zip"), { primary: true, small: false });
  const copy = btn("copy", "Copy", () => output("copy"), { variant: "soft" }),
    all = btn("all", "All", () => output("all"));
  const language = segments(
    t("Language"),
    [["java", t("Java")], ["ts", t("Ts")], ["kt", t("Kt")]],
    lang,
    (value) => {
      lang = value;
      naming.value = options[lang] ? "camel" : "raw";
      annotation.hidden = lang === "ts";
      access.hidden = lang !== "java";
      change();
    },
  );
  language.element.classList.add("s08-language");
  function field(key, value) {
    const el = node("input", "mono");
    el.autocomplete = "off";
    el.spellcheck = false;
    el.value = value;
    el.id = "s08-" + key.toLowerCase();
    el.setAttribute("aria-label", t(key));
    return el;
  }
  const root = field("Root", "Order"), path = field("Path", "$");
  root.maxLength = 80;
  path.maxLength = 4096;
  root.addEventListener("input", () => change());
  path.addEventListener("input", () => invalidate("options"));
  const layout = select(
    t("Layout"),
    [["multi", t("Multi")], ["single", t("Single")]],
    "multi",
    () => change(),
  );
  const naming = select(t("Naming"), [["camel", t("Camel")], ["raw", t("Raw")]], "camel", (v) => {
    options[lang] = v === "camel";
    change();
  });
  const annotation = select(
    t("Annotation"),
    [["on", "Jackson @JsonProperty"], ["off", t("NoAnnotation")]],
    "on",
    () => change(),
  );
  const access = select(
    t("Methods"),
    [["off", t("Fields")], ["on", t("Methods")]],
    "off",
    () => change(),
  );
  const label = node("label", "s08-label", t("Root"));
  label.append(root);
  const pathLabel = node("label", "s08-label", t("Path"));
  pathLabel.append(path);
  ctx.toolbar.append(
    language.element,
    label,
    layout,
    annotation,
    naming,
    access,
    pathLabel,
    run,
    stop,
    back,
  );
  ctx.actions.append(current, zip);
  tools.append(undo, redo, save, clear);
  leftHead.append(node("strong", "pane-title", t("Samples")), tools);
  editor.append(overlay, source);
  left.append(leftHead, editor);
  right.append(rightHead, warning, fileList, code);
  ctx.board.classList.add("s08-board");
  ctx.board.append(left, card, right);
  stop.hidden = true;
  card.hidden = true;
  back.hidden = true;
  function syncScroll() {
    overlay.scrollTop = source.scrollTop;
    overlay.scrollLeft = source.scrollLeft;
  }
  function paint() {
    const marks = new Set();
    if (source.value.length <= 80000) {
      for (const row of result?.pending.slice(0, 80) ?? []) {
        marks.add(source.value.slice(0, row.offset).split("\n").length);
      }
    }
    const colored = codeView(overlay, source.value, true, marks);
    editor.classList.toggle("s08-colored", colored);
    overlay.hidden = !colored;
    syncScroll();
  }
  function remember() {
    const { selectionStart: a, selectionEnd: b, selectionDirection: d } = source;
    const next = [a, b, a === b ? "" : d].join("-");
    if (next !== selection) {
      selection = next;
      selectionRevision++;
      ctx.changed("selection");
    }
    history.setSelection(a, b, d);
  }
  function controls() {
    undo.disabled = !history.canUndo;
    redo.disabled = !history.canRedo;
    save.disabled = clear.disabled = !history.value.text;
    run.disabled = !history.value.text.trim() || !!worker;
    ctx.setDirty(history.dirty || (history.value.text !== "" && edits.size > 0));
  }
  function cancel() {
    abortValidation?.();
    request++;
    clearTimeout(timer);
    clearTimeout(deadline);
    worker?.terminate();
    worker = null;
    stop.hidden = true;
    controls();
  }
  function hide() {
    result = null;
    code.replaceChildren();
    fileList.replaceChildren();
    rightHead.replaceChildren(node("strong", "pane-title", t("Preview")));
    warning.replaceChildren();
    card.replaceChildren();
    current.disabled =
      zip.disabled =
      copy.disabled =
      all.disabled =
        true;
    current.textContent = t("Download", { file: "" });
    zip.textContent = "ZIP";
    ctx.stats();
  }
  function error(codeName, offset) {
    hide();
    warning.classList.remove("s08-quiet");
    const pathError = codeName === "INVALID_PATH" || codeName === "UNSUPPORTED_PATH";
    issue = offset;
    const labels = {
      DUPLICATE_KEY: "Duplicate",
      INVALID_PATH: "BadPath",
      UNSUPPORTED_PATH: "BadPath",
      OBJECT: "Object",
      LIMIT_EXCEEDED: "Limit",
      DECIMAL_LIMIT: "Decimal",
      NAME: "Name",
      TIMEOUT: "Timeout",
      WORKER: "Worker",
    };
    const prefix = offset == null ? "" : (pathError ? path.value : source.value).slice(0, offset);
    const message = t(labels[codeName] ?? "Invalid") +
      (offset == null ? "" : " · " +
        t("Position", {
          line: prefix.split("\n").length,
          col: offset - prefix.lastIndexOf("\n"),
        }));
    ctx.status(message, { error: true });
    warning.append(node("span", "", message));
    if (offset != null) {
      warning.append(btn("locate", "Locate", () => {
        toggle(false);
        source.focus();
        if (pathError) {
          path.focus();
          path.setSelectionRange(issue, issue + 1);
          return;
        }
        source.setSelectionRange(issue, issue + 1);
        source.scrollTop = Math.max(0, (prefix.split("\n").length - 3) * 21);
      }));
    }
  }
  function invalidate(type = "input") {
    rowLimit = 60;
    cancel();
    revision++;
    ctx.changed(type);
    model = null;
    hide();
    paint();
    controls();
    const text = history.value.text;
    if (!text.trim()) {
      ctx.status(t("Paste"));
      return;
    }
    const manual = jsonBudget(text).manual;
    ctx.status(t(manual ? "Manual" : "Stale"), { warning: true });
    if (!manual && !composing && !paused) timer = setTimeout(() => start(false), 200);
  }
  async function start(explicit) {
    cancel();
    if (disposed || paused || !ctx.isCurrent() || composing) return;
    const text = history.value.text, id = request;
    if (!text.trim()) return;
    if (model) {
      render();
      return;
    }
    const budget = jsonBudget(text);
    if (!explicit && budget.manual) return;
    if (
      budget.confirm &&
      !await ctx.guard({ title: t("Manual"), message: t("Large"), confirm: t("Run") })
    ) return;
    if (request !== id || !ctx.isCurrent()) return;
    try {
      worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      controls();
      stop.hidden = false;
      ctx.status(t("Busy"));
      const finish = (data) => {
        if (request !== id || disposed || paused) return;
        cancel();
        if (!ctx.isCurrent()) return;
        if (data.error) error(data.error.code, data.error.offset);
        else {
          model = data.model;
          render();
        }
      };
      worker.onmessage = (event) => finish(event.data);
      worker.onerror = worker.onmessageerror = () => finish({ error: { code: "WORKER" } });
      deadline = setTimeout(() => finish({ error: { code: "TIMEOUT" } }), LIMITS.parseMs);
      worker.postMessage({ text, path: path.value });
    } catch {
      cancel();
      error("WORKER");
    }
  }
  function change() {
    abortValidation?.();
    revision++;
    ctx.changed("options");
    if (model) render();
    else if (history.value.text) start(false);
  }
  function toggle(value) {
    review = value;
    card.hidden = !value;
    back.hidden = !value;
    left.hidden = value;
    ctx.board.classList.toggle("s08-review", value);
    if (model) render();
    if (value) back.focus();
    else source.focus();
  }
  function update(row, patch, key) {
    if (key === "className" || key === "prop") patch.confirmedProposal = undefined;
    const prior = card.querySelector(".s08-container")?.scrollTop;
    const priorX = card.querySelector(".s08-container")?.scrollLeft;
    edits.set(row.id, {
      ...row.edit,
      ...(patch.confirmed ? { nullable: row.nullable } : {}),
      ...patch,
      version: version(row),
    });
    change();
    const next = [...card.querySelectorAll("tr[data-path]")].find((tr) =>
      tr.dataset.path === row.id
    );
    next?.querySelector('[data-control="' + key + '"]')?.focus({ preventScroll: true });
    if (next) {
      next.closest(".s08-container").scrollTop = prior ?? 0;
      next.closest(".s08-container").scrollLeft = priorX ?? 0;
    }
  }
  function render() {
    let data;
    try {
      data = generate(model, {
        lang,
        root: root.value,
        camel: options[lang],
        single: layout.value === "single",
        jackson: annotation.value === "on",
        accessors: access.value === "on",
        edits,
        pendingLabel: t("Pending"),
      });
    } catch (e) {
      error(e.message);
      return;
    }
    result = data;
    const { files, rows, pending, mappings, errors } = data;
    const bad = errors.length > 0;
    current.disabled =
      zip.disabled =
      copy.disabled =
      all.disabled =
        bad;
    if (active >= files.length) active = 0;
    const file = files[active], n = files.length;
    current.textContent = t("Download", { file: file.name });
    zip.textContent = t("Zip", { n, ext: lang });
    copy.textContent = t("Copy", { file: file.name });
    all.textContent = t("All", { n });
    const tabs = segments(
      t("Files"),
      files.map((f, i) => [String(i), f.name]),
      String(active),
      (v) => {
        active = Number(v);
        render();
        rightHead.querySelector('[data-value="' + active + '"]')?.focus();
      },
    );
    const actions = node("div", "pane-actions");
    actions.append(copy, all);
    rightHead.replaceChildren(
      review ? node("strong", "pane-title", t("Manifest", { n })) : tabs.element,
      actions,
    );
    fileList.replaceChildren();
    if (review) {
      for (const [i, f] of files.entries()) {
        const item = node("div", "s08-file");
        const open = button(f.name, () => {
          active = i;
          render();
          fileList.children[i].firstChild.focus();
        }, { small: true, variant: "ghost" });
        open.setAttribute("aria-pressed", String(i === active));
        item.append(
          open,
          button(t("One"), () => output("file", i), { small: true, disabled: bad, title: f.name }),
        );
        fileList.append(item);
      }
    }
    codeView(code, file.text.trimEnd());
    code.scrollTop = 0;
    warning.replaceChildren();
    const notes = [];
    if (pending.length && !review) {
      notes.push(
        t("Count", { n: pending.length }) + " " +
          pending.slice(0, 3).map((r) =>
            r.id + " " + r.reasons.map((k) => t(k)).join("/") + " → " + r.type
          ).join(" · "),
      );
    }
    if (bad) notes.push(t("Name") + " " + errors.join(", "));
    if (data.precision && lang === "ts") notes.push(t("Unsafe"));
    if (mappings.length && !data.annotation) {
      notes.push(
        t("Mapping") + " " + mappings.slice(0, 4).map(([a, b]) => a + " → " + b).join(", "),
      );
    }
    if (notes.length) warning.append(node("span", "", notes.join(" · ")));
    if (!review) warning.append(reviewBtn);
    warning.classList.toggle("s08-quiet", !notes.length);
    const unresolved = rows.filter((r) => r.reasons.length).length;
    if (review) {
      const head = node("div", "pane-head white");
      head.append(
        node("strong", "pane-title", t("ReviewTitle", { n: model.count })),
        node("span", "tag tag-warn", t("Original", { n: unresolved, left: pending.length })),
        btn("fields", allFields ? "Issues" : "Every", () => {
          allFields = !allFields;
          rowLimit = 60;
          render();
          card.querySelector("#s08-fields").focus();
        }),
      );
      const summary = node("div", "s08-summary");
      const nullable = rows.filter((r) => r.nullable).map((r) => r.id);
      if (lang === "java") {
        summary.append(node("p", "s08-note", t("References") + " " + nullable.join(", ")));
      }
      const stable = node("div", "s08-stable", t("Structure"));
      for (const r of rows.slice(0, rowLimit)) {
        stable.append(
          node(
            "div",
            "mono",
            r.id + " → " + r.type + " " + r.prop + (r.annotated ? " (@JsonProperty)" : ""),
          ),
        );
      }
      summary.append(stable);
      const scroller = reviewTable(
        ctx,
        t,
        data,
        lang,
        update,
        allFields || !unresolved,
        rowLimit,
        (n) => {
          rowLimit = n;
        },
      );
      scroller.append(summary);
      card.replaceChildren(
        head,
        scroller,
        node(
          "div",
          "s08-note",
          pending.length || bad ? t("Count", { n: pending.length }) : "✓ " + t("Ready"),
        ),
      );
    }
    ctx.status(bad ? t("Name") : t("Viewing", { file: file.name, n }), { error: bad, ok: !bad });
    ctx.stats(data.annotation ? t("Jackson") : "", review ? t("Shared") : t("Hint"));
    controls();
    paint();
  }
  async function output(mode, i = active) {
    const data = result, file = data?.files[i], v = revision;
    if (!file || data.errors.length || !ctx.isCurrent()) return;
    try {
      if (
        data.pending.length &&
        !await ctx.guard({
          title: t("Count", { n: data.pending.length }),
          message: t("Temporary"),
          confirm: t("Proceed"),
        })
      ) return;
      if (v !== revision || result !== data || !ctx.isCurrent()) return;
      const ok = mode === "zip"
        ? ctx.download(archive(data.files), root.value + ".zip", "application/zip")
        : mode === "file"
        ? ctx.download(file.text, file.name)
        : await ctx.copy(mode === "copy" ? file.text : data.all);
      if (!ok && ctx.isCurrent()) ctx.toast(t("Failed"), true);
    } catch {
      ctx.toast(t("Failed"), true);
    }
  }
  function download() {
    return !!history.value.text &&
      ctx.download(history.value.text, "samples.json", "text/plain;charset=utf-8");
  }
  function apply(value) {
    if (!value) return;
    if (source.value !== value.text) source.value = value.text;
    source.setSelectionRange(value.start, value.end, value.direction ?? "none");
    remember();
  }
  function write(text, merge = false, start = text.length, end = start, direction) {
    try {
      jsonBudget(text);
      history.push({ text, start, end, direction }, { merge });
    } catch {
      apply(history.value);
      ctx.toast(t("Limit"), true);
      return false;
    }
    if (merge || composing) remember();
    else apply(history.value);
    invalidate();
    return true;
  }
  function move(forward) {
    const value = forward ? history.redo() : history.undo();
    if (value) {
      apply(value);
      invalidate();
      source.focus();
    }
  }
  source.addEventListener("scroll", syncScroll);
  for (const type of ["select", "selectionchange", "keyup", "pointerup", "beforeinput"]) {
    source.addEventListener(type, () => {
      if (history.value.text === source.value) remember();
    });
  }
  source.addEventListener("compositionstart", () => {
    composing = true;
    cancel();
  });
  source.addEventListener("compositionend", () => {
    composing = false;
    if (source.value === history.value.text) invalidate();
  });
  source.addEventListener(
    "input",
    (event) =>
      write(
        source.value,
        ["insertText", "deleteContentBackward"].includes(event.inputType),
        source.selectionStart,
        source.selectionEnd,
        source.selectionDirection,
      ),
  );
  source.addEventListener("keydown", (event) => {
    if (event.isComposing || !(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === "z" || key === "y") {
      event.preventDefault();
      move(key === "y" || event.shiftKey);
    }
    if (key === "enter") {
      event.preventDefault();
      start(true);
    }
  });
  function validate(slice, o) {
    remember();
    if (
      !slice || !o || !ctx.isCurrent() || disposed || paused || composing || o.signal?.aborted ||
      o.targetRevision !== revision || o.selectionRevision !== selectionRevision
    ) return "TARGET_CHANGED";
    if (typeof o.transferId !== "string" || !o.transferId || received.has(o.transferId)) {
      return "TRANSFER_EXPIRED";
    }
    if (
      o.slot !== "sample" || slice.slot !== "sample" || typeof slice.text !== "string" ||
      !slice.text.trim() || !["append", "replace"].includes(o.mode)
    ) return "UNSUPPORTED_TYPE";
    if (slice.sourceTool === "selection" && slice.kind === "text" && o.mode === "replace") {
      return history.value.text ? "TARGET_DIRTY" : "";
    }
    if (
      slice.range !== undefined &&
      (!Array.isArray(slice.range) || slice.range.length !== 2 ||
        !slice.range.every((x) => Number.isSafeInteger(x) && x >= 0) ||
        slice.range[1] <= slice.range[0])
    ) return "SELECTION_LOST";
    if (slice.sourceTool !== "json.format" || slice.kind !== "json") return "UNSUPPORTED_TYPE";
    if (
      ![slice.sourceRevision, slice.selectionRevision].every((x) =>
        Number.isSafeInteger(x) && x >= 0
      )
    ) return "SOURCE_CHANGED";
    return "";
  }
  const prepared = new WeakMap();
  function checkIncoming(text, incoming, signal) {
    abortValidation?.();
    return new Promise((resolve) => {
      const check = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      const abort = () => finish("CANCELLED");
      const timeout = setTimeout(() => finish("LIMIT_EXCEEDED"), LIMITS.parseMs);
      function finish(code) {
        if (abortValidation !== abort) return;
        clearTimeout(timeout);
        check.terminate();
        signal?.removeEventListener("abort", abort);
        abortValidation = null;
        stop.hidden = !worker;
        controls();
        resolve(code);
      }
      abortValidation = abort;
      stop.hidden = false;
      run.disabled = true;
      signal?.addEventListener("abort", abort, { once: true });
      check.onerror = check.onmessageerror = () => finish("UNSUPPORTED_TYPE");
      check.onmessage = ({ data }) =>
        finish(
          data.valid
            ? ""
            : data.error?.code === "LIMIT_EXCEEDED"
            ? "LIMIT_EXCEEDED"
            : "UNSUPPORTED_TYPE",
        );
      try {
        check.postMessage({ text, path: path.value, incoming });
      } catch {
        finish("UNSUPPORTED_TYPE");
      }
    });
  }
  async function prepareInput(slice, o) {
    const code = validate(slice, o);
    if (code) return { ok: false, code };
    const ticket = {},
      snapshot = {
        ...slice,
        mode: o.mode,
        id: o.transferId,
        range: JSON.stringify(slice.range),
        revision,
        targetSelection: selectionRevision,
      };
    const before = history.value.text;
    try {
      const prefix = o.mode === "append" && before
        ? before + (before.endsWith("\n") ? "" : "\n")
        : "";
      const budget = jsonBudget(prefix, slice.text);
      const text = prefix + slice.text.replace(/\r\n?/g, "\n");
      if (slice.kind === "json") {
        if (
          budget.manual &&
          !await ctx.guard({
            title: t("Run"),
            message: t(budget.confirm ? "Large" : "Manual"),
            confirm: t("Run"),
          })
        ) return { ok: false, code: "CANCELLED" };
        if (validate(slice, o)) return { ok: false, code: "TARGET_CHANGED" };
        cancel();
        const invalid = await checkIncoming(text, slice.text, o.signal);
        if (invalid) return { ok: false, code: invalid };
        if (validate(slice, o)) return { ok: false, code: "TARGET_CHANGED" };
      }
      prepared.set(ticket, { ...snapshot, next: text, request });
      return ticket;
    } catch (e) {
      return { ok: false, code: e.code === "LIMIT_EXCEEDED" ? e.code : "UNSUPPORTED_TYPE" };
    }
  }
  function acceptInput(slice, o) {
    const token = prepared.get(o?.prepared);
    prepared.delete(o?.prepared);
    const code = validate(slice, o);
    if (code) return { ok: false, code };
    if (
      !token || token.request !== request || token.revision !== revision ||
      token.targetSelection !== selectionRevision || token.range !== JSON.stringify(slice.range) ||
      token.id !== o.transferId || token.mode !== o.mode ||
      ["sourceTool", "text", "kind", "sourceRevision", "selectionRevision"].some((k) =>
        token[k] !== slice[k]
      )
    ) return { ok: false, code: "TARGET_CHANGED" };
    const text = token.next;
    if (!write(text)) return { ok: false, code: "LIMIT_EXCEEDED" };
    received.add(o.transferId);
    if (review) toggle(false);
    return true;
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancel();
    edits.clear();
    received.clear();
    history.reset({ text: "" });
    model = result = null;
    source.value = "";
    overlay.replaceChildren();
    hide();
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  remember();
  controls();
  hide();
  paint();
  ctx.status(t("Paste"));
  return {
    prepareInput,
    acceptInput,
    download,
    get revision() {
      return revision;
    },
    get selectionRevision() {
      return selectionRevision;
    },
    get dirty() {
      return history.dirty || (history.value.text !== "" && !!edits.size);
    },
    inspectInput() {
      remember();
      return {
        dirty: this.dirty,
        occupied: !!history.value.text,
        revision,
        selectionRevision,
        start: source.selectionStart,
        end: source.selectionEnd,
        modes: ["append"],
      };
    },
    suspend() {
      paused = true;
      cancel();
    },
    resume() {
      paused = false;
      if (!model) start(false);
    },
    dispose,
  };
}
