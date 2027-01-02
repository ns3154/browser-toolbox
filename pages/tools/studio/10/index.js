// SPDX-License-Identifier: GPL-3.0-or-later
import { createHistory } from "../shared/history.js";
import { choose } from "../shared/dialogs.js";
import { assertInputBudget, byteLength, LIMITS } from "../shared/limits.js";
import { createPageSource } from "../shared/page/page_source.js";
import { changeRows, draft, edit, parse } from "./model.js";

const pageSize = 60;
const blank = () => createHistory({ text: JSON.stringify(draft()) });

export function mount(ctx) {
  const { node, button, board, actions, signal } = ctx;
  const t = (key, args) => ctx.t("studio10" + key, args);
  const source = createPageSource({ toolId: "url.parse", signal });
  const accepted = new Set();
  const docs = [blank()];
  let history = docs[0], state = draft(), data = null, offset = 0, compact = false;
  let busy = false, pending = false, timer, disposed = false, composition = false;
  const live = () => !disposed && ctx.isCurrent();
  const dirty = () => composition && pending || docs.some((h) => h.dirty);
  const revision = () => ctx.revision().input + ctx.revision().options;
  const selectionRevision = () => ctx.revision().selection;
  const action = (key, run, opts = {}) => {
    const b = button(t(key), run, opts);
    b.dataset.action = key;
    return b;
  };
  const box = (cl) => node("div", "s10-" + cl);
  const notice = (key) => ctx.status(t(key), { error: true });
  const field = (el, key) => {
    el.setAttribute("aria-label", t(key));
    el.autocomplete = "off";
    el.spellcheck = false;
    el.setAttribute("autocapitalize", "off");
    el.setAttribute("autocorrect", "off");
    return el;
  };
  ctx.localNote.textContent = t("Local");
  board.classList.add("s10-board");
  const bar = box("bar"),
    main = box("main"),
    warn = box("warn"),
    parts = box("parts"),
    card = box("card"),
    result = box("result");
  const input = field(node("textarea", "s10-input"), "Paste");
  input.rows = 1;
  input.placeholder = t("Paste");
  const marked = node("button", "s10-mark");
  marked.type = "button";
  marked.title = t("EditUrl");
  marked.onclick = () => {
    marked.hidden = true;
    input.hidden = false;
    input.focus();
  };
  input.onblur = () => {
    if (!pending && data?.removed && !compact) {
      marked.hidden = false;
      input.hidden = true;
    }
  };
  const badge = node("span", "tag tag-ok");
  const undo = action("Undo", () => move(-1)), redo = action("Redo", () => move(1));
  const take = action("Take", bring), clear = action("Clear", clearDraft, { variant: "ghost" });
  const show = action("Show", () => {
    compact = false;
    render();
    input.hidden = false;
    marked.hidden = true;
    input.focus();
  });
  const copyTop = action("CopyUrl", () => data && copy(data.url), { primary: true });
  const switcher = node("select", "s10-switch");
  switcher.setAttribute("aria-label", t("Draft"));
  switcher.onchange = () => activate(docs[Number(switcher.value)]);
  actions.append(switcher, show, undo, redo, take, clear, copyTop);
  bar.append(input, marked, badge);
  main.append(warn, parts, card, result);
  board.append(bar, main);
  const download = () => !pending && ctx.download(data?.url ?? state.raw, "url.txt");
  // 宿主关闭整个实例时，下载应包含所有独立草稿的当前文本，不包含撤销记录。
  function downloadWorkspace() {
    if (pending || disposed) return false;
    if (docs.length === 1) return download();
    const texts = docs.map((h) => {
      const item = JSON.parse(h.value.text);
      return parse(item)?.url ?? item.raw;
    });
    return ctx.download(JSON.stringify(texts), "urls.json", "application/json;charset=utf-8");
  }
  async function copy(text) {
    const version = ctx.revision();
    if (!text || pending || !live()) return;
    if (!await ctx.copy(text) && ctx.current(version)) {
      await choose({
        title: t("Manual"),
        signal,
        content(body) {
          const area = field(node("textarea", "s10-manual"), "Manual");
          area.readOnly = true;
          area.value = text;
          body.append(area);
          area.autofocus = true;
          area.select();
        },
      });
    }
  }
  function remember() {
    if (input.value !== (data?.url ?? state.raw) && !pending) return;
    if (disposed || composition) return;
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = input;
    const prev = history.value;
    if (prev.start !== start || prev.end !== end || prev.direction !== direction && start !== end) {
      history.setSelection(start, end, direction);
      ctx.changed("selection");
    }
  }
  input.onselect = remember;
  input.onkeyup = remember;
  input.onpointerup = remember;
  input.onbeforeinput = (e) => {
    if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
      e.preventDefault();
      move(e.inputType === "historyUndo" ? -1 : 1);
    } else remember();
  };
  ctx.root.addEventListener("keydown", (e) => {
    if (composition || e.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "z" || key === "y") {
      e.preventDefault();
      move(key === "y" || e.shiftKey ? 1 : -1);
    }
  }, { signal });
  function restoreInput() {
    const { start, end, direction } = history.value;
    input.value = data?.url ?? state.raw;
    input.setSelectionRange(start, end, direction);
  }
  function flush() {
    if (disposed || signal.aborted) return;
    clearTimeout(timer);
    pending = false;
    data = parse(state);
    render();
  }
  function apply(next, { typing = false, merge = false, focusId, collapse = false } = {}) {
    try {
      assertInputBudget("url.parse", next.raw);
      const text = JSON.stringify(next);
      if (byteLength(text) > LIMITS.historyBytes / 2) throw new RangeError();
      const parsed = typing ? null : parse(next);
      const start = typing ? input.selectionStart : 0;
      history.push({ text, start, end: typing ? input.selectionEnd : start }, { merge });
      state = next;
      data = parsed;
    } catch {
      if (typing) {
        if (pending) flush();
        restoreInput();
      }
      notice("Limit");
      return false;
    }
    source.cancel();
    clearTimeout(timer);
    ctx.changed();
    ctx.setDirty(dirty());
    pending = typing;
    compact = collapse;
    if (!focusId) offset = 0;
    else offset = Math.floor((focusId - 1) / pageSize) * pageSize;
    if (!typing) restoreInput();
    render();
    if (typing && !composition) timer = setTimeout(flush, 190);
    if (focusId) card.querySelector('[data-row="' + focusId + '"] button')?.focus();
    return true;
  }
  // 组合期间只撤下过期结果，结束时把整段输入记成一次事务。
  let compositionSeed = "";
  input.addEventListener("compositionstart", () => {
    if (disposed || signal.aborted) return;
    remember();
    compositionSeed = input.value;
    composition = true;
    clearTimeout(timer);
  }, { signal });
  function finishComposition() {
    if (!composition || disposed) return;
    composition = false;
    if (input.value === compositionSeed) {
      if (pending) flush();
      ctx.setDirty(dirty());
      return;
    }
    apply(draft(input.value), { typing: true });
    ctx.setDirty(dirty());
  }
  input.addEventListener("compositionend", finishComposition, { signal });
  input.oninput = (e) => {
    if (disposed || signal.aborted) return;
    if (composition) {
      if (!pending) {
        pending = true;
        source.cancel();
        ctx.changed();
        ctx.setDirty(true);
        data = null;
        render();
      }
      return;
    }
    apply(draft(input.value), {
      typing: true,
      merge: ["insertText", "deleteContentBackward"].includes(e.inputType),
    });
  };
  function activate(h) {
    composition = false;
    source.cancel();
    history = h;
    state = JSON.parse(h.value.text);
    ctx.changed();
    ctx.setDirty(dirty());
    offset = 0;
    compact = false;
    flush();
    restoreInput();
  }
  function move(dir) {
    if (composition || disposed) return;
    if (dir < 0 ? history.undo() : history.redo()) activate(history);
  }
  async function clearDraft() {
    const version = ctx.revision();
    if (
      state.raw &&
      await ctx.guard({
        title: t("Clear"),
        message: t("Protect"),
        confirm: t("Clear"),
        download,
        filename: "url.txt",
      }) && ctx.current(version)
    ) {
      apply(draft());
      input.focus();
    }
  }
  async function bring() {
    if (busy) {
      source.cancel();
      return;
    }
    if (pending || composition || !live()) return;
    const version = ctx.revision(), valid = () => live() && ctx.current(version);
    let mode = "replace";
    if (state.raw) {
      const options = [];
      if (docs.length <= LIMITS.sources) options.push({ value: "new", text: t("New") });
      options.push({ value: "replace", text: t("Replace"), variant: "danger" });
      mode = await choose({ title: t("Take"), message: t("Protect"), signal, download, options });
      if (!mode || !valid()) return;
    }
    busy = true;
    take.dataset.busy = "true";
    take.textContent = t("Stop");
    try {
      const value = await source.request({ scope: "url", valid });
      if (!valid()) return;
      if (
        typeof value?.url !== "string" || !/^https?:\/\//i.test(value.url) ||
        !parse(draft(value.url))
      ) return notice("Invalid");
      if (mode === "new") {
        history = blank();
        docs.push(history);
      }
      apply(draft(value.url));
    } catch (e) {
      if (valid()) ctx.status(source.message(e), { error: e.code !== "CANCELLED" });
    } finally {
      busy = false;
      delete take.dataset.busy;
      take.textContent = t("Take");
    }
  }
  async function editor(row) {
    const version = ctx.revision();
    const next = await choose({
      title: t(row ? "Edit" : "Add"),
      message: data.signed ? t("Signed") : t(state.form ? "Form" : "Literal"),
      signal,
      className: "s10-dialog",
      content(body, finish, controls, status) {
        const make = (key, value) => {
          const label = node("label", "", t(key));
          const el = field(node("input"), key);
          el.value = value;
          label.append(el);
          body.append(label);
          return el;
        };
        const name = make("Name", row?.name ?? "");
        const value = make("Value", row?.decoded ?? "");
        const initialName = name.value, initialValue = value.value;
        // 单行控件会去掉 CR/LF。旁边展示原始编码，未动的字段仍从行模型读取。
        if (row && (row.name !== initialName || row.decoded !== initialValue)) {
          body.prepend(node("pre", "studio-preview", row.part));
        }
        const eq = make("Equals", "");
        eq.type = "checkbox";
        eq.checked = row?.equals ?? true;
        value.oninput = () => {
          if (value.value) eq.checked = true;
        };
        const save = action("Save", () => {
          if (!eq.checked && value.value) {
            status.textContent = t("NeedEquals");
            return;
          }
          try {
            const updated = edit(state, row, {
              name: row && name.value === initialName ? row.name : name.value,
              decoded: row && value.value === initialValue ? row.decoded : value.value,
              equals: eq.checked,
            });
            parse(updated);
            finish(updated);
          } catch (e) {
            status.textContent = t(e.code === "LIMIT_EXCEEDED" ? "Limit" : "Invalid");
          }
        }, { primary: true });
        controls.append(save);
        body.onkeydown = (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            save.click();
          }
        };
      },
    });
    if (next && ctx.current(version)) {
      apply(next, { focusId: row?.id ?? data.length + 1, collapse: !!row });
    }
  }
  async function clean() {
    const model = data, ids = model.matches;
    const version = ctx.revision();
    const ok = await choose({
      title: t("Clean"),
      message: t("Check", { count: ids.length }) + (model.signed ? " " + t("Signed") : ""),
      signal,
      className: "s10-clean",
      options: [{ value: "remove", text: t("Remove"), variant: "danger" }],
      content(body) {
        const list = node("pre", "studio-preview");
        const n = node("span");
        let start = 0;
        const prev = action("Prev", () => display(start - pageSize)),
          next = action("Next", () => display(start + pageSize));
        function display(at) {
          start = at;
          const end = Math.min(ids.length, start + pageSize);
          list.textContent = ids.slice(start, end).map((id) => "#" + id + "  " + model.row(id).part)
            .join("\n");
          list.scrollTop = 0;
          n.textContent = (start + 1) + "–" + end + " / " + ids.length;
          prev.disabled = start === 0;
          next.disabled = end === ids.length;
          if (document.activeElement?.disabled) (next.disabled ? prev : next).focus();
        }
        body.append(list);
        if (ids.length > pageSize) {
          const jump = field(node("input", "s10-jump"), "Number");
          jump.type = "number";
          jump.min = "1";
          jump.max = String(ids.length);
          jump.value = "1";
          jump.onkeydown = (e) => {
            if (e.key === "Enter" && jump.reportValidity() && jump.value) {
              display(Math.floor((jump.valueAsNumber - 1) / pageSize) * pageSize);
            }
          };
          body.append(jump, prev, n, next);
        }
        display(0);
      },
    });
    function* hits() {
      for (const id of ids) yield model.row(id);
    }
    if (ok && ctx.current(version)) {
      apply(changeRows(state, hits(), "tracking"));
      card.querySelector("[data-action=Add]").focus();
    }
  }
  function showMarks() {
    marked.replaceChildren();
    if (!data?.removed) return;
    marked.append(offset ? "…" : data.base + "?");
    for (const row of data.range(offset, pageSize)) {
      if (row.id > 1) marked.append("&");
      marked.append(row.deleted ? node("del", "", row.part) : row.part);
    }
    marked.append(offset + pageSize < data.length ? "…" : data.hash);
  }
  function rowElement(row) {
    const { id, old, deleted, badName, badValue, name, decoded, value, equals } = row;
    const tr = node("tr");
    tr.dataset.row = id;
    const renamed = old && old.key !== row.key;
    const changed = old && (old.value !== value || old.equals !== equals);
    tr.className = deleted
      ? "s10-deleted"
      : renamed
      ? "s10-renamed"
      : changed || !old
      ? "s10-changed"
      : "";
    const cell = (text, cls = "") => {
      const td = node("td", cls, text);
      tr.append(td);
      return td;
    };
    cell(id);
    const key = cell("", badName ? "s10-bad" : "");
    key.append(node("strong", renamed ? "s10-edited" : "", name || t("Empty")));
    if (!compact) {
      cell(value || t(equals ? "Empty" : "Bare"), "mono" + (badValue ? " s10-bad" : ""));
    }
    const val = cell("", badValue ? "s10-bad" : "");
    val.append(
      node(
        "span",
        changed ? "s10-edited" : "",
        decoded || t(equals ? "Keep" : row.part ? "Bare" : "Segment"),
      ),
    );
    const tags = cell(), buttons = cell();
    const tag = (key, type = "", args) =>
      tags.append(node("span", "tag tag-" + type, t(key, args)));
    const run = (key, fn, variant) => buttons.append(action(key, fn, { small: true, variant }));
    const alter = (type) => () =>
      apply(changeRows(state, [row], type), { focusId: id, collapse: compact });
    if (badName) tag("BadName", "danger");
    if (badValue) tag("BadValue", "danger");
    if (data.counts.get(name) > 1) tag("Duplicate", "info", { n: row.occurrence });
    if (deleted) {
      tag(deleted === "tracking" ? "Removed" : "Deleted", "danger");
      run(deleted === "tracking" ? "UndoClean" : "Undelete", alter("restore"));
    } else {
      if (!old) tag("Added", "ok");
      if (renamed) tag("Renamed", "info", { old: old.name });
      if (changed) tag("Changed", "ok", { old: old.decoded });
      if (!tags.childElementCount) {
        tag(
          !value
            ? equals ? "Kept" : row.part ? "Bare" : "Segment"
            : decoded !== value
            ? "Decoded"
            : "Same",
          decoded !== value ? "ok" : "",
        );
      }
      if (renamed || changed) run("Reset", alter("reset"));
      run("Edit", () => editor(row));
      if (value && (value !== decoded || badValue)) run("CopyRaw", () => copy(value));
      if (decoded && !badValue) run("CopyValue", () => copy(decoded));
      run("Delete", alter("manual"), "ghost");
    }
    return tr;
  }
  function drawTable() {
    showMarks();
    const head = box("head"), tools = box("tools");
    head.append(node("strong", "", t("Count", { total: data.total, kept: data.kept })), tools);
    const form = action(
      state.form ? "Form" : "Literal",
      () => {
        apply({ ...state, form: !state.form });
        card.querySelector("[aria-pressed]")?.focus();
      },
      { small: true, variant: "ghost" },
    );
    form.setAttribute("aria-pressed", String(state.form));
    tools.append(
      form,
      action("Clean", clean, { disabled: !data.matches.length }),
      action("Add", () => editor(), { variant: "soft" }),
    );
    const wrap = box("scroll"), table = node("table", "data-table");
    const header = table.createTHead().insertRow();
    const keys = ["Number", "Name", ...(compact ? [] : ["Raw"]), "Value", "State", "Actions"];
    const widths = compact ? [6, 20, 24, 22, 28] : [4.4, 13.4, 21.3, 12, 13, 35.9];
    keys.forEach((key, i) => {
      const th = node("th", "", t(key));
      th.scope = "col";
      th.style.width = widths[i] + "%";
      header.append(th);
    });
    const tbody = table.createTBody();
    for (const row of data.range(offset, pageSize)) tbody.append(rowElement(row));
    wrap.append(table);
    const top = card.querySelector(".s10-scroll")?.scrollTop ?? 0;
    card.replaceChildren(head, wrap);
    wrap.scrollTop = top;
    if (data.length > pageSize) {
      const go = (dir) => {
        offset += dir * pageSize;
        wrap.scrollTop = 0;
        drawTable();
        card.querySelector("tbody button")?.focus();
      };
      const jump = field(node("input", "s10-jump"), "Number");
      jump.type = "number";
      jump.min = "1";
      jump.max = String(data.length);
      jump.value = String(offset + 1);
      jump.onkeydown = (e) => {
        if (e.key === "Enter" && jump.reportValidity() && jump.value) {
          go(Math.floor((jump.valueAsNumber - 1) / pageSize) - offset / pageSize);
          card.querySelector('[data-row="' + jump.value + '"] button')?.focus();
        }
      };
      tools.prepend(
        jump,
        action("Prev", () => go(-1), { disabled: !offset }),
        node(
          "span",
          "",
          offset + 1 + "–" + Math.min(offset + pageSize, data.length) + " / " + data.length,
        ),
        action("Next", () => go(1), { disabled: offset + pageSize >= data.length }),
      );
    }
  }
  function render() {
    switcher.hidden = docs.length === 1;
    if (!switcher.hidden) {
      switcher.replaceChildren(...docs.map((h, i) => {
        const item = node("option", "", t("Draft") + " " + (i + 1) + (h.dirty ? " *" : ""));
        item.value = i;
        item.selected = h === history;
        return item;
      }));
    }
    const ready = !!data;
    board.classList.toggle("s10-compact", compact);
    undo.disabled = !history.canUndo;
    redo.hidden = !history.canRedo;
    show.hidden = copyTop.hidden = !compact;
    copyTop.dataset.action = compact ? "CopyUrl" : "CopyHidden";
    bar.hidden = compact;
    take.hidden = clear.hidden = ctx.localNote.hidden = compact;
    clear.disabled = !state.raw || pending;
    take.disabled = pending && !busy;
    marked.hidden = !(data?.removed && document.activeElement !== input);
    input.hidden = !marked.hidden;
    marked.replaceChildren();
    badge.hidden = !data?.cleaned;
    warn.hidden =
      parts.hidden =
      card.hidden =
      result.hidden =
        !ready;
    for (const area of [warn, parts, card, result]) area.replaceChildren();
    if (!ready) {
      const key = pending ? "Pending" : state.raw ? "Invalid" : "Paste";
      warn.hidden = !state.raw || pending;
      if (!warn.hidden) warn.textContent = t(key);
      ctx.status(t(key), { error: !pending && !!state.raw });
      ctx.stats();
      return;
    }
    if (data.cleaned) badge.textContent = t("Cleaned", { n: data.cleaned });
    warn.hidden = !(data.signed || data.malformed);
    warn.textContent = [data.signed ? t("Signed") : "", data.malformed ? t("Malformed") : ""].join(
      " ",
    ).trim();
    parts.hidden = compact;
    for (
      const [key, value] of Object.entries({
        Scheme: data.scheme,
        Host: data.hostname,
        Port: data.port,
        Path: data.path,
        Hash: data.hash,
      })
    ) {
      const part = box("part");
      part.append(node("span", "", t(key)), node("strong", "mono", value || "—"));
      parts.append(part);
    }
    drawTable();
    const head = box("head"), tools = box("tools");
    head.append(node("strong", "", t(compact ? "Live" : "Built")), tools);
    tools.append(
      action("Download", download, { small: true, variant: "ghost" }),
      action("CopyJson", () => copy(data.json()), { small: true }),
    );
    if (!compact) {
      tools.append(action("CopyUrl", () => copy(data.url), { primary: true, small: true }));
    }
    const pairs = box("pairs");
    pairs.append(
      t("Ordered") + " ",
      node(
        "code",
        "s10-json",
        data.json(pageSize) +
          (data.kept > pageSize ? " … (1–" + pageSize + " / " + data.kept + ")" : ""),
      ),
    );
    result.append(head, node("div", "s10-url", data.url), pairs);
    ctx.status(t("Summary", { changed: data.modified, deleted: data.removed }), { ok: true });
    ctx.stats(t("Order"));
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  render();
  return {
    get dirty() {
      return dirty();
    },
    get revision() {
      return revision();
    },
    get selectionRevision() {
      return selectionRevision();
    },
    get busy() {
      return busy || pending;
    },
    inspectInput() {
      return {
        dirty: dirty(),
        occupied: !!state.raw,
        revision: revision(),
        selectionRevision: selectionRevision(),
        start: input.selectionStart,
        end: input.selectionEnd,
        modes: [],
      };
    },
    acceptInput(slice, opts = {}) {
      if (
        !live() || busy || pending || composition || opts.signal?.aborted ||
        opts.mode !== "replace" ||
        opts.slot !== "input" || slice?.slot !== "input" || slice.sourceTool !== "selection" ||
        slice.kind !== "text" || typeof slice.text !== "string" || !slice.text.trim() ||
        typeof opts.transferId !== "string" || !opts.transferId.trim() ||
        accepted.has(opts.transferId) || opts.targetRevision !== revision() ||
        opts.selectionRevision !== selectionRevision()
      ) return false;
      if (!apply(draft(slice.text))) return false;
      accepted.add(opts.transferId);
      return true;
    },
    download: downloadWorkspace,
    suspend() {
      source.cancel();
      finishComposition();
      if (pending) flush();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      source.dispose();
      accepted.clear();
      docs.length = 0;
    },
  };
}
