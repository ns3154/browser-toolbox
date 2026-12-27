import "../test_helper.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/command_definitions.js";
import "../../../lib/browser_toolbox/command_center.js";
import "../../../pages/settings_sections.js";

context("Command center", () => {
  should("combine searchable commands, tools, and settings in stable order", () => {
    const api = BrowserToolboxCommandCenter;
    const entries = api.createEntries({
      commands: [
        {
          name: "scrollToTop",
          title: "Scroll to top",
          i18nKey: "command_scrollToTop",
          category: "navigation",
          supportedInputs: ["ui"],
          requiredContext: [],
        },
        {
          name: "BrowserToolbox.openCommandCenter",
          title: "Open command center",
          supportedInputs: ["ui"],
          requiredContext: [],
        },
        {
          name: "copySelection",
          title: "Copy selected text",
          supportedInputs: ["ui"],
          requiredContext: ["selection"],
        },
      ],
      tools: [{ id: "json.format", titleKey: "toolJsonFormat", descriptionKey: "toolJsonDescription" }],
      settings: [{ id: "mouse", title: "Mouse settings", hash: "#mouse" }],
      localize: (key) => ({
        command_scrollToTop: "Scroll to top",
        toolJsonFormat: "JSON formatter",
        toolJsonDescription: "Format JSON",
      }[key] || key),
    });
    assert.equal(["command:scrollToTop", "tool:json.format", "setting:mouse"], entries.map((entry) => entry.id));
    assert.equal(["tool:json.format"], api.searchEntries(entries, "JSON").map((entry) => entry.id));
    assert.equal([], api.searchEntries(entries, "selection").map((entry) => entry.id));
  });

  should("rank exact titles before broader keyword matches", () => {
    const entries = [
      { id: "command:reloadPage", title: "Reload page", description: "Refresh", category: "navigation" },
      { id: "command:reload", title: "Reload", description: "Refresh the page", category: "navigation" },
    ];
    assert.equal(
      ["command:reload", "command:reloadPage"],
      BrowserToolboxCommandCenter.searchEntries(entries, "reload").map((entry) => entry.id),
    );
  });

  should("跨字段匹配全部词，连续命中优先，同分维持原顺序", () => {
    const entries = [
      { id: "a", title: "Close tabs", description: "On the right" },
      { id: "b", title: "Right", keywords: ["close"] },
      { id: "c", title: "Close right now" },
      { id: "d", title: "Close left" },
      { id: "e", title: "Right only" },
    ];
    const ids = (query) => BrowserToolboxCommandCenter.searchEntries(entries, query).map((item) => item.id);
    assert.equal(["c", "a", "b"], ids("close right"));
    assert.equal(["a", "b", "c"], ids("  RIGHT\t　Close  "));
    assert.equal([], ids("close right left"));
    assert.equal(["a", "b", "c", "d", "e"], ids("  "));
  });

  should("优先列出常用标签命令，用来源标签的状态显示下一步动作", () => {
    const api = BrowserToolboxCommandCenter;
    const names = ["duplicateTab", "closeTabsOnRight", "toggleMuteTab", "togglePinTab"];
    const commands = names.map((name) => ({
      name, category: "tabs", supportedInputs: ["ui"], title: name,
      countPolicy: { meaning: name === "closeTabsOnRight" ? "range" : "repeat" },
    }));
    const localize = (key) => ({
      commandCenterPin: "固定当前标签页", commandCenterUnpin: "取消固定当前标签页",
      commandCenterMute: "静音当前标签页", commandCenterUnmute: "取消静音当前标签页",
      commandCenterRangeHint: "执行前确认关闭数量",
    }[key] || key);
    const initial = api.createEntries({ commands, tabState: { pinned: false, muted: false }, localize });
    assert.equal(["固定当前标签页", "静音当前标签页"], initial.slice(0, 2).map((entry) => entry.title));
    assert.equal(["togglePinTab", "toggleMuteTab", "closeTabsOnRight", "duplicateTab"], initial.map((entry) => entry.commandName));
    assert.equal("commandCenterBulk", initial[2].scopeKey);
    assert.equal("执行前确认关闭数量", initial[2].description);
    const reopened = api.createEntries({ commands, tabState: { pinned: true, muted: true }, localize });
    assert.equal("取消固定当前标签页", api.searchEntries(reopened, "togglePinTab")[0].title);
    assert.equal("取消静音当前标签页", api.searchEntries(reopened, "静音")[0].title);
  });

  should("用各语言的目录关键词在命令中心查找同一工具", () => {
    const registry = BrowserToolboxToolRegistry;
    const localize = (key) => ({
      toolKeywordValidate: "校验", toolKeywordDiff: "差异", toolKeywordTimezone: "时区",
    }[key] || key);
    const api = BrowserToolboxCommandCenter;
    const entries = api.createEntries({ tools: registry.list({ source: "command" }), localize });
    for (const [query, id] of [["校验", "json.format"], ["差异", "text.diff"], ["时区", "time.convert"]]) {
      assert.equal([id], registry.search(query, { localize }).map((tool) => tool.id));
      assert.equal([id], api.searchEntries(entries, query).map((entry) => entry.toolId));
    }
  });

  should("fall back to command metadata when a locale key is unavailable", () => {
    const entries = BrowserToolboxCommandCenter.createEntries({
      commands: [{
        name: "goBack",
        title: "Go back",
        i18nKey: "command_goBack",
        supportedInputs: ["ui"],
        requiredContext: [],
      }],
      localize: (key) => key,
    });
    assert.equal("Go back", entries[0].title);
  });
  should("精确别名优先于描述中的部分匹配，且不改变其他关键词的排序", () => {
    const registry = BrowserToolboxToolRegistry;
    const values = {
      toolPageMarkdown: "网页转 Markdown",
      toolPageMarkdownDescription: "转换网页",
      toolCodecTransform: "编码转换",
      toolCodecTransformDescription: "计算 MD5",
      toolKeywordMarkdown: "Markdown MD",
    };
    const api = BrowserToolboxCommandCenter;
    const entries = api.createEntries({ tools: registry.list({ source: "command" }), localize: (key) => values[key] || key });
    for (const [query, expected] of [["md", "page.markdown"], ["markdown", "page.markdown"], ["md5", "codec.transform"]]) {
      assert.equal(expected, api.searchEntries(entries, query)[0].toolId);
    }
    assert.equal(["md"], registry.get("page.markdown").exactSearchAliases);
    const json = registry.get("json.format");
    assert.isTrue(BrowserToolboxToolContract.validateDescriptor({ ...json, exactSearchAliases: ["MD"] }).length > 0);
  });

  should("五语显示标签管理，同时保留旧名称及已有别名搜索", async () => {
    const api = BrowserToolboxCommandCenter;
    const registry = BrowserToolboxToolRegistry;
    const commands = BrowserToolboxCommandDefinitions.listCommands();
    const { GROUPS, SECTIONS } = BrowserToolboxSettingsSections;
    const specialKeys = {
      mouse: ["commandCenterMouseSettings", "commandCenterMouseSettingsDescription"],
      siteRules: ["commandCenterSiteRules", "commandCenterSiteRulesDescription"],
      toolsOverview: ["commandCenterToolSettings", "commandCenterToolSettingsDescription"],
    };
    const oldTitles = {
      en: "Show tab list", zh_CN: "显示标签页列表", zh_TW: "顯示分頁列表",
      ja: "タブ一覧を表示", es: "Mostrar lista de pestañas",
    };
    for (const [locale, oldTitle] of Object.entries(oldTitles)) {
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      const localize = (key) => catalog[key]?.message || key;
      const settings = SECTIONS.map(({ id, labelKey, group, searchKeys }) => {
        const [titleKey, descriptionKey] = specialKeys[id] ||
          [labelKey, GROUPS.find((item) => item.id === group).labelKey];
        return {
          id: id === "toolsOverview" ? "tools" : id,
          hash: `#${id}`, title: localize(titleKey), description: localize(descriptionKey),
          keywords: [id, localize(labelKey), ...searchKeys.map(localize)],
        };
      });
      const entries = api.createEntries({
        commands, tools: registry.list({ source: "command" }), settings, localize,
      });
      const tabEntry = entries.find((entry) => entry.commandName === "BrowserToolbox.showTabList");
      for (const [view, key, query, name] of [
        ["workspace", "commandManageWorkspace", "工作区", "showTabList"],
        ["duplicates", "commandManageDuplicates", "去重", "showTabList"],
        ["clips", "commandManageClips", "摘录集", "openTabFullTextSearch"],
      ]) {
        const entry = api.searchEntries(entries, localize(key))[0];
        assert.equal("management:" + view, entry.id);
        assert.equal(view, entry.managementView);
        assert.equal("BrowserToolbox." + name, entry.commandName);
        assert.equal(entry.id, api.searchEntries(entries, query)[0].id);
        assert.isFalse(entry.dangerous);
        assert.isTrue(entry.interactive);
      }
      assert.equal(3, entries.filter((entry) => entry.managementView).length);
      assert.equal([], api.createEntries({ commands: [] }).filter((entry) => entry.managementView));
      assert.equal(oldTitle, localize("command_BrowserToolbox_showTabList"));
      assert.equal(localize("tabManageTitle"), tabEntry.title);
      assert.equal(tabEntry.id, api.searchEntries(entries, tabEntry.title)[0].id);
      assert.equal(tabEntry.id, api.searchEntries(entries, oldTitle)[0].id);
      for (const [query, id] of [
        ["tabs", "command:BrowserToolbox.showTabList"],
        ["cpy", "command:BrowserToolbox.copyPageLink"],
        ["ft", "command:BrowserToolbox.openTabFullTextSearch"],
        ["sel", "command:BrowserToolbox.openSmartSelection"],
        ["md", "tool:page.markdown"],
        ["qr", "tool:qr.code"],
        ["close right", "command:closeTabsOnRight"],
        ["左侧 关闭", "command:closeTabsOnLeft"],
        ["關閉 右側", "command:closeTabsOnRight"],
        ["compare", "tool:text.diff"],
        ["对比 text", "tool:text.diff"],
        ["校验 JSON", "tool:json.format"],
        ["二维码", "tool:qr.code"],
        ["网页转 markdown", "tool:page.markdown"],
        ["全文搜索", "command:BrowserToolbox.openTabFullTextSearch"],
        ["智能划词", "command:BrowserToolbox.openSmartSelection"],
      ]) assert.equal(id, api.searchEntries(entries, query)[0].id);
      assert.equal(
        api.searchEntries(entries.filter((entry) => entry.commandName !== "BrowserToolbox.copyPageLink"), "cl")
          .map((entry) => entry.id),
        api.searchEntries(entries, "cl").map((entry) => entry.id),
      );
    }
  });

});
