// SPDX-License-Identifier: GPL-3.0-or-later
import { windowRows } from "./window.js";

const preview = (value, n = 160) => value.length > n ? value.slice(0, n) + "…" : value;

export function show(ctx, t, body, result, sides, only, toggle) {
  const { node, button } = ctx;
  body.replaceChildren();
  if (result.groups.length) {
    const warning = node("section", "s06-review");
    const title = t("Review", { g: result.groups.length, n: result.pending });
    warning.append(node("strong", "", title));
    const groups = node("div", "s06-groups"), host = node("div");
    groups.append(host);
    warning.append(groups);
    body.append(warning);
    const expanded = new Set();
    windowRows(groups, host, result.groups.length, 96, title, (index) => {
      const g = result.groups[index], detail = node("details");
      const label = t(g.kind) + " · " + preview(g.path) + " · A × " + g.A.length + " / B × " +
        g.B.length;
      detail.append(node("summary", "", label));
      const list = node("div", "s06-records");
      detail.append(list);
      function populate() {
        const records = node("div");
        list.replaceChildren(records);
        const size = g.A.length + g.B.length;
        windowRows(list, records, size + Number(!!g.reference), 56, label, (i) => {
          const slot = i === size ? g.reference.slot : i < g.A.length ? "A" : "B";
          const source = i === size
            ? g.reference.source
            : i < g.A.length
            ? g.A[i]
            : g.B[i - g.A.length];
          const text = (i === size ? t("Reference") + " · " : "") + slot + " " +
            preview(source.path) + " · " + preview(source.raw);
          return button(text, () => sides[slot].locate(source, true), { variant: "ghost" });
        });
      }
      detail.open = result.groups.length < 4 || expanded.has(index);
      if (detail.open) populate();
      detail.ontoggle = () => {
        if (detail.open) {
          expanded.add(index);
          if (!list.firstChild) populate();
        } else {
          expanded.delete(index);
          list.replaceChildren();
          list.onscroll = list.onkeydown = null;
        }
      };
      return detail;
    });
  }
  const table = node("table", "data-table s06-table");
  const header = table.createTHead().insertRow();
  for (const label of [t("Kind"), t("Path"), "JSONPath", t("Old"), t("New")]) {
    header.append(node("th", "", label));
  }
  const rows = table.createTBody();
  const wrap = node("div", "s06-wrap");
  wrap.append(table);
  body.append(wrap);
  const count = result.changes.length + (only ? 0 : result.same.length);
  const at = (i) =>
    i < result.changes.length ? result.changes[i] : result.same[i - result.changes.length];
  table.setAttribute("aria-rowcount", String(count + 1));
  let selected = at(0);
  function locate(item, focus, select = true) {
    selected = item;
    for (const slot of ["A", "B"]) sides[slot].locate(item[slot], slot === focus, select);
    for (const row of rows.rows) row.classList.toggle("s06-selected", row.item === item);
  }
  const expanded = new Set();
  windowRows(wrap, rows, count, 88, t("Title"), (index) => {
    const item = at(index);
    const row = node("tr", item === selected ? "s06-selected" : "");
    row.item = item;
    row.dataset.kind = item.kind;
    const type = (n) => n.raw === '""' ? t("Empty") : n.type === "null" ? "null" : t(n.type);
    const label = t(item.kind) +
      (item.kind === "type" ? " · " + type(item.A) + " → " + type(item.B) : "");
    row.insertCell().append(node("span", "tag", label));
    row.insertCell().append(button(preview(item.path), () => locate(item), { variant: "ghost" }));
    const paths = row.insertCell();
    for (const slot of ["A", "B"]) {
      const source = item[slot], cell = row.insertCell();
      if (!source) {
        cell.append(t("Absent"));
        continue;
      }
      const locateSide = () => locate(item, slot);
      paths.append(button(slot + ": " + preview(source.path), locateSide, { variant: "ghost" }));
      const value = button(preview(source.raw, 150), locateSide, { variant: "ghost" });
      value.classList.add("s06-val-" + slot);
      cell.append(value);
      if (source.raw.length > 150 || ["object", "array"].includes(source.type)) {
        const details = node("details");
        const id = index + slot;
        details.append(node("summary", "", t("Expand")));
        details.open = expanded.has(id);
        details.ontoggle = () => {
          if (details.open) {
            expanded.add(id);
            if (!details.querySelector("pre")) {
              details.append(
                node("pre", "", preview(source.raw, 1024)),
                button(t("Locate", { n: source.line }), locateSide, { small: true }),
              );
            }
          } else expanded.delete(id);
        };
        cell.append(details);
      }
    }
    row.onclick = (e) => {
      if (!e.target.closest("button,details")) locate(item);
    };
    return row;
  });
  if (only && result.same.length) {
    const fold = node("div", "s06-fold");
    const labels = result.unchanged.length ? result.unchanged : result.same;
    const names = labels.slice(0, 3).map((v) => preview(v.path ?? v));
    fold.append(
      node(
        "span",
        "",
        t("Fold", { n: labels.length }) + " · " + names.join("、") + (labels.length > 3 ? "…" : ""),
      ),
      button(t("Expand"), toggle, { small: true }),
    );
    body.append(fold);
  }
  if (selected) locate(selected, null, false);
}
