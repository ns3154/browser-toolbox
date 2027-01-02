// SPDX-License-Identifier: GPL-3.0-or-later
import { lineAt, parseLine, readRows } from "./model.js";

// 未测量行使用估计高度，用树状数组累计实测差值。超长列表压缩空白占位，避免触及浏览器高度上限。
export function virtualList(ctx, list, header, t, actions) {
  const { node } = ctx;
  const space = node("div", "s12-space"), body = node("div", "s12-body");
  space.append(body);
  list.append(space);
  const pages = new Map();
  let view, tree, heights, abort, top = -1, scale = 1, disposed = false, focusLine;
  function offset(i) {
    let h = i * 35;
    while (i) {
      h += tree[i];
      i -= i & -i;
    }
    return h;
  }
  function measure() {
    if (!view) return;
    const full = offset(view.rows.length);
    scale = Math.max(1, full / 24000000);
    space.style.height = Math.ceil(full / scale) + "px";
  }
  function at(y) {
    let a = 0, b = view.rows.length;
    while (a < b) {
      const m = (a + b) >> 1;
      if (offset(m + 1) <= y) a = m + 1;
      else b = m;
    }
    return a;
  }
  function button(label, run, title, cls) {
    const b = ctx.button(label, run, { title, small: true });
    b.className = "s12-" + cls;
    b.setAttribute("aria-label", title);
    return b;
  }
  function row(i, text) {
    const n = view.rows[i], m = lineAt(view.source.index, n);
    const stack = !view.plain && m.owner !== n,
      dim = view.dim.has(n);
    const allHits = view.byLine.get(n) ?? [];
    const width = 8192;
    let begin = pages.get(n) ?? 0;
    if (view.reveal && view.current?.n === n) {
      begin = Math.floor(view.current.start / width) * width;
      pages.set(n, begin);
    }
    if (begin >= text.length) begin = Math.max(0, begin - width);
    if (begin && /[\uDC00-\uDFFF]/.test(text[begin])) begin--;
    let end = Math.min(text.length, begin + width);
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
    const hitList = allHits.filter((h) => h.end >= begin && h.start <= end);
    const current = hitList.includes(view.current);
    const el = node("div", "s12-row");
    el.dataset.line = n;
    for (
      const [key, on] of Object.entries({
        stack,
        dim,
        "stack-first": stack && (n === m.owner + 1 || view.rows[i - 1] !== n - 1),
        "stack-last": stack && (n === m.last || view.rows[i + 1] !== n + 1),
        current,
        error: !view.plain && m.level === "ERROR",
      })
    ) {
      if (on) el.classList.add("s12-" + key);
    }
    const number = button(String(n), () => actions.pick(n), t("Pick", { n }), "number");

    number.addEventListener("keydown", (e) => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const target = e.key === "Home"
        ? 0
        : e.key === "End"
        ? view.rows.length - 1
        : i + (e.key === "ArrowDown" ? 1 : -1);
      if (view.rows[target]) jump(view.rows[target], true);
    });
    el.append(number);
    const meta = !view.plain && !stack && m.level ? parseLine(text.slice(0, 2048)) : null;
    const prefix = meta && !(list.clientWidth && list.clientWidth < 840) &&
        !hitList.some((h) => h.start < meta.prefix)
      ? meta.prefix
      : 0;
    if (!stack && !view.plain) {
      el.append(
        node("span", "s12-ordinal", dim ? "" : "#" + view.ordinals[i]),
        node("span", "", m.time),
        node("span", "s12-badge s12-" + m.level, m.level),
        node("span", "s12-thread-cell", m.thread),
        node("span", "s12-id", m.request),
      );
    }
    const content = node("div", "s12-content");
    if (dim) content.append(node("b", "", t("Around") + " "));

    if (text.length > width) {
      const go = (next) => {
        pages.set(n, next);
        paint(true);
      };
      const back = button("‹", () => go(Math.max(0, begin - width)), t("Prev"), "back-part");
      const forward = button("›", () => go(end), t("Next"), "next-part");
      back.disabled = !begin;
      forward.disabled = end === text.length;
      content.append(
        back,
        " ",
        t("Part", { a: begin + 1, b: end, n: text.length }),
        " ",
        forward,
        " ",
      );
    }
    let cursor = Math.max(prefix, begin);
    for (const h of hitList) {
      const mark = node(
        "mark",
        h === view.current ? "s12-active" : "",
        text.slice(Math.max(begin, h.start), Math.min(end, h.end)) || "│",
      );
      content.append(text.slice(cursor, Math.min(end, h.start)), mark);
      cursor = Math.min(end, h.end);
    }
    content.append(text.slice(cursor, end));
    if (meta && m.last > n) {
      const label = t("Stack", { n: m.last - n, range: (n + 1) + "–" + m.last });
      const collapse = button(
        (view.folded.has(n) ? "▸ " : "▾ ") + label,
        () => actions.fold(n),
        label,
        "collapse",
      );
      collapse.setAttribute("aria-expanded", String(!view.folded.has(n)));
      const select = button(
        t("Include"),
        () => actions.stack(n, m.last),
        t("Include") + " " + label,
        "stack-select",
      );
      content.append(" ", collapse, " ", select);
    }
    el.append(content);
    syncPick(el);
    return el;
  }
  // 勾选只改现有节点。异步读盘会卸载下一次点击的目标，也会丢失键盘焦点。
  function syncPick(el) {
    const n = Number(el.dataset.line), picked = view.selected.has(n);
    el.classList.toggle("s12-picked", picked);
    el.firstElementChild.setAttribute("aria-pressed", String(picked));
    const badge = el.querySelector(".s12-selected-label");
    if (picked && !badge) el.lastElementChild.prepend(node("b", "s12-selected-label", t("Picked")));
    if (!picked) badge?.remove();
    const select = el.querySelector(".s12-stack-select");
    if (select) {
      const { last } = lineAt(view.source.index, n);
      let x = n + 1;
      while (x <= last && view.selected.has(x)) x++;
      select.setAttribute("aria-pressed", String(x > last));
    }
  }
  function measured(nodes, start) {
    for (let k = 0; k < nodes.length; k++) {
      const i = start + k, h = nodes[k].offsetHeight;
      if (!h) continue;
      const diff = h - (heights[i] || 35);
      heights[i] = h;
      for (let j = i + 1; j < tree.length; j += j & -j) tree[j] += diff;
    }
    measure();
    body.style.top = (offset(start) - (scale - 1) * list.scrollTop) + "px";
  }
  let painted = -1;
  function paint(force = false) {
    if (disposed || !view || !ctx.isCurrent()) return;
    header.scrollLeft = list.scrollLeft;
    const y = list.scrollTop * scale;
    const start = Math.max(0, at(y) - 6);
    if (!force && top === start) return;
    top = start;
    abort?.abort();
    abort = new AbortController();
    const { signal } = abort;
    const end = Math.min(
      view.rows.length,
      start + Math.max(36, Math.ceil(list.clientHeight / 20) + 14),
    );
    const numbers = view.rows.slice(start, end);
    const oldFocus = focusLine ?? document.activeElement?.closest(".s12-row")?.dataset.line;
    const oldClass = document.activeElement?.className;
    readRows(view.source, numbers, signal).then((texts) => {
      if (signal.aborted || !ctx.isCurrent()) return;
      const nodes = texts.map((text, k) => row(start + k, text));
      body.replaceChildren(...nodes);
      painted = start;
      measured(nodes, start);
      if (oldFocus && (focusLine || document.activeElement === document.body)) {
        const active = nodes.find((el) => el.dataset.line === String(oldFocus));
        (active?.getElementsByClassName(oldClass)[0] ?? active?.firstElementChild)?.focus({
          preventScroll: true,
        });
      }
      focusLine = null;
      if (view.reveal) {
        const mark = body.querySelector(".s12-active");
        if (mark) {
          mark.scrollIntoView?.({ block: "nearest", inline: "center" });
          view.reveal = false;
        }
      }
    }).catch(() => {
      if (!signal.aborted) actions.fail();
    });
  }
  function jump(n, focus = false) {
    const i = view.rows.indexOf(n);
    if (i < 0) return;
    if (focus) focusLine = n;
    list.scrollTop = offset(i) / scale;
    paint(true);
  }
  function reset() {
    painted = -1;
    tree = new Float64Array(view.rows.length + 1);
    heights = new Uint32Array(view.rows.length);
    measure();
    paint(true);
  }
  list.addEventListener("scroll", () => paint());
  let observedWidth = list.clientWidth;
  const observer = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => {
      if (!view || !ctx.isCurrent()) return;
      if (!list.clientWidth || list.clientWidth === observedWidth) {
        if (
          view.rows.length > body.children.length &&
          body.children.length < Math.ceil(list.clientHeight / 20) + 14
        ) paint(true);
        return;
      }
      observedWidth = list.clientWidth;
      if (view.current && body.querySelector(".s12-active")) view.reveal = true;
      reset();
    })
    : null;
  observer?.observe(list);
  return {
    show(next, n, selectionOnly) {
      const same = view?.rows === next.rows && view.wrap === next.wrap;
      view = next;
      if (selectionOnly && same && painted >= 0) {
        for (const el of body.children) syncPick(el);
        measured(body.children, painted);
        return;
      }
      list.classList.toggle("s12-wrapped", view.wrap);
      list.classList.toggle("s12-plain", view.plain);
      if (!same) reset();
      else if (!n && (painted !== top || !body.children.length)) paint(true);
      if (n) jump(n);
    },
    clear() {
      pages.clear();
      abort?.abort();
      view = tree = heights = null;
      body.replaceChildren();
      space.style.height = "";
      top = painted = -1;
    },
    stop() {
      if (painted !== top) top = -1;
      abort?.abort();
    },
    dispose() {
      disposed = true;
      abort?.abort();
      observer?.disconnect();
      view = null;
    },
  };
}
