// SPDX-License-Identifier: GPL-3.0-or-later
// 工作台只读取并临时选择模板；只有设置页能显式保存设备本地模板。
import {
  BUILTIN_TEMPLATES,
  matchTemplate,
  normalizeTemplate,
  templateRulePreview,
} from "./templates.js";

const text = (key) => globalThis.BrowserToolboxI18n?.message(key) || key;
const copy = (value) => structuredClone(value);
const BUILTIN_NAMES = Object.freeze({
  raw: "markdownTemplateRaw",
  article: "markdownTemplateArticle",
  technical: "markdownTemplateTechnical",
  note: "markdownTemplateNote",
});
const YAML_FIELDS = ["title", "source", "date", "site", "tags"];

async function request(action, input = {}) {
  const response = await chrome.runtime.sendMessage({
    handler: "browserToolbox.configuration",
    action,
    input,
  });
  if (!response?.ok) {
    throw Object.assign(new Error(response?.code || "CONFIGURATION_UNAVAILABLE"), {
      code: response?.code,
    });
  }
  return response.value;
}

function element(tag, value, attrs = {}) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  for (const [key, item] of Object.entries(attrs)) {
    if (key === "className") node.className = item;
    else if (key === "type") node.type = item;
    else node.setAttribute(key, item);
  }
  return node;
}

function field(parent, key, type = "text") {
  const label = element("label", text(key));
  const input = element(
    type === "textarea" ? "textarea" : "input",
    null,
    type === "textarea" ? {} : { type },
  );
  label.append(input);
  parent.append(label);
  return input;
}

function check(parent, key) {
  const label = element("label");
  const input = element("input", null, { type: "checkbox" });
  label.append(input, document.createTextNode(text(key)));
  parent.append(label);
  return input;
}

function button(parent, key, action) {
  const node = element("button", text(key), { type: "button" });
  node.dataset.templateAction = key;
  node.addEventListener("click", action);
  parent.append(node);
  return node;
}

function presetName(item) {
  return BUILTIN_NAMES[item.id] ? text(BUILTIN_NAMES[item.id]) : item.name;
}

// 规则行只表达保留或排除，选择器仍由纯模板校验器严格检查。
function rulesToText(template) {
  return (template.rules || []).map((rule) =>
    `${template.excludeRuleIds?.includes(rule.id) ? "-" : "+"} ${rule.selector}`
  ).join("\n");
}

function parseRuleLines(value, previous = []) {
  const lines = String(value).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 16) throw new Error("INVALID_TEMPLATE");
  const used = new Set();
  const rules = [];
  const includeRuleIds = [];
  const excludeRuleIds = [];
  for (const [index, line] of lines.entries()) {
    const match = /^([+-])\s+(.+)$/.exec(line);
    if (!match) throw new Error("INVALID_TEMPLATE");
    const existing = previous.find((item) => item.selector === match[2] && !used.has(item.id));
    let id = existing?.id || `rule${index + 1}`;
    while (used.has(id)) id += "_";
    used.add(id);
    rules.push({ id, selector: match[2] });
    (match[1] === "+" ? includeRuleIds : excludeRuleIds).push(id);
  }
  return { rules, includeRuleIds, excludeRuleIds };
}

function draftRuleLines(value, current) {
  if (value === rulesToText(current)) {
    return {
      rules: copy(current.rules || []),
      includeRuleIds: [...(current.includeRuleIds || [])],
      excludeRuleIds: [...(current.excludeRuleIds || [])],
    };
  }
  return parseRuleLines(value, current.rules || []);
}

export function mountTemplateView(
  container,
  {
    onChange = () => {},
    beforeChange = () => true,
    onPreviewDraft = null,
    source = null,
    mode = "workspace",
  } = {},
) {
  const root = element("section", null, { className: "markdown-template-view" });
  root.dataset.templateMode = mode;
  const heading = element("h3", text("markdownTemplateManage"));
  heading.id = "markdown-template-title";
  if (mode !== "settings") {
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", heading.id);
  }
  const selectLabel = element("label", text("markdownTemplateSelect"));
  const select = element("select");
  select.dataset.templateField = "select";
  selectLabel.append(select);
  const status = element("p", "", { role: "status", "aria-live": "polite" });
  const actions = element("div", null, { className: "markdown-template-actions" });
  if (mode === "settings") {
    // 模板有独立的本机保存通道。编辑和选择文件均不触发设置页的全局草稿监听。
    for (const type of ["input", "change"]) {
      root.addEventListener(type, (event) => event.stopPropagation());
    }
    const header = element("div", null, { className: "markdown-template-header" });
    header.append(heading, element("span", text("localStorage")));
    root.setAttribute("aria-labelledby", heading.id);
    selectLabel.replaceChildren(
      element("span", text("markdownTemplateSelect"), {
        className: "browser-toolbox-visually-hidden",
      }),
      select,
    );
    const toolbar = element("div", null, { className: "markdown-template-toolbar" });
    toolbar.append(selectLabel, actions);
    root.append(header, toolbar, status);
  } else {
    root.append(heading, selectLabel, actions, status);
  }
  container.replaceChildren(root);
  root.hidden = mode !== "settings";
  let userSelected = false;
  let items = [];
  let revision = 0;
  let current = copy(BUILTIN_TEMPLATES[0]);
  let pendingImport = null;
  let disposed = false;
  let ready = false;
  let priorFocus = null;
  let trialRevision = 0;
  let openRevision = 0;
  let importRevision = 0;
  let onBackdropClick = null;

  function close() {
    trialRevision++;
    openRevision++;
    root.hidden = true;
    if (priorFocus?.isConnected) priorFocus.focus({ preventScroll: true });
    priorFocus = null;
  }
  if (mode !== "settings") {
    onBackdropClick = (event) => {
      if (event.target === container && !root.hidden) close();
    };
    container.addEventListener("click", onBackdropClick);
    root.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const nodes = [
        ...root.querySelectorAll(
          "button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href]",
        ),
      ]
        .filter((item) => item.getClientRects().length > 0);
      if (!nodes.length) return;
      const index = nodes.indexOf(document.activeElement);
      if (event.shiftKey && index <= 0) {
        event.preventDefault();
        nodes.at(-1).focus();
      } else if (!event.shiftKey && (index === nodes.length - 1 || index < 0)) {
        event.preventDefault();
        nodes[0].focus();
      }
    });
  }

  function all() {
    return [...BUILTIN_TEMPLATES, ...items];
  }
  function redraw() {
    const id = current?.id;
    select.replaceChildren();
    const choices = all();
    if (current && !choices.some((item) => item.id === current.id)) choices.push(current);
    for (const item of choices) {
      const option = element("option", presetName(item.id === id ? current : item));
      option.value = item.id;
      option.selected = item.id === id;
      select.append(option);
    }
  }
  function previewCurrent() {
    if (!source?.snapshot) {
      status.textContent = text("markdownTemplatePreviewNeedsPage");
      return;
    }
    if (JSON.stringify(source.capturedRules || []) !== JSON.stringify(current.rules || [])) {
      status.textContent = text("markdownTemplatePreviewNeedsCapture");
      return;
    }
    try {
      const result = templateRulePreview(source.snapshot, current);
      const counts = result.map((item) => {
        const rule = current.rules.find((entry) => entry.id === item.id);
        const action = item.excluded ? text("toolMarkdownExclude") : text("toolMarkdownInclude");
        return `${action} ${rule?.selector || ""}: ${item.count}`;
      });
      status.textContent = `${text("markdownTemplatePreviewResult")}: ${counts.join("; ") || "0"}`;
    } catch (_) {
      status.textContent = text("markdownTemplatePreviewUnavailable");
    }
  }
  function changeTemplate(candidate) {
    const next = copy(candidate);
    if (JSON.stringify(next) === JSON.stringify(current)) return true;
    if (mode !== "settings" && beforeChange(copy(next), copy(current)) === false) return false;
    current = next;
    if (mode !== "settings") onChange(copy(current));
    return true;
  }
  select.addEventListener("change", () => {
    const candidate = all().find((item) => item.id === select.value) || BUILTIN_TEMPLATES[0];
    if (!changeTemplate(candidate)) {
      select.value = current.id;
      return;
    }
    userSelected = true;
    trialRevision++;
    populate();
    if (mode !== "settings") previewCurrent();
  });
  button(actions, "markdownTemplatePreview", previewCurrent);
  if (mode !== "settings") {
    button(actions, "close", close);
    const link = element("a", text("markdownTemplateManage"));
    link.href = chrome.runtime.getURL("pages/mouse_options.html?toolsTab=templates#toolsOverview");
    link.target = "_blank";
    link.rel = "noopener";
    actions.append(link);
  }

  let name, scope, title, origin, fence, host, path, rules, yaml, tags;
  let editor, draftName, draftRules, draftTags, trialButton;
  const parseTags = (value) =>
    String(value).split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  if (mode !== "settings") {
    const note = element("p", text("markdownTemplateTrialHint"));
    root.append(note);
    draftName = field(root, "markdownTemplateName");
    draftName.dataset.templateField = "trial-name";
    draftRules = field(root, "markdownTemplateRules", "textarea");
    draftRules.dataset.templateField = "trial-rules";
    draftRules.rows = 5;
    root.append(element("p", text("markdownTemplateRuleHint")));
    draftTags = field(root, "markdownTemplateTags", "textarea");
    draftTags.dataset.templateField = "trial-tags";
    draftTags.rows = 3;
    root.append(element("p", text("markdownTemplateTagsHint")));
    const trialActions = element("div", null, { className: "markdown-template-actions" });
    root.append(trialActions);
    const trialDraft = () =>
      normalizeTemplate({
        ...copy(current),
        name: draftName.value.trim(),
        tags: parseTags(draftTags.value),
        ...draftRuleLines(draftRules.value, current),
      });
    trialButton = button(trialActions, "markdownTemplateTryRules", async (event) => {
      if (!event.isTrusted) return;
      const requestRevision = ++trialRevision;
      if (!source?.allowRulePreview || typeof onPreviewDraft !== "function") return;
      try {
        const draft = trialDraft();
        status.textContent = text("markdownTemplateTrialRunning");
        const result = await onPreviewDraft(draft);
        if (disposed || requestRevision !== trialRevision) return;
        const lines = (result?.rules || []).map((item) => {
          const rule = draft.rules.find((entry) => entry.id === item.id);
          const action = draft.excludeRuleIds.includes(item.id)
            ? text("toolMarkdownExclude")
            : text("toolMarkdownInclude");
          return `${action} ${rule?.selector || ""}: ${item.count} · ${
            text("markdownTemplateAffectedBlocks")
          }: ${item.affectedBlocks}`;
        });
        lines.push(`${text("markdownTemplateExcludedBlocks")}: ${result?.excludedBlocks || 0}`);
        status.textContent = `${text("markdownTemplatePreviewResult")}:\n${lines.join("\n")}\n${
          text("markdownTemplateRestartForRules")
        }`;
      } catch (failure) {
        if (requestRevision !== trialRevision) return;
        status.textContent = text(
          failure?.code === "INVALID_TEMPLATE"
            ? "markdownTemplateInvalid"
            : "markdownTemplateTrialFailed",
        );
      }
    });
    trialButton.disabled = true;
    button(trialActions, "markdownTemplateExportTrial", () => {
      try {
        const draft = trialDraft();
        draft.id = `u${crypto.randomUUID().replaceAll("-", "").slice(0, 30)}`;
        downloadTemplate(draft);
        status.textContent = text("markdownTemplateExportTrialHint");
      } catch (_) {
        status.textContent = text("markdownTemplateInvalid");
      }
    });
    for (const input of [draftName, draftRules, draftTags]) {
      input.addEventListener("input", () => {
        trialRevision++;
        status.textContent = text("markdownTemplateRestartForRules");
      });
    }
  }
  if (mode === "settings") {
    editor = element("div", null, { className: "markdown-template-editor" });
    const grid3 = element("div", null, { className: "markdown-template-grid-3" });
    name = field(grid3, "markdownTemplateName");
    name.dataset.templateField = "name";
    const scopeLabel = element("label", text("markdownTemplateScope"));
    scope = element("select");
    for (
      const [value, key] of [["page", "markdownBatchFullPage"], ["article", "markdownBatchArticle"]]
    ) {
      const option = element("option", text(key));
      option.value = value;
      scope.append(option);
    }
    scopeLabel.append(scope);
    grid3.append(scopeLabel);
    const fenceLabel = element("label", text("markdownTemplateFence"));
    fence = element("select");
    for (const [value, label] of [["backtick", "```"], ["tilde", "~~~"]]) {
      const option = element("option", label);
      option.value = value;
      fence.append(option);
    }
    fenceLabel.append(fence);
    grid3.append(fenceLabel);
    editor.append(grid3);
    const flags = element("fieldset");
    flags.append(element("legend", text("markdownTemplateFields")));
    title = check(flags, "markdownTemplateIncludeTitle");
    origin = check(flags, "markdownTemplateIncludeSource");
    editor.append(flags);
    const yamlSet = element("fieldset");
    yamlSet.append(element("legend", text("markdownTemplateYaml")));
    yaml = Object.fromEntries(
      YAML_FIELDS.map((key) => [key, check(yamlSet, `markdownTemplateYaml_${key}`)]),
    );
    editor.append(yamlSet);
    tags = field(editor, "markdownTemplateTags", "textarea");
    tags.dataset.templateField = "tags";
    tags.rows = 1;
    tags.setAttribute("aria-describedby", "markdown-template-tags-hint");
    editor.append(
      element("p", text("markdownTemplateTagsHint"), { id: "markdown-template-tags-hint" }),
    );
    const grid2 = element("div", null, { className: "markdown-template-grid-2" });
    host = field(grid2, "markdownTemplateHost");
    host.dataset.templateField = "host";
    path = field(grid2, "markdownTemplatePath");
    path.dataset.templateField = "path";
    editor.append(grid2);
    rules = field(editor, "markdownTemplateRules", "textarea");
    rules.dataset.templateField = "rules";
    rules.rows = 1;
    rules.setAttribute("aria-describedby", "markdown-template-rule-hint");
    editor.append(
      element("p", text("markdownTemplateRuleHint"), { id: "markdown-template-rule-hint" }),
    );
    root.append(editor);
    const editActions = element("div", null, { className: "markdown-template-actions" });
    root.append(editActions);

    function buildDraft() {
      const isBuiltin = BUILTIN_TEMPLATES.some((item) => item.id === current.id);
      const template = {
        id: isBuiltin ? `u${crypto.randomUUID().replaceAll("-", "").slice(0, 30)}` : current.id,
        name: name.value.trim(),
        version: 1,
        scope: scope.value,
        includeTitle: title.checked,
        includeSource: origin.checked,
        codeFence: fence.value,
        yamlFields: YAML_FIELDS.filter((key) => yaml[key].checked),
        tags: parseTags(tags.value),
        ...draftRuleLines(rules.value, current),
      };
      if (host.value.trim()) template.host = host.value.trim();
      if (path.value.trim()) template.path = path.value.trim();
      return normalizeTemplate(template);
    }
    const save = button(editActions, "markdownTemplateSave", async () => {
      try {
        const draft = buildDraft();
        const next = items.filter((item) => item.id !== draft.id);
        next.push(draft);
        const saved = await request("saveMarkdownPresets", {
          expectedRevision: revision,
          items: next,
        });
        revision = saved.revision;
        items = saved.items;
        current = copy(draft);
        redraw();
        populate();
        status.textContent = text("markdownTemplateSaved");
      } catch (failure) {
        status.textContent = text(
          failure?.code === "MARKDOWN_PRESETS_CONFLICT"
            ? "markdownTemplateConflict"
            : "markdownTemplateInvalid",
        );
      }
    });
    button(editActions, "markdownTemplateDelete", async () => {
      if (BUILTIN_TEMPLATES.some((item) => item.id === current.id)) {
        status.textContent = text("markdownTemplateBuiltinProtected");
        return;
      }
      try {
        const saved = await request("saveMarkdownPresets", {
          expectedRevision: revision,
          items: items.filter((item) => item.id !== current.id),
        });
        revision = saved.revision;
        items = saved.items;
        current = copy(BUILTIN_TEMPLATES[0]);
        redraw();
        populate();
        status.textContent = text("markdownTemplateDeleted");
      } catch (failure) {
        status.textContent = text(
          failure?.code === "MARKDOWN_PRESETS_CONFLICT"
            ? "markdownTemplateConflict"
            : "markdownTemplateLoadFailed",
        );
      }
    });
    editActions.append(save);
    const exportButton = button(actions, "markdownTemplateExport", () => downloadTemplate(current));
    const downloadIcon = globalThis.BrowserToolboxToolIcons?.createIcon("download");
    if (downloadIcon) exportButton.prepend(downloadIcon);
    const importLabel = element("label", text("markdownTemplateImport"), {
      className: "markdown-template-import",
    });
    const file = element("input", null, { type: "file", accept: ".json,application/json" });
    file.dataset.templateField = "import";
    importLabel.append(file);
    actions.append(importLabel);
    const accept = button(actions, "markdownTemplateConfirmImport", async () => {
      if (!pendingImport) return;
      const imported = pendingImport;
      accept.disabled = true;
      file.disabled = true;
      try {
        const saved = await request("saveMarkdownPresets", {
          expectedRevision: revision,
          items: [...items, ...imported],
        });
        if (disposed) return;
        revision = saved.revision;
        items = saved.items;
        current = copy(imported[0]);
        pendingImport = null;
        redraw();
        populate();
        status.textContent = text("markdownTemplateSaved");
      } catch (failure) {
        if (disposed) return;
        status.textContent = text(
          failure?.code === "MARKDOWN_PRESETS_CONFLICT"
            ? "markdownTemplateConflict"
            : "markdownTemplateInvalid",
        );
      } finally {
        if (!disposed) {
          file.disabled = false;
          accept.disabled = !pendingImport;
          accept.hidden = !pendingImport;
        }
      }
    });
    accept.disabled = true;
    accept.hidden = true;
    file.addEventListener("change", async () => {
      const selectionRevision = ++importRevision;
      pendingImport = null;
      accept.disabled = true;
      accept.hidden = true;
      try {
        const chosen = file.files?.[0];
        if (!chosen || chosen.size > 128 * 1024) throw new Error("INVALID_TEMPLATE");
        const parsed = JSON.parse(await chosen.text());
        if (disposed || selectionRevision !== importRevision) return;
        if (
          parsed?.version !== 1 || !Array.isArray(parsed.items) || !parsed.items.length ||
          Object.keys(parsed).some((key) => !["version", "items"].includes(key))
        ) throw new Error("INVALID_TEMPLATE");
        const imported = parsed.items.map(normalizeTemplate);
        const ids = new Set(all().map((item) => item.id));
        for (const item of imported) {
          if (ids.has(item.id)) throw new Error("INVALID_TEMPLATE");
          ids.add(item.id);
        }
        if (items.length + imported.length > 32) throw new Error("INVALID_TEMPLATE");
        pendingImport = imported;
        accept.disabled = false;
        accept.hidden = false;
        status.textContent = `${text("markdownTemplateImportPreview")}: ${
          imported.map((item) => item.name).join(", ")
        }`;
      } catch (_) {
        if (disposed || selectionRevision !== importRevision) return;
        status.textContent = text("markdownTemplateInvalid");
      } finally {
        if (!disposed && selectionRevision === importRevision) file.value = "";
      }
    });
  }
  function downloadTemplate(template) {
    const blob = new Blob([JSON.stringify({ version: 1, items: [template] }, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = element("a");
    link.href = url;
    link.download = "browser-toolbox-markdown-template.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  function populate() {
    if (draftName) draftName.value = BUILTIN_NAMES[current.id] ? presetName(current) : current.name;
    if (draftRules) draftRules.value = rulesToText(current);
    if (draftTags) draftTags.value = (current.tags || []).join("\n");
    if (trialButton) {
      trialButton.disabled = !source?.allowRulePreview || typeof onPreviewDraft !== "function";
    }
    if (!editor) return;
    name.value = current.name || presetName(current);
    scope.value = current.scope;
    title.checked = current.includeTitle;
    origin.checked = current.includeSource;
    fence.value = current.codeFence;
    for (const key of YAML_FIELDS) yaml[key].checked = current.yamlFields.includes(key);
    host.value = current.host || "";
    path.value = current.path || "";
    rules.value = rulesToText(current);
    tags.value = (current.tags || []).join("\n");
  }
  async function open() {
    const requestRevision = ++openRevision;
    if (root.hidden && mode !== "settings") priorFocus = document.activeElement;
    root.hidden = false;
    if (mode !== "settings") select.focus({ preventScroll: true });
    try {
      const stored = await request("readMarkdownPresets");
      if (disposed || requestRevision !== openRevision) return;
      revision = stored.revision;
      items = stored.items;
      const candidate = !ready && !userSelected && mode !== "settings" && source?.host
        ? matchTemplate(items, { host: source.host, path: source.path || "/" }) ||
          BUILTIN_TEMPLATES[0]
        : all().find((item) => item.id === current.id) || BUILTIN_TEMPLATES[0];
      changeTemplate(candidate);
      ready = true;
      redraw();
      populate();
      if (mode !== "settings") previewCurrent();
      else status.textContent = "";
    } catch (_) {
      if (disposed || requestRevision !== openRevision) return;
      status.textContent = text("markdownTemplateLoadFailed");
      redraw();
      populate();
    }
  }
  redraw();
  populate();
  return Object.freeze({
    open,
    getTemplate: () => copy(current),
    setRulePreviewAllowed: (allowed) => {
      trialRevision++;
      if (source) source = { ...source, allowRulePreview: allowed === true };
      if (trialButton) {
        trialButton.disabled = !source?.allowRulePreview || typeof onPreviewDraft !== "function";
      }
    },
    setSource: (nextSource) => {
      trialRevision++;
      source = nextSource;
      if (ready && !userSelected && source?.host) {
        changeTemplate(
          matchTemplate(items, { host: source.host, path: source.path || "/" }) ||
            BUILTIN_TEMPLATES[0],
        );
        redraw();
      }
      populate();
      if (!root.hidden) previewCurrent();
    },
    dispose: () => {
      disposed = true;
      openRevision++;
      importRevision++;
      if (onBackdropClick) container.removeEventListener("click", onBackdropClick);
      if (!root.hidden && mode !== "settings") close();
      root.remove();
    },
  });
}
