#!/usr/bin/env -S deno run -A
// 只使用合成网页和独立无头 profile 验证模板的真实设置及试算链路。
import { startBrowser } from "./e2e_quick_tools.js";
if (
  Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
) throw new Error("只允许独立无头浏览器");
const assert = (value, message) => {
  if (!value) throw new Error(message);
};
async function waitFor(test, message) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const value = await test();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(message);
}
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () =>
  new Response(
    '<!doctype html><meta charset="utf-8"><title>模板合成页</title><nav>合成导航</nav><article><h1>模板标题</h1><p>合成正文</p><section class="sidebar"><p>可排除的合成段落</p></section><p id="selected">选择范围内部</p></article>',
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  ));
const directory = await Deno.makeTempDir({ prefix: "markdown-template-e2e-" });
let browser, process, profile;
try {
  ({ browser, process, userDataDir: profile } = await startBrowser(server.addr.port, [
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ]));
  const service = await browser.waitForTarget((target) =>
    target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js")
  );
  const worker = await service.worker();
  const base = `chrome-extension://${new URL(service.url()).hostname}`;
  const session = await browser.target().createCDPSession();
  await session.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
  async function open(url) {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.bringToFront();
    await page.goto(url, { waitUntil: "load" });
    return page;
  }
  const statusIs = (page, key) =>
    page.evaluate(
      (name) =>
        document.querySelector("#markdown-template-settings [role=status]")?.textContent ===
          BrowserToolboxI18n.message(name),
      key,
    );
  const presets = (page) =>
    page.evaluate(async () => {
      const result = await chrome.runtime.sendMessage({
        handler: "browserToolbox.configuration",
        action: "readMarkdownPresets",
        input: {},
      });
      if (!result.ok) throw new Error(result.code);
      return result.value;
    });
  const set = (page, field, value) =>
    page.$eval(`[data-template-field="${field}"]`, (node, text) => {
      node.value = text;
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
  const activate = async (page, selector) => {
    await page.bringToFront();
    await page.focus(selector);
    await page.keyboard.press("Enter");
  };
  const click = (page, action) => activate(page, `[data-template-action="${action}"]`);
  async function openManager(page) {
    await page.waitForSelector('[data-settings-ready="true"]');
    await page.waitForSelector(
      '[data-tools-tabpanel="templates"]:not([hidden]) #markdown-template-manage',
      { visible: true },
    );
    assert(
      await page.evaluate(() =>
        !location.search && location.hash === "#toolsOverview" &&
        document.querySelector('[data-tools-tab="templates"]').getAttribute("aria-selected") ===
          "true" &&
        !document.querySelector("#markdown-template-settings .markdown-template-view")
      ),
      "模板入口须消费一次性参数、选中模板子页并按需加载",
    );
    // 初次挂载先画内置选项。等本地读取完成、选项被替换后再输入，避免迟到回填覆盖测试内容。
    await page.evaluate(() => {
      const observer = new MutationObserver((changes) => {
        if (
          changes.some(({ target, removedNodes }) =>
            target.matches?.('select[data-template-field="select"]') && removedNodes.length
          )
        ) {
          observer.disconnect();
          globalThis.__templateListLoaded = true;
        }
      });
      observer.observe(document.querySelector("#markdown-template-settings"), {
        childList: true,
        subtree: true,
      });
    });
    await activate(page, "#markdown-template-manage");
    await page.waitForFunction(() =>
      globalThis.__templateListLoaded &&
      !document.querySelector("#markdown-template-settings [role=status]").textContent
    );
    await page.waitForSelector('#markdown-template-settings [data-template-field="name"]', {
      visible: true,
    });
    return page;
  }
  const settingsPage = async () =>
    openManager(await open(`${base}/pages/mouse_options.html?toolsTab=templates#toolsOverview`));
  const configuration = (page) =>
    page.evaluate(async () => {
      const state = await BrowserToolboxConfigurationClientInstance.read();
      return JSON.stringify([state.revision, state.toolboxSource, state.keyboard]);
    });
  console.log("检查本机模板设置。");
  const settings = await settingsPage();
  await settings.setViewport({ width: 1440, height: 900 });
  const before = await configuration(settings);
  await set(settings, "name", "合成模板甲");
  await set(settings, "host", "example.test");
  await set(settings, "path", "/docs");
  await set(settings, "rules", "+ article\n- .sidebar");
  await set(settings, "tags", "资料\n开发,设计");
  await click(settings, "markdownTemplateSave");
  console.log("等待创建结果。");
  await waitFor(() => statusIs(settings, "markdownTemplateSaved"), "创建模板失败");
  let stored = await presets(settings);
  assert(
    stored.revision === 1 && stored.items.length === 1 && stored.items[0].rules.length === 2 &&
      JSON.stringify(stored.items[0].tags) === JSON.stringify(["资料", "开发,设计"]),
    "创建结果无效",
  );
  const savedId = stored.items[0].id;
  assert(
    await configuration(settings) === before &&
      await settings.$eval("#save-settings", (button) => button.disabled),
    "仅创建模板不应修改全局基线或制造全局草稿",
  );
  await set(settings, "name", "合成模板乙");
  await set(settings, "rules", "+ article\n- .sidebar\n- nav");
  await settings.click('[data-tools-tab="layout"]');
  await settings.waitForSelector(
    '#popup-layout-builder[data-layout-tier="wide"] [data-preset="geekCompact"]',
    { visible: true },
  );
  await settings.click('[data-preset="geekCompact"]');
  await settings.waitForSelector("#save-settings:enabled");
  await settings.click('[data-tools-tab="templates"]');
  assert(
    await settings.$eval('[data-template-field="name"]', (input) => input.value) === "合成模板乙",
    "切换布局与模板子页不得重载未保存模板",
  );
  await click(settings, "markdownTemplateSave");
  await waitFor(async () => (await presets(settings)).revision === 2, "编辑模板失败");
  stored = await presets(settings);
  assert(
    stored.items.length === 1 && stored.items[0].id === savedId &&
      stored.items[0].name === "合成模板乙" &&
      stored.items[0].rules.length === 3,
    "编辑产生重复模板",
  );
  await waitFor(() => statusIs(settings, "markdownTemplateSaved"), "模板独立保存未完成");
  assert(
    await configuration(settings) === before &&
      await settings.evaluate(() =>
        !document.querySelector("#save-settings").disabled &&
        document.querySelector('[data-preset="geekCompact"]').getAttribute("aria-pressed") ===
          "true" &&
        !document.querySelector('[data-builder-action="undo"]').disabled
      ),
    "模板独立保存不得提交、撤销或清空布局草稿",
  );
  await settings.click("#discard-changes");
  await settings.waitForFunction(() =>
    !document.querySelector("main").inert &&
    document.querySelector("#save-settings").disabled
  );
  assert(
    await configuration(settings) === before && (await presets(settings)).revision === 2,
    "放弃全局草稿不得回滚独立保存的模板",
  );
  await settings.click('[data-tools-tab="templates"]');
  await click(settings, "markdownTemplateExport");
  const exportedFile = await waitFor(async () => {
    for await (const entry of Deno.readDir(directory)) {
      if (entry.name.endsWith(".json")) return `${directory}/${entry.name}`;
    }
  }, "导出文件未生成");
  const exported = JSON.parse(await Deno.readTextFile(exportedFile));
  assert(
    exported.items[0].id === savedId && !JSON.stringify(exported).includes("合成正文"),
    "导出内容无效",
  );
  exported.items[0].id = "synthetic-import";
  exported.items[0].name = "合成导入";
  const importFile = `${directory}/import.json`;
  await Deno.writeTextFile(importFile, JSON.stringify(exported));
  const fileInput = await settings.$('[data-template-field="import"]');
  await fileInput.uploadFile(importFile);
  await waitFor(
    async () =>
      !await settings.$eval(
        '[data-template-action="markdownTemplateConfirmImport"]',
        (node) => node.disabled,
      ),
    "缺少导入预览",
  );
  assert(
    (await settings.$eval("#markdown-template-settings [role=status]", (node) => node.textContent))
      .includes("合成导入"),
    "导入前未显示变化",
  );
  await click(settings, "markdownTemplateConfirmImport");
  await waitFor(async () => (await presets(settings)).revision === 3, "导入失败");
  await fileInput.uploadFile(exportedFile);
  await waitFor(() => statusIs(settings, "markdownTemplateInvalid"), "重复 ID 未拒绝");
  const second = await settingsPage();
  await set(settings, "name", "较新的修改");
  await click(settings, "markdownTemplateSave");
  await waitFor(async () => (await presets(settings)).revision === 4, "新修改未保存");
  await set(second, "name", "过期的修改");
  await click(second, "markdownTemplateSave");
  await waitFor(() => statusIs(second, "markdownTemplateConflict"), "过期修订未拒绝");
  stored = await presets(settings);
  assert(
    stored.revision === 4 && stored.items.some((item) => item.name === "较新的修改") &&
      !stored.items.some((item) => item.name === "过期的修改"),
    "冲突覆盖了已保存内容",
  );
  assert(
    !await settings.evaluate(async () =>
      Object.hasOwn(
        await chrome.storage.sync.get("browserToolboxMarkdownPresets"),
        "browserToolboxMarkdownPresets",
      )
    ),
    "模板误入同步存储",
  );
  console.log("模板创建、编辑、导入导出、重复 ID、修订冲突和本机存储通过。");
  const source = await open(`http://127.0.0.1:${server.addr.port}/one`);
  const sourceId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
    source.url(),
  );
  assert(Number.isInteger(sourceId), "来源标签未登记");
  async function launch(intent, selectionText = "") {
    // 原生菜单只能从当前活动标签打开，且 load 回调不等于 tabs 状态已稳定。
    await source.bringToFront();
    const expectedUrl = source.url();
    await source.waitForFunction(
      (expected) => document.readyState === "complete" && location.href === expected,
      { timeout: 15000 },
      expectedUrl,
    );
    const ready = await waitFor(async () =>
      await worker.evaluate(async ({ tabId, expected }) => {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
        if (
          !(tab && tab.active && !tab.discarded && tab.status === "complete" &&
            tab.url === expected && frame && frame.url === expected &&
            (!frame.documentLifecycle || frame.documentLifecycle === "active"))
        ) return null;
        return {
          active: tab.active,
          status: tab.status,
          frameLifecycle: frame.documentLifecycle || "unsupported",
          addressesMatch: true,
        };
      }, { tabId: sourceId, expected: expectedUrl }), "来源标签或顶层文档未就绪");
    console.log("来源标签及顶层文档已就绪", intent, JSON.stringify(ready));
    if (intent === "selection") {
      const actualSelection = await source.evaluate(() => getSelection()?.toString() || "");
      assert(actualSelection === selectionText, "活动来源标签中的选区已变化");
    }
    const before = new Set(browser.targets());
    const result = await worker.evaluate(async ({ tabId, intent, selectionText }) => {
      const tab = await chrome.tabs.get(tabId);
      const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
        contextMenus: {},
        settingsRepository: BrowserToolboxSettingsRepositoryInstance,
      });
      return manager.handleClick({
        menuItemId: `browser-toolbox.configured-tool.page.markdown.${intent}`,
        pageUrl: tab.url,
        frameId: 0,
        ...(selectionText ? { selectionText } : {}),
      }, tab);
    }, { tabId: sourceId, intent, selectionText });
    assert(result?.ok, `菜单模拟失败：${JSON.stringify(result)}`);
    const target = await browser.waitForTarget((entry) =>
      !before.has(entry) && entry.type() === "page" &&
      entry.url().startsWith(`${base}/pages/tools/index.html?tool=page.markdown`)
    );
    const page = await target.page();
    try {
      await page.waitForFunction(
        () =>
          !document.querySelector("#markdown-copy")?.disabled &&
          Boolean(document.querySelector("#markdown-source")?.value),
        { timeout: 15000 },
      );
    } catch (error) {
      const sourceState = await source.evaluate(() => ({
        url: location.href,
        ready: document.readyState,
        visible: document.visibilityState,
        focused: document.hasFocus(),
        selected: getSelection()?.toString(),
      })).catch((failure) => ({ error: failure.message }));
      const workspaceState = await page.evaluate(() => ({
        url: location.href,
        ready: document.readyState,
        bodyReady: document.body?.dataset.toolReady,
        visible: document.visibilityState,
        focused: document.hasFocus(),
        status: document.querySelector("#tool-status")?.textContent,
        statusState: document.querySelector("#tool-status")?.dataset.state,
        empty: document.querySelector(".md-empty")?.textContent,
        copyDisabled: document.querySelector("#markdown-copy")?.disabled,
        editorPresent: Boolean(document.querySelector("#markdown-source")),
        editorLength: document.querySelector("#markdown-source")?.value?.length ?? null,
      })).catch((failure) => ({ error: failure.message }));
      const browserState = await worker.evaluate(async (tabId) => {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
        return {
          tab: tab &&
            {
              id: tab.id,
              active: tab.active,
              status: tab.status,
              discarded: tab.discarded,
              url: tab.url,
            },
          frame: frame &&
            { url: frame.url, lifecycle: frame.documentLifecycle, documentId: frame.documentId },
        };
      }, sourceId).catch((failure) => ({ error: failure.message }));
      console.error(
        "工作台等待失败诊断",
        JSON.stringify({ intent, result, sourceState, workspaceState, browserState }),
      );
      throw error;
    }
    return page;
  }
  const workspace = await launch("page");
  await activate(workspace, "#markdown-template");
  await workspace.waitForSelector(
    '.markdown-template-view:not([hidden]) [data-template-field="trial-rules"]',
  );
  const existing = new Set(browser.targets());
  await workspace.click('.markdown-template-view a[target="_blank"]');
  const reopenedTarget = await browser.waitForTarget(
    (target) =>
      target.type() === "page" && !existing.has(target) &&
      target.url().split(/[?#]/)[0] === `${base}/pages/mouse_options.html`,
    { timeout: 12000 },
  );
  const reopened = await reopenedTarget.page();
  try {
    await openManager(reopened);
    await reopened.select('[data-template-field="select"]', savedId);
    const expected = stored.items.find((item) => item.id === savedId);
    assert(
      await reopened.$eval('[data-template-field="name"]', (node) => node.value) ===
          expected.name &&
        await configuration(reopened) === before &&
        await reopened.$eval("#save-settings", (node) => node.disabled),
      "从工作台重开应正确回填已保存模板且全局设置不变",
    );
  } finally {
    await reopened.close();
    await workspace.bringToFront();
  }
  await set(workspace, "trial-rules", "+ article\n- .sidebar");
  await workspace.waitForFunction(() =>
    !document.querySelector('[data-template-action="markdownTemplateTryRules"]')?.disabled
  );
  await click(workspace, "markdownTemplateTryRules");
  await workspace.waitForFunction(
    () =>
      document.querySelector(".markdown-template-view [role=status]")?.textContent.includes(
        BrowserToolboxI18n.message("markdownTemplateExcludedBlocks"),
      ),
    { timeout: 10000 },
  );
  const result = await workspace.$eval(
    ".markdown-template-view [role=status]",
    (node) => node.textContent,
  );
  assert(
    result.includes("article") && result.includes(".sidebar") && /[1-9]/.test(result),
    `试算结果异常：${result}`,
  );
  await source.goto(`http://127.0.0.1:${server.addr.port}/changed`, { waitUntil: "load" });
  await click(workspace, "markdownTemplateTryRules");
  await workspace.waitForFunction(() =>
    document.querySelector(".markdown-template-view [role=status]")?.textContent ===
      BrowserToolboxI18n.message("markdownTemplateTrialFailed")
  );
  await source.bringToFront();
  await source.evaluate(() => {
    const node = document.querySelector("#selected").firstChild;
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const selection = await launch("selection", "选择范围内部");
  await activate(selection, "#markdown-template");
  assert(
    await selection.$eval(
      '[data-template-action="markdownTemplateTryRules"]',
      (node) => node.disabled,
    ),
    "选区不得试算其它区域",
  );
  console.log("单页试算、来源变化后拒绝、选区禁用通过；原生菜单可视点击未运行。");
} finally {
  await browser?.disconnect().catch(() => {});
  if (process) {
    try {
      process.kill("SIGTERM");
    } catch (_) { /* 已结束。 */ }
    await process.status.catch(() => {});
  }
  await server.shutdown();
  if (profile) await Deno.remove(profile, { recursive: true }).catch(() => {});
  await Deno.remove(directory, { recursive: true }).catch(() => {});
}
