#!/usr/bin/env -S deno run -A
// 复用快捷工具测试的独立无头浏览器，避免连接或抢占用户的现有窗口。
import { startBrowser } from "./e2e_quick_tools.js";

if (Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")) {
  throw new Error("多语言测试只允许自行启动独立无头浏览器，不接受有头或外部连接。");
}
const { browser, process: chromeProcess, userDataDir } = await startBrowser(0);
const errors = [];
const evidence = new URL(
  Deno.env.get("BROWSER_TOOLBOX_E2E_EVIDENCE_URL") ||
    "../local-development/features/localization/evidence/",
  import.meta.url,
);
await Deno.mkdir(evidence, { recursive: true });
const fixture = Deno.serve({ hostname: "127.0.0.1", port: 0 }, () =>
  new Response(
    '<!doctype html><meta charset="utf-8"><title>多语言测试页</title><h1>多语言测试页</h1><a href="#sample">本地链接</a><p id="sample">按 ? 打开扩展帮助。</p>',
    { headers: { "content-type": "text/html; charset=utf-8" } },
  ));
const results = [];

function assert(value, message) {
  if (!value) throw new Error(message);
}

async function newPage() {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  return page;
}

async function assertLocale(page, locale) {
  await page.waitForFunction(
    (expected) => document.documentElement.lang === expected && document.body.innerText.length > 30,
    { polling: 50, timeout: 10000 },
    locale.replaceAll("_", "-"),
  );
}

async function checkCommandCenter(extensionBase, locale, catalog, panelCount) {
  const center = await newPage();
  await center.bringToFront();
  await center.goto(`${extensionBase}/pages/command_center.html`);
  await assertLocale(center, locale);
  await center.waitForSelector('[data-entry-id^="setting:"]');
  const count = await center.$$eval('[data-entry-id^="setting:"]', (items) => items.length);
  assert(count === panelCount, `${locale} 命令中心仅列出 ${count}/${panelCount} 个设置入口`);
  const search = (query) => center.$eval("#command-center-search", (input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, query);
  for (const [key, id] of [
    ["toolKeywordValidate", "json.format"], ["toolKeywordDiff", "text.diff"], ["toolKeywordTimezone", "time.convert"],
  ]) {
    await search(catalog[key].message);
    assert(await center.$(`[data-entry-id="tool:${id}"]`), `${locale} 的目录关键词未命中 ${id}`);
  }
  for (const [query, expected] of [["md", "page.markdown"], ["markdown", "page.markdown"], ["md5", "codec.transform"]]) {
    await search(query);
    const selected = await center.$eval('[role="option"][aria-selected="true"]', (item) => item.dataset.entryId);
    assert(selected === `tool:${expected}`, `${locale} 搜索 ${query} 应首选 ${expected}，实际 ${selected}`);
    if (expected === "page.markdown") {
      const title = await center.$eval('[role="option"][aria-selected="true"]', (item) => item.textContent);
      assert(title.includes(catalog.toolPageMarkdown.message), `${locale} 命令面板标题不一致`);
    }
  }
  if (locale !== "zh_CN") {
    await center.close();
    return;
  }
  await search("备份");
  const selected = await center.$eval('[role="option"][aria-selected="true"]', (item) => item.dataset.entryId);
  assert(selected === "setting:backupAbout", "搜索备份应首选备份设置");
  // 按下回车就会打开设置并关闭命令中心，松键发给新标签页。
  const [opened] = await Promise.all([
    browser.waitForTarget((target) => target.url() === `${extensionBase}/pages/mouse_options.html#backupAbout`),
    center.keyboard.down("Enter"),
  ]);
  const backup = await opened.page();
  await backup.keyboard.up("Enter");
  await backup.waitForSelector('[data-panel="backupAbout"]:not([hidden])', { visible: true });
  await backup.close();
}

async function checkWidth(page, label, width, locale) {
  await page.setViewport({ width, height: width < 500 ? 844 : 800, deviceScaleFactor: 1 });
  const geometry = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  assert(
    geometry.document <= geometry.viewport + 1,
    `${label}/${locale}/${width} 页面横向溢出：${JSON.stringify(geometry)}`,
  );
  if (label === "settings") {
    const clippedButtons = await page.$$eval(
      ".browser-toolbox-save-bar button",
      (buttons) =>
        buttons.filter((button) => {
          const bounds = button.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(button);
          return [...range.getClientRects()].some((text) =>
            text.left < bounds.left - 1 || text.right > bounds.right + 1 ||
            text.top < bounds.top - 1 || text.bottom > bounds.bottom + 1
          );
        }).map((button) => button.textContent),
    );
    assert(clippedButtons.length === 0, `${locale}/${width} 按钮文字溢出：${clippedButtons}`);
  }
  if (label === "password.generate") {
    const layout = await page.$$eval(
      '[data-segment="password-length"] button',
      (buttons) => ({
        count: buttons.length,
        clipped: buttons.filter((button) => {
          const bounds = button.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(button);
          return !bounds.width || !bounds.height || [...range.getClientRects()].some((text) =>
            text.left < bounds.left - 1 || text.right > bounds.right + 1 ||
            text.top < bounds.top - 1 || text.bottom > bounds.bottom + 1
          );
        }).map((button) => button.textContent),
      }),
    );
    assert(layout.count === 4 && layout.clipped.length === 0,
      `${locale}/${width} 密码长度按钮异常：${JSON.stringify(layout)}`);
  }
  if (["zh_TW", "ja", "es"].includes(locale) ||
    label === "action" && [320, 360, 400].includes(width)) {
    if (label === "settings" && width < 500) {
      await page.$eval("[data-panel='general']", (node) => node.scrollIntoView());
    }
    const screenshot = { path: new URL(`${locale}-${label}-${width}.png`, evidence).pathname };
    if (label === "action") {
      const size = await page.evaluate(() => ({
        width: innerWidth, height: Math.ceil(document.body.getBoundingClientRect().height),
      }));
      screenshot.clip = { x: 0, y: 0, width: size.width, height: size.height };
    }
    await page.screenshot(screenshot);
  }
  return geometry;
}

async function checkMarkdownSplitHeaders(page, locale) {
  await page.setViewport({ width: 800, height: 420, deviceScaleFactor: 1 });
  await page.bringToFront();
  const rail = await page.$eval(".md-rail-toggle", (node) => ({
    visible: node.getClientRects().length > 0,
    expanded: node.getAttribute("aria-expanded") === "true",
  }));
  if (rail.visible && !rail.expanded) await page.click(".md-rail-toggle");
  await page.click('#markdown-view-tabs [data-value="split"]');
  for (const key of ["Home", "End"]) {
    await page.focus("#markdown-split-resizer");
    await page.keyboard.press(key);
    const issues = await page.evaluate(() => {
      const result = [];
      for (const pane of document.querySelectorAll(".md-pane")) {
        if (!pane.getClientRects().length) continue;
        const bounds = pane.getBoundingClientRect();
        const header = pane.querySelector(".md-pane-subhead").getBoundingClientRect();
        const nodes = [...pane.querySelectorAll(
          ".md-pane-subhead button, .md-pane-subhead .md-pane-title, .md-pane-subhead .md-edited",
        )].filter((node) => node.getClientRects().length && getComputedStyle(node).visibility !== "hidden");
        for (const [index, node] of nodes.entries()) {
          const rect = node.getBoundingClientRect();
          if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
            rect.top < header.top - 1 || rect.bottom > header.bottom + 1) {
            result.push(`${node.textContent.trim()} 超出栏位`);
          }
          if (node.tagName === "BUTTON") {
            const range = document.createRange();
            range.selectNodeContents(node);
            if ([...range.getClientRects()].some((text) =>
              text.left < rect.left - 1 || text.right > rect.right + 1 ||
              text.top < rect.top - 1 || text.bottom > rect.bottom + 1
            )) result.push(`${node.textContent.trim()} 文字被裁切`);
          }
          for (const other of nodes.slice(index + 1)) {
            const next = other.getBoundingClientRect();
            if (Math.min(rect.right, next.right) - Math.max(rect.left, next.left) > 1 &&
              Math.min(rect.bottom, next.bottom) - Math.max(rect.top, next.top) > 1) {
              result.push(`${node.textContent.trim()} 与 ${other.textContent.trim()} 重叠`);
            }
          }
        }
      }
      return result;
    });
    if (issues.length) {
      await page.screenshot({ path: new URL(`${locale}-markdown-split-${key}.png`, evidence).pathname });
    }
    assert(!issues.length, `${locale} Markdown 极窄栏位 ${key}：${JSON.stringify(issues)}`);
  }
  if (rail.visible && !rail.expanded) await page.click(".md-rail-toggle");
}

async function checkTimeThemes(page, locale) {
  const city = { en: "Paris", es: "París", ja: "パリ", zh_CN: "巴黎", zh_TW: "巴黎" }[locale];
  await page.click("#time-zone");
  await page.$eval("#time-zone-search", (field, value) => {
    field.value = value;
    field.dispatchEvent(new Event("input"));
  }, city);
  assert(await page.$('#time-zone-list [data-id="Europe/Paris"]'), `${locale} 应能用本地化城市名搜索巴黎`);
  await page.keyboard.press("Escape");
  await page.click("#time-current-toggle");
  for (const width of [1024, 1440]) {
    await page.setViewport({ width, height: 900 });
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector(".tc-rows").getBoundingClientRect().bottom <= 900);
    assert(fits, `${locale} / ${width} 应在首屏显示完整矩阵`);
  }
  for (const scheme of ["light", "dark"]) {
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
    for (const theme of ["sage-mist", "cobalt", "paper-ink", "slate"]) {
      await page.evaluate((preset) => globalThis.BrowserToolboxTheme.applyTheme(preset), theme);
      await page.click("#time-zone");
      const colors = await page.evaluate(() => {
        const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
        const rgb = (css) => {
          canvas.fillStyle = css;
          canvas.fillRect(0, 0, 1, 1);
          return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
        };
        const luma = (rgb) => rgb.map((c) => c / 255).map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
          .reduce((total, value, i) => total + value * [.2126, .7152, .0722][i], 0);
        const style = (selector) => getComputedStyle(document.querySelector(selector));
        const quick = style('.tc-quick [aria-pressed="true"]');
        const active = style('.tc-pop [aria-selected="true"]');
        const contrast = [luma(rgb(quick.color)), luma(rgb(quick.backgroundColor))].sort((a, b) => a - b);
        return {
          paired: quick.color === active.color && quick.backgroundColor === active.backgroundColor &&
            rgb(quick.color).join() === rgb(quick.getPropertyValue("--bt-accent-contrast")).join() &&
            rgb(quick.backgroundColor).join() === rgb(quick.getPropertyValue("--bt-accent")).join(),
          contrast: (contrast[1] + .05) / (contrast[0] + .05),
          bands: ["day", "twilight", "night"].map((band) => luma(rgb(style(`.tc-hour[data-band="${band}"]`).backgroundColor))),
          frame: rgb(style(".focus-col").borderLeftColor).join(),
          halo: style(".focus-col").boxShadow,
        };
      });
      const [day, twilight, night] = colors.bands;
      assert(colors.paired && colors.contrast >= 4.5 && day > twilight && twilight > night &&
        (theme !== "slate" || colors.halo.includes("inset") && colors.halo.includes("1.5px")) &&
        (theme !== "paper-ink" || scheme !== "dark" || colors.frame === "244,124,84"),
        `${locale} / ${theme} / ${scheme} 选态或矩阵颜色异常：${JSON.stringify(colors)}`);
      if (locale === "zh_CN" && theme === "slate" && scheme === "dark") {
        await page.screenshot({ path: new URL("time-zone-picker-dark.png", evidence).pathname });
      }
      await page.keyboard.press("Escape");
      if (locale === "zh_CN") {
        await page.screenshot({ path: new URL(`time-${theme}-${scheme}.png`, evidence).pathname });
      }
    }
  }
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await page.evaluate(() => globalThis.BrowserToolboxTheme.applyTheme("sage-mist"));
  if (locale === "zh_CN") {
    for (const width of [1024, 390]) {
      await page.setViewport({ width, height: 900 });
      await page.screenshot({ path: new URL(`time-sage-mist-${width}.png`, evidence).pathname, fullPage: width === 390 });
    }
  }
  console.log(`时间工具五语验收：${locale} 城市名搜索、双桌面首屏、八态配色通过`);
}

try {
  const configuredId = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_ID");
  // 扩展工作线程可能已经休眠；已知安装 ID 时直接打开设置页，由页面唤醒工作线程。
  const targetUrl = configuredId
    ? `chrome-extension://${configuredId}/`
    : (await browser.waitForTarget(
      (target) =>
        target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js"),
      { timeout: 15000 },
    )).url();
  const base = new URL(targetUrl).origin;
  // 自定义协议的 URL.origin 可能为 null，直接从已发现的扩展工作线程提取前缀。
  const extensionBase = base === "null" ? targetUrl.split("/").slice(0, 3).join("/") : base;
  const options = await newPage();
  const tool = await newPage();
  const action = await newPage();
  const content = await newPage();
  await options.bringToFront();
  await options.goto(`${extensionBase}/pages/mouse_options.html#general`);
  await options.waitForSelector("button[data-section='general']");
  const choices = await options.$$eval(
    "#language option",
    (nodes) => nodes.map((node) => node.value),
  );
  assert(
    JSON.stringify(choices) === JSON.stringify(["auto", "en", "zh_CN", "zh_TW", "ja", "es"]),
    "语言选项不完整",
  );

  for (const locale of ["zh_TW", "ja", "es", "en", "zh_CN"]) {
    console.log(`开始检查：${locale}`);
    const catalog = JSON.parse(
      await Deno.readTextFile(new URL(`../_locales/${locale}/messages.json`, import.meta.url)),
    );
    const expectedMarkdownTitles = { en: "Webpage to Markdown", es: "Página a Markdown",
      ja: "ウェブページを Markdown に変換", zh_CN: "网页转 Markdown", zh_TW: "網頁轉 Markdown" };
    assert(catalog.toolPageMarkdown.message === expectedMarkdownTitles[locale], `${locale} 工具标题必须不带 MD 尾缀`);
    await options.bringToFront();
    await options.setViewport({ width: 1280, height: 800 });
    await options.click("button[data-section='general']");
    await options.select("#language", locale);
    if (await options.$eval("#save-settings", (node) => !node.disabled)) {
      await options.click("#save-settings");
      await options.waitForFunction(
        (expected) => document.querySelector("#save-status").textContent === expected,
        { timeout: 10000 },
        catalog.saved.message,
      );
    }
    assert(await options.$eval("#settings-error", (node) => !node.textContent), "设置保存出现错误");
    await options.reload();
    await assertLocale(options, locale);
    assert(await options.$eval("#language", (node) => node.value) === locale, "重开后语言未保留");
    assert(
      await options.$eval("#save-settings", (node) => node.textContent.trim()) ===
        catalog.saveSettings.message,
      "保存按钮语言不一致",
    );
    const titles = await options.evaluate(() => {
      const directory = [...document.querySelectorAll("#browser-tool-directory .browser-toolbox-tool-directory-item")]
        .find((item) => item.querySelector("code")?.textContent === "page.markdown");
      const row = document.querySelector('#context-menu-tool-list input[data-tool-id="page.markdown"]')?.closest("label");
      return { directory: directory?.querySelector("strong")?.textContent, setting: row?.querySelector("strong")?.textContent };
    });
    assert(titles.directory === catalog.toolPageMarkdown.message && titles.setting === catalog.toolPageMarkdown.message,
      `${locale} 工具目录或右键设置标题不一致：${JSON.stringify(titles)}`);
    const serviceTarget = await browser.waitForTarget((target) => target.type() === "service_worker" &&
      target.url().endsWith("/background_scripts/main.js"), { timeout: 15000 });
    const service = await serviceTarget.worker();
    const menuTitles = await service.evaluate(async (language) => {
      const entries = [];
      const contextMenus = { create: (properties) => { entries.push(properties); }, removeAll: (callback) => callback(),
        onClicked: { addListener() {} } };
      const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({ contextMenus });
      await manager.reconcile({ general: { language }, tools: { enabled: true,
        contextMenu: { enabled: true, toolIds: ["page.markdown"] } } });
      return entries.filter((item) => item.id.includes("page.markdown.")).map((item) => item.title);
    }, locale);
    assert(menuTitles.length === 4 && menuTitles.every((title) => title === catalog.toolPageMarkdown.message),
      `${locale} 右键菜单构造标题不一致：${JSON.stringify(menuTitles)}`);
    await options.click("button[data-section='toolsOverview']");
    const popupOption = '#action-tool-list input[data-tool-id="page.markdown"]';
    const wasPinned = await options.$eval(popupOption, (node) => node.checked);
    if (!wasPinned) {
      await options.click(popupOption);
      await options.click("#save-settings");
      await options.waitForFunction(() => document.querySelector("#save-settings").disabled &&
        document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved"));
    }
    await options.click("button[data-section='general']");
    const wide = await checkWidth(options, "settings", 1280, locale);
    const medium = await checkWidth(options, "settings", 900, locale);
    const narrow = await checkWidth(options, "settings", 390, locale);

    console.log(`设置保存与布局通过：${locale}`);
    await checkCommandCenter(extensionBase, locale, catalog, await options.$$eval("[data-panel]", (panels) => panels.length));
    console.log(`命令中心关键词和设置入口通过：${locale}`);
    await tool.bringToFront();
    await tool.goto(`${extensionBase}/pages/tools/index.html?tool=json.format`);
    await assertLocale(tool, locale);
    await tool.waitForSelector('body[data-tool-ready="true"]');
    await tool.waitForSelector("#tool-input");
    assert(
      await tool.$eval("#tool-input", (node) => node.placeholder) ===
        catalog.toolJsonInputHint.message,
      "JSON 输入提示语言不一致",
    );
    await tool.$eval("#tool-input", (input) => {
      input.value = '{"b":2,"a":"local"}';
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tool.waitForFunction(() =>
      document.querySelector("#json-result-tree")?.textContent.includes("local")
    );
    console.log(`JSON 工具通过：${locale}`);
    await checkWidth(tool, "json", 1280, locale);
    await checkWidth(tool, "json", 390, locale);

    await tool.emulateTimezone("Asia/Shanghai");
    await tool.goto(`${extensionBase}/pages/tools/index.html?tool=time.convert`);
    console.log(`检查时间工具：${locale}`);
    await assertLocale(tool, locale);
    await tool.waitForSelector("#time-zone[aria-label]");
    for (const [selector, key] of [
      ["#time-zone", "toolTimezone"],
      ['[data-segment="time-parse"]', "toolTimeParseMode"],
    ]) {
      assert(
        await tool.$eval(selector, (node) => node.getAttribute("aria-label")) ===
          catalog[key].message,
        `${locale} 时间工具的无障碍名称不一致：${selector}`,
      );
    }
    const timestampLabels = await tool.$$eval(
      "#time-current-seconds, #time-current-milliseconds",
      (nodes) => nodes.map((node) => (node.getAttribute("aria-labelledby") || "")
        .split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ")),
    );
    assert(
      timestampLabels[0].includes(catalog.toolTimeUnixSeconds.message) &&
        timestampLabels[1].includes(catalog.toolTimeUnixMillis.message) &&
        timestampLabels[0] !== timestampLabels[1],
      "当前时间戳的秒和毫秒应有不同且本地化的无障碍名称",
    );
    await checkWidth(tool, "time", 1280, locale);
    await checkWidth(tool, "time", 390, locale);
    await checkTimeThemes(tool, locale);

    for (const [id, key] of [
      ["config.convert", "toolConfigConvert"],
      ["table.convert", "toolTableConvert"],
      ["text.diff", "toolTextDiff"],
      ["id.generate", "toolIdGenerate"],
      ["password.generate", "toolPasswordGenerate"],
    ]) {
      await tool.goto(`${extensionBase}/pages/tools/index.html?tool=${id}`);
      await tool.waitForSelector('body[data-tool-ready="true"]');
      await assertLocale(tool, locale);
      assert(await tool.title() === catalog[key].message, `${locale} 工具标题不一致：${id}`);
      assert(
        await tool.$eval(".workbench-breadcrumb a", (link) => link.textContent) === catalog.allTools.message,
        `${locale} 面包屑未翻译：${id}`,
      );
      await checkWidth(tool, id, 1280, locale);
      await checkWidth(tool, id, 390, locale);
      if (id === "password.generate") await checkWidth(tool, id, 320, locale);
    }

    await tool.goto(`${extensionBase}/pages/tools/index.html?tool=page.markdown&source=settings`);
    await assertLocale(tool, locale);
    await tool.waitForSelector("#markdown-template");
    assert(await tool.title() === catalog.toolPageMarkdown.message, `${locale} Markdown 标题不一致`);
    assert(await tool.$eval(".workbench-breadcrumb #tool-title", (node) => node.textContent) === catalog.toolPageMarkdown.message,
      `${locale} Markdown 面包屑标题不一致`);
    const editorLabel = { en: "Edit", es: "Editar", ja: "編集", zh_CN: "编辑", zh_TW: "編輯" }[locale];
    assert(catalog.toolMarkdownSource.message === editorLabel &&
      await tool.$eval('#markdown-view-tabs [data-value="source"]', (node) => node.textContent) === editorLabel,
      `${locale} 编辑页签未显示正确翻译`);
    await tool.waitForSelector("textarea#markdown-source");
    assert(await tool.$eval("#markdown-source", (node) => node.placeholder) === catalog.toolMarkdownBlankPlaceholder.message,
      `${locale} 空白稿输入提示不一致`);
    await tool.waitForFunction((hint) => document.querySelector(".md-network-note")?.textContent.includes(hint),
      { timeout: 10000 }, catalog.toolMarkdownBlankSaveHint.message);
    assert(await tool.$eval("#markdown-copy", (node) => node.textContent.trim()) === catalog.toolMarkdownCopy.message,
      `${locale} Markdown 复制按钮未本地化`);
    assert(await tool.$eval("#markdown-download", (node) => node.textContent.trim()) === catalog.toolMarkdownDownload.message,
      `${locale} Markdown 下载按钮未本地化`);
    assert(await tool.$eval("#markdown-archive", (node) => node.textContent.trim()) === catalog.toolMarkdownZip.message,
      `${locale} Markdown ZIP 按钮未本地化`);
    await checkMarkdownSplitHeaders(tool, locale);
    const templateAccess = await tool.evaluate(async () => ({
      read: await chrome.runtime.sendMessage({ handler: "browserToolbox.configuration", action: "readMarkdownPresets", input: {} }),
      write: await chrome.runtime.sendMessage({ handler: "browserToolbox.configuration", action: "saveMarkdownPresets", input: { expectedRevision: 0, items: [] } }),
    }));
    assert(templateAccess.read.ok && !templateAccess.write.ok && templateAccess.write.code === "PERMISSION_DENIED",
      `${locale} 无来源 Markdown 页面应可读模板，但不能写配置：${JSON.stringify(templateAccess)}`);
    await tool.click("#markdown-template");
    await tool.waitForSelector(".markdown-template-view:not([hidden])");
    assert(await tool.$eval(".markdown-template-view h3", (node) => node.textContent) === catalog.markdownTemplateManage.message,
      `${locale} 模板管理入口未本地化`);
    await checkWidth(tool, "markdown", 1280, locale);
    await checkWidth(tool, "markdown", 390, locale);

    await tool.goto(`${extensionBase}/pages/onboarding.html`);
    await assertLocale(tool, locale);
    assert(
      await tool.$eval("[data-i18n='onboardingPause']", (node) => node.textContent) ===
        catalog.onboardingPause.message,
      "入门指引应使用已保存语言",
    );
    await checkWidth(tool, "onboarding", 1280, locale);
    await checkWidth(tool, "onboarding", 390, locale);

    await content.goto(`http://127.0.0.1:${fixture.addr.port}/`, { waitUntil: "networkidle0" });
    const titleAction = await newPage();
    await content.bringToFront();
    await titleAction.goto(`${extensionBase}/pages/action.html`);
    await assertLocale(titleAction, locale);
    await titleAction.waitForSelector('#browser-toolbox-tool-buttons [data-tool-id="page.markdown"]');
    assert(await titleAction.$eval('#browser-toolbox-tool-buttons [data-tool-id="page.markdown"] strong', (node) => node.textContent) ===
      catalog.toolPageMarkdown.message, `${locale} 动作弹窗标题不一致`);
    await titleAction.close();
    if (!wasPinned) {
      await options.bringToFront();
      await options.click("button[data-section='toolsOverview']");
      await options.click(popupOption);
      await options.click("#save-settings");
      await options.waitForFunction(() => document.querySelector("#save-settings").disabled &&
        document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved"));
    }
    console.log(`检查动作弹窗：${locale}`);
    await content.bringToFront();
    await action.goto(`${extensionBase}/pages/action.html`);
    await assertLocale(action, locale);
    await action.waitForFunction(() =>
      getComputedStyle(document.querySelector("#browser-toolbox-enhancement-summary")).display !== "none",
      { polling: 50, timeout: 10000 },
    );
    // 弹窗已绑定测试网页；切回独立无头窗口中的弹窗，使后面的交互能收到渲染帧。
    await action.bringToFront();
    assert(
      await action.$eval("[data-i18n='quickTools']", (node) => node.textContent) ===
        catalog.quickTools.message,
      "弹窗页语言不一致",
    );
    await checkWidth(action, "action", 440, locale);
    const popupWidths = [];
    for (const width of [320, 360, 400]) {
      await checkWidth(action, "action", width, locale);
      const grid = await action.$eval("#browser-toolbox-tool-buttons", (element) => {
        const cards = [...element.children].map((item) => item.getBoundingClientRect())
          .filter((item) => item.width > 0 && item.height > 0);
        return cards.slice(0, 2).map((item) => ({ left: item.left, right: item.right, top: item.top }));
      });
      assert(grid.length === 2 && Math.abs(grid[0].top - grid[1].top) < 1 &&
        grid[1].left >= grid[0].right, `${locale}/${width} 快捷工具未按双列排列`);
      const enhancements = await action.$eval(".browser-toolbox-enhancement-grid", (element) => {
        const cards = [...element.children].map((item) => item.getBoundingClientRect())
          .filter((item) => item.width > 0 && item.height > 0)
          .sort((left, right) => left.top - right.top || left.left - right.left);
        return cards.slice(0, 2).map((item) => ({ left: item.left, right: item.right, top: item.top }));
      });
      assert(enhancements.length === 2 && Math.abs(enhancements[0].top - enhancements[1].top) < 1 &&
        enhancements[1].left >= enhancements[0].right, `${locale}/${width} 浏览增强未按双列排列`);
      {
        const clipped = await action.$$eval(
          ".browser-toolbox-enhancement-copy strong, .browser-toolbox-tool-card-copy strong, " +
            ".browser-toolbox-footer-link > span:last-child, .browser-toolbox-session-heading-row h2, " +
            ".browser-toolbox-site-status, .browser-toolbox-session-status, " +
            ".browser-toolbox-secondary-button, .browser-toolbox-section-heading h2, .browser-toolbox-text-link",
          (nodes) => nodes.filter((node) => {
            const bounds = node.getBoundingClientRect();
            if (bounds.width === 0 || bounds.height === 0) return false;
            const range = document.createRange();
            range.selectNodeContents(node);
            return [...range.getClientRects()].some((rect) => rect.left < bounds.left - 1 ||
              rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1);
          }).map((node) => node.textContent.trim()),
        );
        assert(clipped.length === 0, `${locale}/${width} 弹窗文字越界：${clipped}`);
      }
      const geometry = await action.evaluate(() => {
        const visible = (node) => {
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== "hidden";
        };
        const collisions = [];
        for (const selector of [
          ".browser-toolbox-action-brand", ".browser-toolbox-site-heading-row",
          ".browser-toolbox-site-main", ".browser-toolbox-session-heading-row",
          "#browser-toolbox-tools .browser-toolbox-section-heading",
          ".browser-toolbox-enhancement-grid", "#browser-toolbox-tool-buttons",
          ".browser-toolbox-action-footer",
        ]) {
          const nodes = [...document.querySelector(selector).children].filter(visible);
          for (let left = 0; left < nodes.length; left++) {
            for (let right = left + 1; right < nodes.length; right++) {
              const a = nodes[left].getBoundingClientRect(), b = nodes[right].getBoundingClientRect();
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
                Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
                collisions.push(`${selector}: ${nodes[left].textContent.trim()} / ${nodes[right].textContent.trim()}`);
              }
            }
          }
        }
        const brokenWords = [];
        for (const element of document.querySelectorAll(
          ".browser-toolbox-enhancement-copy strong, .browser-toolbox-tool-card-copy strong, " +
            ".browser-toolbox-footer-link > span:last-child, .browser-toolbox-session-status, " +
            ".browser-toolbox-site-status, .browser-toolbox-secondary-button, " +
            ".browser-toolbox-session-heading-row h2, .browser-toolbox-section-heading h2, .browser-toolbox-text-link",
        )) {
          if (!visible(element)) continue;
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            for (const match of node.data.matchAll(/[A-Za-zÀ-ÖØ-öø-ÿ]+/g)) {
              const range = document.createRange();
              range.setStart(node, match.index);
              range.setEnd(node, match.index + match[0].length);
              if (range.getClientRects().length > 1) brokenWords.push(match[0]);
            }
          }
        }
        return { collisions, brokenWords, height: document.body.scrollHeight,
          viewport: innerWidth, documentWidth: document.documentElement.clientWidth,
          bodyWidth: document.body.getBoundingClientRect().width, bodyClientWidth: document.body.clientWidth,
          copyWidths: [...document.querySelectorAll(".browser-toolbox-enhancement-copy")]
            .map((node) => node.getBoundingClientRect().width) };
      });
      assert(geometry.collisions.length === 0, `${locale}/${width} 控件碰撞：${geometry.collisions}`);
      assert(geometry.brokenWords.length === 0, `${locale}/${width} 单词被从中间拆开：${geometry.brokenWords}`);
      assert(geometry.copyWidths.every((value) => value >= 126), `${locale}/${width} 瓦片文案宽度不足：${JSON.stringify(geometry)}`);
      if (width >= 360) assert(geometry.height <= 600, `${locale}/${width} 常规弹窗超过 600px：${geometry.height}`);
      const longHostname = "console.cloud.enterprise-production.long-name.example.com";
      const longTitle = await action.evaluate((hostname) => {
        const title = document.querySelector("#browser-toolbox-current-site-title");
        const original = { text: title.textContent, title: title.title };
        title.textContent = hostname;
        title.title = hostname;
        const result = { title: title.title, clipped: title.scrollWidth > title.clientWidth,
          overflow: getComputedStyle(title).textOverflow };
        title.textContent = original.text;
        title.title = original.title;
        return result;
      }, longHostname);
      assert(longTitle.title === longHostname && longTitle.clipped && longTitle.overflow === "ellipsis",
        `${locale}/${width} 长域名应保留完整提示并单行省略：${JSON.stringify(longTitle)}`);
      await action.$eval("#browser-toolbox-disable-session", (button) => button.click());
      await action.waitForFunction((expected) => {
        const button = document.querySelector("#browser-toolbox-disable-session");
        return !button.disabled &&
          document.querySelector(".browser-toolbox-section-count").textContent === expected &&
          document.querySelector("#browser-toolbox-enhancement-summary").classList.contains("is-paused-by-scope");
      }, { timeout: 10000 }, catalog.actionScopeSessionPaused.message);
      if (locale === "zh_CN" && width === 360) {
        const bounds = await action.$eval("body", (body) => body.getBoundingClientRect().height);
        await action.screenshot({ path: new URL("zh_CN-session-paused-360.png", evidence).pathname,
          clip: { x: 0, y: 0, width, height: Math.ceil(bounds) } });
      }
      await action.$eval("#browser-toolbox-disable-session", (button) => button.click());
      await action.waitForFunction(() => {
        const button = document.querySelector("#browser-toolbox-disable-session");
        return !button.disabled &&
          !document.querySelector("#browser-toolbox-enhancement-summary").classList.contains("is-paused-by-scope") &&
          /^\d\/4$/.test(document.querySelector(".browser-toolbox-section-count").textContent);
      }, { timeout: 10000 });
      popupWidths.push(width);
    }

    await content.goto(`http://127.0.0.1:${fixture.addr.port}/`);
    await content.bringToFront();
    await content.click("h1");
    await content.waitForFunction(() => document.hasFocus());
    // Vimium 按实体键与修饰键识别快捷键；仅输入问号文本不会等同于 Shift + /。
    await content.keyboard.down("Shift");
    await content.keyboard.press("Slash");
    await content.keyboard.up("Shift");
    const frame = await content.waitForFrame(
      (frame) => frame.url().endsWith("/pages/help_dialog_page.html"),
      { timeout: 10000 },
    );
    await frame.waitForFunction(
      (tag, label) => document.documentElement.lang === tag &&
        document.querySelector("#close")?.getAttribute("aria-label") === label,
      { polling: 50, timeout: 10000 },
      locale.replaceAll("_", "-"),
      catalog.close.message,
    );
    assert(
      await frame.$eval("#close", (node) => node.getAttribute("aria-label")) ===
        catalog.close.message,
      "网页内帮助未使用保存的语言",
    );
    await content.keyboard.press("Escape");
    results.push({
      locale,
      wide,
      medium,
      narrow,
      persisted: true,
      json: true,
      timeAccessibility: true,
      onboarding: true,
      action: true,
      popupWidths,
      contentHelp: true,
    });
    console.log(`通过：${locale} 保存与重开、JSON 操作、弹窗页、网页内帮助、宽窄屏布局。`);
  }

  await options.bringToFront();
  await options.setViewport({ width: 1280, height: 800 });
  await options.select("#language", "auto");
  await options.click("#save-settings");
  await options.waitForFunction(() =>
    document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved")
  );
  const automatic = await options.evaluate(() => ({
    browserLanguage: chrome.i18n.getUILanguage(),
    resolved: BrowserToolboxI18n.locale(),
    selected: document.querySelector("#language").value,
  }));
  assert(automatic.selected === "auto", "未恢复跟随浏览器");
  assert(errors.length === 0, `浏览器错误：${errors.join("\n")}`);
  const report = { version: await browser.version(), extensionBase, results, automatic, errors };
  await Deno.writeTextFile(
    new URL("report.json", evidence),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report, null, 2));
  await options.bringToFront();
  await action.close();
  await content.close();
} finally {
  await fixture.shutdown();
  browser.disconnect();
  try { chromeProcess.kill("SIGTERM"); } catch (_) { /* 浏览器可能已自行退出。 */ }
  await chromeProcess.status.catch(() => {});
  await Deno.remove(userDataDir, { recursive: true }).catch(() => {});
}
