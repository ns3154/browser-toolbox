#!/usr/bin/env -S deno run -A
// 独立无头浏览器验证 Markdown 编辑草稿，不访问真实站点或系统剪贴板。
import { startBrowser } from "./e2e_quick_tools.js";
import { Buffer } from "node:buffer";

if (
  Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
) {
  throw new Error("编辑器专项只允许独立无头浏览器");
}
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
const assert = (value, message) => {
  if (!value) throw new Error(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, message, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(message);
}
async function files(directory) {
  const result = new Map();
  for await (const entry of Deno.readDir(directory)) {
    if (!entry.isFile) continue;
    try {
      const stat = await Deno.stat(`${directory}/${entry.name}`);
      result.set(entry.name, { size: stat.size, modified: stat.mtime?.getTime() || 0 });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return result;
}
async function download(directory, before, suffix) {
  return await waitFor(async () => {
    const current = await files(directory);
    if ([...current.keys()].some((name) => name.endsWith(".crdownload"))) return null;
    return [...current].find(([name, stat]) => {
      const old = before.get(name);
      return name.toLowerCase().endsWith(suffix) &&
        (!old || old.size !== stat.size || old.modified !== stat.modified);
    })?.[0];
  }, `缺少 ${suffix} 下载`);
}
async function unpack(filename) {
  const python =
    `import base64,json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps({n:base64.b64encode(z.read(n)).decode('ascii') for n in z.namelist()}))`;
  const output = await new Deno.Command("python3", {
    args: ["-c", python, filename],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(output.success, `独立 ZIP 校验失败：${new TextDecoder().decode(output.stderr)}`);
  return Object.fromEntries(
    Object.entries(JSON.parse(new TextDecoder().decode(output.stdout))).map((
      [name, value],
    ) => [name, Uint8Array.from(atob(value), (char) => char.charCodeAt(0))]),
  );
}
const asText = (bytes) => new TextDecoder().decode(bytes);
const normalize = (value) => value.replace(/\r\n/g, "\n");
const value = (page) => page.$eval("#markdown-source", (node) => node.value);
async function replaceDraft(page, next) {
  await page.focus("#markdown-source");
  await page.$eval("#markdown-source", (node) => node.setSelectionRange(0, node.value.length));
  await page.keyboard.sendCharacter(next);
  await page.waitForFunction(
    (expected) => document.querySelector("#markdown-source")?.value === expected,
    {},
    next,
  );
}
async function appendDraft(page, next) {
  await page.focus("#markdown-source");
  await page.$eval(
    "#markdown-source",
    (node) => node.setSelectionRange(node.value.length, node.value.length),
  );
  await page.keyboard.sendCharacter(next);
  await page.waitForFunction(
    (suffix) => document.querySelector("#markdown-source")?.value.endsWith(suffix),
    {},
    next,
  );
}
async function dragHandle(
  page,
  selector,
  dx,
  dy,
  { xPart = 0.5, yPart = 0.5, xOffset = 0, yOffset = 0 } = {},
) {
  await page.bringToFront();
  const handle = await page.waitForSelector(selector, { visible: true });
  const bounds = await handle.boundingBox();
  assert(bounds && bounds.width > 0 && bounds.height > 0, `拖动手柄不可见：${selector}`);
  const x = bounds.x + bounds.width * xPart + xOffset;
  const y = bounds.y + bounds.height * yPart + yOffset;
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x + dx, y + dy, { steps: 6 });
  } finally {
    await page.mouse.up();
  }
}
async function assertPaneHeaders(page) {
  const issues = await page.evaluate(() => {
    const selectors = [
      ".md-pane-title",
      ".md-file-slug",
      ".md-edited",
      ".md-inline-action",
      ".md-format-tag",
      "#markdown-view-tabs > button",
      ".md-preview-tools > button",
      ".md-table-actions button",
    ].join(",");
    const result = [];
    for (const pane of document.querySelectorAll(".md-pane")) {
      if (!pane.getClientRects().length) continue;
      const bounds = pane.getBoundingClientRect();
      const header = pane.querySelector(".md-pane-subhead").getBoundingClientRect();
      const controls = [...pane.querySelectorAll(selectors)].filter((node) =>
        node.getClientRects().length && getComputedStyle(node).visibility !== "hidden"
      ).map((node) => ({
        name: node.textContent.trim() || node.getAttribute("aria-label") || node.className,
        rect: node.getBoundingClientRect(),
      }));
      for (let i = 0; i < controls.length; i++) {
        const item = controls[i];
        if (item.rect.left < bounds.left - 1 || item.rect.right > bounds.right + 1) {
          result.push(`${item.name} 超出栏位`);
        }
        if (item.rect.top < header.top - 1 || item.rect.bottom > header.bottom + 1) {
          result.push(`${item.name} 超出栏位头部`);
        }
        for (const other of controls.slice(i + 1)) {
          const overlapX = Math.min(item.rect.right, other.rect.right) -
            Math.max(item.rect.left, other.rect.left);
          const overlapY = Math.min(item.rect.bottom, other.rect.bottom) -
            Math.max(item.rect.top, other.rect.top);
          if (overlapX > 1 && overlapY > 1) result.push(`${item.name} 与 ${other.name} 重叠`);
        }
      }
    }
    return result;
  });
  assert(!issues.length, `分栏头部控件遮挡：${JSON.stringify(issues)}`);
}
async function clipboardStub(page) {
  await page.evaluate(() => {
    globalThis.__editorClipboard = undefined;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          globalThis.__editorClipboard = text;
        },
      },
    });
    document.execCommand = () => false;
  });
}
async function copyText(page) {
  await page.evaluate(() => {
    globalThis.__editorClipboard = undefined;
  });
  await page.click("#markdown-copy");
  await page.waitForFunction(() => typeof globalThis.__editorClipboard === "string");
  return await page.evaluate(() => globalThis.__editorClipboard);
}
async function saveMarkdown(page, directory) {
  const before = await files(directory);
  await page.click("#markdown-download");
  return await Deno.readTextFile(`${directory}/${await download(directory, before, ".md")}`);
}
async function zipFromPanel(page, directory) {
  await page.click("#markdown-archive");
  await page.waitForSelector(".markdown-archive");
  const showsProgress = (key) => page.$eval(".markdown-archive-summary", (node, key) =>
    node.textContent.startsWith(globalThis.BrowserToolboxI18n.message(key) + " "), key);
  assert(await showsProgress("markdownExportSelected"), "开始前应显示已选附件数");
  await page.click("#markdown-zip-start");
  await page.waitForSelector("#markdown-zip-save:not([hidden])", { timeout: 20000 });
  assert(await showsProgress("markdownZipSaved"), "开始后应显示已保存附件数");
  const before = await files(directory);
  await page.click("#markdown-zip-save");
  const result = await unpack(`${directory}/${await download(directory, before, ".zip")}`);
  if (await page.$("#markdown-zip-close")) await page.click("#markdown-zip-close");
  return result;
}
function zipMarkdown(zip) {
  const manifest = JSON.parse(asText(zip["manifest.json"]));
  return { manifest, markdown: manifest.documents.map((doc) => asText(zip[doc.path])) };
}
async function acceptNextDialog(page, action, accept, kind = "native") {
  let dialogText = null;
  const handler = async (dialog) => {
    dialogText = dialog.message();
    if (accept) await dialog.accept();
    else await dialog.dismiss();
  };
  page.on("dialog", handler);
  try {
    await action();
    await sleep(100);
    if (kind === "custom") {
      assert(dialogText === null, "预期页面内确认框，却出现了浏览器原生对话框");
      const dialog = await page.waitForSelector('.md-confirm-dialog[role="alertdialog"]', {
        visible: true,
        timeout: 10000,
      });
      dialogText = await dialog.$eval(".md-confirm-message", (node) => node.textContent);
      const button = accept ? ".md-dialog-btn:last-child" : ".md-dialog-btn:first-child";
      await page.locator(`.md-confirm-dialog ${button}`).setTimeout(10000).click();
      await page.waitForSelector('.md-confirm-dialog[role="alertdialog"]', { hidden: true });
    }
    return dialogText;
  } finally {
    page.off("dialog", handler);
  }
}
const evidenceRoot = Deno.env.get("BROWSER_TOOLBOX_MARKDOWN_EDITOR_EVIDENCE") || "";
let evidence = "";
if (evidenceRoot) {
  await Deno.mkdir(evidenceRoot, { recursive: true });
  evidence = await Deno.makeTempDir({ dir: evidenceRoot, prefix: "editor-" });
}
const downloadDir = await Deno.makeTempDir({ prefix: "markdown-editor-download-" });
const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
  const second = new URL(request.url).pathname === "/two";
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>${
      second ? "编辑批量乙" : "编辑批量甲"
    }</title><article><h1>${second ? "编辑批量乙" : "编辑批量甲"}</h1><p>${
      second ? "乙页面原文" : "甲页面原文"
    }</p>${
      second ? "" : '<p><img alt="原始图片" src="https://assets.example.com/original.png"></p>'
    }<h2>测试章节</h2><p>章节正文</p></article>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
});
const origin = `http://127.0.0.1:${server.addr.port}`;
let browser, chromeProcess, userDataDir;
const requests = [], hooked = new WeakMap();
try {
  ({ browser, process: chromeProcess, userDataDir } = await startBrowser(server.addr.port, [
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ]));
  const service = await browser.waitForTarget(
    (target) =>
      target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js"),
    { timeout: 15000 },
  );
  const worker = await service.worker(), id = new URL(service.url()).hostname;
  const base = `chrome-extension://${id}`;
  const control = await browser.target().createCDPSession();
  await control.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloadDir,
  });
  function intercept(page) {
    if (hooked.has(page)) return hooked.get(page);
    const promise = (async () => {
      page.on("request", (request) => {
        const url = request.url();
        if (
          url.startsWith(origin) || url.startsWith("chrome-extension:") ||
          url.startsWith("blob:") || url.startsWith("data:")
        ) {
          void request.continue();
          return;
        }
        requests.push({
          url,
          from: page.url().startsWith(base) ? "extension" : "source",
          method: request.method(),
          headers: request.headers(),
        });
        if (url === "https://assets.example.com/original.png") {
          void request.respond({
            status: 200,
            contentType: "image/png",
            headers: { "access-control-allow-origin": "*", "cache-control": "no-store" },
            body: Buffer.from(png),
          });
        } else void request.abort();
      });
      await page.setRequestInterception(true);
    })();
    hooked.set(page, promise);
    return promise;
  }
  browser.on("targetcreated", (target) => {
    if (target.type() === "page") {
      target.page().then((page) => page && intercept(page)).catch(() => {});
    }
  });
  browser.on("targetchanged", (target) => {
    if (target.type() === "page" && target.url().includes("/pages/onboarding.html")) {
      target.page().then((page) => page?.close()).catch(() => {});
    }
  });
  for (const page of await browser.pages()) {
    if (page.url().includes("/pages/onboarding.html")) await page.close();
  }
  async function open(url) {
    const page = await browser.newPage();
    await intercept(page);
    page.setDefaultTimeout(12000);
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
    await page.bringToFront();
    await page.goto(url, { waitUntil: "load" });
    return page;
  }
  async function createdWorkbench(before, expectContent = true) {
    const target = await browser.waitForTarget(
      (item) =>
        !before.has(item) && item.type() === "page" &&
        item.url().startsWith(`${base}/pages/tools/index.html?tool=page.markdown`),
      { timeout: 15000 },
    );
    const page = await target.page();
    await intercept(page);
    await page.waitForSelector('body[data-tool-ready="true"]');
    await page.waitForSelector("textarea#markdown-source", { timeout: 15000 });
    if (expectContent) {
      await page.waitForFunction(() =>
        !!document.querySelector("#markdown-source")?.value &&
        !document.querySelector("#markdown-copy")?.disabled, { timeout: 15000 });
    }
    await clipboardStub(page);
    return page;
  }
  async function screenshot(page, name) {
    if (evidence) await page.screenshot({ path: `${evidence}/${name}.png`, fullPage: true });
  }
  console.log("通过设置界面打开全部工具目录。");
  const settings = await open(`${base}/pages/mouse_options.html#general`);
  await settings.waitForSelector('[data-settings-ready="true"]');
  await settings.bringToFront();
  if (await settings.evaluate(() => document.documentElement.lang) !== "zh-CN") {
    await settings.select("#language", "zh_CN");
    await settings.waitForFunction(() => !document.querySelector("#save-settings").disabled, {
      timeout: 10000,
    });
    await settings.click("#save-settings");
    await settings.waitForFunction(() =>
      document.querySelector("#save-settings").disabled &&
      !document.querySelector(".browser-toolbox-main")?.hasAttribute("aria-busy") &&
      document.documentElement.lang === "zh-CN" &&
      document.querySelector("#save-status").textContent.trim() ===
        BrowserToolboxI18n.message("saved") &&
      !document.querySelector("#settings-error").textContent.trim() &&
      document.querySelector("#language")?.value === "zh_CN" &&
      (() => {
        // 公开目录将标题放在 .bt-catalog-open 内，读取时排除附加徽标文本；旧结构回退到 strong。
        const item = [...document.querySelectorAll("#browser-tool-directory .browser-toolbox-tool-directory-item")]
          .find((entry) => entry.querySelector('a[href*="tool=page.markdown"]'));
        const link = item?.querySelector(".bt-catalog-open");
        if (!link) return item?.querySelector("strong")?.textContent.trim();
        const copy = link.cloneNode(true);
        copy.querySelectorAll(".bt-catalog-tag").forEach((tag) => tag.remove());
        return copy.textContent.trim();
      })() === "网页转 Markdown", {
      timeout: 10000,
    });
  }
  console.log("中文设置已就绪，打开目录。");
  await settings.goto(`${base}/pages/mouse_options.html?toolsTab=tools#toolsOverview`, { waitUntil: "load" });
  await settings.waitForSelector('[data-tools-tabpanel="tools"]:not([hidden])');
  await settings.waitForFunction(
    () => {
      const item = [...document.querySelectorAll("#browser-tool-directory .browser-toolbox-tool-directory-item")]
        .find((entry) => entry.querySelector('a[href*="tool=page.markdown"]'));
      const link = item?.querySelector(".bt-catalog-open");
      if (!link) return item?.querySelector("strong")?.textContent.trim() === "网页转 Markdown";
      const copy = link.cloneNode(true);
      copy.querySelectorAll(".bt-catalog-tag").forEach((tag) => tag.remove());
      return copy.textContent.trim() === "网页转 Markdown";
    },
    { timeout: 10000 },
  );
  const catalog = await settings.$$("#browser-tool-directory .browser-toolbox-tool-directory-item");
  let card;
  for (const item of catalog) {
    if (await item.$('a[href*="tool=page.markdown"]')) {
      card = item;
      break;
    }
  }
  assert(card, "全部工具目录缺少网页转 Markdown");
  const title = await card.evaluate((item) => {
    const link = item.querySelector(".bt-catalog-open");
    if (!link) return item.querySelector("strong")?.textContent.trim();
    const copy = link.cloneNode(true);
    copy.querySelectorAll(".bt-catalog-tag").forEach((tag) => tag.remove());
    return copy.textContent.trim();
  });
  assert(title === "网页转 Markdown", `工具目录名称不正确：${title}`);
  const beforeBlank = new Set(browser.targets());
  await settings.bringToFront();
  await (await card.$("a")).click();
  console.log("已点击目录入口，等待空白工作台。");
  const blank = await createdWorkbench(beforeBlank, false);
  await blank.waitForFunction(
    () =>
      document.querySelector("#markdown-source")?.value === "" &&
      !document.querySelector("#markdown-source").readOnly,
    { timeout: 15000 },
  );
  assert(
    await blank.$eval("#tool-title", (node) => node.textContent.trim()) === "网页转 Markdown",
    "工作台名称不正确",
  );
  await blank.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await blank.click('#markdown-view-tabs [data-value="split"]');
  const paneWidths = () =>
    blank.evaluate(() => ({
      source: document.querySelector(".md-pane-source").getBoundingClientRect().width,
      preview: document.querySelector(".md-pane-preview").getBoundingClientRect().width,
    }));
  const initialWidths = await paneWidths();
  const splitGrip = await blank.$eval("#markdown-split-resizer", (node) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return {
      width: rect.width,
      height: rect.height,
      color: style.color,
      pointer: style.pointerEvents,
      cursor: style.cursor,
      role: node.getAttribute("role"),
      hits: [-3, 0, 3].map((offset) =>
        document.elementFromPoint(rect.left + rect.width / 2 + offset, rect.top + rect.height / 2)
          ?.closest("#markdown-split-resizer") === node
      ),
    };
  });
  assert(
    splitGrip.width >= 1 && splitGrip.height >= 32 && splitGrip.pointer !== "none" &&
      splitGrip.cursor === "col-resize" && splitGrip.role === "separator" &&
      splitGrip.hits.every(Boolean),
    `双栏分隔线或拖动热区不可操作：${JSON.stringify(splitGrip)}`,
  );
  await dragHandle(blank, "#markdown-split-resizer", 120, 0, { xOffset: -3 });
  const draggedWidths = await paneWidths();
  assert(
    draggedWidths.source > initialWidths.source + 60 &&
      draggedWidths.preview < initialWidths.preview - 60,
    `拖动双栏分隔线未调整宽度：${JSON.stringify({ initialWidths, draggedWidths })}`,
  );
  await screenshot(blank, "01-双栏调整");
  await dragHandle(blank, "#markdown-split-resizer", -80, 0);
  const returnedWidths = await paneWidths();
  assert(
    returnedWidths.source < draggedWidths.source - 40 &&
      returnedWidths.preview > draggedWidths.preview + 40,
    "双栏分隔线无法向左拖回",
  );
  await blank.focus("#markdown-split-resizer");
  await blank.keyboard.press("ArrowLeft");
  assert((await paneWidths()).source < returnedWidths.source, "键盘无法调整双栏宽度");
  await blank.keyboard.press("Home");
  assert(
    await blank.$eval("#markdown-split-resizer", (node) => node.getAttribute("aria-valuenow")) ===
      "20",
    "双栏最小宽度限制未生效",
  );
  await assertPaneHeaders(blank);
  await blank.keyboard.press("End");
  assert(
    await blank.$eval("#markdown-split-resizer", (node) => node.getAttribute("aria-valuenow")) ===
      "80",
    "双栏最大宽度限制未生效",
  );
  await assertPaneHeaders(blank);
  for (let i = 0; i < 6; i++) await blank.keyboard.press("ArrowLeft");
  await blank.click('#markdown-view-tabs [data-value="source"]');
  assert(await blank.$eval("#markdown-split-resizer", (node) => node.hidden), "单栏仍显示分隔线");
  await blank.click('#markdown-view-tabs [data-value="split"]');
  assert(
    await blank.$eval(
      "#markdown-split-resizer",
      (node) => !node.hidden && node.getAttribute("aria-valuenow") === "50",
    ),
    "切回双栏后未保留宽度",
  );
  await screenshot(blank, "01-空白稿");
  const manual = "# 手写标题\n\n第一行中文\n第二行内容\n\n- [ ] 待办\n";
  await replaceDraft(blank, manual);
  assert(await value(blank) === manual, "空白稿多行输入不一致");
  await screenshot(blank, "02-编辑稿");
  await blank.click('#markdown-view-tabs [data-value="preview"]');
  await blank.waitForFunction(
    () => document.querySelector("#markdown-preview")?.textContent.includes("手写标题"),
    { timeout: 10000 },
  );
  await screenshot(blank, "03-阅读预览");
  await blank.click('#markdown-view-tabs [data-value="source"]');
  assert(await value(blank) === manual, "切换预览丢失草稿");
  await blank.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  assert(
    await blank.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
    ),
    "窄屏横向溢出",
  );
  await screenshot(blank, "04-窄屏");
  await blank.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  const copied = await copyText(blank), saved = await saveMarkdown(blank, downloadDir);
  assert(copied === manual && normalize(saved) === normalize(manual), "空白稿复制与 MD 下载不一致");
  const manualZip = zipMarkdown(await zipFromPanel(blank, downloadDir));
  assert(
    manualZip.manifest.documents.length === 1 &&
      normalize(manualZip.markdown[0]) === normalize(manual),
    "空白稿 ZIP 内容不一致",
  );
  console.log("全部工具目录、空白编辑、预览和三种输出通过。");
  await blank.evaluate(() => {
    globalThis.__fallbackAttempts = { clipboard: 0, legacy: 0 };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          globalThis.__fallbackAttempts.clipboard++;
          throw new DOMException("测试拒绝剪贴板", "NotAllowedError");
        },
      },
    });
    document.execCommand = (command) => {
      if (command === "copy") globalThis.__fallbackAttempts.legacy++;
      return false;
    };
  });
  await blank.click("#markdown-copy");
  await blank.waitForSelector("#markdown-copy-fallback:not([hidden])", {
    visible: true,
  });
  const fallbackState = await blank.evaluate(() => {
    const node = document.querySelector("#markdown-copy-fallback");
    const style = getComputedStyle(node);
    return {
      value: node.value,
      readOnly: node.readOnly,
      pointerEvents: style.pointerEvents,
      userSelect: style.userSelect,
      webkitUserSelect: style.getPropertyValue("-webkit-user-select"),
      attempts: globalThis.__fallbackAttempts,
    };
  });
  assert(
    fallbackState.value === manual && fallbackState.readOnly &&
      fallbackState.attempts.clipboard === 1 && fallbackState.attempts.legacy === 1,
    `双重复制失败后的只读内容不正确：${JSON.stringify(fallbackState)}`,
  );
  assert(
    fallbackState.pointerEvents === "auto" && fallbackState.userSelect !== "none" &&
      fallbackState.webkitUserSelect !== "none",
    `复制备用框不可交互或不可选中：${JSON.stringify(fallbackState)}`,
  );
  const selectionFixture = "FALLBACK_DRAG_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  await replaceDraft(blank, selectionFixture);
  await blank.click("#markdown-copy");
  await blank.waitForSelector("#markdown-copy-fallback:not([hidden])", { visible: true });
  const secondFallback = await blank.evaluate(() => ({
    value: document.querySelector("#markdown-copy-fallback").value,
    attempts: globalThis.__fallbackAttempts,
  }));
  assert(
    secondFallback.value === selectionFixture && secondFallback.attempts.clipboard === 2 &&
      secondFallback.attempts.legacy === 2,
    `单行拖选样例未正确进入回退：${JSON.stringify(secondFallback)}`,
  );
  await blank.$eval("#markdown-copy-fallback", (node) => {
    node.scrollIntoView({ block: "center" });
    node.scrollTop = 0;
    node.scrollLeft = 0;
    node.setSelectionRange(0, 0);
  });
  await screenshot(blank, "05-复制失败备用框");
  const drag = await blank.$eval("#markdown-copy-fallback", (node) => {
    const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
    const context = document.createElement("canvas").getContext("2d");
    context.font = style.font;
    const left = rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    const y = rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) +
      parseFloat(style.lineHeight) / 2;
    const x1 = left + context.measureText("FALLBACK_").width + 1;
    const x2 = left + context.measureText("FALLBACK_DRAG_012345").width + 1;
    return {
      x1,
      x2,
      y,
      width: rect.width,
      height: rect.height,
      scrollTop: node.scrollTop,
      scrollLeft: node.scrollLeft,
      startTarget: document.elementFromPoint(x1, y)?.id || "",
      endTarget: document.elementFromPoint(x2, y)?.id || "",
    };
  });
  assert(
    drag.width > 100 && drag.height > 30 && drag.scrollTop === 0 && drag.scrollLeft === 0 &&
      drag.startTarget === "markdown-copy-fallback" && drag.endTarget === "markdown-copy-fallback",
    `备用框文字坐标不可点击：${JSON.stringify(drag)}`,
  );
  await blank.mouse.move(drag.x1, drag.y);
  await blank.mouse.down();
  await blank.mouse.move(drag.x2, drag.y, { steps: 8 });
  await blank.mouse.up();
  const selection = await blank.evaluate(() => {
    const node = document.querySelector("#markdown-copy-fallback");
    return {
      focused: document.activeElement === node,
      start: node.selectionStart,
      end: node.selectionEnd,
      selected: node.value.slice(node.selectionStart, node.selectionEnd),
    };
  });
  assert(
    selection.focused && selection.end > selection.start && selection.selected.trim() &&
      selectionFixture.includes(selection.selected),
    `用户拖选备用内容失败：${JSON.stringify({ selection, drag })}`,
  );
  const selectionKeys = await blank.createCDPSession();
  const selectModifier = Deno.build.os === "darwin" ? 4 : 2;
  await selectionKeys.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "a",
    code: "KeyA",
    modifiers: selectModifier,
    windowsVirtualKeyCode: 65,
    commands: ["selectAll"],
  });
  await selectionKeys.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    code: "KeyA",
    modifiers: selectModifier,
    windowsVirtualKeyCode: 65,
  });
  await selectionKeys.detach();
  const keyboardSelection = await blank.$eval(
    "#markdown-copy-fallback",
    (node) => ({ start: node.selectionStart, end: node.selectionEnd }),
  );
  assert(
    keyboardSelection.start === 0 && keyboardSelection.end === selectionFixture.length,
    `键盘重新全选备用内容失败：${JSON.stringify(keyboardSelection)}`,
  );
  await appendDraft(blank, "\n继续编辑");
  await blank.waitForFunction(() =>
    document.querySelector("#markdown-copy-fallback")?.hidden === true
  );
  await replaceDraft(blank, manual);
  await clipboardStub(blank);
  console.log("双重复制失败后可拖选只读内容，继续输入会隐藏备用框。");
  await blank.focus("#markdown-source");
  await blank.$eval(
    "#markdown-source",
    (node) => node.setSelectionRange(node.value.length, node.value.length),
  );
  await blank.keyboard.press("ArrowLeft");
  await blank.keyboard.press("ArrowRight");
  await blank.keyboard.type("undo-test");
  assert((await value(blank)) === manual + "undo-test", "键盘编辑未生效");
  const editKeys = await blank.createCDPSession();
  const keyModifier = Deno.build.os === "darwin" ? 4 : 2;
  await editKeys.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "z",
    code: "KeyZ",
    modifiers: keyModifier,
    windowsVirtualKeyCode: 90,
    commands: ["undo"],
  });
  await editKeys.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "z",
    code: "KeyZ",
    modifiers: keyModifier,
    windowsVirtualKeyCode: 90,
  });
  await blank.waitForFunction(
    (prefix, before) => {
      const current = document.querySelector("#markdown-source")?.value;
      return current.startsWith(prefix) && current.length < before.length;
    },
    { timeout: 10000 },
    manual,
    manual + "undo-test",
  );
  await editKeys.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Z",
    code: "KeyZ",
    modifiers: keyModifier | 8,
    windowsVirtualKeyCode: 90,
    commands: ["redo"],
  });
  await editKeys.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Z",
    code: "KeyZ",
    modifiers: keyModifier | 8,
    windowsVirtualKeyCode: 90,
  });
  await blank.waitForFunction(
    (expected) => document.querySelector("#markdown-source")?.value === expected,
    {},
    manual + "undo-test",
  );
  await editKeys.detach();
  await replaceDraft(blank, manual);
  await blank.focus("#markdown-source");
  const anchor = manual.indexOf("第一行中文") + 3;
  await blank.$eval("#markdown-source", (node, position) => {
    node.setSelectionRange(position, position);
    globalThis.__imeEvents = [];
    for (const type of ["compositionstart", "compositionupdate", "compositionend"]) {
      node.addEventListener(type, () => globalThis.__imeEvents.push(type));
    }
  }, anchor);
  const ime = await blank.createCDPSession();
  await ime.send("Input.imeSetComposition", { text: "中", selectionStart: 1, selectionEnd: 1 });
  await ime.send("Input.imeSetComposition", { text: "中文", selectionStart: 2, selectionEnd: 2 });
  await ime.send("Input.insertText", { text: "中文" });
  const imeState = await blank.evaluate(() => ({
    value: document.querySelector("#markdown-source").value,
    cursor: document.querySelector("#markdown-source").selectionStart,
    events: globalThis.__imeEvents,
  }));
  assert(
    imeState.value === manual.slice(0, anchor) + "中文" + manual.slice(anchor) &&
      imeState.cursor === anchor + 2 && imeState.events.includes("compositionstart") &&
      imeState.events.includes("compositionend"),
    `组合输入或光标不正确：${JSON.stringify(imeState)}`,
  );
  await blank.$eval(
    "#markdown-source",
    (node) => node.setSelectionRange(node.value.length, node.value.length),
  );
  await ime.send("Input.imeSetComposition", {
    text: "视图组词",
    selectionStart: 4,
    selectionEnd: 4,
  });
  await blank.click('#markdown-view-tabs [data-value="preview"]');
  await blank.waitForFunction(() =>
    document.querySelector("#markdown-preview")?.textContent.includes("视图组词")
  );
  await blank.click('#markdown-view-tabs [data-value="source"]');
  assert((await value(blank)) === imeState.value + "视图组词", "组合输入时切换预览丢失文字");
  await ime.detach();
  const beforeClear = await value(blank);
  const cancelClearPrompt = await acceptNextDialog(
    blank,
    () => blank.click("#markdown-clear"),
    false,
    "custom",
  );
  assert(cancelClearPrompt !== null && await value(blank) === beforeClear, "取消清空没有保留草稿");
  const clearPrompt = await acceptNextDialog(
    blank,
    () => blank.click("#markdown-clear"),
    true,
    "custom",
  );
  assert(clearPrompt !== null, "清空已编辑草稿前没有确认");
  await blank.waitForFunction(() => document.querySelector("#markdown-source")?.value === "");
  await blank.click('#markdown-view-tabs [data-value="preview"]');
  assert(
    !(await blank.$eval("#markdown-preview", (node) => node.textContent)).includes("手写标题"),
    "清空后预览回退旧稿",
  );
  await blank.click('#markdown-view-tabs [data-value="source"]');
  const emptyState = await blank.evaluate(() => ({
    copy: !document.querySelector("#markdown-copy").disabled,
    download: !document.querySelector("#markdown-download").disabled,
    archive: !document.querySelector("#markdown-archive").disabled,
  }));
  if (emptyState.copy) assert(await copyText(blank) === "", "清空后复制恢复旧稿");
  if (emptyState.download) {
    assert(await saveMarkdown(blank, downloadDir) === "", "清空后下载恢复旧稿");
  }
  if (emptyState.archive) {
    const emptyZip = zipMarkdown(await zipFromPanel(blank, downloadDir));
    assert(emptyZip.markdown.every((document) => document === ""), "清空后 ZIP 恢复旧稿");
  }
  await replaceDraft(blank, "准备关闭的合成草稿");
  const closePrompt = await acceptNextDialog(
    blank,
    () => blank.close({ runBeforeUnload: true }),
    true,
  );
  assert(closePrompt !== null, "关闭已编辑页面未提示确认");
  await waitFor(() => blank.isClosed(), "确认关闭后页面未关闭");
  console.log("浏览器撤销重做、合成组合输入、清空和确认关闭通过。");

  const center = await open(`${base}/pages/command_center.html`);
  await center.waitForSelector("#command-center-search");
  for (
    const [query, expected] of [["md", "tool:page.markdown"], ["markdown", "tool:page.markdown"], [
      "md5",
      "tool:codec.transform",
    ]]
  ) {
    await center.$eval("#command-center-search", (input, text) => {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, query);
    await center.waitForFunction(
      (id) =>
        document.querySelector('[role="option"][aria-selected="true"]')?.dataset.entryId === id,
      {},
      expected,
    );
  }
  await center.close();
  console.log("命令搜索 md、markdown 和 md5 的首选结果通过。");
  const source = await open(`${origin}/one`);
  await source.waitForFunction(() => document.documentElement.hasAttribute("data-bt-theme"), {
    timeout: 15000,
  });
  await source.waitForFunction(() =>
    document.querySelector("img")?.complete && document.querySelector("img")?.naturalWidth > 0
  );
  const sourceId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
    source.url(),
  );
  assert(Number.isInteger(sourceId), "来源标签不存在");
  await source.bringToFront();
  await sleep(700);
  let panel;
  for (let attempt = 0; attempt < 3 && !panel; attempt++) {
    await source.bringToFront();
    await source.keyboard.press(":");
    panel = await source.waitForFrame(
      (frame) => frame.url() === `${base}/pages/command_panel_page.html`,
      { timeout: 3000 },
    ).catch(() => null);
  }
  assert(panel, "无法打开来源网页命令面板");
  await panel.waitForFunction(() =>
    document.hasFocus() && document.activeElement?.id === "command-center-search"
  );
  await source.keyboard.type("md");
  await panel.waitForFunction(() =>
    document.querySelector('[role="option"][aria-selected="true"]')?.dataset.entryId ===
      "tool:page.markdown"
  );
  const beforeAuto = new Set(browser.targets());
  await source.keyboard.press("Enter");
  const auto = await createdWorkbench(beforeAuto);
  await auto.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  const original = await value(auto);
  assert(
    original.includes("甲页面原文") &&
      original.includes("![原始图片](https://assets.example.com/original.png)"),
    "自动转换缺少原文或原图",
  );
  await auto.click('#markdown-view-tabs [data-value="split"]');
  await auto.waitForFunction(() => {
    const image = document.querySelector("#markdown-preview img.md-preview-rendered-image");
    return image?.src.startsWith("blob:") && image.complete && image.naturalWidth > 0;
  }, { timeout: 20000 });
  assert(
    requests.filter((request) =>
      request.from === "extension" &&
      request.url === "https://assets.example.com/original.png"
    ).length === 1,
    "已加载原图未在预览中自动显示，或产生了重复请求",
  );
  await screenshot(auto, "自动显示原网页图片");
  const layoutSample = `\n\n${"补充的合成长文本。\n\n".repeat(60)}`;
  await appendDraft(auto, layoutSample);
  await auto.waitForFunction(() => document.querySelector("#markdown-preview")?.scrollHeight > 800);
  await auto.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  const scrollbars = await auto.evaluate(() =>
    ["#markdown-source", "#markdown-preview"].map((selector) => {
      const node = document.querySelector(selector);
      node.scrollTop = 100;
      return {
        selector,
        scrollTop: node.scrollTop,
        width: getComputedStyle(node, "::-webkit-scrollbar").width,
        thumb: getComputedStyle(node, "::-webkit-scrollbar-thumb").backgroundColor,
      };
    })
  );
  assert(
    scrollbars.every((item) =>
      item.scrollTop > 0 && parseFloat(item.width) > 0 && parseFloat(item.width) <= 12 &&
      item.thumb !== "rgba(0, 0, 0, 0)"
    ),
    `编辑区或预览区滚动条不可用：${JSON.stringify(scrollbars)}`,
  );
  for (
    const [width, height] of [
      [1440, 900],
      [1280, 800],
      [1200, 650],
      [1150, 600],
      [1120, 580],
      [1024, 520],
      [900, 460],
      [800, 420],
      [760, 500],
      [600, 500],
      [390, 650],
    ]
  ) {
    await auto.setViewport({ width, height, deviceScaleFactor: 1 });
    if (width > 760) await auto.click('#markdown-view-tabs [data-value="split"]');
    await auto.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const geometry = await auto.evaluate(() => {
      const header = document.querySelector(".workbench-header").getBoundingClientRect();
      const board = document.querySelector(".workbench-board").getBoundingClientRect();
      const controls = [...document.querySelectorAll(
        ".md-header-export button, .md-header-export summary, #markdown-scopes button",
      )].filter((node) => node.getClientRects().length > 0);
      return {
        viewport: document.documentElement.clientWidth,
        header: { top: header.top, bottom: header.bottom, height: header.height },
        boardTop: board.top,
        controls: controls.map((node) => {
          const rect = node.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(node);
          return {
            text: node.textContent.trim(),
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            textRects: [...range.getClientRects()].filter((item) => item.width && item.height).map(
              (item) => ({
                left: item.left,
                right: item.right,
                top: item.top,
                bottom: item.bottom,
              }),
            ),
          };
        }),
      };
    });
    const clipped = geometry.controls.filter((control) =>
      control.left < -1 || control.right > geometry.viewport + 1 ||
      control.top < geometry.header.top - 1 || control.bottom > geometry.boardTop + 1 ||
      control.textRects.some((text) =>
        text.left < control.left - 1 || text.right > control.right + 1 ||
        text.top < control.top - 1 || text.bottom > control.bottom + 1
      )
    );
    const overlaps = [];
    for (const [index, control] of geometry.controls.entries()) {
      for (const other of geometry.controls.slice(index + 1)) {
        const overlapX = Math.min(control.right, other.right) - Math.max(control.left, other.left);
        const overlapY = Math.min(control.bottom, other.bottom) - Math.max(control.top, other.top);
        if (overlapX > 1 && overlapY > 1) overlaps.push(`${control.text} 与 ${other.text} 重叠`);
      }
    }
    if (clipped.length || overlaps.length) {
      await screenshot(auto, `06-顶部遮挡-${width}x${height}`);
      throw new Error(
        `窗口 ${width}×${height} 时按钮遮挡：${JSON.stringify({ geometry, clipped, overlaps })}`,
      );
    }
    await assertPaneHeaders(auto);
    if (width === 1200 && height === 650) await screenshot(auto, "06-窗口布局与滚动条");
    if (width === 800 && height === 420) {
      await screenshot(auto, "06-较窄窗口");
      await auto.focus("#markdown-split-resizer");
      await auto.keyboard.press("Home");
      await assertPaneHeaders(auto);
      await screenshot(auto, "06-极窄编辑栏");
      await auto.keyboard.press("End");
      await assertPaneHeaders(auto);
      await screenshot(auto, "06-极窄预览栏");
      for (let i = 0; i < 6; i++) await auto.keyboard.press("ArrowLeft");
    }
  }
  await auto.setViewport({ width: 1200, height: 650, deviceScaleFactor: 1 });
  await auto.click('#markdown-view-tabs [data-value="split"]');
  await auto.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await auto.waitForFunction(
    (light) =>
      getComputedStyle(document.querySelector("#markdown-preview"), "::-webkit-scrollbar-thumb")
        .backgroundColor !== light,
    { timeout: 10000 },
    scrollbars[1].thumb,
  );
  await screenshot(auto, "07-深色窗口与滚动条");
  await auto.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await auto.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await auto.click('#markdown-view-tabs [data-value="source"]');
  await auto.focus("#markdown-source");
  await auto.$eval("#markdown-source", (node, start) => {
    node.setSelectionRange(start, node.value.length);
  }, original.length);
  await auto.keyboard.press("Backspace");
  assert(await value(auto) === original, "布局检查结束后未恢复原稿");
  await auto.bringToFront();
  const drawerWasOpen = await auto.$eval(".md-drawer", (node) => node.dataset.open === "true");
  if (drawerWasOpen) await auto.click(".md-drawer-toggle");
  await auto.waitForSelector("#markdown-drawer-resizer", { visible: true });
  const drawerGrip = await auto.$eval("#markdown-drawer-resizer", (node) => {
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return {
      width: rect.width,
      height: rect.height,
      color: style.color,
      pointer: style.pointerEvents,
      cursor: style.cursor,
      role: node.getAttribute("role"),
      hits: [-3, 0, 3].map((offset) =>
        document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2 + offset)
          ?.closest("#markdown-drawer-resizer") === node
      ),
    };
  });
  assert(
    drawerGrip.width >= 32 && drawerGrip.height >= 1 && drawerGrip.pointer !== "none" &&
      drawerGrip.cursor === "row-resize" && drawerGrip.role === "separator" &&
      drawerGrip.hits.every(Boolean),
    `下方分隔线或拖动热区不可操作：${JSON.stringify(drawerGrip)}`,
  );
  const drawerHeight = () =>
    auto.$eval("#markdown-drawer-body", (node) => node.getBoundingClientRect().height);
  await dragHandle(auto, "#markdown-drawer-resizer", 0, -100, { yOffset: -3 });
  const draggedDrawerHeight = await drawerHeight();
  assert(
    await auto.$eval(".md-drawer", (node) => node.dataset.open === "true") &&
      draggedDrawerHeight > 50,
    `从收起状态拖动下方分隔线未展开：${draggedDrawerHeight}`,
  );
  await screenshot(auto, "06-下方栏调整");
  await dragHandle(auto, "#markdown-drawer-resizer", 0, 40);
  const returnedDrawerHeight = await drawerHeight();
  assert(returnedDrawerHeight < draggedDrawerHeight, "下方分隔线无法向下拖回");
  await auto.focus("#markdown-drawer-resizer");
  await auto.keyboard.press("ArrowDown");
  assert((await drawerHeight()) < returnedDrawerHeight, "键盘无法调整下方栏高度");
  await auto.keyboard.press("Home");
  const drawerMinimum = await auto.$eval("#markdown-drawer-resizer", (node) => ({
    current: node.getAttribute("aria-valuenow"),
    min: node.getAttribute("aria-valuemin"),
  }));
  assert(drawerMinimum.current === drawerMinimum.min, "下方栏最小高度限制未生效");
  await auto.keyboard.press("End");
  const drawerMaximum = await auto.$eval("#markdown-drawer-resizer", (node) => ({
    current: node.getAttribute("aria-valuenow"),
    max: node.getAttribute("aria-valuemax"),
  }));
  assert(drawerMaximum.current === drawerMaximum.max, "下方栏最大高度限制未生效");
  assert(
    await auto.$eval(".md-main", (node) => node.getBoundingClientRect().height >= 120),
    "下方栏过高遮住了主工作区",
  );
  await auto.keyboard.press("Home");
  if (!drawerWasOpen) await auto.click(".md-drawer-toggle");
  assert(await value(auto) === original, "调整分隔线时草稿发生变化");
  console.log("双栏与下方栏拖动、键盘调整和尺寸边界通过。");
  const externalCount = () => requests.filter((request) => request.from === "extension").length;
  const beforeEditNetwork = externalCount();
  await appendDraft(auto, "\n\n用户修改保留\n");
  const edited = await value(auto);
  const scopePrompt = await acceptNextDialog(
    auto,
    () => auto.click('#markdown-scopes [data-value="article"]'),
    false,
    "custom",
  );
  assert(scopePrompt !== null && await value(auto) === edited, "取消切换范围没有保留草稿");
  await auto.click("#markdown-template");
  await auto.waitForSelector(
    '.markdown-template-view:not([hidden]) [data-template-field="select"]',
  );
  const currentPreset = await auto.$eval('[data-template-field="select"]', (node) => node.value);
  const nextPreset = currentPreset === "technical" ? "article" : "technical";
  const templatePrompt = await acceptNextDialog(
    auto,
    () => auto.select('[data-template-field="select"]', nextPreset),
    false,
  );
  assert(
    templatePrompt !== null && await value(auto) === edited &&
      await auto.$eval('[data-template-field="select"]', (node) => node.value) === currentPreset,
    "取消切换模板没有保留草稿",
  );
  await auto.click('[data-template-action="close"]');
  const priorUrl = auto.url();
  const leavePrompt = await acceptNextDialog(
    auto,
    () =>
      auto.goto(`${base}/pages/tools/index.html?tool=json.format&source=settings`, {
        timeout: 10000,
      }).catch((error) => {
        if (!/ERR_ABORTED|navigation|Navigation/i.test(error.message)) throw error;
      }),
    false,
  );
  assert(
    leavePrompt !== null && auto.url() === priorUrl && await value(auto) === edited,
    "取消离开后未保留原网页草稿",
  );
  assert(
    await copyText(auto) === edited &&
      normalize(await saveMarkdown(auto, downloadDir)) === normalize(edited),
    "编辑自动转换结果后复制和 MD 不一致",
  );
  assert(externalCount() === beforeEditNetwork, "预览、编辑、复制或 MD 下载发起了附件请求");
  const preservedZip = await zipFromPanel(auto, downloadDir);
  const preserved = zipMarkdown(preservedZip);
  const savedImage = preserved.manifest.assets.find((asset) =>
    asset.state === "saved" && asset.mime === "image/png"
  );
  assert(
    savedImage && preservedZip[savedImage.path] &&
      preservedZip[savedImage.path].every((byte, index) => byte === png[index]) &&
      preservedZip[savedImage.path].length === png.length,
    "原始图片未正确保存",
  );
  const expectedZipText = edited.replace(
    "![原始图片](https://assets.example.com/original.png)",
    `![原始图片](./${savedImage.path})`,
  );
  assert(
    normalize(preserved.markdown[0]) === normalize(expectedZipText),
    "保留原始图片后的 ZIP 与草稿不一致",
  );
  const requested = requests.filter((request) => request.from === "extension").slice(
    beforeEditNetwork,
  );
  assert(
    requested.length === 1 && requested[0].url === "https://assets.example.com/original.png" &&
      !requested[0].headers.cookie && !requested[0].headers.referer,
    `原图请求越权：${JSON.stringify(requested)}`,
  );

  const removedAndAdded =
    edited.replace("![原始图片](https://assets.example.com/original.png)", "") +
    "\n![手写新图](https://untrusted.example.com/new.png)\n[普通链接](https://untrusted.example.com/read)\n";
  await replaceDraft(auto, removedAndAdded);
  await auto.click('#markdown-view-tabs [data-value="split"]');
  await auto.waitForFunction(() =>
    !document.querySelector("#markdown-preview img.md-preview-rendered-image") &&
    document.querySelector("#markdown-preview")?.textContent.includes("手写新图")
  );
  const beforeUnknown = externalCount();
  assert(
    await copyText(auto) === removedAndAdded &&
      normalize(await saveMarkdown(auto, downloadDir)) === normalize(removedAndAdded),
    "删除和手写链接后的复制或 MD 不一致",
  );
  const modifiedZip = zipMarkdown(await zipFromPanel(auto, downloadDir));
  assert(externalCount() === beforeUnknown, "已删除原图或手写新图触发了附件请求");
  const output = modifiedZip.markdown[0];
  const unknownImage = "![手写新图](https://untrusted.example.com/new.png)";
  const imagePosition = output.indexOf(unknownImage);
  let backslashes = 0;
  while (imagePosition > backslashes && output[imagePosition - backslashes - 1] === "\\") {
    backslashes++;
  }
  assert(
    output.includes("[普通链接](https://untrusted.example.com/read)") && imagePosition >= 0 &&
      backslashes % 2 === 1 && output.includes("[图片未归档]"),
    `ZIP 中新增图片可能自动联网或普通链接被误改写：${JSON.stringify(modifiedZip)}`,
  );
  assert(
    modifiedZip.manifest.complete === false &&
      modifiedZip.manifest.documents[0].unarchivedImages === 1 &&
      modifiedZip.manifest.assets.length === 0,
    "未授权手写图片未在 ZIP 清单中标记为不完整，或已删除资源仍被保留",
  );
  console.log("自动转换编辑、脏稿取消、授权附件和手写目标边界通过。");
  const restorePrompt = await acceptNextDialog(
    auto,
    () => auto.click("#markdown-restore-original"),
    true,
    "custom",
  );
  assert(restorePrompt !== null && await value(auto) === original, "恢复原始转换结果失败");
  await auto.evaluate(() => {
    globalThis.__normalWorker = globalThis.Worker;
    globalThis.__delayedWorkerPosts = 0;
    globalThis.Worker = class extends globalThis.__normalWorker {
      postMessage(...args) {
        globalThis.__delayedWorkerPosts++;
        setTimeout(() => super.postMessage(...args), 800);
      }
    };
  });
  await auto.click(".md-output-options summary");
  await auto.click("#markdown-include-title");
  await auto.waitForFunction(() => globalThis.__delayedWorkerPosts > 0);
  await auto.focus("#markdown-source");
  await auto.$eval(
    "#markdown-source",
    (node) => node.setSelectionRange(node.value.length, node.value.length),
  );
  const racingIme = await auto.createCDPSession();
  await racingIme.send("Input.imeSetComposition", {
    text: "异步组词",
    selectionStart: 4,
    selectionEnd: 4,
  });
  await auto.waitForFunction(() => !document.querySelector("#markdown-copy").disabled, {
    timeout: 10000,
  });
  assert((await value(auto)) === original + "异步组词", "转换结果在组合输入时覆盖了草稿");
  await racingIme.send("Input.insertText", { text: "异步组词" });
  await racingIme.detach();
  await auto.evaluate(() => {
    globalThis.Worker = globalThis.__normalWorker;
  });
  assert((await value(auto)) === original + "异步组词", "异步转换后提交组合文字不一致");
  console.log("合成组合输入跨预览与延迟转换返回通过。");

  const second = await open(`${origin}/two`);
  const secondId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
    second.url(),
  );
  const list = await open(`${base}/pages/tab_list.html`);
  for (const tabId of [sourceId, secondId]) {
    await list.waitForSelector(`input[data-tab-id="${tabId}"]`);
    await list.click(`input[data-tab-id="${tabId}"]`);
  }
  await list.click("#convert-selected-tabs");
  await list.waitForFunction(() =>
    !document.querySelector("#markdown-batch-start").disabled &&
    document.querySelectorAll("#markdown-batch-preview li").length === 2
  );
  const beforeBatch = new Set(browser.targets());
  await list.click("#markdown-batch-start");
  const batch = await createdWorkbench(beforeBatch);
  await batch.waitForFunction(() =>
    document.querySelectorAll(".md-batch-row .md-list-button").length === 2
  );
  await batch.click(".md-batch-row:nth-child(1) .md-list-button");
  await batch.waitForFunction(() =>
    document.querySelector("#markdown-source")?.value.includes("甲页面原文")
  );
  await appendDraft(batch, "\n甲草稿独有标记\n");
  const beforeComposition = await value(batch);
  await batch.focus("#markdown-source");
  const batchIme = await batch.createCDPSession();
  await batchIme.send("Input.imeSetComposition", {
    text: "甲组词",
    selectionStart: 3,
    selectionEnd: 3,
  });
  await batch.click(".md-batch-row:nth-child(2) .md-list-button");
  await batchIme.detach();
  const firstDraft = beforeComposition + "甲组词";
  await batch.waitForFunction(() =>
    document.querySelector("#markdown-source")?.value.includes("乙页面原文")
  );
  assert(!(await value(batch)).includes("甲草稿独有标记"), "第一份草稿串入第二页");
  await appendDraft(batch, "\n乙草稿独有标记\n");
  const secondDraft = await value(batch);
  await batch.click(".md-batch-row:nth-child(1) .md-list-button");
  assert(
    await value(batch) === firstDraft && !(await value(batch)).includes("乙草稿独有标记"),
    "组合输入切换批量页后草稿丢失或串页",
  );
  await batch.focus("#markdown-source");
  const history = await batch.createCDPSession();
  const batchModifier = Deno.build.os === "darwin" ? 4 : 2;
  await history.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "z",
    code: "KeyZ",
    modifiers: batchModifier,
    windowsVirtualKeyCode: 90,
    commands: ["undo"],
  });
  await history.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "z",
    code: "KeyZ",
    modifiers: batchModifier,
    windowsVirtualKeyCode: 90,
  });
  await sleep(100);
  const afterCrossPageUndo = await value(batch);
  if (afterCrossPageUndo !== firstDraft) {
    await history.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Z",
      code: "KeyZ",
      modifiers: batchModifier | 8,
      windowsVirtualKeyCode: 90,
      commands: ["redo"],
    });
    await history.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Z",
      code: "KeyZ",
      modifiers: batchModifier | 8,
      windowsVirtualKeyCode: 90,
    });
    await batch.waitForFunction(
      (before) => document.querySelector("#markdown-source")?.value === before,
      {},
      firstDraft,
    );
  } else {console.log(
      "跨页编辑后的撤销未改变甲页，与独立原生 textarea 对照一致；不计为跨页独立撤销通过。",
    );}
  await batch.click(".md-batch-row:nth-child(2) .md-list-button");
  assert(
    await value(batch) === secondDraft && !(await value(batch)).includes("甲草稿独有标记"),
    "返回第二页后草稿串页或被静默撤销",
  );
  await batch.focus("#markdown-source");
  await batch.$eval(
    "#markdown-source",
    (node) => node.setSelectionRange(node.value.length, node.value.length),
  );
  await batch.keyboard.press("ArrowLeft");
  await batch.keyboard.press("ArrowRight");
  await batch.keyboard.type("Z");
  assert(await value(batch) === secondDraft + "Z", "第二页连续输入失败");
  await history.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "z",
    code: "KeyZ",
    modifiers: batchModifier,
    windowsVirtualKeyCode: 90,
    commands: ["undo"],
  });
  await history.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "z",
    code: "KeyZ",
    modifiers: batchModifier,
    windowsVirtualKeyCode: 90,
  });
  await batch.waitForFunction(
    (before) => document.querySelector("#markdown-source")?.value === before,
    {},
    secondDraft,
  );
  await history.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Z",
    code: "KeyZ",
    modifiers: batchModifier | 8,
    windowsVirtualKeyCode: 90,
    commands: ["redo"],
  });
  await history.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Z",
    code: "KeyZ",
    modifiers: batchModifier | 8,
    windowsVirtualKeyCode: 90,
  });
  await batch.waitForFunction(
    (before) => document.querySelector("#markdown-source")?.value === before + "Z",
    {},
    secondDraft,
  );
  await history.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "z",
    code: "KeyZ",
    modifiers: batchModifier,
    windowsVirtualKeyCode: 90,
    commands: ["undo"],
  });
  await history.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "z",
    code: "KeyZ",
    modifiers: batchModifier,
    windowsVirtualKeyCode: 90,
  });
  await batch.waitForFunction(
    (before) => document.querySelector("#markdown-source")?.value === before,
    {},
    secondDraft,
  );
  await history.detach();
  const combined = await copyText(batch);
  assert(
    combined.includes("甲草稿独有标记") && combined.includes("乙草稿独有标记"),
    "批量复制未使用各页草稿",
  );
  const batchClear = await acceptNextDialog(
    batch,
    () => batch.click("#markdown-clear"),
    true,
    "custom",
  );
  assert(batchClear !== null && await value(batch) === "", "批量清空第二页草稿失败");
  const combinedEmpty = await copyText(batch);
  assert(
    combinedEmpty.includes("甲草稿独有标记") && !combinedEmpty.includes("乙草稿独有标记") &&
      !combinedEmpty.includes("乙页面原文"),
    "空草稿回退了第二页旧内容",
  );
  await replaceDraft(batch, secondDraft);
  await batch.click("#markdown-archive");
  await batch.waitForSelector(".markdown-archive");
  for (const row of await batch.$$(".markdown-archive-item")) {
    const checkbox = await row.$('input[type="checkbox"]');
    if (checkbox && await checkbox.evaluate((node) => node.checked && !node.disabled)) {
      await checkbox.click();
    }
  }
  const beforeBatchZip = await files(downloadDir);
  await batch.click("#markdown-zip-start");
  await batch.waitForSelector("#markdown-zip-save:not([hidden])", { timeout: 20000 });
  await batch.click("#markdown-zip-save");
  const batchZip = zipMarkdown(
    await unpack(`${downloadDir}/${await download(downloadDir, beforeBatchZip, ".zip")}`),
  );
  assert(
    batchZip.markdown.length === 2 && batchZip.markdown[0].includes("甲草稿独有标记") &&
      !batchZip.markdown[0].includes("乙草稿独有标记") &&
      batchZip.markdown[1].includes("乙草稿独有标记") &&
      !batchZip.markdown[1].includes("甲草稿独有标记"),
    "批量 ZIP 草稿串页",
  );
  console.log("两页批量草稿、清空和归档隔离通过。");
  console.log("截图目录：", evidence || "未配置截图目录");
} finally {
  await browser?.disconnect().catch(() => {});
  if (chromeProcess) {
    try {
      chromeProcess.kill("SIGTERM");
    } catch (_) { /* 本次进程已退出。 */ }
    const exited = await Promise.race([
      chromeProcess.status.then(() => true),
      sleep(2000).then(() => false),
    ]);
    if (!exited) {
      try {
        chromeProcess.kill("SIGKILL");
      } catch (_) { /* 本次进程已结束。 */ }
      await chromeProcess.status.catch(() => {});
    }
  }
  await server.shutdown();
  if (userDataDir) await Deno.remove(userDataDir, { recursive: true }).catch(() => {});
  await Deno.remove(downloadDir, { recursive: true }).catch(() => {});
}
