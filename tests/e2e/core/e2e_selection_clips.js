#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 仅在独立无头 CFT 运行。真实 Markdown 下载限本次临时目录，始终禁用系统剪贴板。
import { join } from "@std/path";
import { waitForContentTheme } from "../helpers/selection_handoff_theme.js";
import { attachFirstLoadMonitor } from "../helpers/smart_selection_first_load.js";
import {
  assert,
  bounded,
  clickReal,
  keyStroke,
  startIsolatedBrowser,
  waitFor,
  waitForSourceReady,
} from "../helpers/tab_full_text_test_helpers.js";

const query = "ClipFind829";
const note = "*ClipNote624* <b>";
const sensitive = "Bearer ClipPrivateOnly932578";
const markers = [
  "ClipAlpha514",
  "ClipBeta729",
  "ClipNote624",
  "ClipPrivateOnly932578",
  query,
  "ClipTail182",
  "ClipSkip397",
].map((word) => word.toLowerCase());
const left = { title: "合成资料甲", path: "/one", text: "ClipAlpha514 第一份资料" };
const right = { title: "合成资料乙", path: "/two", text: "ClipBeta729 第二份资料" };
// 命中段落刻意长于摘要，第二段同样命中但不勾选。不能把摘要或整页当成用户选中的段落。
const passage = {
  ...left,
  text: `${query} ${"这里是需要完整保留的合成段落。".repeat(24)} ClipTail182`,
};
const fixtures = new Map([left, right].map((item) => [
  item.path,
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${item.title}</title>
  <style>body{font:20px/1.7 monospace;margin:60px;max-width:880px}</style>
  <main><p id="sample">${item.text}</p>${
    item === left
      ? `<p>${passage.text}</p><p>${query} ClipSkip397</p>`
      : `<p id="sensitive">${sensitive}</p>`
  }</main></html>`,
]));
const blocked = [];
let sourcesSealed = false;
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  const { pathname, search } = new URL(request.url);
  if (
    sourcesSealed || request.method !== "GET" || search ||
    pathname !== "/favicon.ico" && !fixtures.has(pathname)
  ) {
    blocked.push(true);
    return new Response(null, { status: 403 });
  }
  if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
  return new Response(fixtures.get(pathname), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Permissions-Policy": "clipboard-read=(), clipboard-write=()",
    },
  });
});
const origin = `http://127.0.0.1:${server.addr.port}`;
const quote = (item) => `> ${item.text}\n>\n> — [${item.title}](${origin}${item.path})`;
const annotated = { ...left, note };
const annotatedMarkdown = quote(left) + "\n\n\\*ClipNote624\\* &lt;b&gt;";
const divider = "\n\n---\n\n";
const mergedMarkdown = quote(right) + "\n>\n" + quote(passage) + divider + annotatedMarkdown;
const downloadName = "browser-toolbox-excerpts.md";
const download = { allowed: false, id: null, state: null };
const action = (name) => `[data-action="${name}"]`;
const polling = { polling: 50, timeout: 15000 };
let run, browser, worker, base, network, windowId, first, second, result, draft, downloadClient;

async function stage(name, task) {
  try {
    await bounded(task(), 60000, "阶段超时");
    network.checkErrors();
    assert(!blocked.length, "发生未授权请求、下载、剪贴板操作或日志泄漏");
    console.log(`通过 ${name}`);
  } catch (error) {
    console.error(`失败 ${name}`);
    // 浏览器报错可能带完整导航地址或一次性令牌，不能直接交给外层报告。
    const message = [error?.message, error?.stack, error?.cause].join("\n");
    if (
      /(?:https?|chrome-extension):\/\/|[a-f0-9]{32}/i.test(message) ||
      markers.some((key) => message.toLowerCase().includes(key))
    ) {
      throw new Error(`${name}失败，已省略含测试数据的浏览器错误`);
    }
    throw error;
  }
}

// 浮窗和结果页都在扩展文档中，网页上的权限策略不能代替这些文档自己的剪贴板守卫。
function blockClipboard() {
  const deny = () => {
    console.error("CLIPCHECK_CLIPBOARD_DENIED");
    throw new DOMException("测试禁止访问剪贴板", "NotAllowedError");
  };
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { read: deny, write: deny, readText: deny, writeText: deny },
  });
  const exec = document.execCommand.bind(document);
  document.execCommand = (command, ...args) =>
    /^(copy|cut|paste)$/i.test(command) ? deny() : exec(command, ...args);
}

function inspectConsole(text) {
  if (
    text.includes("CLIPCHECK_CLIPBOARD_DENIED") ||
    markers.some((key) => text.toLowerCase().includes(key))
  ) {
    blocked.push(true);
  }
}

async function watchTraffic(session) {
  // 新的 CDP 会话还能收到该目标在接管前的日志，避免漏掉工作台接收令牌时的输出。
  session.on("Runtime.consoleAPICalled", ({ args }) => inspectConsole(JSON.stringify(args)));
  session.on("Network.requestWillBeSent", ({ request }) => {
    const text = JSON.stringify([request.url, request.headers, request.postData]).toLowerCase();
    if (markers.some((key) => text.includes(key))) blocked.push(true);
  });
  await session.send("Runtime.enable");
  await session.send("Network.enable");
}

async function setup() {
  const service = await browser.waitForTarget(
    (target) =>
      target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js"),
    { timeout: 15000 },
  );
  worker = await service.worker();
  base = `chrome-extension://${new URL(service.url()).hostname}`;
  downloadClient = await browser.target().createCDPSession();
  downloadClient.on("Browser.downloadWillBegin", ({ guid, url, suggestedFilename }) => {
    if (
      !download.allowed || download.id || suggestedFilename !== downloadName ||
      !url.startsWith("blob:" + base + "/")
    ) blocked.push(true);
    else download.id = guid;
  });
  downloadClient.on("Browser.downloadProgress", ({ guid, state }) => {
    if (guid === download.id) download.state = state;
  });
  await downloadClient.send("Browser.setDownloadBehavior", {
    behavior: "deny",
    eventsEnabled: true,
  });
  const serviceNetwork = await service.createCDPSession();
  serviceNetwork.on("Network.requestWillBeSent", ({ request }) => {
    if (/^https?:/.test(request.url)) blocked.push(true);
  });
  // 独立后台目标不会把 console 转发给页面，直接检查 CDP 的参数，绝不转印原始日志。
  await watchTraffic(serviceNetwork);
  await serviceNetwork.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
  network = await attachFirstLoadMonitor(browser, {
    origin,
    extensionBase: base,
    blocked,
    serviceNetwork,
  });
  await worker.evaluate(async (markers) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const current = await writer.read(), toolbox = structuredClone(current.toolboxSource.value);
    toolbox.general.language = "zh_CN";
    await writer.commit({ toolbox, baseline: { toolbox: current.toolboxSource.value } });
    // 只留下布尔值和次数，捕获短暂写入又删除的泄漏，包括真正的双侧令牌签发与消费。
    const audit = globalThis.__clipAudit = { scans: 0, issued: 0, removed: 0, leaked: false };
    // 被动计数，不读取、保存或代答令牌。后续还须验证工作台实际激活及双侧内容。
    audit.diffReceipts = 0;
    chrome.runtime.onMessage.addListener((request, sender) => {
      if (request?.handler === "browserToolbox.ackToolInput" && sender.frameId === 0 &&
        sender.url?.split("?")[0] === chrome.runtime.getURL("pages/tools/index.html") &&
        new URL(sender.url).searchParams.get("tool") === "text.diff") audit.diffReceipts++;
    });
    const inspect = (value) => {
      const text = JSON.stringify(value).toLowerCase();
      if (markers.some((key) => text.includes(key))) audit.leaked = true;
    };
    chrome.storage.onChanged.addListener((changes, area) => {
      inspect(changes);
      for (const [key, { oldValue, newValue }] of Object.entries(changes)) {
        if (!key.startsWith("browserToolboxToolInput:")) continue;
        if (
          area !== "session" ||
          [oldValue, newValue].some((value) =>
            value && (value.toolId !== "text.diff" || value.input !== "" ||
              value.source !== "selection" || value.smartSelection !== true)
          )
        ) audit.leaked = true;
        if (!oldValue && newValue) audit.issued++;
        if (oldValue && !newValue) audit.removed++;
      }
    });
    chrome.tabs.onCreated.addListener((tab) => inspect([tab.url, tab.pendingUrl]));
    chrome.tabs.onUpdated.addListener((_id, change) => inspect([change.url, change.title]));
    const execute = chrome.scripting.executeScript;
    chrome.scripting.executeScript = function (details, ...args) {
      if (details.files?.includes("content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js")) {
        audit.scans++;
      }
      return execute.call(this, details, ...args);
    };
    chrome.search.query = () => {
      audit.leaked = true;
      throw new Error("测试禁止外部搜索");
    };
  }, markers);
}

async function verifyPrivacy(page) {
  const safe = await worker.evaluate(async (markers) => {
    const audit = globalThis.__clipAudit;
    const [local, sync, session, tabs, history] = await Promise.all([
      chrome.storage.local.get(null),
      chrome.storage.sync.get(null),
      chrome.storage.session.get(null),
      chrome.tabs.query({}),
      chrome.history.search({ text: "", startTime: 0, maxResults: 1000 }),
    ]);
    const values = JSON.stringify([local, sync, session, tabs, history]).toLowerCase();
    return audit.issued === 1 && audit.removed === 1 && !audit.leaked &&
      !Object.keys(session).some((key) => key.startsWith("browserToolboxToolInput:")) &&
      !markers.some((key) => values.includes(key));
  }, markers);
  assert(safe, "双侧交接令牌不符合约定，或正文、查询、备注进入存储、地址、历史或外部搜索");
  assert(
    await page.evaluate((keys) => {
      const stored = JSON.stringify([localStorage, sessionStorage]).toLowerCase();
      return !keys.some((key) => stored.includes(key));
    }, markers),
    "扩展页的本地或会话存储残留了测试正文",
  );
}

async function openSource(item) {
  const page = await browser.newPage();
  await network.observe(page.target());
  page.on("console", (message) => inspectConsole(message.text()));
  await page.evaluateOnNewDocument(blockClipboard);
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  await page.goto(origin + item.path, { waitUntil: "load", timeout: 15000 });
  await waitForContentTheme(page);
  return page;
}

async function activeDestination(path, previous = new Set(), { manualDraft = false } = {}) {
  const target = await browser.waitForTarget(
    (item) =>
      !previous.has(item) && item.type() === "page" && item.url().split("?")[0] === base + path,
    { timeout: 20000 },
  );
  const page = await network.observe(target);
  await watchTraffic(await target.createCDPSession());
  await page.evaluateOnNewDocument(blockClipboard);
  if (manualDraft) {
    // 经空白中转页打开的手工稿可能保留地址栏焦点。先验证浏览器已激活原窗内的新页，
    // 再点真实编辑器，确认页面能够接收键盘输入。此处不主动切换标签或窗口。
    await page.waitForFunction(async (expectedWindow) => {
      const tab = await chrome.tabs.getCurrent();
      return !document.hidden && tab.active && !tab.incognito && tab.windowId === expectedWindow &&
        (await chrome.windows.get(tab.windowId)).focused && document.body.dataset.toolReady === "true";
    }, polling, windowId);
    await clickReal(page, page, ".tool-workbench.is-markdown-manual #markdown-source");
    await page.waitForFunction(() => document.activeElement?.id === "markdown-source", polling);
  }
  try {
    await page.waitForFunction(() => document.hasFocus() && !document.hidden, polling);
  } catch (error) {
    // 仅报告测试页的非敏感状态，避免把网址、令牌或正文写到测试记录。
    const state = await page.evaluate(async () => {
      const tab = await chrome.tabs.getCurrent();
      return {
        focus: document.hasFocus(),
        visibility: document.visibilityState,
        active: tab.active,
        windowFocused: (await chrome.windows.get(tab.windowId)).focused,
        ready: document.body.dataset.toolReady,
        toolId: document.body.dataset.toolId || null,
        manual: !!document.querySelector(".tool-workbench.is-markdown-manual"),
        valuePresent: !!document.querySelector("#markdown-source")?.value,
        hasLeft: Boolean(document.querySelector("#tool-input")?.value),
        hasRight: Boolean(document.querySelector("#tool-input-right")?.value),
        statusState: document.querySelector("#tool-status")?.dataset.state || null,
        hasInputTokenParam: new URL(location.href).searchParams.has("inputToken"),
      };
    }).catch(() => null);
    // 安全查询后台回执计数，仅用于定位对比页未聚焦原因。
    const diffReceipts = await worker.evaluate(() => globalThis.__clipAudit?.diffReceipts ?? null)
      .catch(() => null);
    throw new Error(`目的页等待焦点超时 ${JSON.stringify({ ...state, diffReceipts })}`, { cause: error });
  }
  await page.evaluate(blockClipboard);
  assert(
    await page.evaluate(async (id) => {
      const tab = await chrome.tabs.getCurrent();
      return tab.active && !tab.incognito && tab.windowId === id;
    }, windowId),
    "目的页未在原普通窗口激活",
  );
  return page;
}

async function selectionMenu(page, item, hasOriginal = false, privateText = false) {
  await waitForSourceReady(worker, page);
  const rect = await page.$eval(privateText ? "#sensitive" : "#sample", (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    return { x: box.left + 1, end: box.right - 1, y: box.top + box.height / 2 };
  });
  // Range 只测量坐标，实际选区必须由浏览器拖选产生。
  await page.mouse.move(rect.x, rect.y);
  await page.mouse.down();
  await page.mouse.move(rect.end, rect.y, { steps: 10 });
  await page.mouse.up();
  assert(
    await page.evaluate(
      (text) => getSelection()?.toString() === text,
      privateText ? sensitive : item.text,
    ),
    "真实拖选未覆盖目标原文",
  );
  await keyStroke(page, ":");
  const panel = await page.waitForFrame(
    (frame) => frame.url() === base + "/pages/command_panel_page.html",
    { timeout: 15000 },
  );
  await panel.waitForFunction(
    () => document.activeElement?.id === "command-center-search",
    polling,
  );
  await page.keyboard.type("sel");
  await panel.waitForFunction(
    () =>
      document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
        "command:BrowserToolbox.openSmartSelection",
    polling,
  );
  await keyStroke(page, "Enter");
  const frame = await page.waitForFrame(
    (frame) => frame.url() === base + "/pages/smart_selection_page.html",
    { timeout: 15000 },
  );
  await frame.waitForSelector(action("copyOriginal"), { visible: true, timeout: 15000 });
  await frame.evaluate(blockClipboard);
  const checkActions = async (more) => {
    assert(
      await frame.evaluate(({ more, hasOriginal, privateText, other, own }) => {
        const has = (name) => !!document.querySelector(`[data-action="${name}"]`);
        const notice = document.querySelector(".stored-notice");
        if (!!notice !== (hasOriginal && !privateText)) return false;
        if (notice && (notice.textContent !== BrowserToolboxI18n.message("selectionStoredInWindow") ||
          !notice.getClientRects().length || !!notice.closest(".diff-actions") !== more)) return false;
        const text = document.body.textContent;
        if (text.includes(other)) return false;
        if (privateText) {
          return !text.includes(own) &&
            !["markOriginal", "compareOriginal", "clearOriginal", "addClip"].some(has);
        }
        if (!text.includes(own)) return false;
        if (!more) return has("compareOriginal") === hasOriginal && !has("clearOriginal");
        return has("markOriginal") === !hasOriginal && has("compareOriginal") === hasOriginal &&
          has("clearOriginal") === hasOriginal && has("addClip");
      }, {
        more,
        hasOriginal,
        privateText,
        other: (item === left ? right : left).text.split(" ")[0],
        own: privateText ? sensitive.split(" ")[1] : item.text,
      }),
      "原文状态、敏感选区入口或跨页正文隔离不符合预期",
    );
  };
  await checkActions(false);
  await clickReal(page, frame, action("more"));
  await frame.waitForSelector(action("viewOriginal"), { visible: true, timeout: 10000 });
  await checkActions(true);
  return frame;
}

async function finishSelection(page, frame, name) {
  await clickReal(page, frame, action(name));
  await waitFor(() => !page.frames().includes(frame), `划词动作 ${name} 后浮窗未释放`, 20000);
}

async function mark() {
  await finishSelection(first, await selectionMenu(first, left), "markOriginal");
}

async function compare() {
  const menu = await selectionMenu(second, right, true);
  assert(await worker.evaluate(() => __clipAudit.diffReceipts === 0), "对比前不能提前确认");
  // 在触发跳转前通过后台 tabs.onUpdated 捕获初始带令牌 URL，避免消费后 clearInputToken() 造成竞态。
  await worker.evaluate((prefix) => {
    const capture = { url: null, tabId: null, done: false };
    const listener = (tabId, change) => {
      if (capture.done || !change.url?.startsWith(prefix)) return;
      try {
        if (new URL(change.url).searchParams.has("inputToken")) {
          capture.url = change.url;
          capture.tabId = tabId;
          capture.done = true;
        }
      } catch (_) { /* 忽略非预期地址 */ }
    };
    chrome.tabs.onUpdated.addListener(listener);
    globalThis.__clipDiffCapture = {
      read: () => ({ url: capture.url, tabId: capture.tabId }),
      dispose: () => {
        chrome.tabs.onUpdated.removeListener(listener);
        delete globalThis.__clipDiffCapture;
      },
    };
  }, base + "/pages/tools/index.html?");
  let diff;
  let captured;
  try {
    await finishSelection(second, menu, "compareOriginal");
    diff = await activeDestination("/pages/tools/index.html");
    await network.waitForResource(diff.target());
    await diff.waitForFunction(
      ({ left, right }) =>
        document.body.dataset.toolReady === "true" &&
        document.querySelector("#tool-input")?.value === left &&
        document.querySelector("#tool-input-right")?.value === right &&
        document.querySelector("#diff-result-list .diff-remove code")?.textContent === left &&
        document.querySelector("#diff-result-list .diff-add code")?.textContent === right,
      polling,
      { left: left.text, right: right.text },
    );
    await waitFor(async () => {
      captured = await worker.evaluate(() => globalThis.__clipDiffCapture?.read());
      return Boolean(captured?.url);
    }, "未捕获对比工作台初始带令牌地址");
  } finally {
    await worker.evaluate(() => globalThis.__clipDiffCapture?.dispose()).catch(() => {});
  }
  const diffTabId = await diff.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  assert(captured.tabId === diffTabId, "捕获的初始令牌地址不属于对比工作台标签");
  const initialUrl = captured.url;
  const url = new URL(initialUrl);
  assert(
    initialUrl.split(/[?#]/)[0] === base + "/pages/tools/index.html" &&
      url.searchParams.size === 3 && !url.hash && url.searchParams.get("tool") === "text.diff" &&
      url.searchParams.get("source") === "selection" &&
      /^[a-f0-9]{32}$/.test(url.searchParams.get("inputToken")),
    "对比初始地址应只携带工具、来源和 32 位十六进制令牌",
  );
  const clean = new URL(initialUrl);
  clean.searchParams.delete("inputToken");
  // toolReady 后地址栏必须已剥离 inputToken。
  await waitFor(
    () => diff.url() === clean.href,
    "对比工作台消费令牌后未移除地址栏中的 inputToken",
    5000,
  );
  assert(!new URL(diff.url()).searchParams.has("inputToken"), "对比工作台地址栏仍残留 inputToken");
  await verifyPrivacy(diff);
  assert(await worker.evaluate(() => __clipAudit.diffReceipts === 1), "对比工作台须实际确认一次接收");
  // 重放已消费的带令牌地址，不能再恢复任一侧的原文或再次确认。
  await diff.goto(initialUrl, { waitUntil: "load", timeout: 15000 });
  await diff.waitForFunction(() =>
    document.body.dataset.toolReady === "true" &&
    document.querySelector('#tool-status[data-state="error"]')?.textContent ===
      globalThis.BrowserToolboxI18n.message("toolTokenInvalid"), polling);
  assert(await worker.evaluate(() => __clipAudit.diffReceipts === 1), "失效令牌不能再次确认");
  assert(
    await diff.evaluate(() =>
      document.querySelector("#tool-input")?.value === "" &&
      document.querySelector("#tool-input-right")?.value === "" &&
      !document.querySelector("#diff-result-list code")
    ),
    "重放已消费令牌后恢复了对比原文",
  );
  await diff.close();
}

async function expectGroups(...groups) {
  const expected = groups.map((group) =>
    [group].flat().map((item) => ({
      text: item.text,
      title: item.title,
      url: origin + item.path,
      note: item.note || "",
    }))
  );
  await waitFor(() =>
    result.evaluate((expected) => {
      const panel = document.querySelector("#selection-clips");
      const rows = [...panel.querySelectorAll(".clip-group")];
      if (panel.hasAttribute("aria-busy") || rows.length !== expected.length) return false;
      if (!rows.length) return panel.hidden && !panel.querySelector(".clip-note, blockquote");
      if (
        panel.hidden || !panel.open || panel.inert ||
        !panel.querySelector("#clips-summary").textContent.includes(String(rows.length))
      ) return false;
      return rows.every((row, index) => {
        const parts = [...row.querySelectorAll(".clip-piece")];
        const control = (name) => row.querySelector(`button[data-action="${name}"]`);
        const last = index === rows.length - 1;
        return control("up")?.disabled === (index === 0) && control("down")?.disabled === last &&
          control("merge")?.disabled === last && !!control("split") === (parts.length > 1) &&
          control("delete")?.disabled === false && parts.length === expected[index].length &&
          parts.every((part, position) => {
            const item = expected[index][position], field = part.querySelector(".clip-note");
            return part.querySelector("blockquote")?.textContent === item.text &&
              part.querySelector(".page-title")?.textContent === item.title &&
              part.querySelector(".page-url")?.textContent === item.url &&
              field?.value === item.note && field.getAttribute("aria-label")?.includes(item.title);
          });
      });
    }, expected), "摘录分组、顺序、正文、出处、备注或操作边界不符");
}

const click = (selector) => clickReal(result, result, selector);
async function edit(row, name, ...expected) {
  await click(`#clips-list > .clip-group:nth-child(${row}) ${action(name)}`);
  if (name === "delete") {
    assert(
      await result.$eval("#clip-delete-dialog", (dialog) => !dialog.open),
      "无备注单条摘录不应要求确认删除",
    );
  }
  await expectEdit(name, ...expected);
}

async function expectEdit(name, ...expected) {
  await expectGroups(...expected);
  if (name === "delete") {
    assert(
      await result.evaluate(
        (empty) =>
          empty
            ? document.activeElement?.id === "search-query"
            : document.activeElement?.matches(".clip-piece blockquote"),
        !expected.length,
      ),
      "删除后焦点未转移到保留的正文或搜索框",
    );
  }
}

async function deleteProtectedGroup(group) {
  const remove = `#clips-list > .clip-group:first-child ${action("delete")}`;
  const requestDelete = async () => {
    await click(remove);
    await result.waitForSelector("#clip-delete-dialog[open]", { visible: true, timeout: 15000 });
    assert(
      await result.$$eval(".clip-piece", (parts) => parts.length) === [group].flat().length,
      "确认删除前已移除摘录",
    );
  };
  await requestDelete();
  await click("#cancel-clip-delete");
  await result.waitForFunction(() => !document.querySelector("#clip-delete-dialog").open, polling);
  await expectGroups(group);
  await requestDelete();
  await click("#confirm-clip-delete");
  await result.waitForFunction(() => !document.querySelector("#clip-delete-dialog").open, polling);
  await expectEdit("delete");
}

async function addFromSource(page, item, viaQuote = false) {
  const menu = await selectionMenu(page, item);
  if (viaQuote) {
    await clickReal(page, menu, action("quote"));
    await menu.waitForSelector(action("confirmCopy"), { visible: true, timeout: 10000 });
    assert(
      await menu.$eval(
        ".preview.full",
        (node, expected) => node.textContent === expected,
        quote(item),
      ),
      "带出处预览与实际选区不一致",
    );
  }
  await finishSelection(page, menu, "addClip");
  const path = "/pages/tab_full_text_search.html";
  if (!result) result = await activeDestination(path);
  await result.waitForFunction(() => document.hasFocus() && !document.hidden, polling);
  assert(
    result.url() === base + path &&
      browser.targets().filter((target) =>
          target.type() === "page" && target.url().startsWith(base + path)
        ).length === 1,
    "加入摘录时未复用唯一的同窗结果页，或向地址附加了数据",
  );
}

async function addSelections() {
  await addFromSource(first, left);
  await expectGroups(left);
  await click(".clip-note");
  await result.keyboard.type(note);
  await expectGroups(annotated);
  await addFromSource(second, right, true);
  await expectGroups(annotated, right);
  assert(
    await result.evaluate(() =>
      document.body.dataset.sessionState === "idle" && !document.querySelector(".result-block") &&
      document.querySelector("#search-query").value === "" &&
      document.querySelector("#search-scope").value === "current" &&
      document.querySelector("#handoff-offer").hidden
    ) &&
      await worker.evaluate(() => globalThis.__clipAudit.scans === 0),
    "仅收集摘录时意外填入查询、提示交接或扫描网页",
  );
}

async function expectPreview(expected, collection) {
  await click(collection ? "#preview-clips" : "#preview-excerpts");
  await result.waitForFunction(() =>
    document.querySelector("#extract-dialog")?.open &&
    document.querySelector("#extract-content")?.value &&
    !document.querySelector('[data-action="open-draft"]').disabled, polling);
  assert(
    await result.evaluate(({ expected, collection }) => {
      const add = document.querySelector('[data-action="add-clips"]');
      return document.querySelector("#extract-content").value === expected &&
        !document.querySelector("#extract-failures").childElementCount &&
        add.hidden === collection && add.disabled === collection;
    }, { expected, collection }),
    "预览内容、顺序、转义或加入入口不符合预期",
  );
}

async function dismissPreview() {
  await keyStroke(result, "Escape");
  await result.waitForFunction(() =>
    !document.querySelector("#extract-dialog").open &&
    document.querySelector("#extract-content").value === "", polling);
}

async function addFromSearch() {
  await click("#search-query");
  await result.keyboard.type(query);
  await click("#search-submit");
  // 受限标签可能令窗口总状态为部分完成，合成来源本身必须完整扫描且两个段落均可勾选。
  await result.waitForFunction(
    () =>
      ["complete", "partial"].includes(document.body.dataset.sessionState) &&
      document.querySelectorAll("#matched-pages .result-block").length === 2,
    { ...polling, timeout: 30000 },
  );
  const check = '#matched-pages [data-role="select-block"]';
  assert(
    await result.evaluate(({ check, url, query }) => {
      const [match, skipped] = document.querySelectorAll("#matched-pages .snippet");
      const rows = document.querySelectorAll("#matched-pages .result-page");
      return rows.length === 1 && rows[0].dataset.status === "complete" &&
        rows[0].querySelector(".page-url").textContent === url &&
        match.querySelector("mark")?.textContent === query &&
        !match.textContent.includes("ClipTail182") && skipped.textContent.includes("ClipSkip397") &&
        document.querySelectorAll(check).length === 2 &&
        !document.querySelector(check + ":checked");
    }, { check, url: origin + left.path, query }),
    "没有形成可区分摘要、完整段落和未选段的真实命中",
  );
  await click(check);
  const selected = await result.$eval(check, (node) => node.checked && node.dataset.blockId);
  assert(selected, "真实勾选未生效");
  await expectPreview(quote(passage), false);
  await click(action("add-clips"));
  await expectGroups(annotated, right, passage);
  assert(
    await result.evaluate(({ check, selected, query }) => {
      const checked = document.querySelectorAll(check + ":checked");
      return !document.querySelector("#extract-dialog").open &&
        document.querySelector("#extract-content").value === "" &&
        document.querySelector("#search-query").value === query &&
        document.querySelector("#search-scope").value === "current" &&
        document.querySelectorAll(check).length === 2 && checked.length === 1 &&
        checked[0].dataset.blockId === selected;
    }, { check, selected, query }),
    "加入摘录后改变了搜索、勾选或残留了旧预览",
  );
  assert(await worker.evaluate(() => globalThis.__clipAudit.scans > 0), "没有实际注入全文扫描器");
  // 清除搜索结果只结束搜索代次，主动收集的段落仍须可整理。
  await click("#clear-results");
  await result.waitForFunction(() =>
    document.body.dataset.sessionState === "idle" &&
    !document.querySelector(".result-block"), polling);
  await expectGroups(annotated, right, passage);
}

async function organize() {
  await result.setViewport({ width: 360, height: 800, deviceScaleFactor: 1 });
  await edit(1, "down", right, annotated, passage);
  await edit(3, "up", right, passage, annotated);
  await edit(1, "merge", [right, passage], annotated);
  const text = "#clips-list > .clip-group:first-child .clip-piece + .clip-piece blockquote";
  const toggle = text + " + button.clip-toggle";
  const checkFold = async (collapsed) => {
    assert(
      await result.$eval(text, (quote, collapsed, expected) => {
        const list = document.querySelector("#clips-list"), button = quote.nextElementSibling;
        const lines = document.createRange();
        lines.selectNodeContents(quote);
        const clipped = lines.getBoundingClientRect().bottom > quote.getBoundingClientRect().bottom + 1;
        return quote.textContent === expected && quote.classList.contains("is-collapsed") === collapsed &&
          button?.matches("button.clip-toggle") &&
          button.getAttribute("aria-expanded") === String(!collapsed) &&
          !["auto", "scroll"].includes(getComputedStyle(quote).overflowY) &&
          quote.clientHeight > 0 && clipped === collapsed &&
          list.scrollHeight > list.clientHeight && ["auto", "scroll"].includes(getComputedStyle(list).overflowY);
      }, collapsed, passage.text),
      collapsed ? "长摘录未折叠或列表滚动异常" : "展开后正文不完整或仍有独立滚动",
    );
  };
  await checkFold(true);
  await click(toggle);
  await checkFold(false);
  await click(toggle);
  await checkFold(true);
  assert(
    await result.evaluate(() => {
      const root = document.documentElement, list = document.querySelector("#clips-list");
      return root.scrollWidth <= root.clientWidth && list.scrollWidth <= list.clientWidth &&
        !!root.getAttribute("data-bt-theme");
    }),
    "窄屏摘录发生横向溢出或缺失主题",
  );
  await expectPreview(mergedMarkdown, true);
  await verifyPrivacy(result);
}

async function checkExportStatus(key, preview) {
  await result.waitForFunction(
    ({ key, preview }) =>
      document.querySelector("#extract-dialog").open &&
      document.querySelector("#extract-content").value === preview &&
      document.querySelector("#extract-status").textContent ===
        globalThis.BrowserToolboxI18n.message(key) &&
      !document.querySelector('[data-action="open-draft"]').disabled &&
      !document.querySelector('[data-action="download-extract"]').disabled,
    polling,
    { key, preview },
  );
}

async function saveCollection() {
  // 从此刻起只允许使用摘录快照。手工稿渲染出处链接时也不能重新访问合成来源页。
  sourcesSealed = true;
  const preview = await result.$eval("#extract-content", (field) => field.value);
  assert(preview === mergedMarkdown, "保存前的摘录预览与已整理分组不符");
  // 临时目录属于本次独立配置，即使中途退出也由 run.close 再清理一次。
  const directory = await Deno.makeTempDir({ dir: run.userDataDir, prefix: "clips-download-" });
  try {
    await downloadClient.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: directory,
      eventsEnabled: true,
    });
    download.allowed = true;
    try {
      await click(action("download-extract"));
      await waitFor(() => {
        assert(!blocked.length && download.state !== "canceled", "下载被取消或出现意外请求或下载");
        return download.id && download.state === "completed";
      }, "没有收到本地 Markdown 下载完成事件");
    } finally {
      download.allowed = false;
      await downloadClient.send("Browser.setDownloadBehavior", {
        behavior: "deny",
        eventsEnabled: true,
      });
    }
    await checkExportStatus("tabFullTextDownloadStarted", preview);
    const entries = [];
    for await (const item of Deno.readDir(directory)) entries.push(item);
    assert(
      entries.length === 1 && entries[0].isFile && entries[0].name === downloadName,
      "隔离目录应只包含一次真实保存的 Markdown 文件",
    );
    const file = join(directory, downloadName);
    assert(
      (await Deno.stat(file)).size === new TextEncoder().encode(preview).length &&
        await Deno.readTextFile(file) === preview,
      "回读的 Markdown 与预览不一致，或 UTF-8 字节数变化",
    );
    await verifyPrivacy(result);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function openCollectionDraft() {
  const preview = await result.$eval("#extract-content", (field) => field.value);
  assert(preview === mergedMarkdown, "转入手工稿前预览的顺序、出处或备注已改变");
  const previous = new Set(browser.targets());
  await click(action("open-draft"));
  draft = await activeDestination("/pages/tools/index.html", previous, { manualDraft: true });
  await network.waitForResource(draft.target());
  assert(
    draft.url() === base + "/pages/tools/index.html?tool=page.markdown&source=fullTextDraft" &&
      browser.targets().filter((target) => target.type() === "page" && !previous.has(target))
          .length === 1,
    "应只新开一个手工稿工作台，地址不得附带原文或令牌",
  );
  await draft.waitForFunction(
    (expected) => {
      const input = document.querySelector(".tool-workbench.is-markdown-manual #markdown-source");
      return document.body.dataset.toolReady === "true" && input && !input.hidden &&
        !input.readOnly && !input.disabled && input.getClientRects().length > 0 &&
        input.value === expected;
    },
    polling,
    preview,
  );
  // 工作台收到文本与来源收到确认是两个独立条件，二者都成立后才能继续整理。
  await checkExportStatus("tabFullTextDraftOpened", preview);
  const id = await draft.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  assert(
    await worker.evaluate((id) => {
      const handoff = globalThis.BrowserToolboxTabFullTextDraftInstance;
      return handoff.pending.size === 0 && !handoff.targets.has(id) &&
        !globalThis.BrowserToolboxMarkdownJobsInstance.jobs.has(id);
    }, id),
    "手工稿签收后仍保留交接或新建了网页采集任务",
  );
  await verifyPrivacy(draft);
  await result.bringToFront();
  await result.waitForFunction(() => document.hasFocus() && !document.hidden, polling);
  await expectGroups([right, passage], annotated);
}

async function clearCollection() {
  await dismissPreview();
  await edit(1, "split", right, passage, annotated);
  await expectPreview([quote(right), quote(passage), annotatedMarkdown].join(divider), true);
  await dismissPreview();
  await edit(2, "delete", right, annotated);
  await expectPreview(quote(right) + divider + annotatedMarkdown, true);
  await dismissPreview();
  await edit(1, "delete", annotated);
  await deleteProtectedGroup(annotated);
  assert(
    await result.evaluate(() =>
      !document.querySelector("#preview-clips").getClientRects().length &&
      !document.querySelector("#extract-content").value
    ),
    "删空后仍可见摘录预览或保留了正文",
  );
  const id = await result.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  assert(
    await worker.evaluate((id) => {
      const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
      return page?.alive && !page.clips?.groups.length && !page.clips?.preview;
    }, id),
    "逐组删空后后台仍保留摘录或预览",
  );
}

async function deleteMergedCollection() {
  // 两条均无备注，单独验证合并本身就需要确认。
  await addFromSource(first, left);
  await expectGroups(left);
  await addFromSource(second, right);
  await expectGroups(left, right);
  await edit(1, "merge", [left, right]);
  await deleteProtectedGroup([left, right]);
}

async function reloadWithPrompt(accept) {
  // 取消不会产生 load。只等刷新指令和真实弹窗回执，确认时另等新文档加载。
  const client = accept ? null : await result.target().createCDPSession();
  const prompt = Promise.withResolvers();
  const handle = async (dialog) => {
    if (dialog.type() !== "beforeunload") {
      await dialog.dismiss();
      throw new Error("刷新出现非离开提醒的对话框");
    }
    if (accept) await dialog.accept();
    else await dialog.dismiss();
  };
  const onDialog = (dialog) => handle(dialog).then(prompt.resolve, prompt.reject);
  result.once("dialog", onDialog);
  try {
    await bounded(
      Promise.all([
        prompt.promise,
        accept
          ? result.reload({ waitUntil: "load", timeout: 15000 })
          : client.send("Page.reload"),
      ]),
      15000,
      "未收到刷新离开提醒或处理回执",
    );
  } finally {
    result.off("dialog", onDialog);
    await client?.detach();
  }
}

async function expireCollection() {
  await addFromSource(first, left);
  await expectGroups(left);
  await click(".clip-note");
  await result.keyboard.type(note);
  await expectPreview(annotatedMarkdown, true);
  const id = await result.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  assert(
    await worker.evaluate((id) => {
      const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
      return page?.alive && page.clips?.groups.length === 1 && !!page.clips.preview;
    }, id),
    "刷新前未建立带预览的授权会话",
  );
  const original = await worker.evaluate((id) => {
    const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
    return {
      documentId: page.documentId,
      collection: page.clips.id,
      version: page.clips.version,
      preview: page.clips.preview.id,
    };
  }, id);
  await reloadWithPrompt(false);
  await expectGroups(annotated);
  assert(
    await result.evaluate((expected) =>
      document.querySelector("#extract-dialog").open &&
      document.querySelector("#extract-content").value === expected &&
      !document.querySelector('[data-action="open-draft"]').disabled, annotatedMarkdown) &&
      await worker.evaluate(({ id, original, expected }) => {
        const page = globalThis.BrowserToolboxTabFullTextSearchInstance.pages.get(id);
        return page?.alive && !!page.port && !!original.documentId &&
          page.documentId === original.documentId && page.clips?.id === original.collection &&
          page.clips.version === original.version && page.clips.groups.length === 1 &&
          page.clips.preview?.id === original.preview && page.clips.preview.markdown === expected;
      }, { id, original, expected: annotatedMarkdown }),
    "取消刷新后原授权会话、备注或预览未保留",
  );
  // 在预览打开时确认刷新，原端口和页面文档同时失效，不能只验证初始隐藏的空 DOM。
  await reloadWithPrompt(true);
  await result.waitForFunction(
    () => document.body.dataset.sessionState === "disconnected",
    polling,
  );
  await waitFor(
    () =>
      worker.evaluate(
        (id) => !globalThis.BrowserToolboxTabFullTextSearchInstance.pages.has(id),
        id,
      ),
    "结果页刷新后后台仍持有旧会话",
  );
  await expectGroups();
  assert(
    await result.evaluate((keys) => {
      const values = [...document.querySelectorAll("textarea,input")].map((field) => field.value);
      const text = [document.body.textContent, ...values].join("\n").toLowerCase();
      return !document.querySelector("#extract-dialog").open &&
        !document.querySelector("#extract-content").value &&
        !document.querySelector("#search-query").value &&
        document.querySelector("#search-submit").disabled &&
        !keys.some((key) => text.includes(key));
    }, markers),
    "刷新后恢复了选区、备注、查询或预览",
  );
  assert(
    await draft.$eval(
      "#markdown-source",
      (field, expected) => field.value === expected,
      mergedMarkdown,
    ),
    "清空摘录集或来源会话失效后，独立手工稿的顺序、出处或备注发生变化",
  );
  await verifyPrivacy(draft);
  await draft.close();
  await verifyPrivacy(result);
}

try {
  run = await startIsolatedBrowser(server.addr.port);
  browser = run.browser;
  await stage("隔离环境和两张本机来源页", async () => {
    await setup();
    first = await openSource(left);
    second = await openSource(right);
    windowId = await worker.evaluate(async (origin) => {
      const tabs = (await chrome.tabs.query({})).filter((tab) => tab.url.startsWith(origin + "/"));
      return tabs.length === 2 &&
          tabs.every((tab) => !tab.incognito && tab.windowId === tabs[0].windowId)
        ? tabs[0].windowId
        : null;
    }, origin);
    assert(Number.isInteger(windowId), "两张来源页必须在同一普通窗口");
  });
  await stage("标记、敏感选区隔离和手动清除原文", async () => {
    await mark();
    await finishSelection(second, await selectionMenu(second, right, true, true), "close");
    await finishSelection(second, await selectionMenu(second, right, true), "clearOriginal");
    await mark();
  });
  await stage("原页刷新失效、重新标记和跨页双侧对比", async () => {
    await first.reload({ waitUntil: "load", timeout: 15000 });
    await waitForContentTheme(first);
    await mark();
    await compare();
  });
  await stage("对比后无原文、更多和带出处预览分次收集", addSelections);
  await stage("全文命中复核、完整段落加入和搜索结果清理", addFromSearch);
  await stage("窄屏排序、合并和带备注预览", organize);
  await stage("实际保存 Markdown 并回读核对预览", saveCollection);
  await stage("新手工稿签收并保留排序、出处和备注", openCollectionDraft);
  await stage("拆分、预览、删除和逐组删空", clearCollection);
  await stage("无备注合并组取消删除和确认删除", deleteMergedCollection);
  await stage("结果页刷新失效、手工稿独立性和隐私复核", expireCollection);
} finally {
  try {
    if (run) await bounded(run.close(), 15000, "隔离浏览器或本次临时配置清理超时");
  } finally {
    await bounded(server.shutdown(), 5000, "本机合成页服务关闭超时");
  }
}
