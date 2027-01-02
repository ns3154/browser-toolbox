// SPDX-License-Identifier: GPL-3.0-or-later
// 只在用户打开工具时读取当前文档。表格快照、预览和导出文本都留在这一次面板内。
(function () {
  if (globalThis.BrowserToolboxPageTables) return;

  const MAX_TABLES = 200, MAX_COLUMNS = 1000, MAX_CELLS = 50000, MAX_NODES = 120000, MAX_DEPTH = 80;
  const MAX_TEXT = 2 * 1024 * 1024, MAX_OUTPUT = 10 * 1024 * 1024;
  const formats = {
    tsv: ["tsv", "text/tab-separated-values", "pageTablesSpreadsheet"],
    csv: ["csv", "text/csv", "pageTablesCsv"],
    markdown: ["md", "text/markdown", "pageTablesMarkdown"],
    json: ["json", "application/json", "pageTablesJson"],
    sql: ["sql", "application/sql", "pageTablesSql"],
  };
  const excluded = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "IFRAME",
    "OBJECT",
    "EMBED",
    "CANVAS",
    "VIDEO",
    "AUDIO",
    "SVG",
    "INPUT",
    "TEXTAREA",
    "SELECT",
    "OPTION",
    "BUTTON",
    "DATALIST",
  ]);

  // 不读取控件值、编辑区、隐藏的后备文本，也不把嵌套表格拼进父表。
  function visible(el, css) {
    const editable = el.getAttribute("contenteditable");
    if (
      excluded.has(el.tagName.toUpperCase()) || el.hidden || el.isContentEditable ||
      (editable !== null && editable.toLowerCase() !== "false") ||
      /^(textbox|searchbox)$/i.test(el.getAttribute("role")) ||
      /^true$/i.test(el.getAttribute("aria-hidden")) ||
      (el.tagName === "DETAILS" && !el.open) || css.display === "none" ||
      css.visibility === "hidden" || css.visibility === "collapse" || css.opacity === "0" ||
      css.contentVisibility === "hidden" ||
      (css.webkitTextSecurity && css.webkitTextSecurity !== "none")
    ) return false;
    // 组件的普通子节点未必分配给插槽。与高亮扫描一致，跳过组件及其中的后备表格。
    if (
      el.shadowRoot || el.openOrClosedShadowRoot ||
      globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el)
    ) return false;
    // 只对裁剪容器读取布局。滚动到视口外的正常单元格仍应导出。
    const clipX = /^(hidden|clip)$/.test(css.overflowX || css.overflow);
    const clipY = /^(hidden|clip)$/.test(css.overflowY || css.overflow);
    if (css.display !== "contents" && (clipX || clipY)) {
      const rect = el.getBoundingClientRect();
      if ((clipX && !rect.width) || (clipY && !rect.height)) return false;
    }
    return true;
  }

  function readable(table, win) {
    if (
      !(table instanceof win.HTMLTableElement) || table.getRootNode() !== win.document ||
      !table.rows.length
    ) {
      return false;
    }
    let depth = 0;
    for (let el = table; el; el = el.parentElement) {
      if (++depth > MAX_DEPTH || !visible(el, win.getComputedStyle(el))) return false;
    }
    return true;
  }

  function limit(condition) {
    if (condition) throw new RangeError();
  }

  function visit(budget) {
    limit(--budget.nodes < 0 || (budget.nodes % 256 === 0 && performance.now() > budget.deadline));
  }

  // col / colgroup 的折叠样式不一定继承到 td，原始列号仍用于计算跨度。
  function hiddenColumns(table, win, budget) {
    const mask = [];
    function add(el, hidden) {
      const end = Math.min(MAX_COLUMNS, mask.length + el.span);
      while (mask.length < end) mask.push(hidden);
    }
    for (const child of table.children) {
      visit(budget);
      if (mask.length >= MAX_COLUMNS) break;
      if (child.tagName === "COL") add(child, !visible(child, win.getComputedStyle(child)));
      if (child.tagName !== "COLGROUP") continue;
      const hidden = !visible(child, win.getComputedStyle(child));
      const start = mask.length;
      for (const col of child.children) {
        visit(budget);
        if (mask.length >= MAX_COLUMNS) break;
        if (col.tagName === "COL") add(col, hidden || !visible(col, win.getComputedStyle(col)));
      }
      if (mask.length === start) add(child, hidden);
    }
    return mask;
  }

  function readText(el, css, budget) {
    const parts = [];
    let pendingBreak = false;
    function walk(parent, style, depth) {
      limit(depth > MAX_DEPTH);
      const pre = /^(pre|pre-wrap|break-spaces)$/.test(style.whiteSpace) ||
        parent.tagName === "PRE";
      for (let node = parent.firstChild; node; node = node.nextSibling) {
        visit(budget);
        if (node.nodeType === 3) {
          limit((budget.chars -= node.length) < 0);
          let value = node.data.replace(/\r\n?/g, "\n");
          if (!pre) {
            value = value.replace(
              style.whiteSpace === "pre-line" ? /[ \t\f]+/g : /[ \t\f\n]+/g,
              " ",
            );
            if (!parts.length || pendingBreak || /[ \n]$/.test(parts.at(-1))) {
              value = value.trimStart();
            }
          }
          if (!value) continue;
          if (pendingBreak) parts.push("\n");
          pendingBreak = false;
          parts.push(value);
        } else if (node.nodeType === 1 && node.tagName !== "TABLE") {
          const childStyle = el.ownerDocument.defaultView.getComputedStyle(node);
          if (!visible(node, childStyle)) continue;
          if (node.tagName === "BR") {
            parts.push("\n");
            pendingBreak = false;
            continue;
          }
          const block = /^(block|list-item|flex|grid|flow-root)$/.test(childStyle.display);
          if (block && parts.length && !parts.at(-1).endsWith("\n")) pendingBreak = true;
          walk(node, childStyle, depth + 1);
          if (block && parts.length && !parts.at(-1).endsWith("\n")) pendingBreak = true;
        }
      }
    }
    walk(el, css, 0);
    const text = parts.join("");
    return /^(pre|pre-wrap|break-spaces)$/.test(css.whiteSpace) ? text : text.trim();
  }

  function titleOf(table, win) {
    const caption = table.caption;
    if (caption) {
      const css = win.getComputedStyle(caption);
      if (visible(caption, css)) {
        try {
          return readText(caption, css, {
            nodes: 512,
            chars: 8192,
            deadline: performance.now() + 100,
          }).slice(0, 512);
        } catch (_) {
          // 超长标题不影响原表的读取。
        }
      }
    }
    return (table.getAttribute("aria-label") || "").trim().slice(0, 512);
  }

  function readTable(table, win, structured = false) {
    if (!readable(table, win)) return null;
    const budget = { nodes: MAX_NODES, chars: MAX_TEXT, deadline: performance.now() + 2000 };
    const grid = [], rows = table.rows, rowNumbers = [], shown = new Set();
    limit(rows.length > 10000);
    const mask = hiddenColumns(table, win, budget);
    let group, skipGroup, spans, width = 0, headers = 0, hidden = 0, merged = 0;
    let hasText = false;
    for (let i = 0; i < rows.length; i++) {
      visit(budget);
      const row = rows[i];
      if (group !== row.parentElement) {
        group = row.parentElement;
        skipGroup = !visible(group, win.getComputedStyle(group));
        spans = [];
      }
      // 跨行计数使用原始行号。隐藏行不生成输出行，rowspan=0 在当前行组末尾失效。
      const skipRow = skipGroup || !visible(row, win.getComputedStyle(row));
      if (skipRow && !structured) {
        hidden++;
        continue;
      }
      const line = [];
      limit((grid.length + 1) * width > MAX_CELLS);
      for (let x = 0; x < spans.length; x++) {
        if (spans[x]?.until > i) line[x] = spans[x];
      }
      let column = 0, allHeaders = row.cells.length > 0;
      for (const cell of row.cells) {
        visit(budget);
        const css = win.getComputedStyle(cell);
        if (!structured && (css.display === "none" || cell.hidden)) continue;
        while (line[column]) column++;
        const end = column + cell.colSpan;
        width = Math.max(width, end);
        limit(width > MAX_COLUMNS || width * (grid.length + 1) > MAX_CELLS);
        let first = column;
        while (first < end && mask[first]) first++;
        const present = !skipRow && first < end && visible(cell, css);
        const text = present ? readText(cell, css, budget) : "";
        if (text) hasText = true;
        if (cell.tagName !== "TH" || cell.scope === "row" || cell.scope === "rowgroup") {
          allHeaders = false;
        }
        const origin = {
          text,
          present,
          row: grid.length,
          column: first,
          until: cell.rowSpan === 0 ? Infinity : i + cell.rowSpan,
        };
        if (cell.colSpan > 1 || cell.rowSpan !== 1) merged++;
        for (; column < end; column++) {
          if (line[column]) throw new Error("pageTablesOverlap");
          if (structured && present && !mask[column]) shown.add(column);
          line[column] = origin;
          if (origin.until > i + 1) spans[column] = origin;
        }
      }
      if (skipRow) continue;
      if (structured) rowNumbers.push(i + 1);
      if (grid.length === headers && (group.tagName === "THEAD" || allHeaders)) headers++;
      grid.push(line);
    }
    if (!hasText) return null;
    const columns = Array.from({ length: width }, (_, x) => x).filter((x) =>
      !mask[x] && (!structured || shown.has(x))
    );
    const values = grid.map((line, y) =>
      columns.map((x) => {
        const cell = line[x];
        return cell?.row === y && cell.column === x ? cell.text : "";
      })
    );
    // 普通导出保留网格。需要字段名时才合并多层表头，同一个跨行标题只使用一次。
    if (headers === grid.length) headers = 0;
    // 只有没有可读单元格的位置才缺失。跨行、跨列的覆盖位置已被占用，文本仍只取一次。
    if (structured) {
      return {
        title: titleOf(table, win),
        values,
        headers,
        rowNumbers,
        columnNumbers: columns.map((x) => x + 1),
        missing: grid.map((line) => columns.map((x) => !line[x]?.present)),
      };
    }
    const names = columns.map((x) => {
      const levels = [];
      let previous;
      for (let y = 0; y < Math.max(1, headers); y++) {
        const cell = grid[y][x];
        if (cell?.text && cell !== previous) {
          limit((budget.chars -= cell.column === x ? 0 : cell.text.length) < 0);
          levels.push(cell.text);
        }
        previous = cell;
      }
      return levels.join(" / ");
    });
    return { table, values, width: columns.length, hidden, merged, headers, names };
  }

  function spreadsheet(rows, delimiter) {
    let protectedCells = 0;
    // 某些粘贴程序把带引号字段中的换行和制表符也当成分隔符，逐段处理公式前缀。
    const risky = /^[\s\p{Cc}\p{Cf}]*[=+@\-＝＋＠－]/u;
    const output = rows.map((row) =>
      row.map((value, x) => {
        const text = value.replace(/[^\n\r\t]+/g, (part) => risky.test(part) ? "'" + part : part);
        if (text !== value) protectedCells++;
        const quote = /["\r\n\t]/.test(text) || (delimiter === "," && /[,;]/.test(text)) ||
          (row.length === 1 && text === "") || (x === 0 && text.startsWith("\uFEFF"));
        return quote ? '"' + text.replaceAll('"', '""') + '"' : text;
      }).join(delimiter)
    ).join("\n");
    return { output, protectedCells };
  }

  function convert(data, format, useHeader) {
    const { values, width, headers, names } = data;
    if (format === "tsv" || format === "csv") {
      return spreadsheet(values, format === "tsv" ? "\t" : ",");
    }
    const rows = useHeader
      ? [names, ...values.slice(Math.max(1, headers))]
      : [Array.from({ length: width }, (_, i) => "column_" + (i + 1)), ...values];
    const tool = globalThis.BrowserToolboxTableTool;
    if (format === "json") return { output: tool.toJson(rows) };
    if (format === "sql") return { output: tool.toMysql(rows, { preserveEmptyStrings: true }) };
    // 网页中的 Markdown 语法也按纯文本处理，避免导出后变成活动链接或图片。
    const literal = rows.map((row) =>
      row.map((value) =>
        value
          .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
          .replace(/[\[\]*`~]/g, (char) => "&#" + char.charCodeAt(0) + ";")
      )
    );
    return { output: tool.toMarkdown(literal) };
  }

  const styles = `
    #bt-tables-source { flex:1 1 12em; text-overflow:ellipsis; }
    #bt-tables-info { font-variant-numeric:tabular-nums; }
    .bt-table-grid { max-height:min(38vh,310px); overflow:auto; overscroll-behavior:contain;
      border:1px solid var(--bt-border); border-radius:8px; }
    #bt-tables-preview { width:100%; border-spacing:0; font-size:12px; text-align:start; }
    #bt-tables-preview :is(th,td) { min-width:6em; max-width:25em; padding:6px 9px;
      text-align:start; vertical-align:top; white-space:pre-wrap; overflow-wrap:anywhere; }
    #bt-tables-preview th, #bt-tables-preview tr:nth-child(even) { background:var(--bt-surface-subtle); }
    #bt-tables-preview tr+tr > * { border-top:1px solid var(--bt-border); }
    #bt-tables-preview :is(th,td)+* { border-inline-start:1px solid var(--bt-border); }
    #bt-tables-preview tr:hover { background:var(--bt-accent-soft); }
    #bt-tables-output summary { cursor:pointer; color:var(--bt-accent); width:fit-content; }
    #bt-tables-output textarea { font:12px/1.5 ui-monospace,monospace; margin-top:6px;
      max-height:44vh; white-space:pre; overflow:auto; }
    #bt-tables-copy { margin-inline-start:auto; }
    #bt-tables-note { border-inline-start:3px solid var(--bt-accent); padding:6px 9px;
      background:var(--bt-accent-soft); border-radius:4px; }
    #bt-tables-status:empty { display:none; }
    #bt-tables-status[data-error] { color:var(--bt-danger); }
    #bt-tables-shield { position:fixed; inset:0; z-index:-1; cursor:crosshair; }
    #bt-tables-outline { position:fixed; pointer-events:none; outline:3px solid var(--bt-accent);
      background:color-mix(in srgb,var(--bt-accent) 12%,transparent); }
    @media (max-width:520px) {
      #bt-tables-source { flex-basis:100%; }
      #bt-tables-copy { margin-inline-start:0; }
      .bt-table-actions > button { flex:1 1 auto; }
    }
  `;

  function open({ root, host, signal, message, close, transfer }) {
    if (signal.aborted || root.querySelector("#bt-tables-source")) return;
    const doc = root.ownerDocument, win = doc.defaultView, pageUrl = doc.location.href;
    function node(tag, id, text) {
      const el = doc.createElement(tag);
      if (id) el.id = "bt-tables-" + id;
      if (text) el.textContent = text;
      return el;
    }
    function group(className, ...children) {
      const el = node("div");
      el.className = className;
      el.append(...children);
      return el;
    }
    function button(id, key) {
      const el = node("button", id, message(key));
      el.type = "button";
      return el;
    }
    const source = node("select", "source");
    source.setAttribute("aria-label", message("pageTablesSource"));
    const pick = button("pick", "pageTablesPick"), refresh = button("refresh", "pageTablesRefresh");
    const scope = node("p");
    scope.className = "muted";
    const info = node("strong", "info");
    info.setAttribute("aria-live", "polite");
    const preview = node("table", "preview");
    preview.setAttribute("aria-label", message("pageTablesPreview"));
    const viewport = group("bt-table-grid", preview);
    viewport.tabIndex = 0;
    viewport.setAttribute("role", "region");
    viewport.setAttribute("aria-label", message("pageTablesPreview"));
    const detail = node("p");
    detail.className = "muted";
    const format = node("select", "format");
    for (const [value, [, , key]] of Object.entries(formats)) {
      const option = node("option", "", message(key));
      option.value = value;
      format.append(option);
    }
    const formatLabel = node("label", "", message("pageTablesFormat"));
    formatLabel.append(format);
    const header = node("input", "header");
    header.type = "checkbox";
    const headerText = node("span");
    const headerLabel = node("label");
    headerLabel.append(header, headerText);
    const copy = button("copy", "pageTablesCopy");
    copy.className = "primary";
    const download = button("download", "pageTablesDownload");
    const note = node("p", "note");
    const output = node("details", "output"), text = node("textarea");
    text.readOnly = true;
    text.spellcheck = false;
    text.wrap = "off";
    text.rows = 6;
    text.setAttribute("aria-label", message("pageTablesOutput"));
    output.append(node("summary", "", message("pageTablesOutput")), text);
    const status = node("p", "status");
    status.setAttribute("role", "status");
    const results = group(
      "stack",
      info,
      viewport,
      detail,
      group("row bt-table-actions", formatLabel, headerLabel, copy, download),
      note,
      output,
    );
    const panel = group("stack", group("row", source, pick, refresh), scope, results, status);
    const cancel = button("cancel", "pageTablesCancel");
    const shield = node("div", "shield"), outline = node("div", "outline");
    shield.setAttribute("aria-hidden", "true");
    shield.append(outline);
    const picker = group("stack", node("p", "", message("pageTablesPickHint")), cancel, shield);
    picker.hidden = true;
    const style = node("style", "", styles);
    root.append(style, panel, picker);

    let tables = [], data = null, snapshot = null, revision = 0;
    let selected = null, sending = false;
    const send = button("send", "pageTablesSendCompare");
    if (transfer?.register("tables", { signal, button: send })) download.after(send);
    send.addEventListener("click", async (event) => {
      if (
        !event.isTrusted || event.defaultPrevented || sending || send.disabled || !active() ||
        !selected
      ) return;
      const original = data, version = ++revision, value = selected;
      let expected, permit;
      const valid = () => {
        if (
          signal.aborted || doc.hidden || revision !== version || data !== original ||
          !validOutput()
        ) {
          return false;
        }
        const current = readTable(original.table, win, true);
        return current !== null && JSON.stringify(current) === expected;
      };
      sending = send.disabled = true;
      report("pageActionSending");
      try {
        permit = await transfer.prepare?.("tables", version);
        expected = JSON.stringify(value);
        if (!valid()) throw new Error("SOURCE_CHANGED");
        const result = await transfer.send("tables", {
          ...value,
          headers: header.checked ? Math.max(1, value.headers) : 0,
        }, { signal, version, valid, permit });
        // 新标签获得焦点后原页会隐藏，仍须保留连接供目标领取。
        if (!signal.aborted && revision === version) {
          report(
            result?.ok === true ? "pageActionStarted" : "pageActionSendFailed",
            result?.ok !== true,
          );
        }
      } catch (_) {
        transfer.withdraw?.("tables", permit);
        if (!signal.aborted && revision === version) report("pageActionSendFailed", true);
      } finally {
        sending = false;
        send.disabled = !selected || !snapshot;
      }
    }, { signal });
    const urls = new Map();
    // 同文档改址到后台通知送达之间，不能让旧面板读取新页面或导出旧快照。
    function active() {
      if (signal.aborted) return false;
      if (
        !host.isConnected || host.parentNode !== doc.documentElement ||
        !panel.isConnected || panel.ownerDocument !== doc || win.document !== doc ||
        doc.location?.href !== pageUrl || doc.hidden || doc.prerendering
      ) {
        close();
        return false;
      }
      return true;
    }

    function report(key, error = false) {
      status.textContent = key ? message(key) : "";
      status.toggleAttribute("data-error", error);
    }

    function resetOutput() {
      revision++;
      snapshot = null;
      text.value = "";
      note.textContent = "";
      note.hidden = output.hidden = true;
      send.disabled = copy.disabled = download.disabled = true;
      report();
    }

    function updateOutput() {
      if (!active()) return;
      resetOutput();
      if (!data) return;
      const kind = format.value;
      const spreadsheetMode = kind === "tsv" || kind === "csv";
      headerLabel.hidden = spreadsheetMode;
      copy.textContent = message(kind === "tsv" ? "pageTablesCopySheet" : "pageTablesCopy");
      try {
        const result = convert(data, kind, header.checked);
        limit(
          result.output.length > MAX_OUTPUT ||
            new TextEncoder().encode(result.output).byteLength > MAX_OUTPUT,
        );
        snapshot = { kind, header: header.checked, value: result.output };
        text.value = snapshot.value;
        if (result.protectedCells || kind === "sql") {
          note.textContent = result.protectedCells
            ? message("pageTablesProtected", { count: result.protectedCells })
            : message("pageTablesSqlHint");
          note.hidden = false;
        }
        copy.disabled = download.disabled = output.hidden = false;
        send.disabled = sending || !selected;
      } catch (error) {
        report(
          error.messageKey === "toolTableNoDataRows" ? "pageTablesNoRows" : "pageTablesLimit",
          true,
        );
      }
    }

    function clearTable() {
      selected = data = null;
      resetOutput();
      results.hidden = true;
      preview.replaceChildren();
      info.textContent = detail.textContent = "";
    }

    function showTable() {
      if (!active()) return;
      clearTable();
      const table = tables[source.selectedIndex];
      if (!table) return report("pageTablesEmpty");
      try {
        data = readTable(table, win);
      } catch (error) {
        return report(
          error.message === "pageTablesOverlap" ? "pageTablesOverlap" : "pageTablesLimit",
          true,
        );
      }
      if (!data) return report("pageTablesUnavailable", true);
      if (send.isConnected) {
        try {
          selected = readTable(table, win, true);
        } catch (_) {
          selected = null;
        }
      }
      const { values, width, headers, merged, hidden } = data;
      const rows = Math.min(values.length, 20), columns = Math.min(width, 16);
      let clipped = rows < values.length || columns < width;
      for (let y = 0; y < rows; y++) {
        const tr = node("tr");
        for (let x = 0; x < columns; x++) {
          const cell = node(y < headers ? "th" : "td");
          if (y < headers) cell.scope = "col";
          cell.dir = "auto";
          const content = values[y][x];
          if (content.length > 300) clipped = true;
          cell.textContent = content.length > 300 ? content.slice(0, 300) + "…" : content;
          tr.append(cell);
        }
        preview.append(tr);
      }
      viewport.scrollTop = viewport.scrollLeft = 0;
      info.textContent = message("pageTablesSize", { rows: values.length, columns: width });
      const hints = [];
      if (hidden) hints.push(message("pageTablesHidden", { count: hidden }));
      if (merged) hints.push(message("pageTablesMerged", { count: merged }));
      if (clipped) hints.push(message("pageTablesClipped", { rows, columns }));
      detail.textContent = hints.join(" ");
      detail.hidden = !hints.length;
      header.checked = headers > 0;
      headerText.textContent = headers > 1
        ? message("pageTablesHeaders", { count: headers })
        : message("pageTablesHeader");
      results.hidden = false;
      updateOutput();
      if (send.isConnected && !selected && snapshot) report("pageActionSendFailed", true);
    }

    function addSource(table) {
      const index = tables.push(table) - 1;
      let label = message("pageTablesNumber", { count: index + 1 });
      const name = titleOf(table, win);
      if (name) label += " · " + name.slice(0, 60);
      const option = node("option", "", label);
      option.value = String(index);
      source.append(option);
    }

    function scan() {
      if (!active()) return;
      const previous = tables[source.selectedIndex];
      tables = [];
      source.replaceChildren();
      const list = doc.getElementsByTagName("table");
      for (let i = 0; i < Math.min(MAX_TABLES, list.length); i++) {
        if (readable(list[i], win)) addSource(list[i]);
      }
      // 用户可以点选扫描上限以外的表格，刷新时仍保留该选择。
      if (previous && !tables.includes(previous) && readable(previous, win)) addSource(previous);
      source.disabled = !tables.length;
      if (tables.length) source.selectedIndex = Math.max(0, tables.indexOf(previous));
      scope.textContent = message("pageTablesScope") +
        (list.length > MAX_TABLES
          ? " " + message("pageTablesListLimit", { count: MAX_TABLES })
          : "");
      showTable();
    }

    const originalWidth = host.style.getPropertyValue("--bt-panel-width");
    const priority = host.style.getPropertyPriority("--bt-panel-width");
    function cancelPicking(event) {
      if (
        event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
        picker.hidden || !active()
      ) return;
      // 点选期间焦点可能已经回到网页。这一次 Esc 仅撤下点选层，不再交给外壳关闭面板。
      event.preventDefault();
      event.stopPropagation();
      picking(false);
    }

    function picking(enabled) {
      if (!active()) return;
      if (enabled) win.addEventListener("keydown", cancelPicking, { capture: true, signal });
      else win.removeEventListener("keydown", cancelPicking, true);
      revision++;
      panel.hidden = enabled;
      picker.hidden = !enabled;
      outline.hidden = true;
      host.style.setProperty(
        "--bt-panel-width",
        enabled ? "270px" : originalWidth,
        enabled ? "important" : priority,
      );
      (enabled ? cancel : pick).focus({ preventScroll: true });
    }

    // 透明层接收点击，命中测试只看层下方的首个网页元素，避免激活表中的链接和按钮。
    function tableAt(event) {
      const target = doc.elementsFromPoint(event.clientX, event.clientY).find((el) => el !== host);
      return target?.closest("table");
    }

    shield.addEventListener("pointermove", (event) => {
      if (!event.isTrusted || picker.hidden || !active()) return;
      const table = tableAt(event);
      outline.hidden = !table;
      if (!table) return;
      const { left, top, width, height } = table.getBoundingClientRect();
      Object.assign(outline.style, {
        left: left + "px",
        top: top + "px",
        width: width + "px",
        height: height + "px",
      });
    }, { signal });
    shield.addEventListener("click", (event) => {
      if (!event.isTrusted || picker.hidden || !active()) return;
      event.preventDefault();
      const table = tableAt(event);
      if (!readable(table, win)) return;
      if (!tables.includes(table)) addSource(table);
      source.disabled = false;
      source.selectedIndex = tables.indexOf(table);
      picking(false);
      showTable();
    }, { signal });
    pick.addEventListener("click", () => picking(true), { signal });
    cancel.addEventListener("click", () => picking(false), { signal });
    // 未跨出影子根的按键到不了窗口，仍应在冒泡到外壳前取消点选。
    picker.addEventListener("keydown", cancelPicking, { signal });
    source.addEventListener("change", showTable, { signal });
    refresh.addEventListener("click", scan, { signal });
    format.addEventListener("change", updateOutput, { signal });
    header.addEventListener("change", updateOutput, { signal });

    // 表内文字变化由用户刷新，导出只用上次预览的值，不能换表、换格式或借用失效来源。
    function validOutput() {
      if (!active() || panel.hidden || results.hidden || !snapshot?.value) return false;
      if (
        data.table === tables[source.selectedIndex] && readable(data.table, win) &&
        snapshot.kind === format.value && snapshot.header === header.checked &&
        snapshot.value === text.value
      ) return true;
      clearTable();
      report("pageTablesUnavailable", true);
      return false;
    }

    copy.addEventListener("click", async (event) => {
      if (!event.isTrusted || event.defaultPrevented || !validOutput()) return;
      const current = ++revision;
      try {
        await win.navigator.clipboard.writeText(snapshot.value);
        if (current === revision && validOutput()) report("pageTablesCopied");
      } catch (_) {
        if (current !== revision || !validOutput()) return;
        output.open = true;
        text.focus();
        if (current !== revision || !validOutput()) return;
        text.select();
        report("pageTablesManual", true);
      }
    }, { signal });

    function revoke(url) {
      win.clearTimeout(urls.get(url));
      urls.delete(url);
      win.URL.revokeObjectURL(url);
    }
    download.addEventListener("click", (event) => {
      if (!event.isTrusted || event.defaultPrevented || !validOutput()) return;
      revision++;
      try {
        const [extension, mime] = formats[snapshot.kind];
        const file = new win.Blob([snapshot.value], { type: mime + ";charset=utf-8" });
        const url = win.URL.createObjectURL(file);
        urls.set(url, win.setTimeout(() => revoke(url), 5000));
        const link = node("a");
        link.href = url;
        link.download = "table." + extension;
        link.rel = "noopener noreferrer";
        link.click();
        report("pageTablesDownloading");
      } catch (_) {
        report("pageTablesDownloadFailed", true);
      }
    }, { signal });

    signal.addEventListener("abort", () => {
      revision++;
      for (const url of urls.keys()) revoke(url);
      tables.length = 0;
      selected = data = snapshot = null;
      text.value = "";
      source.replaceChildren();
      preview.replaceChildren();
      if (panel.hidden) host.style.setProperty("--bt-panel-width", originalWidth, priority);
      panel.remove();
      picker.remove();
      style.remove();
    }, { once: true });
    scan();
  }

  globalThis.BrowserToolboxPageTables = Object.freeze({ open });
})();
