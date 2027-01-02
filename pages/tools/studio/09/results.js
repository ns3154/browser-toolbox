// SPDX-License-Identifier: GPL-3.0-or-later
import { exportRows, filterRows, reason, sides } from "./compare.js";
import { byteLength, diagnostic, LIMITS } from "../shared/limits.js";

export function showReport(ui, report) {
  const { ctx, t, n, btn, output, diff, review, dialog } = ui;
  const { keys, fields, tables, rows } = report;
  const all = ["Same", "Changed", "OnlyA", "OnlyB", "Review"];
  const groups = Object.fromEntries(["All", "Diff", ...all].map((k) => [k, filterRows(rows, k)]));
  let observer;
  let mode = "All", selected = null, version = 0;
  const summary = n("div", "s09-summary"),
    box = n("section", "s09-box"),
    head = n("div", "s09-head"),
    grid = n("div", "s09-grid");
  grid.tabIndex = 0;
  grid.setAttribute("role", "region");
  grid.setAttribute("aria-label", t("State"));
  const amount = (key) => groups[key].length.toLocaleString();
  const filters = ctx.segments(
    t("State"),
    [
      "All",
      "Diff",
      "Changed",
      "OnlyA",
      "OnlyB",
      "Same",
      ...(groups.Review.length ? ["Review"] : []),
    ].map((k) => [k, t(k) + " " + amount(k)]),
    "All",
    change,
  );
  for (const k of all) {
    const card = btn("", () => change(k), "card-" + k);
    card.disabled = !groups[k].length;
    card.className = "s09-card s09-" + k;
    card.append(n("span", "", t(k)), n("strong", "", amount(k)));
    summary.append(card);
  }
  const copy = btn("", () => send("copy"), "copy", { small: true, variant: "soft" });
  const format = ctx.select(
    t("Format"),
    [["csv", t("Safe")], ["json", "JSON"], ["raw", t("Raw")]],
    "csv",
    () => {
      version++;
      ctx.changed("selection");
    },
  );
  format.id = "s09-format";
  const wrap = btn(
    t("Wrap"),
    () => {
      grid.classList.toggle("s09-wrap");
      wrap.setAttribute("aria-pressed", String(grid.classList.contains("s09-wrap")));
      draw();
    },
    "wrap",
    { small: true, variant: "ghost" },
  );
  const protect = n("span", "s09-risk");
  protect.setAttribute("aria-live", "polite");
  head.append(filters.element, protect, wrap, format, copy);
  const lower = n("section", "s09-linked");
  box.append(head, grid);
  output.replaceChildren(summary, box, lower);
  const label = (s, i) => tables[s].columns[i].label;
  const missing = (v) =>
    v === undefined ? "—" : v === null ? t("AbsentValue") : v === "" ? '""' : v;
  const keyOf = (r) =>
    keys.map((m) => missing(r.A ? r.A.values[m.A] : r.B.values[m.B])).join(" + ");
  const keyName = keys.map((m) => label("A", m.A)).join(" + ");
  function openRow(r) {
    const body = n("div", "s09-detail");
    body.append(n("strong", "", reason(r, t)));
    for (const s of sides) {
      const row = r[s];
      if (!row) continue;
      body.append(n("h3", "", t("SourceLine", { s, n: row.line }) + " · " + tables[s].name));
      const pre = n("pre");
      pre.textContent = row.values.map((v, i) =>
        label(s, i) + " [" + tables[s].columns[i].number + "]  " + missing(v)
      ).join("\n");
      body.append(pre);
    }
    for (const [i, x] of (r.changes ?? []).entries()) {
      const m = fields[i];
      body.append(
        n(
          "p",
          x.different ? "s09-different" : "",
          label("A", m.A) + " ↔ " + label("B", m.B) + "   " + missing(x.a) + " / " + missing(x.b) +
            (x.delta ? "   " + t("Delta") + " " + x.delta : ""),
        ),
      );
    }
    dialog(t("Detail"), body);
  }
  function change(k) {
    if (version) ctx.changed("selection");
    version++;
    selected = null;
    mode = k;
    filters.set(k);
    for (const el of summary.children) {
      el.setAttribute("aria-pressed", String(el.id === "s09-card-" + k));
    }
    grid.scrollTop = 0;
    grid.scrollLeft = 0;
    protect.textContent = "";
    update();
    draw();
  }
  function scope(which) {
    if (which === "copy" && selected) return [selected];
    if (which === "copy" && mode === "Review") return groups.Review;
    if (which === "review") return groups.Review;
    if (mode === "Same") return [];
    return ["OnlyA", "OnlyB", "Changed"].includes(mode) ? groups[mode] : groups.Diff;
  }
  function update() {
    ctx.stats(t(["All", "Diff", "Review"].includes(mode) ? "Scope" : mode));
    for (
      const [el, k, key] of [[diff, "diff", "Export"], [review, "review", "ExportReview"], [
        copy,
        "copy",
        selected ? "Selected" : mode === "Review" ? "CopyReview" : "Copy",
      ]]
    ) {
      const size = scope(k).length;
      el.disabled = !size;
      el.textContent = t(key, {
        n: size,
        format: k === "copy" ? "" : format.value === "json" ? "JSON" : "CSV",
      });
    }
    review.hidden = !groups.Review.length;
    review.classList.toggle("btn-primary", mode === "Review");
    diff.classList.toggle("btn-primary", mode !== "Review");
  }
  format.addEventListener("change", update);
  async function send(which) {
    const snapshot = ctx.revision(), token = version;
    const valid = () => ctx.current(snapshot) && token === version && box.isConnected;
    try {
      const type = which === "copy" ? "csv" : format.value;
      const { text, riskCount } = exportRows(report, scope(which), t, type);
      if (!valid()) return;
      if (byteLength(text) > LIMITS.textBytes) throw diagnostic("LIMIT_EXCEEDED");
      protect.textContent = riskCount ? t("Protected", { n: riskCount }) : "";
      if (type === "raw") {
        protect.textContent = t("RiskCount", { n: riskCount });
        if (
          !await ctx.guard({
            title: t("Raw"),
            message: t("Risk", { n: riskCount }),
            confirm: t("Raw"),
          }) || !valid()
        ) return;
      }
      if (which === "copy") {
        const ok = await ctx.copy(text);
        if (!ok && valid()) {
          const box = n("textarea", "s09-manual");
          box.readOnly = true;
          box.value = text;
          box.setAttribute("aria-label", copy.textContent);
          dialog(copy.textContent, box);
          box.focus();
          box.select();
        }
        return;
      }
      const json = type === "json";
      if (
        !ctx.download(
          text,
          "table-" + which + (json ? ".json" : ".csv"),
          json ? "application/json;charset=utf-8" : "text/csv;charset=utf-8",
        )
      ) throw new Error();
    } catch (e) {
      if (valid()) ui.fail(e);
    }
  }
  diff.onclick = () => send("diff");
  review.onclick = () => send("review");
  function draw() {
    const pending = mode === "Review", items = groups[mode], multi = fields.length > 1;
    const list = n("table", "s09-table"), thead = n("thead"), tr = n("tr"), body = n("tbody");
    const showFields = [...keys, ...fields];
    const headings = pending
      ? [t("Source"), ...showFields.map((m) => label("A", m.A)), t("Reason")]
      : [
        keyName,
        t("State"),
        ...fields.flatMap((m) =>
          multi ? [label("A", m.A) + " (A / B)", ...(m.type === "money" ? [t("Delta")] : [])] : [
            t("Table", { s: "A" }) + "（" + label("A", m.A) + "）",
            t("Table", { s: "B" }) + "（" + label("B", m.B) + "）",
            ...(m.type === "money" ? [t("Delta")] : []),
          ]
        ),
        t("Note"),
      ];
    for (const h of headings) tr.append(n("th", "", h));
    thead.append(tr);
    list.append(thead, body);
    grid.replaceChildren(list);
    const height = grid.classList.contains("s09-wrap") ? 72 : 36;
    let last = -1, lastEnd = -1;
    function paint() {
      const first = Math.min(
        Math.max(0, items.length - 1),
        Math.max(0, Math.floor(grid.scrollTop / height) - 4),
      );
      const end = Math.min(
        items.length,
        first + Math.ceil((grid.clientHeight || 540) / height) + 10,
      );
      if (first === last && lastEnd === end) return;
      lastEnd = end;
      last = first;
      const fragment = document.createDocumentFragment();
      function pad(size) {
        if (!size) return;
        const row = n("tr", "s09-pad"), td = n("td");
        row.setAttribute("aria-hidden", "true");
        td.colSpan = headings.length;
        td.style.height = size * height + "px";
        row.append(td);
        fragment.append(row);
      }
      pad(first);
      for (let i = first; i < end; i++) {
        const r = items[i], row = n("tr", "s09-" + r.kind + " s09-" + r.reason);
        row.dataset.kind = r.kind;
        row.setAttribute("aria-selected", String(selected === r));
        const add = (v, c = "") => {
          const cell = n("td", c);
          if (typeof v === "string") cell.append(n("span", "s09-value", v));
          else cell.append(v);
          row.append(cell);
        };
        const orig = r.A ?? r.B;
        const key = btn(
          pending ? t("SourceLine", { s: orig.side, n: orig.line }) : keyOf(r),
          () => openRow(r),
          "row-" + i,
          { title: t("Detail") },
        );
        key.className = "s09-link";
        add(key);
        if (pending) {
          for (const m of showFields) {
            const value = orig.values[m[orig.side]];
            add(m.type === "key" && !value ? t("AbsentValue") : missing(value));
          }
          add(n("span", "s09-badge", reason(r, t)));
        } else {
          add(n("span", "s09-badge", t(r.kind)));
          // 混合视图中的异常项只有原行，不能伪造匹配或差额。
          const values = r.kind === "Review"
            ? fields.map((m) => ({ a: r.A?.values[m.A], b: r.B?.values[m.B], delta: "" }))
            : r.changes;
          values.forEach((x, j) => {
            const c = x.different && r.kind === "Changed" ? "s09-em" : "";
            if (multi) add(missing(x.a) + " / " + missing(x.b), c);
            else {
              add(missing(x.a), c);
              add(missing(x.b), c);
            }
            if (fields[j].type === "money") {
              add(
                x.delta || "—",
                x.delta.startsWith("+")
                  ? "s09-positive"
                  : x.delta.startsWith("-")
                  ? "s09-negative"
                  : "",
              );
            }
          });
          add(
            (r.kind === "Review" ? t("SourceLine", { s: orig.side, n: orig.line }) + " · " : "") +
              reason(r, t),
            "s09-note",
          );
        }
        const choose = () => {
          version++;
          ctx.changed("selection");
          selected = selected === r ? null : r;
          for (const other of body.children) {
            other.setAttribute("aria-selected", String(other === row && selected === r));
          }
          update();
        };
        row.onclick = (e) => {
          if (!e.target.closest("button")) choose();
        };
        key.onkeydown = (e) => {
          if (e.key === " ") {
            e.preventDefault();
            choose();
          }
        };
        fragment.append(row);
      }
      pad(items.length - end);
      body.replaceChildren(fragment);
    }
    observer?.disconnect();
    if (globalThis.ResizeObserver) {
      observer = new ResizeObserver(paint);
      observer.observe(grid);
    }
    grid.onscroll = paint;
    paint();
    lower.replaceChildren();
    lower.hidden = !pending || !groups.Changed.length;
    if (!lower.hidden) {
      lower.append(n("strong", "", t("Unique")));
      for (const r of groups.Changed.slice(0, 3)) {
        const line = n("div", "s09-pair");
        line.append(n("strong", "", keyOf(r)));
        r.changes.forEach((x, i) =>
          line.append(
            n("span", "", label("A", fields[i].A) + "   " + missing(x.a) + " / " + missing(x.b)),
          )
        );
        line.append(n("span", "s09-badge", t("Diff")));
        lower.append(line);
      }
    }
  }
  change(groups.Review.length ? "Review" : "All");

  ctx.status(
    t("Done") + "  " + all.map((k) => amount(k) + " " + t(k)).join(" · "),
    groups.Review.length ? { warning: true } : { ok: true },
  );
  return () => {
    observer?.disconnect();
    grid.onscroll = null;
    version++;
  };
}
