// SPDX-License-Identifier: GPL-3.0-or-later
// 用户草稿只转成固定的 DOM 和文字，不解析或执行原始 HTML。
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 20000;
const MAX_BLOCKS = 10000;
const MAX_NODES = 50000;
const MAX_SCAN = 4000000;
const MAX_DEPTH = 16;
const MAX_MILLISECONDS = 1000;

function limit() {
  throw Object.assign(new Error("LIMIT_EXCEEDED"), { code: "LIMIT_EXCEEDED" });
}

function spend(budget, amount = 1, nodes = 0) {
  budget.scanned += amount;
  budget.nodes += nodes;
  budget.steps++;
  if (
    budget.scanned > MAX_SCAN || budget.nodes > MAX_NODES || budget.blocks > MAX_BLOCKS ||
    (budget.steps % 128 === 0 && performance.now() > budget.deadline)
  ) limit();
}

function element(doc, tag, budget, className = "") {
  spend(budget, 1, 1);
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

function appendText(parent, value, budget) {
  if (!value) return;
  spend(budget, value.length, 1);
  parent.append(parent.ownerDocument.createTextNode(value));
}

function findClosing(text, needle, start, budget) {
  const index = text.indexOf(needle, start);
  spend(budget, (index < 0 ? text.length : index) - start + needle.length);
  return index;
}

function closingBracket(text, start, budget) {
  let nested = 0;
  for (let index = start; index < text.length; index++) {
    spend(budget);
    if (text[index] === "\\" && index + 1 < text.length) {
      spend(budget);
      index++;
    } else if (text[index] === "[") {
      nested++;
    } else if (text[index] === "]") {
      if (!nested) return index;
      nested--;
    }
  }
  return -1;
}

function imageLabel(text) {
  return text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

function linkEnd(text, open, budget) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    spend(budget);
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "(") {
      if (++depth > MAX_DEPTH) return -1;
    } else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

function appendResolvedImage(parent, raw, label, budget) {
  let resolved;
  try {
    resolved = budget.resolveImage?.(raw);
  } catch (_) { /* 来源不可验证时保留占位。 */ }
  const src = typeof resolved === "string" ? resolved : resolved?.src;
  if (typeof src !== "string" || !src.startsWith("blob:")) return false;
  const image = element(parent.ownerDocument, "img", budget, "md-preview-rendered-image");
  image.alt = typeof resolved?.alt === "string" ? resolved.alt : imageLabel(label);
  image.src = src;
  parent.append(image);
  return true;
}

const textEntities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
function readTextEntity(text, offset) {
  const match = /^&(amp|lt|gt|quot|apos|nbsp|#[0-9]{1,7}|#[xX][\da-fA-F]{1,6});/.exec(
    text.slice(offset, offset + 10),
  );
  if (!match) return null;
  const [raw, name] = match;
  if (name[0] !== "#") return { raw, value: textEntities[name] };
  const code = /^#[xX]/.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
  if (code < 32 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return null;
  return { raw, value: String.fromCodePoint(code) };
}

function addInline(parent, text, budget, translate, depth = 0, tableCell = false) {
  if (depth > MAX_DEPTH) limit();
  let buffer = "";
  const flush = () => {
    appendText(parent, buffer, budget);
    buffer = "";
  };
  for (let i = 0; i < text.length;) {
    spend(budget);
    const char = text[i];
    if (
      char === "\\" && i + 1 < text.length &&
      /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(text[i + 1])
    ) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }
    // 解码结果直接进入文本节点，不再作为 Markdown、HTML 或另一层实体解释。
    if (char === "&") {
      const entity = readTextEntity(text, i);
      if (entity) {
        spend(budget, entity.raw.length - 1);
        buffer += entity.value;
        i += entity.raw.length;
        continue;
      }
    }
    if (char === "`") {
      let end = i;
      while (end < text.length && text[end] === "`") end++;
      const count = end - i;
      if (count <= 256) {
        const delimiter = "`".repeat(count);
        let close = findClosing(text, delimiter, end, budget);
        while (close >= 0 && (text[close - 1] === "`" || text[close + count] === "`")) {
          close = findClosing(text, delimiter, close + count, budget);
        }
        if (close >= 0) {
          flush();
          const code = element(parent.ownerDocument, "code", budget);
          let value = text.slice(end, close).replace(/\n/g, " ");
          if (tableCell) value = value.replace(/\\\|/g, "|");
          if (/^ .* $/.test(value) && /[^ ]/.test(value)) value = value.slice(1, -1);
          code.textContent = value;
          parent.append(code);
          i = close + count;
          continue;
        }
      }
      buffer += text.slice(i, end);
      i = end;
      continue;
    }
    const image = char === "!" && text[i + 1] === "[";
    if (char === "[" || image) {
      const begin = i + (image ? 2 : 1);
      const close = closingBracket(text, begin, budget);
      if (close >= 0 && text[close + 1] === "(") {
        const finish = linkEnd(text, close + 1, budget);
        if (finish >= 0) {
          flush();
          if (
            image &&
            appendResolvedImage(parent, text.slice(i, finish + 1), text.slice(begin, close), budget)
          ) {
            i = finish + 1;
            continue;
          }
          const span = element(
            parent.ownerDocument,
            "span",
            budget,
            image ? "md-preview-image" : "md-preview-link",
          );
          if (image) {
            span.textContent = `${translate("toolMarkdownImage")}: ${
              imageLabel(text.slice(begin, close))
            }`;
          } else addInline(span, text.slice(begin, close), budget, translate, depth + 1, tableCell);
          if (budget.editor) {
            const raw = text.slice(close + 2, finish);
            const href = budget.editor.safeHref(raw);
            if (image) appendText(span, " · " + (href || raw), budget);
            else if (href) {
              const link = element(parent.ownerDocument, "a", budget);
              link.href = href;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.append(...span.childNodes);
              parent.append(link);
              i = finish + 1;
              continue;
            }
          }
          parent.append(span);
          i = finish + 1;
          continue;
        }
      } else if (close >= 0 && text[close + 1] === "[") {
        const finish = closingBracket(text, close + 2, budget);
        if (finish >= 0) {
          flush();
          const span = element(
            parent.ownerDocument,
            "span",
            budget,
            image ? "md-preview-image" : "md-preview-link",
          );
          if (image) {
            span.textContent = `${translate("toolMarkdownImage")}: ${
              imageLabel(text.slice(begin, close))
            }`;
          } else addInline(span, text.slice(begin, close), budget, translate, depth + 1, tableCell);
          parent.append(span);
          i = finish + 1;
          continue;
        }
      } else if (!image && close >= 0) {
        flush();
        if (
          appendResolvedImage(parent, text.slice(i, close + 1), text.slice(begin, close), budget)
        ) {
          i = close + 1;
          continue;
        }
      }
    }
    const triple = text.slice(i, i + 3);
    const double = text.slice(i, i + 2);
    const marker = ["***", "___"].includes(triple)
      ? triple
      : ["**", "__", "~~"].includes(double)
      ? double
      : ["*", "_"].includes(char)
      ? char
      : "";
    if (
      marker &&
      !(marker[0] === "_" && /[\p{L}\p{N}]/u.test(text[i - 1] || "") &&
        /[\p{L}\p{N}]/u.test(text[i + marker.length] || ""))
    ) {
      const close = findClosing(text, marker, i + marker.length, budget);
      if (close > i + marker.length) {
        flush();
        const tag = marker === "~~" ? "s" : marker.length >= 2 ? "strong" : "em";
        const child = element(parent.ownerDocument, tag, budget);
        const content = marker.length === 3 ? element(parent.ownerDocument, "em", budget) : child;
        if (content !== child) child.append(content);
        addInline(
          content,
          text.slice(i + marker.length, close),
          budget,
          translate,
          depth + 1,
          tableCell,
        );
        parent.append(child);
        i = close + marker.length;
        continue;
      }
    }
    buffer += char;
    i++;
  }
  flush();
}

function fenceStart(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) return null;
  const name = match[2].trim().split(/\s+/, 1)[0];
  return {
    mark: match[1][0],
    length: match[1].length,
    language: /^[A-Za-z0-9_+.-]{1,32}$/.test(name) ? name : "",
  };
}

function fenceClose(line, fence) {
  const match = /^ {0,3}(`+|~+)\s*$/.exec(line);
  return !!match && match[1][0] === fence.mark && match[1].length >= fence.length;
}

function listMarker(line) {
  const match = /^( {0,64})([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(line);
  if (!match) return null;
  return {
    indent: match[1].length,
    ordered: /^\d/.test(match[2]),
    delimiter: match[2].at(-1),
    start: Number.parseInt(match[2], 10),
    content: match[4],
    prefix: match[1].length + match[2].length + match[3].length,
  };
}

function cells(line, budget) {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) {
    let slashes = 0;
    while (value[value.length - 2 - slashes] === "\\") {
      spend(budget);
      slashes++;
    }
    if (slashes % 2 === 0) value = value.slice(0, -1);
  }
  const result = [];
  let buffer = "", ticks = 0;
  for (let i = 0; i < value.length; i++) {
    spend(budget);
    const char = value[i];
    if (char === "\\" && i + 1 < value.length) {
      buffer += char + value[++i];
      continue;
    }
    if (char === "`") {
      let next = i;
      while (next < value.length && value[next] === "`") next++;
      const count = next - i;
      if (!ticks) ticks = count;
      else if (ticks === count) ticks = 0;
      buffer += value.slice(i, next);
      i = next - 1;
      continue;
    }
    if (char === "|" && !ticks) {
      if (result.length >= 1000) limit();
      result.push(buffer.trim());
      buffer = "";
    } else buffer += char;
  }
  result.push(buffer.trim());
  if (result.length > 1000) limit();
  return result;
}

function isTableDelimiter(line, budget) {
  if (!line?.includes("|")) return false;
  const values = cells(line, budget);
  return values.length > 0 && values.every((value) => /^:?-{3,}:?$/.test(value));
}

function rule(line) {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function startsBlock(lines, index, budget) {
  const line = lines[index] || "";
  return !line.trim() || !!fenceStart(line) || /^ {0,3}#{1,6}(?:\s|$)/.test(line) ||
    /^ {0,3}>/.test(line) || !!listMarker(line) || rule(line) ||
    (line.includes("|") && isTableDelimiter(lines[index + 1], budget));
}

function appendBlock(parent, child, budget, wrap) {
  budget.blocks++;
  spend(budget);
  if (!wrap) {
    parent.append(child);
    return;
  }
  const section = element(parent.ownerDocument, "section", budget, "md-preview-block");
  section.append(child);
  parent.append(section);
}

function renderTable(lines, start, parent, budget, translate, wrap) {
  const header = cells(lines[start], budget);
  const delimiter = cells(lines[start + 1], budget);
  if (header.length !== delimiter.length) return start;
  const doc = parent.ownerDocument;
  const table = element(doc, "table", budget),
    head = element(doc, "thead", budget),
    headRow = element(doc, "tr", budget);
  for (const value of header) {
    const cell = element(doc, "th", budget);
    addInline(cell, value, budget, translate, 0, true);
    headRow.append(cell);
  }
  head.append(headRow);
  table.append(head);
  const body = element(doc, "tbody", budget);
  let index = start + 2;
  while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
    const values = cells(lines[index], budget), row = element(doc, "tr", budget);
    for (let column = 0; column < header.length; column++) {
      const cell = element(doc, "td", budget);
      addInline(cell, values[column] || "", budget, translate, 0, true);
      row.append(cell);
    }
    body.append(row);
    index++;
  }
  table.append(body);
  appendBlock(parent, table, budget, wrap);
  return index;
}

function renderList(lines, start, parent, budget, translate, wrap, depth, offset) {
  if (depth > MAX_DEPTH) limit();
  const first = listMarker(lines[start]);
  const doc = parent.ownerDocument, list = element(doc, first.ordered ? "ol" : "ul", budget);
  if (first.ordered && first.start !== 1) list.start = first.start;
  let index = start;
  while (index < lines.length) {
    const marker = listMarker(lines[index]);
    if (
      !marker || marker.indent !== first.indent || marker.ordered !== first.ordered ||
      marker.delimiter !== first.delimiter || rule(lines[index])
    ) break;
    const item = element(doc, "li", budget);
    budget.blocks++;
    spend(budget);
    const itemLine = offset + index;
    const content = [marker.content];
    index++;
    while (index < lines.length) {
      const line = lines[index], next = listMarker(line);
      if (next && next.indent <= first.indent) break;
      if (!line.trim()) {
        const following = lines[index + 1], followingMarker = listMarker(following || "");
        if (
          !following || (followingMarker && followingMarker.indent <= first.indent) ||
          (!followingMarker && !/^ +\S/.test(following))
        ) break;
        content.push("");
        index++;
        continue;
      }
      const spaces = /^( *)/.exec(line)[1].length;
      if (spaces <= first.indent) break;
      content.push(line.slice(Math.min(spaces, marker.prefix)));
      index++;
    }
    let task = "";
    const check = /^\[([ xX])\][ \t]+/.exec(content[0]);
    if (check) {
      task = check[1] === " " ? "☐ " : "☑ ";
      content[0] = content[0].slice(check[0].length);
    }
    parseBlocks(content, item, budget, translate, false, depth + 1, itemLine);
    if (budget.editor) {
      item.dataset.start = String(itemLine + 1);
      item.dataset.end = String(offset + index);
    }
    if (task && budget.editor) {
      const box = element(doc, "input", budget);
      box.type = "checkbox";
      box.checked = check[1] !== " ";
      box.dataset.line = String(itemLine + 1);
      box.setAttribute("aria-label", content[0] || translate("studio01Task"));
      item.classList.add("s01-task");
      item.prepend(box);
    } else if (task) {
      const paragraph = item.querySelector("p");
      if (paragraph) paragraph.prepend(doc.createTextNode(task));
      else item.prepend(doc.createTextNode(task));
      spend(budget, task.length, 1);
    }
    list.append(item);
    if (!lines[index]?.trim()) {
      const next = listMarker(lines[index + 1] || "");
      if (
        next && next.indent === first.indent && next.ordered === first.ordered &&
        next.delimiter === first.delimiter
      ) index++;
    }
  }
  appendBlock(parent, list, budget, wrap);
  return index;
}

function parseBlocks(lines, parent, budget, translate, wrap = true, depth = 0, offset = 0) {
  if (depth > MAX_DEPTH) limit();
  const doc = parent.ownerDocument;
  let index = 0;
  while (index < lines.length) {
    spend(budget);
    const line = lines[index];
    if (!line.trim()) {
      index++;
      continue;
    }
    // 只复用完全未变的顶层块，前块的两行前瞻也必须相同。围栏或缩进改变时从受影响块重新扫描。
    const track = wrap && budget.editor;
    const start = index;
    const { scanned, nodes, blocks } = budget;
    const entry = track && budget.reuse.get(start);
    if (entry && (entry.end + 2 <= budget.prefix || start >= budget.suffix)) {
      budget.blocks += entry.blocks;
      spend(budget, entry.scanned, entry.nodes);
      parent.append(entry.node);
      budget.entries.set(start, entry);
      index = entry.end;
      continue;
    }
    try {
      const fence = fenceStart(line);
      if (fence) {
        const content = [];
        index++;
        while (index < lines.length && !fenceClose(lines[index], fence)) {
          spend(budget, lines[index].length + 1);
          content.push(lines[index++]);
        }
        if (index < lines.length) index++;
        const pre = element(doc, "pre", budget), code = element(doc, "code", budget);
        pre.dataset.language = fence.language;
        code.textContent = content.join("\n") + (content.length ? "\n" : "");
        pre.append(code);
        appendBlock(parent, pre, budget, wrap);
        continue;
      }
      const heading = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/.exec(line);
      if (heading) {
        const node = element(doc, `h${heading[1].length}`, budget);
        addInline(node, heading[2].replace(/[ \t]+#+[ \t]*$/, ""), budget, translate);
        appendBlock(parent, node, budget, wrap);
        index++;
        continue;
      }
      if (/^ {0,3}>/.test(line)) {
        const quoted = [];
        while (index < lines.length && /^ {0,3}>/.test(lines[index])) {
          quoted.push(lines[index].replace(/^ {0,3}> ?/, ""));
          index++;
        }
        const quote = element(doc, "blockquote", budget);
        parseBlocks(
          quoted,
          quote,
          budget,
          translate,
          false,
          depth + 1,
          offset + index - quoted.length,
        );
        appendBlock(parent, quote, budget, wrap);
        continue;
      }
      if (rule(line)) {
        appendBlock(parent, element(doc, "hr", budget), budget, wrap);
        index++;
        continue;
      }
      if (listMarker(line)) {
        index = renderList(lines, index, parent, budget, translate, wrap, depth + 1, offset);
        continue;
      }
      if (line.includes("|") && isTableDelimiter(lines[index + 1], budget)) {
        const next = renderTable(lines, index, parent, budget, translate, wrap);
        if (next > index) {
          index = next;
          continue;
        }
      }
      const paragraph = element(doc, "p", budget);
      const items = [line];
      index++;
      while (index < lines.length && !startsBlock(lines, index, budget)) items.push(lines[index++]);
      for (let i = 0; i < items.length; i++) {
        let spaces = 0;
        if (items[i].endsWith("  ")) {
          while (items[i][items[i].length - 1 - spaces] === " ") spaces++;
        }
        let slashCount = 0;
        while (items[i][items[i].length - 1 - slashCount] === "\\") {
          spend(budget);
          slashCount++;
        }
        const hard = (i < items.length - 1 || index < lines.length) &&
          (!!spaces || slashCount % 2 === 1);
        const value = spaces ? items[i].slice(0, -spaces) : hard ? items[i].slice(0, -1) : items[i];
        addInline(paragraph, value, budget, translate);
        if (hard) paragraph.append(element(doc, "br", budget));
        else if (i < items.length - 1) appendText(paragraph, " ", budget);
      }
      appendBlock(parent, paragraph, budget, wrap);
    } finally {
      if (track && index > start && parent.lastElementChild) {
        const node = parent.lastElementChild;
        node.dataset.start = String(start + 1);
        node.dataset.end = String(index);
        budget.entries.set(start, {
          node,
          end: index,
          scanned: budget.scanned - scanned,
          nodes: budget.nodes - nodes,
          blocks: budget.blocks - blocks,
        });
      }
    }
  }
}

export function renderEditedMarkdown(
  container,
  text,
  { t = (key) => key, onStatus, resolveImage, editor } = {},
) {
  const done = (result) => {
    if (typeof onStatus === "function") {
      try {
        onStatus(result);
      } catch (_) { /* 状态提示不能阻断预览。 */ }
    }
    return result;
  };
  if (!container?.ownerDocument || typeof container.replaceChildren !== "function") {
    return done({ ok: false, code: "INVALID_INPUT", blocks: 0 });
  }
  if (typeof text !== "string") {
    container.replaceChildren();
    return done({ ok: false, code: "INVALID_INPUT", blocks: 0 });
  }
  try {
    if (text.length > MAX_BYTES || new TextEncoder().encode(text).length > MAX_BYTES) limit();
    const lines = text.replace(/\r\n?/g, "\n").split("\n", MAX_LINES + 1);
    if (lines.length > MAX_LINES) limit();
    const old = editor?.cache;
    let prefix = 0, suffix = lines.length;
    if (old) {
      while (prefix < lines.length && lines[prefix] === old.lines[prefix]) prefix++;
      if (old.lines.length === lines.length) {
        while (suffix > prefix && lines[suffix - 1] === old.lines[suffix - 1]) suffix--;
      }
    }
    const budget = {
      editor,
      prefix,
      suffix,
      entries: new Map(),
      reuse: old?.entries ?? new Map(),
      blocks: 0,
      nodes: 0,
      scanned: 0,
      steps: 0,
      deadline: performance.now() + MAX_MILLISECONDS,
      resolveImage: typeof resolveImage === "function" ? resolveImage : null,
    };
    const fragment = container.ownerDocument.createDocumentFragment();
    parseBlocks(lines, fragment, budget, typeof t === "function" ? t : (key) => key);
    if (editor) {
      if (performance.now() > budget.deadline) limit();
      editor.cache = {
        lines,
        entries: budget.entries,
        nodes: budget.nodes,
        deadline: budget.deadline,
      };
    }
    container.replaceChildren(fragment);
    return done({ ok: true, code: null, blocks: budget.blocks });
  } catch (error) {
    if (editor) editor.cache = null;
    container.replaceChildren();
    return done({
      ok: false,
      code: error?.code === "LIMIT_EXCEEDED" ? "LIMIT_EXCEEDED" : "PREVIEW_FAILED",
      blocks: 0,
    });
  }
}
