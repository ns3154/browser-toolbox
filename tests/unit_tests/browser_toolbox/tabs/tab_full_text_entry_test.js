// SPDX-License-Identifier: GPL-3.0-or-later
// 全文搜索入口不得携带查询、正文或任意 URL，也不能改变原有默认键位。
import "../../test_helper.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../lib/browser_toolbox/protocol/message_protocol.js";
import "../../../../lib/browser_toolbox/protocol/command_center.js";
import "../../../../lib/browser_toolbox/runtime/page_command_executor.js";
import "../../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js";
import "../../../../background_scripts/browser_toolbox/commands/browser_command_adapter.js";
import "../../../../background_scripts/browser_toolbox/commands/command_dispatcher.js";
import "../../../../background_scripts/browser_toolbox/commands/document_authority.js";
import "../../../../pages/tab_list/tab_list.js";
import "../../../../lib/settings.js";
import "../../../../lib/keyboard_utils.js";
import "../../../../content_scripts/mode.js";
import "../../../../content_scripts/mode_key_handler.js";
import "../../../../content_scripts/marks.js";
import "../../../../content_scripts/link_hints.js";
import "../../../../content_scripts/vomnibar.js";
import "../../../../content_scripts/mode_normal.js";
import { defaultKeyMappings, KeyMappingsParser } from "../../../../background_scripts/commands.js";
import { handleCommandPanel } from "../../../../background_scripts/browser_toolbox/commands/command_panel.js";
import { captureFullTextPopupSource } from "../../../../pages/command_center/command_center.js";

context("标签全文搜索入口", () => {
  should("精确 ft 排序、自定义映射与严格命令上下文", () => {
    const name = "BrowserToolbox.openTabFullTextSearch";
    const registry = BrowserToolboxCommandRegistry;
    const command = registry.getCommand(name);
    assert.equal(["keyboard", "ui"], command.supportedInputs);
    assert.isTrue(command.countPolicy.noRepeat);
    assert.equal("background", command.execution);
    const parsed = KeyMappingsParser.parse(`map z ${name}`, false);
    assert.equal([], parsed.validationErrors);
    assert.equal(name, parsed.keyToRegistryEntry.z.command);
    assert.isFalse(Object.values(defaultKeyMappings).includes(name));
    const alias = BrowserToolboxCommandCenter.createEntries({ commands: [command] })[0];
    const exact = { id: "command:exact", kind: "command", title: "ft" };
    const prefix = { id: "command:prefix", kind: "command", title: "FT extra" };
    const tool = { id: "tool:x", kind: "tool", title: "Other", exactSearchAliases: ["ft"] };
    assert.equal(
      [exact.id, alias.id, prefix.id, tool.id],
      BrowserToolboxCommandCenter.searchEntries([tool, prefix, alias, exact], "ft").map((item) =>
        item.id
      ),
    );
    const api = BrowserToolboxCommandInvocation;
    for (
      const context of [{ query: "x" }, { selectedText: "x" }, { pageUrl: "https://example.test/" }]
    ) {
      const invocation = api.createInvocation(name, {}, { type: "ui" }, context);
      assert.isFalse(api.validateInvocation(invocation, registry).ok);
    }
    assert.isTrue(
      api.validateInvocation(
        api.createInvocation(name, {}, { type: "ui" }, {
          tabId: 2,
          sourceFrameId: 0,
          topFrame: true,
        }),
        registry,
      ).ok,
    );
    assert.isFalse(
      api.validateInvocation(
        api.createInvocation(name, { query: "x" }, { type: "ui" }, {}),
        registry,
      ).ok,
    );
  });

  should("独立中心的伪造目标不会变为来源，页内面板只转交真实标签", async () => {
    const name = "BrowserToolbox.openTabFullTextSearch";
    const url = "https://example.test/";
    const tab = { id: 7, windowId: 1, active: true, url };
    stub(chrome.runtime, "getURL", (path) => `chrome-extension://test/${path}`);
    stub(chrome.tabs, "get", async () => tab);
    stub(chrome, "webNavigation", { getFrame: async () => ({ documentId: "doc", url }) });
    const calls = [];
    const dependencies = {
      component: { component: "commandPanel" },
      commands: () => BrowserToolboxCommandRegistry.listCommands(),
      settings: async () => true,
      dispatch: async (invocation, sender, revalidate) => {
        await revalidate();
        calls.push({ invocation, sender });
        return { ok: true };
      },
    };
    const embedded = {
      url: chrome.runtime.getURL("pages/command_panel_page.html"),
      tab,
      frameId: 2,
    };
    const target = { tabId: tab.id, frameId: 0, documentId: "doc", url, tabUrl: url };
    await handleCommandPanel(
      { action: "execute", commandName: name, target },
      embedded,
      dependencies,
    );
    assert.equal(tab.id, calls.at(-1).sender.fullTextPanelTab.id);
    assert.equal("doc", calls.at(-1).sender.fullTextPanelTab.documentId);
    assert.isFalse(Object.hasOwn(calls.at(-1).invocation.context, "pageUrl"));
    const owned = {
      url: chrome.runtime.getURL("pages/command_center.html"),
      tab: { id: 20 },
      frameId: 0,
    };
    await handleCommandPanel({ action: "execute", commandName: name, target }, owned, dependencies);
    assert.equal(null, calls.at(-1).sender.fullTextPanelTab);
    const opened = [];
    stub(globalThis, "BrowserToolboxTabFullTextSearchInstance", {
      async openCommand(value) {
        opened.push(value);
        return { ok: true };
      },
      async takePopupPanel() {
        return null;
      },
    });
    const adapter = new BrowserToolboxBrowserCommandAdapter({});
    await adapter.execute(calls.at(-1).invocation, calls.at(-1).sender);
    assert.equal(null, opened.at(-1).tab);
    assert.isFalse(Object.hasOwn(opened.at(-1), "showClips"));
    const count = calls.length;
    for (const [commandName, managementView] of [
      [name, "workspace"], [name, "images"], [name, "highlight"], [name, "tables"],
      ["BrowserToolbox.showTabList", "clips"], ["BrowserToolbox.showTabList", "closeDuplicates"],
      ["closeTabsOnRight", "duplicates"], [name, { view: "clips" }],
    ]) {
      const rejected = await handleCommandPanel(
        { action: "execute", commandName, target, managementView }, embedded, dependencies,
      );
      assert.equal("INVALID_OPTIONS", rejected.code);
    }
    assert.equal(count, calls.length);
    await handleCommandPanel(
      { action: "execute", commandName: name, target, managementView: "clips" }, embedded, dependencies,
    );
    assert.equal({}, calls.at(-1).invocation.options);
    await adapter.execute(calls.at(-1).invocation, calls.at(-1).sender);
    assert.equal(tab.id, opened.at(-1).tab.id);
    assert.isTrue(opened.at(-1).showClips);
  });

  should("真实 V1 和 V2 键盘消息只携带对应的安全上下文", () => {
    const name = "BrowserToolbox.openTabFullTextSearch";
    const identity = { documentId: "doc-a", runtimeEpoch: 4, incognito: false };
    const host = { state: "active", context: identity, runtimeEpoch: 4, interactionEpoch: 9 };
    stub(globalThis, "BrowserToolboxRuntimeHostInstance", host);
    stub(globalThis, "frameId", 0);
    stub(globalThis, "location", { href: "https://example.test/private" });
    let current;
    stub(BrowserToolboxPageCommandExecutorInstance, "invoke", (value) => current = value);
    stub(Utils, "isFirefox", () => false);
    NormalMode.prototype.commandHandler({ command: { command: name, options: {} }, count: null });
    assert.equal(2, current.protocolVersion);
    assert.equal({ sourceFrameId: 0, interactionEpoch: 9 }, current.context);
    assert.equal(identity, current.identity);
    assert.isTrue(
      BrowserToolboxCommandInvocation.validateInvocation(
        current,
        BrowserToolboxCommandRegistry,
        { keyboardTrusted: true },
      ).ok,
    );

    let message;
    stub(Utils, "isFirefox", () => true);
    stub(chrome.runtime, "sendMessage", (value) => {
      message = value;
    });
    NormalMode.prototype.commandHandler({ command: { command: name, options: {} }, count: null });
    assert.equal(1, message.invocation.protocolVersion);
    assert.equal({ topFrame: true }, message.invocation.context);
    assert.isTrue(
      BrowserToolboxCommandInvocation.validateInvocation(
        message.invocation,
        BrowserToolboxCommandRegistry,
      ).ok,
    );
    NormalMode.prototype.commandHandler({
      command: { command: "BrowserToolbox.openSmartSelection", options: {} },
      count: null,
    });
    assert.equal("https://example.test/private", message.invocation.context.pageUrl);
  });

  should("V2 交互代次接受安全整数，拒绝伪造文本、网址和非数值", () => {
    const api = BrowserToolboxCommandInvocation, registry = BrowserToolboxCommandRegistry;
    const make = (context, options = {}) =>
      api.createV2(
        "BrowserToolbox.openTabFullTextSearch",
        options,
        { type: "keyboard" },
        context,
        1,
        { identity: { documentId: "doc-a", runtimeEpoch: 4, incognito: false } },
      );
    const validate = (value) => api.validateInvocation(value, registry, { keyboardTrusted: true });
    assert.isTrue(validate(make({ sourceFrameId: 0, interactionEpoch: 0 })).ok);
    assert.isTrue(
      validate(make({ sourceFrameId: 2, interactionEpoch: 9, sourcePlanVersion: 1 })).ok,
    );
    for (const value of [undefined, null, -1, 1.5, NaN, Infinity, "9", {}, []]) {
      assert.isFalse(validate(make({ sourceFrameId: 0, interactionEpoch: value })).ok);
    }
    for (
      const context of [
        { sourceFrameId: "0" },
        { tabId: -1 },
        { topFrame: "true" },
        { sourcePlanVersion: null },
        { selectedText: "x" },
        { query: "x" },
        { pageUrl: "https://example.test/" },
        { linkUrl: "https://example.test/" },
        { arbitrary: 1 },
      ]
    ) assert.isFalse(validate(make(context)).ok);
    assert.isFalse(validate(make({ sourceFrameId: 0 }, { query: "x" })).ok);
    assert.isFalse(validate(make({ sourceFrameId: 0 }, { arbitrary: "x" })).ok);
    assert.isFalse(
      api.validateInvocation(
        api.createInvocation("BrowserToolbox.openTabFullTextSearch", {}, { type: "keyboard" }, {
          interactionEpoch: 0,
        }),
        registry,
      ).ok,
    );
  });

  should("后台命令回执必须仍属于发起文档与运行代次", async () => {
    const api = BrowserToolboxCommandInvocation;
    const identity = { documentId: "doc-a", runtimeEpoch: 4, incognito: false };
    const invocation = api.createV2(
      "BrowserToolbox.openTabFullTextSearch",
      {},
      { type: "keyboard" },
      { sourceFrameId: 0, interactionEpoch: 3 },
      1,
      { identity },
    );
    const host = { state: "active", context: { documentId: "doc-a" }, runtimeEpoch: 4 };
    stub(globalThis, "BrowserToolboxRuntimeHostInstance", host);
    let responseDocument = "doc-a";
    stub(chrome.runtime, "sendMessage", async (message) => {
      assert.equal(identity, message.identity);
      assert.equal(invocation.requestId, message.requestId);
      assert.equal(invocation.context, message.payload.invocation.context);
      return {
        ok: true,
        code: "OK",
        requestId: message.requestId,
        documentId: responseDocument,
        runtimeEpoch: identity.runtimeEpoch,
      };
    });
    assert.isTrue((await BrowserToolboxPageCommandExecutorInstance.invoke(invocation)).ok);
    responseDocument = "doc-b";
    assert.equal(
      "RESULT_UNKNOWN",
      (await BrowserToolboxPageCommandExecutorInstance.invoke(invocation)).code,
    );
    host.runtimeEpoch = 5;
    assert.equal(
      "STALE_RUNTIME",
      (await BrowserToolboxPageCommandExecutorInstance.invoke(invocation)).code,
    );
  });

  should("V2 实际消息与后台分发仍必须通过原生文档身份核验", async () => {
    const values = {};
    const frames = new Map([["doc-a", { documentId: "doc-a", documentLifecycle: "active" }]]);
    const native = {
      runtime: { id: "test", getURL: (page) => `chrome-extension://test/${page}` },
      storage: {
        session: {
          get: async (key) => ({ [key]: values[key] }),
          set: async (items) => Object.assign(values, items),
        },
      },
      webNavigation: { getFrame: async ({ documentId }) => frames.get(documentId) || null },
    };
    const sender = {
      id: "test",
      url: "https://example.test/",
      documentId: "doc-a",
      frameId: 0,
      tab: { id: 7, windowId: 2, incognito: false },
    };
    const authority = new BrowserToolboxDocumentAuthority(native, Date.now, [{ planVersion: 1 }]);
    await authority.register(sender, 4, 1);
    let executed = 0;
    const dispatcher = new BrowserToolboxCommandDispatcher({
      registry: BrowserToolboxCommandRegistry,
      browserAdapter: {
        async execute(invocation, actualSender) {
          assert.equal(sender, actualSender);
          assert.equal(3, invocation.context.interactionEpoch);
          executed++;
          return { ok: true, code: "OK" };
        },
      },
      backgroundCommands: {},
    });
    const host = {
      state: "active",
      context: { documentId: "doc-a" },
      runtimeEpoch: 4,
    };
    stub(globalThis, "BrowserToolboxRuntimeHostInstance", host);
    stub(chrome.runtime, "sendMessage", async (request) => {
      let result;
      try {
        const record = await authority.verify(request.identity, sender);
        result = await dispatcher.dispatch(
          request.payload.invocation,
          sender,
          record,
          () => authority.verify(request.identity, sender),
        );
      } catch (error) {
        result = { ok: false, code: error.code };
      }
      return {
        ...result,
        requestId: request.requestId,
        documentId: request.identity.documentId,
        runtimeEpoch: request.identity.runtimeEpoch,
      };
    });
    const api = BrowserToolboxCommandInvocation;
    const invocation = api.createV2(
      "BrowserToolbox.openTabFullTextSearch",
      {},
      { type: "keyboard" },
      { sourceFrameId: 0, interactionEpoch: 3 },
      1,
      { identity: { documentId: "doc-a", runtimeEpoch: 4, incognito: false } },
    );
    assert.isTrue((await BrowserToolboxPageCommandExecutorInstance.invoke(invocation)).ok);
    assert.equal(1, executed);
    frames.get("doc-a").documentLifecycle = "cached";
    assert.equal(
      "STALE_DOCUMENT",
      (await BrowserToolboxPageCommandExecutorInstance.invoke(invocation)).code,
    );
    assert.equal(1, executed);
    frames.get("doc-a").documentLifecycle = "active";
    const forged = { ...invocation, identity: { ...invocation.identity, documentId: "doc-b" } };
    host.context.documentId = "doc-b";
    assert.equal(
      "PERMISSION_DENIED",
      (await BrowserToolboxPageCommandExecutorInstance.invoke(forged)).code,
    );
    assert.equal(1, executed);
  });

  should("弹窗命令中心仅捕获真实活动标签快照并交后台绑定", async () => {
    const tab = {
      id: 12,
      windowId: 3,
      active: true,
      incognito: false,
      url: "https://example.test/",
    };
    let query;
    const api = {
      tabs: {
        query: async (value) => {
          query = value;
          return [tab];
        },
        get: async () => ({ ...tab }),
      },
      webNavigation: {
        getFrame: async () => ({ documentId: "doc-a", url: tab.url, documentLifecycle: "active" }),
      },
    };
    const { source, code } = await captureFullTextPopupSource(api);
    assert.equal({ active: true, currentWindow: true }, query);
    assert.equal(null, code);
    assert.equal("doc-a", source.documentId);
    assert.equal(12, source.tabId);
    assert.equal({ source: null, code: "SOURCE_CHANGED" },
      await captureFullTextPopupSource(api, 13));
    assert.equal({ source, code: null }, await captureFullTextPopupSource(api, 12));
    api.webNavigation.getFrame = async () => ({ documentId: "doc-b", url: "https://other.test/" });
    assert.equal("SOURCE_CHANGED", (await captureFullTextPopupSource(api)).code);

    let bound;
    stub(chrome.runtime, "getURL", (path) => `chrome-extension://test/${path}`);
    stub(globalThis, "BrowserToolboxTabFullTextSearchInstance", {
      async bindPopupPanel(value) {
        bound = value;
        return { ok: true };
      },
    });
    const sender = {
      id: "test",
      documentId: "popup-doc",
      frameId: 0,
      url: chrome.runtime.getURL("pages/command_center.html"),
    };
    const dependencies = { commands: () => [], settings: async () => true };
    await handleCommandPanel(
      { action: "open", target: {}, fullTextPopupSource: source },
      sender,
      dependencies,
    );
    assert.equal(sender, bound.sender);
    assert.equal(source, bound.source);
  });

  should("弹窗命令中心从本扩展页只传原生文档身份", async () => {
    const tab = {
      id: 12, windowId: 3, active: true, incognito: false,
      url: "chrome-extension://test/pages/tab_full_text_search.html?not-a-query#section",
    };
    const api = {
      tabs: { query: async () => [tab], get: async () => ({ ...tab }) },
      webNavigation: { getFrame: async () => ({
        documentId: "doc-extension", documentLifecycle: "active", url: tab.url,
      }) },
      runtime: {
        getURL: (path) => `chrome-extension://test/${path}`,
        getContexts: async () => [{
          contextType: "TAB", frameId: 0, tabId: tab.id, windowId: tab.windowId,
          incognito: false, documentId: "doc-extension", documentUrl: tab.url,
        }],
      },
    };
    assert.equal({ source: { tabId: 12, windowId: 3, documentId: "doc-extension", incognito: false }, code: null },
      await captureFullTextPopupSource(api));
    assert.equal({ source: null, code: "SOURCE_CHANGED" },
      await captureFullTextPopupSource(api, 13));
  });

  should("弹窗只使用后台领取的来源，独立中心空来源仍是合法命令", async () => {
    const name = "BrowserToolbox.openTabFullTextSearch";
    const popup = {
      id: "test",
      frameId: 0,
      documentId: "popup-doc",
      url: "chrome-extension://test/pages/command_center.html",
    };
    const source = {
      tabId: 7,
      windowId: 3,
      url: "https://example.test/",
      incognito: false,
      documentId: "doc-a",
    };
    let ref = { kind: "http", source };
    let seen;
    stub(globalThis, "BrowserToolboxTabFullTextSearchInstance", {
      async takePopupPanel({ sender }) {
        assert.equal(popup, sender);
        return ref;
      },
      async openCommand(value) {
        seen = value;
        return { ok: true };
      },
    });
    const adapter = new BrowserToolboxBrowserCommandAdapter({});
    const api = BrowserToolboxCommandInvocation;
    const invocation = api.createInvocation(name, {}, { type: "ui" }, {
      sourceFrameId: 0,
      topFrame: true,
    });
    assert.isTrue(api.validateInvocation(invocation, BrowserToolboxCommandRegistry).ok);
    assert.isTrue(
      (await adapter.execute(invocation, { fullTextPanelTab: null, fullTextPanelSender: popup }))
        .ok,
    );
    assert.equal(null, seen.tab);
    assert.equal(ref, seen.popupSource);
    assert.isTrue(ref === seen.popupSource);
    assert.equal(popup, seen.sender);
    ref = { kind: "extension", source: {
      tabId: 7, windowId: 3, documentId: "extension-doc", incognito: false,
    } };
    assert.isTrue(
      (await adapter.execute(invocation, { fullTextPanelTab: null, fullTextPanelSender: popup })).ok,
    );
    assert.isTrue(ref === seen.popupSource);
    assert.equal(null, seen.tab);
    assert.isFalse(Object.hasOwn(seen.popupSource.source, "url"));
  });

  should("独立命令中心伪 popup 参数不能领取原生弹窗来源", async () => {
    let takes = 0, opened;
    stub(globalThis, "BrowserToolboxTabFullTextSearchInstance", {
      async takePopupPanel() { takes++; return { kind: "http", source: {} }; },
      async openCommand(value) { opened = value; return { ok: false, code: "NO_SOURCE" }; },
    });
    const sender = {
      id: "test", frameId: 0, url: "chrome-extension://test/pages/command_center.html?popup=1&tabId=7",
      tab: { id: 20, windowId: 3, incognito: false },
    };
    const invocation = BrowserToolboxCommandInvocation.createInvocation(
      "BrowserToolbox.openTabFullTextSearch", {}, { type: "ui" }, { sourceFrameId: 0, topFrame: true },
    );
    const adapter = new BrowserToolboxBrowserCommandAdapter({});
    const result = await adapter.execute(invocation, { fullTextPanelTab: null, fullTextPanelSender: sender });
    assert.equal("NO_SOURCE", result.code);
    assert.equal(0, takes);
    assert.equal(null, opened.tab);
    assert.isFalse(Object.hasOwn(opened, "popupSource"));
  });

  should("勾选的原生文档身份必须与标签和浏览模式一致", async () => {
    const tab = { id: 5, windowId: 2, url: "https://example.test/", title: "A", incognito: false };
    const api = {
      tabs: { get: async () => ({ ...tab }) },
      webNavigation: {
        getFrame: async () => ({ documentId: "doc-a", url: tab.url, documentLifecycle: "active" }),
      },
    };
    const snapshot = await BrowserToolboxTabList.selectedDocumentSnapshot(tab, false, api);
    assert.equal("doc-a", snapshot.documentId);
    api.webNavigation.getFrame = async () => ({ documentId: "doc-b", url: "https://other.test/" });
    assert.equal(null, await BrowserToolboxTabList.selectedDocumentSnapshot(tab, false, api));
    assert.equal(null, await BrowserToolboxTabList.selectedDocumentSnapshot(tab, true, api));
  });
});
