// SPDX-License-Identifier: GPL-3.0-or-later
import { calculate, defaults, occupied, operations, receive } from "./model.js";
import { assertInputBudget, byteLength, diagnostic, LIMITS } from "../shared/limits.js";
import { integer, validId } from "../shared/handoff/protocol.js";

export function mount(ctx) {
  const { node, button, board, toolbar, actions } = ctx;
  const t = (k, args) => ctx.t("studio03" + k, args);
  const tag = (el, key) => {
    el.dataset.s03 = key;
    return el;
  };
  const box = (cls, ...children) => {
    const el = node("div", "s03-" + cls);
    el.append(...children);
    return el;
  };
  const btn = (key, label, run, options) => tag(button(t(label), run, options), key);
  const label = (k, el) => {
    const l = node("label", "s03-label", t(k));
    l.append(el);
    return l;
  };
  const muted = { small: true, variant: "ghost" };
  const tabs = (key, keys, initial, run) => {
    const group = ctx.segments(t(key), keys.map((k) => [k, t(k)]), initial, run);
    for (const [k, b] of group.buttons) tag(b, k);
    return group;
  };
  let state = { A: { text: "" }, B: { text: "" }, query: "", o: { ...defaults } }, output = null;
  let draft = null, full = false, disposed = false, composing = false, sending = false, load = 0;
  let mainJob, previewJob, epoch = 0, previewEpoch = 0, manual = false;
  const past = [], future = [], receipts = new Set(), editors = {}, heads = {}, controls = {};
  const active = () => !disposed && !ctx.signal.aborted && ctx.isCurrent();
  const dirty = () => composing || occupied(state.A) || occupied(state.B) || !!state.query;
  const pos = (el) => [el.selectionStart, el.selectionEnd];
  const fail = (key) => ctx.status(t(key), { error: true });
  const revision = () => ctx.revision().input + ctx.revision().options;
  const selection = () => ctx.revision().selection;
  const formatError = (e) =>
    e?.code === "LIMIT_EXCEEDED" ? "Limit" : e?.code === "Delimiter" ? "Delimiter" : "Failed";
  const pending = new Set();
  function save(data, name) {
    try {
      if (
        ctx.download(
          data,
          name,
          ...(name.endsWith(".json") ? ["application/json;charset=utf-8"] : []),
        )
      ) return true;
    } catch { /* 保留原稿供重试。 */ }
    ctx.toast(t("Failed"), true);
    return false;
  }
  function download(slot) {
    if (!slot) {
      return save(JSON.stringify({ A: state.A, B: state.B, query: state.query }), "lists.json");
    }
    const src = state[slot];
    if (src.cells) return save(JSON.stringify(src.cells), "list-" + slot + ".json");
    return save(
      (src.bom ? "\ufeff" : "") + src.text.replaceAll("\n", src.eol ?? "\n"),
      "list-" + slot + ".txt",
    );
  }
  async function protect(slot, action, name = "") {
    if (!occupied(state[slot])) return true;
    return await ctx.guard({
      title: t(action),
      message: t("Protect", { slot, name }),
      confirm: t(action),
      download: () => download(slot),
    });
  }
  function syncHistory() {
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    ctx.setDirty(dirty());
  }
  // 快照共享未变栏位。按可恢复的旧栏位和新栏位较大者计费，整列元数据随一次交接一起撤销。
  function commit(next, field, typing = false, before) {
    const el = editors[field];
    const old = state;
    const cost = (s) => {
      if (!el) return byteLength(JSON.stringify(s.o));
      if (field === "query") return byteLength(s.query);
      const src = s[field];
      return byteLength(src.text) + (src.cells?.length ?? 0) * 40;
    };
    const now = Date.now(), last = past.at(-1);
    const merge = typing && last?.typing && last.field === field && now - last.time < 700 &&
      before && before[0] === before[1] && last.end?.[0] === before[0] && last.end[1] === before[1];
    const item = {
      field,
      typing,
      time: now,
      old: merge ? last.old : old,
      next,
      start: merge ? last.start : before ?? (el ? pos(el) : null),
      end: el ? (typing ? pos(el) : [next[field].text.length, next[field].text.length]) : null,
    };
    item.cost = Math.max(cost(item.old), cost(next));
    if (item.cost > LIMITS.historyBytes) throw diagnostic("LIMIT_EXCEEDED");
    if (merge) past.pop();
    past.push(item);
    future.length = 0;
    let total = past.reduce((sum, e) => sum + e.cost, 0);
    while (past.length > LIMITS.historySteps || total > LIMITS.historyBytes) {
      total -= past.shift().cost;
    }
    apply(next, field, typing ? null : item.end, false);
  }
  function move(back) {
    if (composing) return;
    const entry = (back ? past : future).pop();
    if (!entry) return;
    entry.typing = false;
    (back ? future : past).push(entry);
    draft = null;
    if (entry.field === "query") full = true;
    apply(back ? entry.old : entry.next, entry.field, back ? entry.start : entry.end, true);
  }
  function apply(next, field, position, focus) {
    state = next;
    ctx.changed(field === "o" ? "options" : "input");
    const el = editors[field];
    if (el && position) {
      el.value = field === "query" ? state.query : state[field].text;
      el.setSelectionRange(...position);
      if (focus) el.focus();
    }
    syncHistory();
    syncControls(field !== "query");
    if (field !== "query") schedule();
    else availability();
  }
  function option(key, value) {
    if (state.o[key] === value) return;
    try {
      const o = { ...state.o, [key]: value };
      assertInputBudget("text.batch", ...Object.values(o).filter((v) => typeof v === "string"));
      commit({ ...state, o }, "o");
    } catch (err) {
      syncControls();
      fail(formatError(err));
    }
  }
  function setSource(slot, source) {
    const next = { ...state, [slot]: source };
    if (!occupied(state.A) && !occupied(state.B) && occupied(source)) {
      next.o = { ...state.o, op: "List" + slot };
    }
    assertInputBudget("text.batch", next.A.text, next.B.text);
    if ((next.A.cells?.length ?? 0) + (next.B.cells?.length ?? 0) > LIMITS.listItems) {
      throw diagnostic("LIMIT_EXCEEDED");
    }
    commit(next, slot);
  }
  function editor(key, title) {
    const area = editors[key] = tag(node("textarea", "s03-editor"), key);
    area.setAttribute("aria-label", t(title));
    area.placeholder = t(key === "query" ? "Manual" : "Hint");
    area.spellcheck = false;
    let before, compositionSelection, last = pos(area).join(",");
    function selected() {
      const p = pos(area).join(",");
      if (p !== last) {
        last = p;
        ctx.changed("selection");
      }
    }
    for (const event of ["select", "keyup", "mouseup", "selectionchange"]) {
      area.addEventListener(event, selected);
    }
    area.addEventListener("beforeinput", (e) => {
      before = pos(area);
      if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
        e.preventDefault();
        move(e.inputType === "historyUndo");
      }
    });
    // 输入法持有查询编辑区时不写回 value，不把候选字串放进撤销栈或交接内容。
    // 组字开始即使旧交接失效，结束时一次性读取最终值和光标，不依赖额外的 input。
    area.addEventListener("compositionstart", () => {
      composing = true;
      compositionSelection = [...pos(area), area.selectionDirection];
      ctx.changed("input");
      ctx.setDirty(true);
      if (key !== "query") schedule();
      availability();
    });
    area.addEventListener("compositionend", () => {
      composing = false;
      before = compositionSelection;
      if (area.value !== (key === "query" ? state.query : state[key].text)) recordEdit(false);
      else {
        syncHistory();
        if (key !== "query") schedule();
      }
      availability();
      compositionSelection = before = null;
    });
    area.addEventListener("input", (e) => {
      if (composing || area.value === (key === "query" ? state.query : state[key].text)) {
        before = null;
        return;
      }
      recordEdit(e.inputType === "insertText");
    });
    function recordEdit(merge) {
      try {
        const value = area.value;
        if (key === "query") assertInputBudget("text.batch", value);
        else {
          if (state[key].cells) throw diagnostic("UNSUPPORTED_TYPE");
          assertInputBudget("text.batch", value, state[key === "A" ? "B" : "A"].text);
        }
        const next = key === "query" ? value : { ...state[key], text: value };
        if (!merge && past.length) past.at(-1).typing = false;
        commit({ ...state, [key]: next }, key, true, before);
        if (!merge) past.at(-1).typing = false;
      } catch (err) {
        area.value = key === "query" ? state.query : state[key].text;
        if (before) area.setSelectionRange(...before);
        syncHistory();
        fail(formatError(err));
      }
      before = null;
    }
    return area;
  }
  async function importFile(slot, file) {
    if (!file) return;
    const id = ++load, snap = ctx.revision();
    pending.add(id);
    try {
      const src = await ctx.readText(file);
      if (id !== load || !ctx.current(snap)) return;
      if (await protect(slot, "Import", file.name) && id === load && ctx.current(snap)) {
        setSource(slot, src);
      }
    } catch (err) {
      if (id === load && ctx.current(snap)) fail(formatError(err));
    } finally {
      pending.delete(id);
    }
  }
  const left = box("left"), right = box("right");
  board.classList.add("s03-board");
  board.append(left, right);
  const resize = typeof ResizeObserver === "function"
    ? new ResizeObserver((entries) => {
      for (const { target } of entries) heads[target.dataset.s03].align();
    })
    : null;
  for (const slot of ["A", "B"]) {
    const area = editor(slot, "List" + slot);
    const file = node("input");
    file.type = "file";
    file.hidden = true;
    file.addEventListener("change", () => {
      importFile(slot, file.files[0]);
      file.value = "";
    });
    const meta = tag(node("span", "pane-meta"), "meta" + slot);
    const mark = node("span", "s03-mark");
    const flatten = btn("edit" + slot, "Flatten", async () => {
      if (await protect(slot, "Flatten")) setSource(slot, { text: state[slot].text });
    }, muted);
    const clear = btn("clear" + slot, "Clear", async () => {
      if (await protect(slot, "Clear")) setSource(slot, { text: "" });
    }, muted);
    const fileActions = box(
      "files",
      btn("import" + slot, "Import", () => file.click(), muted),
      btn("save" + slot, "Save", () => download(slot), muted),
    );
    const fileOptions = disclosure("files" + slot, "Options", fileActions);
    fileOptions.classList.add("btn-ghost", "btn-sm");
    fileOptions.title = t("List" + slot) + " · " + t("Import") + " / " + t("Save");
    fileOptions.setAttribute("aria-label", fileOptions.title);
    fileOptions.textContent = "…";
    const header = box(
      "head",
      node("strong", "", t("List" + slot)),
      meta,
      mark,
      flatten,
      clear,
      fileOptions,
      fileActions,
      file,
    );
    const details = node("details", "s03-source");
    const summary = node("summary"), detail = node("pre");
    details.append(summary, detail);
    const layer = node("pre", "s03-mirror");
    layer.setAttribute("aria-hidden", "true");
    const align = () => {
      if (!layer.hasChildNodes()) return;
      // 两层由同一容器排版。只同步滚动，避免把上一次布局的整数尺寸写回镜像。
      layer.scrollTop = area.scrollTop;
      layer.scrollLeft = area.scrollLeft;
    };
    area.addEventListener("scroll", align);
    resize?.observe(area);
    const pane = box("pane", header, details, box("input", layer, area));
    heads[slot] = {
      pane,
      meta,
      mark,
      flatten,
      clear,
      details,
      summary,
      detail,
      layer,
      align,
      header,
    };
    left.append(pane);
  }
  const undo = btn("undo", "Undo", () => move(true), muted),
    redo = btn("redo", "Redo", () => move(false), muted);
  const run = btn("run", "Run", () => schedule(true)),
    stop = btn("stop", "Stop", () => {
      cancel();
      fail("Stopped");
    });
  const filter = btn("filter", "Filter", () => showFilter(draft === null));
  const extra = box("extra");
  function select(key, title, keys) {
    const el = ctx.select(
      t(title),
      keys.map((k) => [k, t(k)]),
      defaults[key],
      (v) => option(key, v),
    );
    controls[key] = tag(el, key);
    return el;
  }
  function toggle(key, title) {
    const el = controls[key] = btn(key, title, () => option(key, !state.o[key]));
    el.dataset.caption = t(title);
    return el;
  }
  function input(key, title) {
    const el = controls[key] = tag(node("input", "s03-field"), key);
    el.addEventListener("change", () => option(key, el.value));
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) option(key, el.value);
    });
    return label(title, el);
  }
  const custom = input("delimiter", "DelimiterLabel"), joiner = input("separator", "Join");
  function disclosure(key, title, panel) {
    const trigger = btn(key, title, () => {
      panel.hidden = !panel.hidden;
      trigger.setAttribute("aria-expanded", String(!panel.hidden));
    });
    trigger.setAttribute("aria-expanded", "false");
    panel.hidden = true;
    return trigger;
  }
  const affix = box(
    "extra",
    input("prefix", "Prefix"),
    input("suffix", "Suffix"),
    label("Quote", select("quote", "Quote", ["None", "Single", "Double"])),
  );
  const replace = box("extra", input("find", "Find"), input("replacement", "Replace"));
  const more = disclosure("more", "Options", extra);
  const wrap = btn("wrap", "Wrap", () => {
    const off = board.classList.toggle("s03-nowrap");
    wrap.setAttribute("aria-pressed", String(!off));
    for (const key of ["A", "B"]) {
      editors[key].wrap = off ? "off" : "soft";
      heads[key].align();
    }
  });
  wrap.setAttribute("aria-pressed", "true");
  const clean = btn("clean", "Clean", () => {
    const on = !(state.o.trim && state.o.drop);
    commit({ ...state, o: { ...state.o, trim: on, drop: on } }, "o");
  });
  const drop = toggle("drop", "Drop");
  extra.append(toggle("trim", "Trim"), toggle("ignore", "Ignore"), wrap);
  const applied = tag(node("input", "s03-field"), "applied");
  applied.placeholder = t("Blank");
  applied.addEventListener("input", () => {
    if (draft === null) showFilter(true, false);
    term.value = applied.value;
    previewInput();
  });
  const appliedLabel = label("Filter", applied);
  const split = select("split", "Split", ["Mixed", "Comma", "Lines", "Tab", "Custom"]);
  split.options[0].textContent = t("DelimiterLabel") + " · " + t("Mixed");
  const sort = select("sort", "Sort", ["Original", "Asc", "Desc"]);
  sort.options[0].textContent = t("Sort");
  const casing = select("casing", "Case", ["Keep", "Upper", "Lower"]);
  casing.options[0].textContent = t("Case");
  const affixButton = disclosure("affix", "Affix", affix);
  const replaceButton = disclosure("replace", "Substitute", replace);
  toolbar.append(
    label("Scope", select("scope", "Scope", ["Both", "ListA", "ListB", "Result"])),
    split,
    custom,
    appliedLabel,
    clean,
    drop,
    toggle("unique", "Unique"),
    filter,
    sort,
    affixButton,
    replaceButton,
    casing,
    label("Join", select("join", "Join", ["CommaSpace", "Comma", "Lines", "Tab", "Custom"])),
    joiner,
    more,
    undo,
    redo,
    run,
    stop,
    affix,
    replace,
    extra,
  );
  const steps = node("details", "s03-card s03-steps");
  const stepBody = tag(node("tbody"), "steps"), table = node("table", "s03-table");
  const tr = node("tr"), thead = node("thead");
  for (const key of ["Step", "Total", "Change"]) tr.append(node("th", "", t(key)));
  thead.append(tr);
  table.append(thead, stepBody);
  const stepSummary = node("summary", "s03-head", t("Steps"));
  const detailToggle = btn("detail", "Options", () => {
    const open = table.classList.toggle("s03-all");
    detailToggle.setAttribute("aria-expanded", String(open));
  }, muted);
  detailToggle.setAttribute("aria-expanded", "false");
  steps.append(stepSummary, table, detailToggle);
  const term = tag(node("input", "s03-field"), "term");
  const remaining = tag(node("span", "s03-remaining"), "remaining");
  const previewText = tag(box("preview"), "preview");
  previewText.setAttribute("aria-live", "polite");
  const applyFilter = btn("apply", "Apply", () => {
    const value = draft;
    showFilter(false);
    option("filter", value);
  }, { primary: true });
  const preview = box(
    "card",
    box("head", node("strong", "", t("Preview")), node("span", "s03-badge", t("Unapplied"))),
    box(
      "row",
      label("Contains", term),
      remaining,
      btn("cancel", "Cancel", () => showFilter(false)),
      applyFilter,
    ),
    previewText,
    node("p", "s03-note", t("PreviewHint")),
  );
  term.addEventListener("input", previewInput);
  function previewInput() {
    if (document.activeElement !== applied) applied.value = state.o.filter;
    remaining.textContent = "";
    draft = term.value;
    if (byteLength(draft) > LIMITS.textBytes) {
      cancel(true);
      applyFilter.disabled = true;
      previewText.textContent = t("Limit");
      return;
    }
    refreshPreview();
  }
  for (const field of [term, applied]) {
    field.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter" && !applyFilter.disabled) applyFilter.click();
      if (e.key === "Escape") showFilter(false);
    });
  }
  left.append(steps, preview);
  function showFilter(open, focus = true) {
    draft = open ? state.o.filter : null;
    term.value = draft ?? "";
    steps.open = open || compact();
    syncControls();
    refreshPreview();
    if (!focus) return;
    if (open) term.focus();
    else {
      applied.value = state.o.filter;
      filter.focus();
    }
  }
  const group = tabs("Result", operations, "ListA", (v) => option("op", v));
  const cards = box("cards"), stats = {};
  for (const k of ["ListA", "Intersection", "OnlyA", "OnlyB"]) {
    const count = node("strong"), card = button("", () => option("op", k));
    card.className = "s03-stat";
    card.append(node("span", "", t(k)), count);
    stats[k] = { count, card };
    cards.append(card);
  }
  const joined = tag(node("pre", "s03-output"), "joined"), current = node("strong");
  const copyList = btn("copyList", "CopyList", () => copy(output?.list), { primary: true });
  const copyJoin = btn("copyJoined", "CopyJoined", () => copy(output?.joined), {
    small: true,
    variant: "soft",
  });
  const exportBtn = btn("export", "Export", () => output && save(output.joined, "result.txt"));
  actions.append(exportBtn, copyList);
  const inlineCopy = btn("copyIds", "CopyList", () => copy(output?.list), {
    small: true,
    variant: "soft",
  });
  const result = box("card", box("head", current, inlineCopy, copyJoin), joined);
  const kind = tabs("SQL", ["Number", "String"], "Number", (v) => option("sql", v));
  const sql = tag(node("pre", "s03-condition"), "sql"),
    sqlTitle = node("strong"),
    note = node("div", "s03-note");
  const escape = select("escape", "Escape", ["Ask", "MySQL", "Literal"]);
  const copySQL = btn("copySql", "CopySQL", () => copy(output?.sql.text), { small: true });
  const query = editor("query", "Full");
  const fullBtn = btn("full", "Full", () => {
    full = !full;
    ctx.changed("options");
    syncControls();
    availability();
    if (full) query.focus();
  }, { small: true });
  const send = btn("send", "Send", async () => {
    const text = full ? state.query : output?.sql.text;
    if (!active() || !canSend() || !ctx.canHandoff("code.format")) return;
    sending = true;
    availability();
    try {
      await ctx.handoff("code.format", { kind: "code", language: "sql", text }, { slot: "input" });
    } catch {
      if (active()) fail("Failed");
    } finally {
      sending = false;
      availability();
    }
  }, { small: true, variant: "soft" });
  const sqlRow = box("row", sql, escape, copySQL, fullBtn, send);
  const listRow = box(
    "row",
    node("strong", "", t("Identifiers")),
    tag(node("code"), "ids"),
    node("span", "pane-meta"),
  );
  listRow.classList.add("s03-current");
  const ids = listRow.querySelector("code"), idCount = listRow.querySelector("span");
  const sqlCard = box(
    "card",
    box("head", sqlTitle, kind.element),
    sqlRow,
    note,
    query,
  );
  sqlCard.classList.add("s03-sql");
  right.append(box("tabs", group.element), cards, result, sqlCard, listRow);
  async function copy(value) {
    if (!value) return;
    const snapshot = ctx.revision();
    let copied = false;
    try {
      copied = await ctx.copy(value);
    } catch { /* 保留可手动选择的内容。 */ }
    if (!copied && ctx.current(snapshot)) {
      const fallback = node("textarea", "s03-editor s03-fallback");
      fallback.value = value;
      fallback.readOnly = true;
      fallback.setAttribute("aria-label", t("Fallback"));
      right.prepend(fallback);
      fallback.focus();
      fallback.select();
      fallback.addEventListener("blur", () => fallback.remove(), { once: true });
    }
  }
  function canSend() {
    if (composing || sending) return false;
    return full ? query.value === state.query && !!state.query.trim() : !!output?.sql.text;
  }
  function availability() {
    inlineCopy.disabled = copyList.disabled = !output?.list;
    copyJoin.disabled = !output?.joined;
    exportBtn.disabled = !output?.size;
    copySQL.disabled = !output?.sql.text;
    send.hidden = !ctx.canHandoff("code.format");
    send.disabled = !canSend();
    send.textContent = t(full ? "SendFull" : "Send");
    run.hidden = !manual && (!!output || !!mainJob);
    stop.hidden = !mainJob && !previewJob;
  }
  const originalTitle = ctx.title.textContent;
  function compact() {
    return state.o.scope === "ListA" && !occupied(state.B) && state.o.op === "ListA" &&
      (state.o.split === "Custom" || draft !== null);
  }
  function layout(single, updating) {
    const changed = board.classList.contains("s03-single") !== single;
    board.classList.toggle("s03-single", single);
    board.classList.toggle("s03-filtering", single || draft !== null);
    if (changed) {
      ctx.localNote.hidden = single;
      steps.open = single || draft !== null;
      ctx.title.textContent = single ? t("CustomTitle") : originalTitle;
      heads.A.header.firstChild.textContent = t(single ? "OriginalA" : "ListA");
      copyList.classList.toggle("btn-primary", !single);
      copySQL.classList.toggle("btn-primary", single);
      copySQL.classList.toggle("btn-sm", !single);
      copySQL.textContent = t(single ? "CopyIN" : "CopySQL");
      if (single) {
        actions.append(copySQL);
        listRow.append(fullBtn, send);
        extra.append(sort, affixButton, replaceButton, exportBtn);
        // 单名单的拼接文本与编号仍可分别复制。
        extra.append(copyJoin);
      } else {
        sqlRow.append(copySQL, fullBtn, send);
        actions.prepend(exportBtn);
        filter.after(sort, affixButton, replaceButton);
        inlineCopy.after(copyJoin);
      }
      kind.buttons.get("Number").textContent = t(single ? "Numeric" : "Number");
      kind.buttons.get("String").textContent = t(single ? "Strings" : "String");
      if (output && !updating) render(output);
    }
    detailToggle.hidden = !single;
    listRow.hidden = !single;
    appliedLabel.hidden = !single;
    if (document.activeElement !== applied || draft === null) applied.value = state.o.filter;
    clean.hidden = single;
    if (single && drop.parentNode !== toolbar) clean.after(drop);
    if (!single && drop.parentNode !== extra) controls.trim.after(drop);
    const both = state.o.trim && state.o.drop;
    clean.setAttribute("aria-pressed", state.o.trim !== state.o.drop ? "mixed" : String(both));
    clean.classList.toggle("btn-soft", both);
    clean.textContent = (both ? "✓ " : state.o.trim || state.o.drop ? "− " : "") +
      t(state.o.trim !== state.o.drop ? state.o.trim ? "Trim" : "Drop" : "Clean");
    casing.options[0].textContent = t(single ? "Keep" : "Case");
  }
  function syncControls(updating = false) {
    const { o } = state;
    for (const [k, el] of Object.entries(controls)) {
      if (typeof o[k] === "boolean") {
        el.setAttribute("aria-pressed", String(o[k]));
        el.classList.toggle("btn-soft", o[k]);
        el.textContent = (o[k] ? "✓ " : "") + el.dataset.caption;
      } else if (el.value !== o[k]) el.value = o[k];
    }
    custom.hidden = o.split !== "Custom";
    joiner.hidden = o.join !== "Custom";
    group.set(o.op);
    kind.set(o.sql);
    filter.textContent = t("Filter") + (o.filter ? " · " + o.filter.slice(0, 18) : "");
    filter.setAttribute("aria-expanded", String(draft !== null));
    preview.hidden = draft === null;
    // 聚焦单名单筛选时只展示当前来源，其他非空文稿保持可见。
    const single = compact();
    layout(single, updating);
    for (const slot of ["A", "B"]) {
      const src = state[slot], h = heads[slot];
      h.pane.hidden = slot === "B" && single;
      editors[slot].readOnly = !!src.cells;
      editors[slot].placeholder = src.cells ? "" : t("Hint");
      h.details.hidden = h.flatten.hidden = !src.cells;
      h.clear.disabled = !occupied(src);
      if (src.cells && h.cells !== src.cells) {
        h.summary.textContent = t("Records", { n: src.cells.length });
        h.detail.textContent = src.cells.slice(0, 100).map((c, i) =>
          (c.row ?? i + 1) + ":" + (c.column ?? "–") + " · " + c.type + " · " +
          JSON.stringify(c.value.slice(0, 200)) + (c.value.length > 200 ? "…" : "")
        ).join("\n");
      } else if (!src.cells) h.detail.textContent = "";
      h.cells = src.cells;
    }
    fullBtn.setAttribute("aria-pressed", String(full));
    fullBtn.textContent = t(full ? "Fragment" : "Full");
    query.hidden = !full;
  }
  function highlights(slot, r) {
    const { layer, mark } = heads[slot], src = state[slot], area = editors[slot];
    layer.replaceChildren();
    const { removed } = r.info[slot];
    mark.hidden = !removed;
    if (!removed) return;
    const dup = r.duplicates.filter((d) => d.slot === slot);
    mark.textContent = t("Removed", { n: removed });
    mark.title = dup.map((d) => d.index + " → " + d.first).join(", ");
    // 范围完全来自拆分前原稿。换行归一化与原生编辑器保持一致，不按处理后的值搜索。
    const ranges = r.ranges.filter((d) => d.slot === slot);
    if (!ranges.length || src.text.replace(/\r\n?/g, "\n") !== area.value) return;
    let cursor = 0, offset = 0;
    for (const d of ranges) {
      const before = src.text.slice(cursor, d.start).replace(/\r\n?/g, "\n");
      const value = src.text.slice(d.start, d.end).replace(/\r\n?/g, "\n");
      const token = node("mark", "", value);
      offset += before.length;
      token.dataset.start = offset;
      offset += value.length;
      token.dataset.end = offset;
      layer.append(before, token);
      cursor = d.end;
    }
    layer.append(src.text.slice(cursor).replace(/\r\n?/g, "\n"));
    layer.classList.toggle("s03-trailing", area.value.endsWith("\n"));
    if (layer.textContent !== area.value) layer.replaceChildren();
    heads[slot].align();
  }
  function renderSteps(r, single) {
    stepBody.replaceChildren();
    const summary = [];
    for (const s of r.steps) {
      const tr = node("tr");
      const name = s.slot === "Result" ? t("Result") : s.slot;
      const change = s.before + " → " + s.after;
      let description = change, action = t(s.label);
      if (single && s.slot === "A") {
        if (s.label === "Split" && !state.A.cells) {
          if (state.o.split === "Custom") action = t("SplitBy", { sep: state.o.delimiter });
          description = t("EmptyCount", { n: r.info.A.empty });
        }
        if (s.label === "Drop" && !r.info.A.missing) {
          description = t("DropCount", { n: s.before - s.after });
        }
        if (s.label === "Unique") {
          const d = r.duplicates.find((d) => d.slot === "A");
          if (d && d.value.length <= 80) {
            description = t("RepeatExample", { value: d.value, i: d.first });
          }
        }
        if (s.label === "Split" || ["Filter", "Drop", "Unique"].includes(s.label)) {
          summary.push((s.label === "Split" ? "" : t(s.label) + " ") + t("Count", { n: s.after }));
        }
      }
      const count = node("td");
      count.append(node("span", "s03-before", s.before + " → "), String(s.after));
      tr.append(
        node("td", "", single && s.slot === "A" ? action : name + " · " + action),
        count,
        node("td", "", description),
      );
      tr.dataset.step = s.label;
      // 仅在单名单摘要里折叠无变化的清理和排版步骤，展开明细仍能查阅每一步。
      if (
        single &&
        (s.label === "Trim" && !r.trimmed ||
          s.slot === "Result" && ["ListA", "Join"].includes(s.label))
      ) tr.className = "s03-detail";
      stepBody.append(tr);
    }
    return summary.join(" → ");
  }
  function render(r) {
    output = r;
    const single = compact(), opts = state.o;
    const uniqueA = opts.unique && ["Both", "ListA"].includes(opts.scope);
    const op = opts.op === "ListA" && uniqueA ? t("UniqueA") : t(opts.op);
    const summary = renderSteps(r, single);
    for (const slot of ["A", "B"]) {
      const m = r.info[slot];
      heads[slot].meta.textContent = t("Count", { n: m.before }) +
        (m.before !== m.after
          ? " → " +
            t(m.removed && m.before - m.after === m.removed ? "AfterUnique" : "Count", {
              n: m.after,
            })
          : "") +
        (state[slot].cells ? " · " + t("Special", { m: m.missing, n: m.nulls, e: m.empty }) : "");
      highlights(slot, r);
    }
    if (single && !state.A.cells && opts.split === "Custom") {
      heads.A.meta.textContent = t("SplitBy", { sep: opts.delimiter }) + " · " +
        t("EmptyCount", { n: r.info.A.empty });
    }
    for (const [k, b] of group.buttons) {
      const name = k === "ListA" && uniqueA ? t("UniqueA") : t(k);
      b.textContent = name + " (" + r.counts[k] + ")";
    }
    for (const [k, { card, count }] of Object.entries(stats)) {
      card.firstChild.textContent = k === "ListA" && uniqueA ? t("UniqueA") : t(k);
      count.textContent = r.counts[k];
      card.setAttribute("aria-pressed", String(k === state.o.op));
    }
    const args = { op, n: r.size };
    current.textContent = t("Output", args);
    copyList.textContent = t(single ? "CopyItems" : "CopyCount", args);
    const short = r.list.length <= 32 && !state.A.cells && !state.B.cells;
    inlineCopy.textContent = t("CopyList") +
      (short && r.size ? " · " + r.list.replaceAll("\n", ", ") : "");
    const decorated = opts.prefix || opts.suffix || opts.quote !== "None" ||
      opts.join !== "CommaSpace";
    result.hidden = single && !decorated;
    const target = result.hidden ? extra : inlineCopy.parentNode;
    if (copyJoin.parentNode !== target) target.append(copyJoin);
    inlineCopy.hidden = single;
    ids.textContent = single ? r.list.replaceAll("\n", ", ") : "";
    idCount.textContent = "(" + t("Count", args) + ")";
    joined.textContent = r.joined;
    const q = r.sql;
    sqlTitle.textContent = single ? t("PreviewSQL") : t("Based", args);
    sql.replaceChildren();
    if (q.text) {
      sql.append(node("b", "", "IN"));
      if (state.o.sql === "Number" && q.text.length < 1024) {
        sql.append(" (");
        for (const [i, number] of q.text.slice(4, -1).split(", ").entries()) {
          if (i) sql.append(", ");
          sql.append(node("span", "s03-number", number));
        }
        sql.append(")");
      } else sql.append(q.text.slice(2));
    }
    const notes = [];
    if (q.issue && r.size) notes.push(t(q.issue) + (q.row ? " · " + q.row : ""));
    const { leading, quoted } = r.examples;
    if (q.leading) {
      notes.push(
        single && leading && opts.sql === "String"
          ? t("ZeroExample", { value: leading, zeros: leading.match(/^[+-]?(0+)(?=\d)/)[1] })
          : t(opts.sql === "String" ? "Preserved" : "Leading"),
      );
    }
    if (q.quoted) {
      notes.push(
        single && quoted
          ? t("QuoteExample", { value: quoted, escaped: "'" + quoted.replaceAll("'", "''") + "'" })
          : t("Escaped"),
      );
    }
    note.textContent = single ? notes.map((n) => "• " + n).join("\n") : notes.join(" · ");
    note.hidden = !notes.length;
    escape.hidden = opts.sql !== "String" || !q.risky;
    ctx.status(single && summary ? "✓ " + summary : t("CurrentResult", args), { ok: !!r.size });
    ctx.stats(single ? t("CopyHint") : t(opts.sort), r.bytes + " B");
    availability();
  }
  // 预览与已应用结果使用两个独立任务。改动筛选草稿只使预览失效。
  function cancel(previewOnly = false) {
    ++previewEpoch;
    previewJob?.();
    previewJob = null;
    if (!previewOnly) {
      ++epoch;
      mainJob?.();
      mainJob = null;
    }
    availability();
  }
  function compute(isPreview, delay) {
    const id = isPreview ? previewEpoch : epoch;
    const data = { A: state.A, B: state.B, o: isPreview ? { ...state.o, filter: draft } : state.o };
    const valid = () => active() && id === (isPreview ? previewEpoch : epoch);
    let worker, timeout, done = false;
    function abort() {
      done = true;
      clearTimeout(timer);
      clearTimeout(timeout);
      worker?.terminate();
    }
    function finish(r) {
      if (done || !valid()) return;
      abort();
      if (isPreview) {
        previewJob = null;
        applyFilter.disabled = !!r.error;
        remaining.textContent = r.error ? "" : t("Remaining", { n: r.size });
        if (r.error) previewText.textContent = t(r.error);
        else {previewText.replaceChildren(
            node("code", "", r.list.replaceAll("\n", ", ")),
            node("code", "", r.sql.text || t(r.sql.issue)),
          );}
      } else {
        mainJob = null;
        if (r.error) fail(r.error);
        else render(r);
      }
      availability();
    }
    const timer = setTimeout(() => {
      if (!valid()) return;
      try {
        if (
          manual || data.A.text.length + data.B.text.length > 32000 ||
          data.o.replacement.length > 256 || data.o.prefix.length + data.o.suffix.length > 256
        ) {
          worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
          worker.onmessage = (e) =>
            finish(e.data.error ? { error: formatError({ code: e.data.error }) } : e.data);
          worker.onerror = (event) => {
            event.preventDefault();
            finish({ error: "Failed" });
          };
          worker.onmessageerror = worker.onerror;
          timeout = setTimeout(() => finish({ error: "Timeout" }), LIMITS.parseMs);
          worker.postMessage(data);
        } else {
          const r = calculate(data);
          finish({ ...r, size: r.rows.length });
        }
      } catch (e) {
        finish({ error: formatError(e) });
      }
    }, delay);
    return abort;
  }
  function refreshPreview(force = false) {
    cancel(true);
    if (draft === null) return;
    applyFilter.disabled = true;
    remaining.textContent = "";
    previewText.textContent = t("Pending");
    if (output || mainJob) previewJob = compute(true, force ? 0 : 180);
    availability();
  }
  function schedule(force = false) {
    cancel();
    output = null;
    right.querySelector(".s03-fallback")?.remove();
    inlineCopy.textContent = t("CopyList");
    ids.textContent = idCount.textContent = "";
    joined.textContent =
      sql.textContent =
      note.textContent =
      current.textContent =
      sqlTitle.textContent =
        "";
    note.hidden = escape.hidden = true;
    stepBody.replaceChildren();
    for (const [k, b] of group.buttons) b.textContent = t(k);
    for (const { count } of Object.values(stats)) count.textContent = "–";
    for (const h of Object.values(heads)) {
      h.layer.replaceChildren();
      h.meta.textContent = "";
      h.mark.hidden = true;
    }
    copyList.textContent = t("CopyList");
    manual = byteLength(state.A.text) + byteLength(state.B.text) > LIMITS.manualBytes;
    ctx.status(t(manual && !force ? "Run" : "Pending"));
    ctx.stats();
    applyFilter.disabled = true;
    remaining.textContent = "";
    previewText.textContent = t("Pending");
    if (!composing && (!manual || force)) {
      mainJob = compute(false, force ? 0 : 190);
      if (draft !== null) previewJob = compute(true, force ? 0 : 190);
    }
    availability();
  }
  ctx.root.addEventListener("keydown", (e) => {
    if (e.isComposing || e.altKey) return;
    if (e.key === "Escape" && draft !== null) {
      e.preventDefault();
      showFilter(false);
      return;
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      schedule(true);
      return;
    }
    if (e.target.tagName === "INPUT") return;
    const key = e.key.toLowerCase();
    if (key === "z" || key === "y") {
      e.preventDefault();
      move(key === "z" && !e.shiftKey);
    }
  });
  function dispose() {
    if (disposed) return;
    disposed = true;
    load++;
    cancel();
    resize?.disconnect();
    receipts.clear();
    past.length = future.length = 0;
    output = null;
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  syncControls();
  syncHistory();
  schedule(true);
  return {
    get busy() {
      return !!pending.size || composing || sending;
    },
    get dirty() {
      return dirty();
    },
    get revision() {
      return revision();
    },
    get selectionRevision() {
      return selection();
    },
    inspectInput(slot = "A") {
      if (!["A", "B"].includes(slot)) return {};
      const src = state[slot];
      return {
        occupied: occupied(src),
        dirty: occupied(src),
        revision: revision(),
        selectionRevision: selection(),
        title: t("List" + slot),
        position: pos(editors[slot]),
        modes: ["append"],
        preview: src.text.slice(0, 80),
      };
    },
    acceptInput(slice, options = {}) {
      const { slot, mode, targetRevision, selectionRevision, transferId, signal } = options;
      if (!active() || signal?.aborted || sending) return { ok: false, code: "CANCELLED" };
      if (
        !validId(transferId) || receipts.has(transferId) || pending.size || composing ||
        targetRevision !== revision() || selectionRevision !== selection() ||
        !["A", "B"].includes(slot) || slot !== slice?.slot
      ) return { ok: false, code: "TARGET_CHANGED" };
      if (typeof slice.text !== "string") return { ok: false, code: "UNSUPPORTED_TYPE" };
      if (slice.sourceTool === "selection") {
        if (
          slot !== "A" || mode !== "replace" || occupied(state.A) ||
          byteLength(slice.text) > LIMITS.selectionBytes
        ) return { ok: false, code: "TARGET_CHANGED" };
      } else if (
        !integer(slice.sourceRevision) || !integer(slice.selectionRevision) ||
        !ctx.canHandoff(slice.sourceTool)
      ) {
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      try {
        const source = receive(slice, state[slot], mode, state.o);
        setSource(slot, source);
        receipts.add(transferId);
        return true;
      } catch (error) {
        return { ok: false, code: error.code ?? "UNSUPPORTED_TYPE" };
      }
    },
    download,
    dispose,
    suspend() {
      load++;
      cancel();
    },
    resume() {
      if (!output) schedule();
      else refreshPreview();
    },
  };
}
