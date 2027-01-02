// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { assertInputBudget, byteLength, LIMITS } from "../shared/limits.js";
import { validId } from "../shared/handoff/protocol.js";
import { parseCurl } from "./parse.js";
import { edited, MASK, reconcile, review, rows } from "./generate.js";
import {
  applyKeyEdit,
  covered,
  difference,
  keyEdit,
  offsets,
  retained,
  translate,
} from "./source.js";
import { layout } from "./view.js";

export function mount(ctx) {
  const { node, button } = ctx;
  let complete = true,
    spans = [],
    protectedParts = [],
    before,
    composing,
    savedSelection,
    serial = 0,
    epoch = 0;
  let parsed = null,
    changes = new Map(),
    raw = "",
    masked = "",
    shown = false,
    timer,
    disposed = false;
  let revision = 0,
    selectionRevision = 0,
    position = "",
    pending = null,
    result = null,
    confirmed = false,
    stale = false,
    invalid = "",
    busy = false;
  const receipts = new Set(), history = createHistory({ text: "" });
  const ui = layout(ctx, { copy, send, reveal, move, clear, reset, generate: run, language });
  const { source, t } = ui;
  const alive = () => !disposed && !ctx.signal.aborted && ctx.isCurrent();
  const dirty = () => !!(masked || parsed || pending);
  function mark(type = "input") {
    revision++;
    ctx.changed(type);
    ctx.setDirty(dirty());
  }
  function errorKey(e) {
    const key = e?.code;
    if (key === "LIMIT_EXCEEDED" || e instanceof RangeError) return "Limit";
    return [
        "Shell",
        "Invalid",
        "Loss",
        "JsonError",
        "Ambiguous",
        "Encoding",
        "Confirm",
        "Address",
        "Limit",
        "Method",
      ].includes(key)
      ? key
      : "Blocked";
  }
  function report(e) {
    ctx.status(t(errorKey(e)), { error: true });
  }
  function historyEntry(link) {
    // 历史仅存已遮盖的模型。临时原值仅存本次输入闭包，撤销和切换不重新揭示。
    const text = parsed
      ? JSON.stringify([
        parsed,
        Array.from(changes),
        stale,
        epoch,
        spans.map(([, , x, y]) => [x, y]),
        link,
      ])
      : "";
    return { text, start: source.selectionStart, end: source.selectionEnd };
  }
  function remember(merge = false, link) {
    history.push(historyEntry(link), { merge });
    ui.undo.disabled = !history.canUndo;
    ui.redo.disabled = !history.canRedo;
  }
  function setSource(value, start = value.length, end = start) {
    if (source.value !== value) source.value = value;
    source.setSelectionRange(start, end);
    ui.lines(shown);
  }
  function hide() {
    clearTimeout(timer);
    if (!shown) return;
    shown = false;
    source.readOnly = false;
    ui.reveal.textContent = t("Reveal");
    ui.reveal.setAttribute("aria-pressed", "false");
    setSource(masked, ...savedSelection);
  }
  function reveal() {
    if (!alive() || !complete || !raw || pending || composing) return;
    if (shown) {
      hide();
      return;
    }
    savedSelection = [source.selectionStart, source.selectionEnd];
    shown = true;
    source.readOnly = true;
    ui.reveal.textContent = t("Hide");
    ui.reveal.setAttribute("aria-pressed", "true");
    setSource(raw, ...savedSelection.map((p) => translate(spans, p, true)));
    source.focus();
    timer = setTimeout(hide, 10000);
  }
  ui.reveal.addEventListener("pointerdown", (event) => {
    if (shown) event.preventDefault();
  });
  source.addEventListener("blur", hide);
  for (const event of ["copy", "cut", "dragstart"]) {
    source.addEventListener(event, (e) => {
      if (shown || invalid || composing) e.preventDefault();
    });
  }
  const win = source.ownerDocument.defaultView;
  win.addEventListener("blur", suspend);
  win.addEventListener("pagehide", suspend);
  source.ownerDocument.addEventListener("visibilitychange", suspend);
  function selection() {
    if (shown || !alive()) return;
    const el = source.ownerDocument.activeElement;
    if (el !== source && !el?.dataset?.field) return;
    const key = [el.dataset.field || "source", el.selectionStart, el.selectionEnd].join(":");
    if (position === key) return;
    position = key;
    selectionRevision++;
    ctx.changed("selection");
    if (el === source) history.setSelection(el.selectionStart, el.selectionEnd);
  }
  ui.method.addEventListener("select", selection);
  ui.method.addEventListener("selectionchange", selection);
  source.addEventListener("select", selection);
  source.addEventListener("selectionchange", selection);
  function invalidate() {
    result = null;
    ui.display(null);
  }
  function status() {
    const r = parsed?.request;
    ui.reveal.disabled = !complete || !raw || !!pending || !!composing;
    ui.reset.disabled = !parsed || !!pending;
    ui.generate.disabled = !parsed || !!pending || !!invalid;
    const method = changes.get("method") ?? r?.method;
    ui.method.hidden = !method || !!invalid || !!pending;
    if (ui.method.value !== method) ui.method.value = method || "";
    ui.method.size = Math.max(3, ui.method.value.length);
    ui.tag.textContent = r && !invalid ? t("Detected", { method }) : "";
    ui.hint.textContent = stale
      ? t("Pending", { count: changes.size })
      : changes.size
      ? t("Applied", { count: changes.size })
      : t("Hint");
    ui.undo.disabled = !history.canUndo && !invalid;
    ui.redo.disabled = !history.canRedo;
    ctx.stats(
      ...(r && !invalid
        ? [
          method,
          t("Queries", { count: r.params.length }),
          t("HeaderCount", { count: r.headers.length }),
        ]
        : []),
    );
    if (invalid) ctx.status(t(invalid), { error: true });
    else if (pending || stale) ctx.status(t(pending ? "Conflict" : "Stale"), { warning: true });
    else if (!parsed) ctx.status(t("Paste"));
    else if (result) ctx.status(t("Shared"), { ok: true });
  }
  function notices(notes, needConfirmation = false) {
    ui.notes.replaceChildren();
    const name =
      { javascript: "Fetch", java: "Java HttpClient", python: "Python requests" }[ui.lang.value];
    if (notes.length) {
      ui.notes.append(node("strong", "", t("NoteSummary", { count: notes.length, name })));
    }
    let index = 0;
    function more() {
      const end = Math.min(notes.length, index + 200);
      for (; index < end; index++) {
        const { key, arg } = notes[index];
        const suffix = key === "Compressed"
          ? { javascript: "Fetch", java: "Java", python: "Python" }[ui.lang.value]
          : "";
        ui.notes.append(node(index === 0 ? "span" : "div", "", t(key + suffix, { arg })));
      }
      if (notes.length > index) {
        const next = button(t("More", { count: notes.length - index }), () => {
          next.remove();
          more();
        }, { small: true });
        ui.notes.append(next);
      } else if (needConfirmation) {
        ui.notes.append(button(t("Proceed"), () => {
          confirmed = true;
          run();
        }, { id: "s11-confirm", small: true }));
      }
    }
    more();
  }
  function run() {
    if (pending || composing) return;
    hide();
    invalidate();
    if (!parsed || pending || invalid || !alive()) return;
    try {
      const out = review(parsed, changes, ui.lang.value, confirmed);
      result = out.slice;
      stale = false;
      ui.display(result);
      notices(out.notes);
      mark("options");
      status();
    } catch (e) {
      stale = true;
      status();
      notices(parsed.notes, e.code === "Confirm");
      report(e);
    }
  }
  function language() {
    hide();
    mark("options");
    invalidate();
    if (parsed && !stale && !pending && !invalid) run();
    else status();
  }
  function current() {
    if (!alive() || !result || pending || invalid || stale) return null;
    try {
      return review(parsed, changes, ui.lang.value, confirmed, result).slice;
    } catch (e) {
      invalidate();
      report(e);
      return null;
    }
  }
  async function copy() {
    const item = current();
    if (!item) return;
    const version = revision;
    try {
      const ok = await ctx.copy(item.text);
      if (alive() && version === revision) ctx.toast(t(ok ? "Copied" : "Failed"), !ok);
    } catch {
      if (alive() && version === revision) ctx.toast(t("Failed"), true);
    }
  }
  async function send() {
    if (busy || !ctx.canHandoff("code.format")) return;
    const item = current();
    if (!item) return;
    busy = true;
    try {
      await ctx.handoff("code.format", item, { slot: "input" });
    } catch {
      if (alive()) ctx.toast(t("Failed"), true);
    } finally {
      busy = false;
    }
  }
  function download() {
    const item = current();
    if (!item) return false;
    return ctx.download(
      item.text,
      "request." + ({ java: "java", javascript: "js", python: "py" })[item.language],
    );
  }
  function edit(row, el, old) {
    let value;
    try {
      value = edited(row, el.value);
      const proposed = new Map(changes);
      if (value === row.value) proposed.delete(row.id);
      else proposed.set(row.id, value);
      assertInputBudget("curl.convert", "", ...Array.from(proposed.values()));
      if (value !== el.value) el.value = value;
      changes = proposed;
      old.textContent = changes.has(row.id) ? t("Original", { value: row.value }) : "";
      stale = true;
      invalidate();
      mark();
      remember(true);
      status();
    } catch (e) {
      el.value = changes.get(row.id) ?? row.value;
      report(e);
    }
  }
  function table() {
    const container = ui.fields.body;
    container.replaceChildren();
    ui.methodOld.textContent = "";
    ui.method.oninput = null;
    if (!parsed || invalid) return;
    const grid = node("table", "data-table s11-table"), head = grid.createTHead().insertRow();
    for (const label of ["Part", "Field", "Value"]) head.append(node("th", "", t(label)));
    const body = grid.createTBody(), [method, ...items] = rows(parsed.request);
    ui.method.oninput = () => edit(method, ui.method, ui.methodOld);
    ui.methodOld.textContent = changes.has("method") ? t("Original", { value: method.value }) : "";
    let index = 0;
    const more = button(t("Load"), append, { small: true });
    function append() {
      const limit = Math.min(items.length, index + 100);
      for (; index < limit; index++) {
        const row = items[index], line = body.insertRow(), cell = line.insertCell();
        cell.textContent = t(row.kind[0].toUpperCase() + row.kind.slice(1));
        const key = line.insertCell();
        key.className = "mono";
        key.textContent = row.kind === "url" ? "URL" : row.key;
        const box = line.insertCell(), value = changes.get(row.id) ?? row.value;
        if (row.kind !== "json" && value.includes(MASK)) {
          line.className = "s11-protected";
          box.append(node("span", "s11-placeholder", value));
          continue;
        }
        const el = node(row.kind === "json" ? "textarea" : "input", "s11-value");
        el.value = value;
        el.autocomplete = "off";
        el.spellcheck = false;
        el.dataset.field = row.kind + (row.index == null ? "" : ":" + row.index);
        el.setAttribute(
          "aria-label",
          [cell.textContent, key.textContent, (row.index ?? 0) + 1].join(" "),
        );
        const old = node(
          "span",
          "s11-old",
          changes.has(row.id) ? t("Original", { value: row.value }) : "",
        );
        el.addEventListener("input", () => edit(row, el, old));
        el.addEventListener("select", selection);
        el.addEventListener("selectionchange", selection);
        box.append(el);
        if (row.kind === "params") {
          box.append(button(t("Edit"), () => {
            el.focus();
            el.select();
          }, { small: true }));
        }
        box.append(old);
      }
      more.hidden = index === items.length;
    }
    append();
    container.append(grid, more);
  }
  function paint(start, end) {
    setSource(masked, start, end);
    invalidate();
    ui.notes.replaceChildren();
    table();
    status();
    if (parsed && !stale && !invalid && !pending) run();
  }
  function commit(
    next,
    text,
    map,
    modified = false,
    start,
    end,
    mapping = [],
    original = complete,
    edit,
  ) {
    complete = !next || original;
    // 整稿替换总是断开。局部改键可能让公开值变成占位符，只记录相邻两稿间的可逆坐标。
    let link;
    if (
      !text || !raw || edit === null || spans.length !== mapping.length ||
      mapping.some(([a, b], i) => text.slice(a, b) !== raw.slice(spans[i][0], spans[i][1]))
    ) {
      const coords = edit && complete &&
        keyEdit(raw, parsed.masked, spans, text, next.masked, mapping, edit);
      if (coords) link = [epoch, coords];
      epoch = ++serial;
    }
    spans = mapping;
    protectedParts = mapping.filter(([, , x, y]) => next.masked.slice(x, y) !== "'--unknown'");
    hide();
    pending = null;
    invalid = "";
    parsed = next;
    masked = next?.masked || "";
    raw = text;
    changes = map;
    stale = modified;
    confirmed = false;
    mark();
    paint(start, end);
    remember(false, link);
  }
  function restore(entry, previous, redo) {
    hide();
    pending = null;
    invalid = "";
    confirmed = false;
    const [saved, map, dirtyDraft, id, ranges, forward] = entry.text
      ? JSON.parse(entry.text)
      : [null, [], false];
    let restored = "", pos = 0;
    let mapping = [];
    if (saved && complete && raw && id !== epoch && previous) {
      const link = redo ? forward : previous[5];
      if (link && previous[3] === epoch && link[0] === (redo ? epoch : id)) {
        try {
          const candidate = applyKeyEdit(raw, saved.masked, link[1], redo);
          const check = parseCurl(candidate, (...args) => mapping = offsets(...args));
          if (check.masked === saved.masked) {
            restored = candidate;
            epoch = id;
          }
        } catch { /* 无法核实就只恢复遮盖稿。 */ }
        if (!restored) mapping = [];
      }
    } else if (saved && raw && epoch === id && ranges.length === spans.length) {
      for (const [i, [x, y]] of ranges.entries()) {
        restored += saved.masked.slice(pos, x);
        const a = restored.length;
        restored += raw.slice(spans[i][0], spans[i][1]);
        mapping.push([a, restored.length, x, y]);
        pos = y;
      }
      restored += saved.masked.slice(pos);
    }
    complete = !saved || (complete && !!restored);
    raw = restored;
    spans = mapping;
    protectedParts = mapping.filter(([, , x, y]) => saved.masked.slice(x, y) !== "'--unknown'");
    parsed = saved;
    changes = new Map(map);
    stale = dirtyDraft;
    masked = parsed?.masked || "";
    mark();
    paint(entry.start, entry.end);
  }
  function move(redo) {
    if (pending) {
      restore(history.value);
      return;
    }
    if (invalid) {
      restore(history.value);
      return;
    }
    const previous = history.value.text;
    const item = redo ? history.redo() : history.undo();
    if (item) restore(item, previous && JSON.parse(previous), redo);
  }
  function reset() {
    if (!parsed || pending) return;
    const original = parsed.baseline ? { ...parsed, request: parsed.baseline } : parsed;
    delete original.baseline;
    commit(
      original,
      invalid ? "" : raw,
      new Map(),
      false,
      undefined,
      undefined,
      invalid ? [] : spans,
      !invalid && complete,
    );
  }
  async function clear() {
    hide();
    const stamp = revision;
    if (
      dirty() &&
      await ctx.guard({
        title: t("Clear"),
        message: t("Discard"),
        confirm: t("Clear"),
        download: result ? download : undefined,
      }) && stamp === revision && alive()
    ) {
      commit(null, "", new Map());
      source.focus();
    }
  }
  function choose() {
    if (!pending) return;
    const { next, text, kept, conflicts, mapping, cursor, original, edit } = pending;
    const item = conflicts.shift();
    if (!item) {
      commit(next, text, kept, false, cursor, cursor, mapping, original, edit);
      return;
    }
    const { row, now, value } = item;
    const cancel = button(t("Cancel"), () => move(false), { id: "s11-cancel" });
    const fresh = button(t("Use", { value: now?.value ?? t("Deleted") }), choose, {
      id: "s11-new",
    });
    const keep = button(t("Keep", { value }), () => {
      if (!now) {
        // 已删除的行也能保留手改；恢复解析值时仍以未合并的新命令为准。
        next.baseline ??= structuredClone(next.request);
        if (row.kind === "json") {
          delete next.request.body;
          delete next.request.data;
          next.request.json = JSON.parse(row.value);
        } else {
          if (row.kind === "data") {
            delete next.request.body;
            delete next.request.json;
          }
          const list = next.request[row.kind] ??= [];
          list.splice(row.index, 0, [row.key, row.value]);
          const added = rows(next.request).find((x) =>
            x.kind === row.kind && x.index === Math.min(row.index, list.length - 1)
          );
          kept.set(added.id, value);
          choose();
          return;
        }
      }
      kept.set(row.id, value);
      choose();
    }, { primary: true, id: "s11-keep" });
    ui.notes.replaceChildren(
      node(
        "div",
        "",
        t("Compare", {
          key: row.key,
          index: (row.index ?? 0) + 1,
          old: row.value,
          fresh: now?.value ?? t("Deleted"),
          value,
        }),
      ),
      cancel,
      fresh,
      keep,
    );
    cancel.focus();
  }
  function input(
    text,
    replace = false,
    cursor = text.length,
    keep = [],
    original = true,
    edit = null,
  ) {
    assertInputBudget("curl.convert", text);
    text = text.replace(/\r\n?/g, "\n");
    hide();
    if (!text) {
      commit(null, "", new Map());
      return;
    }
    let next, mapping;
    try {
      next = parseCurl(text, (...args) => mapping = offsets(...args));
      if (!covered(keep, mapping, next.masked)) throw new Error();
    } catch (e) {
      if (replace) {
        parsed = null;
        changes = new Map();
      }
      invalidate();
      ui.notes.replaceChildren();
      complete = original;
      invalid = errorKey(e);
      spans = [];
      protectedParts = keep;
      epoch = ++serial;
      raw = text;
      masked = text.replace(/[^\s]/g, "•");
      pending = null;
      setSource(masked, cursor);
      mark();
      table();
      status();
      return;
    }
    if (byteLength(JSON.stringify(next)) > LIMITS.historyBytes / 2) {
      setSource(masked);
      throw new RangeError("size");
    }
    const start = translate(mapping, cursor);
    if (!replace && parsed && changes.size) {
      const diff = reconcile(parsed.request, changes, next.request);
      if (diff.conflicts.length) {
        invalidate();
        ui.notes.replaceChildren();
        pending = { ...diff, text, next, mapping, original, edit, cursor: start };
        invalid = "";
        masked = next.masked;
        setSource(masked);
        mark();
        ui.fields.body.replaceChildren();
        status();
        choose();
        return;
      }
      commit(next, text, diff.kept, stale, start, start, mapping, original, edit);
      return;
    }
    commit(next, text, new Map(), false, start, start, mapping, original, edit);
  }
  const range = () => ({ start: source.selectionStart, end: source.selectionEnd });
  function splice({ start, end, insert }) {
    // 有明确全选时不复用一字旧稿，包括两端仅存在于原文的字节。
    const all = start === 0 && end === masked.length;
    const a = all ? 0 : translate(spans, start, true),
      b = all ? (raw || masked).length : translate(spans, end, true);
    const old = raw || masked;
    try {
      assertInputBudget("curl.convert", insert);
      const chunk = insert.replace(/\r\n?/g, "\n");
      if (!invalid) history.setSelection(start, end);
      input(
        old.slice(0, a) + chunk + old.slice(b),
        false,
        a + chunk.length,
        retained(protectedParts, a, b, chunk.length, masked),
        all || complete,
        all || invalid ? null : [a, b, a + chunk.length],
      );
    } catch (err) {
      setSource(masked, start, end);
      report(err);
    }
  }
  source.addEventListener("paste", (event) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    if (shown || pending || composing) return;
    const insert = event.clipboardData.getData("text/plain");
    before = null;
    if (insert) splice({ ...range(), insert });
  });
  source.addEventListener("beforeinput", (e) => {
    if (shown || pending) {
      e.preventDefault();
      return;
    }
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      e.preventDefault();
      before = null;
      move(e.inputType === "historyRedo");
      return;
    }
    before = range();
  });
  function applyInput(previous) {
    before = null;
    // Chromium 一次多行插入会连发 input，首次已写回遮盖内容，后续相同值不能反写原稿。
    if (source.value === masked) return;
    if (shown || pending || !alive()) {
      hide();
      setSource(masked);
      return;
    }
    splice(difference(masked, source.value, previous, source.selectionStart));
  }
  source.addEventListener("compositionstart", () => {
    if (shown || pending) return;
    before = null;
    composing = range();
    invalidate();
    source.classList.add("s11-composing");
    ui.reveal.disabled = ui.generate.disabled = true;
  });
  function finish() {
    if (!composing) return;
    const previous = composing;
    before = null;
    composing = null;
    source.classList.remove("s11-composing");
    if (source.value === masked) paint(previous.start, previous.end);
    else applyInput(previous);
  }
  source.addEventListener("compositionend", finish);
  source.addEventListener("blur", finish);
  function suspend() {
    finish();
    hide();
    before = null;
  }
  source.addEventListener("input", (e) => {
    if (composing) return;
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      before = null;
      setSource(masked);
      move(e.inputType === "historyRedo");
      return;
    }
    applyInput(before);
  });
  ctx.root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (pending || shown)) {
      e.preventDefault();
      if (pending) move(false);
      else hide();
      return;
    }
    if (composing || e.isComposing || !(e.metaKey || e.ctrlKey)) return;
    const key = e.key.toLowerCase();
    if (key === "z" || key === "y") {
      e.preventDefault();
      move(key === "y" || e.shiftKey);
    }
    if (key === "enter") {
      e.preventDefault();
      run();
    }
  });
  function dispose() {
    if (disposed) return;
    hide();
    disposed = true;
    win.removeEventListener("blur", suspend);
    win.removeEventListener("pagehide", suspend);
    composing = before = null;
    spans = protectedParts = [];
    source.ownerDocument.removeEventListener("visibilitychange", suspend);
    raw = masked = source.value = "";
    pending = result = parsed = null;
    changes.clear();
    history.reset({ text: "" });
    receipts.clear();
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  paint(0, 0);
  return {
    get dirty() {
      return dirty();
    },
    get revision() {
      return revision;
    },
    get selectionRevision() {
      return selectionRevision;
    },
    inspectInput() {
      return {
        dirty: dirty(),
        occupied: dirty(),
        revision,
        selectionRevision,
        title: t("Source"),
        modes: [],
        position,
      };
    },
    acceptInput(slice, options = {}) {
      const refuse = (code) => ({ ok: false, code });
      const { transferId, slot, mode, targetRevision, selectionRevision: sel } = options;
      if (
        !alive() || options.signal?.aborted ||
        targetRevision != null && targetRevision !== revision ||
        sel != null && sel !== selectionRevision
      ) return refuse("TARGET_CHANGED");
      if (
        slice?.sourceTool !== "selection" || slice.kind !== "text" ||
        typeof slice.text !== "string" || !slice.text || slice.slot && slice.slot !== "input" ||
        slot && slot !== "input" || mode && mode !== "replace"
      ) return refuse("UNSUPPORTED_TYPE");
      if (transferId != null && (!validId(transferId) || receipts.has(transferId))) {
        return refuse("STALE_RESULT");
      }
      if (
        dirty() &&
        (!validId(transferId) || mode !== "replace" || targetRevision !== revision ||
          sel !== selectionRevision)
      ) return refuse("TARGET_DIRTY");
      if (byteLength(slice.text) > LIMITS.selectionBytes) return refuse("LIMIT_EXCEEDED");
      try {
        input(slice.text, true);
        if (transferId) receipts.add(transferId);
        return true;
      } catch (e) {
        return refuse(e.code || "UNSUPPORTED_TYPE");
      }
    },
    download,
    suspend,
    dispose,
  };
}
