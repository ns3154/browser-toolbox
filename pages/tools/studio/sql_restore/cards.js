// SPDX-License-Identifier: GPL-3.0-or-later
import { scanMysql } from "../shared/mysql/index.js";
import { conflict } from "./restore.js";

const keyword =
  /^(select|from|where|update|set|and|or|as|join|on|order|group|by|limit|into|insert|delete|values|in|is|like)$/i;

export function cards(
  { node, button, t, result, send, copy, pair, correct, draft, locate, canSend, instance },
) {
  const list = node("div", "s13-list");
  const pool = result.groups.filter((g) => g.problem === "Orphan").map((g) => g.param);
  const info = (r) =>
    [t("Line", { n: r.line }), r.thread, r.request, r.statement, r.time].filter(Boolean).join(
      " · ",
    );
  const action = (key, fn, cls, primary = false) => {
    const el = button(t(key), fn, { small: true, primary });
    el.classList.add("s13-" + cls);
    return el;
  };
  function highlighted(group) {
    const pre = node("pre", "s13-sql");
    if (group.sql.length > 12000 || ["Orphan", "Syntax"].includes(group.problem)) {
      pre.textContent = group.sql;
      return pre;
    }
    let tokens;
    try {
      tokens = scanMysql(group.sql);
    } catch {
      pre.textContent = group.sql;
      return pre;
    }
    for (const { type, text } of tokens) {
      const cls = type === "word" && keyword.test(text)
        ? "keyword"
        : /^(true|false|null)$/i.test(text)
        ? "number"
        : type;
      if (["keyword", "number", "string", "comment", "placeholder"].includes(cls)) {
        pre.append(node("span", "s13-" + cls, text));
      } else pre.append(text);
    }
    return pre;
  }
  function pairing(g) {
    const a = g.template;
    const available = pool.filter((p) => p.line > a.line && p.segment === a.segment);
    if (!available.length) return null;
    const box = node("section", "s13-match"), bar = node("div", "s13-flex");
    const filter = node("input", "s13-filter");
    filter.type = "checkbox";
    const label = node("label", "s13-flex");
    label.append(filter, t("Filter"));
    const grid = node("div", "s13-grid"), rows = node("div", "s13-options");
    const left = node("div", "s13-option");
    left.append(
      node("strong", "", info(a)),
      node("pre", "", a.raw),
      node("span", "", t("Need", { n: g.offsets.length })),
    );
    grid.append(left, node("span", "s13-arrow", "⟷"), rows);
    let selected;
    const confirm = action(
      "Confirm",
      () => {
        if (selected) pair(a, selected);
      },
      "confirm",
      true,
    );
    const cancel = action("Cancel", () => {
      reset();
      filter.focus();
    }, "cancel");
    function reset() {
      selected = null;
      confirm.disabled = true;
      rows.replaceChildren();
      const candidates = filter.checked
        ? available.filter((p) => a.thread && a.thread === p.thread)
        : available;
      if (!candidates.length) rows.append(t("None"));
      let i = 0;
      const more = action("More", add, "more");
      function add() {
        more.remove();
        for (const p of candidates.slice(i, i + 20)) {
          const item = node("label", "s13-option");
          const radio = node("input", "s13-pick");
          radio.name = instance + "-" + a.line;
          radio.type = "radio";
          radio.value = String(p.line);
          const mismatch = conflict(a, p);
          const rank = mismatch
            ? "Conflict"
            : a.thread && a.thread === p.thread
            ? "Recommended"
            : "Candidate";
          radio.addEventListener("change", () => {
            selected = p;
            confirm.disabled = false;
          });
          const top = node("div", "s13-flex");
          top.append(
            radio,
            node("strong", "", info(p)),
            node("span", mismatch ? "s13-alert" : "s13-badge", t(rank)),
            t("Count", { n: p.values.length }),
          );
          item.append(top, node("pre", "", p.raw));
          rows.append(item);
        }
        i += 20;
        if (i < candidates.length) rows.append(more);
      }
      add();
    }
    filter.addEventListener("change", reset);
    box.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancel.click();
      }
    });
    reset();
    bar.append(label, cancel, confirm);
    box.append(bar, grid, node("div", "", t("Caution")));
    return box;
  }
  function card(g, index) {
    const a = g.template, p = g.param, record = a ?? p;
    const el = node("article", "s13-card" + (g.problem ? " s13-review" : ""));
    el.dataset.line = String(record.line);
    const head = node("div", "s13-head");
    head.append(
      node(
        "strong",
        "",
        "#" + (index + 1) + " " +
          t(g.problem || (g.manual ? "Manual" : "Success"), {
            n: Math.abs((p?.values.length ?? 0) - (g.offsets?.length ?? 0)),
          }),
      ),
    );
    if (a) {
      head.append(
        node("span", "s13-badge", t("Ratio", { n: g.replaced, total: g.offsets.length })),
      );
    }
    head.append(
      node("span", "s13-meta", [record.thread, record.request].filter(Boolean).join(" · ")),
      action(g.problem ? "CopyReview" : "CopyOne", () => copy(g.sql), "copy-one"),
    );
    if (!g.problem && canSend) head.append(action("Send", () => send(g.sql), "send"));
    el.append(head, highlighted(g));
    const map = node("div", "s13-map");
    const detail = node("details", "s13-details");
    detail.append(node("summary", "", [a, p].filter(Boolean).map(info).join(" → ")));
    for (const r of [a, p].filter(Boolean)) {
      detail.append(
        node("pre", "", r.raw),
        action("Locate", () => locate(r), "locate"),
      );
    }
    if (g.manual) head.append(action("Unlink", () => pair(a, null), "unlink"));
    if (a && p) {
      let cursor = 0;
      const end = Math.max(g.offsets.length, p.values.length);
      const more = action("More", () => show(), "more");
      const show = () => {
        more.remove();
        const stop = Math.min(cursor + 30, end);
        for (; cursor < stop; cursor++) {
          const v = p.values[cursor], pos = g.offsets[cursor];
          const row = node("div", "s13-mapping");
          row.append(
            pos === undefined ? t("Unused") : t("Position", { n: cursor + 1 }),
            node("strong", "", cursor < g.replaced ? v.sql : "?"),
            v ? " (" + v.type + ")" : "",
          );
          if (v && cursor >= g.replaced) row.append(" " + v.raw);
          if (pos !== undefined) row.title = t("Offset", { n: pos + 1 });
          map.append(row);
        }
        if (cursor < end) map.append(more);
      };
      show();
    }
    map.append(detail);
    if (a && p && (g.problem || p.corrected)) {
      const edit = node("details", "s13-correction");
      const title = node("summary", "", t(p.corrected ? "Corrected" : "Correct"));
      const input = node("textarea", "s13-values");
      input.rows = 4;
      input.setAttribute("aria-label", t("Explain"));
      const original = p.values.map((v) => v.raw).join("\n");
      input.value = original;
      input.spellcheck = false;
      input.autocomplete = "off";
      input.addEventListener("input", () => draft(input, input.value !== original));
      const cancel = () => {
        input.value = original;
        draft(input, false);
        edit.open = false;
        title.focus();
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !e.isComposing) {
          e.preventDefault();
          cancel();
        }
      });
      edit.append(
        title,
        node("div", "", t("Explain")),
        input,
        action("Apply", () => correct(p, input.value), "apply", true),
        action("Discard", cancel, "discard"),
      );
      if (p.corrected) edit.append(action("Revert", () => correct(p, null), "revert"));
      map.append(edit);
    }
    el.append(map);
    if (g.problem === "Unpaired") {
      const box = pairing(g);
      if (box) el.append(box);
    }
    return el;
  }
  let start = 0;
  const next = action("More", add, "next");
  function add() {
    next.remove();
    for (const group of result.groups.slice(start, start + 15)) list.append(card(group, start++));
    if (start < result.groups.length) list.append(next);
  }
  add();
  return list;
}
