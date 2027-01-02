// SPDX-License-Identifier: GPL-3.0-or-later
import { convert, keys, parse, ranges, resolveStart, search, weekText } from "./cron.js";
import { assertInputBudget, LIMITS } from "../shared/limits.js";

const pad = (n) => String(n).padStart(2, "0");
const makeList = (n, min = 0) => Array.from({ length: n }, (_, i) => String(i + min));
export function mount(ctx) {
  const { node, button, select } = ctx;
  const t = (key, vars) => ctx.t("studio05" + key, vars);
  const box = (name, text) => node("div", "s05-" + name, text);
  const locale = ctx.root.ownerDocument.documentElement.lang || "en";
  const dayName = (d, width = "short") =>
    new Date(Date.UTC(2023, 0, 1 + d)).toLocaleDateString(locale, {
      weekday: width,
      timeZone: "UTC",
    });
  const nameOf = (d) => t(d === "linux" ? "Linux" : "Quartz");
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const now = new Date();
  const startTime = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(
    0,
    19,
  ).replace("T", " ");
  const initial = {
    text: "",
    dialect: "linux",
    zone: localZone,
    start: startTime,
    count: "6",
    offset: undefined,
  };
  let state = initial,
    rule = null,
    revision = 0,
    selectionRevision = 0,
    disposed = false,
    timer,
    paused = false;
  let caret = [0, 0], lastValid = parse("* * * * *"), pending = false;
  const past = [], future = [], received = new Set();
  const dirty = () => Object.keys(initial).some((k) => state[k] !== initial[k]);
  const download = () => ctx.download(state.text, "cron.txt", "text/plain;charset=utf-8");
  const dialects = ctx.segments(
    t("Dialect"),
    [["linux", t("Linux")], ["quartz", t("Quartz")]],
    "linux",
    switchTo,
  );
  ctx.localNote.textContent = t("Note");
  ctx.right.prepend(dialects.element);
  const main = box("main"), top = box("top"), editor = box("editor"), buttons = box("buttons");
  const expression = node("textarea", "s05-expression");
  expression.rows = 1;
  expression.wrap = "off";
  expression.spellcheck = false;
  expression.setAttribute("aria-label", t("Expression"));
  const summary = box("summary"), message = box("message"), fields = box("fields");
  message.setAttribute("role", "alert");
  const clear = button(t("Clear"), async () => {
    const stamp = revision;
    if (
      await ctx.guard({
        title: t("Clear"),
        message: t("Confirm"),
        filename: "cron.txt",
        confirm: t("Clear"),
        download,
      }) && stamp === revision && ctx.isCurrent()
    ) {
      commit({ text: "" });
      expression.focus();
    }
  });
  clear.classList.add("s05-clear");
  const save = button(ctx.t("toolDownloadShort"), () => {
    const ok = download();
    ctx.toast(ctx.t(ok ? "studioSharedDownloadStarted" : "studioSharedDownloadFailed"), !ok);
  });
  save.classList.add("s05-download");
  const copy = button(t("Copy"), async () => {
    const stamp = revision;
    if (!await ctx.copy(state.text.trim()) && stamp === revision && ctx.isCurrent()) {
      expression.focus();
      expression.select();
    }
  }, { primary: true });
  copy.classList.add("s05-copy");
  const undo = button("↶", () => move(past, future), { title: t("Undo") });
  const redo = button("↷", () => move(future, past), { title: t("Redo") });
  for (const [el, key] of [[undo, "Undo"], [redo, "Redo"]]) {
    el.setAttribute("aria-label", t(key));
    el.classList.add("s05-" + key.toLowerCase());
  }
  editor.append(expression, summary);
  const example = button(t("Example"), () => {
    const workdays = weekText([1, 2, 3, 4, 5], state.dialect === "quartz");
    const text = state.dialect === "quartz" ? "0 0 9 ? * " + workdays : "0 9 * * " + workdays;
    commit({ text });
  });
  example.classList.add("s05-example");
  buttons.append(example, undo, redo, save, clear, copy);
  top.append(editor, buttons);
  const split = box("split"),
    left = box("panel"),
    right = box("panel"),
    conditions = box("conditions");
  left.append(box("head", t("Settings")), conditions);
  const heading = box("head"), title = node("span"), zoneName = node("span", "s05-muted");
  const stop = button(t("Stop"), () => {
    cancel();
    warn(t("Stopped"));
  });
  heading.append(title, zoneName, stop);
  const result = box("result"), policy = box("policy", t("Policy"));
  right.append(heading, result, policy);
  split.append(left, right);
  main.append(top, message, fields, split);
  ctx.board.append(main);
  function row(key, ...elements) {
    const r = box("row"), group = box("group");
    r.append(node("span", "", t(key)), group);
    group.append(...elements);
    conditions.append(r);
    return r;
  }
  const weekButtons = [1, 2, 3, 4, 5, 6, 0].map((d) => {
    const b = button(dayName(d, "narrow"), () => toggleDay(d), { title: dayName(d, "long") });
    b.dataset.day = d;
    b.setAttribute("aria-label", dayName(d, "long"));
    return b;
  });
  row("Days", ...weekButtons);
  const controls = {};
  for (const name of ["Hour", "Minute", "Second", "Day", "Month", "Year"]) {
    const [min, max] = ranges[name];
    const choices = makeList(max - min + 1, min).map(
      (v) => [v, ["Hour", "Minute", "Second"].includes(name) ? pad(v) : v],
    );
    if (name === "Year") choices.unshift(["", t("Ignore")]);
    controls[name] = select(t(name), [["*", "*"], ["custom", "…"], ...choices], "*", (v) => {
      if (v !== "custom") changeField(name, v);
    });
    controls[name].classList.add("s05-" + name.toLowerCase());
    controls[name].querySelector('[value="custom"]').disabled = true;
  }
  row("Time", controls.Hour, controls.Minute, controls.Second);
  const extra = node("details", "s05-extra");
  extra.append(node("summary", "", t("Day") + " · " + t("Month") + " · " + t("Year")));
  for (const name of ["Day", "Month", "Year"]) extra.append(row(name, controls[name]));
  conditions.append(extra);
  const zones = [...new Set([localZone, "UTC", ...Intl.supportedValuesOf("timeZone")])];
  const zone = select(
    t("Zone"),
    zones.map((v) => [v, v]),
    initial.zone,
    (v) => commit({ zone: v, offset: undefined }),
  );
  zone.classList.add("s05-zone");
  row("Zone", zone);
  let labeledZone, zoneKey;
  function updateZoneLabel() {
    const key = JSON.stringify([state.zone, state.start, state.offset]);
    if (key === zoneKey) return;
    zoneKey = key;
    if (labeledZone) labeledZone.textContent = labeledZone.value;
    labeledZone = zone.options[zone.selectedIndex];
    let label = state.zone;
    try {
      const { chosen } = resolveStart(state);
      // 只缩写整数小时，保留半小时、四分之一小时及历史秒级偏移。
      const offsetText = chosen.label.replace(/^UTC([+-])0?(\d+):00$/, "UTC$1$2");
      label += " (" + offsetText + ")";
    } catch (error) {
      // 无有效起点或回拨尚未选择时，不沿用上次偏移。
      if (!["StartError", "Gap", "Fold", "ZoneError"].includes(error.code)) throw error;
    }
    if (labeledZone) labeledZone.textContent = label;
    zone.title = label;
    zoneName.textContent = label;
  }
  function input(name, label) {
    const el = node("input", "s05-" + name);
    el.setAttribute("aria-label", t(label));
    el.autocomplete = "off";
    el.addEventListener(
      "input",
      () => commit(name === "start" ? { start: el.value, offset: undefined } : { count: el.value }),
    );
    return el;
  }
  const start = input("start", "Start");
  start.maxLength = 19;
  start.placeholder = "YYYY-MM-DD HH:mm:ss";
  row("Start", start);
  const offset = select(
    t("Offset"),
    [],
    "",
    (v) => commit({ offset: v === "" ? undefined : Number(v) }),
  );
  offset.classList.add("s05-offset");
  const offsetRow = row("Offset", offset);
  const count = input("count", "Count");
  count.type = "number";
  count.min = "1";
  count.max = "100";
  row("Count", count);
  const info = box("info"), hint = box("hint");
  conditions.append(info, hint);

  let typing, composing = false;
  function commit(patch, selection, edit) {
    if (disposed || paused) return false;
    const next = { ...state, ...patch };
    try {
      assertInputBudget("cron.expression", next.text);
    } catch {
      expression.value = state.text;
      expression.setSelectionRange(...caret);
      render();
      ctx.toast(t("Limit"), true);
      return false;
    }
    if (Object.keys(patch).every((k) => state[k] === next[k])) return true;
    // 连续键入只记一笔，移动光标、替换选区和非键入操作截断合并。
    const merged = edit && typing && edit.start === typing.end && edit.start === edit.stop &&
      edit.at - typing.at < 700 && edit.kind === typing.kind;
    typing = edit;
    if (!merged) past.push({ state, caret });
    if (past.length > LIMITS.historySteps) past.shift();
    future.length = 0;
    apply(next, selection, !!edit);
    return true;
  }
  function apply(next, selection, delayed = false) {
    const type = next.text === state.text ? "options" : "input";
    state = next;
    revision++;
    ctx.changed(type);
    ctx.setDirty(dirty());
    if (delayed) {
      invalidate();
      timer = setTimeout(render, 200);
    } else render();
    caret = selection ?? [expression.selectionStart, expression.selectionEnd];
    if (selection) expression.setSelectionRange(...selection);
  }
  function move(from, to) {
    typing = undefined;
    const item = from.pop();
    if (!item) return;
    to.push({ state, caret });
    apply(item.state, item.caret);
  }
  ctx.root.addEventListener("keydown", (e) => {
    if (e.isComposing || e.altKey || !(e.metaKey || e.ctrlKey)) return;
    const key = e.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    e.preventDefault();
    if (key === "y" || e.shiftKey) move(future, past);
    else move(past, future);
  });
  function trackCaret() {
    const next = [expression.selectionStart, expression.selectionEnd];
    if (next.join() === caret.join()) return;
    caret = next;
    selectionRevision++;
    ctx.changed("selection");
  }
  function invalidate() {
    cancel();
    pending = true;
    rule = null;
    result.replaceChildren();
    delete message.dataset.code;
    message.replaceChildren();
    summary.textContent = hint.textContent = info.textContent = "";
    stop.hidden = true;
    save.disabled = composing || !state.text;
    clear.disabled = composing || !state.text;
    copy.disabled = true;
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    example.hidden = true;
    fields.replaceChildren();
    delete fields.dataset.names;
    syncControls(true);
    ctx.status(t("Waiting"));
  }
  expression.addEventListener("select", trackCaret);
  expression.addEventListener("selectionchange", trackCaret);
  expression.addEventListener("beforeinput", trackCaret);
  expression.addEventListener("compositionstart", () => {
    composing = true;
    invalidate();
  });
  expression.addEventListener("compositionend", () => {
    composing = false;
    const before = revision;
    commit({ text: expression.value }, [expression.selectionStart, expression.selectionEnd], {
      at: performance.now(),
      kind: "composition",
    });
    if (before === revision) render();
  });
  expression.addEventListener("input", (e) => {
    if (composing || e.isComposing) return;
    const [start, stop] = caret;
    const selection = [expression.selectionStart, expression.selectionEnd];
    const single = e.inputType === "insertText" && e.data?.length === 1 ||
      e.inputType === "deleteContentBackward";
    const edit = single
      ? { start, stop, end: selection[0], at: performance.now(), kind: e.inputType }
      : undefined;
    commit({ text: expression.value }, selection, edit);
  });
  expression.addEventListener("blur", () => {
    typing = undefined;
    if (!composing && pending && !rule && !disposed && !paused) render();
  });

  function switchTo(dialect) {
    if (dialect === state.dialect) return;
    try {
      const text = rule ? convert(rule) : state.text;
      const changed = text !== state.text;
      if (commit({ text, dialect }) && changed) ctx.toast(t("Converted"));
    } catch {
      dialects.set(state.dialect);
      warn(t("Loss"));
    }
  }
  function parts() {
    return state.text.trim() ? state.text.trim().split(/\s+/) : [];
  }
  function changeField(name, value) {
    const quartz = state.dialect === "quartz";
    const names = keys(state.dialect, true);
    const values = parts();
    if (!values.length) {
      values.push(...(quartz ? ["0", "*", "*", "*", "*", "?"] : ["*", "*", "*", "*", "*"]));
    }
    if (name === "Year" && !value) values.splice(6);
    else values[names.indexOf(name)] = value;
    if (quartz && name === "Day" && value !== "?" && value !== "" && values[5] === "*") {
      values[5] = "?";
    }
    if (quartz && name === "Week" && value !== "?" && value !== "" && values[3] === "*") {
      values[3] = "?";
    }
    commit({ text: values.join(" ") });
  }
  function toggleDay(d) {
    const set = new Set(rule?.Week.values ?? []);
    if (set.has(d)) set.delete(d);
    else set.add(d);
    changeField("Week", set.size ? weekText([...set].sort(), state.dialect === "quartz") : "*");
  }
  function describe(f) {
    if (f.raw === "?") return t("Ignore");
    if (f.special) {
      if (f.special === "Last" && !f.n) return t("End");
      return t(f.special, { n: f.n, day: dayName(f.weekday ?? 0) });
    }
    if (f.any) {
      if (f.name === "Day") return t("Daily");
      if (f.name === "Month") return t("Monthly");
      return t("Every", { field: t(f.name) });
    }
    if (f.name === "Week") {
      if (f.values.join() === "1,2,3,4,5") return t("Workdays");
      return f.values.map((d) => dayName(d)).join(", ");
    }
    if (f.values.length === 1 && ["Hour", "Minute"].includes(f.name)) {
      return t("At" + f.name, { value: f.name === "Hour" ? pad(f.values[0]) : f.values[0] });
    }
    return t("Value", { field: t(f.name), value: f.values.join(", ") });
  }
  function simpleTime() {
    if ([rule.Hour, rule.Minute, rule.Second].some((f) => f && f.values.length !== 1)) return "";
    return [rule.Hour, rule.Minute, ...(rule.Second?.values[0] ? [rule.Second] : [])].map((f) =>
      pad(f.values[0])
    ).join(":");
  }
  function explanation() {
    const time = simpleTime();
    const { Day, Week, Month, Year } = rule;
    if (time && Day.any && Month.any && (!Year || Year.any) && !Week.special) {
      const days = Week.any ? "" : describe(Week);
      if (days) return t("Run", { days, time, zone: state.zone });
      return t("Daily") + " " + time + " (" + state.zone + ")";
    }
    const pieces = [
      time || [rule.Hour, rule.Minute, rule.Second].filter(Boolean).map(describe).join(" · "),
    ];
    const days = [Day, Week].filter((f) => !f.any).map(describe);
    pieces.push(days.length ? days.join(" " + t("Or") + " ") : t("Daily"), describe(Month));
    if (Year) pieces.push(describe(Year));
    return pieces.join(" · ") + " (" + state.zone + ")";
  }
  function updateFields(error) {
    const values = parts(), quartz = state.dialect === "quartz";
    const names = keys(state.dialect, values.length === 7);
    if (fields.dataset.names !== names.join()) {
      fields.dataset.names = names.join();
      fields.replaceChildren();
      for (const name of names) {
        const card = node("label", "s05-card"), head = box("range", t(name));
        const [min, max] = name === "Week" && quartz ? [1, 7] : ranges[name];
        head.append(node("span", "", min + "–" + max));
        const el = node("input");
        el.setAttribute("aria-label", t(name));
        el.spellcheck = false;
        el.addEventListener("input", () => {
          if (!el.value || /\s/.test(el.value)) {
            cancel();
            result.replaceChildren();
            copy.disabled = true;
            warn(t("Invalid", { field: t(name), range: min + "–" + max }));
            return;
          }
          changeField(name, el.value);
        });
        el.addEventListener("blur", () => {
          if (!el.value || /\s/.test(el.value)) render();
        });
        card.append(head, el, box("detail"));
        fields.append(card);
      }
    }
    names.forEach((name, i) => {
      const card = fields.children[i], el = card.querySelector("input");
      const f = rule?.[name];
      if (el.value !== (values[i] ?? "")) el.value = values[i] ?? "";
      el.disabled = values.length !== names.length;
      el.setAttribute("aria-invalid", String(error?.name === name));
      card.classList.toggle("active", Boolean(f && !f.any));
      card.lastChild.textContent = f ? describe(f) : "";
    });
  }
  function syncControls(invalid = false) {
    const current = invalid ? lastValid : rule ?? (state.text ? lastValid : parse("* * * * *"));
    const locked = invalid || !rule && !!state.text.trim();
    const quartz = state.dialect === "quartz";
    let complex = false;
    for (const [name, el] of Object.entries(controls)) {
      const f = current[name];
      const absent = !quartz && (name === "Second" || name === "Year");
      el.hidden = absent;
      if (name === "Year") el.closest(".s05-row").hidden = absent;
      const special = f && (f.special || (!f.any && f.values.length !== 1));
      complex ||= !!special;
      el.value = special
        ? "custom"
        : !f
        ? (name === "Year" ? "" : "0")
        : f.any
        ? "*"
        : String(f.values[0]);
      el.disabled = locked || !!special;
    }
    const blocked = !!current.Week.special || quartz && !current.Day.any;
    if (quartz && !current.Week.any) controls.Day.disabled = true;
    for (const b of weekButtons) {
      b.disabled = locked || blocked;
      b.setAttribute(
        "aria-pressed",
        String(
          !!state.text && !blocked &&
            (current.Week.any || current.Week.values.includes(+b.dataset.day)),
        ),
      );
    }
    info.textContent = rule && (blocked || complex || quartz && !current.Week.any)
      ? t("Special")
      : "";
  }
  function warn(text) {
    delete message.dataset.code;
    message.replaceChildren(node("span", "", text));
    ctx.status(text, { error: true });
  }
  function showOffsets(items) {
    offsetRow.hidden = items.length < 2;
    if (offsetRow.hidden) return;
    offset.replaceChildren();
    for (
      const [value, label] of [["", t("Offset")], ...items.map((x) => [String(x.seconds), x.label])]
    ) {
      const option = node("option", "", label);
      option.value = value;
      offset.append(option);
    }
    offset.value = String(state.offset ?? "");
  }
  function failure(error) {
    let text = t(error.code, {
      count: error.count,
      field: error.code === "Invalid" ? t(error.name) : "",
      range: error.min + "–" + error.max,
    });
    if (
      error.code === "Impossible" && rule?.Month.values.join() === "2" &&
      rule.Day.values.length === 1 && rule.Day.values[0] > 29
    ) {
      text = t("February", { day: rule.Day.values[0] });
    }
    if (["Impossible", "Expired", "Missing", "Budget"].includes(error.code)) syncControls(true);
    if (error.offsets) showOffsets(error.offsets);
    if (error.code === "Empty") {
      ctx.status(text);
      summary.textContent = text;
      return;
    }
    warn(text);
    message.dataset.code = error.code;
    if (
      error.code === "NeedLinux" && [6, 7].includes(error.count) ||
      error.code === "NeedQuartz" && error.count === 5
    ) {
      const next = state.dialect === "linux" ? "quartz" : "linux";
      const change = button(t("Switch", { dialect: nameOf(next) }), () => switchTo(next), {
        primary: true,
      });
      change.classList.add("s05-switch");
      message.append(button(t("Keep"), () => expression.focus()), change);
    }
  }
  function display({ rows, chosen, offsets, partial }) {
    lastValid = rule;
    showOffsets(offsets);
    ctx.stats(state.zone, chosen.label);
    const first = rows[0], time = simpleTime();
    const showOffset = offsets.length > 1 || rows.some((x) => x.label !== chosen.label);
    if (
      time && state.start.slice(11) >= time && first.local.slice(0, 10) !== state.start.slice(0, 10)
    ) {
      const d = new Date(state.start.slice(0, 10)).getUTCDay();
      if (
        rule.Day.any && rule.Month.any && !rule.Year &&
        (rule.Week.any || rule.Week.values.includes(d))
      ) {
        hint.textContent = t("Past", {
          day: dayName(d),
          time,
          next: dayName(first.weekday),
          date: first.local.slice(0, 10),
        });
      }
    }
    rows.forEach((r, i) => {
      const line = box("line"), date = node("time", "", r.local);
      date.dateTime = new Date(r.ms).toISOString();
      const delta = Math.round(r.seconds / 86400);
      const label = [i ? "" : t("First"), delta ? t("After", { n: delta }) : ""].filter(Boolean)
        .join(" · ");
      line.append(node("span", "s05-num", i + 1), date, node("span", "", dayName(r.weekday)));
      if (showOffset) line.append(node("span", "", r.label));
      if (label) line.append(node("span", "s05-after", label));
      result.append(line);
    });
    if (partial) result.append(box("info", t(partial)));
    ctx.status(t("Valid", { dialect: nameOf(state.dialect) }), { ok: true });
    copy.disabled = false;
  }
  function cancel() {
    clearTimeout(timer);
    pending = false;
    stop.hidden = true;
  }
  function render() {
    if (disposed || paused) return;
    cancel();
    result.replaceChildren();
    delete message.dataset.code;
    message.replaceChildren();
    summary.textContent = hint.textContent = "";
    copy.disabled = true;
    save.disabled = clear.disabled = !state.text;
    example.hidden = !!state.text;
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    offsetRow.hidden = true;
    dialects.set(state.dialect);
    for (
      const [el, v] of [[expression, state.text], [zone, state.zone], [count, state.count], [
        start,
        state.start,
      ]]
    ) {
      if (el.value !== v) el.value = v;
    }
    title.textContent = t("Next", { count: state.count });
    updateZoneLabel();
    ctx.stats(state.zone);
    rule = null;
    let error;
    try {
      rule = parse(state.text, state.dialect);
    } catch (e) {
      error = e;
    }
    updateFields(error);
    syncControls();
    if (error) return failure(error);
    summary.textContent = explanation();
    const stamp = revision;
    const task = search(rule, { ...state, count: Number(state.count) });
    function advance() {
      if (disposed || paused || stamp !== revision || !ctx.isCurrent()) return;
      let step;
      try {
        step = task.next();
      } catch (e) {
        cancel();
        if (!e.code) throw e;
        return failure(e);
      }
      if (step.done) {
        cancel();
        display(step.value);
      } else {
        pending = true;
        stop.hidden = false;
        ctx.status(t("Waiting"));
        timer = setTimeout(advance, 0);
      }
    }
    advance();
  }
  function dispose() {
    disposed = true;
    cancel();
    received.clear();
    past.length = future.length = 0;
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  render();
  return {
    get revision() {
      return revision;
    },
    get selectionRevision() {
      return selectionRevision;
    },
    get dirty() {
      return dirty();
    },
    inspectInput() {
      return {
        revision,
        selectionRevision,
        dirty: dirty(),
        occupied: !!state.text,
        start: expression.selectionStart,
        end: expression.selectionEnd,
        modes: [],
      };
    },
    acceptInput(slice, options) {
      if (
        composing || disposed || !ctx.isCurrent() || ctx.signal.aborted ||
        options?.signal?.aborted ||
        options?.mode !== "replace" ||
        options.slot !== "input" || slice?.slot !== "input" || slice.sourceTool !== "selection" ||
        slice.kind !== "text" ||
        typeof slice.text !== "string" || !slice.text || typeof options.transferId !== "string" ||
        !options.transferId ||
        received.has(options.transferId) || options.targetRevision !== revision ||
        options.selectionRevision !== selectionRevision
      ) return false;
      if (!commit({ text: slice.text }, [0, 0])) return false;
      received.add(options.transferId);
      return true;
    },
    download,
    suspend() {
      paused = true;
      clearTimeout(timer);
    },
    resume() {
      paused = false;
      if (pending) render();
    },
    dispose,
  };
}
