// SPDX-License-Identifier: GPL-3.0-or-later
import { calculate } from "./task.js";
import { receive, rules } from "./model.js";
import { assertInputBudget, LIMITS } from "../shared/limits.js";

const formats = ["Text", "Log", "Json", "Request", "Csv", "Tsv"];
const extensions = {
  Log: "log",
  Json: "json",
  Csv: "csv",
  Tsv: "tsv",
  Text: "txt",
  Request: "txt",
};
const dots = "••••••••••";
const blank = () => ({ text: "", format: "Text", start: 0, end: 0 });

// 仅构造本次可见的文本片段，隐藏时不向节点、属性或读屏名称写入敏感值。
function paint(ctx, body, text, marks, numbers, visible, source, keptLabel) {
  const { node } = ctx;
  const top = body.scrollTop;
  body.replaceChildren();
  let line = 0, row, shown = 0;
  const fragments = [];
  let pos = 0;
  for (const mark of marks) {
    fragments.push([text.slice(pos, mark.start), ""]);
    const warn = source || mark.kept;
    const raw = text.slice(mark.start, mark.end);
    const masked = source ? dots : keptLabel;
    fragments.push([
      warn && !visible ? raw.replace(/[^\r\n]+/g, masked) : raw,
      warn ? "s14-raw" : "s14-safe",
    ]);
    pos = mark.end;
  }
  fragments.push([text.slice(pos), ""]);
  function next() {
    const n = numbers?.[line] ?? line + 1;
    const wrap = node("div", "s14-row");
    row = node("span", "s14-line");
    row.dataset.line = String(n);
    wrap.append(node("span", "s14-number", n), row);
    body.append(wrap);
    line++;
  }
  let part = 0, index = 0;
  function more() {
    const end = shown + 250;
    while (part < fragments.length) {
      const [chunk, style] = fragments[part];
      if (!row) next();
      const breaks = /\r\n?|\n/g;
      breaks.lastIndex = index;
      const m = breaks.exec(chunk);
      const str = chunk.slice(index, m ? m.index : chunk.length);
      if (str) row.append(style ? node("mark", style, str) : str);
      if (m) {
        index = breaks.lastIndex;
        row = null;
        if (++shown >= end) {
          const expand = ctx.button(ctx.t("studio14More"), () => {
            expand.remove();
            more();
          });
          body.append(expand);
          break;
        }
      } else {
        part++;
        index = 0;
      }
    }
  }
  more();
  body.scrollTop = top;
}

export function mount(ctx) {
  const { node, root, board, toolbar, footer, signal } = ctx;
  const doc = root.ownerDocument, win = doc.defaultView;
  const t = (key, vars) => ctx.t("studio14" + key, vars);
  const btn = (name, label, fn, primary = false) => {
    const el = ctx.button(label, fn, { small: true, primary });
    el.classList.add("s14-" + name);
    return el;
  };
  const listen = (target, event, fn) =>
    target.addEventListener(event, fn, { capture: true, signal });
  let draft = blank(), past = [], future = [], lastEdit = 0;
  let plan = null,
    result = null,
    review = null,
    revision = 0,
    selectionRevision = 0,
    generation = 0;
  let compositionBase = null,
    explicit = false,
    editing = false,
    revealed = false,
    composing = false,
    timer,
    delay,
    disposed = false,
    suspended = false;
  let exceptions = new Set(),
    hitPage = 0,
    active = [...rules],
    strategy = "Partial",
    protect = true;
  const transfers = new Set();
  const current = () => !disposed && !suspended && !signal.aborted && ctx.isCurrent();
  const reveal = btn("reveal", t("Show"), () => {
    if (revealed || explicit) hide();
    else show(false);
  });
  ctx.actions.append(reveal);
  ctx.localNote.textContent = t("Local");
  const source = ctx.panel(t("Source")),
    resultPane = ctx.panel(t("Result"), { result: true }),
    hits = ctx.panel(t("Hits"), { result: true });
  const panes = { source, result: resultPane, hits };
  for (const [id, p] of Object.entries(panes)) {
    p.element.classList.add("s14-" + id);
    p.body.tabIndex = 0;
    p.body.setAttribute("aria-label", p.element.getAttribute("aria-label"));
    board.append(p.element);
  }
  board.classList.add("s14-board");
  // 宽屏两条分隔线共用边界，始终留出可操作的中间结果栏。
  const widths = [36, 73];
  const separators = [source, resultPane].map((pane, index) => {
    const bar = node("div", "s14-divider");
    bar.tabIndex = 0;
    bar.setAttribute("role", "separator");
    bar.setAttribute("aria-orientation", "vertical");
    bar.setAttribute("aria-label", t(index ? "Result" : "Source"));
    const update = (value) => {
      const low = index ? widths[0] + 24 : 22, high = index ? 80 : widths[1] - 24;
      widths[index] = Math.max(low, Math.min(high, value));
      board.style.setProperty("--s14-left", widths[0] + "%");
      board.style.setProperty("--s14-right", widths[1] + "%");
      for (const sync of separators) sync();
    };
    bar.addEventListener("keydown", (e) => {
      const v =
        ({ Home: 0, End: 100, ArrowLeft: widths[index] - 2, ArrowRight: widths[index] + 2 })[e.key];
      if (typeof v === "number") {
        e.preventDefault();
        update(v);
      }
    });
    bar.addEventListener("pointerdown", (e) => bar.setPointerCapture(e.pointerId));
    bar.addEventListener("pointermove", (e) => {
      if (!bar.hasPointerCapture(e.pointerId)) return;
      const rect = board.getBoundingClientRect();
      update(Math.round((e.clientX - rect.left) * 100 / rect.width));
    });
    pane.element.append(bar);
    return () => {
      bar.setAttribute("aria-valuemin", String(index ? widths[0] + 24 : 22));
      bar.setAttribute("aria-valuemax", String(index ? 80 : widths[1] - 24));
      bar.setAttribute("aria-valuenow", String(widths[index]));
    };
  });
  separators.forEach((sync) => sync());
  const tabs = ctx.segments(
    t("Panels"),
    [["source", t("Source")], ["result", t("Result")], ["hits", t("Hits")]],
    "source",
    selectPanel,
  );
  tabs.element.classList.add("s14-tabs");
  for (const [id, item] of tabs.buttons) item.classList.add("s14-tab-" + id);
  function selectPanel(id) {
    tabs.set(id);
    board.dataset.panel = id;
  }
  selectPanel("source");
  const controls = node("div", "s14-rules"), advanced = node("div", "s14-extra");
  const menu = btn("menu", t("Rules") + " ▾", () => {
    const open = controls.classList.toggle("s14-open");
    menu.setAttribute("aria-expanded", String(open));
    if (!open) {
      advanced.hidden = true;
      custom.setAttribute("aria-expanded", "false");
    }
  });
  toolbar.classList.add("s14-toolbar");
  toolbar.append(tabs.element, menu, controls, advanced);
  const format = ctx.select(t("Format"), formats.map((k) => [k, t(k)]), "Text", (v) => {
    draft = { ...draft, format: v };
    protect = true;
    protection.checked = true;
    change();
  });
  format.classList.add("s14-format");
  controls.append(node("span", "ctrl-label", t("Rules")));
  for (const name of rules) {
    const button = btn(name, t(name), () => {
      active = active.includes(name) ? active.filter((x) => x !== name) : [...active, name];
      button.setAttribute("aria-pressed", String(active.includes(name)));
      change();
    });
    button.setAttribute("aria-pressed", "true");
    controls.append(button);
  }
  advanced.hidden = true;
  const custom = btn("custom", "+ " + t("Custom"), () => {
    advanced.hidden = !advanced.hidden;
    custom.setAttribute("aria-expanded", String(!advanced.hidden));
    if (!advanced.hidden) fields.focus();
  });
  const mode = ctx.segments(
    t("Strategy"),
    ["Partial", "Alias", "Whole"].map((k) => [k, t(k)]),
    strategy,
    (v) => {
      strategy = v;
      change();
    },
  );
  controls.append(custom, node("span", "ctrl-label", t("Strategy")), mode.element, format);
  function option(name) {
    const label = node("label", "", t(name)), input = node("input", "s14-" + name);
    input.maxLength = name === "Substitute" ? 128 : LIMITS.regexUnits;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.addEventListener("input", () => change("options", true));
    label.append(input);
    advanced.append(label);
    return input;
  }
  const fields = option("Fields"), pattern = option("Pattern"), substitute = option("Substitute");
  const protection = node("input", "s14-protect");
  protection.type = "checkbox";
  protection.checked = true;
  const protectLabel = node("label", "s14-protection");
  protectLabel.append(protection, t("Protect"));
  protection.addEventListener("change", () => {
    protect = protection.checked;
    change();
  });
  controls.append(protectLabel);
  const edit = btn("edit", t("Edit"), () => show(true));
  const undo = btn("undo", t("Undo"), () => move(false)),
    redo = btn("redo", t("Redo"), () => move(true));
  const clear = btn("clear", t("Clear"), async () => {
    if (
      !draft.text ||
      !await ctx.guard({
        title: t("Clear"),
        message: t("ClearHint"),
        confirm: t("Clear"),
        download,
      })
    ) return;
    commit(blank());
    selectPanel("source");
  });
  source.actions.append(edit, undo, redo, clear);
  const editor = node("textarea", "s14-input");
  editor.autocomplete = "off";
  editor.spellcheck = false;
  editor.placeholder = t("Paste");
  editor.setAttribute("aria-label", t("Source"));
  const note = node("span", "s14-message");
  note.setAttribute("role", "status");
  const check = node("input", "s14-review");
  check.type = "checkbox";
  const reviewLabel = node("label", "s14-approval"), scope = node("span");
  reviewLabel.append(check, scope);
  const copy = btn("copy", "", copyOutput, true), save = btn("download", "", download);
  const run = btn("run", t("Run"), () => change());
  const stop = btn("stop", t("Stop"), () => {
    invalidate();
    plan = null;
    updateVisibility();
    message(t("Stopped"), true);
  });
  const view = btn("view", t("View"), () => selectPanel("result"));
  footer.classList.add("s14-footer");
  footer.append(note, run, stop, reviewLabel, view, save, copy);
  const ext = () => extensions[draft.format];
  function message(text, error = false) {
    note.textContent = text;
    note.classList.toggle("s14-error", error);
  }
  function counts() {
    const kept = (plan?.hits ?? []).filter((h) => exceptions.has(h.id));
    return {
      lines: plan?.lines ?? 0,
      hits: plan?.hits.length ?? 0,
      count: kept.length,
      rows: [...new Set(kept.map((h) => h.line))].join(", "),
    };
  }
  // 输入、规则和例外交易都推进 generation。确认只绑定不可复用的当前输出对象。
  function valid() {
    return current() && !composing && result && review === result && check.checked &&
      review.generation === generation;
  }
  function lock() {
    save.disabled = copy.disabled = !valid();
    scope.textContent = t("Review", counts());
    check.disabled = !result;
    save.textContent = t("Download", { ext: ext() });
    copy.textContent = t("Copy", { lines: plan?.lines ?? 0 });
    run.hidden = !!result || !draft.text || !stop.hidden;
  }
  function announce() {
    const c = counts();
    const parts = [c.count ? t("Risk", c) : c.hits ? t("Warning") : t("None")];
    if (plan?.hits.some((h) => h.conflict)) parts.push(t("Conflict"));
    if (plan?.hits.some((h) => h.kind === "scalar" && !exceptions.has(h.id))) parts.push(t("Type"));
    if (result?.riskCount) parts.push(t(protect ? "Protected" : "Unsafe", { n: result.riskCount }));
    message(parts.join(" · "), !!c.count && !check.checked || !!result?.riskCount && !protect);
  }
  check.addEventListener("change", () => {
    review = check.checked ? result : null;
    lock();
    announce();
  });
  function blocked() {
    message(t("Locked"), true);
    return false;
  }
  function download() {
    if (!valid()) return blocked();
    const ok = ctx.download(
      result.output,
      "masked." + ext(),
      ({
        Json: "application/json",
        Csv: "text/csv",
        Tsv: "text/tab-separated-values",
      }[draft.format] ?? "text/plain") + ";charset=utf-8",
    );
    message(ok ? t("Saved", counts()) : t("Failed"), !ok);
    return ok;
  }
  async function copyOutput() {
    if (!valid()) return blocked();
    const snapshot = result;
    let ok = false;
    try {
      ok = await ctx.copy(snapshot.output);
    } catch { /* 剪贴板不可用，保持复核有效。 */ }
    if (valid() && snapshot === result) message(ok ? t("Copied", counts()) : t("Failed"), !ok);
  }

  function updateVisibility() {
    reveal.textContent = t(revealed || explicit && draft.text ? "Hide" : "Show");
    reveal.disabled = !draft.text;
    source.element.dataset.revealed = String(revealed || explicit && !!draft.text);
    source.detail.textContent = draft.text ? t(revealed || explicit ? "Visible" : "Hidden") : "";
    if (!editing) {
      editor.value = "";
      if (plan || revealed) {
        paint(ctx, source.body, draft.text, plan?.hits ?? [], draft.numbers, revealed, true, "");
      } else source.body.replaceChildren(node("p", "s14-info", t("Hidden")));
    }
    if (result) {
      paint(
        ctx,
        resultPane.body,
        result.output,
        result.marks,
        draft.numbers,
        revealed,
        false,
        t("Kept"),
      );
    }
    for (const el of hits.body.querySelectorAll(".s14-value")) {
      const h = plan.hits[Number(el.dataset.id)];
      el.textContent = revealed ? h.value : dots;
    }
  }
  function expire() {
    clearTimeout(timer);
    timer = setTimeout(hide, 30000);
  }
  function show(asEditor) {
    if (!current()) return;
    explicit = asEditor;
    editing = asEditor;
    revealed = !asEditor;
    if (editing) {
      editor.value = draft.text;
      source.body.replaceChildren(editor);
      editor.setSelectionRange(draft.start ?? 0, draft.end ?? 0);
      editor.focus();
    } else reveal.focus();
    expire();
    updateVisibility();
  }
  function hide() {
    clearTimeout(timer);
    if (!revealed && !editing) return;
    compositionBase = null;
    revealed = false;
    editing = false;
    explicit = false;
    composing = false;
    if (!draft.text) editor.value = "";
    updateVisibility();
    if (!draft.text) source.body.replaceChildren(editor);
  }
  function renderHits() {
    hits.body.replaceChildren();
    const c = counts();
    hits.detail.textContent = t("Counts", c);
    tabs.buttons.get("hits").textContent = t("Hits") + " " + c.hits;
    const groups = new Map();
    for (const h of plan.hits) {
      if (!groups.has(h.value)) groups.set(h.value, []);
      groups.get(h.value).push(h.id);
    }
    const list = plan.hits.slice(hitPage * 100, hitPage * 100 + 100);
    if (list.length) {
      const headings = node("div", "s14-columns");
      for (const name of ["Position", "Original", "Expected", "Action"]) {
        headings.append(node("strong", "", t(name)));
      }
      hits.body.append(headings);
    }
    for (const h of list) {
      const item = node("div", "s14-item"), head = node("div", "s14-head");
      const ids = groups.get(h.value);
      head.append(
        node("strong", "s14-kind", t(h.type) + " · " + h.group),
        node("span", "", t("Line", { n: h.line }) + " · " + h.start + "–" + h.end),
      );
      item.append(head);
      if (h.path) item.append(node("code", "s14-path", h.path));
      const row = node("div", "s14-pair"),
        value = node("span", "s14-value", revealed ? h.value : dots);
      value.dataset.id = h.id;
      const kept = exceptions.has(h.id);
      row.append(
        value,
        node("span", "s14-arrow", " → "),
        node("strong", kept ? "s14-raw" : "s14-safe", kept ? t("Kept") : h.replacement),
      );
      const single = btn("keep", kept ? t("Cancel") : t("Keep", { n: h.line }), () => {
        if (kept) exceptions.delete(h.id);
        else exceptions.add(h.id);
        recompute(h.id);
      });
      single.dataset.line = h.line;
      single.dataset.hit = h.id;
      single.setAttribute("aria-pressed", String(kept));
      item.append(row, single);
      if (ids.length > 1 && ids[0] === h.id) {
        item.append(btn("all", t("All", { n: ids.length }), () => {
          for (const id of ids) exceptions.add(id);
          recompute();
        }));
      }
      hits.body.append(item);
    }
    if (hitPage > 0) {
      hits.body.append(btn("previous", "← " + t("Hits"), () => {
        hitPage--;
        renderHits();
      }));
    }
    if ((hitPage + 1) * 100 < c.hits) {
      hits.body.append(btn("next", t("Hits") + " →", () => {
        hitPage++;
        renderHits();
      }));
    }
    if (c.count) {
      hits.body.append(
        node("p", "s14-risk", t("Risk", c)),
        btn("reset", t("Reset"), () => {
          exceptions.clear();
          recompute();
        }),
      );
    }
    if (strategy === "Alias") hits.body.append(node("p", "s14-info", t("AliasHint")));
    if (draft.numbers) {
      const trace = result.output.match(/\[(t-\d+)\]/)?.[1];
      if (trace && !plan.hits.some((h) => h.value.includes(trace))) {
        hits.body.append(node("p", "s14-info", t("Trace", { id: trace })));
      }
    }
    hits.body.append(
      node("p", "s14-info", c.hits ? t("Warning") : t("None")),
      btn("latest", t("View"), () => {
        selectPanel("result");
        resultPane.body.focus();
      }),
    );
  }

  function invalidate() {
    clearTimeout(delay);
    ctx.cancelJob();
    generation++;
    review = result = null;
    check.checked = false;
    stop.hidden = true;
    resultPane.body.replaceChildren();
    resultPane.detail.textContent = "";
    hits.body.replaceChildren();
    hits.detail.textContent = "";
    tabs.buttons.get("hits").textContent = t("Hits");
    lock();
  }
  function fail(e) {
    invalidate();
    plan = null;
    updateVisibility();
    const key = ({
      LIMIT_EXCEEDED: "Limit",
      SYNTAX: "RegexError",
      TIMEOUT: "Timeout",
      CANCELLED: "Stopped",
      INVALID_PATTERN: "RegexError",
      WORKER_ERROR: "Failed",
    })[e.code] ?? "Invalid";
    message(t(key) + (e.line ? " · " + t("Line", { n: e.line }) : ""), true);
  }
  function finish(output) {
    result = { ...output, generation };
    stop.hidden = true;
    resultPane.detail.textContent = (draft.format === "Json" ? t("ValidJson") + " · " : "") +
      t("Summary", counts());
    renderHits();
    updateVisibility();
    lock();
    announce();
  }
  function recompute(id) {
    revision++;
    ctx.changed("options");
    invalidate();
    plan = null;
    updateVisibility();
    stop.hidden = false;
    lock();
    message(t("Working"));
    const own = generation;
    void compute(false).then(() => {
      if (id !== undefined && current() && own === generation) {
        hits.body.querySelector('[data-hit="' + id + '"]')?.focus();
      }
    });
  }
  async function compute(reset = true) {
    if (!current() || !draft.text || composing) return;
    const own = generation, job = ctx.startJob();
    try {
      const next = await calculate({
        text: draft.text,
        exceptions,
        protect,
        disabled: reset ? rules.filter((k) => !active.includes(k)) : [],
        options: {
          format: draft.format,
          numbers: draft.numbers,
          strategy,
          fields: fields.value,
          pattern: pattern.value,
          substitute: substitute.value,
        },
      }, job.signal);
      if (!current() || generation !== own || job.signal.aborted || composing) return;
      plan = next.plan;
      exceptions = next.exceptions;
      finish(next.output);
    } catch (e) {
      if (current() && generation === own && !job.signal.aborted) fail(e);
    }
  }
  function change(type = "options", defer = false) {
    revision++;
    ctx.changed(type);
    ctx.setDirty(!!draft.text);
    plan = null;
    exceptions = new Set();
    hitPage = 0;
    invalidate();
    format.value = draft.format;
    protectLabel.hidden = !["Csv", "Tsv"].includes(draft.format);
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    clear.disabled = !draft.text;
    ctx.origin.textContent = draft.numbers
      ? t("Origin", { lines: draft.numbers.length, range: rangeText(draft.numbers) })
      : "";
    if (!draft.text) {
      editing = true;
      if (editor.parentNode !== source.body) source.body.replaceChildren(editor);
      editor.value = "";
    }
    updateVisibility();
    if (!draft.text) {
      message(t("Paste"));
      return;
    }
    message(t("Working"));
    stop.hidden = false;
    lock();
    if (defer) delay = setTimeout(compute, 210);
    else void compute();
  }
  function rangeText(values) {
    const ranges = [];
    for (const n of values) {
      if (ranges.at(-1)?.[1] === n - 1) ranges.at(-1)[1] = n;
      else ranges.push([n, n]);
    }
    return ranges.map(([a, b]) => a === b ? a : a + "–" + b).join(" + ");
  }
  function move(forward) {
    if (composing) return;
    const next = forward ? future : past;
    if (!next.length) return;
    (forward ? past : future).push(draft);
    draft = next.pop();
    lastEdit = 0;
    const wasEditing = explicit && editing && doc.activeElement === editor;
    explicit = editing = revealed = false;
    clearTimeout(timer);
    change("input");
    if (wasEditing) show(true);
  }
  function commit(next, typing = false, stay = false) {
    assertInputBudget("data.mask", next.text);
    const now = Date.now();
    if (
      !typing || !stay && !explicit || !lastEdit || now - lastEdit > 650 ||
      draft.start !== draft.end
    ) past.push(draft);
    lastEdit = typing ? now : 0;
    future = [];
    let size = 0;
    for (let i = past.length - 1; i >= 0; i--) {
      const d = past[i];
      size += d.text.length * 2 + (d.numbers?.length ?? 0) * 8;
      if (size > LIMITS.historyBytes || past.length - i > LIMITS.historySteps) {
        past = past.slice(i + 1);
        break;
      }
    }
    draft = next;
    if (!typing || !explicit && !composing && !stay) {
      explicit = revealed = editing = false;
      clearTimeout(timer);
      selectPanel(draft.text ? "result" : "source");
    }
    change("input", typing);
  }
  function cursor() {
    if (!editing || editor.value.length !== draft.text.length) return;
    if (draft.start === editor.selectionStart && draft.end === editor.selectionEnd) return;
    draft.start = editor.selectionStart;
    draft.end = editor.selectionEnd;
    lastEdit = 0;
    selectionRevision++;
    ctx.changed("selection");
    if (!plan && draft.text && !composing) {
      clearTimeout(delay);
      delay = setTimeout(compute, 210);
    }
  }
  editor.addEventListener("select", cursor);
  editor.addEventListener("beforeinput", cursor);
  listen(root, "compositionstart", (e) => {
    if (e.target === editor && !explicit) {
      compositionBase = {
        text: draft.text,
        start: editor.selectionStart,
        end: editor.selectionEnd,
      };
    }
    composing = true;
    revision++;
    ctx.changed("input");
    plan = null;
    invalidate();
    message(t("Working"));
  });
  listen(root, "compositionend", (e) => {
    compositionBase = null;
    composing = false;
    if (e.target === editor && !explicit) {
      editing = true;
      maskInput();
    }
    change("input", true);
  });
  function maskInput() {
    const { selectionStart, selectionEnd } = editor;
    editor.value = draft.text.replace(/[^\n]/g, "•");
    editor.setSelectionRange(selectionStart, selectionEnd);
  }
  // 默认键入始终保留焦点。仅将浏览器本次变更的区间写入内存，
  // 未变化的前后段取自原稿，不能把控件中的圆点当成新内容。
  editor.addEventListener("input", (event) => {
    if (!current() || !editor.isConnected) return;
    editing = true;
    revealed = false;
    if (explicit) expire();
    try {
      const start = editor.selectionStart, end = editor.selectionEnd;
      const inserted = event.inputType === "insertLineBreak" ? "\n" : event.data;
      const paste = event.inputType === "insertFromPaste" || event.inputType === "insertFromDrop" ||
        !composing &&
          (!event.inputType ||
            event.inputType === "insertText" && (inserted?.length ?? editor.value.length) > 2);
      let value = editor.value;
      if (composing && compositionBase && event.data != null) {
        const base = compositionBase;
        value = base.text.slice(0, base.start) + event.data + base.text.slice(base.end);
      } else if (!explicit && draft.text) {
        const prefix = Math.min(draft.start ?? 0, start);
        const suffix = editor.value.length - end;
        value = draft.text.slice(0, prefix) + editor.value.slice(prefix, end) +
          draft.text.slice(draft.text.length - suffix);
      }
      const numbers = draft.numbers && draft.numbers.length === value.split("\n").length
        ? draft.numbers
        : undefined;
      commit({ text: value, numbers, format: draft.format, start, end }, true, !paste);
      if (!explicit && editing && !composing) maskInput();
    } catch (e) {
      editor.value = explicit ? draft.text : "";
      if (!explicit) maskInput();
      fail(e);
    }
  });
  listen(doc, "focusout", (e) => {
    if (
      current() && (e.target === reveal || e.target === editor) && e.relatedTarget !== reveal &&
      e.relatedTarget !== editor
    ) hide();
  });
  listen(doc, "focusin", (e) => {
    if (!current()) return;
    if (e.target === editor) {
      editing = true;
      return;
    }
    if (e.target !== reveal) hide();
  });
  listen(doc, "pointerdown", (e) => {
    if (
      current() && e.target !== editor && e.target !== reveal && !source.body.contains(e.target) &&
      !resultPane.body.contains(e.target)
    ) hide();
  });
  listen(win, "blur", (e) => {
    if (e.target === win) hide();
  });
  listen(doc, "visibilitychange", () => {
    if (doc.hidden) hide();
  });
  listen(win, "pagehide", hide);
  for (const event of ["copy", "cut", "dragstart"]) {
    listen(doc, event, (e) => {
      if (!current()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (event === "copy" && valid() && e.clipboardData) {
        e.clipboardData.clearData();
        e.clipboardData.setData("text/plain", result.output);
        message(t("Copied", counts()));
      } else if (!valid()) blocked();
    });
  }
  listen(doc, "keydown", (e) => {
    if (!current()) return;
    if (e.key === "Escape") {
      hide();
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "s" || key === "c") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (key === "s") download();
      else void copyOutput();
    } else if (
      !e.isComposing && (key === "z" || key === "y") &&
      (e.target === editor || !advanced.contains(e.target))
    ) {
      e.preventDefault();
      move(key === "y" || e.shiftKey);
    }
  });
  function inspectInput() {
    return {
      dirty: !!draft.text,
      occupied: !!draft.text,
      revision,
      selectionRevision,
      start: draft.start,
      end: draft.end,
      modes: [],
    };
  }
  function dispose() {
    disposed = true;
    clearTimeout(timer);
    clearTimeout(delay);
    ctx.cancelJob();
    draft = blank();
    plan = result = review = null;
    past = [];
    future = [];
    editor.value = "";
    board.replaceChildren();
    advanced.replaceChildren();
    transfers.clear();
  }
  signal.addEventListener("abort", dispose, { once: true });
  change("input");
  return {
    inspectInput,
    download,
    dispose,
    get dirty() {
      return !!draft.text;
    },
    get revision() {
      return revision;
    },
    get selectionRevision() {
      return selectionRevision;
    },
    acceptInput(slice, o) {
      if (!current() || composing || transfers.has(o?.transferId)) return false;
      try {
        const incoming = receive(slice, o, inspectInput());
        transfers.add(o.transferId);
        commit({ ...incoming, start: 0, end: 0 });
        return true;
      } catch (e) {
        return { ok: false, code: e.code ?? "UNSUPPORTED_TYPE" };
      }
    },
    suspend() {
      suspended = true;
      clearTimeout(delay);
      ctx.cancelJob();
      hide();
      if (!result) invalidate();
    },
    resume() {
      suspended = false;
      if (!result && draft.text) {
        message(t("Working"));
        stop.hidden = false;
        lock();
        void compute();
      }
    },
  };
}
