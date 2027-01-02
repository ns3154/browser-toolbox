import "../../test_helper.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../lib/browser_toolbox/protocol/command_definitions.js";
import "../../../../lib/browser_toolbox/protocol/command_center.js";
import "../../../../pages/settings/settings_sections.js";

context("Command center", () => {
  should("同词命中时保留命令与设置前缀顺序，工具别名优先于工具前缀", () => {
    const entries = [
      { id: "tool:prefix", kind: "tool", title: "Demo editor" },
      { id: "tool:alias", kind: "tool", title: "Editor", exactSearchAliases: ["demo"] },
      { id: "setting:prefix", kind: "setting", title: "Demo settings" },
      { id: "command:prefix", kind: "command", title: "Demo command" },
      { id: "command:alias", kind: "command", title: "Open", exactSearchAliases: ["demo"] },
      { id: "tool:exact", kind: "tool", title: "Demo", exactSearchAliases: ["demo"] },
    ];
    assert.equal(
      [
        "tool:exact",
        "command:alias",
        "setting:prefix",
        "command:prefix",
        "tool:alias",
        "tool:prefix",
      ],
      BrowserToolboxCommandCenter.searchEntries(entries, " DeMo ").map((entry) => entry.id),
    );
  });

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

context("工具用途检索", () => {
  should("五语公开词库下检索中文别名与跨字段用途，保持既有 Markdown 和 MySQL 优先级", async () => {
    const api = BrowserToolboxCommandCenter;
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      const messages = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      const entries = api.createEntries({
        tools: BrowserToolboxToolRegistry.entries, localize: (key) => messages[key]?.message || key,
      });
      const ids = (q) => api.searchEntries(entries, q).map((entry) => entry.toolId);
      for (const [q, id] of [
        ["md", "page.markdown"], ["markdown", "page.markdown"], ["MySQL", "table.convert"],
        ["CSV", "table.convert"], ["ocr", "image.ocr"], ["去重 sql", "text.batch"],
        ["MyBatis 参数", "sql.restore"], ["美化 Java", "code.format"], ["图片转文字", "image.ocr"],
      ]) assert.equal(id, ids(q)[0]);
      assert.equal(["sql.restore", "code.format", "text.batch"], ids("sql"));
    }
  });

  should("SQL 只重排已提供的工具，相关项另列，保留命令和设置", () => {
    const api = BrowserToolboxCommandCenter;
    const registry = BrowserToolboxToolRegistry;
    const entries = api.createEntries({
      commands: [{ name: "sql", supportedInputs: ["ui"], title: "SQL" }],
      settings: [{ id: "sql", title: "SQL" }],
      tools: registry.entries,
      localize: (key) => ({ toolTextBatchKeywords: "名单 去重", toolSqlRestoreDescription: "MyBatis 参数" })[key] || key,
    });
    const ids = (q, includeRelated, data = entries) =>
      api.searchEntries(data, q, { includeRelated }).filter((item) => item.kind === "tool").map((item) => item.toolId);
    assert.equal(["sql.restore", "code.format", "text.batch"], ids("  SqL "));
    assert.equal(["sql.restore", "code.format", "text.batch", "table.convert"], ids("SQL", true));
    assert.equal(["code.format", "text.batch"], ids("sql", false, entries.filter((item) => item.toolId !== "sql.restore")));
    assert.equal([], ids("sql", true, entries.filter((item) => item.kind !== "tool")));
    assert.equal(["command:sql", "setting:sql"], api.searchEntries(entries, "sql").filter((e) => !e.toolId).map((e) => e.id));
    assert.equal(["text.batch"], ids("去重 sql"));
    assert.equal(["sql.restore"], ids("mybatis 参数"));
    assert.isTrue(ids("mysql").includes("table.convert"));
    assert.isTrue(ids("csv").includes("table.convert"));
  });
});

context("完整工具目录与管理入口共存", () => {
  for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
    should(locale + " 保留管理短词、旧工具用途和过滤后的检索顺序", async () => {
      const api = BrowserToolboxCommandCenter;
      const registry = BrowserToolboxToolRegistry;
      const messages = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      const localize = (key) => messages[key]?.message || key;
      const commands = BrowserToolboxCommandDefinitions.listCommands();
      const settings = BrowserToolboxSettingsSections.SECTIONS.map(({ id, labelKey, searchKeys }) => ({
        id, title: localize(labelKey), keywords: [id, ...searchKeys.map(localize)],
      }));
      const options = { tools: registry.entries, settings, localize };
      const entries = api.createEntries({ ...options, commands });
      const without = api.createEntries(options);
      const ids = (q, data = entries) => api.searchEntries(data, q).map((entry) => entry.id);
      assert.equal(21, entries.filter((e) => registry.STUDIO_IDS.includes(e.toolId)).length);
      assert.equal(31, entries.filter((e) => e.kind === "tool").length);
      assert.equal(3, entries.filter((e) => e.managementView).length);
      for (const [query, target] of [
        ["去重", "management:duplicates"], ["工作区", "management:workspace"], ["摘录集", "management:clips"],
        ["tabs", "command:BrowserToolbox.showTabList"], ["ft", "command:BrowserToolbox.openTabFullTextSearch"],
        ["去重 sql", "tool:text.batch"], ["json", "tool:json.format"], ["校验 JSON", "tool:json.format"],
        ["markdown", "tool:page.markdown"], ["md", "tool:page.markdown"], ["mysql", "tool:table.convert"],
        ["compare", "tool:text.diff"], ["对比 text", "tool:text.diff"], ["MyBatis 参数", "tool:sql.restore"],
      ]) assert.equal(target, ids(query)[0], query);
      assert.isTrue(ids("去重").includes("tool:text.batch"));
      assert.equal("tool:text.batch", ids("去重", without)[0]);
      for (const q of ["工作区", "去重", "摘录集"]) {
        assert.isFalse(ids(q, without).some((id) => id.startsWith("management:")));
      }
      assert.equal(["tool:sql.restore", "tool:code.format", "tool:text.batch"],
        ids("sql").filter((id) => id.startsWith("tool:")));
      const exact = api.createEntries({ settings: [{ id: "a", title: "去重" }, { id: "b", title: "去重" }] });
      assert.equal(["setting:a", "setting:b"], ids("去重", [...entries, ...exact]).slice(0, 2));
    });
  }
});
