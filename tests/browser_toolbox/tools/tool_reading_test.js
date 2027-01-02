// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../pages/tools/tool_runtime.js";
import "../../../pages/tools/json_tool.js";
import "../../../pages/tools/tool_loader.js";
import { mountJson } from "../../../pages/tools/json_workspace.js";

Deno.test("编码页与通用工作台共用目录目标和导航标识，双向结果仍在同一页", async () => {
  const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    const main = doc.querySelector("main[data-tool-page]");
    const nav = main.querySelector("nav.workbench-breadcrumb");
    const template = doc.querySelector("#tool-workbench-template").content;
    const standard = template.querySelector("nav.workbench-breadcrumb");
    assert.equal(nav.dataset.i18nAriaLabel, "toolWorkbenchNavigation");
    assert.equal(nav.querySelector("a").dataset.i18n, "allTools");
    assert.equal(nav.querySelector("a").getAttribute("href"), "../mouse_options.html?toolsTab=tools#toolsOverview");
    assert.equal(nav.querySelector("a").getAttribute("href"), standard.querySelector("a").getAttribute("href"));
    assert.ok(nav.querySelector("h1#tool-title"));
    for (const direction of ["encode", "decode"]) {
      assert.ok(main.querySelector("#codec-" + direction + "-result"));
    }
  } finally {
    dom.window.close();
  }
});

Deno.test("JSON 换行只切换输入展示，保留选区、原始行尾、结果和交接版本", async () => {
  const dom = new JSDOM(
    '<main class="tool-workbench"><div class="workbench-header-actions"></div>' +
      '<div id="toolbar"></div><footer></footer></main>',
  );
  const saved = new Map();
  const controller = new AbortController();
  try {
    for (const [key, value] of Object.entries({
      document: dom.window.document,
      Event: dom.window.Event,
      BrowserToolboxI18n: { message: (key) => key },
    })) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    dom.window.HTMLElement.prototype.scrollTo = () => {};
    const one = (selector) => document.querySelector(selector);
    const view = mountJson({
      descriptor: globalThis.BrowserToolboxToolRegistry.get("json.format"),
      implementation: globalThis.BrowserToolboxToolLoader.load("json.format"),
      toolbar: one("#toolbar"),
      footer: one("footer"),
      signal: controller.signal,
      stats() {},
      status() {},
    });
    const wrap = one("#json-wrap");
    const field = view.input.input;
    assert.equal(wrap.getAttribute("aria-controls"), field.id);
    assert.equal(wrap.getAttribute("aria-pressed"), "false");
    assert.equal(field.wrap, "off");
    const source = '{\r\n"long":"' + "文".repeat(500) + '","id":9007199254740993}';
    view.input.set(source);
    await view.refresh();
    const revision = view.input.interactionRevision;
    const output = one("#tool-output").textContent;
    assert.ok(output.includes("9007199254740993"));
    field.setSelectionRange(12, 30);
    for (const enabled of [true, false]) {
      wrap.click();
      assert.equal(wrap.getAttribute("aria-pressed"), String(enabled));
      assert.equal(field.wrap, enabled ? "soft" : "off");
      assert.equal(view.input.element.classList.contains("json-wrap"), enabled);
      assert.equal(view.input.interactionRevision, revision);
      assert.deepEqual([field.selectionStart, field.selectionEnd], [12, 30]);
      assert.equal(view.input.readValue(), source);
      assert.equal(field.value, source.replace("\r\n", "\n"));
      assert.equal(one("#tool-output").textContent, output);
      assert.equal(one("#tool-copy").disabled, false);
    }
  } finally {
    controller.abort();
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
