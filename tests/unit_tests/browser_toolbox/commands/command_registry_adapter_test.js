import "../../test_helper.js";
import { JSDOM } from "jsdom";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/shared/regex_safety.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/runtime/browser_startup.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../lib/browser_toolbox/settings/settings_policy.js";
import "../../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../../lib/browser_toolbox/settings/settings_storage.js";
import "../../../../lib/browser_toolbox/settings/vimium_settings_adapter.js";
import "../../../../lib/browser_toolbox/settings/settings_repository.js";
import "../../../../pages/settings/binding_editor.js";

context("Command registry adapter", () => {
  should("执行契约独立声明，旧隐式标记不能改变执行位置", () => {
    const commands = BrowserToolboxCommandDefinitions.listCommands();
    const added = commands.filter((item) => item.name === "BrowserToolbox.copyPageLink");
    assert.equal(98, commands.filter((item) => item.name !== "BrowserToolbox.copyPageLink").length);
    assert.equal(1, added.length);
    assert.equal("background", added[0].execution);
    assert.equal(["keyboard", "mouseGesture", "ui"], added[0].supportedInputs);
    assert.equal([], added[0].requiredContext);
    assert.equal(["tabs"], added[0].requiredPermissions);
    assert.equal(["cpy"], added[0].exactSearchAliases);
    assert.equal("interaction", added[0].resultKind);
    assert.isFalse(added[0].repeatable);
    assert.isTrue(added[0].countPolicy.noRepeat);
    const [command] = BrowserToolboxCreateCommandRegistry([
      { name: "scrollDown", background: true, noRepeat: true, repeatLimit: 1 },
    ]);
    assert.equal("page", command.execution);
    assert.isFalse(command.countPolicy.noRepeat);
    assert.equal(null, command.countPolicy.confirmationThreshold);
    for (const item of BrowserToolboxCommandDefinitions.listCommands()) {
      assert.isTrue(["page", "topFrame", "background"].includes(item.execution));
      assert.isTrue(Array.isArray(item.aliases));
      assert.isTrue(Array.isArray(item.supportedInputs));
      assert.isTrue(Array.isArray(item.requiredPermissions));
      assert.isTrue(Object.isFrozen(item.countPolicy));
    }
  });
  should("expose upstream and BrowserToolbox command metadata", () => {
    const registry = BrowserToolboxCommandRegistry;
    const commands = registry.listCommands();
    assert.isTrue(commands.length > 0);
    assert.isTrue(Boolean(registry.getCommand("scrollDown")));
    assert.isTrue(Boolean(registry.getCommand("BrowserToolbox.openLinkForeground")));
    assert.equal(null, registry.getCommand("missing"));
    assert.isTrue(registry.validateBinding({ commandName: "scrollDown" }).ok);
    assert.isFalse(registry.validateBinding({ commandName: "missing" }).ok);
    assert.isFalse(
      registry.validateBinding({ commandName: "scrollDown", source: "unsupported" }).ok,
    );
    const custom = BrowserToolboxCreateCommandRegistry([
      {
        name: "upstreamCommand",
        desc: "Upstream",
        group: "tabs",
        background: true,
        topFrame: false,
        noRepeat: true,
        repeatLimit: 10,
        supportedInputs: ["keyboard"],
      },
    ]);
    assert.equal("background", custom[0].execution);
    assert.isTrue(custom[0].dangerous);
    const customRegistry = new BrowserToolboxCommandRegistryClass(custom);
    assert.isTrue(
      customRegistry.validateBinding({
        commandName: "upstreamCommand",
        source: "keyboard",
      }).ok,
    );
    assert.isFalse(
      customRegistry.validateBinding({
        commandName: "upstreamCommand",
        source: "mouseGesture",
      }).ok,
    );
    assert.isFalse(
      registry.validateBinding({
        commandName: "BrowserToolbox.openLinkForeground",
        source: "superDrag",
        context: "IMAGE",
      }).ok,
    );
    assert.isTrue(
      registry.validateBinding({
        commandName: "BrowserToolbox.openLinkForeground",
        source: "superDrag",
        context: "LINK",
      }).ok,
    );

    const fallback = BrowserToolboxCreateCommandRegistry([]);
    const fallbackLink = fallback.find((command) =>
      command.name === "BrowserToolbox.openLinkForeground"
    );
    const fallbackSearch = fallback.find((command) =>
      command.name === "BrowserToolbox.searchSelection"
    );
    assert.equal(["superDrag"], fallbackLink.supportedInputs);
    assert.equal(["link"], fallbackLink.requiredContext);
    assert.equal(["selection"], fallbackSearch.requiredContext);
    assert.equal("enum", fallbackSearch.optionSchema.disposition.type);

    assert.throwsError(() =>
      BrowserToolboxCreateCommandRegistry([
        { name: "duplicate", desc: "One" },
        { name: "duplicate", desc: "Two" },
      ])
    );
  });

  should("复制当前页可选手势、无默认绑定，保存后重载仍保留", async () => {
    const registry = BrowserToolboxCommandRegistry;
    const commandName = "BrowserToolbox.copyPageLink";
    assert.isTrue(registry.validateBinding({ commandName, source: "mouseGesture", options: {} }).ok);
    for (const source of ["superDrag", "wheel", "rocker"]) {
      assert.isFalse(registry.validateBinding({ commandName, source, options: {} }).ok);
    }
    const defaults = BrowserToolboxSettingsSchema.DEFAULT_SETTINGS;
    assert.isFalse(defaults.mouse.bindings.some((binding) => binding.commandName === commandName));
    const document = new JSDOM("<!doctype html><select></select>").window.document;
    const editor = new BrowserToolboxBindingEditor.BindingEditor({
      documentRef: document, getSettings: () => defaults, getRegistry: () => registry,
      message: (key) => key,
    });
    const select = document.querySelector("select");
    editor.commandOptions(select, "scrollDown", "mouseGesture");
    assert.isTrue([...select.options].some((option) => option.value === commandName));
    editor.commandOptions(select, "scrollDown", "wheel");
    assert.isFalse([...select.options].some((option) => option.value === commandName));

    let saved;
    const storage = {
      sync: null,
      areaForSettings: () => "local",
      writeSettings: async (value) => saved = structuredClone(value),
      readSettings: async () => ({ value: structuredClone(saved), legacy: false, area: "local" }),
      readSessionOverrides: async () => ({ value: {}, legacy: false }),
      writeMigrationBackup: async () => {},
      restoreSettings: async () => {},
    };
    const binding = { id: "copy-page-test", enabled: true, pattern: ["D", "L", "D"], commandName, options: {} };
    const settings = BrowserToolboxSettingsSchema.clone(defaults);
    settings.mouse.bindings.push(binding);
    const repository = new BrowserToolboxSettingsRepository(storage, null);
    await repository.setSettings(settings, registry);
    const reloaded = new BrowserToolboxSettingsRepository(storage, null);
    reloaded.listenerInstalled = true;
    const result = await reloaded.load(registry);
    assert.equal(binding, result.mouse.bindings.find((item) => item.id === binding.id));
  });
});
