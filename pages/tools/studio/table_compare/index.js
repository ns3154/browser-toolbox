// SPDX-License-Identifier: GPL-3.0-or-later
import { calculate, draft, fromPage, sides } from "./compare.js";
import { showReport } from "./results.js";
import { assertInputBudget, byteLength, diagnostic, LIMITS } from "../shared/limits.js";
import { createPageSource } from "../shared/page/page_source.js";

const other = (s) => s === "A" ? "B" : "A";
const position = (el) => [
  el.selectionStart,
  el.selectionEnd,
  el.selectionStart === el.selectionEnd ? "none" : el.selectionDirection,
];
// 网页来源的正文和标记可以从同一份结构化副本还原。
const cost = (d) => byteLength(d.page ? JSON.stringify(d.page) : d.text);
const retain = (d) => d.page ? { ...d, text: undefined } : d;
const columnsOnly = (tables) =>
  Object.fromEntries(sides.map((s) => [s, { columns: tables[s].columns }]));
export function mount(ctx) {
  const { node: n } = ctx, t = (k, p) => ctx.t("studio09" + k, p);
  const btn = (label, fn, id, opts = {}) =>
    ctx.button(label, fn, { ...opts, id: id ? "s09-" + id : undefined });
  const page = createPageSource({ toolId: "table.compare", signal: ctx.signal });
  const inputs = { A: draft(), B: draft() },
    controls = {},
    past = [],
    future = [],
    received = new Set();
  let releaseReport,
    previous,
    mapping,
    disposed = false,
    modal,
    working = false,
    editing = false,
    active = "A";
  const options = { trim: true, fold: false };
  const sources = n("div", "s09-sources"),
    output = n("div", "s09-output"),
    mapbar = n("div", "s09-bar");
  ctx.board.classList.add("s09-main");
  ctx.board.append(sources, output);
  const diff = btn(t("Export", { n: 0, format: "CSV" }), null, "diff", {
    disabled: true,
    primary: true,
  });
  const review = btn("", null, "review", { disabled: true });
  review.hidden = true;
  const pull = btn(t("Pull"), () => receive(false), "pull");
  ctx.actions.append(pull, diff, review);
  const run = btn(t("Run"), () => compute(false), "run", { primary: true });
  const stop = btn(t("Stop"), () => {
    ctx.cancelJob();
    ctx.status(t("Cancelled"));
  }, "stop");
  stop.hidden = true;
  const undo = btn(t("Undo"), () => travel(false), "undo", { small: true, variant: "ghost" });
  const redo = btn(t("Redo"), () => travel(true), "redo", { small: true, variant: "ghost" });
  const settings = btn(t("Map"), () => compute(true), "map");
  const flags = ["trim", "fold"].map((k) => {
    const b = btn(t(k === "trim" ? "Trim" : "Fold"), () => {
      options[k] = !options[k];
      b.setAttribute("aria-pressed", String(options[k]));
      invalidate("options");
    }, k);
    b.className = "chip";
    b.setAttribute("aria-pressed", String(options[k]));
    return b;
  });
  ctx.toolbar.append(mapbar, ...flags, run, stop, undo, redo);
  const dirty = () => sides.some((s) => !!inputs[s].text);
  function fail(e) {
    const code = e?.code;
    const key = ({
      LIMIT_EXCEEDED: "Limit",
      TOLERANCE: "BadTolerance",
      MAPPING: "BadMap",
      INVALID_CSV: "BadCsv",
      WIDTH: "Width",
      READ_FAILED: "BadFile",
      CANCELLED: "Cancelled",
      SOURCE_CHANGED: "Expired",
    })[code] || "Failure";
    ctx.status(t(key, { s: e?.side ?? active, n: e?.line, a: e?.actual, b: e?.expected }), {
      error: true,
    });
  }
  function dialog(title, body, id) {
    modal?.close();
    const before = document.activeElement;
    const d = n("dialog", "s09-dialog");
    if (id) d.id = "s09-" + id;
    d.setAttribute("aria-label", title);
    const cancel = btn(t("Cancel"), close, "cancel");
    const actions = n("div", "s09-actions");
    actions.append(cancel);
    d.append(n("h2", "", title), body, actions);
    ctx.root.append(d);
    function close() {
      if (modal?.element !== d) return;
      modal = null;
      d.close?.();
      d.remove();
      if (
        !disposed && ctx.isCurrent() &&
        (!document.activeElement || document.activeElement === document.body ||
          d.contains(document.activeElement))
      ) before?.focus?.({ preventScroll: true });
    }
    d.oncancel = (e) => {
      e.preventDefault();
      close();
    };
    modal = { element: d, actions, close };
    if (d.showModal) d.showModal();
    else d.open = true;
    cancel.focus();
    return modal;
  }
  function sync() {
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    ctx.setDirty(dirty());
    for (const s of sides) {
      const c = controls[s], d = inputs[s];
      c.title.textContent = t("Table", { s }) + (d.name ? " · " + d.name : "");
      c.header.checked = d.header;
      c.delimiter.value = d.delimiter;
      c.delimiter.disabled = !!d.page;
      c.clear.disabled = c.save.disabled = !d.text;
      c.info.textContent = d.page ? t("Web") + " · " + d.page.title : "";
    }
  }
  function invalidate(type = "input") {
    ctx.changed(type);
    releaseReport?.();
    releaseReport = undefined;
    output.replaceChildren();
    diff.disabled = review.disabled = true;
    diff.onclick = review.onclick = null;
    review.hidden = true;
    diff.textContent = t("Export", { n: 0, format: "CSV" });
    ctx.stats();
    ctx.status(t("Pending"));
    sync();
  }
  function job() {
    const task = ctx.startJob();
    working = true;
    stop.hidden = false;
    task.signal.addEventListener("abort", () => {
      working = false;
      stop.hidden = true;
    }, { once: true });
    ctx.status(t("Working"));
    return task;
  }
  function setExpanded(s, open) {
    const c = controls[s];
    c.editor.hidden = !open;
    c.edit.setAttribute("aria-expanded", String(open));
  }
  function save(s) {
    const d = inputs[s];
    const ok = d.page
      ? ctx.download(
        JSON.stringify(d.page),
        "table-" + s + ".json",
        "application/json;charset=utf-8",
      )
      : ctx.download(d.text, "table-" + s + ".txt");
    if (!ok) fail();
    return ok;
  }
  function check(s, d) {
    assertInputBudget("table.compare", d.text, inputs[other(s)].text);
  }
  function applyDraft(s, d, pos) {
    const c = controls[s];
    inputs[s] = d;
    active = s;
    if (c.area.value !== d.text.replace(/\r\n?/g, "\n")) c.area.value = d.text;
    c.area.setSelectionRange(...pos);
    c.pos = position(c.area);
    setExpanded(s, true);
    invalidate();
    bar();
  }
  // 历史项同时持有网页来源和解析设置，按时间合并相邻键入，导入始终单独成步。
  function commit(s, d, pos = [0, 0, "none"], typing = false) {
    check(s, d);
    const c = controls[s], old = inputs[s], last = past.at(-1);
    const now = Date.now();
    if (
      typing && last?.typing && last.s === s && now - last.time < 650 && last.end === c.pos[0] &&
      c.pos[0] === c.pos[1]
    ) {
      last.time = now;
      last.end = pos[1];
      last.size = Math.max(cost(last.d), cost(d));
    } else {
      past.push({
        s,
        d: retain(old),
        pos: c.pos,
        typing,
        end: pos[1],
        time: now,
        size: Math.max(cost(old), cost(d)),
      });
    }
    future.length = 0;
    let bytes = past.reduce((sum, x) => sum + x.size, 0);
    while (past.length > 1 && (bytes > LIMITS.historyBytes || past.length > LIMITS.historySteps)) {
      bytes -= past.shift().size;
    }
    applyDraft(s, d, pos);
  }
  function travel(forward) {
    const from = forward ? future : past, to = forward ? past : future, step = from.pop();
    if (!step) return;
    const { s, d, pos, size } = step;
    to.push({ s, d: retain(inputs[s]), pos: controls[s].pos, size });
    applyDraft(s, d.page ? { ...fromPage(d.page), header: d.header } : d, pos);
    controls[s].area.focus();
  }
  function remember(s) {
    const c = controls[s], p = position(c.area);
    if (c.pos.join() !== p.join()) {
      c.pos = p;
      ctx.changed("selection");
    }
  }
  async function replaceFile(s, file) {
    const task = job(), old = inputs[s];
    try {
      let next = draft();
      if (file) {
        // W 负责严格解码与取消。保留同一次读取的原始字节，避免混合换行或引号内 CRLF 被重写。
        let raw;
        const source = {
          size: file.size,
          async arrayBuffer() {
            raw = await file.arrayBuffer();
            return raw;
          },
        };
        const { text, eol, bom } = await ctx.readText(source, { signal: task.signal });
        if (!task.current()) return;
        const original = raw
          ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
          : (bom ? "\uFEFF" : "") + text.replaceAll("\n", eol);
        next = draft(original, file.name);
        check(s, next);
        if (!text) throw Object.assign(diagnostic("INVALID_CSV"), { side: s });
        // 先验证新文件，避免解码正确但结构错误的文件替换已有原稿。
        await execute({ validate: { side: s, next, kept: inputs[other(s)] } }, task);
        if (!task.current()) return;
      }
      if (
        old.text &&
        !await ctx.guard({
          title: file ? t("Replace") : t("Clear"),
          message: t("Guard", { s, name: old.name || t("Table", { s }), file: file?.name ?? "" }),
          download: () => save(s),
          confirm: file ? t("Replace") : t("Clear"),
        })
      ) {
        if (task.current()) ctx.status(t("Cancelled"));
        return;
      }
      if (task.current()) commit(s, next);
    } catch (e) {
      if (task.current()) fail(e);
    } finally {
      task.cancel();
    }
  }
  for (const s of sides) {
    const card = n("section", "s09-source"),
      top = n("div", "s09-top"),
      title = n("strong"),
      info = n("span", "s09-info");
    const editor = n("div", "s09-editor"), area = n("textarea"), tools = n("div", "s09-tools");
    const edit = btn(
      t("Edit"),
      () => {
        setExpanded(s, editor.hidden);
        if (!editor.hidden) area.focus();
      },
      "edit-" + s,
      { variant: "ghost", small: true },
    );
    const picker = n("input");
    picker.type = "file";
    picker.accept = ".csv,.tsv,.txt";
    picker.hidden = true;
    picker.id = "s09-file-" + s;
    picker.onchange = () => {
      const f = picker.files[0];
      picker.value = "";
      if (f) replaceFile(s, f);
    };
    const upload = btn(t("Import"), () => picker.click(), "upload-" + s, { small: true });
    const delimiter = ctx.select(
      t("Delimiter") + " " + s,
      [[",", "CSV"], ["\t", "TSV"]],
      ",",
      (v) => commit(s, { ...inputs[s], delimiter: v }, controls[s].pos),
    );
    delimiter.id = "s09-delimiter-" + s;
    const header = n("input");
    header.type = "checkbox";
    header.id = "s09-header-" + s;
    header.onchange = () => commit(s, { ...inputs[s], header: header.checked }, controls[s].pos);
    const label = n("label");
    label.append(header, t("Header"));
    const clear = btn(t("Clear"), () => replaceFile(s, null), "clear-" + s, {
      small: true,
      variant: "ghost",
    });
    const download = btn(t("Save"), () => save(s), "save-" + s, { small: true });
    tools.append(picker, upload, delimiter, label, download, clear);
    area.id = "s09-" + s;
    area.wrap = "off";
    area.placeholder = t("Paste");
    area.spellcheck = false;
    area.autocomplete = "off";
    area.setAttribute("aria-label", t("Table", { s }));
    controls[s] = {
      area,
      editor,
      edit,
      title,
      info,
      header,
      delimiter,
      clear,
      save: download,
      pos: position(area),
    };
    area.onfocus = () => active = s;
    for (const name of ["select", "keyup", "mouseup", "beforeinput", "selectionchange"]) {
      area.addEventListener(name, () => {
        if (!editing && inputs[s].text.replace(/\r\n?/g, "\n") === area.value) remember(s);
      });
    }
    area.oncompositionstart = () => {
      editing = true;
      ctx.cancelJob();
    };
    area.oncompositionend = () => editing = false;
    area.oninput = (e) => {
      const d = inputs[s],
        raw = area.value,
        auto = !d.text && raw.includes("\t") && e.inputType === "insertFromPaste";
      try {
        commit(
          s,
          { ...draft(raw), delimiter: auto ? "\t" : d.delimiter, header: d.header },
          position(area),
          e.inputType === "insertText" || e.isComposing,
        );
      } catch (error) {
        area.value = d.text;
        area.setSelectionRange(...controls[s].pos);
        fail(error);
      }
    };
    top.append(title, info, edit);
    editor.append(tools, area);
    card.append(top, editor);
    sources.append(card);
    setExpanded(s, true);
  }
  ctx.root.addEventListener("keydown", (e) => {
    if (modal) {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        modal.close();
      }
      return;
    }
    if (editing || e.isComposing) return;
    const key = e.key.toLowerCase();
    if (key === "escape" && working) {
      e.preventDefault();
      stop.click();
      return;
    }
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.target.tagName === "INPUT") return;
    if (key === "z" || key === "y") {
      e.preventDefault();
      travel(e.shiftKey || key === "y");
    }
    if (key === "enter") {
      e.preventDefault();
      run.click();
    }
  });
  function bar() {
    mapbar.replaceChildren();
    if (!mapping) {
      mapbar.append(settings);
      return;
    }
    const labels = (m) =>
      sides.map((s) => s + "." + (previous[s].columns[m[s]]?.label ?? "?")).join(" ↔ ");
    for (const [type, title] of [[true, "Key"], [false, "Fields"]]) {
      const group = mapping.filter((m) => (m.type === "key") === type);
      const b = btn(
        group.map(labels).join(" + ") || t("Map"),
        () => compute(true),
        type ? "map" : "fields",
      );
      b.title = b.textContent;
      const pair = n("div", "s09-binding");
      pair.append(n("strong", "", t(title)), b);
      mapbar.append(pair);
    }
    for (const [i, m] of mapping.entries()) {
      if (m.type === "money") {
        const input = n("input", "s09-money");
        input.value = m.tolerance;
        input.inputMode = "decimal";
        input.id = "s09-tolerance-" + i;
        input.setAttribute("aria-label", t("Tolerance") + " " + labels(m));
        input.oninput = () => {
          m.tolerance = input.value;
          invalidate("options");
        };
        mapbar.append(n("strong", "", t("Tolerance")), input);
      }
    }
  }
  function configure(tables, pairs) {
    const body = n("div", "s09-mapping"), rows = n("div");
    const list = structuredClone(pairs);
    const d = dialog(t("Map"), body, "mapping");
    function render() {
      rows.replaceChildren();
      list.forEach((m, i) => {
        const line = n("div", "s09-mapline");
        for (const s of sides) {
          const cols = tables[s].columns;
          const label = t("Table", { s }) + " " + (i + 1);
          let control;
          if (cols.length > 500) {
            control = n("input");
            control.type = "number";
            control.min = 1;
            control.max = cols.length;
            control.value = m[s] + 1;
            control.setAttribute("aria-label", label);
            const name = n("span", "", cols[m[s]]?.label);
            control.oninput = () => {
              m[s] = Number(control.value) - 1;
              name.textContent = cols[m[s]]?.label ?? "?";
            };
            line.append(name);
          } else {
            control = ctx.select(
              label,
              [["-1", "—"], ...cols.map((c) => [String(c.index), c.label])],
              String(m[s]),
              (v) => m[s] = Number(v),
            );
          }
          control.id = "s09-" + s + "-" + i;
          line.append(control);
        }
        const type = ctx.select(
          t("Fields") + " " + (i + 1),
          [["key", t("Key")], ["money", t("Money")], ["text", t("Text")]],
          m.type,
          (v) => {
            m.type = v;
            m.tolerance ??= "0.00";
            render();
            rows.querySelector("#s09-type-" + i)?.focus();
          },
        );
        type.id = "s09-type-" + i;
        line.append(type);
        if (m.type === "money") {
          const amount = n("input", "s09-money");
          amount.value = m.tolerance;
          amount.setAttribute("aria-label", t("Tolerance") + " " + (i + 1));
          amount.oninput = () => m.tolerance = amount.value;
          line.append(amount);
        }
        line.append(btn(
          "−",
          () => {
            list.splice(i, 1);
            render();
          },
          null,
          { title: t("Remove") },
        ));
        rows.append(line);
      });
    }
    const add = btn(t("Add"), () => {
      const pair = { type: "text", tolerance: "0.00" };
      for (const s of sides) {
        pair[s] = tables[s].columns.findIndex((c) => !list.some((m) => m[s] === c.index));
      }
      list.push(pair);
      render();
      rows.lastChild.querySelector("select,input").focus();
    }, "add");
    body.append(rows, add);
    d.actions.append(btn(
      t("Run"),
      () => {
        mapping = list;
        previous = columnsOnly(tables);
        d.close();
        invalidate("options");
        bar();
        compute(false);
      },
      "apply",
      { primary: true },
    ));
    render();
  }
  function execute(data, task) {
    const length = data.validate
      ? data.validate.next.text.length + data.validate.kept.text.length
      : inputs.A.text.length + inputs.B.text.length;
    if (length < 32768) return calculate(data);
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      const end = () => worker.terminate();
      task.signal.addEventListener("abort", () => {
        end();
        reject(diagnostic("CANCELLED"));
      }, { once: true });
      worker.onerror = (e) => {
        e.preventDefault();
        end();
        reject(diagnostic("WORKER"));
      };
      worker.onmessage = ({ data }) => {
        end();
        if (data.error) reject(data.error);
        else resolve(data.result);
      };
      worker.postMessage(data);
    });
  }
  async function compute(inspect) {
    if (editing) return;
    if (!inputs.A.text || !inputs.B.text) {
      ctx.status(t("Both"), { warning: true });
      return;
    }
    const task = job();
    try {
      const result = await execute({ inputs, previous, mapping, options, inspect }, task);
      if (!task.current()) return;
      const { tables, pairs } = result;
      if (inspect) {
        configure(tables, pairs);
        ctx.status(t("Map"));
        return;
      }
      if (result.error) {
        configure(tables, pairs);
        fail({ code: result.error });
        return;
      }
      mapping = pairs;
      previous = columnsOnly(tables);
      bar();
      for (const s of sides) {
        const tbl = tables[s];
        controls[s].info.textContent = (inputs[s].page ? t("Web") + " · " : "") +
          t("Rows", { n: tbl.records.length }) + " · " + tbl.columns.slice(0, 6).map((c) =>
            c.label
          ).join(" / ");
        setExpanded(s, false);
      }
      releaseReport?.();
      releaseReport = showReport({ ctx, t, n, btn, diff, review, output, dialog, fail }, result);
    } catch (e) {
      if (task.current()) fail(e);
    } finally {
      task.cancel();
    }
  }
  function preview(next) {
    const snap = ctx.revision(), { page: p } = next;
    const body = n("div", "s09-preview"),
      summary = n(
        "p",
        "",
        p.title + " · " +
          t("Dimensions", { r: p.values.length - p.headers, c: p.columnNumbers.length }),
      );
    let s = "A";
    const d = dialog(t("Pull"), body, "preview");
    const target = ctx.segments(
      t("Target"),
      sides.map((k) => [k, t("Table", { s: k })]),
      "A",
      (v) => s = v,
    );
    target.element.id = "s09-target";
    const sample = n("pre");
    sample.textContent = p.values.slice(0, 5).map((row, y) =>
      p.rowNumbers[y] + "  " +
      row.slice(0, 10).map((v, x) =>
        "[" + p.columnNumbers[x] + "] " + (p.missing[y][x] ? t("AbsentValue") : v)
      ).join("  ")
    ).join("\n");
    body.append(summary, sample, n("span", "", t("Target")), target.element);
    const positions = sides.map((k) => position(controls[k].area).join());
    const valid = () =>
      modal === d && ctx.current(snap) && !disposed &&
      sides.every((k, i) => positions[i] === position(controls[k].area).join());
    const apply = () => {
      if (modal !== d) return;
      if (!valid()) {
        d.close();
        if (ctx.current(snap)) fail({ code: "SOURCE_CHANGED" });
        return;
      }
      try {
        commit(s, next);
        d.close();
        ctx.status(t("Applied", { s }), { ok: true });
      } catch (e) {
        d.close();
        fail(e);
      }
    };
    const go = btn(
      t("Continue"),
      () => {
        if (modal !== d) return;
        if (!valid()) {
          d.close();
          if (ctx.current(snap)) fail({ code: "SOURCE_CHANGED" });
          return;
        }
        if (!inputs[s].text) {
          apply();
          return;
        }
        go.remove();
        body.replaceChildren(
          summary,
          n("strong", "s09-warning", t("Unsaved", { s })),
          n("p", "", t("Only", { s, other: other(s), name: inputs[s].name || t("Table", { s }) })),
        );
        d.actions.append(
          btn(t("Before"), () => {
            if (valid()) {
              const ok = save(s);
              d.actions.lastChild.disabled = !ok;
              if (!ok) body.append(n("p", "s09-warning", t("Failure")));
            }
          }, "before"),
          btn(t("Replace"), apply, "confirm", { primary: true }),
        );
        d.actions.firstChild.focus();
      },
      "continue",
      { primary: true },
    );
    d.actions.append(go);
  }
  async function receive(initial) {
    const task = job();
    try {
      const value = await page[initial ? "receive" : "pull"]({
        signal: task.signal,
        valid: task.current,
      });
      if (!task.current()) return;
      if (!value) {
        fail({ code: "SOURCE_CHANGED" });
        return;
      }
      const next = fromPage(value);
      ctx.status(t("Target"));
      preview(next);
    } catch (e) {
      if (task.current()) ctx.status(e.code ? page.message(e) : t("Expired"), { error: true });
    } finally {
      task.cancel();
    }
  }
  function suspend() {
    ctx.cancelJob();
    modal?.close();
    page.cancel();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    suspend();
    releaseReport?.();
    page.dispose();
    past.length = future.length = 0;
    received.clear();
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  bar();
  sync();
  ctx.status(t("Paste"));
  if (ctx.params.get("source") === "page") receive(true);
  return {
    get dirty() {
      return dirty();
    },
    get busy() {
      return working || !!modal || editing;
    },
    get sourceSlot() {
      return active;
    },
    inspectInput(slot = "A") {
      const s = slot === "B" ? "B" : "A", c = controls[s], d = inputs[s], v = ctx.revision();
      return {
        dirty: !!d.text,
        occupied: !!d.text,
        revision: v.input + v.options,
        selectionRevision: v.selection,
        position: position(c.area),
        title: t("Table", { s }) + " " + d.name,
        modes: [],
      };
    },
    acceptInput(slice, o) {
      if (disposed || o?.signal?.aborted || !ctx.isCurrent()) {
        return { ok: false, code: "CANCELLED" };
      }
      if (
        !sides.includes(o?.slot) || slice?.slot !== o.slot || slice.kind !== "text" ||
        slice.sourceTool !== "selection" || typeof slice.text !== "string" || !slice.text ||
        o.mode !== "replace" || typeof o.transferId !== "string" || !o.transferId
      ) return false;
      const v = ctx.revision();
      if (
        working || editing || modal || received.has(o.transferId) ||
        o.targetRevision !== v.input + v.options || o.selectionRevision !== v.selection ||
        position(controls[o.slot].area).join() !== controls[o.slot].pos.join()
      ) return { ok: false, code: "TARGET_CHANGED" };
      try {
        commit(o.slot, draft(slice.text));
        received.add(o.transferId);
        return true;
      } catch (e) {
        return { ok: false, code: e.code };
      }
    },
    download() {
      return sides.filter((s) => inputs[s].text).map(save).every(Boolean);
    },
    suspend,
    resume() {
      sync();
    },
    dispose,
  };
}
