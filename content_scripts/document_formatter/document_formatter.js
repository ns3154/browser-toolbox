// 顶层原始文档格式化控制器：普通 HTML、iframe 和受限页面都保持原样。
(function () {
  const formatter = globalThis.BrowserToolboxDocumentFormatters;
  const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
  // 超过此字符数时跳过逐词法 token 着色，改用轻量文本/折叠渲染以避免超大文档产生海量 span。
  const LIGHT_HIGHLIGHT_MAX_CHARS = 200000;
  // 页内搜索高亮 DOM 节点上限，避免单字符搜索在超大文档中创建过多 mark 元素。
  const MAX_SEARCH_HIGHLIGHTS = 2000;
  let state = null;
  let initializing = false;

  const message = (key, values = null) => {
    const text = globalThis.BrowserToolboxI18n?.message(key) || key;
    if (!values) return text;
    return text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? "");
  };

  function formatName(kind) {
    return { json: "JSON", xml: "XML", css: "CSS", javascript: "JavaScript", java: "Java" }[kind] ||
      kind;
  }

  function formatByteSize(value) {
    const bytes = Math.max(0, Number(value) || 0);
    if (bytes < 1024) return `${bytes} ${message("documentFormatterBytes")}`;
    const kilobytes = bytes / 1024;
    return `${kilobytes < 10 ? kilobytes.toFixed(1) : Math.round(kilobytes)} KB`;
  }

  function formatStatus(kind, metadata, currentState = null) {
    const prefix = kind === "json"
      ? message("documentFormatterAutoFormatted")
      : `${formatName(kind)} ${message("documentFormatterTitleSuffix")}`;
    let status = `${prefix} · ${formatByteSize(metadata?.bytes)}`;
    if (currentState?.lightRender) {
      status += ` · ${message("documentFormatterLightRender")}`;
    }
    if (kind !== "json") return status;
    status += ` · ${metadata?.keys || 0} ${message("documentFormatterKeyCount")}`;
    if (metadata?.duplicateKeys > 0) {
      status += ` · ${message("documentFormatterDuplicateKeys")} ${metadata.duplicateKeys}`;
    }
    return status;
  }

  function formatMetadataPreview(metadata, currentState) {
    const kind = currentState?.kind || "document";
    let preview = `${formatName(kind)} · ${formatByteSize(metadata?.bytes)}`;
    if (kind === "json") {
      preview += ` · ${metadata?.keys || 0} ${message("documentFormatterKeyCount")}`;
      preview += ` · ${message("documentFormatterMaxDepth")} ${metadata?.maxDepth ?? 0}`;
    }
    return preview;
  }

  function isTopLevel() {
    try {
      return globalThis.top === globalThis;
    } catch (_) {
      return false;
    }
  }

  function readBodySource() {
    const body = document.body;
    if (!body) return "";
    const pre = body.children.length === 1 && body.firstElementChild?.tagName === "PRE"
      ? body.firstElementChild
      : null;
    return String(pre?.textContent ?? body.textContent ?? "");
  }

  function readSource() {
    const bodySource = readBodySource();
    if (!/^(?:application|text)\/[^;]*xml(?:;|$)/i.test(document.contentType || "")) {
      return bodySource;
    }
    // Chrome XML 查看器会在隐藏 source 节点保留解析后的源码树；只读取其序列化文本，避免
    // 重新请求当前 URL。声明和 DOCTYPE 若被浏览器查看器省略，则由原始页面恢复按钮保留查看器快照。
    const viewerSource = document.querySelector("#webkit-xml-viewer-source-xml");
    const serializer = globalThis.XMLSerializer ? new XMLSerializer() : null;
    const source = serializer && viewerSource
      ? Array.from(viewerSource.childNodes, (node) => serializer.serializeToString(node)).join("")
      : "";
    return source || bodySource;
  }

  function createElement(tagName) {
    return document.createElementNS?.(HTML_NAMESPACE, tagName) || document.createElement(tagName);
  }

  function createButton(label, handler, action = "") {
    const button = createElement("button");
    button.className = "browser-toolbox-document-toolbar-button";
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-label", label);
    button.title = label;
    if (action) button.dataset.documentAction = action;
    button.addEventListener("click", handler);
    return button;
  }

  function showFailureNotice(detail) {
    if (!document.body || document.querySelector(".browser-toolbox-document-notice")) return;
    const notice = createElement("div");
    notice.className = "browser-toolbox-document-notice browser-toolbox-themed";
    notice.setAttribute("role", "alert");
    const text = createElement("span");
    const reason = detail ? `: ${String(detail).slice(0, 240)}` : "";
    text.textContent = message("documentFormatterKeptOriginal") + reason;
    const close = createButton(message("close"), () => notice.remove());
    close.className = "browser-toolbox-document-notice-close";
    notice.append(text, close);
    document.body.append(notice);
  }

  function createToolbar(kind) {
    const toolbar = createElement("div");
    toolbar.className = "browser-toolbox-document-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", message("documentFormatterToolbar"));
    const status = createElement("span");
    status.className = "browser-toolbox-document-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const brand = createElement("div");
    brand.className = "browser-toolbox-document-brand";
    const icon = createElement("span");
    icon.className = "browser-toolbox-document-brand-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "{}";
    const label = createElement("strong");
    label.textContent = `${formatName(kind)} ${message("documentFormatterTitleSuffix")}`;
    brand.append(icon, label);
    const brandGroup = createElement("div");
    brandGroup.className = "browser-toolbox-document-brand-group";
    brandGroup.append(brand, status);
    toolbar.append(brandGroup);

    const actions = createElement("div");
    actions.className = "browser-toolbox-document-actions";
    toolbar.append(actions);

    const searchGroup = createElement("div");
    searchGroup.className = "browser-toolbox-document-search";
    const searchInput = createElement("input");
    searchInput.type = "search";
    searchInput.className = "browser-toolbox-document-search-input";
    searchInput.dataset.documentAction = "search-input";
    searchInput.placeholder = message("documentFormatterSearchPlaceholder");
    searchInput.setAttribute("aria-label", message("documentFormatterSearchPlaceholder"));
    const searchCount = createElement("span");
    searchCount.className = "browser-toolbox-document-search-count";
    searchCount.dataset.documentSearchCount = "true";
    searchCount.setAttribute("aria-live", "polite");
    const searchPrev = createButton("↑", () => stepSearch(-1), "search-prev");
    searchPrev.setAttribute("aria-label", message("documentFormatterSearchPrev"));
    searchPrev.title = message("documentFormatterSearchPrev");
    searchPrev.disabled = true;
    const searchNext = createButton("↓", () => stepSearch(1), "search-next");
    searchNext.setAttribute("aria-label", message("documentFormatterSearchNext"));
    searchNext.title = message("documentFormatterSearchNext");
    searchNext.disabled = true;
    let searchTimer = null;
    searchInput.addEventListener("input", () => {
      if (searchTimer != null) globalThis.clearTimeout(searchTimer);
      searchTimer = globalThis.setTimeout(() => {
        searchTimer = null;
        applySearchQuery(searchInput.value);
      }, 120);
    });
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (searchTimer != null) {
          globalThis.clearTimeout(searchTimer);
          searchTimer = null;
          applySearchQuery(searchInput.value);
        } else {
          stepSearch(event.shiftKey ? -1 : 1);
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (searchTimer != null) {
          globalThis.clearTimeout(searchTimer);
          searchTimer = null;
        }
        searchInput.value = "";
        applySearchQuery("");
        searchInput.blur();
      }
    });
    searchGroup.append(searchInput, searchCount, searchPrev, searchNext);
    actions.append(searchGroup);

    const indent = createElement("select");
    indent.setAttribute("aria-label", message("documentFormatterIndent"));
    for (const value of ["2", "4", "8", "tab"]) {
      const option = createElement("option");
      option.value = value;
      option.textContent = value === "tab"
        ? message("documentFormatterTab")
        : `${value} ${message("documentFormatterSpaces")}`;
      indent.append(option);
    }
    indent.addEventListener("change", () => render({ indent: indent.value }));
    actions.append(indent);

    if (kind === "json") {
      const sort = createElement("select");
      sort.setAttribute("aria-label", message("documentFormatterSortAria"));
      for (
        const [value, label] of [
          ["original", message("documentFormatterKeepOrder")],
          ["ascending", message("documentFormatterSortAscending")],
          ["descending", message("documentFormatterSortDescending")],
        ]
      ) {
        const option = createElement("option");
        option.value = value;
        option.textContent = label;
        sort.append(option);
      }
      sort.addEventListener("change", () => render({ sortOrder: sort.value }));
      actions.append(sort);
      actions.append(
        createButton(message("documentFormatterRepair"), () => repairMojibake(), "repair-mojibake"),
      );
      actions.append(
        createButton(message("documentFormatterUndoRepair"), () => undoRepair(), "undo-repair"),
      );
      toolbar._sort = sort;
    }
    const collapseButton = createButton(message("documentFormatterCollapse"), () => {
      if (!state) return;
      state.collapsedPaths.clear();
      state.expandedPaths.clear();
      render({ showingOriginal: false, collapseDepth: defaultCollapseDepth(state) });
    }, "collapse");
    const expandButton = createButton(message("documentFormatterExpand"), () => {
      if (!state) return;
      state.collapsedPaths.clear();
      state.expandedPaths.clear();
      render({ showingOriginal: false, collapseDepth: null });
    }, "expand");
    const collapseLevel = createElement("select");
    collapseLevel.dataset.documentAction = "collapse-depth";
    collapseLevel.setAttribute("aria-label", message("documentFormatterCollapseLevelAria"));
    const expandAllOption = createElement("option");
    expandAllOption.value = "";
    expandAllOption.textContent = message("documentFormatterExpandAllLevels");
    collapseLevel.append(expandAllOption);
    for (const level of [1, 2, 3]) {
      const option = createElement("option");
      option.value = String(level);
      option.textContent = message("documentFormatterCollapseLevelOption", { level });
      collapseLevel.append(option);
    }
    collapseLevel.addEventListener("change", () => {
      if (!state) return;
      state.collapsedPaths.clear();
      state.expandedPaths.clear();
      const depth = collapseLevel.value === ""
        ? null
        : defaultCollapseDepth(state) + (Number(collapseLevel.value) - 1);
      render({ showingOriginal: false, collapseDepth: depth });
    });
    actions.append(collapseButton, expandButton, collapseLevel);
    actions.append(createButton(message("documentFormatterCopy"), () => copyOutput(), "copy"));
    actions.append(
      createButton(message("documentFormatterDownload"), () => downloadOutput(), "download"),
    );
    const originalView = createButton(
      message("documentFormatterViewOriginal"),
      () => toggleOriginalView(),
      "toggle-original",
    );
    actions.append(originalView);
    actions.append(
      createButton(
        message("documentFormatterRestore"),
        () => restoreOriginal(),
        "restore-original",
      ),
    );
    toolbar._status = status;
    toolbar._indent = indent;
    toolbar._collapse = collapseButton;
    toolbar._expand = expandButton;
    toolbar._collapseLevel = collapseLevel;
    toolbar._searchInput = searchInput;
    toolbar._searchCount = searchCount;
    toolbar._searchPrev = searchPrev;
    toolbar._searchNext = searchNext;
    toolbar._originalView = originalView;
    toolbar._actions = actions;
    return toolbar;
  }

  function defaultCollapseDepth(currentState) {
    if (!currentState || currentState.kind === "json") return 1;
    const nodes = currentState.foldNodes || [];
    // 若外层仅有单一根容器（如 XML 根元素、Java 类或 JS IIFE）且内部含子块，保留外层展开、折叠子块。
    return nodes.length === 1 && nodes[0].children?.length > 0 ? 1 : 0;
  }

  function createMetadataPanel() {
    const details = createElement("details");
    details.className = "browser-toolbox-document-metadata";
    const summary = createElement("summary");
    const summaryLabel = createElement("span");
    summaryLabel.textContent = message("documentFormatterMetadata");
    const preview = createElement("span");
    preview.className = "browser-toolbox-document-metadata-preview";
    summary.append(summaryLabel, preview);
    const list = createElement("dl");
    details.append(summary, list);
    details._preview = preview;
    details._list = list;
    return details;
  }

  function renderMetadata(panel, metadata, currentState) {
    if (!panel?._list) return;
    if (panel._preview) panel._preview.textContent = formatMetadataPreview(metadata, currentState);
    const labels = {
      characters: "documentFormatterCharacters",
      bytes: "documentFormatterBytes",
      rootType: "documentFormatterRootType",
      objects: "documentFormatterObjects",
      arrays: "documentFormatterArrays",
      keys: "documentFormatterKeys",
      strings: "documentFormatterStrings",
      numbers: "documentFormatterNumbers",
      booleans: "documentFormatterBooleans",
      nulls: "documentFormatterNulls",
      maxDepth: "documentFormatterMaxDepth",
      duplicateKeys: "documentFormatterDuplicateKeys",
      duplicateKeyPositions: "documentFormatterDuplicateKeyPositions",
      unsafeNumbers: "documentFormatterUnsafeNumbers",
      contentType: "documentFormatterContentType",
      charset: "documentFormatterCharset",
      parseMs: "documentFormatterParseMs",
      renderMs: "documentFormatterRenderMs",
      sortOrder: "documentFormatterSortState",
      collapseDepth: "documentFormatterCollapseState",
      repairApplied: "documentFormatterRepairState",
    };
    panel._list.replaceChildren();
    const values = {
      ...metadata,
      contentType: currentState?.contentType || "",
      charset: currentState?.charset || "",
      collapseDepth: currentState?.collapseDepth == null
        ? message("documentFormatterExpanded")
        : currentState.collapseDepth,
      repairApplied: currentState?.repairApplied
        ? message("documentFormatterApplied")
        : message("documentFormatterNotApplied"),
    };
    for (const [key, labelKey] of Object.entries(labels)) {
      if (values[key] == null) continue;
      const name = createElement("dt");
      name.textContent = message(labelKey);
      const value = createElement("dd");
      value.textContent = typeof values[key] === "object"
        ? JSON.stringify(values[key])
        : String(values[key]);
      panel._list.append(name, value);
    }
  }

  function appendToken(root, text, kind) {
    const span = createElement("span");
    span.className = `browser-toolbox-token-${kind}`;
    span.textContent = text;
    root.append(span);
  }

  function appendHighlightedText(root, text, kind, lightRender = false) {
    const source = String(text);
    if (!source) return;
    if (lightRender) {
      root.append(document.createTextNode(source));
      return;
    }
    const fragment = document.createDocumentFragment();
    const pattern = kind === "css"
      ? /(\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[0-9a-f]{3,8}\b|\b\d+(?:\.\d+)?\b)/gi
      : /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b(?:true|false|null|class|interface|enum|record|public|private|protected|static|final|return|const|let|var|function|import|package|new|if|else|for|while)\b)/g;
    let last = 0;
    for (const match of source.matchAll(pattern)) {
      if (match.index > last) {
        fragment.append(document.createTextNode(source.slice(last, match.index)));
      }
      const token = match[0];
      const tokenKind = token.startsWith("/")
        ? "comment"
        : token.startsWith('"') || token.startsWith("'") || token.startsWith("`")
        ? "string"
        : /^\d/.test(token)
        ? "number"
        : "keyword";
      appendToken(fragment, token, tokenKind);
      last = match.index + token.length;
    }
    if (last < source.length) {
      fragment.append(document.createTextNode(source.slice(last)));
    }
    root.append(fragment);
  }

  function appendIndent(root, indent, level) {
    root.append(document.createTextNode(indent.repeat(level)));
  }

  function appendToggle(root, text, path, expanded, variant = "json") {
    const button = createElement("button");
    button.type = "button";
    button.className = variant === "json"
      ? "browser-toolbox-json-toggle"
      : "browser-toolbox-code-toggle";
    button.dataset.foldPath = path;
    button.textContent = text;
    button.setAttribute("aria-expanded", String(expanded));
    const labelKey = variant === "json"
      ? (expanded ? "documentFormatterCollapseNode" : "documentFormatterExpandNode")
      : (expanded ? "documentFormatterCollapse" : "documentFormatterExpand");
    button.setAttribute("aria-label", message(labelKey));
    button.title = button.getAttribute("aria-label");
    root.append(button);
  }

  function appendFoldableText(root, text, start, end, nodes, kind, lightRender = false) {
    let cursor = start;
    for (const node of nodes) {
      if (node.openStart > cursor) {
        appendHighlightedText(root, text.slice(cursor, node.openStart), kind, lightRender);
      }
      const collapsed = shouldCollapse(node.id, node.level);
      appendToggle(
        root,
        collapsed ? `${node.openText}…${node.closeText}` : node.openText,
        node.id,
        !collapsed,
        "code",
      );
      if (!collapsed) {
        appendFoldableText(
          root,
          text,
          node.openEnd,
          node.closeStart,
          node.children || [],
          kind,
          lightRender,
        );
        root.append(document.createTextNode(node.closeText));
      }
      cursor = node.closeEnd;
    }
    if (end > cursor) {
      appendHighlightedText(root, text.slice(cursor, end), kind, lightRender);
    }
  }

  function orderedEntries(node) {
    if (!state || !state.sortOrder || state.sortOrder === "original") return node.entries;
    return node.entries.map((entry, index) => ({ entry, index })).sort((left, right) => {
      const compare = formatter.compareCodePoints
        ? formatter.compareCodePoints(left.entry.keyValue, right.entry.keyValue)
        : left.entry.keyValue.localeCompare(right.entry.keyValue);
      return (state.sortOrder === "descending" ? -1 : 1) * compare || left.index - right.index;
    }).map(({ entry }) => entry);
  }

  function shouldCollapse(path, level) {
    if (state.searchExpandedPaths?.has(path) && !state.searchManualCollapsed?.has(path)) return false;
    if (state.expandedPaths.has(path)) return false;
    return state.collapsedPaths.has(path) ||
      (state.collapseDepth != null && level >= state.collapseDepth);
  }

  function collectJsonSearchExpandedPaths(node, path, lowerQuery, expanded) {
    if (!node) return false;
    if (node.kind === "literal" || node.kind === "number" || node.kind === "string") {
      return String(node.raw ?? "").toLowerCase().includes(lowerQuery);
    }
    let matched = false;
    if (node.kind === "object") {
      const items = orderedEntries(node);
      items.forEach((entry, index) => {
        const keyMatched = String(entry.key?.raw ?? "").toLowerCase().includes(lowerQuery);
        const valueMatched = collectJsonSearchExpandedPaths(
          entry.value,
          `${path}.${index}`,
          lowerQuery,
          expanded,
        );
        if (keyMatched || valueMatched) matched = true;
      });
    } else if (node.kind === "array") {
      node.items.forEach((item, index) => {
        if (collectJsonSearchExpandedPaths(item, `${path}.${index}`, lowerQuery, expanded)) {
          matched = true;
        }
      });
    }
    if (matched) expanded.add(path);
    return matched;
  }

  function collectFoldNodeSearchExpandedPaths(text, nodes, lowerQuery, expanded) {
    const lowerText = text.toLowerCase();
    const matches = [];
    let from = 0;
    while (from < lowerText.length) {
      const pos = lowerText.indexOf(lowerQuery, from);
      if (pos < 0) break;
      matches.push([pos, pos + lowerQuery.length]);
      from = pos + Math.max(1, lowerQuery.length);
    }
    if (matches.length === 0) return;
    // 二分判断区间 [start, end) 内是否存在搜索命中，避免大文档下 O(N*M) 遍历。
    const hasMatchInRange = (start, end) => {
      let low = 0;
      let high = matches.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const [mStart, mEnd] = matches[mid];
        if (mEnd <= start) low = mid + 1;
        else if (mStart >= end) high = mid - 1;
        else return true;
      }
      return false;
    };
    const visit = (list) => {
      let any = false;
      for (const node of list) {
        const childMatched = node.children?.length ? visit(node.children) : false;
        const bodyMatched = childMatched || hasMatchInRange(node.openEnd, node.closeStart);
        if (bodyMatched) {
          expanded.add(node.id);
          any = true;
        }
      }
      return any;
    };
    visit(nodes);
  }

  function computeSearchExpandedPaths(currentState) {
    const expanded = new Set();
    const query = (currentState?.searchQuery || "").trim();
    if (!query || currentState.showingOriginal) return expanded;
    const lowerQuery = query.toLowerCase();
    if (currentState.kind === "json" && currentState.root) {
      collectJsonSearchExpandedPaths(currentState.root, "root", lowerQuery, expanded);
    } else if (currentState.foldNodes?.length > 0 && !currentState.baseMetadata?.conservative) {
      collectFoldNodeSearchExpandedPaths(
        currentState.formatted || "",
        currentState.foldNodes,
        lowerQuery,
        expanded,
      );
    }
    return expanded;
  }

  function updateSearchControls() {
    if (!state?.toolbar) return;
    const query = (state.searchQuery || "").trim();
    const total = state.searchTotalMatches || 0;
    const marks = state.searchMatches || [];
    if (!query) {
      state.toolbar._searchCount.textContent = "";
      state.toolbar._searchPrev.disabled = true;
      state.toolbar._searchNext.disabled = true;
      return;
    }
    if (total === 0) {
      state.toolbar._searchCount.textContent = message("documentFormatterSearchNoMatch");
      state.toolbar._searchPrev.disabled = true;
      state.toolbar._searchNext.disabled = true;
      return;
    }
    const active = marks.length > 0 ? Math.min(state.searchIndex + 1, marks.length) : 0;
    const suffix = total > marks.length ? `+` : "";
    state.toolbar._searchCount.textContent = `${active}/${marks.length}${suffix}`;
    state.toolbar._searchPrev.disabled = marks.length === 0;
    state.toolbar._searchNext.disabled = marks.length === 0;
  }

  function setActiveSearchMatch(index, scroll = true) {
    if (!state) return;
    const marks = state.searchMatches || [];
    if (marks.length === 0) {
      state.searchIndex = -1;
      updateSearchControls();
      return;
    }
    const normalized = ((index % marks.length) + marks.length) % marks.length;
    if (state.searchIndex >= 0 && state.searchIndex < marks.length) {
      marks[state.searchIndex].classList.remove("browser-toolbox-search-match-active");
    }
    state.searchIndex = normalized;
    const target = marks[normalized];
    target.classList.add("browser-toolbox-search-match-active");
    if (scroll) {
      target.scrollIntoView?.({ block: "center", inline: "nearest" });
    }
    updateSearchControls();
  }

  function applySearchHighlights(container, query) {
    const marks = [];
    let totalMatches = 0;
    const trimmed = (query || "").trim();
    if (!trimmed || !container) return { marks, totalMatches };
    const lowerQuery = trimmed.toLowerCase();
    const textNodes = [];
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let current;
    while ((current = walker.nextNode())) {
      if (current.nodeValue && current.nodeValue.toLowerCase().includes(lowerQuery)) {
        textNodes.push(current);
      }
    }
    for (const textNode of textNodes) {
      const value = textNode.nodeValue;
      const lowerValue = value.toLowerCase();
      let cursor = 0;
      let pos = lowerValue.indexOf(lowerQuery, cursor);
      if (pos < 0) continue;
      if (marks.length >= MAX_SEARCH_HIGHLIGHTS) {
        while (pos >= 0) {
          totalMatches++;
          pos = lowerValue.indexOf(lowerQuery, pos + lowerQuery.length);
        }
        continue;
      }
      const fragment = document.createDocumentFragment();
      while (pos >= 0) {
        totalMatches++;
        if (marks.length < MAX_SEARCH_HIGHLIGHTS) {
          if (pos > cursor) fragment.append(document.createTextNode(value.slice(cursor, pos)));
          const mark = createElement("mark");
          mark.className = "browser-toolbox-search-match";
          mark.textContent = value.slice(pos, pos + trimmed.length);
          fragment.append(mark);
          marks.push(mark);
          cursor = pos + trimmed.length;
        }
        pos = lowerValue.indexOf(lowerQuery, pos + lowerQuery.length);
      }
      if (cursor < value.length) {
        fragment.append(document.createTextNode(value.slice(cursor)));
      }
      textNode.parentNode?.replaceChild(fragment, textNode);
    }
    return { marks, totalMatches };
  }

  function applySearchQuery(query) {
    if (!state) return;
    state.searchQuery = String(query || "");
    state.searchManualCollapsed?.clear();
    state.searchIndex = 0;
    render({ _scrollSearch: true });
  }

  function stepSearch(delta) {
    if (!state || !state.searchMatches?.length) return;
    setActiveSearchMatch((state.searchIndex ?? 0) + delta, true);
  }

  function appendJsonNode(root, node, level, path, indent) {
    if (node.kind === "literal" || node.kind === "number" || node.kind === "string") {
      appendToken(root, node.raw, node.kind === "literal" ? "keyword" : node.kind);
      return;
    }
    const isObject = node.kind === "object";
    const items = isObject ? orderedEntries(node) : node.items;
    const open = isObject ? "{" : "[";
    const close = isObject ? "}" : "]";
    if (items.length === 0) {
      root.append(document.createTextNode(open + close));
      return;
    }
    const collapsed = shouldCollapse(path, level);
    appendToggle(root, collapsed ? `${open}…${close}` : open, path, !collapsed);
    if (collapsed) return;
    items.forEach((item, index) => {
      root.append(document.createTextNode("\n"));
      appendIndent(root, indent, level + 1);
      if (isObject) {
        appendToken(root, item.key.raw, "key");
        root.append(document.createTextNode(": "));
        appendJsonNode(root, item.value, level + 1, `${path}.${index}`, indent);
      } else {
        appendJsonNode(root, item, level + 1, `${path}.${index}`, indent);
      }
      if (index < items.length - 1) root.append(document.createTextNode(","));
    });
    root.append(document.createTextNode("\n"));
    appendIndent(root, indent, level);
    root.append(document.createTextNode(close));
  }

  function updateFoldToolbarVisibility() {
    if (!state?.toolbar) return;
    const hasFoldable = state.kind === "json" || (state.foldNodes?.length || 0) > 0;
    if (state.toolbar._collapse) state.toolbar._collapse.hidden = !hasFoldable;
    if (state.toolbar._expand) state.toolbar._expand.hidden = !hasFoldable;
    if (state.toolbar._collapseLevel) {
      state.toolbar._collapseLevel.hidden = !hasFoldable;
      if (state.collapseDepth == null) {
        state.toolbar._collapseLevel.value = "";
      } else {
        const relativeLevel = state.collapseDepth - defaultCollapseDepth(state) + 1;
        state.toolbar._collapseLevel.value = ["1", "2", "3"].includes(String(relativeLevel))
          ? String(relativeLevel)
          : "";
      }
    }
  }

  function render(overrides = {}) {
    if (!state) return;
    const scrollSearch = overrides._scrollSearch === true;
    const { _scrollSearch: _, ...restOverrides } = overrides;
    Object.assign(state, restOverrides);
    if (state.showingOriginal) {
      state.lightRender = false;
      state.searchExpandedPaths = new Set();
      state.output.replaceChildren(document.createTextNode(state.originalSource));
      const { marks, totalMatches } = applySearchHighlights(state.output, state.searchQuery);
      state.searchMatches = marks;
      state.searchTotalMatches = totalMatches;
      if (marks.length > 0) setActiveSearchMatch(state.searchIndex || 0, scrollSearch);
      else updateSearchControls();
      state.toolbar._originalView.textContent = message("documentFormatterRestoreView");
      state.toolbar._status.textContent = message("documentFormatterShowingOriginal");
      updateFoldToolbarVisibility();
      return;
    }
    const options = {
      indent: state.indent === "tab" ? "\t" : undefined,
      indentSize: Number(state.indent),
      sortOrder: state.sortOrder,
      collapseDepth: state.collapseDepth,
    };
    const cacheKey = `${state.indent}|${state.sortOrder}|${state.repairApplied}`;
    try {
      const started = globalThis.performance?.now?.() ?? Date.now();
      let fullMetadata = state.baseMetadata;
      if (state.formatCacheKey !== cacheKey || state.formatCacheSource !== state.workingSource) {
        const fullResult = formatter.formatDocument(state.workingSource, state.kind, {
          ...options,
          collapseDepth: null,
        });
        state.formatted = fullResult.formatted;
        state.root = fullResult.root || null;
        state.foldNodes = fullResult.foldNodes || [];
        state.baseMetadata = fullResult.metadata;
        state.formatCacheKey = cacheKey;
        state.formatCacheSource = state.workingSource;
        fullMetadata = fullResult.metadata;
      }
      state.lightRender = state.kind !== "json" &&
        (state.formatted?.length || 0) > LIGHT_HIGHLIGHT_MAX_CHARS;
      state.searchExpandedPaths = computeSearchExpandedPaths(state);
      const fragment = document.createDocumentFragment();
      if (state.kind === "json" && state.root) {
        appendJsonNode(fragment, state.root, 0, "root", formatter.resolveIndent(options));
      } else if (state.foldNodes?.length > 0 && !fullMetadata?.conservative) {
        appendFoldableText(
          fragment,
          state.formatted,
          0,
          state.formatted.length,
          state.foldNodes,
          state.kind,
          state.lightRender,
        );
      } else {
        appendHighlightedText(fragment, state.formatted, state.kind, state.lightRender);
      }
      state.output.replaceChildren(fragment);
      const { marks, totalMatches } = applySearchHighlights(state.output, state.searchQuery);
      state.searchMatches = marks;
      state.searchTotalMatches = totalMatches;
      if (marks.length > 0) setActiveSearchMatch(state.searchIndex || 0, scrollSearch);
      else updateSearchControls();
      state.metadata = {
        ...fullMetadata,
        renderMs: (globalThis.performance?.now?.() ?? Date.now()) - started,
      };
      updateFoldToolbarVisibility();
      renderMetadata(state.metadataPanel, state.metadata, state);
      state.toolbar._originalView.textContent = message("documentFormatterViewOriginal");
      state.toolbar._status.textContent = formatStatus(state.kind, fullMetadata, state);
    } catch (error) {
      state.formatted = state.workingSource;
      state.foldNodes = [];
      state.formatCacheKey = "";
      state.lightRender = false;
      state.searchMatches = [];
      state.searchTotalMatches = 0;
      state.output.replaceChildren(document.createTextNode(state.workingSource));
      updateFoldToolbarVisibility();
      updateSearchControls();
      state.toolbar._status.textContent = `${
        message("documentFormatterKeptOriginal")
      }: ${error.message}`;
    }
  }

  function exportText(view) {
    return view.showingOriginal ? view.originalSource : view.formatted;
  }

  async function copyOutput() {
    const view = state;
    if (!view) return;
    try {
      await navigator.clipboard.writeText(exportText(view));
      view.toolbar._status.textContent = message("documentFormatterCopied");
    } catch (_) {
      view.toolbar._status.textContent = message("documentFormatterCopyUnavailable");
    }
  }

  function downloadOutput() {
    if (!state) return;
    const mime = state.kind === "json"
      ? "application/json;charset=utf-8"
      : "text/plain;charset=utf-8";
    const blob = new Blob([exportText(state)], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = createElement("a");
    anchor.href = url;
    anchor.download = downloadFilename(state.kind);
    anchor.click();
    URL.revokeObjectURL(url);
    state.toolbar._status.textContent = message("documentFormatterDownloaded");
  }

  function downloadFilename(kind) {
    if (kind === "json") return `browser-toolbox-${Date.now()}.json`;
    const original = String(location.pathname || "").split("/").at(-1)
      ?.replace(/[^a-zA-Z0-9._-]/g, "") || "formatted";
    return original.includes(".") ? `${original}.formatted.txt` : `formatted.${kind}.txt`;
  }

  function repairMojibake() {
    if (!state || state.kind !== "json") return;
    const candidate = formatter.repairMojibake(state.workingSource);
    if (!candidate.changed) {
      state.toolbar._status.textContent = message("documentFormatterNoRepair");
      return;
    }
    const preview = [
      message("documentFormatterRepairConfirm"),
      `${message("documentFormatterRepairPreviewCount")}: ${candidate.count}`,
      `${message("documentFormatterRepairPreviewBefore")}: ${candidate.previewBefore}`,
      `${message("documentFormatterRepairPreviewAfter")}: ${candidate.previewAfter}`,
    ].join("\n\n");
    if (!globalThis.confirm?.(preview)) return;
    state.workingSource = candidate.value;
    state.repairApplied = true;
    render();
    state.toolbar._status.textContent += ` · ${message("documentFormatterRepairApplied")}`;
  }

  function undoRepair() {
    if (!state?.repairApplied) return;
    state.workingSource = state.originalSource;
    state.repairApplied = false;
    render();
  }

  function toggleOriginalView() {
    if (!state) return;
    state.showingOriginal = !state.showingOriginal;
    render();
  }

  function restoreOriginal() {
    if (!state) return;
    document.body.classList.remove("browser-toolbox-document-formatted", "browser-toolbox-themed");
    document.body.replaceChildren(
      ...state.originalBodyChildren.map((node) => node.cloneNode(true)),
    );
    state = null;
  }

  function start(kind, source, documentSettings) {
    let result;
    try {
      result = formatter.formatDocument(source, kind);
    } catch (error) {
      showFailureNotice(error.message);
      return;
    }
    if (result.skipped) return;
    const body = document.body;
    if (!body) return;
    const output = createElement("pre");
    output.className = "browser-toolbox-document-output";
    // 折叠切换改用单一事件委托，避免大文档中为数千个节点分别绑定监听器。
    output.addEventListener("click", (event) => {
      if (!state) return;
      const button = event.target?.closest?.("button[data-fold-path]");
      if (!button || !output.contains(button)) return;
      const path = button.dataset.foldPath;
      const expanded = button.getAttribute("aria-expanded") === "true";
      if (expanded) {
        state.collapsedPaths.add(path);
        state.expandedPaths.delete(path);
        // 若当前搜索自动展开了该节点，用户手动点击折叠时解除本次搜索强制展开。
        if (state.searchExpandedPaths?.has(path)) state.searchManualCollapsed.add(path);
      } else {
        state.collapsedPaths.delete(path);
        state.searchManualCollapsed.delete(path);
        state.expandedPaths.add(path);
      }
      render();
    });
    const toolbar = createToolbar(kind);
    const metadataPanel = createMetadataPanel();
    state = {
      kind,
      originalSource: source,
      originalBodyChildren: Array.from(body.childNodes, (node) => node.cloneNode(true)),
      workingSource: source,
      formatted: result.formatted,
      root: result.root || null,
      foldNodes: result.foldNodes || [],
      baseMetadata: result.metadata,
      formatCacheKey: "",
      formatCacheSource: null,
      output,
      toolbar,
      metadataPanel,
      indent: "2",
      sortOrder: documentSettings?.json?.defaultSort || "original",
      collapseDepth: kind === "json" ? (documentSettings?.json?.defaultCollapseDepth ?? null) : null,
      collapsedPaths: new Set(),
      expandedPaths: new Set(),
      searchQuery: "",
      searchExpandedPaths: new Set(),
      searchManualCollapsed: new Set(),
      searchMatches: [],
      searchTotalMatches: 0,
      searchIndex: 0,
      lightRender: false,
      repairApplied: false,
      showingOriginal: false,
      metadata: result.metadata,
      contentType: document.contentType || "",
      charset: document.characterSet || "",
    };
    toolbar._indent.value = state.indent;
    if (toolbar._sort) toolbar._sort.value = state.sortOrder;
    body.classList.add("browser-toolbox-document-formatted", "browser-toolbox-themed");
    body.replaceChildren(toolbar, metadataPanel, output);
    render();
  }

  async function runInit() {
    if (!isTopLevel() || !document.body) return;
    if (state || document.querySelector(".browser-toolbox-document-toolbar")) return;
    // 普通 HTML 文档无需进入设置加载或读取正文，提前返回以消除首屏异步与克隆开销。
    const detection = { contentType: document.contentType, url: location.href };
    const kind = formatter.detectDocument(detection);
    if (!kind) return;
    const settingsClient = globalThis.BrowserToolboxSettingsRuntimeClientInstance;
    if (!settingsClient?.ensureLoaded) return;
    let settings;
    try {
      settings = await settingsClient.ensureLoaded(location.href, { readonly: true });
    } catch (_) {
      return;
    }
    const documentSettings = settings?.tools?.documentFormatter;
    if (
      settings?.tools?.enabled === false ||
      settings?.effectiveModules?.documentFormatter === false ||
      documentSettings?.enabled === false || documentSettings?.autoFormat?.[kind] === false
    ) return;
    const source = readSource();
    if (!source) return;
    const bytes = formatter.byteLength(source);
    const { autoBytes, maxBytes } = formatter.documentSizeLimits(kind, documentSettings?.maxAutoBytes);
    if (bytes > maxBytes) {
      const locale = globalThis.BrowserToolboxI18n?.locale?.();
      const values = {
        format: formatName(kind),
        size: formatter.formatLimitBytes(bytes, locale),
        limit: formatter.formatLimitBytes(maxBytes, locale),
      };
      showFailureNotice(message("documentFormatterSizeExceeded").replace(/\{(\w+)\}/g, (_, key) => values[key]));
      return;
    }
    if (!formatter.detectDocument({ ...detection, source })) return;
    if (bytes > autoBytes && !globalThis.confirm?.(message("documentFormatterLargeConfirm"))) return;
    start(kind, source, documentSettings);
  }

  async function init() {
    if (initializing) return;
    initializing = true;
    try {
      await runInit();
    } finally {
      initializing = false;
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    globalThis.setTimeout(init, 0);
  }

  globalThis.BrowserToolboxDocumentFormatterController = Object.freeze({
    init,
    readSource,
  });
})();
