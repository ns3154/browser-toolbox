// SPDX-License-Identifier: GPL-3.0-or-later
import { plain } from "./snapshot.js";

export function article(doc, { node, t }) {
  const paper = node("article", "s16-paper");
  const parents = new Map([[null, paper]]), positions = new Map(), pictures = [];
  const assets = new Map(doc.data.assets.map((a) => [a.id, a]));
  function link(text, url) {
    const a = node("a", "", text);
    a.href = url;
    a.target = "_blank";
    a.rel = "noreferrer noopener";
    a.referrerPolicy = "no-referrer";
    return a;
  }
  function inline(target, run = []) {
    for (const p of run) {
      const asset = assets.get(p.assetId);
      if (p.kind === "image") {
        const fig = node("figure"), caption = node("figcaption", "", p.text || asset.label);
        const fallback = node("span", "s16-alt", asset.publicHref || t("studio16NoImage"));
        fig.append(
          fallback,
          caption,
          node("span", "tag", t("studio16Figure", { n: pictures.length + 1 })),
        );
        target.append(fig);
        pictures.push({ asset, fig, fallback });
        continue;
      }
      const href = p.href || asset?.publicHref;
      let el = p.kind === "break"
        ? node("br")
        : p.kind === "link" && href
        ? link(p.text, href)
        : node(p.kind === "code" ? "code" : "span", "", p.text);
      for (const mark of p.marks || []) {
        const wrap = node(({ bold: "strong", italic: "em", strike: "del" })[mark]);
        wrap.append(el);
        el = wrap;
      }
      target.append(el);
    }
  }
  const { blocks } = doc.data;
  const h = doc.headings[0];
  const title = doc.title || (h?.level === 1 ? plain(h) : "");
  const heading = node("h1", "", title);
  if (title) paper.append(heading);
  const meta = node("div", "s16-meta");
  for (const value of doc.byline) {
    if (!blocks.some((b) => doc.metadata.has(b.id) && plain(b).includes(value))) {
      meta.append(node("span", "", value));
    }
  }
  if (doc.url) meta.append(link(doc.url.replace(/^https?:\/\//, ""), doc.url));
  paper.append(meta);
  function place(b, el) {
    el.dataset.block = String(b.id);
    positions.set(b.id, el);
    parents.set(b.id, el);
  }
  let pair, previous;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i], parent = parents.get(b.parent);
    if (doc.metadata.has(b.id)) {
      const part = node("span");
      inline(part, b.run);
      place(b, part);
      meta.insertBefore(part, meta.querySelector("a"));
      continue;
    }
    if (b === h && b.level === 1 && title === plain(b) && doc.scope !== "chapter") {
      place(b, heading);
      continue;
    }
    const next = blocks[i + 1];
    const caption = b.kind === "heading" && next?.kind === "code" && next.parent === b.parent;
    if (caption || b.kind === "code") {
      if (previous !== parent || !pair || pair.children.length === 2) {
        pair = node("div", "s16-pair");
        parent.append(pair);
      }
      previous = parent;
      const card = node("div", "s16-code");
      pair.append(card);
      if (caption) {
        const label = node("strong", "", "# ");
        inline(label, b.run);
        place(b, label);
        card.append(label);
        i++;
      }
      const code = caption ? next : b;
      const pre = node("pre", "", code.text);
      place(code, pre);
      card.append(pre);
      continue;
    }
    pair = null;
    const tag = ({
      heading: "h" + b.level,
      paragraph: "p",
      rule: "hr",
      quote: "blockquote",
      list: b.attrs?.ordered ? "ol" : "ul",
      item: "li",
      math: "pre",
    })[b.kind] || "div";
    const el = node(tag, b.kind === "table" ? "s16-table" : "", b.text);
    place(b, el);
    parent.append(el);
    if (tag === "ol") el.start = b.attrs.start ?? 1;
    if (b.kind === "item" && b.attrs?.checked != null) el.append(b.attrs.checked ? "☑ " : "☐ ");
    if (b.kind === "table") {
      el.tabIndex = 0;
      const table = node("table");
      el.append(table);
      for (const row of b.rows || []) {
        const tr = node("tr");
        table.append(tr);
        for (const cell of row) {
          const td = node(cell.header ? "th" : "td");
          td.rowSpan = cell.rowSpan;
          td.colSpan = cell.colSpan;
          inline(td, cell.run);
          tr.append(td);
        }
      }
    } else inline(el, b.run);
  }
  return {
    doc,
    paper,
    positions,
    pictures,
    urls: new Set(),
    scroll: 0,
    query: "",
    range: null,
    text: "",
    current: doc.headings[0]?.id,
  };
}

// 只遍历已展示文本，不替换正文节点，查找和用户的选段互不修改。
export function search(paper, query, from, backward = false) {
  if (!query) return null;
  const walker = document.createTreeWalker(paper, 4);
  const nodes = [];
  let text = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.data || n.parentElement.closest("[hidden]")) continue;
    const block = n.parentElement.closest(
      "p,li,td,th,pre,h1,h2,h3,h4,h5,h6,figcaption,[data-block]",
    );
    if (nodes.length && nodes.at(-1).block !== block) text += "\n";
    nodes.push({ n, block, start: text.length });
    text += n.data;
  }
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  let count = 0, first, last, chosen;
  for (const match of text.matchAll(pattern)) {
    const item = { start: match.index, end: match.index + match[0].length, index: ++count };
    first ??= item;
    last = item;
    if (backward ? item.start < from : !chosen && item.start > from) chosen = item;
  }
  if (!count) return null;
  chosen ??= backward ? last : first;
  const a = nodes.findLast((x) => x.start <= chosen.start);
  const b = nodes.findLast((x) => x.start < chosen.end);
  if (!a || !b || chosen.start - a.start >= a.n.length || chosen.end - b.start > b.n.length) {
    return null;
  }
  const range = document.createRange();
  range.setStart(a.n, chosen.start - a.start);
  range.setEnd(b.n, chosen.end - b.start);
  return { ...chosen, range, count };
}
