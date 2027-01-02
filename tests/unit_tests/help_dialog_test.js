import * as testHelper from "./test_helper.js";
import "./test_chrome_stubs.js";
import "../../background_scripts/completion/completers.js";
import "../../lib/i18n.js";
import { allCommands } from "../../background_scripts/all_commands.js";
import { HelpDialogPage } from "../../pages/help_dialog_page.js";

context("help dialog", () => {
  should("引擎销毁取消归焦计时器时也结束等待，不再执行过期焦点", async () => {
    const scope = new BrowserToolboxRuntime.ResourceScope();
    let focused = 0;
    stub(globalThis, "BrowserToolboxUIControllerInstance", null);
    stub(globalThis, "BrowserToolboxRuntimeHostInstance", {
      state: "active", runtimeEpoch: 1, engineResources: scope,
    });
    stub(globalThis, "focus", () => focused++);
    const pending = focusThisFrame({ forceFocusThisFrame: true }).then(() => true);
    scope.dispose();
    const completed = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve(false), 25))]);
    assert.isTrue(completed);
    assert.equal(0, focused);
    assert.equal(0, scope.entries.size);
  });
  setup(async () => {
    await testHelper.jsdomStub("pages/help_dialog_page.html");
    HelpDialogPage.dialogElement = null;
    await Settings.onLoaded();
    stub(chrome.storage.session, "get", async (key) => {
      if (key == "commandToOptionsToKeys") {
        const data = {
          "reload": {
            "": ["a"],
            "hard": ["b"],
          },
        };
        return { commandToOptionsToKeys: data };
      }
    });
  });

  teardown(() => {
    BrowserToolboxI18n.setLocale("auto");
    HelpDialogPage.dialogElement = null;
  });

  should("getRowsForDialog includes one row per command-options pair", () => {
    const config = {
      "reload": {
        "": ["a"],
        "hard": ["b", "c"],
      },
    };
    const result = HelpDialogPage.getRowsForDialog(config);
    const rows = result["navigation"]
      .filter((row) => row[0].name == "reload");
    assert.equal(2, rows.length);
    assert.equal(["reload", "", ["a"]], [rows[0][0].name, rows[0][1], rows[0][2]]);
    assert.equal(["reload", "hard", ["b", "c"]], [rows[1][0].name, rows[1][1], rows[1][2]]);
  });

  should("have a section in the help dialog for every group", async () => {
    // This test is to prevent code editing errors, where a command is added but doesn't have a
    // corresponding group in the help dialog.
    HelpDialogPage.init();
    await HelpDialogPage.show();
    const groups = Array.from(new Set(allCommands.map((c) => c.group))).sort();
    const groupsInDialog = Array.from(
      HelpDialogPage.dialogElement.querySelectorAll("div[data-group]"),
    )
      .map((e) => e.dataset.group)
      .sort();
    assert.equal(groups, groupsInDialog);
  });

  should("localize the Browser Toolbox group heading from the stored preference", async () => {
    const previousStore = chrome.storage.sync.store;
    chrome.storage.sync.store = {
      browserToolboxSettings: { general: { language: "zh_CN" } },
    };
    try {
      HelpDialogPage.init();
      await HelpDialogPage.show();
      assert.equal(
        "浏览器工具箱设置",
        HelpDialogPage.dialogElement.querySelector('[data-i18n="browserToolboxSettings"]')
          .textContent,
      );
    } finally {
      chrome.storage.sync.store = previousStore;
    }
  });

  should("render the current Browser Toolbox state in the help dialog", async () => {
    HelpDialogPage.init();
    await HelpDialogPage.show({
      browserToolbox: {
        stateAvailable: true,
        disabledModules: ["mouse", "wheel"],
        matchedRule: {
          matchType: "regex",
          pattern: "^https://example\\.com/",
        },
        vimiumExcluded: true,
      },
    });

    const dialog = HelpDialogPage.dialogElement;
    assert.isTrue(
      dialog.querySelector("#browser-toolbox-help-status").textContent.includes(
        "Disabled modules on this page",
      ),
    );
    assert.isTrue(
      dialog.querySelector("#browser-toolbox-help-status").textContent.includes("Mouse Gestures"),
    );
    assert.isTrue(
      dialog.querySelector("#browser-toolbox-help-status").textContent.includes("Wheel & Rocker"),
    );
    assert.equal(false, dialog.querySelector("#browser-toolbox-help-rule").hidden);
    assert.isTrue(
      dialog.querySelector("#browser-toolbox-help-rule-value").textContent.includes(
        "Regular expression",
      ),
    );
    assert.isTrue(
      dialog.querySelector("#browser-toolbox-help-rule-value").textContent.includes(
        "^https://example\\.com/",
      ),
    );
    assert.equal(false, dialog.querySelector("#browser-toolbox-help-vimium-excluded").hidden);
  });

  should("expose accessible dialog semantics and localized controls", async () => {
    const previousStore = chrome.storage.sync.store;
    chrome.storage.sync.store = {
      browserToolboxSettings: { general: { language: "zh_CN" } },
    };
    try {
      HelpDialogPage.init();
      await HelpDialogPage.show({ browserToolbox: { stateAvailable: true } });

      const dialog = HelpDialogPage.dialogElement;
      const status = dialog.querySelector("#browser-toolbox-help-status");
      const sections = [...dialog.querySelectorAll("section")];
      assert.equal("zh-CN", document.documentElement.lang);
      assert.equal("dialog", dialog.getAttribute("role"));
      assert.equal("true", dialog.getAttribute("aria-modal"));
      assert.equal(
        "browser-toolbox-help-dialog-title",
        dialog.getAttribute("aria-labelledby"),
      );
      assert.equal("browser-toolbox-help-intro", dialog.getAttribute("aria-describedby"));
      assert.equal("关闭", dialog.querySelector("#close").getAttribute("aria-label"));
      assert.equal("status", status.getAttribute("role"));
      assert.equal("polite", status.getAttribute("aria-live"));
      assert.isTrue(
        sections.every((section) => section.getAttribute("aria-labelledby")),
      );
      assert.isTrue(
        status.textContent.includes("当前页面已启用浏览器工具箱的全部模块"),
      );
    } finally {
      chrome.storage.sync.store = previousStore;
    }
  });
});

context("工具箱帮助入口", () => {
  const project = "https://github.com/ns3154/browser-toolbox";

  should("区分项目说明、版本更新和上游教程，许可证独立打开", async () => {
    await testHelper.jsdomStub("pages/help_dialog_page.html");
    for (const [key, href] of [
      ["helpProjectGuide", project + "#readme"],
      ["whatsNew", project + "/blob/main/CHANGELOG.md"],
      ["openLicense", "../LICENSE"],
    ]) {
      const link = document.querySelector(`a[data-i18n="${key}"]`);
      assert.equal(href, link.getAttribute("href"));
      assert.equal("_blank", link.target);
      assert.isTrue(link.relList.contains("noopener") && link.relList.contains("noreferrer"));
    }
    assert.equal(
      "https://github.com/philc/vimium/wiki",
      document.querySelector("footer a[data-i18n=wiki]").getAttribute("href"),
    );
  });

  should("命令列表链接到本项目，各分组均可从目录定位", async () => {
    await testHelper.jsdomStub("pages/command_listing.html");
    assert.equal(project, document.querySelector("#github-link").getAttribute("href"));
    assert.equal(
      [...document.querySelectorAll("main h2[data-group]")].map((heading) => "#" + heading.id),
      [...document.querySelectorAll("nav a")].map((link) => link.getAttribute("href")),
    );
  });

  should("Firefox 权限提示使用本地化产品名，启动说明不限定浏览器", async () => {
    await testHelper.jsdomStub("pages/action.html");
    await import("../../lib/browser_toolbox/shared/value_utils.js");
    await import("../../lib/browser_toolbox/tools/tool_contract.js");
    await import("../../lib/browser_toolbox/tools/tool_registry.js");
    await import("../../lib/browser_toolbox/tools/tool_icons.js");
    await import("../../lib/browser_toolbox/settings/settings_schema.js");
    await import("../../lib/browser_toolbox/shared/popup_blocks.js");
    await import("../../pages/popup/popup_renderer.js");
    globalThis.BrowserToolboxPopupRenderer.renderPopupSurface(
      document.getElementById("bt-popup-root"),
      { firefoxPermissionMissing: true, message: (key) => key },
    );
    const panel = document.querySelector("#firefox-missing-permissions-error");
    const link = panel.querySelector("a[data-i18n=seePermissionsHelp]");
    assert.equal(project + "/blob/main/docs/permissions.md", link.getAttribute("href"));
    assert.equal("_blank", link.target);
    assert.isTrue(!panel.textContent.includes("Vimium"));
    for (const locale of ["zh_CN", "zh_TW", "en", "es", "ja"]) {
      const messages = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      for (const key of ["firefoxMissingHostsPermission", "firefoxPermissionPath"]) {
        assert.isTrue(messages[key].message.includes(messages.extensionName.message));
        assert.isTrue(!messages[key].message.includes("Vimium"));
      }
      assert.isTrue(messages.firefoxPermissionPath.message.includes("about:addons"));
      for (const key of ["browserStartupEnabled", "browserStartupNote", "browserStartupNewTabNote"]) {
        assert.isTrue(!messages[key].message.includes("Chrome"));
      }
    }
  });
});
