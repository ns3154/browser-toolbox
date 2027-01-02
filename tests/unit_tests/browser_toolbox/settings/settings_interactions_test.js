// SPDX-License-Identifier: GPL-3.0-or-later
// 在内存里加载完整设置页。使用实际的入口事件、表单、导入预览、校验器和双域提交服务。
import "../../test_helper.js";
import { JSDOM } from "jsdom";
import "../../../../lib/i18n.js";
import "../../../../lib/settings.js";
import "../../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../lib/browser_toolbox/protocol/command_invocation.js";
import "../../../../lib/browser_toolbox/protocol/message_protocol.js";
import "../../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../../lib/browser_toolbox/shared/popup_blocks.js";
import "../../../../lib/browser_toolbox/shared/regex_safety.js";
import "../../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../../lib/browser_toolbox/runtime/browser_startup.js";
import "../../../../lib/browser_toolbox/settings/settings_validator.js";
import "../../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../../lib/browser_toolbox/settings/settings_policy.js";
import "../../../../lib/browser_toolbox/settings/settings_migrations.js";
import "../../../../content_scripts/mouse/direction_quantizer.js";
import "../../../../pages/settings/settings_draft.js";
import "../../../../pages/settings/settings_commit_coordinator.js";
import "../../../../lib/browser_toolbox/settings/settings_application_service.js";
import "../../../../pages/settings/settings_sections.js";
import "../../../../pages/popup/popup_renderer.js";
import "../../../../pages/popup/popup_layout_builder.js";
import "../../../../lib/browser_toolbox/tools/tool_catalog.js";
import "../../../../pages/settings/tool_settings.js";
import "../../../../pages/settings/settings_navigation.js";
import "../../../../pages/settings/settings_change_summary.js";
import "../../../../pages/settings/settings_error_formatter.js";
import "../../../../pages/settings/site_rules_editor.js";
import "../../../../pages/settings/binding_editor.js";
import "../../../../pages/settings/settings_syntax.js";

context("设置页交互", () => {
  const origin = "https://docs.example.test";
  const review = "?siteMode=review&siteOrigin=" + encodeURIComponent(origin);
  const find = (selector) => document.querySelector(selector);
  const select = () => find("#site-rule-matching");
  const rows = () => [...document.querySelectorAll("#site-rules tr[data-rule-id]")];
  const undo = () => find('[data-builder-action="undo"]');
  const schema = BrowserToolboxSettingsSchema;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const defaultRules = [
    { pattern: origin + "/*", enabled: false, notes: "保留" },
    { id: "bt-view-rule-1", pattern: origin + "/docs/*", enabled: true },
    { id: " ", pattern: origin + "/private/*", modules: { mouse: false } },
    { id: "dup", matchType: "regex", pattern: "^https://docs\\.example\\.test/docs/" },
    { id: "dup", pattern: "https://other.example.test/*" },
  ];
  let pageNumber = 0;
  let writes;
  let templateRequests;
  let storageDescriptor;
  let scrolled;

  function input(field, value) {
    field.value = value;
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  }

  async function waitFor(check) {
    for (let i = 0; i < 50; i++) {
      if (check()) return;
      await tick();
    }
    assert.fail("设置页未到达预期状态 " + find("#settings-error").textContent);
  }

  async function openPage({ suffix = "#toolsOverview", opener, siteRules = defaultRules } = {}) {
    const dom = new JSDOM(await Deno.readTextFile("pages/mouse_options.html"), {
      url: "https://extension.test/pages/mouse_options.html" + suffix,
    });
    const win = dom.window;
    for (const key of ["window", "document", "history", "location", "Event", "Option"]) {
      stub(globalThis, key, win[key]);
    }
    storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: win.localStorage,
    });
    stub(globalThis, "addEventListener", win.addEventListener.bind(win));
    stub(globalThis, "matchMedia", () => ({ matches: true, addEventListener() {} }));
    scrolled = [];
    win.HTMLElement.prototype.scrollIntoView = function () {
      scrolled.push(this);
    };
    stub(
      globalThis,
      "BrowserToolboxGestureEditor",
      class {
        clear() {}
      },
    );
    templateRequests = [];
    stub(chrome.runtime, "sendMessage", async ({ action, input }) => {
      if (action === "readMarkdownPresets" || action === "saveMarkdownPresets") {
        templateRequests.push(action);
        return {
          ok: true,
          value: { revision: templateRequests.length, items: input?.items || [] },
        };
      }
      return [];
    });
    stub(chrome.tabs, "query", async () => []);
    stub(chrome.tabs, "getCurrent", async () => ({
      windowId: 4,
      incognito: false,
      ...(opener ? { openerTabId: 8 } : {}),
    }));
    stub(chrome.tabs, "get", async () => ({ id: 8, windowId: 4, incognito: false, ...opener }));

    // 无需命令列表和画布即可验证设置控制器。后台只接收合成快照，记录两条不同的写入路径。
    const settings = schema.mergeSettings({ general: { language: "en" }, siteRules });
    for (const section of ["mouse", "superDrag", "wheel", "rocker"]) {
      settings[section].bindings = [];
    }
    const keyboard = { _settings: { keyMappings: "", searchEngines: "", exclusionRules: [] } };
    stub(globalThis, "BrowserToolboxSettingsRepositoryInstance", {
      settings,
      getSettings() {
        return structuredClone(this.settings);
      },
      async ensureLoaded() {},
      async load() {},
      addEventListener() {},
    });
    stub(globalThis, "BrowserToolboxVimiumSettingsAdapterInstance", {
      isAvailable: () => true,
      getSettings: () => structuredClone(keyboard._settings),
      source: () => keyboard,
      async onLoaded() {},
      async load() {},
    });
    writes = [];
    const publish = (kind, request) => {
      writes.push({ kind, ...structuredClone(request) });
      return {
        revision: writes.length,
        keyboard: { ...keyboard._settings, ...request.legacyPatch },
        toolboxSource: { value: request.toolbox, area: "local" },
      };
    };
    stub(globalThis, "BrowserToolboxConfigurationClientInstance", {
      enabled: true,
      request: async () => [],
      importConfiguration: async (request) => publish("import", request),
      commit: async (request) => publish("save", request),
    });
    // 让每份独立文档都走一次真实脚本初始化，避免复用前一次的闭包、路由和草稿。
    await import("../../../../pages/settings/mouse_options.js?settings-test=" + ++pageNumber);
    document.dispatchEvent(new win.Event("DOMContentLoaded"));
    await waitFor(() => find('[data-settings-ready="true"]'));
    await tick();
  }

  should("目录定位、取消、仅存草稿、移走取消和完整恢复都不提前写入", async () => {
    await openPage({ suffix: "?toolsTab=tools&catalogBlock=tool%3Apage.markdown#toolsOverview" });
    const config = () => find('[data-catalog-id="page.markdown"] .bt-catalog-config');
    assert.equal(config(), document.activeElement);
    const choose = (value) => find('dialog[open] input[value="' + value + '"]').click();
    const action = (value) => find('[data-catalog-action="' + value + '"]').click();
    config().click();
    action("cancel");
    assert.isTrue(find("#save-settings").disabled);
    config().click();
    choose("drawer");
    action("draft");
    assert.isFalse(find("#save-settings").disabled);
    assert.isTrue(Boolean(find('[data-editor-row="tool:page.markdown"]')));
    find("#tools-tab-tools").click();
    assert.equal("drawer", config().dataset.zone);
    config().click();
    choose("remove");
    action("cancel");
    assert.equal("drawer", config().dataset.zone);
    config().click();
    choose("remove");
    action("draft");
    assert.isTrue(find("#save-settings").disabled);
    assert.equal(0, writes.length);
  });

  should("确认框仅暂选，放弃后恢复焦点，其他草稿不能通过目录一并保存", async () => {
    await openPage({ suffix: "?toolsTab=tools#toolsOverview" });
    const config = () => find('[data-catalog-id="page.markdown"] .bt-catalog-config');
    const action = (key) => find('[data-catalog-action="' + key + '"]');
    config().focus();
    config().click();
    find('dialog input[value="main"]').click();
    assert.isFalse(find(".bt-catalog-unsaved").hidden);
    assert.isFalse(action("save").hidden);
    assert.isTrue(find("#save-settings").disabled);
    action("discard").click();
    assert.equal(config(), document.activeElement);
    assert.isTrue(find("#save-settings").disabled);
    find("#global-show-hud").click();
    const changed = find("#global-show-hud").checked;
    config().click();
    assert.isTrue(action("save").hidden);
    assert.isFalse(find(".bt-catalog-impact + p").hidden);
    action("draft").click();
    undo().click();
    assert.equal(changed, find("#global-show-hud").checked);
    assert.isFalse(find("#save-settings").disabled);
    assert.equal(0, writes.length);
  });

  should("目录直接保存只追加一项，移走前说明影响并允许取消", async () => {
    await openPage({ suffix: "?toolsTab=tools#toolsOverview" });
    const config = () => find('[data-catalog-id="page.markdown"] .bt-catalog-config');
    config().click();
    find('[data-catalog-action="save"]').click();
    await waitFor(() =>
      writes.length === 1 && !find(".browser-toolbox-main").hasAttribute("inert")
    );
    assert.equal(defaultRules, writes[0].toolbox.siteRules);
    const layout = BrowserToolboxPopupBlocks.resolvePopupLayout(writes[0].toolbox.tools);
    assert.equal("tool:page.markdown", layout.drawer.at(-1).id);
    find("#tools-tab-tools").click();
    config().click();
    find('dialog input[value="remove"]').click();
    assert.equal(
      BrowserToolboxI18n.message("catalogRemoveHint"),
      find(".bt-catalog-impact").textContent,
    );
    find('[data-catalog-action="cancel"]').click();
    assert.equal(1, writes.length);
    assert.isTrue(find("#save-settings").disabled);
  });

  should("02 并排可整步撤销，取消首次同步不丢草稿，确认再保存", async () => {
    await openPage({ suffix: "?toolsTab=tools#toolsOverview" });
    const prompts = [];
    stub(globalThis, "confirm", (text) => {
      prompts.push(text);
      return prompts.length > 1;
    });
    const configure = () => find('[data-catalog-id="code.format"] .bt-catalog-config').click();
    configure();
    assert.isTrue(find('dialog input[value="pair"]').checked);
    assert.isTrue(
      find('dialog input[value="pair"]').parentElement.textContent.includes(
        BrowserToolboxI18n.message("catalogResize"),
      ),
    );
    find('[data-catalog-action="draft"]').click();
    const password = () => find('.bt-popup-cell[data-block-id="tool:password.generate"]');
    assert.equal("3", password().dataset.requestedCols);
    undo().click();
    assert.equal("6", password().dataset.requestedCols);
    assert.isTrue(find("#save-settings").disabled);
    find("#tools-tab-tools").click();
    configure();
    find('[data-catalog-action="save"]').click();
    await tick();
    assert.equal([BrowserToolboxI18n.message("catalogSyncWarning")], prompts);
    assert.equal(0, writes.length);
    assert.isFalse(find("#save-settings").disabled);
    find("#save-settings").click();
    await waitFor(() => writes.length === 1);
    const drawer = BrowserToolboxPopupBlocks.resolvePopupLayout(writes[0].toolbox.tools).drawer;
    assert.equal(
      ["tool:password.generate", "tool:code.format", "page:tables"],
      drawer.slice(4, 7).map((item) => item.id),
    );
    assert.equal(["m", "m"], drawer.slice(4, 6).map((item) => item.size));
    assert.equal(2, prompts.length);
  });

  should("从目录定位已加入的抽屉积木，布局优先展开对应行", async () => {
    await openPage({ suffix: "?toolsTab=tools#toolsOverview" });
    find('[data-catalog-id="qr.code"] .bt-catalog-config').click();
    find('[data-catalog-action="draft"]').click();
    assert.isTrue(find('[data-editor-row="tool:qr.code"]').contains(document.activeElement));
    assert.equal(0, writes.length);
  });

  teardown(() => {
    BrowserToolboxI18n.setLocale("auto");
    window?.close();
    if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
    else delete globalThis.localStorage;
  });

  function chooseFile(payload) {
    const file = find("#import-settings");
    const text = JSON.stringify(payload);
    Object.defineProperty(file, "files", {
      configurable: true,
      value: [{ size: text.length, text: async () => text }],
    });
    file.dispatchEvent(new window.Event("change", { bubbles: true }));
    return file;
  }

  async function importFile(payload, accept = true) {
    const file = chooseFile(payload);
    await waitFor(() => find("#import-preview-dialog").open);
    find(accept ? "#import-preview-confirm" : "#import-preview-cancel").click();
    await waitFor(() => !file.disabled);
    await tick();
  }

  should("旧键盘备份取消保留历史，确认保留规则原文并清空旧布局撤销", async () => {
    await openPage();
    find('[data-preset="geekCompact"]').click();
    assert.isFalse(undo().disabled);
    const legacy = { settingsVersion: "2.4.2", keyMappings: "map f scrollDown" };
    await importFile(legacy, false);
    assert.equal(0, writes.length);
    assert.isFalse(undo().disabled);
    const client = BrowserToolboxConfigurationClientInstance;
    const commit = client.importConfiguration;
    client.importConfiguration = async () => {
      throw new Error("导入失败");
    };
    await importFile(legacy);
    assert.equal(0, writes.length);
    assert.isFalse(undo().disabled);
    assert.isFalse(find("#save-settings").disabled);
    client.importConfiguration = commit;
    await importFile(legacy);
    assert.equal(["import"], writes.map((write) => write.kind));
    assert.equal(legacy.keyMappings, writes[0].legacyPatch.keyMappings);
    assert.equal(defaultRules, writes[0].toolbox.siteRules);
    assert.equal("geekCompact", writes[0].toolbox.tools.popup.preset);
    assert.isTrue(undo().disabled);
    undo().click();
    assert.equal("true", find('[data-preset="geekCompact"]').getAttribute("aria-pressed"));
    assert.isTrue(find("#save-settings").disabled);
  });

  should("普通备份导入原样保留规则顺序、缺失、空白与重复 ID，后续保存不补号", async () => {
    await openPage();
    find('[data-preset="geekCompact"]').click();
    const siteRules = defaultRules.toReversed();
    const replacement = schema.mergeSettings({ siteRules });
    for (const section of ["mouse", "superDrag", "wheel", "rocker"]) {
      replacement[section].bindings = [];
    }
    delete replacement.tools.popup;
    await importFile(BrowserToolboxSettingsMigrations.createExportPayload(replacement));
    assert.equal(["import"], writes.map((write) => write.kind));
    assert.equal(siteRules, writes[0].toolbox.siteRules);
    assert.isFalse(Object.hasOwn(writes[0].toolbox.tools, "popup"));
    assert.equal(replacement.tools.pinnedIds, writes[0].toolbox.tools.pinnedIds);
    assert.isTrue(undo().disabled);
    find("#tools-enabled").click();
    find("#save-settings").click();
    await waitFor(() => writes.length === 2);
    assert.equal("save", writes[1].kind);
    assert.equal(siteRules, writes[1].toolbox.siteRules);
    assert.isFalse(Object.hasOwn(writes[1].toolbox.tools, "popup"));
    assert.equal(replacement.tools.pinnedIds, writes[1].toolbox.tools.pinnedIds);
  });

  should("没有来源页时只展示整站候选和说明，不能把根路径当成实际命中", async () => {
    await openPage({
      suffix: review,
      siteRules: [
        ...defaultRules,
        { pattern: "https://*.example.test/*" },
        { matchType: "regex", pattern: "^https://docs\\.example\\.test/$" },
      ],
    });
    assert.equal(
      [origin + "/*"],
      [...select().options].map((option) =>
        rows().find((row) => row.dataset.ruleId === option.value).querySelector(
          "[data-field=pattern]",
        ).value
      ),
    );
    assert.isFalse(find("#site-rule-alternatives").hidden);
    assert.equal(
      BrowserToolboxI18n.message("popupReviewOriginOnlyHint"),
      find("#site-rule-choice-hint").textContent,
    );
    assert.equal("", find("#site-rule-test-url").value);
    assert.equal("", find("#site-rule-test-result").textContent);
    assert.isTrue(find("#site-rule-test-explanation").hidden);
    find("#site-rule-create-exact").click();
    assert.isTrue(find("#save-settings").disabled);
    assert.equal(0, writes.length);
  });

  should("来源跨窗口且无整站规则时仍说明范围，不能由隐藏按钮新建或触发测试", async () => {
    await openPage({
      suffix: review,
      opener: { windowId: 5, url: origin + "/docs/page" },
      siteRules: defaultRules.slice(1),
    });
    assert.isFalse(find("#site-rule-alternatives").hidden);
    assert.equal(0, select().options.length);
    assert.isTrue(find("#site-rule-edit-match").disabled);
    assert.isTrue(find("#site-rule-create-exact").hidden);
    assert.isTrue(
      find("#site-rule-choice-hint").textContent.includes(
        BrowserToolboxI18n.message("popupReviewOriginOnlyHint"),
      ),
    );
    find("#site-rule-create-exact").click();
    assert.equal(defaultRules.length - 1, rows().length);
    assert.equal("", find("#site-rule-test-result").textContent);
    assert.isTrue(find("#save-settings").disabled);
  });

  for (const target of [0, 1, 2, 3]) {
    should("来源页管理按视图键点击、滚动、聚焦到第 " + (target + 1) + " 行且不建草稿", async () => {
      await openPage({ suffix: review, opener: { url: origin + "/docs/page?secret=one#two" } });
      const row = rows()[target];
      const keys = [...select().options].map((option) => option.value);
      assert.equal(4, new Set(keys).size);
      select().value = row.dataset.ruleId;
      const labelKey = target === 2 ? "popupReviewSameOriginBadge" : "popupReviewMatchedBadge";
      assert.isTrue(
        select().selectedOptions[0].textContent.includes(BrowserToolboxI18n.message(labelKey)),
      );
      find("#site-rule-edit-match").click();
      await tick();
      assert.isTrue(row.querySelector("[data-field=pattern]") === document.activeElement);
      assert.equal("true", row.dataset.expanded);
      assert.isTrue(scrolled.includes(row));
      assert.equal(1, rows().filter((item) => item.dataset.expanded === "true").length);
      assert.isFalse(document.body.textContent.includes("secret=one"));
      assert.equal("", find("#site-rule-test-url").value);
      assert.equal("", location.search);
      assert.equal("#siteRules", location.hash);
      assert.isTrue(find("#save-settings").disabled);
      assert.equal(0, writes.length);
    });
  }

  should("删除已选规则后保留其他候选，旧选择不能跳到下一行", async () => {
    await openPage({ suffix: review, opener: { url: origin + "/docs/page" } });
    const previous = rows()[1];
    select().value = previous.dataset.ruleId;
    previous.querySelector("[data-action=removeRule]").click();
    assert.isFalse(find("#site-rule-alternatives").hidden);
    assert.isTrue(find("#site-rule-edit-match").disabled);
    assert.equal(-1, select().selectedIndex);
    find("#site-rule-edit-match").click();
    await tick();
    assert.equal(3, select().options.length);
    assert.isFalse(find("#site-rule-alternatives").hidden);
    assert.isFalse(rows().some((row) => row.dataset.expanded === "true"));
    select().value = rows()[1].dataset.ruleId;
    select().dispatchEvent(new window.Event("change", { bubbles: true }));
    find("#site-rule-edit-match").click();
    await tick();
    assert.isTrue(document.activeElement === rows()[1].querySelector("[data-field=pattern]"));
  });

  should("管理候选跟随移动和真实编辑，保存后重新检查来源且只补被编辑的空白 ID", async () => {
    await openPage({ suffix: review, opener: { url: origin + "/docs/page" } });
    const key = rows()[2].dataset.ruleId;
    select().value = key;
    rows()[2].querySelector("[data-action=moveUp]").click();
    assert.equal(key, select().value);
    const field = rows()[1].querySelector("[data-field=pattern]");
    input(field, origin + "/docs/*");
    assert.equal(key, select().value);
    assert.isTrue(
      select().selectedOptions[0].textContent.includes(
        BrowserToolboxI18n.message("popupReviewMatchedBadge"),
      ),
    );
    find("#site-rule-edit-match").click();
    await tick();
    assert.isTrue(document.activeElement === field);
    find("#save-settings").click();
    await waitFor(() => !find("#import-settings").disabled);
    const saved = writes[0].toolbox.siteRules;
    assert.equal(defaultRules[0], saved[0]);
    assert.isTrue(Boolean(saved[1].id.trim()) && saved[1].id !== key);
    assert.equal(defaultRules[1], saved[2]);
    assert.equal(defaultRules.slice(3), saved.slice(3));
    await tick();
    assert.isFalse(find("#site-rule-alternatives").hidden);
    assert.equal(4, select().options.length);
    assert.equal(-1, select().selectedIndex);
    assert.isTrue(find("#site-rule-edit-match").disabled);
    assert.isTrue(find("#save-settings").disabled);
  });

  should("点击定位时若来源已关闭，撤下旧路径与正则并允许重新选择整站规则", async () => {
    const opener = { url: origin + "/docs/page" };
    await openPage({ suffix: review, opener });
    select().value = rows()[3].dataset.ruleId;
    stub(chrome.tabs, "get", async () => {
      throw new Error("来源标签已关闭");
    });
    find("#site-rule-edit-match").click();
    await tick();
    assert.equal(1, select().options.length);
    assert.equal(-1, select().selectedIndex);
    assert.isTrue(find("#site-rule-edit-match").disabled);
    assert.isTrue(find("#site-rule-test-explanation").hidden);
    assert.isTrue(
      find("#site-rule-choice-hint").textContent.includes(
        BrowserToolboxI18n.message("popupReviewOriginOnlyHint"),
      ),
    );
    assert.isFalse(rows().some((row) => row.dataset.expanded === "true"));
    select().selectedIndex = 0;
    select().dispatchEvent(new window.Event("change", { bubbles: true }));
    find("#site-rule-edit-match").click();
    assert.isTrue(document.activeElement === rows()[0].querySelector("[data-field=pattern]"));
    assert.isTrue(find("#save-settings").disabled);
  });

  should("来源导航到同站不同路径也要重新选择，不能把旧命中继续当作当前命中", async () => {
    const opener = { url: origin + "/docs/start" };
    await openPage({ suffix: review, opener });
    const row = rows()[1];
    select().value = row.dataset.ruleId;
    opener.url = origin + "/private/page";
    find("#site-rule-edit-match").click();
    await tick();
    const previous = [...select().options].find((option) => option.value === row.dataset.ruleId);
    assert.isTrue(
      previous.textContent.includes(BrowserToolboxI18n.message("popupReviewSameOriginBadge")),
    );
    assert.equal(-1, select().selectedIndex);
    assert.isTrue(find("#site-rule-edit-match").disabled);
    assert.equal("false", row.dataset.expanded);
    assert.equal("", find("#site-rule-test-url").value);
    assert.isTrue(find("#save-settings").disabled);
  });

  should("重复管理参数不能降级到旧入口自动新增规则，手动新增仍展开最新一行", async () => {
    await openPage({ suffix: review + "&siteMode=review#siteRules", siteRules: [] });
    assert.equal("", location.search);
    assert.equal(0, rows().length);
    assert.isTrue(find("#save-settings").disabled);
    find("#add-site-rule").click();
    assert.equal(1, rows().length);
    assert.equal("true", rows()[0].dataset.expanded);
    assert.isTrue(document.activeElement === rows()[0].querySelector("[data-field=pattern]"));
    assert.isFalse(find("#save-settings").disabled);
  });

  should("保留旧入口的通配选择，只有显式创建才添加精确规则", async () => {
    await openPage({
      suffix: "?siteOrigin=" + encodeURIComponent(origin),
      siteRules: [{ pattern: "https://*.example.test/*" }],
    });
    assert.equal(1, rows().length);
    assert.equal(rows()[0].dataset.ruleId, select().value);
    assert.isTrue(find("#save-settings").disabled);
    find("#site-rule-create-exact").click();
    assert.equal(2, rows().length);
    assert.equal(origin + "/*", document.activeElement.value);
    assert.isTrue(document.activeElement === rows()[1].querySelector("[data-field=pattern]"));
    assert.isFalse(find("#save-settings").disabled);
    assert.equal(0, writes.length);
  });

  should("组合输入时保存不拆掉输入框，选字完成后快捷键只能提交一次", async () => {
    await openPage();
    find('[data-preset="geekCompact"]').click();
    find('[data-builder-mode="table"]').click();
    const field = find("input[data-label-block-id]");
    field.focus();
    field.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
    input(field, "候选");
    find("#save-settings").click();
    await tick();
    assert.equal(0, writes.length);
    assert.isTrue(field.isConnected && document.activeElement === field);
    assert.equal("候选", field.value);
    assert.equal(
      BrowserToolboxI18n.message("popupLabelComposingError"),
      find("#settings-error").textContent,
    );
    field.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true }));
    field.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        bubbles: true,
        key: "s",
        ctrlKey: true,
        cancelable: true,
      }),
    );
    await waitFor(() => writes.length === 1);
    assert.isTrue(JSON.stringify(writes[0].toolbox.tools.popup).includes("候选"));
    assert.equal(defaultRules, writes[0].toolbox.siteRules);
    assert.isTrue(undo().disabled);
  });

  should("首次录入非法显示名也可放弃，改回原值后取消离页保护", async () => {
    await openPage();
    find('[data-builder-mode="table"]').click();
    const field = find("input[data-label-block-id]");
    const original = field.value;
    const canLeave = () =>
      window.dispatchEvent(new window.Event("beforeunload", { cancelable: true }));
    input(field, "🧰".repeat(25));
    assert.isFalse(find("#discard-changes").disabled);
    assert.isFalse(find("#save-settings").disabled);
    assert.isFalse(canLeave());
    find("#save-settings").click();
    await tick();
    assert.equal("🧰".repeat(25), document.activeElement.value);
    input(document.activeElement, original);
    assert.isTrue(find("#save-settings").disabled);
    assert.isTrue(canLeave());
    assert.equal("", find("#settings-error").textContent);
    input(document.activeElement, "🧰".repeat(25));
    find("#discard-changes").click();
    await waitFor(() => !find("#import-settings").disabled);
    assert.equal(original, find("input[data-label-block-id]").value);
    assert.isTrue(find("#discard-changes").disabled);
    assert.isTrue(undo().disabled);
    assert.equal(0, writes.length);
  });

  should("输入法失焦没有结束事件时，保存须展开布局并定位未确认原文", async () => {
    await openPage();
    find('[data-preset="geekCompact"]').click();
    const field = find("input[data-label-block-id]");
    field.focus();
    field.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
    input(field, "未完成");
    field.blur();
    find("#tools-tab-tools").click();
    find("#save-settings").click();
    await tick();
    checkTarget("layout", "input[data-label-block-id]");
    assert.equal("未完成", document.activeElement.value);
    assert.equal("true", document.activeElement.getAttribute("aria-invalid"));
    assert.equal(0, writes.length);
    input(document.activeElement, "完成");
    find("#save-settings").click();
    await waitFor(() => writes.length === 1);
    assert.isTrue(JSON.stringify(writes[0].toolbox.tools.popup).includes("完成"));
    assert.isTrue(undo().disabled);
  });

  should("取消输入法选字回到原值后清除临时脏态，不触发空保存", async () => {
    await openPage();
    const field = find("input[data-label-block-id]");
    const original = field.value;
    field.focus();
    field.dispatchEvent(new window.CompositionEvent("compositionstart", { bubbles: true }));
    input(field, "候选");
    find("#save-settings").click();
    assert.equal(
      BrowserToolboxI18n.message("popupLabelComposingError"),
      find("#settings-error").textContent,
    );
    input(field, original);
    field.dispatchEvent(new window.CompositionEvent("compositionend", { bubbles: true }));
    assert.isTrue(find("#save-settings").disabled);
    assert.isTrue(find("#discard-changes").disabled);
    assert.equal("", find("#dirty-status").textContent);
    assert.equal("", find("#settings-error").textContent);
    assert.isTrue(undo().disabled);
    assert.equal(0, writes.length);
  });

  should("旧键盘导入不能提交上次合法名称，解除操作锁后聚焦原文并保留撤销", async () => {
    await openPage();
    const field = find("input[data-label-block-id]");
    input(field, "上次合法名");
    input(field, "名称\u0001");
    find('[data-section="backupAbout"]').click();
    const focusedWhileLocked = [];
    document.addEventListener("focusin", ({ target }) => {
      if (target.closest("[inert]")) focusedWhileLocked.push(target.id);
    });
    const file = chooseFile({ settingsVersion: "2.4.2", keyMappings: "map f scrollDown" });
    await waitFor(() => !file.disabled || find("#import-preview-dialog").open);
    assert.isFalse(find("#import-preview-dialog").open);
    assert.isFalse(find(".browser-toolbox-main").hasAttribute("inert"));
    await tick();
    checkTarget("layout", "input[data-label-block-id]");
    assert.equal([], focusedWhileLocked);
    assert.equal("名称\u0001", document.activeElement.value);
    assert.isFalse(undo().disabled);
    assert.equal(0, writes.length);
  });

  function searchFor(query, key = "Enter", options = {}) {
    const search = find("#settings-section-search");
    search.focus();
    input(search, query);
    assert.isTrue(document.activeElement === search);
    if (key) {
      search.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          ...options,
        }),
      );
    }
  }

  function checkTarget(tab, selector) {
    assert.equal("#toolsOverview", location.hash);
    assert.equal(tab, find('[data-tools-tab][aria-selected="true"]').dataset.toolsTab);
    assert.equal(tab, find("[data-tools-tabpanel]:not([hidden])").dataset.toolsTabpanel);
    assert.isTrue(document.activeElement === find(selector));
    assert.isFalse(Boolean(document.activeElement.closest("[hidden]")));
  }

  for (
    const [params, tab] of [
      ["toolsTab=tools", "tools"],
      ["toolsTab=templates", "templates"],
      ["toolsTab=invalid", "layout"],
      ["toolsTab=templates&toolsTab=tools", "layout"],
    ]
  ) {
    should("一次性子页参数和键盘切换保留主路由及原有控件 " + params, async () => {
      await openPage({ suffix: "?" + params + "#toolsOverview", siteRules: [] });
      assert.equal("", location.search);
      assert.equal(tab, find('[data-tools-tab][aria-selected="true"]').dataset.toolsTab);
      assert.equal(tab, find("[data-tools-tabpanel]:not([hidden])").dataset.toolsTabpanel);
      const label = find("input[data-label-block-id]");
      for (
        const [key, expected] of [
          ["Home", "layout"],
          ["ArrowLeft", "templates"],
          ["ArrowRight", "layout"],
          ["End", "templates"],
        ]
      ) {
        find('[data-tools-tab][aria-selected="true"]').dispatchEvent(
          new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        );
        checkTarget(expected, "#tools-tab-" + expected);
        assert.equal(1, document.querySelectorAll('[data-tools-tab][tabindex="0"]').length);
        assert.equal(expected !== "layout", find("#popup-builder-mode-switch").hidden);
        assert.isTrue(label === find("input[data-label-block-id]"));
      }
      assert.equal([], templateRequests);
      assert.isTrue(find("#save-settings").disabled);
      assert.equal(0, writes.length);
    });
  }

  should("设置搜索经回车和点击定位三个子页，退出搜索恢复侧栏偏好并保留草稿", async () => {
    await openPage({ suffix: "#general" });
    const pref = "browserToolboxSidebarExpanded";
    const toggle = find("#browser-toolbox-sidebar-toggle");
    toggle.click();
    assert.equal("false", localStorage.getItem(pref));
    find("#global-show-hud").click();
    const hud = find("#global-show-hud").checked;
    searchFor("tabFullTextSearchEnabled", "Enter", { isComposing: true });
    assert.equal("#general", location.hash);
    assert.equal("true", toggle.getAttribute("aria-expanded"));
    searchFor("tabFullTextSearchEnabled", null);
    find('[data-section="toolsOverview"]').click();
    checkTarget("tools", "#tool-tab-full-text-search-enabled");
    searchFor(BrowserToolboxI18n.message("markdownTemplateManage"));
    checkTarget("templates", "#markdown-template-manage");
    assert.equal([], templateRequests);
    find("#markdown-template-manage").click();
    await waitFor(() => find("[data-template-field=name]"));
    const template = find("[data-template-field=name]");
    input(template, "保留草稿");
    searchFor("popupPresetGeekCompact");
    checkTarget("layout", '[data-preset="geekCompact"]');
    find('[data-preset="geekCompact"]').click();
    assert.isFalse(undo().disabled);
    searchFor("contextMenuEnabled");
    checkTarget("tools", "#context-menu-enabled");
    searchFor("markdownTemplateName");
    checkTarget("templates", "[data-template-field=name]");
    assert.equal("保留草稿", template.value);
    assert.equal(["readMarkdownPresets"], templateRequests);
    searchFor("popupDisplayNameLabel");
    checkTarget("layout", "input[data-label-block-id]");
    assert.isFalse(undo().disabled);
    assert.equal("true", find('[data-preset="geekCompact"]').getAttribute("aria-pressed"));
    assert.equal(hud, find("#global-show-hud").checked);
    assert.isFalse(find("#save-settings").disabled);
    assert.equal(0, writes.length);
    searchFor("popupDisplayNameLabel", "Escape");
    assert.equal("", find("#settings-section-search").value);
    assert.equal("false", localStorage.getItem(pref));
    assert.equal("false", toggle.getAttribute("aria-expanded"));
    assert.equal(12, document.querySelectorAll("[data-section]:not([hidden])").length);
  });

  should(
    "搜索 Markdown 优先进入模板，加载后可直接聚焦字段和独立保存按钮，不触发全局保存",
    async () => {
      await openPage();
      searchFor("Markdown");
      checkTarget("templates", "#markdown-template-manage");
      searchFor("markdownTemplateHost");
      checkTarget("templates", "#markdown-template-manage");
      assert.equal([], templateRequests);
      find("#markdown-template-manage").click();
      await waitFor(() => find("[data-template-field=name]"));
      for (const field of ["name", "host", "path", "tags", "rules"]) {
        searchFor("markdownTemplate" + field[0].toUpperCase() + field.slice(1));
        checkTarget("templates", `[data-template-field="${field}"]`);
      }
      input(find("[data-template-field=name]"), "独立模板");
      searchFor("markdownTemplateSave");
      checkTarget("templates", "[data-template-action=markdownTemplateSave]");
      assert.isTrue(find("#save-settings").disabled);
      assert.equal(["readMarkdownPresets"], templateRequests);
      document.activeElement.click();
      await tick();
      assert.equal(["readMarkdownPresets", "saveMarkdownPresets"], templateRequests);
      assert.equal("独立模板", find("[data-template-field=name]").value);
      assert.isTrue(find("#save-settings").disabled);
      assert.equal(0, writes.length);
    },
  );

  should("五语搜索字段和别名都定位真实控件，输入值不进入搜索索引", async () => {
    await openPage();
    for (const locale of ["en", "zh_CN", "zh_TW", "ja", "es"]) {
      BrowserToolboxI18n.setLocale(locale);
      for (
        const [key, tab, selector] of [
          ["smartSelectionContextMenu", "tools", "#smart-selection-context-menu"],
          ["tabFullTextSearchEnabled", "tools", "#tool-tab-full-text-search-enabled"],
          ["toolDirectorySearch", "tools", "#browser-tool-directory-search"],
          ["popupSubtabTemplates", "templates", "#markdown-template-manage"],
          ["popupPresetMinimal", "layout", '[data-preset="minimal"]'],
        ]
      ) {
        searchFor(BrowserToolboxI18n.message(key));
        checkTarget(tab, selector);
      }
    }
    searchFor("ft");
    checkTarget("tools", "#tool-tab-full-text-search-enabled");
    searchFor("sel");
    checkTarget("tools", "#smart-selection-enabled");
    find("#browser-tool-directory-search").value = "只在草稿里的字符串";
    searchFor("只在草稿里的字符串");
    assert.equal(0, document.querySelectorAll("[data-section]:not([hidden])").length);
    assert.isTrue(find("#save-settings").disabled);
    assert.equal(0, writes.length);
  });

  should("同页管理工具菜单和校验错误能跳出不匹配的过滤条件，不保存旧值", async () => {
    await openPage({ suffix: "#general" });
    searchFor("browserStartupUrl", null);
    find("a[data-tools-target]").click();
    checkTarget("tools", "#tools-tab-tools");
    assert.equal("", find("#settings-section-search").value);
    find("#tools-tab-layout").click();
    find('[data-builder-mode="table"]').click();
    const field = find("input[data-label-block-id]");
    input(field, "先输入合法内容");
    input(field, "字".repeat(25));
    find("#tools-tab-templates").click();
    searchFor("browserStartupUrl", null);
    find("#settings-section-search").dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "s",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    checkTarget("layout", "input[data-label-block-id]");
    assert.equal("字".repeat(25), document.activeElement.value);
    assert.equal("", find("#settings-section-search").value);
    assert.equal(0, writes.length);
  });
});
