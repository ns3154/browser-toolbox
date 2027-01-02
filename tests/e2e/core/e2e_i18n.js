#!/usr/bin/env -S deno run -A
// 复用快捷工具测试的独立无头浏览器，避免连接或抢占用户的现有窗口。
import { openNativePopup, startBrowser } from "./e2e_quick_tools.js";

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

function assertContrastPairs(context, pairs) {
  for (const [name, fg, bg, minimum] of pairs) {
    const luminance = (color) => {
      const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
      assert(rgb, `${context} ${name} 需要不透明颜色，实际为 ${color}`);
      return rgb.slice(1).map((c) => Number(c) / 255)
        .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    };
    const [low, high] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
    const ratio = (high + 0.05) / (low + 0.05);
    assert(ratio >= minimum, `${context} ${name} ${fg} / ${bg} 对比度 ${ratio} 低于 ${minimum}`);
  }
}

// 直接读取可见轨道和滑块，工具卡片的透明输入框本身不绘制开关。
async function assertCheckedSlider(page, selector, context) {
  const slider = await page.$eval(selector, async (track) => {
    track.getBoundingClientRect();
    await Promise.all(track.getAnimations({ subtree: true }).map((animation) => animation.finished));
    const knob = getComputedStyle(track, "::after");
    const box = track.getBoundingClientRect();
    const x = parseFloat(knob.left) + new DOMMatrixReadOnly(knob.transform).m41;
    const width = parseFloat(knob.width);
    return {
      painted: track.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        knob.content !== "none" && knob.display !== "none" && knob.visibility === "visible" &&
        knob.opacity === "1" && width > 0 && parseFloat(knob.height) > 0 &&
        x >= box.width / 2 && x + width <= box.width,
      ink: knob.backgroundColor,
      background: getComputedStyle(track).backgroundColor,
    };
  });
  assert(slider.painted, `${context} 选中滑块不可见或未移至右侧`);
  assertContrastPairs(context, [["选中滑块", slider.ink, slider.background, 3]]);
}

// 让真实内容滚到栏下，核对层叠顺序、顶栏可操作性及滚动后的底色。
async function assertScrolledBar(page, context, surface) {
  const viewport = page.viewport();
  // 工具子页紧凑化后桌面首屏可能放得下所有内容。保持桌面宽度，缩短真实视口以产生根滚动。
  const before = await page.evaluate(() => scrollY);
  try {
    await page.setViewport({ ...viewport, height: 480 });
    await checkPinnedBar(page, context, surface);
  } finally {
    await page.setViewport(viewport);
    await page.evaluate((top) => scrollTo({ top, behavior: "instant" }), before);
  }
}

async function checkPinnedBar(page, context, surface) {
  const result = await page.evaluate(() => {
    const bar = document.querySelector(".browser-toolbox-workspace-bar");
    const track = document.querySelector("#tools-enabled + span + i");
    scrollTo({ top: 0, behavior: "instant" });
    const before = track.getBoundingClientRect();
    const y = scrollY;
    try {
      scrollBy({ top: before.top + before.height / 2 - bar.offsetHeight / 2, behavior: "instant" });
      const box = bar.getBoundingClientRect();
      const hit = (node) => {
        const rect = node.getBoundingClientRect();
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      };
      const style = getComputedStyle(bar);
      return {
        pinned: style.position === "sticky" && scrollY > y && Math.abs(box.top) <= 1 && bar.contains(hit(track)),
        scroll: scrollY, height: innerHeight, trackTop: track.getBoundingClientRect().top,
        clear: ["#settings-section-search", "#dirty-status", "#save-settings"].every((key) => {
          const node = bar.querySelector(key);
          return node.contains(hit(node));
        }),
        surface: style.backgroundColor,
        opaque: style.opacity === "1" && style.backgroundImage === "none",
      };
    } finally {
      scrollTo({ top: y, behavior: "instant" });
    }
  });
  assert(result.pinned && result.clear && result.opaque && result.surface === surface,
    `${context} 滚动后吸顶栏遮挡异常：${JSON.stringify(result)}`);
}

// 复用首次切换语言产生的真实未保存状态，只预览配色，不写入主题设置。
async function assertSettingsContrast(page) {
  const original = await page.evaluate(() => document.documentElement.dataset.btTheme);
  const backgrounds = new Set();
  for (const [panel, selector, slider] of [
    ["wheel", "#wheel-bindings input[type=checkbox]:checked", "#wheel-enabled:checked"],
    ["toolsOverview", ".browser-toolbox-tool-option > input:checked", "#tools-enabled:checked + span + i"],
    ["jsonFormatter", "#document-auto-json:checked + span + i", "#document-auto-json:checked + span + i"],
  ]) {
    await page.$eval(`button[data-section='${panel}']`, (button) => button.click());
    if (panel === "toolsOverview") {
      await page.$eval('[data-tools-tab="tools"]', (tab) => tab.click());
    }
    await page.waitForSelector(selector, { visible: true });
    for (const scheme of ["light", "dark"]) {
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
      for (const theme of ["sage-mist", "cobalt", "paper-ink", "slate"]) {
        await page.evaluate((name) => { document.documentElement.dataset.btTheme = name; }, theme);
        await page.hover("#settings-section-search");
        const context = `${theme}/${scheme}/${panel}`;
        await assertCheckedSlider(page, slider, context);
        if (panel === "jsonFormatter") continue;
        const colors = await page.evaluate(async (selector, scheme) => {
          const find = (key) => document.querySelector(key);
          const save = find("#save-settings");
          const dirty = find("#dirty-status");
          const check = find(selector);
          const bar = find(".browser-toolbox-workspace-bar");
          if (!matchMedia(`(prefers-color-scheme: ${scheme})`).matches || save.disabled ||
            !dirty.innerText.trim() || !dirty.getClientRects().length || !check.getClientRects().length) {
            throw new Error("设置页未进入目标配色、未保存或勾选状态");
          }
          // 等待真实控件的颜色过渡结束，避免读到上一主题的中间色。
          await Promise.all([bar, save, check, find("#discard-changes")].flatMap((node) =>
            node.getAnimations().map((animation) => animation.finished)));
          const style = (key) => getComputedStyle(find(key));
          const mark = getComputedStyle(check, "::after");
          const surface = getComputedStyle(bar).backgroundColor;
          const search = style("#settings-section-search");
          const discard = style("#discard-changes");
          return {
            surface,
            sticky: getComputedStyle(bar).position === "sticky",
            mark: mark.content !== "none" && parseFloat(mark.borderRightWidth) > 0 &&
              parseFloat(mark.borderBottomWidth) > 0 && mark.borderBottomStyle === "solid" &&
              mark.borderRightStyle === "solid" && mark.backgroundColor === "rgba(0, 0, 0, 0)" &&
              mark.visibility === "visible" && mark.opacity === "1" && mark.display !== "none" &&
              parseFloat(mark.width) > 0 && parseFloat(mark.height) > 0 &&
              new DOMMatrixReadOnly(mark.transform).b > 0,
            hover: save.matches(":hover"),
            pairs: [
              ["对勾", mark.borderRightColor, getComputedStyle(check).backgroundColor, 3],
              ["对勾下沿", mark.borderBottomColor, getComputedStyle(check).backgroundColor, 3],
              ["保存快捷键", style(".browser-toolbox-save-hint").color, surface, 4.5],
              ["未保存提示", getComputedStyle(dirty).color, surface, 4.5],
              ["吸顶栏", getComputedStyle(bar).color, surface, 4.5],
              ["搜索状态", style("#settings-search-status").color, surface, 4.5],
              ["保存状态", style("#save-status").color, surface, 4.5],
              ["搜索框", search.color, search.backgroundColor, 4.5],
              ["放弃修改", discard.color, discard.backgroundColor, 4.5],
              ["主按钮", getComputedStyle(save).color, getComputedStyle(save).backgroundColor, 4.5],
            ],
          };
        }, selector, scheme);
        assert(colors.sticky && colors.mark && !colors.hover, `${context} 吸顶栏、勾选或按钮常态异常`);
        if (panel === "wheel") {
          const normal = colors.pairs.at(-1)[2];
          backgrounds.add(normal);
          await page.hover("#save-settings");
          const hover = await page.$eval("#save-settings", async (button) => {
            await Promise.all(button.getAnimations().map((animation) => animation.finished));
            const style = getComputedStyle(button);
            return { active: button.matches(":hover"), text: style.color, bg: style.backgroundColor };
          });
          assert(hover.active && hover.bg !== normal, `${context} 主按钮悬停未生效`);
          colors.pairs.push(["主按钮悬停", hover.text, hover.bg, 4.5]);
        }
        assertContrastPairs(context, colors.pairs);
        if (panel === "toolsOverview") await assertScrolledBar(page, context, colors.surface);
      }
    }
  }
  assert(backgrounds.size === 8, "设置页未实际应用八种主题配色");
  await page.emulateMediaFeatures([]);
  await page.evaluate((name) => { document.documentElement.dataset.btTheme = name; }, original);
  await page.$eval("button[data-section='general']", (button) => button.click());
}

async function assertLocale(page, locale) {
  await page.waitForFunction(
    (expected) => document.documentElement.lang === expected && document.body.innerText.length > 30,
    { polling: 50, timeout: 10000 },
    locale.replaceAll("_", "-"),
  );
}

async function checkCompactLabels(page, catalog, locale) {
  await page.evaluate(() => document.querySelector('button[data-section="toolsOverview"]').click());
  await page.click('[data-tools-tab="layout"]');
  await page.waitForSelector('[data-preset="geekCompact"]', { visible: true });
  await page.click('[data-preset="geekCompact"]');
  const titles = await page.evaluate(() =>
    Object.fromEntries([...document.querySelectorAll('[data-zone="main"] .bt-popup-block-btn')].map((button) => [
      button.dataset.blockId, {
        text: button.querySelector(".bt-popup-block-text").textContent.trim(),
        name: button.getAttribute("aria-label"), title: button.title, visible: !!button.getClientRects().length,
      },
    ])));
  assert(Object.keys(titles).length === 10, `${locale} 极客主屏应有十个积木`);
  for (const [id, short, full] of [
    ["tool:codec.transform", "popupShortCodec", "toolCodecTransform"],
    ["tool:time.convert", "popupShortTime", "toolTimeConvert"],
    ["tool:text.diff", "popupShortDiff", "toolTextDiff"],
    ["tool:config.convert", "popupShortConfig", "toolConfigConvert"],
    ["tool:id.generate", "popupShortId", "toolIdGenerate"],
    ["tool:qr.code", "popupShortQr", "toolQrCode"],
    ["action:tabs", "popupShortTabs", "actionLinksManageTabs"],
    ["action:fullText", "popupShortFullText", "tabFullTextSearch"],
  ]) {
    const entry = titles[id];
    assert(entry?.visible && entry.text === catalog[short].message &&
      entry.name?.includes(entry.text) && entry.title.includes(entry.text) &&
      entry.title.includes(catalog[full].message), `${locale}/${id} 短名、可访问名称或完整提示不符`);
  }
  await page.click("#discard-changes");
  await page.waitForFunction(() => !document.querySelector("main").inert &&
    document.querySelector("#save-settings").disabled &&
    document.querySelectorAll('[data-zone="main"] .bt-popup-cell').length === 7 &&
    document.querySelector('[data-builder-action="undo"]').disabled);
}

// 普通 action.html 标签只用于改变视口。网页始终保持活动，所有会话操作都在原生弹窗内完成。
async function checkLocalizedSession(options, content, action, catalog, locale, width) {
  const key = "browserToolboxSessionOverrides";
  const saved = await options.evaluate((key) => chrome.storage.session.get(key), key);
  assert(!Object.hasOwn(saved, key), `${locale}/${width} 暂停前不应有残留会话`);
  const state = async (paused, banner, label, key) => {
    const button = document.querySelector("#bt-popup-session-toggle:enabled");
    const current = (await chrome.storage.session.get(key))[key];
    return button?.textContent.trim() === label && (paused
      ? current?.enabled === false && Object.keys(current).length === 1 &&
        document.querySelector(".bt-popup-banner-text")?.textContent === banner
      : current === undefined && !document.querySelector(".bt-popup-banner"));
  };
  const popup = await openNativePopup(browser, options, content);
  try {
    await popup.until(state, false, "", catalog.disableForSession.message, key);
    for (const paused of [true, false]) {
      const label = paused ? catalog.restoreSession.message : catalog.disableForSession.message;
      await popup.click("#bt-popup-session-toggle");
      await popup.until(state, paused, catalog.popupAllSitesPaused.message, label, key);
      // 后台标签不会持续派发动画帧，使用定时轮询核对同一份存储和相应宽度的文案。
      await action.waitForFunction(state, { polling: 50, timeout: 10000 },
        paused, catalog.popupAllSitesPaused.message, label, key);
      if (paused && locale === "zh_CN" && width === 360) {
        const bounds = await action.evaluate(() => document.body.getBoundingClientRect().height);
        await action.screenshot({ path: new URL("zh_CN-session-paused-360.png", evidence).pathname,
          clip: { x: 0, y: 0, width, height: Math.ceil(bounds) } });
      }
    }
  } finally {
    await popup.close();
    await options.evaluate(async (key) => {
      if (Object.hasOwn(await chrome.storage.session.get(key), key)) await chrome.storage.session.remove(key);
    }, key);
  }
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
      await Deno.readTextFile(new URL(`../../../_locales/${locale}/messages.json`, import.meta.url)),
    );
    const expectedMarkdownTitles = { en: "Webpage to Markdown", es: "Página a Markdown",
      ja: "ウェブページを Markdown に変換", zh_CN: "网页转 Markdown", zh_TW: "網頁轉 Markdown" };
    assert(catalog.toolPageMarkdown.message === expectedMarkdownTitles[locale], `${locale} 工具标题必须不带 MD 尾缀`);
    await options.bringToFront();
    await options.setViewport({ width: 1280, height: 800 });
    await options.click("button[data-section='general']");
    await options.select("#language", locale);
    if (locale === "zh_TW") await assertSettingsContrast(options);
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
        .find((item) => item.querySelector('a[href*="tool=page.markdown"]'));
      const readCatalogTitle = (item) => {
        // 公开目录将标题放在 .bt-catalog-open 内，读取时排除附加徽标文本；旧结构回退到 strong。
        const link = item?.querySelector(".bt-catalog-open");
        if (!link) return item?.querySelector("strong")?.textContent.trim();
        const copy = link.cloneNode(true);
        copy.querySelectorAll(".bt-catalog-tag").forEach((tag) => tag.remove());
        return copy.textContent.trim();
      };
      const row = document.querySelector('#context-menu-tool-list input[data-tool-id="page.markdown"]')?.closest("label");
      return { directory: readCatalogTitle(directory), setting: row?.querySelector("strong")?.textContent };
    });
    assert(titles.directory === catalog.toolPageMarkdown.message && titles.setting === catalog.toolPageMarkdown.message,
      `${locale} 工具目录或右键设置标题不一致：${JSON.stringify(titles)}`);
    await checkCompactLabels(options, catalog, locale);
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
    const pageLabels = await tool.evaluate(() => ({
      ...globalThis.BrowserToolboxI18n.pageMessages("pageImages"),
      ...globalThis.BrowserToolboxI18n.pageMessages("pageHighlight"),
    }));
    for (const key of ["pageImagesPickerFilters", "pageImagesPickerDownloadPng",
      "pageImagesPickerPngRequested", "pageImagesPickerPngFailed", "pageHighlightRefreshApply"]) {
      assert(pageLabels[key] === catalog[key].message, `${locale} 网页工具缺少对应翻译 ${key}`);
    }
    assert(await tool.$eval("#json-wrap", (button) => button.textContent.trim()) ===
      catalog.toolReadingJsonWrap.message, "JSON 换行按钮语言不一致");
    await tool.click("#json-wrap");
    assert(await tool.$eval("#tool-input", (input) =>
      input.wrap === "soft" && input.value === '{"b":2,"a":"local"}'
    ), "窄屏换行应保留输入");
    await tool.goto(`${extensionBase}/pages/tools/index.html?tool=codec.transform`);
    await assertLocale(tool, locale);
    await tool.waitForSelector('body[data-tool-ready="true"]');
    assert(await tool.$eval(".workbench-breadcrumb a", (link) =>
      link.hash === "#toolsOverview" && link.textContent) === catalog.allTools.message,
      "编码双板应提供本地化工具目录入口");
    await checkWidth(tool, "codec", 390, locale);
    await tool.setViewport({ width: 1280, height: 800 });
    const codecUrl = tool.url();
    await tool.click('.workbench-breadcrumb a[href="../mouse_options.html?toolsTab=tools#toolsOverview"]');
    await tool.waitForSelector("dialog.studio-dialog.studio-directory[open] .bt-catalog .bt-catalog-search",
      { visible: true });
    assert(await tool.evaluate((expectedTitle, expectedUrl) => {
      const dialog = document.querySelector("dialog.studio-dialog.studio-directory[open]");
      return location.href === expectedUrl &&
        dialog?.querySelector("#studio-dialog-title")?.textContent === expectedTitle &&
        !!dialog?.querySelector(".bt-catalog .bt-catalog-row")?.getClientRects().length;
    }, catalog.allTools.message, codecUrl), `${locale} 面包屑应打开本地化页内工具目录且不跳转离开`);
    await tool.keyboard.press("Escape");
    await tool.waitForFunction(() => !document.querySelector("dialog.studio-dialog.studio-directory"));
    await tool.goto(`${extensionBase}/pages/mouse_options.html?toolsTab=tools#toolsOverview`,
      { waitUntil: "load" });
    await assertLocale(tool, locale);
    await tool.waitForSelector('[data-settings-ready="true"] [data-tools-tabpanel="tools"] #browser-tool-directory-search',
      { visible: true });
    assert(await tool.evaluate(() => !location.search && location.hash === "#toolsOverview" &&
      document.querySelector('[data-tools-tab="tools"]').getAttribute("aria-selected") === "true" &&
      !!document.querySelector("#browser-tool-directory .browser-toolbox-tool-directory-item")?.getClientRects().length
    ), `${locale} 工具目录深链应打开可操作的工具目录子页并消费一次性参数`);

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
    await tool.click(".browser-toolbox-firefox-help summary");
    for (const key of [
      "onboardingScenesFirefox", "onboardingScenesPermission", "firefoxPermissionPath",
      "onboardingScenesCommands", "onboardingScenesMouse", "onboardingScenesPage",
    ]) {
      const copy = await tool.$eval(`[data-i18n="${key}"]`, (node) => node.innerText);
      assert(copy === catalog[key].message, `${locale} 入门场景未本地化 ${key}`);
    }
    assert(await tool.evaluate(() =>
      ["command_center.html", "tab_list.html", "mouse_options.html?toolsTab=tools#toolsOverview"].every((href) =>
        document.querySelector(`a[href="${href}"]`)?.getClientRects().length
      ) && !document.querySelector("form, input, select")
    ), "入门页应提供本地入口，不写入偏好");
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
    await titleAction.waitForSelector(".bt-popup-surface");
    const titlesInPopup = await titleAction.evaluate(() => {
      const toggle = document.querySelector("#bt-popup-drawer-toggle");
      if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
      return ["tool:json.format", "tool:password.generate"].map((id) => {
        const node = document.querySelector(`button[data-block-id="${id}"] .bt-popup-block-text`);
        return node?.getClientRects().length && node.textContent.trim();
      });
    });
    assert(titlesInPopup[0] === catalog.toolJsonFormat.message &&
      titlesInPopup[1] === catalog.toolPasswordGenerate.message,
      `${locale} 动作弹窗主屏或抽屉工具标题不一致`);
    await titleAction.close();
    console.log(`检查动作弹窗：${locale}`);
    await content.bringToFront();
    await action.goto(`${extensionBase}/pages/action.html`);
    await assertLocale(action, locale);
    await action.waitForSelector(".bt-popup-surface");
    await action.waitForSelector(".bt-popup-header-actions");
    await action.waitForSelector(".bt-popup-site-toggle-wrap, .bt-popup-manage-link");
    // 切换到普通动作标签会触发 tabs.onActivated，令已捕获的网页来源失效。
    await action.waitForFunction((origin) =>
      document.querySelector(".bt-popup-site-btn")?.title === origin &&
      !!document.querySelector("#bt-popup-module-wheel:enabled"),
      { polling: 50, timeout: 10000 }, new URL(content.url()).origin);
    const brand = catalog.extensionName.message;
    const permissionKeys = ["firefoxMissingHostsPermission", "firefoxPermissionPath"];
    const permissionCopy = await action.evaluate((keys) =>
      Object.fromEntries(keys.map((key) => [key, BrowserToolboxI18n.message(key)])), permissionKeys);
    for (const key of permissionKeys) {
      assert(permissionCopy[key] === catalog[key].message, `${locale} 内置 Firefox 权限文案未同步：${key}`);
      assert(catalog[key].message.includes(brand) && !catalog[key].message.includes("Vimium"),
        `${locale} Firefox 权限说明品牌不一致：${key}`);
    }
    const labels = await action.evaluate(() => {
      const search = document.querySelector("#bt-popup-block-action-fullText");
      const customize = document.querySelector("#bt-popup-customize");
      const settings = document.querySelector("#bt-popup-settings");
      const site = document.querySelector(".bt-popup-site-btn");
      const session = document.querySelector("#bt-popup-session-toggle");
      const more = document.querySelector("#bt-popup-drawer-toggle");
      return {
        siteText: site?.textContent.trim() || "",
        siteOrigin: site?.title || "",
        fullText: search?.querySelector(".bt-popup-block-text")?.textContent.trim() || "",
        fullTextLabel: search?.getAttribute("aria-label") || "",
        customizeLabel: customize?.getAttribute("aria-label") || "",
        settingsLabel: settings?.getAttribute("aria-label") || "",
        sessionText: session?.textContent.trim() || "",
        moreText: more?.textContent.trim() || "",
        title: document.title,
      };
    });
    assert(
      labels.title.includes(brand) &&
        (labels.siteOrigin.startsWith("http://127.0.0.1:") ||
          labels.siteText === catalog.popupRestrictedHostLabel.message) &&
        labels.fullText === catalog.tabFullTextSearch.message &&
        labels.customizeLabel === catalog.popupCustomizeLayout.message &&
        labels.settingsLabel === catalog.openSettings.message &&
        labels.sessionText === catalog.disableForSession.message &&
        labels.moreText.includes("9"),
      `${locale} V6 弹窗标题、站点、顶栏或底栏文案异常：${JSON.stringify(labels)}`,
    );
    await checkWidth(action, "action", 440, locale);
    const popupWidths = [];
    // 先按低高度视口测实际命中，再做下方的全内容截图与常规高度检查。
    for (const width of [284, 320, 360, 400]) {
      await action.setViewport({ width, height: 498, deviceScaleFactor: 1 });
      const layout = await action.evaluate(async () => {
        await document.fonts.ready;
        const header = document.querySelector(".bt-popup-header");
        const footer = document.querySelector(".bt-popup-footer");
        const rows = [...document.querySelectorAll('.bt-popup-zone[data-zone="main"] .bt-popup-block-btn')];
        const clear = (node) => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1 &&
            r.top >= header.getBoundingClientRect().bottom - 1 &&
            r.bottom <= Math.min(footer.getBoundingClientRect().top, innerHeight) + 1 &&
            node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        };
        const firstRow = scrollY === 0 && rows.length >= 1 && clear(rows[0]);
        const headerControls = [
          document.querySelector(".bt-popup-site-btn"),
          document.querySelector(".bt-popup-site-toggle-wrap, .bt-popup-manage-link"),
          document.querySelector("#bt-popup-customize"),
          document.querySelector("#bt-popup-settings"),
        ];
        const top = headerControls.every((node) => {
          if (!node) return false;
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.left >= -1 && rect.right <= innerWidth + 1;
        });
        const last = rows.at(-1);
        last?.scrollIntoView({ block: "center" });
        const reachable = last && clear(last);
        scrollTo(0, 0);
        return {
          top,
          firstRow,
          reachable,
          fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
          footerBtns: [...footer.querySelectorAll("button")].map((item) => item.innerText.trim()),
        };
      });
      assert(
        layout.top && layout.firstRow && layout.reachable && layout.fits &&
          layout.footerBtns.length === 2 && layout.footerBtns[0] === catalog.disableForSession.message,
        `${locale}/${width} V6 弹窗首行、末项命中或底栏异常：${JSON.stringify(layout)}`,
      );
    }
    for (const width of [320, 360, 400]) {
      await checkWidth(action, "action", width, locale);
      const clipped = await action.$$eval(
        ".bt-popup-block-text, .bt-popup-footer-btn, .bt-popup-site-toggle-label, .bt-popup-manage-link",
        (nodes) => nodes.filter((node) => {
          const bounds = node.getBoundingClientRect();
          if (bounds.width === 0 || bounds.height === 0) return false;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rects = [...range.getClientRects()];
          const overflows = rects.some((rect) => rect.left < bounds.left - 1 ||
            rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1);
          if (!overflows) return false;
          if (!node.classList.contains("bt-popup-block-text")) return true;
          const style = getComputedStyle(node);
          const btn = node.closest("button");
          const btnRect = btn?.getBoundingClientRect();
          const text = node.textContent.trim();
          const validEllipsis = style.textOverflow === "ellipsis" && style.overflowX === "hidden" &&
            rects.every((rect) => rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1) &&
            Boolean(btn && btnRect &&
              bounds.left >= btnRect.left - 1 && bounds.right <= btnRect.right + 1 &&
              (btn.title || "").includes(text) &&
              (btn.getAttribute("aria-label") || "").includes(text));
          return !validEllipsis;
        }).map((node) => node.textContent.trim()),
      );
      assert(clipped.length === 0, `${locale}/${width} V6 弹窗文字越界：${clipped}`);
      const geometry = await action.evaluate(() => {
        const visible = (node) => {
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== "hidden";
        };
        const collisions = [];
        for (const selector of [".bt-popup-header", ".bt-popup-header-actions", ".bt-popup-footer"]) {
          const container = document.querySelector(selector);
          if (!container) continue;
          const nodes = [...container.children].filter(visible);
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
          ".bt-popup-block-text, .bt-popup-footer-btn, .bt-popup-site-toggle-label, .bt-popup-manage-link",
        )) {
          if (!visible(element)) continue;
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            for (const match of node.data.matchAll(/[A-Za-zÀ-ÖØ-öø-ÿ]+/g)) {
              const range = document.createRange();
              range.setStart(node, match.index);
              range.setEnd(node, match.index + match[0].length);
              const rects = [...range.getClientRects()];
              const lines = new Set(rects.map((rect) => Math.round(rect.top)));
              if (lines.size > 1) brokenWords.push(match[0]);
            }
          }
        }
        return {
          collisions,
          brokenWords,
          height: document.body.scrollHeight,
          viewport: innerWidth,
        };
      });
      assert(geometry.collisions.length === 0, `${locale}/${width} V6 控件碰撞：${geometry.collisions}`);
      assert(geometry.brokenWords.length === 0, `${locale}/${width} V6 单词被从中间拆开：${geometry.brokenWords}`);
      if (width >= 360) assert(geometry.height <= 600, `${locale}/${width} V6 常规弹窗超过 600px：${geometry.height}`);
      const longHostname = "console.cloud.enterprise-production.long-name.example.com";
      const longTitle = await action.evaluate((hostname) => {
        const title = document.querySelector(".bt-popup-site-btn");
        const original = { text: title.textContent, title: title.title };
        title.textContent = hostname;
        title.title = hostname;
        const result = {
          title: title.title,
          clipped: title.scrollWidth > title.clientWidth,
          overflow: getComputedStyle(title).textOverflow,
        };
        title.textContent = original.text;
        title.title = original.title;
        return result;
      }, longHostname);
      assert(longTitle.title === longHostname && longTitle.clipped && longTitle.overflow === "ellipsis",
        `${locale}/${width} 长域名应保留完整提示并单行省略：${JSON.stringify(longTitle)}`);
      await checkLocalizedSession(options, content, action, catalog, locale, width);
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
    // 每轮重新导航，静态模板已有 en 和 Close。应用保存语言后才会写入版本并渲染命令行。
    const helpTag = locale.replaceAll("_", "-");
    await frame.waitForFunction(
      (tag, label) => document.documentElement.lang === tag &&
        document.querySelector("#close")?.getAttribute("aria-label") === label &&
        Boolean(document.querySelector("#vimium-version")?.textContent.trim()) &&
        [...document.querySelectorAll("#commands-section [data-group] > .row")].some((row) =>
          row.querySelector(".key")?.textContent.trim() &&
          row.querySelector(".help-description")?.textContent.trim()
        ),
      { polling: 50, timeout: 10000 },
      helpTag,
      catalog.close.message,
    );
    const help = await frame.$eval("#close", (node) => ({
      tag: node.ownerDocument.documentElement.lang,
      label: node.getAttribute("aria-label"),
    }));
    assert(
      help.tag === helpTag && help.label === catalog.close.message,
      `网页内帮助未使用保存的语言：${JSON.stringify({
        locale, expected: { tag: helpTag, label: catalog.close.message }, actual: help,
      })}`,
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
