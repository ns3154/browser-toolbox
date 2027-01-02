// SPDX-License-Identifier: GPL-3.0-or-later
// 按页面实际顺序加载样式，检查级联结果和真实控件。JSDOM 不排版，像素和换行由浏览器专项复核。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/shared/value_utils.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../lib/browser_toolbox/settings/settings_schema.js";
import "../../../lib/browser_toolbox/shared/popup_blocks.js";
import "../../../pages/popup/popup_renderer.js";
import "../../../pages/popup/popup_layout_builder.js";
import "../../../lib/browser_toolbox/tools/tool_catalog.js";
import "../../../pages/settings/tool_settings.js";
import { mountTemplateView } from "../../../pages/tools/markdown/template_view.js";

function page(file = "mouse_options.html", width) {
  const url = new URL("../../../pages/" + file, import.meta.url);
  const { window } = new JSDOM(Deno.readTextFileSync(url), { url: url.href });
  const doc = window.document;
  for (const link of doc.querySelectorAll('link[rel="stylesheet"]')) {
    const style = doc.createElement("style");
    style.textContent = Deno.readTextFileSync(new URL(link.href));
    link.replaceWith(style);
    assert.ok(style.sheet?.cssRules.length, link.href);
    if (width) {
      // JSDOM 不计算视口媒体查询。仅展开实际命中的宽度规则，保留它们在原表中的顺序。
      for (const rule of [...style.sheet.cssRules]) {
        if (!rule.media) continue;
        const bounds = [...rule.conditionText.matchAll(/\((min|max)-width:\s*(\d+)px\)/g)];
        if (
          !bounds.length ||
          bounds.some(([, edge, px]) => edge === "min" ? width < +px : width > +px)
        ) {
          continue;
        }
        const index = [...style.sheet.cssRules].indexOf(rule);
        for (const [offset, child] of [...rule.cssRules].entries()) {
          style.sheet.insertRule(child.cssText, index + offset);
        }
      }
    }
  }
  const get = (selector) => {
    const node = doc.querySelector(selector);
    assert.ok(node, selector);
    return node;
  };
  const css = (selector) => window.getComputedStyle(get(selector));
  return { doc, get, css, close: () => window.close() };
}

Deno.test("仅桌面布局子页在已保存时展示禁用的保存和放弃按钮", () => {
  for (const width of [540, 1024, 1099, 1280, 1440]) {
    const view = page("mouse_options.html", width);
    try {
      const { get, css } = view;
      const bar = get(".browser-toolbox-save-bar");
      const actions = ["#save-settings", "#discard-changes"];
      const panel = get('[data-panel="toolsOverview"]');
      const layout = get("#tools-tabpanel-layout");
      bar.dataset.dirty = "false";
      const expectActions = (shown) => {
        for (const selector of actions) {
          assert.equal(css(selector).display !== "none", shown, selector + " " + width);
          assert.equal(get(selector).disabled, bar.dataset.dirty === "false");
        }
        assert.notEqual(css("#save-status").display, "none");
      };
      expectActions(false);
      get('[data-panel="general"]').hidden = true;
      panel.hidden = false;
      expectActions(width >= 1100);
      if (width >= 1100) assert.equal(css("#save-status").order, "-1");
      for (const tab of ["tools", "templates"]) {
        layout.hidden = true;
        const subpage = get("#tools-tabpanel-" + tab);
        subpage.hidden = false;
        expectActions(false);
        subpage.hidden = true;
      }
      layout.hidden = false;
      bar.dataset.dirty = "true";
      for (const selector of actions) get(selector).disabled = false;
      expectActions(true);
      assert.notEqual(css(".browser-toolbox-save-hint").display, "none");
    } finally {
      view.close();
    }
  }
});

function editor({ doc, get }) {
  const builder = new BrowserToolboxPopupLayoutBuilder.PopupLayoutBuilder({
    container: get("#popup-layout-builder"),
    documentRef: doc,
  });
  builder.loadFromSettings(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS);
  return builder;
}

Deno.test("快捷工具面板在桌面保留设计净宽，宽度变化切换真实编辑器档位", () => {
  const view = page();
  try {
    const builder = editor(view);
    const panel = view.css('[data-panel="toolsOverview"]');
    const limit = parseFloat(panel.maxWidth);
    assert.ok(limit >= 1248, panel.maxWidth);
    assert.equal(view.css('[data-panel="general"]').maxWidth, "1080px");
    assert.equal(panel.boxSizing, "border-box");
    for (const [width, expected, tier] of [[1280, 1028, "medium"], [1440, 1188, "wide"]]) {
      const net = Math.min(width - 192, limit) - 2 * 30;
      assert.equal(net, expected);
      builder.applyWidthTier(net);
      assert.equal(builder.layoutTier, tier);
      assert.equal(view.css(".bt-builder-preview-pane").width, "284px");
    }
    for (const [width, tier] of [[959, "compact"], [799, "narrow"]]) {
      builder.applyWidthTier(width);
      assert.equal(builder.layoutTier, tier);
      view.get(".bt-builder-workspace > .bt-builder-preview-pane:first-child");
    }
    view.get(".bt-builder-simple-row-wrap.is-selected .bt-builder-inspector.is-inline");
    view.get(".bt-builder-preview-foldbar").click();
    assert.equal(view.css(".bt-builder-preview-mount").overflowX, "auto");
    assert.equal(view.css(".bt-builder-preview-mount > .bt-popup-surface").minWidth, "284px");
    assert.equal(builder.hasUnsavedChanges(), false);
  } finally {
    view.close();
  }
});

Deno.test("简洁行、完整表格和属性分段按钮不被设置页的通用按钮高度撑开", () => {
  const view = page();
  const { css } = view;
  try {
    const builder = editor(view);
    const checkTarget = (selector) => {
      const style = css(selector);
      const height = Math.max(parseFloat(style.minHeight) || 0, parseFloat(style.height) || 0);
      assert.ok(height >= 24 && height <= 30, selector + " " + height);
      assert.ok(Math.max(parseFloat(style.minWidth) || 0, parseFloat(style.width) || 0) >= 24);
    };
    checkTarget(".bt-builder-simple-row .bt-builder-icon-btn");
    checkTarget(".bt-builder-mode-switch button");
    checkTarget(".bt-builder-inspector .bt-builder-seg-icon-btn");
    assert.equal(css(".bt-builder-simple-row").minHeight, "33px");
    assert.equal(css(".bt-builder-inspector-inline .bt-builder-seg-group").flexGrow, "1");
    assert.equal(css(".bt-builder-modified-banner[hidden]").display, "none");
    builder.setViewMode("table");
    for (const width of [1028, 1188]) {
      builder.applyWidthTier(width);
      const head = css(".bt-builder-table-head");
      const row = css(".bt-builder-table-row");
      assert.equal(head.gridTemplateColumns, row.gridTemplateColumns);
      assert.equal(head.paddingLeft, row.paddingLeft);
      assert.equal(row.minHeight, "40px");
      checkTarget(".bt-builder-table-row .bt-builder-seg-btn");
      checkTarget(".bt-builder-table-row .bt-builder-seg-icon-btn");
      checkTarget(".bt-builder-table-row .bt-builder-icon-btn");
    }
    assert.equal(builder.hasUnsavedChanges(), false);
  } finally {
    view.close();
  }
});

Deno.test("原生弹窗与预览共享头尾底色、图标、普通行和模块开关热区", () => {
  const native = page("action.html");
  const preview = page();
  try {
    for (
      const [view, mode, mount] of [
        [native, "native", "#bt-popup-root"],
        [preview, "preview", "#popup-layout-builder"],
      ]
    ) {
      BrowserToolboxPopupRenderer.renderPopupSurface(view.get(mount), {
        mode,
        drawerOpen: true,
        banner: { text: "测试提示", actionLabel: "设置" },
      });
      const { css } = view;
      const header = css(".bt-popup-header");
      assert.equal(header.height, "40px");
      assert.equal(css(".bt-popup-footer").height, "34px");
      assert.equal(css(".bt-popup-block-btn").height, "33px");
      assert.notEqual(header.background, css(".bt-popup-surface").background);
      assert.equal(header.background, css(".bt-popup-footer").background);
      assert.ok(parseFloat(css(".bt-popup-icon-btn svg").width) >= 16);
      assert.ok(parseFloat(css(".bt-popup-switch").height) >= 24);
      assert.ok(parseFloat(css(".bt-popup-banner-action").minHeight) >= 24);
      assert.ok(parseFloat(css(".bt-popup-module-item").minHeight) >= 24);
    }
    for (
      const selector of [".bt-popup-site-btn", ".bt-popup-modules-title", ".bt-popup-block-btn"]
    ) {
      assert.equal(preview.css(selector).fontSize, native.css(selector).fontSize, selector);
      assert.equal(preview.css(selector).minHeight, native.css(selector).minHeight, selector);
    }
  } finally {
    native.close();
    preview.close();
  }
});

Deno.test("开发者抽屉居中双列工具保留 12px 字号和长名提示，动作行不受影响", () => {
  const native = page("action.html");
  const preview = page();
  try {
    const catalog = JSON.parse(
      Deno.readTextFileSync(new URL("../../../_locales/zh_CN/messages.json", import.meta.url)),
    );
    const message = (key) => catalog[key]?.message || key;
    for (
      const [view, mode, mount] of [
        [native, "native", "#bt-popup-root"],
        [preview, "preview", "#popup-layout-builder"],
      ]
    ) {
      const { css, get } = view;
      BrowserToolboxPopupRenderer.renderPopupSurface(get(mount), {
        mode,
        message,
        drawerOpen: true,
        layoutState: BrowserToolboxPopupBlocks.buildPresetState("developer"),
      });
      const tool =
        '.is-drawer [data-cols="3"][data-align="center"] button[data-tool-id="config.convert"]';
      const name = message("toolConfigConvert");
      assert.equal(get(tool).textContent, name);
      assert.ok(get(tool).title.includes(name));
      assert.equal(css(tool).fontSize, "12px");
      assert.equal(css(tool + " .bt-popup-block-text").textOverflow, "ellipsis");
      const left = parseFloat(css(tool).paddingLeft);
      assert.ok(left >= 3 && left <= 4, "单侧内边距 " + left);
      assert.equal(css(tool).paddingRight, css(tool).paddingLeft);
      assert.equal(css('[data-block-id="action:tabs"] button').paddingLeft, "10px");
      assert.equal(css('[data-tool-id="password.generate"]').paddingLeft, "10px");
    }
  } finally {
    native.close();
    preview.close();
  }
});

Deno.test("工具开关双列说明与分组目录保留整行切换、检索和跳转", () => {
  const view = page();
  const { doc, get, css } = view;
  const before = globalThis.document;
  try {
    globalThis.document = doc;
    BrowserToolboxToolSettings.render(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS, doc);
    const toggles = doc.querySelectorAll(".bt-tools-switch-card .browser-toolbox-tool-toggle");
    assert.equal(toggles.length, 5);
    for (const toggle of toggles) {
      const { gridTemplateColumns } = doc.defaultView.getComputedStyle(
        toggle.querySelector("span"),
      );
      assert.match(gridTemplateColumns, /repeat\(2,|1fr\).*1fr\)/);
      const input = toggle.querySelector("input");
      const prior = input.checked;
      toggle.querySelector("small").click();
      assert.equal(input.checked, !prior);
    }
    const item = ".browser-toolbox-tool-directory-item";
    assert.equal(
      doc.querySelectorAll(item).length,
      BrowserToolboxToolRegistry.list({ surface: "catalog" }).length,
    );
    assert.deepEqual(
      [...doc.querySelectorAll(".bt-catalog-open")].filter((el) => el.tagName === "BUTTON")
        .map((el) => el.parentElement.dataset.catalogId),
      ["page:tables", "page:images", "page:highlight"],
    );
    assert.equal(css(item).borderRadius, "0");
    assert.equal(css(item + " .browser-toolbox-tool-icon").padding, "0px");
    assert.ok(parseFloat(css(item + " a").minHeight) >= 24);
    const search = get("#browser-tool-directory-search");
    const forwarded = [];
    for (const type of ["input", "change"]) doc.addEventListener(type, () => forwarded.push(type));
    search.value = "qr.code";
    for (const type of ["input", "change"]) {
      search.dispatchEvent(new doc.defaultView.Event(type, { bubbles: true }));
    }
    assert.deepEqual(forwarded, []);
    assert.equal(doc.querySelectorAll(item).length, 1);
    assert.match(get(item + " a").href, /tool=qr\.code&source=settings$/);
  } finally {
    globalThis.document = before;
    view.close();
  }
});

Deno.test("模板选择旁提供导入导出，保存与删除有独立层级，紧凑多行输入仍可本机保存", async () => {
  const view = page();
  const { get, css } = view;
  const before = { document: globalThis.document, chrome: globalThis.chrome };
  const writes = [];
  try {
    globalThis.document = view.doc;
    globalThis.chrome = {
      runtime: {
        sendMessage: ({ action, input }) => {
          writes.push({ action, input });
          return { ok: true, value: { revision: writes.length, items: input.items || [] } };
        },
      },
    };
    const host = get("#markdown-template-settings");
    const templates = mountTemplateView(host, { mode: "settings" });
    await templates.open();
    get(".markdown-template-toolbar [data-template-action=markdownTemplateExport]");
    get(".markdown-template-toolbar input[type=file]");
    get(".markdown-template-toolbar [data-template-action=markdownTemplatePreview]");
    const save = "[data-template-action=markdownTemplateSave]";
    const remove = "[data-template-action=markdownTemplateDelete]";
    assert.notEqual(css(save).background, css(remove).background);
    assert.notEqual(css(save).color, css(remove).color);
    assert.equal(get(save).type, "button");
    assert.equal(get(remove).type, "button");
    const rules = get("textarea[data-template-field=rules]");
    const tags = get("textarea[data-template-field=tags]");
    assert.equal(rules.rows, 1);
    assert.equal(tags.rows, 1);
    rules.value = "+ article\n- .aside";
    tags.value = "测试\n示例";
    get("[data-template-field=name]").value = "测试模板";
    const forwarded = [];
    for (const type of ["input", "change"]) {
      view.doc.addEventListener(type, () => forwarded.push(type));
      rules.dispatchEvent(new view.doc.defaultView.Event(type, { bubbles: true }));
    }
    assert.deepEqual(forwarded, []);
    get(save).click();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(writes.map((item) => item.action), [
      "readMarkdownPresets",
      "saveMarkdownPresets",
    ]);
    assert.equal(writes[1].input.items[0].rules.length, 2);
    assert.deepEqual(writes[1].input.items[0].tags, ["测试", "示例"]);
    templates.dispose();
  } finally {
    Object.assign(globalThis, before);
    view.close();
  }
});

Deno.test("超额与冲突的诊断图标颜色不同，保留查看变化按钮和详情", () => {
  const view = page();
  try {
    const builder = editor(view);
    const icon = ".bt-builder-diag-card strong svg";
    builder.setExternalError({ type: "quota" });
    const quota = view.css(icon).background;
    builder.setExternalError({ type: "conflict", paths: ["tools.popup"] });
    assert.notEqual(view.css(icon).background, quota);
    view.get(".bt-builder-diag-actions button").click();
    assert.equal(view.get(".bt-builder-diag-pre").hidden, false);
    assert.equal(view.get(".bt-builder-diag-pre").textContent, "tools.popup");
  } finally {
    view.close();
  }
});
