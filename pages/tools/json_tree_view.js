// SPDX-License-Identifier: GPL-3.0-or-later
import {
  indexJsonTree,
  jsonFieldPath,
  jsonRawValue,
  jsonTreePage,
  MAX_QUERY_LENGTH,
  searchJsonTree,
} from "./json_tree.js";
import { action, icon, labelAction, node, selectControl, t } from "./workbench_view.js";

const PREVIEW_ROWS = 3001;
const SEARCH_ROWS = 501;

export function nodeCountLabel(value) {
  if (value.kind === "object") return t("toolJsonFieldCount", { count: value.entries.length });
  if (value.kind === "array") return t("toolJsonItemCount", { count: value.items.length });
  return t("toolJsonValue");
}

function iconButton(key, glyph, className) {
  const button = node("button", className);
  button.type = "button";
  button.title = t(key);
  button.setAttribute("aria-label", button.title);
  button.append(icon(glyph));
  return button;
}

function searchControls(tree) {
  const controls = node("div", "json-tree-controls");
  controls.setAttribute("role", "search");
  const field = node("label", "json-search-field");
  const input = node("input");
  input.id = "json-tree-search";
  input.type = "search";
  input.placeholder = t("toolJsonTreeSearch");
  input.setAttribute("aria-label", input.placeholder);
  input.setAttribute("aria-controls", tree.id);
  input.maxLength = MAX_QUERY_LENGTH;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.autocapitalize = "off";
  field.append(icon("search"), input);
  const scope = selectControl(
    t("toolJsonTreeScope"),
    [
      ["all", t("toolJsonTreeBoth")],
      ["keys", t("toolJsonTreeKeys")],
      ["values", t("toolJsonTreeValues")],
    ],
    "all",
    "json-tree-scope",
  );
  const count = node("span");
  count.id = "json-tree-count";
  count.setAttribute("role", "status");
  count.setAttribute("aria-live", "polite");
  count.setAttribute("aria-atomic", "true");
  input.setAttribute("aria-describedby", count.id);
  const prev = iconButton("documentFormatterSearchPrev", "chevronUp", "workbench-button");
  const next = iconButton("documentFormatterSearchNext", "chevron", "workbench-button");
  prev.id = "json-tree-prev";
  next.id = "json-tree-next";
  for (const button of [prev, next]) button.setAttribute("aria-controls", tree.id);
  const navigation = node("div", "json-search-navigation");
  navigation.append(count, prev, next);
  controls.append(field, scope, navigation);
  return { controls, input, scope, count, prev, next };
}

function tokenText(token, search, key) {
  const element = node("span", "token-" + (key == null ? token.kind : "key"));
  let offset = 0;
  for (const [start, end] of search.ranges?.(token, key) ?? []) {
    element.append(token.raw.slice(offset, start), node("mark", "", token.raw.slice(start, end)));
    offset = end;
  }
  element.append(token.raw.slice(offset));
  return element;
}

function renderPage(tree, page, limited, closed, search) {
  const rendered = new Map();
  const actions = node("div", "json-row-actions");
  const more = iconButton("toolJsonTreeCopyOptions", "more", "json-copy-options");
  more.setAttribute("aria-expanded", "false");
  actions.append(iconButton("toolCopyNode", "copy", "json-copy-node"), more);
  let cursor = 0;
  function branch() {
    const item = page[cursor++];
    const { entry, value, comma, id } = item;
    const collapsed = id && closed(item);
    const element = node("div", "json-branch");
    const row = node("div", "json-row");
    row.dataset.jsonIndex = String(item.start);
    if (entry) row.dataset.jsonKey = entry.keyValue;
    rendered.set(item, row);
    if (id) {
      const toggle = iconButton(
        collapsed ? "toolExpandNode" : "toolCollapseNode",
        "chevron",
        "json-toggle",
      );
      toggle.dataset.path = id;
      toggle.setAttribute("aria-expanded", String(!collapsed));
      row.append(toggle);
    } else row.append(node("span", "json-gutter-slot"));

    const text = node("span", "json-row-text");
    if (entry) text.append(tokenText(entry.key, search, entry.keyValue), ": ");
    const opening = value.kind === "object" ? "{" : "[";
    const closing = value.kind === "object" ? "}" : "]";
    if (id) {
      text.append(node("span", "json-punctuation", collapsed ? opening + "…" + closing : opening));
      if (collapsed && comma) text.append(",");
      text.append(node("span", "json-node-count", nodeCountLabel(value)));
    } else {
      text.append(tokenText(item.token ?? value, search));
      if (comma) text.append(",");
    }
    row.append(text, actions.cloneNode(true));
    element.append(row);

    if (id && !collapsed) {
      const children = node("div", "json-children");
      let expected = item.start + 1;
      while (page[cursor]?.parent === item) {
        const child = page[cursor];
        if (child.start > expected) children.append(node("div", "json-punctuation", "…"));
        children.append(branch());
        expected = child.end;
      }
      if (expected < item.end) children.append(node("div", "json-punctuation", "…"));
      const end = node("div", "json-closing");
      end.append(
        node("span", "json-gutter-slot"),
        node("span", "json-punctuation", closing + (comma ? "," : "")),
      );
      element.append(children, end);
    }
    return element;
  }
  tree.replaceChildren(...(page.length ? [branch()] : []));
  if (limited) tree.append(node("p", "workbench-inline-note", t("toolJsonTreeLimited")));
  return rendered;
}

export function createJsonTree(ctx, headingId, fold) {
  // 样式表跟随面板，内嵌工作台关闭时一并移除。
  const style = node("link");
  style.rel = "stylesheet";
  style.href = new URL("./json_tree.css", import.meta.url).href;
  const tree = node("div", "json-tree");
  tree.id = "json-result-tree";
  tree.tabIndex = 0;
  tree.setAttribute("aria-labelledby", headingId);
  const { controls, input, scope, count, prev, next } = searchControls(tree);
  const changed = new Set();
  let collapseAll = false;
  let rows = [];
  let options;
  let search = searchJsonTree([], "");
  let position = 0;
  let rendered = new Map();
  let current, disclosure, timer, deferredRoot;

  function closeOptions(restoreFocus = false) {
    if (!disclosure) return;
    const { button, group } = disclosure;
    disclosure = null;
    group.remove();
    button.removeAttribute("aria-controls");
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus) button.focus();
  }

  function toggleOptions(button, row) {
    const wasOpen = disclosure?.button === button;
    closeOptions();
    if (wasOpen) return;
    const group = node("div", "json-copy-actions");
    group.id = "json-copy-actions";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", t("toolJsonTreeCopyOptions"));
    for (
      const [type, label] of [
        ["path", "toolJsonTreeCopyPath"],
        ["jsonpath", "toolJsonTreeCopyJsonPath"],
        ["value", "toolJsonTreeCopyValue"],
      ]
    ) {
      const copy = action(label);
      copy.classList.add("json-copy-" + type);
      group.append(copy);
    }
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-controls", group.id);
    disclosure = { button, group, row };
    row.append(group);
    group.firstElementChild.focus();
  }

  // 搜索临时展开命中分支。取消查询时，恢复用户手动设置的折叠状态。
  function closed(item) {
    return !search.open.has(item) && collapseAll !== changed.has(item.id);
  }
  function updateCurrent(scroll) {
    current?.removeAttribute("aria-current");
    current = rendered.get(search.matches[position]);
    const total = search.matches.length;
    prev.disabled = next.disabled = !total;
    count.textContent = !input.value || !rows.length
      ? ""
      : total
      ? t("toolJsonTreeMatches", { current: current ? position + 1 : 0, count: total })
      : t("documentFormatterSearchNoMatch");
    if (!current) return;
    current.setAttribute("aria-current", "true");
    if (scroll) {
      const mark = current.querySelector("mark") ?? current;
      mark.scrollIntoView?.({ block: "nearest", inline: "nearest", container: "nearest" });
    }
  }
  function redraw(anchor = search.matches[position], scroll = false) {
    closeOptions();
    const limit = input.value ? SEARCH_ROWS : PREVIEW_ROWS;
    const { page, limited } = jsonTreePage(rows, closed, anchor, limit);
    rendered = renderPage(tree, page, limited, closed, search);
    fold.disabled = !rows[0]?.id;
    const expanded = rows[0]?.id && !closed(rows[0]);
    labelAction(
      fold,
      expanded ? "toolCollapseAll" : "toolExpandAll",
      expanded ? "compress" : "expand",
    );
    updateCurrent(scroll);
  }
  function find() {
    clearTimeout(timer);
    timer = null;
    if (ctx.signal?.aborted) return;
    search = searchJsonTree(rows, input.value, scope.value);
    position = 0;
    redraw(search.matches[0], !tree.hidden);
  }
  function move(delta) {
    if (timer != null) {
      find();
      if (delta > 0) return;
    }
    const { matches, open } = search;
    if (!matches.length) return;
    position = current
      ? (position + delta + matches.length) % matches.length
      : delta > 0
      ? 0
      : matches.length - 1;
    const target = matches[position];
    // 页尾可能只渲染了容器本身。首个子节点不在窗口里时，以该命中行重新分页。
    const expanded = !target.id || (!closed(target) && rendered.has(rows[target.start + 1]));
    if (rendered.has(target) && expanded) {
      updateCurrent(true);
      return;
    }
    for (let item = target; item; item = item.parent) open.add(item);
    redraw(target, true);
  }
  prev.addEventListener("click", () => move(-1));
  next.addEventListener("click", () => move(1));
  scope.addEventListener("change", find);
  input.addEventListener("input", (event) => {
    clearTimeout(timer);
    timer = null;
    if (event.isComposing) return;
    if (rows.length >= SEARCH_ROWS && input.value) timer = setTimeout(find, 100);
    else find();
  });
  input.addEventListener("compositionend", find);
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && input.value) {
      event.preventDefault();
      event.stopPropagation();
      input.value = "";
      find();
    }
  });

  fold.addEventListener("click", () => {
    if (!rows[0]?.id) return;
    collapseAll = !closed(rows[0]);
    changed.clear();
    search.open.clear();
    redraw();
  });
  tree.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && disclosure) {
      event.preventDefault();
      event.stopPropagation();
      closeOptions(true);
    }
  });
  tree.addEventListener("focusout", (event) => {
    if (disclosure && event.relatedTarget && !disclosure.row.contains(event.relatedTarget)) {
      closeOptions();
    }
  });
  tree.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    const row = button?.closest(".json-row");
    const item = rows[row?.dataset.jsonIndex];
    if (!item || tree.hidden || ctx.signal?.aborted) return;
    if (button.classList.contains("json-toggle")) {
      const shouldClose = !closed(item);
      search.open.delete(item);
      if (shouldClose === collapseAll) changed.delete(item.id);
      else changed.add(item.id);
      redraw(item);
      rendered.get(item)?.querySelector(".json-toggle")?.focus();
    } else if (button.classList.contains("json-copy-options")) {
      toggleOptions(button, row);
    } else if (button.classList.contains("json-copy-node")) {
      ctx.copy(globalThis.BrowserToolboxDocumentFormatters.renderJsonNode(item.value, 0, options));
    } else if (disclosure?.group.contains(button)) {
      const text = button.classList.contains("json-copy-value")
        ? jsonRawValue(item.value)
        : jsonFieldPath(item, button.classList.contains("json-copy-jsonpath"));
      closeOptions(true);
      if (text == null) ctx.toast(t("toolJsonTreeInvalidPath"), true);
      else if (text === "") ctx.copy(text, { allowEmpty: true });
      else ctx.copy(text);
    }
  });

  function set(root, renderOptions) {
    if (ctx.signal?.aborted) return;
    options = renderOptions;
    // 原文视图只保留最新结果，切回树时再建立索引和可见节点。
    deferredRoot = tree.hidden ? root : null;
    if (deferredRoot) return;
    rows = indexJsonTree(root, options?.sortOrder);
    input.disabled = scope.disabled = !rows.length;
    find();
  }
  ctx.signal?.addEventListener("abort", () => {
    clearTimeout(timer);
    closeOptions();
    input.value = count.textContent = "";
    input.disabled =
      scope.disabled =
      prev.disabled =
      next.disabled =
      fold.disabled =
        true;
    tree.replaceChildren();
    rendered.clear();
    changed.clear();
    rows = [];
    search = searchJsonTree([], "");
    current = deferredRoot = null;
  }, { once: true });
  return {
    style,
    controls,
    element: tree,
    set,
    resetInput(empty) {
      collapseAll = false;
      changed.clear();
      if (empty) input.value = "";
    },
    show(visible) {
      controls.hidden = tree.hidden = !visible;
      if (!visible) closeOptions();
      else if (deferredRoot) set(deferredRoot, options);
      else updateCurrent(true);
    },
  };
}
