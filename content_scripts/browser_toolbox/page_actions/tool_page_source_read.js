// SPDX-License-Identifier: GPL-3.0-or-later
// 以下对象只存在于扩展隔离环境。内容不经 DOM 事件传输，也不保留图片下载目标。
(function () {
  if (globalThis.BrowserToolboxPageSourceRead) return;
  const fail = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  const skip =
    "svg,dialog,script,style,noscript,template,iframe,object,embed,canvas,video,audio,input,textarea,select,option,button,datalist,[hidden],[inert],[aria-hidden=true],[aria-modal=true],[role=dialog],[role=textbox],[role=searchbox],.vimium-reset";
  const limit = 2 * 1024 * 1024;
  const bytes = (text) => new TextEncoder().encode(text).length;
  const normalize = (value) => value.replace(/\s+/gu, " ").trim();
  const level = (el) =>
    /^H[1-6]$/.test(el.tagName)
      ? Number(el.tagName[1])
      : el.getAttribute("role") === "heading" && /^[1-6]$/.test(el.getAttribute("aria-level"))
      ? Number(el.getAttribute("aria-level"))
      : 0;
  function shown(el) {
    if (
      el.matches(skip) || el.isContentEditable || el.hasAttribute("contenteditable") &&
        el.getAttribute("contenteditable")?.toLowerCase() !== "false" ||
      /^(?:browser-toolbox|vimium)-(?:hud|ui|dialog|overlay|frame)/i.test(el.id)
    ) return false;
    const css = getComputedStyle(el);
    return css.display !== "none" && !["hidden", "collapse"].includes(css.visibility) &&
      css.opacity !== "0" && css.contentVisibility !== "hidden";
  }
  function visible(el) {
    if (!el?.isConnected || !document.body?.contains(el)) return false;
    let child;
    for (; el; child = el, el = el.parentElement) {
      if (
        !shown(el) || el.tagName === "DETAILS" && !el.open && child && child.tagName !== "SUMMARY"
      ) {
        return false;
      }
    }
    return true;
  }
  function selection() {
    const s = getSelection();
    if (!s || s.rangeCount !== 1 || s.isCollapsed) fail("SELECTION_LOST");
    const r = s.getRangeAt(0);
    const endpoints = [r.startContainer, r.endContainer];
    if (!endpoints.every((n) => visible(n.nodeType === 1 ? n : n.parentElement))) {
      fail("SELECTION_LOST");
    }
    const text = s.toString();
    if (!normalize(text)) fail("SELECTION_LOST");
    if (text.length > limit || bytes(text) > limit) fail("LIMIT_EXCEEDED");
    return {
      start: r.startContainer,
      end: r.endContainer,
      from: r.startOffset,
      to: r.endOffset,
      text,
      range: r.cloneRange(),
    };
  }
  function recheck(old) {
    if (!old) return;
    const cur = selection();
    if (["start", "end", "from", "to", "text"].some((k) => cur[k] !== old[k])) {
      fail("SELECTION_LOST");
    }
  }
  function address(raw, base = location.href) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > 16384) return "";
    try {
      const url = new URL(raw, base);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password &&
          url.href.length <= 16384
        ? url.href
        : "";
    } catch {
      return "";
    }
  }
  function within(node, r) {
    if (!r) return true;
    if (!r.intersectsNode(node)) return false;
    return node.nodeType !== 3 ||
      (node !== r.startContainer || r.startOffset < node.length) &&
        (node !== r.endContainer || r.endOffset > 0);
  }
  function slice(node, r) {
    return node.data.slice(
      r?.startContainer === node ? r.startOffset : 0,
      r?.endContainer === node ? r.endOffset : node.length,
    );
  }
  function budget() {
    let count = 0;
    const end = performance.now() + 5000;
    return (depth) => {
      if (++count > 50000 || depth > 100) fail("LIMIT_EXCEEDED");
      if (performance.now() > end) fail("TIMEOUT");
    };
  }
  function links(saved) {
    recheck(saved);
    const range = saved?.range;
    const baseURI = address(document.baseURI) || location.href;
    const data = {
      url: location.href,
      baseURI,
      title: document.title.slice(0, 4096),
      links: [],
      complete: true,
      scanned: 0,
      excluded: 0,
    };
    const visit = budget();
    let size = bytes(JSON.stringify(data));
    function walk(node, depth, link) {
      visit(depth);
      if (!within(node, range)) return;
      if (node.nodeType === 3) {
        if (link && link.text.length < 4096) {
          link.text += slice(node, range).slice(0, 4096 - link.text.length);
        }
        return;
      }
      if (node.nodeType !== 1 || !shown(node)) return;
      if (node.tagName === "IMG" && link) link.alt ||= node.alt.slice(0, 4096);
      const anchor = node.matches("a[href],area[href]");
      if (anchor) {
        if (data.scanned === 10000) fail("LIMIT_EXCEEDED");
        link = { text: "", alt: "" };
      }
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (node.tagName === "DETAILS" && !node.open && child.tagName !== "SUMMARY") continue;
        walk(child, depth + 1, link);
      }
      if (!anchor) return;
      const href = node.getAttribute("href"), url = address(href, baseURI);
      const position = ++data.scanned;
      if (!url) {
        data.excluded++;
        return;
      }
      const text = normalize(link.text) ||
        normalize(link.alt || node.getAttribute("alt")?.slice(0, 4096) || "");
      const item = { id: String(position), position, href, url, text };
      size += bytes(JSON.stringify(item)) + 1;
      if (size > 10 * 1024 * 1024 - 128) {
        data.scanned--;
        fail("LIMIT_EXCEEDED");
      }
      data.links.push(item);
    }
    try {
      walk(document.body, 0, null);
    } catch (e) {
      if (!["TIMEOUT", "LIMIT_EXCEEDED"].includes(e.code)) throw e;
      data.complete = false;
    }
    recheck(saved);
    return data;
  }
  function safe(raw) {
    const href = address(raw, document.baseURI);
    return globalThis.BrowserToolboxMarkdownContract.publicUrl(href) ? href : null;
  }
  function publicText(value, max = 256) {
    if (!value || value.length > max) return;
    let decoded = value;
    try {
      for (let i = 0; i < 2 && /%[a-f\d]{2}/i.test(decoded); i++) {
        decoded = decodeURIComponent(decoded);
      }
    } catch {
      return;
    }
    if (
      /(?:token|secret|password|passwd|authorization|api[-_ ]?key|bearer|credential|session|signature|密码|密钥|令牌|[a-z0-9_-]{32,}|[?&=@\p{Cc}\u202a-\u202e\u2066-\u2069]|:\/\/)/iu
        .test(decoded)
    ) return;
    for (const value of new URL(location.href).searchParams.values()) {
      if (value.length >= 3 && decoded.includes(value)) return;
    }
    return value;
  }
  // 所有副本都参与判重，包括隐藏的 id 和 name。一次采集只扫描一遍。
  function anchorIndex() {
    const index = new Map();
    const nodes = document.querySelectorAll("[id],a[name]");
    if (nodes.length > 50000) return index;
    for (const node of nodes) {
      for (
        const key of new Set([node.id, node.matches("a[name]") ? node.getAttribute("name") : null])
      ) {
        if (key && key.length <= 256) index.set(key, index.has(key) ? null : node);
      }
    }
    return index;
  }
  function anchorUrl(el, index = anchorIndex()) {
    if (!el || !level(el) || !visible(el) || !safe(location.href)) return;
    const candidates = [[el, el.id]];
    for (const a of el.querySelectorAll("a[name],a[id]")) {
      candidates.push([a, a.id], [a, a.getAttribute("name")]);
    }
    let prev = el.previousSibling;
    while (prev?.nodeType === 3 && !prev.data.trim()) prev = prev.previousSibling;
    if (prev?.matches?.("a[name],a[id]") && !prev.textContent.trim() && !prev.childElementCount) {
      candidates.push([prev, prev.id], [prev, prev.getAttribute("name")]);
    }
    for (const [node, key] of candidates) {
      if (
        !key || key !== key.trim() || index.get(key) !== node || !publicText(key) || !visible(node)
      ) continue;
      try {
        const url = new URL(location.href);
        const encoded = encodeURIComponent(key);
        if (encoded !== key && index.has(encoded)) continue;
        url.hash = encoded;
        if (safe(url.href)) return url.href;
      } catch { /* 无法编码的片段不能作为分享地址。 */ }
    }
  }
  function position(el, range) {
    const ref = new WeakRef(el), parent = new WeakRef(el.parentNode);
    // 不保留整棵子树的正文，尤其不能为选区取出相邻内容。
    const first = el.firstChild && new WeakRef(el.firstChild);
    const last = el.lastChild && new WeakRef(el.lastChild);
    const leaf = el.childNodes.length === 1 && el.firstChild.nodeType === 3 ? el.firstChild : null;
    const from = leaf && leaf === range?.startContainer ? range.startOffset : 0;
    const to = leaf && leaf === range?.endContainer ? range.endOffset : leaf?.length;
    const selected = !!range;
    const original = leaf && within(leaf, range) ? leaf.data.slice(from, to) : null;
    const id = el.id;
    return {
      deref() {
        const node = ref.deref();
        return node?.isConnected && node.parentNode === parent.deref() && node.id === id &&
            node.firstChild === (first?.deref() ?? null) &&
            node.lastChild === (last?.deref() ?? null) &&
            (original === null || node.firstChild?.data?.slice(from, to) === original &&
                (selected || node.firstChild.length === to))
          ? node
          : null;
      },
    };
  }
  // 保存进入阅读前的滚动容器链。优先恢复仍存活的内容锚点，布局替换时回退到旧坐标。
  function returnPoint() {
    const x = scrollX, y = scrollY;
    let first;
    for (const ratio of [1 / 3, 1 / 2, 2 / 3]) {
      const hit = document.elementFromPoint?.(innerWidth / 2, innerHeight * ratio);
      if (!visible(hit) || hit === document.body) continue;
      let blocked = false;
      for (let node = hit; node; node = node.parentElement) {
        if (["fixed", "sticky"].includes(getComputedStyle(node).position)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        first = hit;
        break;
      }
    }
    const ref = first && new WeakRef(first),
      offset = first?.getBoundingClientRect().top,
      parents = [];
    for (
      let el = first?.parentElement;
      el && el !== document.scrollingElement && el !== document.body;
      el = el.parentElement
    ) {
      if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) {
        parents.push({
          node: new WeakRef(el),
          left: el.scrollLeft,
          top: el.scrollTop,
          offset: first.getBoundingClientRect().top - el.getBoundingClientRect().top,
        });
      }
    }
    return (target) => {
      if (visible(target)) {
        target.scrollIntoView({ block: "center", behavior: "instant" });
        if (visible(target)) return { located: true };
      }
      const anchor = ref?.deref();
      const valid = visible(anchor) &&
        !["fixed", "sticky"].includes(getComputedStyle(anchor).position);
      for (const saved of parents) {
        const el = saved.node.deref();
        if (!el?.isConnected) continue;
        const top = valid && el.contains(anchor)
          ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top -
            saved.offset
          : saved.top;
        el.scrollTo({ left: saved.left, top, behavior: "instant" });
      }
      scrollTo({
        left: x,
        top: valid ? scrollY + anchor.getBoundingClientRect().top - offset : y,
        behavior: "instant",
      });
      return { located: false };
    };
  }
  const unrelated =
    "nav,aside,footer,[role=navigation],[role=complementary],[role=contentinfo],.recommendations,.related-posts";
  function clipped(el) {
    if (
      el.matches("details:not([open]),[aria-expanded=false][aria-controls],[data-truncated=true]")
    ) return true;
    const style = getComputedStyle(el);
    return (["hidden", "clip"].includes(style.overflowY || style.overflow) ||
      Number.parseInt(style.webkitLineClamp) > 0) && el.scrollHeight > el.clientHeight + 1;
  }
  function byline(node, text, info) {
    if (!text || text.length > 256) return;
    const author = text.match(
      /^(?:(?:作者|署名|著者|作者名|author|autor)\s*[:：]\s*|by\s+)(.+)$/iu,
    );
    const date = text.match(
      /^(?:更新于|更新於|更新日|发布于|發佈於|updated(?: on)?|published(?: on)?|actualizado)\s*[:：]?\s*(.+)$/iu,
    );
    if (author || node.matches("[rel~=author],[itemprop~=author],.author,.byline")) {
      const value = publicText(author?.[1] || text);
      if (value) info.author ??= value;
    } else if (
      date ||
      node.matches("time,[itemprop~=datePublished],[itemprop~=dateModified],.date,.published")
    ) {
      const value = publicText(date?.[1] || text);
      if (value && /\d{4}/.test(value)) info.date ??= value;
    }
  }
  // 按实际遍历节点建立块和位置，选区只裁切相交文字，章节不越过同级或更高标题。
  function extract(start, positions, images, range) {
    const rootLevel = start ? level(start) : 0;
    if (start && (!rootLevel || !visible(start) || start.closest(unrelated))) {
      fail("SOURCE_CHANGED");
    }
    const visit = budget();
    const page = !range && !start;
    const snapshot = {
      version: 1,
      scope: page ? "page" : "selection",
      blocks: [],
      assets: [],
      warnings: [],
    };
    const title = range ? null : publicText(normalize(document.title), 4096);
    if (page) {
      if (title) snapshot.title = title;
      const source = safe(location.href);
      if (source) snapshot.source = source;
    }
    const roots = [], headings = [], fallback = { info: {}, chars: 0, rich: 0, paragraphs: 0 };
    const boundary = start?.closest("article,main,[role=article],[role=main]") || document.body;
    const { blocks, assets } = snapshot;
    let cost = 0, tableCells = 0, closed = false;
    function block(node, parent, kind, fields = {}) {
      const result = { id: blocks.length + 1, parent, kind, ...fields };
      blocks.push(result);
      positions.set(result.id, position(node, range));
      if (kind === "heading" && !range) headings.push([result, node]);
      return result;
    }
    // 目录忽略空标题，章节边界也只认有可读文字的标题，避免隐藏副本提前截断。
    function headingText(el, depth) {
      for (let child = el.firstChild; child; child = child.nextSibling) {
        visit(depth + 1);
        if (!within(child, range)) continue;
        if (child.nodeType === 3 && slice(child, range).trim()) return true;
        if (
          child.nodeType === 1 && shown(child) &&
          (child.tagName === "IMG" && child.alt.trim() || headingText(child, depth + 1))
        ) return true;
      }
      return false;
    }
    function walk(node, ctx, depth) {
      visit(depth);
      if (!within(node, range)) return;
      const inline = (part) => {
        if (part.kind !== "link") ctx.root.chars += part.text.length;
        if (ctx.meta && ctx.meta.text.length <= 256) ctx.meta.text += part.text;
        cost += part.text.length;
        if (cost > limit) fail("LIMIT_EXCEEDED");
        if (ctx.code) {
          ctx.code.text += part.text;
          return;
        }
        if (ctx.table && !ctx.cell) return;
        ctx.flow.current ||= block(node.parentElement, ctx.parent, "paragraph", { run: [] });
        ctx.flow.current.run.push(part);
      };
      if (node.nodeType === 3) {
        if (!ctx.code && !ctx.flow.current && !node.data.trim()) return;
        const part = { kind: ctx.href ? "link" : ctx.inline || "text", text: slice(node, range) };
        if (!part.text) return;
        if (ctx.href) part.href = ctx.href;
        if (ctx.marks?.length) part.marks = ctx.marks;
        inline(part);
        return;
      }
      if (node.nodeType !== 1) return;
      if (
        !range && node.matches("button,[role=button]") && !node.closest(unrelated) &&
        !node.closest("[hidden],[inert],[aria-hidden=true]") &&
        /^(?:展开全文|阅读全文|继续阅读|閱讀全文|展開全文|read more|show more|続きを読む|leer más)$/iu
          .test(normalize(node.textContent)) &&
        getComputedStyle(node).display !== "none" &&
        getComputedStyle(node).visibility !== "hidden" && getComputedStyle(node).opacity !== "0"
      ) {
        ctx.root.info.folded = true;
      }
      if (!shown(node)) return;
      if (!range && node.matches(unrelated)) return;
      const heading = level(node);
      if (heading && !headingText(node, depth)) {
        if (node === start) fail("SOURCE_CHANGED");
        return;
      }
      if (node !== start && heading && heading <= rootLevel) {
        closed = true;
        return;
      }
      const tag = node.tagName;
      const next = { ...ctx };
      if (
        page && ctx.root === fallback && node.matches("article,main,[role=article],[role=main]")
      ) {
        next.root = { info: {}, chars: 0, rich: 0, paragraphs: 0 };
        roots.push(next.root);
      }
      if (!range && clipped(node)) next.root.info.folded = true;
      const meta = page &&
          node.matches(
            "p,time,span,address,[rel~=author],[itemprop],.author,.date,.published,.byline",
          )
        ? { text: "" }
        : null;
      if (meta) next.meta = meta;
      const add = (kind, fields) => {
        if (kind === "paragraph") next.root.paragraphs++;
        if (kind === "code" || kind === "table") next.root.rich++;
        ctx.flow.current = null;
        const b = block(node, ctx.parent, kind, fields);
        next.parent = b.id;
        next.flow = { current: null };
        return b;
      };
      if (tag === "IMG") {
        const label = node.alt.slice(0, 4096);
        const publicHref = safe(node.currentSrc || node.getAttribute("src"));
        const asset = { id: assets.length + 1, kind: "image", label, access: "blocked" };
        if (publicHref) asset.publicHref = publicHref;
        assets.push(asset);
        images.set(asset.id, node);
        inline({ kind: "image", assetId: asset.id, text: label });
        return;
      }
      if (tag === "BR") {
        inline({ kind: "break", text: "\n" });
        return;
      }
      if (tag === "A") {
        const full = !range ||
          range.comparePoint(node, 0) === 0 &&
            range.comparePoint(node, node.childNodes.length) === 0;
        next.href = full ? safe(node.getAttribute("href")) : null;
      }
      if (tag === "CODE") next.inline = "code";
      const mark =
        ({ B: "bold", STRONG: "bold", EM: "italic", I: "italic", DEL: "strike", S: "strike" })[tag];
      if (mark) next.marks = [...new Set([...(ctx.marks || []), mark])];
      if (tag === "TABLE") {
        if (ctx.table) fail("LIMIT_EXCEEDED");
        next.table = add("table", {
          rows: [],
          attrs: { partial: !!range, nested: false, complex: false },
        });
      } else if (tag === "TR" && ctx.table) {
        next.row = [];
        ctx.table.rows.push(next.row);
      } else if ((tag === "TH" || tag === "TD") && ctx.row) {
        const cell = {
          header: tag === "TH",
          rowSpan: node.rowSpan || 1,
          colSpan: node.colSpan,
          run: [],
        };
        tableCells += cell.rowSpan * cell.colSpan;
        if (tableCells > 50000) fail("LIMIT_EXCEEDED");
        ctx.row.push(cell);
        next.cell = cell;
        next.flow = { current: cell };
      } else if (!ctx.cell && !ctx.code) {
        if (page && node.matches("article,main,[role=article],[role=main]")) {
          add("group", {
            attrs: { role: node.matches("article,[role=article]") ? "article" : "main" },
          });
        } else if (heading || tag === "P") {
          const b = heading
            ? add("heading", { level: heading, run: [] })
            : add("paragraph", { run: [] });
          next.flow.current = b;
        } else if (tag === "PRE") {
          const language = (node.querySelector("code")?.className || "").match(
            /(?:^|\s)language-([\w+.-]{1,32})(?:\s|$)/,
          )?.[1];
          next.code = add("code", { text: "", attrs: language ? { language } : {} });
        } else if (tag === "BLOCKQUOTE") add("quote");
        else if (tag === "UL" || tag === "OL") add("list", { attrs: { ordered: tag === "OL" } });
        else if (tag === "LI") add("item");
        else if (tag === "HR") add("rule");
        else if (["DIV", "ARTICLE", "MAIN", "SECTION", "FIGURE", "FIGCAPTION"].includes(tag)) {
          ctx.flow.current = null;
          next.flow = { current: null };
        }
      }
      for (let child = node.firstChild; child && !closed; child = child.nextSibling) {
        if (tag === "DETAILS" && !node.open && child.tagName !== "SUMMARY") continue;
        walk(child, next, depth + 1);
      }
      if (meta) {
        if (ctx.meta && ctx.meta.text.length <= 256) ctx.meta.text += meta.text;
        byline(node, normalize(meta.text), next.root.info);
      }
    }
    const ctx = { parent: null, flow: { current: null }, root: fallback };
    if (!start) walk(document.body, ctx, 0);
    else {
      for (let ancestor = start.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (clipped(ancestor)) fallback.info.folded = true;
        if (ancestor === boundary) break;
      }
      let node = start;
      while (node && node !== boundary && !closed) {
        // 从折叠区的摘要进入时，后续兄弟节点仍属不可见正文。
        if (
          node.parentElement?.tagName !== "DETAILS" || node.parentElement.open ||
          node.tagName === "SUMMARY"
        ) {
          walk(node, ctx, 0);
        }
        while (node && node !== boundary && !node.nextSibling) node = node.parentNode;
        node = node === boundary ? null : node?.nextSibling;
      }
      if (!blocks[0]?.run?.some((p) => normalize(p.text))) fail("SOURCE_CHANGED");
    }
    if (bytes(JSON.stringify(snapshot)) > limit) fail("LIMIT_EXCEEDED");
    if (range) {
      if (
        !blocks.some((b) =>
          b.text?.trim() || b.run?.some((p) => p.text.trim()) ||
          b.rows?.some((row) => row.some((c) => c.run.some((p) => p.text.trim())))
        )
      ) fail("SELECTION_LOST");
      return { snapshot, scope: "selection", complete: !snapshot.warnings.length, fullPage: false };
    }
    const score = (r) => r.chars + r.rich * 200 + Math.min(r.paragraphs, 10) * 10;
    roots.sort((a, b) => score(b) - score(a));
    const best = roots[0] || fallback;
    const reading = best.info;
    const index = anchorIndex(), anchors = {};
    let length = 0;
    for (const [block, node] of headings) {
      if (!block.run.some((p) => normalize(p.text))) continue;
      if (length >= 65536) break;
      const url = anchorUrl(node, index);
      if (url && (length += url.length + 16) <= 65536) anchors[block.id] = url;
    }
    if (length) reading.anchors = anchors;
    const confident = !page || roots.length > 0 && (best.chars >= 120 || best.rich > 0) &&
        (!roots[1] || score(roots[1]) < score(best) * 0.8);
    const complete = confident && !reading.folded && !snapshot.warnings.length;
    const chapterUrl = start && anchors[blocks[0].id];
    return {
      snapshot,
      reading,
      scope: page ? "page" : "chapter",
      fullPage: page && complete,
      complete,
      ...(start ? { blockId: blocks[0].id } : {}),
      ...(chapterUrl ? { chapterUrl, ...(title ? { chapterTitle: title } : {}) } : {}),
    };
  }
  function chapter(start, positions, images = new Map()) {
    if (!start) fail("SOURCE_CHANGED");
    return extract(start, positions, images);
  }
  // 在授权仍有效且元素仍是原图时重绘，后续只保留不可变的本地 PNG。
  async function copies(images, destination, verify) {
    let left = 16 * 1024 * 1024;
    // 在第一次异步编码前固定所有来源，避免编码前一幅图时下一幅已换源。
    const entries = Array.from(
      images,
      ([id, element]) => ({
        id,
        element,
        src: element.currentSrc || element.src,
        w: element.naturalWidth,
        h: element.naturalHeight,
        loaded: element.complete,
      }),
    );
    for (const { id, element, src, w, h, loaded } of entries) {
      verify();
      if (left <= 0 || destination.size >= 30) break;
      const valid = () =>
        visible(element) && element.complete && src &&
        (element.currentSrc || element.src) === src && element.naturalWidth === w &&
        element.naturalHeight === h;
      if (!loaded || !w || !h || w * h > 4000000 || w > 8192 || h > 8192 || !valid()) continue;
      const canvas = document.createElement("canvas");
      try {
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(element, 0, 0, w, h);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        if (blob?.size && blob.size <= Math.min(left, 4194304) && valid()) {
          destination.set(id, blob);
          left -= blob.size;
        }
      } catch {
        /* 跨域污染或解码失败只留替代文字。 */
      } finally {
        canvas.width = canvas.height = 0;
      }
      verify();
    }
  }
  // 图片编码会让出事件循环。交付前复核实际锚点，页面改名、重复或替换时不发出过时地址。
  function verifyAnchors(result, positions) {
    const anchors = result.reading?.anchors;
    if (!anchors) return;
    const index = anchorIndex();
    for (const [id, url] of Object.entries(anchors)) {
      if (anchorUrl(positions.get(Number(id))?.deref(), index) !== url) fail("SOURCE_CHANGED");
    }
  }
  async function read(scope, saved, positions, destination, verify) {
    recheck(saved);
    if (scope === "selection" && !saved?.range) fail("SELECTION_LOST");
    if (scope !== "selection" && (scope !== "page" || saved)) fail("INVALID_OPTIONS");
    const images = new Map();
    const result = extract(null, positions, images, saved?.range);
    await copies(images, destination, verify);
    recheck(saved);
    verifyAnchors(result, positions);
    verify();
    return result;
  }
  globalThis.BrowserToolboxPageSourceRead = Object.freeze({
    selection,
    recheck,
    links,
    read,
    chapter,
    anchorUrl,
    verifyAnchors,
    returnPoint,
    visible,
    copies,
  });
})();
