// SPDX-License-Identifier: GPL-3.0-or-later
// 预览只显示工作台校验后生成的本地图片，不使用原网页地址加载资源。
function inline(run, fallback = "", t = (key) => key, resolveImage = () => null) {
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
      let src;
      try {
        src = resolveImage(part.assetId);
      } catch (_) { /* 来源不可验证时保留占位。 */ }
      if (typeof src === "string" && src.startsWith("blob:")) {
        const image = document.createElement("img");
        image.className = "md-preview-rendered-image";
        image.alt = String(part.text || "");
        image.src = src;
        fragment.append(image);
        continue;
      }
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

function contentFor(block, t, resolveImage) {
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
        td.append(inline(cell.run, cell.text, t, resolveImage));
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
  if (kind === "code") {
    const language = block.attrs?.language;
    element.dataset.language = typeof language === "string" &&
        /^[A-Za-z0-9_+.-]{1,32}$/.test(language)
      ? language
      : "";
  }
  if (kind !== "rule") element.append(inline(block.run, block.text, t, resolveImage));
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
  resolveImage = () => null,
} = {}) {
  container.replaceChildren();
  const buttons = [];
  const byId = new Map();
  const depth = new Map();
  const parents = new Map([[null, container]]);
  const tasks = new Map();
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || !Number.isInteger(block.id)) continue;
    const level = Math.min(4, (depth.get(block.parent) ?? -1) + 1);
    depth.set(block.id, level);
    const parent = editable ? container : parents.get(block.parent) || container;
    if (block.kind === "group" && !editable) {
      parents.set(block.id, parent);
      continue;
    }
    const listItem = !editable && block.kind === "item" &&
      ["OL", "UL"].includes(parent.tagName);
    const item = document.createElement(listItem ? "li" : "section");
    item.className = "md-preview-block";
    item.dataset.blockId = String(block.id);
    item.style.setProperty("--md-depth", editable ? String(level) : "0");
    let content;
    if (listItem) {
      content = item;
      if (typeof block.attrs?.checked === "boolean") {
        const marker = document.createTextNode(block.attrs.checked ? "☑ " : "☐ ");
        item.append(marker);
        tasks.set(item, marker);
      }
    } else if (!editable && block.kind === "list") {
      content = document.createElement(block.attrs?.ordered ? "ol" : "ul");
      if (block.attrs?.ordered && Number.isSafeInteger(block.attrs.start)) {
        content.start = block.attrs.start;
      }
    } else content = contentFor(block, t, resolveImage);
    const marker = tasks.get(parent);
    if (marker) {
      if (block.kind === "paragraph" && parent.childNodes.length === 1) content.prepend(marker);
      tasks.delete(parent);
    }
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
    if (content !== item) item.append(content);
    parent.append(item);
    byId.set(block.id, item);
    if (!editable) {
      parents.set(block.id, ["list", "item", "quote"].includes(block.kind) ? content : item);
    }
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
