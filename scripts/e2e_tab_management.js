#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// A 阶段专项：必须加载调用方提供的打包目录，只启动独立无头浏览器。
// 原生菜单通过真实后台处理器合成回调；隐私、隐藏及容器由另一个真实扩展页注入假元数据。
import {
  assert,
  clickReal,
  guardPageNetwork,
  startIsolatedBrowser,
  waitFor,
  waitForSourceReady,
} from "./tab_full_text_test_helpers.js";
import { linkCases } from "../tests/fixtures/tab-management/links.js";
import { isAbsolute, join } from "node:path";

const packaged = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH");
const artifactDir = Deno.env.get("BROWSER_TOOLBOX_E2E_ARTIFACT_DIR");
if (artifactDir) {
  if (!isAbsolute(artifactDir)) throw new Error("截图目录必须使用绝对路径。");
  const stat = await Deno.lstat(artifactDir);
  if (!stat.isDirectory || stat.isSymlink) throw new Error("截图目录必须是独立的实际目录。");
  const ignored = await new Deno.Command("git", {
    args: ["check-ignore", "-q", "--", artifactDir],
  }).output();
  if (!ignored.success) throw new Error("截图目录必须被 Git 忽略。");
  for await (const _ of Deno.readDir(artifactDir)) {
    throw new Error("截图目录必须为空，避免覆盖已有证据。");
  }
}
if (
  !packaged ||
  await Deno.realPath(packaged) === await Deno.realPath(new URL("../", import.meta.url))
) {
  throw new Error("必须指定打包后的扩展目录，不能直接加载源码工作区。");
}
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  const params = new URL(request.url).searchParams;
  const number = params.get("n") || "0";
  const label = /^\d{1,3}$/.test(number) ? number.padStart(2, "0") : "00";
  const title = params.get("batch") === "1" ? `批量页面 ${label}` : `合成页面 ${label}`;
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><article><h1>${title}</h1><p>MANAGEMENTSEARCHTOKEN</p><a href="https://example.test/target">合成链接</a></article></body></html>`,
    {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    },
  );
});
const origin = `http://127.0.0.1:${server.addr.port}`;
const blocked = [];
let started, browser, worker, base;
const managed = [];

async function stage(name, task) {
  const begin = performance.now();
  try {
    await task();
    console.log(`通过 ${name}（${Math.round(performance.now() - begin)} 毫秒）`);
  } catch (error) {
    console.error(`失败 ${name}`);
    throw error;
  }
}
async function observe(page) {
  await guardPageNetwork(page, origin, blocked);
  return page;
}
async function makePage(url) {
  const page = await observe(await browser.newPage());
  managed.push(page);
  await page.goto(url, { waitUntil: "load" });
  return page;
}
// 连续切换语言时，旧页面的 CDP 会话可能还在回收。仅按本次测试创建的扩展页
// 自报的标签 ID 关闭，后台再核对地址，且等到自动化端也确认该页已关闭。
async function closeAppearancePage(page) {
  const url = page.url();
  assert(managed.includes(page) && url.startsWith(`${base}/pages/`), "拒绝关闭非本次测试的扩展页");
  const id = await page.evaluate(async () => (await chrome.tabs.getCurrent())?.id);
  assert(Number.isInteger(id), "无法核实语言测试页的标签身份");
  await worker.evaluate(async ({ id, url }) => {
    const tab = await chrome.tabs.get(id);
    if (tab.url !== url || tab.pendingUrl) throw new Error("语言测试页地址已变化");
    await chrome.tabs.remove(id);
  }, { id, url });
  await waitFor(() => page.isClosed(), "语言测试页未如期关闭", 5000);
}
async function listPage(guardCopy = false) {
  const page = await observe(await browser.newPage());
  managed.push(page);
  // 本段验证桌面列表；窄宽布局在独立场景中测量，避免底部已选面板遮住列表控件。
  await page.setViewport({ width: 1440, height: 1100 });
  await page.evaluateOnNewDocument((guardCopy) => {
    globalThis.__linkClipboard = { writes: [], reject: false };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text) => {
          if (globalThis.__linkClipboard.reject) return Promise.reject(new Error("合成剪贴板拒绝"));
          globalThis.__linkClipboard.writes.push(text);
          return Promise.resolve();
        },
      },
    });
    if (guardCopy) {
      // 专用页面的外层防护持续到页面关闭，即使测试中途失败也不触及系统剪贴板。
      const original = document.execCommand;
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        writable: true,
        value(command, ...args) {
          if (String(command).toLowerCase() === "copy") return false;
          return Reflect.apply(original, document, [command, ...args]);
        },
      });
    }
  }, guardCopy);
  await page.goto(`${base}/pages/tab_list.html`, { waitUntil: "load" });
  await page.waitForSelector('#tabs button[data-action="activate"][data-tab-id]', {
    timeout: 15000,
  });
  return page;
}
async function selectedIds(page) {
  return await page.$$eval(
    "#selected-tabs button[data-remove-tab-id]",
    (nodes) => nodes.map((node) => Number(node.dataset.removeTabId)),
  );
}
async function select(page, id) {
  await clickReal(page, page, `#tabs input[data-tab-id="${id}"]`);
}
async function checkToolbar(page, locale) {
  for (const width of [316, 801, 1280, 1440]) {
    await page.setViewport({ width, height: 700 });
    const layout = await page.evaluate(async () => {
      await document.fonts.ready;
      const main = document.querySelector(".tab-list-main");
      const header = main.querySelector(".tab-list-header").getBoundingClientRect();
      const tools = main.querySelector(".tab-list-toolbar").getBoundingClientRect();
      const fits = ["#window-scope", "#group-window", "#sort-order", "#query", "#site-picker",
        "#view-all", "#status-filters", "#select-all", "#clear-selection"].every((selector) => {
        const rect = main.querySelector(selector).getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth + 1;
      });
      return { fits, overflow: main.scrollWidth - main.clientWidth, header: header.height, tools: tools.height };
    });
    assert(layout.fits && layout.overflow <= 1,
      `${locale}/${width} 管理页控件缺失或溢出：${JSON.stringify(layout)}`);
    await clickReal(page, page, "#site-picker summary");
    await page.waitForSelector("#site-filter-query", { visible: true });
    assert(await page.$eval(".tab-list-site-popover", (node) => {
      const rect = node.getBoundingClientRect();
      const main = node.closest(".tab-list-main").getBoundingClientRect();
      return rect.left >= main.left && rect.right <= main.right && rect.width > 0;
    }), `${locale}/${width} 站点菜单超出可视区域`);
    await page.focus("#site-filter-query");
    await page.keyboard.press("Escape");
    if (width >= 1280 && locale === "zh_CN") {
      assert(layout.header <= 50 && layout.tools <= 50,
        `${width} 中文桌面管理页应为两行工具栏：${JSON.stringify(layout)}`);
    }
  }
}

// 只检查弹窗或面板总宽度，无法发现标题绘制到相邻的计数上。
async function checkSelectedHeader(page, id, locale) {
  await select(page, id);
  for (const width of [1440, 801, 316]) {
    await page.setViewport({ width, height: 700 });
    await page.waitForFunction(
      (n) => innerWidth === n &&
        document.querySelector("#toggle-selected")?.ariaExpanded === String(n > 800),
      { timeout: 5000 },
      width,
    );
    if (width <= 800) await clickReal(page, page, "#toggle-selected");
    const fits = await page.evaluate(() => {
      const controls = ["selected-tabs-title", "selected-tabs-count", "clear-selected-panel", "toggle-selected"]
        .map((name) => document.getElementById(name));
      return controls.every((node) => {
        if (!node?.textContent.trim() || !node.clientWidth || node.scrollWidth > node.clientWidth + 1) {
          return false;
        }
        if (node.tagName !== "BUTTON") return true;
        const box = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      });
    });
    assert(fits, `${locale}/${width} 已选清单标题或计数溢出，或操作按钮被遮挡`);
  }
}

async function setQuery(page, value) {
  await page.$eval("#query", (node, text) => {
    node.value = text;
    node.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}
async function showPreview(page) {
  await clickReal(page, page, "#preview-tab-links");
  await page.waitForSelector("dialog.bt-link-copy[open]", { timeout: 15000 });
}
async function closePreview(page) {
  await clickReal(page, page, 'dialog.bt-link-copy[open] [data-action="close"]');
}
async function textPreview(page) {
  return await page.$eval(
    "dialog.bt-link-copy[open] .bt-link-copy__text",
    (node) => node.textContent,
  );
}
async function syntheticIsolation(incognito) {
  const page = await observe(await browser.newPage());
  managed.push(page);
  await page.setViewport({ width: 1440, height: 1100 });
  await page.evaluateOnNewDocument((privateContext) => {
    const events = {};
    const on = (event, key) => {
      if (event?.addListener) event.addListener = (fn) => (events[key] ||= []).push(fn);
    };
    for (
      const key of [
        "onCreated",
        "onMoved",
        "onActivated",
        "onRemoved",
        "onDetached",
        "onAttached",
        "onReplaced",
        "onUpdated",
      ]
    ) on(chrome.tabs[key], key);
    for (
      const key of [
        "onBeforeNavigate",
        "onCommitted",
        "onHistoryStateUpdated",
        "onReferenceFragmentUpdated",
      ]
    ) on(chrome.webNavigation[key], key);
    on(chrome.windows.onRemoved, "windowRemoved");
    const windows = [
      { id: 10, type: "normal", incognito: false },
      { id: 20, type: "normal", incognito: true },
      { id: 30, type: "popup", incognito: false },
    ];
    const tab = (id, windowId, incognito, title, extra = {}) => ({
      id,
      windowId,
      incognito,
      title,
      index: id,
      status: "complete",
      active: false,
      url: `https://example.test/${id}`,
      hidden: false,
      ...extra,
    });
    const tabs = [
      tab(101, 10, false, "PUBLIC_ALLOWED_A", {
        url: "https://example.test/duplicate",
        cookieStoreId: "container-a",
      }),
      tab(102, 10, false, "PUBLIC_ALLOWED_B", {
        url: "https://example.test/duplicate",
        cookieStoreId: "container-b",
      }),
      tab(103, 10, false, "HIDDEN_FORBIDDEN", { hidden: true }),
      tab(104, 20, true, "PRIVATE_ALLOWED"),
      tab(105, 10, undefined, "UNKNOWN_FORBIDDEN"),
      tab(106, 30, false, "POPUP_FORBIDDEN"),
      tab(107, 10, false, "INTERNAL_ALLOWED", { url: "chrome://settings/" }),
      tab(108, 10, false, "LOADING_ALLOWED", { status: "loading" }),
      ...Array.from(
        { length: 100 },
        (_, index) =>
          tab(1000 + index, 10, false, `COUNT_SAMPLE_${String(index).padStart(3, "0")}`),
      ),
    ];
    const calls = { get: 0, frame: 0 };
    chrome.tabs.query = () => Promise.resolve(tabs.map((item) => ({ ...item })));
    chrome.tabs.getCurrent = () =>
      Promise.resolve({
        id: 900,
        windowId: privateContext ? 20 : 10,
        incognito: privateContext,
      });
    chrome.tabs.get = (id) => {
      calls.get++;
      return Promise.resolve({ ...tabs.find((item) => item.id === id) });
    };
    chrome.windows.getAll = () => Promise.resolve(windows.map((item) => ({ ...item })));
    chrome.webNavigation.getFrame = ({ tabId }) => {
      calls.frame++;
      const found = tabs.find((item) => item.id === tabId);
      return Promise.resolve(
        found
          ? { frameId: 0, documentId: `fake-${tabId}`, documentLifecycle: "active", url: found.url }
          : null,
      );
    };
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, ...rest) =>
      message?.handler === "browserToolbox.tabListOrigin"
        ? Promise.resolve({ ok: false })
        : send(message, ...rest);
    globalThis.__isolation = { tabs, events, calls };
  }, incognito);
  await page.goto(`${base}/pages/tab_list.html`, { waitUntil: "load" });
  if (incognito === null) {
    await page.waitForFunction(
      () => document.querySelector("#tab-list-status")?.textContent.trim(),
      { timeout: 15000 },
    );
    const visible = await page.evaluate(() =>
      document.body.innerText +
      [...document.querySelectorAll("option")].map((node) => node.textContent).join(" ")
    );
    assert(
      !["PUBLIC_ALLOWED_A", "PRIVATE_ALLOWED", "HIDDEN_FORBIDDEN", "COUNT_SAMPLE_000"]
        .some((value) => visible.includes(value)),
      "管理页隐私未知时不得展示任何来源信息",
    );
    await page.close();
    return;
  }
  const allowed = incognito ? "PRIVATE_ALLOWED" : "PUBLIC_ALLOWED_A";
  await page.waitForFunction(
    (title) => document.querySelector("#tabs")?.textContent.includes(title),
    { timeout: 15000 },
    allowed,
  );
  const snapshot = await page.evaluate(() => ({
    all: document.body.innerText +
      [...document.querySelectorAll("option")].map((item) => item.textContent).join(" "),
    ids: [...document.querySelectorAll('#tabs button[data-action="activate"]')].map((item) =>
      Number(item.dataset.tabId)
    ),
    internalDisabled: document.querySelector('#tabs input[data-tab-id="107"]')?.disabled,
    loadingDisabled: document.querySelector('#tabs input[data-tab-id="108"]')?.disabled,
    searchDisabled: document.querySelector("#search-selected-tabs")?.disabled,
    total: document.querySelector("#tab-list-total")?.textContent,
  }));
  const forbidden = incognito
    ? [
      "PUBLIC_ALLOWED_A",
      "PUBLIC_ALLOWED_B",
      "HIDDEN_FORBIDDEN",
      "UNKNOWN_FORBIDDEN",
      "POPUP_FORBIDDEN",
    ]
    : ["PRIVATE_ALLOWED", "HIDDEN_FORBIDDEN", "UNKNOWN_FORBIDDEN", "POPUP_FORBIDDEN"];
  assert(
    forbidden.every((value) => !snapshot.all.includes(value)),
    "不同环境、隐藏、未知或非普通窗信息进入展示",
  );
  if (incognito) {
    assert(
      snapshot.ids.length === 1 && snapshot.ids[0] === 104 && snapshot.searchDisabled &&
        snapshot.total === "1 / 1",
      "合成无痕上下文的可见范围或正文搜索保护错误",
    );
  } else {
    assert(
      snapshot.internalDisabled && snapshot.loadingDisabled && snapshot.ids.length === 104 &&
        snapshot.total === "104 / 104",
      "内部页及加载中页面不应被批量勾选",
    );
    await clickReal(page, page, "#view-duplicates");
    assert(
      await page.$$eval('#tabs button[data-action="activate"]', (nodes) => nodes.length) === 0,
      "不同容器中的相同地址不应被判为完全重复",
    );
    await clickReal(page, page, "#view-all");
    await setQuery(page, "COUNT_SAMPLE_");
    const beforeAll = await page.evaluate(() => ({ ...__isolation.calls }));
    await clickReal(page, page, "#select-all");
    const afterAll = await page.evaluate(() => ({ ...__isolation.calls }));
    assert(
      (await selectedIds(page)).length === 100 && afterAll.get === beforeAll.get &&
        afterAll.frame === beforeAll.frame,
      "全选 100 条合成元数据不得逐项获取标签或文档身份",
    );
    await clickReal(page, page, "#clear-selection");
    await setQuery(page, "");
  }
  const chosen = incognito ? 104 : 101;
  await select(page, chosen);
  if (!incognito) {
    // 保持原有容器隔离样例不变，只为网站筛选加入第二个合成域名。
    await page.evaluate(() => {
      const item = __isolation.tabs.find((entry) => entry.id === 1000);
      item.url = "https://other.test/1000";
      for (const fn of __isolation.events.onUpdated || []) fn(item.id, { url: item.url }, { ...item });
    });
    await clickReal(page, page, "#site-picker > summary");
    await page.waitForFunction(() =>
      document.activeElement?.id === "site-filter-query" &&
      Boolean(document.querySelector('#site-filter [data-value="other.test"]')),
    { timeout: 5000 });
    await page.keyboard.press("ArrowDown");
    assert(await page.evaluate(() => document.activeElement?.id === "site-filter"),
      "搜索框方向键应将焦点移入网站列表框");
    for (const [key, expected] of [["End", -1], ["Home", 0], ["PageDown", -1], ["PageUp", 0]]) {
      await page.keyboard.press(key);
      assert(await page.evaluate((index) => {
        const box = document.querySelector("#site-filter");
        const options = [...box.querySelectorAll('[role="option"]')];
        const active = box.querySelector('[aria-selected="true"]');
        return box.getAttribute("role") === "listbox" && options.length >= 3 &&
          active === options.at(index) && box.getAttribute("aria-activedescendant") === active?.id &&
          options.filter((option) => option.getAttribute("aria-selected") === "true").length === 1;
      }, expected), `${key} 应移动唯一候选项并同步无障碍活动项`);
    }
    await page.keyboard.press("End");
    await page.keyboard.press("Escape");
    assert(await page.evaluate(() => !document.querySelector("#site-picker").open &&
      document.activeElement === document.querySelector("#site-picker > summary") &&
      document.querySelector('#site-filter [data-value="all"]').dataset.applied === "true"),
    "Esc 应取消候选项、保留已应用范围并恢复触发器焦点");
    await clickReal(page, page, "#site-picker > summary");
    await page.waitForFunction(() => document.activeElement?.id === "site-filter-query");
    await page.keyboard.type("no-such-website");
    await page.keyboard.press("Enter");
    assert(await page.evaluate(() => document.querySelector("#site-picker").open &&
      !document.querySelector("#site-filter-empty").hidden &&
      !document.querySelector("#site-filter").hasAttribute("aria-activedescendant")),
    "无结果时回车不能应用不存在的网站");
    await page.keyboard.press("Escape");
    await clickReal(page, page, "#site-picker > summary");
    await page.waitForFunction(() => document.activeElement?.id === "site-filter-query");
    await page.keyboard.type("other.test");
    assert(await page.evaluate(() => {
      const options = document.querySelectorAll('#site-filter [role="option"]');
      return options.length === 1 && options[0].dataset.value === "other.test" &&
        options[0].querySelector(".site-option-count")?.textContent === "1";
    }), "网站搜索应显示真实域名及对应数量");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert(await page.evaluate(() => !document.querySelector("#site-picker").open &&
      document.activeElement === document.querySelector("#site-picker > summary") &&
      document.querySelector("#site-filter-label").textContent === "other.test" &&
      [...document.querySelectorAll('#tabs button[data-action="activate"]')].map((node) =>
        Number(node.dataset.tabId)).join(",") === "1000"),
    "回车应应用候选域名，只显示匹配标签并恢复焦点");
    assert(JSON.stringify(await selectedIds(page)) === JSON.stringify([chosen]),
      "网站筛选不能清除筛选外已选标签");
    await clickReal(page, page, "#clear-filters");
    assert(JSON.stringify(await selectedIds(page)) === JSON.stringify([chosen]),
      "清除网站筛选不能清除已选标签");
  }
  if (incognito) {
    assert(
      await page.$eval("#search-selected-tabs", (node) => node.disabled && Boolean(node.title)),
      "无痕选中标签后正文搜索仍须禁用并说明原因",
    );
  }
  const before = await page.evaluate(() => ({ ...__isolation.calls }));
  await page.evaluate((id) => {
    const item = __isolation.tabs.find((entry) => entry.id === id);
    item.hidden = true;
    for (const fn of __isolation.events.onUpdated || []) fn(id, { hidden: true }, { ...item });
  }, chosen);
  await page.waitForFunction(
    (id) => !document.querySelector(`#selected-tabs button[data-remove-tab-id="${id}"]`),
    { timeout: 5000 },
    chosen,
  );
  assert(
    !await page.evaluate((title) => document.body.innerText.includes(title), allowed),
    "标签转为隐藏后不得残留标题、摘要或已选项",
  );
  assert(
    await page.$eval("#tab-list-total", (node) => node.textContent) ===
      (incognito ? "0 / 0" : "103 / 103"),
    "隔离事件后的总数不正确",
  );
  const after = await page.evaluate(() => ({ ...__isolation.calls }));
  assert(
    after.get === before.get && after.frame === before.frame,
    "合成事件不应触发逐项正文身份查询",
  );
  if (incognito) {
    const preferenceAccess = await page.evaluate(async () => {
      const api = chrome.storage.local, get = api.get, set = api.set;
      let reads = 0, writes = 0;
      api.get = (...args) => {
        reads++;
        return get.apply(api, args);
      };
      api.set = (...args) => {
        writes++;
        return set.apply(api, args);
      };
      try {
        const prefs = await import(
          chrome.runtime.getURL("lib/browser_toolbox/link_preferences.js")
        );
        await prefs.loadLinkPreferences("single", true);
        await prefs.saveLinkPreferences("single", true, { format: "url", stripTracking: true });
        await prefs.loadLinkPreferences("batch", undefined);
        await prefs.saveLinkPreferences("batch", undefined, { format: "markdown" });
        return { reads, writes };
      } finally {
        api.get = get;
        api.set = set;
      }
    });
    assert(
      preferenceAccess.reads === 0 && preferenceAccess.writes === 0,
      "无痕或未知环境不得读取或写入复制偏好",
    );
  }
  await page.close();
}

try {
  started = await startIsolatedBrowser(server.addr.port);
  browser = started.browser;
  const target = await browser.waitForTarget((item) =>
    item.type() === "service_worker" &&
    item.url().endsWith("/background_scripts/main.js"), { timeout: 20000 });
  worker = await target.worker();
  base = `chrome-extension://${new URL(target.url()).hostname}`;

  await stage("A1 合成普通及无痕、隐藏、窗口和容器分层", async () => {
    await syntheticIsolation(false);
    await syntheticIsolation(true);
    await syntheticIsolation(null);
    console.log("边界：以上隐私、隐藏和容器属性为注入的合成数据，非真实隐私窗口或 Firefox 容器。");
  });

  const alpha = await makePage(`${origin}/page?n=1`);
  const beta = await makePage(`${origin}/page?n=2`);
  const first = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((item) => item.url === url),
    alpha.url(),
  );
  const second = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((item) => item.url === url),
    beta.url(),
  );
  assert(
    first?.id && second?.id && first.windowId === second.windowId,
    "无法建立首个普通窗口的两个来源",
  );
  const otherTarget = browser.waitForTarget(
    (item) => item.type() === "page" && item.url() === beta.url() && item !== beta.target(),
    { timeout: 15000 },
  );
  const otherWindow = await worker.evaluate(
    (url) => chrome.windows.create({ url, type: "normal", focused: false }),
    beta.url(),
  );
  const duplicate = await (await otherTarget).page();
  await observe(duplicate);
  managed.push(duplicate);
  await duplicate.waitForFunction(() => document.readyState === "complete", { timeout: 15000 });
  await duplicate.evaluate(() => {
    document.title = "合成页面 02 另一窗";
  });
  const thirdId = otherWindow.tabs[0].id;
  const list = await listPage();
  await list.waitForFunction(
    (ids) => ids.every((id) => document.querySelector(`#tabs input[data-tab-id="${id}"]`)),
    { timeout: 15000 },
    [first.id, second.id, thirdId],
  );

  await stage("A2 跨窗、勾选顺序、折叠、筛选范围及去重", async () => {
    await select(list, thirdId);
    await select(list, second.id);
    await select(list, first.id);
    assert(
      JSON.stringify(await selectedIds(list)) === JSON.stringify([thirdId, second.id, first.id]),
      "跨窗勾选顺序变化",
    );
    await clickReal(
      list,
      list,
      `#tabs button[data-action="toggle-group"][data-group-key="window:${first.windowId}"]`,
    );
    assert(
      !(await list.$(`#tabs input[data-tab-id="${first.id}"]`)) &&
        (await selectedIds(list)).length === 3,
      "折叠组应隐藏行但保留已选项",
    );
    await clickReal(
      list,
      list,
      `#tabs button[data-action="toggle-group"][data-group-key="window:${first.windowId}"]`,
    );
    await clickReal(list, list, '#copy-formats [data-format="url"]');
    await setQuery(list, "合成页面 01");
    await clickReal(list, list, "#preview-tab-links");
    await list.waitForSelector("#scope-dialog[open]", { timeout: 5000 });
    assert(
      await list.$eval('#scope-dialog input[value="matching"]', (node) => node.checked),
      "筛选外范围默认应仅包含匹配项",
    );
    assert(await list.evaluate(() => {
      const dialog = document.querySelector("#scope-dialog");
      const format = (key, values) => Object.entries(values).reduce(
        (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
        BrowserToolboxI18n.message(key),
      );
      return dialog.dataset.matchingCount === "1" && dialog.dataset.allCount === "3" &&
        document.querySelector("#scope-summary").textContent === format("tabManageSelectionSummary", {
          selected: 3, matching: 1, outside: 2,
        }) && document.querySelector("#scope-matching-items").textContent.includes("#03") &&
        !/#01|#02/.test(document.querySelector("#scope-matching-items").textContent) &&
        /#01/.test(document.querySelector("#scope-all-items").textContent) &&
        /#02/.test(document.querySelector("#scope-all-items").textContent) &&
        !/#03/.test(document.querySelector("#scope-all-items").textContent) &&
        document.querySelector("#scope-continue").textContent ===
          format("tabManageContinueCount", { count: 1 }) &&
        Boolean(document.querySelector("#scope-consequence").textContent.trim());
    }), "范围框应准确说明匹配项、筛选外项目和默认处理数量");
    await clickReal(list, list, "#scope-continue");
    await list.waitForSelector("dialog.bt-link-copy[open]", { timeout: 10000 });
    assert((await textPreview(list)) === alpha.url(), "默认范围应只预览匹配的已选项");
    const formatButtons = await list.$$eval(
      'dialog.bt-link-copy[open] .bt-link-copy__format button[data-action="format"]',
      (nodes) => nodes.map((node) => ({ format: node.dataset.format, pressed: node.getAttribute("aria-pressed") })),
    );
    assert(JSON.stringify(formatButtons) === JSON.stringify([
      { format: "url", pressed: "true" },
      { format: "title", pressed: "false" },
      { format: "markdown", pressed: "false" },
    ]), `核对弹窗应以互斥按钮显示三种格式：${JSON.stringify(formatButtons)}`);
    for (const [format, expected] of [
      ["title", `合成页面 01\n${alpha.url()}`],
      ["markdown", `[合成页面 01](${alpha.url()})`],
      ["url", alpha.url()],
    ]) {
      await clickReal(list, list, `dialog.bt-link-copy[open] [data-action="format"][data-format="${format}"]`);
      assert(await textPreview(list) === expected && await list.$$eval(
        'dialog.bt-link-copy[open] .bt-link-copy__format button[data-action="format"]',
        (nodes, selected) => nodes.every((node) =>
          node.getAttribute("aria-pressed") === String(node.dataset.format === selected)),
        format,
      ), `切换 ${format} 后的选中状态和完整预览不一致`);
    }
    await closePreview(list);
    await clickReal(list, list, "#preview-tab-links");
    await list.waitForSelector("#scope-dialog[open]");
    await clickReal(list, list, '#scope-dialog input[value="all"]');
    assert(await list.evaluate(() => document.querySelector("#scope-continue").textContent ===
      BrowserToolboxI18n.message("tabManageContinueCount").replaceAll("{count}", "3")),
    "改选全部后继续按钮应显示实际的 3 页");
    await clickReal(list, list, "#scope-continue");
    await list.waitForSelector("dialog.bt-link-copy[open]", { timeout: 10000 });
    const beforeMerge = await textPreview(list);
    assert(
      beforeMerge.split("\n").join("|") === [beta.url(), beta.url(), alpha.url()].join("|"),
      "全部范围应按勾选顺序输出，不得先去重",
    );
    await clickReal(
      list,
      list,
      "dialog.bt-link-copy[open] .bt-link-copy__controls label:nth-child(2) input",
    );
    const afterMerge = await textPreview(list);
    assert(
      afterMerge.split("\n").join("|") === [beta.url(), alpha.url()].join("|"),
      "合并后应只保留首条重复地址及正确顺序",
    );
    await clickReal(list, list, 'dialog.bt-link-copy[open] [data-action="filter-skipped"]');
    assert(await textPreview(list) === afterMerge, "筛选核对项不得改变实际输出");
    await closePreview(list);
    await setQuery(list, "NO_MATCHING_SELECTED_ITEM_123");
    await clickReal(list, list, "#preview-tab-links");
    await list.waitForSelector("#scope-dialog[open]");
    assert(await list.evaluate(() => document.querySelector('#scope-dialog input[value="matching"]').checked &&
      document.querySelector("#scope-continue").disabled &&
      !document.querySelector("#scope-no-matching").hidden),
    "没有匹配已选项时默认范围不能继续，须明确提示");
    await clickReal(list, list, '#scope-dialog input[value="all"]');
    assert(await list.evaluate(() => !document.querySelector("#scope-continue").disabled &&
      document.querySelector("#scope-continue").textContent ===
        BrowserToolboxI18n.message("tabManageContinueCount").replaceAll("{count}", "3")),
    "零匹配时只有主动选择全部才能继续处理 3 页");
    await clickReal(list, list, "#scope-cancel");
    await setQuery(list, "合成页面 01");
    await clickReal(list, list, "#invert-selection");
    assert(
      JSON.stringify(await selectedIds(list)) === JSON.stringify([thirdId, second.id]),
      "反选只应更改当前筛选内项目",
    );
    await clickReal(list, list, "#invert-selection");
    assert(
      JSON.stringify(await selectedIds(list)) === JSON.stringify([thirdId, second.id, first.id]),
      "重新反选应将恢复项追加到选择顺序末尾",
    );
    await setQuery(list, "");
    await list.select("#sort-order", "count");
    assert(
      JSON.stringify(await selectedIds(list)) === JSON.stringify([thirdId, second.id, first.id]),
      "排序不得改变已有选择顺序",
    );
    const late = await makePage(`${origin}/page?n=99`);
    const lateTab = await worker.evaluate(
      async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url),
      late.url(),
    );
    await list.waitForSelector(`#tabs input[data-tab-id="${lateTab.id}"]`, { timeout: 15000 });
    assert(!(await selectedIds(list)).includes(lateTab.id), "新开标签不得自动加入已有选择");
    await late.close();
    await list.bringToFront();
    await list.select("#sort-order", "default");
    await clickReal(list, list, "#clear-selection");
    await select(list, second.id);
    await list.focus(`#tabs input[data-tab-id="${first.id}"]`);
    await list.keyboard.down("Shift");
    await list.click(`#tabs input[data-tab-id="${first.id}"]`);
    await list.keyboard.up("Shift");
    assert(
      (await selectedIds(list)).includes(first.id) && (await selectedIds(list))[0] === second.id,
      "Shift 连选必须保留已有顺序",
    );
    await list.focus(`#tabs button[data-action="activate"][data-tab-id="${second.id}"]`);
    await list.keyboard.press("ArrowDown");
    assert(
      await list.evaluate(() =>
        document.activeElement?.matches('#tabs button[data-action="activate"]')
      ),
      "方向键焦点应留在标签切换控件",
    );
  });

  await stage("A2 固定筛选确认后的复制和转稿范围失效", async () => {
    let pinnedPage, outsidePage, isolated;
    try {
      pinnedPage = await makePage(`${origin}/page?n=201`);
      outsidePage = await makePage(`${origin}/page?n=202`);
      const [pinnedTab, outsideTab] = await worker.evaluate(async (urls) => {
        const tabs = await chrome.tabs.query({});
        return urls.map((url) => tabs.find((tab) => tab.url === url));
      }, [pinnedPage.url(), outsidePage.url()]);
      assert(pinnedTab?.id && outsideTab?.id, "无法建立固定筛选的两个独立来源");
      isolated = await listPage();
      // 预览仍走真实后台；只拦截意外的启动请求，避免错误场景实际创建转稿任务。
      await isolated.evaluate(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        globalThis.__blockedMarkdownStarts = 0;
        chrome.runtime.sendMessage = (request, ...rest) => {
          if (request?.handler === "browserToolbox.markdownBatch" && request.action === "start") {
            globalThis.__blockedMarkdownStarts++;
            return Promise.resolve({ ok: false, code: "TEST_BLOCKED" });
          }
          return send(request, ...rest);
        };
      });
      await isolated.waitForFunction((ids) => ids.every((id) =>
        document.querySelector(`#tabs input[data-tab-id="${id}"]:not([disabled])`)),
      { timeout: 15000 }, [pinnedTab.id, outsideTab.id]);
      const tryAction = async (selector) => {
        const available = await isolated.evaluate((query) => {
          const button = document.querySelector(query), rect = button?.getBoundingClientRect();
          return Boolean(button && !button.disabled && !button.hidden && rect?.width && rect.height &&
            getComputedStyle(button).visibility !== "hidden");
        }, selector);
        if (available) await clickReal(isolated, isolated, selector);
        return available;
      };
      const observeAttempt = () => isolated.evaluate(() =>
        new Promise((resolve) => setTimeout(resolve, 1000))
      );

      for (const operation of ["copy", "markdown"]) {
        await isolated.bringToFront();
        await worker.evaluate((id) => chrome.tabs.update(id, { pinned: true }), pinnedTab.id);
        await isolated.waitForSelector(
          `#tabs .tab-row[data-tab-id="${pinnedTab.id}"] .tab-badge[data-type="pinned"]`,
          { timeout: 15000 },
        );
        await select(isolated, pinnedTab.id);
        await select(isolated, outsideTab.id);
        await clickReal(isolated, isolated, '#copy-formats [data-format="url"]');
        await clickReal(isolated, isolated, '#status-filters [data-status="pinned"]');
        await isolated.waitForFunction(([inside, outside]) =>
          Boolean(document.querySelector(`#tabs input[data-tab-id="${inside}"]`)) &&
          !document.querySelector(`#tabs input[data-tab-id="${outside}"]`),
        { timeout: 15000 }, [pinnedTab.id, outsideTab.id]);
        assert(JSON.stringify(await selectedIds(isolated)) ===
          JSON.stringify([pinnedTab.id, outsideTab.id]), "固定筛选应保留两页的选择顺序");
        await clickReal(isolated, isolated,
          operation === "copy" ? "#preview-tab-links" : "#convert-selected-tabs");
        await isolated.waitForSelector("#scope-dialog[open]", { timeout: 10000 });
        assert(await isolated.evaluate(() => {
          const choice = document.querySelector('#scope-dialog input[value="matching"]');
          const expected = BrowserToolboxI18n.message("tabManageContinueCount").replaceAll("{count}", "1");
          return choice?.checked && !document.querySelector("#scope-continue").disabled &&
            document.querySelector("#scope-continue").textContent === expected;
        }), "范围确认必须默认只处理一页匹配项");
        await clickReal(isolated, isolated, "#scope-continue");
        const writesBefore = await isolated.evaluate(() => __linkClipboard.writes.length);
        if (operation === "copy") {
          await isolated.waitForSelector("dialog.bt-link-copy[open]", { timeout: 15000 });
          await isolated.waitForFunction((url) =>
            document.querySelector("dialog.bt-link-copy[open] .bt-link-copy__text")?.textContent === url &&
            !document.querySelector('dialog.bt-link-copy[open] [data-action="copy"]')?.disabled,
          { timeout: 15000 }, pinnedPage.url());
        } else {
          await isolated.waitForFunction(() => {
            const rows = document.querySelectorAll("#markdown-batch-preview > li");
            return document.querySelector("#markdown-batch-dialog")?.open && rows.length === 1 &&
              rows[0].textContent.includes("合成页面 201") &&
              !document.querySelector("#markdown-batch-start")?.disabled;
          }, { timeout: 30000 });
        }

        await worker.evaluate((id) => chrome.tabs.update(id, { pinned: false }), pinnedTab.id);
        await isolated.waitForFunction((id) =>
          document.querySelector('#status-filters [data-status="pinned"]')?.getAttribute("aria-pressed") === "true" &&
          !document.querySelector(`#tabs input[data-tab-id="${id}"]`),
        { timeout: 15000 }, pinnedTab.id);
        assert(JSON.stringify(await selectedIds(isolated)) ===
          JSON.stringify([pinnedTab.id, outsideTab.id]), "取消固定不应丢失原有选择");
        if (operation === "copy") {
          if (await tryAction('dialog.bt-link-copy[open] [data-action="copy"]')) {
            await observeAttempt();
          }
          if (await tryAction('dialog.bt-link-copy[open] [data-action="recheck"]')) {
            await observeAttempt();
          }
          await tryAction('dialog.bt-link-copy[open] [data-action="copy"]');
        } else {
          await tryAction("#markdown-batch-dialog[open] #markdown-batch-start");
        }
        // 给真实异步校验留出观察时间，再关闭弹窗，避免关闭动作掩盖错误操作。
        await observeAttempt();
        assert(await isolated.evaluate(() => __linkClipboard.writes.length) === writesBefore,
          "取消固定或复核后不得复制旧范围");
        assert(await isolated.evaluate(() => __blockedMarkdownStarts) === 0,
          "取消固定后不得发送旧范围的转稿启动请求");
        if (operation === "copy") {
          if (await isolated.$("dialog.bt-link-copy[open]")) await closePreview(isolated);
        } else {
          if (await isolated.$("#markdown-batch-dialog[open]")) {
            await clickReal(isolated, isolated, "#markdown-batch-cancel");
          }
        }

        await clickReal(isolated, isolated, "#clear-filters");
        await clickReal(isolated, isolated, "#clear-selection");
        await select(isolated, outsideTab.id);
        if (operation === "copy") {
          await showPreview(isolated);
          await isolated.waitForFunction((url) =>
            document.querySelector("dialog.bt-link-copy[open] .bt-link-copy__text")?.textContent === url &&
            !document.querySelector('dialog.bt-link-copy[open] [data-action="copy"]')?.disabled,
          { timeout: 15000 }, outsidePage.url());
          await clickReal(isolated, isolated, 'dialog.bt-link-copy[open] [data-action="copy"]');
          await waitFor(() => isolated.evaluate((count) => __linkClipboard.writes.length === count + 1,
            writesBefore), "关闭旧预览后无法复制新选择", 15000);
          assert(await isolated.evaluate(() => __linkClipboard.writes.at(-1)) === outsidePage.url(),
            "恢复后的复制只能包含重新选择的页面");
        } else {
          await clickReal(isolated, isolated, "#convert-selected-tabs");
          await isolated.waitForFunction(() => {
            const rows = document.querySelectorAll("#markdown-batch-preview > li");
            return document.querySelector("#markdown-batch-dialog")?.open && rows.length === 1 &&
              rows[0].textContent.includes("合成页面 202") &&
              !document.querySelector("#markdown-batch-start")?.disabled;
          }, { timeout: 30000 });
          await clickReal(isolated, isolated, "#markdown-batch-cancel");
        }
        await clickReal(isolated, isolated, "#clear-selection");
      }
    } finally {
      await isolated?.close().catch(() => {});
      await pinnedPage?.close().catch(() => {});
      await outsidePage?.close().catch(() => {});
      await list.bringToFront().catch(() => {});
    }
  });

  await stage("A2 跨窗口切换时重置失效的网站筛选", async () => {
    let localPage, isolated, fixtureWindow;
    try {
      const localOrigin = `http://localhost:${server.addr.port}`;
      localPage = await browser.newPage();
      await guardPageNetwork(localPage, localOrigin, blocked);
      managed.push(localPage);
      await localPage.goto(`${localOrigin}/page?n=231`, { waitUntil: "load" });
      const localTab = await worker.evaluate(async (url) =>
        (await chrome.tabs.query({})).find((tab) => tab.url === url), localPage.url());
      assert(localTab?.id, "无法建立第二个本机网站来源");
      fixtureWindow = await worker.evaluate(() =>
        chrome.windows.create({ url: "about:blank", type: "normal", focused: false }));
      await worker.evaluate(({ tabId, windowId }) => chrome.tabs.move(tabId, { windowId, index: -1 }),
        { tabId: localTab.id, windowId: fixtureWindow.id });
      await worker.evaluate((id) => chrome.tabs.remove(id), fixtureWindow.tabs[0].id);
      isolated = await listPage();
      await isolated.waitForFunction(([windowId, tabId]) =>
        Boolean(document.querySelector(`#window-scope option[value="${windowId}"]`)) &&
        Boolean(document.querySelector(`#tabs input[data-tab-id="${tabId}"]:not([disabled])`)),
      { timeout: 15000 }, [fixtureWindow.id, localTab.id]);
      await isolated.select("#window-scope", String(first.windowId));
      await isolated.waitForSelector(`#tabs input[data-tab-id="${first.id}"]:not([disabled])`,
        { timeout: 15000 });
      await clickReal(isolated, isolated, "#site-picker > summary");
      await clickReal(isolated, isolated, '#site-filter [data-value="127.0.0.1"]');
      assert(await isolated.$eval("#site-filter-label", (node) => node.textContent) === "127.0.0.1",
        "首个窗口应先应用本机网站筛选");
      await select(isolated, first.id);
      await isolated.select("#window-scope", String(fixtureWindow.id));
      await isolated.waitForFunction((id) =>
        document.querySelector("#site-filter-label")?.textContent !== "127.0.0.1" &&
        Boolean(document.querySelector(`#tabs input[data-tab-id="${id}"]:not([disabled])`)),
      { timeout: 15000 }, localTab.id);
      assert(!await isolated.$(`#tabs input[data-tab-id="${first.id}"]`) &&
        JSON.stringify(await selectedIds(isolated)) === JSON.stringify([first.id]),
      "切换窗口应显示新窗口页面并保留筛选外的原选择");
      await select(isolated, localTab.id);
      await isolated.select("#window-scope", "all");
      await isolated.waitForFunction(([a, b]) =>
        Boolean(document.querySelector(`#tabs input[data-tab-id="${a}"]`)) &&
        Boolean(document.querySelector(`#tabs input[data-tab-id="${b}"]`)),
      { timeout: 15000 }, [first.id, localTab.id]);
      assert(JSON.stringify(await selectedIds(isolated)) === JSON.stringify([first.id, localTab.id]),
        "网站筛选重置后，两窗选择应可继续操作并保持顺序");
    } finally {
      await isolated?.close().catch(() => {});
      await localPage?.close().catch(() => {});
      if (fixtureWindow?.id) {
        await worker.evaluate((id) => chrome.windows.remove(id).catch(() => {}), fixtureWindow.id);
      }
      await list.bringToFront().catch(() => {});
    }
  });

  await stage("A3 预览、同址刷新失效及剪贴板拒绝手动复制", async () => {
    await clickReal(list, list, "#clear-selection");
    await select(list, first.id);
    await showPreview(list);
    assert((await textPreview(list)).includes(alpha.url()), "强制预览缺少来源地址");
    await alpha.evaluate(() => {
      document.title = "合成页面 01 更新标题";
    });
    await list.waitForFunction(
      () =>
        document.querySelector('dialog.bt-link-copy[open] [data-action="recheck"]') &&
        !document.querySelector('dialog.bt-link-copy[open] [data-action="recheck"]').hidden &&
        !document.querySelector("dialog.bt-link-copy[open] .bt-link-copy__text")?.textContent,
      { timeout: 15000 },
    );
    assert(
      JSON.stringify(await selectedIds(list)) === JSON.stringify([first.id]),
      "标题变化应保留选择并废弃旧预览",
    );
    await clickReal(list, list, 'dialog.bt-link-copy[open] [data-action="recheck"]');
    await list.waitForFunction(
      (url) =>
        document.querySelector("dialog.bt-link-copy[open] .bt-link-copy__text")?.textContent
          .includes(url) &&
        !document.querySelector('dialog.bt-link-copy[open] [data-action="copy"]')?.disabled,
      { timeout: 15000 },
      alpha.url(),
    );
    await alpha.reload({ waitUntil: "load" });
    await list.waitForFunction(() => {
      const dialog = document.querySelector("dialog.bt-link-copy[open]");
      return dialog && !dialog.querySelector(".bt-link-copy__text")?.textContent &&
        (dialog.querySelector('[data-action="copy"]')?.hidden ||
          dialog.querySelector('[data-action="copy"]')?.disabled);
    }, { timeout: 15000 });
    assert(
      (await list.evaluate(() => __linkClipboard.writes.length)) === 0,
      "旧预览失效前不得写入剪贴板",
    );
    await clickReal(list, list, 'dialog.bt-link-copy[open] [data-action="recheck"]');
    await list.waitForFunction(
      () =>
        document.querySelectorAll("dialog.bt-link-copy[open] .bt-link-copy__row--invalid")
            .length === 1 &&
        document.querySelector('dialog.bt-link-copy[open] [data-action="copy"]')?.disabled,
      { timeout: 15000 },
    );
    assert(
      (await list.evaluate(() => __linkClipboard.writes.length)) === 0,
      "同址重载失效项不能复核后自动复制",
    );
    await closePreview(list);
    await clickReal(list, list, "#clear-selection");
    await list.waitForSelector(`#tabs input[data-tab-id="${first.id}"]:not([disabled])`, {
      timeout: 15000,
    });
    await select(list, first.id);
    await list.evaluate(() => {
      __linkClipboard.reject = true;
    });
    await clickReal(list, list, "#copy-tab-links");
    await list.waitForFunction(() => {
      const node = document.querySelector("dialog.bt-link-copy[open] .bt-link-copy__textarea");
      return node && !node.closest(".bt-link-copy__manual").hidden && node.readOnly &&
        node.value.length > 0;
    }, { timeout: 15000 });
    const manual = await list.$eval(
      "dialog.bt-link-copy[open] .bt-link-copy__textarea",
      (node) => node.value,
    );
    assert(manual === alpha.url(), "剪贴板拒绝后手动复制内容应与完整输出一致");
    assert(await list.evaluate(() => {
      const dialog = document.querySelector("dialog.bt-link-copy[open]");
      const area = dialog.querySelector(".bt-link-copy__textarea");
      const keys = [...dialog.querySelectorAll(".bt-link-copy__manual-shortcut kbd")].map((node) => node.textContent);
      return Boolean(dialog.getAttribute("aria-labelledby")) && Boolean(area.getAttribute("aria-label")) &&
        !dialog.querySelector(".bt-link-copy__manual-description").hidden &&
        ["⌘", "Ctrl"].includes(keys[0]) && keys[1] === "C" &&
        dialog.querySelector('[data-action="close-footer"]').textContent === BrowserToolboxI18n.message("linkCopyClose");
    }), "手动复制应提供具名只读文本、失败说明、平台快捷键和关闭按钮");
    await clickReal(list, list, 'dialog.bt-link-copy[open] [data-action="select-all"]');
    await list.waitForFunction(() => {
      const node = document.querySelector("dialog.bt-link-copy[open] .bt-link-copy__textarea");
      return node && node.selectionStart === 0 && node.selectionEnd === node.value.length &&
        node.value.length > 0;
    }, { timeout: 10000 });
    assert(await list.evaluate(() => {
      const dialog = document.querySelector("dialog.bt-link-copy[open]");
      const area = dialog.querySelector(".bt-link-copy__textarea");
      const selected = dialog.querySelector(".bt-link-copy__manual-selected");
      return document.activeElement === area && !selected.hidden && selected.textContent ===
        BrowserToolboxI18n.message("linkCopyManualSelected").replaceAll("{count}", "1");
    }), "全选后焦点和已选条数应明确可见");
    assert(
      await list.evaluate(() => __linkClipboard.writes.length) === 0,
      "拒绝路径不能写入真实或模拟剪贴板",
    );
    await closePreview(list);
    await list.evaluate(() => {
      __linkClipboard.reject = false;
    });
    await list.$eval("#copy-tab-links", (node) => node.scrollIntoView({ block: "nearest" }));
    const beforeCopy = await list.evaluate(() => {
      const row = document.querySelector('#tabs button[data-action="activate"]');
      const rect = row.getBoundingClientRect();
      return { top: rect.top, left: rect.left, width: rect.width, height: rect.height,
        scroll: document.scrollingElement.scrollTop, status: document.querySelector("#tab-list-status").textContent };
    });
    await clickReal(list, list, "#copy-tab-links");
    await waitFor(
      () => list.evaluate(() => __linkClipboard.writes.length === 1),
      "安全直拷未写入页面内替身",
      15000,
    );
    assert(
      await list.evaluate(() => __linkClipboard.writes[0]) === alpha.url(),
      "安全直拷的文本不符",
    );
    await list.waitForFunction(() => [...document.querySelectorAll(".bt-link-copy__toast")].some((node) =>
      !node.hidden && node.classList.contains("is-success") && node.textContent.trim()), { timeout: 5000 });
    const afterCopy = await list.evaluate(() => {
      const row = document.querySelector('#tabs button[data-action="activate"]');
      const rect = row.getBoundingClientRect();
      const toast = [...document.querySelectorAll(".bt-link-copy__toast")].find((node) =>
        !node.hidden && node.classList.contains("is-success"));
      return { top: rect.top, left: rect.left, width: rect.width, height: rect.height,
        scroll: document.scrollingElement.scrollTop, status: document.querySelector("#tab-list-status").textContent,
        live: toast?.getAttribute("aria-live"), role: toast?.getAttribute("role") };
    });
    assert(["top", "left", "width", "height", "scroll"].every((key) =>
      Math.abs(beforeCopy[key] - afterCopy[key]) < 0.5) && beforeCopy.status === afterCopy.status &&
      afterCopy.role === "status" && afterCopy.live === "polite" &&
      JSON.stringify(await selectedIds(list)) === JSON.stringify([first.id]),
    `复制成功应保留选择和列表位置，只显示无障碍轻提示：${JSON.stringify({ beforeCopy, afterCopy })}`);
    const oversized = await list.evaluate(async () => {
      const { createLinkCopy } = await import(chrome.runtime.getURL("pages/link_copy.js"));
      const instance = createLinkCopy({ scope: "single", incognito: false });
      const items = [{
        title: "长地址",
        url: `https://example.test/?q=${"a".repeat(1024 * 1024)}`,
      }];
      const before = __linkClipboard.writes.length;
      try {
        const result = await instance.run({
          items,
          format: "url",
          stripTracking: false,
          preview: false,
          revalidate: () => Promise.resolve(items),
        });
        const dialog = document.querySelector("dialog.bt-link-copy[open]");
        return {
          status: result.status,
          disabled: dialog?.querySelector('[data-action="copy"]')?.disabled,
          output: dialog?.querySelector(".bt-link-copy__text")?.textContent,
          writes: __linkClipboard.writes.length - before,
        };
      } finally {
        instance.destroy();
      }
    });
    assert(
      oversized.status === "preview" && oversized.disabled && !oversized.output &&
        oversized.writes === 0,
      "超过 1 MiB 必须阻止复制且不得静默截断",
    );
    const risk = await list.evaluate(async () => {
      const { createLinkCopy } = await import(chrome.runtime.getURL("pages/link_copy.js"));
      const instance = createLinkCopy({ scope: "single", incognito: false });
      const items = [
        { title: "正常", url: "https://example.test/ok" },
        { title: "标题 FAKE-TOKEN-ONE", url: "https://example.test/p?token=FAKE-TOKEN-ONE&x=1" },
        { title: "DO_NOT_SHOW_INVALID", url: "https://example.test/private", invalid: true },
      ];
      const before = __linkClipboard.writes.length;
      try {
        const result = await instance.run({
          items,
          format: "title",
          stripTracking: false,
          preview: false,
          revalidate: () => Promise.resolve(items),
        });
        const dialog = document.querySelector("dialog.bt-link-copy[open]");
        return {
          status: result.status,
          text: dialog?.textContent,
          markup: dialog?.outerHTML,
          values: [...dialog.querySelectorAll("input, textarea")].map((node) => node.value).join(" "),
          rows: dialog?.querySelectorAll(".bt-link-copy__row").length,
          writes: __linkClipboard.writes.length - before,
        };
      } finally {
        instance.destroy();
      }
    });
    assert(
      risk.status === "preview" && risk.rows === 3 && risk.writes === 0 &&
        [risk.text, risk.markup, risk.values].every((value) =>
          !["FAKE-TOKEN-ONE", "DO_NOT_SHOW_INVALID", "https://example.test/private"].some((secret) =>
            value?.includes(secret))),
      "敏感及失效来源必须触发核对，文本、无障碍属性和表单值均不得回显原值或直接复制",
    );
  });

  await stage("A3 手动复制的主动复核和选中子串", async () => {
    let isolated, restored;
    try {
      isolated = await listPage(true);
      await isolated.bringToFront();
      await isolated.waitForSelector(`#tabs input[data-tab-id="${first.id}"]:not([disabled])`, {
        timeout: 15000,
      });
      await isolated.evaluate((tabId) => {
        const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
        const execDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
        const getDescriptor = Object.getOwnPropertyDescriptor(chrome.tabs, "get");
        const originalExec = document.execCommand, originalGet = chrome.tabs.get;
        const listeners = [];
        const probe = globalThis.__manualCopyCase = {
          mode: "normal", reject: false, calls: 0, blocked: 0, pending: 0, released: 0,
          inflight: 0, notifications: 0, attempts: [], writes: [], nested: [], changed: null,
          release: null, event: null, monitoring: false,
        };
        const watch = (event, listener) => {
          if (!event?.addListener) return;
          event.addListener(listener);
          listeners.push([event, listener]);
        };
        watch(chrome.tabs.onUpdated, (id) => {
          if (probe.monitoring && id === tabId) probe.notifications++;
        });
        watch(chrome.tabs.onRemoved, (id) => {
          if (probe.monitoring && id === tabId) probe.notifications++;
        });
        for (const name of ["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated"]) {
          watch(chrome.webNavigation?.[name], (details) => {
            if (probe.monitoring && details.tabId === tabId && details.frameId === 0) probe.notifications++;
          });
        }
        const restoreProperty = (object, key, descriptor) => {
          if (descriptor) Object.defineProperty(object, key, descriptor);
          else delete object[key];
        };
        const sameDescriptor = (left, right) => Boolean(left) === Boolean(right) &&
          (!left || ["value", "get", "set", "writable", "enumerable", "configurable"]
            .every((key) => Object.is(left[key], right[key])));
        probe.restore = () => {
          for (const [event, listener] of listeners) event.removeListener(listener);
          restoreProperty(navigator, "clipboard", clipboardDescriptor);
          restoreProperty(document, "execCommand", execDescriptor);
          restoreProperty(chrome.tabs, "get", getDescriptor);
          return {
            clipboard: sameDescriptor(Object.getOwnPropertyDescriptor(navigator, "clipboard"), clipboardDescriptor),
            exec: sameDescriptor(Object.getOwnPropertyDescriptor(document, "execCommand"), execDescriptor),
            get: sameDescriptor(Object.getOwnPropertyDescriptor(chrome.tabs, "get"), getDescriptor),
          };
        };
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText(text) {
              probe.attempts.push({ via: "writeText", text });
              if (probe.reject) return Promise.reject(new Error("合成剪贴板拒绝"));
              probe.writes.push({ via: "writeText", text });
              return Promise.resolve();
            },
          },
        });
        Object.defineProperty(document, "execCommand", {
          configurable: true,
          writable: true,
          value(command, ...args) {
            if (String(command).toLowerCase() !== "copy") {
              return Reflect.apply(originalExec, document, [command, ...args]);
            }
            const area = document.activeElement;
            const selectedText = () => typeof area?.selectionStart === "number"
              ? area.value.slice(area.selectionStart, area.selectionEnd)
              : document.getSelection()?.toString() || "";
            const text = selectedText();
            probe.attempts.push({ via: "execCommand", text });
            if (probe.reject || !area) return false;
            // 模拟原生命令同步产生的嵌套 copy；只在事件获准时记录默认复制。
            const nested = new ClipboardEvent("copy", {
              bubbles: true, cancelable: true, clipboardData: new DataTransfer(),
            });
            const accepted = area.dispatchEvent(nested);
            const copiedText = selectedText();
            probe.nested.push({ accepted, prevented: nested.defaultPrevented, text: copiedText });
            if (!accepted || nested.defaultPrevented) return false;
            probe.writes.push({ via: "execCommand", text: copiedText });
            return true;
          },
        });
        chrome.tabs.get = (id, ...args) => {
          if (id !== tabId || probe.mode === "normal") {
            return Reflect.apply(originalGet, chrome.tabs, [id, ...args]);
          }
          const mode = probe.mode;
          probe.calls++;
          let gate = Promise.resolve();
          if (mode === "stale") {
            probe.blocked++;
            probe.pending++;
            gate = new Promise((resolve) => {
              probe.release = () => {
                probe.release = null;
                probe.pending--;
                probe.released++;
                probe.mode = "changed";
                resolve();
              };
            });
          }
          probe.inflight++;
          return gate.then(() => Reflect.apply(originalGet, chrome.tabs, [id, ...args]))
            .then((tab) => {
              if (mode !== "stale" && mode !== "changed") return tab;
              const changed = { ...tab, url: `${tab.url}#missed-copy-notification` };
              probe.changed = { before: tab.url, after: changed.url };
              return changed;
            }).finally(() => { probe.inflight--; });
        };
        probe.dispatch = (mode, partial) => {
          const area = document.querySelector("dialog.bt-link-copy[open] .bt-link-copy__textarea");
          if (partial) area.setSelectionRange(5, area.value.length - 1, "forward");
          const value = area.value, start = area.selectionStart, end = area.selectionEnd;
          probe.mode = mode;
          probe.reject = false;
          probe.calls = 0;
          probe.blocked = 0;
          probe.pending = 0;
          probe.released = 0;
          probe.notifications = 0;
          probe.attempts = [];
          probe.writes = [];
          probe.nested = [];
          probe.changed = null;
          probe.monitoring = true;
          const event = new ClipboardEvent("copy", {
            bubbles: true, cancelable: true, clipboardData: new DataTransfer(),
          });
          probe.event = event;
          const accepted = area.dispatchEvent(event);
          return {
            value, start, end, selected: value.slice(start, end), accepted,
            bubbles: event.bubbles, cancelable: event.cancelable,
            prevented: event.defaultPrevented, eventText: event.clipboardData.getData("text/plain"),
            attempts: [...probe.attempts], writes: [...probe.writes],
          };
        };
      }, first.id);

      const prepareManual = async (rejected) => {
        if (await isolated.$("dialog.bt-link-copy[open]")) await closePreview(isolated);
        await clickReal(isolated, isolated, "#clear-selection");
        await select(isolated, first.id);
        await clickReal(isolated, isolated, '#copy-formats [data-format="url"]');
        await isolated.evaluate((reject) => {
          const probe = __manualCopyCase;
          probe.mode = "normal";
          probe.reject = reject;
          probe.monitoring = false;
          probe.attempts = [];
          probe.writes = [];
        }, rejected);
        await clickReal(isolated, isolated, rejected ? "#copy-tab-links" : "#preview-tab-links");
        await isolated.waitForFunction((url, failed) => {
          const dialog = document.querySelector("dialog.bt-link-copy[open]");
          const area = dialog?.querySelector(".bt-link-copy__textarea");
          const selectAll = dialog?.querySelector('[data-action="select-all"]');
          return dialog && selectAll && !selectAll.disabled && (failed
            ? !area.closest(".bt-link-copy__manual").hidden && area.value === url
            : dialog.querySelector(".bt-link-copy__text")?.textContent === url);
        }, { timeout: 15000 }, alpha.url(), rejected);
        const initial = await isolated.evaluate(() => ({
          attempts: [...__manualCopyCase.attempts], writes: [...__manualCopyCase.writes],
        }));
        assert(initial.writes.length === 0 && (rejected
          ? initial.attempts.length === 1 && initial.attempts[0].via === "writeText" &&
            initial.attempts[0].text === alpha.url()
          : initial.attempts.length === 0), "必须先建立预览或被拒绝的首次写入路径");
        await clickReal(isolated, isolated, 'dialog.bt-link-copy[open] [data-action="select-all"]');
        await isolated.waitForFunction((url, failed) => {
          const dialog = document.querySelector("dialog.bt-link-copy[open]");
          const area = dialog?.querySelector(".bt-link-copy__textarea");
          return area && area.value === url && document.activeElement === area &&
            area.selectionStart === 0 && area.selectionEnd === url.length &&
            !dialog.querySelector('[data-action="select-all"]').disabled &&
            dialog.querySelector(".bt-link-copy__manual-description").hidden !== failed;
        }, { timeout: 15000 }, alpha.url(), rejected);
      };

      for (const rejected of [false, true]) {
        await prepareManual(rejected);
        const event = await isolated.evaluate(() => __manualCopyCase.dispatch("stale", false));
        assert(event.value === alpha.url() && event.start === 0 && event.end === event.value.length &&
          event.bubbles && event.cancelable && event.prevented && !event.accepted && !event.eventText &&
          event.attempts.length === 0 && event.writes.length === 0,
        "通知未送达时，旧结果的全选复制必须同步阻止，不能立即写入");
        await isolated.waitForFunction(() => __manualCopyCase.blocked > 0 && __manualCopyCase.pending > 0,
          { timeout: 15000 });
        const blocked = await isolated.evaluate(() => ({
          calls: __manualCopyCase.calls, notifications: __manualCopyCase.notifications,
          attempts: [...__manualCopyCase.attempts], writes: [...__manualCopyCase.writes],
        }));
        assert(blocked.calls > 0 && blocked.notifications === 0 && blocked.attempts.length === 0 &&
          blocked.writes.length === 0, "复制事件必须主动发起复核，等待期间不能写入或依赖通知");
        await isolated.evaluate(() => __manualCopyCase.release());
        await isolated.waitForFunction(() => {
          const probe = __manualCopyCase, dialog = document.querySelector("dialog.bt-link-copy[open]");
          return probe.released > 0 && probe.changed && probe.inflight === 0 && dialog &&
            (dialog.querySelector(".bt-link-copy__row--invalid") ||
              !dialog.querySelector('[data-action="recheck"]').hidden);
        }, { timeout: 15000 });
        const after = await isolated.evaluate(() => ({
          changed: __manualCopyCase.changed, notifications: __manualCopyCase.notifications,
          attempts: [...__manualCopyCase.attempts], writes: [...__manualCopyCase.writes],
          eventText: __manualCopyCase.event.clipboardData.getData("text/plain"),
        }));
        assert(after.changed.before === alpha.url() && after.changed.after !== alpha.url() &&
          after.notifications === 0 && after.attempts.length === 0 && after.writes.length === 0 &&
          !after.eventText, "主动复核发现来源变化后，不能通过任何复制路径写入旧结果");

        await prepareManual(rejected);
        const valid = await isolated.evaluate(() => __manualCopyCase.dispatch("valid", true));
        assert(valid.value === alpha.url() && valid.start > 0 && valid.end < valid.value.length &&
          valid.end > valid.start && valid.selected === valid.value.slice(valid.start, valid.end) &&
          valid.prevented && !valid.accepted && !valid.eventText && valid.attempts.length === 0,
        "有效来源也应先同步拦截，并保留实际选中的非完整子串");
        await isolated.waitForFunction(() => __manualCopyCase.writes.length > 0, { timeout: 15000 });
        const copied = await isolated.evaluate(() => ({
          calls: __manualCopyCase.calls, notifications: __manualCopyCase.notifications,
          attempts: [...__manualCopyCase.attempts], writes: [...__manualCopyCase.writes],
          nested: [...__manualCopyCase.nested],
        }));
        const expectedVia = rejected ? "execCommand" : "writeText";
        assert(copied.calls > 0 && copied.notifications === 0 && copied.attempts.length === 1 &&
          copied.writes.length === 1 && copied.writes[0].via === expectedVia &&
          copied.writes[0].text === valid.selected && (rejected
            ? copied.nested.length === 1 && copied.nested[0].accepted && !copied.nested[0].prevented
            : copied.nested.length === 0),
        `复核有效后只能通过 ${expectedVia} 复制选中子串：${JSON.stringify(copied)}`);
      }
    } finally {
      if (isolated) {
        restored = await isolated.evaluate(async () => {
          const probe = globalThis.__manualCopyCase;
          if (!probe) return null;
          document.querySelector("dialog.bt-link-copy[open]")?.dispatchEvent(
            new Event("cancel", { cancelable: true }),
          );
          probe.release?.();
          for (let count = 0; probe.inflight && count < 100; count++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          const result = probe.restore();
          delete globalThis.__manualCopyCase;
          return result;
        }).catch(() => null);
        await isolated.close().catch(() => {});
        await list.bringToFront().catch(() => {});
      }
    }
    assert(restored?.clipboard && restored.exec && restored.get, "复制替身及标签查询必须原样恢复");
  });

  await stage("A3 预览中导航和关闭后清除敏感标题与旧地址", async () => {
    await list.bringToFront();
    await clickReal(list, list, "#clear-selection");
    const navigated = await makePage(`${origin}/page?n=71`);
    const closed = await makePage(`${origin}/page?n=72`);
    const retained = await makePage(`${origin}/page?n=73`);
    const oldNavigatedUrl = navigated.url(), oldClosedUrl = closed.url();
    const navigatedTitle = "SENSITIVE_OLD_NAV_TITLE_71";
    const closedTitle = "SENSITIVE_OLD_CLOSED_TITLE_72";
    await navigated.evaluate((title) => { document.title = title; }, navigatedTitle);
    await closed.evaluate((title) => { document.title = title; }, closedTitle);
    const targets = await worker.evaluate(async (urls) => {
      const tabs = await chrome.tabs.query({});
      return urls.map((url) => tabs.find((tab) => tab.url === url)?.id);
    }, [oldNavigatedUrl, oldClosedUrl, retained.url()]);
    assert(targets.every(Number.isInteger), "无法建立导航、关闭及保留的三个独立来源");
    try {
      await list.waitForFunction((ids) => ids.every((id) =>
        document.querySelector(`#tabs input[data-tab-id="${id}"]:not([disabled])`)),
      // 新建来源会让无头管理页暂居后台；定时轮询仍检查同一组实际 DOM，不依赖后台动画帧。
      { timeout: 15000, polling: 50 }, targets);
    } catch (error) {
      const sources = await worker.evaluate(async (ids) => (await chrome.tabs.query({}))
        .filter((tab) => ids.includes(tab.id))
        .map(({ id, windowId, index, status, hidden, incognito }) =>
          ({ id, windowId, index, status, hidden, incognito })), targets);
      const state = await list.evaluate(async (ids) => ({
        query: document.querySelector("#query").value,
        windowScope: document.querySelector("#window-scope").value,
        listWindowId: (await chrome.tabs.getCurrent())?.windowId,
        site: document.querySelector("#site-filter-label").textContent,
        grouping: ["window", "site"].filter((name) =>
          document.querySelector(`#group-${name}`).getAttribute("aria-pressed") === "true"),
        view: ["all", "duplicates"].filter((name) =>
          document.querySelector(`#view-${name}`).getAttribute("aria-pressed") === "true"),
        statuses: [...document.querySelectorAll('#status-filters button[aria-pressed="true"]')]
          .map((node) => node.dataset.status),
        groups: [...document.querySelectorAll('#tabs button[data-action="toggle-group"]')]
          .map((node) => ({ key: node.dataset.groupKey, expanded: node.getAttribute("aria-expanded") })),
        targetRows: ids.map((id) => {
          const row = document.querySelector(`#tabs input[data-tab-id="${id}"]`);
          return { id, present: Boolean(row), disabled: row?.disabled ?? null };
        }),
      }), targets);
      console.error(`A3 来源行等待超时诊断：${JSON.stringify({ sources, state })}`);
      if (artifactDir) {
        await list.screenshot({ path: join(artifactDir, "a3-source-timeout.png") }).catch((reason) =>
          console.error(`A3 超时截图失败：${reason.message}`));
      }
      throw error;
    }
    await list.waitForFunction((titles) => titles.every((title) =>
      document.querySelector("#tabs")?.textContent.includes(title)),
    { timeout: 15000, polling: 50 }, [navigatedTitle, closedTitle]);
    await list.bringToFront();
    for (const id of targets) await select(list, id);
    await showPreview(list);
    assert(await list.$eval("dialog.bt-link-copy[open]", (dialog, titles) =>
      titles.every((title) => dialog.textContent.includes(title)), [navigatedTitle, closedTitle]),
    "测试前两个原始标题应确实存在于核对列表");
    const writesBefore = await list.evaluate(() => __linkClipboard.writes.length);
    const newUrl = `${origin}/page?n=74&changed=NEW_TARGET_MARKER`;
    await navigated.goto(newUrl, { waitUntil: "load" });
    await closed.close();
    await list.bringToFront();
    await list.waitForFunction(() => {
      const dialog = document.querySelector("dialog.bt-link-copy[open]");
      return dialog && !dialog.querySelector('[data-action="recheck"]').hidden &&
        dialog.querySelectorAll(".bt-link-copy__row--invalid").length === 2 &&
        !dialog.querySelector(".bt-link-copy__text").textContent;
    }, { timeout: 15000 });
    const forbidden = [navigatedTitle, closedTitle, oldNavigatedUrl, oldClosedUrl, newUrl];
    const visibleLeak = () => {
      const dialog = document.querySelector("dialog.bt-link-copy[open]");
      const panel = document.querySelector("#selected-panel");
      return [dialog.outerHTML, panel.outerHTML,
        ...[...dialog.querySelectorAll("input, textarea")].map((node) => node.value)].join(" ");
    };
    const staleMarkup = await list.evaluate(visibleLeak);
    assert(forbidden.every((value) => !staleMarkup.includes(value)),
      "失效后核对框及已选清单不能包含旧标题、旧地址或新目标");
    await clickReal(list, list, 'dialog.bt-link-copy[open] [data-action="recheck"]');
    await list.waitForFunction(() => {
      const dialog = document.querySelector("dialog.bt-link-copy[open]");
      return dialog && dialog.querySelector('[data-action="recheck"]').hidden &&
        dialog.querySelectorAll(".bt-link-copy__row--invalid").length === 2 &&
        dialog.querySelectorAll(".bt-link-copy__text-row").length === 1 &&
        !dialog.querySelector('[data-action="copy"]').disabled;
    }, { timeout: 15000 });
    const afterRecheck = await list.evaluate(() => {
      const dialog = document.querySelector("dialog.bt-link-copy[open]");
      return { markup: dialog.outerHTML, panel: document.querySelector("#selected-panel").outerHTML,
        values: [...dialog.querySelectorAll("input, textarea")].map((node) => node.value).join(" "),
        nav: dialog.querySelector('.bt-link-copy__row[data-index="0"] .bt-link-copy__badge')?.textContent,
        closed: dialog.querySelector('.bt-link-copy__row[data-index="1"] .bt-link-copy__badge')?.textContent,
        expectedNav: BrowserToolboxI18n.message("linkCopyStatusNavigated"),
        expectedClosed: BrowserToolboxI18n.message("linkCopyStatusClosed"),
        output: dialog.querySelector(".bt-link-copy__text").textContent };
    });
    assert(forbidden.every((value) => ![afterRecheck.markup, afterRecheck.panel, afterRecheck.values]
      .some((text) => text.includes(value))) && afterRecheck.nav === afterRecheck.expectedNav &&
      afterRecheck.closed === afterRecheck.expectedClosed && afterRecheck.output === retained.url() &&
      await list.evaluate(() => __linkClipboard.writes.length) === writesBefore,
    "重核后应区分导航与关闭，只展示仍有效的来源，且不得自动复制");
    await clickReal(list, list, 'dialog.bt-link-copy[open] [data-action="copy"]');
    await waitFor(() => list.evaluate((count) => __linkClipboard.writes.length === count + 1, writesBefore),
      "用户确认后未复制有效来源", 15000);
    assert(await list.evaluate(() => __linkClipboard.writes.at(-1)) === retained.url(),
      "确认后只能复制仍有效的来源");
    await clickReal(list, list, "#clear-selection");
    await navigated.close();
    await retained.close();
    await list.waitForSelector(`#tabs input[data-tab-id="${first.id}"]:not([disabled])`, {
      timeout: 15000,
    });
    await select(list, first.id);
  });

  await stage("A3 单行菜单的键鼠操作、复制和受限页", async () => {
    await list.bringToFront();
    const selectedBefore = await selectedIds(list);
    assert(
      JSON.stringify(selectedBefore) === JSON.stringify([first.id]),
      "单行菜单场景需要保留另一行的已有选择",
    );
    const row = `#tabs .tab-row[data-tab-id="${second.id}"]`;
    const summary = `${row} details > summary`;
    const details = `${row} details`;
    const clickMenu = (row) => clickReal(list, list, `${row} details > summary`, { tabMenu: true });
    const assertSelection = async () => {
      assert(
        JSON.stringify(await selectedIds(list)) === JSON.stringify(selectedBefore),
        "操作单行菜单不得改变已有选择及顺序",
      );
    };
    const assertSummaryFocus = async () => {
      assert(
        await list.$eval(summary, (node) => document.activeElement === node),
        "操作单行菜单后焦点应留在该行菜单入口",
      );
    };
    const assertOpen = async () => {
      await list.waitForFunction((id) => {
        const node = document.querySelector(`#tabs .tab-row[data-tab-id="${id}"] details`);
        return node?.open && node.querySelectorAll('button[data-action^="copy-"]').length === 3;
      }, { timeout: 10000, polling: 50 }, second.id);
      const buttons = await list.$eval(details, (node) =>
        [...node.querySelectorAll('button[data-action^="copy-"]')].map((button) => {
          const style = getComputedStyle(button), box = button.getBoundingClientRect();
          return {
            action: button.dataset.action,
            tabId: Number(button.dataset.tabId),
            label: button.textContent.trim(),
            visible: style.display !== "none" && style.visibility === "visible" &&
              box.width > 0 && box.height > 0 && button.getClientRects().length > 0,
            enabled: !button.disabled,
          };
        })
      );
      assert(
        JSON.stringify(buttons.map((button) => button.action)) ===
            JSON.stringify(["copy-url", "copy-title", "copy-markdown"]) &&
          buttons.every((button) =>
            button.tabId === second.id && button.label && button.visible && button.enabled
          ),
        `打开单行菜单后应显示三个可用格式：${JSON.stringify(buttons)}`,
      );
      await assertSelection();
    };
    const assertClosed = async () => {
      await list.waitForFunction((id) => {
        const node = document.querySelector(`#tabs .tab-row[data-tab-id="${id}"] details`);
        return node && !node.open && document.activeElement === node.querySelector("summary");
      }, { timeout: 10000, polling: 50 }, second.id);
      await assertSummaryFocus();
      await assertSelection();
    };

    await list.focus(summary);
    await assertSummaryFocus();
    await list.keyboard.press("Enter");
    await assertOpen();
    await assertSummaryFocus();
    for (const format of ["url", "title", "markdown"]) {
      await list.keyboard.press("Tab");
      assert(await list.evaluate((action) => document.activeElement?.dataset.action === action,
        `copy-${format}`), `键盘应能聚焦单行 ${format} 格式`);
    }
    await list.keyboard.down("Shift");
    for (let index = 0; index < 3; index++) await list.keyboard.press("Tab");
    await list.keyboard.up("Shift");
    await assertSummaryFocus();
    await list.keyboard.press("Enter");
    await assertClosed();
    await list.keyboard.press("Space");
    await assertOpen();
    await assertSummaryFocus();
    await list.keyboard.press("Space");
    await assertClosed();

    await list.keyboard.press("Space");
    await assertOpen();
    await list.keyboard.press("Escape");
    await assertClosed();
    await clickMenu(row);
    await assertOpen();
    await list.focus(`${details} button[data-action="copy-title"]`);
    const writesBeforeEscape = await list.evaluate(() => __linkClipboard.writes.length);
    await list.keyboard.press("Escape");
    await assertClosed();
    assert(await list.evaluate(() => __linkClipboard.writes.length) === writesBeforeEscape,
      "Esc 关闭行内菜单不得触发复制");

    await clickMenu(row);
    await assertOpen();
    await assertSummaryFocus();
    await clickMenu(row);
    await assertClosed();
    await clickMenu(row);
    await assertOpen();
    await assertSummaryFocus();
    const writesBefore = await list.evaluate(() => __linkClipboard.writes.length);
    await clickReal(list, list, `${details} button[data-action="copy-url"]`);
    await waitFor(
      () => list.evaluate((count) => __linkClipboard.writes.length === count + 1, writesBefore),
      "单行网址复制未写入页面内剪贴板替身",
      15000,
    );
    const writes = await list.evaluate(() => [...__linkClipboard.writes]);
    assert(writes[writesBefore] === beta.url(), "单行复制必须写入被点击行的准确网址");
    await assertClosed();

    const restricted = await worker.evaluate(
      (windowId) => chrome.tabs.create({ windowId, url: "about:blank", active: false }),
      first.windowId,
    );
    try {
      const restrictedRow = `#tabs .tab-row[data-tab-id="${restricted.id}"]`;
      await list.waitForSelector(`${restrictedRow} input[data-tab-id]:disabled`, { timeout: 15000 });
      // 屏外的新行可能还在等待绘制。入口存在就必须通过真实命中检查，不能用首次尺寸跳过。
      const hasSummary = await list.$eval(restrictedRow, (node) =>
        Boolean(node.querySelector("details > summary"))
      );
      if (hasSummary) {
        await clickMenu(`${restrictedRow}[data-restricted="true"]`);
        // 点击时可能还是禁选的加载占位行，展开状态必须延续到浏览器页的受限标记出现。
        await list.waitForFunction((id) => {
          const row = document.querySelector(`#tabs .tab-row[data-tab-id="${id}"]`);
          return row?.querySelector("details")?.open &&
            Boolean(row.querySelector('.tab-site-mark[data-restricted="true"]'));
        }, { timeout: 10000, polling: 50 }, restricted.id);
        await list.evaluate(() =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        );
        assert(await list.$eval(restrictedRow, (node) =>
          document.hasFocus() && node.querySelector("input[data-tab-id]:disabled") &&
          node.querySelector("details[open] > summary") === document.activeElement
        ), "受限页展开菜单后须保持本行禁选和入口焦点");
      }
      const enabledCopies = await list.$eval(restrictedRow, (node) =>
        [...node.querySelectorAll('[data-action^="copy-"]')].filter((control) => {
          const style = getComputedStyle(control), box = control.getBoundingClientRect();
          return style.display !== "none" && style.visibility === "visible" &&
            box.width > 0 && box.height > 0 && !control.disabled;
        }).map((control) => control.dataset.action)
      );
      assert(enabledCopies.length === 0, `受限页不得提供可用复制操作：${enabledCopies}`);
      assert(
        JSON.stringify(await list.evaluate(() => __linkClipboard.writes)) === JSON.stringify(writes),
        "检查受限页时不得写入剪贴板替身",
      );
      await assertSelection();
    } finally {
      await worker.evaluate((id) => chrome.tabs.remove(id).catch(() => {}), restricted.id);
    }
    await list.waitForFunction((id) =>
      !document.querySelector(`#tabs .tab-row[data-tab-id="${id}"]`),
    { timeout: 10000, polling: 50 }, restricted.id);
  });

  await stage("A4 打包模块的 28 个链接风险与编码样例", async () => {
    assert(linkCases.length >= 24, "样例不足 24 项");
    const failures = await list.evaluate(async (cases) => {
      const { buildLinkOutput } = await import(
        chrome.runtime.getURL("lib/browser_toolbox/smart_links.js")
      );
      return cases.flatMap(
        ([title, url, stripTracking, format, expected, reason, removed], index) => {
          const result = buildLinkOutput([{ title, url }], { stripTracking, format, merge: false });
          const row = result.rows[0];
          const isReview = reason === "credentials" || reason === "session";
          const expectedStatus = !expected
            ? "excluded"
            : isReview
            ? "review"
            : removed
            ? "cleaned"
            : "kept";
          const secretLeak = /FAKE-(?:CODE|SIGNATURE|ALGORITHM|KEY|TOKEN)|FAKE_USER|FAKE_PASSWORD/
            .test(JSON.stringify(result));
          return result.text !== expected || row.reason !== reason ||
              row.status !== expectedStatus ||
              result.removed !== removed || result.count !== Number(Boolean(expected)) ||
              secretLeak ||
              (expected && (row.start !== 0 || row.end !== expected.length))
            ? [index + 1]
            : [];
        },
      );
    }, linkCases);
    assert(!failures.length, `打包链接模块样例失败：${failures.join(",")}`);
  });

  await stage("A3 合成菜单回调经过真实后台来源校验", async () => {
    await waitForSourceReady(worker, alpha, ":", "BrowserToolbox.openCommandCenter", {
      label: "右键合成来源",
    });
    const captured = await worker.evaluate(async (id) => {
      const tab = await chrome.tabs.get(id);
      const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
        contextMenus: {},
        settingsRepository: BrowserToolboxSettingsRepositoryInstance,
      });
      const share = globalThis.BrowserToolboxLinkShare, original = share.open;
      const seen = [];
      share.open = (value) => {
        seen.push({ item: value.item, preview: value.preview, isPage: value.isPage });
        return Promise.resolve({ ok: true });
      };
      try {
        const linkUrl = "https://example.test/target";
        for (
          const info of [
            {
              menuItemId: "browser-toolbox.smart-link.link-preview",
              pageUrl: tab.url,
              frameId: 0,
              linkUrl,
              linkText: "第一段文字",
            },
            {
              menuItemId: "browser-toolbox.smart-link.link-preview",
              pageUrl: tab.url,
              frameId: 0,
              linkUrl,
              linkText: "第二段文字",
            },
            {
              menuItemId: "browser-toolbox.smart-link.link-preview",
              pageUrl: tab.url,
              frameId: 0,
              linkUrl,
              srcUrl: "https://example.test/image.png",
              mediaType: "image",
            },
            { menuItemId: "browser-toolbox.smart-link.page-preview", pageUrl: tab.url, frameId: 0 },
          ]
        ) await manager.handleClick(info, tab);
        return seen;
      } finally {
        share.open = original;
      }
    }, first.id);
    assert(
      captured.length === 4 && captured[0].item.title === "第一段文字" &&
        captured[1].item.title === "第二段文字" && captured[2].item.title === "example.test" &&
        captured.slice(0, 3).every((item) =>
          item.preview && item.item.url === "https://example.test/target"
        ) &&
        captured[3].preview && captured[3].isPage && captured[3].item.url === alpha.url(),
      "后台菜单来源、同址文字或图片回退不符",
    );
    console.log("边界：菜单字段由测试合成，未打开或点击操作系统原生菜单；复制出口由内存替身接收。");
  });

  await stage("A3 Vimium 原有 yy 快捷键", async () => {
    await waitForSourceReady(worker, alpha, ":", "BrowserToolbox.openCommandCenter", {
      label: "yy 合成来源",
    });
    const installed = await worker.evaluate(async (tabId) => {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: "ISOLATED",
        func: () => {
          if (typeof HUD === "undefined" || typeof HUD.copyToClipboard !== "function") return false;
          globalThis.__tabManagementOriginalYank = HUD.copyToClipboard;
          globalThis.__tabManagementYanks = [];
          HUD.copyToClipboard = (value) => {
            globalThis.__tabManagementYanks.push(value);
            return Promise.resolve();
          };
          return true;
        },
      });
      return result?.result === true;
    }, first.id);
    assert(installed, "无法安装 yy 的隔离剪贴板替身");
    try {
      await alpha.keyboard.press("y");
      await alpha.keyboard.press("y");
      const yanks = await waitFor(
        () =>
          worker.evaluate(async (tabId) => {
            const [result] = await chrome.scripting.executeScript({
              target: { tabId, frameIds: [0] },
              world: "ISOLATED",
              func: () => globalThis.__tabManagementYanks || [],
            });
            return result?.result?.length ? result.result : false;
          }, first.id),
        "yy 未调用原有复制入口",
        15000,
      );
      assert(yanks.length === 1 && yanks[0] === alpha.url(), "yy 应复制当前来源网址一次");
    } finally {
      await worker.evaluate(async (tabId) => {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: "ISOLATED",
          func: () => {
            if (typeof HUD !== "undefined" && globalThis.__tabManagementOriginalYank) {
              HUD.copyToClipboard = globalThis.__tabManagementOriginalYank;
            }
            delete globalThis.__tabManagementOriginalYank;
            delete globalThis.__tabManagementYanks;
          },
        });
      }, first.id);
    }
  });

  await stage("A6 五语、深浅主题、窄窗及无障碍语义", async () => {
    const options = await makePage(`${base}/pages/mouse_options.html#general`);
    await options.waitForSelector("#language", { timeout: 20000 });
    await options.waitForSelector("button[data-section='general']", { timeout: 20000 });
    const labels = {
      en: "Preview",
      zh_CN: "预览",
      zh_TW: "預覽",
      ja: "プレビュー",
      es: "Vista previa",
    };
    for (const locale of ["en", "zh_CN", "zh_TW", "ja", "es"]) {
      console.log(`A6 检查语言：${locale}`);
      await options.bringToFront();
      await clickReal(options, options, "button[data-section='general']");
      await options.select("#language", locale);
      const theme = locale === "zh_CN" || locale === "ja" ? "cobalt" : "sage-mist";
      await options.select("#general-theme", theme);
      if (await options.$eval("#save-settings", (node) => !node.disabled)) {
        await clickReal(options, options, "#save-settings");
        await options.waitForFunction(() =>
          document.querySelector("#save-settings")?.disabled &&
          document.querySelector("#save-status")?.textContent.trim() ===
            BrowserToolboxI18n.message("saved"), { timeout: 30000 });
      }
      await alpha.bringToFront();
      const before = new Set(browser.targets());
      await worker.evaluate(
        ({ url, windowId }) => chrome.tabs.create({ url, windowId, active: false }),
        { url: `${base}/pages/action.html`, windowId: first.windowId },
      );
      const actionTarget = await browser.waitForTarget(
        (item) =>
          !before.has(item) && item.type() === "page" &&
          item.url() === `${base}/pages/action.html`,
        { timeout: 15000 },
      );
      const action = await actionTarget.page();
      managed.push(action);
      await observe(action);
      await action.waitForFunction(
        (language) =>
          globalThis.BrowserToolboxI18n?.locale() === language &&
          document.querySelector("#browser-toolbox-universal") &&
          document.readyState === "complete",
        // 扩展页先以后台标签打开；后台页面不保证持续触发动画帧。
        { timeout: 20000, polling: 50 },
        locale,
      ).catch(async (error) => {
        const detail = await action.evaluate(() => ({
          readyState: document.readyState,
          locale: globalThis.BrowserToolboxI18n?.locale(),
          universal: Boolean(document.querySelector("#browser-toolbox-universal")),
          preview: document.querySelector("#browser-toolbox-preview-link")?.textContent.trim(),
        })).catch(() => null);
        throw new Error(`${locale} 弹窗语言或初始化未就绪：${JSON.stringify(detail)}`, {
          cause: error,
        });
      });
      await action.waitForFunction(
        (text) =>
          document.querySelector("#browser-toolbox-preview-link")?.textContent.trim() === text,
        { timeout: 15000 },
        labels[locale],
      );
      await action.bringToFront();
      for (const scheme of ["light", "dark"]) {
        await action.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
        for (const width of [316, 383, 400]) {
          for (const height of [450, 700]) {
            await action.setViewport({ width, height, deviceScaleFactor: 1 });
            await action.waitForFunction((value) => innerWidth === value, { timeout: 5000 }, width);
            await action.evaluate(() => new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve))
            ));
            const layout = await action.evaluate(() => {
              const html = document.documentElement, body = document.body;
              const controls = [
                "#browser-toolbox-copy-page",
                "#browser-toolbox-preview-link",
                "#browser-toolbox-open-tab-management",
                "#browser-toolbox-open-full-text-search",
                "#browser-toolbox-settings-link",
              ];
              return {
                overflow: html.scrollWidth > html.clientWidth + 1 ||
                  body.scrollWidth > body.clientWidth + 1,
                dimensions: {
                  innerWidth,
                  htmlClient: html.clientWidth,
                  htmlScroll: html.scrollWidth,
                  bodyClient: body.clientWidth,
                  bodyScroll: body.scrollWidth,
                },
                controls: controls.every((selector) => Boolean(document.querySelector(selector))),
                formats: [...document.querySelectorAll("[data-link-format]")].map((node) =>
                  node.dataset.linkFormat
                ),
              };
            });
            if (artifactDir && (layout.overflow || !layout.controls ||
              layout.formats.join(",") !== "url,title,markdown")) {
              await action.screenshot({
                path: join(artifactDir, `layout-${locale}-${scheme}-${width}-${height}.png`),
              });
            }
            assert(
              !layout.overflow && layout.controls &&
                layout.formats.join(",") === "url,title,markdown",
              `${locale}/${scheme}/${width}×${height} 弹窗结构或横向布局不符：${JSON.stringify(layout)}`,
            );
          }
        }
      }
      await action.setViewport({ width: 400, height: 700, deviceScaleFactor: 1 });
      const actionId = await action.evaluate(async () => (await chrome.tabs.getCurrent())?.id);
      assert(Number.isInteger(actionId), `${locale} 的测试弹窗标签无法识别`);
      await worker.evaluate((id) => chrome.tabs.setZoom(id, 2), actionId);
      await action.waitForFunction(() => innerWidth === 200, { timeout: 10000 });
      const zoomOverflow = await action.evaluate(() =>
        document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ||
        document.body.scrollWidth > document.body.clientWidth + 1
      );
      assert(!zoomOverflow, `${locale} 的 200% 缩放出现横向溢出`);
      await worker.evaluate((id) => chrome.tabs.setZoom(id, 1), actionId);
      const cdp = await action.createCDPSession();
      try {
        const tree = await cdp.send("Accessibility.getFullAXTree");
        const names = tree.nodes.filter((node) => !node.ignored && node.role?.value === "button")
          .map((node) => node.name?.value || "");
        assert(names.filter(Boolean).length >= 5, `${locale} 弹窗缺少具名按钮的无障碍语义`);
      } finally {
        await cdp.detach();
      }
      await closeAppearancePage(action);
      const localized = await listPage(true);
      try {
        const appearance = await localized.evaluate(() => ({
          locale: BrowserToolboxI18n.locale(),
          titleMatches: document.title === BrowserToolboxI18n.message("tabManageTitle") &&
            document.querySelector("h1")?.textContent === document.title,
          theme: document.documentElement.dataset.btTheme,
        }));
        assert(
          appearance.locale === locale && appearance.titleMatches && appearance.theme === theme,
          `${locale}/${theme} 管理页首次加载未应用已保存的语言与主题`,
        );
        await checkToolbar(localized, locale);
        await checkSelectedHeader(localized, first.id, locale);
      } finally {
        await closeAppearancePage(localized);
      }
    }
    await closeAppearancePage(options);
    console.log("边界：测量的是无头扩展页和无障碍树，不等于原生弹窗视觉验收或屏幕阅读器实测。");
  });

  await stage("A5 恰好 20 页预览与 21 页拒绝转稿及全文搜索", async () => {
    await list.bringToFront();
    await clickReal(list, list, "#clear-selection");
    const ids = [];
    for (let index = 0; index < 21; index++) {
      const item = await worker.evaluate(({ origin, index, windowId }) =>
        chrome.tabs.create({
          url: `${origin}/page?batch=1&n=${index + 10}`,
          windowId,
          active: false,
        }), { origin, index, windowId: first.windowId });
      ids.push(item.id);
    }
    await waitFor(
      () =>
        worker.evaluate(async (ids) => {
          const tabs = await Promise.all(ids.map((id) => chrome.tabs.get(id)));
          return tabs.every((tab) => tab.status === "complete" && tab.title.startsWith("批量页面"));
        }, ids),
      "21 个合成页面未加载完成",
      30000,
    );
    await setQuery(list, "批量页面");
    await list.waitForFunction(
      (ids) => ids.every((id) => document.querySelector(`#tabs input[data-tab-id="${id}"]`)),
      { timeout: 20000 },
      ids,
    );
    const displayed = await list.$$eval(
      "#tabs input[data-tab-id]",
      (nodes) => nodes.map((node) => Number(node.dataset.tabId)),
    );
    assert(
      displayed.length === 21 && ids.every((id) => displayed.includes(id)),
      "21 页筛选范围不准确",
    );
    const checkLastRowMenu = async () => {
      const row = `#tabs .tab-row[data-tab-id="${displayed.at(-1)}"]`;
      const summary = `${row} details > summary`;
      await list.$eval(summary, (node) => {
        node.scrollIntoView({ block: "end" });
        node.focus({ preventScroll: true });
      });
      await list.keyboard.press("Enter");
      await list.waitForFunction((selector) => {
        const buttons = document.querySelectorAll(`${selector} details[open] button`);
        return buttons.length === 3 && [...buttons].every((button) => {
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          return !button.disabled && button.contains(hit);
        });
      }, { timeout: 5000 }, row);
      await list.keyboard.press("Tab");
      await list.keyboard.press("Escape");
      assert(await list.$eval(summary, (node) => document.activeElement === node && !node.parentElement.open),
        "列表底部的菜单关闭后焦点须返回本行入口");
    };
    await list.setViewport({ width: 1440, height: 700 });
    await checkLastRowMenu();
    const scrollTarget = `#tabs input[data-tab-id="${displayed[10]}"]`;
    await list.$eval(scrollTarget, (node) => node.scrollIntoView({ block: "center" }));
    await list.hover(scrollTarget);
    await list.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    ));
    const beforeSelection = await list.$eval(scrollTarget, (node) => ({
      scroll: document.querySelector(".tab-list-main").scrollTop,
      pageScroll: scrollY,
      left: node.getBoundingClientRect().left,
    }));
    assert(beforeSelection.scroll > 0, "桌面滚动验证必须先离开列表顶部");
    if (artifactDir) await list.screenshot({ path: join(artifactDir, "desktop-before-selection.png") });
    await select(list, displayed[10]);
    const afterSelection = await list.$eval(scrollTarget, (node) => ({
      scroll: document.querySelector(".tab-list-main").scrollTop,
      pageScroll: scrollY,
      left: node.getBoundingClientRect().left,
      focused: document.activeElement === node,
      checked: node.checked,
    }));
    if (artifactDir) await list.screenshot({ path: join(artifactDir, "desktop-after-selection.png") });
    assert(Math.abs(afterSelection.scroll - beforeSelection.scroll) < 1 &&
      Math.abs(afterSelection.pageScroll - beforeSelection.pageScroll) < 1 &&
      Math.abs(afterSelection.left - beforeSelection.left) < 1 && afterSelection.focused &&
      afterSelection.checked && JSON.stringify(await selectedIds(list)) === JSON.stringify([displayed[10]]),
    `打开已选清单时须保持滚动、复选框起点、焦点和选择：${JSON.stringify({ beforeSelection, afterSelection })}`);
    console.log(`桌面选择前后：${JSON.stringify({ beforeSelection, afterSelection })}`);
    await select(list, displayed[11]);
    assert(JSON.stringify(await selectedIds(list)) === JSON.stringify([displayed[10], displayed[11]]),
      "滚动位置选择的两个真实标签必须按顺序进入清单");
    await clickReal(list, list, "#clear-selected-panel");
    await list.setViewport({ width: 600, height: 700 });
    await list.$eval(scrollTarget, (node) => node.scrollIntoView({ block: "center" }));
    await list.hover(scrollTarget);
    await list.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    ));
    const narrowBefore = await list.$eval(scrollTarget, (node) => ({
      scroll: document.querySelector(".tab-list-main").scrollTop,
      left: node.getBoundingClientRect().left,
    }));
    assert(narrowBefore.scroll > 0, "窄窗滚动验证必须先离开列表顶部");
    await select(list, displayed[10]);
    const narrowAfter = await list.$eval(scrollTarget, (node) => ({
      scroll: document.querySelector(".tab-list-main").scrollTop,
      left: node.getBoundingClientRect().left,
      focused: document.activeElement === node,
      checked: node.checked,
    }));
    assert(Math.abs(narrowAfter.scroll - narrowBefore.scroll) < 1 &&
      Math.abs(narrowAfter.left - narrowBefore.left) < 1 && narrowAfter.focused &&
      narrowAfter.checked && JSON.stringify(await selectedIds(list)) === JSON.stringify([displayed[10]]),
    `窄窗选择时须保持滚动、复选框起点、焦点和选择：${JSON.stringify({ narrowBefore, narrowAfter })}`);
    console.log(`窄窗选择前后：${JSON.stringify({ narrowBefore, narrowAfter })}`);
    assert(await list.evaluate(() =>
      document.querySelector("#toggle-selected")?.getAttribute("aria-expanded") === "false" &&
      document.querySelector("#selected-body")?.hidden &&
      getComputedStyle(document.querySelector("#clear-selected-panel")).display === "none"),
    "窄窗选中后应先收起清单和面板清除按钮");
    await checkLastRowMenu();
    await clickReal(list, list, "#toggle-selected");
    const narrowExpanded = await list.evaluate((id) => {
      const body = document.querySelector("#selected-body");
      const rows = document.querySelectorAll("#selected-tabs > li");
      const row = rows[0], rect = row?.getBoundingClientRect();
      return {
        expanded: document.querySelector("#toggle-selected")?.getAttribute("aria-expanded"),
        focused: document.activeElement?.id === "toggle-selected",
        bodyVisible: body && !body.hidden && getComputedStyle(body).display !== "none",
        count: rows.length,
        id: Number(row?.querySelector("button[data-remove-tab-id]")?.dataset.removeTabId),
        title: row?.querySelector(".selected-copy > strong")?.textContent,
        expectedTitle: document.querySelector(`#tabs button[data-action="activate"][data-tab-id="${id}"]`)?.textContent,
        rowVisible: Boolean(rect && rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight),
      };
    }, displayed[10]);
    assert(narrowExpanded.expanded === "true" && narrowExpanded.focused && narrowExpanded.bodyVisible &&
      narrowExpanded.count === 1 && narrowExpanded.id === displayed[10] && narrowExpanded.rowVisible &&
      Boolean(narrowExpanded.title) && narrowExpanded.title === narrowExpanded.expectedTitle,
    `窄窗展开后焦点与真实已选清单不符：${JSON.stringify(narrowExpanded)}`);
    await clickReal(list, list, "#clear-selected-panel");
    assert((await selectedIds(list)).length === 0 &&
      !await list.$eval(scrollTarget, (node) => node.checked), "清除后清单和对应标签都应取消选择");
    await list.setViewport({ width: 1440, height: 1100 });
    await clickReal(list, list, "#select-all");
    assert(
      JSON.stringify(await selectedIds(list)) === JSON.stringify(displayed),
      "全选顺序应与页面展示顺序一致",
    );
    await clickReal(list, list, `#selected-tabs button[data-remove-tab-id="${displayed[20]}"]`);
    const expectedTitles = await list.$$eval(
      "#selected-tabs > li .selected-copy > strong",
      (nodes) => nodes.map((node) => node.textContent),
    );
    await clickReal(list, list, "#convert-selected-tabs");
    await list.waitForFunction(() =>
      document.querySelector("#markdown-batch-dialog")?.open &&
      !document.querySelector("#markdown-batch-start")?.disabled &&
      document.querySelectorAll("#markdown-batch-preview > li").length === 20, { timeout: 30000 });
    const titlesInPreview = await list.$$eval(
      "#markdown-batch-preview > li",
      (nodes) => nodes.map((node) => node.textContent),
    );
    assert(
      titlesInPreview.length === 20 &&
        expectedTitles.length === 20 &&
        expectedTitles.every((title, index) => title.length > 0 && titlesInPreview[index].includes(title)),
      "20 页必须显示后台真实预览并按选择顺序完整列出",
    );
    await clickReal(list, list, "#markdown-batch-cancel");
    await select(list, displayed[20]);
    await clickReal(list, list, "#convert-selected-tabs");
    assert(
      await list.$eval("#tab-list-status", (node) =>
        node.textContent ===
          BrowserToolboxI18n.message("tabManageOverLimit").replaceAll("{count}", "1")),
      "21 页必须提示超出 1 页",
    );
    assert(
      (await selectedIds(list)).length === 21 &&
        !await list.$eval("#markdown-batch-dialog", (node) => node.open),
      "21 页不能截取前 20 项进行转稿",
    );
    assert(
      !await list.$eval("#search-selected-tabs", (node) => node.disabled),
      "21 页超出转稿限制不得禁用搜索",
    );
    const beforeSearch = new Set(browser.targets());
    await clickReal(list, list, "#search-selected-tabs");
    const searchTarget = await browser.waitForTarget(
      (item) =>
        !beforeSearch.has(item) && item.type() === "page" &&
        item.url() === `${base}/pages/tab_full_text_search.html`,
      { timeout: 25000 },
    );
    const search = await searchTarget.page();
    managed.push(search);
    await observe(search);
    await search.waitForFunction(
      () => document.querySelector("#search-scope")?.value === "selected",
      { timeout: 20000 },
    );
    await search.bringToFront();
    await clickReal(search, search, "#search-query");
    await search.keyboard.type("MANAGEMENTSEARCHTOKEN");
    const searchId = await search.evaluate(async () => (await chrome.tabs.getCurrent())?.id);
    const previousGeneration = await worker.evaluate(
      (id) => globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(id)?.generation ?? 0,
      searchId,
    );
    await clickReal(search, search, "#search-submit");
    await waitFor(
      () =>
        worker.evaluate(
          ({ id, previous }) =>
            (globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(id)?.generation ?? 0) >
              previous,
          { id: searchId, previous: previousGeneration },
        ),
      "21 页搜索没有启动新一代任务",
      20000,
    );
    await search.waitForFunction(() =>
      ["complete", "partial", "stopped"].includes(
        document.querySelector("#search-results")?.dataset.state,
      ), { timeout: 45000 });
    const paths = await search.$$eval(
      "#matched-pages .result-page .page-url",
      (nodes) => nodes.map((node) => new URL(node.textContent).searchParams.get("n")),
    );
    assert(
      paths.length === 21 && new Set(paths).size === 21 &&
        Array.from({ length: 21 }, (_, index) => String(index + 10)).every((value) =>
          paths.includes(value)
        ),
      "21 个选中页面应全部参与真实全文搜索，不能重复或遗漏",
    );
    await search.close();
    await list.bringToFront();
    await clickReal(list, list, "#clear-selection");
    await setQuery(list, "");
    await Promise.all(
      ids.map((id) => worker.evaluate((tabId) => chrome.tabs.remove(tabId).catch(() => {}), id)),
    );
  });

  await stage("A3 命令面板管理入口与复制命令", async () => {
    async function runCommand(query, command) {
      await alpha.bringToFront();
      await waitForSourceReady(worker, alpha, ":", "BrowserToolbox.openCommandCenter", {
        label: "标签管理合成来源",
      });
      await alpha.keyboard.press(":");
      const panel = await alpha.waitForFrame(
        (frame) => frame.url() === `${base}/pages/command_panel_page.html`,
        { timeout: 15000 },
      );
      await panel.waitForFunction(() => document.activeElement?.id === "command-center-search", {
        timeout: 15000,
      });
      await alpha.keyboard.type(query);
      await panel.waitForFunction(
        (name) =>
          document.querySelector('[aria-selected="true"]')?.dataset.entryId === `command:${name}`,
        { timeout: 15000 },
        command,
      );
      await alpha.keyboard.press("Enter");
    }
    const before = new Set(browser.targets());
    await runCommand("tabs", "BrowserToolbox.showTabList");
    const target = await browser.waitForTarget(
      (item) =>
        !before.has(item) && item.type() === "page" &&
        item.url() === `${base}/pages/tab_list.html`,
      { timeout: 15000 },
    );
    const fromCommand = await target.page();
    managed.push(fromCommand);
    await observe(fromCommand);
    await fromCommand.waitForSelector(
      `#tabs button[data-action="activate"][data-tab-id="${first.id}"]`,
      { timeout: 15000 },
    );
    assert(
      new URL(fromCommand.url()).search === "" && new URL(fromCommand.url()).hash === "",
      "管理命令应保留精确来源路径",
    );
    await fromCommand.close();
    await worker.evaluate(() => {
      const share = globalThis.BrowserToolboxLinkShare;
      globalThis.__testOriginalShare = share.open;
      globalThis.__testCommandShare = [];
      share.open = (input) => {
        globalThis.__testCommandShare.push({
          id: input.tab?.id,
          item: input.item,
          isPage: input.isPage,
        });
        return Promise.resolve({ ok: true });
      };
    });
    try {
      await runCommand("cpy", "BrowserToolbox.copyPageLink");
      await waitFor(
        () => worker.evaluate(() => globalThis.__testCommandShare?.length === 1),
        "复制命令未调用后台入口",
        15000,
      );
      const entry = await worker.evaluate(() => globalThis.__testCommandShare[0]);
      assert(
        entry.id === first.id && entry.isPage && entry.item.url === alpha.url(),
        "复制命令没有绑定触发它的来源页面",
      );
    } finally {
      await worker.evaluate(() => {
        globalThis.BrowserToolboxLinkShare.open = globalThis.__testOriginalShare;
        delete globalThis.__testOriginalShare;
        delete globalThis.__testCommandShare;
      });
    }
  });

  await stage("A6 管理页窄窗底栏展开与已选操作", async () => {
    await list.bringToFront();
    await select(list, second.id);
    await select(list, first.id);
    const before = await selectedIds(list);
    assert(before.length >= 2, "窄窗场景须先有多页选择");
    await list.setViewport({ width: 600, height: 700 });
    await list.waitForFunction(() => innerWidth === 600 &&
      document.querySelector("#selected-panel")?.dataset.collapsed === "true" &&
      document.querySelector("#toggle-selected")?.getAttribute("aria-expanded") === "false" &&
      document.querySelector("#selected-body")?.hidden, { timeout: 10000, polling: 50 });
    assert(JSON.stringify(await selectedIds(list)) === JSON.stringify(before), "窄窗收起时应保留选择顺序");
    await clickReal(list, list, "#toggle-selected");
    const expanded = await list.evaluate(() => {
      const body = document.querySelector("#selected-body");
      const selectors = ["#selected-tabs", "#copy-tab-links", "#preview-tab-links",
        "#search-selected-tabs", "#convert-selected-tabs"];
      return {
        expanded: document.querySelector("#toggle-selected")?.getAttribute("aria-expanded"),
        bodyVisible: body && !body.hidden && getComputedStyle(body).display !== "none",
        controls: Object.fromEntries(selectors.map((selector) => {
          const node = document.querySelector(selector), box = node?.getBoundingClientRect();
          return [selector, Boolean(node && box && box.width > 0 && box.height > 0 &&
            box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight)];
        })),
      };
    });
    assert(expanded.expanded === "true" && expanded.bodyVisible &&
      Object.values(expanded.controls).every(Boolean) &&
      JSON.stringify(await selectedIds(list)) === JSON.stringify(before),
    `窄窗展开后已选清单或操作不可见：${JSON.stringify(expanded)}`);
    console.log(`窄窗展开：${JSON.stringify(expanded)}，已选 ${before.length} 项`);
    if (artifactDir) await list.screenshot({ path: join(artifactDir, "management-narrow-expanded.png") });
    await clickReal(list, list, "#toggle-selected");
    assert(await list.$eval("#selected-body", (node) => node.hidden) &&
      JSON.stringify(await selectedIds(list)) === JSON.stringify(before),
    "窄窗重新收起不得清空选择");
    assert(await list.$eval("#show-selected", (node) => getComputedStyle(node).display === "none"),
      "窄窗只能使用底栏的查看清单入口");
    if (artifactDir) await list.screenshot({ path: join(artifactDir, "management-narrow-collapsed.png") });
    await clickReal(list, list, "#toggle-selected");
    assert(await list.$eval("#toggle-selected", (node) => node.getAttribute("aria-expanded")) === "true" &&
      JSON.stringify(await selectedIds(list)) === JSON.stringify(before),
    "窄窗底栏入口应能重新展开清单并保持选择顺序");
    await list.setViewport({ width: 1440, height: 1100 });
    await clickReal(list, list, "#toggle-selected");
    assert(await list.$eval("#selected-body", (node) => node.hidden) &&
      JSON.stringify(await selectedIds(list)) === JSON.stringify(before),
    "宽窗收起不得清空选择");
    await clickReal(list, list, "#show-selected");
    assert(await list.$eval("#toggle-selected", (node) => node.getAttribute("aria-expanded")) === "true" &&
      JSON.stringify(await selectedIds(list)) === JSON.stringify(before),
    "宽窗上方入口应能重新展开清单并保持选择顺序");
  });

  assert(blocked.length === 0, `测试页面发现 ${blocked.length} 次非本机网络请求`);
  console.log("A 阶段专项全部自动化阶段完成；原生菜单、屏幕阅读器和其他浏览器仍须单独验收。");
} finally {
  await started?.close();
  await server.shutdown();
}
