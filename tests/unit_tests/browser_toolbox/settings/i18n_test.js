import "../../test_helper.js";
import "../../../../lib/browser_toolbox/settings/settings_storage.js";
import "../../../../lib/browser_toolbox/protocol/command_definitions.js";
import "../../../../lib/i18n.js";
import { synchronizeCatalogs } from "../../../../scripts/release/sync_i18n.js";

context("BrowserToolbox internationalization", () => {
  teardown(() => BrowserToolboxI18n.setLocale("auto"));

  should(
    "keep every packaged translation and its synchronous runtime catalog identical",
    async () => {
      const { locales, messageCount } = await synchronizeCatalogs({ check: true });
      assert.equal(["en", "es", "ja", "zh_CN", "zh_TW"], locales.sort());
      assert.isTrue(messageCount > 800);
      for (const locale of locales) {
        const messages = JSON.parse(
          await Deno.readTextFile(
            new URL(`../../../../_locales/${locale}/messages.json`, import.meta.url),
          ),
        );
        BrowserToolboxI18n.setLocale(locale);
        for (const [key, { message }] of Object.entries(messages)) {
          assert.equal(message, BrowserToolboxI18n.message(key));
          assert.isTrue(BrowserToolboxI18n.hasMessage(key));
        }
      }
    },
  );

  should("五语隐私提示区分本地全文搜索、联网搜索、图片预览和确认下载", async () => {
    for (
      const [locale, local, engine, preview, confirmation] of [
        ["en", "locally", "search engine", "preview", "confirm"],
        ["es", "local", "motor de búsqueda", "vista previa", "confirm"],
        ["ja", "端末内", "検索エンジン", "プレビュー", "確認"],
        ["zh_CN", "本地", "搜索引擎", "预览", "确认"],
        ["zh_TW", "本機", "搜尋引擎", "預覽", "確認"],
      ]
    ) {
      BrowserToolboxI18n.setLocale(locale);
      const search = BrowserToolboxI18n.message("privacyNetwork");
      const images = BrowserToolboxI18n.message("privacyMarkdownNetwork");
      for (const term of [local, engine, "HTTPS"]) assert.isTrue(search.includes(term), locale);
      for (const term of [preview, "HTTPS", "ZIP", confirmation]) {
        assert.isTrue(images.includes(term), locale);
      }
    }
    BrowserToolboxI18n.setLocale("en");
    for (const page of ["mouse_options", "privacy", "security"]) {
      const html = await Deno.readTextFile(new URL(`../../../../pages/${page}.html`, import.meta.url));
      for (const key of ["privacyNetwork", "privacyMarkdownNetwork"]) {
        const fallback = `data-i18n="${key}">${BrowserToolboxI18n.message(key)}</p>`;
        assert.isTrue(html.includes(fallback), `${page} 缺少与目录一致的 ${key} 默认提示`);
      }
    }
  });

  should(
    "resolve regional and script locales without merging Traditional into Simplified Chinese",
    () => {
      const cases = {
        "zh": "zh_CN",
        "zh-CN": "zh_CN",
        "zh-SG": "zh_CN",
        "zh-Hans-HK": "zh_CN",
        "zh_TW": "zh_TW",
        "zh-HK": "zh_TW",
        "zh-MO": "zh_TW",
        "ZH_hant_CN": "zh_TW",
        "ja-JP": "ja",
        "es-ES": "es",
        "es-MX": "es",
        "es-419": "es",
        "en-GB": "en",
        "fr-FR": "en",
        "jargon": "en",
      };
      for (const [input, expected] of Object.entries(cases)) {
        assert.equal(expected, BrowserToolboxI18n.setLocale(input));
      }
    },
  );

  should("引导、修饰键与全文搜索按平台和语言显示，不更改事件键名", () => {
    const i18n = BrowserToolboxI18n;
    const scopes = { en: "tab", es: "pestañas", zh_CN: "跨标签", zh_TW: "跨分頁", ja: "タブ" };
    for (const [language, scope] of Object.entries(scopes)) {
      i18n.setLocale(language);
      assert.isTrue(i18n.message("tabFullTextAction").includes(scope), language);
      for (const platform of ["macOS", "MacIntel"]) {
        assert.isTrue(i18n.displayMessage("onboardingDrag", platform).includes("⌥"));
        assert.isTrue(i18n.displayMessage("modifierAlt", platform).includes("⌥"));
        assert.isTrue(i18n.displayMessage("modifierMeta", platform).includes("⌘"));
        assert.isTrue(i18n.displayMessage("modifierControl", platform).includes("⌃"));
      }
      for (const platform of ["Linux x86_64", "Windows", "Win32", ""]) {
        assert.isTrue(i18n.displayMessage("onboardingDrag", platform).includes("Alt"));
        assert.equal("Alt", i18n.displayMessage("modifierAlt", platform));
        assert.equal("Ctrl", i18n.displayMessage("modifierControl", platform));
        assert.equal(/^Win/.test(platform), i18n.displayMessage("modifierMeta", platform).includes("Windows"));
      }
      assert.equal(i18n.message("modifierShift"), i18n.displayMessage("modifierShift", "MacIntel"));
      const element = { dataset: { i18n: "modifierAlt" }, value: "Alt" };
      i18n.apply({ querySelectorAll: (selector) => selector === "[data-i18n]" ? [element] : [] });
      assert.equal(i18n.displayMessage("modifierAlt"), element.textContent);
      assert.equal("Alt", element.value);
    }
  });

  should("简中时间和编码工具只在技术名词边界留空格", () => {
    BrowserToolboxI18n.setLocale("zh_CN");
    const labels = {
      toolTimeUnixToLocal: "Unix 时间戳转当地时间",
      toolTimeLocalToUnix: "当地时间转 Unix 时间戳",
      toolUnicodeEscapeEncode: "Unicode 转义编码",
      toolUnicodeEscapeDecode: "Unicode 转义解码",
      toolJsonStringEncode: "JSON 字符串编码",
      toolJsonStringDecode: "JSON 字符串解码",
      toolXmlEncode: "XML 实体编码",
      toolXmlDecode: "XML 实体解码",
      toolBinaryEncode: "二进制字节编码",
      toolBinaryDecode: "二进制字节解码",
      toolOctalEncode: "八进制字节编码",
      toolOctalDecode: "八进制字节解码",
      toolDecimalEncode: "十进制字节编码",
      toolDecimalDecode: "十进制字节解码",
    };
    for (const [key, value] of Object.entries(labels)) {
      assert.equal(value, BrowserToolboxI18n.message(key));
    }
  });

  should("follow the browser language again after clearing a manual language choice", () => {
    const previousI18n = chrome.i18n;
    try {
      chrome.i18n = { getUILanguage: () => "zh-HK" };
      BrowserToolboxI18n.setLocale("es");
      assert.equal("Guardar", BrowserToolboxI18n.message("save"));
      BrowserToolboxI18n.setLocale("auto");
      assert.equal("zh_TW", BrowserToolboxI18n.locale());
      assert.equal("儲存", BrowserToolboxI18n.message("save"));
      chrome.i18n.getUILanguage = () => "ja-JP";
      assert.equal("ja", BrowserToolboxI18n.locale());
      assert.equal("キャンセル", BrowserToolboxI18n.message("cancel"));
      chrome.i18n.getUILanguage = () => "fr-FR";
      assert.equal("Save", BrowserToolboxI18n.message("save"));
    } finally {
      chrome.i18n = previousI18n;
    }
  });

  should("restore all new languages and expose a valid document language tag", async () => {
    const previousStore = chrome.storage.sync.store;
    try {
      for (
        const [locale, tag, save] of [
          ["zh_TW", "zh-TW", "儲存"],
          ["ja", "ja", "保存"],
          ["es", "es", "Guardar"],
        ]
      ) {
        chrome.storage.sync.store = {
          browserToolboxSettings: { general: { language: locale } },
        };
        const element = { dataset: { i18n: "save" }, textContent: "" };
        const root = {
          querySelectorAll: (selector) => selector === "[data-i18n]" ? [element] : [],
          documentElement: {},
        };
        await BrowserToolboxI18n.applyStoredLocale(root);
        assert.equal(locale, BrowserToolboxI18n.locale());
        assert.equal(tag, root.documentElement.lang);
        assert.equal(save, element.textContent);
      }
    } finally {
      chrome.storage.sync.store = previousStore;
    }
  });

  should("switch the new UI catalog between English and Simplified Chinese", () => {
    BrowserToolboxI18n.setLocale("en");
    assert.equal("Save", BrowserToolboxI18n.message("save"));
    assert.equal(
      "Gesture arrows (for example, ↑ · →)",
      BrowserToolboxI18n.message("patternInput"),
    );
    assert.equal("See permissions help", BrowserToolboxI18n.message("seePermissionsHelp"));
    assert.equal("Refresh", BrowserToolboxI18n.message("command_reload"));
    assert.equal("Right", BrowserToolboxI18n.message("gestureDirectionRight"));
    assert.equal(
      "This matching pattern is used by another rule; the later configured rule takes precedence for overlapping fields.",
      BrowserToolboxI18n.message("siteRuleDuplicateWarning"),
    );
    BrowserToolboxI18n.setLocale("zh_CN");
    assert.equal("保存", BrowserToolboxI18n.message("save"));
    assert.equal("手势箭头（例如 ↑ · →）", BrowserToolboxI18n.message("patternInput"));
    assert.equal("查看权限帮助", BrowserToolboxI18n.message("seePermissionsHelp"));
    assert.equal("复制链接网址", BrowserToolboxI18n.message("command_BrowserToolbox_copyLinkUrl"));
    assert.equal("刷新", BrowserToolboxI18n.message("command_reload"));
    assert.equal("向右", BrowserToolboxI18n.message("gestureDirectionRight"));
    assert.equal(
      "没有浏览器工具箱站点规则匹配此网址。",
      BrowserToolboxI18n.message("siteRuleNoMatchingRules"),
    );
  });

  should("apply the user's stored locale instead of only the browser UI locale", async () => {
    const previousStore = chrome.storage.sync.store;
    chrome.storage.sync.store = {
      browserToolboxSettings: { general: { language: "zh_CN" } },
    };
    try {
      const root = {
        querySelectorAll: () => [],
        documentElement: {},
      };
      await BrowserToolboxI18n.applyStoredLocale(root);
      assert.equal("zh_CN", BrowserToolboxI18n.locale());
      assert.equal("保存", BrowserToolboxI18n.message("save"));
    } finally {
      chrome.storage.sync.store = previousStore;
    }
  });

  should("read the legacy stored locale through the compatibility layer", async () => {
    const previousStore = chrome.storage.sync.store;
    chrome.storage.sync.store = {
      openKeyMouseSettings: { general: { language: "zh_CN" } },
    };
    try {
      const root = {
        querySelectorAll: () => [],
        documentElement: {},
      };
      await BrowserToolboxI18n.applyStoredLocale(root);
      assert.equal("zh_CN", BrowserToolboxI18n.locale());
      assert.equal("保存", BrowserToolboxI18n.message("save"));
    } finally {
      chrome.storage.sync.store = previousStore;
    }
  });

  should("provide localized i18n labels for every registered command across all locales", () => {
    const commands = BrowserToolboxCommandDefinitions.listCommands();
    assert.isTrue(commands.length >= 95);
    for (const locale of ["en", "zh_CN", "zh_TW", "ja", "es"]) {
      BrowserToolboxI18n.setLocale(locale);
      for (const command of commands) {
        assert.isTrue(
          BrowserToolboxI18n.hasMessage(command.i18nKey),
          `${locale} missing ${command.i18nKey}`,
        );
      }
    }
  });
});
