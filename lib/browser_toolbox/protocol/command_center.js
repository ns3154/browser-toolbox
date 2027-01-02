// 浏览器工具箱命令中心的数据层：把命令、工具和设置入口整理为可搜索的本地条目。
(function () {
  const EXCLUDED_COMMANDS = new Set([
    "BrowserToolbox.openCommandCenter",
    "BrowserToolbox.openTool",
  ]);
  const commonCommands = ["togglePinTab", "toggleMuteTab", "closeTabsOnRight"];
  // 精选词只参与普通关键词匹配，不改变精确短别名或命令的可用范围。
  const discoveryKeys = new Map([
    ["closeTabsOnLeft", "commandDiscoveryCloseLeft"],
    ["closeTabsOnRight", "commandDiscoveryCloseRight"],
    ["BrowserToolbox.openTabFullTextSearch", "commandDiscoveryFullText"],
    ["BrowserToolbox.openSmartSelection", "commandDiscoverySelection"],
    ["text.diff", "commandDiscoveryCompare"],
    ["page.markdown", "commandDiscoveryMarkdown"],
    ["qr.code", "commandDiscoveryQrCode"],
    ["json.format", "commandDiscoveryJson"],
  ]);

  function discoveryTerms(id, localize) {
    const key = discoveryKeys.get(id);
    return key ? [localized(localize, key)] : [];
  }
  const groupLabels = {
    navigation: "navigatingThePage", vomnibar: "usingTheVomnibar", find: "usingFind",
    history: "navigatingHistory", tabs: "manipulatingTabs", windows: "windows",
    links: "linksAndSelections", misc: "miscellaneous",
  };

  function text(value) {
    return typeof value === "string" ? value : value == null ? "" : String(value);
  }

  function localized(localize, key, fallback = "") {
    const value = text(typeof localize === "function" ? localize(key) : "");
    return value && value !== key ? value : text(fallback);
  }

  function searchable(entry) {
    return [
      entry.title,
      entry.description,
      entry.id,
      entry.commandName,
      entry.toolId,
      entry.category,
      ...(entry.keywords || []),
    ].map((value) => text(value).toLocaleLowerCase());
  }

  function commandEntry(command, tabState, localize) {
    const name = command.name;
    const range = command.countPolicy?.meaning === "range";
    const action = !tabState ? null : name === "togglePinTab" ? (tabState.pinned ? "Unpin" : "Pin")
      : name === "toggleMuteTab" ? (tabState.muted ? "Unmute" : "Mute") : null;
    const originalTitle = localized(localize, command.i18nKey, command.title || name);
    const panelTitle = name === "BrowserToolbox.showTabList"
      ? localized(localize, "tabManageTitle", originalTitle) : originalTitle;
    const exactSearchAliases = name === "BrowserToolbox.showTabList" && panelTitle !== originalTitle
      ? [...(command.exactSearchAliases || []), originalTitle] : command.exactSearchAliases || [];
    const descriptionKey = action ? `commandCenter${action}Hint`
      : range ? "commandCenterRangeHint" : groupLabels[command.category];
    return {
      id: `command:${name}`, kind: "command", commandName: name,
      title: action ? localized(localize, `commandCenter${action}`, originalTitle) : panelTitle,
      description: descriptionKey ? localized(localize, descriptionKey, name) : name,
      desiredTabState: action ? action === "Pin" || action === "Mute" : undefined,
      scopeKey: range ? "commandCenterBulk" : action || command.execution === "page" ||
          command.execution === "topFrame" ? "commandCenterCurrentPage" : "commandCenterCommands",
      category: command.category || "command",
      exactSearchAliases,
      keywords: [
        command.title, originalTitle, command.i18nKey, ...(command.keywords || []),
        ...discoveryTerms(name, localize),
      ],
      dangerous: Boolean(command.dangerous),
      interactive: command.resultKind === "interaction",
      nullableCount: command.countPolicy?.nullable === true,
    };
  }

  function createEntries({ commands = [], tools = [], settings = [], tabState, localize = (key) => key } = {}) {
    const commandEntries = (commands || [])
      .filter((command) =>
        command &&
        !EXCLUDED_COMMANDS.has(command.name) &&
        (command.supportedInputs || []).includes("ui") &&
        (command.requiredContext || []).length === 0
      )
      .map((command) => commandEntry(command, tabState, localize));
    const priority = (entry) => {
      const index = commonCommands.indexOf(entry.commandName);
      return index < 0 ? commonCommands.length : index;
    };
    commandEntries.sort((a, b) => priority(a) - priority(b));
    const toolEntries = (tools || []).map((tool) => ({
      id: `tool:${tool.id}`,
      kind: "tool",
      scopeKey: "commandCenterTools",
      toolId: tool.id,
      // 保留旧 JSON 入口，避免本地化标题以 JSON 开头的新工具抢占完整短词。
      exactSearchAliases: tool.id === "json.format"
        ? [...(tool.exactSearchAliases || []), "json"] : tool.exactSearchAliases || [],
      title: localized(localize, tool.titleKey, tool.title || tool.id),
      description: localized(localize, tool.descriptionKey, tool.description || ""),
      category: tool.category || tool.categoryId || "tool",
      keywords: [
        ...globalThis.BrowserToolboxToolRegistry.searchTerms(tool, (key) => localized(localize, key, key)),
        ...(tool.keywordKeys || []),
        ...discoveryTerms(tool.id, localize),
      ],
      dangerous: false,
    }));
    const settingEntries = (settings || []).map((setting) => ({
      id: `setting:${setting.id}`,
      kind: "setting",
      scopeKey: "commandCenterSettings",
      settingId: setting.id,
      hash: setting.hash || "",
      title: text(setting.title) || setting.id,
      description: text(setting.description),
      category: "settings",
      keywords: setting.keywords || [],
      dangerous: false,
    }));
    // 只派生已通过本次面板筛选的命令，不给管理视图继承主命令的快捷别名。
    const management = [
      ["workspace", "BrowserToolbox.showTabList", "commandManageWorkspace", "commandDiscoveryWorkspace", "工作区"],
      ["duplicates", "BrowserToolbox.showTabList", "commandManageDuplicates", "commandDiscoveryDuplicates", "去重"],
      ["clips", "BrowserToolbox.openTabFullTextSearch", "commandManageClips", "commandDiscoveryClips", "摘录集"],
    ].filter(([, name]) => commandEntries.some((entry) => entry.commandName === name))
      .map(([view, commandName, key, keywordKey, alias]) => ({
        // 旧管理短词只在完整输入时优先。组合查询仍按各自的发现词匹配。
        exactSearchAliases: [alias],
        id: "management:" + view, kind: "command", commandName, managementView: view,
        title: localized(localize, key, view), description: localized(localize, "commandManageHint"),
        category: "tabs", scopeKey: "commandCenterCommands", keywords: [localized(localize, keywordKey)],
        dangerous: false, interactive: true,
      }));
    return [...commandEntries, ...toolEntries, ...settingEntries, ...management];
  }

  function searchEntries(entries, query = "", { includeRelated = false } = {}) {
    const normalized = text(query).trim().toLocaleLowerCase();
    if (!normalized) return [...(entries || [])];
    const terms = normalized.split(/\s+/u);
    const ranked = (entries || [])
      .map((entry, index) => {
        const fields = searchable(entry);
        const title = text(entry.title).toLocaleLowerCase();
        const id = text(entry.id).toLocaleLowerCase();
        let rank = Number.POSITIVE_INFINITY;
        const exactAlias = (entry.exactSearchAliases || []).some((alias) =>
          text(alias).toLocaleLowerCase() === normalized
        );
        const prefix = title.startsWith(normalized) || id.startsWith(normalized);
        if (title === normalized || id === normalized) rank = 0;
        else if (entry.kind === "command" && exactAlias) rank = 0.5;
        // 命令和设置的前缀保留优先级，工具别名只排在工具前缀之前。
        else if (entry.kind !== "tool" && prefix) rank = 0.6;
        else if (entry.toolId === "page.markdown" && normalized === "markdown") rank = 0.7;
        else if (entry.kind === "tool" && exactAlias) rank = 0.75;
        else if (prefix) rank = 1;
        else if (exactAlias) rank = 1.5;
        else if (title.includes(normalized)) rank = 2;
        else if (fields.some((field) => field.includes(normalized))) rank = 3;
        // 整句未命中才允许跨字段匹配，每个词都必须出现在同一条目中。
        else if (terms.length > 1 && terms.every((term) => fields.some((field) => field.includes(term)))) rank = 4;
        return { entry, index, rank };
      })
      .filter((item) => Number.isFinite(item.rank))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((item) => item.entry);
    if (normalized !== "sql") return ranked;
    // 只替换工具所在的槽位，保留命令和设置的相对次序，不从全局补回已被过滤的项。
    const ids = globalThis.BrowserToolboxToolRegistry.SQL_PRIMARY;
    const direct = ids.flatMap((id) => ranked.filter((entry) => entry.kind === "tool" && entry.toolId === id));
    const related = ranked.filter((entry) => entry.kind === "tool" && !ids.includes(entry.toolId));
    let position = 0;
    const results = ranked.flatMap((entry) => entry.kind !== "tool" ? [entry]
      : position < direct.length ? [direct[position++]] : []);
    return includeRelated ? results.concat(related) : results;
  }

  globalThis.BrowserToolboxCommandCenter = Object.freeze({
    createEntries,
    searchEntries,
  });
})();
