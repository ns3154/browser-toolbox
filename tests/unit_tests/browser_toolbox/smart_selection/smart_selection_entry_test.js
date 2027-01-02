// SPDX-License-Identifier: GPL-3.0-or-later
// 入口只携带交互身份和类型；选区正文留在来源文档。
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../lib/browser_toolbox/protocol/command_definitions.js";
import "../../../../lib/browser_toolbox/protocol/command_center.js";
import "../../../../lib/browser_toolbox/runtime/page_command_executor.js";
import "../../../../content_scripts/mouse/direction_quantizer.js";
import "../../../../content_scripts/mouse/gesture_recognizer.js";
import "../../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js";
import { defaultKeyMappings, KeyMappingsParser } from "../../../../background_scripts/commands.js";
import { handleCommandPanel } from "../../../../background_scripts/browser_toolbox/commands/command_panel.js";

const savedController = globalThis.BrowserToolboxMouseController;
const savedDomFlag = globalThis.vimiumDomTestsAreRunning;
globalThis.vimiumDomTestsAreRunning = true;
await import("../../../../content_scripts/mouse/mouse_controller.js?smart-selection-entry-test");
const MouseController = globalThis.BrowserToolboxMouseController;
globalThis.BrowserToolboxMouseController = savedController;
globalThis.vimiumDomTestsAreRunning = savedDomFlag;

context("智能划词入口", () => {
  should("自定义映射不改变默认键位，拖拽只接受所选文字上下文", () => {
    const registry = BrowserToolboxCommandRegistry;
    const keyboard = registry.getCommand("BrowserToolbox.openSmartSelection");
    const drag = registry.getCommand("BrowserToolbox.smartSelectionFromDrag");
    assert.equal(["keyboard", "ui"], keyboard.supportedInputs);
    assert.equal(["superDrag"], drag.supportedInputs);
    assert.equal(["selection"], drag.requiredContext);
    assert.isTrue(keyboard.countPolicy.noRepeat && drag.countPolicy.noRepeat);
    const parsed = KeyMappingsParser.parse("map z BrowserToolbox.openSmartSelection", false);
    assert.equal([], parsed.validationErrors);
    assert.equal("BrowserToolbox.openSmartSelection", parsed.keyToRegistryEntry.z.command);
    assert.isTrue(parsed.keyToRegistryEntry.z.noRepeat);
    assert.isFalse(Object.values(defaultKeyMappings).includes("BrowserToolbox.openSmartSelection"));
    assert.isTrue(
      registry.validateBinding({
        commandName: drag.name,
        source: "superDrag",
        context: "SELECTED_TEXT",
      }).ok,
    );
    for (
      const [source, context] of [["superDrag", "LINK"], ["superDrag", "IMAGE"], [
        "keyboard",
        "SELECTED_TEXT",
      ]]
    ) {
      assert.isFalse(registry.validateBinding({ commandName: drag.name, source, context }).ok);
    }
  });

  should("sel 精确命令别名优先于标题前缀，但不抢精确标题或改变工具别名顺序", () => {
    const command = BrowserToolboxCommandDefinitions.getCommand(
      "BrowserToolbox.openSmartSelection",
    );
    const entries = BrowserToolboxCommandCenter.createEntries({ commands: [command] });
    const alias = entries[0];
    const prefix = { id: "command:other", kind: "command", title: "Selection" };
    const exact = { id: "command:exact", kind: "command", title: "sel" };
    const tool = { id: "tool:other", kind: "tool", title: "Other", exactSearchAliases: ["sel"] };
    assert.equal(
      [exact.id, alias.id, prefix.id, tool.id],
      BrowserToolboxCommandCenter.searchEntries([tool, prefix, alias, exact], "sel").map((entry) =>
        entry.id
      ),
    );
  });

  should("页面执行器按来源转发交互标记，拒绝错误来源，正文不进入命令", async () => {
    const received = [];
    stub(globalThis, "BrowserToolboxRuntimeHostInstance", null);
    stub(globalThis, "BrowserToolboxSmartSelection", {
      async open(request) {
        received.push(request);
        return true;
      },
    });
    const api = BrowserToolboxCommandInvocation;
    const execute = BrowserToolboxPageCommandExecutorInstance.execute.bind(
      BrowserToolboxPageCommandExecutorInstance,
    );
    const keyboard = api.createInvocation("BrowserToolbox.openSmartSelection", {}, {
      type: "keyboard",
    }, {});
    const panel = api.createInvocation("BrowserToolbox.openSmartSelection", {}, { type: "ui" }, {
      smartSelectionInteractionId: "panel-test-123",
    });
    const drag = api.createInvocation("BrowserToolbox.smartSelectionFromDrag", {}, {
      type: "superDrag",
    }, { selectionContext: "SELECTED_TEXT" });
    assert.isTrue((await execute(keyboard)).ok);
    assert.isTrue((await execute(panel)).ok);
    assert.isTrue((await execute(drag)).ok);
    assert.equal([{ trigger: "keyboard" }, { trigger: "panel", interactionId: "panel-test-123" }, {
      trigger: "drag",
    }], received);
    assert.isFalse((await execute({ ...drag, context: { selectionContext: "LINK" } })).ok);
    assert.isFalse((await execute({ ...keyboard, source: { type: "mouseGesture" } })).ok);
    assert.isFalse(JSON.stringify([keyboard, panel, drag]).includes("selectedText"));
  });

  should("只有当前活动页的已绑定内嵌面板能列出并执行划词", async () => {
    const url = "https://example.test/article";
    const tab = { id: 7, active: true, url, title: "Example" };
    stub(chrome.runtime, "getURL", (path) => `chrome-extension://test/${path}`);
    stub(chrome.tabs, "get", async () => ({ ...tab }));
    stub(chrome, "webNavigation", { getFrame: async () => ({ documentId: "doc-1", url }) });
    let sent;
    const dependencies = {
      component: { component: "commandPanel" },
      commands: () => BrowserToolboxCommandRegistry.listCommands(),
      settings: async () => true,
      dispatch: async (invocation, sender, revalidate) => {
        await revalidate();
        sent = { invocation, sender };
        return { ok: true };
      },
    };
    const sender = { url: chrome.runtime.getURL("pages/command_panel_page.html"), tab, frameId: 3 };
    const target = { frameId: 0, documentId: "doc-1", url, tabUrl: url };
    const request = {
      target,
      smartSelectionAvailable: true,
      smartSelectionInteractionId: "panel-test-123",
    };
    const commandName = "BrowserToolbox.openSmartSelection";
    const open = await handleCommandPanel({ ...request, action: "open" }, sender, dependencies);
    assert.isTrue(open.commands.some((entry) => entry.name === commandName));
    const noSelection = await handleCommandPanel(
      { ...request, action: "open", smartSelectionAvailable: false },
      sender,
      dependencies,
    );
    assert.isFalse(noSelection.commands.some((entry) => entry.name === commandName));
    const execute = await handleCommandPanel(
      { ...request, action: "execute", commandName },
      sender,
      dependencies,
    );
    assert.isTrue(execute.ok);
    assert.equal("panel-test-123", sent.invocation.context.smartSelectionInteractionId);
    assert.equal("doc-1", sent.sender.commandPanelDocumentId);
    assert.isFalse(JSON.stringify(sent.invocation).includes("selectedText"));
    assert.equal(
      "NO_MATCHING_ELEMENT",
      (await handleCommandPanel(
        { ...request, action: "execute", commandName, smartSelectionAvailable: false },
        sender,
        dependencies,
      )).code,
    );
    const owned = {
      ...sender,
      frameId: 0,
      url: chrome.runtime.getURL("pages/command_center.html"),
    };
    assert.equal(
      "NO_MATCHING_ELEMENT",
      (await handleCommandPanel(
        { ...request, target: { ...target, tabId: 7 }, action: "execute", commandName },
        owned,
        dependencies,
      )).code,
    );
    tab.active = false;
    assert.equal(
      "NO_MATCHING_ELEMENT",
      (await handleCommandPanel(
        { ...request, action: "execute", commandName },
        sender,
        dependencies,
      )).code,
    );
  });

  should("划词捕获失败不阻断已有拖拽；成功时只交付类型给页面执行器", async () => {
    const binding = {
      id: "smart",
      enabled: true,
      context: "SELECTED_TEXT",
      pattern: ["U"],
      commandName: "BrowserToolbox.smartSelectionFromDrag",
      options: {},
    };
    const ordinary = {
      id: "search",
      enabled: true,
      context: "SELECTED_TEXT",
      pattern: ["R"],
      commandName: "BrowserToolbox.searchSelection",
      options: {},
    };
    let chosen = ordinary, captured = false;
    const executed = [], dispatched = [];
    stub(globalThis, "BrowserToolboxSmartSelection", {
      captureDrag: () => captured,
      finishDrag: () => captured,
      cancelDrag() {},
    });
    stub(globalThis, "BrowserToolboxDragContextClassifier", {
      selectedTextAtTarget: () => "合成样本",
    });
    stub(
      globalThis,
      "BrowserToolboxSuperDragController",
      class {
        constructor(settings) {
          this.settings = settings;
          this.context = { type: "SELECTED_TEXT", selectedText: "合成样本" };
        }
        pointerDown() {
          return true;
        }
        pointerUp() {
          return { active: true, context: this.context, binding: chosen };
        }
        cancel() {}
      },
    );
    stub(globalThis, "BrowserToolboxPageExecutor", async (invocation) => executed.push(invocation));
    const controller = new MouseController({ defaultView: { getSelection: () => ({}) } });
    controller.settings = {
      general: { enabled: true },
      mouse: { triggerButton: 2 },
      superDrag: { enabled: true, bindings: [binding, ordinary] },
      tools: { enabled: true },
      effectiveModules: {},
    };
    controller.guard = { clearPending() {}, clearNativeMenuRetry() {} };
    controller.overlay = { hide() {}, isCancelPoint: () => false };
    controller.dispatchBinding = (...args) => dispatched.push(args);
    const event = () => ({
      button: 0,
      buttons: 1,
      clientX: 20,
      clientY: 20,
      target: {},
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    });
    controller.onPointerDown(event());
    assert.isTrue(Boolean(controller.drag));
    controller.drag.active = true;
    await controller.onPointerUp(event());
    assert.equal(1, dispatched.length);
    assert.equal(0, executed.length);
    chosen = binding;
    controller.onPointerDown(event());
    controller.drag.active = true;
    const unsupported = event();
    await controller.onPointerUp(unsupported);
    assert.isFalse(unsupported.defaultPrevented);
    assert.equal(0, executed.length);
    captured = true;
    controller.onPointerDown(event());
    controller.drag.active = true;
    await controller.onPointerUp(event());
    assert.equal(1, executed.length);
    assert.equal("SELECTED_TEXT", executed[0].context.selectionContext);
    assert.isFalse(JSON.stringify(executed[0]).includes("合成样本"));
    assert.equal(1, dispatched.length);
  });

  should("仅已激活且精确绑定划词的上拖阻止再次划选", () => {
    const binding = {
      id: "smart",
      enabled: true,
      context: "SELECTED_TEXT",
      pattern: ["U"],
      commandName: "BrowserToolbox.smartSelectionFromDrag",
      options: {},
    };
    const controller = new MouseController({});
    controller.settings = {
      general: { enabled: true },
      tools: { enabled: true },
      effectiveModules: {},
    };
    controller.overlay = { isCancelPoint: () => false };
    controller.smartSelectionDragCaptured = true;
    const points = [{ x: 100, y: 100 }, { x: 100, y: 85 }];
    controller.drag = {
      active: true,
      context: { type: "SELECTED_TEXT" },
      settings: { bindings: [binding] },
      session: { lastPattern: [], sampler: { getPoints: () => points } },
    };
    assert.isTrue(controller.shouldBlockSmartDragSelection());
    controller.drag.session.lastPattern = ["U", "R"];
    assert.isFalse(controller.shouldBlockSmartDragSelection());
    controller.drag.session.lastPattern = ["R"];
    assert.isFalse(controller.shouldBlockSmartDragSelection());
    controller.drag.session.lastPattern = ["U"];
    controller.drag.settings.bindings[0] = { ...binding, enabled: false };
    assert.isFalse(controller.shouldBlockSmartDragSelection());
    controller.drag.settings.bindings[0] = binding;
    controller.drag.active = false;
    assert.isFalse(controller.shouldBlockSmartDragSelection());
  });
});
