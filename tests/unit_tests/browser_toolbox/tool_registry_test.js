import "../test_helper.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_registry_validator.js";

context("BrowserToolbox static tool registry", () => {
  should("expose stable, validated tool descriptors", () => {
    const registry = BrowserToolboxToolRegistry;
    assert.equal(
      [
        "json.format",
        "config.convert",
        "text.diff",
        "codec.transform",
        "time.convert",
        "id.generate",
        "password.generate",
        "table.convert",
        "page.markdown",
        "qr.code",
      ],
      registry.TOOL_IDS,
    );
    assert.equal([], BrowserToolboxToolContract.validateRegistry(registry.entries));
    assert.isTrue(registry.get("json.format").localOnly);
    assert.isFalse(registry.has("json.format.v2"));
    assert.equal("developer", registry.get("config.convert").categoryId);
    assert.equal(["json.format", "text.diff", "codec.transform", "page.markdown"], registry.DEFAULT_CONTEXT_MENU_TOOL_IDS);
    assert.equal("password.generate", registry.DEFAULT_ACTION_TOOL_IDS[5]);
    const count = registry.get("id.generate").controls.find((item) => item.key === "count");
    assert.equal(["1", "5", "10", "20"], count.options.map(([id]) => id));
    assert.equal("toolCount20", count.options.at(-1)[1]);
  });

  should("allow every eligible action and context menu tool", () => {
    const registry = BrowserToolboxToolRegistry;
    const actionToolIds = registry.list({ source: "action", surface: "popup" })
      .map((descriptor) => descriptor.id);
    const contextToolIds = registry.list({ source: "selection", surface: "contextMenu" })
      .map((descriptor) => descriptor.id);
    assert.isTrue(actionToolIds.length > 6);
    assert.isTrue(registry.validateToolIds(actionToolIds, {
      source: "action",
      surface: "popup",
    }));
    assert.isTrue(registry.validateToolIds(contextToolIds, {
      source: "selection",
      surface: "contextMenu",
    }));
    assert.isFalse(registry.validateToolIds(["id.generate", "id.generate"]));
    assert.isFalse(registry.validateToolIds(["password.generate", "json.format"], {
      source: "selection",
    }));
    assert.isFalse(registry.validateToolIds(["table.convert"], {
      source: "action",
      surface: "popup",
    }));
    assert.isTrue(registry.validateToolIds(["table.convert"], {
      source: "selection",
      surface: "contextMenu",
    }));
    assert.equal(
      [],
      BrowserToolboxToolRegistryValidator.validateSettingsToolIds({
        tools: {
          pinnedIds: actionToolIds,
          contextMenu: { toolIds: contextToolIds },
        },
      }),
    );
  });
  should("仅 Markdown 工具允许原图预览和确认后的附件网络策略", () => {
    const api = BrowserToolboxToolContract;
    const markdown = BrowserToolboxToolRegistry.get("page.markdown");
    const json = BrowserToolboxToolRegistry.get("json.format");
    assert.equal([], api.validateDescriptor(markdown));
    for (const changed of [
      { ...markdown, localOnly: true },
      { ...markdown, networkPolicy: undefined },
      { ...markdown, networkPolicy: "unrestricted" },
      { ...markdown, networkPolicy: "explicit-archive-assets" },
      { ...json, localOnly: false, networkPolicy: "preview-original-images-and-confirmed-archive" },
      { ...json, networkPolicy: "preview-original-images-and-confirmed-archive" },
    ]) assert.isTrue(api.validateDescriptor(changed).length > 0);
    assert.equal(2 * 1024 * 1024, markdown.maxInputBytes);
  });

});
