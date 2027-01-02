// SPDX-License-Identifier: GPL-3.0-or-later
// B1 弹窗乐高拼装台控制器：单一草稿数据源、20 步撤销栈、简洁列表/完整表格、1:1 合成预览双向定位与响应式布局。
(function () {
  const blocksApi = globalThis.BrowserToolboxPopupBlocks;
  const rendererApi = globalThis.BrowserToolboxPopupRenderer;
  const iconsApi = globalThis.BrowserToolboxToolIcons;
  const schema = globalThis.BrowserToolboxSettingsSchema;
  const MAX_UNDO_STEPS = 20;
  const SYNC_WARNING_THRESHOLD = 512;
  const SIZE_LABELS = Object.freeze({ s: "popupSizeS", m: "popupSizeM", l: "popupSizeL" });
  const ALIGN_ICONS = Object.freeze({ left: "alignLeft", center: "alignCenter", right: "alignRight" });
  const ALIGN_LABELS = Object.freeze({ left: "popupAlignLeft", center: "popupAlignCenter", right: "popupAlignRight" });

  function cloneState(state) {
    return {
      preset: state.preset,
      basePreset: state.basePreset,
      isModified: Boolean(state.isModified),
      isLegacyDerived: Boolean(state.isLegacyDerived),
      isCorrupt: Boolean(state.isCorrupt),
      corruptErrors: Array.isArray(state.corruptErrors) ? state.corruptErrors.slice() : [],
      hasPopupField: Boolean(state.hasPopupField),
      mismatchWithPinnedIds: Boolean(state.mismatchWithPinnedIds),
      main: (state.main || []).map((item) => ({ ...item })),
      drawer: (state.drawer || []).map((item) => ({ ...item })),
      libraryIds: (state.libraryIds || []).slice(),
      derivedPinnedIds: (state.derivedPinnedIds || []).slice(),
    };
  }

  function createIcon(name, doc, className = "") {
    if (iconsApi?.createIcon) return iconsApi.createIcon(name, { documentRef: doc, className });
    const span = doc.createElement("span");
    span.className = className;
    return span;
  }

  function defaultMessage(key) {
    return globalThis.BrowserToolboxI18n?.message?.(key) || key;
  }

  function findRowInfo(state, blockId) {
    for (const [zoneName, list] of [["main", state.main], ["drawer", state.drawer]]) {
      const index = list.findIndex((item) => item.id === blockId);
      if (index === -1) continue;
      const rows = blocksApi.layoutRows(list);
      for (const rowCells of rows) {
        const hit = rowCells.find((cell) => cell.item.id === blockId);
        if (hit) {
          return {
            zone: zoneName,
            index,
            item: list[index],
            requestedCols: hit.requestedCols,
            actualCols: hit.actualCols,
            expanded: hit.expanded,
            totalInZone: list.length,
          };
        }
      }
    }
    return null;
  }

  function estimateSyncQuota(toolbox, message) {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    if (writer?.estimateToolboxSyncBytes) {
      return writer.estimateToolboxSyncBytes(toolbox);
    }
    const store = globalThis.BrowserToolboxConfigurationStore;
    if (store?.itemBytes) {
      try {
        const cleaned = schema.clone(toolbox);
        if (cleaned.keyboard) cleaned.keyboard.keyMappings = "";
        cleaned.searchEngines = "";
        cleaned.exclusionRules = [];
        const bytes = store.itemBytes("browserToolboxSettings", cleaned);
        return { bytes, limitBytes: 8192, remainingBytes: 8192 - bytes };
      } catch (_) { /* 降级为编码字节估算 */ }
    }
    try {
      const text = JSON.stringify(toolbox || {});
      const bytes = new TextEncoder().encode(text).length + "browserToolboxSettings".length;
      return { bytes, limitBytes: 8192, remainingBytes: 8192 - bytes };
    } catch (_) {
      void message;
      return { bytes: 0, limitBytes: 8192, remainingBytes: 8192 };
    }
  }

  class PopupLayoutBuilder {
    constructor({
      container,
      documentRef = globalThis.document,
      message = defaultMessage,
      getSettings = () => ({}),
      onDirty = () => {},
      onNavigateSection = () => {},
      onReloadFromStorage = () => {},
    }) {
      this.container = container;
      this.document = documentRef;
      this.message = message;
      this.getSettings = getSettings;
      this.onDirty = onDirty;
      this.onNavigateSection = onNavigateSection;
      this.onReloadFromStorage = onReloadFromStorage;

      this.viewMode = "simple"; // simple | table
      this.selectedBlockId = null;
      this.previewDrawerOpen = false;
      this.previewFolded = false;
      this.foldOnNarrowScreen = true;
      this.tableDrawerOpen = true;
      this.drawerSectionOpen = false;
      this.undoStack = [];
      this.removedCache = new Map(); // blockId -> item props (草稿内移除后加回可恢复)
      this.dirtyByUser = false;
      this.savedPopupSnapshot = null; // 仅保留原来存在的布局字段，缺省和空数组不能互换。
      this.draftState = blocksApi.resolvePopupLayout({});
      this.lastLabelSessionKey = null;
      this.fieldErrors = new Map(); // blockId -> error text
      this.pendingInvalidInputs = new Map(); // 非法原文或未收到组合结束的输入，不进入可序列化布局。
      this.statusAnnouncement = "";
      this.externalErrorBanner = null; // { type: 'quota'|'conflict', details }
      this.layoutTier = "wide"; // wide >=1100 | medium 960..1099 | compact 800..959 | narrow <800
      this.composition = null;
      this.lastInputValues = new WeakMap();
      this.renderAfterComposition = false;
      this.presetMenuOpen = false;
      this.resizeObserver = null;
      this.openAddMenuId = null;

      this.bindResizeObserver();
    }

    bindResizeObserver() {
      if (!globalThis.ResizeObserver || !this.container) return;
      this.resizeObserver?.disconnect?.();
      this.resizeObserver = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect?.width ?? this.contentWidth();
        this.applyWidthTier(width);
      });
      this.resizeObserver.observe(this.container);
    }

    contentWidth() {
      if (!this.container?.clientWidth) return 0;
      const style = this.document.defaultView?.getComputedStyle?.(this.container);
      return this.container.clientWidth - (parseFloat(style?.paddingLeft) || 0) -
        (parseFloat(style?.paddingRight) || 0);
    }

    applyWidthTier(width, { render = true } = {}) {
      if (!width || width <= 0) return;
      const next = width >= 1100
        ? "wide"
        : width >= 960
          ? "medium"
          : width >= 800
            ? "compact"
            : "narrow";
      this.container?.setAttribute("data-layout-tier", next);
      if (next === this.layoutTier) return;
      const wasFoldable = this.layoutTier === "compact" || this.layoutTier === "narrow";
      const isFoldable = next === "compact" || next === "narrow";
      this.layoutTier = next;
      if (!wasFoldable && isFoldable) {
        const active = this.document?.activeElement;
        this.previewFolded = this.foldOnNarrowScreen &&
          !this.container?.querySelector(".bt-builder-preview-mount")?.contains(active);
      } else if (wasFoldable && !isFoldable) {
        this.previewFolded = false;
      }
      if (render) this.render();
    }

    loadFromSettings(settings, { clearHistory = true } = {}) {
      // 普通表单回填只重绘。此时 settings 可能已经带有本次编辑，不能拿它替换保存基线。
      if (!clearHistory && this.savedPopupSnapshot) {
        this.render();
        return;
      }
      const tools = settings?.tools || {};
      this.savedPopupSnapshot = {};
      if (Object.hasOwn(tools, "popup")) this.savedPopupSnapshot.popup = schema.clone(tools.popup);
      if (Array.isArray(tools.pinnedIds)) {
        this.savedPopupSnapshot.pinnedIds = tools.pinnedIds.slice();
      }
      this.undoStack = [];
      const layout = blocksApi.resolvePopupLayout(tools);
      // 另一端已保存但本版本不能打开的工具不得从配置中移除或由降级视图重新保存。
      const unavailable = (item) =>
        item.id.startsWith("tool:") &&
        !globalThis.BrowserToolboxToolRegistry.isActive(item.id.slice(5));
      if ([...layout.main, ...layout.drawer].some(unavailable)) {
        layout.isCorrupt = true;
        layout.corruptErrors = ["tools.popup"];
        layout.main = layout.main.filter((item) => !unavailable(item));
        layout.drawer = layout.drawer.filter((item) => !unavailable(item));
      }
      this.replaceLayout(layout);
      // 固定项存在冲突时，即使只选择沿用当前布局，也需要写回派生值。
      this.savedLayout = this.draftState.mismatchWithPinnedIds
        ? null
        : blocksApi.serializePopupLayout(this.draftState);
      this.dirtyByUser = false;
      this.externalErrorBanner = null;
      this.applyWidthTier(this.contentWidth(), { render: false });
      this.render();
    }

    replaceLayout(next) {
      this.composition = null;
      this.renderAfterComposition = false;
      this.lastLabelSessionKey = null;
      this.removedCache.clear();
      this.fieldErrors.clear();
      this.pendingInvalidInputs.clear();
      this.openAddMenuId = null;
      this.presetMenuOpen = false;
      this.statusAnnouncement = "";
      this.draftState = next;
      if (!this.selectedBlockId || !findRowInfo(next, this.selectedBlockId)) {
        const preferred = !this.selectedBlockId && next.main[1];
        this.selectedBlockId = preferred?.id || next.main[0]?.id || next.drawer[0]?.id || null;
      }
    }

    setExternalError(banner) {
      this.externalErrorBanner = banner;
      this.render();
    }

    // 同步草稿布局与派生 pinnedIds 到设置对象；未编辑时不触碰原字段，避免误写。
    applyToSettings(settings) {
      if (!this.dirtyByUser) return settings;
      settings.tools ||= {};
      if (this.draftState.isCorrupt) return settings;
      settings.tools.popup = blocksApi.serializePopupLayout(this.draftState);
      settings.tools.pinnedIds = blocksApi.derivePinnedIds(this.draftState.main);
      return settings;
    }

    hasUnsavedChanges() {
      return this.dirtyByUser || this.pendingInvalidInputs.size > 0 || Boolean(this.composition);
    }

    syncDraft() {
      const settings = this.getSettings();
      if (this.dirtyByUser) {
        this.applyToSettings(settings);
      } else if (this.savedPopupSnapshot) {
        settings.tools ||= {};
        for (const key of ["popup", "pinnedIds"]) {
          if (Object.hasOwn(this.savedPopupSnapshot, key)) {
            settings.tools[key] = schema.clone(this.savedPopupSnapshot[key]);
          } else {
            delete settings.tools[key];
          }
        }
      }
      this.onDirty(settings);
    }

    setViewMode(mode) {
      if (mode !== "simple" && mode !== "table") return;
      if (this.viewMode === mode) return;
      this.interruptComposition();
      this.lastLabelSessionKey = null;
      this.viewMode = mode;
      if (findRowInfo(this.draftState, this.selectedBlockId)?.zone === "drawer") {
        if (mode === "simple") this.drawerSectionOpen = true;
        else this.tableDrawerOpen = true;
      }
      // 切换列表与表格视图不产生脏态。
      this.render();
    }

    pushUndo(sessionKey = null) {
      if (sessionKey && this.lastLabelSessionKey === sessionKey && this.undoStack.length > 0) {
        return;
      }
      this.lastLabelSessionKey = sessionKey;
      this.undoStack.push({
        state: cloneState(this.draftState),
        dirtyByUser: this.dirtyByUser,
        selectedBlockId: this.selectedBlockId,
        pendingInvalidInputs: new Map(this.pendingInvalidInputs),
        removedCache: new Map(
          [...this.removedCache.entries()].map(([k, v]) => [k, { ...v }]),
        ),
      });
      if (this.undoStack.length > MAX_UNDO_STEPS) {
        this.undoStack.shift();
      }
    }

    commitMutation(mutator, { announcement = "", sessionKey = null } = {}) {
      if (this.draftState.isCorrupt) return;
      this.interruptComposition();
      this.pushUndo(sessionKey);
      // 无布局的旧自选用户首次编辑时，将解析结果转为独立自定义。
      if (this.draftState.isLegacyDerived) {
        this.draftState.preset = "custom";
        this.draftState.basePreset = null;
        this.draftState.isLegacyDerived = false;
      }
      mutator(this.draftState);
      this.draftState.libraryIds = blocksApi.buildLibrary(
        this.draftState.main.map((x) => x.id),
        this.draftState.drawer.map((x) => x.id),
      );
      this.draftState.derivedPinnedIds = blocksApi.derivePinnedIds(this.draftState.main);
      this.draftState.mismatchWithPinnedIds = false;
      this.syncLayoutChange();
      this.externalErrorBanner = null;
      if (announcement) this.statusAnnouncement = announcement;
      if (!sessionKey) this.render();
    }

    syncLayoutChange() {
      const serialized = blocksApi.serializePopupLayout(this.draftState);
      this.draftState.isModified = Boolean(blocksApi.SPEC.FROZEN_PRESETS[this.draftState.preset]) &&
        Object.keys(serialized).length > 1;
      this.dirtyByUser = !globalThis.BrowserToolboxValueUtils.equalValues(
        serialized,
        this.savedLayout,
      );
      if (!this.dirtyByUser) {
        this.draftState = blocksApi.resolvePopupLayout(this.savedPopupSnapshot);
      }
      this.syncDraft();
    }

    undo() {
      this.interruptComposition();
      if (this.undoStack.length === 0) return;
      const entry = this.undoStack.pop();
      this.replaceLayout(entry.state);
      this.selectedBlockId = entry.selectedBlockId;
      this.removedCache = entry.removedCache;
      this.pendingInvalidInputs = entry.pendingInvalidInputs;
      this.reconcileLabelErrors();
      this.dirtyByUser = entry.dirtyByUser;
      this.syncDraft();
      this.statusAnnouncement = this.message("popupUndoDone");
      this.render();
    }

    restoreLastSaved() {
      if (!this.savedPopupSnapshot || this.draftState.isCorrupt) return;
      this.interruptComposition();
      this.pushUndo();
      this.replaceLayout(blocksApi.resolvePopupLayout(this.savedPopupSnapshot));
      this.dirtyByUser = false;
      this.externalErrorBanner = null;
      this.syncDraft();
      this.statusAnnouncement = this.message("popupRestoredSaved");
      this.render();
    }

    restoreDefaultLayout() {
      this.commitMutation(() => {
        this.replaceLayout(blocksApi.buildPresetState("developer", null));
      }, { announcement: this.message("popupRestoredDefault") });
    }

    selectPreset(presetId) {
      if (!blocksApi.SPEC.FROZEN_PRESETS[presetId]) return;
      this.presetMenuOpen = false;
      // 再次点击当前完全相同的未修改预设不产生脏态。
      if (
        !this.hasUnsavedChanges() &&
        !this.draftState.isModified &&
        !this.draftState.isLegacyDerived &&
        this.draftState.preset === presetId
      ) {
        return;
      }
      this.commitMutation(() => {
        this.replaceLayout(blocksApi.buildPresetState(presetId, null));
      });
    }

    moveItem(zone, index, delta) {
      const targetIndex = index + delta;
      this.commitMutation((state) => {
        const list = state[zone];
        if (!list || targetIndex < 0 || targetIndex >= list.length) return;
        const [moved] = list.splice(index, 1);
        list.splice(targetIndex, 0, moved);
        this.selectedBlockId = moved.id;
      }, {
        announcement: `${zone === "main" ? this.message("popupZoneMain") : this.message("popupZoneDrawer")} #${targetIndex + 1}`,
      });
    }

    switchZone(blockId, targetZone) {
      if (findRowInfo(this.draftState, blockId)?.zone === targetZone) return;
      this.commitMutation((state) => {
        const info = findRowInfo(state, blockId);
        if (!info || info.zone === targetZone) return;
        const [moved] = state[info.zone].splice(info.index, 1);
        state[targetZone].push(moved);
        if (targetZone === "drawer") {
          this.drawerSectionOpen = true;
          this.tableDrawerOpen = true;
          this.previewDrawerOpen = true;
        }
        this.selectedBlockId = moved.id;
      });
    }

    removeItem(blockId) {
      const info = findRowInfo(this.draftState, blockId);
      if (!info) return;
      const nextFocusId = info.zone === "main"
        ? (this.draftState.main[info.index + 1]?.id || this.draftState.main[info.index - 1]?.id || null)
        : (this.draftState.drawer[info.index + 1]?.id || this.draftState.drawer[info.index - 1]?.id || null);
      this.commitMutation((state) => {
        const cur = findRowInfo(state, blockId);
        if (!cur) return;
        const [removed] = state[cur.zone].splice(cur.index, 1);
        this.removedCache.set(blockId, { ...removed });
        this.pendingInvalidInputs.delete(blockId);
        this.fieldErrors.delete(blockId);
        this.selectedBlockId = nextFocusId;
      });
      if (nextFocusId) this.focusEditorRow(nextFocusId);
      else this.container?.querySelector(`[data-library-id="${blockId}"]`)?.focus();
    }

    catalogLayout() {
      const state = this.draftState;
      if (!state || !this.savedPopupSnapshot) return state;
      const saved = blocksApi.resolvePopupLayout(this.savedPopupSnapshot);
      const pending = new Set();
      for (const zone of ["main", "drawer"]) {
        for (const list of [state[zone], saved[zone]]) {
          list.forEach(({ id }, index) => {
            if (
              !globalThis.BrowserToolboxValueUtils.equalValues(
                saved[zone][index],
                state[zone][index],
              )
            ) pending.add(id);
          });
        }
      }
      return { ...state, pending };
    }

    // 先预览当前布局的真实行数。只有确认后才修改草稿，取消不触碰既有撤销栈。
    configureCatalogBlock(id, { showLayout, save, hasDraft = () => false }) {
      const state = this.draftState;
      const meta = blocksApi.getBlock(id);
      if (
        !state || state.isCorrupt || !meta || !["page", "tool"].includes(meta.kind) ||
        (meta.toolId && !globalThis.BrowserToolboxToolRegistry.isActive(meta.toolId))
      ) return;
      const current = findRowInfo(state, id);
      const doc = this.document;
      const dialog = doc.createElement("dialog");
      dialog.className = "bt-catalog-dialog";
      dialog.setAttribute("aria-labelledby", "catalog-choice-title");
      const title = doc.createElement("h3");
      title.id = "catalog-choice-title";
      title.textContent = this.message(meta.titleKey);
      const badge = doc.createElement("span");
      badge.className = "bt-catalog-unsaved";
      badge.textContent = this.message("catalogPending");
      const header = doc.createElement("header");
      header.append(title, badge);
      dialog.append(header);
      const introduction = doc.createElement("p");
      const rows = blocksApi.layoutRows(state.main).length;
      const next = blocksApi.layoutRows([...state.main, this.removedCache.get(id) || id]).length;
      const insert = state.preset === "developer" && id === "tool:code.format" &&
        state.drawer.some((item, index) =>
          item.id === "tool:password.generate" &&
          state.drawer[index + 1]?.id === "page:tables"
        );
      const pair = insert && !state.isModified && !this.removedCache.has(id);
      const positionText = current
        ? this.message("catalogPosition").replace(
          "{zone}",
          this.message(
            current.zone === "drawer" ? "popupZoneDrawer" : "popupZoneMain",
          ),
        ).replace("{index}", String(current.index + 1))
        : this.message("catalogRows").replace("{rows}", String(rows)).replace(
          "{next}",
          String(next),
        );
      introduction.textContent = positionText;
      dialog.append(introduction);
      let choice;
      const option = (value, label) => {
        const line = doc.createElement("label");
        const radio = doc.createElement("input");
        radio.type = "radio";
        radio.name = "catalog-placement";
        radio.value = value;
        if (!choice) {
          radio.checked = true;
          choice = value;
        }
        radio.addEventListener("change", () => choice = value);
        line.append(radio, label);
        dialog.append(line);
      };
      if (current) {
        option("locate", this.message("catalogLocate"));
        option(
          "remove",
          this.message(current.zone === "drawer" ? "catalogRemoveDrawer" : "catalogRemoveMain"),
        );
      } else {
        if (pair) {
          option(
            "pair",
            this.message("catalogAfterPassword") + " · " + this.message("catalogResize"),
          );
        }
        option(
          "drawer",
          insert ? this.message("catalogInsert") : this.message("popupAddToDrawer") + " · " +
            this.message("catalogAfter").replace("{count}", state.drawer.length),
        );
        option("main", this.message("popupAddToMain"));
        option("adjust", this.message("catalogAdjust"));
      }
      const impact = doc.createElement("p");
      impact.className = "bt-catalog-impact";
      impact.setAttribute("role", "status");
      const warning = doc.createElement("p");
      warning.textContent = this.message("catalogOtherDraft");
      dialog.append(impact, warning);
      const footer = doc.createElement("footer");
      const button = (action, key, handler) => {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.dataset.catalogAction = action;
        btn.textContent = this.message(key);
        btn.addEventListener("click", handler);
        footer.append(btn);
        return btn;
      };
      const opener = doc.activeElement;
      const close = () => {
        if (dialog.close) dialog.close();
        dialog.remove();
        opener?.focus();
      };
      const discard = button("discard", "catalogDiscard", close);
      const cancel = button("cancel", "cancel", close);
      cancel.autofocus = true;
      const accept = (commit) => {
        close();
        if (state !== this.draftState || state.isCorrupt) return;
        showLayout();
        if (choice === "locate") return this.selectBlockFromPreview(id);
        if (choice === "adjust") {
          return this.focusEditorRow(state.main[0]?.id || state.drawer[0]?.id);
        }
        const canSave = commit && !hasDraft();
        if (choice === "remove") this.removeItem(id);
        else {
          const zone = choice === "pair" ? "drawer" : choice;
          this.addItem(
            id,
            zone,
            zone === "drawer" && insert ? "page:tables" : null,
            choice === "pair",
          );
        }
        if (canSave) save();
      };
      const draft = button("draft", "catalogDraft", () => accept(false));
      const commit = button("save", "catalogSave", () => accept(true));
      const sync = () => {
        const locate = choice === "locate" || choice === "adjust";
        const pending = hasDraft();
        badge.hidden = locate;
        discard.hidden = locate;
        warning.hidden = !pending || locate;
        title.textContent =
          (current ? this.message("popupSubtabLayout") : this.message("catalogAdd")) +
          " · " + this.message(meta.titleKey);
        impact.hidden = locate;
        impact.textContent = this.message(
          choice === "remove" ? "catalogRemoveHint" : "popupSaveToTakeEffect",
        );
        draft.textContent = this.message(locate ? "catalogAdjust" : "catalogDraft");
        commit.hidden = locate || pending;
      };
      dialog.addEventListener("change", sync);
      dialog.addEventListener("close", () => dialog.remove(), { once: true });
      dialog.append(footer);
      sync();
      doc.body.append(dialog);
      if (dialog.showModal) dialog.showModal();
      else {
        dialog.open = true;
        dialog.addEventListener("keydown", (event) => {
          if (event.key === "Escape") close();
        });
        cancel.focus();
      }
    }

    addItem(blockId, targetZone = "main", beforeId = null, pair = false) {
      if (
        blockId.startsWith("tool:") &&
        !globalThis.BrowserToolboxToolRegistry.isActive(blockId.slice(5))
      ) return;
      this.openAddMenuId = null;
      this.commitMutation((state) => {
        if (findRowInfo(state, blockId)) return;
        const cached = this.removedCache.get(blockId);
        const item = cached ? { ...cached } : blocksApi.buildItemProps(blockId, {}, {});
        if (!item) return;
        this.removedCache.delete(blockId);
        this.pendingInvalidInputs.delete(blockId);
        this.fieldErrors.delete(blockId);
        const position = state[targetZone].findIndex(({ id }) => id === beforeId);
        // 开发者预设的密码卡原本独占一行。此明确选项将其与代码美化并排。
        if (
          pair && !state.isModified && position > 0 && blockId === "tool:code.format" &&
          state[targetZone][position - 1].id === "tool:password.generate"
        ) {
          state[targetZone][position - 1].size = "m";
        }
        state[targetZone].splice(position < 0 ? state[targetZone].length : position, 0, item);
        if (targetZone === "drawer") {
          this.drawerSectionOpen = true;
          this.tableDrawerOpen = true;
          this.previewDrawerOpen = true;
        }
        this.selectedBlockId = blockId;
      });
      this.focusEditorRow(blockId);
    }

    updateItemSize(blockId, size) {
      const meta = blocksApi.getBlock(blockId);
      if (!meta?.configurable || !meta.allowedSizes.includes(size)) return;
      this.commitMutation((state) => {
        const info = findRowInfo(state, blockId);
        if (!info) return;
        this.selectedBlockId = blockId;
        info.item.size = size;
      });
    }

    updateItemAlign(blockId, align) {
      const meta = blocksApi.getBlock(blockId);
      if (!meta?.configurable) return;
      this.commitMutation((state) => {
        const info = findRowInfo(state, blockId);
        if (!info) return;
        this.selectedBlockId = blockId;
        info.item.align = align;
      });
    }

    unifyAlign(align) {
      this.commitMutation((state) => {
        for (const item of [...state.main, ...state.drawer]) {
          const meta = blocksApi.getBlock(item.id);
          if (meta?.configurable) item.align = align;
        }
      });
    }

    get composingInputId() {
      return this.composition?.input.id || null;
    }

    labelError(raw) {
      const check = blocksApi.validatePopupLabel(raw);
      // 合法的原文只有在输入法尚未确认时才会留在待校验集合中。
      if (check.ok) return this.message("popupLabelComposingError");
      return check.code === "control-chars"
        ? this.message("popupLabelControlCharsError")
        : this.message("popupLabelTooLongError").replace("{max}", String(check.max));
    }

    reconcileLabelErrors() {
      this.fieldErrors.clear();
      for (const [id, raw] of this.pendingInvalidInputs) {
        if (blocksApi.getBlock(id)?.configurable && findRowInfo(this.draftState, id)) {
          this.fieldErrors.set(id, this.labelError(raw));
        } else {
          this.pendingInvalidInputs.delete(id);
        }
      }
    }

    rememberPendingLabel(blockId, raw) {
      this.pushUndo(`label:${blockId}`);
      this.pendingInvalidInputs.set(blockId, raw);
      this.fieldErrors.set(blockId, this.labelError(raw));
      this.renderErrorOnly(blockId);
      this.onDirty(this.getSettings());
      this.updatePreviewAndFooterOnly();
    }

    interruptComposition() {
      if (!this.composition) return;
      const { input, startValue } = this.composition;
      this.composition = null;
      this.renderAfterComposition = false;
      const id = input.dataset.labelBlockId;
      // 失焦或主动切换编辑视图可能没有 compositionend。保留原文，等用户确认或重置。
      if (input.value !== startValue && findRowInfo(this.draftState, id)) {
        this.lastInputValues.set(input, input.value);
        this.rememberPendingLabel(id, input.value);
      } else {
        this.reconcileLabelErrors();
        this.renderErrorOnly(id);
        this.refreshChanges();
      }
      this.lastLabelSessionKey = null;
    }

    updateItemLabel(blockId, rawValue) {
      const info = findRowInfo(this.draftState, blockId);
      if (!info || !blocksApi.getBlock(blockId)?.configurable || this.draftState.isCorrupt) return;
      const check = blocksApi.validatePopupLabel(rawValue);
      if (!check.ok) {
        this.rememberPendingLabel(blockId, String(rawValue ?? ""));
        return;
      }
      this.commitMutation(() => {
        this.pendingInvalidInputs.delete(blockId);
        this.fieldErrors.delete(blockId);
        info.item.label = check.empty ? null : check.value;
        info.item.short = false;
        info.item.nameMode = check.empty ? "default" : "label";
      }, { sessionKey: `label:${blockId}` });
      this.renderErrorOnly(blockId);
      // 就地更新标题和预览，不打断原生文本编辑和选区。
      const rowNameCol = this.container?.querySelector(`[data-name-for="${blockId}"]`);
      if (rowNameCol) {
        const names = blocksApi.resolveItemNames(info.item, this.message);
        rowNameCol.replaceChildren();
        const strong = this.document.createElement("strong");
        strong.textContent = names.display;
        rowNameCol.append(strong);
        if (names.display !== names.original) {
          const small = this.document.createElement("small");
          small.textContent = names.original;
          rowNameCol.append(small);
        }
      }
      const inspectorTitle = this.container?.querySelector(".bt-builder-inspector-head strong");
      if (inspectorTitle && this.selectedBlockId === blockId) {
        inspectorTitle.textContent = blocksApi.resolveItemNames(info.item, this.message).display;
        inspectorTitle.closest(".bt-builder-inspector").setAttribute("aria-label", inspectorTitle.textContent);
      }
      const summary = this.container?.querySelector(".bt-builder-drawer-summary");
      if (summary && info.zone === "drawer") summary.textContent = this.drawerSummary();
      this.updatePreviewAndFooterOnly();
    }

    resetItemNameToOriginal(blockId) {
      const info = findRowInfo(this.draftState, blockId);
      if (!info || !blocksApi.getBlock(blockId)?.configurable) return;
      this.commitMutation(() => {
        this.pendingInvalidInputs.delete(blockId);
        this.fieldErrors.delete(blockId);
        info.item.label = null;
        info.item.short = false;
        info.item.nameMode = "default";
      });
    }

    validateBeforeSave() {
      if (this.draftState.isCorrupt) return { ok: false, reason: "corrupt", message: this.message("popupCorruptDesc") };
      if (this.composition && !this.container?.contains(this.composition.input)) {
        this.interruptComposition();
      }
      if (this.composition) {
        const blockId = this.composition.input.dataset.labelBlockId;
        const message = this.message("popupLabelComposingError");
        this.fieldErrors.set(blockId, message);
        this.renderErrorOnly(blockId);
        return { ok: false, reason: "composing", blockId, message };
      }

      // 即使浏览器只更新了控件值，也不能静默提交旧名；已折叠或换页的输入仍按草稿校验。
      for (const input of this.container?.querySelectorAll("input[data-label-block-id]") || []) {
        if (this.lastInputValues.get(input) !== input.value) {
          this.lastInputValues.set(input, input.value);
          this.updateItemLabel(input.dataset.labelBlockId, input.value);
        }
      }
      this.reconcileLabelErrors();
      for (const { id } of [...this.draftState.main, ...this.draftState.drawer]) {
        if (!this.fieldErrors.has(id)) continue;
        this.renderErrorOnly(id);
        // 只有仍在组字的活跃节点才返回 composing，失焦后的待确认原文要允许设置页定位。
        return {
          ok: false,
          reason: "invalid-label",
          blockId: id,
          message: this.fieldErrors.get(id),
        };
      }
      return { ok: true };
    }

    focusErrorField(blockId) {
      if (!blockId) return;
      const info = findRowInfo(this.draftState, blockId);
      if (!info) return;
      if (info.zone === "drawer") {
        this.drawerSectionOpen = true;
        this.tableDrawerOpen = true;
        this.previewDrawerOpen = true;
      }
      this.selectedBlockId = blockId;
      const selector = `input[data-label-block-id="${blockId}"]`;
      const active = this.document.activeElement;
      if (!this.container?.contains(active) || active?.dataset.labelBlockId !== blockId) {
        this.render({ restoreFocus: false });
      }
      const input = this.container?.querySelector?.(selector);
      if (input) {
        input.focus?.();
        input.scrollIntoView?.({ block: "center" });
      }
    }

    focusEditorRow(blockId) {
      const row = this.container?.querySelector(`[data-editor-row="${blockId}"]`);
      if (!row) return;
      const target = row.querySelector(".bt-builder-simple-row, input[data-label-block-id]") || row;
      target.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: "nearest" });
    }

    // 就地同步选中行高亮、右侧预览轮廓与属性卡，不重建正在编辑的输入框 DOM。
    selectBlockInPlace(blockId) {
      const openDrawer = !this.previewDrawerOpen && this.draftState.drawer.some((i) => i.id === blockId);
      if (this.selectedBlockId === blockId && !openDrawer) return;
      const changed = this.selectedBlockId !== blockId;
      this.selectedBlockId = blockId;
      if (openDrawer) this.previewDrawerOpen = true;
      if (changed && this.viewMode === "simple") {
        this.render({ restoreFocus: false });
        this.focusEditorRow(blockId);
        return;
      }
      const rows = this.container?.querySelectorAll?.("[data-editor-row]") || [];
      for (const row of rows) {
        const matched = row.dataset.editorRow === blockId;
        row.classList.toggle("is-selected", matched);
        const btnRow = row.querySelector?.(".bt-builder-simple-row");
        if (btnRow) btnRow.setAttribute("aria-selected", String(matched));
      }
      const previewMount = this.container?.querySelector?.(".bt-builder-preview-mount");
      if (previewMount) this.renderPreviewInto(previewMount);
      const toggle = this.container?.querySelector('[data-builder-action="previewDrawer"]');
      if (toggle) toggle.textContent = this.message(this.previewDrawerOpen ? "popupCollapseDrawer" : "popupExpandDrawer");
      this.refreshChanges();
    }

    selectBlockFromPreview(blockId) {
      this.interruptComposition();
      this.selectedBlockId = blockId;
      const info = findRowInfo(this.draftState, blockId);
      if (info?.zone === "drawer") {
        this.drawerSectionOpen = true;
        this.tableDrawerOpen = true;
        this.previewDrawerOpen = true;
      }
      const zoneLabel = info?.zone === "drawer"
        ? this.message("popupZoneDrawer")
        : this.message("popupZoneMain");
      this.statusAnnouncement = info
        ? this.message("popupPreviewLocated")
          .replace("{zone}", zoneLabel)
          .replace("{index}", String(info.index + 1))
        : "";
      this.render({ restoreFocus: false });
      this.focusEditorRow(blockId);
    }

    renderErrorOnly(blockId) {
      const text = this.fieldErrors.get(blockId) || "";
      const errNodes = this.container?.querySelectorAll?.(`[data-label-error="${blockId}"]`) || [];
      for (const errNode of errNodes) {
        errNode.textContent = text;
        errNode.hidden = !text;
      }
      const inputs = this.container?.querySelectorAll?.(`input[data-label-block-id="${blockId}"]`) || [];
      for (const input of inputs) {
        if (text) {
          input.setAttribute("aria-invalid", "true");
          const errId = input.dataset.errorId;
          if (errId) input.setAttribute("aria-describedby", errId);
        } else {
          input.removeAttribute("aria-invalid");
          input.removeAttribute("aria-describedby");
        }
      }
    }

    updatePreviewAndFooterOnly() {
      const previewMount = this.container?.querySelector(".bt-builder-preview-mount");
      if (previewMount) this.renderPreviewInto(previewMount);
      const quotaMount = this.container?.querySelector(".bt-builder-quota-card");
      if (quotaMount) this.renderQuotaInto(quotaMount);
      this.refreshChanges();
      const modText = this.container?.querySelector(".bt-builder-modified-banner");
      if (modText) this.renderModifiedBannerInto(modText);
      const undoBtn = this.container?.querySelector('[data-builder-action="undo"]');
      if (undoBtn) undoBtn.disabled = this.undoStack.length === 0;
      const resetSavedBtn = this.container?.querySelector('[data-builder-action="restoreSaved"]');
      if (resetSavedBtn) resetSavedBtn.disabled = !this.hasUnsavedChanges();
      const resetName = this.container?.querySelector(".bt-builder-inspector-label-row button");
      if (resetName) {
        const item = findRowInfo(this.draftState, this.selectedBlockId)?.item;
        resetName.disabled = !item?.label && !item?.short && !this.pendingInvalidInputs.has(item?.id);
      }
    }

    renderPreviewInto(mount) {
      const activePreset = this.draftState.preset;
      const synthHost = activePreset === "geekCompact"
        ? "localhost:3000"
        : activePreset === "minimal"
          ? "docs.demo.test"
          : activePreset === "clipper"
            ? "notes.demo.test"
            : "api.demo.test";
      rendererApi.renderPopupSurface(mount, {
        mode: "preview",
        idPrefix: "bt-preview-",
        documentRef: this.document,
        message: this.message,
        layoutState: this.draftState,
        drawerOpen: this.previewDrawerOpen,
        selectedBlockId: this.selectedBlockId,
        siteInfo: {
          host: synthHost,
          origin: null,
          mode: "toggle",
          enabled: true,
          toggleDisabled: true,
        },
        tabCount: { windows: 3, tabs: 42 },
        moduleState: { mouse: true, keyboard: true, superDrag: true, wheel: true },
        modulesDisabled: false,
        linkCopyState: { format: "markdown", stripTracking: false, ready: true, canCopy: false },
        callbacks: {
          onSelectBlock: (id) => this.selectBlockFromPreview(id),
          onToggleDrawer: (open) => {
            this.previewDrawerOpen = open;
            this.render();
          },
        },
      });
    }

    renderModifiedBannerInto(wrap) {
      wrap.replaceChildren();
      const show = this.draftState.isModified && Boolean(blocksApi.SPEC.FROZEN_PRESETS[this.draftState.preset]);
      if (!show) {
        wrap.hidden = true;
        return;
      }
      wrap.hidden = false;
      const badge = this.document.createElement("span");
      badge.className = "bt-builder-badge";
      badge.textContent = this.message("popupCustomBadge");
      const text = this.document.createElement("span");
      const presetName = this.message(blocksApi.PRESET_LABELS[this.draftState.preset].labelKey);
      const count = blocksApi.countModifiedItems(this.draftState);
      text.textContent = this.message("popupBasedOnModified")
        .replace("{preset}", presetName)
        .replace("{count}", String(count));
      const hint = this.document.createElement("span");
      hint.className = "bt-builder-apply-hint";
      hint.textContent = this.message("popupSaveToTakeEffect");
      wrap.append(badge, text, hint);
    }

    refreshChanges() {
      const card = this.container?.querySelector(".bt-builder-changes-card");
      if (card) this.renderChangesInto(card);
    }

    actualColsText(info) {
      return this.message(info.expanded ? "popupActualColsExpanded" : "popupActualColsPreferred")
        .replace("{actual}", String(info.actualCols));
    }

    renderChangesInto(card) {
      card.replaceChildren();
      if (!this.hasUnsavedChanges()) {
        card.hidden = true;
        return;
      }
      card.hidden = false;
      const title = this.document.createElement("strong");
      card.append(title);
      // 组合中或校验未通过时，不把最后一次有效名称当成即将保存的内容。
      const error = this.composition
        ? this.message("popupLabelComposingError")
        : this.fieldErrors.get(this.selectedBlockId) || this.fieldErrors.values().next().value;
      title.textContent = this.message(error ? "unsavedChanges" : "popupPendingSaveTitle");
      if (error) {
        const hint = this.document.createElement("p");
        hint.className = "bt-builder-changes-sub";
        hint.textContent = error;
        card.append(hint);
        return;
      }
      const info = this.selectedBlockId ? findRowInfo(this.draftState, this.selectedBlockId) : null;
      if (info) {
        const names = blocksApi.resolveItemNames(info.item, this.message);
        const line = this.document.createElement("p");
        line.className = "bt-builder-changes-line";
        line.textContent = names.isCustom ? `${names.original} → ${names.display}` : names.display;
        card.append(line);
        if (blocksApi.getBlock(info.item.id)?.configurable) {
          const details = this.document.createElement("p");
          details.className = "bt-builder-changes-sub";
          details.textContent = [
            this.message(SIZE_LABELS[info.item.size]),
            this.actualColsText(info),
            this.message(ALIGN_LABELS[info.item.align]),
          ].join(" · ");
          card.append(details);
        }
      }
    }

    renderQuotaInto(card) {
      card.replaceChildren();
      const settings = this.getSettings();
      if (settings?.general?.browserSyncEnabled === false) {
        card.hidden = true;
        return;
      }
      card.hidden = false;
      const candidate = schema.clone(settings);
      this.applyToSettings(candidate);
      const quota = estimateSyncQuota(candidate, this.message);
      const ratio = Math.min(100, Math.round((quota.bytes / quota.limitBytes) * 100));
      const isLow = quota.remainingBytes < SYNC_WARNING_THRESHOLD;
      const isOver = quota.remainingBytes < 0;

      const head = this.document.createElement("div");
      head.className = "bt-builder-quota-head";
      const label = this.document.createElement("span");
      label.textContent = this.message("popupSyncUsageLabel");
      const value = this.document.createElement("span");
      value.className = `bt-builder-quota-val${isOver || isLow ? " is-warn" : ""}`;
      value.textContent = `${quota.bytes} / ${quota.limitBytes} B`;
      head.append(label, value);

      const bar = this.document.createElement("div");
      bar.className = "bt-builder-quota-bar";
      const fill = this.document.createElement("div");
      fill.className = `bt-builder-quota-fill${isOver || isLow ? " is-warn" : ""}`;
      fill.style.width = `${ratio}%`;
      bar.append(fill);
      card.append(head, bar);

      if (isOver || isLow) {
        const alert = this.document.createElement("div");
        alert.className = "bt-builder-quota-alert";
        alert.setAttribute("role", "status");
        const title = this.document.createElement("strong");
        title.append(
          createIcon("warning", this.document),
          this.document.createTextNode(
            isOver
              ? this.message("popupSyncQuotaOver").replace("{over}", String(-quota.remainingBytes))
              : this.message("popupSyncQuotaRemaining").replace("{remaining}", String(quota.remainingBytes)),
          ),
        );
        const desc = this.document.createElement("p");
        desc.textContent = this.message(isOver ? "catalogQuota" : "popupSyncQuotaHint");
        alert.append(title, desc);
        card.append(alert);
      }
    }

    buildAlignGroup(activeAlign, onPick, ariaPrefix = "") {
      const group = this.document.createElement("div");
      group.className = "bt-builder-seg-group";
      group.setAttribute("role", "group");
      for (const align of ["left", "center", "right"]) {
        const btn = this.document.createElement("button");
        btn.type = "button";
        btn.className = "bt-builder-seg-icon-btn";
        btn.setAttribute("aria-pressed", String(activeAlign === align));
        btn.setAttribute("aria-label", `${ariaPrefix}${this.message(ALIGN_LABELS[align])}`);
        btn.title = this.message(ALIGN_LABELS[align]);
        btn.append(createIcon(ALIGN_ICONS[align], this.document));
        btn.addEventListener("click", (event) => {
          event.stopPropagation();
          onPick(align);
        });
        group.append(btn);
      }
      return group;
    }

    buildLabelInput(item, names, fromTable) {
      const id = item.id;
      const input = this.document.createElement("input");
      input.id = `bt-${fromTable ? "table" : "inspector"}-label-${id.replace(/[^a-z0-9]/gi, "-")}`;
      input.type = "text";
      input.className = "bt-builder-input";
      input.dataset.labelBlockId = id;
      input.dataset.errorId = `${input.id}-error`;
      input.placeholder = fromTable ? this.message("popupUseOriginalName") : names.original;
      if (fromTable) {
        input.setAttribute("aria-label", `${names.original} ${this.message("popupDisplayNameLabel")}`);
      }
      input.value = this.pendingInvalidInputs.get(id) ??
        (item.label || (item.short ? names.short : ""));
      this.lastInputValues.set(input, input.value);
      const error = this.document.createElement(fromTable ? "span" : "p");
      error.id = input.dataset.errorId;
      error.className = "bt-builder-field-error";
      error.dataset.labelError = id;
      error.textContent = this.fieldErrors.get(id) || "";
      error.hidden = !error.textContent;
      if (!error.hidden) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", error.id);
      }

      // 同一积木重绘前后的 id 相同。按节点身份判断事件归属，丢弃旧节点的迟到事件。
      const mounted = () => !this.replacing && !this.destroyed && this.container?.contains(input);
      const select = () => {
        if (mounted()) this.selectBlockInPlace(id);
      };
      let interrupted = false;
      const begin = () => {
        if (this.composition?.input === input) return;
        this.interruptComposition();
        select();
        interrupted = false;
        this.composition = { input, startValue: this.lastInputValues.get(input) };
        this.refreshChanges();
      };
      const accept = () => {
        this.lastInputValues.set(input, input.value);
        this.updateItemLabel(id, input.value);
      };
      input.addEventListener("focus", select);
      input.addEventListener("compositionstart", () => {
        if (mounted()) begin();
      });
      input.addEventListener("input", (event) => {
        if (!mounted()) return;
        if (event.isComposing) begin();
        if (this.composition?.input === input) return;
        interrupted = false;
        select();
        accept();
      });
      input.addEventListener("compositionend", () => {
        if (!mounted() || (this.composition?.input !== input && !interrupted)) return;
        if (this.composition && this.composition.input !== input) return;
        const redraw = this.renderAfterComposition;
        const changed = interrupted || this.composition.startValue !== input.value;
        interrupted = false;
        this.composition = null;
        this.renderAfterComposition = false;
        if (changed) accept();
        else {
          this.reconcileLabelErrors();
          this.renderErrorOnly(id);
          this.refreshChanges();
        }
        if (redraw) this.render();
      });
      input.addEventListener("blur", () => {
        if (!mounted()) return;
        if (this.composition?.input === input) {
          interrupted = true;
          const redraw = this.renderAfterComposition;
          this.interruptComposition();
          if (redraw) this.render();
        }
        this.lastLabelSessionKey = null;
      });
      return [input, error];
    }

    buildInspectorCard(blockId) {
      const info = findRowInfo(this.draftState, blockId);
      if (!info) return null;
      const meta = blocksApi.getBlock(blockId);
      if (!meta) return null;
      const names = blocksApi.resolveItemNames(info.item, this.message);

      const card = this.document.createElement("section");
      card.className = "bt-builder-inspector";
      card.setAttribute("aria-label", names.display);

      const head = this.document.createElement("div");
      head.className = "bt-builder-inspector-head";
      const title = this.document.createElement("strong");
      title.textContent = names.display;
      const pos = this.document.createElement("span");
      pos.className = "bt-builder-inspector-pos";
      pos.textContent = `${info.zone === "main" ? this.message("popupZoneMain") : this.message("popupZoneDrawer")} #${info.index + 1}`;
      head.append(title, pos);
      card.append(head);

      if (!meta.configurable) {
        const fixedNote = this.document.createElement("p");
        fixedNote.className = "bt-builder-inspector-hint";
        fixedNote.textContent = this.message("popupCompositeFixedHint");
        card.append(fixedNote);
      } else {
        // 名称
        const nameRow = this.document.createElement("div");
        nameRow.className = "bt-builder-inspector-field";
        const labelHead = this.document.createElement("div");
        labelHead.className = "bt-builder-inspector-label-row";
        const lbl = this.document.createElement("label");
        lbl.textContent = this.message("popupDisplayNameLabel");
        const [input, err] = this.buildLabelInput(info.item, names, false);
        lbl.htmlFor = input.id;
        const resetLink = this.document.createElement("button");
        resetLink.type = "button";
        resetLink.className = "bt-builder-text-link";
        resetLink.textContent = this.message("popupUseOriginalName");
        resetLink.disabled = !info.item.label && !info.item.short && !this.pendingInvalidInputs.has(blockId);
        resetLink.addEventListener("click", () => this.resetItemNameToOriginal(blockId));
        labelHead.append(lbl, resetLink);
        nameRow.append(labelHead, input, err);
        card.append(nameRow);

        // 首选宽度
        const sizeRow = this.document.createElement("div");
        sizeRow.className = "bt-builder-inspector-inline";
        const sizeLbl = this.document.createElement("span");
        sizeLbl.textContent = this.message("popupPreferredSize");
        const sizeGroup = this.document.createElement("div");
        sizeGroup.className = "bt-builder-seg-group";
        for (const size of meta.allowedSizes) {
          const btn = this.document.createElement("button");
          btn.type = "button";
          btn.className = "bt-builder-seg-btn";
          btn.setAttribute("aria-pressed", String(info.item.size === size));
          btn.textContent = this.message(SIZE_LABELS[size]);
          btn.addEventListener("click", () => this.updateItemSize(blockId, size));
          sizeGroup.append(btn);
        }
        sizeRow.append(sizeLbl, sizeGroup);
        card.append(sizeRow);

        const actualHint = this.document.createElement("p");
        actualHint.className = "bt-builder-inspector-hint";
        actualHint.textContent = this.actualColsText(info);
        card.append(actualHint);

        // 对齐
        const alignRow = this.document.createElement("div");
        alignRow.className = "bt-builder-inspector-inline";
        const alignLbl = this.document.createElement("span");
        alignLbl.textContent = this.message("popupTextAlign");
        alignRow.append(alignLbl, this.buildAlignGroup(info.item.align, (a) => this.updateItemAlign(blockId, a)));
        card.append(alignRow);
      }

      // 位置
      const zoneRow = this.document.createElement("div");
      zoneRow.className = "bt-builder-inspector-inline";
      const zoneLbl = this.document.createElement("span");
      zoneLbl.textContent = this.message("popupZoneLabel");
      const zoneGroup = this.document.createElement("div");
      zoneGroup.className = "bt-builder-seg-group";
      for (const zoneKey of ["main", "drawer"]) {
        const btn = this.document.createElement("button");
        btn.type = "button";
        btn.className = "bt-builder-seg-btn";
        btn.setAttribute("aria-pressed", String(info.zone === zoneKey));
        btn.textContent = this.message(zoneKey === "main" ? "popupZoneMain" : "popupZoneDrawer");
        btn.addEventListener("click", () => this.switchZone(blockId, zoneKey));
        zoneGroup.append(btn);
      }
      zoneRow.append(zoneLbl, zoneGroup);
      card.append(zoneRow);
      return card;
    }

    buildSimpleRow(item, zoneName, index, total) {
      const meta = blocksApi.getBlock(item.id);
      const names = blocksApi.resolveItemNames(item, this.message);
      const selected = this.selectedBlockId === item.id;
      const wrap = this.document.createElement("div");
      wrap.className = `bt-builder-simple-row-wrap${selected ? " is-selected" : ""}`;
      wrap.dataset.editorRow = item.id;

      const row = this.document.createElement("div");
      row.className = "bt-builder-simple-row";
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.setAttribute("aria-selected", String(selected));
      const select = () => this.selectBlockInPlace(item.id);
      row.addEventListener("click", (event) => {
        if (event.target.closest("button, select, input")) return;
        select();
      });
      row.addEventListener("keydown", (event) => {
        if (event.target !== row) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select();
        }
      });

      const idx = this.document.createElement("span");
      idx.className = "bt-builder-idx";
      idx.textContent = String(index + 1).padStart(2, "0");

      const nameCol = this.document.createElement("span");
      nameCol.className = "bt-builder-name-col";
      nameCol.dataset.nameFor = item.id;
      const mainName = this.document.createElement("strong");
      mainName.textContent = names.display;
      nameCol.append(mainName);
      if (names.display !== names.original) {
        const orig = this.document.createElement("small");
        orig.textContent = names.original;
        nameCol.append(orig);
      }

      const sizeCol = this.document.createElement("span");
      sizeCol.className = "bt-builder-size-meter";
      const meter = this.document.createElement("span");
      meter.className = "bt-builder-meter-track";
      const bar = this.document.createElement("i");
      bar.dataset.size = item.size || "m";
      meter.append(bar);
      const sizeText = this.document.createElement("span");
      sizeText.textContent = this.message(SIZE_LABELS[item.size || "m"]);
      sizeCol.append(meter, sizeText);

      const zoneSelect = this.document.createElement("select");
      zoneSelect.className = "bt-builder-zone-select";
      zoneSelect.setAttribute("aria-label", `${names.display} ${this.message("popupZoneLabel")}`);
      for (const zk of ["main", "drawer"]) {
        const opt = this.document.createElement("option");
        opt.value = zk;
        opt.textContent = this.message(zk === "main" ? "popupZoneMain" : "popupZoneDrawer");
        zoneSelect.append(opt);
      }
      zoneSelect.value = zoneName;
      zoneSelect.addEventListener("change", () => this.switchZone(item.id, zoneSelect.value));

      const actions = this.document.createElement("span");
      actions.className = "bt-builder-row-actions";
      const up = this.document.createElement("button");
      up.type = "button";
      up.className = "bt-builder-icon-btn";
      up.disabled = index === 0;
      up.setAttribute("aria-label", `${this.message("moveUp")} ${names.display}`);
      up.append(createIcon("arrowUp", this.document));
      up.addEventListener("click", () => this.moveItem(zoneName, index, -1));

      const down = this.document.createElement("button");
      down.type = "button";
      down.className = "bt-builder-icon-btn";
      down.disabled = index === total - 1;
      down.setAttribute("aria-label", `${this.message("moveDown")} ${names.display}`);
      down.append(createIcon("arrowDown", this.document));
      down.addEventListener("click", () => this.moveItem(zoneName, index, 1));

      const remove = this.document.createElement("button");
      remove.type = "button";
      remove.className = "bt-builder-icon-btn is-danger";
      remove.setAttribute("aria-label", `${this.message("popupRemoveBlock")} ${names.display}`);
      remove.append(createIcon("close", this.document));
      remove.addEventListener("click", () => this.removeItem(item.id));
      actions.append(up, down, remove);

      row.append(idx, nameCol, sizeCol, zoneSelect, actions);
      wrap.append(row);

      // 单列和预览收起时都在行内编辑，折叠预览不能把错误字段一起隐藏。
      if (selected && (this.layoutTier === "narrow" || this.previewFolded)) {
        const inlineInspector = this.buildInspectorCard(item.id);
        if (inlineInspector) {
          inlineInspector.classList.add("is-inline");
          wrap.append(inlineInspector);
        }
      }
      void meta;
      return wrap;
    }

    buildTableZone(zoneName, items) {
      const table = this.document.createElement("div");
      table.className = "bt-builder-table";
      const header = this.document.createElement("div");
      header.className = "bt-builder-table-head";
      for (const key of [
        "popupColName",
        "popupDisplayNameLabel",
        "popupPreferredSize",
        "popupColAlign",
        "popupZoneLabel",
        "popupColSortRemove",
      ]) {
        const th = this.document.createElement("span");
        th.textContent = this.message(key);
        header.append(th);
      }
      table.append(header);

      items.forEach((item, index) => {
        const meta = blocksApi.getBlock(item.id);
        const names = blocksApi.resolveItemNames(item, this.message);
        const selected = this.selectedBlockId === item.id;
        const row = this.document.createElement("div");
        row.className = `bt-builder-table-row${selected ? " is-selected" : ""}`;
        row.dataset.editorRow = item.id;
        row.tabIndex = -1;
        row.addEventListener("focusin", () => this.selectBlockInPlace(item.id));
        row.addEventListener("click", (event) => {
          if (event.target.closest("button, input, select")) return;
          this.selectBlockInPlace(item.id);
        });

        // 1. 序号+名称
        const nameCell = this.document.createElement("span");
        nameCell.className = "bt-builder-table-name";
        const idx = this.document.createElement("span");
        idx.className = "bt-builder-idx";
        idx.textContent = String(index + 1).padStart(2, "0");
        const title = this.document.createElement("strong");
        title.textContent = names.original;
        nameCell.append(idx, title);

        // 2. 显示名输入框
        const labelCell = this.document.createElement("span");
        labelCell.className = "bt-builder-table-input-cell";
        if (!meta.configurable) {
          const fixed = this.document.createElement("span");
          fixed.className = "bt-builder-fixed-tag";
          fixed.append(createIcon("lock", this.document), this.document.createTextNode(this.message("popupFixedStyle")));
          labelCell.append(fixed);
        } else {
          labelCell.append(...this.buildLabelInput(item, names, true));
        }

        // 3. 首选宽度
        const sizeCell = this.document.createElement("span");
        if (!meta.configurable) {
          const tag = this.document.createElement("span");
          tag.className = "bt-builder-fixed-tag";
          tag.textContent = this.message("popupFullRowFixed");
          sizeCell.append(tag);
        } else {
          const group = this.document.createElement("div");
          group.className = "bt-builder-seg-group";
          for (const sz of meta.allowedSizes) {
            const btn = this.document.createElement("button");
            btn.type = "button";
            btn.className = "bt-builder-seg-btn";
            btn.setAttribute("aria-pressed", String(item.size === sz));
            btn.textContent = this.message(SIZE_LABELS[sz]);
            btn.addEventListener("click", () => this.updateItemSize(item.id, sz));
            group.append(btn);
          }
          sizeCell.append(group);
        }

        // 4. 对齐
        const alignCell = this.document.createElement("span");
        if (!meta.configurable) {
          const tag = this.document.createElement("span");
          tag.className = "bt-builder-fixed-tag";
          tag.textContent = this.message("popupFixed");
          alignCell.append(tag);
        } else {
          alignCell.append(this.buildAlignGroup(item.align, (a) => this.updateItemAlign(item.id, a), `${names.original} `));
        }

        // 5. 位置
        const zoneCell = this.document.createElement("span");
        const zoneGroup = this.document.createElement("div");
        zoneGroup.className = "bt-builder-seg-group";
        for (const zk of ["main", "drawer"]) {
          const btn = this.document.createElement("button");
          btn.type = "button";
          btn.className = "bt-builder-seg-btn";
          btn.setAttribute("aria-pressed", String(zoneName === zk));
          btn.textContent = this.message(zk === "main" ? "popupZoneMain" : "popupZoneDrawer");
          btn.addEventListener("click", () => this.switchZone(item.id, zk));
          zoneGroup.append(btn);
        }
        zoneCell.append(zoneGroup);

        // 6. 排序与移除
        const actCell = this.document.createElement("span");
        actCell.className = "bt-builder-row-actions";
        const up = this.document.createElement("button");
        up.type = "button";
        up.className = "bt-builder-icon-btn";
        up.disabled = index === 0;
        up.setAttribute("aria-label", `${this.message("moveUp")} ${names.display}`);
        up.append(createIcon("arrowUp", this.document));
        up.addEventListener("click", () => this.moveItem(zoneName, index, -1));
        const down = this.document.createElement("button");
        down.type = "button";
        down.className = "bt-builder-icon-btn";
        down.disabled = index === items.length - 1;
        down.setAttribute("aria-label", `${this.message("moveDown")} ${names.display}`);
        down.append(createIcon("arrowDown", this.document));
        down.addEventListener("click", () => this.moveItem(zoneName, index, 1));
        const rm = this.document.createElement("button");
        rm.type = "button";
        rm.className = "bt-builder-icon-btn is-danger";
        rm.setAttribute("aria-label", `${this.message("popupRemoveBlock")} ${names.display}`);
        rm.append(createIcon("close", this.document));
        rm.addEventListener("click", () => this.removeItem(item.id));
        actCell.append(up, down, rm);

        row.append(nameCell, labelCell, sizeCell, alignCell, zoneCell, actCell);
        table.append(row);
      });
      return table;
    }

    buildDiagnosticCards() {
      const cards = [];
      if (this.draftState.mismatchWithPinnedIds) {
        const card = this.document.createElement("div");
        card.className = "bt-builder-diag-card is-neutral";
        const title = this.document.createElement("strong");
        title.append(createIcon("swap", this.document), this.document.createTextNode(this.message("popupMismatchTitle")));
        const desc = this.document.createElement("p");
        desc.textContent = this.message("popupMismatchDesc");
        const actions = this.document.createElement("div");
        actions.className = "bt-builder-diag-actions";
        const keepLayout = this.document.createElement("button");
        keepLayout.type = "button";
        keepLayout.className = "bt-builder-btn";
        keepLayout.textContent = this.message("popupAdoptCurrentLayout");
        keepLayout.addEventListener("click", () => {
          this.commitMutation(() => {});
        });
        const rebuild = this.document.createElement("button");
        rebuild.type = "button";
        rebuild.className = "bt-builder-btn";
        rebuild.textContent = this.message("popupRebuildFromPinned");
        rebuild.addEventListener("click", () => {
          const pinned = this.savedPopupSnapshot?.pinnedIds || [];
          this.commitMutation(() => {
            const rebuilt = blocksApi.buildLegacyDerivedState(pinned);
            this.replaceLayout({ ...rebuilt, preset: "custom", isLegacyDerived: false });
          });
        });
        actions.append(keepLayout, rebuild);
        card.append(title, desc, actions);
        cards.push(card);
      }

      if (this.draftState.isCorrupt) {
        const card = this.document.createElement("div");
        card.className = "bt-builder-diag-card is-warning";
        card.setAttribute("role", "alert");
        const title = this.document.createElement("strong");
        title.append(createIcon("info", this.document), this.document.createTextNode(this.message("popupCorruptTitle")));
        const desc = this.document.createElement("p");
        desc.textContent = this.message("popupCorruptDesc");
        const actions = this.document.createElement("div");
        actions.className = "bt-builder-diag-actions";
        const viewBtn = this.document.createElement("button");
        viewBtn.type = "button";
        viewBtn.className = "bt-builder-btn";
        viewBtn.textContent = this.message("popupViewErrorFields");
        const details = this.document.createElement("pre");
        details.className = "bt-builder-diag-pre";
        details.hidden = true;
        details.textContent = this.draftState.corruptErrors.join("\n");
        viewBtn.addEventListener("click", () => {
          details.hidden = !details.hidden;
        });
        const recovery = this.document.createElement("button");
        recovery.type = "button";
        recovery.className = "bt-builder-btn";
        recovery.textContent = this.message("popupOpenRecovery");
        recovery.addEventListener("click", () => this.onNavigateSection("backupAbout"));
        actions.append(viewBtn, recovery);
        card.append(title, desc, actions, details);
        cards.push(card);
      }

      if (this.externalErrorBanner?.type === "quota") {
        const card = this.document.createElement("div");
        card.className = "bt-builder-diag-card is-warning";
        card.setAttribute("role", "alert");
        const title = this.document.createElement("strong");
        title.append(createIcon("warning", this.document), this.document.createTextNode(this.message("popupSyncQuotaExceededTitle")));
        const desc = this.document.createElement("p");
        desc.textContent = [this.externalErrorBanner.message, this.message("catalogQuota")].filter(
          Boolean,
        ).join(" ");
        const actions = this.document.createElement("div");
        actions.className = "bt-builder-diag-actions";
        const checkBtn = this.document.createElement("button");
        checkBtn.type = "button";
        checkBtn.className = "bt-builder-btn";
        checkBtn.textContent = this.message("popupCheckDisplayNames");
        checkBtn.addEventListener("click", () => {
          const custom = [...this.draftState.main, ...this.draftState.drawer].find((x) => x.label);
          if (custom) {
            this.selectedBlockId = custom.id;
            this.render();
          }
        });
        const syncBtn = this.document.createElement("button");
        syncBtn.type = "button";
        syncBtn.className = "bt-builder-btn";
        syncBtn.textContent = this.message("popupOpenSyncSettings");
        syncBtn.addEventListener("click", () => this.onNavigateSection("general"));
        actions.append(checkBtn, syncBtn);
        card.append(title, desc, actions);
        cards.push(card);
      }

      if (this.externalErrorBanner?.type === "conflict") {
        const card = this.document.createElement("div");
        card.className = "bt-builder-diag-card is-warning";
        card.setAttribute("role", "alert");
        const title = this.document.createElement("strong");
        title.append(createIcon("info", this.document), this.document.createTextNode(this.message("popupConflictTitle")));
        const desc = this.document.createElement("p");
        desc.textContent = this.message("popupConflictDesc");
        const actions = this.document.createElement("div");
        actions.className = "bt-builder-diag-actions";
        const viewBtn = this.document.createElement("button");
        viewBtn.type = "button";
        viewBtn.className = "bt-builder-btn";
        viewBtn.textContent = this.message("popupViewChanges");
        const detail = this.document.createElement("pre");
        detail.className = "bt-builder-diag-pre";
        detail.hidden = true;
        detail.textContent = [...(this.externalErrorBanner.paths || []),
          ...(this.externalErrorBanner.summaries || [])].join("\n");
        viewBtn.addEventListener("click", () => {
          detail.hidden = !detail.hidden;
        });
        const reloadBtn = this.document.createElement("button");
        reloadBtn.type = "button";
        reloadBtn.className = "bt-builder-btn";
        reloadBtn.textContent = this.message("popupReloadSettings");
        reloadBtn.addEventListener("click", () => this.onReloadFromStorage());
        actions.append(viewBtn, reloadBtn);
        card.append(title, desc, actions, detail);
        cards.push(card);
      }
      return cards;
    }

    buildLibraryCard() {
      const available = this.draftState.libraryIds.filter((id) =>
        !id.startsWith("tool:") || globalThis.BrowserToolboxToolRegistry.isActive(id.slice(5))
      );
      const card = this.document.createElement("section");
      card.className = "bt-builder-card bt-builder-library";
      const head = this.document.createElement("div");
      head.className = "bt-builder-card-head";
      const left = this.document.createElement("div");
      left.className = "bt-builder-card-title";
      const title = this.document.createElement("strong");
      title.textContent = this.message("popupLibraryTitle");
      const count = this.document.createElement("span");
      count.className = "bt-builder-count";
      count.textContent = String(available.length);
      left.append(title, count);
      const hint = this.document.createElement("span");
      hint.className = "bt-builder-hint";
      hint.textContent = this.message("popupLibraryAddHint");
      head.append(left, hint);
      card.append(head);

      if (available.length === 0) {
        const empty = this.document.createElement("p");
        empty.className = "bt-builder-empty";
        empty.textContent = this.message("popupLibraryEmpty");
        card.append(empty);
        return card;
      }

      const toolIds = [];
      const otherIds = [];
      for (const id of available) {
        const meta = blocksApi.getBlock(id);
        if (meta?.kind === "tool") toolIds.push(id);
        else otherIds.push(id);
      }

      const renderGroup = (labelKey, ids) => {
        if (ids.length === 0) return;
        const row = this.document.createElement("div");
        row.className = "bt-builder-lib-row";
        const lbl = this.document.createElement("span");
        lbl.className = "bt-builder-lib-label";
        lbl.textContent = this.message(labelKey);
        const chips = this.document.createElement("div");
        chips.className = "bt-builder-lib-chips";
        for (const id of ids) {
          const meta = blocksApi.getBlock(id);
          const name = this.message(meta.titleKey);
          const chip = this.document.createElement("span");
          chip.className = "bt-builder-lib-chip";
          const addMain = this.document.createElement("button");
          addMain.type = "button";
          addMain.dataset.libraryId = id;
          addMain.className = "bt-builder-chip-add";
          addMain.append(createIcon("plus", this.document), this.document.createTextNode(name));
          addMain.addEventListener("click", () => this.addItem(id, "main"));

          const menuBtn = this.document.createElement("button");
          menuBtn.type = "button";
          menuBtn.className = "bt-builder-chip-menu";
          menuBtn.setAttribute("aria-label", `${name} ${this.message("popupAddToDrawer")}`);
          menuBtn.setAttribute("aria-expanded", String(this.openAddMenuId === id));
          menuBtn.append(createIcon("chevron", this.document));
          menuBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            this.openAddMenuId = this.openAddMenuId === id ? null : id;
            this.render();
          });
          chip.append(addMain, menuBtn);

          if (this.openAddMenuId === id) {
            const pop = this.document.createElement("div");
            pop.className = "bt-builder-chip-popover";
            const toMain = this.document.createElement("button");
            toMain.type = "button";
            toMain.textContent = this.message("popupAddToMain");
            toMain.addEventListener("click", () => this.addItem(id, "main"));
            const toDrawer = this.document.createElement("button");
            toDrawer.type = "button";
            toDrawer.textContent = this.message("popupAddToDrawer");
            toDrawer.addEventListener("click", () => this.addItem(id, "drawer"));
            pop.append(toMain, toDrawer);
            chip.append(pop);
          }
          chips.append(chip);
        }
        row.append(lbl, chips);
        card.append(row);
      };

      renderGroup("popupLibraryTools", toolIds);
      renderGroup("popupLibraryOthers", otherIds);
      return card;
    }

    drawerSummary() {
      if (!this.draftState.drawer.length) return this.message("popupDrawerEmpty");
      return this.draftState.drawer.slice(0, 4)
        .map((item) => blocksApi.resolveItemNames(item, this.message).display)
        .join(" · ");
    }

    captureFocus() {
      const active = this.document.activeElement;
      if (!active || !this.container.contains(active)) return null;
      const labelId = active.dataset.labelBlockId;
      if (labelId) {
        const { selectionStart, selectionEnd, selectionDirection } = active;
        return () => {
          const input = this.container.querySelector(`input[data-label-block-id="${labelId}"]`);
          if (!input) return;
          input.focus({ preventScroll: true });
          input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
        };
      }
      const owner = active.closest(".bt-builder-inspector, [data-editor-row], .bt-builder-unify");
      const controls = "button, select, .bt-builder-simple-row";
      const index = owner ? [...owner.querySelectorAll(controls)].indexOf(active) : -1;
      const { builderAction, preset, blockId, libraryId } = active.dataset;
      return () => {
        let target;
        if (owner) {
          const selector = owner.dataset.editorRow
            ? `[data-editor-row="${owner.dataset.editorRow}"]`
            : owner.matches(".bt-builder-inspector") ? ".bt-builder-inspector" : ".bt-builder-unify";
          const group = this.container.querySelector(selector);
          target = index < 0 ? group : group?.querySelectorAll(controls)[index];
        } else if (builderAction) {
          target = this.container.querySelector(`[data-builder-action="${builderAction}"]`);
        } else if (preset) {
          target = this.container.querySelector(`[data-preset="${preset}"]`);
        } else if (blockId) {
          target = this.container.querySelector(`button[data-block-id="${blockId}"]`);
        } else if (libraryId) {
          target = this.container.querySelector(`[data-library-id="${libraryId}"]`);
        } else if (active.id) {
          target = this.document.getElementById(active.id);
        }
        if (target && this.container.contains(target) && !target.disabled && !target.closest("[hidden]")) {
          target.focus({ preventScroll: true });
        }
      };
    }

    render({ restoreFocus = true } = {}) {
      if (!this.container || this.destroyed) return;
      if (this.composition && this.container.contains(this.composition.input)) {
        // 移走输入框会终止系统候选窗。等组合结束再重建结构，期间只更新响应式样式。
        this.renderAfterComposition = true;
        const root = this.container.querySelector(".bt-builder-root");
        if (root) root.className = `bt-builder-root is-tier-${this.layoutTier} is-mode-${this.viewMode}`;
        return;
      }
      this.interruptComposition();
      const doc = this.document;
      const restore = restoreFocus && this.captureFocus();

      const root = doc.createElement("div");
      root.className = `bt-builder-root is-tier-${this.layoutTier} is-mode-${this.viewMode}`;

      // 1. 预设与操作工具栏
      const toolbar = doc.createElement("div");
      toolbar.className = "bt-builder-toolbar";
      const presetsWrap = doc.createElement("div");
      presetsWrap.className = "bt-builder-presets";

      if (this.layoutTier === "narrow") {
        const currentLabel = blocksApi.PRESET_LABELS[this.draftState.preset]
          ? this.message(blocksApi.PRESET_LABELS[this.draftState.preset].labelKey)
          : this.message("popupCustomLayoutLabel");
        const cur = doc.createElement("span");
        cur.className = "bt-builder-narrow-preset-name";
        cur.textContent = currentLabel;
        const pickBtn = doc.createElement("button");
        pickBtn.type = "button";
        pickBtn.className = "bt-builder-btn";
        pickBtn.append(createIcon("grid", doc), doc.createTextNode(this.message("popupChoosePreset")));
        pickBtn.setAttribute("aria-expanded", String(this.presetMenuOpen));
        pickBtn.addEventListener("click", () => {
          this.presetMenuOpen = !this.presetMenuOpen;
          this.render();
        });
        presetsWrap.append(cur, pickBtn);
        if (this.presetMenuOpen) {
          const menu = doc.createElement("div");
          menu.className = "bt-builder-preset-menu";
          for (const presetId of blocksApi.SPEC.PRESET_IDS) {
            const b = doc.createElement("button");
            b.type = "button";
            b.dataset.preset = presetId;
            b.textContent = this.message(blocksApi.PRESET_LABELS[presetId].labelKey);
            b.setAttribute("aria-pressed", String(this.draftState.preset === presetId && !this.draftState.isModified));
            b.addEventListener("click", () => this.selectPreset(presetId));
            menu.append(b);
          }
          presetsWrap.append(menu);
        }
      } else {
        for (const presetId of blocksApi.SPEC.PRESET_IDS) {
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = "bt-builder-preset-btn";
          btn.dataset.preset = presetId;
          const isActive = this.draftState.preset === presetId && !this.draftState.isLegacyDerived;
          btn.setAttribute("aria-pressed", String(isActive));
          if (isActive) btn.append(createIcon("check", doc));
          btn.append(doc.createTextNode(this.message(blocksApi.PRESET_LABELS[presetId].labelKey)));
          btn.addEventListener("click", () => this.selectPreset(presetId));
          presetsWrap.append(btn);
        }
      }

      const ops = doc.createElement("div");
      ops.className = "bt-builder-ops";
      const undoBtn = doc.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "bt-builder-btn";
      undoBtn.dataset.builderAction = "undo";
      undoBtn.disabled = this.undoStack.length === 0;
      undoBtn.append(createIcon("undo", doc), doc.createTextNode(this.message("popupUndo")));
      undoBtn.addEventListener("click", () => this.undo());

      const restoreSavedBtn = doc.createElement("button");
      restoreSavedBtn.type = "button";
      restoreSavedBtn.className = "bt-builder-btn";
      restoreSavedBtn.dataset.builderAction = "restoreSaved";
      restoreSavedBtn.disabled = !this.hasUnsavedChanges();
      restoreSavedBtn.textContent = this.message("popupRestoreSaved");
      restoreSavedBtn.addEventListener("click", () => this.restoreLastSaved());

      const restoreDefaultBtn = doc.createElement("button");
      restoreDefaultBtn.type = "button";
      restoreDefaultBtn.className = "bt-builder-btn";
      restoreDefaultBtn.dataset.builderAction = "restoreDefault";
      restoreDefaultBtn.append(createIcon("restore", doc), doc.createTextNode(this.message("popupRestoreDefault")));
      restoreDefaultBtn.addEventListener("click", () => this.restoreDefaultLayout());

      ops.append(undoBtn, restoreSavedBtn, restoreDefaultBtn);
      toolbar.append(presetsWrap, ops);
      root.append(toolbar);

      // 2. 基于预设修改状态条
      const modBanner = doc.createElement("div");
      modBanner.className = "bt-builder-modified-banner";
      this.renderModifiedBannerInto(modBanner);
      root.append(modBanner);

      // 3. 诊断/异常卡片
      const diags = this.buildDiagnosticCards();
      for (const card of diags) root.append(card);

      // 4. 主体双栏/单栏工作区
      const workspace = doc.createElement("div");
      workspace.className = "bt-builder-workspace";

      // 折叠预览条（仅在 compact / narrow 时置于顶部）
      const previewAside = doc.createElement("aside");
      previewAside.className = "bt-builder-preview-pane";
      const isFoldable = this.layoutTier === "compact" || this.layoutTier === "narrow";

      if (isFoldable && this.previewFolded) {
        const foldBar = doc.createElement("button");
        foldBar.type = "button";
        foldBar.dataset.builderAction = "foldPreview";
        foldBar.className = "bt-builder-preview-foldbar";
        foldBar.setAttribute("aria-expanded", "false");
        const left = doc.createElement("span");
        left.className = "bt-builder-foldbar-left";
        left.append(createIcon("info", doc), doc.createTextNode(`${this.message("popupLivePreview")} · ${this.message("popupPreviewCollapsed")}`));
        const right = doc.createElement("span");
        right.className = "bt-builder-foldbar-right";
        right.append(doc.createTextNode(this.message("toolExpand")), createIcon("chevron", doc));
        foldBar.append(left, right);
        foldBar.addEventListener("click", () => {
          this.foldOnNarrowScreen = false;
          this.previewFolded = false;
          this.render();
        });
        previewAside.append(foldBar);
      } else {
        const previewHead = doc.createElement("div");
        previewHead.className = "bt-builder-preview-head";
        const pTitle = doc.createElement("span");
        pTitle.className = "bt-builder-preview-title";
        pTitle.textContent = `${this.message("popupLivePreview")}  1:1`;
        const pActions = doc.createElement("div");
        pActions.className = "bt-builder-preview-actions";
        if (this.draftState.drawer.length > 0) {
          const toggleDrawer = doc.createElement("button");
          toggleDrawer.type = "button";
          toggleDrawer.dataset.builderAction = "previewDrawer";
          toggleDrawer.className = "bt-builder-btn bt-builder-btn-sm";
          toggleDrawer.textContent = this.message(this.previewDrawerOpen ? "popupCollapseDrawer" : "popupExpandDrawer");
          toggleDrawer.addEventListener("click", () => {
            this.previewDrawerOpen = !this.previewDrawerOpen;
            this.render();
          });
          pActions.append(toggleDrawer);
        }
        if (isFoldable) {
          const foldBtn = doc.createElement("button");
          foldBtn.type = "button";
          foldBtn.dataset.builderAction = "foldPreview";
          foldBtn.className = "bt-builder-text-link";
          foldBtn.textContent = this.message("toolCollapse");
          foldBtn.addEventListener("click", () => {
            this.foldOnNarrowScreen = true;
            this.previewFolded = true;
            this.render();
          });
          pActions.append(foldBtn);
        }
        previewHead.append(pTitle, pActions);
        previewAside.append(previewHead);

        const previewMount = doc.createElement("div");
        previewMount.className = "bt-builder-preview-mount";
        this.renderPreviewInto(previewMount);
        previewAside.append(previewMount);

        const locateNote = doc.createElement("p");
        locateNote.className = "bt-builder-locate-note";
        locateNote.setAttribute("role", "status");
        locateNote.setAttribute("aria-live", "polite");
        locateNote.append(
          createIcon("info", doc),
          doc.createTextNode(this.statusAnnouncement || this.message("popupPreviewClickHint")),
        );
        previewAside.append(locateNote);

        // 桌面简洁列表：在预览下方显示选中项属性面板
        if (this.viewMode === "simple" && this.layoutTier !== "narrow" && this.selectedBlockId) {
          const inspector = this.buildInspectorCard(this.selectedBlockId);
          if (inspector) previewAside.append(inspector);
        }

        const changesCard = doc.createElement("div");
        changesCard.className = "bt-builder-changes-card";
        this.renderChangesInto(changesCard);
        previewAside.append(changesCard);

        const quotaCard = doc.createElement("div");
        quotaCard.className = "bt-builder-quota-card";
        this.renderQuotaInto(quotaCard);
        previewAside.append(quotaCard);
      }

      // 编辑列
      const editorCol = doc.createElement("div");
      editorCol.className = "bt-builder-editor-col";

      // 主屏卡片
      const mainCard = doc.createElement("section");
      mainCard.className = "bt-builder-card";
      const mainHead = doc.createElement("div");
      mainHead.className = "bt-builder-card-head";
      const mainTitle = doc.createElement("div");
      mainTitle.className = "bt-builder-card-title";
      const mt = doc.createElement("strong");
      mt.textContent = this.message("popupZoneMain");
      const mc = doc.createElement("span");
      mc.className = "bt-builder-count";
      mc.textContent = String(this.draftState.main.length);
      const mr = doc.createElement("span");
      mr.className = "bt-builder-hint";
      mr.textContent = this.message("popupRowCount")
        .replace("{count}", String(blocksApi.layoutRows(this.draftState.main).length));
      mainTitle.append(mt, mc, mr);

      const unify = doc.createElement("div");
      unify.className = "bt-builder-unify";
      const uLbl = doc.createElement("span");
      uLbl.textContent = this.message("popupUnifyAlign");
      unify.append(uLbl, this.buildAlignGroup(null, (a) => this.unifyAlign(a), `${this.message("popupUnifyAlign")} `));
      mainHead.append(mainTitle, unify);
      mainCard.append(mainHead);

      if (this.draftState.main.length === 0) {
        const empty = doc.createElement("p");
        empty.className = "bt-builder-empty";
        empty.textContent = this.message("popupMainEmptyHint");
        mainCard.append(empty);
      } else if (this.viewMode === "table") {
        mainCard.append(this.buildTableZone("main", this.draftState.main));
      } else {
        const subHead = doc.createElement("div");
        subHead.className = "bt-builder-simple-head";
        for (const k of ["", "popupDisplayNameLabel", "popupPreferredSize", "popupZoneLabel", "popupColSortRemove"]) {
          const s = doc.createElement("span");
          s.textContent = k ? this.message(k) : "";
          subHead.append(s);
        }
        mainCard.append(subHead);
        const list = doc.createElement("div");
        list.className = "bt-builder-simple-list";
        this.draftState.main.forEach((item, index) => {
          list.append(this.buildSimpleRow(item, "main", index, this.draftState.main.length));
        });
        mainCard.append(list);
      }
      editorCol.append(mainCard);

      // 抽屉卡片
      const drawerCard = doc.createElement("section");
      drawerCard.className = "bt-builder-card";
      const drawerExpanded = this.viewMode === "table" ? this.tableDrawerOpen : this.drawerSectionOpen;
      const drawerHead = doc.createElement("div");
      drawerHead.className = "bt-builder-card-head";
      const drawerTitle = doc.createElement("div");
      drawerTitle.className = "bt-builder-card-title";
      const dt = doc.createElement("strong");
      dt.textContent = this.message("popupZoneDrawer");
      const dc = doc.createElement("span");
      dc.className = "bt-builder-count";
      dc.textContent = String(this.draftState.drawer.length);
      const dSummary = doc.createElement("span");
      dSummary.className = "bt-builder-hint bt-builder-drawer-summary";
      dSummary.textContent = this.drawerSummary();
      drawerTitle.append(dt, dc, dSummary);

      const dToggle = doc.createElement("button");
      dToggle.type = "button";
      dToggle.dataset.builderAction = "editDrawer";
      dToggle.className = "bt-builder-text-link";
      dToggle.setAttribute("aria-expanded", String(drawerExpanded));
      dToggle.append(
        doc.createTextNode(this.message(drawerExpanded ? "popupCollapseDrawer" : "popupExpandEdit")),
        createIcon(drawerExpanded ? "chevronUp" : "chevron", doc),
      );
      dToggle.addEventListener("click", () => {
        if (this.viewMode === "table") this.tableDrawerOpen = !this.tableDrawerOpen;
        else this.drawerSectionOpen = !this.drawerSectionOpen;
        this.render();
      });
      drawerHead.append(drawerTitle, dToggle);
      drawerCard.append(drawerHead);

      if (drawerExpanded && this.draftState.drawer.length > 0) {
        if (this.viewMode === "table") {
          drawerCard.append(this.buildTableZone("drawer", this.draftState.drawer));
        } else {
          const list = doc.createElement("div");
          list.className = "bt-builder-simple-list";
          this.draftState.drawer.forEach((item, index) => {
            list.append(this.buildSimpleRow(item, "drawer", index, this.draftState.drawer.length));
          });
          drawerCard.append(list);
        }
      }
      editorCol.append(drawerCard);

      // 未装配库
      editorCol.append(this.buildLibraryCard());

      const footHint = doc.createElement("p");
      footHint.className = "bt-builder-footnote";
      footHint.textContent = this.message("popupBuilderFootnote");
      editorCol.append(footHint);

      if (isFoldable) {
        workspace.append(previewAside, editorCol);
      } else {
        workspace.append(editorCol, previewAside);
      }
      root.append(workspace);

      if (this.draftState.isCorrupt) {
        for (const control of root.querySelectorAll("button, input, select")) {
          if (!control.closest(".bt-builder-diag-card")) control.disabled = true;
        }
      }
      this.replacing = true;
      this.container.replaceChildren(root);
      this.replacing = false;
      if (restore) restore();
    }

    destroy() {
      this.destroyed = true;
      this.composition = null;
      this.renderAfterComposition = false;
      this.lastLabelSessionKey = null;
      this.resizeObserver?.disconnect?.();
      this.resizeObserver = null;
    }
  }

  globalThis.BrowserToolboxPopupLayoutBuilder = Object.freeze({
    PopupLayoutBuilder,
    findRowInfo,
    estimateSyncQuota,
  });
})();
