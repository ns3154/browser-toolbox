// BrowserToolbox 设置页控制器。命令下拉框从后台注册表读取，不维护第二份命令清单。
(function () {
  const repository = globalThis.BrowserToolboxSettingsRepositoryInstance;
  const vimiumSettings = globalThis.BrowserToolboxVimiumSettingsAdapterInstance;
  const schema = globalThis.BrowserToolboxSettingsSchema;
  const validator = globalThis.BrowserToolboxSettingsValidator;
  const moduleRegistry = globalThis.BrowserToolboxModuleRegistry;
  const settingsPolicy = globalThis.BrowserToolboxSettingsPolicy;
  const toolSettingsApi = globalThis.BrowserToolboxToolSettings;
  const quantizer = globalThis.BrowserToolboxDirectionQuantizer;
  const gestureLab = globalThis.BrowserToolboxGestureLab;
  const draftApi = globalThis.BrowserToolboxSettingsDraft;
  const applicationServiceApi = globalThis.BrowserToolboxSettingsApplicationService;
  const sectionsApi = globalThis.BrowserToolboxSettingsSections;
  const navigationApi = globalThis.BrowserToolboxSettingsNavigation;
  const changeSummaryApi = globalThis.BrowserToolboxSettingsChangeSummary;
  const siteRulesApi = globalThis.BrowserToolboxSiteRulesEditor;
  const siteShortcut = consumeSiteShortcut();
  let catalogBlock;
  const initialToolsTab = consumeToolsTab();
  const popupBuilderApi = globalThis.BrowserToolboxPopupLayoutBuilder;
  const bindingEditorApi = globalThis.BrowserToolboxBindingEditor;
  const settingsService = new applicationServiceApi.SettingsApplicationService({
    repository,
    vimiumSettings,
  });
  let settings;
  let draft;
  let registry;
  let editor;
  let bindingEditor;
  let navigation;
  let siteRulesEditor;
  let popupLayoutBuilder;
  let siteTestGeneration = 0;
  let previewPattern = [];
  let pendingCursorAsset = null;
  let cursorResetRequested = false;
  let operationInProgress = false;
  let pendingLayoutFocus = null;
  let layoutError = null;
  const IMPORT_BACKUP_PRUNE_KEEP = 5;
  let importBackupBusy = false;
  let importBackupRefreshPending = false;
  let cachedImportBackups = [];
  const directionMessageKeys = Object.freeze({
    U: "gestureDirectionUp",
    D: "gestureDirectionDown",
    L: "gestureDirectionLeft",
    R: "gestureDirectionRight",
  });
  const mouseGestureCardDefinitions = Object.freeze([
    { pattern: ["U"], arrow: "↑", direction: "gestureDirectionUp" },
    { pattern: ["R"], arrow: "→", direction: "gestureDirectionRight" },
    { pattern: ["L"], arrow: "←", direction: "gestureDirectionLeft" },
    { pattern: ["D"], arrow: "↓", direction: "gestureDirectionDown" },
  ]);

  function message(key) {
    return globalThis.BrowserToolboxI18n?.message(key) || key;
  }

  function formatValidationErrors(errors) {
    const formatter = globalThis.BrowserToolboxI18n?.formatValidationErrors;
    return formatter ? formatter(errors) : errors.join("\n");
  }

  function settingsSectionLabels() {
    return {
      general: message("generalAndTheme"),
      browserStartup: message("browserStartup"),
      search: message("searchEngines"),
      keyboard: message("keyboard"),
      mouse: message("mouseGestures"),
      superDrag: message("superDrag"),
      wheel: message("wheelRocker"),
      rocker: message("rocker"),
      cursor: message("cursor"),
      siteRules: message("siteRules"),
      privacy: message("privacyStatement"),
      toolsOverview: message("shortcutToolsConfig"),
      jsonFormatter: message("pageAutoFormatter"),
      appearance: message("cursor"),
      backupAbout: message("backupAbout"),
    };
  }

  function formatConflictDetails(error) {
    const domainLabels = {
      BrowserToolbox: message("browserToolbox"),
      browserToolbox: message("browserToolbox"),
      Vimium: "Vimium",
      vimium: "Vimium",
    };
    return (error?.conflicts || []).map((conflict) => {
      const fields = (conflict.paths || []).map((path) =>
        changeSummaryApi?.formatPath(path, settingsSectionLabels()) || path
      );
      if (conflict.truncated) fields.push(message("settingsConflictMore"));
      const label = domainLabels[conflict.name] || conflict.name;
      return fields.length > 0 ? `${label}: ${fields.join(", ")}` : label;
    });
  }

  function formatSettingsError(error) {
    return globalThis.BrowserToolboxSettingsErrorFormatter.format(error, {
      message,
      conflictDetails: formatConflictDetails(error),
    });
  }

  let upgradeWarning = "";
  function refreshUpgradeWarning() {
    const error = document.querySelector("#settings-error");
    if (error.textContent && error.textContent !== upgradeWarning) return;
    const quota = repository.upgradeQuota;
    upgradeWarning = quota ? formatSettingsError({ code: "browser-toolbox-sync-quota", quota }) : "";
    error.textContent = upgradeWarning;
    if (quota) document.querySelector("#save-status").textContent = "";
  }

  function hasUnsavedChanges() {
    // 还不能写入配置的名称原文也属于草稿，用户可纠正或放弃，不强制留下永久脏标记。
    return Boolean(draft?.isDirty || popupLayoutBuilder?.hasUnsavedChanges?.());
  }

  function clearLayoutError() {
    if (!layoutError) return;
    const error = document.querySelector("#settings-error");
    if (error.textContent === layoutError.message) {
      error.textContent = "";
      refreshUpgradeWarning();
    }
    layoutError = null;
  }

  function updateDraftStatus() {
    const dirty = hasUnsavedChanges();
    if (layoutError && !popupLayoutBuilder.hasUnsavedChanges()) clearLayoutError();
    const saveButton = document.querySelector("#save-settings");
    const discardButton = document.querySelector("#discard-changes");
    const dirtyStatus = document.querySelector("#dirty-status");
    const saveBar = document.querySelector(".browser-toolbox-save-bar");
    if (saveBar) saveBar.dataset.dirty = String(dirty);
    if (saveButton) saveButton.disabled = Boolean(popupLayoutBuilder?.draftState?.isCorrupt) || operationInProgress || Boolean(cursorSelection) || !dirty;
    if (discardButton) discardButton.disabled = operationInProgress || !dirty;
    if (dirtyStatus) dirtyStatus.textContent = dirty ? message("unsavedChanges") : "";
  }

  function setOperationBusy(busy) {
    operationInProgress = busy;
    const main = document.querySelector(".browser-toolbox-main");
    if (main) {
      if (busy) {
        main.setAttribute("aria-busy", "true");
        main.setAttribute("inert", "");
      } else {
        main.removeAttribute("aria-busy");
        main.removeAttribute("inert");
      }
    }
    for (const selector of ["#restore-defaults", "#import-settings"]) {
      const element = document.querySelector(selector);
      if (element) element.disabled = busy;
    }
    updateDraftStatus();
    if (!busy && pendingLayoutFocus) {
      const blockId = pendingLayoutFocus;
      pendingLayoutFocus = null;
      popupLayoutBuilder.focusErrorField?.(blockId);
    }
  }

  function updateSettingsSearchStatus(result) {
    const input = document.querySelector("#settings-section-search");
    const status = document.querySelector("#settings-search-status");
    if (!input || !status || !input.value.trim()) {
      if (status) status.textContent = "";
      return;
    }
    status.textContent = result?.matchedSections === 0
      ? message("settingsSearchNoResults")
      : `${message("settingsSearchMatches")}: ${result.matchedSections}`;
  }

  const SIDEBAR_EXPANDED_KEY = "browserToolboxSidebarExpanded";

  function readSidebarExpanded() {
    try {
      return globalThis.localStorage?.getItem(SIDEBAR_EXPANDED_KEY) !== "false";
    } catch {
      return true;
    }
  }

  function writeSidebarExpanded(expanded) {
    try {
      globalThis.localStorage?.setItem(SIDEBAR_EXPANDED_KEY, expanded ? "true" : "false");
    } catch {
      // 忽略无本地存储环境下的持久化错误。
    }
  }

  function applySidebarExpanded(expanded) {
    const layout = document.querySelector(".browser-toolbox-layout");
    const toggle = document.querySelector("#browser-toolbox-sidebar-toggle");
    layout?.classList.toggle("is-sidebar-expanded", Boolean(expanded));
    if (!toggle) return;
    const key = expanded ? "toolCollapse" : "toolExpand";
    const text = message(key);
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    toggle.setAttribute("aria-label", text);
    toggle.title = text;
    toggle.dataset.i18nAriaLabel = key;
    const label = toggle.querySelector(".browser-toolbox-sidebar-toggle-label");
    if (label) {
      label.dataset.i18n = key;
      label.textContent = text;
    }
  }

  function setupSidebarToggle() {
    const toggle = document.querySelector("#browser-toolbox-sidebar-toggle");
    const search = document.querySelector("#settings-section-search");
    const desktop = globalThis.matchMedia("(min-width: 1100px)");
    let preference = readSidebarExpanded();
    let narrowExpanded = false;
    let searching = false;
    const sync = () => {
      applySidebarExpanded(searching || (desktop.matches ? preference : narrowExpanded));
    };
    // 搜索和窄窗的临时展开都不改写桌面偏好。跨断点后重新按当前宽度布局。
    desktop.addEventListener("change", () => {
      narrowExpanded = false;
      sync();
    });
    const syncSearch = () => {
      searching = Boolean(search.value.trim());
      sync();
    };
    syncSearch();
    search.addEventListener("input", syncSearch);
    toggle?.addEventListener("click", () => {
      const next = toggle.getAttribute("aria-expanded") !== "true";
      if (searching) {
        applySidebarExpanded(next);
        return;
      }
      if (desktop.matches) {
        preference = next;
        writeSidebarExpanded(next);
      } else {
        narrowExpanded = next;
      }
      applySidebarExpanded(next);
    });
  }

  function syncNavigationTooltips() {
    for (const item of document.querySelectorAll(".browser-toolbox-nav-item, .browser-toolbox-nav-category")) {
      const label = item.querySelector("span[data-i18n]")?.textContent?.trim();
      if (label) item.title = label;
    }
  }

  function applySettingsTheme(themeOverride) {
    globalThis.BrowserToolboxTheme?.applyTheme?.(
      themeOverride ?? settings?.general?.theme,
      document,
    );
    editor?.draw?.();
  }

  function applySettingsLocale() {
    BrowserToolboxI18n.setLocale(settings.general.language);
    BrowserToolboxI18n.apply(document);
    renderDocumentLimits();
    applySettingsTheme();
    syncNavigationTooltips();
    const layout = document.querySelector(".browser-toolbox-layout");
    applySidebarExpanded(layout?.classList.contains("is-sidebar-expanded") ?? readSidebarExpanded());
    renderMouseEnabledStatus();
    renderMouseGestureCards();
    renderMissingRockerBindings();
    renderGestureLabStatus();
    if (navigation) {
      const result = navigation.filter(document.querySelector("#settings-section-search")?.value);
      updateSettingsSearchStatus(result);
    }
  }

  function markDraftDirty({ sync = false, force = false } = {}) {
    if (sync) readForm();
    draft?.markDirty(force);
    if (hasUnsavedChanges()) {
      const saveStatus = document.querySelector("#save-status");
      if (saveStatus) saveStatus.textContent = "";
    }
    updateDraftStatus();
  }

  function markSettingsSaved(next) {
    settings = draft.markSaved(next);
    updateDraftStatus();
  }

  function renderMouseEnabledStatus() {
    const status = document.querySelector(".browser-toolbox-settings-status-label");
    if (!status) return;
    status.textContent = settings?.mouse?.enabled === false
      ? message("mouseDisabledStatus")
      : message("mouseEnabledStatus");
  }

  async function loadRegistry() {
    const response = await chrome.runtime.sendMessage({
      handler: "browserToolbox.commandRegistry",
    });
    const commands = Array.isArray(response) ? response : [];
    const byName = new Map(commands.map((command) => [command.name, command]));
    registry = {
      commands,
      getCommand: (name) => byName.get(name) || null,
      listCommands: () => commands.slice(),
      validateBinding: (binding) => {
        const command = byName.get(binding?.commandName);
        const source = binding?.source || "mouseGesture";
        const validate = globalThis.BrowserToolboxCommandInvocation?.validateCommandMetadata;
        if (!validate) {
          if (!command) return { ok: false, error: "Unknown command: " + binding?.commandName };
          if (!command.supportedInputs?.includes(source)) {
            return { ok: false, error: command.name + " does not support " + source + "." };
          }
          return { ok: true, command };
        }
        return validate(command, {
          source,
          contextType: binding.context || null,
          options: Object.hasOwn(binding || {}, "options") ? binding.options : {},
        });
      },
    };
  }

  // 绑定表格由 BrowserToolboxBindingEditor 独立负责。

  function cursorAssetApi() {
    return globalThis.BrowserToolboxCursorAsset;
  }

  let cursorSelection = null;
  let cursorPreviewRevision = 0;

  // 仅检查新上传。按块边界识别 APNG，避免把压缩数据中的同名字符串当作动画。
  async function cursorFileError(asset) {
    const binary = atob(asset.slice(asset.indexOf(",") + 1));
    const bytes = Uint8Array.from(binary, (value) => value.charCodeAt(0));
    if (
      bytes.length < 33 || binary.slice(0, 8) !== "\x89PNG\r\n\x1a\n" ||
      binary.slice(12, 16) !== "IHDR"
    ) return "cursorFileInvalid";
    const view = new DataView(bytes.buffer);
    if (view.getUint32(8) !== 13) return "cursorFileInvalid";
    const limit = cursorAssetApi().MAX_DIMENSION;
    if (view.getUint32(16) > limit || view.getUint32(20) > limit) return "cursorFileDimensions";
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const length = view.getUint32(offset);
      const type = binary.slice(offset + 4, offset + 8);
      offset += length + 12;
      if (offset > bytes.length) return "cursorFileInvalid";
      if (type === "acTL" || type === "fcTL" || type === "fdAT") return "cursorFileAnimated";
      if (type !== "IEND") continue;
      if (length !== 0 || offset !== bytes.length) return "cursorFileInvalid";
      const metadata = cursorAssetApi()?.readPngAsset(asset);
      if (!metadata) return "cursorFileInvalid";
      // 后台标签可能暂停用于渲染的 Image.decode。直接解码将要保存的同一份字节。
      let timeout;
      try {
        const decoded = createImageBitmap(new Blob([bytes], { type: "image/png" })).then((bitmap) => {
          try {
            return bitmap.width === metadata.width && bitmap.height === metadata.height;
          } finally {
            // 即使超时或新选择已接管，迟到的位图仍须释放。
            bitmap.close();
          }
        });
        const valid = await Promise.race([
          decoded,
          new Promise((resolve) => timeout = setTimeout(() => resolve(false), 3000)),
        ]);
        return valid ? null : "cursorFileInvalid";
      } catch (_) {
        return "cursorFileInvalid";
      } finally {
        clearTimeout(timeout);
      }
    }
    return "cursorFileInvalid";
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      const finish = (event) => {
        clearTimeout(timer);
        reader.removeEventListener("load", finish);
        reader.removeEventListener("error", finish);
        reader.removeEventListener("abort", finish);
        if (event?.type === "load") resolve(String(reader.result || ""));
        else reject(new Error("CURSOR_FILE_READ_FAILED"));
      };
      const timer = setTimeout(() => {
        // 不依赖中止事件才能解锁。即使浏览器稍后才送达结果，也不再接收。
        finish();
        if (reader.readyState === FileReader.LOADING) reader.abort();
      }, 3000);
      reader.addEventListener("load", finish);
      reader.addEventListener("error", finish);
      reader.addEventListener("abort", finish);
      try {
        reader.readAsDataURL(file);
      } catch (_) {
        finish();
      }
    });
  }

  function beginCursorPreview() {
    // 切换草稿或显式重置时作废旧选择。异步读取结束时无权取消其间的新选择。
    cursorSelection = null;
    updateDraftStatus();
    document.querySelector("#cursor-file-error").textContent = "";
    return ++cursorPreviewRevision;
  }

  function renderCursorPreview(asset, status = null) {
    const image = document.querySelector("#cursor-preview");
    const label = document.querySelector("#cursor-file-status");
    if (asset && cursorAssetApi()?.isSafeAsset(asset)) {
      image.src = asset;
      image.hidden = false;
      label.textContent = status || message("cursorAsset");
    } else {
      image.removeAttribute("src");
      image.hidden = true;
      label.textContent = status || message("noCursorAsset");
    }
  }

  async function canPreviewCursorAsset(asset) {
    const metadata = cursorAssetApi()?.readPngAsset(asset);
    if (!metadata) return false;
    const image = new Image();
    image.src = asset;
    let timeout;
    try {
      const decoded = await Promise.race([
        image.decode().then(() => true),
        new Promise((resolve) => timeout = setTimeout(() => resolve(false), 3000)),
      ]);
      return decoded && image.naturalWidth === metadata.width &&
        image.naturalHeight === metadata.height;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  function stageCursorDraft(asset, { enable = true } = {}) {
    if (!draft || !settings || !cursorAssetApi()?.isSafeAsset(asset)) return false;
    pendingCursorAsset = asset;
    cursorResetRequested = false;
    if (enable) document.querySelector("#cursor-enabled").checked = true;
    beginCursorPreview();
    renderCursorPreview(asset, message("localCursorDraftPreview"));
    markDraftDirty({ force: true });
    return true;
  }

  async function loadCursorPreview() {
    const revision = beginCursorPreview();
    const id = settings.cursor.localAssetId;
    let asset;
    try {
      if (id) asset = await repository.readLocalAsset(id);
    } catch (error) {
      if (revision === cursorPreviewRevision) throw error;
    }
    // 新图尚未通过校验时可以显示原图，但不能清掉错误或解除保存限制。
    if (revision === cursorPreviewRevision && settings.cursor.localAssetId === id) {
      renderCursorPreview(asset, id);
    }
  }

  function commandLabel(command) {
    if (!command) return message("unassigned");
    if (command.i18nKey && BrowserToolboxI18n?.hasMessage?.(command.i18nKey)) {
      return message(command.i18nKey);
    }
    return command.title || command.desc || command.name || message("unassigned");
  }

  function createMouseGestureIcon(arrow) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 32 32");
    svg.setAttribute("class", "browser-toolbox-mouse-gesture-icon");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const paths = {
      "↑": "M16 27V5m0 0-6 6m6-6 6 6",
      "→": "M5 16h22m0 0-6-6m6 6-6 6",
      "←": "M27 16H5m0 0 6-6m-6 6 6 6",
      "↓": "M16 5v22m0 0-6-6m6 6 6-6",
    };
    path.setAttribute("d", paths[arrow] || paths["↑"]);
    svg.appendChild(path);
    return svg;
  }

  function createMouseGestureEditIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "browser-toolbox-mouse-gesture-edit-icon");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute(
      "d",
      "m4 17.5-.7 3.2 3.2-.7L18.8 7.7a2.3 2.3 0 0 0-3.2-3.2L4 17.5Zm10.8-11.4 3.2 3.2",
    );
    svg.appendChild(path);
    return svg;
  }

  function updateMouseInspectorDetail(commandText, patternText) {
    const commandNode = document.querySelector("#mouse-inspector-command");
    const noteNode = document.querySelector("#mouse-inspector-pattern-note");
    if (commandNode) commandNode.textContent = commandText || message("unassigned");
    if (noteNode && patternText) noteNode.textContent = patternText;
  }

  function previewGesture(pattern, updateInput = true) {
    setPreviewPattern(pattern, updateInput);
    editor.showPattern(previewPattern);
  }

  function openGestureBinding() {
    document.querySelector("#mouse-advanced-settings").open = true;
    const input = document.querySelector("#gesture-pattern-input");
    input.focus();
    input.select();
  }

  function renderMissingRockerBindings() {
    const root = document.querySelector("#missing-rocker-bindings");
    if (!root) return;
    root.replaceChildren();
    const occupied = (sequence) => settings.rocker.bindings.some((item) => item.sequence === sequence);
    for (const template of schema.DEFAULT_SETTINGS.rocker.bindings) {
      const { sequence } = template;
      if (occupied(sequence)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.sequence = sequence;
      const label = sequence === "HOLD_RIGHT_THEN_CLICK_LEFT"
        ? "holdRightThenClickLeft"
        : "holdLeftThenClickRight";
      button.textContent = `${message("addBinding")} · ${message(label)}`;
      button.addEventListener("click", () => {
        // 停用的绑定也占用方向，只补缺项，不重置已有动作或模块开关。
        if (!root.contains(button) || occupied(sequence)) return;
        const binding = schema.clone(template);
        binding.id = siteRulesApi.newId("rocker");
        settings.rocker.bindings.push(binding);
        bindingEditor.renderRockerBindings(binding);
        renderMissingRockerBindings();
        markDraftDirty();
        document.querySelector("#rocker-bindings tr:last-child")._command.focus();
      });
      root.appendChild(button);
    }
    root.hidden = !root.childElementCount;
  }

  function renderMouseGestureCards() {
    const root = document.querySelector("#mouse-gesture-cards");
    if (!root) return;
    const bindings = settings?.mouse?.bindings || [];
    root.replaceChildren();
    let firstSelected = null;
    for (const definition of mouseGestureCardDefinitions) {
      const binding = bindings.find((candidate) =>
        JSON.stringify(candidate?.pattern || []) === JSON.stringify(definition.pattern)
      );
      const card = document.createElement("article");
      card.className = "browser-toolbox-mouse-gesture-card";
      card.dataset.pattern = definition.pattern.join(">");
      card.classList.toggle("is-selected", card.dataset.pattern === previewPattern.join(">"));
      const icon = createMouseGestureIcon(definition.arrow);
      const copy = document.createElement("span");
      copy.className = "browser-toolbox-mouse-gesture-card-copy";
      const direction = document.createElement("strong");
      direction.textContent = `${definition.arrow} ${message(definition.direction)}`;
      const command = document.createElement("small");
      command.textContent = commandLabel(registry?.getCommand(binding?.commandName));
      if (!binding) card.classList.add("is-unassigned");
      copy.append(direction, command);
      card.append(icon, copy, createMouseGestureEditIcon());
      if (binding && !firstSelected) {
        firstSelected = { card, definition, commandText: command.textContent, directionText: direction.textContent };
      }
      if (!binding) command.textContent = message("addBinding");
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      card.setAttribute("aria-label", `${direction.textContent}: ${command.textContent}`);
      const selectCard = () => {
        previewGesture(definition.pattern);
        updateMouseInspectorDetail(command.textContent, direction.textContent);
      };
      const focusBinding = () => {
        selectCard();
        if (!binding) return openGestureBinding();
        const advanced = document.querySelector("#mouse-advanced-settings");
        advanced.open = true;
        advanced.scrollIntoView({ block: "nearest" });
        [...document.querySelectorAll("#mouse-bindings tr")]
          .find((row) => row._binding === binding)?._pattern?.focus();
      };
      card.addEventListener("click", focusBinding);
      // 键盘经过卡片时保留当前输入，明确激活后才切换轨迹。
      card.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!event.repeat) focusBinding();
      });
      root.appendChild(card);
    }
    if (firstSelected && previewPattern.length === 0) {
      firstSelected.card.classList.add("is-selected");
      updateMouseInspectorDetail(firstSelected.commandText, firstSelected.directionText);
      if (editor?.points?.length === 0) editor.showPattern?.(firstSelected.definition.pattern);
    }
    const multiStep = document.querySelector("#mouse-multi-step-count");
    if (multiStep) {
      multiStep.textContent = String(bindings.filter((item) => item.pattern.length > 1).length);
    }
    const count = document.querySelector("#mouse-gesture-count");
    if (count) count.textContent = String(mouseGestureCardDefinitions.length);
  }

  function renderAllBindings() {
    bindingEditor?.renderAll();
    renderMouseEnabledStatus();
    renderMouseGestureCards();
    renderMissingRockerBindings();
    renderGestureLabStatus();
  }

  function renderSiteRules() {
    siteRulesEditor?.render();
  }

  function consumeToolsTab() {
    if (!globalThis.location?.href) return "layout";
    const url = new URL(globalThis.location.href);
    const values = url.searchParams.getAll("toolsTab");
    if (values.length === 0) return "layout";
    const blocks = url.searchParams.getAll("catalogBlock");
    if (blocks.length === 1 && values.length === 1 && values[0] === "tools") catalogBlock = blocks[0];
    url.searchParams.delete("catalogBlock");
    url.searchParams.delete("toolsTab");
    globalThis.history?.replaceState(null, "", url.href);
    if (values.length !== 1) return "layout";
    return ["layout", "tools", "templates"].includes(values[0]) ? values[0] : "layout";
  }

  function switchToolsTab(tabName, { focus = false } = {}) {
    const valid = ["layout", "tools", "templates"].includes(tabName) ? tabName : "layout";
    const tabs = document.querySelectorAll("[data-tools-tab]");
    const panels = document.querySelectorAll("[data-tools-tabpanel]");
    for (const tab of tabs) {
      const selected = tab.dataset.toolsTab === valid;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.toolsTabpanel !== valid;
    }
    const modeSwitch = document.querySelector("#popup-builder-mode-switch");
    if (modeSwitch) modeSwitch.hidden = valid !== "layout";
  }

  function showToolsSearchTarget(target, focusField) {
    switchToolsTab(target.tab);
    if (!focusField) return;
    const panel = document.querySelector('[data-panel="toolsOverview"]');
    const field = [...panel.querySelectorAll(target.selector)].find((element) =>
      !element.disabled && !element.closest("[hidden]")
    );
    // 模板编辑器可能尚未打开，窄窗也可能收起预设。只定位可见入口，绝不点击或重新载入。
    const fallback = target.tab === "templates"
      ? "#markdown-template-manage"
      : target.tab === "layout" ? ".bt-builder-presets button" : "#tools-enabled";
    const control = field || panel.querySelector(fallback) || panel.querySelector('[aria-selected="true"]');
    control?.focus({ preventScroll: true });
    control?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }

  function setupToolsSubtabs() {
    const tablist = document.querySelector(".bt-tools-subtabs");
    if (tablist && tablist.dataset.bound !== "true") {
      tablist.dataset.bound = "true";
      const tabs = [...tablist.querySelectorAll("[data-tools-tab]")];
      for (const tab of tabs) {
        tab.addEventListener("click", () => switchToolsTab(tab.dataset.toolsTab));
        tab.addEventListener("keydown", (event) => {
          const idx = tabs.indexOf(tab);
          if (idx < 0) return;
          let target = null;
          if (event.key === "ArrowRight") target = tabs[(idx + 1) % tabs.length];
          else if (event.key === "ArrowLeft") target = tabs[(idx - 1 + tabs.length) % tabs.length];
          else if (event.key === "Home") target = tabs[0];
          else if (event.key === "End") target = tabs.at(-1);
          if (!target) return;
          event.preventDefault();
          switchToolsTab(target.dataset.toolsTab, { focus: true });
        });
      }
    }
    const modeSwitch = document.querySelector("#popup-builder-mode-switch");
    if (modeSwitch && modeSwitch.dataset.bound !== "true") {
      modeSwitch.dataset.bound = "true";
      const buttons = [...modeSwitch.querySelectorAll("[data-builder-mode]")];
      for (const button of buttons) {
        button.addEventListener("click", () => {
          const mode = button.dataset.builderMode;
          for (const item of buttons) {
            item.setAttribute("aria-pressed", String(item === button));
          }
          popupLayoutBuilder?.setViewMode?.(mode);
        });
      }
    }
    switchToolsTab(initialToolsTab);
  }

  function consumeSiteShortcut() {
    if (!globalThis.location?.href) return null;
    const url = new URL(globalThis.location.href);
    const values = url.searchParams.getAll("siteOrigin");
    const modes = url.searchParams.getAll("siteMode");
    if (!values.length && !modes.length) return null;
    const reviewMode = modes.length === 1 && modes[0] === "review";
    // 管理参数异常时不能回退到允许自动创建草稿的旧入口。
    const origin = values.length === 1 && (!modes.length || reviewMode)
      ? siteRulesApi.parseSiteOrigin(values[0])
      : null;
    // 参数只在本次加载中使用；立即清理地址，避免刷新重复创建草稿。
    url.searchParams.delete("siteOrigin");
    url.searchParams.delete("siteMode");
    if (origin) url.hash = "siteRules";
    globalThis.history?.replaceState(null, "", url.href);
    return { origin, reviewMode };
  }

  async function inspectReviewSourceFromOpener(origin) {
    if (!globalThis.chrome?.tabs?.getCurrent || !globalThis.chrome?.tabs?.get) return null;
    try {
      const current = await chrome.tabs.getCurrent();
      if (!Number.isInteger(current?.openerTabId) || current.openerTabId < 0 ||
        current.openerTabId === current.id || !Number.isInteger(current.windowId) || current.windowId < 0 ||
        typeof current.incognito !== "boolean") return null;
      const opener = await chrome.tabs.get(current.openerTabId);
      if (
        opener?.id !== current.openerTabId ||
        opener.windowId !== current.windowId || opener.incognito !== current.incognito ||
        (opener.pendingUrl && opener.pendingUrl !== opener.url) ||
        typeof opener.url !== "string" || !opener.url
      ) return null;
      const parsed = globalThis.BrowserToolboxSiteRuleMatcher?.parseStrictHttpOrigin?.(opener.url);
      if (!parsed || parsed.origin !== origin) return null;
      return opener.url;
    } catch (_) {
      return null;
    }
  }

  function computeSiteShortcutCandidates() {
    if (!siteShortcut?.origin) return [];
    const { origin, matchedUrl = "", reviewMode } = siteShortcut;
    const counts = siteRulesEditor.ruleIdCounts();
    const candidate = (rule, index, matchedCurrent) => ({
      rule, index, matchedCurrent, key: siteRulesEditor.viewKeyFor(rule, counts),
    });
    if (!reviewMode) {
      return siteRulesApi.matchingAlternatives(settings.siteRules, origin)
        .map((rule) => candidate(rule, settings.siteRules.indexOf(rule), false));
    }
    const analysis = BrowserToolboxSiteRuleMatcher.analyzeOriginRules(
      settings.siteRules, matchedUrl, origin,
    );
    // 没有可信的来源页时，只能确认整站规则。不能拿首页代替实际地址去推断命中。
    const current = matchedUrl ? analysis.matchedRules : [];
    const others = matchedUrl
      ? [...analysis.exactSiteRules, ...analysis.sameOriginExceptions]
      : analysis.exactSiteRules;
    const matched = new Set(current.map((item) => item.index));
    return [
      ...current.map(({ rule, index }) => candidate(rule, index, true)),
      ...others.filter(({ index }) => !matched.has(index))
        .map(({ rule, index }) => candidate(rule, index, false)),
    ];
  }

  function renderSiteShortcutOptions({ preserveSelection = false, sourceChanged = false } = {}) {
    const { origin, matchedUrl, reviewMode } = siteShortcut;
    const choices = document.querySelector("#site-rule-alternatives");
    const select = document.querySelector("#site-rule-matching");
    const createBtn = document.querySelector("#site-rule-create-exact");
    const editBtn = document.querySelector("#site-rule-edit-match");
    const hint = document.querySelector("#site-rule-choice-hint");
    const previous = select.options[select.selectedIndex]?._rule;
    const candidates = computeSiteShortcutCandidates();
    const exact = candidates.some((item) => item.rule.pattern === `${origin}/*`);
    createBtn.hidden = reviewMode || exact;
    select.replaceChildren(...candidates.map((item) => {
      const badge = reviewMode
        ? "[" + message(item.matchedCurrent ? "popupReviewMatchedBadge" : "popupReviewSameOriginBadge") + "] "
        : "";
      const option = new Option(
        `${message("siteRuleOrder")} ${item.index + 1} · ${badge}${item.rule.pattern}`, item.key,
      );
      // 刷新时按原对象保留选择，不能把曾经选中的键转交给同名替换行。
      option._rule = item.rule;
      return option;
    }));
    if (sourceChanged) {
      select.selectedIndex = -1;
    } else if (preserveSelection) {
      select.selectedIndex = candidates.findIndex(({ rule }) => rule === previous);
    }
    select.disabled = candidates.length === 0;
    editBtn.disabled = select.selectedIndex < 0;
    const hintKey = reviewMode
      ? matchedUrl ? "popupReviewMatchedSourceHint" : "popupReviewOriginOnlyHint"
      : exact ? "settingsEDuplicateHint" : "settingsEWildcardHint";
    hint.textContent = [
      message(hintKey),
      !candidates.length && matchedUrl ? message("siteRuleNoMatchingRules") : "",
      sourceChanged ? message("tabManageChanged")
        : candidates.length && select.selectedIndex < 0 ? message("tabOrganizeInvalid") : "",
    ].filter(Boolean).join(" ");
    choices.hidden = !reviewMode && !candidates.length;
    return candidates;
  }

  async function refreshSiteReview(preserveSelection) {
    const rules = settings.siteRules;
    const generation = siteTestGeneration;
    const matchedUrl = await inspectReviewSourceFromOpener(siteShortcut.origin);
    // 导入、放弃、保存会整体替换规则。迟到的检查既不能接管新表，也不能覆盖手动测试。
    if (rules !== settings.siteRules) return;
    siteShortcut.matchedUrl = matchedUrl || "";
    renderSiteShortcutOptions({ preserveSelection });
    if (!matchedUrl || generation !== siteTestGeneration) return;
    const explanation = BrowserToolboxSiteRuleMatcher.explain(rules, matchedUrl);
    const effectiveSettings = settingsPolicy.withEffectiveSettings(settings, matchedUrl);
    document.querySelector("#site-rule-test-explanation").hidden = false;
    siteRulesApi.renderFieldSources(
      document.querySelector("#site-rule-field-sources"),
      explanation,
      effectiveSettings,
      BrowserToolboxI18n.displayMessage || message,
    );
  }

  function applySiteShortcut(createExact = false) {
    // 只有旧入口可以创建草稿。管理模式的展示与重新核对均由 refreshSiteReview 处理。
    if (!siteShortcut || siteShortcut.reviewMode) return;
    if (!siteShortcut.origin) {
      document.querySelector("#settings-error").textContent = message("siteRuleShortcutInvalid");
      return;
    }
    const candidates = renderSiteShortcutOptions();
    if (!createExact && candidates.length) {
      // 通配命中时先让用户选择，浏览匹配结果本身不创建草稿。
      document.querySelector("#site-rule-test-url").value = `${siteShortcut.origin}/`;
      testSiteRules();
      document.querySelector("#site-rule-matching")?.focus();
      return;
    }
    const choices = document.querySelector("#site-rule-alternatives");
    if (choices) choices.hidden = true;
    const result = siteRulesApi.prepareSiteRuleDraft(settings.siteRules, siteShortcut.origin);
    if (!result) {
      document.querySelector("#settings-error").textContent = message("siteRuleShortcutInvalid");
      return;
    }
    renderSiteRules();
    if (result.created) markDraftDirty();
    document.querySelector("#site-rule-test-url").value = `${siteShortcut.origin}/`;
    testSiteRules();
    document.querySelector("#save-status").textContent = message(
      result.created ? "siteRuleShortcutDraft" : "siteRuleShortcutExisting",
    );
    focusSiteRule(result.rule);
  }

  function focusSiteRule(rule) {
    const row = siteRulesEditor.setRuleExpanded(siteRulesEditor.viewKeyFor(rule), true, rule);
    if (!row) return false;
    row.scrollIntoView?.({ block: "center", inline: "nearest" });
    row.querySelector("[data-field=pattern]")?.focus();
    return true;
  }

  function clearSiteRuleExplanation() {
    const explanation = document.querySelector("#site-rule-test-explanation");
    const matches = document.querySelector("#site-rule-test-matches");
    const effective = document.querySelector("#site-rule-test-effective");
    if (explanation) explanation.hidden = true;
    matches?.replaceChildren();
    document.querySelector("#site-rule-field-sources").replaceChildren();
    document.querySelector("#site-rule-test-frames")?.replaceChildren();
    if (effective) effective.textContent = "";
  }

  function resetSiteTest() {
    siteTestGeneration++;
    const result = document.querySelector("#site-rule-test-result");
    result.removeAttribute("title");
    result.textContent = "";
    clearSiteRuleExplanation();
  }

  function renderSiteRuleExplanation(explanation, moduleNames, stateText) {
    const panel = document.querySelector("#site-rule-test-explanation");
    const matches = document.querySelector("#site-rule-test-matches");
    const effective = document.querySelector("#site-rule-test-effective");
    if (!panel || !matches || !effective) return;
    matches.replaceChildren();
    const matchedRules = explanation.matchedRules || [];
    if (matchedRules.length === 0) {
      const item = document.createElement("li");
      item.textContent = message("siteRuleNoMatchingRules");
      matches.appendChild(item);
    } else {
      for (const [precedence, { rule, index }] of matchedRules.entries()) {
        const item = document.createElement("li");
        const matchType = rule.matchType === "regex"
          ? message("siteRuleRegex")
          : message("siteRuleGlob");
        const disabled = moduleNames
          .filter((name) => rule.modules?.[name] === false)
          .map((name) => message(moduleRegistry.labelKey(name)));
        const details = rule.enabled === false
          ? message("disabled")
          : disabled.length > 0
          ? `${message("siteRuleDisabledModules")}: ${disabled.join(", ")}`
          : message("enabled");
        item.textContent = `${message("siteRulePrecedence")} ${precedence + 1} · ${
          message("siteRuleOrder")
        } ${index + 1}: ${matchType} — ${rule.pattern} (${details})`;
        matches.appendChild(item);
      }
    }
    const profile = explanation.effectiveProfile;
    const profileName = profile?.name ||
      (profile?.preset && schema?.SITE_PROFILE_PRESETS?.[profile.preset]
        ? message(schema.SITE_PROFILE_PRESETS[profile.preset].labelKey)
        : profile?.preset);
    effective.textContent = `${message("siteRuleEffectiveState")}: ${stateText}` +
      (profileName ? ` · ${message("siteRuleProfile")}: ${profileName}` : "");
    panel.hidden = false;
  }

  async function inspectSiteRuleFrames(url, generation) {
    const list = document.querySelector("#site-rule-test-frames");
    if (!list) return;
    const item = (text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    };
    list.replaceChildren(item(message("siteRuleLiveReading")));
    const request = BrowserToolboxMessageProtocol.create("browserToolbox.inspectFrameSettings");
    const unavailable = message("siteRuleLiveUnavailable");
    const inspectTab = async (tab) => {
      const label = message("siteRuleLiveTab").replace("{id}", tab.id);
      const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null);
      if (!frames?.length) return [item(`${label} · ${unavailable}`)];
      // 冻结或受限的 frame 无法回包，仍要让同一页面的其他 frame 显示实际状态。
      return Promise.all(frames.map(async ({ frameId, documentId }) => {
        const name = frameId === 0 ? message("siteRuleLiveTop") : `iframe ${frameId}`;
        const prefix = `${label} · ${name}`;
        let timer;
        let snapshot;
        try {
          snapshot = await Promise.race([
            chrome.tabs.sendMessage(tab.id, request, documentId ? { documentId } : { frameId }),
            new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1200); }),
          ]);
        } catch (_) {
          // frame 也可能在枚举后导航或关闭。
        } finally {
          clearTimeout(timer);
        }
        if (!snapshot?.modules) return item(`${prefix} · ${unavailable}`);
        const disabled = moduleRegistry.ids({ siteRule: true })
          .filter((id) => snapshot.modules[id] === false)
          .map((id) => message(moduleRegistry.labelKey(id)));
        const revision = snapshot.revision
          ? message("siteRuleLiveRevision").replace("{revision}", snapshot.revision)
          : message("siteRuleLiveFallback");
        const state = disabled.length
          ? `${message("siteRuleDisabledModules")} · ${disabled.join(", ")}`
          : message("siteRuleAllModulesEnabled");
        const rules = snapshot.rules.join(" › ") || message("siteRuleNoMatchingRules");
        return item([prefix, revision, rules, state].join(" · "));
      }));
    };
    let rows;
    try {
      const tabs = (await chrome.tabs.query({})).filter((tab) =>
        tab.url === url && Boolean(tab.incognito) === Boolean(chrome.extension?.inIncognitoContext)
      );
      rows = tabs.length
        ? (await Promise.all(tabs.map(inspectTab))).flat()
        : [item(message("siteRuleLiveNoTab"))];
    } catch (_) {
      rows = [item(unavailable)];
    }
    if (generation === siteTestGeneration) list.replaceChildren(...rows);
  }

  function testSiteRules() {
    const generation = ++siteTestGeneration;
    readForm();
    const matcher = globalThis.BrowserToolboxSiteRuleMatcher;
    const result = document.querySelector("#site-rule-test-result");
    if (!matcher || !result) return;
    const input = document.querySelector("#site-rule-test-url")?.value.trim() || "";
    if (!input) {
      result.removeAttribute("title");
      result.textContent = message("siteRuleEnterTestUrl");
      clearSiteRuleExplanation();
      return;
    }
    let url;
    try {
      url = new URL(input).href;
    } catch (_) {
      result.removeAttribute("title");
      result.textContent = message("siteRuleInvalidTestUrl");
      clearSiteRuleExplanation();
      return;
    }
    const moduleNames = moduleRegistry.ids({ siteRule: true });
    const defaults = {
      enabled: settings.general.enabled,
      ...moduleRegistry.enabledDefaults(settings),
    };
    const explanation = matcher.explain ? matcher.explain(settings.siteRules, url, defaults) : {
      matchedRules: [],
      effectiveRule: matcher.effectiveRule(settings.siteRules, url),
      effective: matcher.resolve(settings.siteRules, url, defaults),
    };
    const effectiveSettings = settingsPolicy?.withEffectiveSettings?.(settings, url) || settings;
    const effectiveState = effectiveSettings.effectiveModules || explanation.effective;
    explanation.effective = effectiveState;
    explanation.effectiveProfile = effectiveSettings.effectiveSiteProfile ||
      explanation.effectiveProfile;
    if (effectiveState.enabled === false) {
      moduleRegistry.disableAll(effectiveState);
    }
    if (matcher.exclusionState(settings.exclusionRules, url).disabled) {
      effectiveState.keyboard = false;
    }
    const disabled = moduleNames
      .filter((name) => effectiveState[name] === false)
      .map((name) => message(moduleRegistry.labelKey(name)));
    const stateText = disabled.length > 0
      ? `${message("siteRuleDisabledModules")}: ${disabled.join(", ")}`
      : message("siteRuleAllModulesEnabled");
    result.title = url;
    result.textContent = `${
      explanation.effectiveRule
        ? `${message("siteRuleMatched")} ${explanation.effectiveRule.pattern} (${url})`
        : message("siteRuleNotMatched")
    } ${message("siteRuleEffectiveState")}: ${stateText}`;
    renderSiteRuleExplanation(explanation, moduleNames, stateText);
    siteRulesApi.renderFieldSources(
      document.querySelector("#site-rule-field-sources"), explanation, effectiveSettings,
      BrowserToolboxI18n.displayMessage || message,
    );
    inspectSiteRuleFrames(url, generation);
  }

  function readForm() {
    sectionsApi?.readForm(settings);
    const { originalIfUnchanged } = globalThis.BrowserToolboxSettingsSyntax;
    settings.keyboard.keyMappings = originalIfUnchanged(settings.keyboard.keyMappings, syntaxBaseline.keyMappings);
    settings.searchEngines = originalIfUnchanged(settings.searchEngines, syntaxBaseline.searchEngines);
    // 空输入不能经 Number("") 变成有效的零阈值，尤其是只导入键盘字段时。
    const limit = document.querySelector("#document-max-auto-bytes");
    if (!limit.validity.valid) settings.tools.documentFormatter.maxAutoBytes = null;
    toolSettingsApi?.readForm(settings);
    // 布局草稿以 PopupLayoutBuilder 为唯一数据源，禁止从旧 DOM 覆盖。
    popupLayoutBuilder?.applyToSettings?.(settings);
    bindingEditor?.sync();
    return settings;
  }

  let customBytes = null;

  function syncDocumentPreset() {
    const input = document.querySelector("#document-max-auto-bytes");
    const preset = document.querySelector("#document-size-preset");
    // 精确字节始终是保存来源。非预设值只标为自定义，不向最近的 MiB 取整。
    preset.value = [...preset.options].some((option) => option.value === input.value)
      ? input.value
      : "custom";
    if (preset.value === "custom" && input.validity.valid) customBytes = input.value;
    renderDocumentLimits();
  }

  function renderDocumentLimits() {
    const input = document.querySelector("#document-max-auto-bytes");
    const hint = document.querySelector("#document-size-limits");
    const formatter = globalThis.BrowserToolboxDocumentFormatters;
    if (!input || !hint || !formatter) return;
    const json = formatter.documentSizeLimits("json", input.valueAsNumber);
    const other = formatter.documentSizeLimits("xml", input.valueAsNumber);
    const locale = BrowserToolboxI18n.locale();
    const limits = {
      jsonAuto: json.autoBytes,
      jsonMax: json.maxBytes,
      otherAuto: other.autoBytes,
      otherMax: other.maxBytes,
    };
    hint.textContent = message("settingsDocumentSizeLimits").replace(
      /\{(\w+)\}/g,
      (_, key) => formatter.formatLimitBytes(limits[key], locale),
    );
  }

  function writeForm({ clearBuilderHistory = false } = {}) {
    sectionsApi?.writeForm(settings);
    const choices = document.querySelector("#site-rule-alternatives");
    const hadChoices = !choices.hidden;
    choices.hidden = true;
    document.querySelector("#site-rule-matching").replaceChildren();
    resetSiteTest();
    syntaxBaseline = { keyMappings: settings.keyboard.keyMappings, searchEngines: settings.searchEngines };
    clearSyntaxErrors();
    popupLayoutBuilder?.loadFromSettings?.(settings, { clearHistory: clearBuilderHistory });
    toolSettingsApi?.writeForm(settings);
    const bindStatus = document.querySelector("#smart-selection-bind-status");
    if (bindStatus) bindStatus.textContent = "";
    customBytes = null;
    syncDocumentPreset();
    renderAllBindings();
    renderSiteRules();
    if (siteShortcut?.reviewMode && siteShortcut.origin) void refreshSiteReview(hadChoices);
    updateDraftStatus();
  }

  async function persistSettings(next, vimiumPatch = {}, { beforeImport = false } = {}) {
    const snapshot = await settingsService.commit(next, { registry, vimiumPatch, beforeImport });
    return snapshot.settings;
  }

  const syntaxFields = [
    ["keyMappings", "key-mappings", "keyboard-syntax-error", "settingsEMappingSyntax"],
    ["searchEngines", "search-engines", "search-syntax-error", "settingsESearchSyntax"],
  ];
  let syntaxTimer;
  let syntaxBaseline;

  function clearSyntaxErrors() {
    clearTimeout(syntaxTimer);
    for (const [, id, errorId] of syntaxFields) {
      document.getElementById(id).removeAttribute("aria-invalid");
      const hint = document.getElementById(errorId);
      hint.textContent = "";
      hint.hidden = true;
    }
  }

  function validateSyntax(candidate, showInForm = false) {
    const { originalIfUnchanged } = globalThis.BrowserToolboxSettingsSyntax;
    const mappings = originalIfUnchanged(candidate.keyboard.keyMappings, syntaxBaseline.keyMappings);
    const engines = originalIfUnchanged(candidate.searchEngines, syntaxBaseline.searchEngines);
    // 旧配置中原样保留的文本不阻断其他设置。只检查本次准备更改的字段。
    const valid = globalThis.BrowserToolboxSettingsSyntax.validate(
      mappings === syntaxBaseline.keyMappings ? "" : mappings,
      engines === syntaxBaseline.searchEngines ? "" : engines,
    );
    let first = null;
    for (const [field, id, errorId, key] of syntaxFields) {
      if (!valid[field]) first ||= { id, key };
      if (!showInForm) continue;
      const input = document.getElementById(id);
      const hint = document.getElementById(errorId);
      if (valid[field]) input.removeAttribute("aria-invalid");
      else input.setAttribute("aria-invalid", "true");
      hint.hidden = valid[field];
      hint.textContent = valid[field] ? "" : message(key);
    }
    return first;
  }

  function clearSettingsSearch() {
    const search = document.querySelector("#settings-section-search");
    if (search.value) {
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function showInvalidField(input) {
    const section = input.closest("[data-panel]").dataset.panel;
    clearSettingsSearch();
    navigation.activate(document.querySelector(`[data-section="${section}"]`));
    // 若失败字段位于工具配置子页内，先切换至对应子页再聚焦。
    const subPanel = input.closest("[data-tools-tabpanel]");
    if (subPanel) switchToolsTab(subPanel.dataset.toolsTabpanel);
    input.focus();
    input.scrollIntoView({ block: "center" });
  }

  function validateLayoutDraft() {
    const check = popupLayoutBuilder?.validateBeforeSave?.();
    if (!check || check.ok) {
      clearLayoutError();
      return true;
    }
    const error = document.querySelector("#settings-error");
    document.querySelector("#save-status").textContent = "";
    layoutError = { blockId: check.blockId, message: check.message || message("invalidSettings") };
    error.textContent = layoutError.message;
    if (check.reason === "composing") {
      // 组合结束事件仍需送达原输入框。切换面板或重绘聚焦都可能中断选字。
      return false;
    }
    clearSettingsSearch();
    navigation.activate(document.querySelector('[data-section="toolsOverview"]'));
    switchToolsTab("layout");
    error.scrollIntoView?.({ block: "center" });
    // 旧键盘导入期间整个主面板处于 inert，须在解除操作锁后才能真正聚焦。
    if (operationInProgress) pendingLayoutFocus = check.blockId;
    else popupLayoutBuilder.focusErrorField?.(check.blockId);
    return false;
  }

  function setupSaveShortcut() {
    const button = document.querySelector("#save-settings");
    document.addEventListener("keydown", (event) => {
      if (
        event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.ctrlKey === event.metaKey || event.shiftKey || event.altKey ||
        event.key.toLowerCase() !== "s" || document.querySelector('dialog[open], [aria-modal="true"]:not(dialog):not([hidden])') ||
        event.target.isContentEditable || event.target.closest?.(".cm-editor, [role=dialog], [role=alertdialog]")
      ) return;
      event.preventDefault();
      if (!event.repeat && !button.disabled && !operationInProgress && !importBackupBusy) {
        button.click();
      }
    });
  }

  function usesStudio(settings) {
    const tools = settings?.tools;
    const studio = globalThis.BrowserToolboxToolRegistry.STUDIO_IDS;
    return [...(tools?.pinnedIds || []), ...(tools?.contextMenu?.toolIds || [])].some((id) => studio.includes(id)) ||
      ["main", "drawer"].some((zone) => (tools?.popup?.[zone] || []).some((id) => studio.includes(id.slice(5))));
  }

  function layoutSummary(key, tools) {
    const blocks = globalThis.BrowserToolboxPopupBlocks;
    const layout = blocks.resolvePopupLayout(tools);
    return [message(key), ...["main", "drawer"].map((zone) =>
      message(zone === "main" ? "popupZoneMain" : "popupZoneDrawer") + " · " +
      layout[zone].map(({ id }) => message(blocks.getBlock(id).titleKey)).join(" / ")
    )].join("\n");
  }

  async function save() {
    // 读图期间不排队保存。校验结束后由用户明确提交当时的草稿。
    if (operationInProgress || cursorSelection) return;
    if (popupLayoutBuilder?.draftState?.isCorrupt) {
      document.querySelector("#settings-error").textContent = message("popupCorruptDesc");
      return;
    }
    if (!validateLayoutDraft()) return;
    clearTimeout(syntaxTimer);
    const invalid = validateSyntax({
      keyboard: { keyMappings: document.querySelector("#key-mappings").value },
      searchEngines: document.querySelector("#search-engines").value,
    }, true);
    if (invalid) {
      showInvalidField(document.getElementById(invalid.id));
      return;
    }
    const bytes = document.querySelector("#document-max-auto-bytes");
    if (!bytes.validity.valid) {
      showInvalidField(bytes);
      bytes.reportValidity();
      return;
    }
    const cursorAsset = pendingCursorAsset;
    setOperationBusy(true);
    document.querySelector("#save-status").textContent = message("saving");
    let createdCursorAssetId = null;
    let saveSucceeded = false;
    try {
      readForm();
      // 不在保存时给未编辑的历史无 ID 规则补写随机 ID，仅在新增或编辑规则行时生成。
      const candidate = schema.clone(settings);
      if (cursorResetRequested) {
        candidate.cursor.localAssetId = null;
        candidate.cursor.enabled = false;
      } else if (cursorAsset) {
        if (!cursorAssetApi()?.isSafeAsset(cursorAsset)) {
          document.querySelector("#settings-error").textContent = message("invalidSettings");
          document.querySelector("#save-status").textContent = "";
          return;
        }
        if (typeof globalThis.crypto?.randomUUID !== "function") {
          throw new Error(message("configurationUnavailable"));
        }
        createdCursorAssetId = `browserToolboxCursor-${globalThis.crypto.randomUUID()}`;
        candidate.cursor.localAssetId = createdCursorAssetId;
      }
      const result = validator.validate(candidate, registry);
      const error = document.querySelector("#settings-error");
      if (!result.ok) {
        error.textContent = formatValidationErrors(result.errors);
        error.scrollIntoView({ block: "center" });
        document.querySelector("#save-status").textContent = "";
        return;
      }
      const prior = settingsService.baseline?.browserToolbox;
      if (candidate.general?.browserSyncEnabled !== false && usesStudio(candidate) &&
        (prior?.general?.browserSyncEnabled === false || !usesStudio(prior)) &&
        !globalThis.confirm(message("catalogSyncWarning"))) {
        document.querySelector("#save-status").textContent = "";
        return;
      }
      error.textContent = "";
      if (createdCursorAssetId) {
        if (await repository.readLocalAsset(createdCursorAssetId) !== undefined) {
          throw new Error(message("configurationUnavailable"));
        }
        try {
          await repository.writeLocalAsset(createdCursorAssetId, cursorAsset);
        } catch (failure) {
          if (/quota/i.test(failure?.message || "")) {
            throw Object.assign(new Error("CONFIGURATION_LOCAL_QUOTA"), {
              code: "CONFIGURATION_LOCAL_QUOTA",
            });
          }
          throw failure;
        }
      }
      settings = await persistSettings(result.value);
      repository.upgradeQuota = null;
      // 存储不支持按引用状态原子删除；旧资源和结果未知的新资源都需保留。
      pendingCursorAsset = null;
      cursorResetRequested = false;
      applySettingsLocale();
      document.querySelector("#dirty-status").textContent = "";
      markSettingsSaved(settings);
      writeForm({ clearBuilderHistory: true });
      await loadCursorPreview();
      saveSucceeded = true;
    } catch (error) {
      const errorElement = document.querySelector("#settings-error");
      errorElement.textContent = formatSettingsError(error);
      // 长规则列表中保存栏固定在底部，将失败说明滚到视口中部，避免被保存栏遮住。
      errorElement.scrollIntoView({ block: "center" });
      if (error?.code === "browser-toolbox-sync-quota") {
        popupLayoutBuilder?.setExternalError?.({
          type: "quota",
          message: formatSettingsError(error),
        });
      } else if (error?.code === "browser-toolbox-settings-conflict" ||
        /^CONFIGURATION_.*CONFLICT$/.test(error?.code || "")) {
        const paths = Array.isArray(error.conflicts)
          ? error.conflicts.flatMap((c) => c?.paths || [String(c)])
          : [];
        popupLayoutBuilder?.setExternalError?.({
          type: "conflict",
          paths,
          summaries: [
            layoutSummary("catalogDraftLabel", settings.tools),
            layoutSummary("catalogStoredLabel", repository.getSettings().tools),
          ],
        });
      }
      document.querySelector("#save-status").textContent = "";
    } finally {
      setOperationBusy(false);
      if (saveSucceeded) document.querySelector("#save-status").textContent = message("saved");
    }
  }

  async function restoreDefaults() {
    if (
      operationInProgress ||
      !globalThis.confirm?.(message("restoreDefaultsConfirm"))
    ) return;
    setOperationBusy(true);
    let restored = false;
    try {
      readForm();
      const defaults = schema.clone(schema.DEFAULT_SETTINGS);
      // 恢复 BrowserToolbox 自身默认值时保留 Vimium 的键位和搜索引擎，避免按钮意外覆盖上游设置。
      defaults.keyboard.keyMappings = vimiumSettings.get("keyMappings");
      defaults.searchEngines = vimiumSettings.get("searchEngines");
      defaults.exclusionRules = vimiumSettings.get("exclusionRules");
      const result = validator.validate(defaults, registry);
      if (!result.ok) {
        document.querySelector("#settings-error").textContent = formatValidationErrors(
          result.errors,
        );
        return;
      }
      settings = await persistSettings(result.value, {
        exclusionRules: result.value.exclusionRules,
      });
      pendingCursorAsset = null;
      cursorResetRequested = false;
      markSettingsSaved(settings);
      writeForm({ clearBuilderHistory: true });
      await loadCursorPreview();
      applySettingsLocale();
      document.querySelector("#settings-error").textContent = "";
      restored = true;
    } catch (error) {
      document.querySelector("#settings-error").textContent = formatSettingsError(error);
    } finally {
      setOperationBusy(false);
      if (restored) document.querySelector("#save-status").textContent = message("saved");
    }
  }

  function exportSettings() {
    const payload = settingsService.createExportPayload(readForm(), {
      extensionVersion: chrome.runtime.getManifest().version,
    });
    downloadSettings(payload, "browser-toolbox-settings.json");
    updateDraftStatus();
  }

  function downloadSettings(payload, name) {
    const blob = new Blob([JSON.stringify(payload, null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function formatBackupBytes(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  }

  function renderImportBackupQuota(quota) {
    const node = document.querySelector("#import-backup-quota");
    if (!node) return;
    if (!quota) {
      node.textContent = "";
      return;
    }
    node.textContent = message("importBackupQuotaSummary")
      .replace("{used}", formatBackupBytes(quota.ownedBytes))
      .replace("{limit}", formatBackupBytes(quota.limitBytes))
      .replace("{count}", String(quota.importBackupCount));
  }

  function setImportBackupBusy(busy) {
    importBackupBusy = busy;
    const select = document.querySelector("#import-backup-select");
    const selected = select.selectedOptions[0];
    const hasSelection = !busy && Boolean(select.value) && Boolean(selected) && !selected.disabled;
    const valid = hasSelection && selected.dataset.backupStatus === "valid";
    const validCount = cachedImportBackups.filter((item) => item.status === "valid").length;
    document.querySelector("#import-backup-refresh").disabled = busy;
    document.querySelector("#import-backup-preview").disabled = !valid;
    document.querySelector("#import-backup-restore").disabled = !valid;
    document.querySelector("#import-backup-export").disabled = !valid;
    document.querySelector("#import-backup-export-cursor").disabled = !valid ||
      selected.dataset.cursorAssetPresent !== "true";
    document.querySelector("#import-backup-use-cursor").disabled = !valid ||
      selected.dataset.cursorAssetPresent !== "true";
    document.querySelector("#import-backup-delete").disabled = !hasSelection;
    document.querySelector("#import-backup-prune").disabled = busy ||
      validCount <= IMPORT_BACKUP_PRUNE_KEEP;
    select.disabled = busy;
  }

  function finishImportBackupOperation() {
    setImportBackupBusy(false);
    if (importBackupRefreshPending) {
      importBackupRefreshPending = false;
      void refreshImportBackups();
    }
  }

  async function refreshImportBackups({ preserveStatus = false } = {}) {
    if (importBackupBusy) {
      importBackupRefreshPending = true;
      return;
    }
    const select = document.querySelector("#import-backup-select");
    const status = document.querySelector("#import-backup-status");
    const selected = select.value;
    setImportBackupBusy(true);
    if (!preserveStatus) status.textContent = "";
    try {
      const client = globalThis.BrowserToolboxConfigurationClientInstance;
      const [items, quota] = await Promise.all([
        client.request("list-import-backups"),
        client.request("import-backup-quota").catch(() => null),
      ]);
      cachedImportBackups = items;
      renderImportBackupQuota(quota);
      select.replaceChildren();
      if (!items.length) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = message("none");
        select.append(option);
      }
      for (const item of items) {
        const option = document.createElement("option");
        option.value = item.key;
        option.dataset.backupStatus = item.status;
        option.dataset.backupDigest = item.backupDigest || "";
        option.dataset.cursorAssetPresent = String(item.cursorAssetPresent === true);
        const date = item.status === "valid" ? new Date(item.createdAt) : null;
        option.textContent = item.status === "valid"
          ? `${date.toLocaleString()}.${String(date.getMilliseconds()).padStart(3, "0")}` +
            (item.bytes ? ` (${formatBackupBytes(item.bytes)})` : "") +
            (item.cursorAssetMissing
              ? ` · ${message("importBackupAssetMissing")}`
              : item.cursorAssetInvalid
              ? ` · ${message("importBackupAssetInvalid")}`
              : "")
          : message("importBackupInvalid");
        select.append(option);
      }
      if (
        selected &&
        [...select.options].some((option) => option.value === selected && !option.disabled)
      ) {
        select.value = selected;
      } else {
        const firstValid = [...select.options].find((option) =>
          option.dataset.backupStatus === "valid"
        );
        if (firstValid) select.value = firstValid.value;
      }
    } catch (_) {
      cachedImportBackups = [];
      renderImportBackupQuota(null);
      select.replaceChildren();
      status.textContent = message("configurationUnavailable");
    } finally {
      finishImportBackupOperation();
    }
  }

  async function exportImportBackup() {
    const select = document.querySelector("#import-backup-select");
    const status = document.querySelector("#import-backup-status");
    if (!select.value || importBackupBusy) return;
    const key = select.value;
    setImportBackupBusy(true);
    status.textContent = "";
    try {
      const backup = await globalThis.BrowserToolboxConfigurationClientInstance.request(
        "export-import-backup",
        { key },
      );
      const view = backup.snapshot;
      const toolbox = applicationServiceApi.composeSettings(
        view.toolboxSource.value,
        view.keyboard,
      );
      const payload = globalThis.BrowserToolboxSettingsMigrations.createExportPayload(toolbox, {
        extensionVersion: chrome.runtime.getManifest().version,
        keyboardSettings: view.keyboard,
      });
      downloadSettings(payload, "browser-toolbox-before-import.json");
      const limitations = backup.legacyLimitations || [];
      status.textContent = message("importBackupExported") +
        (limitations.length
          ? `\n${message("importBackupUnsupported")}: ${limitations.join(", ")}${
            backup.legacyLimitationsTruncated ? ", …" : ""
          }`
          : "");
    } catch (_) {
      status.textContent = message("configurationUnavailable");
    } finally {
      finishImportBackupOperation();
    }
  }

  async function previewImportBackup() {
    const select = document.querySelector("#import-backup-select");
    const status = document.querySelector("#import-backup-status");
    if (!select.value || importBackupBusy) return;
    const key = select.value;
    setImportBackupBusy(true);
    status.textContent = "";
    try {
      const preview = await globalThis.BrowserToolboxConfigurationClientInstance.request(
        "preview-import-restore",
        { key },
      );
      if (preview.writeAllowed || preview.releaseAllowed || preview.lineageVerified) {
        throw new Error("INVALID_CONFIGURATION_RECOVERY");
      }
      const cursorKeys = {
        none: "importBackupCursorNone",
        missing: "importBackupCursorMissing",
        invalid: "importBackupCursorInvalid",
        unchecked: "importBackupCursorUnchecked",
        "header-valid": "importBackupCursorHeaderValid",
      };
      if (!Object.hasOwn(cursorKeys, preview.cursorStatus)) {
        throw new Error("INVALID_CONFIGURATION");
      }
      const fields = preview.keyboardFields.length
        ? preview.keyboardFields.join(", ")
        : message("none");
      const limitations = preview.legacyLimitations || [];
      status.textContent = [
        message("importBackupPreviewIntro"),
        `${message("importBackupPreviewKeyboard")}: ${fields}`,
        message(preview.toolboxChanged ? "importBackupToolboxChanged" : "importBackupToolboxSame"),
        `${message("importBackupPreviewCursor")}: ${message(cursorKeys[preview.cursorStatus])}`,
        preview.cursorChanged ? message("importBackupCursorChanged") : "",
        limitations.length
          ? `${message("importBackupUnsupported")}: ${limitations.join(", ")}${
            preview.legacyLimitationsTruncated ? ", …" : ""
          }`
          : "",
      ].filter(Boolean).join("\n");
    } catch (failure) {
      status.textContent = formatSettingsError(failure);
    } finally {
      finishImportBackupOperation();
    }
  }

  async function exportImportBackupCursor() {
    const select = document.querySelector("#import-backup-select");
    const status = document.querySelector("#import-backup-status");
    if (!select.value || importBackupBusy) return;
    const key = select.value;
    setImportBackupBusy(true);
    status.textContent = "";
    try {
      const cursor = await globalThis.BrowserToolboxConfigurationClientInstance.request(
        "export-import-cursor",
        { key },
      );
      const prefix = "data:image/png;base64,";
      if (typeof cursor.dataUrl !== "string" || !cursor.dataUrl.startsWith(prefix)) {
        throw new Error("INVALID_CURSOR_ASSET");
      }
      let binary;
      try {
        binary = atob(cursor.dataUrl.slice(prefix.length));
      } catch (_) {
        status.textContent = message("importBackupCursorDecodeFailed");
        return;
      }
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const blob = new Blob([bytes], {
        type: cursor.pngHeaderValid ? "image/png" : "application/octet-stream",
      });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = cursor.pngHeaderValid
          ? "browser-toolbox-pointer.png"
          : "browser-toolbox-pointer-original.bin";
        anchor.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      status.textContent = message(
        cursor.pngHeaderValid ? "importBackupCursorExported" : "importBackupCursorExportedInvalid",
      );
    } catch (failure) {
      status.textContent = formatSettingsError(failure);
    } finally {
      finishImportBackupOperation();
    }
  }

  async function useImportBackupCursor() {
    const select = document.querySelector("#import-backup-select");
    const status = document.querySelector("#import-backup-status");
    if (!select.value || importBackupBusy || operationInProgress || !draft || !settings) return;
    const key = select.value;
    setOperationBusy(true);
    setImportBackupBusy(true);
    status.textContent = message("importBackupCursorLoading");
    let timer;
    let staged = false;
    let feedback = null;
    try {
      const client = globalThis.BrowserToolboxConfigurationClientInstance;
      const cursor = await Promise.race([
        client.request("export-import-cursor", { key }),
        new Promise((_, reject) => timer = setTimeout(() => reject(new Error("TIMEOUT")), 5000)),
      ]);
      clearTimeout(timer);
      timer = null;
      if (!cursor.pngHeaderValid || !await canPreviewCursorAsset(cursor.dataUrl)) {
        feedback = "importBackupCursorUseInvalid";
        return;
      }
      if (!stageCursorDraft(cursor.dataUrl)) throw new Error("INVALID_CURSOR_ASSET");
      staged = true;
    } catch (_) {
      feedback = "importBackupCursorUseFailed";
    } finally {
      clearTimeout(timer);
      finishImportBackupOperation();
      setOperationBusy(false);
      if (feedback) status.textContent = message(feedback);
    }
    if (staged) {
      status.textContent = message("localCursorDraft");
      if (!document.querySelector('[data-panel="backupAbout"]').hidden) {
        navigation?.activate(document.querySelector('[data-section="appearance"]'), {
          focus: true,
        });
      }
      if (!document.querySelector('[data-panel="appearance"]').hidden) {
        document.querySelector("#local-cursor-status").textContent = message("localCursorDraft");
      }
    }
  }

  async function restoreImportBackup() {
    const select = document.querySelector("#import-backup-select");
    const status = document.querySelector("#import-backup-status");
    const selected = select.selectedOptions[0];
    if (
      !select.value || !selected || selected.dataset.backupStatus !== "valid" ||
      importBackupBusy || operationInProgress
    ) return;
    if (hasUnsavedChanges()) {
      status.textContent = message("configurationSaveFirst");
      return;
    }
    const key = select.value;
    const expectedBackupDigest = selected.dataset.backupDigest || null;
    setOperationBusy(true);
    setImportBackupBusy(true);
    status.textContent = "";
    let restored = false;
    try {
      const client = globalThis.BrowserToolboxConfigurationClientInstance;
      const preview = await client.request("preview-import-restore", { key });
      if (preview.legacyLimitations?.length) {
        status.textContent = `${message("importBackupUnsupported")}: ${
          preview.legacyLimitations.join(", ")
        }`;
        return;
      }
      if (preview.cursorStatus === "invalid") {
        status.textContent = message("importBackupRestoreInvalidCursor");
        return;
      }
      const allowMissingCursor = preview.cursorStatus === "missing";
      const fields = preview.keyboardFields.length
        ? preview.keyboardFields.join(", ")
        : message("none");
      const confirmLines = [
        message("importBackupRestoreConfirm"),
        `${message("importBackupPreviewKeyboard")}: ${fields}`,
        message(preview.toolboxChanged ? "importBackupToolboxChanged" : "importBackupToolboxSame"),
        allowMissingCursor ? message("importBackupRestoreMissingCursorConfirm") : "",
      ].filter(Boolean);
      if (!globalThis.confirm?.(confirmLines.join("\n"))) return;
      const result = await client.request("restore-import-backup", {
        key,
        expectedBackupDigest,
        allowMissingCursor,
      });
      if (settings && result.snapshot) {
        vimiumSettings.source()._settings = schema.clone(result.snapshot.keyboard);
        vimiumSettings.source().configurationRevision = result.snapshot.revision;
        repository.settings = schema.clone(result.snapshot.toolboxSource.value);
        repository.storageArea = result.snapshot.toolboxSource.area;
        const captured = settingsService.capture({ saveBaseline: true });
        settings = captured.settings;
        pendingCursorAsset = null;
        cursorResetRequested = false;
        markSettingsSaved(settings);
        writeForm({ clearBuilderHistory: true });
        applySettingsLocale();
        await loadCursorPreview();
      }
      renderImportBackupQuota(result.quota);
      status.textContent = message(
        result.cursorAssetSkipped
          ? "importBackupRestoredWithoutCursor"
          : result.cursorAssetRestored
          ? "importBackupRestoredWithCursor"
          : "importBackupRestored",
      );
      restored = true;
    } catch (failure) {
      status.textContent = formatSettingsError(failure);
    } finally {
      finishImportBackupOperation();
      setOperationBusy(false);
    }
    if (restored) await refreshImportBackups({ preserveStatus: true });
  }

  async function deleteImportBackup() {
    const select = document.querySelector("#import-backup-select");
    const status = document.querySelector("#import-backup-status");
    const selected = select.selectedOptions[0];
    if (!select.value || !selected || importBackupBusy || operationInProgress) return;
    const key = select.value;
    const isValid = selected.dataset.backupStatus === "valid";
    const expectedBackupDigest = isValid ? (selected.dataset.backupDigest || null) : null;
    if (!globalThis.confirm?.(message("importBackupDeleteConfirm"))) return;
    setImportBackupBusy(true);
    status.textContent = "";
    let deleted = false;
    try {
      const result = await globalThis.BrowserToolboxConfigurationClientInstance.request(
        "delete-import-backup",
        isValid ? { key, expectedBackupDigest } : { key, confirmInvalid: true },
      );
      renderImportBackupQuota(result.quota);
      status.textContent = message("importBackupDeleted").replace(
        "{size}",
        formatBackupBytes(result.freedBytes),
      );
      deleted = true;
    } catch (failure) {
      status.textContent = formatSettingsError(failure);
    } finally {
      finishImportBackupOperation();
    }
    if (deleted) await refreshImportBackups({ preserveStatus: true });
  }

  async function pruneOldImportBackups() {
    const status = document.querySelector("#import-backup-status");
    if (importBackupBusy || operationInProgress) return;
    const validItems = cachedImportBackups.filter((item) => item.status === "valid");
    const toDelete = validItems.slice(IMPORT_BACKUP_PRUNE_KEEP);
    if (!toDelete.length) return;
    const confirmText = message("importBackupPruneConfirm")
      .replace("{deleteCount}", String(toDelete.length))
      .replace("{keepCount}", String(IMPORT_BACKUP_PRUNE_KEEP));
    if (!globalThis.confirm?.(confirmText)) return;
    setImportBackupBusy(true);
    status.textContent = "";
    let pruned = false;
    try {
      const result = await globalThis.BrowserToolboxConfigurationClientInstance.request(
        "prune-import-backups",
        {
          keepCount: IMPORT_BACKUP_PRUNE_KEEP,
          expectedKeys: toDelete.map((item) => item.key),
        },
      );
      renderImportBackupQuota(result.quota);
      status.textContent = message("importBackupPruned")
        .replace("{count}", String(result.deletedKeys.length))
        .replace("{size}", formatBackupBytes(result.freedBytes));
      pruned = true;
    } catch (failure) {
      status.textContent = formatSettingsError(failure);
    } finally {
      finishImportBackupOperation();
    }
    if (pruned) await refreshImportBackups({ preserveStatus: true });
  }

  function renderImportSummary(summary, { ignored = [], preserved = [] } = {}) {
    const warning = document.querySelector("#import-preview-warning");
    const dirty = hasUnsavedChanges();
    warning.hidden = !dirty;
    warning.textContent = dirty
      ? (summary.draftMessages || []).map(message).join(" ") || message("settingsEImportDirty")
      : "";
    const renderList = (id, values) => {
      const list = document.querySelector(`#${id}`);
      if (!list) return;
      list.replaceChildren();
      const items = values.length > 0 ? values : [message("none")];
      for (const value of items) {
        const item = document.createElement("li");
        item.textContent = value;
        if (values.length === 0) item.className = "browser-toolbox-empty-summary";
        list.append(item);
      }
    };
    renderList("import-preview-added", summary.added);
    renderList("import-preview-changed", summary.changed);
    renderList("import-preview-removed", summary.removed);
    const ignoredElement = document.querySelector("#import-preview-ignored");
    if (ignoredElement) {
      ignoredElement.hidden = ignored.length === 0;
      ignoredElement.textContent = ignored.length > 0
        ? `${message("ignoredFields")}: ${ignored.join(", ")}`
        : "";
    }
    const unrecognizedElement = document.querySelector("#import-preview-unrecognized");
    if (unrecognizedElement) {
      unrecognizedElement.hidden = preserved.length === 0;
      unrecognizedElement.textContent = preserved.length > 0
        ? `${message("unrecognizedFields")}: ${preserved.join(", ")}`
        : "";
    }
    const truncated = document.querySelector("#import-preview-truncated");
    if (truncated) truncated.hidden = !summary.truncated;
    const description = document.querySelector("#import-preview-description");
    if (description) {
      description.textContent = message("importPreviewDescription") +
        (summary.added.length === 0 && summary.changed.length === 0 && summary.removed.length === 0
          ? ` ${message("importPreviewNoChanges")}`
          : "");
    }
  }

  function importReportText({ ignored = [], preserved = [] } = {}) {
    return [
      preserved.length > 0 ? `${message("unrecognizedFields")}: ${preserved.join(", ")}` : "",
      ignored.length > 0 ? `${message("ignoredFields")}: ${ignored.join(", ")}` : "",
    ].filter(Boolean).join("\n");
  }

  async function requestImportConfirmation(summary, report = {}) {
    const dialog = document.querySelector("#import-preview-dialog");
    const confirmButton = document.querySelector("#import-preview-confirm");
    const cancelButton = document.querySelector("#import-preview-cancel");
    const layout = document.querySelector(".browser-toolbox-layout");
    if (!dialog || !confirmButton || !cancelButton || !layout || dialog.open) {
      throw new Error(message("configurationUnavailable"));
    }
    const activeElement = document.activeElement;
    const returnFocus = activeElement && activeElement !== document.body &&
        activeElement !== document.documentElement
      ? activeElement
      : document.querySelector("#import-settings");
    renderImportSummary(summary, report);
    let fallback = false;
    const wasInert = layout.inert;
    try {
      dialog.showModal();
    } catch (_) {
      // 原生 confirm 的默认操作不可控。兼容路径继续使用同一份摘要和取消按钮。
      fallback = true;
      layout.inert = true;
      dialog.setAttribute("open", "");
      dialog.classList.add("is-fallback");
    }
    cancelButton.focus();
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (accepted) => {
        if (settled) return;
        settled = true;
        dialog.removeEventListener("cancel", onCancel);
        dialog.removeEventListener("close", onClose);
        dialog.removeEventListener("keydown", onFallbackKey);
        confirmButton.removeEventListener("click", onConfirm);
        cancelButton.removeEventListener("click", onCancelButton);
        if (fallback) {
          dialog.removeAttribute("open");
          dialog.classList.remove("is-fallback");
          layout.inert = wasInert;
        } else if (dialog.open) dialog.close();
        if (returnFocus && !returnFocus.disabled && returnFocus.isConnected) {
          returnFocus.focus();
        }
        resolve(accepted);
      };
      const onConfirm = () => finish(true);
      const onCancelButton = () => finish(false);
      const onCancel = (event) => {
        event.preventDefault();
        finish(false);
      };
      const onClose = () => finish(false);
      const onFallbackKey = (event) => {
        if (event.isComposing || event.defaultPrevented) return;
        if (event.key === "Escape") onCancel(event);
        if (event.key === "Tab") {
          event.preventDefault();
          (document.activeElement === cancelButton ? confirmButton : cancelButton).focus();
        }
      };
      if (fallback) dialog.addEventListener("keydown", onFallbackKey);
      confirmButton.addEventListener("click", onConfirm);
      cancelButton.addEventListener("click", onCancelButton);
      dialog.addEventListener("cancel", onCancel);
      dialog.addEventListener("close", onClose);
    });
  }

  function vimiumBackupSource(payload) {
    return payload?.settings && typeof payload.settings === "object" &&
        !Array.isArray(payload.settings)
      ? payload.settings
      : payload;
  }

  function validateVimiumField(name, value) {
    const strings = new Set([
      "keyMappings",
      "searchEngines",
      "linkHintCharacters",
      "linkHintNumbers",
      "userDefinedLinkHintCss",
      "previousPatterns",
      "nextPatterns",
      "newTabDestination",
      "newTabCustomUrl",
      "searchUrl",
    ]);
    const booleans = new Set([
      "filterLinkHints",
      "smoothScroll",
      "regexFindMode",
      "waitForEnterForFilteredHints",
      "hideHud",
      "openVomnibarOnNewTabPage",
      "grabBackFocus",
      "ignoreKeyboardLayout",
      "helpDialog_showAdvancedCommands",
    ]);
    if (strings.has(name)) return typeof value === "string" && value.length <= 256 * 1024;
    if (booleans.has(name)) return typeof value === "boolean";
    if (name === "scrollStepSize") {
      return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10000;
    }
    if (name === "exclusionRules") {
      return Array.isArray(value) && value.length <= 1000 &&
        value.every((rule) =>
          rule && typeof rule === "object" && typeof rule.pattern === "string" &&
          typeof rule.passKeys === "string"
        );
    }
    return false;
  }

  async function inspectKeyboardBackup(input) {
    const { inspectLegacyBackup, formatLegacyBackupFields } = await import(
      "../browser_toolbox/legacy_settings_backup.js"
    );
    try {
      return inspectLegacyBackup(JSON.stringify(input));
    } catch (failure) {
      if (
        ["UNSUPPORTED_LEGACY_BACKUP_RULE_FIELDS", "INVALID_LEGACY_BACKUP_FIELDS"].includes(
          failure?.code,
        )
      ) throw new Error(formatLegacyBackupFields(failure, message));
      throw new Error(message("invalidSettings"));
    }
  }

  async function importVimiumBackup(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error(message("invalidSettings"));
    }
    const source = vimiumBackupSource(payload);
    const report = await inspectKeyboardBackup(source);
    const fields = report.patch;
    if (Object.keys(fields).length === 0 || !vimiumSettings.isAvailable()) {
      throw new Error(message("invalidSettings"));
    }
    if (Object.entries(fields).some(([name, value]) => !validateVimiumField(name, value))) {
      throw new Error(message("invalidSettings"));
    }
    const unknown = [...report.ignoredFields, ...(report.truncated ? ["…"] : [])];

    // 键盘导入也会提交当前工具箱草稿，须拦下未完成的编辑，同时保留历史规则的原始 ID。
    if (!validateLayoutDraft()) return false;
    const next = schema.mergeSettings(settings);
    // 键盘备份不包含本机指针。待选用或重置的图仍留在草稿里，不能提前保存其开关和热点。
    const cursorDraft = pendingCursorAsset || cursorResetRequested ? schema.clone(settings.cursor) : null;
    if (cursorDraft) next.cursor = draft.savedSnapshot().cursor;
    if (typeof fields.keyMappings === "string") next.keyboard.keyMappings = fields.keyMappings;
    if (typeof fields.searchEngines === "string") next.searchEngines = fields.searchEngines;
    if (Array.isArray(fields.exclusionRules)) next.exclusionRules = fields.exclusionRules;
    const result = validator.validate(next, registry);
    if (!result.ok) throw new Error(formatValidationErrors(result.errors));
    // 摘要也以原指针为准，避免把没有导入的图片列成变更。
    const summary = importPreview(result.value, fields, { retainCursor: Boolean(cursorDraft) });
    // 旧版字段报告只含检查器认可的字段标识，保留兼容提示，不展示任何字段值。
    summary.changed.push(
      `${message("legacyBackupRecognizedFields")}: ${report.recognizedFields.length}`,
      `${message("legacyBackupConvertedFields")}: ${report.convertedFields.length}`,
    );
    if (!(await requestImportConfirmation(summary, { ignored: unknown }))) return false;
    settings = await persistSettings(result.value, fields, { beforeImport: true });
    markSettingsSaved(settings);
    if (cursorDraft) settings.cursor = cursorDraft;
    writeForm({ clearBuilderHistory: true });
    if (cursorDraft) {
      beginCursorPreview();
      renderCursorPreview(pendingCursorAsset, pendingCursorAsset ? message("localCursorDraftPreview") : null);
      markDraftDirty({ force: true });
    } else {
      await loadCursorPreview();
    }
    applySettingsLocale();
    document.querySelector("#settings-error").textContent = importReportText({ ignored: unknown });
    return true;
  }

  function importPreview(next, keyboardPatch, { retainCursor = false } = {}) {
    const invalid = validateSyntax(next);
    if (invalid) throw new Error(message(invalid.key));
    // 写入摘要比较存档和最终提交值。另行比较草稿，不能把草稿相同误报为没有写入。
    const prepare = globalThis.BrowserToolboxSettingsMigrations.prepareImportedSettings;
    const before = prepare(draft.savedSnapshot());
    const current = prepare(settings);
    if (retainCursor) current.cursor = before.cursor;
    const summary = changeSummaryApi.preview(before, next, {
      message,
      keyboardBefore: settingsService.baseline?.vimium || vimiumSettings.getSettings(),
      keyboardPatch,
    });
    const effects = changeSummaryApi.draftEffects(before, current, next);
    summary.draftMessages = [];
    if (effects.saved) summary.draftMessages.push("settingsEDraftSaved");
    if (effects.replaced || (!retainCursor && (pendingCursorAsset || cursorResetRequested))) {
      summary.draftMessages.push("settingsEDraftReplaced");
    }
    if (retainCursor) summary.draftMessages.push("settingsECursorRetained");
    return summary;
  }

  async function importSettings(file) {
    if (!file || file.size > 1024 * 1024) throw new Error(message("invalidSettings"));
    readForm();
    let payload;
    try {
      payload = JSON.parse(await file.text());
    } catch {
      // 浏览器的 JSON 解析错误可能携带文件原文片段。
      throw new Error(message("invalidSettings"));
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error(message("invalidSettings"));
    }
    const parsedExport = settingsService.migrateExportPayload(payload);
    if (!parsedExport) return importVimiumBackup(payload);
    if (!parsedExport.ok) throw new Error(message("invalidSettings"));
    const keyboardPatch = { ...(parsedExport.keyboardSettings || {}) };
    for (const value of [payload.settings, payload.keyboardSettings?.values]) {
      if (value && Object.hasOwn(value, "exclusionRules")) {
        await inspectKeyboardBackup({
          settingsVersion: "2.4.2",
          exclusionRules: value.exclusionRules,
        });
      }
    }
    // 旧版工具箱备份没有独立键盘分区时，明确保存的规则仍属于键盘权威域。
    if (
      !Object.hasOwn(keyboardPatch, "exclusionRules") &&
      Object.hasOwn(payload.settings, "exclusionRules")
    ) keyboardPatch.exclusionRules = schema.clone(payload.settings.exclusionRules);
    if (Object.entries(keyboardPatch).some(([name, value]) => !validateVimiumField(name, value))) {
      throw new Error(message("invalidSettings"));
    }
    const migrated = parsedExport.settings;
    if (Object.hasOwn(keyboardPatch, "keyMappings")) {
      migrated.keyboard.keyMappings = keyboardPatch.keyMappings;
    }
    if (Object.hasOwn(keyboardPatch, "searchEngines")) {
      migrated.searchEngines = keyboardPatch.searchEngines;
    }
    if (Object.hasOwn(keyboardPatch, "exclusionRules")) {
      migrated.exclusionRules = keyboardPatch.exclusionRules;
    }
    // 导入文件不携带本地指针二进制资源，避免产生悬空引用或把资源带出本机。
    migrated.cursor.localAssetId = null;
    migrated.cursor.enabled = false;
    const result = validator.validate(migrated, registry);
    if (!result.ok) throw new Error(formatValidationErrors(result.errors));
    const summary = importPreview(result.value, keyboardPatch);
    const report = {
      ignored: changeSummaryApi.previewReportFields(parsedExport.ignored),
      preserved: changeSummaryApi.previewReportFields(parsedExport.preserved),
    };
    if (!(await requestImportConfirmation(summary, report))) return false;
    settings = await persistSettings(result.value, keyboardPatch, { beforeImport: true });
    markSettingsSaved(settings);
    writeForm({ clearBuilderHistory: true });
    pendingCursorAsset = null;
    cursorResetRequested = false;
    await loadCursorPreview();
    applySettingsLocale();
    document.querySelector("#settings-error").textContent = importReportText(report);
    return true;
  }

  function setPreviewPattern(pattern, updateInput = true) {
    previewPattern = quantizer.normalizePattern(pattern);
    for (const card of document.querySelectorAll("#mouse-gesture-cards [data-pattern]")) {
      card.classList.toggle("is-selected", card.dataset.pattern === previewPattern.join(">"));
    }
    const preview = document.querySelector("#gesture-preview");
    const formatted = quantizer.formatPattern(previewPattern);
    const accessible = previewPattern.map((direction) => message(directionMessageKeys[direction]));
    preview.textContent = formatted;
    preview.setAttribute("aria-label", accessible.join(", "));
    if (updateInput) {
      document.querySelector("#gesture-pattern-input").value = formatted;
    }
    renderGestureLabStatus();
  }

  function matchingMouseBindings() {
    const key = previewPattern.join(">");
    return settings.mouse.bindings.filter((item) => quantizer.normalizePattern(item.pattern).join(">") === key);
  }

  function renderGestureLabStatus() {
    const status = document.querySelector("#gesture-lab-status");
    const addButton = document.querySelector("#add-gesture-binding");
    if (!status || !addButton) return;
    const analysis = gestureLab?.analyze?.(previewPattern, settings?.mouse?.bindings, registry) || {
      pattern: previewPattern,
      exact: [],
      prefixes: [],
      longer: [],
    };
    status.className = "browser-toolbox-note";
    if (previewPattern.length === 0) {
      status.textContent = message("gestureLabHint");
      addButton.disabled = true;
      return;
    }
    const matches = matchingMouseBindings();
    if (matches.length > 0) {
      const commands = matches.slice(0, 2).map((binding) =>
        commandLabel(registry?.getCommand(binding.commandName))
      ).join(", ");
      status.classList.add("is-warning");
      status.textContent = `${message("gestureLabDuplicateWarning")}: ${commands}`;
      updateMouseInspectorDetail(commands, quantizer.formatPattern(previewPattern));
      addButton.disabled = true;
      return;
    }
    const warnings = [];
    if (analysis.prefixes.length > 0) warnings.push(message("gestureLabPrefixWarning"));
    if (analysis.longer.length > 0) warnings.push(message("gestureLabLongerWarning"));
    addButton.disabled = false;
    updateMouseInspectorDetail(
      message("gestureLabReady"),
      quantizer.formatPattern(previewPattern),
    );
    if (warnings.length > 0) {
      status.classList.add("is-warning");
      status.textContent = warnings.join(" ");
    } else {
      status.classList.add("is-success");
      status.textContent = message("gestureLabReady");
    }
  }

  function setupNavigation() {
    navigation = new navigationApi.SettingsNavigation(
      document.querySelector(".browser-toolbox-nav"),
      {
        onActivate: (name, _button, { target, focusField }) => {
          document.querySelector(".browser-toolbox-main")?.setAttribute(
            "data-active-section",
            name,
          );
          if (name === "toolsOverview" && target) showToolsSearchTarget(target, focusField);
        },
        sections: sectionsApi,
      },
    ).init();
    // 导航由注册表动态生成，生成后重新应用当前语言。
    BrowserToolboxI18n.apply(document);
    syncNavigationTooltips();
    const searchInput = document.querySelector("#settings-section-search");
    searchInput?.addEventListener("input", () => {
      const result = navigation.filter(searchInput.value);
      updateSettingsSearchStatus(result);
    });
    searchInput?.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || !searchInput.value) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        clearSettingsSearch();
      } else if (event.key === "Enter" && !event.repeat && !event.ctrlKey && !event.metaKey &&
        !event.shiftKey && !event.altKey && navigation.activateSearchResult()) {
        event.preventDefault();
      }
    });
    updateSettingsSearchStatus(navigation.filter(searchInput?.value));
  }

  function setupLocalCursorAssets() {
    const select = document.querySelector("#local-cursor-select");
    const refresh = document.querySelector("#local-cursor-refresh");
    const more = document.querySelector("#local-cursor-more");
    const view = document.querySelector("#local-cursor-view");
    const use = document.querySelector("#local-cursor-use");
    const download = document.querySelector("#local-cursor-export");
    const preview = document.querySelector("#local-cursor-preview");
    const status = document.querySelector("#local-cursor-status");
    const client = globalThis.BrowserToolboxConfigurationClientInstance;
    let busy = false;
    let next = null;
    let snapshot = null;
    const update = () => {
      refresh.disabled = busy;
      more.disabled = busy;
      more.hidden = !next;
      select.disabled = busy || !select.options.length;
      view.disabled = busy || !select.value;
      use.disabled = busy || !snapshot?.decodable;
      download.disabled = busy || !snapshot;
    };
    const clearPreview = () => {
      snapshot = null;
      preview.hidden = true;
      preview.removeAttribute("src");
      update();
    };
    const load = async (reset) => {
      if (busy || !reset && !next) return;
      busy = true;
      update();
      try {
        const result = await client.request("list-local-cursors", { after: reset ? null : next });
        if (
          result.writeAllowed !== false || result.releaseAllowed !== false ||
          result.lineageVerified !== false || !Array.isArray(result.keys) ||
          result.keys.some((key) => typeof key !== "string") ||
          result.next !== null && typeof result.next !== "string"
        ) throw new Error("INVALID_CURSOR_ASSET");
        if (reset) {
          select.replaceChildren();
          clearPreview();
        }
        const existing = new Set([...select.options].map((option) => option.value));
        for (const key of result.keys) {
          if (existing.has(key)) continue;
          const option = document.createElement("option");
          option.value = key;
          option.textContent = message("localCursorItem").replace(
            "$1",
            String(select.options.length + 1),
          );
          select.append(option);
          existing.add(key);
        }
        next = result.next;
        status.textContent = message(
          select.options.length ? "localCursorListed" : "localCursorEmpty",
        )
          .replace("$1", String(select.options.length));
      } catch (_) {
        status.textContent = message("localCursorUnavailable");
      } finally {
        busy = false;
        update();
      }
    };
    refresh.addEventListener("click", () => void load(true));
    more.addEventListener("click", () => void load(false));
    select.addEventListener("change", () => {
      clearPreview();
      status.textContent = "";
    });
    view.addEventListener("click", async () => {
      if (busy || !select.value) return;
      busy = true;
      clearPreview();
      try {
        const result = await client.request("read-local-cursor", { key: select.value });
        const prefix = "data:image/png;base64,";
        if (
          result.writeAllowed !== false || result.releaseAllowed !== false ||
          result.lineageVerified !== false || typeof result.dataUrl !== "string" ||
          !result.dataUrl.startsWith(prefix)
        ) throw new Error("INVALID_CURSOR_ASSET");
        const binary = atob(result.dataUrl.slice(prefix.length));
        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        const decodable = result.pngHeaderValid && await canPreviewCursorAsset(result.dataUrl);
        snapshot = { bytes, decodable, dataUrl: decodable ? result.dataUrl : null };
        if (decodable) {
          preview.src = result.dataUrl;
          preview.hidden = false;
        }
        status.textContent = message(
          decodable ? "localCursorPreviewed" : "localCursorOriginalOnly",
        );
      } catch (_) {
        status.textContent = message("localCursorUnreadable");
      } finally {
        busy = false;
        update();
      }
    });
    use.addEventListener("click", () => {
      if (
        busy || operationInProgress || !draft || !settings || !snapshot?.decodable ||
        !cursorAssetApi()?.isSafeAsset(snapshot.dataUrl)
      ) return;
      // 草稿持有已查看的内容；来源随后变化时不能悄悄改为另一张图片。
      if (!stageCursorDraft(snapshot.dataUrl)) return;
      status.textContent = message("localCursorDraft");
    });
    download.addEventListener("click", () => {
      if (busy || !snapshot) return;
      const blob = new Blob([snapshot.bytes], {
        type: snapshot.decodable ? "image/png" : "application/octet-stream",
      });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = snapshot.decodable
          ? "browser-toolbox-local-pointer.png"
          : "browser-toolbox-local-pointer-original.bin";
        anchor.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      status.textContent = message("localCursorExported");
    });
    update();
  }

  function setupMaintenanceEvents() {
    const runtimeStatus = document.querySelector("#runtime-maintenance-status");
    const runtimeInspect = document.querySelector("#runtime-inspect");
    const runtimeRestore = document.querySelector("#runtime-restore");
    const maintainRuntime = async (action) => {
      runtimeInspect.disabled = runtimeRestore.disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({
          handler: "browserToolbox.runtimeMaintenance",
          action,
        });
        if (!result?.ok) throw new Error("RUNTIME_UNAVAILABLE");
        const values = [
          String(result.planVersion),
          String(result.activeFrames),
          String(result.failedFrames),
          String(result.refreshRequiredFrames),
        ];
        const status = message(
          result.engineName === "browser-toolbox" ? "runtimeStatusCanary" : "runtimeStatus",
        ).replace(
          /\$(\d)/g,
          (_match, index) => values[Number(index) - 1] || "",
        );
        runtimeStatus.textContent = result.pendingFrames > 0
          ? `${status} · ${message("runtimePending").replace("$1", String(result.pendingFrames))}`
          : status;
      } catch (_) {
        runtimeStatus.textContent = message("runtimeUnavailable");
      } finally {
        runtimeInspect.disabled = runtimeRestore.disabled = false;
      }
    };
    runtimeInspect?.addEventListener("click", () => maintainRuntime("inspect"));
    runtimeRestore?.addEventListener("click", () => maintainRuntime("restore"));
    const configurationStatus = document.querySelector("#configuration-status");
    const configurationButtons = [...document.querySelectorAll('[id^="configuration-"]')]
      .filter((element) => element.tagName === "BUTTON");
    const configuration = globalThis.BrowserToolboxConfigurationClientInstance;
    const observationSelect = document.querySelector("#conflict-observation-select");
    const observationRefresh = document.querySelector("#conflict-observation-refresh");
    const observationCapture = document.querySelector("#conflict-observation-capture");
    const observationExport = document.querySelector("#conflict-observation-export");
    const observationReview = document.querySelector("#conflict-observation-review");
    const observationStatus = document.querySelector("#conflict-observation-status");
    const reviewPanel = document.querySelector("#conflict-review");
    const reviewFields = document.querySelector("#conflict-review-fields");
    const reviewExport = document.querySelector("#conflict-review-export");
    const searchDefaultNote = document.querySelector("#conflict-search-default-note");
    const searchDefaultRecover = document.querySelector("#conflict-search-default-recover");
    let observationBusy = false;
    let activeReview = null;
    const updateObservationButtons = () => {
      const status = observationSelect.selectedOptions[0]?.dataset.status;
      const available = ["saved", "archived", "field-archive"].includes(
        status,
      );
      observationRefresh.disabled = observationBusy;
      observationCapture.disabled = observationBusy;
      observationSelect.disabled = observationBusy ||
        ![...observationSelect.options].some((option) => !option.disabled && option.value);
      observationExport.disabled = observationBusy || !available;
      observationReview.disabled = observationBusy || !available || status === "field-archive";
      const groups = [...reviewFields.querySelectorAll("fieldset")];
      for (const group of groups) group.disabled = observationBusy;
      reviewExport.disabled = observationBusy || !activeReview || !groups.length ||
        groups.some((group) => !group.querySelector('input[type="radio"]:checked'));
      searchDefaultRecover.disabled = observationBusy || !activeReview?.searchDefaultRecoveryAvailable ||
        groups.length !== 1 ||
        groups[0].querySelector('input[type="radio"]:checked')?.value !== "observed";
    };
    const clearReview = () => {
      activeReview = null;
      reviewPanel.hidden = true;
      searchDefaultNote.hidden = true;
      searchDefaultRecover.hidden = true;
      reviewFields.replaceChildren();
      updateObservationButtons();
    };
    const loadObservations = async () => {
      const records = await configuration.request("list-conflict-observations");
      if (!Array.isArray(records)) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
      clearReview();
      observationSelect.replaceChildren();
      for (const item of records) {
        const labels = {
          saved: "conflictObservationSaved",
          archived: "conflictObservationArchived",
          "field-archive": "conflictObservationFieldArchive",
          unsupported: "conflictObservationUnsupported",
          quota: "conflictObservationQuotaMarker",
          invalid: "conflictObservationInvalid",
        };
        if (!Object.hasOwn(labels, item.status)) {
          throw new Error("INVALID_CONFIGURATION_OBSERVATION");
        }
        const option = document.createElement("option");
        const time = item.capturedAt ? ` · ${item.capturedAt}` : "";
        option.textContent = message(labels[item.status]) + time;
        option.value = item.key;
        option.dataset.status = item.status;
        option.disabled = !["saved", "archived", "field-archive"].includes(item.status);
        observationSelect.append(option);
      }
      const first = [...observationSelect.options].find((option) => !option.disabled);
      if (first) observationSelect.value = first.value;
      observationStatus.textContent = message(
        records.length ? "conflictObservationListed" : "conflictObservationEmpty",
      ).replace("$1", String(records.length));
    };
    const withObservationBusy = async (operation) => {
      if (observationBusy) return;
      observationBusy = true;
      updateObservationButtons();
      try {
        await operation();
      } catch (failure) {
        const labels = {
          CONFIGURATION_BACKUP_QUOTA: "conflictObservationQuota",
          CONFIGURATION_LOCAL_QUOTA: "conflictObservationQuota",
          CONFIGURATION_CONFLICT_REVIEW_TOO_LARGE: "conflictReviewTooLarge",
          CONFIGURATION_EXTERNAL_CONFLICT: "conflictReviewChanged",
          CONFIGURATION_DIGEST_MISMATCH: "conflictReviewChanged",
          INVALID_CONFIGURATION_CONFLICT_CHOICES: "conflictReviewInvalid",
        };
        observationStatus.textContent = message(
          labels[failure?.code] ||
            (activeReview ? "conflictReviewInvalid" : "configurationUnavailable"),
        );
      } finally {
        observationBusy = false;
        updateObservationButtons();
      }
    };
    observationSelect.addEventListener("change", clearReview);
    observationRefresh.addEventListener("click", () => withObservationBusy(loadObservations));
    observationCapture.addEventListener("click", () =>
      withObservationBusy(async () => {
        const result = await configuration.request("capture-conflict-observation");
        if (
          result.writeAllowed !== false || result.releaseAllowed !== false ||
          result.lineageVerified !== false || result.pointInTimeVerified !== false ||
          !["saved", "unsupported", "quota"].includes(result.status)
        ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
        await loadObservations();
        const status = result.status === "saved"
          ? "conflictObservationCaptured"
          : result.status === "quota"
          ? "conflictObservationQuota"
          : "conflictObservationOnlyMarker";
        observationStatus.textContent = message(status);
      }));
    observationExport.addEventListener("click", () =>
      withObservationBusy(async () => {
        const saved = await configuration.request("export-conflict-observation", {
          key: observationSelect.value,
        });
        if (
          saved.writeAllowed !== false || saved.releaseAllowed !== false ||
          saved.lineageVerified !== false || saved.pointInTimeVerified !== false
        ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
        downloadSettings(saved, "browser-toolbox-saved-conflict-observation.json");
        observationStatus.textContent = message("conflictObservationExported");
      }));
    observationReview.addEventListener("click", () =>
      withObservationBusy(async () => {
        clearReview();
        const key = observationSelect.value;
        const review = await configuration.request("review-conflict-observation", { key });
        if (
          review.writeAllowed !== false || review.releaseAllowed !== false ||
          review.lineageVerified !== false || review.pointInTimeVerified !== false ||
          typeof review.recordDigest !== "string" || !Array.isArray(review.fields)
        ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
        review.fields.forEach((field, index) => {
          if (
            typeof field.path !== "string" || !field.committed || !field.observed ||
            typeof field.committed.present !== "boolean" ||
            typeof field.observed.present !== "boolean"
          ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
          const group = document.createElement("fieldset");
          group.dataset.path = field.path;
          const legend = document.createElement("legend");
          legend.textContent = field.path;
          group.append(legend);
          for (const side of ["committed", "observed"]) {
            const label = document.createElement("label");
            const radio = document.createElement("input");
            radio.type = "radio";
            radio.name = `conflict-review-choice-${index}`;
            radio.value = side;
            const text = document.createElement("span");
            text.textContent = message(
              side === "committed" ? "conflictReviewCommitted" : "conflictReviewObserved",
            );
            label.append(radio, " ", text);
            const value = document.createElement("pre");
            value.textContent = field[side].present
              ? JSON.stringify(field[side].value, null, 2)
              : message("conflictReviewMissing");
            group.append(label, value);
          }
          reviewFields.append(group);
        });
        activeReview = {
          key,
          recordDigest: review.recordDigest,
          searchDefaultRecoveryAvailable: review.searchDefaultRecoveryAvailable === true,
        };
        searchDefaultNote.hidden = searchDefaultRecover.hidden =
          !activeReview.searchDefaultRecoveryAvailable;
        reviewPanel.hidden = false;
        observationStatus.textContent = message(
          review.fields.length ? "conflictReviewChoose" : "conflictReviewNoChanges",
        );
      }));
    searchDefaultRecover.addEventListener("click", () =>
      withObservationBusy(async () => {
        if (hasUnsavedChanges() || operationInProgress) {
          observationStatus.textContent = message("configurationSaveFirst");
          return;
        }
        if (!activeReview?.searchDefaultRecoveryAvailable ||
          reviewFields.querySelector('input[type="radio"]:checked')?.value !== "observed") {
          throw new Error("INVALID_CONFIGURATION_CONFLICT_CHOICES");
        }
        setOperationBusy(true);
        try {
          const result = await configuration.request("recover-search-default-conflict", {
            key: activeReview.key,
            recordDigest: activeReview.recordDigest,
          });
          if (settings) {
            vimiumSettings.source()._settings = schema.clone(result.keyboard);
            vimiumSettings.source().configurationRevision = result.revision;
            repository.settings = schema.clone(result.toolboxSource.value);
            repository.storageArea = result.toolboxSource.area;
            const snapshot = settingsService.capture({ saveBaseline: true });
            settings = snapshot.settings;
            markSettingsSaved(settings);
            writeForm({ clearBuilderHistory: true });
            await loadCursorPreview();
            applySettingsLocale();
          }
          await loadObservations();
          await maintainConfiguration("preview");
          const current = await configuration.request("preview");
          if (current.code) throw Object.assign(new Error(current.code), { code: current.code });
          configurationStatus.textContent = message("conflictSearchDefaultRecovered");
          observationStatus.textContent = message("conflictSearchDefaultRecovered");
        } finally {
          setOperationBusy(false);
        }
      }));
    reviewFields.addEventListener("change", updateObservationButtons);
    reviewExport.addEventListener("click", () =>
      withObservationBusy(async () => {
        if (!activeReview) throw new Error("INVALID_CONFIGURATION_CONFLICT_CHOICES");
        const choices = [...reviewFields.querySelectorAll("fieldset")].map((group) => ({
          path: group.dataset.path,
          side: group.querySelector('input[type="radio"]:checked')?.value,
        }));
        const candidate = await configuration.request("prepare-conflict-candidate", {
          ...activeReview,
          choices,
        });
        if (
          candidate.writeAllowed !== false || candidate.releaseAllowed !== false ||
          candidate.lineageVerified !== false || candidate.pointInTimeVerified !== false ||
          candidate.recordDigest !== activeReview.recordDigest
        ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
        const migrations = globalThis.BrowserToolboxSettingsMigrations;
        const keyboardFields = migrations.KEYBOARD_EXPORT_FIELDS;
        if (
          !Array.isArray(keyboardFields) ||
          Object.keys(candidate.keyboard).length !== keyboardFields.length ||
          keyboardFields.some((field) => !Object.hasOwn(candidate.keyboard, field))
        ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
        const toolbox = schema.clone(candidate.toolbox);
        toolbox.cursor.localAssetId = null;
        toolbox.cursor.enabled = false;
        const settings = applicationServiceApi.composeSettings(toolbox, candidate.keyboard);
        const payload = migrations.createExportPayload(settings, {
          extensionVersion: chrome.runtime.getManifest().version,
          keyboardSettings: candidate.keyboard,
        });
        const parsed = migrations.parseExportPayload(payload);
        if (
          !parsed?.ok || parsed.ignored.length || parsed.preserved.length ||
          keyboardFields.some((field) =>
            JSON.stringify(parsed.keyboardSettings[field]) !==
              JSON.stringify(candidate.keyboard[field])
          )
        ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
        downloadSettings(payload, "browser-toolbox-conflict-candidate.json");
        observationStatus.textContent = message("conflictReviewExported");
      }));
    const maintainConfiguration = async (action, input = {}) => {
      // 回退完成后会重读设置并重绘预览，与保存共用操作锁，避免覆盖期间新选的图片。
      const changesSettings = !["preview", "export", "export-conflict"].includes(action);
      if (changesSettings && operationInProgress) return;
      if (changesSettings && (hasUnsavedChanges() || cursorSelection)) {
        configurationStatus.textContent = message("configurationSaveFirst");
        return;
      }
      if (changesSettings) setOperationBusy(true);
      configurationButtons.forEach((button) => button.disabled = true);
      try {
        if (action === "export-conflict") {
          const observation = await configuration.request("export-conflict");
          if (
            observation.writeAllowed !== false || observation.releaseAllowed !== false ||
            observation.lineageVerified !== false || observation.pointInTimeVerified !== false
          ) throw new Error("INVALID_CONFIGURATION_OBSERVATION");
          downloadSettings(observation, "browser-toolbox-conflict-observation.json");
          configurationStatus.textContent = message("configurationConflictExported");
          return;
        }
        if (action === "export") {
          const recovery = await configuration.request("export");
          const view = recovery.snapshot;
          const toolbox = applicationServiceApi.composeSettings(
            view.toolboxSource.value,
            view.keyboard,
          );
          const payload = globalThis.BrowserToolboxSettingsMigrations.createExportPayload(toolbox, {
            extensionVersion: chrome.runtime.getManifest().version,
            keyboardSettings: view.keyboard,
          });
          downloadSettings(
            payload,
            recovery.source === "baseline"
              ? "browser-toolbox-recovery-baseline.json"
              : "browser-toolbox-recovery-settings.json",
          );
          configurationStatus.textContent = message(
            recovery.source === "baseline"
              ? "configurationBaselineExported"
              : "configurationStatus",
          ).replace("$1", String(view.revision));
          return;
        }
        if (action !== "preview") await configuration.request(action, input);
        const summary = await configuration.request("preview");
        const conflict = ["CONFIGURATION_EXTERNAL_CONFLICT", "CONFIGURATION_RECOVERY_CONFLICT"]
          .includes(summary.code);
        for (const id of ["configuration-export-conflict", "configuration-conflict-export-note"]) {
          document.getElementById(id).hidden = !conflict;
        }
        observationCapture.hidden = !conflict;
        configurationStatus.textContent = message(
          summary.code
            ? conflict ? "configurationConflict" : "configurationUnavailable"
            : action === "rollback" ? "configurationRollbackPrepared"
            : "configurationStatus",
        ).replace("$1", String(summary.revision));
        if (conflict) {
          const captureMessages = {
            saved: "conflictObservationCaptured",
            unsupported: "conflictObservationOnlyMarker",
            invalid: "conflictObservationInvalid",
            quota: "conflictObservationQuota",
            failed: "conflictObservationFailed",
          };
          observationStatus.textContent = message(
            captureMessages[summary.captureStatus] || "conflictObservationNotCaptured",
          );
          if (summary.captureStatus === "saved") {
            await withObservationBusy(loadObservations);
          }
        }
        if (action !== "preview" && settings) {
          const snapshot = await settingsService.load(registry);
          settings = snapshot.settings;
          markSettingsSaved(settings);
          writeForm({ clearBuilderHistory: true });
          await loadCursorPreview();
          applySettingsLocale();
        }
      } catch (failure) {
        if (failure?.code === "CONFIGURATION_ROLLBACK_INCOMPATIBLE") {
          const fields = Array.isArray(failure.conflicts)
            ? failure.conflicts.filter((item) => typeof item === "string").join(", ")
            : "";
          configurationStatus.textContent = `${message("configurationRollbackIncompatible")} ${fields}`;
        } else {
          configurationStatus.textContent = message("configurationUnavailable");
        }
      } finally {
        configurationButtons.forEach((button) => button.disabled = false);
        if (changesSettings) setOperationBusy(false);
      }
    };
    document.querySelector("#configuration-inspect")?.addEventListener(
      "click",
      () => maintainConfiguration("preview"),
    );
    document.querySelector("#configuration-export")?.addEventListener(
      "click",
      () => maintainConfiguration("export"),
    );
    document.querySelector("#configuration-rollback")?.addEventListener(
      "click",
      () => maintainConfiguration("rollback"),
    );
    document.querySelector("#configuration-export-conflict")?.addEventListener(
      "click",
      () => maintainConfiguration("export-conflict"),
    );
  }

  function isTransientControl(target) {
    if (target.closest?.(".bt-catalog-dialog")) return true;
    return ["settings-section-search", "gesture-pattern-input", "site-rule-matching",
      "document-size-preset", "import-settings"].includes(target.id);
  }

  function setupEvents() {
    setupSaveShortcut();
    for (const [, id] of syntaxFields) {
      document.getElementById(id).addEventListener("input", (event) => {
        clearTimeout(syntaxTimer);
        if (!event.isComposing) syntaxTimer = setTimeout(() => validateSyntax(settings, true), 250);
      });
    }
    document.querySelector("#site-rule-matching").addEventListener("change", (event) => {
      document.querySelector("#site-rule-edit-match").disabled = event.target.selectedIndex < 0;
      if (siteShortcut?.reviewMode && event.target.selectedIndex >= 0) {
        document.querySelector("#site-rule-choice-hint").textContent = message(
          siteShortcut.matchedUrl ? "popupReviewMatchedSourceHint" : "popupReviewOriginOnlyHint",
        );
      }
    });
    document.querySelector("#site-rule-edit-match").addEventListener("click", async () => {
      if (!siteShortcut?.origin) return;
      const select = document.querySelector("#site-rule-matching");
      const choices = document.querySelector("#site-rule-alternatives");
      const selected = select.options[select.selectedIndex];
      if (!selected || choices.hidden) return;
      if (siteShortcut.reviewMode && siteShortcut.matchedUrl) {
        const url = await inspectReviewSourceFromOpener(siteShortcut.origin);
        if (choices.closest("[hidden]") || select.options[select.selectedIndex] !== selected) return;
        if (url !== siteShortcut.matchedUrl) {
          // 等待核对时若来源页已经导航或关闭，撤下旧命中，交给用户重新选择。
          siteShortcut.matchedUrl = url || "";
          resetSiteTest();
          renderSiteShortcutOptions({ preserveSelection: true, sourceChanged: true });
          return;
        }
      }
      const matched = computeSiteShortcutCandidates().find((item) =>
        item.key === selected.value && item.rule === selected._rule
      );
      if (!matched || !focusSiteRule(matched.rule)) {
        select.selectedIndex = -1;
        renderSiteShortcutOptions({ preserveSelection: true });
        return;
      }
      if (!siteShortcut.reviewMode) choices.hidden = true;
    });
    // 同页点击「管理工具菜单」直接切换至 tools 子页，不重载页面或丢失草稿。
    document.addEventListener("click", (event) => {
      const link = event.target?.closest?.("a[data-tools-target]");
      if (!link || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const targetTab = link.dataset.toolsTarget;
      const navBtn = document.querySelector('[data-section="toolsOverview"]');
      if (!navBtn) return;
      event.preventDefault();
      clearSettingsSearch();
      navigation.activate(navBtn);
      switchToolsTab(targetTab, { focus: true });
    });
    document.querySelector("#site-rule-create-exact").addEventListener("click", () => {
      applySiteShortcut(true);
    });
    document.querySelector("#gesture-keyboard").addEventListener("click", openGestureBinding);
    document.querySelector("#document-size-preset").addEventListener("change", (event) => {
      const input = document.querySelector("#document-max-auto-bytes");
      if (event.target.value === "custom") {
        if (customBytes !== null && input.value !== customBytes) {
          input.value = customBytes;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        input.focus();
        input.select();
        return;
      }
      input.value = event.target.value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    document.querySelector("#restore-defaults").addEventListener("click", restoreDefaults);
    document.querySelector("#save-settings").addEventListener("click", save);
    document.querySelector("#export-settings").addEventListener("click", exportSettings);
    document.querySelector("#import-backup-refresh").addEventListener(
      "click",
      refreshImportBackups,
    );
    document.querySelector("#import-backup-export").addEventListener("click", exportImportBackup);
    document.querySelector("#import-backup-export-cursor").addEventListener(
      "click",
      exportImportBackupCursor,
    );
    document.querySelector("#import-backup-use-cursor").addEventListener(
      "click",
      useImportBackupCursor,
    );
    document.querySelector("#import-backup-preview").addEventListener("click", previewImportBackup);
    document.querySelector("#import-backup-restore").addEventListener("click", restoreImportBackup);
    document.querySelector("#import-backup-delete").addEventListener("click", deleteImportBackup);
    document.querySelector("#import-backup-prune").addEventListener("click", pruneOldImportBackups);
    document.querySelector("#import-backup-select").addEventListener(
      "change",
      () => setImportBackupBusy(false),
    );
    document.querySelector("#import-settings").addEventListener("change", async (event) => {
      if (operationInProgress) return;
      const importInput = event.target;
      setOperationBusy(true);
      let imported = false;
      try {
        imported = await importSettings(importInput.files[0]);
      } catch (error) {
        document.querySelector("#settings-error").textContent = formatSettingsError(error);
      } finally {
        setOperationBusy(false);
        if (imported) {
          document.querySelector("#save-status").textContent = hasUnsavedChanges() ? "" : message("saved");
          void refreshImportBackups();
        }
        importInput.value = "";
        const restoreImportFocus = () => {
          const active = document.activeElement;
          const focusOwnedByImportFlow = !active ||
            active === document.body ||
            active === document.documentElement ||
            active === importInput ||
            active.closest?.("#import-preview-dialog");
          if (
            focusOwnedByImportFlow &&
            !importInput.disabled &&
            importInput.isConnected
          ) importInput.focus();
        };
        restoreImportFocus();
        globalThis.setTimeout(restoreImportFocus, 0);
      }
    });
    document.querySelector("#discard-changes").addEventListener("click", async () => {
      if (operationInProgress) return;
      setOperationBusy(true);
      try {
        settings = draft.reset();
        pendingCursorAsset = null;
        cursorResetRequested = false;
        editor.clear();
        setPreviewPattern([]);
        writeForm({ clearBuilderHistory: true });
        applySettingsTheme();
        document.querySelector("#save-status").textContent = "";
        document.querySelector("#settings-error").textContent = "";
        refreshUpgradeWarning();
        await loadCursorPreview();
      } finally {
        setOperationBusy(false);
      }
    });
    document.querySelector("#add-site-rule").addEventListener("click", () => {
      resetSiteTest();
      const choices = document.querySelector("#site-rule-alternatives");
      if (!siteShortcut?.reviewMode) choices.hidden = true;
      const rule = {
        id: siteRulesApi.newId(),
        matchType: "glob",
        pattern: "https://example.com/*",
        enabled: true,
        modules: {},
      };
      settings.siteRules.push(rule);
      renderSiteRules();
      if (!choices.hidden) renderSiteShortcutOptions({ preserveSelection: true });
      markDraftDirty();
      const row = siteRulesEditor.setRuleExpanded(siteRulesEditor.viewKeyFor(rule), true, rule);
      const pattern = row?.querySelector("[data-field=pattern]");
      pattern?.focus({ preventScroll: true });
      pattern?.select();
      pattern?.scrollIntoView({ block: "center", inline: "nearest" });
    });
    document.querySelector("#add-super-drag-binding").addEventListener("click", () => {
      settings.superDrag.bindings.push({
        id: siteRulesApi.newId("drag"),
        enabled: true,
        context: "SELECTED_TEXT",
        pattern: ["D", "D"],
        commandName: "BrowserToolbox.copySelection",
        options: {},
      });
      bindingEditor?.render("superDrag");
      markDraftDirty();
    });
    document.querySelector("#smart-selection-bind-up").addEventListener("click", () => {
      readForm();
      const result = bindingEditorApi.bindSmartSelectionUp(settings, siteRulesApi.newId);
      const lines = [];
      if (result.code === "added") {
        bindingEditor?.render("superDrag");
        markDraftDirty();
        lines.push(message("smartSelectionBindAdded"));
      } else if (result.code === "already") {
        lines.push(message("smartSelectionBindAlready"));
      } else {
        for (const conflict of result.conflicts) {
          if (conflict.type === "superDragDisabled") {
            lines.push(message("smartSelectionBindSuperDragDisabled"));
          } else if (conflict.type === "mouseLeft") {
            lines.push(message("smartSelectionBindConflictMouseLeft"));
          } else {
            const binding = conflict.binding;
            const command = registry?.getCommand(binding.commandName);
            const title = command ? commandLabel(command) : binding.commandName;
            const disabled = binding.enabled === false ? ` (${message("smartSelectionBindConflictDisabled")})` : "";
            const pattern = quantizer.formatPattern(conflict.pattern);
            const key = conflict.type === "same"
              ? "smartSelectionBindConflictSame"
              : "smartSelectionBindConflictPrefix";
            lines.push(`${message(key)}: ${pattern} — ${title}${disabled}`);
          }
        }
      }
      for (const warning of result.warnings) {
        lines.push(`${message("smartSelectionBindConflictSiteMouseLeft")}: ${warning.pattern}`);
      }
      document.querySelector("#smart-selection-bind-status").textContent = lines.join(" · ");
    });
    document.querySelector("#add-wheel-binding").addEventListener("click", () => {
      settings.wheel.bindings.push({
        id: siteRulesApi.newId("wheel"),
        enabled: true,
        button: "MIDDLE_BUTTON",
        direction: "UP",
        commandName: "scrollToTop",
        options: {},
      });
      bindingEditor?.render("wheel");
      markDraftDirty();
    });
    document.querySelector("#test-site-rules").addEventListener("click", testSiteRules);
    document.querySelector("#site-rule-test-url").addEventListener("input", () => {
      document.querySelector("#site-rule-alternatives").hidden = true;
      resetSiteTest();
    });
    document.querySelector("#clear-gesture").addEventListener("click", () => editor.clear());
    document.querySelector("#open-gesture-binding").addEventListener("click", () => {
      openGestureBinding();
    });
    document.querySelector("#add-gesture-binding").addEventListener("click", () => {
      if (!previewPattern.length || matchingMouseBindings().length) return;
      const binding = {
        id: siteRulesApi.newId("mouse"),
        enabled: true,
        pattern: previewPattern.slice(),
        commandName: "goBack",
        options: {},
      };
      settings.mouse.bindings.push(binding);
      bindingEditor.renderMouseBindings(binding);
      renderMouseGestureCards();
      renderGestureLabStatus();
      markDraftDirty();
      document.querySelector("#mouse-bindings tr:last-child")._command.focus();
    });
    document.querySelector("#gesture-pattern-input").addEventListener("input", (event) => {
      previewGesture(event.target.value, false);
    });
    document.querySelector("#gesture-pattern-input").addEventListener("blur", (event) => {
      previewGesture(event.target.value);
    });
    document.querySelector("#mouse-bindings")?.addEventListener("click", (event) => {
      const thumb = event.target.closest?.(".browser-toolbox-gesture-thumb");
      const row = thumb?.closest?.("tr");
      if (!row?._binding) return;
      const normalized = quantizer.normalizePattern(row._binding.pattern);
      previewGesture(normalized);
      const commandText = commandLabel(registry?.getCommand(row._binding.commandName));
      const patternText = quantizer.formatPattern(normalized);
      updateMouseInspectorDetail(commandText, patternText);
    });
    document.addEventListener("input", (event) => {
      if (isTransientControl(event.target) || event.target.id === "cursor-file") return;
      if (event.target.id === "document-max-auto-bytes") syncDocumentPreset();
      if (event.target.closest?.("#mouse-bindings")) {
        bindingEditor?.sync();
        renderMouseGestureCards();
        renderGestureLabStatus();
      }
      if (
        !event.target.closest("#site-rules, #conflict-review, #local-cursor-assets") &&
        event.target.id !== "conflict-observation-select" &&
        event.target.id !== "site-rule-test-url"
      ) markDraftDirty({ sync: true });
    });
    document.addEventListener("change", (event) => {
      if (isTransientControl(event.target)) return;
      if (event.target.closest?.("#rocker-bindings, #mouse-bindings")) {
        bindingEditor.sync();
        if (event.target.closest("#rocker-bindings")) renderMissingRockerBindings();
        else {
          renderMouseGestureCards();
          renderGestureLabStatus();
        }
      }
      if (
        !event.target.closest("#site-rules, #conflict-review, #local-cursor-assets") &&
        event.target.id !== "import-settings" &&
        event.target.id !== "cursor-file" &&
        event.target.id !== "conflict-observation-select" &&
        event.target.id !== "site-rule-test-url"
      ) markDraftDirty({ sync: true });
    });
    globalThis.addEventListener?.("beforeunload", (event) => {
      if (!hasUnsavedChanges()) return;
      event.preventDefault();
      event.returnValue = "";
    });
    document.querySelector("#cursor-enabled").addEventListener("change", () => {
      // 用户在读图期间已选择启用状态，迟到的预览只替换图片。
      if (cursorSelection) cursorSelection.enable = false;
    });
    document.querySelector("#cursor-file").addEventListener("change", async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      event.target.value = "";
      // 忙碌期间文件选择器迟到的事件不能修改已锁定的草稿。
      if (operationInProgress) return;
      const selection = { enable: true };
      cursorSelection = selection;
      updateDraftStatus();
      const error = document.querySelector("#cursor-file-error");
      error.textContent = "";
      try {
        if (file.type !== "image/png") {
          error.textContent = message("cursorFileType");
          return;
        }
        if (file.size > cursorAssetApi().MAX_BYTES) {
          error.textContent = message("cursorFileSize");
          return;
        }
        const asset = await readFileAsDataUrl(file);
        if (selection !== cursorSelection) return;
        const reason = await cursorFileError(asset);
        if (reason) {
          if (selection === cursorSelection) error.textContent = message(reason);
          return;
        }
        if (selection === cursorSelection && !operationInProgress) stageCursorDraft(asset, selection);
      } catch (_) {
        if (selection === cursorSelection) error.textContent = message("cursorFileRead");
      } finally {
        // 新选择、重置或复用已接管时，旧回调无权解除新选择的保存限制。
        if (selection === cursorSelection) {
          cursorSelection = null;
          updateDraftStatus();
        }
      }
    });
    document.querySelector("#reset-cursor").addEventListener("click", () => {
      if (operationInProgress) return;
      pendingCursorAsset = null;
      cursorResetRequested = true;
      document.querySelector("#cursor-enabled").checked = false;
      beginCursorPreview();
      renderCursorPreview(null);
      markDraftDirty({ force: true });
    });
  }

  async function init() {
    const main = document.querySelector(".browser-toolbox-main");
    main?.setAttribute("data-settings-ready", "false");
    BrowserToolboxI18n.apply(document);
    setupLocalCursorAssets();
    setupMaintenanceEvents();
    await loadRegistry();
    let loadedSnapshot;
    try {
      loadedSnapshot = await settingsService.load(registry);
    } catch (error) {
      // 整份配置读取失败时不可拿默认值初始化表单。仅保留既有检查和导出通道。
      for (const panel of main.querySelectorAll(".browser-toolbox-panel, .browser-toolbox-save-bar")) {
        panel.hidden = true;
      }
      const warning = document.querySelector("#settings-error");
      warning.textContent = message("configurationUnavailable") + " " + formatSettingsError(error);
      const controls = document.querySelector("#configuration-inspect").closest(".browser-toolbox-maintenance-section");
      controls.querySelector("#configuration-rollback").hidden = true;
      warning.after(controls);
      main.dataset.settingsReady = "readonly";
      return;
    }
    const loaded = loadedSnapshot.settings;
    // 加载时不再给无 ID 的旧站点规则补写随机 ID，保留原配置语义。
    draft = new draftApi.SettingsDraft(loaded);
    settings = draft.getMutable();
    draft.addEventListener(updateDraftStatus);
    siteRulesEditor = new siteRulesApi.SiteRulesEditor({
      body: document.querySelector("#site-rules"),
      getRules: () => settings.siteRules,
      message: BrowserToolboxI18n.displayMessage || message,
      onChange: () => {
        if (siteShortcut?.origin && !document.querySelector("#site-rule-alternatives").hidden) {
          renderSiteShortcutOptions({ preserveSelection: true });
        }
        resetSiteTest();
        markDraftDirty();
      },
    });
    bindingEditor = new bindingEditorApi.BindingEditor({
      documentRef: document,
      getSettings: () => settings,
      getRegistry: () => registry,
      message,
      quantizer,
      markDirty: () => markDraftDirty(),
      idFactory: siteRulesApi.newId,
      onBindingsChange: (kind) => {
        if (kind === "rocker") renderMissingRockerBindings();
        if (kind === "mouse") {
          renderMouseGestureCards();
          renderGestureLabStatus();
        }
      },
    });
    BrowserToolboxI18n.setLocale(settings.general.language);
    BrowserToolboxI18n.apply(document);
    applySettingsTheme();
    document.querySelector("#general-theme")?.addEventListener("change", (event) => {
      // 下拉框改动即实时预览主题，同时保留草稿脏状态由用户显式保存或放弃。
      applySettingsTheme(event.target.value);
    });
    editor = new globalThis.BrowserToolboxGestureEditor(
      document.querySelector("#gesture-canvas"),
      (pattern) => {
        setPreviewPattern(pattern);
      },
    );
    setupNavigation();
    setupSidebarToggle();
    setupToolsSubtabs();
    if (popupBuilderApi?.PopupLayoutBuilder) {
      const builderHost = document.querySelector("#popup-layout-builder");
      if (builderHost) {
        // 取消选字时布局未改变，编辑器不会再发出修改通知。待目标输入框收尾后刷新保存栏。
        const finishLabelInput = (event) => {
          const field = event.target;
          if (!field.dataset.labelBlockId) return;
          if (layoutError?.blockId === field.dataset.labelBlockId &&
            !popupLayoutBuilder.composingInputId && !field.hasAttribute("aria-invalid")) {
            clearLayoutError();
          }
          if (event.type !== "input") updateDraftStatus();
        };
        builderHost.addEventListener("input", finishLabelInput);
        builderHost.addEventListener("compositionend", finishLabelInput);
        builderHost.addEventListener("focusout", finishLabelInput);
        popupLayoutBuilder = new popupBuilderApi.PopupLayoutBuilder({
          container: builderHost,
          documentRef: document,
          message: BrowserToolboxI18n.displayMessage || message,
          getSettings: () => settings,
          onDirty: () => {
            toolSettingsApi?.renderDirectory();
            markDraftDirty();
          },
          onNavigateSection: (sectionId) => {
            const btn = document.querySelector(`[data-section="${sectionId}"]`);
            if (btn) {
              clearSettingsSearch();
              navigation.activate(btn);
            }
          },
          onReloadFromStorage: async () => {
            try {
              const latest = await settingsService.load(registry);
              settings = draft.markSaved(latest.settings);
              writeForm({ clearBuilderHistory: true });
              document.querySelector("#settings-error").textContent = "";
              document.querySelector("#save-status").textContent = message("saved");
            } catch (error) {
              document.querySelector("#settings-error").textContent = formatSettingsError(error);
            }
          },
        });
      }
    }
    if (popupLayoutBuilder) {
      toolSettingsApi?.bindCatalog({
        layout: () => popupLayoutBuilder.catalogLayout(),
        onConfigure: (id) => popupLayoutBuilder.configureCatalogBlock(id, {
          showLayout: () => switchToolsTab("layout", { focus: true }), save, hasDraft: hasUnsavedChanges,
        }),
      });
    }
    toolSettingsApi?.render(settings);
    toolSettingsApi?.bindLimitFeedback();
    setupEvents();
    void refreshImportBackups();
    setPreviewPattern([]);
    writeForm({ clearBuilderHistory: true });
    applySiteShortcut();
    await loadCursorPreview();
    updateDraftStatus();
    refreshUpgradeWarning();
    repository.addEventListener(refreshUpgradeWarning);
    // 只有完整加载设置、绑定事件和资源预览后，外部页面才可以安全进行下一步操作。
    main?.setAttribute("data-settings-ready", "true");
    if (catalogBlock && initialToolsTab === "tools") {
      const target = [...document.querySelectorAll("[data-catalog-id]")].find((row) =>
        (row.dataset.catalogId.startsWith("page:") ? "" : "tool:") + row.dataset.catalogId === catalogBlock
      );
      target?.querySelector(".bt-catalog-config")?.focus();
    }
  }

  document.addEventListener("DOMContentLoaded", () =>
    init().catch((error) => {
      document.querySelector("#settings-error").textContent = error.message;
    }));
})();
