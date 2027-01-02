// SPDX-License-Identifier: GPL-3.0-or-later
// 仅在后台确认文档和用户提交后注入；每个专用端口拥有独立、短时的只读会话。
(function () {
  "use strict";

  const prior = globalThis.BrowserToolboxTabFullTextScanner;
  if (prior) {
    prior.connect();
    return;
  }

  const PORT_NAME = "browser-toolbox.tab-full-text-search.scanner.v1";
  const HARD = Object.freeze({
    nodes: 50000,
    bytes: 2 * 1024 * 1024,
    hits: 100,
    ms: 3000,
    chunkBytes: 65536,
    excerptBytes: 16384,
    extractBytes: 512 * 1024,
    idleMs: 10 * 60 * 1000,
    snippetPoints: 240,
  });
  const CONTROL_ERRORS = new Set([
    "SOURCE_CHANGED",
    "NOT_FOUND",
    "DISABLED",
    "PERMISSION_DENIED",
    "TIMEOUT",
    "CANCELLED",
    "SESSION_ENDED",
    "FAILED",
    "RESTRICTED",
    "DOCUMENT_ID_UNAVAILABLE",
    "UNLOADED",
    "LIMIT",
    "INVALID_OPTIONS",
    "BUSY",
    "NO_SOURCE",
    "UNSUPPORTED",
    "RESULT_UNKNOWN",
    "TOOLS_DISABLED",
    "INCOGNITO_UNAVAILABLE",
  ]);
  const EXCLUDED = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "IFRAME",
    "FRAME",
    "OBJECT",
    "EMBED",
    "CANVAS",
    "SVG",
    "MATH",
    "AUDIO",
    "VIDEO",
    "SOURCE",
    "INPUT",
    "TEXTAREA",
    "SELECT",
    "OPTION",
    "BUTTON",
    "DIALOG",
  ]);
  const BLOCKS = new Set([
    "ADDRESS",
    "ARTICLE",
    "ASIDE",
    "BLOCKQUOTE",
    "DD",
    "DETAILS",
    "DIV",
    "DL",
    "DT",
    "FIELDSET",
    "FIGCAPTION",
    "FIGURE",
    "FOOTER",
    "FORM",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "HEADER",
    "HGROUP",
    "HR",
    "LI",
    "MAIN",
    "NAV",
    "OL",
    "P",
    "PRE",
    "SECTION",
    "SUMMARY",
    "TABLE",
    "TBODY",
    "TD",
    "TFOOT",
    "TH",
    "THEAD",
    "TR",
    "UL",
  ]);
  const encoder = new TextEncoder();
  const utf8Length = (value) => encoder.encode(value).byteLength;
  const isSpace = (value) => /\s/u.test(value);
  const isSpacePoint = (value) =>
    value >= 0x09 && value <= 0x0d || value === 0x20 ||
    value === 0xa0 || value === 0x1680 || value >= 0x2000 && value <= 0x200a ||
    value === 0x2028 || value === 0x2029 || value === 0x202f || value === 0x205f ||
    value === 0x3000 || value === 0xfeff;
  const byteLengthOf = (point) => point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  const cpSize = (text, offset) => text.codePointAt(offset) > 0xffff ? 2 : 1;
  const monotime = () => globalThis.performance?.now?.() ?? Date.now();
  const delay = () => new Promise((resolve) => setTimeout(resolve, 0));
  const identifier = () => {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
  };
  const finiteBound = (input, max) =>
    Number.isFinite(input) && input > 0 ? Math.max(1, Math.min(max, Math.floor(input))) : max;

  function normalizeQuery(raw, matchCase) {
    if (typeof raw !== "string" || raw.length > 4096 || utf8Length(raw) > 2048) return null;
    let count = 0;
    for (const point of raw) {
      if (++count > 512 || point.length === 1 && /[\uD800-\uDFFF]/u.test(point)) return null;
    }
    const compact = raw.replace(/[\s\u00a0]+/gu, " ").trim();
    if (!compact) return null;
    if (matchCase) return compact;
    let result = "";
    for (const point of compact) result += point.toLowerCase();
    return result;
  }

  function ignored(element, view, layout) {
    const tag = element.tagName.toUpperCase();
    const role = (element.getAttribute("role") || "").toLowerCase();
    const editable = element.getAttribute("contenteditable");
    if (
      EXCLUDED.has(tag) || element.hidden ||
      (element.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true" ||
      (element.getAttribute("aria-modal") || "").trim().toLowerCase() === "true" ||
      role === "dialog" || role === "textbox" ||
      role === "searchbox" || (editable !== null && editable.toLowerCase() !== "false") ||
      element.isContentEditable || element.classList?.contains("vimium-reset") ||
      element.classList?.contains("monaco-editor") || element.classList?.contains("CodeMirror") ||
      element.classList?.contains("cm-editor") || element.classList?.contains("cm-content") ||
      element.classList?.contains("ace_editor") ||
      element.hasAttribute("data-browser-toolbox-ui") ||
      /^(?:browser-toolbox|vimium)-(?:hud|ui|dialog|overlay|frame)/i.test(element.id || "")
    ) return true;
    const style = view.getComputedStyle(element);
    if (layout) {
      // 仅定位时暂存起点祖先的实时样式对象，滚动仍读取当时的溢出属性和实际矩形。
      layout.scrollStyles?.set(element, style);
      // 与可见性共用一次样式读取，保留段落等语义边界，同时识别由 CSS 分块的行内标签。
      // BR 在扫描和复核中都表示段内换行。
      layout.boundary = tag !== "BR" && (BLOCKS.has(tag) ||
        /^(?:block|flow-root|flex|grid|list-item|table(?:-.+)?)(?: |$)/.test(style.display));
    }
    if (
      style.display === "none" || style.visibility === "hidden" ||
      style.visibility === "collapse" || style.contentVisibility === "hidden" ||
      Number(style.opacity) === 0 && style.opacity !== ""
    ) return true;
    if (style.display !== "contents") {
      const clipX = /^(hidden|clip)$/.test(style.overflowX || style.overflow);
      const clipY = /^(hidden|clip)$/.test(style.overflowY || style.overflow);
      if (clipX || clipY) {
        const rect = element.getBoundingClientRect();
        if (clipX && rect.width === 0 || clipY && rect.height === 0) return true;
      }
    }
    return false;
  }

  function shadowRootFor(element) {
    return element.shadowRoot || element.openOrClosedShadowRoot ||
      globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element);
  }

  // 折叠详情只展示首个直接子摘要。正文和插槽共用此判断，宽子树也按预算让出。
  async function inFirstSummary(node, details, checkpoint, cache) {
    let summary = cache?.get(details);
    if (summary === undefined) {
      summary = null;
      let checked = 0;
      for (let child = details.firstElementChild; child; child = child.nextElementSibling) {
        if (child.tagName === "SUMMARY") {
          summary = child;
          break;
        }
        if (++checked % 16 === 0 && !(await checkpoint())) return false;
      }
      cache?.set(details, summary);
    }
    return Boolean(summary?.contains(node));
  }

  // 只核实原文节点实际分配到的插槽，不读取组件内部文字。闭合根、嵌套投影等
  // 无法沿这条路径确认显示的内容按保护区处理，且不能跨过它们拼接命中。
  async function visibleSlot(node, root, view, checkpoint) {
    const slot = node.assignedSlot;
    if (!slot || slot.getRootNode() !== root) return false;
    for (let element = slot; element; element = element.parentElement) {
      if (
        element !== slot && (element.tagName === "SLOT" || shadowRootFor(element)) ||
        element.tagName === "DETAILS" && !element.hasAttribute("open") &&
          !(await inFirstSummary(slot, element, checkpoint)) ||
        ignored(element, view) || !(await checkpoint())
      ) return false;
    }
    return true;
  }

  function withinClosedDetails(node, cache = new WeakMap()) {
    for (let item = node.parentElement; item; item = item.parentElement) {
      if (item.tagName !== "DETAILS" || item.hasAttribute("open")) continue;
      let summary = cache.get(item);
      if (summary === undefined) {
        summary = null;
        for (let child = item.firstElementChild; child; child = child.nextElementSibling) {
          if (child.tagName === "SUMMARY") {
            summary = child;
            break;
          }
        }
        cache.set(item, summary);
      }
      if (!summary || !(summary === node || summary.contains(node))) return true;
    }
    return false;
  }

  function snapshotMutations(doc) {
    const revisions = new WeakMap();
    const listeners = new Set();
    const update = (records) => {
      for (const record of records) {
        let element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        while (element) {
          revisions.set(element, (revisions.get(element) || 0) + 1);
          element = element.parentElement;
        }
      }
      if (records.length) { for (const listener of listeners) listener(); }
    };
    const observer = new doc.defaultView.MutationObserver(update);
    observer.observe(doc.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    return {
      version(element) {
        update(observer.takeRecords());
        return revisions.get(element) || 0;
      },
      restrict(roots) {
        update(observer.takeRecords());
        observer.disconnect();
        for (const root of new Set(roots)) {
          if (root.isConnected) {
            observer.observe(root, {
              subtree: true,
              childList: true,
              characterData: true,
              attributes: true,
            });
          }
        }
      },
      watchRoot(root) {
        if (root.isConnected) {
          observer.observe(root, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
          });
        }
      },
      onChange(listener) {
        listeners.add(listener);
      },
      disconnect() {
        listeners.clear();
        observer.disconnect();
      },
    };
  }

  function previousPoints(text, offset, count) {
    while (offset > 0 && count-- > 0) {
      offset--;
      const value = text.charCodeAt(offset);
      if (value >= 0xdc00 && value <= 0xdfff && offset > 0) {
        const before = text.charCodeAt(offset - 1);
        if (before >= 0xd800 && before <= 0xdbff) offset--;
      }
    }
    return offset;
  }

  function nextPoints(text, offset, count) {
    while (offset < text.length && count-- > 0) offset += cpSize(text, offset);
    return offset;
  }

  function pointCount(text) {
    let count = 0;
    for (const _point of text) count++;
    return count;
  }

  function snippetsFor(raw, hits) {
    const intervals = [];
    let remaining = HARD.snippetPoints;
    for (let index = 0; index < hits.length && remaining > 0; index++) {
      const hit = hits[index];
      const allowance = Math.max(1, Math.floor(remaining / (hits.length - index)));
      const start = previousPoints(raw, hit.start, Math.floor(allowance / 4));
      const end = nextPoints(raw, start, allowance);
      if (hit.start >= end) continue;
      const previous = intervals[intervals.length - 1];
      if (previous && start <= previous.end) {
        if (end > previous.end) {
          remaining -= pointCount(raw.slice(previous.end, end));
          previous.end = end;
        }
      } else {
        intervals.push({ start, end });
        remaining -= pointCount(raw.slice(start, end));
      }
    }
    return intervals.map(({ start, end }) => ({
      text: raw.slice(start, end),
      spans: hits.filter((hit) => hit.start < end && hit.end > start).map((hit) => ({
        start: Math.max(start, hit.start) - start,
        end: Math.min(end, hit.end) - start,
        hitId: hit.hitId,
      })),
    }));
  }

  function pointAt(segments, offset, end) {
    let low = 0, high = segments.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (segments[middle].end < offset || (!end && segments[middle].end === offset)) {
        low = middle + 1;
      } else high = middle;
    }
    const segment = segments[low];
    if (!segment || offset < segment.start || offset > segment.end) return null;
    if (segment.kind === "break") {
      const parent = segment.node.parentNode;
      if (!parent) return null;
      const index = Array.prototype.indexOf.call(parent.childNodes, segment.node);
      return { node: parent, offset: index + (offset > segment.start ? 1 : 0) };
    }
    return { node: segment.node, offset: segment.offset + offset - segment.start };
  }

  function rangeFor(doc, segments, start, end) {
    const a = pointAt(segments, start, false);
    const b = pointAt(segments, end, true);
    if (!a || !b) return null;
    const range = doc.createRange();
    try {
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
      return range.collapsed ? null : range;
    } catch (_) {
      return null;
    }
  }

  function nodesInRange(segments, start, end) {
    let low = 0, high = segments.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (segments[middle].end <= start) low = middle + 1;
      else high = middle;
    }
    const result = [];
    const seen = new Set();
    for (let index = low; index < segments.length && segments[index].start < end; index++) {
      const node = segments[index].node;
      if (!seen.has(node)) {
        seen.add(node);
        result.push(node);
      }
    }
    return result;
  }

  function readableNow(node, doc, detailsCache) {
    if (
      !node?.isConnected || node.ownerDocument !== doc || withinClosedDetails(node, detailsCache)
    ) {
      return false;
    }
    for (
      let element = node.nodeType === 1 ? node : node.parentElement;
      element;
      element = element.parentElement
    ) {
      if (ignored(element, doc.defaultView)) return false;
    }
    return true;
  }

  // 深层祖先和闭合详情可能很宽；复核时也按同一时间预算逐段让出。
  async function readableIncremental(
    node,
    root,
    doc,
    checkpoint,
    detailsCache,
    parents,
    scrollStyles,
  ) {
    if (!node?.isConnected || node.ownerDocument !== doc) return false;
    let child = node, inside = true;
    const layout = { scrollStyles };
    for (
      let element = node.nodeType === 1 ? node : node.parentElement;
      element;
      element = element.parentElement
    ) {
      if (
        element.tagName === "DETAILS" && !element.hasAttribute("open") &&
        !(await inFirstSummary(node, element, checkpoint, detailsCache))
      ) return false;
      if (element === root) inside = false;
      if (ignored(element, doc.defaultView, layout) || inside && layout.boundary) return false;
      // 插槽分配和外部样式表改变都可能绕过正文子树上的 MutationObserver。
      const shadow = child !== element && shadowRootFor(element);
      if (shadow && !(await visibleSlot(child, shadow, doc.defaultView, checkpoint))) return false;
      // 普通同父文本的祖先检查可复用。投影节点可能分配到不同插槽，须逐一检查。
      if (!shadow && child.nodeType === 3) parents.add(element);
      child = element;
      if (!(await checkpoint())) return false;
    }
    return !inside;
  }

  async function nodesReadable(nodes, root, doc, checkpoint, scrollStyles) {
    const parents = new WeakSet();
    const detailsCache = new WeakMap();
    for (const node of nodes) {
      if (!node?.isConnected || node.ownerDocument !== doc) return false;
      const parent = node.nodeType === 1 ? node : node.parentElement;
      if (!parent) return false;
      if (!parents.has(parent)) {
        const styles = node === nodes[0] ? scrollStyles : undefined;
        if (
          !(await readableIncremental(node, root, doc, checkpoint, detailsCache, parents, styles))
        ) {
          return false;
        }
      }
      if (!(await checkpoint())) return false;
    }
    return true;
  }

  async function directValid(anchor, doc, tracker, checkpoint, scrollStyles) {
    if (
      !anchor.root?.isConnected || anchor.root.ownerDocument !== doc ||
      tracker.version(anchor.root) !== anchor.version
    ) return false;
    try {
      const nodes = [anchor.range.startContainer, ...anchor.nodes, anchor.range.endContainer];
      if (!(await nodesReadable(nodes, anchor.root, doc, checkpoint, scrollStyles))) return false;
      return await checkpoint() && anchor.range.toString() === anchor.rangeText;
    } catch (_) {
      return false;
    }
  }

  // 布局树以增量方式遍历，拒绝的子树会产生硬边界，绝不拼接边界两侧。
  async function scanDocument(doc, options, tracker, onBlock) {
    const { query, matchCase, limits, control } = options;
    if (control.cancelled || control.disposed || doc.documentElement !== control.initialRoot) {
      return { status: "cancelled", reason: "cancelled", matchCount: 0, anchors: new Map() };
    }
    const needle = normalizeQuery(query, matchCase);
    if (!needle || !doc.body || !doc.documentElement) {
      return { status: "failed", reason: "invalid", matchCount: 0, anchors: new Map() };
    }
    if (doc.contentType !== "text/html") {
      return { status: "skipped", reason: "UNSUPPORTED", matchCount: 0, anchors: new Map() };
    }
    if (!readableNow(doc.body, doc)) {
      return { status: "skipped", reason: "hidden", matchCount: 0, anchors: new Map() };
    }
    const started = monotime();
    let lastYield = started;
    let maxSliceMs = 0;
    let countNodes = 0, countBytes = 0, matchCount = 0, stopReason = null;
    const anchors = new Map();
    let block = null;
    const roots = [doc.body];
    const rootRevision = tracker.version(doc.body);
    const stack = [{ node: doc.body, entered: false, child: null, boundary: false }];

    async function checkpoint(force = false) {
      if (control.cancelled) {
        stopReason = "cancelled";
        return false;
      }
      if (control.disposed || doc.documentElement !== control.initialRoot) {
        stopReason = "sourceChanged";
        return false;
      }
      const now = monotime();
      maxSliceMs = Math.max(maxSliceMs, now - lastYield);
      if (now - started >= limits.ms) {
        stopReason = "timeout";
        return false;
      }
      if (force || now - lastYield >= 4) {
        await delay();
        lastYield = monotime();
        if (control.cancelled || control.disposed) {
          stopReason = control.cancelled ? "cancelled" : "sourceChanged";
          return false;
        }
        if (lastYield - started >= limits.ms) {
          stopReason = "timeout";
          return false;
        }
      }
      return true;
    }

    function createBlock() {
      const root = roots[roots.length - 1];
      return {
        root,
        version: tracker.version(root),
        parts: [],
        segments: [],
        boundaries: [],
        pendingBoundary: false,
        length: 0,
        bytes: 0,
      };
    }

    function addPart(node, kind, offset, part, bytes) {
      if (!block) block = createBlock();
      if (block.pendingBoundary) {
        const start = block.length;
        block.parts.push("\n");
        block.boundaries.push(start);
        block.length++;
        block.bytes++;
        // 合成边界不引用或读取受保护节点，也不计为原页可搜索字节。
        block.segments.push({ node: null, kind: "boundary", start, end: block.length });
        block.pendingBoundary = false;
      }
      const start = block.length;
      block.parts.push(part);
      block.length += part.length;
      block.bytes += bytes;
      block.segments.push({ node, kind, offset, start, end: block.length });
      countBytes += bytes;
    }

    async function flush() {
      if (!block) return true;
      const current = block;
      block = null;
      if (!current.length) return true;
      if (!current.root.isConnected || tracker.version(current.root) !== current.version) {
        stopReason = "sourceChanged";
        return false;
      }
      const checked = new Set();
      let checkedParents = new WeakSet();
      const detailsCache = new WeakMap();
      for (const part of current.segments) {
        if (part.kind === "boundary") continue;
        if (checked.has(part.node)) continue;
        checked.add(part.node);
        const parent = part.node.nodeType === 1 ? part.node : part.node.parentElement;
        if (
          !part.node.isConnected || !parent ||
          !checkedParents.has(parent) &&
            !(await readableIncremental(
              part.node,
              current.root,
              doc,
              checkpoint,
              detailsCache,
              checkedParents,
            ))
        ) {
          stopReason ||= "sourceChanged";
          return false;
        }
        if (checked.size % 128 === 0) {
          if (!(await checkpoint())) return false;
          checkedParents = new WeakSet();
        }
      }
      if (tracker.version(current.root) !== current.version) {
        stopReason = "sourceChanged";
        return false;
      }
      if (!(await checkpoint())) return false;
      const raw = current.parts.join("");
      if (!(await checkpoint())) return false;
      // 短段使用较小的偏移页，长段仍按 8192 项分页；大小写展开时继续追加页面。
      const pageBits = Math.min(13, Math.max(6, Math.ceil(Math.log2(raw.length))));
      const pageSize = 1 << pageBits, pageMask = pageSize - 1;
      const starts = [], ends = [];
      const normalizedParts = [];
      let normalizedPart = "", normalizedLength = 0, previousSpace = false;
      const grow = (additional) => {
        while (starts.length * pageSize < normalizedLength + additional) {
          starts.push(new Uint32Array(pageSize));
          ends.push(new Uint32Array(pageSize));
        }
      };
      const setPosition = (index, start, end) => {
        starts[index >>> pageBits][index & pageMask] = start;
        ends[index >>> pageBits][index & pageMask] = end;
      };
      const setEnd = (index, end) => {
        ends[index >>> pageBits][index & pageMask] = end;
      };
      let nextFastCheck = 0;
      for (let position = 0; position < raw.length;) {
        if (position >= nextFastCheck) {
          let end = Math.min(raw.length, position + 2048);
          if (
            end < raw.length && /[\uD800-\uDBFF]/u.test(raw[end - 1]) &&
            /[\uDC00-\uDFFF]/u.test(raw[end])
          ) end--;
          const piece = raw.slice(position, end);
          const folded = matchCase ? piece : piece.toLowerCase();
          // 上下文相关的小写或长度扩展走逐码点路径，其他中英文和代理对均可批处理。
          if (matchCase || folded.length === piece.length && !/[\u0130\u03a3]/u.test(piece)) {
            if (normalizedPart) {
              normalizedParts.push(normalizedPart);
              normalizedPart = "";
            }
            let compact = folded.replace(/\s+/gu, " ");
            if (previousSpace && isSpacePoint(piece.codePointAt(0))) compact = compact.slice(1);
            grow(compact.length);
            for (let index = 0; index < piece.length;) {
              const code = piece.codePointAt(index);
              const size = code > 0xffff ? 2 : 1;
              if (isSpacePoint(code)) {
                if (previousSpace) setEnd(normalizedLength - 1, position + index + size);
                else setPosition(normalizedLength++, position + index, position + index + size);
                previousSpace = true;
              } else {
                for (let unit = 0; unit < size; unit++) {
                  setPosition(normalizedLength++, position + index, position + index + size);
                }
                previousSpace = false;
              }
              index += size;
            }
            normalizedParts.push(compact);
            position = end;
            nextFastCheck = position;
            if (!(await checkpoint())) return false;
            continue;
          }
          nextFastCheck = end;
        }
        const size = cpSize(raw, position);
        const point = raw.slice(position, position + size);
        const space = isSpace(point);
        if (space && previousSpace) {
          setEnd(normalizedLength - 1, position + size);
        } else {
          const normalized = space ? " " : matchCase ? point : point.toLowerCase();
          grow(normalized.length);
          for (let unit = 0; unit < normalized.length; unit++) {
            setPosition(normalizedLength++, position, position + size);
          }
          normalizedPart += normalized;
          if (normalizedPart.length >= 8192) {
            normalizedParts.push(normalizedPart);
            normalizedPart = "";
          }
        }
        previousSpace = space;
        position += size;
        if ((position & 4095) < size && !(await checkpoint())) return false;
      }
      normalizedParts.push(normalizedPart);
      if (!(await checkpoint())) return false;
      const normalized = normalizedParts.join("");
      if (!(await checkpoint())) return false;
      const startAt = (index) => starts[index >>> pageBits][index & pageMask];
      function crossingBoundary(start, end) {
        let low = 0, high = current.boundaries.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (current.boundaries[middle] < start) low = middle + 1;
          else high = middle;
        }
        return low < current.boundaries.length && current.boundaries[low] < end
          ? current.boundaries[low]
          : null;
      }
      const found = [];
      let from = 0;
      while (from <= normalized.length - needle.length) {
        const index = normalized.indexOf(needle, from);
        if (index < 0) break;
        const last = index + needle.length - 1;
        const start = startAt(index);
        const end = ends[last >>> pageBits][last & pageMask];
        const boundary = crossingBoundary(start, end);
        if (boundary !== null) {
          // 定长查询的后续起点若仍在同一边界前，终点只会更靠后；二分跳过它们而不漏掉边界后的重叠起点。
          let low = index + 1, high = normalizedLength;
          while (low < high) {
            const middle = (low + high) >> 1;
            if (startAt(middle) <= boundary) low = middle + 1;
            else high = middle;
          }
          from = low;
          if (!(await checkpoint())) return false;
          continue;
        }
        const range = rangeFor(doc, current.segments, start, end);
        if (range) {
          const hitId = identifier();
          const anchor = {
            root: current.root,
            version: current.version,
            range,
            rangeText: range.toString(),
            match: raw.slice(start, end),
            before: raw.slice(previousPoints(raw, start, 32), start),
            after: raw.slice(end, nextPoints(raw, end, 32)),
            nodes: nodesInRange(current.segments, start, end),
          };
          found.push({ hitId, start, end, anchor });
          if (matchCount + found.length >= limits.hits) stopReason = "hits";
        }
        from = index + needle.length;
        if (stopReason) break;
        if (found.length % 4 === 0 && !(await checkpoint())) return false;
      }
      if (!found.length) return true;
      const blockId = identifier();
      const extractable = !current.incomplete && current.bytes <= HARD.excerptBytes;
      const data = {
        blockId,
        hitIds: found.map((hit) => hit.hitId),
        snippets: snippetsFor(raw, found),
      };
      const stored = {
        blockId,
        root: current.root,
        version: current.version,
        text: extractable ? raw : null,
        nodes: [...checked],
        hits: found,
      };
      for (const hit of found) anchors.set(hit.hitId, hit.anchor);
      const pending = onBlock(data, stored);
      maxSliceMs = Math.max(maxSliceMs, monotime() - lastYield);
      const accepted = await pending;
      lastYield = monotime();
      if (!accepted) {
        for (const hit of found) anchors.delete(hit.hitId);
        stopReason = control.cancelled ? "cancelled" : "limit";
        return false;
      }
      matchCount += found.length;
      return !stopReason;
    }

    while (stack.length && !stopReason) {
      if (!(await checkpoint())) break;
      const entry = stack[stack.length - 1];
      const node = entry.node;
      if (!entry.entered) {
        entry.entered = true;
        if (++countNodes >= limits.nodes) stopReason = "nodes";
        const isBody = node === doc.body;
        const shadow = stack[stack.length - 2]?.shadow;
        if (
          shadow && (node.nodeType === 1 || node.nodeType === 3) &&
            !(await visibleSlot(node, shadow, doc.defaultView, checkpoint)) ||
          node.nodeType === 1 && !isBody && ignored(node, doc.defaultView, entry)
        ) {
          if (block && block.root !== doc.body) block.pendingBoundary = true;
          else if (!(await flush())) break;
          stack.pop();
          continue;
        }
        if (node.nodeType === 1) {
          if (node.tagName === "BR") {
            if (countBytes < limits.bytes) addPart(node, "break", 0, "\n", 1);
            if (countBytes >= limits.bytes) stopReason = "bytes";
            stack.pop();
            continue;
          }
          entry.closedDetails = node.tagName === "DETAILS" && !node.hasAttribute("open");
          entry.seenSummary = false;
          if (entry.boundary) {
            if (!(await flush())) break;
            roots.push(node);
          }
          entry.child = node.firstChild;
          if (entry.child) entry.shadow = shadowRootFor(node);
        } else if (node.nodeType === 3 && node.length) {
          let offset = 0;
          while (offset < node.length && !stopReason) {
            if (!(await checkpoint())) break;
            const request = Math.min(
              8192,
              node.length - offset,
              Math.max(2, limits.bytes - countBytes + 1),
            );
            let text = node.substringData(offset, request);
            if (
              offset + request < node.length && text.length &&
              /[\uD800-\uDBFF]/u.test(text[text.length - 1])
            ) {
              text = text.slice(0, -1);
            }
            let acceptedEnd = 0, bytes = 0;
            while (acceptedEnd < text.length) {
              const code = text.codePointAt(acceptedEnd);
              const size = code > 0xffff ? 2 : 1;
              const width = byteLengthOf(code);
              if (countBytes + bytes + width > limits.bytes) break;
              bytes += width;
              acceptedEnd += size;
            }
            if (acceptedEnd) {
              addPart(node, "text", offset, text.slice(0, acceptedEnd), bytes);
              offset += acceptedEnd;
            }
            if (acceptedEnd < text.length || countBytes >= limits.bytes) stopReason = "bytes";
          }
          stack.pop();
          continue;
        }
      }
      if (stopReason) break;
      if (entry.child) {
        const child = entry.child;
        entry.child = child.nextSibling;
        if (entry.closedDetails) {
          if (child.nodeType !== 1 || child.tagName !== "SUMMARY" || entry.seenSummary) {
            if (!(await flush())) break;
            continue;
          }
          entry.seenSummary = true;
        }
        stack.push({ node: child, entered: false, child: null, boundary: false });
      } else {
        if (entry.boundary) {
          if (!(await flush())) break;
          roots.pop();
        }
        stack.pop();
      }
    }
    if (block && stopReason !== "cancelled" && stopReason !== "sourceChanged") {
      const priorReason = stopReason;
      if (priorReason === "bytes" || priorReason === "nodes" || priorReason === "timeout") {
        block.incomplete = true;
      }
      stopReason = null;
      await flush();
      stopReason ||= priorReason;
    }
    if (!stopReason && tracker.version(doc.body) !== rootRevision && !doc.body.isConnected) {
      stopReason = "sourceChanged";
    }
    return {
      status: stopReason === "cancelled" ? "cancelled" : stopReason ? "partial" : "complete",
      reason: stopReason,
      matchCount,
      anchors,
      metrics: {
        nodes: countNodes,
        bytes: countBytes,
        elapsedMs: monotime() - started,
        maxSliceMs,
      },
    };
  }

  // 多个结果页可同时使用同一来源；仅用于识别本扩展创建的控件，不保存内容。
  const ownHosts = new WeakSet();

  function createSession(doc, send, onDispose = () => {}) {
    const tracker = snapshotMutations(doc);
    const initialRoot = doc.documentElement;
    const control = { cancelled: false, disposed: false, initialRoot };
    const blocks = new Map();
    const anchors = new Map();
    let query = null, matchCase = false, labels = null, limits = null, tuple = null;
    let idleTimer = null, activeAck = null, started = false, finished = false, locateVersion = 0;
    let host = null, shadow = null, overlay = null, toolbar = null, highlight = null;
    let removePositionListeners = null;
    tracker.onChange(() => {
      if (
        highlight && (!highlight.root.isConnected ||
          tracker.version(highlight.root) !== highlight.version)
      ) {
        overlay?.replaceChildren();
        highlight = null;
      }
    });

    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => dispose(), HARD.idleMs);
    }

    function post(message) {
      if (control.disposed) return false;
      try {
        send(message);
        return true;
      } catch (_) {
        dispose();
        return false;
      }
    }

    function reply(id, ok, value) {
      if (id === undefined) return;
      post(ok ? { id, ok: true, value } : { id, ok: false, code: value });
    }

    function clearVisuals() {
      removePositionListeners?.();
      removePositionListeners = null;
      host?.remove();
      host = null;
      shadow = null;
      overlay = null;
      toolbar = null;
      highlight = null;
    }

    function dispose() {
      if (control.disposed) return;
      control.disposed = true;
      control.cancelled = true;
      locateVersion++;
      clearTimeout(idleTimer);
      activeAck?.(false);
      activeAck = null;
      clearVisuals();
      doc.defaultView.removeEventListener("pagehide", onPageHide);
      tracker.disconnect();
      blocks.clear();
      anchors.clear();
      query = null;
      labels = null;
      tuple = null;
      try {
        onDispose();
      } catch (_) { /* 清理过程不向页面抛出异常。 */ }
    }

    function onPageHide() {
      dispose();
    }

    function matchesTuple(message) {
      return tuple && message.sessionId === tuple.sessionId &&
        message.generation === tuple.generation && message.pageId === tuple.pageId &&
        message.attemptId === tuple.attemptId;
    }

    function sendChunk(data) {
      return new Promise((resolve) => {
        if (control.disposed || control.cancelled) return resolve(false);
        const chunkId = identifier();
        const message = { action: "pageChunk", ...tuple, chunkId, blocks: [data] };
        if (utf8Length(JSON.stringify(message)) > limits.chunkBytes) return resolve(false);
        let timer;
        const finish = (accepted) => {
          clearTimeout(timer);
          if (activeAck === finish) activeAck = null;
          resolve(accepted === true);
        };
        finish.chunkId = chunkId;
        activeAck = finish;
        timer = setTimeout(() => finish(false), limits.ms);
        if (!post(message)) finish(false);
      });
    }

    async function start(message) {
      if (started) return reply(message.id, false, "BUSY");
      if (
        typeof message.sessionId !== "string" || typeof message.pageId !== "string" ||
        !Number.isSafeInteger(message.generation) || !Number.isSafeInteger(message.attemptId) ||
        !normalizeQuery(message.query, message.matchCase === true)
      ) return reply(message.id, false, "INVALID_OPTIONS");
      started = true;
      tuple = {
        sessionId: message.sessionId,
        generation: message.generation,
        pageId: message.pageId,
        attemptId: message.attemptId,
      };
      query = message.query;
      matchCase = message.matchCase === true;
      const input = message.limits || {};
      limits = {
        nodes: finiteBound(input.nodes, HARD.nodes),
        bytes: finiteBound(input.bytes, HARD.bytes),
        hits: finiteBound(input.hits, HARD.hits),
        ms: finiteBound(input.ms, HARD.ms),
        chunkBytes: finiteBound(input.chunkBytes, HARD.chunkBytes),
      };
      labels = Object.create(null);
      for (const key of ["previous", "next", "return", "close", "navigationFailed"]) {
        const text = message.labels?.[key];
        labels[key] = typeof text === "string" && pointCount(text) <= 80 ? text : "";
      }
      armIdle();
      reply(message.id, true, { accepted: true });
      if (control.disposed) return;
      let result;
      try {
        result = await scanDocument(doc, { query, matchCase, limits, control }, tracker, async (
          data,
          stored,
        ) => {
          const accepted = await sendChunk(data);
          if (!accepted || control.disposed) return false;
          blocks.set(data.blockId, stored);
          for (const hit of stored.hits) anchors.set(hit.hitId, hit.anchor);
          return true;
        });
      } catch (_) {
        result = {
          status: anchors.size ? "partial" : "failed",
          reason: "unavailable",
          matchCount: anchors.size,
        };
      }
      if (finished || control.disposed) return;
      finished = true;
      tracker.restrict([...blocks.values()].map((item) => item.root));
      post({
        action: "pageResult",
        ...tuple,
        status: result.status,
        reason: ({
          bytes: "LIMIT",
          nodes: "LIMIT",
          hits: "LIMIT",
          limit: "LIMIT",
          timeout: "TIMEOUT",
          sourceChanged: "SOURCE_CHANGED",
          cancelled: "CANCELLED",
          hidden: "RESTRICTED",
          invalid: "INVALID_OPTIONS",
          unavailable: "FAILED",
        })[result.reason] || result.reason,
        matchCount: result.matchCount,
        metrics: result.metrics,
      });
    }

    async function recover(anchor, remainingMs = limits.ms) {
      let candidate = null, found = 0;
      const localControl = {
        cancelled: false,
        get disposed() {
          return control.disposed;
        },
        initialRoot,
      };
      const localTracker = snapshotMutations(doc);
      try {
        const result = await scanDocument(
          doc,
          {
            query,
            matchCase,
            limits: { ...limits, ms: Math.max(1, remainingMs) },
            control: localControl,
          },
          localTracker,
          async (_data, block) => {
            for (const hit of block.hits) {
              const item = hit.anchor;
              if (
                item.match === anchor.match && item.before === anchor.before &&
                item.after === anchor.after
              ) {
                found++;
                candidate = { anchor: item, block };
              }
            }
            return true;
          },
        );
        if (result.status !== "complete" || found !== 1 || control.disposed) return null;
        tracker.watchRoot(candidate.anchor.root);
        const version = tracker.version(candidate.anchor.root);
        candidate.anchor.version = version;
        candidate.block.version = version;
        return candidate;
      } finally {
        localTracker.disconnect();
      }
    }

    function paint() {
      if (
        !overlay || !highlight || !highlight.root.isConnected ||
        tracker.version(highlight.root) !== highlight.version
      ) {
        if (overlay) overlay.replaceChildren();
        return;
      }
      overlay.replaceChildren();
      const rects = highlight.range.getClientRects();
      for (let i = 0; i < Math.min(rects.length, 200); i++) {
        const rect = rects[i];
        if (!rect.width || !rect.height) continue;
        const rectangle = doc.createElement("div");
        rectangle.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;` +
          `width:${rect.width}px;height:${rect.height}px;` +
          "background:rgba(255,203,0,.42);outline:2px solid #c99000;pointer-events:none;";
        overlay.append(rectangle);
      }
    }

    function showControls(navigation) {
      if (!host?.isConnected) {
        clearVisuals();
        host = doc.createElement("div");
        ownHosts.add(host);
        host.setAttribute("data-browser-toolbox-ui", "full-text-navigation");
        host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;" +
          "pointer-events:none;";
        shadow = host.attachShadow({ mode: "closed" });
        overlay = doc.createElement("div");
        overlay.setAttribute("aria-hidden", "true");
        toolbar = doc.createElement("div");
        toolbar.setAttribute("role", "toolbar");
        toolbar.style.cssText = "position:fixed;right:12px;bottom:12px;display:flex;gap:4px;" +
          "max-width:calc(100vw - 38px);flex-wrap:wrap;padding:7px;" +
          "color-scheme:light dark;background:Canvas;color:CanvasText;" +
          "border:1px solid ButtonBorder;border-radius:8px;" +
          "box-shadow:0 2px 12px #0005;pointer-events:auto;z-index:1;";
        const fallback = { previous: "←", next: "→", return: "↩", close: "×" };
        for (const action of ["previous", "next", "return", "close"]) {
          const button = doc.createElement("button");
          button.type = "button";
          button.textContent = labels[action] || fallback[action];
          button.setAttribute("aria-label", labels[action] || fallback[action]);
          button.dataset.action = action;
          button.style.cssText = "font:14px system-ui;padding:5px 8px;cursor:pointer;";
          button.addEventListener("click", (event) => {
            if (!event.isTrusted || control.disposed) return;
            if (action === "close") clearVisuals();
            post({ action });
          });
          toolbar.append(button);
        }
        const status = doc.createElement("span");
        status.dataset.role = "navigation-status";
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        status.hidden = true;
        status.style.cssText = "flex-basis:100%;font:600 13px system-ui;color:CanvasText;";
        toolbar.append(status);
        toolbar.addEventListener("keydown", (event) => {
          if (event.isTrusted && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            clearVisuals();
            post({ action: "close" });
          }
        });
        shadow.append(overlay, toolbar);
        doc.documentElement.append(host);
        const position = () => paint();
        const dismiss = (event) => {
          if (
            event.isTrusted && event.key === "Escape" && !event.isComposing &&
            !event.composedPath().includes(host)
          ) {
            clearVisuals();
            post({ action: "close" });
          }
        };
        doc.defaultView.addEventListener("scroll", position, true);
        doc.defaultView.addEventListener("resize", position);
        doc.addEventListener("keydown", dismiss, true);
        removePositionListeners = () => {
          doc.defaultView.removeEventListener("scroll", position, true);
          doc.defaultView.removeEventListener("resize", position);
          doc.removeEventListener("keydown", dismiss, true);
        };
      }
      toolbar.querySelector('[data-action="previous"]').disabled = !navigation?.hasPrevious;
      toolbar.querySelector('[data-action="next"]').disabled = !navigation?.hasNext;
      const status = toolbar.querySelector('[data-role="navigation-status"]');
      status.textContent = "";
      status.hidden = true;
    }

    function validationCheckpoint(root, version, deadline, isCurrent = () => true) {
      let lastYield = monotime(), checks = 0;
      return async (force = false) => {
        if (control.disposed || !isCurrent() || monotime() >= deadline) return false;
        if (force || ++checks % 16 === 0 || monotime() - lastYield >= 4) {
          if (!root?.isConnected || tracker.version(root) !== version) return false;
          if (monotime() - lastYield >= 4) {
            await delay();
            lastYield = monotime();
            if (
              control.disposed || !isCurrent() || lastYield >= deadline || !root.isConnected ||
              tracker.version(root) !== version
            ) return false;
          }
        }
        return true;
      };
    }

    // Range 没有 scrollIntoView；逐个滚动其可滚动祖先，再校验命中矩形确实在屏内。
    async function scrollRange(range, checkpoint, scrollStyles) {
      const view = doc.defaultView;
      if (typeof range.getClientRects !== "function") return false;
      const firstRect = () => [...range.getClientRects()].find((rect) => rect.width && rect.height);
      let rect = firstRect();
      if (!rect) return false;
      let element = range.startContainer.nodeType === 1
        ? range.startContainer
        : range.startContainer.parentElement;
      const clips = [];
      for (; element && element !== doc.documentElement; element = element.parentElement) {
        if (!(await checkpoint())) return false;
        const style = scrollStyles.get(element) || view.getComputedStyle(element);
        const scrollX = /^(auto|scroll|overlay)$/.test(style.overflowX);
        const scrollY = /^(auto|scroll|overlay)$/.test(style.overflowY);
        const clipX = scrollX || /^(hidden|clip)$/.test(style.overflowX);
        const clipY = scrollY || /^(hidden|clip)$/.test(style.overflowY);
        if (!clipX && !clipY) continue;
        const box = element.getBoundingClientRect();
        if (scrollX || scrollY) {
          const left = scrollX && (rect.left < box.left || rect.right > box.right)
            ? rect.left - box.left - box.width / 2
            : 0;
          const top = scrollY && (rect.top < box.top || rect.bottom > box.bottom)
            ? rect.top - box.top - box.height / 2
            : 0;
          if (left || top) element.scrollBy({ left, top, behavior: "instant" });
          rect = firstRect();
          if (!rect) return false;
        }
        clips.push({ element, clipX, clipY });
      }
      const x = rect.left < 0 || rect.right > view.innerWidth ? rect.left - view.innerWidth / 2 : 0;
      const y = rect.top < 0 || rect.bottom > view.innerHeight
        ? rect.top - view.innerHeight / 2
        : 0;
      if (x || y) view.scrollBy({ left: x, top: y, behavior: "instant" });
      rect = firstRect();
      if (
        !rect || rect.bottom <= 0 || rect.top >= view.innerHeight || rect.right <= 0 ||
        rect.left >= view.innerWidth
      ) return false;
      for (const { element: parent, clipX, clipY } of clips) {
        if (!(await checkpoint())) return false;
        const box = parent.getBoundingClientRect();
        if (
          !(!clipX || rect.right > box.left && rect.left < box.right) ||
          !(!clipY || rect.bottom > box.top && rect.top < box.bottom)
        ) return false;
      }
      return await checkpoint(true);
    }

    async function locate(message) {
      const version = ++locateVersion;
      if (overlay) overlay.replaceChildren();
      highlight = null;
      let anchor = anchors.get(message.hitId);
      if (!anchor) return reply(message.id, false, "NOT_FOUND");
      const deadline = monotime() + limits.ms;
      let checkpoint = validationCheckpoint(
        anchor.root,
        anchor.version,
        deadline,
        () => version === locateVersion,
      );
      let scrollStyles = new WeakMap();
      if (!(await directValid(anchor, doc, tracker, checkpoint, scrollStyles))) {
        const recovered = await recover(anchor, deadline - monotime());
        if (!recovered || version !== locateVersion || control.disposed) {
          return reply(message.id, false, "SOURCE_CHANGED");
        }
        anchor = recovered.anchor;
        checkpoint = validationCheckpoint(
          anchor.root,
          anchor.version,
          deadline,
          () => version === locateVersion,
        );
        // 重定位拿到了新范围，须重新核验。原范围已通过时无需再遍历整条祖先链。
        scrollStyles = new WeakMap();
        if (!(await directValid(anchor, doc, tracker, checkpoint, scrollStyles))) {
          return reply(message.id, false, "SOURCE_CHANGED");
        }
      }
      // 异步核验返回前仍可能收到新请求或页面变更，滚动前再核对代次和节点版本。
      if (!(await checkpoint(true))) {
        return reply(message.id, false, "SOURCE_CHANGED");
      }
      anchors.set(message.hitId, anchor);
      if (!(await scrollRange(anchor.range, checkpoint, scrollStyles))) {
        return reply(message.id, false, "NOT_FOUND");
      }
      showControls(message.navigation);
      highlight = anchor;
      paint();
      reply(message.id, true, { located: true });
    }

    async function extract(message) {
      const requested = message.blockIds;
      if (
        !Array.isArray(requested) || requested.length > 100 ||
        requested.some((id) => typeof id !== "string") ||
        new Set(requested).size !== requested.length
      ) {
        return reply(message.id, false, "INVALID_OPTIONS");
      }
      const budget = typeof message.maxBytes === "number" && Number.isFinite(message.maxBytes)
        ? Math.max(0, Math.min(HARD.extractBytes, Math.floor(message.maxBytes)))
        : HARD.extractBytes;
      let used = 0;
      const deadline = monotime() + limits.ms;
      const result = { blocks: [], failures: [] };
      const verified = new Map();
      for (const blockId of requested) {
        if (control.disposed) return;
        if (monotime() >= deadline) {
          result.failures.push({ blockId, reason: "TIMEOUT" });
          continue;
        }
        const block = blocks.get(blockId);
        if (!block) {
          result.failures.push({ blockId, reason: "NOT_FOUND" });
          continue;
        }
        if (block.text === null) {
          result.failures.push({ blockId, reason: "LIMIT" });
          continue;
        }
        let firstAnchor = anchors.get(block.hits[0].hitId);
        const checkpoint = validationCheckpoint(block.root, block.version, deadline);
        const blockValid = block.root.isConnected &&
          tracker.version(block.root) === block.version &&
          await nodesReadable(block.nodes, block.root, doc, checkpoint) && await checkpoint(true);
        if (!blockValid) {
          if (monotime() >= deadline) {
            result.failures.push({ blockId, reason: "TIMEOUT" });
            continue;
          }
          const recovered = firstAnchor && await recover(firstAnchor, deadline - monotime());
          if (!recovered || recovered.block.text !== block.text) {
            result.failures.push({ blockId, reason: "SOURCE_CHANGED" });
            continue;
          }
          firstAnchor = recovered.anchor;
          anchors.set(block.hits[0].hitId, firstAnchor);
          block.root = firstAnchor.root;
          block.version = firstAnchor.version;
          block.nodes = recovered.block.nodes;
        }
        const cost = utf8Length(block.text);
        if (used + cost > budget) {
          result.failures.push({ blockId, reason: "LIMIT" });
          continue;
        }
        used += cost;
        result.blocks.push({ blockId, text: block.text });
        verified.set(blockId, { root: block.root, version: block.version });
      }
      // 等待其他段复核期间，已读取段仍可能变化；回复前逐项同步再核对一次。
      for (let index = result.blocks.length - 1; index >= 0; index--) {
        const item = result.blocks[index];
        const snapshot = verified.get(item.blockId);
        if (!snapshot.root.isConnected || tracker.version(snapshot.root) !== snapshot.version) {
          result.blocks.splice(index, 1);
          result.failures.push({ blockId: item.blockId, reason: "SOURCE_CHANGED" });
        }
      }
      reply(message.id, true, result);
    }

    function handle(message) {
      if (!message || typeof message !== "object" || control.disposed) return;
      if (message.action === "start") {
        void start(message);
        return;
      }
      if (!matchesTuple(message)) return;
      armIdle();
      switch (message.action) {
        case "activity":
          // 仅后台收到新的用户活动时发送，无须应答或读取正文。
          break;
        case "chunkAck":
          if (typeof message.chunkId === "string" && activeAck?.chunkId === message.chunkId) {
            activeAck(message.accepted === true);
          }
          break;
        case "cancel":
          control.cancelled = true;
          activeAck?.(false);
          reply(message.id, true, { cancelled: true });
          break;
        case "locate":
          void locate(message);
          break;
        case "clear":
          locateVersion++;
          clearVisuals();
          reply(message.id, true, { cleared: true });
          break;
        case "controlError": {
          if (!CONTROL_ERRORS.has(message.code) || !toolbar?.isConnected) break;
          const status = toolbar.querySelector('[data-role="navigation-status"]');
          status.textContent = labels.navigationFailed || "!";
          status.hidden = false;
          break;
        }
        case "extract":
          void extract(message);
          break;
        case "dispose":
          reply(message.id, true, { disposed: true });
          dispose();
          break;
        default:
          reply(message.id, false, "INVALID_OPTIONS");
      }
    }

    doc.defaultView.addEventListener("pagehide", onPageHide, { once: true });
    armIdle();
    return { handle, dispose };
  }

  function connect() {
    const api = globalThis.chrome?.runtime;
    const doc = globalThis.document;
    if (
      !api?.connect || !doc?.documentElement || globalThis.top !== globalThis ||
      !/^https?:$/.test(globalThis.location?.protocol || "")
    ) return;
    const port = api.connect({ name: PORT_NAME });
    const session = createSession(doc, (message) => port.postMessage(message), () => {
      port.onMessage.removeListener(session.handle);
      port.onDisconnect.removeListener(session.dispose);
      try {
        port.disconnect();
      } catch (_) { /* 端口可能已关闭。 */ }
    });
    port.onMessage.addListener(session.handle);
    port.onDisconnect.addListener(session.dispose);
  }

  globalThis.BrowserToolboxTabFullTextScanner = Object.freeze({ connect, createSession });
  connect();
})();
