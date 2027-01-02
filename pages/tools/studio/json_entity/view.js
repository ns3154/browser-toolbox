// SPDX-License-Identifier: GPL-3.0-or-later
import { choices, typeName } from "./generate.js";

function color(line) {
  const fragment = document.createDocumentFragment();
  const pattern =
    /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\/\/.*|@(?:field:)?JsonProperty|\b(?:import|public|private|static|class|export|interface|data|val|type|from|return|void)\b|\b(?:true|false|null|\d+)\b|\b[A-Z]\w*/g;
  let at = 0;
  for (const m of line.matchAll(pattern)) {
    fragment.append(line.slice(at, m.index));
    const token = m[0], span = document.createElement("span");
    span.textContent = token;
    span.className = "s08-" +
      (token.startsWith("//")
        ? "comment"
        : token[0] === '"'
        ? (/^\s*:/.test(line.slice(m.index + token.length, m.index + token.length + 40))
          ? "kw"
          : "str")
        : /^(@|\d|null|true|false)/.test(token)
        ? "literal"
        : /^[A-Z]/.test(token)
        ? "type"
        : "kw");
    fragment.append(span);
    at = m.index + token.length;
  }
  fragment.append(line.slice(at));
  return fragment;
}
export function codeView(el, text, source = false, warn = new Set()) {
  el.replaceChildren();
  if (text.length > 80000 || text.split("\n", 2002).length > 2000) {
    if (!source) el.textContent = text;
    return false;
  }
  const frag = document.createDocumentFragment();
  for (const [index, line] of text.split("\n").entries()) {
    const row = document.createElement("div"),
      number = document.createElement("span"),
      content = document.createElement("span");
    row.className = "code-row" + (warn.has(index + 1) ? " s08-mark" : "");
    number.className = "ln";
    number.textContent = String(index + 1);
    number.setAttribute("aria-hidden", "true");
    content.className = "ct";
    content.append(color(line));
    row.append(number, content);
    frag.append(row);
  }
  el.append(frag);
  return true;
}

export function reviewTable(ctx, t, result, lang, update, all, limit = 60, setLimit = () => {}) {
  const { node, select } = ctx;
  const table = node("table", "data-table s08-table"), head = table.createTHead().insertRow();
  for (const label of ["Field", "Observed", "Type", "Nullability"]) {
    head.append(node("th", "", t(label)));
  }
  const body = table.createTBody();
  const rows = result.rows.filter((row) => all || row.reasons.length);
  const more = ctx.button(t("More"), () => {
    const before = cursor;
    append(60);
    setLimit(cursor);
    body.rows[before]?.querySelector("select")?.focus();
  }, { small: true });
  const container = node("div", "s08-container");
  container.append(table, more);
  let cursor = 0;
  function append(size) {
    for (const row of rows.slice(cursor, cursor + size)) {
      const tr = body.insertRow();
      tr.dataset.path = row.id;
      const title = node("th", "mono", row.id.replace(/^\$\./, ""));
      title.scope = "row";
      tr.append(title);
      const observation = tr.insertCell(), type = tr.insertCell(), nullable = tr.insertCell();
      title.append(node("div", "s08-map", "→ " + row.prop));
      const reasons = row.reasons.map((reason) => t(reason)).join(" · ");
      const samples = Array.from(
        { length: Math.min(2, row.total) },
        (_, i) => "#" + (i + 1) + " " + (row.examples[i] ?? t("Missing")),
      );
      observation.append(
        node("div", "", samples.join(" · ") + (reasons ? " (" + reasons + ")" : "")),
      );
      const details = node("details"), leaf = row.leaf ?? row;
      details.append(
        node(
          "summary",
          "",
          t("Counts", { n: row.seen, total: row.total, missing: row.missing, nulls: row.nulls }),
        ),
        node(
          "div",
          "mono",
          [
            leaf.types.join(" | "),
            leaf.min != null ? leaf.min + " … " + leaf.max : "",
            leaf.precision ? t("Precision", { p: leaf.precision, s: leaf.scale }) : "",
          ].filter(Boolean).join(" · "),
        ),
      );
      observation.append(details);
      const available = row.inferred === "Class" ? ["Class", ...choices] : choices;
      const options = available.map((kind) => {
        let label = kind === "Class" ? row.className : typeName(kind, lang);
        for (const _ of row.layers) label = (lang === "ts" ? "Array" : "List") + "<" + label + ">";
        return [kind, label + (lang === "ts" && label.includes("number") ? " (" + kind + ")" : "")];
      });
      if (row.pending && !row.edit.confirmed && row.reasons.some((k) => k !== "Rename")) {
        options.unshift(["", row.type + " *"]);
      }
      const pick = select(
        row.id + " " + t("Type"),
        options,
        options[0][0] === "" ? "" : row.kind,
        (kind) => {
          if (kind) update(row, { kind, confirmed: true }, "kind");
        },
      );
      pick.dataset.control = "kind";
      type.append(pick);
      // 原生选项不能换行。空值仍代表临时推断，提示单独展示并关联读屏描述。
      if (options[0][0] === "") {
        const note = node("div", "s08-pending", "* " + t("Pending"));
        note.id = "s08-pending-" + tr.rowIndex;
        pick.setAttribute("aria-describedby", note.id);
        type.append(note);
      }
      const flag = (key, label, value) => {
        const element = select(
          row.id + " " + label,
          [["0", t("Required")], ["1", t("Nullable")]],
          value ? "1" : "0",
          (v) => update(row, { [key]: v === "1" }, key),
        );
        element.dataset.control = key;
        nullable.append(element);
      };
      flag("nullable", t("Nullability"), row.nullable);
      if (row.layers.length) {
        nullable.append(node("div", "", t("Element")));
        flag("elementNullable", t("Element"), row.elementNullable);
      }
      const editor = (key, value, label) => {
        const input = node("input", "mono");
        input.value = value;
        input.maxLength = key === "className" ? 80 : 128;
        input.autocomplete = "off";
        input.spellcheck = false;
        input.dataset.control = key;
        input.setAttribute("aria-label", row.id + " " + label);
        input.addEventListener("change", () => update(row, { [key]: input.value }, key));
        type.append(node("div", "", label), input);
      };
      if ((all || row.reasons.includes("Rename")) && !(lang === "ts" && row.prop === row.key)) {
        editor("prop", row.edit.prop ?? row.prop, t("Property"));
      }
      if (row.className && (all || row.reasons.includes("Rename"))) {
        editor("className", row.edit.className ?? row.className, t("Class"));
      }
      if (row.reasons.includes("Rename")) {
        const confirm = ctx.button(
          row.nameConfirmed ? "✓ " + t("ConfirmName") : t("ConfirmName"),
          () => update(row, { confirmedProposal: row.proposal }, "name"),
          { small: true, disabled: result.errors.includes(row.id) },
        );
        confirm.dataset.control = "name";
        type.append(confirm);
      }
    }
    cursor += size;
    more.hidden = cursor >= rows.length;
  }
  append(limit);
  return container;
}
