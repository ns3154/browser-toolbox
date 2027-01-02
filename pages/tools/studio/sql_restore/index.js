// SPDX-License-Identifier: GPL-3.0-or-later
import { byteLength, LIMITS } from "../shared/limits.js";
import { choose } from "../shared/dialogs.js";
import { validId } from "../shared/handoff/protocol.js";
import { documents, incoming } from "./document.js";
import { cards } from "./cards.js";
import { output, restore } from "./restore.js";

export function mount(ctx) {
  const { node, button } = ctx, t = (k, v) => ctx.t("studio13" + k, v);
  const history = documents(), received = new Set();
  let timer,
    timeout,
    worker,
    generation = 0,
    result,
    composing = false,
    disposed = false,
    sending = false;
  let fileJob, suspended = false;
  const active = () => !disposed && !suspended && !ctx.signal.aborted && ctx.isCurrent();
  const fail = (key = "Failed") => ctx.toast(t(key), true);
  function action(key, cls, fn, options = {}) {
    const b = button(t(key), fn, options);
    b.classList.add("s13-" + cls);
    return b;
  }
  const source = node("textarea", "s13-source");
  source.wrap = "off";
  source.spellcheck = false;
  source.autocomplete = "off";
  source.placeholder = t("Hint");
  source.setAttribute("aria-label", t("Source"));
  const gutter = node("pre", "s13-lines");
  gutter.setAttribute("aria-hidden", "true");
  const editor = node("div", "s13-editor");
  editor.append(gutter, source);
  const left = node("section", "s13-left"), head = node("div", "s13-head");
  const undo = action("Undo", "undo", () => move(false), { small: true });
  const redo = action("Redo", "redo", () => move(true), { small: true });
  const clear = action("Clear", "clear", () => replace({ text: "" }, t("Clear")), {
    variant: "ghost",
    small: true,
  });
  const drafts = new Set();
  const download = () => {
    const s = history.state;
    if (!s.text || disposed || ctx.signal.aborted) return false;
    const ok = ctx.download(
      s.file?.slice(0, s.file.size, "text/plain;charset=utf-8") ?? s.raw ?? s.text,
      "mybatis.log",
    );
    if (!ok) fail();
    return ok;
  };
  const raw = action("Download", "download", download, { small: true });
  head.append(node("strong", "s13-meta", t("Source")), undo, redo, raw, clear);
  left.append(head, editor);
  const right = node("section", "s13-right"), results = node("div", "s13-results");
  const note = node("div", "s13-note"), controls = node("div", "s13-flex");
  const file = node("input", "s13-file");
  file.type = "file";
  file.accept = ".log";
  file.hidden = true;
  const paste = action("Paste", "paste", async () => {
    if (!active() || composing) return;
    const before = ctx.revision();
    const box = node("textarea", "s13-paste-input");
    box.setAttribute("aria-label", t("Paste"));
    box.tabIndex = 0;
    box.autofocus = true;
    box.spellcheck = false;
    box.autocomplete = "off";
    let original;
    box.addEventListener("paste", (e) => {
      original = e.clipboardData?.getData("text/plain");
    });
    const ok = await choose({
      title: t("Paste"),
      message: t("PasteHint"),
      signal: ctx.signal,
      options: [{ value: "load", text: t("Paste"), primary: true }],
      content: (body) => body.append(box),
    });
    if (!ok || !ctx.current(before) || !active()) return;
    if (!box.value) return fail("Empty");
    const raw = original?.replace(/\r\n?/g, "\n") === box.value ? original : box.value;
    if (byteLength(raw) > LIMITS.textBytes) return fail("Limit");
    await replace({ text: box.value, raw }, t("Paste"));
  });
  const load = action("Import", "import", () => file.click());
  const stop = action("Stop", "stop", () => {
    abort();
    ctx.status(t("Stopped"));
    retry.hidden = false;
  });
  const retry = action("Retry", "retry", () => schedule(0));
  controls.append(node("strong", "s13-meta", t("Other")), stop, retry, paste, load, file);
  note.append(controls, node("div", "", t("Hint")));
  const scope = node("div", "s13-scope"),
    include = node("input", "s13-include"),
    label = node("label", "s13-flex");
  include.type = "checkbox";
  const scopeText = node("span");
  label.append(include, scopeText);
  scope.append(label);
  right.append(results, scope, note);
  ctx.board.classList.add("s13-board");
  ctx.board.append(left, right);
  const all = action("CopyAll", "copy", () => {
    if (result) copy(output(result));
  }, { primary: true });
  const save = action("Export", "export", () => {
    if (!result || drafts.size) return;
    try {
      const data = output(result, include.checked ? t("Review") : "");
      if (!data || !ctx.download(data, "mybatis.sql", "application/sql;charset=utf-8")) fail();
    } catch {
      fail("Limit");
    }
  });
  ctx.actions.append(save, all);
  ctx.localNote.textContent = t("Local");
  const origin = node("span", "s13-origin");
  function counts() {
    const n = result?.confirmed.length ?? 0, pending = (result?.groups.length ?? 0) - n;
    if (!pending) include.checked = false;
    scope.hidden = !pending;
    scopeText.textContent = t("Scope", { n, pending });
    const total = n + (include.checked ? pending : 0);
    save.disabled = !total || drafts.size > 0;
    all.disabled = !n || drafts.size > 0;
    all.textContent = t("CopyAll", { n });
    save.textContent = t(include.checked ? "ExportBoth" : "Export", { n: total });
  }
  include.addEventListener("change", () => {
    ctx.changed("options");
    counts();
  });
  async function copy(text) {
    const rev = ctx.revision();
    try {
      if (!active() || !text || !result || drafts.size) return;
      const ok = await ctx.copy(text);
      if (!active() || !ctx.current(rev)) return;
      if (ok) ctx.toast(t("Copied"));
      else {
        const fallback = node("textarea", "s13-fallback");
        fallback.value = text;
        fallback.readOnly = true;
        fallback.setAttribute("aria-label", t("CopyError"));
        results.querySelector(".s13-fallback")?.remove();
        results.prepend(fallback);
        fallback.select();
        fail("CopyError");
      }
    } catch {
      if (active()) fail("CopyError");
    }
  }
  async function send(text) {
    if (
      !active() || sending || drafts.size || !result?.confirmed.some((g) => g.sql === text) ||
      !ctx.canHandoff("code.format")
    ) return;
    sending = true;
    try {
      const { revision, selectionRevision } = inspectInput();
      const response = await ctx.handoff("code.format", {
        kind: "code",
        language: "sql",
        text,
        sourceRevision: revision,
        selectionRevision,
      }, { slot: "input" });
      if (active() && !response.ok && response.code !== "CANCELLED") fail();
    } catch {
      if (active()) fail();
    } finally {
      sending = false;
    }
  }
  function abort(cancelRead = true) {
    generation++;
    clearTimeout(timer);
    clearTimeout(timeout);
    worker?.terminate();
    worker = null;
    if (cancelRead) {
      fileJob?.abort();
      fileJob = null;
    }
    stop.hidden = true;
  }
  function reset() {
    abort();
    result = null;
    drafts.clear();
    results.replaceChildren();
    include.checked = false;
    retry.hidden = true;
    counts();
    ctx.stats(t("Local"));
    ctx.status(t(history.state.text ? "Working" : "Empty"));
  }
  function schedule(delay = 180) {
    reset();
    const data = history.state, current = generation;
    if (!data.text || composing) return;
    const valid = () => active() && current === generation;
    const finish = ({ result: value, error }) => {
      if (!valid()) return;
      abort(false);
      if (error) {
        ctx.status(t(error === "TIMEOUT" ? "Timeout" : "Limit"), { error: true });
        retry.hidden = false;
        return;
      }
      const id = value;
      const guard = (fn) => (...args) => {
        if (active() && id === result) fn(...args);
      };
      const list = cards({
        node,
        button,
        t,
        result: value,
        instance: ctx.instanceId,
        canSend: ctx.canHandoff("code.format"),
        send: guard(send),
        copy: guard(copy),
        pair: guard(pair),
        correct: guard(correct),
        draft: guard((input, dirty) => {
          if (dirty) drafts.add(input);
          else drafts.delete(input);
          ctx.changed("options");
          counts();
          for (const b of results.querySelectorAll(".s13-send,.s13-copy-one")) {
            b.disabled = drafts.size > 0;
          }
          ctx.status(drafts.size ? t("Explain") : t("Status", { n, pending }), {
            warning: !!drafts.size || !!pending,
          });
        }),
        locate: guard(locate),
      });
      results.replaceChildren(list);
      result = value;
      counts();
      const n = value.confirmed.length, pending = value.groups.length - n;
      ctx.status(value.groups.length ? t("Status", { n, pending }) : t("None"), {
        ok: n > 0 && !pending,
        warning: !!pending || !n,
      });
    };
    timer = setTimeout(() => {
      if (!valid()) return;
      try {
        const correctionBytes = data.corrections?.size
          ? byteLength([...data.corrections.values()].join("\n"))
          : 0;
        if (byteLength(data.text) + correctionBytes <= LIMITS.chunkBytes / 4) {
          return finish({ result: restore(data.text, data.range, data.choices, data.corrections) });
        }
        worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
        worker.onmessage = (e) => finish(e.data);
        worker.onerror = (e) => {
          e.preventDefault();
          finish({ error: "ERROR" });
        };
        worker.postMessage({
          text: data.text,
          range: data.range,
          choices: data.choices,
          corrections: data.corrections,
        });
        timeout = setTimeout(() => finish({ error: "TIMEOUT" }), LIMITS.parseMs);
        stop.hidden = false;
      } catch {
        finish({ error: "LIMIT_EXCEEDED" });
      }
    }, delay);
  }
  function numbers() {
    const { range, text } = history.state;
    origin.remove();
    const nums = [];
    if (range) {
      for (const [a, b] of range) for (let i = a; i <= b; i++) nums.push(i);
      origin.textContent = t("Origin", {
        range: range.slice(0, 8).map(([a, b]) => a === b ? a : a + "–" + b).join(", ") +
          (range.length > 8 ? "…" : ""),
        n: nums.length,
      });
      ctx.origin.append(origin);
    } else if (text) {
      nums.push(1);
      for (const c of text) {
        if (c === "\n") {
          if (nums.length >= LIMITS.logLines) {
            gutter.textContent = "";
            return;
          }
          nums.push(nums.length + 1);
        }
      }
    }
    gutter.textContent = nums.join("\n");
    gutter.scrollTop = source.scrollTop;
  }
  function reflect(edit = false) {
    const s = history.state;
    if (!edit) {
      source.value = s.text;
      source.setSelectionRange(s.start, s.end, s.direction);
      source.scrollTop = s.top ?? 0;
      source.scrollLeft = s.left ?? 0;
    }
    ctx.changed();
    ctx.setDirty(!!s.text);
    numbers();
    undo.disabled = !history.undo;
    redo.disabled = !history.redo;
    clear.disabled = raw.disabled = !s.text;
    schedule(edit ? 180 : 0);
  }
  function put(next) {
    history.put(next);
    reflect();
  }
  function correct(p, text) {
    const s = history.state, corrections = new Map(s.corrections);
    if (text === null) corrections.delete(p.line);
    else corrections.set(p.line, text);
    try {
      put({ ...s, corrections, bytes: undefined });
      source.focus();
    } catch {
      fail("Limit");
    }
  }
  function pair(a, p) {
    const s = history.state, choices = new Map(s.choices);
    if (p) choices.set(a.line, p.line);
    else choices.delete(a.line);
    put({ ...s, choices, bytes: undefined });
    source.focus();
  }
  function locate(record) {
    source.focus();
    source.setSelectionRange(record.start, record.start + record.raw.length);
    source.scrollTop = Math.max(0, (record.index - 2) * 24);
  }
  function move(forward) {
    if (!composing && history.move(forward)) {
      reflect();
      source.focus();
    }
  }
  function selection() {
    if (
      source.value === history.state.text &&
      history.selection(source.selectionStart, source.selectionEnd, source.selectionDirection)
    ) ctx.changed("selection");
  }
  source.addEventListener("scroll", () => {
    gutter.scrollTop = source.scrollTop;
    history.state.top = source.scrollTop;
    history.state.left = source.scrollLeft;
  });
  for (const name of ["select", "selectionchange", "keyup", "pointerup", "blur"]) {
    source.addEventListener(name, selection);
  }
  source.addEventListener("beforeinput", (e) => {
    if (["historyUndo", "historyRedo"].includes(e.inputType)) {
      e.preventDefault();
      move(e.inputType === "historyRedo");
    } else selection();
  });
  source.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.isComposing && /^[zy]$/i.test(e.key)) {
      e.preventDefault();
      move(e.shiftKey || e.key.toLowerCase() === "y");
    }
  });
  let pasted;
  source.addEventListener("paste", (e) => {
    const raw = e.clipboardData?.getData("text/plain");
    pasted = raw;
    queueMicrotask(() => {
      if (pasted === raw) pasted = undefined;
    });
  });
  function input(e) {
    if (composing) {
      reset();
      return;
    }
    const old = history.state;
    if (source.value === old.text) {
      if (!result) schedule();
      return;
    }
    try {
      const raw = pasted?.replace(/\r\n?/g, "\n") === source.value ? pasted : undefined;
      if (raw && byteLength(raw) > LIMITS.textBytes) throw new RangeError();
      history.put({
        text: source.value,
        raw,
        start: source.selectionStart,
        end: source.selectionEnd,
        direction: source.selectionDirection,
      }, e.inputType === "insertText" || e.inputType === "deleteContentBackward");
      reflect(true);
    } catch {
      source.value = old.text;
      source.setSelectionRange(old.start, old.end, old.direction);
      fail("Limit");
      if (!result) schedule();
    }
  }
  source.addEventListener("compositionstart", () => {
    composing = true;
    reset();
  });
  source.addEventListener("compositionend", (e) => {
    composing = false;
    input(e);
  });
  source.addEventListener("input", input);
  async function replace(next, title) {
    const before = ctx.revision();
    if (!active() || composing) return;
    if (
      history.state.text &&
      !await ctx.guard({
        title,
        message: t("Replace", {
          name: next.file?.name ?? t("Source"),
          n: 1 + (history.state.text.match(/\n/g)?.length ?? 0),
        }),
        confirm: title,
        download,
      })
    ) return;
    if (active() && ctx.current(before)) {
      put(next);
      source.focus();
    }
  }
  file.addEventListener("change", async () => {
    const item = file.files?.[0];
    file.value = "";
    if (!item || !active()) return;
    if (!/\.log$/i.test(item.name)) return fail("Read");
    const before = ctx.revision();
    fileJob?.abort();
    const job = fileJob = new AbortController();
    try {
      const { text } = await ctx.readText(item, { signal: job.signal });
      if (!text || text.includes("\0")) throw new Error();
      if (!job.signal.aborted && active() && ctx.current(before)) {
        await replace({ text, file: item }, t("Import"));
      }
    } catch (error) {
      if (active() && !job.signal.aborted) fail(error.code === "LIMIT_EXCEEDED" ? "Limit" : "Read");
    } finally {
      if (fileJob === job) fileJob = null;
    }
  });
  function inspectInput() {
    const v = ctx.revision(), s = history.state;
    return {
      occupied: !!s.text,
      dirty: !!s.text,
      revision: v.input + v.options,
      selectionRevision: v.selection,
      start: source.selectionStart,
      end: source.selectionEnd,
      modes: [],
    };
  }
  function acceptInput(slice, o = {}) {
    const v = inspectInput();
    if (
      !active() || composing || sending || fileJob || o.signal?.aborted || o.mode !== "replace" ||
      o.slot !== "input" ||
      o.targetRevision !== v.revision || o.selectionRevision !== v.selectionRevision ||
      !validId(o.transferId) || received.has(o.transferId) ||
      (slice?.sourceTool === "selection" && v.occupied)
    ) return false;
    let next;
    try {
      next = incoming(slice);
    } catch (error) {
      return { ok: false, code: error.code ?? "UNSUPPORTED_TYPE" };
    }
    received.add(o.transferId);
    put(next);
    return true;
  }
  reset();
  undo.disabled =
    redo.disabled =
    raw.disabled =
    clear.disabled =
      true;
  return {
    inspectInput,
    acceptInput,
    download,
    get dirty() {
      return !!history.state.text;
    },
    get busy() {
      return !!fileJob || composing || sending;
    },
    get revision() {
      return inspectInput().revision;
    },
    get selectionRevision() {
      return inspectInput().selectionRevision;
    },
    suspend() {
      suspended = true;
      abort();
    },
    resume() {
      suspended = false;
      if (!result && history.state.text) schedule(0);
    },
    dispose() {
      disposed = true;
      abort();
      drafts.clear();
      history.clear();
      received.clear();
      result = null;
      source.value = "";
      results.replaceChildren();
    },
  };
}
