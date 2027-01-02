// SPDX-License-Identifier: GPL-3.0-or-later
import { node } from "../shared/ui.js";
import { lf, scan } from "./model.js";

export function patternPreview(element, { pattern, flags }, offset) {
  element.replaceChildren("/");
  let cursor = 0;
  const pairs = offset === undefined ? scan(pattern).pairs : [[offset, offset + 1]];
  for (const [a, b] of pairs) {
    element.append(
      pattern.slice(cursor, a),
      node("span", offset === undefined ? "s04-group" : "s04-invalid", pattern.slice(a, b)),
    );
    cursor = b;
  }
  element.append(pattern.slice(cursor), "/" + flags);
}

// 正向、反向断言中的捕获可能越过完整命中。按原串事件排序，避免输出重复文本。
function fragmentText(text, start, end) {
  // CRLF 落在两个高亮片段时，换行归 CR，后一段跳过 LF。
  if (text[start - 1] === "\r" && text[start] === "\n") start++;
  return lf(text.slice(start, end));
}
export function highlight(element, text, matches, group) {
  const events = [];
  for (const [i, m] of matches.entries()) {
    events.push({ at: m.start, full: 1 }, { at: m.end, full: -1, index: i + 1 });
    const g = m.groups[group];
    if (g && group) events.push({ at: g.start, part: 1 }, { at: g.end, part: -1 });
  }
  const fragment = document.createDocumentFragment();
  let cursor = 0, full = 0, part = 0;
  for (const e of events.sort((a, b) => a.at - b.at)) {
    if (cursor < e.at) {
      const content = fragmentText(text, cursor, e.at);
      const span = node("span", full ? "s04-hit" : "");
      if (part) span.append(node("span", "s04-group", content));
      else span.textContent = content;
      fragment.append(span);
    }
    if (e.index) {
      const badge = node("span", "s04-index");
      badge.dataset.number = e.index;
      fragment.append(badge);
    }
    cursor = e.at;
    full += e.full ?? 0;
    part += e.part ?? 0;
  }
  fragment.append(fragmentText(text, cursor, text.length));
  element.replaceChildren(fragment);
}

const range = (g) => "[" + g.start + ", " + g.end + ")";
export function details(box, matches, t, locate) {
  const table = node("table", "data-table"), head = node("tr"), body = node("tbody");
  const count = matches[0]?.groups.length ?? 1;
  const headers = ["#", t("Full")];
  for (let n = 1; n < count; n++) headers.push(t("Group", { n }));
  headers.push(t("Range"));
  for (const title of headers) head.append(node("th", "", title));
  table.createTHead().append(head);
  table.append(body);
  const more = node("button", "btn btn-sm", t("More"));
  const previous = node("button", "btn btn-sm", t("Previous"));
  previous.type = "button";
  const pages = [];
  previous.onclick = () => {
    pages.pop();
    index = pages.pop() ?? 0;
    next();
  };
  more.type = "button";
  let index = 0;
  function next() {
    pages.push(index);
    previous.hidden = pages.length === 1;
    const end = Math.min(
      matches.length,
      index + Math.min(50, Math.max(1, Math.floor(200 / (count + 1)))),
    );
    body.replaceChildren();
    for (; index < end; index++) {
      const row = node("tr", "mono"), m = matches[index];
      row.append(node("td", "", index + 1));
      m.groups.forEach((g, i) => {
        const cell = node("td");
        if (g) {
          const button = node(
            "button",
            i ? "s04-capture" : "s04-full",
            g.value.length > 512 ? g.value.slice(0, 512) + "…" : g.value || t("Empty"),
          );
          button.type = "button";
          button.title = t("Locate") + " " + range(g);
          button.setAttribute(
            "aria-label",
            headers[i + 1] + " " + button.textContent + " " + range(g),
          );
          button.onclick = () => locate(g);
          cell.append(button);
          if (i) cell.append(node("small", "s04-range", range(g)));
        } else cell.textContent = t("Missing");
        row.append(cell);
      });
      row.append(node("td", "s04-position", range(m)));
      body.append(row);
    }
    more.hidden = index >= matches.length;
  }
  more.onclick = next;
  box.replaceChildren(table, previous, more);
  next();
}
