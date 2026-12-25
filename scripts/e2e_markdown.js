#!/usr/bin/env -S deno run -A
// 真实扩展端到端：独立无头 profile、合成网页和被拦截的 HTTPS 资源。
import { startBrowser } from "./e2e_quick_tools.js";
import { Buffer } from "node:buffer";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
const PDF = new TextEncoder().encode("%PDF-1.4\nsynthetic attachment\n%%EOF\n");
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(test, message, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await test();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(message);
}
function fixture(name) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title></head><body>
    <nav>不要误认导航</nav><article><h1>${name}</h1>
    <p id="selection">范围外左 <a href="https://assets.example.com/manual.pdf">前半选中后半</a> 范围外右</p>
    <p>正文用于核对 Markdown 复制下载的一致性。</p>
    <pre><code class="language-js">  const value = "001";\n  value();\n</code></pre>
    <p><img alt="正常图片" src="https://assets.example.com/ok.png">
    <img alt="缺失图片" src="https://assets.example.com/missing.png"></p>
    <p><a href="https://assets.example.com/manual.pdf" download>手册 PDF</a></p>
    </article></body></html>`;
}
function interceptor(page, calls, origin, sourcePage = false) {
  page.on("request", (request) => {
    const url = request.url();
    if (
      url.startsWith(origin) || url.startsWith("chrome-extension:") || url.startsWith("blob:") ||
      url.startsWith("data:")
    ) {
      void request.continue().catch(() => {});
      return;
    }
    if (url.startsWith("https://assets.example.com/")) {
      calls.push({ url, headers: request.headers(), method: request.method(), sourcePage });
      if (url.endsWith("/ok.png")) {
        void request.respond({
          status: 200,
          contentType: "image/png",
          headers: { "access-control-allow-origin": "*", "cache-control": "no-store" },
          body: Buffer.from(PNG),
        }).catch(() => {});
      } else if (url.endsWith("/manual.pdf")) {
        void request.respond({
          status: 200,
          contentType: "application/pdf",
          headers: { "access-control-allow-origin": "*", "cache-control": "no-store" },
          body: Buffer.from(PDF),
        }).catch(() => {});
      } else {void request.respond({
          status: 404,
          contentType: "text/plain",
          headers: { "access-control-allow-origin": "*" },
          body: "missing",
        }).catch(() => {});}
      return;
    }
    calls.push({ url, unexpected: true, sourcePage });
    void request.abort().catch(() => {});
  });
  return page.setRequestInterception(true);
}
async function listFiles(directory) {
  const names = [];
  for await (const entry of Deno.readDir(directory)) if (entry.isFile) names.push(entry.name);
  return names;
}
async function downloaded(directory, before, suffix) {
  return await waitFor(async () => {
    const files = await listFiles(directory);
    return files.find((name) =>
      !before.includes(name) && name.toLowerCase().endsWith(suffix) && !name.endsWith(".crdownload")
    );
  }, `没有收到 ${suffix} 文件`);
}
async function readZip(path) {
  const script =
    `import base64,json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps({n:base64.b64encode(z.read(n)).decode('ascii') for n in z.namelist()}))`;
  const result = await new Deno.Command("python3", {
    args: ["-c", script, path],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(result.success, `独立 ZIP 读取失败：${new TextDecoder().decode(result.stderr)}`);
  return Object.fromEntries(
    Object.entries(JSON.parse(new TextDecoder().decode(result.stdout))).map((
      [name, data],
    ) => [name, Uint8Array.from(atob(data), (char) => char.charCodeAt(0))]),
  );
}
async function workbench(browser, id, before) {
  const target = await browser.waitForTarget(
    (entry) =>
      !before.has(entry) && entry.type() === "page" &&
      entry.url().startsWith(`chrome-extension://${id}/pages/tools/index.html?tool=page.markdown`),
    { timeout: 15000 },
  ).catch(() => {
    throw new Error(`未出现工作台：${browser.targets().map((item) => item.url()).join(" | ")}`);
  });
  const page = await target.page();
  await page.waitForSelector('body[data-tool-ready="true"]', { timeout: 15000 });
  await page.waitForFunction(
    () =>
      !document.querySelector("#markdown-copy")?.disabled &&
      Boolean(document.querySelector("#markdown-source")?.value),
    { timeout: 15000 },
  ).catch(async () => {
    const detail = await page.evaluate(() => ({
      text: document.body.innerText.slice(0, 3000),
      url: location.href,
      copy: document.querySelector("#markdown-copy")?.disabled,
    }));
    throw new Error(`工作台未生成：${JSON.stringify(detail)}`);
  });
  return page;
}
async function main() {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
    const name = new URL(request.url).pathname === "/two" ? "批量第二页" : "转换测试页";
    return new Response(fixture(name), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  });
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const downloadDir = await Deno.makeTempDir({ prefix: "markdown-download-test-" });
  let browser, chromeProcess, userDataDir;
  const calls = [];
  try {
    ({ browser, process: chromeProcess, userDataDir } = await startBrowser(server.addr.port, [
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ]));
    console.log("启动隔离浏览器，等待扩展后台。");
    const service = await browser.waitForTarget(
      (target) =>
        target.type() === "service_worker" && /\/background_scripts\/main\.js$/.test(target.url()),
      { timeout: 15000 },
    );
    const worker = await service.worker();
    const id = new URL(service.url()).hostname;
    const session = await browser.target().createCDPSession();
    await session.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloadDir,
    });
    for (const page of await browser.pages()) {
      if (page.url().includes("/pages/onboarding.html")) await page.close();
    }
    browser.on("targetcreated", async (target) => {
      if (target.type() === "page" && target.url().includes("/pages/onboarding.html")) {
        (await target.page())?.close().catch(() => {});
      }
    });
    const source = await browser.newPage();
    await interceptor(source, calls, origin, true);
    await source.goto(`${origin}/one`, { waitUntil: "load" });
    await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
      timeout: 15000,
    });
    const sourceId = await worker.evaluate(
      async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
      source.url(),
    );
    assert(Number.isInteger(sourceId), "来源标签未登记");
    console.log("来源网页已加载，打开命令面板。");
    const attachPromises = new WeakMap();
    const attachWorkbench = (target) => {
      if (target.type() !== "page") return;
      const pending = target.page().then((page) => page && interceptor(page, calls, origin)).catch(
        () => {},
      );
      attachPromises.set(target, pending);
    };
    browser.on("targetcreated", attachWorkbench);
    const beforeTargets = new Set(browser.targets());
    await source.bringToFront();
    await sleep(600);
    let panel;
    for (let attempt = 0; attempt < 3 && !panel; attempt++) {
      await source.bringToFront();
      await source.keyboard.press(":");
      panel = await source.waitForFrame(
        (frame) => frame.url() === `chrome-extension://${id}/pages/command_panel_page.html`,
        { timeout: 3000 },
      ).catch(() => null);
    }
    assert(panel, "无法打开命令面板");
    await panel.waitForFunction(
      () => document.hasFocus() && document.activeElement?.id === "command-center-search",
      { timeout: 10000 },
    );
    await source.keyboard.type("md");
    await panel.waitForSelector('[data-entry-id="tool:page.markdown"]', { timeout: 10000 });
    await panel.waitForFunction(
      () =>
        document.querySelector('[aria-selected="true"]')?.dataset.entryId === "tool:page.markdown",
      { timeout: 10000 },
    );
    await source.keyboard.press("Enter");
    console.log("命令面板已执行，等待工作台。");
    const workspace = await workbench(browser, id, beforeTargets).catch(async (error) => {
      const state = await panel.evaluate(() => ({
        status: document.querySelector("#command-center-status")?.textContent,
        prompt: document.querySelector("#command-center-prompt")?.textContent,
        search: document.querySelector("#command-center-search")?.value,
        selected: document.querySelector("[aria-selected=true]")?.dataset.entryId,
      })).catch(() => null);
      throw new Error(`${error.message}；面板 ${JSON.stringify(state)}`);
    });
    await attachPromises.get(workspace.target());
    const initialNetwork = await workspace.evaluate(() =>
      performance.getEntriesByType("resource").map((item) => item.name).filter((name) =>
        /^https?:/.test(name)
      )
    );
    assert(initialNetwork.length === 0, `工作台生成前意外请求：${JSON.stringify(initialNetwork)}`);
    console.log("工作台已生成源码。");
    const sourceText = await workspace.$eval("#markdown-source", (node) => node.value);
    assert(
      sourceText.includes("转换测试页") && sourceText.includes('  const value = "001";'),
      "命令入口的网页内容或代码不正确",
    );
    assert(
      sourceText.includes("![正常图片](https://assets.example.com/ok.png)"),
      "普通 MD 没有保留公网图片外链",
    );
    await workspace.evaluate(() => {
      globalThis.__testCopiedMarkdown = undefined;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (value) => {
            globalThis.__testCopiedMarkdown = value;
          },
        },
      });
      document.execCommand = () => false;
    });
    await workspace.click("#markdown-copy");
    await workspace.waitForFunction(() => typeof globalThis.__testCopiedMarkdown === "string");
    const copied = await workspace.evaluate(() => globalThis.__testCopiedMarkdown);
    assert(copied === sourceText, "复制按钮内容与工作台源码不同");
    const baselineRequests = calls.filter((call) => !call.sourcePage).length;
    const beforeMd = await listFiles(downloadDir);
    await workspace.click("#markdown-download");
    const md = await downloaded(downloadDir, beforeMd, ".md");
    const savedMd = await Deno.readTextFile(`${downloadDir}/${md}`);
    assert(
      savedMd.replace(/\r\n/g, "\n") === sourceText.replace(/\r\n/g, "\n") &&
        savedMd.replace(/\r\n/g, "\n") === copied.replace(/\r\n/g, "\n"),
      "下载的 MD 与工作台源码或复制内容不同",
    );
    assert(
      calls.filter((call) => !call.sourcePage).length === baselineRequests,
      "单个 MD 产生了附件网络请求",
    );
    await workspace.click("#markdown-archive");
    await workspace.waitForSelector(".markdown-archive");
    assert(
      calls.filter((call) => !call.sourcePage).length === baselineRequests,
      "展示附件清单时产生了请求",
    );
    const earlyNetwork = await workspace.evaluate(() =>
      performance.getEntriesByType("resource").map((item) => item.name).filter((name) =>
        /^https?:/.test(name)
      )
    );
    assert(earlyNetwork.length === 0, `确认之前产生了附件请求：${JSON.stringify(earlyNetwork)}`);
    const rows = await workspace.$$(".markdown-archive-item");
    assert(rows.length >= 3, `附件清单数量不对：${rows.length}`);
    for (const row of rows) {
      const checked = await row.$eval(
        'input[type="checkbox"]',
        (input) => ({ checked: input.checked, disabled: input.disabled }),
      );
      if (!checked.checked && !checked.disabled) {
        await row.$('input[type="checkbox"]').then((input) => input.click());
      }
    }
    const start = "#markdown-zip-start";
    await workspace.click(start);
    await workspace.waitForSelector("#markdown-zip-save:not([hidden])", { timeout: 20000 });
    const assetCalls = calls.filter((call) => !call.sourcePage);
    assert(
      assetCalls.some((call) => call.url.endsWith("/ok.png")) && assetCalls.some((call) =>
        call.url.endsWith("/missing.png")
      ) && assetCalls.some((call) => call.url.endsWith("/manual.pdf")),
      `确认后资源请求不完整：${JSON.stringify(assetCalls)}`,
    );
    assert(
      assetCalls.every((call) =>
        !call.unexpected && call.method === "GET" && !call.headers.cookie &&
        !call.headers.referer && !call.headers.authorization
      ),
      "附件请求越界或带有会话凭据",
    );
    const beforeRetry = assetCalls.length;
    await workspace.click("#markdown-zip-retry");
    await waitFor(async () =>
      calls.filter((call) => !call.sourcePage).length > beforeRetry &&
      await workspace.$eval("#markdown-zip-save", (node) => !node.hidden), "失败项重试未结束");
    const retryCalls = calls.filter((call) => !call.sourcePage).slice(beforeRetry);
    assert(
      retryCalls.length === 1 && retryCalls[0].url.endsWith("/missing.png"),
      `重试触及了成功项：${JSON.stringify(retryCalls)}`,
    );
    const beforeZip = await listFiles(downloadDir);
    await workspace.click("#markdown-zip-save");
    const zipName = await downloaded(downloadDir, beforeZip, ".zip");
    const files = await readZip(`${downloadDir}/${zipName}`);
    const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
    console.log("归档结果", JSON.stringify(manifest.assets));
    const saved = manifest.assets.filter((asset) => asset.state === "saved");
    assert(
      manifest.complete === false && saved.length >= 2 &&
        manifest.assets.some((asset) => asset.state === "missing"),
      `部分失败清单不正确：${JSON.stringify(manifest)}`,
    );
    assert(
      saved.some((asset) =>
        asset.mime === "image/png" &&
        btoa(String.fromCharCode(...files[asset.path])) === btoa(String.fromCharCode(...PNG))
      ),
      `离线图片字节不匹配：${JSON.stringify({ saved, files: Object.keys(files) })}`,
    );
    assert(
      saved.some((asset) =>
        asset.mime === "application/pdf" &&
        new TextDecoder().decode(files[asset.path]) === new TextDecoder().decode(PDF)
      ),
      "离线 PDF 字节不匹配",
    );
    const exportedText = new TextDecoder().decode(files[manifest.documents[0].path]);
    assert(
      saved.every((asset) => exportedText.includes(`./${asset.path}`)) &&
        !/!\[[^\]]*\]\(https:\/\/assets\.example\.com\/missing\.png/.test(exportedText),
      `ZIP 中资源重写或失败占位不正确：${exportedText}`,
    );
    console.log("命令入口、零请求 MD、显式下载、部分失败 ZIP 与独立解包通过。");

    await source.bringToFront();
    const selectionText = await source.evaluate(() => {
      const text = document.querySelector("#selection a").firstChild;
      const range = document.createRange();
      range.setStart(text, 2);
      range.setEnd(text, 4);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    const beforeSelection = new Set(browser.targets());
    const selectionResult = await worker.evaluate(async ({ tabId, selectionText }) => {
      const tab = await chrome.tabs.get(tabId);
      const manager = new BrowserToolboxToolContextMenuManager.ToolContextMenuManager({
        contextMenus: {},
        settingsRepository: BrowserToolboxSettingsRepositoryInstance,
      });
      return manager.handleClick({
        menuItemId: "browser-toolbox.configured-tool.page.markdown.selection",
        pageUrl: tab.url,
        frameId: 0,
        selectionText,
      }, tab);
    }, { tabId: sourceId, selectionText });
    assert(selectionResult?.ok, `选区菜单处理失败：${JSON.stringify(selectionResult)}`);
    const selected = await workbench(browser, id, beforeSelection);
    const selectionMarkdown = await selected.$eval("#markdown-source", (node) => node.value);
    assert(
      selectionMarkdown.includes("选中") && !selectionMarkdown.includes("前半") &&
        !selectionMarkdown.includes("后半") && !selectionMarkdown.includes("范围外"),
      `选区越界：${selectionMarkdown}`,
    );
    console.log("模拟原生菜单回调的真实后台选区链路通过；原生菜单可视点击未在无头环境执行。");

    browser.off("targetcreated", attachWorkbench);
    const second = await browser.newPage();
    await interceptor(second, calls, origin, true);
    await second.goto(`${origin}/two`, { waitUntil: "load" });
    const secondId = await worker.evaluate(
      async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
      second.url(),
    );
    const list = await browser.newPage();
    await list.setViewport({ width: 1440, height: 1100 });
    await list.goto(`chrome-extension://${id}/pages/tab_list.html`);
    for (const tabId of [sourceId, secondId]) {
      await list.waitForSelector(`input[data-tab-id="${tabId}"]`, { timeout: 10000 });
      await list.click(`input[data-tab-id="${tabId}"]`);
    }
    const selectedRows = await list.$$eval("#selected-tabs > li", (rows) => rows.map((row) => ({
      id: Number(row.querySelector("button[data-remove-tab-id]")?.dataset.removeTabId),
      text: row.textContent,
    })));
    assert(selectedRows.length === 2 && selectedRows[0].id === sourceId && selectedRows[1].id === secondId &&
      selectedRows[0].text.includes("转换测试页") && selectedRows[1].text.includes("批量第二页"),
      "展开的已选清单应按勾选顺序展示两页真实标题。");
    await list.click("#convert-selected-tabs");
    await list.waitForFunction(
      () =>
        !document.querySelector("#markdown-batch-start").disabled &&
        document.querySelectorAll("#markdown-batch-preview li").length === 2,
      { timeout: 10000 },
    );
    const preview = await list.$$eval("#markdown-batch-preview > li", (rows) =>
      rows.map((row) => row.textContent));
    assert(preview[0].includes("转换测试页") && preview[1].includes("批量第二页"),
      "真实转稿范围预览应完整保留勾选顺序。");
    const beforeBatch = new Set(browser.targets());
    await list.click("#markdown-batch-start");
    const batch = await workbench(browser, id, beforeBatch);
    await batch.waitForFunction(
      () => document.querySelectorAll(".md-batch-list button").length === 2,
      { timeout: 15000 },
    );
    const batchLabels = await batch.$eval(".md-batch-list", (node) => node.textContent);
    assert(
      batchLabels.includes("转换测试页") && batchLabels.includes("批量第二页"),
      `批量页面缺失：${batchLabels}`,
    );
    console.log("标签列表确认两页、逐页采集与工作台展示通过。");
  } finally {
    await browser?.disconnect().catch(() => {});
    if (chromeProcess) {
      try {
        chromeProcess.kill("SIGTERM");
      } catch (_) { /* 测试进程可能已退出。 */ }
      await chromeProcess.status.catch(() => {});
    }
    await server.shutdown();
    if (userDataDir) await Deno.remove(userDataDir, { recursive: true }).catch(() => {});
    await Deno.remove(downloadDir, { recursive: true }).catch(() => {});
  }
}
await main();
