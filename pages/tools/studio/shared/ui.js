// SPDX-License-Identifier: GPL-3.0-or-later
// 只接受纯文本，工具自己负责本地化。原工作台的辅助函数仍供旧视图使用。
export function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== "" && text != null) element.textContent = String(text);
  return element;
}

export function t(key, values = {}) {
  return globalThis.BrowserToolboxI18n.message(key).replace(
    /\{(\w+)\}/g,
    (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match,
  );
}

export function button(text, run, { id, primary, small, variant, title, disabled } = {}) {
  const element = node("button", "btn", text);
  element.type = "button";
  if (primary) element.classList.add("btn-primary");
  if (variant) element.classList.add("btn-" + variant);
  if (small) element.classList.add("btn-sm");
  if (title) element.title = title;
  if (id) element.id = id;
  if (disabled) element.disabled = true;
  if (run) element.addEventListener("click", run);
  return element;
}

export function panel(title, { id, result = false, subtitle = "", actions = [] } = {}) {
  const element = node("section", "studio-panel" + (result ? " result" : ""));
  if (id) element.id = id;
  element.setAttribute("aria-label", title);
  const header = node("div", result ? "pane-head white" : "pane-head");
  const group = node("div", "pane-title-group");
  const detail = node("span", "pane-meta", subtitle);
  const controls = node("div", "pane-actions");
  const body = node("div", "studio-panel-body");
  controls.append(...actions);
  group.append(node("h2", "pane-title", title), detail);
  header.append(group, controls);
  element.append(header, body);
  return { element, header, body, detail, actions: controls };
}

export function segments(label, choices, initial, onChange) {
  const element = node("div", "seg");
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", label);
  const buttons = new Map();
  let value;
  function set(next) {
    if (!buttons.has(next)) return;
    value = next;
    for (const [id, item] of buttons) {
      item.setAttribute("aria-pressed", String(id === next));
      item.classList.toggle("active", id === next);
      item.tabIndex = id === next ? 0 : -1;
    }
  }
  for (const [id, text] of choices) {
    const item = button(text, () => {
      if (value === id) return;
      set(id);
      onChange?.(id);
    });
    item.className = "seg-item";
    item.dataset.value = id;
    buttons.set(id, item);
    element.append(item);
  }
  element.addEventListener("keydown", (event) => {
    const { key } = event;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
    const items = [...buttons.values()].filter((item) => !item.disabled && !item.hidden);
    if (!items.length) return;
    event.preventDefault();
    const step = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
    const index = key === "Home"
      ? 0
      : key === "End"
      ? items.length - 1
      : (items.indexOf(event.target) + step + items.length) % items.length;
    items[index].focus();
    items[index].click();
  });
  set(buttons.has(initial) ? initial : choices[0]?.[0]);
  return {
    element,
    buttons,
    set,
    get value() {
      return value;
    },
  };
}

export function select(label, choices, value, onChange) {
  const element = node("select", "select-box");
  element.setAttribute("aria-label", label);
  for (const [key, text] of choices) {
    const option = node("option", "", text);
    option.value = key;
    element.append(option);
  }
  element.value = value;
  element.addEventListener("change", () => onChange?.(element.value));
  return element;
}

export function createFrame(descriptor) {
  const root = node("main", "studio");
  root.dataset.toolPage = "true";
  root.dataset.toolId = descriptor.id;
  const header = node("header", "bt-header");
  const left = node("div", "bt-header-left");
  const crumb = node("nav", "crumb");
  crumb.setAttribute("aria-label", t("toolWorkbenchNavigation"));
  const link = node("a", "studio-catalog", t("allTools"));
  link.href = "../mouse_options.html?toolsTab=tools#toolsOverview";
  const title = node("h1", "crumb-current", t(descriptor.titleKey));
  const narrowTitle = node(
    "span",
    "studio-narrow-title",
    descriptor.id === "image.compress" ? t("studioSharedCompress") : t(descriptor.titleKey),
  );
  const brand = node("a", "studio-brand", t("browserToolbox"));
  brand.href = link.href;
  brand.title = link.textContent;
  brand.setAttribute("aria-label", brand.textContent + " · " + link.textContent);
  // 窄屏仅保留品牌。两处入口都由宿主打开目录，修饰键另开时也保留原页。
  for (const entry of [brand, link]) {
    entry.setAttribute("aria-haspopup", "dialog");
    entry.target = "_blank";
    entry.rel = "noopener";
  }
  title.id = "tool-title";
  function separator() {
    const slash = node("span", "crumb-sep", "/");
    slash.setAttribute("aria-hidden", "true");
    return slash;
  }
  crumb.append(brand, separator(), link, separator(), title, narrowTitle);
  left.append(crumb);
  const center = node("div", "bt-header-center");
  const right = node("div", "bt-header-right");
  const localNote = node("span", "local-note", t("toolLocalBadge"));
  const actions = node("div", "studio-actions");
  right.append(localNote, actions);
  header.append(left, center, right);
  const toolbar = node("div", "bt-controls");
  toolbar.id = "tool-controls";
  const strip = node("div", "origin-strip");
  const origin = node("div", "studio-origin");
  const navigation = node("div", "studio-navigation");
  strip.append(origin, navigation);
  const board = node("div", "studio-board");
  board.id = "tool-workspace";
  const footer = node("footer", "bt-status");
  const statusText = node("span", "status-group");
  statusText.id = "tool-status";
  statusText.setAttribute("role", "status");
  const counts = node("div", "status-group studio-stats");
  footer.append(statusText, counts);
  const notification = node("div", "studio-toast");
  notification.setAttribute("role", "status");
  if (descriptor.id === "page.read") {
    root.setAttribute("aria-label", title.textContent);
  }
  root.append(header, toolbar, strip, board, footer, notification);
  function setOriginFirst(first = true) {
    if (first) toolbar.before(strip);
    else toolbar.after(strip);
  }
  setOriginFirst(["sql.restore", "data.mask", "link.extract", "image.ocr"].includes(descriptor.id));
  let timer;
  function clearToast() {
    clearTimeout(timer);
    notification.textContent = "";
    notification.classList.remove("is-error");
  }
  // 新编辑和新操作立即撤下上一条反馈。状态栏仍独立保留任务进度。
  for (const type of ["input", "change", "click"]) root.addEventListener(type, clearToast, true);
  return {
    root,
    header,
    left,
    center,
    right,
    title,
    narrowTitle,
    actions,
    localNote,
    toolbar,
    origin,
    strip,
    setOriginFirst,
    navigation,
    board,
    footer,
    status(text, { ok, error, warning } = {}) {
      if (statusText.textContent !== text || error) clearToast();
      statusText.textContent = text;
      statusText.dataset.state = error ? "error" : warning ? "warning" : ok ? "valid" : "";
    },
    stats(...values) {
      counts.replaceChildren(
        ...values.filter((v) => v !== "" && v != null).map((v) => node("span", "", v)),
      );
    },
    toast(text, error = false) {
      clearToast();
      if (root.ownerDocument.querySelector("dialog.studio-guard[open]")) return;
      notification.setAttribute("aria-live", error ? "assertive" : "polite");
      notification.textContent = text;
      notification.classList.toggle("is-error", error);
      if (!error) timer = setTimeout(clearToast, 2400);
    },
    clearToast,
  };
}
