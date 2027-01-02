// SPDX-License-Identifier: GPL-3.0-or-later
// 弹窗与设置页实时预览共用的渲染器：使用同一目录、六列排版和作用域样式，不执行任何存储或业务调用。
(function () {
  const blocksApi = globalThis.BrowserToolboxPopupBlocks;
  const iconsApi = globalThis.BrowserToolboxToolIcons;
  if (!blocksApi) throw new Error("BrowserToolboxPopupBlocks is required.");

  function createIcon(name, doc, className = "") {
    if (iconsApi?.createIcon) {
      return iconsApi.createIcon(name, { documentRef: doc, className });
    }
    const span = doc.createElement("span");
    span.className = className;
    return span;
  }

  function defaultMessage(key) {
    return globalThis.BrowserToolboxI18n?.message?.(key) || key;
  }

  function buildCompositeModules(doc, {
    idPrefix,
    preview,
    message,
    moduleState,
    modulesDisabled,
    onToggleModule,
    onSelect,
    selected,
  }) {
    const items = [
      { key: "mouse", label: message("mouseGestures") },
      { key: "keyboard", label: message("popupModuleKeyboard") },
      { key: "superDrag", label: message("superDrag") },
      { key: "wheel", label: message("wheelRocker") },
    ];
    if (preview) {
      // 预览模式将整个复合块作为单个可选按钮，避免嵌套交互控件。
      const wrap = doc.createElement("button");
      wrap.type = "button";
      wrap.className = "bt-popup-composite";
      wrap.dataset.blockId = "block:modules";
      wrap.setAttribute("aria-pressed", String(Boolean(selected)));
      wrap.setAttribute("aria-label", message("popupBlockModules"));
      const title = doc.createElement("p");
      title.className = "bt-popup-modules-title";
      title.textContent = message("popupModulesTitle");
      const grid = doc.createElement("div");
      grid.className = `bt-popup-modules-grid${modulesDisabled ? " is-disabled" : ""}`;
      for (const item of items) {
        const row = doc.createElement("span");
        row.className = "bt-popup-module-item";
        const label = doc.createElement("span");
        label.textContent = item.label;
        const sw = doc.createElement("span");
        sw.className = "bt-popup-switch";
        const input = doc.createElement("input");
        input.type = "checkbox";
        input.tabIndex = -1;
        input.setAttribute("aria-hidden", "true");
        input.setAttribute("aria-label", item.label);
        input.checked = !modulesDisabled && Boolean(moduleState?.[item.key] !== false);
        input.disabled = Boolean(modulesDisabled);
        const track = doc.createElement("span");
        track.className = "bt-popup-switch-track";
        sw.append(input, track);
        row.append(label, sw);
        grid.append(row);
      }
      wrap.append(title, grid);
      wrap.addEventListener("click", () => onSelect?.("block:modules"));
      return wrap;
    }

    const wrap = doc.createElement("div");
    wrap.className = "bt-popup-composite";
    wrap.dataset.blockId = "block:modules";
    const title = doc.createElement("p");
    title.className = "bt-popup-modules-title";
    title.textContent = message("popupModulesTitle");
    const grid = doc.createElement("div");
    grid.className = `bt-popup-modules-grid${modulesDisabled ? " is-disabled" : ""}`;
    for (const item of items) {
      const row = doc.createElement("label");
      row.className = "bt-popup-module-item";
      const label = doc.createElement("span");
      label.textContent = item.label;
      const sw = doc.createElement("span");
      sw.className = "bt-popup-switch";
      const input = doc.createElement("input");
      input.type = "checkbox";
      input.id = `${idPrefix}module-${item.key}`;
      input.dataset.moduleKey = item.key;
      input.disabled = Boolean(modulesDisabled);
      input.checked = !modulesDisabled && moduleState?.[item.key] !== false;
      input.setAttribute("aria-label", item.label);
      const track = doc.createElement("span");
      track.className = "bt-popup-switch-track";
      input.addEventListener("change", () => {
        if (input.isConnected && !input.disabled) onToggleModule?.(item.key, input.checked);
      });
      sw.append(input, track);
      row.append(label, sw);
      grid.append(row);
    }
    wrap.append(title, grid);
    return wrap;
  }

  function buildCompositeLinkCopy(doc, {
    idPrefix,
    preview,
    message,
    linkCopyState,
    onLinkCopyAction,
    onSelect,
    selected,
  }) {
    const activeFormat = linkCopyState?.format || "markdown";
    const canCopy = !preview && Boolean(linkCopyState?.canCopy);
    const formats = [
      ["url", message("actionLinksFormatUrl")],
      ["title", message("actionLinksFormatTitle")],
      ["markdown", message("actionLinksFormatMarkdown")],
    ];
    if (preview) {
      const wrap = doc.createElement("button");
      wrap.type = "button";
      wrap.className = "bt-popup-composite";
      wrap.dataset.blockId = "block:linkCopy";
      wrap.setAttribute("aria-pressed", String(Boolean(selected)));
      wrap.setAttribute("aria-label", message("popupBlockLinkCopy"));
      const seg = doc.createElement("div");
      seg.className = "bt-popup-link-formats";
      for (const [key, label] of formats) {
        const span = doc.createElement("span");
        span.textContent = label;
        if (key === activeFormat) span.dataset.active = "true";
        seg.append(span);
      }
      const actions = doc.createElement("div");
      actions.className = "bt-popup-link-actions";
      const reset = doc.createElement("span");
      reset.className = "bt-popup-link-reset";
      reset.append(createIcon("restore", doc), doc.createTextNode(message("popupLinkResetShort")));
      const btns = doc.createElement("span");
      btns.className = "bt-popup-link-btns";
      const pv = doc.createElement("span");
      pv.className = "bt-popup-btn-secondary";
      pv.textContent = message("actionLinksPreview");
      const cp = doc.createElement("span");
      cp.className = "bt-popup-btn-primary";
      cp.append(createIcon("copy", doc), doc.createTextNode(message("popupLinkCopyShort")));
      btns.append(pv, cp);
      actions.append(reset, btns);
      wrap.append(seg, actions);
      wrap.addEventListener("click", () => onSelect?.("block:linkCopy"));
      return wrap;
    }

    const wrap = doc.createElement("div");
    wrap.className = "bt-popup-composite";
    wrap.dataset.blockId = "block:linkCopy";
    const seg = doc.createElement("div");
    seg.className = "bt-popup-link-formats";
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", message("actionLinksFormatLabel"));
    for (const [key, label] of formats) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.id = `${idPrefix}link-format-${key}`;
      btn.dataset.linkFormat = key;
      btn.setAttribute("aria-pressed", String(key === activeFormat));
      btn.disabled = linkCopyState?.ready === false;
      btn.textContent = label;
      btn.addEventListener("click", () => {
        if (btn.isConnected && !btn.disabled) onLinkCopyAction?.("format", key);
      });
      seg.append(btn);
    }
    const actions = doc.createElement("div");
    actions.className = "bt-popup-link-actions";
    const reset = doc.createElement("button");
    reset.type = "button";
    reset.id = `${idPrefix}reset-link-prefs`;
    reset.className = "bt-popup-link-reset";
    reset.disabled = linkCopyState?.ready === false ||
      (activeFormat === "markdown" && !linkCopyState?.stripTracking);
    reset.append(createIcon("restore", doc), doc.createTextNode(message("popupLinkResetShort")));
    reset.addEventListener("click", () => {
      if (reset.isConnected && !reset.disabled) onLinkCopyAction?.("reset");
    });
    const btns = doc.createElement("span");
    btns.className = "bt-popup-link-btns";
    const pv = doc.createElement("button");
    pv.type = "button";
    pv.id = `${idPrefix}preview-link`;
    pv.className = "bt-popup-btn-secondary";
    pv.disabled = !canCopy;
    pv.textContent = message("actionLinksPreview");
    pv.addEventListener("click", () => {
      if (pv.isConnected && !pv.disabled) onLinkCopyAction?.("preview");
    });
    const cp = doc.createElement("button");
    cp.type = "button";
    cp.id = `${idPrefix}copy-link`;
    cp.className = "bt-popup-btn-primary";
    cp.disabled = !canCopy;
    cp.append(createIcon("copy", doc), doc.createTextNode(message("popupLinkCopyShort")));
    cp.addEventListener("click", () => {
      if (cp.isConnected && !cp.disabled) onLinkCopyAction?.("copy");
    });
    btns.append(pv, cp);
    actions.append(reset, btns);
    wrap.append(seg, actions);

    if (linkCopyState?.statusText) {
      const status = doc.createElement("p");
      status.id = `${idPrefix}link-status`;
      status.className = `bt-popup-link-status${linkCopyState.statusError ? " is-error" : ""}`;
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      status.textContent = linkCopyState.statusText;
      wrap.append(status);
    }
    return wrap;
  }

  function renderZoneRows(doc, items, {
    zoneName,
    idPrefix,
    preview,
    message,
    selectedBlockId,
    disabledBlocks,
    tabCount,
    moduleState,
    modulesDisabled,
    linkCopyState,
    inlineErrors,
    onSelectBlock,
    onBlockClick,
    onToggleModule,
    onLinkCopyAction,
  }) {
    const zone = doc.createElement("div");
    zone.className = `bt-popup-zone${zoneName === "drawer" ? " is-drawer" : ""}`;
    zone.dataset.zone = zoneName;
    if (zoneName === "drawer") zone.id = `${idPrefix}drawer`;

    if (zoneName === "main" && items.length === 0) {
      const emptyBtn = doc.createElement("button");
      emptyBtn.type = "button";
      emptyBtn.className = "bt-popup-empty-main";
      emptyBtn.dataset.action = "customize";
      emptyBtn.append(
        createIcon("plus", doc),
        doc.createTextNode(message("popupAddCommonActions")),
      );
      if (!preview) {
        emptyBtn.addEventListener("click", () => onBlockClick?.("__customize__", null));
      }
      zone.append(emptyBtn);
      return zone;
    }

    const rows = blocksApi.layoutRows(items);
    for (const rowCells of rows) {
      const row = doc.createElement("div");
      row.className = "bt-popup-row";
      const rowBlockIds = [];
      for (const entry of rowCells) {
        const item = entry.item;
        const meta = blocksApi.getBlock(item.id);
        if (!meta) continue;
        rowBlockIds.push(item.id);
        const cell = doc.createElement("div");
        cell.className = `bt-popup-cell${selectedBlockId === item.id ? " is-selected" : ""}`;
        cell.dataset.blockId = item.id;
        cell.dataset.cols = String(entry.actualCols);
        cell.dataset.requestedCols = String(entry.requestedCols);
        if (meta.configurable) {
          cell.dataset.align = item.align || meta.defaultAlign || "center";
        }

        if (item.id === "block:modules") {
          cell.append(
            buildCompositeModules(doc, {
              idPrefix,
              preview,
              message,
              moduleState,
              modulesDisabled: Boolean(modulesDisabled || disabledBlocks?.[item.id]),
              onToggleModule,
              onSelect: onSelectBlock,
              selected: selectedBlockId === item.id,
            }),
          );
          row.append(cell);
          continue;
        }
        if (item.id === "block:linkCopy") {
          cell.append(
            buildCompositeLinkCopy(doc, {
              idPrefix,
              preview,
              message,
              linkCopyState,
              onLinkCopyAction,
              onSelect: onSelectBlock,
              selected: selectedBlockId === item.id,
            }),
          );
          row.append(cell);
          continue;
        }

        const btn = doc.createElement("button");
        btn.type = "button";
        btn.id = `${idPrefix}block-${item.id.replace(/[^a-z0-9]/gi, "-")}`;
        btn.className = "bt-popup-block-btn";
        btn.dataset.blockId = item.id;
        if (meta.kind === "tool") {
          btn.dataset.toolId = meta.toolId;
          if (globalThis.BrowserToolboxToolRegistry?.STUDIO_IDS.includes(meta.toolId)) {
            btn.classList.add("is-studio-tool");
          }
        }
        if (meta.kind === "page") btn.dataset.pageAction = item.id.slice(5);
        const disabledInfo = disabledBlocks?.[item.id] || null;
        const isDisabled = Boolean(disabledInfo?.disabled);
        if (isDisabled) {
          btn.classList.add("is-disabled");
          if (!preview) btn.disabled = true;
          else btn.setAttribute("aria-disabled", "true");
        }
        if (preview) {
          btn.setAttribute("aria-pressed", String(selectedBlockId === item.id));
        }

        const names = blocksApi.resolveItemNames(item, message);
        const tooltipParts = [names.display];
        if (names.display !== names.original) tooltipParts.push(names.original);
        if (meta.descriptionKey) {
          const desc = message(meta.descriptionKey);
          if (desc && desc !== meta.descriptionKey) tooltipParts.push(desc);
        }
        if (disabledInfo?.reason) tooltipParts.push(disabledInfo.reason);
        if (item.id === "action:tabs" && tabCount && Number.isInteger(tabCount.tabs)) {
          const countSummary = message("actionLinksTabCount")
            .replace("{windows}", String(tabCount.windows ?? 1))
            .replace("{tabs}", String(tabCount.tabs));
          tooltipParts.push(countSummary);
        }
        btn.title = tooltipParts.join(" · ");
        btn.setAttribute(
          "aria-label",
          (btn.classList.contains("is-studio-tool") && names.display !== names.original
            ? names.display + " · " + names.original
            : names.display) + (
              item.id === "action:tabs" && tabCount && Number.isInteger(tabCount.tabs)
                ? ` (${
                  message("actionLinksTabCount")
                    .replace("{windows}", String(tabCount.windows ?? 1))
                    .replace("{tabs}", String(tabCount.tabs))
                })`
                : ""
            ),
        );

        // 工作区行始终显示左图标与右箭头；普通工具/页面按钮按 V6 设计保持无底板纯文字。
        if (meta.kind === "action") {
          const iconWrap = doc.createElement("span");
          iconWrap.className = "bt-popup-block-icon";
          iconWrap.append(createIcon(meta.icon, doc));
          btn.append(iconWrap);
        }
        const text = doc.createElement("span");
        text.className = "bt-popup-block-text";
        text.textContent = names.display;
        btn.append(text);

        if (meta.kind === "action") {
          const right = doc.createElement("span");
          right.className = "bt-popup-block-meta";
          if (item.id === "action:tabs" && tabCount && Number.isInteger(tabCount.tabs)) {
            const countNode = doc.createElement("span");
            countNode.textContent = String(tabCount.tabs);
            right.append(countNode);
          }
          const chev = doc.createElement("span");
          chev.className = "bt-popup-chevron";
          chev.setAttribute("aria-hidden", "true");
          chev.textContent = "›";
          right.append(chev);
          btn.append(right);
        }

        if (preview) {
          btn.addEventListener("click", () => onSelectBlock?.(item.id));
        } else {
          btn.addEventListener("click", (event) => {
            if (btn.isConnected && !btn.disabled) onBlockClick?.(item.id, event);
          });
        }
        cell.append(btn);
        row.append(cell);
      }
      zone.append(row);

      // 若该行任意积木存在行内错误，错误行独占全宽插入其后，不参与补齐。
      const rowErrorEntry = rowBlockIds
        .map((id) => ({ id, text: inlineErrors?.[id] }))
        .find((entry) => Boolean(entry.text));
      if (rowErrorEntry) {
        const err = doc.createElement("p");
        err.className = "bt-popup-inline-error";
        err.dataset.errorFor = rowErrorEntry.id;
        err.setAttribute("role", "status");
        err.setAttribute("aria-live", "polite");
        err.textContent = rowErrorEntry.text;
        zone.append(err);
      }
    }
    return zone;
  }

  function renderPopupSurface(container, options = {}) {
    const doc = options.documentRef || container.ownerDocument || globalThis.document;
    const message = options.message || defaultMessage;
    const mode = options.mode === "preview" ? "preview" : "native";
    const preview = mode === "preview";
    const idPrefix = options.idPrefix || (preview ? "bt-preview-" : "bt-popup-");
    const state = options.layoutState || blocksApi.resolvePopupLayout({});
    const drawerOpen = Boolean(options.drawerOpen);
    const selectedBlockId = preview ? (options.selectedBlockId || null) : null;
    const siteInfo = options.siteInfo || {};
    const banner = options.banner || null;
    const bannerExpanded = Boolean(options.bannerExpanded);
    const hasSessionOverrides = Boolean(options.hasSessionOverrides);
    const sessionBusy = Boolean(options.sessionBusy);
    const callbacks = options.callbacks || {};

    const root = doc.createElement("div");
    root.className = `bt-popup-surface${preview ? " is-preview" : " is-native-popup"}`;
    // 记录替换前焦点，确保抽屉开合和异步重绘后键盘焦点不丢失到 body。
    const prevActive = doc.activeElement;
    const prevActiveId = prevActive?.id && container.contains?.(prevActive) ? prevActive.id : null;
    const prevDrawer = container.querySelector?.(`#${idPrefix}drawer`);
    const prevFocusInDrawer = Boolean(prevDrawer && prevActive && prevDrawer.contains?.(prevActive));
    if (options.theme) root.dataset.btTheme = options.theme;
    if (options.scheme) root.dataset.btScheme = options.scheme;
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", message(preview ? "popupLivePreview" : "actionPageTitle"));

    // 1. 顶栏（40px）
    const header = doc.createElement("header");
    header.className = "bt-popup-header";
    const siteBtn = doc.createElement("button");
    siteBtn.type = "button";
    siteBtn.className = "bt-popup-site-btn";
    siteBtn.textContent = siteInfo.host || message("popupRestrictedHostLabel");
    if (siteInfo.origin) {
      siteBtn.title = siteInfo.origin;
      siteBtn.setAttribute("aria-label", `${message("popupManageSiteRules")}: ${siteInfo.origin}`);
    }
    if (preview || !siteInfo.origin) {
      siteBtn.disabled = true;
    } else {
      siteBtn.addEventListener("click", () => callbacks.onOpenSiteReview?.(siteInfo.origin));
    }

    const headerActions = doc.createElement("div");
    headerActions.className = "bt-popup-header-actions";
    if (siteInfo.mode === "manage") {
      const manageLink = doc.createElement("button");
      manageLink.type = "button";
      manageLink.className = "bt-popup-manage-link";
      manageLink.textContent = message("popupManageRules");
      if (!preview) {
        manageLink.addEventListener("click", () => callbacks.onOpenSiteReview?.(siteInfo.origin));
      } else {
        manageLink.tabIndex = -1;
      }
      headerActions.append(manageLink);
    } else {
      const toggleWrap = doc.createElement("label");
      toggleWrap.className = "bt-popup-site-toggle-wrap";
      const labelSpan = doc.createElement("span");
      labelSpan.className = "bt-popup-site-toggle-label";
      labelSpan.textContent = message("popupSiteShortLabel");
      const sw = doc.createElement("span");
      sw.className = "bt-popup-switch";
      const swInput = doc.createElement("input");
      swInput.type = "checkbox";
      swInput.id = `${idPrefix}site-toggle`;
      swInput.setAttribute("aria-label", message("popupSiteEnableAria"));
      swInput.title = message("popupSiteToggleHint");
      swInput.checked = Boolean(siteInfo.enabled);
      swInput.disabled = !preview && (Boolean(siteInfo.toggleDisabled) || Boolean(siteInfo.busy));
      if (preview) {
        swInput.tabIndex = -1;
        swInput.setAttribute("aria-hidden", "true");
        if (siteInfo.toggleDisabled) swInput.classList.add("is-visually-disabled");
      }
      const track = doc.createElement("span");
      track.className = "bt-popup-switch-track";
      if (!preview) {
        swInput.addEventListener("change", () => {
          if (swInput.isConnected && !swInput.disabled) callbacks.onToggleSite?.(swInput.checked);
        });
      }
      sw.append(swInput, track);
      toggleWrap.append(labelSpan, sw);
      headerActions.append(toggleWrap);
    }

    const customizeBtn = doc.createElement("button");
    customizeBtn.type = "button";
    customizeBtn.id = `${idPrefix}customize`;
    customizeBtn.className = "bt-popup-icon-btn";
    customizeBtn.title = message("popupCustomizeLayout");
    customizeBtn.setAttribute("aria-label", message("popupCustomizeLayout"));
    customizeBtn.append(createIcon("customizeGrid", doc));
    if (!preview) {
      customizeBtn.addEventListener("click", () => callbacks.onCustomize?.());
    } else {
      customizeBtn.tabIndex = -1;
    }

    const settingsBtn = doc.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.id = `${idPrefix}settings`;
    settingsBtn.className = "bt-popup-icon-btn";
    settingsBtn.title = message("openSettings");
    settingsBtn.setAttribute("aria-label", message("openSettings"));
    settingsBtn.append(createIcon("settings", doc));
    if (!preview) {
      settingsBtn.addEventListener("click", () => callbacks.onOpenSettings?.());
    } else {
      settingsBtn.tabIndex = -1;
    }

    headerActions.append(customizeBtn, settingsBtn);
    header.append(siteBtn, headerActions);
    root.append(header);

    // 2. 可选状态横幅
    if (banner && banner.text) {
      const bar = doc.createElement("div");
      bar.className = `bt-popup-banner${banner.tone === "warning" ? " is-warning" : ""}${banner.tone === "accent" ? " is-info-accent" : ""}`;
      bar.setAttribute("role", "status");
      bar.setAttribute("aria-live", "polite");
      const main = doc.createElement("span");
      main.className = "bt-popup-banner-main";
      main.append(createIcon(banner.icon || "info", doc));
      const text = doc.createElement("span");
      text.className = "bt-popup-banner-text";
      text.textContent = banner.text;
      main.append(text);
      bar.append(main);
      if (banner.actionLabel) {
        const actionBtn = doc.createElement("button");
        actionBtn.type = "button";
        actionBtn.className = "bt-popup-banner-action";
        actionBtn.textContent = banner.actionLabel;
        if (!preview) {
          actionBtn.addEventListener("click", () => callbacks.onBannerAction?.(banner.actionType));
        } else {
          actionBtn.tabIndex = -1;
        }
        bar.append(actionBtn);
      }
      root.append(bar);

      if (banner.details && bannerExpanded) {
        const detailsBox = doc.createElement("div");
        detailsBox.className = "bt-popup-banner-details";
        const matched = banner.details.matched || [];
        const candidates = banner.details.candidates || [];
        if (matched.length > 0) {
          const p = doc.createElement("p");
          p.textContent = message("popupRulesMatchedCurrent");
          const ul = doc.createElement("ul");
          for (const item of matched) {
            const li = doc.createElement("li");
            li.textContent = `#${item.index + 1} · ${item.rule?.pattern || ""}`;
            ul.append(li);
          }
          detailsBox.append(p, ul);
        }
        if (candidates.length > 0) {
          const p = doc.createElement("p");
          p.textContent = message("popupRulesOtherSameOrigin");
          const ul = doc.createElement("ul");
          for (const item of candidates) {
            const li = doc.createElement("li");
            li.textContent = `#${item.index + 1} · ${item.rule?.pattern || ""}`;
            ul.append(li);
          }
          detailsBox.append(p, ul);
        }
        root.append(detailsBox);
      }
    }

    // 2b. Firefox 缺权限显式授权卡片（仅用户点击请求，保留现有提示与帮助链接）
    if (options.firefoxPermissionMissing && !preview) {
      const card = doc.createElement("div");
      card.id = "firefox-missing-permissions-error";
      card.className = "bt-popup-permission-card";
      const p1 = doc.createElement("p");
      p1.textContent = message("firefoxMissingHostsPermission");
      const help = doc.createElement("p");
      help.textContent = message("firefoxPermissionHelp");
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.id = "grant-hosts-permission";
      btn.className = "bt-popup-btn-primary";
      btn.textContent = message("grantHostsPermission");
      btn.addEventListener("click", () => callbacks.onGrantHostsPermission?.());
      const p2 = doc.createElement("p");
      p2.append(btn);
      const intro = doc.createElement("p");
      intro.textContent = message("firefoxPermissionPathIntro");
      const pathText = doc.createElement("p");
      pathText.textContent = message("firefoxPermissionPath");
      const linkWrap = doc.createElement("p");
      const link = doc.createElement("a");
      link.href = "https://github.com/ns3154/browser-toolbox/blob/main/docs/permissions.md";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.dataset.i18n = "seePermissionsHelp";
      link.textContent = message("seePermissionsHelp");
      linkWrap.append(link);
      card.append(p1, help, p2, intro, pathText, linkWrap);
      root.append(card);
    }

    // 3. 主屏
    const mainZone = renderZoneRows(doc, state.main || [], {
      zoneName: "main",
      idPrefix,
      preview,
      message,
      selectedBlockId,
      disabledBlocks: options.disabledBlocks,
      tabCount: options.tabCount,
      moduleState: options.moduleState,
      modulesDisabled: options.modulesDisabled,
      linkCopyState: options.linkCopyState,
      inlineErrors: options.inlineErrors,
      onSelectBlock: callbacks.onSelectBlock,
      onBlockClick: callbacks.onBlockClick,
      onToggleModule: callbacks.onToggleModule,
      onLinkCopyAction: callbacks.onLinkCopyAction,
    });
    root.append(mainZone);

    // 4. 抽屉（默认收起）
    const drawerItems = state.drawer || [];
    if (drawerItems.length > 0) {
      const drawerZone = renderZoneRows(doc, drawerItems, {
        zoneName: "drawer",
        idPrefix,
        preview,
        message,
        selectedBlockId,
        disabledBlocks: options.disabledBlocks,
        tabCount: options.tabCount,
        moduleState: options.moduleState,
        modulesDisabled: options.modulesDisabled,
        linkCopyState: options.linkCopyState,
        inlineErrors: options.inlineErrors,
        onSelectBlock: callbacks.onSelectBlock,
        onBlockClick: callbacks.onBlockClick,
        onToggleModule: callbacks.onToggleModule,
        onLinkCopyAction: callbacks.onLinkCopyAction,
      });
      drawerZone.hidden = !drawerOpen;
      root.append(drawerZone);
    }

    // 5. 临时覆盖恢复提示条
    if (hasSessionOverrides) {
      const hint = doc.createElement("div");
      hint.className = "bt-popup-session-hint";
      hint.textContent = message("popupRestoreSessionHint");
      root.append(hint);
    }

    // 6. 底栏（34px）
    const footer = doc.createElement("footer");
    footer.className = "bt-popup-footer";
    const sessionBtn = doc.createElement("button");
    sessionBtn.type = "button";
    sessionBtn.id = `${idPrefix}session-toggle`;
    sessionBtn.className = "bt-popup-footer-btn";
    sessionBtn.disabled = !preview && sessionBusy;
    if (preview) {
      sessionBtn.tabIndex = -1;
      sessionBtn.setAttribute("aria-disabled", "true");
      sessionBtn.classList.add("is-preview-static");
    }
    sessionBtn.append(
      createIcon(hasSessionOverrides ? "play" : "pause", doc),
      doc.createTextNode(
        sessionBusy
          ? message("sessionUpdating")
          : message(hasSessionOverrides ? "restoreSession" : "disableForSession"),
      ),
    );
    if (!preview) {
      sessionBtn.addEventListener("click", () => callbacks.onToggleSession?.());
    }
    footer.append(sessionBtn);

    if (drawerItems.length > 0) {
      const moreBtn = doc.createElement("button");
      moreBtn.type = "button";
      moreBtn.id = `${idPrefix}drawer-toggle`;
      moreBtn.className = "bt-popup-footer-btn bt-popup-footer-more";
      moreBtn.setAttribute("aria-expanded", String(drawerOpen));
      moreBtn.setAttribute("aria-controls", `${idPrefix}drawer`);
      const label = drawerOpen
        ? message("popupDrawerCollapseShort")
        : message("popupMoreCount").replace("{count}", String(drawerItems.length));
      moreBtn.append(
        doc.createTextNode(label),
        createIcon(drawerOpen ? "chevronUp" : "chevron", doc),
      );
      moreBtn.addEventListener("click", () => {
        callbacks.onToggleDrawer?.(!drawerOpen);
      });
      footer.append(moreBtn);
    } else {
      const customBtn = doc.createElement("button");
      customBtn.type = "button";
      customBtn.id = `${idPrefix}footer-customize`;
      customBtn.className = "bt-popup-footer-btn bt-popup-footer-more";
      customBtn.textContent = `${message("popupCustomizeLayout")} ›`;
      if (!preview) {
        customBtn.addEventListener("click", () => callbacks.onCustomize?.());
      } else {
        customBtn.tabIndex = -1;
      }
      footer.append(customBtn);
    }

    root.append(footer);
    container.replaceChildren(root);
    // 在新 DOM 挂载后恢复焦点，避免原节点销毁后 activeElement 回落到 body。
    if (!preview && (prevActiveId || prevFocusInDrawer)) {
      const targetId = prevFocusInDrawer && !drawerOpen
        ? `${idPrefix}drawer-toggle`
        : prevActiveId;
      let restored = targetId ? doc.getElementById(targetId) : null;
      if (targetId === `${idPrefix}reset-link-prefs` && restored?.disabled) {
        restored = container.querySelector('button[data-link-format][aria-pressed="true"]');
      }
      if (
        (!restored || !container.contains?.(restored) || restored.disabled || restored.closest?.("[hidden]")) &&
        (prevFocusInDrawer || prevActiveId === `${idPrefix}drawer-toggle`)
      ) {
        restored = doc.getElementById(`${idPrefix}drawer-toggle`);
      }
      if (restored && container.contains?.(restored) && !restored.disabled && !restored.closest?.("[hidden]")) {
        restored.focus({ preventScroll: true });
      }
    }
    return root;
  }

  globalThis.BrowserToolboxPopupRenderer = Object.freeze({
    renderPopupSurface,
  });
})();
