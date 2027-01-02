// SPDX-License-Identifier: GPL-3.0-or-later
// 按需注入。文档只提供文字和位置，标记只画在工具箱的封闭面板内。
(function () {
  "use strict";
  if (globalThis.BrowserToolboxPageHighlight) return;

  const mounted = new WeakSet();
  const colors = [
    "#ffcb41",
    "#53d8bb",
    "#ff8fa3",
    "#70bcff",
    "#bfa2ff",
    "#b5da56",
    "#ff9951",
    "#ee90e3",
  ];
  const limits = {
    input: 4096,
    word: 128,
    nodes: 40000,
    depth: 96,
    text: 1024 * 1024,
    hits: 1000,
    ms: 4000,
  };
  const separator = /[,，、;；\r\n]+/u;
  const protectedArea = [
    "script",
    "style",
    "template",
    "noscript",
    "iframe",
    "frame",
    "object",
    "embed",
    "canvas",
    "svg",
    "math",
    "audio",
    "video",
    "input",
    "textarea",
    "select",
    "option",
    "datalist",
    "button",
    "dialog",
    "[hidden]",
    "[inert]",
    "[aria-hidden=true i]",
    "[aria-modal=true i]",
    "[contenteditable]:not([contenteditable=false i])",
    "[role=textbox i]",
    "[role=searchbox i]",
    "[role=dialog i]",
    "[role=combobox i]",
    "[data-browser-toolbox-ui]",
    ".vimium-reset",
    ".monaco-editor",
    ".CodeMirror",
    ".cm-editor",
    ".cm-content",
    ".ace_editor",
  ].join(",");
  const block = /^(?:block|flow-root|flex|grid|list-item|table(?:-.+)?)(?: |$)/;
  const styles = `
    .bt-highlight { grid-template-columns:minmax(0,1fr); }
    .bt-highlight label { font-weight:600; }
    #bt-highlight-hint { margin:2px 0 0; }
    #bt-highlight-input { display:block; width:100%; border:0; height:54px; min-height:50px; max-height:32vh; }
    .bt-highlight-actions { gap:6px; }
    .bt-highlight-actions button { padding:5px 8px; overflow-wrap:anywhere; }
    .bt-highlight-actions .row { gap:6px; }
    .bt-highlight-actions .row:last-child { margin-inline-start:auto; }
    #bt-highlight-status:empty, #bt-highlight-terms:empty { display:none; }
    #bt-highlight-status { font-variant-numeric:tabular-nums; }
    #bt-highlight-status:is([data-state=error],[data-state=changed]) { color:var(--bt-danger); }
    #bt-highlight-terms { gap:6px; }
    .bt-highlight-term { display:inline-flex; align-items:center; gap:6px; padding:4px 7px;
      max-width:100%; text-align:start; background:var(--bt-surface-subtle); }
    .bt-highlight-term bdi { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .bt-highlight-term[aria-current=true] { background:var(--bt-accent-soft);
      border-color:var(--bt-accent); box-shadow:inset 0 0 0 1px var(--bt-accent); }
    .bt-highlight-number { flex:none; background:var(--ink); color:#162134; font-size:11px;
      font-weight:700; border-radius:4px; text-align:center; min-width:17px; line-height:17px; }
    .bt-highlight-count { font-size:12px; color:var(--bt-muted); font-variant-numeric:tabular-nums; }
    #bt-highlight-layer { position:fixed; inset:0; z-index:-1; overflow:hidden;
      pointer-events:none; user-select:none; contain:strict; }
    .bt-highlight-mark { position:absolute; pointer-events:none; border-radius:2px;
      background:color-mix(in srgb, var(--ink) 36%, transparent);
      box-shadow:inset 0 -2px var(--ink); }
    .bt-highlight-mark[data-current=true] { z-index:1;
      background:color-mix(in srgb, var(--ink) 48%, transparent);
      outline:2px solid #172438; box-shadow:inset 0 -3px var(--ink), 0 0 0 3px white; }
    @media (forced-colors:active) {
      .bt-highlight-mark { border-bottom:2px solid Highlight; }
      .bt-highlight-mark[data-current=true], .bt-highlight-term[aria-current=true] {
        outline:2px solid Highlight; }
    }
    @media (max-height:540px) { .bt-shell { max-height:min(65vh, calc(100vh - 24px)); } }
  `;

  function parse(value, message) {
    const words = [];
    if (value.length > limits.input) {
      return { error: message("pageHighlightInputTooLong", { limit: limits.input }) };
    }
    for (const part of value.split(separator)) {
      const word = part.trim().replace(/\s+/gu, " ");
      if (!word) continue;
      if (Array.from(word).length > limits.word) {
        return { error: message("pageHighlightTooLong", { limit: limits.word }) };
      }
      // 正则只做 Unicode 大小写与行内空白匹配。用户输入中的元字符按字面量查找。
      if (words.some((item) => item.exact.test(word))) continue;
      if (words.length === colors.length) {
        return { error: message("pageHighlightTooMany", { limit: colors.length }) };
      }
      const literal = word.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+");
      words.push({
        word,
        exact: new RegExp("^" + literal + "$", "iu"),
        pattern: new RegExp(literal, "giu"),
      });
    }
    return { words };
  }

  function excluded(element, style) {
    if (
      element.isContentEditable || element.matches(protectedArea) ||
      style.display === "none" || style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.contentVisibility === "hidden" || style.opacity === "0" ||
      style.webkitTextSecurity && style.webkitTextSecurity !== "none"
    ) return true;
    // 收起的内容有时仍能取得文字矩形，在读取文本前跳过零尺寸裁剪区。
    const clipX = /^(hidden|clip)$/.test(style.overflowX || style.overflow);
    const clipY = /^(hidden|clip)$/.test(style.overflowY || style.overflow);
    if (style.display !== "contents" && (clipX || clipY)) {
      const rect = element.getBoundingClientRect();
      if (clipX && !rect.width || clipY && !rect.height) return true;
    }
    return false;
  }

  // 两端同在一个偏移时，起点属于下一节点，终点属于上一节点。偏移和 Range 均用 UTF-16。
  function point(parts, offset, end) {
    let low = 0, high = parts.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (parts[mid].end <= offset - Number(end)) low = mid + 1;
      else high = mid;
    }
    const part = parts[low];
    return [part.node, offset - part.start];
  }

  function* matchSlice(doc, parts, text, words, hits, start, until, resume) {
    // 每个词只保留下一次命中。按文档顺序合并，允许不同词覆盖同一片文字。
    const cursors = words.map(({ pattern }, index) => {
      pattern.lastIndex = Math.max(0, resume[index] - start);
      return pattern.exec(text);
    });
    let checked = 0;
    while (true) {
      let index = -1;
      for (let i = 0; i < cursors.length; i++) {
        if (cursors[i] && (index < 0 || cursors[i].index < cursors[index].index)) index = i;
      }
      if (index < 0 || start + cursors[index].index >= until) return false;
      const match = cursors[index];
      const from = start + match.index;
      resume[index] = from + match[0].length;
      const range = doc.createRange();
      range.setStart(...point(parts, from, false));
      range.setEnd(...point(parts, resume[index], true));
      if (firstRect(range)) {
        if (hits.length === limits.hits) return true;
        hits.push({ range, index });
      }
      cursors[index] = words[index].pattern.exec(text);
      if (++checked % 16 === 0) yield;
    }
  }

  function* matchBlock(doc, parts, text, words, hits) {
    // 单个段落也可能有上百万字符。向后多读一个词的长度，避免截断跨片短语。
    // 空白可折叠，故只数非空白字符。每个词从上次命中末尾继续，不重复计算重叠区。
    const resume = words.map(() => 0);
    const tail = /(?:\s*\S){1,128}/uy;
    const space = /\s*/y;
    let start = 0;
    while (start < text.length) {
      let until = Math.min(text.length, start + 16384);
      const code = text.charCodeAt(until);
      if (code >= 0xdc00 && code <= 0xdfff) until++;
      tail.lastIndex = until;
      const end = until < text.length && tail.test(text) ? tail.lastIndex : until;
      const slice = text.slice(start, end);
      if (yield* matchSlice(doc, parts, slice, words, hits, start, until, resume)) return true;
      if (until >= text.length) break;
      space.lastIndex = until;
      space.test(text);
      start = space.lastIndex;
      yield;
    }
    return false;
  }

  function* scan(doc, host, words, hits) {
    const view = doc.defaultView;
    const html = doc.documentElement;
    if (!doc.body || doc.designMode === "on" || excluded(html, view.getComputedStyle(html))) {
      return false;
    }
    let visited = 0, size = 0, length = 0;
    let parts = [], chunks = [];
    function* flush() {
      const full = parts.length && (yield* matchBlock(doc, parts, chunks.join(""), words, hits));
      parts = [];
      chunks = [];
      length = 0;
      return Boolean(full);
    }

    // 逐个取兄弟节点，不展开整棵树。段落、遮蔽区域和编辑器都切断行内匹配。
    const stack = [{ next: doc.body, single: true }];
    while (stack.length) {
      const frame = stack.at(-1);
      const node = frame.next;
      if (!node) {
        stack.pop();
        if (frame.boundary && (yield* flush())) return true;
        continue;
      }
      if (++visited > limits.nodes || stack.length > limits.depth) {
        yield* flush();
        return true;
      }
      if (visited % 16 === 0) yield;
      frame.next = frame.single ? null : node.nextSibling;
      if (frame.folded) {
        if (node.nodeName !== "SUMMARY") continue;
        frame.next = null;
      }
      if (node.nodeType === 3 && node.length) {
        const count = Math.min(limits.text - size, node.length);
        if (count > 0) {
          parts.push({ node, start: length, end: length + count });
          chunks.push(node.substringData(0, count));
          size += count;
          length += count;
        }
        if (count < node.length) {
          yield* flush();
          return true;
        }
        continue;
      }
      if (node.nodeType !== 1) continue;
      const style = view.getComputedStyle(node);
      if (
        node === host || excluded(node, style) || node.shadowRoot || node.openOrClosedShadowRoot ||
        globalThis.chrome?.dom?.openOrClosedShadowRoot?.(node)
      ) {
        if (yield* flush()) return true;
        continue;
      }
      if (node.nodeName === "BR") {
        chunks.push("\n");
        length++;
        continue;
      }
      const boundary = block.test(style.display) || node.nodeName === "HR";
      if (boundary && (yield* flush())) return true;
      stack.push({
        next: node.firstChild,
        boundary,
        folded: node.nodeName === "DETAILS" && !node.hasAttribute("open"),
      });
    }
    return yield* flush();
  }

  function firstRect(range) {
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 && rect.height > 0) return rect;
    }
    return null;
  }

  function intersects(a, b) {
    return a.top + a.height > b.top && a.top < b.bottom &&
      a.left + a.width > b.left && a.left < b.right;
  }

  function scrollAxis(start, end, low, high) {
    return start < low || end > high
      ? start - low - Math.max(0, (high - low - (end - start)) / 2)
      : 0;
  }

  // 只在用户主动定位时滚动。重绘不能把用户滚走的文字再拉回视口。
  function reveal(range, view) {
    const doc = view.document;
    let rect = firstRect(range);
    if (!rect) return;
    for (
      let el = range.startContainer.parentElement;
      el && el !== doc.documentElement;
      el = el.parentElement
    ) {
      if (el === doc.scrollingElement) continue;
      const style = view.getComputedStyle(el);
      const scrollX = /^(auto|scroll|overlay)$/.test(style.overflowX || style.overflow);
      const scrollY = /^(auto|scroll|overlay)$/.test(style.overflowY || style.overflow);
      if (!scrollX && !scrollY) continue;
      const box = el.getBoundingClientRect();
      const left = scrollX ? scrollAxis(rect.left, rect.right, box.left, box.right) : 0;
      const top = scrollY ? scrollAxis(rect.top, rect.bottom, box.top, box.bottom) : 0;
      if (left || top) {
        el.scrollBy({ left, top, behavior: "instant" });
        rect = firstRect(range);
        if (!rect) return;
      }
    }
    const left = scrollAxis(rect.left, rect.right, 0, view.innerWidth);
    const top = scrollAxis(rect.top, rect.bottom, 0, view.innerHeight);
    if (left || top) view.scrollBy({ left, top, behavior: "instant" });
  }

  // 只比较经过视口和滚动容器裁剪的当前标记。两边都遮挡时保持原位，避免逐帧跳动。
  function avoidCover(host, dock, boxes) {
    if (boxes[0]?.hit !== 0) return false;
    const overlaps = (panel) => {
      for (const box of boxes) {
        if (box.hit !== 0) break;
        if (intersects(box, panel)) return true;
      }
      return false;
    };
    const panel = host.getBoundingClientRect();
    if (!overlaps(panel)) return true;
    const doc = host.ownerDocument;
    const height = doc.documentElement.clientHeight || doc.defaultView.innerHeight;
    const top = dock.textContent ? 12 : height - 12 - panel.height;
    if (overlaps({ left: panel.left, right: panel.right, top, bottom: top + panel.height })) {
      return false;
    }
    dock.textContent = dock.textContent ? "" : ":host { inset:auto 12px 12px auto !important; }";
    return !overlaps(host.getBoundingClientRect());
  }

  // 叠层位于视口，需将文字矩形裁到各级滚动容器内。同一帧共用祖先的布局读数。
  function clipFor(element, viewport, view, cache) {
    if (!element || element === view.document.documentElement) return viewport;
    if (cache.has(element)) return cache.get(element);
    let clip = clipFor(element.parentElement, viewport, view, cache);
    const style = view.getComputedStyle(element);
    const cropX = /^(auto|scroll|overlay|hidden|clip)$/.test(style.overflowX || style.overflow);
    const cropY = /^(auto|scroll|overlay|hidden|clip)$/.test(style.overflowY || style.overflow);
    if (excluded(element, style)) clip = null;
    if (clip && (cropX || cropY) && element !== view.document.scrollingElement) {
      const box = element.getBoundingClientRect();
      clip = {
        left: cropX ? Math.max(clip.left, box.left) : clip.left,
        right: cropX ? Math.min(clip.right, box.right) : clip.right,
        top: cropY ? Math.max(clip.top, box.top) : clip.top,
        bottom: cropY ? Math.min(clip.bottom, box.bottom) : clip.bottom,
      };
    }
    cache.set(element, clip);
    return clip;
  }

  // 普通文本随文档移动，独立滚动区、固定区和粘滞区则有各自的坐标原点。
  function scrollAnchor(element, view, anchors) {
    if (!element || element === view.document.documentElement) return view;
    if (anchors.has(element)) return anchors.get(element);
    const style = view.getComputedStyle(element);
    const scrollable = /^(auto|scroll|overlay|hidden)$/;
    const local = style.position === "fixed" || style.position === "sticky" ||
      element !== view.document.scrollingElement &&
        (scrollable.test(style.overflowX || style.overflow) ||
          scrollable.test(style.overflowY || style.overflow));
    const anchor = local ? element : scrollAnchor(element.parentElement, view, anchors);
    anchors.set(element, anchor);
    return anchor;
  }

  // 只缓存单个文本节点的屏外单矩形。滚动时每个原点只量一次，可能入屏就实测。
  // 当前命中、跨节点和跨行命中始终实测，重排时整批丢弃旧坐标。
  function frameRects(view, viewport, offscreen) {
    const anchors = new Map();
    const origins = new Map([[view, { x: -view.scrollX, y: -view.scrollY }]]);
    function origin(anchor) {
      if (!origins.has(anchor)) {
        const { left, top } = anchor.getBoundingClientRect();
        origins.set(anchor, { x: left - anchor.scrollLeft, y: top - anchor.scrollTop });
      }
      return origins.get(anchor);
    }
    return (range) => {
      const saved = offscreen.get(range);
      if (saved) {
        const { x, y } = origin(saved.anchor);
        if (
          saved.right + x <= 0 || saved.bottom + y <= 0 ||
          saved.left + x >= viewport.right || saved.top + y >= viewport.bottom
        ) return null;
      }
      const rects = range.getClientRects();
      if (
        rects.length === 1 && range.startContainer === range.endContainer &&
        !intersects(rects[0], viewport)
      ) {
        const anchor = scrollAnchor(range.startContainer.parentElement, view, anchors);
        const { x, y } = origin(anchor);
        const { left, top, right, bottom } = rects[0];
        offscreen.set(range, {
          anchor,
          left: left - x,
          top: top - y,
          right: right - x,
          bottom: bottom - y,
        });
        return null;
      }
      if (saved) offscreen.delete(range);
      return rects;
    };
  }

  function paint(layer, hits, current, host, dock, offscreen) {
    const doc = layer.ownerDocument;
    const view = doc.defaultView;
    const viewport = { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
    const rectsFor = frameRects(view, viewport, offscreen);
    const cache = new Map();
    const boxes = [];
    // 优先绘制当前处，避免长文本折行过多时挤掉定位标记。
    for (let i = 0; i < hits.length && boxes.length < 2000; i++) {
      const { range, index } = hits[(current + i) % hits.length];
      const rects = i === 0 ? range.getClientRects() : rectsFor(range);
      if (!rects) continue;
      for (const rect of rects) {
        if (boxes.length >= 2000) break;
        if (!intersects(rect, viewport)) continue;
        const clip = clipFor(range.startContainer.parentElement, viewport, view, cache);
        if (!clip) break;
        const left = Math.max(rect.left, clip.left), top = Math.max(rect.top, clip.top);
        const width = Math.min(rect.right, clip.right) - left;
        const height = Math.min(rect.bottom, clip.bottom) - top;
        if (width <= 0 || height <= 0) continue;
        // 同一个 Range 可能同时返回行内元素和它的文字矩形。
        const last = boxes.at(-1);
        if (
          last?.hit === i && last.left === left && last.top === top &&
          last.width === width && last.height === height
        ) continue;
        boxes.push({ hit: i, index, left, top, width, height });
      }
    }
    const visible = avoidCover(host, dock, boxes);
    // 所有布局读取结束后再写标记样式。滚动时复用屏内矩形，只增删数量差额。
    const fragment = doc.createDocumentFragment();
    let existing = layer.firstElementChild;
    for (const box of boxes) {
      const mark = existing || doc.createElement("span");
      if (existing) existing = existing.nextElementSibling;
      else {
        mark.className = "bt-highlight-mark";
        fragment.append(mark);
      }
      if (mark.dataset.index !== String(box.index)) {
        mark.dataset.index = String(box.index);
        mark.style.setProperty("--ink", colors[box.index]);
      }
      if (box.hit === 0) {
        if (!mark.dataset.current) mark.dataset.current = "true";
      } else if (mark.dataset.current) delete mark.dataset.current;
      for (const key of ["left", "top", "width", "height"]) {
        const value = box[key] + "px";
        if (mark.style[key] !== value) mark.style[key] = value;
      }
    }
    while (existing) {
      const next = existing.nextElementSibling;
      existing.remove();
      existing = next;
    }
    if (fragment.firstChild) layer.append(fragment);
    return visible;
  }

  function open(
    { host, root, message, signal, close, editorFactory = globalThis.BrowserToolboxHighlightInput },
  ) {
    if (signal.aborted || mounted.has(root)) return;
    const doc = root.ownerDocument;
    const view = doc.defaultView;
    function element(tag, id, text) {
      const node = doc.createElement(tag);
      if (id) node.id = "bt-highlight-" + id;
      if (text) node.textContent = text;
      return node;
    }
    function button(id, key) {
      const node = element("button", id, message(key));
      node.type = "button";
      return node;
    }
    const style = element("style", null, styles);
    const dock = element("style");
    const layer = element("div", "layer");
    layer.setAttribute("aria-hidden", "true");
    const panel = element("div");
    panel.className = "stack bt-highlight";
    const intro = element("div");
    const input = element("textarea", "input");
    input.rows = 2;
    input.maxLength = limits.input + 1;
    input.autocomplete = "off";
    input.autocapitalize = "off";
    input.spellcheck = false;
    input.dir = "auto";
    const label = element("label", null, message("pageHighlightKeywords"));
    label.htmlFor = input.id;
    const hint = element("p", "hint", message("pageHighlightHint", { limit: colors.length }));
    hint.className = "muted";
    input.setAttribute("aria-describedby", hint.id);
    // input 只在内存中保留搜索状态。真正的编辑区域位于获授权的扩展文档。
    const editor = editorFactory.create({ input, label, hint, close, signal });
    intro.append(label, hint);
    const actions = element("div");
    actions.className = "row bt-highlight-actions";
    const tools = element("div");
    const navigation = element("div");
    tools.className = navigation.className = "row";
    const apply = button("apply", "pageHighlightApply");
    const applyLabel = apply.textContent;
    const refreshLabel = message("pageHighlightRefreshApply");
    apply.className = "primary";
    const clear = button("clear", "pageHighlightClear");
    const previous = button("prev", "pageHighlightPrevious");
    const next = button("next", "pageHighlightNext");
    tools.append(apply, clear);
    navigation.append(previous, next);
    actions.append(tools, navigation);
    const status = element("p", "status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-atomic", "true");
    const terms = element("div", "terms");
    terms.className = "row";
    panel.append(intro, editor.node, actions, status, terms);
    root.append(style, dock, panel, layer);
    mounted.add(root);

    const hits = [];
    const offscreen = new Map();
    let current = -1, partial = false;
    let observer, resize, timer, frame, session;
    function report(state, text = "") {
      // 失效时复用父面板的可信按钮，保留焦点。编辑或重新查找后恢复原标签。
      if (state === "changed") apply.textContent = refreshLabel;
      else if (status.dataset.state === "changed") apply.textContent = applyLabel;
      status.dataset.state = state;
      status.dataset.current = String(current + 1);
      status.dataset.total = String(hits.length);
      status.textContent = text;
    }

    // 编辑、清空、重新查找和关闭走同一条退出路径，撤销切片、重绘和所有原文引用。
    function reset() {
      session?.abort();
      observer?.disconnect();
      resize?.disconnect();
      if (timer != null) view.clearTimeout(timer);
      if (frame != null) view.cancelAnimationFrame(frame);
      observer = null;
      resize = null;
      session = null;
      timer = null;
      frame = null;
      current = -1;
      partial = false;
      hits.length = 0;
      offscreen.clear();
      dock.textContent = "";
      terms.replaceChildren();
      layer.replaceChildren();
      previous.disabled = next.disabled = true;
      apply.disabled = !input.value.split(separator).some((part) => part.trim());
      clear.disabled = !input.value;
      input.removeAttribute("aria-invalid");
      editor.invalid(false);
      report("idle");
    }

    function failed() {
      reset();
      report("error", message("pageHighlightFailed"));
    }

    function showTerms(words) {
      const counts = words.map(() => 0);
      for (const { index } of hits) counts[index]++;
      words.forEach(({ word }, index) => {
        const term = element("button");
        term.type = "button";
        term.className = "bt-highlight-term";
        term.dataset.index = String(index);
        term.dataset.count = String(counts[index]);
        term.style.setProperty("--ink", colors[index]);
        const number = element("span", null, String(index + 1));
        number.className = "bt-highlight-number";
        number.setAttribute("aria-hidden", "true");
        const count = element("span", null, String(counts[index]));
        count.className = "bt-highlight-count";
        term.append(number, element("bdi", null, word), count);
        term.disabled = !counts[index];
        term.title = word;
        if (!term.disabled) {
          term.setAttribute(
            "aria-label",
            message("pageHighlightJump", { word, count: counts[index] }),
          );
        }
        terms.append(term);
      });
    }

    function locate(offset, filter = null) {
      if (!hits.length || !session || signal.aborted) return;
      const total = hits.length;
      for (let step = 1; step <= total; step++) {
        const index = (current + offset * step + total) % total;
        if (filter !== null && filter !== hits[index].index) continue;
        current = index;
        break;
      }
      try {
        for (const term of terms.children) {
          if (Number(term.dataset.index) === hits[current].index) {
            term.setAttribute("aria-current", "true");
          } else term.removeAttribute("aria-current");
        }
        offscreen.delete(hits[current].range);
        reveal(hits[current].range, view);
        render();
      } catch (_) {
        failed();
      }
    }

    function render() {
      const visible = paint(layer, hits, current, host, dock, offscreen);
      const parts = [
        message("pageHighlightPosition", { current: current + 1, total: hits.length }),
      ];
      if (!visible) parts.push(message("pageHighlightUnavailable"));
      if (partial) parts.push(message("pageHighlightPartial"));
      const text = parts.join(" ");
      // 避免连续滚动时反复触发 aria-live。
      if (status.dataset.current !== String(current + 1) || status.textContent !== text) {
        report("ready", text);
      }
    }

    function repaint() {
      if (frame != null || current < 0 || signal.aborted) return;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        if (current < 0 || signal.aborted) return;
        try {
          render();
        } catch (_) {
          failed();
        }
      });
    }

    function relayout() {
      offscreen.clear();
      repaint();
    }

    // 只忽略单纯改色。比较前后其余声明，避免漏掉同一批中改变位置或可见性的操作。
    function layoutStyle(value) {
      return (value || "").split(";")
        .map((part) => part.trim().replace(/^([\w-]+)\s*:\s*/, "$1:"))
        .filter((part) => part && !/^(?:color|background-color|border-color):/i.test(part))
        .join(";");
    }

    // Range 会随 DOM 修改漂移。原文已变时撤下结果，不把旧位置用于新内容。
    function changed(records) {
      if (signal.aborted || !session) return;
      const changes = records.filter((record) =>
        record.target !== host && record.attributeName !== "style" &&
        record.attributeName !== "class"
      );
      if (
        changes.length &&
        (current < 0 || changes.length > 128 ||
          hits.some(({ range }) =>
            range.collapsed || !range.startContainer.isConnected ||
            changes.some(({ type, target }) =>
              type === "childList"
                ? range.commonAncestorContainer.contains(target)
                : range.intersectsNode(target)
            )
          ))
      ) {
        reset();
        report("changed", message("pageHighlightChanged"));
      } else if (
        changes.length ||
        records.some(({ target, attributeName, oldValue }) =>
          target !== host && (attributeName !== "style" ||
            layoutStyle(oldValue) !== layoutStyle(target.getAttribute("style")))
        )
      ) relayout();
    }

    function search() {
      reset();
      const { words, error } = parse(input.value, message);
      if (error) {
        input.setAttribute("aria-invalid", "true");
        editor.invalid(true);
        report("error", error);
        return;
      }
      if (!words.length) return;
      report("scanning", message("pageHighlightScanning"));
      session = new view.AbortController();
      const options = { signal: session.signal };
      observer = new view.MutationObserver(changed);
      observer.observe(doc.documentElement, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: [
          "contenteditable",
          "hidden",
          "inert",
          "aria-hidden",
          "aria-modal",
          "role",
          "open",
          "style",
          "class",
        ],
      });
      const iterator = scan(doc, host, words, hits);
      const start = view.performance.now();
      function pump() {
        if (signal.aborted || options.signal.aborted) return;
        try {
          const slice = view.performance.now();
          let result;
          do {
            result = iterator.next();
          } while (!result.done && view.performance.now() - slice < 7);
          if (!result.done && view.performance.now() - start < limits.ms) {
            timer = view.setTimeout(pump, 0);
            return;
          }
          partial = !result.done || result.value;
          showTerms(words);
          if (!hits.length) {
            observer.disconnect();
            report(
              "empty",
              partial ? message("pageHighlightPartial") : message("pageHighlightNotFound"),
            );
            return;
          }
          previous.disabled = next.disabled = false;
          view.addEventListener("scroll", repaint, { ...options, capture: true, passive: true });
          view.addEventListener("resize", relayout, options);
          doc.fonts?.addEventListener("loadingdone", relayout, options);
          if (view.ResizeObserver) {
            resize = new view.ResizeObserver((entries) => {
              if (entries.some(({ target }) => target !== host)) relayout();
              else repaint();
            });
            resize.observe(doc.body);
            resize.observe(host);
          }
          locate(1);
        } catch (_) {
          failed();
        }
      }
      pump();
    }

    panel.addEventListener("click", (event) => {
      if (!event.isTrusted || signal.aborted) return;
      const target = event.target.closest("button");
      if (!target || target.disabled) return;
      if (target === apply) search();
      else if (target === clear) {
        input.value = "";
        editor.clear();
        reset();
        editor.focus();
      } else if (target === previous) locate(-1);
      else if (target === next) locate(1);
      else if (target.parentElement === terms) locate(1, Number(target.dataset.index));
    }, { signal });
    input.addEventListener("input", reset, { signal });
    signal.addEventListener("abort", () => {
      input.value = "";
      reset();
      mounted.delete(root);
      for (const node of [style, dock, panel, layer]) node.remove();
    }, { once: true });
    reset();
    return editor.connect();
  }

  globalThis.BrowserToolboxPageHighlight = Object.freeze({ open });
})();
