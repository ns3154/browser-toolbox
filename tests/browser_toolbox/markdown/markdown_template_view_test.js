// SPDX-License-Identifier: GPL-3.0-or-later
import { JSDOM } from "jsdom";
import { mountTemplateView } from "../../../pages/tools/markdown/template_view.js";
import { normalizeTemplate } from "../../../pages/tools/markdown/templates.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => resolve = done);
  return { promise, resolve };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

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

Deno.test("模板导入只确认用户最后选择的文件", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const originalDocument = globalThis.document;
  const originalChrome = globalThis.chrome;
  const originalI18n = globalThis.BrowserToolboxI18n;
  globalThis.document = dom.window.document;
  globalThis.BrowserToolboxI18n = { message: (key) => key };
  const saved = [];
  globalThis.chrome = {
    runtime: {
      sendMessage: async ({ action, input }) => {
        if (action === "saveMarkdownPresets") {
          saved.push(input.items);
          return { ok: true, value: { revision: 1, items: input.items } };
        }
        return { ok: true, value: { version: 1, revision: 0, items: [] } };
      },
    },
  };
  try {
    const view = mountTemplateView(document.querySelector("#root"), { mode: "settings" });
    await view.open();
    const file = document.querySelector('[data-template-field="import"]');
    const accept = document.querySelector('[data-template-action="markdownTemplateConfirmImport"]');
    const first = deferred(), second = deferred();
    const choose = (request) => {
      Object.defineProperty(file, "files", {
        configurable: true,
        value: [{ size: 100, text: () => request.promise }],
      });
      file.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    };
    const json = (id) => JSON.stringify({ version: 1, items: [{ id, name: id }] });
    choose(first);
    choose(second);
    second.resolve(json("second"));
    await flush();
    first.resolve(json("first"));
    await flush();
    if (accept.disabled) throw new Error("最后选择的文件应保持待确认");
    accept.click();
    await flush();
    if (saved.length !== 1 || saved[0][0]?.id !== "second") {
      throw new Error("不得因旧文件读取较慢而导入错误的模板");
    }
    view.dispose();
  } finally {
    globalThis.document = originalDocument;
    globalThis.chrome = originalChrome;
    globalThis.BrowserToolboxI18n = originalI18n;
    dom.window.close();
  }
});

Deno.test("模板读取返回前用户选择和关闭弹窗不会被旧结果覆盖", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const originalDocument = globalThis.document;
  const originalChrome = globalThis.chrome;
  const originalI18n = globalThis.BrowserToolboxI18n;
  globalThis.document = dom.window.document;
  globalThis.BrowserToolboxI18n = { message: (key) => key };
  globalThis.chrome = { runtime: { getURL: (path) => path } };
  try {
    const first = deferred();
    chrome.runtime.sendMessage = () => first.promise;
    const changes = [];
    const view = mountTemplateView(document.querySelector("#root"), {
      source: { host: "docs.example.org", path: "/" },
      onChange: (template) => changes.push(template.id),
    });
    const opening = view.open();
    const select = document.querySelector('[data-template-field="select"]');
    select.value = "article";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    first.resolve({
      ok: true,
      value: {
        revision: 1,
        items: [normalizeTemplate({ id: "site", name: "站点", host: "docs.example.org" })],
      },
    });
    await opening;
    if (view.getTemplate().id !== "article" || changes.join(",") !== "article") {
      throw new Error("读取完成不得覆盖用户刚选择的模板");
    }
    view.dispose();

    const second = deferred();
    chrome.runtime.sendMessage = () => second.promise;
    const afterClose = [];
    const closedView = mountTemplateView(document.querySelector("#root"), {
      source: { host: "docs.example.org", path: "/" },
      onChange: (template) => afterClose.push(template.id),
    });
    const closing = closedView.open();
    document.querySelector('[data-template-action="close"]').click();
    second.resolve({
      ok: true,
      value: {
        revision: 1,
        items: [normalizeTemplate({ id: "site", name: "站点", host: "docs.example.org" })],
      },
    });
    await closing;
    if (afterClose.length || closedView.getTemplate().id !== "raw") {
      throw new Error("关闭后不得应用尚未返回的模板");
    }
    closedView.dispose();
  } finally {
    globalThis.document = originalDocument;
    globalThis.chrome = originalChrome;
    globalThis.BrowserToolboxI18n = originalI18n;
    dom.window.close();
  }
});

Deno.test("保存导入模板时不把未启用的规则变成包含规则", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const originalDocument = globalThis.document;
  const originalChrome = globalThis.chrome;
  const originalI18n = globalThis.BrowserToolboxI18n;
  globalThis.document = dom.window.document;
  globalThis.BrowserToolboxI18n = { message: (key) => key };
  const preset = normalizeTemplate({
    id: "site",
    name: "站点",
    rules: [{ id: "rule1", selector: "article" }],
    includeRuleIds: [],
    excludeRuleIds: [],
  });
  let saved;
  globalThis.chrome = {
    runtime: {
      sendMessage: async ({ action, input }) => {
        if (action === "saveMarkdownPresets") {
          saved = input.items;
          return { ok: true, value: { revision: 2, items: saved } };
        }
        return { ok: true, value: { version: 1, revision: 1, items: [preset] } };
      },
    },
  };
  try {
    const view = mountTemplateView(document.querySelector("#root"), { mode: "settings" });
    await view.open();
    const select = document.querySelector('[data-template-field="select"]');
    select.value = "site";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    document.querySelector('[data-template-action="markdownTemplateSave"]').click();
    await flush();
    if (!saved || saved[0].includeRuleIds.length || saved[0].excludeRuleIds.length) {
      throw new Error("未修改的规则状态必须原样保存");
    }
    view.dispose();
  } finally {
    globalThis.document = originalDocument;
    globalThis.chrome = originalChrome;
    globalThis.BrowserToolboxI18n = originalI18n;
    dom.window.close();
  }
});
