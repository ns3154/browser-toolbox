// SPDX-License-Identifier: GPL-3.0-or-later
// 按用户授权的一次范围读取原文档；不注入页面节点，也不发起网络请求。
(function () {
  if (globalThis.BrowserToolboxMarkdownReader) return;
  const MAX_NODES = 50000, MAX_DEPTH = 100, MAX_CELLS = 50000, MAX_BYTES = 2 * 1024 * 1024;
  const MAX_TIME = 5000, MAX_RULES = 16;
  const REGION_ATTRIBUTES = [
    "id",
    "class",
    "role",
    "hidden",
    "aria-hidden",
    "aria-modal",
    "style",
    "contenteditable",
    "open",
  ];
  const initialDocument = document;
  const initialRoot = document.documentElement;
  let marker = null;
  const imageSessions = new Map();
  // 读取器作为单个脚本注入，网址检查与 markdown_contract.js 保持一致。
  // 查询名允许前后缀，路径段只匹配完整字段，保留 session-notes 等公开目录。
  const sensitiveName =
    /(?:token|(?:access|refresh|auth|id)[-_]?token|secret|(?:client|api)[-_]?secret|password|passwd|authorization|auth|api[-_]?key|access[-_]?key|private[-_]?key|secret[-_]?key|credential|signature|sig|session[-_]?id|session|jwt|code|state|key|sid)/;
  const sensitiveSegment = new RegExp(`^${sensitiveName.source}$`, "i");
  const SENSITIVE = new RegExp(`^policy$|(?:^|[-_.])${sensitiveName.source}(?:$|[-_.])`, "i");
  function sensitiveKey(key) {
    try {
      // URLSearchParams 已解码一次，继续核对二次编码的参数名。
      return SENSITIVE.test(/%[\da-f]{2}/i.test(key) ? decodeURIComponent(key) : key);
    } catch (_) {
      return true;
    }
  }
  function sensitiveRoute(value, label = "") {
    try {
      for (let i = 0; i < 2 && /%[\da-f]{2}/i.test(value); i++) value = decodeURIComponent(value);
      // 单页应用的片段也可能包含路径参数，如 #/session/标识。
      return value.split(/[?&;#/]/).some((part, index, parts) => {
        if (index > 0 && part && sensitiveSegment.test(parts[index - 1])) {
          return !label || label.includes(part);
        }
        const equal = part.indexOf("=");
        return equal > 0 && sensitiveKey(part.slice(0, equal)) &&
          (!label || label.includes(part.slice(equal + 1)));
      });
    } catch (_) {
      return true;
    }
  }
  const roles = new Set([
    "article",
    "main",
    "navigation",
    "complementary",
    "banner",
    "contentinfo",
    "region",
    "group",
  ]);
  const skipTags = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "IFRAME",
    "FRAME",
    "OBJECT",
    "EMBED",
    "CANVAS",
    "VIDEO",
    "AUDIO",
    "SVG",
    "SOURCE",
    "DIALOG",
  ]);
  const protectedTags = new Set(["INPUT", "TEXTAREA", "SELECT", "OPTION", "BUTTON"]);
  const containers = new Set([
    "ARTICLE",
    "MAIN",
    "SECTION",
    "DIV",
    "NAV",
    "ASIDE",
    "HEADER",
    "FOOTER",
    "FIGURE",
    "FIGCAPTION",
    "ADDRESS",
    "DETAILS",
    "SUMMARY",
  ]);
  const makeError = (code) => Object.assign(new Error(code), { code });
  function documentMarker({ create = false } = {}) {
    if (document !== initialDocument || document.documentElement !== initialRoot) return null;
    if (!marker && create) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      marker = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    return marker;
  }
  function normalizeSelection(text) {
    return String(text).replace(/\r\n?/g, "\n").replace(/[\u00a0\s]+/gu, " ").trim();
  }
  function protectedElement(el) {
    const editable = el.getAttribute("contenteditable");
    const role = (el.getAttribute("role") || "").toLowerCase();
    return protectedTags.has(el.tagName) ||
      (editable !== null && editable.toLowerCase() !== "false") ||
      el.isContentEditable || role === "textbox" || role === "searchbox";
  }
  function ignoredElement(el) {
    if (
      skipTags.has(el.tagName.toUpperCase()) || el.classList.contains("vimium-reset") ||
      protectedElement(el) || el.hidden || el.getAttribute("aria-hidden") === "true" ||
      el.getAttribute("aria-modal") === "true" ||
      (el.getAttribute("role") || "").toLowerCase() === "dialog"
    ) return true;
    const id = el.getAttribute("id") || "";
    if (/^(?:browser-toolbox|vimium)-(?:hud|ui|dialog|overlay|frame)/i.test(id)) return true;
    const style = getComputedStyle(el);
    return style.display === "none" || style.visibility === "hidden" ||
      style.visibility === "collapse";
  }
  function validateRules(input) {
    if (input === undefined) return [];
    if (!Array.isArray(input) || input.length > MAX_RULES) throw makeError("INVALID_RULES");
    const ids = new Set();
    const compound =
      /^(?:[a-z][a-z0-9-]*)?(?:#[A-Za-z_][A-Za-z0-9_-]*)?(?:\.[A-Za-z_][A-Za-z0-9_-]*)?(?:\[role=(?:article|main|navigation|complementary|banner|contentinfo|region|group)\])?$/;
    return input.map((rule) => {
      if (
        !rule || typeof rule !== "object" || Array.isArray(rule) || Object.keys(rule).some((key) =>
          !["id", "selector"].includes(key)
        ) ||
        typeof rule.id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(rule.id) || ids.has(rule.id) ||
        typeof rule.selector !== "string" || rule.selector.length > 160 || !rule.selector ||
        /[^A-Za-z0-9_.#\[\]= >-]/.test(rule.selector)
      ) throw makeError("INVALID_RULES");
      const normalized = rule.selector.trim().replace(/\s*>\s*/g, "> ").replace(/\s+/g, " ");
      const pieces = normalized.split(/(?:> )| /);
      if (
        !pieces.length || pieces.length > 4 ||
        pieces.some((part) => !part || !compound.test(part)) || /(?:^|>)\s*>|>$/.test(normalized)
      ) throw makeError("INVALID_RULES");
      ids.add(rule.id);
      return { id: rule.id, selector: normalized };
    });
  }
  function safeUrl(raw, base) {
    if (typeof raw !== "string" || !raw || raw.length > 16384) return null;
    try {
      const url = new URL(raw, base);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
      if (
        Array.from(url.searchParams.keys()).some(sensitiveKey) ||
        sensitiveRoute(url.pathname) || sensitiveRoute(url.hash)
      ) return null;
      return url.href;
    } catch (_) {
      return null;
    }
  }
  function sensitiveLabel(label, raw) {
    if (typeof label !== "string" || !label) return false;
    let decoded = label;
    for (let i = 0; i < 2; i++) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch (_) {
        break;
      }
    }
    if (/^(?:data:image\/|blob:)/i.test(decoded.trim())) return true;
    if (/https?:\/\/|#\//i.test(decoded) && sensitiveRoute(decoded)) return true;
    if (
      decoded.split(/[?&#;\s]/).some((part) => {
        const index = part.indexOf("=");
        return index > 0 && sensitiveKey(part.slice(0, index));
      })
    ) return true;
    try {
      const url = new URL(raw, document.baseURI);
      if (sensitiveRoute(url.hash, decoded) || sensitiveRoute(url.pathname, decoded)) return true;
      if (url.username && url.username.length >= 3 && decoded.includes(url.username)) return true;
      if (url.password && url.password.length >= 3 && decoded.includes(url.password)) return true;
      return Array.from(url.searchParams).some(([key, value]) =>
        sensitiveKey(key) && value.length >= 3 && decoded.includes(value)
      );
    } catch (_) {
      return false;
    }
  }
  function cleanSource(raw) {
    try {
      const url = new URL(raw);
      if (!/^https?:$/.test(url.protocol) || sensitiveRoute(url.pathname)) return undefined;
      url.username = "";
      url.password = "";
      for (const key of Array.from(url.searchParams.keys())) {
        if (sensitiveKey(key)) url.searchParams.delete(key);
      }
      if (sensitiveRoute(url.hash)) url.hash = "";
      return url.href;
    } catch (_) {
      return undefined;
    }
  }
  function publicHost(url) {
    const host = url.hostname.toLowerCase();
    if (
      !host || url.protocol !== "https:" || (url.port && url.port !== "443") || url.username ||
      url.password ||
      host.includes(":") || /^\d+(?:\.\d+){3}$/.test(host) || !host.includes(".") ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example)$/.test(host)
    ) return false;
    return true;
  }
  function classifyAsset(raw, base, kind) {
    if (typeof raw !== "string" || !raw || raw.length > MAX_BYTES) return { access: "blocked" };
    if (
      kind === "image" &&
      (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(raw) || /^blob:/i.test(raw))
    ) {
      return { access: "page", href: raw.length <= 1024 * 1024 ? raw : undefined };
    }
    let url;
    try {
      url = new URL(raw, base);
    } catch (_) {
      return { access: "blocked" };
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
      return { access: "blocked" };
    }
    const keys = Array.from(url.searchParams.keys());
    const secrets = keys.filter(sensitiveKey);
    const safePublicHref = safeUrl(url.href, base);
    if (!publicHost(url)) return { access: "blocked", publicHref: safePublicHref || undefined };
    if (secrets.length) {
      if (sensitiveRoute(url.pathname) || sensitiveRoute(url.hash)) return { access: "blocked" };
      // Key-Pair-Id 等配套字段不能单独当成签名，必须同时存在签名与过期参数。
      const temporary = secrets.every((key) =>
        /^(?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|signature|sig|key-pair-id|policy)$/i
          .test(key)
      ) &&
        secrets.some((key) =>
          /^(?:x-amz-signature|x-goog-signature|signature|sig)$/i.test(key) &&
          url.searchParams.get(key)?.trim()
        ) && keys.some((key) =>
          /^(?:x-amz-expires|x-goog-expires|expires|expiry)$/i.test(key) &&
          url.searchParams.get(key)?.trim()
        );
      return temporary ? { access: "temporary", href: url.href } : { access: "blocked" };
    }
    if (!safePublicHref) return { access: "blocked" };
    return { access: "public", href: url.href, publicHref: safePublicHref };
  }
  function roleOf(el) {
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role === "main") return "main";
    if (role === "article") return "article";
    if (role === "navigation") return "nav";
    if (role === "complementary") return "aside";
    if (role === "banner") return "header";
    if (role === "contentinfo") return "footer";
    return ({
      ARTICLE: "article",
      MAIN: "main",
      NAV: "nav",
      ASIDE: "aside",
      HEADER: "header",
      FOOTER: "footer",
      SECTION: "section",
    })[el.tagName] || "group";
  }
  function isFootnoteId(id) {
    return typeof id === "string" && /^[A-Za-z0-9:_.-]{1,100}$/.test(id) &&
      /^(?:fn(?:ote)?[:_.-]?\w|footnote[:_.-]?\w)/i.test(id);
  }
  function languageOf(el) {
    const tokens = `${el.getAttribute("class") || ""} ${
      el.firstElementChild?.getAttribute("class") || ""
    }`.split(/\s+/);
    for (const token of tokens) {
      const match = /^(?:language|lang)-([A-Za-z0-9_+.-]{1,32})$/.exec(token);
      if (match) return match[1];
    }
    return undefined;
  }
  function isFullySelected(range, node) {
    if (!range) return true;
    const parent = node.parentNode;
    if (!parent) return false;
    let index = 0;
    for (let previous = node.previousSibling; previous; previous = previous.previousSibling) {
      index++;
    }
    try {
      return range.isPointInRange(parent, index) && range.isPointInRange(parent, index + 1);
    } catch (_) {
      return false;
    }
  }
  function selectedTextNode(node, range) {
    let start = 0, end = node.data.length;
    if (range) {
      if (node === range.startContainer) start = range.startOffset;
      if (node === range.endContainer) end = range.endOffset;
    }
    if (end - start > MAX_BYTES) throw makeError("LIMIT_EXCEEDED");
    return node.data.slice(start, end);
  }
  function matchesRange(range, node) {
    if (!range) return true;
    try {
      return range.intersectsNode(node);
    } catch (_) {
      return false;
    }
  }
  function rangeStartsAtEnd(range, ancestor) {
    // 选区可能从上一列表项的文字末尾开始，该项只触及边界，不应占用首项编号。
    let node = range.startContainer;
    if (!ancestor.contains(node)) return false;
    if (node.nodeType === Node.TEXT_NODE) {
      if (range.startOffset !== node.data.length) return false;
    } else if (range.startOffset !== node.childNodes.length) return false;
    let depth = 0;
    while (node !== ancestor) {
      if (++depth > MAX_DEPTH) throw makeError("LIMIT_EXCEEDED");
      if (node.nextSibling) return false;
      node = node.parentNode;
    }
    return true;
  }
  function selectRange(scope, selectionText, rejectSelection) {
    const selection = getSelection();
    const has = selection && selection.rangeCount > 0 && !selection.isCollapsed;
    if (scope === "page") {
      if (rejectSelection && has) throw makeError("SELECTION_LOST");
      return null;
    }
    if (
      !has || selection.rangeCount !== 1 || typeof selectionText !== "string" ||
      normalizeSelection(selection.toString()) !== normalizeSelection(selectionText)
    ) throw makeError("SELECTION_LOST");
    const range = selection.getRangeAt(0).cloneRange();
    if (
      !document.body || !document.body.contains(range.commonAncestorContainer) || range.collapsed
    ) throw makeError("SELECTION_LOST");
    for (const start of [range.startContainer, range.endContainer]) {
      for (let el = start.nodeType === 1 ? start : start.parentElement; el; el = el.parentElement) {
        if (protectedElement(el)) throw makeError("SELECTION_LOST");
        if (el === document.body) break;
      }
    }
    return range;
  }
  function sameRange(a, b) {
    return !!a && !!b && a.startContainer === b.startContainer && a.startOffset === b.startOffset &&
      a.endContainer === b.endContainer && a.endOffset === b.endOffset;
  }
  async function capture(options = {}) {
    const { scope, expectedDocumentMarker, selectionText, rejectSelection = false } = options;
    if (
      !["page", "selection"].includes(scope) || !document.body || window !== window.top ||
      String(document.contentType).toLowerCase() !== "text/html"
    ) throw makeError("RESTRICTED_PAGE");
    if (!expectedDocumentMarker || documentMarker() !== expectedDocumentMarker) {
      throw makeError("SOURCE_CHANGED");
    }
    const rules = validateRules(options.rules);
    const range = selectRange(scope, selectionText, rejectSelection);
    const selectedValue = range ? normalizeSelection(getSelection().toString()) : "";
    const locationAtStart = location.href;
    const snapshot = { version: 1, scope, blocks: [], assets: [], warnings: [] };
    if (scope === "page") {
      const source = cleanSource(locationAtStart);
      const title = (document.title || "").slice(0, 4096);
      // 即使来源地址干净，标题也可能单独回显查询参数。
      snapshot.title = sensitiveLabel(title, locationAtStart) ? location.host : title;
      if (source) snapshot.source = source;
    }
    const targets = [], images = new Map(), regions = [], linkLabels = [];
    let regionsAvailable = typeof WeakRef === "function", regionBytes = 0;
    const remember = (element, blockId) => {
      if (!regionsAvailable || scope !== "page") return null;
      const attrs = REGION_ATTRIBUTES.map((name) => element.getAttribute(name));
      regionBytes += attrs.reduce((sum, value) => sum + (value?.length || 0), 64);
      if (regionBytes > MAX_BYTES) {
        regionsAvailable = false;
        regions.length = 0;
        return null;
      }
      const region = {
        element: new WeakRef(element),
        parent: element.parentElement ? new WeakRef(element.parentElement) : null,
        previous: element.previousSibling ? new WeakRef(element.previousSibling) : null,
        attrs,
        blockId,
        ruleApplicable: false,
      };
      regions.push(region);
      return region;
    };
    if (scope === "page") remember(document.documentElement, 0);
    let visited = 0, expandedCells = 0, textBytes = 0;
    const deadline = performance.now() + MAX_TIME;
    let changed = false;
    const selectedRoot = range
      ? (range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement)
      : document.body;
    const ancestors = [];
    for (let element = selectedRoot; element; element = element.parentElement) {
      ancestors.push(element);
    }
    const extensionNode = (node) =>
      node?.nodeType === Node.ELEMENT_NODE &&
      (node.classList.contains("vimium-reset") || node.closest(".vimium-reset"));
    const relevantMutations = (records) =>
      records.some((record) => {
        if (extensionNode(record.target)) return false;
        if (record.type !== "childList") return true;
        const nodes = [...record.addedNodes, ...record.removedNodes];
        return nodes.length === 0 || nodes.some((node) => !extensionNode(node));
      });
    const observer = new MutationObserver((records) => {
      changed ||= relevantMutations(records);
    });
    observer.observe(selectedRoot, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    if (range) {
      for (const ancestor of ancestors.slice(1)) {
        observer.observe(ancestor, {
          attributes: true,
          attributeFilter: [
            "style",
            "class",
            "hidden",
            "aria-hidden",
            "aria-modal",
            "contenteditable",
            "role",
            "open",
          ],
        });
      }
    }
    const stale = () =>
      changed || relevantMutations(observer.takeRecords()) ||
      ancestors.some((element, index) =>
        index + 1 < ancestors.length && element.parentElement !== ancestors[index + 1]
      ) ||
      !selectedRoot.isConnected || documentMarker() !== expectedDocumentMarker ||
      location.href !== locationAtStart;
    const warn = (code, blockId) => {
      const old = snapshot.warnings.find((item) => item.code === code && item.blockId === blockId);
      if (old) old.count++;
      else snapshot.warnings.push(blockId ? { code, blockId, count: 1 } : { code, count: 1 });
    };
    const block = (parent, kind, extra = {}) => {
      if (snapshot.blocks.length >= MAX_NODES) throw makeError("LIMIT_EXCEEDED");
      const value = { id: snapshot.blocks.length + 1, parent, kind, ...extra };
      snapshot.blocks.push(value);
      return value;
    };
    const paragraph = (context) => {
      if (!context.current) context.current = block(context.parent, "paragraph", { run: [] });
      return context.current;
    };
    const rowGroups = new Map();
    const rememberRow = (element, row) => {
      const group = element.parentElement;
      if (!rowGroups.has(group)) rowGroups.set(group, []);
      rowGroups.get(group).push(row);
    };
    const pendingCellBreaks = new WeakSet();
    const addText = (run, item) => {
      textBytes += item.text.length * 3;
      if (textBytes > MAX_BYTES * 3) throw makeError("LIMIT_EXCEEDED");
      if (!item.text && !["image", "break"].includes(item.kind)) return;
      // 只在下一段有实际内容时补换行，忽略段间缩进，已有的 br 不重复补。
      if (pendingCellBreaks.has(run)) {
        if (item.kind === "text" && /^[\t\r\n\f ]+$/.test(item.text)) return;
        pendingCellBreaks.delete(run);
        if (run.length && run.at(-1).kind !== "break" && item.kind !== "break") {
          run.push({ kind: "break", text: "" });
        }
      }
      run.push(item);
    };
    const addAsset = (kind, raw, label, loaded, element) => {
      const info = classifyAsset(raw, document.baseURI, kind);
      const id = snapshot.assets.length + 1;
      const asset = {
        id,
        kind,
        label: (label || (kind === "image" ? "图片" : "附件")).slice(0, 4096),
        access: info.access,
      };
      if (info.publicHref) asset.publicHref = info.publicHref;
      snapshot.assets.push(asset);
      if (info.href) {
        targets.push({ id, kind, href: info.href, access: info.access, loaded: !!loaded });
      }
      if (kind === "image" && element && loaded) {
        images.set(id, { element, src: element.currentSrc || element.src || "" });
      }
      return asset;
    };
    const boundedText = (root) => {
      const pending = [root];
      const parts = [];
      let size = 0;
      while (pending.length) {
        const node = pending.pop();
        if (++visited > MAX_NODES || performance.now() > deadline) {
          throw makeError("LIMIT_EXCEEDED");
        }
        if (node.nodeType === Node.TEXT_NODE) {
          size += node.data.length;
          if (size > MAX_BYTES) throw makeError("LIMIT_EXCEEDED");
          parts.push(node.data);
        } else {
          for (let child = node.lastChild; child; child = child.previousSibling) {
            pending.push(child);
          }
        }
      }
      return parts.join("");
    };
    const children = (node, frame, stack) => {
      for (let child = node.lastChild; child; child = child.previousSibling) {
        stack.push({ ...frame, node: child, depth: frame.depth + 1 });
      }
    };
    const rootContext = { parent: null, current: null };
    const stack = [{
      node: document.body,
      depth: 1,
      context: rootContext,
      marks: [],
      link: null,
      inlineKind: "text",
      table: null,
      row: null,
      cell: null,
    }];
    try {
      while (stack.length) {
        const frame = stack.pop(), node = frame.node;
        if (frame.endCellBlock) {
          pendingCellBreaks.add(frame.endCellBlock);
          continue;
        }
        if (++visited > MAX_NODES || frame.depth > MAX_DEPTH) throw makeError("LIMIT_EXCEEDED");
        if (performance.now() > deadline) throw makeError("TIMEOUT");
        if (visited % 300 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (stale()) throw makeError("SOURCE_CHANGED");
        }
        if (!matchesRange(range, node)) continue;
        if (node.nodeType === Node.TEXT_NODE) {
          const text = selectedTextNode(node, range);
          if (!text || (frame.table && !frame.cell)) continue;
          if (
            !frame.code && !frame.cell && !frame.direct && !frame.context.current &&
            /^\s+$/u.test(text)
          ) continue;
          if (frame.code) {
            frame.code.text += text;
            textBytes += text.length * 3;
            if (textBytes > MAX_BYTES * 3) throw makeError("LIMIT_EXCEEDED");
            continue;
          }
          const run = frame.cell
            ? frame.cell.run
            : frame.direct
            ? frame.direct.run
            : paragraph(frame.context).run;
          const kind = frame.link?.href || frame.link?.assetId
            ? frame.link.note ? "noteRef" : "link"
            : frame.inlineKind;
          const part = { kind, text };
          if (frame.marks.length) part.marks = frame.marks;
          if (frame.link?.href) part.href = frame.link.href;
          if (frame.link?.assetId) part.assetId = frame.link.assetId;
          if (frame.link?.parts) {
            frame.link.label += text;
            frame.link.parts.push(part);
          }
          addText(run, part);
          continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const el = node, tag = el.tagName.toUpperCase();
        if (range && protectedElement(el)) throw makeError("SELECTION_LOST");
        if (ignoredElement(el)) {
          if (tag === "TR" && frame.table && !frame.nestedTable) rememberRow(el, null);
          continue;
        }
        const region = remember(
          el,
          frame.code?.id || frame.table?.id || frame.direct?.id || frame.context.current?.id ||
            frame.context.parent || 0,
        );
        if (tag === "DETAILS" && !el.open) {
          let summary = el.firstElementChild;
          while (summary && summary.tagName !== "SUMMARY") summary = summary.nextElementSibling;
          if (summary) stack.push({ ...frame, node: summary, depth: frame.depth + 1 });
          continue;
        }
        if (frame.code) {
          if (tag === "BR") frame.code.text += "\n";
          else if (
            !/^(?:line-number|line-numbers|copy-button)$/i.test(el.getAttribute("class") || "")
          ) children(el, frame, stack);
          continue;
        }
        if (frame.table && frame.nestedTable && ["TABLE", "TR", "TD", "TH"].includes(tag)) {
          if ((tag === "TR" || tag === "TD" || tag === "TH") && frame.cell?.run.length) {
            addText(frame.cell.run, { kind: "break", text: "" });
          }
          children(el, frame, stack);
          continue;
        }
        if (frame.table && !frame.nestedTable) {
          if (tag === "TABLE") {
            frame.table.attrs.nested = true;
            warn("TABLE_SIMPLIFIED", frame.table.id);
            children(el, { ...frame, nestedTable: true }, stack);
            continue;
          }
          if (tag === "TR") {
            const row = [];
            rememberRow(el, row);
            frame.table.rows.push(row);
            children(el, { ...frame, row, cell: null }, stack);
            continue;
          }
          if ((tag === "TD" || tag === "TH") && frame.row) {
            const rowSpan = el.rowSpan ?? 1;
            const colSpan = Math.max(
              1,
              Number.parseInt(el.getAttribute("colspan") || "1", 10) || 1,
            );
            if ((expandedCells += colSpan) > MAX_CELLS) throw makeError("LIMIT_EXCEEDED");
            const cell = { header: tag === "TH", rowSpan, colSpan, run: [] };
            frame.row.push(cell);
            children(el, { ...frame, cell }, stack);
            continue;
          }
          if (!frame.cell) {
            children(el, frame, stack);
            continue;
          }
          if (/^(?:P|DIV|UL|OL|LI|DL|DD|DT|PRE|BLOCKQUOTE|H[1-6])$/.test(tag)) {
            const run = frame.cell.run;
            if (!pendingCellBreaks.has(run)) {
              while (run.at(-1)?.kind === "text" && /^[\t\r\n\f ]+$/.test(run.at(-1).text)) {
                run.pop();
              }
              pendingCellBreaks.add(run);
            }
            stack.push({ endCellBlock: run });
            frame.table.attrs.complex = true;
            warn("TABLE_SIMPLIFIED", frame.table.id);
          }
        }
        if (tag === "BR") {
          const run = frame.cell
            ? frame.cell.run
            : frame.direct
            ? frame.direct.run
            : paragraph(frame.context).run;
          addText(run, { kind: "break", text: "" });
          continue;
        }
        if (tag === "IMG") {
          const raw = el.currentSrc || el.getAttribute("src") || "";
          const alt = el.getAttribute("alt") || "";
          const width = el.naturalWidth || Number(el.getAttribute("width")) || 0;
          const height = el.naturalHeight || Number(el.getAttribute("height")) || 0;
          if (!alt && width > 0 && height > 0 && width <= 2 && height <= 2) {
            warn("TRACKING_PIXEL_SKIPPED");
            continue;
          }
          const label = sensitiveLabel(alt, raw) ||
              (frame.link?.raw && sensitiveLabel(alt, frame.link.raw))
            ? "图片"
            : alt || "图片";
          const asset = addAsset(
            "image",
            raw,
            label,
            el.complete && el.naturalWidth > 0 && el.naturalHeight > 0,
            el,
          );
          const run = frame.cell
            ? frame.cell.run
            : frame.direct
            ? frame.direct.run
            : paragraph(frame.context).run;
          const image = { kind: "image", text: asset.label, assetId: asset.id };
          if (frame.link?.href && !frame.link.note && !frame.link.assetId) {
            image.href = frame.link.href;
          }
          addText(run, image);
          continue;
        }
        if (tag === "A") {
          const raw = el.getAttribute("href") || "";
          const fragment = raw.startsWith("#") ? raw.slice(1) : "";
          let link = null;
          if (isFootnoteId(fragment)) link = { note: true, href: `#${fragment}` };
          else {
            const href = safeUrl(raw, document.baseURI);
            let attachment = false;
            try {
              attachment = !!raw &&
                (el.hasAttribute("download") ||
                  /\.(?:pdf|txt|csv)$/i.test(new URL(raw, document.baseURI).pathname));
            } catch (_) { /* 目标不是有效地址时只保留文字。 */ }
            if (attachment) {
              const asset = addAsset("attachment", raw, "附件", false, null);
              link = { href: asset.publicHref, assetId: asset.id, raw, label: "", parts: [] };
              linkLabels.push(link);
            } else if (href) link = { href };
            else if (raw) {
              // 地址被隐藏后，跨多个文本节点的链接文字仍可能回显原地址。
              link = { raw, label: "", parts: [] };
              linkLabels.push(link);
            }
          }
          children(el, { ...frame, link }, stack);
          continue;
        }
        if (["STRONG", "B", "EM", "I", "S", "DEL", "STRIKE"].includes(tag)) {
          const mark = ["STRONG", "B"].includes(tag)
            ? "bold"
            : ["EM", "I"].includes(tag)
            ? "italic"
            : "strike";
          children(el, {
            ...frame,
            marks: frame.marks.includes(mark) ? frame.marks : [...frame.marks, mark],
          }, stack);
          continue;
        }
        if (tag === "CODE") {
          children(el, { ...frame, inlineKind: "code" }, stack);
          continue;
        }
        if (
          (tag === "MATH" || /(?:^|\s)katex(?:\s|$)/.test(el.getAttribute("class") || "")) &&
          isFullySelected(range, el)
        ) {
          const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
          let tex = el.getAttribute("data-tex") || el.getAttribute("data-latex") ||
            el.getAttribute("alttext") || "";
          if (!tex && annotation) tex = boundedText(annotation);
          const hasSource = !!tex;
          if (!tex) tex = boundedText(el);
          if (tex.length > MAX_BYTES) throw makeError("LIMIT_EXCEEDED");
          const display = el.getAttribute("display") === "block" ||
            /(?:^|\s)katex-display(?:\s|$)/.test(el.getAttribute("class") || "");
          if (display && !frame.cell && !frame.direct) {
            frame.context.current = null;
            const math = block(frame.context.parent, "math", {
              text: tex,
              attrs: { display: true, source: hasSource },
            });
            if (!hasSource) warn("MATH_SOURCE_MISSING", math.id);
          } else {
            const run = frame.cell
              ? frame.cell.run
              : frame.direct
              ? frame.direct.run
              : paragraph(frame.context).run;
            addText(run, { kind: "math", text: tex, source: hasSource });
            if (!hasSource) {
              warn(
                "MATH_SOURCE_MISSING",
                frame.table?.id || frame.direct?.id || frame.context.current?.id,
              );
            }
          }
          continue;
        }
        if (frame.cell) {
          children(el, frame, stack);
          continue;
        }
        if (frame.direct) {
          children(el, frame, stack);
          continue;
        }
        // 只有能生成规则分组的节点才计入试算影响范围。
        if (region) region.ruleApplicable = true;
        const hit = rules.filter((rule) => el.matches(rule.selector)).map((rule) => rule.id);
        let context = frame.context;
        if (hit.length) {
          context.current = null;
          const group = block(context.parent, "group", {
            attrs: { role: "group", ruleIds: hit.join(",") },
          });
          if (region) region.blockId = group.id;
          context = { parent: group.id, current: null };
        }
        if (tag === "BODY") {
          children(el, { ...frame, context }, stack);
          continue;
        }
        const footnoteId = el.getAttribute("id");
        if (isFootnoteId(footnoteId)) {
          context.current = null;
          const value = block(context.parent, "footnote", {
            run: [],
            attrs: { label: footnoteId },
          });
          if (region) region.blockId = value.id;
          children(el, { ...frame, context, direct: value }, stack);
          continue;
        }
        if (containers.has(tag) || roles.has((el.getAttribute("role") || "").toLowerCase())) {
          context.current = null;
          const group = block(context.parent, "group", { attrs: { role: roleOf(el) } });
          if (region) region.blockId = group.id;
          children(el, { ...frame, context: { parent: group.id, current: null } }, stack);
          continue;
        }
        if (/^H[1-6]$/.test(tag) || tag === "P") {
          context.current = null;
          const heading = /^H[1-6]$/.test(tag);
          const value = block(
            context.parent,
            heading ? "heading" : "paragraph",
            heading ? { level: Number(tag[1]), run: [] } : { run: [] },
          );
          if (region) region.blockId = value.id;
          children(el, { ...frame, context, direct: value }, stack);
          continue;
        }
        if (tag === "PRE") {
          context.current = null;
          const lang = languageOf(el), attrs = lang ? { language: lang } : {};
          const value = block(context.parent, "code", { text: "", attrs });
          if (region) region.blockId = value.id;
          children(el, { ...frame, context, code: value }, stack);
          continue;
        }
        if (tag === "TABLE") {
          context.current = null;
          const value = block(context.parent, "table", {
            rows: [],
            attrs: {
              partial: !!range && !isFullySelected(range, el),
              nested: false,
              complex: false,
            },
          });
          if (region) region.blockId = value.id;
          if (value.attrs.partial) warn("TABLE_SIMPLIFIED", value.id);
          children(el, { ...frame, context, table: value }, stack);
          continue;
        }
        if (["UL", "OL", "LI", "BLOCKQUOTE"].includes(tag)) {
          context.current = null;
          const kind = tag === "LI" ? "item" : tag === "BLOCKQUOTE" ? "quote" : "list";
          let attrs;
          if (kind === "list") {
            attrs = { ordered: tag === "OL" };
            const start = Number.parseInt(el.getAttribute("start") || "1", 10);
            if (tag === "OL" && Number.isSafeInteger(start) && start >= 0 && start <= 1000000) {
              attrs.start = start;
              if (range && !el.hasAttribute("reversed")) {
                let skipped = 0, inspected = 0;
                for (const child of el.children) {
                  if (++inspected > MAX_NODES) throw makeError("LIMIT_EXCEEDED");
                  if (performance.now() > deadline) throw makeError("TIMEOUT");
                  if (child.tagName !== "LI") continue;
                  if (matchesRange(range, child) && !rangeStartsAtEnd(range, child)) break;
                  skipped++;
                }
                if (start + skipped > 1000000) throw makeError("LIMIT_EXCEEDED");
                attrs.start = start + skipped;
              }
            }
          } else if (kind === "item") {
            const checkbox = el.firstElementChild;
            if (
              checkbox?.tagName === "INPUT" &&
              checkbox.getAttribute("type")?.toLowerCase() === "checkbox" && checkbox.disabled
            ) attrs = { checked: checkbox.hasAttribute("checked") };
          }
          const value = block(context.parent, kind, attrs ? { attrs } : {});
          if (region) region.blockId = value.id;
          children(el, { ...frame, context: { parent: value.id, current: null } }, stack);
          continue;
        }
        if (tag === "HR") {
          context.current = null;
          block(context.parent, "rule");
          continue;
        }
        children(el, { ...frame, context }, stack);
      }
      // rowspan=0 延伸至本行组末尾。隐藏行占用原始跨度，但不在导出的表格里占行。
      for (const rows of rowGroups.values()) {
        const visible = [0];
        for (const row of rows) visible.push(visible.at(-1) + (row ? 1 : 0));
        for (const [index, row] of rows.entries()) {
          if (!row) continue;
          for (const cell of row) {
            if (cell.rowSpan === 1) continue;
            const end = cell.rowSpan ? Math.min(index + cell.rowSpan, rows.length) : rows.length;
            cell.rowSpan = visible[end] - visible[index];
            expandedCells += (cell.rowSpan - 1) * cell.colSpan;
            if (expandedCells > MAX_CELLS) throw makeError("LIMIT_EXCEEDED");
          }
        }
      }
      if (stale()) throw makeError("SOURCE_CHANGED");
      if (range) {
        const selection = getSelection();
        if (
          !selection || selection.rangeCount !== 1 || !sameRange(range, selection.getRangeAt(0)) ||
          selectedValue !== normalizeSelection(selection.toString())
        ) throw makeError("SELECTION_LOST");
      } else if (rejectSelection && getSelection() && !getSelection().isCollapsed) {
        throw makeError("SELECTION_LOST");
      }
      for (const link of linkLabels) {
        const asset = link.assetId ? snapshot.assets[link.assetId - 1] : null;
        if (sensitiveLabel(link.label, link.raw)) {
          const replacement = asset ? "附件" : "链接";
          if (asset) asset.label = replacement;
          link.parts.forEach((part, index) => {
            part.text = index === 0 ? replacement : "";
            if (index > 0) {
              part.kind = "text";
              delete part.href;
              delete part.assetId;
              delete part.marks;
            }
          });
        } else if (asset) asset.label = link.label.trim().slice(0, 4096) || "附件";
      }
      if (new TextEncoder().encode(JSON.stringify({ snapshot, targets })).byteLength > MAX_BYTES) {
        throw makeError("LIMIT_EXCEEDED");
      }
      const captureId = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      imageSessions.set(captureId, {
        marker: expectedDocumentMarker,
        images,
        location: locationAtStart,
        scope,
        regions: regionsAvailable ? regions : null,
        parents: snapshot.blocks.map(({ id, parent }) => [id, parent]),
      });
      if (imageSessions.size > 20) imageSessions.delete(imageSessions.keys().next().value);
      return { snapshot, targets, captureId };
    } finally {
      observer.disconnect();
    }
  }
  function imageElement({ captureId, assetId, expectedDocumentMarker }) {
    const session = imageSessions.get(captureId);
    if (
      !session || !expectedDocumentMarker || session.marker !== expectedDocumentMarker ||
      documentMarker() !== expectedDocumentMarker || location.href !== session.location
    ) throw makeError("SOURCE_CHANGED");
    const entry = session.images.get(assetId), el = entry?.element;
    if (
      !el || !el.isConnected || (el.currentSrc || el.src || "") !== entry.src || !el.complete ||
      !el.naturalWidth || !el.naturalHeight
    ) throw makeError("IMAGE_UNAVAILABLE");
    return el;
  }
  async function previewRules(
    { captureId, expectedDocumentMarker, rules: input, excludeRuleIds = [] } = {},
  ) {
    const session = imageSessions.get(captureId);
    if (
      !session || !expectedDocumentMarker || session.marker !== expectedDocumentMarker ||
      documentMarker() !== expectedDocumentMarker || location.href !== session.location
    ) throw makeError("SOURCE_CHANGED");
    if (session.scope !== "page") throw makeError("INVALID_OPTIONS");
    if (!session.regions) throw makeError("LIMIT_EXCEEDED");
    const rules = validateRules(input);
    if (
      !Array.isArray(excludeRuleIds) || excludeRuleIds.length > MAX_RULES ||
      new Set(excludeRuleIds).size !== excludeRuleIds.length ||
      excludeRuleIds.some((id) => typeof id !== "string" || !rules.some((rule) => rule.id === id))
    ) throw makeError("INVALID_RULES");
    const elements = session.regions.map((region) => region.element.deref());
    if (elements.some((element) => !element)) throw makeError("SOURCE_CHANGED");
    const tracked = new WeakSet(elements), deadline = performance.now() + MAX_TIME;
    let changed = false;
    const relevant = (records) =>
      records.some((record) =>
        record.type === "attributes"
          ? tracked.has(record.target)
          : [...record.addedNodes, ...record.removedNodes].some((node) => tracked.has(node))
      );
    const observer = new MutationObserver((records) => {
      changed ||= relevant(records);
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: REGION_ATTRIBUTES,
    });
    const verify = (index) => {
      const region = session.regions[index], element = elements[index];
      if (
        !element.isConnected || element.parentElement !== (region.parent?.deref() || null) ||
        element.previousSibling !== (region.previous?.deref() || null) ||
        REGION_ATTRIBUTES.some((name, i) => element.getAttribute(name) !== region.attrs[i])
      ) throw makeError("SOURCE_CHANGED");
    };
    const roots = rules.map(() => new Set()), counts = rules.map(() => 0);
    try {
      for (let i = 0; i < elements.length; i++) {
        if (performance.now() > deadline) throw makeError("TIMEOUT");
        if (i % 300 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (
            changed || relevant(observer.takeRecords()) ||
            imageSessions.get(captureId) !== session ||
            documentMarker() !== expectedDocumentMarker || location.href !== session.location
          ) throw makeError("SOURCE_CHANGED");
        }
        verify(i);
        for (let j = 0; j < rules.length; j++) {
          let matches = false;
          try {
            matches = elements[i].matches(rules[j].selector);
          } catch (_) {
            throw makeError("INVALID_RULES");
          }
          if (matches) {
            counts[j]++;
            if (session.regions[i].ruleApplicable) roots[j].add(session.regions[i].blockId);
          }
        }
      }
      const affected = (selectedRoots) => {
        let total = 0;
        const included = new Set(selectedRoots);
        for (const [id, parent] of session.parents) {
          if (performance.now() > deadline) throw makeError("TIMEOUT");
          if (included.has(0) || included.has(id) || (parent !== null && included.has(parent))) {
            included.add(id);
            total++;
          }
        }
        return total;
      };
      const results = rules.map((rule, index) => ({
        id: rule.id,
        count: counts[index],
        affectedBlocks: affected(roots[index]),
      }));
      const excludedRoots = new Set();
      for (const id of excludeRuleIds) {
        for (const root of roots[rules.findIndex((rule) => rule.id === id)]) {
          excludedRoots.add(root);
        }
      }
      const excludedBlocks = affected(excludedRoots);
      if (
        changed || relevant(observer.takeRecords()) || imageSessions.get(captureId) !== session ||
        documentMarker() !== expectedDocumentMarker || location.href !== session.location
      ) throw makeError("SOURCE_CHANGED");
      return { rules: results, excludedBlocks };
    } finally {
      observer.disconnect();
    }
  }
  function release(captureId) {
    imageSessions.delete(captureId);
  }
  globalThis.BrowserToolboxMarkdownReader = Object.freeze({
    documentMarker,
    capture,
    imageElement,
    previewRules,
    release,
  });
})();
