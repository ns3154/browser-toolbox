// SPDX-License-Identifier: GPL-3.0-or-later
// 行号独立于可选文本。横滚只移动正文，折行通过同字号的镜像行测量。
export function editor(ctx, panel, editable, label) {
  const { node } = ctx;
  const area = node(editable ? "textarea" : "pre", editable ? "s02-source" : "s02-result");
  area.setAttribute("aria-label", label);
  area.tabIndex = 0;
  area.spellcheck = false;
  area.autocapitalize = "off";
  const gutter = node("div", "s02-gutter"), numbers = node("div", "s02-numbers");
  const overlay = editable ? node("pre", "s02-overlay") : null;
  if (overlay) {
    overlay.setAttribute("aria-hidden", "true");
    overlay.hidden = true;
    // 输入法及编辑期间让原生文本接管，不重建 textarea 或改写光标。
    const native = () => {
      overlay.hidden = true;
      area.classList.remove("s02-tinted");
      overlay.replaceChildren();
    };
    for (const event of ["compositionstart", "beforeinput", "input"]) {
      area.addEventListener(event, native);
    }
  }
  const mirror = node("div", "s02-mirror");
  gutter.setAttribute("aria-hidden", "true");
  mirror.setAttribute("aria-hidden", "true");
  gutter.append(numbers);
  panel.body.classList.add("s02-editor");
  panel.body.append(gutter, area, mirror);
  if (overlay) panel.body.append(overlay);
  let lines = 1, wrap = true, text = "", longLine = false;
  let heights = null, blocks = [], active = new Set();
  const blockSize = 64;
  // 每块始终保留全文，只有视口附近的块拆成带样式的节点。选区跨块时不替换节点。
  function styleBlock(block) {
    const fragment = document.createDocumentFragment();
    let at = block.start;
    for (const token of block.tokens) {
      const start = Math.max(block.start, token.start);
      const end = Math.min(block.end, token.end);
      if (at < start) fragment.append(text.slice(at, start));
      fragment.append(node("span", "s02-" + token.type, text.slice(start, end)));
      at = end;
    }
    if (at < block.end) fragment.append(text.slice(at, block.end));
    block.el.replaceChildren(fragment);
  }
  function tint(first, last) {
    if (!blocks.length || overlay?.hidden) return;
    const selection = !editable && document.getSelection();
    if (selection && !selection.isCollapsed && selection.containsNode(area, true)) return;
    const next = new Set();
    const start = Math.max(0, Math.floor(first / blockSize) - 1);
    const end = Math.min(blocks.length, Math.floor(last / blockSize) + 2);
    for (let i = start; i < end; i++) {
      const block = blocks[i];
      if (!block.tokens.length) continue;
      next.add(block);
      if (!active.has(block)) styleBlock(block);
    }
    for (const block of active) {
      if (!next.has(block)) block.el.textContent = text.slice(block.start, block.end);
    }
    active = next;
  }
  function scroll() {
    const top = Math.max(0, area.scrollTop);
    const height = area.clientHeight;
    let first = Math.floor(top / 26);
    if (heights) {
      let low = 0, high = lines;
      while (low + 1 < high) {
        const mid = (low + high) >>> 1;
        if (heights[mid] <= top) low = mid;
        else high = mid;
      }
      first = low;
    }
    const last = Math.min(lines, first + Math.ceil(height / 26) + 2);
    tint(first, last);
    if (overlay && !overlay.hidden) {
      overlay.style.left = area.offsetLeft + "px";
      overlay.style.width = area.clientWidth + "px";
      overlay.style.height = height + "px";
      overlay.scrollTop = top;
      overlay.scrollLeft = area.scrollLeft;
    }
    numbers.style.transform = "translateY(" + ((heights?.[first] ?? first * 26) - top) + "px)";
    let visible = "";
    for (let n = first; n < last; n++) {
      const rows = heights ? (heights[n + 1] - heights[n]) / 26 : 1;
      visible += (n + 1) + "\n".repeat(Math.min(rows, Math.ceil(height / 26) + 2));
      if (heights && heights[n + 1] > top + height + 26) break;
    }
    if (visible !== numbers.textContent) numbers.textContent = visible;
  }
  function layout() {
    wrap = wrap && lines <= 6000 && text.length <= 524288;
    panel.body.classList.toggle("s02-nowrap", !wrap);
    if (editable) area.wrap = wrap ? "soft" : "off";
    heights = null;
    if (wrap) {
      mirror.style.width = area.clientWidth + "px";
      const rows = document.createDocumentFragment();
      const items = [];
      for (const line of text.split("\n")) {
        const row = node("div", "", line || " ");
        rows.append(row);
        items.push(row);
      }
      mirror.append(rows);
      heights = [0];
      for (const row of items) heights.push(heights.at(-1) + Math.max(26, row.offsetHeight));
      mirror.replaceChildren();
    }
    scroll();
  }
  let frame;
  function schedule() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(layout);
  }
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  observer?.observe(area);
  area.addEventListener("scroll", scroll);
  return {
    area,
    setWrap(value) {
      cancelAnimationFrame(frame);
      wrap = value;
      layout();
    },
    paint(value, tokens = []) {
      text = value;
      lines = 1;
      longLine = false;
      heights = null;
      blocks = [];
      active.clear();
      const boundaries = [0];
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) !== 10) continue;
        longLine ||= i - start >= 100;
        start = i + 1;
        if (tokens.length && lines % blockSize === 0) boundaries.push(start);
        lines++;
      }
      longLine ||= text.length - start >= 100;
      gutter.style.width = Math.max(44, 18 + String(lines).length * 9) + "px";
      if (editable) {
        tokens = tokens.filter((t) => t.type === "comment");
        overlay.hidden = !tokens.length;
        area.classList.toggle("s02-tinted", !!tokens.length);
        overlay.replaceChildren();
      }
      if (!editable || tokens.length) {
        const content = document.createDocumentFragment();
        if (tokens.length && lines > 512) {
          boundaries.push(text.length);
          let j = 0;
          for (let k = 1; k < boundaries.length; k++) {
            const start = boundaries[k - 1], end = boundaries[k];
            const el = node("span", "s02-block", text.slice(start, end));
            const list = [];
            while (j < tokens.length && tokens[j].end <= start) j++;
            for (let i = j; i < tokens.length && tokens[i].start < end; i++) list.push(tokens[i]);
            blocks.push({ el, start, end, tokens: list });
            content.append(el);
          }
        } else styleBlock({ el: content, start: 0, end: text.length, tokens });
        if (editable && text.endsWith("\n")) content.append(" ");
        (overlay || area).replaceChildren(content);
        scroll();
      }
      schedule();
    },
    get longLine() {
      return longLine;
    },
    get canWrap() {
      return lines <= 6000 && text.length <= 524288;
    },
    get lines() {
      return lines;
    },
    dispose() {
      observer?.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}

export function split(ctx, left, right) {
  const divider = ctx.node("div", "s02-divider");
  divider.tabIndex = 0;
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-label", ctx.t("studio02Split"));
  divider.setAttribute("aria-orientation", "vertical");
  divider.setAttribute("aria-valuemin", "25");
  divider.setAttribute("aria-valuemax", "75");
  let ratio;
  function set(next) {
    ratio = Math.min(75, Math.max(25, Math.round(next)));
    divider.setAttribute("aria-valuenow", String(ratio));
    ctx.board.style.setProperty("--s02-width", ratio + "%");
  }
  divider.onkeydown = (e) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    set(e.key === "Home" ? 25 : e.key === "End" ? 75 : ratio + (e.key === "ArrowLeft" ? -2 : 2));
  };
  divider.onpointerdown = (e) => divider.setPointerCapture(e.pointerId);
  divider.onpointermove = (e) => {
    if (divider.hasPointerCapture(e.pointerId)) {
      const box = ctx.board.getBoundingClientRect();
      set((e.clientX - box.left) * 100 / box.width);
    }
  };
  set(44);
  ctx.board.classList.add("s02-board");
  ctx.board.append(left.element, divider, right.element);
}
