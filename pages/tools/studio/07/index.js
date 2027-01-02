// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { integer, validId } from "../shared/handoff/protocol.js";
import { byteLength, LIMITS } from "../shared/limits.js";
import { jsonBudget } from "../shared/data/index.js";
import { calculate } from "./extract.js";
import { linesPreview, resultTable, sourcePreview } from "./render.js";

export function mount(ctx) {
  const { node, button, select } = ctx;
  const t = (k, v) => ctx.t("studio07" + k, v);
  const history = createHistory(), receipts = new Set();
  const paths = ["$.orders[*].id"];
  let keyColumn = 0,
    selected = 0,
    result = null,
    epoch = 0,
    worker,
    timer,
    timeout,
    disposed = false,
    composing = false,
    sending = false,
    loading = false,
    readVersion = 0;
  let review = null, choices = null, prior = "keep", preview = false, confirmed = -1;
  const active = () => !disposed && ctx.isCurrent() && !ctx.signal.aborted;
  const rev = () => ctx.revision().input + ctx.revision().options;
  const sel = () => ctx.revision().selection;
  function mark(el, key) {
    el.dataset.s07 = key;
    return el;
  }
  const btn = (key, fn, primary = false) =>
    mark(button(t(key[0].toUpperCase() + key.slice(1)), fn, { primary }), key);
  function field(key, label, value = "") {
    const el = mark(node("input"), key);
    el.value = value;
    el.setAttribute("aria-label", label);
    el.placeholder = label;
    el.spellcheck = false;
    return el;
  }
  const left = ctx.panel(t("Source")), right = ctx.panel(t("Lines"), { result: true });
  const input = mark(node("textarea", "s07-input"), "input");
  input.spellcheck = false;
  input.wrap = "off";
  input.placeholder = t("Paste");
  input.setAttribute("aria-label", t("Source"));
  const code = node("div", "s07-preview"), conflict = mark(node("div", "s07-conflict"), "conflict");
  left.body.append(input, code, conflict);
  const divider = node("div", "s07-divider");
  divider.tabIndex = 0;
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-orientation", "vertical");
  divider.setAttribute("aria-label", t("Resize"));
  let width;
  function resize(n) {
    width = Math.max(25, Math.min(75, n));
    divider.setAttribute("aria-valuenow", String(Math.round(width)));
    ctx.board.style.setProperty("--s07-left", width + "%");
  }
  resize(48);
  divider.onkeydown = (e) => {
    if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
      e.preventDefault();
      resize(width + (e.key === "ArrowLeft" ? -2 : 2));
    }
  };
  divider.onpointerdown = (e) => divider.setPointerCapture(e.pointerId);
  divider.onpointermove = (e) => {
    if (divider.hasPointerCapture(e.pointerId)) {
      const rect = ctx.board.getBoundingClientRect();
      resize((e.clientX - rect.left) / rect.width * 100);
    }
  };
  ctx.board.append(left.element, divider, right.element);
  const path = field("path", "JSONPath", paths[0]),
    root = field("root", t("Root")),
    placeholder = field("placeholder", t("Placeholder")),
    separator = field("separator", t("Separator"), ",");
  const run = btn("run", () => {
      preview = true;
      refresh(true);
    }),
    stop = btn("stop", () => {
      cancel();
      ctx.status(t("Stopped"));
    });
  const copy = btn("copy", () => output("copy"), true), csv = btn("csv", () => output("csv"));
  ctx.actions.append(csv, copy);
  const missing = mark(
    select(
      t("Missing"),
      [["blank", t("Blank")], ["custom", t("Custom")], ["skip", t("Skip")]],
      "blank",
      () => {
        placeholder.hidden = missing.value !== "custom";
        if (!placeholder.hidden) more.open = true;
        change();
      },
    ),
    "missing",
  );
  placeholder.hidden = true;
  const mode = ctx.segments(
    t("Dedup"),
    [["keep", t("Keep")], ["row", t("Row")], ["key", t("Key")]],
    "keep",
    (v) => {
      if (v !== "key") prior = v;
      else keyColumn = selected;
      change();
    },
  );
  mark(mode.element, "mode");
  // 单列只需切换是否保留重复，多列再展开三种比较方式。
  const retain = mark(
    button(t("Retain"), () => {
      mode.buttons.get(mode.value === "keep" ? "row" : "keep").click();
    }),
    "retain",
  );
  const formats = ctx.segments(
    t("Format"),
    [["lines", t("Lines")], ["join", t("Join")], ["table", t("Table")], ["json", "JSON"]],
    "lines",
    () => {
      separator.hidden = formats.value !== "join";
      change(false);
    },
  );
  separator.hidden = true;
  const current = mark(
    select(t("Selected"), [], "", (v) => {
      selected = Number(v);
      path.value = paths[selected];
      change(false);
    }),
    "column",
  );
  const slot = mark(
    select(t("Target"), [["A", "A"], ["B", "B"]], "A", () => ctx.changed("selection")),
    "slot",
  );
  const hits = mark(node("span", "tag"), "hits");
  const file = mark(node("input"), "file");
  file.type = "file";
  file.accept = ".json,.txt";
  file.hidden = true;
  const more = node("details", "s07-more"), settings = node("div", "s07-settings");
  const summary = node("summary", "btn", t("Settings"));
  more.append(summary, settings);
  const undo = btn("undo", () => travel(false)), redo = btn("redo", () => travel(true));
  const edit = btn("edit", () => {
    preview = !preview;
    showSource();
    if (!preview) input.focus();
  });
  const add = btn("add", () => {
    mode.set("keep");
    prior = "keep";
    paths.push("");
    selected = paths.length - 1;
    path.value = "";
    formats.set("table");
    separator.hidden = true;
    change();
    path.focus();
  });
  const remove = btn("remove", () => pick(paths[selected]));
  const nullBox = mark(node("input"), "null"), raw = mark(node("input"), "raw");
  nullBox.type = raw.type = "checkbox";
  const check = (el, key) => {
    const label = node("label");
    label.append(el, t(key));
    return label;
  };
  nullBox.onchange = () => change(false);
  raw.onchange = async () => {
    if (!raw.checked) {
      change(false);
      return;
    }
    raw.checked = false;
    if (await guard("Risk", "Raw") && active()) {
      raw.checked = true;
      change(false);
    }
  };
  settings.append(
    root,
    placeholder,
    check(nullBox, "Null"),
    check(raw, "Raw"),
    remove,
    undo,
    redo,
    btn("import", () => file.click()),
    file,
    btn("clear", () => replace("")),
    btn("download", () => download()),
  );
  ctx.toolbar.append(
    node("strong", "", "JSONPath"),
    path,
    add,
    run,
    stop,
    retain,
    mode.element,
    missing,
    hits,
    more,
  );
  const chips = node("div", "s07-chips");
  const basis = node("strong", "s07-basis", t("Dedup"));
  const fields = node("span", "s07-fields", t("Fields"));
  fields.hidden = basis.hidden = true;
  mode.element.hidden = true;
  mode.element.before(fields, basis);
  left.actions.append(chips, edit);
  right.header.replaceChildren(formats.element, separator, current, right.detail);
  const target = "text.batch";
  const send = btn("send", () => output("send"), true);
  const sendBar = node("div", "s07-send"), hint = node("div");
  sendBar.append(hint, slot, send);
  const download = () => ctx.download(history.value.text, "source.json", "application/json");
  const guard = (message, confirm, save = false) =>
    ctx.guard({
      title: t("Source"),
      message: t(message),
      confirm: t(confirm),
      download: save ? download : undefined,
    });
  function showSource() {
    const show = preview && !!result && !!result.tokens.length;
    input.hidden = show;
    code.hidden = !show;
    edit.disabled = !result?.tokens.length;
    edit.textContent = t(show ? "Edit" : "Preview");
  }
  function cancel() {
    epoch++;
    clearTimeout(timer);
    clearTimeout(timeout);
    worker?.terminate();
    worker = null;
    stop.hidden = true;
  }
  function lock() {
    copy.disabled = csv.disabled = send.disabled = true;
    result = null;
    right.body.replaceChildren();
    right.detail.textContent = hits.textContent = "";
    ctx.stats();
    code.replaceChildren();
    conflict.replaceChildren();
    chips.replaceChildren();
    showSource();
  }
  function fail(e) {
    const key = ({
      INVALID_JSON: "Invalid",
      DUPLICATE_KEY: "DuplicateKey",
      INVALID_PATH: "InvalidPath",
      UNSUPPORTED_PATH: "Unsupported",
      EXPAND: "Expand",
      UNALIGNED: "Unaligned",
      LIMIT_EXCEEDED: "Limit",
      DECIMAL_LIMIT: "Limit",
      TIMEOUT: "Timeout",
    })[e.code] ?? "Failed";
    const message = t(key) +
      (e.line
        ? " " + t("Position", { line: e.line, column: e.column })
        : e.column
        ? " " + t("Column", { n: e.column })
        : "") +
      " " + (e.fragment ?? "");
    right.body.replaceChildren(node("div", "s07-warning", message));
    ctx.status(message, { error: true });
    if (Number.isInteger(e.offset)) {
      const locate = button(t("Position", { line: e.line ?? 1, column: e.column ?? 1 }), () => {
        const target = e.line ? input : e.index === -1 ? root : path;
        if (target === root) more.open = true;
        if (target === path && e.index >= 0) {
          selected = e.index;
          path.value = paths[selected];
        }
        target.focus();
        target.setSelectionRange(e.offset, e.offset + 1);
      });
      right.body.firstChild.append(locate);
    }
    if (key === "Expand") {
      more.open = true;
      const expand = button(e.fragment, () => {
        root.value = e.fragment;
        change();
      });
      right.body.firstChild.append(expand);
    }
  }
  function refresh(force = false) {
    cancel();
    lock();
    // 计算期间也能修正当前路径；新列尚未就绪时禁用旧选择器。
    current.disabled = true;
    const multi = paths.length > 1;
    fields.hidden = basis.hidden = mode.element.hidden = !multi;
    retain.hidden = multi;
    retain.setAttribute("aria-pressed", String(mode.value === "keep"));
    retain.textContent = (mode.value === "keep" ? "✓ " : "") + t("Retain");
    if (multi) basis.before(chips);
    else edit.before(chips);
    undo.disabled = !history.canUndo;
    redo.disabled = !history.canRedo;
    remove.disabled = paths.length === 1;
    const text = history.value.text;
    if (!text || composing) {
      ctx.status(t(text ? "Pending" : "Paste"));
      return;
    }
    const budget = jsonBudget(text);
    if (!force && budget.manual) {
      ctx.status(t("Manual"));
      return;
    }
    const id = epoch;
    const valid = () => id === epoch && active();
    stop.hidden = false;
    ctx.status(t("Pending"));
    function finish({ result: r, error }) {
      if (!valid()) return;
      cancel();
      if (error) fail(error);
      else render(r);
    }
    timer = setTimeout(async () => {
      if (!valid()) return;
      try {
        if (budget.confirm && confirmed !== ctx.revision().input) {
          if (!await guard("Large", "Run")) {
            if (valid()) {
              cancel();
              ctx.status(t("Stopped"));
            }
            return;
          }
          if (!valid()) return;
          confirmed = ctx.revision().input;
        }
        const options = {
          text,
          paths,
          selected,
          keyColumn,
          record: root.value,
          mode: mode.value,
          choices,
          missing: missing.value,
          placeholder: placeholder.value,
          blankNull: nullBox.checked,
          protect: !raw.checked,
          format: formats.value,
          separator: separator.value,
        };
        if (
          text.length + paths.join("").length + root.value.length < 24000 &&
          placeholder.value.length < 256 &&
          separator.value.length < 256 && paths.length < 16
        ) finish(calculate(options));
        else {
          worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
          worker.onmessage = (e) => finish(e.data);
          worker.onerror = worker.onmessageerror = (e) => {
            e.preventDefault();
            finish({ error: { code: "FAILED" } });
          };
          timeout = setTimeout(() => finish({ error: { code: "TIMEOUT" } }), LIMITS.parseMs);
          worker.postMessage(options);
        }
      } catch {
        finish({ error: { code: "FAILED" } });
      }
    }, force ? 0 : 200);
  }
  function change(reset = true) {
    if (reset) review = choices = null;
    if (keyColumn >= paths.length) {
      keyColumn = selected;
      mode.set("keep");
      prior = "keep";
    }
    ctx.changed("options");
    refresh();
  }
  function pick(name) {
    const index = paths.indexOf(name);
    if (index >= 0) {
      if (paths.length === 1) return;
      paths.splice(index, 1);
      if (index < selected) selected--;
      selected = Math.min(selected, paths.length - 1);
    } else {
      if (!paths[selected] || result?.hits.every((n) => !n)) paths[selected] = name;
      else paths.push(name);
    }
    preview = true;
    path.value = paths[selected];
    formats.set(paths.length > 1 ? "table" : "lines");
    separator.hidden = true;
    mode.set("keep");
    prior = "keep";
    resize(paths.length > 1 ? 44 : 48);
    change();
  }
  function conflictCard(r, warning) {
    // 切换复制格式、发送列或 null 显示时保留未应用的选择，改动数据或去重依据才重置。
    review ??= {
      group: 0,
      page: 0,
      reviewed: new Set(),
      selectedRows: r.conflicts.map((c) => c[0]),
    };
    const draft = review;
    let { group, page } = draft;
    const { reviewed, selectedRows } = draft;
    const byNum = new Map(r.rows.map((row) => [row.num, row]));
    function close() {
      mode.set(prior);
      change();
      mode.buttons.get(prior).focus();
    }
    const apply = btn("apply", () => {
      choices = selectedRows;
      review = null;
      change(false);
      mode.buttons.get("key").focus();
    }, true);
    const cancelButton = btn("cancel", close);
    function paint() {
      draft.group = group;
      draft.page = page;
      const numbers = r.conflicts[group];
      warning.replaceChildren(
        node(
          "strong",
          "",
          t("Variants", {
            key: r.names[keyColumn],
            groups: r.conflicts.length,
            variants: numbers.length,
            value: byNum.get(numbers[0]).cells[keyColumn],
            n: r.rows.length,
          }),
        ),
        node("div", "", t("WholeHint")),
      );
      reviewed.add(group);
      apply.disabled = reviewed.size < r.conflicts.length;
      const table = node("table", "data-table");
      const head = table.createTHead().insertRow();
      for (const name of [t("Choose"), ...r.names]) head.append(node("th", "", name));
      const body = table.createTBody();
      const pageSize = 24;
      for (const num of numbers.slice(page * pageSize, (page + 1) * pageSize)) {
        const row = byNum.get(num),
          tr = body.insertRow(),
          label = node("label"),
          radio = node("input");
        radio.type = "radio";
        radio.name = "s07-" + ctx.instanceId;
        radio.value = String(num);
        radio.checked = selectedRows[group] === num;
        radio.onchange = () => {
          selectedRows[group] = num;
        };
        label.append(radio, " " + t("Original", { n: num }));
        tr.insertCell().append(label);
        row.cells.forEach((v, i) =>
          tr.insertCell().textContent = row.types[i] === "missing"
            ? t("Absent")
            : row.types[i] === "null"
            ? "null"
            : v === ""
            ? '""'
            : v
        );
      }
      const bottom = node("div", "s07-head");
      if (numbers.length > pageSize) {
        const prev = btn("prev", () => {
            page--;
            paint();
          }),
          next = btn("forward", () => {
            page++;
            paint();
          });
        prev.disabled = !page;
        next.disabled = (page + 1) * pageSize >= numbers.length;
        bottom.append(
          t("Choose"),
          prev,
          page + 1 + " / " + Math.ceil(numbers.length / pageSize),
          next,
        );
      }
      if (r.conflicts.length > 1) {
        const prev = btn("prev", () => {
            group--;
            page = 0;
            paint();
          }),
          next = btn("forward", () => {
            group++;
            page = 0;
            paint();
          });
        prev.disabled = !group;
        next.disabled = group === r.conflicts.length - 1;
        bottom.append(prev, group + 1 + " / " + r.conflicts.length, next);
      }
      bottom.append(node("span", "", t("After", { n: r.after })), cancelButton, apply);
      const title = node("div", "s07-head");
      title.append(
        node("strong", "", t("Review", { key: r.names[keyColumn] })),
        node("span", "s07-pending", t("NotApplied")),
      );
      conflict.replaceChildren(title, table, bottom);
    }
    paint();
    conflict.onkeydown = (e) => {
      if (e.key === "Escape") close();
    };
  }
  function render(r) {
    result = r;
    const count = r.rows.length, hit = r.hits[selected], multi = paths.length > 1;
    left.detail.textContent = multi ? t("Count", { n: r.aligned }) : "";
    const names = r.names.map((name, i) => [String(i), name]);
    current.replaceChildren(...names.map(([i, name]) => {
      const opt = node("option", "", name);
      opt.value = i;
      return opt;
    }));
    current.value = String(selected);
    current.hidden = !multi;
    current.disabled = false;
    mode.buttons.get("key").textContent = t("By", {
      key: r.names[mode.value === "key" ? keyColumn : selected],
    });
    mode.buttons.get("keep").textContent = multi ? t("All", { n: r.aligned }) : t("Keep");
    const candidates = r.fields.filter(([p]) =>
      p.startsWith(r.base + ".") || p.startsWith(r.base + "[")
    );
    for (const [full, name] of (candidates.length ? candidates : r.fields).slice(0, 10)) {
      const on = paths.includes(full);
      const chip = button((on ? "✓ " : "+ ") + name, () => pick(full), {
        small: true,
        title: full,
      });
      chip.dataset.path = full;
      chip.setAttribute("aria-pressed", String(on));
      chips.append(chip);
    }
    if (r.tokens.length) code.append(sourcePreview(ctx, r, history.value.text, pick));
    showSource();
    const total = { n: count };
    hits.textContent = t("Hits", { n: hit });
    right.detail.textContent = multi
      ? t("RowsMissing", { n: r.absent, out: count })
      : t("Count", total) +
        (r.duplicateCount && mode.value === "keep"
          ? " · " + t("Duplicates", { n: r.duplicateCount, value: r.duplicate })
          : "");
    ctx.stats(
      t("Stats", {
        n: r.hits.reduce((a, b) => a + b, 0),
        rows: r.aligned,
        missing: r.absent,
        out: count,
      }),
    );
    const zero = !r.hits.some(Boolean);
    ctx.status(
      r.pending
        ? t("NotApplied") + " · " + t("Aligned", total)
        : zero
        ? t("Zero", { n: r.aligned })
        : t("Valid", { n: hit }) + " · " + mode.buttons.get(mode.value).textContent,
      { ok: !zero, warning: zero },
    );
    if (zero) right.body.append(node("div", "s07-warning", t("Zero", { n: r.aligned })));
    const card = node("div", "s07-card"), head = node("div", "s07-head");
    head.append(
      node("strong", "", t(multi ? "Aligned" : "Result", total)),
      node("span", "tag", multi ? t("Distinct") : t("Count", total)),
    );
    card.append(head);
    const kind = formats.value;
    const body = kind === "table"
      ? resultTable(ctx, r, t, selected)
      : kind === "lines"
      ? linesPreview(ctx, r.values)
      : node("pre", "s07-text", r.copy);
    card.append(mark(body, "values"));
    right.body.append(card);
    if (r.pending) {
      const warning = node("div", "s07-warning");
      conflictCard(r, warning);
      right.body.append(warning);
    }
    if (multi || r.csv.riskCount) {
      const box = node("div", "s07-csv");
      box.append(
        node(
          "strong",
          "",
          [
            t("CsvPreview"),
            missing.options[missing.selectedIndex].textContent +
            (missing.value === "custom" ? " " + placeholder.value : ""),
            t(nullBox.checked ? "NullEmpty" : "NullLiteral"),
          ].join(" · ") + " · " +
            t(raw.checked ? "Unprotected" : "Protected", { n: r.csv.riskCount }),
        ),
        mark(node("pre", "", r.csv.text), "csvPreview"),
      );
      right.body.append(box);
    }
    if (ctx.canHandoff(target)) {
      // 仅对纯数字编号预告默认名单的去重数量，避免把缺失或复杂值当成编号。
      const ids = r.values.length &&
        r.values.every((value, i) =>
          ["number", "string"].includes(r.rows[i].types[selected]) && /^[0-9]+$/.test(value)
        );
      hint.replaceChildren(
        node("strong", "", t("Next", { n: count, key: r.names[selected] })),
        node(
          "div",
          "",
          (r.pending ? t("NotApplied") : mode.buttons.get(mode.value).textContent) + " · " +
            (ids
              ? t("BatchCount", { n: new Set(r.values).size }) + " " + t("SqlHint")
              : t("Advice")),
        ),
      );
      send.textContent = t("ToBatch", total);
      right.body.append(sendBar);
    }
    if (!multi && kind === "lines") {
      right.body.append(
        node("div", "s07-example", t("Example") + "  " + r.values.slice(0, 20).join(",")),
      );
    }
    csv.textContent = t("Export", total);
    copy.textContent = t(
      kind === "table" ? "CopyTable" : kind === "lines" ? "CopyColumn" : "Copy",
      total,
    );
    copy.disabled = !count || !r.copy;
    csv.disabled = !count;
    send.disabled = !count || sending;
  }
  async function output(kind) {
    const r = result;
    if (!r?.slice || sending || !active()) return;
    if (
      r.rows.length !== r.slice.data.length || r.rows.length > LIMITS.tableRows ||
      r.rows.length * r.names.length > LIMITS.tableCells ||
      byteLength(kind === "csv" ? r.csv.text : kind === "copy" ? r.copy : r.slice.text) >
        LIMITS.textBytes
    ) {
      ctx.status(t("Limit"), { error: true });
      return;
    }
    try {
      if (kind === "send") {
        if (!ctx.canHandoff(target)) return;
        sending = true;
        send.disabled = true;
        await ctx.handoff(target, { ...r.slice, count: r.rows.length }, { slot: slot.value });
      } else if (kind === "csv") {
        if (!ctx.download(r.csv.text, "extract.csv", "text/csv;charset=utf-8")) {
          ctx.status(t("Failed"), { error: true });
        }
      } else if (!await ctx.copy(r.copy) && active() && r === result) {
        const fallback = node("textarea", "s07-input");
        fallback.readOnly = true;
        fallback.value = r.copy;
        fallback.setAttribute("aria-label", t("Copy"));
        right.body.prepend(fallback);
        fallback.focus();
        fallback.select();
      }
    } catch {
      if (active() && r === result) ctx.status(t("Failed"), { error: true });
    } finally {
      if (kind === "send") {
        sending = false;
        if (r === result) send.disabled = false;
      }
    }
  }
  function restore(value) {
    if (input.value !== value.text) input.value = value.text;
    input.setSelectionRange(value.start, value.end);
  }
  function commit(value, merge = false) {
    try {
      jsonBudget(value.text);
      history.push(value, { merge });
    } catch {
      restore(history.value);
      ctx.status(t("Limit"), { error: true });
      return false;
    }
    if (
      input.value !== value.text || input.selectionStart !== value.start ||
      input.selectionEnd !== value.end
    ) restore(value);
    updated();
    return true;
  }
  function updated() {
    review = choices = null;
    raw.checked = false;
    if (mode.value === "key") {
      mode.set("keep");
      prior = "keep";
    }
    ctx.changed();
    ctx.setDirty(history.dirty);
    refresh();
  }
  function travel(forward) {
    if (composing) return;
    const state = forward ? history.redo() : history.undo();
    if (!state) return;
    restore(state);
    preview = false;
    updated();
    input.focus();
  }
  async function replace(text) {
    if (composing || !active()) return;
    if (history.value.text && !await guard("Replace", "Continue", true)) return;
    if (active() && !composing) {
      preview = false;
      commit({ text, start: 0, end: 0 });
    }
  }
  file.onchange = async () => {
    const f = file.files[0];
    file.value = "";
    if (!f || loading) return;
    const version = ctx.revision(), id = ++readVersion;
    loading = true;
    try {
      const { text } = await ctx.readText(f);
      if (active() && id === readVersion && ctx.current(version)) await replace(text);
    } catch (e) {
      if (active() && id === readVersion) {
        ctx.status(t(e.code === "LIMIT_EXCEEDED" ? "Limit" : "Failed"), { error: true });
      }
    } finally {
      if (id === readVersion) loading = false;
    }
  };
  function selection() {
    const { start, end, text } = history.value;
    if (input.value !== text || composing) return;
    if (start !== input.selectionStart || end !== input.selectionEnd) {
      history.setSelection(input.selectionStart, input.selectionEnd);
      ctx.changed("selection");
    }
  }
  for (const event of ["select", "selectionchange", "keyup", "pointerup"]) {
    input.addEventListener(event, selection);
  }
  input.onbeforeinput = (e) => {
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      e.preventDefault();
      travel(e.inputType === "historyRedo");
    } else selection();
  };
  input.oninput = (e) => {
    if (composing || e.isComposing) return;
    if (input.value !== history.value.text) {
      commit(
        { text: input.value, start: input.selectionStart, end: input.selectionEnd },
        e.inputType === "insertText",
      );
    }
  };
  input.onkeydown = (e) => {
    if (e.isComposing || composing) return;
    if (e.ctrlKey || e.metaKey) {
      if (e.key === "Enter") {
        e.preventDefault();
        run.click();
      }
      if (["z", "y"].includes(e.key.toLowerCase())) {
        e.preventDefault();
        travel(e.shiftKey || e.key.toLowerCase() === "y");
      }
    }
  };
  for (const el of [input, path, root, separator, placeholder]) {
    if (el !== input) {
      el.oninput = (e) => {
        if (composing || e.isComposing) return;
        if (el === path) {
          paths[selected] = path.value;
          mode.set("keep");
          prior = "keep";
        }
        change();
      };
      el.onkeydown = (e) => {
        if (e.key === "Enter" && !composing && !e.isComposing) run.click();
      };
    }
    el.addEventListener("compositionstart", () => {
      composing = true;
      ctx.changed("selection");
      cancel();
      lock();
      ctx.status(t("Pending"));
    });
    el.addEventListener("compositionend", () => {
      composing = false;
      el.oninput({});
      if (stop.hidden) refresh();
    });
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  function suspend() {
    cancel();
    readVersion++;
    loading = false;
  }
  function dispose() {
    disposed = true;
    suspend();
    receipts.clear();
  }
  refresh();
  return {
    get dirty() {
      return history.dirty;
    },
    get revision() {
      return rev();
    },
    get selectionRevision() {
      return sel();
    },
    get busy() {
      return composing || sending || loading;
    },
    inspectInput() {
      const { text, start, end } = history.value;
      return {
        dirty: history.dirty,
        occupied: !!text,
        revision: rev(),
        selectionRevision: sel(),
        start,
        end,
        modes: [],
      };
    },
    acceptInput(slice, o = {}) {
      const { mode, slot, transferId, targetRevision, selectionRevision, signal } = o;
      if (!active() || signal?.aborted || sending || loading || composing) {
        return { ok: false, code: "CANCELLED" };
      }
      selection();
      if (
        mode !== "replace" || slot !== "input" || slot !== slice?.slot || !validId(transferId) ||
        receipts.has(transferId) || targetRevision !== rev() || selectionRevision !== sel()
      ) return { ok: false, code: "TARGET_CHANGED" };
      if (typeof slice.text !== "string" || !slice.text) {
        return { ok: false, code: "UNSUPPORTED_TYPE" };
      }
      if (slice.sourceTool === "selection") {
        if (
          slice.kind !== "text" || history.value.text ||
          byteLength(slice.text) > LIMITS.selectionBytes
        ) return { ok: false, code: "TARGET_CHANGED" };
      } else if (
        slice.sourceTool !== "json.format" || slice.kind !== "json" ||
        !ctx.canHandoff(slice.sourceTool) || !integer(slice.sourceRevision) ||
        !integer(slice.selectionRevision)
      ) return { ok: false, code: "SOURCE_CHANGED" };
      if (byteLength(slice.text) > LIMITS.textBytes) return { ok: false, code: "LIMIT_EXCEEDED" };
      if (!commit({ text: slice.text.replace(/\r\n?/g, "\n"), start: 0, end: 0 })) {
        return { ok: false, code: "LIMIT_EXCEEDED" };
      }
      preview = true;
      receipts.add(transferId);
      return true;
    },
    download,
    dispose,
    suspend,
    resume() {
      if (!result) refresh();
    },
  };
}
