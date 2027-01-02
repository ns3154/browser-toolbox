// SPDX-License-Identifier: GPL-3.0-or-later
// 复用真实注册表、菜单、会话令牌和工作台。标签、剪贴板和画布输出只留在测试内存中。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../unit_tests/test_chrome_stubs.js";
import "../../../lib/i18n.js";
import "../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_registry_validator.js";
import "../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../lib/browser_toolbox/protocol/command_definitions.js";
import "../../../lib/browser_toolbox/protocol/command_center.js";
import "../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../background_scripts/browser_toolbox/tools/tool_input_token_store.js";
import "../../../background_scripts/browser_toolbox/tools/tool_launcher.js";
import "../../../background_scripts/browser_toolbox/tools/tool_context_menu_manager.js";
import { SmartSelectionCoordinator } from "../../../background_scripts/browser_toolbox/smart_selection/smart_selection_coordinator.js";
import "../../../lib/browser_toolbox/tools/tool_catalog.js";
import "../../../pages/settings/tool_settings.js";
import "../../../pages/tools/tool_runtime.js";
import "../../../pages/tools/json_tool.js";
import "../../../pages/tools/tool_loader.js";
import { mountWorkbench } from "../../../pages/tools/workbench.js";
import { MAX_QR_BYTES } from "../../../pages/tools/qr_tool.js";
import { decodeQr } from "../../../pages/tools/qr_codec.js";

const registry = BrowserToolboxToolRegistry;
const qr = registry.get("qr.code");
const i18n = BrowserToolboxI18n;
const { createToolUrl } = BrowserToolboxToolLauncher;
chrome.runtime.getURL = (path) => "chrome-extension://fixture/" + path;

async function withPage(run, file = "tools/index.html") {
  const html = await Deno.readTextFile(new URL("../../../pages/" + file, import.meta.url));
  const dom = new JSDOM(html, { url: chrome.runtime.getURL("pages/" + file) });
  const win = dom.window;
  const saved = new Map();
  const session = new AbortController();
  const copies = [];
  try {
    for (const key of ["window", "document", "navigator", "Event"]) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
    }
    win.HTMLElement.prototype.scrollTo = () => {};
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (text) => Promise.resolve(copies.push(text)) },
    });
    await run((query) => document.querySelector(query), session, copies);
  } finally {
    session.abort();
    win.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

Deno.test("二维码静态注册、来源、文本预算与五语工具检索一致", () => {
  assert.equal(qr.route, "qr");
  assert.equal(qr.categoryId, "generate");
  assert.equal(qr.localOnly, true);
  assert.equal(qr.inputMode, "single");
  assert.equal(qr.maxInputBytes, MAX_QR_BYTES);
  assert.deepEqual(qr.capabilities, ["generate", "decode", "copy", "download"]);
  assert.deepEqual(qr.allowedSources, ["action", "selection", "command"]);
  assert.deepEqual(
    Object.keys(BrowserToolboxToolLoader.LOADERS).sort(),
    [...registry.TOOL_IDS].sort(),
  );
  assert.ok(Object.isFrozen(qr.exactSearchAliases));
  for (const source of ["page", "image", "link"]) {
    assert.equal(createToolUrl(qr.id, { source }), null);
  }
  for (const source of ["action", "command"]) {
    assert.equal(createToolUrl(qr.id, { source, token: "a".repeat(32) }), null);
    const url = new URL(createToolUrl(qr.id, { source }));
    assert.deepEqual(Object.fromEntries(url.searchParams), { tool: qr.id, source });
  }
  const commands = BrowserToolboxCommandCenter;
  const tools = registry.list({ source: "command" });
  const localize = i18n.message;
  for (
    const [locale, keyword] of Object.entries({
      en: "scanner",
      zh_CN: "扫码",
      zh_TW: "二維碼",
      ja: "スキャン",
      es: "escanear",
    })
  ) {
    i18n.setLocale(locale);
    const entries = commands.createEntries({
      commands: BrowserToolboxCommandDefinitions.listCommands(),
      tools,
      localize,
    });
    for (const key of [qr.titleKey, qr.descriptionKey, ...qr.keywordKeys]) {
      assert.notEqual(localize(key), key);
    }
    for (const query of [" QR ", "QRCode", keyword, localize(qr.titleKey)]) {
      assert.ok(registry.search(query, { localize }).includes(qr), locale);
      assert.equal(commands.searchEntries(entries, query)[0].id, "tool:qr.code", locale);
    }
  }
  i18n.setLocale("auto");
});

Deno.test("二维码设置可检索和独立勾选，导入后保留顺序且不改变默认项", () =>
  withPage(($) => {
    const settings = structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
    const controls = BrowserToolboxToolSettings;
    controls.render(settings);
    const search = $("#browser-tool-directory-search");
    search.value = "qrcode";
    search.dispatchEvent(new Event("input"));
    const row = $("#browser-tool-directory .browser-toolbox-tool-directory-item");
    assert.equal(
      row.querySelector("a").href,
      chrome.runtime.getURL("pages/tools/index.html?tool=qr.code&source=settings"),
    );
    const icon = row.querySelector("svg");
    assert.equal(icon.getAttribute("stroke"), "currentColor");
    assert.notEqual(
      icon.querySelector("path").getAttribute("d"),
      BrowserToolboxToolIcons.createIcon("code").querySelector("path").getAttribute("d"),
    );
    const input = $('#context-menu-tool-list input[data-tool-id="qr.code"]');
    assert.equal(input.checked, false);
    input.click();
    controls.readForm(settings);
    assert.deepEqual(BrowserToolboxToolRegistryValidator.validateSettingsToolIds(settings), []);
    const result = BrowserToolboxSettingsValidator.validate(
      settings,
      BrowserToolboxCommandDefinitions,
    );
    assert.deepEqual(result.errors, []);
    const migrations = BrowserToolboxSettingsMigrations;
    const imported = migrations.migrateExportPayload(migrations.createExportPayload(result.value));
    assert.equal(imported.ok, true);
    assert.deepEqual(imported.settings.tools.pinnedIds, [
      ...registry.DEFAULT_ACTION_TOOL_IDS,
    ]);
    assert.deepEqual(imported.settings.tools.contextMenu.toolIds, [
      ...registry.DEFAULT_CONTEXT_MENU_TOOL_IDS,
      qr.id,
    ]);
  }, "mouse_options.html"));

Deno.test("右键选区只交给绑定的二维码工作台一次，双侧对比接收器不改写普通文本", async () => {
  const launcher = BrowserToolboxToolLauncherInstance;
  const store = BrowserToolboxToolInputTokenStoreInstance;
  const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager();
  const source = { id: 8, windowId: 3, index: 0, incognito: false };
  const tab = { id: 9, incognito: false };
  const receiver = { id: "fixture", tab, frameId: 0, documentId: "receiver" };
  const coordinator = new SmartSelectionCoordinator({
    api: {
      runtime: { ...chrome.runtime, id: receiver.id },
      tabs: { get: () => Promise.resolve(tab) },
    },
    authority: { active: async () => {} },
  });
  const input = "  https://example.invalid/中文\r\n<原文>  ";
  const previous = launcher.tabs;
  const repo = globalThis.BrowserToolboxSettingsRepositoryInstance;
  const settings = structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
  try {
    globalThis.BrowserToolboxSettingsRepositoryInstance = {
      ensureLoaded: () => Promise.resolve(settings),
    };
    launcher.tabs = {
      create: (options) => Promise.resolve(Object.assign(tab, options)),
      get: () => Promise.resolve(tab),
      update: async (id, options) => {
        // 先绑定新建的空白页，随后才允许加载工作台。
        assert.equal(id, tab.id);
        assert.equal(tab.url, "about:blank");
        assert.equal(tab.active, false);
        const [record] = Object.values(await chrome.storage.session.get(null));
        assert.equal(record.target.tabId, id);
        assert.equal(record.target.windowId, source.windowId);
        return Object.assign(tab, options);
      },
    };
    const open = async (menuItemId, selectionText) => {
      const result = await manager.handleClick({ menuItemId, selectionText }, source);
      assert.equal(result.ok, true);
      assert.equal(tab.active, true);
      receiver.url = tab.url;
      const params = new URL(tab.url).searchParams;
      assert.equal(params.get("tool"), qr.id);
      assert.equal(params.get("source"), "selection");
      return params;
    };
    const params = await open("browser-toolbox.tool.qr.code", input);
    assert.deepEqual([...params.keys()].sort(), ["inputToken", "source", "tool"]);
    const token = params.get("inputToken");
    assert.match(token, /^[a-f0-9]{32}$/);
    const consume = async (sender) => {
      const value = await store.consume(
        token,
        qr.id,
        "selection",
        (record) => coordinator.authorizeInput(token, record, sender),
      );
      return value && coordinator.received(token, sender, value);
    };
    assert.equal(await consume({ ...receiver, tab: { ...tab, id: 10 } }), null);
    let receipts = 0;
    await withPage(async ($) => {
      let drawn;
      const canvas = document.defaultView.HTMLCanvasElement.prototype;
      canvas.getContext = () => ({ putImageData: (image) => drawn = image });
      canvas.toBlob = (callback) => callback(new Blob([], { type: "image/png" }));
      await mountWorkbench(
        qr,
        BrowserToolboxToolLoader.load(qr.id),
        params,
        () => consume(receiver),
        () => receipts++,
      );
      assert.equal(document.body.dataset.toolId, qr.id);
      assert.equal(document.title, i18n.message(qr.titleKey));
      assert.equal($("#tool-input").value, input.replace("\r\n", "\n"));
      assert.equal($("#tool-status").dataset.state, "valid");
      assert.equal(
        decodeQr({ pixels: drawn.data, width: drawn.width, height: drawn.height }),
        input,
      );
    });
    assert.equal(receipts, 1);
    assert.deepEqual(await chrome.storage.session.get(null), {});
    await withPage(async ($) => {
      await mountWorkbench(
        qr,
        BrowserToolboxToolLoader.load(qr.id),
        params,
        () => consume(receiver),
        () => receipts++,
      );
      assert.equal($("#tool-input").value, "");
      assert.equal($("#tool-status").textContent, i18n.message("toolTokenInvalid"));
      assert.equal($("#tool-copy").disabled, true);
    });
    assert.equal(receipts, 1);
    const shortcut = "browser-toolbox.configured-tool.qr.code";
    const limit = "码".repeat(776) + "ab";
    const exact = await open(shortcut, limit);
    assert.equal(exact.has("notice"), false);
    assert.match(exact.get("inputToken"), /^[a-f0-9]{32}$/);
    await store.discard(exact.get("inputToken"));
    for (
      const [selectionText, notice, key] of [
        ["", "empty-selection", "toolEmptySelection"],
        [limit + "x", "selection-too-large", "toolSelectionTooLarge"],
      ]
    ) {
      const next = await open(shortcut, selectionText);
      assert.equal(next.get("notice"), notice);
      assert.equal(next.has("inputToken"), false);
      await withPage(async ($) => {
        await mountWorkbench(qr, BrowserToolboxToolLoader.load(qr.id), next, assert.fail);
        assert.equal($("#tool-input").value, "");
        assert.equal($("#tool-status").textContent, i18n.message(key));
        assert.equal($("#tool-copy").disabled, true);
      });
    }
    assert.deepEqual(await chrome.storage.session.get(null), {});
    settings.tools.enabled = false;
    assert.equal((await launcher.open(qr.id, { source: "command" })).code, "PERMISSION_DENIED");
  } finally {
    launcher.tabs = previous;
    if (repo === undefined) delete globalThis.BrowserToolboxSettingsRepositoryInstance;
    else globalThis.BrowserToolboxSettingsRepositoryInstance = repo;
    await chrome.storage.session.clear();
  }
});

function mountQrSelection(session, consume, acknowledge) {
  return mountWorkbench(
    qr,
    BrowserToolboxToolLoader.load(qr.id),
    new URLSearchParams({ source: "selection", inputToken: "a".repeat(32) }),
    consume,
    acknowledge,
    { signal: session.signal },
  );
}

Deno.test("二维码选区迟到只确认一次，不能覆盖用户新输入或在清空后重填", async () => {
  for (const clear of [false, true]) {
    await withPage(async ($, session) => {
      const started = Promise.withResolvers(), selection = Promise.withResolvers();
      let receipts = 0;
      const ready = mountQrSelection(session, () => {
        started.resolve();
        return selection.promise;
      }, () => receipts++);
      await started.promise;
      const input = $("#tool-input");
      input.value = "刚输入的文本";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (clear) $("#tool-input-clear").click();
      selection.resolve({ toolId: qr.id, input: "较早的选区" });
      await ready;
      assert.equal(receipts, 1);
      assert.equal(input.value, clear ? "" : "刚输入的文本");
      assert.equal($("#tool-input-clear").disabled, clear);
    });
  }
});

Deno.test("二维码预填后可以立即清空，迟到的确认不能重启生成", () =>
  withPage(async ($, session) => {
    let receipts = 0;
    await mountQrSelection(session, () => ({ toolId: qr.id, input: "待清除" }), () => {
      receipts++;
      assert.equal($("#tool-input").value, "待清除");
      $("#tool-input-clear").click();
      assert.equal($("#tool-input").value, "");
    });
    assert.equal(receipts, 1);
    assert.equal($("#tool-input-clear").disabled, true);
    assert.equal($("#tool-status").textContent, "");
    assert.equal($("#tool-copy").disabled, true);
  }));

Deno.test("二维码确认回执迟到，不能中止用户随后选择的图片识别", () =>
  withPage(async ($, session) => {
    const started = Promise.withResolvers(), ack = Promise.withResolvers();
    const ready = mountQrSelection(session, () => ({ toolId: qr.id, input: "选区" }), () => {
      started.resolve();
      return ack.promise;
    });
    await started.promise;
    assert.equal($("#tool-input").value, "选区");
    $('[data-segment="qr-mode"] [data-value="decode"]').click();
    const picker = $("#tool-file");
    Object.defineProperty(picker, "files", {
      value: [new File(["合成图片"], "sample.png", { type: "image/png" })],
    });
    // 用内存桩控制顺序，先返回交接确认，再完成识别，不依赖 Worker 的实际耗时。
    const OriginalWorker = globalThis.Worker;
    const workers = [];
    try {
      globalThis.Worker = class {
        postMessage(request) {
          this.request = request;
          workers.push(this);
        }
        terminate() {
          this.stopped = true;
        }
      };
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      ack.resolve(true);
      await ready;
      assert.equal(workers.length, 1);
      const [reader] = workers;
      assert.equal(reader.request.mode, "decode");
      assert.ok(!reader.stopped);
      assert.equal($("#tool-status").textContent, i18n.message("toolQrProcessing"));
      assert.equal($("#tool-input-clear").disabled, false);
      $("#qr-source-preview").getContext = () => ({ putImageData() {} });
      const result = {
        pixels: new Uint8ClampedArray(16),
        width: 2,
        height: 2,
        source: { width: 2, height: 2 },
        text: "新图片的内容",
      };
      reader.onmessage({ data: { result } });
      await Promise.resolve();
      assert.equal($("#tool-output").textContent, result.text);
      assert.equal($("#tool-copy").disabled, false);
    } finally {
      globalThis.Worker = OriginalWorker;
    }
    session.abort();
    assert.equal($("#tool-input").value, "");
    assert.equal($("#tool-output").textContent, "");
    assert.equal($("#tool-copy").disabled, true);
  }));

Deno.test("二维码拒绝迟到的过期令牌，已撤销的工作台不会收取输入或发送回执", async () => {
  for (const abort of [false, true]) {
    await withPage(async ($, session) => {
      const ready = mountQrSelection(session, () => {
        if (abort) {
          session.abort();
          return { toolId: qr.id, input: "撤销后送达" };
        }
        $('[data-segment="qr-mode"] [data-value="decode"]').click();
        return null;
      }, assert.fail);
      if (abort) await assert.rejects(ready, /CANCELLED/);
      else await ready;
      assert.equal($("#tool-input").value, "");
      assert.equal($("#tool-status").textContent, "");
      assert.equal($("#tool-copy").disabled, true);
    });
  }
});

Deno.test("公共工作台仅在用户选择 JSON 空字符串原值时允许复制，授权失效后停止", () =>
  withPage(async ($, session, copies) => {
    let current = true;
    await mountWorkbench(
      registry.get("json.format"),
      BrowserToolboxToolLoader.load("json.format"),
      new URLSearchParams(),
      () => null,
      undefined,
      {
        initialInput: '{"empty":""}',
        signal: session.signal,
        isCurrent: () => current,
      },
    );
    const copy = () => {
      $('[data-json-key="empty"] .json-copy-options').click();
      $(".json-copy-value").click();
    };
    assert.deepEqual(copies, []);
    copy();
    assert.deepEqual(copies, [""]);
    current = false;
    copy();
    assert.deepEqual(copies, [""]);
  }));
