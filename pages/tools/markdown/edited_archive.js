// SPDX-License-Identifier: GPL-3.0-or-later
// 编辑来源只存在当前工作台内存；附件授权绑定原转换对象及未被触碰的片段。
import { renderParts } from "./serialize.js";

const snapshots = new WeakMap();
const previewAnchors = new WeakMap();
const MAX_DRAFT = 5 * 1024 * 1024;
const notices = {
  en: "Image not archived",
  zh_CN: "图片未归档",
  zh_TW: "圖片未封存",
  ja: "画像は保存されていません",
  es: "Imagen no archivada",
};

function imageNotice(locale) {
  const key = String(locale || "en").replace(/-/g, "_");
  return notices[key] || notices.en;
}

function originalAnchors(result) {
  if (
    !result || !Array.isArray(result.parts) || typeof result.markdown !== "string" ||
    !Array.isArray(result.usedAssetIds)
  ) throw new Error("INVALID_EDIT_BASE");
  const plain = renderParts(result.parts);
  if (plain !== result.markdown) throw new Error("INVALID_EDIT_BASE");
  let seed = 0;
  while (plain.includes(`\u0000BTB${seed}:`)) seed++;
  const marker = `\u0000BTB${seed}:`;
  const marked = [];
  const assets = [];
  for (const part of result.parts) {
    if (typeof part === "string") {
      marked.push(part);
      continue;
    }
    const index = assets.length;
    assets.push(part);
    marked.push(`${marker}${index}:S\u0000`, part, `${marker}${index}:E\u0000`);
  }
  const text = renderParts(marked);
  const anchors = [];
  let read = 0, plainOffset = 0, recovered = "";
  for (let index = 0; index < assets.length; index++) {
    const startMarker = `${marker}${index}:S\u0000`;
    const endMarker = `${marker}${index}:E\u0000`;
    const start = text.indexOf(startMarker, read);
    const end = text.indexOf(endMarker, start + startMarker.length);
    if (start < 0 || end < 0) throw new Error("INVALID_EDIT_BASE");
    const preceding = text.slice(read, start);
    const body = text.slice(start + startMarker.length, end);
    recovered += preceding + body;
    plainOffset += preceding.length;
    anchors.push({
      start: plainOffset,
      end: plainOffset + body.length,
      text: body,
      part: assets[index],
      active: true,
    });
    plainOffset += body.length;
    read = end + endMarker.length;
  }
  recovered += text.slice(read);
  if (recovered !== plain) throw new Error("INVALID_EDIT_BASE");
  return anchors;
}

/** 用户逐次编辑时记录原有附件位置，不解析用户手输地址作为授权。 */
export function createEditedDraftTracker(result, itemId) {
  if (itemId === null || itemId === undefined) throw new Error("INVALID_EDIT_BASE");
  const anchors = originalAnchors(result);
  let text = result.markdown;
  let before = null;
  function invalidate() {
    for (const anchor of anchors) anchor.active = false;
  }
  function beforeInput({ start, end, inputType, value } = {}) {
    if (
      typeof value !== "string" || value !== text || !Number.isInteger(start) ||
      !Number.isInteger(end) || start < 0 || end < start || end > value.length ||
      typeof inputType !== "string"
    ) {
      invalidate();
      before = null;
      return;
    }
    before = { start, end, inputType };
  }
  function input(next) {
    if (typeof next !== "string") {
      invalidate();
      before = null;
      return;
    }
    if (next === text) {
      before = null;
      return;
    }
    if (!before) {
      invalidate();
      text = next;
      return;
    }
    let { start, end, inputType } = before;
    before = null;
    const lengthDelta = next.length - text.length;
    let valid = false;
    if (inputType.startsWith("insert")) {
      const inserted = next.length - (text.length - (end - start));
      valid = inserted >= 0 && next.startsWith(text.slice(0, start)) &&
        next.endsWith(text.slice(end)) &&
        next.length === start + inserted + text.length - end;
    } else if (inputType.startsWith("delete")) {
      if (start === end && lengthDelta < 0) {
        if (/Backward$/.test(inputType)) start += lengthDelta;
        else if (/Forward$/.test(inputType)) end -= lengthDelta;
      }
      valid = start >= 0 && end <= text.length && next === text.slice(0, start) + text.slice(end);
    }
    if (!valid) {
      invalidate();
      text = next;
      return;
    }
    for (const anchor of anchors) {
      if (!anchor.active) continue;
      if (end <= anchor.start) {
        anchor.start += lengthDelta;
        anchor.end += lengthDelta;
      } else if (start >= anchor.end) continue;
      else anchor.active = false;
    }
    text = next;
  }
  function snapshot() {
    const token = Object.freeze({});
    snapshots.set(token, {
      result,
      itemId,
      text,
      anchors: anchors.map((anchor) => ({ ...anchor })),
    });
    return token;
  }
  return Object.freeze({ beforeInput, input, snapshot });
}

function escaped(text, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) count++;
  return count % 2 === 1;
}

const LINE_BREAK = /[\r\n]/g;
function nextLineBreak(text, start) {
  LINE_BREAK.lastIndex = start;
  return LINE_BREAK.exec(text)?.index ?? -1;
}

function afterLineBreak(text, index) {
  return index + (text[index] === "\r" && text[index + 1] === "\n" ? 2 : 1);
}

function quoteLine(line) {
  let rest = line, depth = 0;
  while (/^ {0,3}> ?/.test(rest)) {
    rest = rest.replace(/^ {0,3}> ?/, "");
    depth++;
  }
  return { rest, depth };
}

function hasLinkLabel(text, closing) {
  let depth = 0;
  for (let i = closing - 1; i >= Math.max(0, closing - 256) && !/[\r\n]/.test(text[i]); i--) {
    if (text[i] !== "]" && text[i] !== "[") continue;
    if (escaped(text, i)) continue;
    if (text[i] === "]") depth++;
    else if (text[i] === "[") {
      if (!depth) return true;
      depth--;
    }
  }
  return false;
}

function plainParagraphLine(line) {
  if (!line.trim() || /^ {4}/.test(line) || /^ *\t/.test(line) || line.includes("|")) return false;
  return !/^ {0,3}(?:#{1,6}(?:\s|$)|>|(?:[-+*]|\d{1,9}[.)])(?:\s|$)|`{3,}|~{3,}|(?:[-*_]\s*){3,}$|(?:=+|-+)\s*$|\[[^\]]+\]:\s*|<|\$\$|\|)/
    .test(line);
}

function indentColumns(line) {
  let columns = 0;
  for (const char of line) {
    if (char === " ") columns++;
    else if (char === "\t") columns += 4 - columns % 4;
    else break;
  }
  return columns;
}

// 只在确定是代码的区域禁用改写；不确定的语法按可加载图片处理。
function codeMask(text) {
  const mask = new Uint8Array(text.length);
  const lines = [];
  for (let start = 0; start < text.length;) {
    const found = nextLineBreak(text, start);
    const end = found < 0 ? text.length : afterLineBreak(text, found);
    lines.push({ start, end, text: text.slice(start, found < 0 ? end : found) });
    start = end;
  }
  const table = new Uint8Array(text.length);
  const tableDelimiter = (line) => {
    const stripped = line.trim();
    if (!stripped.includes("|")) return false;
    const cells = stripped.replace(/^\|/, "").replace(/\|$/, "").split("|");
    return cells.length > 0 && cells.every((cell) => /^\s*:?-+:?\s*$/.test(cell));
  };
  for (let row = 1; row < lines.length; row++) {
    const head = quoteLine(lines[row - 1].text);
    const separator = quoteLine(lines[row].text);
    if (
      head.depth !== separator.depth || !head.rest.includes("|") || !tableDelimiter(separator.rest)
    ) continue;
    table.fill(1, lines[row - 1].start, lines[row].end);
    for (let body = row + 1; body < lines.length; body++) {
      const candidate = quoteLine(lines[body].text);
      if (
        candidate.depth !== head.depth || !candidate.rest.trim() ||
        /^ {0,3}(?:#{1,6}(?:\s|$)|>|(?:[-+*]|\d{1,9}[.)])(?:\s|$)|`{3,}|~{3,}|<)/.test(
          candidate.rest,
        )
      ) break;
      table.fill(1, lines[body].start, lines[body].end);
    }
  }
  let fence = null,
    indented = false,
    list = false,
    listIndent = 0,
    listDepth = 0,
    previousBlank = true;
  for (const line of lines) {
    const { rest, depth } = quoteLine(line.text);
    const blank = /^\s*$/.test(rest);
    if (fence) {
      const indent = /^ */.exec(rest)[0].length;
      if (depth !== fence.depth || (fence.listIndent && !blank && indent < fence.listIndent)) {
        fence = null;
      } else {
        mask.fill(1, line.start, line.end);
        const candidate = fence.listIndent ? rest.slice(Math.min(indent, fence.listIndent)) : rest;
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(candidate);
        if (close && close[1][0] === fence.character && close[1].length >= fence.length) {
          fence = null;
        }
        previousBlank = blank;
        continue;
      }
    }
    const listStart = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(rest);
    if (list && depth !== listDepth) list = false;
    if (listStart) {
      list = true;
      listDepth = depth;
      const base = listStart[1].length +
        (rest.slice(listStart[1].length).match(/^(?:[-+*]|\d{1,9}[.)])/)?.[0].length || 1);
      let afterPadding = base;
      for (const char of listStart[2]) {
        afterPadding += char === "\t" ? 4 - afterPadding % 4 : 1;
      }
      const padding = afterPadding - base;
      listIndent = base + (padding <= 4 ? padding : 1);
    } else if (!blank && indentColumns(rest) < listIndent) list = false;
    const openerText = listStart ? listStart[3] : rest;
    const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(openerText);
    if (opener && (opener[1][0] !== "`" || !opener[2].includes("`"))) {
      fence = {
        depth,
        listIndent: list ? listIndent : 0,
        character: opener[1][0],
        length: opener[1].length,
      };
      mask.fill(1, line.start, line.end);
      indented = false;
    } else if (
      indentColumns(rest) >= (list ? listIndent + 4 : 4) && (previousBlank || indented)
    ) {
      mask.fill(1, line.start, line.end);
      indented = true;
    } else if (!blank) indented = false;
    previousBlank = blank;
  }
  let budget = Math.min(text.length * 4 + 1000, 20 * 1024 * 1024);
  let lineIndex = 0;
  for (let i = 0; i < text.length && budget > 0;) {
    budget--;
    while (lineIndex < lines.length && lines[lineIndex].end <= i) lineIndex++;
    if (mask[i]) {
      i++;
      continue;
    }
    // 链接目标中的反引号不是代码分隔符，不能让它掩盖后续的新图片。
    if (text[i] === "]" && text[i + 1] === "(" && !escaped(text, i)) {
      let cursor = i + 2, depth = 1, quote = "";
      while (cursor < text.length && !/[\r\n]/.test(text[cursor]) && budget-- > 0) {
        const char = text[cursor];
        if (char === "\\") {
          cursor += 2;
          continue;
        }
        if (quote) { if (char === quote) quote = ""; }
        else if ((char === '"' || char === "'") && /\s/.test(text[cursor - 1] || "")) quote = char;
        else if (char === "(") depth++;
        else if (char === ")" && --depth === 0) {
          cursor++;
          break;
        }
        cursor++;
      }
      const body = depth === 0 ? text.slice(i + 2, cursor - 1) : "";
      budget -= Math.min(i, 256);
      const definiteLink = budget > 0 && depth === 0 && hasLinkLabel(text, i) &&
        (/^[^\s()<>]+$/.test(body) || /^<[^<>\s]+>$/.test(body));
      mask.fill(definiteLink ? 4 : 2, i + 2, cursor);
      i = cursor;
      continue;
    }
    if (text[i] === "<") {
      const link = /^<(?:https?:|mailto:)[^>\s]+>/i.exec(text.slice(i, i + 8192));
      if (link) {
        mask.fill(2, i, i + link[0].length);
        i += link[0].length;
        continue;
      }
    }
    if (i === 0 || /[\r\n]/.test(text[i - 1])) {
      const lineEnd = nextLineBreak(text, i);
      const line = text.slice(i, lineEnd < 0 ? text.length : lineEnd);
      if (/^ {0,3}\[[^\]\n]+\]:\s*\S/.test(line)) {
        mask.fill(2, i, i + line.length);
        i += line.length;
        continue;
      }
    }
    if (text[i] !== "`" || escaped(text, i)) {
      i++;
      continue;
    }
    let end = i;
    while (text[end] === "`") end++;
    const length = end - i;
    const lineStart = lines[lineIndex]?.start ?? 0;
    const lineEnd = lineStart + (lines[lineIndex]?.text.length ?? text.length);
    let sameParagraph = plainParagraphLine(
      text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd),
    );
    let cursor = end, closing = -1;
    while (cursor < text.length && !mask[cursor] && budget-- > 0) {
      if (
        table[i] &&
        (/[\r\n]/.test(text[cursor]) || (text[cursor] === "|" && !escaped(text, cursor)))
      ) {
        break;
      }
      if (/[\r\n]/.test(text[cursor])) {
        const nextStart = afterLineBreak(text, cursor);
        const nextEnd = nextLineBreak(text, nextStart);
        const nextLine = text.slice(nextStart, nextEnd < 0 ? text.length : nextEnd);
        sameParagraph = sameParagraph && plainParagraphLine(nextLine);
        if (!sameParagraph) break;
      }
      if (text[cursor] !== "`") {
        cursor++;
        continue;
      }
      let next = cursor;
      while (text[next] === "`") next++;
      if (next - cursor === length) {
        closing = next;
        break;
      }
      cursor = next;
    }
    if (closing >= 0) {
      mask.fill(1, i, closing);
      i = closing;
    } else i = end;
  }
  // 已有附件片段落在 HTML 属性或注释内时，不再视为当前文档中的原附件。
  for (let i = 0; i < text.length; i++) {
    if (mask[i] || text[i] !== "<" || !/^<\/?[a-z!]/i.test(text.slice(i, i + 8))) continue;
    if (/^<(?:https?:|mailto:)[^>\s]+>/i.test(text.slice(i, i + 8192))) continue;
    let end;
    if (text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      end = close < 0 ? text.length : close + 3;
    } else {
      let quote = "";
      end = i + 1;
      while (end < text.length) {
        const char = text[end++];
        if (quote) { if (char === quote) quote = ""; }
        else if (char === '"' || char === "'") quote = char;
        else if (char === ">") break;
      }
    }
    mask.fill(3, i, end);
    i = end - 1;
  }
  return mask;
}

/** 只保留跟踪器证明未受触碰的原附件；其余图片变为不会自动加载的可见文本。 */
export function prepareEditedDocument(doc, locale = "en") {
  if (
    !doc || typeof doc.draft !== "string" || new TextEncoder().encode(doc.draft).length > MAX_DRAFT
  ) throw new Error("INVALID_DRAFT");
  const text = doc.draft;
  const provenance = doc.draftProvenance && snapshots.get(doc.draftProvenance);
  const mask = codeMask(text);
  const valid = provenance && provenance.result === doc.result &&
    provenance.itemId === doc.itemId && provenance.text === text;
  const original = valid ? provenance.anchors : [];
  const byStart = new Map();
  const ids = new Set();
  for (const anchor of original) {
    if (
      !anchor.active || anchor.start < 0 || anchor.end <= anchor.start ||
      anchor.end > text.length ||
      text.slice(anchor.start, anchor.end) !== anchor.text || mask[anchor.start] > 0 ||
      mask.subarray(anchor.start, anchor.end).some((value) => value === 1) ||
      escaped(text, anchor.start) ||
      (anchor.part.kind === "attachment" && text[anchor.start - 1] === "!" &&
        !escaped(text, anchor.start - 1))
    ) continue;
    if (byStart.has(anchor.start)) {
      byStart.delete(anchor.start);
      continue;
    }
    byStart.set(anchor.start, anchor);
  }
  const parts = [], buffer = [];
  let images = 0, html = 0;
  const flush = () => {
    if (buffer.length) {
      parts.push(buffer.join(""));
      buffer.length = 0;
    }
  };
  for (let i = 0; i < text.length;) {
    const anchor = byStart.get(i);
    if (anchor) {
      flush();
      parts.push(anchor.part);
      ids.add(anchor.part.id);
      i = anchor.end;
      continue;
    }
    if (
      mask[i] !== 1 && mask[i] !== 4 && text[i] === "!" && text[i + 1] === "[" && !escaped(text, i)
    ) {
      buffer.push(`[${imageNotice(locale)}] \\!`);
      images++;
      i++;
      continue;
    }
    if (
      mask[i] !== 1 && text[i] === "<" && /^<\/?[a-z!]/i.test(text.slice(i, i + 8)) &&
      !/^<(?:https?:|mailto:)[^>\s]+>/i.test(text.slice(i, i + 1024))
    ) {
      buffer.push("&lt;");
      html++;
      i++;
      continue;
    }
    buffer.push(text[i]);
    i++;
  }
  flush();
  const prepared = {
    ...doc,
    result: { ...doc.result, markdown: text, parts, usedAssetIds: [...ids] },
    editedArchive: {
      images,
      html,
      invalidated: valid
        ? provenance.anchors.length - byStart.size
        : (doc.result?.usedAssetIds?.length || 0),
    },
  };
  // 只供当前准备结果的预览使用，避免从图片文本反推原始位置或重复扫描草稿。
  previewAnchors.set(prepared, {
    text,
    anchors: [...byStart.values()].filter((anchor) => anchor.part.kind === "image").map(
      (anchor) => ({
        start: anchor.start,
        end: anchor.end,
        text: anchor.text,
        id: anchor.part.id,
        label: String(anchor.part.label || ""),
      }),
    ),
  });
  return prepared;
}

/** 把已有 Blob 绑定到可信原图位置；调用者须在离屏预览后检查标记是否残留。 */
export function markPreviewImages(prepared, urls) {
  const saved = previewAnchors.get(prepared);
  if (!saved || prepared.draft !== saved.text || !(urls instanceof Map)) {
    throw new Error("INVALID_PREVIEW_SOURCE");
  }
  const entries = saved.anchors.flatMap((anchor) => {
    const src = urls.get(anchor.id);
    return typeof src === "string" && src.startsWith("blob:") &&
        saved.text.slice(anchor.start, anchor.end) === anchor.text
      ? [{ ...anchor, src }]
      : [];
  }).sort((left, right) => left.start - right.start);
  if (!entries.length) {
    return { text: saved.text, resolveImage: () => null, hasMarker: () => false };
  }
  let prefix;
  do {
    const random = crypto.getRandomValues(new Uint32Array(4));
    prefix = `BTBPREVIEW${
      Array.from(random, (value) => value.toString(16).padStart(8, "0")).join("")
    }X`;
  } while (saved.text.includes(prefix));
  const images = new Map(), chunks = [];
  let position = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.start < position) throw new Error("INVALID_PREVIEW_SOURCE");
    const marker = `![](${prefix}${index}Z)`;
    chunks.push(saved.text.slice(position, entry.start), marker);
    images.set(marker, { src: entry.src, alt: entry.label });
    position = entry.end;
  }
  chunks.push(saved.text.slice(position));
  return {
    text: chunks.join(""),
    resolveImage: (token) => images.get(token) || null,
    hasMarker: (value) => typeof value === "string" && value.includes(prefix),
  };
}
