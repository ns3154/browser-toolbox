// SPDX-License-Identifier: GPL-3.0-or-later
// 大表只保留视口附近的行，焦点所在的冲突单选保留在单独的卡片内。
function virtual(ctx, count, height, draw, container, span) {
  const table = !!span;
  const wrap = ctx.node("div", "s07-scroll");
  wrap.tabIndex = 0;
  const body = table ? container.createTBody() : container;
  wrap.append(container);
  let previous = -1;
  function paint() {
    const first = Math.max(0, Math.floor(wrap.scrollTop / height) - 5);
    if (first === previous) return;
    previous = first;
    const end = Math.min(first + 32, count);
    body.replaceChildren();
    function gap(rows) {
      if (!rows) return;
      const box = table ? body.insertRow().insertCell() : body.appendChild(ctx.node("div"));
      if (table) box.colSpan = span;
      box.className = "s07-gap";
      box.style.height = rows * height + "px";
    }
    gap(first);
    for (let i = first; i < end; i++) body.append(draw(i));
    gap(count - end);
  }
  wrap.addEventListener("scroll", paint);
  paint();
  return wrap;
}

export function resultTable(ctx, r, t, selected) {
  const table = ctx.node("table", "data-table s07-table");
  const head = table.createTHead().insertRow();
  for (const name of [t("Order"), ...r.names]) head.append(ctx.node("th", "", name));
  return virtual(
    ctx,
    r.rows.length,
    36,
    (i) => {
      const row = r.rows[i], tr = ctx.node("tr");
      tr.insertCell().textContent = "#" + row.num +
        (row.parent.length > 1 ? " [" + row.parent.join("][") + "]" : "");
      row.cells.forEach((value, j) => {
        const type = row.types[j];
        const label = type === "missing"
          ? t("Absent")
          : type === "null"
          ? "null"
          : value === ""
          ? '""'
          : value;
        const cell = tr.insertCell();
        cell.dataset.type = type;
        cell.classList.toggle("s07-current", j === selected);
        const detail = ctx.node(
          "span",
          "s07-" + type,
          label.replaceAll("\r", "␍").replaceAll("\n", "␊"),
        );
        cell.append(detail);
      });
      return tr;
    },
    table,
    r.names.length + 1,
  );
}
export function sourcePreview(ctx, r, text, pick) {
  const lines = text.split("\n"), offsets = [];
  let off = 0;
  for (const line of lines) {
    offsets.push(off);
    off += line.length + 1;
  }
  const marks = new Set(), colors = new Map();
  for (const row of r.rows) {
    for (const start of row.starts) marks.add(start);
    colors.set(
      row.line,
      row.types.includes("missing") ? "warn" : row.types.includes("null") ? "info" : "hit",
    );
  }
  const firstKey = new Map();
  for (const token of r.tokens) {
    if (token.path && !firstKey.has(token.path)) firstKey.set(token.path, token.start);
  }
  return virtual(ctx, lines.length, 22, (i) => {
    const line = lines[i], start = offsets[i], end = start + line.length;
    const row = ctx.node("div", "code-row s07-" + (colors.get(i + 1) ?? "normal"));
    const content = ctx.node("span", "ct");
    let pos = start;
    for (const token of r.tokens) {
      if (token.start >= end) break;
      if (token.start < start) continue;
      content.append(text.slice(pos, token.start));
      const raw = text.slice(token.start, token.end);
      const el = token.path
        ? ctx.button(raw, () => pick(token.path), { title: token.path })
        : ctx.node("span", "", raw);
      if (token.path) {
        el.tabIndex = firstKey.get(token.path) === token.start ? 0 : -1;
      }
      el.className = marks.has(token.start) ? "s07-mark" : "s07-" + token.type;
      content.append(el);
      pos = token.end;
    }
    content.append(text.slice(pos, end));
    row.append(ctx.node("span", "ln", i + 1), content);
    return row;
  }, ctx.node("div", "s07-code"));
}
export function linesPreview(ctx, values) {
  return virtual(
    ctx,
    values.length,
    27,
    (i) =>
      ctx.node(
        "div",
        "s07-value",
        values[i] === "" ? '""' : values[i].replaceAll("\r", "␍").replaceAll("\n", "␊"),
      ),
    ctx.node("div", "s07-lines"),
  );
}
