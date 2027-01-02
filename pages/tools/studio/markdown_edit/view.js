// SPDX-License-Identifier: GPL-3.0-or-later
import { renderEditedMarkdown } from "../../markdown/editor_preview.js";
import { safeHref } from "../../markdown/serialize.js";
import { LIMITS } from "../shared/limits.js";
import { highlight } from "../code_format/highlight.js";
import { interpolate } from "./edit.js";

function color(node, text, language, budget) {
  if (text.length > 32768 || budget.left < 4 || !language) return false;
  const tokens = highlight(text, language.toLowerCase());
  if (tokens.length * 2 > budget.left || tokens.map((token) => token.text).join("") !== text) {
    return false;
  }
  const fragment = node.ownerDocument.createDocumentFragment();
  for (const token of tokens) {
    const span = node.ownerDocument.createElement("span");
    const sort = /^(?:mysql|sql)$/i.test(language) && /^(?:asc|desc)$/i.test(token.text) &&
      ["plain", "class"].includes(token.type);
    span.className = "s01-" + (sort ? "keyword" : token.type);
    span.textContent = token.text;
    fragment.append(span);
  }
  budget.left -= tokens.length * 2;
  node.replaceChildren(fragment);
  return true;
}

// 保留已经可见的视口，越界时只移动到有内边距的一侧。
export function columnScroll(left, width, total, x, before, after) {
  const margin = Math.min(after + 1, width / 2);
  const next = x < left + before
    ? Math.floor(x - before)
    : x > left + width - margin
    ? Math.ceil(x + margin - width)
    : left;
  return Math.max(0, Math.min(total - width, next));
}

export function renderer(ctx, { source, preview, doc, mirror, gutter, board }, label) {
  const editor = { safeHref };
  let sync = true, frame = 0, driver = null, ignore = null, points = null;
  const win = source.ownerDocument.defaultView;
  function metrics() {
    const style = win.getComputedStyle(source);
    return { height: parseFloat(style.lineHeight) || 22, pad: parseFloat(style.paddingTop) || 12 };
  }
  function revealColumn(from, next, position) {
    const width = source.clientWidth, total = source.scrollWidth;
    if (!width || total <= width) return;
    const style = win.getComputedStyle(source);
    const before = parseFloat(style.paddingLeft), after = parseFloat(style.paddingRight);
    // 镜像与源码框共用字体、制表位与空白规则。按整行排版后用 UTF-16
    // 偏移折叠范围，避免把汉字、组合字符或表情当作固定列宽。
    const row = ctx.node("div", "", source.value.slice(from, next == null ? undefined : next - 1));
    row.style.cssText = "position:absolute;left:0;top:0;visibility:hidden;unicode-bidi:plaintext";
    mirror.append(row);
    try {
      let x = before;
      if (row.firstChild) {
        const range = source.ownerDocument.createRange();
        range.setStart(row.firstChild, position - from);
        range.collapse(true);
        x += range.getBoundingClientRect().left - row.getBoundingClientRect().left;
      }
      source.scrollLeft = columnScroll(source.scrollLeft, width, total, x, before, after);
    } finally {
      row.remove();
    }
  }
  // 只复用上帧可见且源码、语言一致的着色结果，滚出视口即释放。
  let visibleCode = new Map();
  function paint(index, line, inserted) {
    const nextCode = new Map();
    const { height, pad } = metrics();
    const { scrollTop, scrollLeft, clientHeight } = source;
    const first = Math.max(0, Math.floor(scrollTop / height) - 1);
    const last = Math.min(
      index.lines,
      first + Math.ceil((clientHeight || 900) / height) + 4,
    );
    const top = pad + first * height - scrollTop;
    const numbers = ctx.node("div"), rows = ctx.node("div");
    numbers.style.transform = rows.style.transform = "translateY(" + top + "px)";
    const budget = { left: 3000 };
    const text = source.value;
    let plain = false;
    for (let n = first; n < last; n++) {
      const from = index.starts[n],
        to = n + 1 === index.lines ? text.length : index.starts[n + 1] - 1;
      const number = ctx.node("div", "", n + 1);
      const added = inserted && n + 1 >= inserted.first && n + 1 <= inserted.last;
      const row = ctx.node("div");
      if (added || !inserted && n + 1 === line) {
        row.className = number.className = added ? "s01-added" : "s01-active";
      }
      if (to - from > 4096) plain = true;
      else {
        const content = text.slice(from, to);
        let span = ctx.node("span", "", content);
        if (/^#{1,6} /.test(content)) span.className = "s01-heading";
        else if (/^(?:>|```|~~~)/.test(content)) span.className = "s01-muted";
        else if (/^[-*+] \[[xX]\] /.test(content)) {
          span.replaceChildren(ctx.node("b", "s01-checked", content.slice(0, 5)), content.slice(5));
        } else if (editor.cache?.lines[n] === content) {
          const lang = languages.get(n);
          if (lang) {
            const cached = visibleCode.get(n);
            if (cached?.lang === lang && cached.content === content && cached.cost <= budget.left) {
              budget.left -= cached.cost;
              nextCode.set(n, cached);
              span = cached.span;
            } else if (!doc.inert) {
              const before = budget.left;
              if (color(span, content, lang, budget)) {
                nextCode.set(n, { content, lang, span, cost: before - budget.left });
              }
            }
          }
        }
        span.style.transform = "translateX(" + (-scrollLeft) + "px)";
        row.append(span);
      }
      numbers.append(number);
      rows.append(row);
    }
    visibleCode = nextCode;
    gutter.replaceChildren(numbers);
    mirror.replaceChildren(rows);
    board.classList.toggle("s01-plain", plain);
  }
  const languages = new Map();
  function render(text, activeTask) {
    languages.clear();
    points = null;
    // 在创建行数组前拒绝密集换行。整个文稿始终由源码框持有。
    const result = renderEditedMarkdown(doc, text, { editor, t: ctx.t });
    if (!result.ok) return "PreviewLimit";
    const budget = { left: LIMITS.previewNodes - editor.cache.nodes };
    let plain = false;
    for (const pre of doc.querySelectorAll("pre")) {
      const language = pre.dataset.language;
      const section = pre.closest("section");
      if (
        language && section &&
        (section.firstElementChild === pre ||
          section.firstElementChild?.classList.contains("s01-block"))
      ) {
        for (let n = Number(section.dataset.start); n < Number(section.dataset.end) - 1; n++) {
          languages.set(n, language);
        }
      }
      if (pre.parentElement.classList.contains("s01-block")) {
        budget.left -= pre.querySelectorAll("span").length * 2 + 6;
        if (pre.dataset.large) plain = true;
        continue;
      }
      const code = pre.querySelector("code"), raw = code.textContent.replace(/\n$/, "");
      code.textContent = raw;
      if (language && !color(code, raw, language, budget)) {
        plain = true;
        pre.dataset.large = "1";
      }
      const block = ctx.node("div", "s01-block");
      const head = ctx.node("div", "s01-code-head", language || label("Code"));
      const copy = ctx.button(label("Copy"), null, { small: true });
      copy.classList.add("s01-copy-code");
      head.append(copy);
      pre.replaceWith(block);
      block.append(head, pre);
      budget.left -= 6;
      if (budget.left < 0 || performance.now() > editor.cache.deadline) {
        clear();
        return "PreviewLimit";
      }
    }
    for (const previous of doc.querySelectorAll(".s01-updated")) previous.remove();
    for (const item of doc.querySelectorAll(".s01-current-task")) {
      item.classList.remove("s01-current-task");
    }
    const target = activeTask && doc.querySelector('input[data-line="' + activeTask + '"]');
    if (target) {
      target.parentNode.classList.add("s01-current-task");
      target.parentNode.append(ctx.node("span", "s01-updated", label("Updated")));
    }
    if (budget.left < 0 || performance.now() > editor.cache.deadline) {
      clear();
      return "PreviewLimit";
    }
    return plain ? "Plain" : "Updated";
  }
  function anchors() {
    const { height, pad } = metrics();
    const xmax = source.scrollHeight - source.clientHeight,
      ymax = preview.scrollHeight - preview.clientHeight;
    const result = [[0, 0]];
    if (xmax <= 0 || ymax <= 0) return result;
    const origin = preview.getBoundingClientRect().top - preview.scrollTop;
    // 保留布局坐标。设备像素比不能决定滚动步长，预先取整还会合并相邻边界。
    function add(x, y) {
      const last = result.at(-1);
      // 源码空行可能没有预览高度。保留两端，正向经过空行保持不动，
      // 反向由二分查找取同一高度的最后一个锚点，即下一段的起始行。
      if (x > last[0] && y > 0 && y >= last[1] && x < xmax && y < ymax) result.push([x, y]);
    }
    for (const block of doc.children) {
      const rect = block.getBoundingClientRect();
      add(pad + (Number(block.dataset.start) - 1) * height, rect.top - origin);
      for (const item of block.querySelectorAll("li[data-start]")) {
        add(
          pad + (Number(item.dataset.start) - 1) * height,
          item.getBoundingClientRect().top - origin,
        );
      }
      add(pad + Number(block.dataset.end) * height, rect.bottom - origin);
    }
    result.push([xmax, ymax]);
    return result;
  }
  function scroll(event) {
    const from = event.currentTarget;
    if (ignore?.node === from && Math.abs(ignore.offset - from.scrollTop) < 1) {
      ignore = null;
      return;
    }
    if (!sync || preview.hidden || source.parentNode.hidden || doc.inert || driver) return;
    driver = from;
    frame = win.requestAnimationFrame(() => {
      const to = driver === source ? preview : source;
      points ??= anchors();
      if (sync && points.length > 1 && ctx.isCurrent() && !doc.inert) {
        to.scrollTop = interpolate(points, driver.scrollTop, driver === preview);
        ignore = { node: to, offset: to.scrollTop };
      }
      driver = null;
    });
  }
  function stop() {
    if (frame) win.cancelAnimationFrame(frame);
    driver = ignore = points = null;
  }
  function clear() {
    stop();
    visibleCode.clear();
    editor.cache = null;
    languages.clear();
    doc.replaceChildren();
  }
  const observer = win.ResizeObserver && new win.ResizeObserver(() => points = null);
  for (const el of [source, preview, doc]) observer?.observe(el);
  for (const el of [source, preview]) el.addEventListener("scroll", scroll);
  return {
    render,
    paint,
    stop,
    clear,
    metrics,
    revealColumn,
    setSync(value) {
      stop();
      sync = value;
    },
    dispose() {
      observer?.disconnect();
      clear();
      for (const el of [source, preview]) el.removeEventListener("scroll", scroll);
    },
  };
}

export function splitter(ctx, handle, board, label) {
  function set(n) {
    const ratio = Math.max(20, Math.min(80, Math.round(n)));
    handle.setAttribute("aria-valuenow", String(ratio));
    board.style.setProperty("--s01-ratio", ratio + "%");
  }
  handle.tabIndex = 0;
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-label", label("Split"));
  handle.setAttribute("aria-valuemin", "20");
  handle.setAttribute("aria-valuemax", "80");
  const query = board.ownerDocument.defaultView.matchMedia?.("(width < 840px)");
  function orientation() {
    handle.setAttribute("aria-orientation", query?.matches ? "horizontal" : "vertical");
  }
  orientation();
  set(50);
  query?.addEventListener("change", orientation, { signal: ctx.signal });
  handle.onkeydown = (e) => {
    const current = Number(handle.getAttribute("aria-valuenow"));
    const next = ({
      ArrowLeft: current - 5,
      ArrowUp: current - 5,
      ArrowDown: current + 5,
      ArrowRight: current + 5,
      Home: 20,
      End: 80,
    })[e.key];
    if (typeof next === "number") {
      e.preventDefault();
      set(next);
    }
  };
  handle.onpointerdown = (e) => handle.setPointerCapture(e.pointerId);
  handle.onpointermove = (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    const rect = board.getBoundingClientRect();
    set(
      100 *
        (query?.matches
          ? (e.clientY - rect.top) / rect.height
          : (e.clientX - rect.left) / rect.width),
    );
  };
}
