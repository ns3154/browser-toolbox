import "../test_helper.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/command_center.js";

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

});
