#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 只使用合成网页、独立无头 profile 和本地网络，验证摘录与新手工稿的一次性交接。
import {
  assert,
  bounded,
  clickReal,
  startFixtureServer,
  startIsolatedBrowser,
  waitFor,
  waitForSourceReady,
} from "../helpers/tab_full_text_test_helpers.js";
import {
  prepareFreshSearchEntry,
  submitFreshSearchEntry,
  waitForPreparedSourceFocus,
} from "../helpers/tab_full_text_search_entry.js";
import * as path from "@std/path";

const fixture = await startFixtureServer();
const blocked = [];
const observed = new WeakMap();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let started, browser, extensionBase, worker;
let draftPhase = "启动独立浏览器";
let mainFailed = false;
const downloadDirectory = await Deno.makeTempDir({ prefix: "browser-toolbox-full-text-download-" });

async function observe(page) {
  if (!page) return;
  if (observed.has(page)) return await observed.get(page);
  const ready = (async () => {
    page.on("request", (request) => {
      const url = request.url();
      if (
        url.startsWith(`${fixture.origin}/`) || url.startsWith(`${extensionBase}/`) ||
        url === "about:blank" || url.startsWith("data:") || url.startsWith("blob:")
      ) void request.continue().catch(() => {});
      else {
        blocked.push(true);
        void request.abort().catch(() => {});
      }
    });
    await page.setRequestInterception(true);
  })();
  observed.set(page, ready);
  await ready;
}

async function openSearch(source) {
  draftPhase = "等待旧搜索会话注销";
  const identity = await prepareFreshSearchEntry(worker, source);
  draftPhase = "激活来源页和键盘运行时";
  await waitForSourceReady(worker, source, ":", "BrowserToolbox.openCommandCenter", {
    label: "摘录来源页",
  });
  await waitForPreparedSourceFocus(worker, source, identity);
  await source.keyboard.press(":");
  draftPhase = "打开命令面板";
  const panel = await source.waitForFrame(
    (item) => item.url() === `${extensionBase}/pages/command_panel_page.html`,
    { timeout: 12000 },
  );
  await panel.waitForSelector("#command-center-search", { visible: true });
  draftPhase = "等待命令面板输入焦点";
  await panel.waitForFunction(
    () => document.hasFocus() && document.activeElement?.id === "command-center-search",
    { timeout: 12000, polling: 50 },
  );
  await source.keyboard.type("ft");
  draftPhase = "等待真实输入和搜索命令选中";
  await panel.waitForFunction(
    () => {
      const input = document.querySelector("#command-center-search");
      return document.hasFocus() && document.activeElement === input && input?.value === "ft" &&
        document.querySelector('[aria-selected="true"]')?.dataset.entryId ===
          "command:BrowserToolbox.openTabFullTextSearch";
    },
    { timeout: 12000, polling: 50 },
  );
  draftPhase = "命令提交后等待新搜索结果页";
  const target = await submitFreshSearchEntry({
    browser,
    worker,
    source,
    panel,
    extensionBase,
    identity,
    term: "ft",
  });
  const page = await target.page();
  await observe(page);
  draftPhase = "等待搜索结果页初始化";
  try {
    await page.waitForFunction(
      () => {
        const submit = document.querySelector("#search-submit");
        return Boolean(submit && !submit.disabled);
      },
      { timeout: 15000, polling: 50 },
    );
  } catch (error) {
    const ui = await bounded(
      page.evaluate(() => ({
        state: document.body.dataset.sessionState,
        scopeSet: Boolean(document.querySelector("#search-scope")?.value),
        disabled: document.querySelector("#search-submit")?.disabled,
        hasMessage: Boolean(document.querySelector("#search-message")?.textContent),
      })),
      2000,
      "结果页诊断超时",
    ).catch(() => null);
    const background = await bounded(
      worker.evaluate(async () => {
        const tab = (await chrome.tabs.query({})).find((item) =>
          item.url === chrome.runtime.getURL("pages/tab_full_text_search.html")
        );
        const page = globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(tab?.id);
        return {
          registered: Boolean(page),
          alive: Boolean(page?.alive),
          bound: Number.isInteger(page?.sourceWindowId),
          port: Boolean(page?.port),
          document: Boolean(page?.documentId),
        };
      }),
      2000,
      "后台诊断超时",
    ).catch(() => null);
    throw new Error(`结果页未就绪：${JSON.stringify({ ui, background })}`, { cause: error });
  }
  return page;
}

// Puppeteer 的 waitForSelector({ visible: true }) 只靠 requestAnimationFrame 重新检查。
// 慢 CI 上新标签若未被持续渲染，rAF 不会触发，元素早已挂载也会空等到超时。
// 这里用间隔轮询检查真实就绪条件：工具页完成挂载、编辑框未隐藏且有布局盒。
async function waitForDraftReady(page, timeout = 15000) {
  await page.bringToFront();
  try {
    await page.waitForFunction(() => {
      const input = document.querySelector("#markdown-source");
      return document.body.dataset.toolReady === "true" && input && !input.hidden &&
        input.getClientRects().length > 0;
    }, { polling: 50, timeout });
  } catch (error) {
    const diagnostics = await page.evaluate(() => {
      const input = document.querySelector("#markdown-source");
      const rect = input?.getBoundingClientRect();
      return {
        toolReady: document.body.dataset.toolReady || null,
        inputPresent: Boolean(input),
        inputHidden: input?.hidden ?? null,
        rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        visibility: document.visibilityState,
        readyState: document.readyState,
      };
    }).catch(() => null);
    throw new Error(`草稿工作台未就绪：${JSON.stringify(diagnostics)}`, { cause: error });
  }
}

async function openDraft(search) {
  const phase = draftPhase;
  const previous = new Set(browser.targets());
  draftPhase = `${phase} · 真实点击新建手工稿`;
  await clickReal(search, search, '[data-action="open-draft"]');
  draftPhase = `${phase} · 等待新工作台目标`;
  const target = await browser.waitForTarget((item) => {
    if (previous.has(item) || item.type() !== "page") return false;
    try {
      const url = new URL(item.url());
      return `${url.protocol}//${url.host}` === extensionBase &&
        url.pathname === "/pages/tools/index.html" &&
        url.searchParams.get("tool") === "page.markdown" &&
        url.searchParams.get("source") === "fullTextDraft";
    } catch (_) {
      return false;
    }
  }, { timeout: 15000 }).catch(async (cause) => {
    // 只在原断言失败后采样，不输出标签身份、网址、会话标识或页面内容。
    const pages = browser.targets().filter((item) => !previous.has(item) && item.type() === "page");
    const diagnostics = {
      newPages: pages.length,
      blankPages: pages.filter((item) => item.url() === "about:blank").length,
      background: await bounded(
        worker.evaluate(async () => {
          const service = globalThis.BrowserToolboxTabFullTextDraftInstance;
          const tabs = await chrome.tabs.query({ active: true });
          return {
            pendingBlank: tabs.some((tab) =>
              tab.url === "" && tab.pendingUrl === "about:blank" && tab.status === "loading"
            ),
            committedBlank: tabs.some((tab) => tab.url === "about:blank" && !tab.pendingUrl),
            opening: [...(service?.pending || [])].some((entry) => entry.phase === "opening"),
            navigating: [...(service?.pending || [])].some((entry) => entry.phase === "navigating"),
            bound: Boolean(service?.targets.size),
          };
        }),
        2000,
        "后台状态诊断超时",
      ).catch(() => null),
    };
    throw new Error(`未发现新手工稿目标 ${JSON.stringify(diagnostics)}`, { cause });
  });
  draftPhase = `${phase} · 获取新目标页面`;
  const page = await target.page();
  draftPhase = `${phase} · 等待新工作台文档加载`;
  await page.waitForFunction(
    () => document.readyState !== "loading",
    { timeout: 15000, polling: 50 },
  );
  draftPhase = `${phase} · 启用工作台请求拦截`;
  await observe(page);
  draftPhase = `${phase} · 等待手工稿编辑器就绪`;
  await waitForDraftReady(page);
  draftPhase = phase;
  return page;
}

async function waitForDraftValue(page, expected) {
  try {
    await page.waitForFunction(
      (value) => document.querySelector("#markdown-source")?.value === value,
      { timeout: 15000, polling: 50 },
      expected,
    );
  } catch (error) {
    const diagnostics = await page.evaluate((expectedLength) => ({
      ready: document.body.dataset.toolReady || null,
      value: document.querySelector("#markdown-source")?.value?.length ?? null,
      expectedLength,
      state: document.body.dataset.sessionState || null,
    }), expected.length).catch(() => null);
    throw new Error(`草稿内容未就绪：${JSON.stringify(diagnostics)}`, { cause: error });
  }
}

async function pauseDelivery() {
  await worker.evaluate(() => {
    const service = globalThis.BrowserToolboxTabFullTextDraftInstance;
    if (!service || globalThis.__draftOriginalSourceCurrent) {
      throw new Error("TEST_HOOK_UNAVAILABLE");
    }
    const original = service.sourceCurrent;
    globalThis.__draftOriginalSourceCurrent = original;
    service.sourceCurrent = async function (entry) {
      if (entry.phase === "claiming" && !globalThis.__draftPauseUsed) {
        globalThis.__draftPauseUsed = true;
        await new Promise((resolve) => globalThis.__draftPauseRelease = resolve);
      }
      return await original.call(this, entry);
    };
  });
}

async function releaseDelivery() {
  await worker.evaluate(() => {
    globalThis.__draftPauseRelease?.();
    const service = globalThis.BrowserToolboxTabFullTextDraftInstance;
    if (service && globalThis.__draftOriginalSourceCurrent) {
      service.sourceCurrent = globalThis.__draftOriginalSourceCurrent;
    }
    delete globalThis.__draftOriginalSourceCurrent;
    delete globalThis.__draftPauseRelease;
    delete globalThis.__draftPauseUsed;
  });
}

try {
  started = await startIsolatedBrowser(fixture.port);
  browser = started.browser;
  const browserSession = await browser.target().createCDPSession();
  await browserSession.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloadDirectory,
    eventsEnabled: true,
  });
  const workerTarget = await browser.waitForTarget(
    (item) =>
      item.type() === "service_worker" && item.url().startsWith("chrome-extension://") &&
      item.url().endsWith("/background_scripts/main.js"),
    { timeout: 20000 },
  );
  const workerUrl = new URL(workerTarget.url());
  extensionBase = `${workerUrl.protocol}//${workerUrl.host}`;
  worker = await workerTarget.worker();
  await waitFor(
    () =>
      worker.evaluate(() =>
        typeof chrome !== "undefined" && typeof chrome.tabs?.query === "function" &&
        typeof chrome.scripting?.executeScript === "function"
      ),
    "后台扩展 API 未就绪",
  );
  const network = await workerTarget.createCDPSession();
  await network.send("Network.enable");
  await network.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
  network.on("Network.requestWillBeSent", ({ request }) => {
    if (/^https?:/.test(request.url)) blocked.push(true);
  });
  browser.on("targetcreated", async (target) => {
    if (target.type() !== "page") return;
    try {
      await observe(await target.page());
    } catch (_) { /* 页面可能已关闭。 */ }
  });
  draftPhase = "准备合成来源页";
  const source = await browser.newPage();
  await observe(source);
  const url = new URL(`${fixture.origin}/one.html`);
  url.searchParams.set("token", "synthetic-private-value");
  url.searchParams.set("chapter", "1");
  url.hash = "state=synthetic-private-value";
  await source.goto(url.href, { waitUntil: "load" });
  await source.evaluate(() => {
    document.title = `合成标题 ${location.href}`;
    const main = document.querySelector("main");
    main.replaceChildren();
    for (
      const value of [
        "MATCH_SYNTHETIC 第一段\n![图片](https://outside.invalid/image.png) <script>bad</script>",
        "MATCH_SYNTHETIC 第二段\n[伪链接](https://outside.invalid/target) `code`",
        `MATCH_SYNTHETIC ${"x".repeat(17 * 1024)}`,
        "UNSELECTED_SYNTHETIC",
      ]
    ) {
      const paragraph = document.createElement("p");
      paragraph.textContent = value;
      main.append(paragraph);
    }
  });
  const search = await openSearch(source);
  draftPhase = "提交摘录搜索";
  await search.focus("#search-query");
  await search.keyboard.type("MATCH_SYNTHETIC");
  await clickReal(search, search, "#search-submit");
  draftPhase = "等待搜索结果";
  try {
    await search.waitForFunction(
      () =>
        ["complete", "partial", "stopped", "disconnected"].includes(
          document.querySelector("#search-results")?.dataset.state,
        ),
      { timeout: 30000 },
    );
    if (await search.$$eval(".result-block", (items) => items.length) < 3) {
      throw new Error("匹配段数不足");
    }
  } catch (error) {
    const ui = await search.evaluate(() => ({
      state: document.querySelector("#search-results")?.dataset.state,
      blocks: document.querySelectorAll(".result-block").length,
      pages: document.querySelectorAll(".result-page").length,
      queryEntered: Boolean(document.querySelector("#search-query")?.value),
    }));
    const background = await worker.evaluate(async () => {
      const tab = (await chrome.tabs.query({})).find((item) =>
        item.url === chrome.runtime.getURL("pages/tab_full_text_search.html")
      );
      const page = globalThis.BrowserToolboxTabFullTextSearchInstance?.pages.get(tab?.id);
      return {
        alive: Boolean(page?.alive),
        session: Boolean(page?.session),
        rows: page?.session?.pages?.map((row) => ({
          status: row.status,
          reason: row.reason,
          blocks: row.blocks?.length,
        })),
      };
    });
    throw new Error(`搜索结果未就绪：${JSON.stringify({ ui, background })}`, { cause: error });
  }
  draftPhase = "选择结果并打开摘录预览";
  await clickReal(search, search, "#select-visible");
  await clickReal(search, search, "#preview-excerpts");
  await search.waitForFunction(() => {
    const dialog = document.querySelector("#extract-dialog");
    return dialog?.open && document.querySelector("#extract-content")?.value &&
      document.querySelector("#extract-failures")?.children.length > 0;
  }, { timeout: 20000 });
  const preview = await search.$eval("#extract-content", (input) => input.value);
  assert(
    preview.includes("MATCH\\_SYNTHETIC") && preview.includes("\\!\\[") &&
      preview.includes("&lt;script&gt;") && preview.includes("\\[伪链接\\]") &&
      !preview.includes("UNSELECTED_SYNTHETIC") && !preview.includes("synthetic-private-value"),
    "摘录未正确保留选中段、转义正文或清理来源",
  );
  assert(
    await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "部分超限时未经确认即可打开手工稿",
  );
  await clickReal(search, search, '[data-action="use-valid-only"]');
  await waitFor(
    async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "确认有效段落后仍不能打开手工稿",
  );
  console.log("通过：来源清理、正文转义和超限部分确认");

  draftPhase = "摘录复制与下载";
  await search.evaluate(() => {
    globalThis.__draftClipboard = { attempts: 0, values: [], reject: false };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async writeText(value) {
          const state = globalThis.__draftClipboard;
          state.attempts++;
          if (state.reject) throw new Error("synthetic clipboard refusal");
          state.values.push(value);
        },
      },
    });
  });
  await clickReal(search, search, '[data-action="copy-extract"]');
  await waitFor(
    () => search.evaluate(() => globalThis.__draftClipboard.attempts === 1),
    "模拟复制未完成",
  );
  assert(
    await search.evaluate(
      (expected) => globalThis.__draftClipboard.values[0] === expected,
      preview,
    ),
    "模拟剪贴板收到的摘录不一致",
  );
  await waitFor(
    async () => !await search.$eval('[data-action="copy-extract"]', (button) => button.disabled),
    "复制后控制未恢复",
  );
  await search.evaluate(() => globalThis.__draftClipboard.reject = true);
  await clickReal(search, search, '[data-action="copy-extract"]');
  await waitFor(
    () => search.evaluate(() => globalThis.__draftClipboard.attempts === 2),
    "拒绝复制路径未完成",
  );
  await waitFor(() =>
    search.evaluate(() => {
      const input = document.querySelector("#extract-content");
      return document.activeElement === input && input.selectionStart === 0 &&
        input.selectionEnd === input.value.length;
    }), "模拟剪贴板拒绝后未提供完整手工选择");
  await waitFor(
    async () =>
      !await search.$eval('[data-action="download-extract"]', (button) => button.disabled),
    "拒绝复制后导出控制未恢复",
  );
  await clickReal(search, search, '[data-action="download-extract"]');
  const downloaded = await waitFor(
    async () => {
      const files = [];
      for await (const entry of Deno.readDir(downloadDirectory)) {
        if (entry.isFile && entry.name.endsWith(".md")) files.push(entry.name);
      }
      return files.length === 1 ? files[0] : null;
    },
    "未在隔离目录收到 Markdown 下载",
    15000,
  );
  assert(
    await Deno.readTextFile(path.join(downloadDirectory, downloaded)) === preview,
    "本地下载内容与预览不一致",
  );
  console.log("通过：模拟复制成功和拒绝回退，隔离目录下载内容一致");

  draftPhase = "打开和编辑第一份手工稿";
  const first = await openDraft(search);
  await waitForDraftValue(first, preview);
  assert(
    await first.$eval(
      ".tool-workbench",
      (element) => element.classList.contains("is-markdown-manual"),
    ),
    "新工作台没有进入手工稿模式",
  );
  const deniedMarkdownPort = await first.evaluate(async () =>
    await new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: "BrowserToolbox.markdown.v1" });
      const timer = setTimeout(() => {
        port.disconnect();
        resolve(false);
      }, 3000);
      port.onMessage.addListener(() => {
        clearTimeout(timer);
        port.disconnect();
        resolve(false);
      });
      port.onDisconnect.addListener(() => {
        clearTimeout(timer);
        resolve(true);
      });
      try {
        port.postMessage({
          type: "HELLO",
          version: 1,
          instanceId: "00000000-0000-0000-0000-000000000000",
        });
      } catch (_) {
        clearTimeout(timer);
        resolve(true);
      }
    })
  );
  assert(deniedMarkdownPort, "手工稿错误继承了页面采集或附件端口");
  assert(
    await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return Boolean(tab && !globalThis.BrowserToolboxMarkdownJobsInstance?.jobs.has(tab.id));
    }),
    "手工稿错误创建了网页采集任务",
  );
  await clickReal(first, first, "#markdown-source");
  await first.keyboard.type("-edited");
  const edited = await first.$eval("#markdown-source", (input) => input.value);
  assert(edited !== preview && edited.includes("-edited"), "真实编辑未到达第一份手工稿");
  await search.bringToFront();
  await waitFor(
    async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "第一份手工稿接收后未确认",
  );
  draftPhase = "打开第二份手工稿";
  const second = await openDraft(search);
  await waitForDraftValue(second, preview);
  assert(
    await first.$eval("#markdown-source", (input, expected) => input.value === expected, edited),
    "第二份手工稿覆盖了第一份已编辑内容",
  );
  console.log("通过：两份独立工作台与真实编辑不覆盖");

  draftPhase = "发送前切回结果页";
  await search.bringToFront();
  await waitFor(
    async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "第二份手工稿接收后未确认",
  );
  await pauseDelivery();
  const cancelled = await openDraft(search);
  await waitFor(
    () => worker.evaluate(() => typeof globalThis.__draftPauseRelease === "function"),
    "切换测试未进入受控等待",
  );
  // 在签发正文前主动切回。此时只应取消交接，不应误报原文改变或丢掉摘录预览。
  await search.bringToFront();
  await waitFor(
    () => worker.evaluate(() => !globalThis.BrowserToolboxTabFullTextDraftInstance.pending.size),
    "用户切回结果页后仍在等待签发正文",
  );
  await releaseDelivery();
  await waitFor(
    () =>
      search.evaluate(() =>
        !document.querySelector('[data-action="open-draft"]').disabled ||
        !document.querySelector("#extract-content").value
      ),
    "用户切回后交接没有结束",
  );
  assert(
    await search.evaluate(
      (expected) =>
        document.querySelector("#extract-content").value === expected &&
        !document.querySelector('[data-action="open-draft"]').disabled,
      preview,
    ),
    "发送前切回结果页导致摘录预览丢失或按钮被锁定",
  );
  assert(
    await cancelled.$eval("#markdown-source", (input) => input.value === ""),
    "切回后仍向未确认的工作台写入了正文",
  );
  console.log("通过：发送前切回取消交接，保留摘录且未写入工作台");

  draftPhase = "手工稿交接时编辑冲突";
  await pauseDelivery();
  const conflict = await openDraft(search);
  await waitFor(
    () => worker.evaluate(() => typeof globalThis.__draftPauseRelease === "function"),
    "交接未进入受控等待",
  );
  assert(
    await conflict.$eval("#markdown-source", (input) => input.value === ""),
    "新工作台起始不是空稿",
  );
  await clickReal(conflict, conflict, "#markdown-source");
  await conflict.keyboard.type("manual-during-handoff");
  await releaseDelivery();
  // 确认是工作台明确拒绝覆盖。提前切回会触发另一条取消路径，无法证明编辑保护生效。
  await conflict.waitForFunction(
    () =>
      document.querySelector("#tool-status")?.textContent ===
        globalThis.BrowserToolboxI18n.message("tabFullTextDraftConflict"),
    { timeout: 15000, polling: 50 },
  );
  await search.bringToFront();
  await waitFor(
    async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "编辑冲突后未返回失败状态",
  );
  assert(
    await search.evaluate(() =>
      document.querySelector("#extract-status")?.textContent ===
        globalThis.BrowserToolboxI18n.message("tabFullTextDraftConflict")
    ),
    "搜索页没有收到工作台拒绝覆盖的明确结果",
  );
  assert(
    await conflict.$eval("#markdown-source", (input) => input.value === "manual-during-handoff"),
    "交接覆盖了用户正在编辑的内容",
  );
  assert(
    await search.$eval("#extract-content", (input, expected) => input.value === expected, preview),
    "编辑冲突后未保留摘录预览",
  );
  console.log("通过：交接中真实编辑使接收拒绝，保留已编辑内容和预览");

  for (const mode of ["reload", "close"]) {
    draftPhase = `接收前工作台${mode === "reload" ? "刷新" : "关闭"}`;
    await search.bringToFront();
    await waitFor(
      async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
      "中断前草稿按钮未恢复",
    );
    await pauseDelivery();
    const interrupted = await openDraft(search);
    await waitFor(
      () => worker.evaluate(() => typeof globalThis.__draftPauseRelease === "function"),
      "中断测试未进入受控等待",
    );
    if (mode === "reload") {
      await interrupted.reload({ waitUntil: "load" });
      await waitForDraftReady(interrupted);
      assert(
        await interrupted.$eval("#markdown-source", (input) => input.value === ""),
        "刷新后的新文档错误领取了旧稿",
      );
    } else await interrupted.close();
    await releaseDelivery();
    await search.bringToFront();
    await waitFor(
      async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
      "工作台中断后未返回失败状态",
    );
    assert(
      await search.$eval(
        "#extract-content",
        (input, expected) => input.value === expected,
        preview,
      ),
      "工作台中断后未保留摘录预览",
    );
  }
  console.log("通过：接收前刷新或关闭工作台不会错收或丢失预览");

  draftPhase = "手工稿交接真实过期";
  await search.bringToFront();
  await waitFor(
    async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "第二份手工稿接收后未确认",
  );
  await pauseDelivery();
  const expired = await openDraft(search);
  await waitFor(
    () => worker.evaluate(() => typeof globalThis.__draftPauseRelease === "function"),
    "过期测试未进入受控等待",
  );
  await waitFor(
    async () => await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "过期测试未进入等待状态",
  );
  const began = Date.now();
  await waitFor(
    async () => !await search.$eval('[data-action="open-draft"]', (button) => button.disabled),
    "过期交接未结束",
    38000,
  );
  assert(Date.now() - began >= 28000, "过期测试未等待实际超时");
  assert(
    await search.$eval("#extract-content", (input, expected) => input.value === expected, preview),
    "过期后未保留摘录预览",
  );
  await releaseDelivery();
  await sleep(300);
  assert(
    await expired.$eval("#markdown-source", (input) => input.value === ""),
    "过期后迟到的工作台领取了旧稿",
  );

  for (const action of ["copy-extract", "download-extract", "open-draft"]) {
    draftPhase = `来源变化后验证 ${action}`;
    await search.bringToFront();
    await clickReal(search, search, '[data-action="close-extract"]');
    const oldBlock = await search.$eval(".result-block", (element) => element.dataset.blockId);
    await source.evaluate(() => {
      document.querySelector("main p").textContent = "MATCH_SYNTHETIC safe paragraph";
    });
    await clickReal(search, search, "#search-submit");
    if (await search.$eval("#replace-dialog", (dialog) => dialog.open)) {
      await clickReal(search, search, '[data-action="confirm-replace"]');
    }
    await search.waitForFunction(
      (previous) => {
        const first = document.querySelector(".result-block");
        return first && first.dataset.blockId !== previous &&
          ["complete", "partial"].includes(
            document.querySelector("#search-results")?.dataset.state,
          );
      },
      { timeout: 30000 },
      oldBlock,
    );
    await clickReal(search, search, '.result-block [data-role="select-block"]');
    await clickReal(search, search, "#preview-excerpts");
    await waitFor(
      async () =>
        await search.$eval("#extract-content", (input) => Boolean(input.value)) &&
        !await search.$eval(`[data-action="${action}"]`, (button) => button.disabled),
      "新摘录预览未就绪",
    );
    const attempts = await search.evaluate(() => globalThis.__draftClipboard.attempts);
    const downloads = [];
    for await (const entry of Deno.readDir(downloadDirectory)) {
      if (entry.isFile) downloads.push(entry.name);
    }
    const targets = new Set(browser.targets().filter((item) => item.type() === "page"));
    await source.evaluate(() => document.querySelector("main p").append(" changed"));
    await clickReal(search, search, `[data-action="${action}"]`);
    await waitFor(
      () => search.$eval("#extract-content", (input) => input.value === ""),
      "变更后的旧摘录未被拒绝",
    );
    assert(
      await search.evaluate((count) => globalThis.__draftClipboard.attempts === count, attempts),
      "来源变化后仍执行了复制",
    );
    const afterDownloads = [];
    for await (const entry of Deno.readDir(downloadDirectory)) {
      if (entry.isFile) afterDownloads.push(entry.name);
    }
    assert(afterDownloads.length === downloads.length, "来源变化后仍执行了下载");
    assert(
      browser.targets().filter((item) => item.type() === "page" && !targets.has(item)).length === 0,
      "来源变化后仍打开了手工稿",
    );
  }
  console.log("通过：预览后来源变化，复制、下载和打开草稿均重新核验");
  assert(blocked.length === 0, "检测到外部网络请求");
  console.log("通过：真实过期后保留预览并拒绝迟到领取");
  console.log("全文搜索摘录与手工稿 E2E 全部通过。");
} catch (error) {
  mainFailed = true;
  throw new Error(`摘录手稿在“${draftPhase}”失败：${error.message}`, { cause: error });
} finally {
  let cleanupError;
  try {
    await started?.close();
  } catch (error) {
    cleanupError = error;
  }
  try {
    await fixture.close();
  } catch (error) {
    cleanupError ||= error;
  }
  await Deno.remove(downloadDirectory, { recursive: true }).catch(() => {});
  if (cleanupError) {
    if (!mainFailed) throw cleanupError;
    console.error(`清理阶段告警：${cleanupError.message}`);
  }
}
