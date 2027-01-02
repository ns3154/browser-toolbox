/**
 * 设置页层级导航的单元测试。
 * 测试输入为分区元数据和搜索词，输出为可见分区及激活状态断言。
 */
import * as testHelper from "../../test_helper.js";
import "../../../../lib/i18n.js";
import "../../../../pages/settings/settings_sections.js";
import "../../../../pages/settings/settings_navigation.js";

context("BrowserToolbox settings navigation", () => {
  let navigation;

  setup(async () => {
    await testHelper.jsdomStub("pages/mouse_options.html");
    BrowserToolboxI18n.setLocale("en");
    navigation = new BrowserToolboxSettingsNavigation.SettingsNavigation(
      document.querySelector(".browser-toolbox-nav"),
      {
        sections: BrowserToolboxSettingsSections,
        documentRef: document,
      },
    ).init();
    BrowserToolboxI18n.apply(document);
  });

  teardown(() => BrowserToolboxI18n.setLocale("auto"));

  should("filter by translated group or section labels and keep the result count", () => {
    const result = navigation.filter("mouse");
    assert.equal(1, result.matchedSections);
    assert.isFalse(document.querySelector("[data-nav-group='browsingEnhancement']").hidden);
    assert.isTrue(document.querySelector("[data-nav-group='utilityTools']").hidden);
    assert.equal(
      ["mouse"],
      navigation.visibleButtons().map((button) => button.dataset.section),
    );

    const appearance = navigation.filter("appearance");
    assert.equal(1, appearance.matchedSections);
    assert.equal("appearance", navigation.visibleButtons()[0].dataset.section);
  });

  should("find a section by a field label instead of only its navigation title", () => {
    const result = navigation.filter("activation distance");
    assert.equal(1, result.matchedSections);
    assert.equal("mouse", navigation.visibleButtons()[0].dataset.section);
  });

  should("find smart selection and full-text search settings in every locale", () => {
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      BrowserToolboxI18n.setLocale(locale);
      BrowserToolboxI18n.apply(document);
      const labels = [
        "smartSelection",
        "smartSelectionEnabled",
        "smartSelectionContextMenu",
        "smartSelectionLocalSearch",
        "tabFullTextSearch",
        "tabFullTextTitle",
        "tabFullTextAction",
        "tabFullTextSearchEnabled",
      ].map((key) => BrowserToolboxI18n.message(key));
      for (const query of [...labels, "ft", "sel"]) {
        navigation.filter(query);
        const sections = navigation.visibleButtons().map((button) => button.dataset.section);
        if (!sections.includes("toolsOverview")) assert.fail(`${locale} 未找到快捷工具：${query}`);
      }
    }
  });

  should("restore all groups and native tab stops when the filter is cleared", () => {
    navigation.filter("pointer");
    navigation.filter("");
    assert.equal(12, navigation.buttons.filter((button) => !button.hidden).length);
    assert.isTrue(navigation.groups.every((group) => !group.hidden));
    assert.isTrue(navigation.categories.every((category) =>
      category.getAttribute("aria-expanded") === "true"
    ));
    assert.equal(12, navigation.buttons.filter((button) => button.tabIndex === 0).length);
    assert.equal(1, navigation.root.querySelectorAll('[aria-current="page"]').length);
  });

  should("label native groups and sections without tab widget roles", () => {
    assert.equal("NAV", navigation.root.tagName);
    assert.isFalse(navigation.root.hasAttribute("aria-orientation"));
    assert.equal(
      0,
      navigation.root.querySelectorAll("[aria-selected], [role=tablist], [role=tab]").length,
    );
    for (const category of navigation.categories) {
      const group = document.getElementById(category.getAttribute("aria-controls"));
      assert.equal("group", group.getAttribute("role"));
      assert.equal(category.id, group.getAttribute("aria-labelledby"));
    }
    for (const button of navigation.buttons) {
      const panel = document.getElementById(button.getAttribute("aria-controls"));
      assert.equal(button.id, panel.getAttribute("aria-labelledby"));
      assert.isFalse(panel.hasAttribute("tabindex"));
      assert.isFalse(panel.hasAttribute("role"));
    }
  });

  should("keep the current page while filtering and move focus on group activation", () => {
    const initial = navigation.activeButton;
    navigation.filter("activation distance");
    assert.equal("page", initial.getAttribute("aria-current"));
    const [mouse] = navigation.focusableButtons();
    assert.equal("mouse", mouse.dataset.section);
    assert.equal(0, mouse.tabIndex);
    const category = navigation.visibleCategories()[0];
    category.click();
    assert.equal(category, document.activeElement);
    assert.equal(0, navigation.focusableButtons().length);
    category.click();
    assert.equal(mouse, document.activeElement);
    assert.equal("page", mouse.getAttribute("aria-current"));
    assert.isFalse(initial.hasAttribute("aria-current"));
    assert.equal("mouse", navigation.panels.find((panel) => !panel.hidden).dataset.panel);
  });

  should("keep keyboard navigation across the four visible groups", () => {
    navigation.filter("");
    const activeGroup = navigation.activeButton.closest(".browser-toolbox-nav-group");
    const focusable = navigation.focusableButtons();
    assert.isTrue(focusable.length > 0);
    assert.equal(12, focusable.length);

    const currentGroupButtons = navigation.visibleButtons().filter((button) =>
      button.closest(".browser-toolbox-nav-group") === activeGroup
    );
    const lastInGroup = currentGroupButtons.at(-1);
    const next = navigation.visibleButtons()[navigation.visibleButtons().indexOf(lastInGroup) + 1];
    lastInGroup.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowDown" }),
    );
    assert.equal(
      next,
      navigation.activeButton,
    );
    assert.isFalse(next.closest(".browser-toolbox-nav-items").hidden);
    assert.equal(next, document.activeElement);
    assert.equal("page", next.getAttribute("aria-current"));
  });

  should("search Chinese labels after the locale changes", () => {
    BrowserToolboxI18n.setLocale("zh_CN");
    BrowserToolboxI18n.apply(document);
    const result = navigation.filter("站点");
    assert.equal(1, result.matchedSections);
    assert.equal(
      ["siteRules"],
      navigation.visibleButtons().map((button) => button.dataset.section),
    );
  });

  should("localize the settings page title with the rest of the document", () => {
    BrowserToolboxI18n.setLocale("zh_CN");
    BrowserToolboxI18n.apply(document);
    assert.equal("浏览器工具箱", document.title);
  });
});
