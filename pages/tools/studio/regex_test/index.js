// SPDX-License-Identifier: GPL-3.0-or-later
import { runRegex } from "../shared/regex/index.js";
import { button, node } from "../shared/ui.js";
import { byteLength, LIMITS } from "../shared/limits.js";
import { blank, editText, history, lf, rawIndex, scan } from "./model.js";
import { details, highlight, patternPreview } from "./render.js";

export function mount(ctx) {
  const t = (key, values) => ctx.t("studio04" + key, values);
  const h = history();
  const div = (cls = "", ...children) => {
    const element = node("div", cls);
    element.append(...children);
    return element;
  };
  const action = (name, fn, options = {}) => {
    const b = button(t(name), fn, options);
    b.classList.add("s04-" + name.toLowerCase());
    return b;
  };
  const inputs = {};
  for (const key of ["pattern", "sample", "replacement"]) {
    const el = inputs[key] = node(key === "sample" ? "textarea" : "input", "s04-" + key);
    el.spellcheck = false;
    el.autocomplete = "off";
    el.setAttribute("autocapitalize", "off");
    el.setAttribute("aria-label", t(key));
    el.addEventListener("beforeinput", () => remember(key));
    el.addEventListener("blur", () => remember(key));
    el.addEventListener("compositionstart", () => {
      composing = true;
      ctx.changed(key === "sample" ? "input" : "options");
      invalidate();
    });
    el.addEventListener("compositionend", () => {
      composing = false;
      read(key, false);
      if (!timer) schedule();
    });
    el.addEventListener("input", (event) => {
      if (!composing && !event.isComposing) {
        read(key, event.inputType === "insertText" || event.inputType === "deleteContentBackward");
      }
    });
  }
  const { pattern, sample, replacement } = inputs;
  let timer, tick, composing = false, result = null, offset, busy = false, disposed = false, reader;
  const run = action("Run", execute, { variant: "soft" }),
    stop = action("Stop", halt, { variant: "danger-outline" });
  const undo = action("Undo", () => move(false)), redo = action("Redo", () => move(true));
  const clear = action("Clear", async () => {
    if (h.dirty && await guard(t("Clear"), t("ClearMessage"))) {
      change(blank, { field: "sample", start: 0, end: 0 });
    }
  });
  const file = node("input");
  file.type = "file";
  file.hidden = true;
  file.onchange = async () => {
    const chosen = file.files[0];
    file.value = "";
    if (!chosen) return;
    const version = ctx.revision();
    try {
      if (chosen.size > ctx.descriptor.maxInputBytes) return ctx.toast(t("Limit"), true);
      reader?.abort();
      const active = reader = new file.ownerDocument.defaultView.FileReader();
      // 原始文本中的 CR、LF 与 CRLF 均参与正则下标，不能用统一换行后的结果复原。
      const buffer = await new Promise((resolve, reject) => {
        active.onload = () => resolve(active.result);
        active.onloadend = () => {
          if (reader === active) reader = null;
        };
        active.onerror = () => reject(active.error);
        active.onabort = () => reject(Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }));
        active.readAsArrayBuffer(chosen);
      });
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      if (!ctx.current(version)) return;

      if (h.value.sample && !await guard(t("Import"), t("ImportMessage", { name: chosen.name }))) {
        return;
      }
      if (ctx.current(version)) acceptInput({ kind: "text", text: raw });
    } catch (error) {
      if (error.code !== "CANCELLED" && ctx.current(version)) {
        ctx.toast(t(error.code === "LIMIT_EXCEEDED" ? "Limit" : "ReadError"), true);
      }
    }
  };
  function download() {
    return ctx.download(JSON.stringify(h.value, null, 2), "regex.json", "application/json");
  }
  function guard(title, message) {
    return ctx.guard({ title, message, confirm: title, download });
  }
  const menu = node("details", "s04-menu");
  menu.append(
    node("summary", "btn", t("Edit")),
    div("s04-list", undo, redo, action("Import", () => file.click()), action("Download", download)),
  );
  menu.addEventListener("click", (event) => {
    if (event.target.tagName === "BUTTON") menu.open = false;
  });
  ctx.localNote.textContent = t("Local");
  ctx.actions.append(menu, file, clear);
  const expression = div("s04-expression"),
    badge = node("span", "tag"),
    fix = action("Fix", () => {
      if (offset !== undefined) change({ ...h.value, pattern: h.value.pattern + ")" });
    });
  expression.setAttribute("aria-hidden", "true");
  ctx.toolbar.classList.add("s04-toolbar");
  ctx.toolbar.append(
    node("span", "ctrl-label", t("pattern")),
    div("s04-formula", expression, pattern),
  );
  const flags = [..."gims"].map((flag) => {
    const b = button(flag, () => {
      const flags = [..."gims"].filter((c) => h.value.flags.includes(c) !== (flag === c)).join("");
      change({ ...h.value, flags });
    }, { title: t("Flag" + flag) });
    b.classList.add("s04-flag");
    b.setAttribute("aria-label", flag + " · " + b.title);
    return b;
  });
  ctx.toolbar.append(...flags, badge, run, stop, fix);
  const legend = node("span", "pane-meta"),
    lines = node("pre", "s04-lines"),
    preview = node("pre", "s04-preview");
  for (const el of [lines, preview]) el.setAttribute("aria-hidden", "true");
  const source = div(
    "s04-source",
    div("pane-head", node("h2", "pane-title", t("sample")), legend),
    div("s04-editor", lines, div("s04-surface", preview, sample)),
  );
  const fallback = node("textarea", "s04-fallback");
  fallback.readOnly = true;
  fallback.spellcheck = false;
  fallback.hidden = true;
  fallback.setAttribute("aria-label", t("ManualCopy"));
  const right = div("s04-right", fallback);
  ctx.board.append(source, right);
  const table = div("s04-table"), title = node("h2", "pane-title");
  const copyFull = action("CopyFull", () => copy(result?.matches.map((m) => m.value).join("\n")), {
    small: true,
  });
  const select = node("select", "s04-select");
  select.setAttribute("aria-label", t("Select"));
  select.onchange = () =>
    change({ ...h.value, group: Number(select.value) }, h.caret, false, false, "selection");
  const extracted = node("pre", "s04-extracted"), replaced = node("pre", "s04-replaced");
  const copyGroup = action("CopyGroup", () => copy(result?.extracted.join("\n")), { small: true });
  const copyResult = action("CopyResult", () => copy(result?.replaced), {
    small: true,
    primary: true,
  });
  const send = action("Send", async () => {
    if (!usable() || send.hidden || send.disabled || busy || !ctx.canHandoff("text.batch")) return;
    busy = send.disabled = true;
    const data = result.extracted.map(lf);
    try {
      await ctx.handoff("text.batch", {
        kind: "column",
        text: data.join("\n"),
        data,
        count: data.length,
      }, { slot: "A", sourceSlot: "sample" });
    } finally {
      busy = false;
      permissions();
    }
  }, { variant: "soft", small: true });
  function card(heading, actions, body) {
    right.append(div("s04-card", div("pane-head", heading, actions), body));
  }
  card(title, div("pane-actions", node("span", "pane-meta", t("Intervals")), copyFull), table);
  card(div("pane-title", t("Extract"), select), copyGroup, div("s04-content", extracted, send));
  card(
    node("h2", "pane-title", t("Preview")),
    copyResult,
    div(
      "s04-replace",
      div("s04-content", node("span", "ctrl-label", t("replacement")), replacement),
      replaced,
    ),
  );
  function usable() {
    return !!result && !result.truncated && ctx.isCurrent() && !disposed;
  }
  function permissions() {
    const ready = usable() && result.matches.length > 0;
    copyFull.disabled = !ready || !(result.matches.length > 1 || result.matches[0].value);
    copyGroup.disabled = !ready || !(result.extracted.length > 1 || result.extracted[0]);
    copyResult.disabled = !ready || !result.replaced;
    send.hidden = !ctx.canHandoff("text.batch");
    send.disabled = busy || copyGroup.disabled;
    select.disabled = !ready;
    undo.disabled = !h.canUndo;
    redo.disabled = !h.canRedo;
    clear.disabled = !h.dirty;
  }
  async function copy(text) {
    if (!usable() || !text) return;
    const version = ctx.revision();
    fallback.hidden = true;
    fallback.value = "";
    if (!await ctx.copy(text) && ctx.current(version) && usable()) {
      fallback.hidden = false;
      fallback.value = text;
      fallback.focus();
      fallback.select();
      ctx.status(t("ManualCopy"), { warning: true });
    }
  }
  function remember(field) {
    const el = inputs[field];
    h.select({ field, start: el.selectionStart, end: el.selectionEnd });
  }
  function restore({ field, start, end }, focus = true) {
    const el = inputs[field];
    if (focus) el.focus();
    el.setSelectionRange(start, end);
  }
  function read(key, merge) {
    const el = inputs[key];
    const raw = editText(h.value[key], el.value);
    const next = { ...h.value, [key]: raw };
    if (key === "pattern") next.group = 1;
    change(next, { field: key, start: el.selectionStart, end: el.selectionEnd }, merge, true);
  }
  function sync() {
    for (const [key, el] of Object.entries(inputs)) {
      const value = lf(h.value[key]);
      if (el.value !== value) el.value = value;
    }
    flags.forEach((b) =>
      b.setAttribute("aria-pressed", String(h.value.flags.includes(b.textContent)))
    );
    ctx.setDirty(h.dirty);
    permissions();
    scroll();
  }
  function change(next, position = h.caret, merge = false, typing = false, revision) {
    const kind = next.sample !== h.value.sample ? "input" : "options";
    try {
      if (!h.push(next, position, merge)) return true;
    } catch (error) {
      if (error.code !== "LIMIT_EXCEEDED") throw error;
      sync();
      restore(h.caret, false);
      ctx.toast(t("Limit"), true);
      return false;
    }
    ctx.changed(revision ?? kind);
    sync();
    if (!typing) restore(position, false);
    schedule();
    return true;
  }
  function move(forward) {
    const target = forward ? h.redo() : h.undo();
    if (!target) return;
    ctx.changed();
    sync();
    restore(target);
    schedule();
  }
  function acceptInput(slice, options = {}) {
    if (
      slice?.kind !== "text" || typeof slice.text !== "string" ||
      (options.slot ?? slice.slot ?? "sample") !== "sample" ||
      !["replace", "append"].includes(options.mode ?? "replace") || disposed || composing ||
      !ctx.isCurrent()
    ) return false;
    const sample = options.mode === "append" ? h.value.sample + slice.text : slice.text;
    const end = lf(sample).length;
    return change({ ...h.value, sample }, { field: "sample", start: end, end }) ||
      { ok: false, code: "LIMIT_EXCEEDED" };
  }
  replacement.onpaste = (event) => {
    const text = event.clipboardData?.getData("text/plain");
    if (text && /[\r\n]/.test(text)) {
      event.preventDefault();
      ctx.toast(t("SingleLine"), true);
    }
  };
  pattern.onpaste = (event) => {
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    if (text.length > LIMITS.regexUnits + 6) {
      event.preventDefault();
      ctx.toast(t("Limit"), true);
      return;
    }
    if (/[\r\n]/.test(text)) {
      event.preventDefault();
      ctx.toast(t("Line"), true);
      return;
    }
    if (pattern.selectionStart !== 0 || pattern.selectionEnd !== pattern.value.length) return;
    const { literal } = scan(text);
    if (!literal) {
      if (text.startsWith("/")) ctx.toast(t("Literal"));
      return;
    }
    event.preventDefault();
    remember("pattern");
    const end = literal.pattern.length;
    change({ ...h.value, ...literal, group: 1 }, { field: "pattern", start: end, end });
  };
  sample.onpaste = (event) => {
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    event.preventDefault();
    remember("sample");
    const raw = h.value.sample;
    const next = raw.slice(0, rawIndex(raw, sample.selectionStart)) + text +
      raw.slice(rawIndex(raw, sample.selectionEnd));
    const end = sample.selectionStart + lf(text).length;
    change({ ...h.value, sample: next }, { field: "sample", start: end, end });
  };
  function scroll() {
    const top = sample.scrollTop;
    const first = Math.floor(top / 30);
    lines.style.top = -(top % 30) + "px";
    lines.textContent = Array.from(
      { length: Math.ceil(sample.clientHeight / 30) + 2 },
      (_, i) => i + first + 1,
    )
      .slice(0, Math.max(0, lineCount - first)).join("\n");
    preview.scrollTop = top;
    preview.scrollLeft = sample.scrollLeft;
  }
  let lineCount = 1;
  sample.onscroll = scroll;
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(scroll) : null;
  observer?.observe(sample);
  function locate(g) {
    restore({
      field: "sample",
      start: lf(h.value.sample.slice(0, g.start)).length,
      end: lf(h.value.sample.slice(0, g.end)).length,
    });
    const text = sample.value, end = sample.selectionStart;
    let line = 0;
    for (let i = 0; i < end; i++) if (text[i] === "\n") line++;
    sample.scrollTop = Math.max(0, (line - 1) * 30);
  }
  function phase(name, key, values = {}) {
    source.dataset.phase = name;
    const running = name === "running",
      error = ["error", "syntax"].includes(name),
      warning = ["partial", "timeout", "stopped"].includes(name);
    stop.hidden = !running;
    run.hidden = running || ["success", "pending", "idle"].includes(name);
    fix.hidden = offset === undefined;
    pattern.setAttribute("aria-invalid", String(name === "syntax"));
    patternPreview(expression, h.value, offset);
    badge.textContent = t(key, values);
    badge.className = "tag " +
      (error ? "tag-danger" : warning ? "tag-warn" : name === "success" ? "tag-ok" : "tag-info");
    ctx.status(t(name === "success" ? "Done" : key, values), {
      ok: name === "success",
      error,
      warning,
    });
    permissions();
  }
  function cancel() {
    clearTimeout(timer);
    timer = null;
    clearInterval(tick);
    ctx.cancelJob();
  }
  function invalidate() {
    cancel();
    fallback.hidden = true;
    fallback.value = "";
    result = null;
    offset = undefined;
    table.replaceChildren();
    title.textContent = t("Details", { n: 0 });
    extracted.textContent = replaced.textContent = legend.textContent = "";
    copyGroup.textContent = t("CopyGroup", { n: 0 });
    select.replaceChildren(node("option", "", t("Group", { n: h.value.group })));
    preview.replaceChildren();
    preview.hidden = true;
    ctx.stats();
    phase("pending", "Pending");
  }
  function schedule() {
    invalidate();
    lineCount = 1;
    for (const c of sample.value) if (c === "\n") lineCount++;
    scroll();
    if (!pattern.value) return phase("idle", "Idle");
    if (byteLength(h.value.sample) > LIMITS.manualBytes) return phase("manual", "Manual");
    timer = setTimeout(execute, 200);
  }
  function halt() {
    invalidate();
    phase("stopped", "Stopped");
  }
  function show(data) {
    result = data;
    const { matches, truncated } = data;
    const n = matches.length, groups = (matches[0]?.groups.length ?? 1) - 1;
    const selected = data.selected;
    title.textContent = t("Details", { n });
    details(table, matches, t, locate);
    select.replaceChildren();
    for (let i = 0; i <= groups; i++) {
      const option = node("option", "", i ? t("Group", { n: i }) : t("Full"));
      option.value = i;
      select.append(option);
    }
    select.value = String(selected);
    if (n && n <= 1000 && byteLength(h.value.sample) <= LIMITS.manualBytes) {
      highlight(preview, h.value.sample, matches, selected);
      preview.hidden = false;
      scroll();
    }
    legend.textContent = n && preview.hidden
      ? t("Heavy")
      : n && groups && selected
      ? t("Legend", { n: selected })
      : "";
    function excerpt(text) {
      return text.length > 32768 ? text.slice(0, 32768) + "… " + t("Excerpt") : text;
    }
    const shown = [];
    let length = 0;
    for (const item of data.extracted) {
      const part = item || t("Empty");
      shown.push(part);
      length += part.length + 1;
      if (length > 32769) break;
    }
    extracted.textContent = excerpt(shown.join("\n"));
    replaced.textContent = excerpt(data.replaced ?? "");
    copyGroup.textContent = t("CopyGroup", { n: data.extracted.length });
    ctx.stats(t("Stats", { n, groups }));
    if (truncated) return phase("partial", "Partial");
    if (!n) return phase("zero", "Zero");
    phase("success", "Hits", { n, ms: data.ms.toFixed(1) });
  }
  async function execute() {
    if (disposed || !ctx.isCurrent() || composing || !pattern.value) return;
    invalidate();
    const job = ctx.startJob(), state = h.value, start = performance.now();
    phase("running", "Running", { ms: 0 });
    tick = setInterval(() => {
      if (job.current()) {
        badge.textContent = t("Running", { ms: Math.floor(performance.now() - start) });
      }
    }, 100);
    try {
      const { pattern, flags, sample: text, replacement, group } = state;
      const data = await runRegex({ pattern, flags, text, replacement, group }, {
        signal: job.signal,
        onRisk: () => {
          if (job.current()) ctx.status(t("Risk"), { warning: true });
        },
      });
      if (job.current()) show(data);
    } catch (error) {
      if (!job.current()) return;
      result = null;
      if (error.code === "SYNTAX") {
        offset = error.offset;
        phase("syntax", offset === undefined ? "Syntax" : "Parenthesis");
      } else if (error.code === "TIMEOUT") phase("timeout", "Timeout");
      else phase("error", error.code === "LIMIT_EXCEEDED" ? "Limit" : "Failure");
    } finally {
      if (job.current()) {
        clearInterval(tick);
        job.cancel();
      }
    }
  }
  ctx.root.addEventListener("keydown", (event) => {
    if (event.isComposing || composing) return;
    if (event.key === "Escape") {
      if (menu.open) {
        menu.open = false;
        menu.firstChild.focus();
      } else if (!stop.hidden) halt();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (!["enter", "z", "y"].includes(key)) return;
    event.preventDefault();
    if (key === "enter") execute();
    else move(key === "y" || event.shiftKey);
  }, { signal: ctx.signal });
  function suspend() {
    fallback.hidden = true;
    fallback.value = "";
    reader?.abort();
    if (timer || !stop.hidden) halt();
    else cancel();
  }
  function dispose() {
    disposed = true;
    reader?.abort();
    cancel();
    observer?.disconnect();
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  sync();
  schedule();
  return {
    acceptInput,
    inspectInput: () => ({ dirty: h.dirty, occupied: !!h.value.sample, modes: ["append"] }),
    get dirty() {
      return h.dirty;
    },
    get sourceSlot() {
      return "sample";
    },
    download,
    suspend,
    resume() {
      permissions();
      scroll();
    },
    dispose,
  };
}
