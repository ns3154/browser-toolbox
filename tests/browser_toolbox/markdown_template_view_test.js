// SPDX-License-Identifier: GPL-3.0-or-later
import { JSDOM } from "jsdom";
import { mountTemplateView } from "../../pages/tools/markdown/template_view.js";

Deno.test("模板切换前可拒绝覆盖草稿，重新打开同一模板不触发重新生成", async () => {
  const dom = new JSDOM("<!doctype html><button id='opener'>open</button><div id='root'></div>");
  const originalDocument = globalThis.document;
  const originalChrome = globalThis.chrome;
  const originalI18n = globalThis.BrowserToolboxI18n;
  globalThis.document = dom.window.document;
  globalThis.chrome = {
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
      sendMessage: async () => ({ ok: true, value: { version: 1, revision: 0, items: [] } }),
    },
  };
  globalThis.BrowserToolboxI18n = { message: (key) => key };
  let mayReplace = false, changes = 0, prompts = 0;
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  try {
    const view = mountTemplateView(document.querySelector("#root"), {
      beforeChange() {
        prompts++;
        return mayReplace;
      },
      onChange() {
        changes++;
      },
    });
    await view.open();
    assert(changes === 0 && prompts === 0, "首次打开相同模板不应重新生成");
    const select = document.querySelector('[data-template-field="select"]');
    select.value = "article";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert(
      select.value === "raw" && view.getTemplate().id === "raw" && changes === 0 && prompts === 1,
      "拒绝切换后必须保留原模板",
    );
    mayReplace = true;
    select.value = "article";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert(view.getTemplate().id === "article" && changes === 1, "确认后应切换一次");
    await view.open();
    assert(changes === 1 && prompts === 2, "再次打开未修改的模板不得替换草稿");
    view.dispose();
  } finally {
    globalThis.document = originalDocument;
    globalThis.chrome = originalChrome;
    globalThis.BrowserToolboxI18n = originalI18n;
    dom.window.close();
  }
});
