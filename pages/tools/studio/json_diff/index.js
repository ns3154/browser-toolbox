// SPDX-License-Identifier: GPL-3.0-or-later
import { jsonBudget } from "../shared/data/index.js";
import { LIMITS } from "../shared/limits.js";
import { editor } from "./editor.js";
import { show } from "./results.js";

export function mount(ctx) {
  const { node, button } = ctx;
  const t = (name, args) => ctx.t("studio06" + name[0].toUpperCase() + name.slice(1), args);
  const sides = {}, slots = ["A", "B"], prepared = new WeakMap(), seen = new Set();
  let result = null, timer, worker, abortCheck, generation = 0, only = true, suspended = false;
  const split = node("div", "s06-split"), body = node("div", "s06-results");
  const header = node("div", "pane-head white");
  const note = node("span", "pane-meta");
  const summary = node("div", "s06-counts");
  const ignore = node("textarea", "s06-ignore"), key = node("input", "s06-key");
  const mode = ctx.select(
    t("Match"),
    [["position", t("Position")], ["field", t("Field")]],
    "position",
    options,
  );
  mode.classList.add("s06-mode");
  key.value = "id";
  key.hidden = true;
  key.setAttribute("aria-label", t("Key"));
  ignore.rows = 1;
  for (const control of [ignore, key]) {
    control.autocomplete = "off";
    control.spellcheck = false;
  }
  ignore.placeholder = "$.traceId";
  ignore.title = t("Paths");
  ignore.setAttribute("aria-label", t("Ignore") + " · " + t("Paths"));
  key.oninput = ignore.oninput = options;
  const filter = button("✓ " + t("Only"), toggle, { variant: "soft" });
  filter.setAttribute("aria-pressed", "true");
  const run = button(t("Run"), () => start(true));
  const stop = button(t("Stop"), () => {
    cancel();
    ctx.status(t("Stopped"), { warning: true });
  });
  stop.hidden = true;
  const copy = button("", () => output(false), { primary: true }),
    save = button(t("Export"), () => output(true), { small: true });
  const csv = button(t("Csv"), () => {
    if (!result?.csv || !ctx.isCurrent()) return;
    const { text, riskCount } = result.csv;
    if (ctx.download(text, "diff.csv", "text/csv;charset=utf-8")) {
      ctx.toast(t("Protected", { n: riskCount }));
    } else ctx.toast(t("Failed"), true);
  }, { small: true });
  csv.classList.add("s06-csv");
  copy.classList.add("s06-copy");
  save.classList.add("s06-export");
  for (const slot of slots) {
    sides[slot] = editor(
      ctx,
      slot,
      t,
      () => sides[slot === "A" ? "B" : "A"],
      () => invalidate("input"),
      () => ctx.changed("selection"),
    );
    split.append(sides[slot].pane);
  }
  ctx.actions.append(copy);
  ctx.toolbar.append(
    node("span", "ctrl-label", t("Match")),
    mode,
    key,
    node("span", "chip active", "✓ " + t("Order")),
    filter,
    node("span", "ctrl-label", t("Ignore")),
    ignore,
    run,
    stop,
    summary,
  );
  header.append(
    node("strong", "pane-title", t("Title")),
    note,
    node("span", "pane-meta", t("Distinguish")),
    save,
    csv,
  );
  ctx.board.classList.add("s06-board");
  ctx.board.append(split, header, body);
  function options() {
    key.hidden = mode.value !== "field";
    invalidate("options");
  }
  function toggle() {
    only = !only;
    filter.textContent = (only ? "✓ " : "") + t("Only");
    filter.setAttribute("aria-pressed", String(only));
    if (result) show(ctx, t, body, result, sides, only, toggle);
  }
  function cancel() {
    abortCheck?.();
    generation++;
    clearTimeout(timer);
    worker?.terminate();
    worker = null;
    stop.hidden = true;
    run.disabled = false;
  }
  function dirty() {
    return sides.A.dirty || sides.B.dirty;
  }
  function invalidate(type) {
    cancel();
    if (type) {
      ctx.changed(type);
      ctx.setDirty(dirty());
    }
    result = null;
    body.replaceChildren();
    summary.replaceChildren();
    note.textContent = "";
    copy.disabled = save.disabled = csv.disabled = true;
    copy.textContent = t("Copy", { n: 0 });
    ctx.stats();
    for (const side of Object.values(sides)) {
      side.meta.textContent = "";
      side.error(null);
      side.locate(null);
    }
    ctx.status(t("Waiting"));
    if (suspended || sides.A.composing || sides.B.composing || (!sides.A.value && !sides.B.value)) {
      return;
    }
    if (jsonBudget(sides.A.value, sides.B.value).manual) {
      ctx.status(t("Manual"));
      return;
    }
    timer = setTimeout(() => start(false), 160);
  }
  function fail(name) {
    cancel();
    ctx.status(t(name), { error: true });
  }
  async function start(manual) {
    if (abortCheck || !ctx.isCurrent() || suspended || sides.A.composing || sides.B.composing) {
      return;
    }
    cancel();
    const token = generation;
    const A = sides.A.value, B = sides.B.value;
    const field = mode.value === "field" ? key.value : "";
    if (mode.value === "field" && !field.trim()) return fail("BadKey");
    const budget = jsonBudget(A, B);
    try {
      jsonBudget(field, ignore.value);
    } catch {
      return fail("Limit");
    }
    if (budget.manual && !manual) return;
    if (
      budget.confirm &&
      !await ctx.guard({ title: t("Run"), message: t("Large"), confirm: t("Run") })
    ) return;
    if (token !== generation || !ctx.isCurrent()) return;
    result = null;
    body.replaceChildren();
    summary.replaceChildren();
    ctx.status(t("Running"));
    stop.hidden = false;
    run.disabled = true;
    copy.disabled = save.disabled = csv.disabled = true;
    try {
      worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      worker.onerror = () => {
        if (token === generation) fail("Failed");
      };
      worker.onmessage = ({ data }) => {
        if (token !== generation || !ctx.isCurrent()) return;
        cancel();
        if (data.code) {
          return fail(
            data.code === "KEY_IGNORED"
              ? "BadKey"
              : data.code.endsWith("_PATH")
              ? "BadPath"
              : "Limit",
          );
        }
        if (data.errors) {
          for (const slot of slots) sides[slot].error(data.errors[slot]);
          if (Object.keys(data.errors).length) fail("Stale");
          else ctx.status(t("Waiting"));
          return;
        }
        result = data;
        const order = data.orders.at(-1);
        if (order) {
          for (const slot of slots) {
            sides[slot].meta.textContent = order.path.replace(/^\$\./, "") +
              (slot === "B" && order.moved ? " " + t("Moved") : "") + " · " +
              order[slot].join(" → ");
          }
        }
        note.textContent = field
          ? t("Field") + " " + (order ? order.path + "[*]." : "") + field
          : t("Position");
        summary.replaceChildren();
        const labels = Object.entries(data.counts).map(([kind, count]) => {
          const label = t(kind) + " " + count;
          summary.append(node("span", "tag" + (count ? " s06-active" : ""), label));
          return label;
        });
        show(ctx, t, body, result, sides, only, toggle);
        ctx.status(t("Ready") + " · " + labels.join("、"), {
          ok: !data.pending,
          warning: !!data.pending,
        });
        ctx.stats(
          data.ignore.length
            ? t("Ignore") + " " + data.ignore.slice(0, 3).map((path) =>
              path.length > 90 ? path.slice(0, 90) + "…" : path
            ).join(" · ") + (data.ignore.length > 3 ? "…" : "")
            : "",
        );
        copy.textContent = t("Copy", { n: data.changes.length });
        copy.disabled = save.disabled = !data.output;
        csv.disabled = !data.csv;
        csv.title = data.csv
          ? t("Protected", { n: data.csv.riskCount })
          : data.changes.length
          ? t("Limit")
          : t("Csv");
        if (!data.output) ctx.status(t("Limit"), { error: true });
      };
      timer = setTimeout(() => fail("Timeout"), LIMITS.parseMs);
      worker.postMessage({
        A,
        B,
        field,
        ignore: ignore.value,
        csv: {
          headers: [t("Kind"), t("Path"), "JSONPath A", "JSONPath B", t("Old"), t("New")],
          added: t("Added"),
          removed: t("Removed"),
          value: t("Value"),
          type: t("Type"),
          absent: t("Absent"),
        },
      });
    } catch {
      fail("Failed");
    }
  }
  async function output(download) {
    const snapshot = result;
    if (!snapshot || !ctx.isCurrent()) return;
    try {
      const text = snapshot.output;
      if (!text) return;
      if (download) {
        if (!ctx.download(text, "diff.json", "application/json;charset=utf-8")) {
          ctx.toast(t("Failed"), true);
        }
      } else {
        const ok = await ctx.copy(text);
        if (ctx.isCurrent() && result === snapshot) ctx.toast(t(ok ? "Copied" : "CopyFailed"), !ok);
      }
    } catch (error) {
      ctx.toast(t(error.code === "LIMIT_EXCEEDED" ? "Limit" : "Failed"), true);
    }
  }
  function inspectInput(slot = "A") {
    if (!slots.includes(slot)) return {};
    const side = sides[slot], v = ctx.revision(), input = side.input;
    return {
      dirty: side.dirty,
      occupied: !!side.value,
      revision: v.input + v.options,
      selectionRevision: v.selection,
      title: t(slot),
      start: input.selectionStart,
      end: input.selectionEnd,
      modes: [],
    };
  }
  function valid(slice, options) {
    if (!slice || !options || suspended || ctx.signal.aborted) return false;
    const { slot, mode, transferId, targetRevision, selectionRevision, signal } = options;
    if (
      !ctx.isCurrent() || signal?.aborted || mode !== "replace" || !slots.includes(slot) ||
      slice.slot !== slot ||
      typeof transferId !== "string" || !transferId.trim() || seen.has(transferId) ||
      typeof slice.text !== "string" || !slice.text ||
      sides.A.composing || sides.B.composing
    ) return false;
    const state = inspectInput(slot);
    if (state.revision !== targetRevision || state.selectionRevision !== selectionRevision) {
      return false;
    }
    if (
      slice.range !== undefined &&
      (!Array.isArray(slice.range) || slice.range.length !== 2 ||
        slice.range.some((v) => !Number.isSafeInteger(v) || v < 0) ||
        slice.range[0] >= slice.range[1])
    ) return false;
    if (slice.sourceTool === "selection") {
      return slot === "A" && slice.kind === "text" && !state.occupied && !state.dirty;
    }
    return slice.sourceTool === "json.format" && slice.kind === "json" &&
      [slice.sourceRevision, slice.selectionRevision].every((n) =>
        Number.isSafeInteger(n) && n >= 0
      );
  }
  // 交接使用独立校验任务，确认前不改输入，停止、改稿、离开或来源取消都使票据失效。
  function checkJson(text, signal) {
    return new Promise((resolve) => {
      const check = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      const timeout = setTimeout(() => finish("LIMIT_EXCEEDED"), LIMITS.parseMs);
      const abort = () => finish("CANCELLED");
      function finish(code) {
        if (abortCheck !== abort) return;
        clearTimeout(timeout);
        check.terminate();
        signal?.removeEventListener("abort", abort);
        abortCheck = null;
        stop.hidden = true;
        run.disabled = false;
        resolve(code);
      }
      abortCheck = abort;
      signal?.addEventListener("abort", abort, { once: true });
      stop.hidden = false;
      run.disabled = true;
      check.onmessage = ({ data }) =>
        finish(
          data.ok ? null : data.code === "LIMIT_EXCEEDED" ? "LIMIT_EXCEEDED" : "UNSUPPORTED_TYPE",
        );
      check.onerror = () => finish("UNSUPPORTED_TYPE");
      check.postMessage({ validate: text });
    });
  }
  async function prepareInput(slice, options) {
    if (!valid(slice, options)) return false;
    try {
      const budget = jsonBudget(slice.text, sides[options.slot === "A" ? "B" : "A"].value);
      const cursor = position();
      if (slice.kind === "json") {
        if (
          budget.manual &&
          !await ctx.guard({
            title: t("Run"),
            message: t(budget.confirm ? "Large" : "Manual"),
            confirm: t("Run"),
          })
        ) return { ok: false, code: "CANCELLED" };
        if (!valid(slice, options) || position() !== cursor) return false;
        cancel();
        const code = await checkJson(slice.text, options.signal);
        if (code) return { ok: false, code };
        if (!valid(slice, options) || position() !== cursor) return false;
      }
    } catch (error) {
      return {
        ok: false,
        code: error.code === "LIMIT_EXCEEDED" ? "LIMIT_EXCEEDED" : "UNSUPPORTED_TYPE",
      };
    }
    const ticket = {};
    prepared.set(ticket, {
      ...slice,
      range: slice.range?.slice(),
      transferId: options.transferId,
      position: position(),
    });
    return ticket;
  }
  function position() {
    return slots.map((slot) => {
      const el = sides[slot].input;
      return [
        el.selectionStart,
        el.selectionEnd,
        el.selectionStart === el.selectionEnd ? "" : el.selectionDirection,
      ].join("/");
    }).join("|");
  }
  function acceptInput(slice, options) {
    if (!options) return false;
    const before = prepared.get(options.prepared);
    prepared.delete(options.prepared);
    if (
      !before || !valid(slice, options) || before.transferId !== options.transferId ||
      before.position !== position() ||
      JSON.stringify(before.range) !== JSON.stringify(slice.range) ||
      ["slot", "text", "kind", "sourceTool", "sourceRevision", "selectionRevision"].some((k) =>
        before[k] !== slice[k]
      )
    ) return false;
    const target = sides[options.slot];
    target.remember();
    if (!valid(slice, options) || !target.commit(slice.text.replace(/\r\n?/g, "\n"))) return false;
    seen.add(options.transferId);
    return true;
  }
  invalidate();
  ctx.signal.addEventListener("abort", cancel, { once: true });
  return {
    inspectInput,
    prepareInput,
    acceptInput,
    get dirty() {
      return dirty();
    },
    download(slot) {
      return slot
        ? sides[slot]?.download()
        : slots.filter((s) => sides[s].value).map((s) => sides[s].download()).every(Boolean);
    },
    suspend() {
      suspended = true;
      cancel();
    },
    resume() {
      suspended = false;
      if (!result) invalidate();
    },
    dispose() {
      suspended = true;
      cancel();
    },
  };
}
