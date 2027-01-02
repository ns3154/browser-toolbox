// 站点规则编辑器：规则顺序、字段编辑和行操作集中处理，避免主设置控制器维护 DOM 细节。
/**
 * 站点规则编辑器依赖。
 * @typedef {Object} BrowserToolboxSiteRulesEditorOptions
 * @property {Element} body 规则表格 body。
 * @property {function(): Array<Object>} getRules 获取可变规则列表。
 * @property {function(string): string} message 本地化函数。
 * @property {function(Object): void} onChange 变更回调。
 * @property {Document} [documentRef] DOM 文档。
 */
(function () {
  const moduleRegistry = globalThis.BrowserToolboxModuleRegistry;
  const matcher = globalThis.BrowserToolboxSiteRuleMatcher;
  const clone = globalThis.BrowserToolboxValueUtils.clone;
  const schema = globalThis.BrowserToolboxSettingsSchema;

  function newId(prefix = "rule") {
    return `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`}`;
  }

  function parseSiteOrigin(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
    try {
      const url = new URL(value);
      if (
        !["http:", "https:"].includes(url.protocol) || !url.hostname ||
        url.hostname.includes("*") || value !== url.origin
      ) return null;
      return url.origin;
    } catch (_) {
      return null;
    }
  }

  function matchingAlternatives(rules, origin) {
    if (!parseSiteOrigin(origin)) return [];
    const matches = matcher.matchingRules(rules, `${origin}/`)
      .map(({ rule }) => rule)
      .filter((rule) => (rule.matchType || "glob") === "glob" && rule.pattern.includes("*"));
    // 单条整站规则可直接编辑。出现重复时保留匹配器给出的顺序和仍可贡献字段的宽规则。
    const exact = matches.filter((rule) => rule.pattern === `${origin}/*`);
    return exact.length === 1 ? [] : matches;
  }

  const sectionLabels = {
    mouse: "siteProfileMouse",
    superDrag: "siteProfileSuperDrag",
    wheel: "siteProfileWheel",
    rocker: "rocker",
  };
  // 导入的配置档还可能包含编辑器没有单独输入框的高级阈值。
  const profileLabels = {
    mouse: {
      enabled: "siteProfileEnabled",
      triggerButton: "siteProfileTriggerButton",
      activationDistancePx: "siteProfileActivationDistance",
      sampleDistancePx: "sampleDistance",
      minimumSegmentDistancePx: "siteProfileMinimumSegmentDistance",
      turnHysteresisDegrees: "turnHysteresis",
      maxSegments: "maxSegments",
      maxDurationMs: "maxDuration",
      showTrail: "siteProfileShowTrail",
      showCommandHud: "siteProfileShowHud",
      suppressContextMenuAfterActivation: "suppressContextMenu",
    },
    superDrag: { enabled: "siteProfileEnabled", nativeBypassModifier: "siteProfileBypassModifier" },
    wheel: {
      enabled: "siteProfileEnabled",
      threshold: "siteProfileWheelThreshold",
      cooldownMs: "siteProfileCooldown",
      continuousTabSwitching: "continuousTabSwitching",
    },
    rocker: { enabled: "siteProfileEnabled" },
  };

  function profileValue(name, value, message) {
    if (typeof value === "boolean") {
      return message(value ? "settingsEProfileOn" : "settingsEProfileOff");
    }
    if (name === "triggerButton" && [0, 1, 2].includes(value)) {
      return message(["leftButton", "middleButton", "rightButton"][value]);
    }
    if (name === "nativeBypassModifier" && ["Alt", "Control", "Meta", "Shift"].includes(value)) {
      return message(`modifier${value}`);
    }
    return String(value);
  }

  function renderFieldSources(container, explanation, effectiveSettings, message) {
    const doc = container.ownerDocument;
    const hint = doc.createElement("p");
    hint.textContent = message("settingsEProfilePriority");
    const list = doc.createElement("ul");
    // 匹配器已按优先级降序排列。配置档开关和模块最终状态分别展示。
    for (const [section, fields] of Object.entries(profileLabels)) {
      for (const [name, label] of Object.entries(fields)) {
        const winner = (explanation.matchedRules || []).find(({ rule }) =>
          Object.hasOwn(rule.profile?.[section] || {}, name)
        );
        const value = explanation.effectiveProfile?.[section]?.[name] ??
          effectiveSettings[section]?.[name];
        if (value == null) continue;
        const source = winner
          ? `${message("siteRuleOrder")} ${winner.index + 1} · ${winner.rule.pattern}`
          : message("settingsEProfileGlobal");
        const item = doc.createElement("li");
        item.dataset.profileSource = `${section}.${name}`;
        item.textContent = `${message(sectionLabels[section])} · ${message(label)}: ` +
          `${profileValue(name, value, message)} — ${source}`;
        list.appendChild(item);
      }
    }
    container.replaceChildren(hint, list);
  }

  function prepareSiteRuleDraft(rules, origin) {
    const validOrigin = parseSiteOrigin(origin);
    if (!validOrigin) return null;
    const pattern = `${validOrigin}/*`;
    const existing = matcher.matchingRules(rules, `${validOrigin}/`).find(({ rule }) =>
      (rule.matchType || "glob") === "glob" && rule.pattern === pattern
    )?.rule;
    if (existing) return { rule: existing, created: false };
    const rule = { id: newId(), matchType: "glob", pattern, enabled: true, modules: {} };
    rules.push(rule);
    return { rule, created: true };
  }

  /**
   * 检查站点规则的 glob/regex 匹配式。
   * @param {unknown} rule 待检查规则。
   * @returns {{key: string, code: string}|null} 校验错误或空值。
   */
  function validatePattern(rule) {
    const pattern = rule?.pattern;
    const matchType = rule?.matchType || "glob";
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 2048) {
      return { key: "validationInvalidSiteRule", code: "invalid" };
    }
    if (matchType === "regex") {
      const safety = globalThis.BrowserToolboxRegexSafety;
      const analysis = safety?.analyze?.(pattern);
      if (analysis && !analysis.ok) {
        return {
          key: analysis.code === "complexity"
            ? "validationRegexComplexity"
            : "validationInvalidRegex",
          code: analysis.code,
        };
      }
    }
    if (!matcher?.compile?.(pattern, matchType)) {
      return {
        key: matchType === "regex" ? "validationInvalidRegex" : "validationInvalidSiteRule",
        code: "invalid",
      };
    }
    return null;
  }

  class SiteRulesEditor {
    /**
     * 创建站点规则表格编辑器。
     * @param {BrowserToolboxSiteRulesEditorOptions} options 编辑器依赖。
     */
    constructor({ body, getRules, message, onChange, documentRef = globalThis.document }) {
      this.body = body;
      this.getRules = getRules;
      this.message = message;
      this.onChange = onChange;
      this.document = documentRef;
      // 展开状态和事件都跟随规则对象，换表后同名的新规则不能接管旧行。
      this.expandedRules = new WeakSet();
      this.rowRules = new WeakMap();
      this.viewKeys = new WeakMap();
      this.viewKeySeq = 0;
      this.body.addEventListener("input", (event) => this.handleField(event));
      this.body.addEventListener("change", (event) => this.handleField(event));
      this.body.addEventListener("click", (event) => this.handleAction(event));
    }

    ruleIdCounts() {
      const counts = new Map();
      for (const rule of this.getRules()) {
        const id = rule?.id;
        if (typeof id === "string" && id.trim()) counts.set(id, (counts.get(id) || 0) + 1);
      }
      return counts;
    }

    viewKeyFor(rule, counts = this.ruleIdCounts()) {
      if (!rule || typeof rule !== "object") return "";
      // 先预留全表真实 ID，包括排在后面和重复的 ID。后加入的真实 ID 也可能占用旧临时键。
      let key = this.viewKeys.get(rule);
      if (key && !counts.has(key)) return key;
      if (counts.get(rule.id) === 1) return rule.id;
      do {
        key = `bt-view-rule-${++this.viewKeySeq}`;
      } while (counts.has(key));
      this.viewKeys.set(rule, key);
      return key;
    }

    updateSummary(row, rule) {
      const pattern = row.querySelector(".browser-toolbox-rule-url");
      pattern.textContent = rule.pattern || this.message("urlPattern");
      pattern.title = pattern.textContent;
      row.querySelector(".browser-toolbox-rule-match").textContent = this.message(
        rule.matchType === "regex" ? "siteRuleRegex" : "siteRuleGlob",
      );
      const names = moduleRegistry.entries({ siteRule: true })
        .filter((module) => rule.modules?.[module.id] === false)
        .map((module) => this.message(module.labelKey));
      const summary = row.querySelector(".browser-toolbox-rule-module-summary");
      const parts = [];
      if (names.length) {
        const locale = this.document.documentElement.lang || "en";
        if (this.listLocale !== locale) {
          this.listFormat = new Intl.ListFormat(locale);
          this.listLocale = locale;
        }
        const list = this.listFormat.format(names);
        parts.push(this.message("siteRuleDisabledModules") + ": " + list);
      }
      if (rule.profile) parts.push(this.message("siteRuleProfile"));
      summary.textContent = parts.join(" · ");
      summary.title = summary.textContent;
    }

    setRuleExpanded(id, expanded = true, expectedRule = null) {
      const row = [...this.body.querySelectorAll("tr[data-rule-id]")]
        .find((candidate) => candidate.dataset.ruleId === id);
      const rule = row && this.ruleFor(row);
      if (!rule || (expectedRule && rule !== expectedRule)) return null;
      if (expanded) this.expandedRules.add(rule);
      else this.expandedRules.delete(rule);
      row.dataset.expanded = expanded ? "true" : "false";
      const toggle = row.querySelector("button[data-action='toggleRuleDetails']");
      if (toggle) {
        const label = this.message(expanded ? "toolCollapse" : "toolExpand");
        toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
        toggle.setAttribute("aria-label", label);
        toggle.textContent = label;
      }
      return row;
    }

    ruleFor(element) {
      const row = element.closest("tr");
      const rule = this.rowRules.get(row);
      return rule && this.body.contains(row) && this.getRules().includes(rule) ? rule : null;
    }

    button(labelKey, action, disabled = false) {
      const button = this.document.createElement("button");
      button.type = "button";
      button.className = "browser-toolbox-rule-action";
      if (action === "removeRule") button.classList.add("danger");
      button.dataset.action = action;
      button.textContent = this.message(labelKey);
      button.setAttribute("aria-label", this.message(labelKey));
      button.disabled = disabled;
      return button;
    }

    cell(value, className = "") {
      const cell = this.document.createElement("td");
      if (className) cell.className = className;
      const nodeConstructor = this.document?.defaultView?.Node || globalThis.Node;
      if (nodeConstructor && value instanceof nodeConstructor) cell.appendChild(value);
      else cell.textContent = value == null ? "" : String(value);
      return cell;
    }

    updatePatternValidation(row, rule) {
      const pattern = row?._pattern;
      const error = row?._patternError;
      if (!pattern || !error) return;
      const validation = validatePattern(rule);
      if (!validation) {
        pattern.removeAttribute("aria-invalid");
        error.hidden = true;
        error.textContent = "";
        return;
      }
      pattern.setAttribute("aria-invalid", "true");
      error.hidden = false;
      error.textContent = this.message(validation.key);
    }

    updateDuplicateWarning(row, diagnostic) {
      const warning = row?._patternWarning;
      if (!warning) return;
      const hasDuplicate = Boolean(diagnostic?.hasDuplicate);
      warning.hidden = !hasDuplicate;
      warning.textContent = hasDuplicate ? this.message("siteRuleDuplicateWarning") : "";
    }

    updateDuplicateWarnings() {
      const rules = this.getRules();
      const diagnostics = matcher?.diagnose?.(rules) || [];
      const byRule = new Map(rules.map((rule, index) => [rule, diagnostics[index]]));
      for (const row of this.body.querySelectorAll("tr[data-rule-id]")) {
        this.updateDuplicateWarning(row, byRule.get(this.rowRules.get(row)));
      }
    }

    profileInput(field, section, name, value) {
      const profile = this.ruleFor(field).profile;
      if (section === "meta") {
        if (value) profile[name] = value;
        else delete profile[name];
        return;
      }
      profile[section] ||= {};
      if (value === "") delete profile[section][name];
      else if (field.dataset.profileBoolean) profile[section][name] = value === "true";
      else if (field.type === "number" || name === "triggerButton") {
        profile[section][name] = Number(value);
      } else profile[section][name] = value;
    }

    profileSectionLabel(section) {
      return this.message(sectionLabels[section] || section);
    }

    profileField(labelKey, section, name, type, value, options = {}) {
      const label = this.document.createElement("label");
      label.className = "browser-toolbox-site-profile-field";
      const text = this.document.createElement("span");
      text.textContent = this.message(labelKey);
      const isSelect = type === "select" || type === "boolean";
      const input = this.document.createElement(isSelect ? "select" : "input");
      if (!isSelect) input.type = type;
      input.dataset.profileSection = section;
      input.dataset.profileField = name;
      input.setAttribute("aria-label", this.message(labelKey));
      if (isSelect) {
        if (type === "boolean") input.dataset.profileBoolean = "true";
        const choices = type === "boolean"
          ? [["true", "settingsEProfileOn"], ["false", "settingsEProfileOff"]]
          : options.options;
        // 每个下拉框都能单独撤销覆盖。数值 0 仍是明确选择的左键。
        for (const [optionValue, optionLabel] of [["", "settingsEProfileInherit"], ...choices]) {
          const option = this.document.createElement("option");
          option.value = optionValue;
          option.textContent = this.message(optionLabel);
          input.appendChild(option);
        }
        input.value = value == null ? "" : String(value);
      } else {
        if (value != null) input.value = String(value);
        if (options.min != null) input.min = String(options.min);
        if (options.max != null) input.max = String(options.max);
        input.step = "1";
      }
      label.append(text, input);
      return label;
    }

    renderProfile(rule) {
      const profile = rule.profile || {};
      const details = this.document.createElement("details");
      details.className = "browser-toolbox-site-rule-profile";
      details.open = Boolean(rule.profile);
      const summary = this.document.createElement("summary");
      summary.textContent = this.message("siteRuleProfile");
      const hint = this.document.createElement("p");
      hint.className = "browser-toolbox-site-profile-hint";
      hint.textContent = this.message("settingsEProfilePriority");
      const meta = this.document.createElement("div");
      meta.className = "browser-toolbox-site-profile-meta";
      meta.append(
        this.profileField("siteRuleProfile", "meta", "preset", "select", profile.preset, {
          options: [
            ...Object.entries(schema?.SITE_PROFILE_PRESETS || {}).map(([value, preset]) => [
              value,
              preset.labelKey,
            ]),
            ["custom", "siteRuleProfileCustom"],
          ],
        }),
        this.profileField("siteProfileName", "meta", "name", "text", profile.name),
      );
      const sections = this.document.createElement("div");
      sections.className = "browser-toolbox-site-profile-sections";
      const mouse = this.document.createElement("fieldset");
      mouse.className = "browser-toolbox-site-profile-section";
      const mouseLegend = this.document.createElement("legend");
      mouseLegend.textContent = this.profileSectionLabel("mouse");
      mouse.appendChild(mouseLegend);
      mouse.append(
        this.profileField(
          "siteProfileEnabled",
          "mouse",
          "enabled",
          "boolean",
          profile.mouse?.enabled,
        ),
        this.profileField(
          "siteProfileTriggerButton",
          "mouse",
          "triggerButton",
          "select",
          profile.mouse?.triggerButton,
          {
            options: [["0", "leftButton"], ["1", "middleButton"], ["2", "rightButton"]],
          },
        ),
        this.profileField(
          "siteProfileActivationDistance",
          "mouse",
          "activationDistancePx",
          "number",
          profile.mouse?.activationDistancePx,
          { min: 1, max: 200 },
        ),
        this.profileField(
          "siteProfileMinimumSegmentDistance",
          "mouse",
          "minimumSegmentDistancePx",
          "number",
          profile.mouse?.minimumSegmentDistancePx,
          { min: 2, max: 500 },
        ),
        this.profileField(
          "siteProfileShowTrail",
          "mouse",
          "showTrail",
          "boolean",
          profile.mouse?.showTrail,
        ),
        this.profileField(
          "siteProfileShowHud",
          "mouse",
          "showCommandHud",
          "boolean",
          profile.mouse?.showCommandHud,
        ),
        this.profileField(
          "suppressContextMenu",
          "mouse",
          "suppressContextMenuAfterActivation",
          "boolean",
          profile.mouse?.suppressContextMenuAfterActivation,
        ),
      );
      const superDrag = this.document.createElement("fieldset");
      superDrag.className = "browser-toolbox-site-profile-section";
      const superDragLegend = this.document.createElement("legend");
      superDragLegend.textContent = this.profileSectionLabel("superDrag");
      superDrag.append(
        superDragLegend,
        this.profileField(
          "siteProfileEnabled",
          "superDrag",
          "enabled",
          "boolean",
          profile.superDrag?.enabled,
        ),
        this.profileField(
          "siteProfileBypassModifier",
          "superDrag",
          "nativeBypassModifier",
          "select",
          profile.superDrag?.nativeBypassModifier,
          {
            options: [["Alt", "modifierAlt"], ["Control", "modifierControl"], [
              "Meta",
              "modifierMeta",
            ], ["Shift", "modifierShift"]],
          },
        ),
      );
      const wheel = this.document.createElement("fieldset");
      wheel.className = "browser-toolbox-site-profile-section";
      const wheelLegend = this.document.createElement("legend");
      wheelLegend.textContent = this.profileSectionLabel("wheel");
      wheel.append(
        wheelLegend,
        this.profileField(
          "siteProfileEnabled",
          "wheel",
          "enabled",
          "boolean",
          profile.wheel?.enabled,
        ),
        this.profileField(
          "continuousTabSwitching",
          "wheel",
          "continuousTabSwitching",
          "boolean",
          profile.wheel?.continuousTabSwitching,
        ),
        this.profileField(
          "siteProfileWheelThreshold",
          "wheel",
          "threshold",
          "number",
          profile.wheel?.threshold,
          { min: 10, max: 2000 },
        ),
        this.profileField(
          "siteProfileCooldown",
          "wheel",
          "cooldownMs",
          "number",
          profile.wheel?.cooldownMs,
          { min: 0, max: 5000 },
        ),
      );
      const rocker = this.document.createElement("fieldset");
      rocker.className = "browser-toolbox-site-profile-section";
      const rockerLegend = this.document.createElement("legend");
      rockerLegend.textContent = this.profileSectionLabel("rocker");
      rocker.append(
        rockerLegend,
        this.profileField(
          "siteProfileEnabled",
          "rocker",
          "enabled",
          "boolean",
          profile.rocker?.enabled,
        ),
      );
      sections.append(mouse, superDrag, wheel, rocker);
      details.append(summary, hint, meta, sections);
      return details;
    }

    /**
     * 重绘全部规则行。
     * @returns {void}
     */
    render() {
      const rules = this.getRules();
      const counts = this.ruleIdCounts();
      const diagnostics = matcher?.diagnose?.(rules) || rules.map((_, index) => ({
        index,
        duplicateIndexes: [],
        hasDuplicate: false,
      }));
      this.body.replaceChildren();
      if (rules.length === 0) {
        const row = this.document.createElement("tr");
        row.className = "browser-toolbox-site-rule-empty-row";
        const empty = this.document.createElement("td");
        empty.colSpan = 5;
        empty.className = "browser-toolbox-empty-state";
        empty.textContent = this.message("siteRuleNoRules");
        row.appendChild(empty);
        this.body.appendChild(row);
        return;
      }
      for (const [index, rule] of rules.entries()) {
        this.renderRow(rule, index, rules.length, diagnostics[index], this.viewKeyFor(rule, counts));
      }
    }

    renderRow(rule, index, count, diagnostic, rowKey) {
      const row = this.document.createElement("tr");
      this.rowRules.set(row, rule);
      row.className = "browser-toolbox-site-rule-card";
      row.dataset.ruleId = rowKey;
      const isExpanded = this.expandedRules.has(rule);
      row.dataset.expanded = isExpanded ? "true" : "false";
      const matchType = this.document.createElement("select");
      matchType.dataset.field = "matchType";
      matchType.setAttribute("aria-label", this.message("siteRuleMatchType"));
      for (const [value, labelKey] of [["glob", "siteRuleGlob"], ["regex", "siteRuleRegex"]]) {
        const option = this.document.createElement("option");
        option.value = value;
        option.textContent = this.message(labelKey);
        matchType.appendChild(option);
      }
      matchType.value = rule.matchType === "regex" ? "regex" : "glob";
      const matchTypeLabel = this.document.createElement("span");
      matchTypeLabel.className = "browser-toolbox-rule-field-label";
      matchTypeLabel.textContent = this.message("siteRuleMatchType");
      const matchTypeCell = this.cell(matchType, "browser-toolbox-rule-match-cell");
      matchTypeCell.prepend(matchTypeLabel);

      const pattern = this.document.createElement("input");
      pattern.type = "text";
      pattern.dataset.field = "pattern";
      pattern.value = rule.pattern || "";
      pattern.placeholder = this.message(
        matchType.value === "regex" ? "siteRuleRegexHint" : "siteRuleGlobHint",
      );
      pattern.setAttribute("aria-label", this.message("urlPattern"));
      const patternError = this.document.createElement("div");
      patternError.className = "browser-toolbox-site-rule-error";
      patternError.id = "browser-toolbox-site-rule-error-" + index;
      patternError.setAttribute("role", "status");
      patternError.setAttribute("aria-live", "polite");
      const patternWarning = this.document.createElement("div");
      patternWarning.className = "browser-toolbox-site-rule-warning";
      patternWarning.id = "browser-toolbox-site-rule-warning-" + index;
      patternWarning.setAttribute("role", "status");
      patternWarning.hidden = true;
      pattern.setAttribute("aria-describedby", `${patternError.id} ${patternWarning.id}`);
      const patternLabel = this.document.createElement("span");
      patternLabel.className = "browser-toolbox-rule-field-label";
      patternLabel.textContent = this.message("urlPattern");
      const patternCell = this.cell(pattern, "browser-toolbox-rule-pattern-cell");
      patternCell.prepend(patternLabel);

      const enabledLabel = this.document.createElement("label");
      enabledLabel.className = "browser-toolbox-switch";
      const enabled = this.document.createElement("input");
      enabled.type = "checkbox";
      enabled.dataset.field = "enabled";
      enabled.checked = rule.enabled !== false;
      enabled.setAttribute("aria-label", this.message("siteRuleEnabled"));
      enabledLabel.title = this.message("siteRuleEnabled");
      enabledLabel.append(enabled);

      const modules = this.document.createElement("div");
      modules.className = "browser-toolbox-site-rule-modules";
      modules.setAttribute("aria-label", this.message("siteRuleDisableModules"));
      modules.setAttribute("aria-describedby", "site-rule-module-help");
      const modulesTitle = this.document.createElement("span");
      modulesTitle.className = "browser-toolbox-rule-section-label";
      modulesTitle.textContent = this.message("siteRuleDisableModules");
      const moduleOptions = this.document.createElement("div");
      moduleOptions.className = "browser-toolbox-site-rule-module-options";
      for (const module of moduleRegistry.entries({ siteRule: true })) {
        const label = this.document.createElement("label");
        label.className = "browser-toolbox-check";
        const checkbox = this.document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.dataset.module = module.id;
        checkbox.checked = rule.modules?.[module.id] === false;
        checkbox.setAttribute("aria-label", this.message(module.labelKey));
        label.append(checkbox, this.document.createTextNode(this.message(module.labelKey)));
        moduleOptions.appendChild(label);
      }
      modules.append(modulesTitle, moduleOptions, this.renderProfile(rule));
      const modulesCell = this.cell(modules, "browser-toolbox-rule-modules-cell");

      const overview = this.document.createElement("div");
      overview.className = "browser-toolbox-rule-overview";
      const rank = this.document.createElement("span");
      rank.className = "browser-toolbox-rule-priority";
      rank.textContent = "#" + (index + 1);
      rank.title = this.message("siteRuleOrder") + ": " + (index + 1);
      const url = this.document.createElement("bdi");
      url.className = "browser-toolbox-rule-url";
      const type = this.document.createElement("span");
      type.className = "browser-toolbox-rule-match";
      const moduleSummary = this.document.createElement("span");
      moduleSummary.className = "browser-toolbox-rule-module-summary";
      const toggle = this.button(isExpanded ? "toolCollapse" : "toolExpand", "toggleRuleDetails");
      toggle.classList.add("browser-toolbox-rule-toggle");
      toggle.setAttribute("aria-expanded", String(isExpanded));
      // 序号仅用于本次渲染，避免把导入的规则标识当成空格分隔的 ARIA 引用。
      url.id = "browser-toolbox-rule-url-" + index;
      enabled.setAttribute("aria-describedby", url.id);
      toggle.setAttribute("aria-describedby", url.id);
      overview.append(rank, url, type, moduleSummary, enabledLabel, toggle);
      const summaryCell = this.cell(overview, "browser-toolbox-rule-summary-cell");
      summaryCell.append(patternError, patternWarning);
      const actions = this.document.createElement("div");
      actions.className = "browser-toolbox-rule-actions";
      actions.append(
        this.button("moveUp", "moveUp", index === 0),
        this.button("moveDown", "moveDown", index === count - 1),
        this.button("duplicateRule", "duplicateRule"),
        this.button("removeRule", "removeRule"),
      );
      const actionCell = this.cell(actions, "browser-toolbox-rule-action-cell");
      const fields = [matchTypeCell, patternCell, modulesCell, actionCell];
      fields.forEach((cell, part) => cell.id = "browser-toolbox-rule-" + index + "-" + part);
      toggle.setAttribute("aria-controls", fields.map((cell) => cell.id).join(" "));
      row.append(summaryCell, ...fields);
      this.updateSummary(row, rule);
      row._pattern = pattern;
      row._patternError = patternError;
      row._patternWarning = patternWarning;
      this.updatePatternValidation(row, rule);
      this.updateDuplicateWarning(row, diagnostic);
      this.body.appendChild(row);
    }

    /**
     * 处理规则字段输入/变更事件。
     * @param {Event} event DOM 事件。
     * @returns {void}
     */
    handleField(event) {
      const field = event.target.closest?.("[data-field], [data-module], [data-profile-field]");
      if (!field) return;
      const rule = this.ruleFor(field);
      if (!rule) return;
      // 只为正在编辑的无标识行生成持久 ID。保留本次编辑的视图键和输入框，连续事件仍指向原行。
      if (typeof rule.id !== "string" || !rule.id.trim()) rule.id = newId();
      if (field.dataset.profileField) {
        const section = field.dataset.profileSection;
        const name = field.dataset.profileField;
        const value = field.value;
        if (section === "meta" && name === "preset") {
          if (!value) delete rule.profile;
          else if (value !== "custom" && schema?.SITE_PROFILE_PRESETS?.[value]) {
            rule.profile = clone(schema.SITE_PROFILE_PRESETS[value].profile);
          } else {
            rule.profile ||= {};
            rule.profile.preset = "custom";
          }
          this.render();
          this.onChange({ type: "profile", rule });
          return;
        }
        rule.profile ||= { preset: "custom" };
        rule.profile.preset = "custom";
        this.profileInput(field, section, name, value);
        const preset = field.closest("tr")?.querySelector("[data-profile-field='preset']");
        if (preset) preset.value = "custom";
        this.updateSummary(field.closest("tr"), rule);
        this.onChange({ type: "profile", rule });
        return;
      }
      if (field.dataset.field === "pattern") rule.pattern = field.value;
      if (field.dataset.field === "matchType") {
        rule.matchType = field.value;
        const pattern = field.closest("tr")?.querySelector("[data-field='pattern']");
        if (pattern) {
          pattern.placeholder = this.message(
            field.value === "regex" ? "siteRuleRegexHint" : "siteRuleGlobHint",
          );
        }
      }
      if (field.dataset.field === "enabled") rule.enabled = field.checked;
      if (field.dataset.module) {
        rule.modules ||= {};
        if (field.checked) rule.modules[field.dataset.module] = false;
        else delete rule.modules[field.dataset.module];
      }
      this.updateSummary(field.closest("tr"), rule);
      if (field.dataset.field === "pattern" || field.dataset.field === "matchType") {
        this.updatePatternValidation(field.closest("tr"), rule);
        this.updateDuplicateWarnings();
      }
      this.onChange({ type: "field", rule });
    }

    /**
     * 处理规则移动、复制和删除操作。
     * @param {Event} event DOM 事件。
     * @returns {void}
     */
    handleAction(event) {
      const button = event.target.closest?.("button[data-action]");
      if (!button || button.disabled) return;
      const rule = this.ruleFor(button);
      if (!rule) return;
      if (button.dataset.action === "toggleRuleDetails") {
        const rowKey = button.closest("tr").dataset.ruleId;
        this.setRuleExpanded(rowKey, !this.expandedRules.has(rule), rule);
        return;
      }
      const rules = this.getRules();
      const index = rules.indexOf(rule);
      if (button.dataset.action === "removeRule") {
        this.expandedRules.delete(rule);
        rules.splice(index, 1);
      }
      if (button.dataset.action === "moveUp" && index > 0) {
        [rules[index - 1], rules[index]] = [rules[index], rules[index - 1]];
      }
      if (button.dataset.action === "moveDown" && index < rules.length - 1) {
        [rules[index + 1], rules[index]] = [rules[index], rules[index + 1]];
      }
      if (button.dataset.action === "duplicateRule") {
        const copy = clone(rule);
        copy.id = newId();
        this.expandedRules.add(copy);
        rules.splice(index + 1, 0, copy);
      }
      this.render();
      this.onChange({ type: button.dataset.action, rule });
    }
  }

  globalThis.BrowserToolboxSiteRulesEditor = Object.freeze({
    SiteRulesEditor,
    matchingAlternatives,
    renderFieldSources,
    newId,
    parseSiteOrigin,
    prepareSiteRuleDraft,
    validatePattern,
  });
})();
