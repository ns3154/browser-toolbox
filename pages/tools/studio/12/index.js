// SPDX-License-Identifier: GPL-3.0-or-later
import { choose } from "../shared/dialogs.js";
import { validateLogDownload } from "../shared/files.js";
import { assertInputBudget, diagnostic, LIMITS } from "../shared/limits.js";
import {
  displayRows,
  exportLog,
  filter,
  lineAt,
  parseLine,
  ranges,
  readRows,
  selection,
} from "./model.js";
import { readSource } from "./reader.js";
import { virtualList } from "./list.js";

// 仅在两行前缀可核对、同一线程与同一请求且顺序明确时提示模板范围。
function isPair(rows) {
  if (rows.length !== 2 || rows.some((x) => x.includes("@"))) return false;
  const [a, b] = rows.map(parseLine);
  return !!(a?.thread && a.request && b && a.thread === b.thread && a.request === b.request &&
    /^==>\s*Preparing:\s*\S/.test(rows[0].slice(a.prefix)) &&
    /^==>\s*Parameters:/.test(rows[1].slice(b.prefix)));
}
function showPreview(body, slice, t, btn, node, target, buttons) {
  const { text, range } = slice;
  const pre = node("pre", "s12-original");
  pre.tabIndex = 0;
  const size = 16384;
  if (text.length <= size && slice.count <= 500) {
    const rows = node("div", "s12-proof");
    const nums = [];
    for (const [a, b] of range) for (let n = a; n <= b; n++) nums.push(n);
    const raw = text.split("\n");
    const pair = target === sql && isPair(raw);
    const info = node("div", "s12-preview-info");
    const count = node("strong", "s12-chip", t("LineCount", { n: slice.count }));
    info.append(count);
    const meta = raw.map((x) => parseLine(x.slice(0, 2048))).filter(Boolean);
    for (const [key, field] of [["Request", "request"], ["Thread", "thread"]]) {
      const ids = new Set(meta.map((m) => m[field]));
      if (ids.size === 1 && meta[0][field]) {
        info.append(node("span", "s12-chip", t(key) + " · " + meta[0][field]));
      }
    }
    let emails = 0;
    raw.forEach((line, i) => {
      if (i) pre.append("\n");
      const item = node("span", "s12-proof-line");
      item.dataset.number = nums[i];
      const value = node("span", "s12-proof-text");
      const prefix = parseLine(line.slice(0, 2048))?.prefix ?? 0;
      if (prefix) value.append(node("span", "s12-prefix", line.slice(0, prefix)));
      const message = node(pair ? "strong" : "span", "s12-message");
      value.append(message);
      let start = 0;
      for (const match of line.matchAll(/[\w.+%-]{1,64}@[\w.-]{1,253}\.[a-zA-Z]{2,63}/g)) {
        emails++;
        if (match.index < prefix) continue;
        message.append(
          line.slice(Math.max(prefix, start), match.index),
          node("mark", "", match[0]),
        );
        start = match.index + match[0].length;
      }
      message.append(line.slice(Math.max(prefix, start)));
      item.append(value);
      pre.append(item);
    });
    if (emails) info.append(node("strong", "s12-mail-count", t("Emails", { n: emails })));
    body.append(info);
    buttons.append(
      node(
        "span",
        "s12-target",
        t(pair ? "PairTarget" : target === mask ? "RawTarget" : "FixedRange"),
      ),
    );
    rows.append(pre);
    body.append(rows);
    return;
  }
  const label = node("span");
  const prev = btn("prev-part", "‹", () => show(Math.max(0, start - size)), { title: t("Prev") });
  const next = btn("next-part", "›", () => show(end), { title: t("Next") });
  let start, end;
  function show(offset) {
    start = offset;
    if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
    end = Math.min(text.length, start + size);
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
    pre.textContent = text.slice(start, end);
    label.textContent = t("Part", { a: start + 1, b: end, n: text.length });
    prev.disabled = start === 0;
    next.disabled = end === text.length;
    pre.scrollTop = 0;
  }
  show(0);
  body.append(prev, label, next, pre);
}

const sql = "sql.restore", mask = "data.mask";
const formatRange = (spans) => spans.map(([a, b]) => a === b ? a : a + "–" + b).join(", ");
function fresh(source = null) {
  return {
    source,
    selected: new Set(),
    folded: new Set(),
    query: {
      request: "",
      thread: "",
      from: "",
      to: "",
      level: "",
      search: "",
      regex: false,
      plain: !!source && !source.index.recognized,
      only: false,
      context: 0,
      wrap: false,
    },
    current: 0,
    result: null,
    scroll: [0, 0],
  };
}

export function mount(ctx) {
  const { node } = ctx;
  const received = new Set();
  const t = (key, values) => ctx.t("studio12" + key, values);
  let state = fresh(),
    previous,
    next,
    timer,
    composing = false,
    pending = false,
    sending = false,
    disposed = false;
  let hits = [], hidden = 0, view, phase = "empty", prepared, dialog;
  const main = node("section", "s12-main"),
    head = node("div", "s12-head"),
    list = node("div", "s12-list");
  const dock = node("div", "s12-dock"),
    summary = node("strong", "s12-summary"),
    empty = node("div", "s12-empty", t("Empty"));
  list.tabIndex = 0;
  list.setAttribute("aria-label", t("Content"));
  ctx.localNote.textContent = t("Local");
  function btn(cls, label, run, options = {}) {
    const el = ctx.button(label, run, { small: true, ...options });
    el.classList.add("s12-" + cls);
    return el;
  }
  const fields = {};
  function field(name, key, type = "search") {
    const el = node("input", "s12-" + name);
    el.type = type;
    el.name = name;
    el.placeholder = t(key);
    el.autocomplete = "off";
    el.spellcheck = false;
    el.setAttribute("aria-label", t(key));
    el.addEventListener("compositionstart", () => {
      composing = true;
      invalidate();
    });
    el.addEventListener("compositionend", () => {
      composing = false;
      update(name, el.value);
    });
    el.addEventListener("input", (e) => {
      if (!composing && !e.isComposing) update(name, el.value);
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !composing && !e.isComposing) {
        e.preventDefault();
        if (phase === "ready" && name === "search") navigate(e.shiftKey ? -1 : 1);
        else recalculate();
      }
    });
    fields[name] = el;
    return el;
  }
  function toggle(name, key) {
    const el = btn(name, t(key), () => update(name, !state.query[name]));
    fields[name] = el;
    return el;
  }
  const file = node("input", "s12-file");
  file.type = "file";
  file.hidden = true;
  file.addEventListener("change", () => {
    const input = file.files[0];
    file.value = "";
    if (input) load(input, false);
  });
  const undo = btn("undo", t("Undo"), () => history(false));
  const redo = btn("redo", t("Redo"), () => history(true));
  const clear = btn("clear", t("Clear"), () => load(null, false), { variant: "ghost" });
  const stop = btn("stop", t("Stop"), stopTask, { variant: "danger-outline" });
  const retry = btn("retry", t("Retry"), () => recalculate());
  ctx.actions.append(
    undo,
    redo,
    btn("paste", t("Paste"), paste),
    file,
    btn("import", t("Import"), () => file.click()),
    clear,
    stop,
    retry,
  );
  const levels = ctx.segments(
    t("Level"),
    [["", t("All")], ...["INFO", "DEBUG", "ERROR", "WARN", "TRACE", "FATAL"].map((x) => [x, x])],
    "",
    (v) => update("level", v),
  );
  function filterGroup(label, ...inputs) {
    const group = node("div", "s12-filter");
    const clearField = btn("clear-" + inputs[0].name, "×", () => {
      for (const input of inputs) state.query[input.name] = "";
      update(inputs[0].name, "");
      inputs[0].focus();
    });
    clearField.setAttribute("aria-label", t("ClearField", { field: t(label) }));
    group.append(node("span", "", t(label)), inputs[0]);
    if (inputs.length > 1) group.append("–", inputs[1]);
    group.append(clearField);
    return group;
  }
  const time = filterGroup("Time", field("from", "From", "text"), field("to", "To", "text"));
  time.classList.add("s12-time");
  const match = node("span", "s12-match");
  const prev = btn("prev", "↑", () => navigate(-1), { title: t("Prev") });
  const after = btn("next", "↓", () => navigate(1), { title: t("Next") });
  prev.setAttribute("aria-label", t("Prev"));
  after.setAttribute("aria-label", t("Next"));
  const context = btn(
    "context",
    "",
    () => update("context", state.query.context ? 0 : Number(radius.value)),
  );
  const radius = ctx.select(
    t("ContextSize"),
    [1, 2, 3, 5, 10, 20].map((n) => [String(n), "±" + n]),
    "2",
    (v) => {
      if (state.query.context) update("context", Number(v));
    },
  );
  radius.classList.add("s12-radius");
  ctx.toolbar.classList.add("s12-toolbar");
  ctx.toolbar.append(
    filterGroup("Request", field("request", "Request", "text")),
    filterGroup("Thread", field("thread", "Thread", "text")),
    time,
    levels.element,
    field("search", "Search"),
    toggle("regex", "Regex"),
    match,
    prev,
    after,
    toggle("only", "Only"),
    toggle("plain", "Plain"),
    toggle("wrap", "Wrap"),
    context,
    radius,
  );
  const reset = btn("reset", t("Reset"), () => {
    state.selected.clear();
    picked();
  });
  const copy = btn("copy", "", () => output("copy")),
    save = btn("export", t("Export"), () => output("export"));
  const toSQL = btn("sql", "", () => output(sql), { primary: true }),
    toMask = btn("mask", "", () => output(mask), { primary: true });
  dock.append(summary, reset, copy, save);
  if (ctx.canHandoff(sql)) dock.append(toSQL);
  if (ctx.canHandoff(mask)) dock.append(toMask);
  main.append(head, list, empty, dock);
  ctx.board.append(main);
  const virtual = virtualList(ctx, list, head, t, {
    pick(n) {
      if (phase !== "ready" || pending) return;
      const s = state.selected;
      if (!s.delete(n)) s.add(n);
      picked();
    },
    stack(a, b) {
      if (phase !== "ready" || pending) return;
      let all = true;
      for (let n = a + 1; n <= b; n++) {
        if (!state.selected.has(n)) {
          all = false;
          break;
        }
      }
      for (let n = a + 1; n <= b; n++) {
        if (all) state.selected.delete(n);
        else state.selected.add(n);
      }
      picked();
    },
    fold(n) {
      if (phase !== "ready" || pending) return;
      if (!state.folded.delete(n)) state.folded.add(n);
      ctx.changed("options");
      state.layout = null;
      state.current = 0;
      render();
    },
    fail() {
      failure("READ_FAILED");
    },
  });
  function controls() {
    const q = state.query;
    for (const [k, el] of Object.entries(fields)) {
      if (typeof q[k] === "boolean") el.setAttribute("aria-pressed", String(q[k]));
      else if (el.value !== q[k]) el.value = q[k];
      el.disabled = !state.source || (q.plain && ["request", "thread", "from", "to"].includes(k));
    }
    for (const group of ctx.toolbar.querySelectorAll(".s12-filter")) {
      const inputs = [...group.querySelectorAll("input")];
      const active = inputs.some((el) => el.value && !el.disabled);
      group.classList.toggle("s12-applied", active);
      group.lastElementChild.hidden = !active;
    }
    levels.set(q.level);
    for (const [level, button] of levels.buttons) {
      button.disabled = q.plain || !state.source;
      button.hidden = ["WARN", "TRACE", "FATAL"].includes(level) &&
        !state.source?.index.words.includes(level);
    }
    context.textContent = t(q.context ? "Collapse" : "Context");
    context.setAttribute("aria-pressed", String(!!q.context));
    context.disabled = radius.disabled = !state.source;
    if (q.context) radius.value = String(q.context);
    if (!q.plain) {
      head.replaceChildren(
        ...["Line", "Entry", "Time", "Level", "Thread", "Request", "Content"].map((k) =>
          node("span", "", t(k))
        ),
      );
    } else head.replaceChildren(node("span", "", t("Line")), node("span", "", t("Content")));
    head.classList.toggle("s12-plain", q.plain);
    clear.disabled = !state.source;
    undo.hidden = !previous;
    redo.hidden = !next;
  }
  function setPhase(value) {
    phase = main.dataset.phase = value;
    const ready = value === "ready";
    stop.hidden = !(pending || value === "working" || value === "waiting");
    retry.hidden = !state.source || value !== "error" && value !== "stopped";
    prev.disabled = after.disabled = !ready || pending || !hits.length;
    match.hidden = !state.query.search || !ready;
    match.textContent = (hits.length ? state.current + 1 : 0) + " / " + hits.length;
    for (const el of [reset, copy, save, toSQL, toMask]) {
      el.disabled = !ready || pending || sending || !state.selected.size;
    }
    list.inert = !ready || pending;
    list.hidden = !state.source || ready && !view?.rows.length;
    empty.hidden = !list.hidden;
    empty.textContent = t(state.source ? "None" : "Empty");
    dock.hidden = head.hidden = !state.source;
  }
  function invalidate() {
    prepared = null;
    clearTimeout(timer);
    dialog?.abort();
    pending = false;
    ctx.changed("options");
    state.result = null;
    state.layout = null;
    state.current = 0;
    virtual.clear();
    hits = [];
    view = null;
    setPhase("waiting");
    ctx.status(t("Waiting"));
    ctx.stats();
  }
  function update(name, value) {
    if (!state.source) return;
    state.layout = null;
    state.query[name] = value;
    if (
      ["context", "wrap", "only"].includes(name) && state.result && !pending && phase === "ready"
    ) {
      ctx.changed("options");
      controls();
      render(!!view?.current);
      return;
    }
    invalidate();
    controls();
    if (!composing) timer = setTimeout(recalculate, 180);
  }
  function failure(code) {
    if (disposed || !ctx.isCurrent()) return;
    pending = false;
    state.result = null;
    state.layout = null;
    setPhase(code === "CANCELLED" ? "stopped" : "error");
    const reason = ({
      SYNTAX: "Syntax",
      TIMEOUT: "Timeout",
      CANCELLED: "Stopped",
      LIMIT_EXCEEDED: "Limit",
      TIME: "BadTime",
      EMPTY: "Blank",
      MULTILINE: "Multiline",
      READ_FAILED: "ReadError",
    })[code] ?? "Failed";
    ctx.status(t(reason), { error: code !== "CANCELLED" });
  }
  function stopTask() {
    clearTimeout(timer);
    dialog?.abort();
    ctx.changed("options");
    prepared = null;
    virtual.stop();
    failure("CANCELLED");
  }
  async function recalculate() {
    clearTimeout(timer);
    if (!state.source || composing || disposed || !ctx.isCurrent()) return;
    pending = false;
    setPhase("working");
    ctx.status(t("Working"));
    const job = ctx.startJob(), q = { ...state.query };
    try {
      if (
        !q.plain && [q.from, q.to].some((x) => x && !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(x))
      ) throw diagnostic("TIME");
      const result = await filter(state.source, q, job.signal, (a, b) => {
        if (job.current() && a) ctx.status(t("Window", { a, b }));
      });
      if (!job.current()) return;
      state.layout = null;
      state.result = result;
      render(true);
    } catch (error) {
      if (job.current()) failure(error.code);
    }
  }
  function render(reveal = false, selectionOnly = false) {
    const { source, result, query: q, folded, selected } = state;
    if (!source || !result) return;
    hits = result.hits.filter((h) => {
      if (q.plain || !folded.size) return true;
      const m = lineAt(source.index, h.n);
      return m.owner === h.n || !folded.has(m.owner);
    });
    if (state.current >= hits.length) state.current = 0;
    const byLine = new Map();
    for (const h of hits) {
      if (!byLine.has(h.n)) byLine.set(h.n, []);
      byLine.get(h.n).push(h);
    }
    const display = state.layout ??= displayRows(source.index, { ...result, hits }, {
      ...q,
      only: q.only && !!q.search,
      folded,
    });
    view = {
      ...display,
      ...q,
      source,
      selected,
      byLine,
      current: hits[state.current],
      folded,
      reveal,
    };
    hidden = 0;
    for (const n of selected) {
      let lo = 0, hi = display.rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (display.rows[mid] < n) lo = mid + 1;
        else hi = mid;
      }
      if (display.rows[lo] !== n) hidden++;
    }
    const count = selected.size;
    summary.textContent = count
      ? t("Range", { range: formatRange(ranges(selected)), n: count })
      : t("Hint");
    if (count) {
      const note = node("span", "s12-scope", t("FixedRange"));
      summary.append(note);
      if (count === 2) {
        const nums = [...selected].sort((a, b) => a - b);
        const small = nums.every((n) => {
          const m = lineAt(source.index, n);
          return m.owner === n && m.last === n && m.end - m.start <= 8192;
        });
        if (small) {
          readRows(source, nums, ctx.signal).then((rows) => {
            if (note.isConnected && isPair(rows)) {
              note.classList.add("s12-pair");
              note.textContent = t("PairOnly") + " · " + t("FixedRange");
            }
          }).catch(() => {/* 选区提示读取失败时仅保留范围，实际输出独立校验。 */});
        }
      }
    }
    if (hidden) summary.append(" · " + t("Hidden", { n: hidden }));
    summary.classList.toggle("s12-warning", !!hidden);
    copy.textContent = t("Copy", { n: count });
    toSQL.textContent = t("Sql", { n: count });
    toMask.textContent = t("Mask", { n: count });
    const withStack = [...selected].some((n) => lineAt(source.index, n).owner !== n);
    toSQL.classList.toggle("btn-primary", !withStack || !toMask.isConnected);
    toMask.classList.toggle("btn-primary", withStack || !toSQL.isConnected);
    const omitted = result.hidden;
    const reason = ["Request", "Thread", "Level"].filter((_, i) => result.reasons & (1 << i)).map(
      (k) => t(k),
    ).join(" / ");
    const excluded = result.excludedRequest && result.excludedRequest.length <= 48
      ? t("Excluded", { filters: reason, id: result.excludedRequest, n: result.excludedCount })
      : "";
    head.lastElementChild.textContent = t("Content") + (excluded ? " · " + excluded : "") +
      (omitted.length
        ? " · " +
          t("Omitted", {
            lines: omitted.join(" / ") + (result.excludedCount > omitted.length ? " …" : ""),
          })
        : "");
    setPhase("ready");
    ctx.status(
      t("Stats", {
        entries: result.entries,
        lines: result.rows.length,
        stack: result.rows.length - result.entries,
      }),
      { ok: true },
    );
    ctx.stats(
      !source.index.recognized ? t("Unknown") : "",
      q.search ? t("Hits", { n: hits.length, line: view.current?.n ?? "—" }) : t("Return"),
      source.file.size + " B",
    );
    virtual.show(view, reveal ? view.current?.n : null, selectionOnly);
  }
  function picked() {
    prepared = null;
    ctx.changed("selection");
    render(false, true);
  }
  function navigate(step) {
    if (!hits.length || phase !== "ready") return;
    state.current = (state.current + step + hits.length) % hits.length;
    render(true);
  }
  const scroll = () => [list.scrollTop, list.scrollLeft];
  function restore([y, x]) {
    list.scrollTop = y;
    list.scrollLeft = x;
  }
  function snapshot() {
    state.scroll = scroll();
    state.layout = null;
    return state;
  }
  function apply(value) {
    clearTimeout(timer);
    ctx.changed();
    ctx.changed("selection");
    dialog?.abort();
    prepared = null;
    pending = false;
    composing = false;
    state = value;
    ctx.setDirty(!!state.source?.dirty);
    virtual.clear();
    controls();
    ctx.stats();
    if (!state.source) {
      setPhase("empty");
      ctx.status(t("Empty"));
      return;
    }
    if (state.result) render();
    else recalculate();
    restore(state.scroll);
  }
  function replace(source) {
    previous = snapshot();
    next = null;
    apply(fresh(source));
  }
  function history(forward) {
    if (composing) return;
    if (forward && next) {
      previous = snapshot();
      const value = next;
      next = null;
      apply(value);
    } else if (!forward && previous) {
      next = snapshot();
      const value = previous;
      previous = null;
      apply(value);
    }
  }
  ctx.root.addEventListener("paste", (e) => {
    if (e.target.matches("input,textarea") || composing) return;
    const text = e.clipboardData?.getData("text/plain");
    if (text) {
      e.preventDefault();
      load(text, true);
    }
  });
  ctx.root.addEventListener("keydown", (e) => {
    if (e.isComposing || composing || e.target.matches("input,textarea,select")) return;
    if ((e.metaKey || e.ctrlKey) && ["z", "y"].includes(e.key.toLowerCase())) {
      e.preventDefault();
      history(e.shiftKey || e.key.toLowerCase() === "y");
    } else if (e.key === "Escape" && !stop.hidden) stopTask();
  });
  async function downloadLog(blob, name, signal) {
    const version = ctx.revision();
    const data = blob.size > LIMITS.archiveBytes ? await validateLogDownload(blob, signal) : blob;
    return !signal.aborted && ctx.current(version) && ctx.download(data, name);
  }
  function download() {
    return !!state.source && downloadLog(state.source.file, "original.log", ctx.signal);
  }
  async function load(input, dirty) {
    if (composing) return;
    prepared = null;
    clearTimeout(timer);
    ctx.changed();
    pending = true;
    setPhase("working");
    const job = ctx.startJob();
    ctx.status(t("Working"));
    try {
      if (dirty) assertInputBudget("log.view", input);
      const file = dirty ? new Blob([input]) : input;
      const source = file
        ? await readSource(file, job.signal, (done) => {
          if (job.current()) ctx.status(t("Progress", { n: Math.floor(done / file.size * 100) }));
        })
        : null;
      if (!job.current()) return;
      if (source) source.dirty = dirty;
      if (
        state.source &&
        !await ctx.guard({
          title: t(file ? "Replace" : "Clear"),
          message: t("Guard", {
            name: state.source.file.name || "original.log",
            n: state.source.index.size,
          }),
          confirm: t(file ? "Replace" : "Clear"),
          download,
        })
      ) {
        if (job.current()) {
          pending = false;
          state.result ? render() : recalculate();
        }
        return;
      }
      if (job.current()) replace(source);
    } catch (error) {
      if (job.current()) failure(error.code);
    }
  }
  async function paste() {
    const version = ctx.revision();
    const input = node("textarea", "s12-input");
    input.spellcheck = false;
    input.autocomplete = "off";
    input.autofocus = true;
    input.setAttribute("aria-label", t("Paste"));
    const ok = await choose({
      signal: ctx.signal,
      title: t("Paste"),
      options: [{ value: "load", text: t("Load"), primary: true }],
      content(body) {
        body.append(input);
      },
    });
    if (ok && ctx.current(version)) await load(input.value, true);
  }
  function inspectInput() {
    const v = ctx.revision();
    return {
      occupied: !!state.source,
      dirty: !!state.source?.dirty,
      revision: v.input + v.options,
      selectionRevision: v.selection,
      modes: [],
    };
  }
  function eligible(slice, o) {
    const now = inspectInput();
    return !disposed && !pending && !composing && !sending && ctx.isCurrent() &&
      !o.signal?.aborted &&
      slice?.sourceTool === "selection" && slice.kind === "text" && slice.slot === "input" &&
      typeof slice.text === "string" && !!slice.text &&
      o.mode === "replace" && o.slot === "input" && typeof o.transferId === "string" &&
      !!o.transferId && !received.has(o.transferId) &&
      now.revision === o.targetRevision && now.selectionRevision === o.selectionRevision;
  }
  async function prepareInput(slice, o) {
    if (!eligible(slice, o)) return false;
    assertInputBudget("log.view", slice.text);
    const version = ctx.revision(), text = slice.text, id = o.transferId;
    const source = await readSource(new Blob([text]), o.signal ?? ctx.signal);
    if (!eligible(slice, o) || !ctx.current(version) || slice.text !== text) return false;
    source.dirty = true;
    prepared = { source, text, id, version, token: {} };
    return prepared.token;
  }
  function acceptInput(slice, o) {
    if (
      !prepared || prepared.token !== o.prepared || !eligible(slice, o) ||
      prepared.id !== o.transferId ||
      prepared.text !== slice.text || !ctx.current(prepared.version)
    ) return false;
    received.add(o.transferId);
    replace(prepared.source);
    return true;
  }
  async function output(action) {
    if (phase !== "ready" || pending || composing || sending || !state.selected.size) return;
    const target = action === sql || action === mask ? action : null;
    if (target && !ctx.canHandoff(target)) return;
    const origin = document.activeElement;
    const version = ctx.revision(), job = ctx.startJob(), before = inspectInput();
    pending = true;
    setPhase("ready");
    dialog = new AbortController();
    const signal = AbortSignal.any([job.signal, dialog.signal]);
    try {
      const spans = ranges(state.selected);
      if (
        hidden &&
        !await ctx.guard({
          title: t("Hidden", { n: hidden }),
          message: summary.textContent,
          confirm: t("Continue"),
        })
      ) return;
      if (!job.current()) return;
      if (action === "export") {
        if (!await downloadLog(exportLog(state.source, state.selected), "selection.log", signal)) {
          throw diagnostic("FAILED");
        }
        return;
      }
      const slice = await selection(state.source, state.selected, target, signal);
      if (!job.current()) return;
      if (action === "copy") {
        if (!await ctx.copy(slice.text) && job.current()) {
          ctx.status(t("CopyError"), { error: true });
        }
        return;
      }
      const text = t(target === sql ? "Sql" : "Mask", { n: slice.count });
      const ok = await choose({
        title: t(target === sql ? "SqlPreview" : "MaskPreview"),
        message: t("Range", { range: formatRange(slice.range), n: slice.count }),
        signal,
        className: "s12-preview",
        content(body, finish, buttons) {
          showPreview(body, slice, t, btn, node, target, buttons);
          buttons.append(btn("send", text, () => finish(true), { primary: true }));
        },
      });
      if (
        !ok || !job.current() || composing || !ctx.current(version) || !ctx.canHandoff(target) ||
        JSON.stringify(spans) !== JSON.stringify(ranges(state.selected))
      ) return;
      sending = true;
      await ctx.handoff(target, {
        ...slice,
        sourceRevision: before.revision,
        selectionRevision: before.selectionRevision,
      }, { slot: "input" });
    } catch (error) {
      if (job.current()) {
        ctx.status(
          t(
            error.code === "LIMIT_EXCEEDED" ? "Limit" : error.code === "EMPTY" ? "Blank" : "Failed",
          ),
          { error: true },
        );
      }
    } finally {
      sending = false;
      if (ctx.current(version)) {
        pending = false;
        setPhase(phase);
      } else if (ctx.isCurrent() && !pending) setPhase(phase);
      if (
        ctx.isCurrent() && origin?.isConnected && document.activeElement === document.body &&
        !origin.disabled
      ) origin.focus({ preventScroll: true });
    }
  }
  controls();
  setPhase("empty");
  ctx.status(t("Empty"));
  return {
    inspectInput,
    prepareInput,
    acceptInput,
    download,
    get dirty() {
      return inspectInput().dirty;
    },
    get revision() {
      return inspectInput().revision;
    },
    get selectionRevision() {
      return inspectInput().selectionRevision;
    },
    get busy() {
      return pending || composing;
    },
    saveState: scroll,
    restoreState: restore,
    suspend() {
      clearTimeout(timer);
      dialog?.abort();
      prepared = null;
      virtual.stop();
      pending = false;
    },
    resume() {
      if (state.result && phase === "ready") render();
      else if (state.source && phase !== "stopped" && phase !== "error") recalculate();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      dialog?.abort();
      virtual.dispose();
      prepared =
        previous =
        next =
        view =
          null;
      state = fresh();
      ctx.cancelJob();
    },
  };
}
