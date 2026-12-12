// SPDX-License-Identifier: GPL-3.0-or-later
// 预览只接收结构化文字，不创建图片、链接地址或任何可自动加载资源的属性。
function inline(run, fallback = "", t = (key) => key) {
  const fragment = document.createDocumentFragment();
  if (!Array.isArray(run) || !run.length) {
    fragment.append(document.createTextNode(String(fallback || "")));
    return fragment;
  }
  for (const part of run) {
    if (!part || typeof part !== "object") continue;
    if (part.kind === "break") {
      fragment.append(document.createElement("br"));
      continue;
    }
    if (part.kind === "image") {
      const image = document.createElement("span");
      image.className = "md-preview-image";
      image.textContent = `${t("toolMarkdownImage")}: ${part.text || `#${part.assetId ?? ""}`}`;
      fragment.append(image);
      continue;
    }
    const tag = part.kind === "code" ? "code" : part.kind === "link" ? "span" : "span";
    let content = document.createElement(tag);
    if (part.kind === "link") content.className = "md-preview-link";
    content.textContent = String(part.text || "");
    const marks = Array.isArray(part.marks) ? part.marks : [];
    for (const [mark, markTag] of [["bold", "strong"], ["italic", "em"], ["strike", "s"]]) {
      if (marks.includes(mark)) {
        const wrapper = document.createElement(markTag);
        wrapper.append(content);
        content = wrapper;
      }
    }
    fragment.append(content);
  }
  return fragment;
}

function contentFor(block, t) {
  const kind = block.kind;
  if (kind === "table") {
    const table = document.createElement("table");
    for (const row of Array.isArray(block.rows) ? block.rows : []) {
      const tr = document.createElement("tr");
      for (const cell of Array.isArray(row) ? row : (row.cells || [])) {
        const td = document.createElement(cell.header ? "th" : "td");
        if (Number.isInteger(cell.rowSpan) && cell.rowSpan > 1) {
          td.rowSpan = Math.min(cell.rowSpan, 1000);
        }
        if (Number.isInteger(cell.colSpan) && cell.colSpan > 1) {
          td.colSpan = Math.min(cell.colSpan, 1000);
        }
        td.append(inline(cell.run, cell.text, t));
        tr.append(td);
      }
      table.append(tr);
    }
    return table;
  }
  let tag = "div";
  if (kind === "heading") tag = `h${Math.max(1, Math.min(6, Number(block.level) || 2))}`;
  else if (kind === "paragraph") tag = "p";
  else if (kind === "code") tag = "pre";
  else if (kind === "quote") tag = "blockquote";
  else if (kind === "listItem" || kind === "item") tag = "div";
  else if (kind === "rule") tag = "hr";
  const element = document.createElement(tag);
  if (kind !== "rule") element.append(inline(block.run, block.text, t));
  return element;
}

export function renderMarkdownPreview(container, blocks, {
  editable = false,
  selected = () => false,
  onToggle = () => {},
  onCurrent = () => {},
  onApply = () => {},
  onCancel = () => {},
  t = (key) => key,
} = {}) {
  container.replaceChildren();
  const buttons = [];
  const byId = new Map();
  const depth = new Map();
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || !Number.isInteger(block.id)) continue;
    const level = Math.min(4, (depth.get(block.parent) ?? -1) + 1);
    depth.set(block.id, level);
    if (block.kind === "group" && !editable) continue;
    const item = document.createElement("section");
    item.className = "md-preview-block";
    item.dataset.blockId = String(block.id);
    item.style.setProperty("--md-depth", String(level));
    const content = contentFor(block, t);
    if (block.kind === "group" && !content.textContent) {
      content.textContent = t("toolMarkdownRegionGroup");
    }
    if (editable) {
      item.classList.add("is-selectable");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "md-preview-select";
      button.setAttribute("aria-label", `${t("toolMarkdownSelectBlock")} ${block.id}`);
      button.setAttribute("aria-pressed", String(selected(block.id)));
      button.textContent = selected(block.id) ? "✓" : "+";
      button.addEventListener("focus", () => onCurrent(block.id));
      button.addEventListener("click", () => {
        onCurrent(block.id);
        onToggle(block.id);
        button.setAttribute("aria-pressed", String(selected(block.id)));
        button.textContent = selected(block.id) ? "✓" : "+";
      });
      button.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = buttons.indexOf(button) + (event.key === "ArrowDown" ? 1 : -1);
          buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus();
        } else if (event.key === "Enter") {
          event.preventDefault();
          onApply();
        } else if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        }
      });
      item.append(button);
      buttons.push(button);
    }
    item.append(content);
    container.append(item);
    byId.set(block.id, item);
  }
  return {
    focusBlock(id) {
      const item = byId.get(id);
      if (!item) return false;
      item.scrollIntoView({ block: "center" });
      item.classList.add("is-located");
      setTimeout(() => item.classList.remove("is-located"), 1800);
      return true;
    },
    focusFirst() {
      buttons[0]?.focus();
    },
    refreshSelection() {
      for (const button of buttons) {
        const id = Number(button.parentElement.dataset.blockId);
        const active = selected(id);
        button.setAttribute("aria-pressed", String(active));
        button.textContent = active ? "✓" : "+";
      }
    },
  };
}
