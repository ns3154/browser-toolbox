// SPDX-License-Identifier: GPL-3.0-or-later
// 在独立无头浏览器中用本地合成端口验证结果页，不访问用户标签或网络。
import puppeteer from "npm:puppeteer";

const root = new URL("../../", import.meta.url);
const files = new Map();
for (
  const path of [
    "pages/tab_full_text_search.html",
    "pages/tab_full_text_search.css",
    "pages/theme_tokens.css",
    "pages/tab_full_text_search.js",
    "pages/tab_full_text_search/state.js",
    "lib/browser_toolbox/tools/smart_selection.js",
    "lib/browser_toolbox/value_utils.js",
    "background_scripts/browser_toolbox/settings_storage.js",
  ]
) {
  files.set(`/${path}`, await Deno.readTextFile(new URL(path, root)));
}
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

Deno.test({
  name: "结果页需要主动选范围，渐进结果不抢选择，失效摘录不可输出",
  async fn() {
    const profile = await Deno.makeTempDir({ prefix: "bt-full-text-surface-" });
    const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
    const browser = await puppeteer.launch({
      executablePath,
      headless: true,
      userDataDir: profile,
      args: [
        "--disable-background-networking",
        "--no-first-run",
        "--no-default-browser-check",
        "--window-size=1440,1100",
      ],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1000, height: 720 });
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path === "/lib/i18n.js") {
          return void request.respond({
            status: 200,
            contentType: "text/javascript",
            body:
              `globalThis.BrowserToolboxI18n={message:k=>k,applyStoredLocale:async()=>{globalThis.__locale=await BrowserToolboxSettingsStorageInstance.getStoredLocale()}};`,
          });
        }
        if (path === "/lib/browser_toolbox/theme.js") {
          return void request.respond({
            status: 200,
            contentType: "text/javascript",
            body:
              `globalThis.BrowserToolboxTheme={applyStoredTheme:async()=>{},watchTheme:()=>{}};`,
          });
        }
        if (files.has(path)) {
          return void request.respond({
            status: 200,
            contentType: path.endsWith(".js")
              ? "text/javascript"
              : path.endsWith(".css")
              ? "text/css"
              : "text/html",
            body: files.get(path),
          });
        }
        return void request.abort();
      });
      await page.evaluateOnNewDocument(() => {
        const listeners = [];
        const fake = {
          calls: [],
          writes: [],
          changed: true,
          push(message) {
            listeners.forEach((listener) => listener(message));
          },
        };
        globalThis.__fixture = fake;
        const originalInterval = globalThis.setInterval.bind(globalThis);
        globalThis.setInterval = (callback, delay, ...args) => {
          if (delay === 20000) fake.heartbeat = callback;
          return originalInterval(callback, delay, ...args);
        };
        const makePage = (pageId, tabOrder) => ({
          pageId,
          attemptId: 1,
          windowOrder: 0,
          tabOrder,
          title: `Page ${pageId}`,
          status: "pending",
          blocks: [],
          matchCount: 0,
        });
        const port = {
          onMessage: { addListener: (listener) => listeners.push(listener) },
          onDisconnect: { addListener: () => {} },
          disconnect() {},
          postMessage(message) {
            fake.calls.push(message);
            let value = {};
            if (message.action === "init") {
              value = {
                hasSourceWindow: false,
                hasSelected: false,
                selectedCount: 0,
                scopes: ["all"],
              };
            }
            if (message.action === "acceptSelected") value = { selectedCount: 2 };
            if (message.action === "start") {
              value = {
                sessionId: "s1",
                generation: 1,
                pages: fake.pageCount
                  ? Array.from(
                    { length: fake.pageCount },
                    (_, index) => makePage(`p${index}`, index),
                  )
                  : [makePage("a", 0), makePage("b", 1), makePage("c", 2)],
              };
              if (fake.startMode) {
                fake.heldStart = { id: message.id, value };
                return;
              }
            }
            if (message.action === "cancelStart") {
              const held = fake.heldStart;
              if (fake.startMode === "delayed-cancel") {
                fake.lateCancelId = message.id;
                fake.oldStart = held;
                queueMicrotask(() => fake.push({ id: held.id, ok: false, code: "CANCELLED" }));
              } else if (fake.startMode === "race") {
                queueMicrotask(() => {
                  fake.push({ id: held.id, ok: true, value: held.value });
                  fake.push({ id: message.id, ok: false, code: "NOT_FOUND" });
                });
              }
              return;
            }
            if (message.action === "extract") {
              value = {
                previewId: "p1",
                markdown: "> synthetic\n",
                validBlockIds: message.blockIds,
                failures: [],
              };
            }
            if (message.action === "confirmExtract" && fake.changed) {
              queueMicrotask(() =>
                fake.push({ id: message.id, ok: false, code: "SOURCE_CHANGED" })
              );
              return;
            }
            if (message.action === "confirmExtract") {
              value = {
                markdown: "> synthetic\n",
                validBlockIds: fake.calls.findLast((item) => item.action === "extract").blockIds,
                failures: [],
              };
            }
            queueMicrotask(() => fake.push({ id: message.id, ok: true, value }));
          },
        };
        globalThis.chrome = {
          runtime: { connect: () => port },
          extension: { inIncognitoContext: false },
          storage: {
            local: {
              get: async () => ({
                browserToolboxSettings: {
                  general: { language: "zh_CN", browserSyncEnabled: false },
                },
              }),
            },
            sync: {
              get: async () => ({ browserToolboxSettings: { general: { language: "en" } } }),
            },
            session: {},
          },
        };
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async (text) => fake.writes.push(text) },
        });
      });
      await page.goto("https://fixture.invalid/pages/tab_full_text_search.html");
      await page.waitForFunction(() =>
        document.querySelector("#search-scope option[value=all]").disabled === false
      );
      assert(
        await page.evaluate(() => globalThis.__locale) === "zh_CN",
        "关闭同步时应优先采用本地语言",
      );
      const searchLines = await page.$eval("#search-submit", (node) => {
        node.textContent = "搜索";
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects().length;
      });
      assert(searchLines === 1, "桌面搜索按钮文字必须保持一行");
      assert(await page.$eval("#search-submit", (node) => node.disabled), "无来源时必须先选择范围");
      assert(
        await page.evaluate(() => __fixture.calls.every((item) => item.action !== "start")),
        "初始化不得读取来源",
      );
      await page.evaluate(() => __fixture.heartbeat());
      await page.waitForFunction(() => __fixture.calls.some((item) => item.action === "heartbeat"));
      assert(
        await page.evaluate(() =>
          __fixture.calls.find((item) => item.action === "heartbeat").activitySeq
        ) === 0,
        "空心跳不能伪造用户操作",
      );
      await page.evaluate(() => __fixture.push({ type: "selectionOffered", count: 2 }));
      await page.click('[data-action="keep-selection"]');
      await page.waitForFunction(() => document.querySelector("#selection-offer").hidden);
      assert(
        await page.evaluate(() => __fixture.calls.some((item) => item.action === "rejectSelected")),
        "保留范围应释放新选择",
      );
      await page.evaluate(() => __fixture.push({ type: "selectionOffered", count: 2 }));
      await page.click('[data-action="accept-selection"]');
      await page.waitForFunction(() =>
        document.querySelector("#search-scope").value === "selected"
      );
      assert(
        await page.evaluate(() => __fixture.calls.every((item) => item.action !== "start")),
        "接受范围不得自动搜索",
      );
      await page.type("#search-query", "test");
      await page.evaluate(() => __fixture.heartbeat());
      await page.waitForFunction(() =>
        __fixture.calls.filter((item) => item.action === "heartbeat").length === 2
      );
      assert(
        await page.evaluate(() =>
          __fixture.calls.filter((item) => item.action === "heartbeat")[1].activitySeq
        ) > 0,
        "真实输入应更新活动序号",
      );
      await page.click("#search-submit");
      await page.waitForFunction(() => document.body.dataset.sessionState === "searching");
      await page.evaluate(() => {
        __fixture.block = (id) => ({
          blockId: id,
          snippets: [{
            text: id === "b1" ? `test ${"\n".repeat(200)}` : "test passage",
            spans: [{ start: 0, end: 4, hitId: `${id}-h` }],
          }],
          hitIds: id === "a1" ? [`${id}-h`, `${id}-h2`] : [`${id}-h`],
        });
        __fixture.complete = (id, order, blocks) => ({
          pageId: id,
          attemptId: 1,
          windowOrder: 0,
          tabOrder: order,
          title: `Page ${id}`,
          status: "complete",
          blocks,
          matchCount: blocks.length,
        });
        __fixture.push({
          type: "pageResult",
          sessionId: "s1",
          generation: 1,
          page: __fixture.complete("b", 1, [__fixture.block("b1")]),
        });
      });
      await page.evaluate(() => {
        globalThis.scrollTo(0, document.documentElement.scrollHeight);
        document.querySelector('.result-block[data-block-id="b1"] input').focus({
          preventScroll: true,
        });
      });
      await page.keyboard.press("Space");
      const beforeInsert = await page.$eval(
        '.result-page[data-page-id="b"]',
        (node) => node.getBoundingClientRect().top,
      );
      await page.evaluate(() => {
        __fixture.push({
          type: "pageResult",
          sessionId: "s1",
          generation: 1,
          page: __fixture.complete("a", 0, [
            __fixture.block("a1"),
            __fixture.block("a2"),
            __fixture.block("a3"),
            __fixture.block("a4"),
          ]),
        });
        __fixture.push({
          type: "pageResult",
          sessionId: "s1",
          generation: 1,
          page: __fixture.complete("c", 2, []),
        });
      });
      const afterInsert = await page.$eval(
        '.result-page[data-page-id="b"]',
        (node) => node.getBoundingClientRect().top,
      );
      assert(
        Math.abs(afterInsert - beforeInsert) <= 1,
        `迟到插入必须保留滚动锚点：${beforeInsert}/${afterInsert}`,
      );
      assert(
        await page.evaluate(() => document.activeElement?.dataset.blockId) === "b1",
        "迟到结果不能夺取键盘焦点",
      );
      assert(
        await page.$eval('.result-block[data-block-id="b1"] input', (node) => node.checked),
        "迟到结果不能清除既有勾选",
      );
      assert(
        await page.$$eval(
          "#matched-pages .result-page",
          (nodes) => nodes.map((node) => node.dataset.pageId).join(","),
        ) === "a,b",
        "结果应保持原始顺序且隐藏空页",
      );
      const beforeNavigation = await page.evaluate(() => ({
        url: location.href,
        starts: __fixture.calls.filter((item) => item.action === "start").length,
        results: [...document.querySelectorAll("#matched-pages .result-page")].map((node) =>
          node.dataset.pageId
        ).join(","),
      }));
      for (
        const [index, expectedHref] of [
          "mouse_options.html#general",
          "mouse_options.html#toolsOverview",
        ].entries()
      ) {
        const selector = `.page-breadcrumb a:nth-of-type(${index + 1})`;
        const link = await page.$eval(selector, (node) => ({
          href: node.getAttribute("href"),
          rel: node.getAttribute("rel"),
        }));
        // 使用本地空白页承接真实点击，避免新标签发出任何请求。
        await page.$eval(selector, (node, value) => {
          node.setAttribute("href", `about:blank#breadcrumb-${value}`);
        }, index);
        const existingTargets = new Set(browser.targets());
        const opened = browser.waitForTarget(
          (target) => target.type() === "page" && !existingTargets.has(target),
          { timeout: 1500 },
        ).catch(() => null);
        await page.click(selector);
        const target = await opened;
        const after = await page.evaluate(() => ({
          url: location.href,
          starts: globalThis.__fixture?.calls.filter((item) => item.action === "start").length,
          results: [...document.querySelectorAll("#matched-pages .result-page")].map((node) =>
            node.dataset.pageId
          ).join(","),
          selected: document.querySelector('.result-block[data-block-id="b1"] input')?.checked,
        }));
        assert(
          target && after.url === beforeNavigation.url &&
            after.starts === beforeNavigation.starts &&
            after.results === beforeNavigation.results && after.selected,
          `面包屑应在新标签打开并保留搜索与勾选：${JSON.stringify(after)}`,
        );
        assert(link.href === expectedHref, `面包屑目标错误：${link.href}`);
        assert(link.rel?.split(/\s+/).includes("noopener"), "新标签不得保留 opener");
        await (await target.page()).close();
        await page.$eval(selector, (node, href) => node.setAttribute("href", href), link.href);
      }
      await page.evaluate(() => __fixture.push({ type: "selectionOffered", count: 2 }));
      await page.click('[data-action="accept-selection"]');
      await page.waitForFunction(() => !document.querySelector("#search-stale").hidden);
      assert(
        await page.$eval("#search-scope", (node) => node.value) === "selected",
        "相同数量的新绑定仍应标记旧结果",
      );
      assert(
        await page.$$eval(
          '.result-page[data-page-id="a"] .result-block',
          (nodes) => nodes.length,
        ) === 3,
        "默认只显示三段",
      );
      await page.focus("#search-query");
      await page.keyboard.press("ArrowDown");
      assert(
        await page.evaluate(() => document.activeElement?.dataset.blockId) === "a1",
        "向下应进入首段",
      );
      await page.keyboard.press("Space");
      assert(
        await page.$eval('.result-block[data-block-id="a1"] input', (node) => node.checked),
        "空格应勾选当前段",
      );
      await page.select('.result-block[data-block-id="a1"] [data-role="hit-index"]', "a1-h2");
      await page.click("#select-visible");
      assert(
        await page.$eval(
          '.result-block[data-block-id="a1"] [data-role="hit-index"]',
          (node) => node.value,
        ) === "a1-h2",
        "重新渲染应保留命中位置",
      );
      await page.click('.result-block[data-block-id="a1"] [data-action="locate"]');
      await page.waitForFunction(() => __fixture.calls.some((item) => item.action === "locate"));
      assert(
        await page.evaluate(() =>
          __fixture.calls.find((item) => item.action === "locate").hitId
        ) === "a1-h2",
        "定位应使用用户选择的命中",
      );
      await page.click('.result-page[data-page-id="a"] [data-action="show-more"]');
      assert(
        await page.$eval(
          '.result-block[data-block-id="a1"] [data-role="hit-index"]',
          (node) => node.value,
        ) === "a1-h2",
        "展开重绘时应保留命中位置",
      );
      assert(
        !(await page.$eval('.result-block[data-block-id="a4"] input', (node) => node.checked)),
        "新展开内容不能自动勾选",
      );
      await page.click("#preview-excerpts");
      await page.waitForFunction(() => document.querySelector("#extract-content").value.length > 0);
      await page.setViewport({ width: 195, height: 422 });
      const dialogLines = await page.evaluate(() => {
        const title = document.querySelector("#extract-title"),
          close = document.querySelector('[data-action="close-extract"]');
        title.textContent = "Markdown con fuentes";
        close.textContent = "Cerrar";
        const lines = (node, start, end) => {
          const range = document.createRange();
          range.setStart(node.firstChild, start);
          range.setEnd(node.firstChild, end);
          return range.getClientRects().length;
        };
        return {
          markdown: lines(title, 0, 8),
          fuentes: lines(title, 13, 20),
          close: lines(close, 0, 6),
          titleRight: title.getBoundingClientRect().right,
          closeRight: close.getBoundingClientRect().right,
          viewport: document.documentElement.clientWidth,
        };
      });
      assert(
        dialogLines.markdown === 1 && dialogLines.fuentes === 1 && dialogLines.close === 1 &&
          dialogLines.titleRight <= dialogLines.viewport &&
          dialogLines.closeRight <= dialogLines.viewport,
        `窄屏标题与关闭按钮不可拆词或溢出：${JSON.stringify(dialogLines)}`,
      );
      await page.setViewport({ width: 1000, height: 720 });
      await page.evaluate(() =>
        __fixture.push({
          type: "invalidated",
          sessionId: "s1",
          generation: 1,
          pageId: "c",
          attemptId: 1,
          reason: "SOURCE_CHANGED",
        })
      );
      assert(
        await page.$eval("#extract-content", (node) => node.value) === "> synthetic\n",
        "不相关页面失效不能清除当前预览",
      );
      await page.click('[data-action="copy-extract"]');
      await page.waitForFunction(() =>
        document.querySelector("#extract-status").textContent.includes("SourceChanged")
      );
      assert(
        await page.$eval("#extract-content", (node) => node.value) === "",
        "失效后旧正文必须清除",
      );
      assert(
        await page.$eval('[data-action="select-text"]', (node) => node.disabled),
        "失效后不能手动选择旧文本",
      );
      assert(await page.evaluate(() => __fixture.writes.length) === 0, "二次校验失败不能写剪贴板");
      await page.click('[data-action="retry-extract"]');
      await page.waitForFunction(() => document.querySelector("#extract-content").value.length > 0);
      await page.evaluate(() => {
        __fixture.changed = false;
      });
      await page.click('[data-action="copy-extract"]');
      await page.waitForFunction(() => __fixture.writes.length === 1);
      assert(
        await page.evaluate(() =>
          __fixture.calls.filter((item) => item.action === "confirmExtract").length
        ) === 2,
        "每次输出前应重新核验",
      );
      await page.click('[data-action="close-extract"]');
      await page.click('.result-block[data-block-id="a4"] input');
      await page.click("#preview-excerpts");
      await page.waitForFunction(() => document.querySelector("#extract-content").value.length > 0);
      await page.evaluate(() => {
        URL.createObjectURL = () => "blob:synthetic";
        URL.revokeObjectURL = () => {};
        HTMLAnchorElement.prototype.click = () => {};
      });
      await page.click('[data-action="download-extract"]');
      await page.waitForFunction(() =>
        document.querySelector("#extract-status").textContent === "tabFullTextDownloadStarted"
      );
      await page.click('[data-action="close-extract"]');
      await page.click("#clear-results");
      assert(
        await page.$eval("#replace-dialog", (node) => node.open),
        "仅发起下载不能假定已保存并丢弃未导出勾选",
      );
      await page.click('[data-action="cancel-replace"]');
      await page.click("#preview-excerpts");
      await page.waitForFunction(() => document.querySelector("#extract-content").value.length > 0);
      await page.evaluate(() =>
        __fixture.push({
          type: "invalidated",
          sessionId: "s1",
          generation: 1,
          pageId: "a",
          attemptId: 1,
          reason: "SOURCE_CHANGED",
        })
      );
      assert(
        await page.$eval("#extract-content", (node) => node.value) === "",
        "来源撤销必须移除预览",
      );
      assert(
        await page.$eval('[data-action="copy-extract"]', (node) => node.disabled),
        "来源撤销必须禁止旧预览输出",
      );
      assert(
        await page.$eval('.result-page[data-page-id="a"]', (node) => node.dataset.status) ===
          "failed",
        "来源失效应转为未完成",
      );
      await page.click('[data-action="close-extract"]');
      await page.setViewport({ width: 195, height: 422 });
      const narrow = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        query: document.querySelector("#search-query").getBoundingClientRect().width,
        overflow: [...document.querySelectorAll("body *")].map((node) => ({
          tag: node.tagName,
          id: node.id,
          cls: node.className,
          right: node.getBoundingClientRect().right,
        })).filter((node) => node.right > document.documentElement.clientWidth + 1).slice(0, 12),
      }));
      assert(
        narrow.scrollWidth <= narrow.width + 1 && narrow.query > 60,
        `窄屏输入及结果不得横向溢出：${JSON.stringify(narrow)}`,
      );
      await page.setViewport({ width: 1000, height: 720 });
      await page.click("#search-submit");
      await page.waitForFunction(() => document.body.dataset.sessionState === "searching");
      await page.evaluate(() => {
        for (const [pageId, tabOrder] of [["a", 0], ["b", 1], ["c", 2]]) {
          __fixture.push({
            type: "pageResult",
            sessionId: "s1",
            generation: 1,
            page: {
              pageId,
              tabOrder,
              windowOrder: 0,
              title: `Page ${pageId}`,
              attemptId: 1,
              status: "skipped",
              reason: "RESTRICTED",
              blocks: [],
              matchCount: 0,
            },
          });
        }
      });
      await page.waitForFunction(() =>
        document.querySelector("#search-empty strong")?.textContent === "tabFullTextNoEligible"
      );
      assert(
        await page.$eval("#search-empty strong", (node) => node.textContent) ===
          "tabFullTextNoEligible",
        "全部不可读应提示没有可搜索页面",
      );
      assert(
        !(await page.$eval(
          "#search-summary",
          (node) => node.textContent.includes("tabFullTextHits"),
        )),
        "未读取时不能报告确切零命中",
      );
      await page.click("#search-submit");
      await page.waitForFunction(() => document.body.dataset.sessionState === "searching");
      await page.evaluate(() => {
        document.querySelector("#search-query").focus({ preventScroll: true });
        globalThis.scrollTo(0, 0);
        // 首屏停留在搜索框，后面的标签先返回，前面的标签随后插入。
        for (const [pageId, tabOrder, amount] of [["b", 1, 41], ["a", 0, 60], ["c", 2, 0]]) {
          const blocks = Array.from(
            { length: amount },
            (_, index) => ({
              blockId: `${pageId}-${index}`,
              snippets: [{
                text: "test",
                spans: [{ start: 0, end: 4, hitId: `${pageId}-${index}-hit` }],
              }],
              hitIds: [`${pageId}-${index}-hit`],
            }),
          );
          __fixture.push({
            type: "pageResult",
            sessionId: "s1",
            generation: 1,
            page: {
              pageId,
              tabOrder,
              windowOrder: 0,
              title: `Page ${pageId}`,
              attemptId: 1,
              status: "complete",
              blocks,
              matchCount: amount,
            },
          });
        }
      });
      assert(
        await page.evaluate(() =>
          globalThis.scrollY === 0 && document.activeElement?.id === "search-query"
        ),
        "首屏乱序回包不能让搜索框自行滚出视口",
      );
      const beforeA = await page.$$eval(
        '.result-page[data-page-id="a"] .result-block',
        (nodes) => nodes.length,
      );
      const moreA = '.result-page[data-page-id="a"] [data-action="show-more"]';
      await page.focus(moreA);
      await page.keyboard.press("Enter");
      assert(
        await page.evaluate(() => {
          const row = document.activeElement;
          const rect = row.getBoundingClientRect();
          return row.matches('.result-block[data-block-id="a-3"]') &&
            rect.top >= 0 && rect.bottom <= innerHeight;
        }),
        "键盘展开后应聚焦第一条新显示的段落，并保证它在视口内",
      );
      await page.keyboard.press("Tab");
      assert(
        await page.evaluate(() =>
          document.activeElement.matches('[data-role="select-block"][data-block-id="a-3"]')
        ),
        "展开后按 Tab 应进入同一段的复选框",
      );
      await page.focus(moreA);
      await page.keyboard.press("Space");
      assert(
        await page.evaluate((selector) => {
          const button = document.activeElement;
          const rect = button.getBoundingClientRect();
          return button.matches(selector) && button.getAttribute("aria-expanded") === "false" &&
            rect.top >= 0 && rect.bottom <= innerHeight;
        }, moreA),
        "键盘收起后焦点应留在可见的展开按钮上",
      );
      await page.click(moreA);
      const afterA = await page.$$eval(
        '.result-page[data-page-id="a"] .result-block',
        (nodes) => nodes.length,
      );
      const hit = await page.evaluate(() => {
        const node = document.querySelector(
          '.result-page[data-page-id="a"] [data-action="show-more"]',
        );
        const rect = node.getBoundingClientRect(),
          target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          target: target?.outerHTML?.slice(0, 150),
        };
      });
      assert(
        afterA === 60,
        `第一组应展开 60 段，操作前 ${beforeA}、操作后 ${afterA}，命中 ${JSON.stringify(hit)}`,
      );
      await page.click('.result-page[data-page-id="b"] [data-action="show-more"]');
      assert(
        await page.$$eval(
          '.result-page[data-page-id="a"] .result-block',
          (nodes) => nodes.length,
        ) === 60,
        "第二组展开不应收起第一组",
      );
      await page.click("#select-visible");
      const extractions = await page.evaluate(() =>
        __fixture.calls.filter((item) => item.action === "extract").length
      );
      assert(
        await page.$eval("#selection-status", (node) => node.textContent) ===
          "tabFullTextSelectionLimit",
        `超过 100 段时应在选择条明确提示调整：${
          JSON.stringify(
            await page.evaluate(() => ({
              text: document.querySelector("#selection-status").textContent,
              selected: document.querySelector("#selected-count").textContent,
              checks: [...document.querySelectorAll('[data-role="select-block"]')].filter((item) =>
                item.checked
              ).length,
              visible: document.querySelectorAll(".result-block").length,
            })),
          )
        }`,
      );
      assert(
        await page.$eval("#preview-excerpts", (node) => node.disabled),
        "超限时应禁止预览",
      );
      assert(
        await page.evaluate(() =>
          __fixture.calls.filter((item) => item.action === "extract").length
        ) === extractions,
        "超限时不能发送摘录请求",
      );
      await page.click("#select-visible");
      await page.evaluate(() => {
        __fixture.pageCount = 200;
      });
      await page.click("#search-submit");
      await page.waitForFunction(() => document.body.dataset.sessionState === "searching");
      const rendering = await page.evaluate(() => {
        const original = Element.prototype.getBoundingClientRect;
        let measures = 0;
        Element.prototype.getBoundingClientRect = function () {
          if (this.classList.contains("result-page")) measures++;
          return original.call(this);
        };
        const started = performance.now();
        try {
          for (let index = 0; index < 200; index++) {
            const pageId = `p${index}`, blockId = `block${index}`, hitId = `hit${index}`;
            __fixture.push({
              type: "pageResult",
              sessionId: "s1",
              generation: 1,
              page: {
                pageId,
                tabOrder: index,
                windowOrder: 0,
                title: `Page ${index}`,
                attemptId: 1,
                status: "complete",
                blocks: [{
                  blockId,
                  hitIds: [hitId],
                  snippets: [{ text: "test", spans: [{ start: 0, end: 4, hitId }] }],
                }],
                matchCount: 1,
              },
            });
          }
          return {
            measures,
            milliseconds: performance.now() - started,
            pages: document.querySelectorAll("#matched-pages .result-page").length,
          };
        } finally {
          Element.prototype.getBoundingClientRect = original;
        }
      });
      console.log(
        `200 个合成结果：${
          rendering.milliseconds.toFixed(1)
        } ms，卡片测量 ${rendering.measures} 次`,
      );
      assert(
        rendering.pages === 200 && rendering.measures <= 800,
        `200 页渐进绘制不应反复测量全部卡片：${JSON.stringify(rendering)}`,
      );
      await page.waitForFunction(() => !document.querySelector("#select-visible").disabled);
      await page.click("#select-visible");
      await page.click("#clear-results");
      assert(await page.$eval("#replace-dialog", (node) => node.open), "未导出选择应等待确认");
      await page.click('[data-action="cancel-replace"]');
      await page.click("#select-visible");
      await page.click("#search-submit");
      await page.waitForFunction(() =>
        !document.querySelector("#search-stop").hidden &&
        !document.querySelector("#search-stop").disabled
      );
      const stopHit = await page.$eval("#search-stop", (node) => {
        const rect = node.getBoundingClientRect();
        return {
          visible: rect.width > 0 && rect.height > 0,
          hit:
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === node,
        };
      });
      assert(
        stopHit.visible && stopHit.hit,
        `停止按钮必须可见且中心可命中：${JSON.stringify(stopHit)}`,
      );
      await page.click("#search-stop");
      await page.waitForFunction(() => document.body.dataset.sessionState === "stopped");
      assert(
        await page.evaluate(() => __fixture.calls.some((item) => item.action === "cancel")),
        "停止按钮应发送取消",
      );
      assert(
        await page.$$eval(
          '#unfinished-pages .result-page[data-status="cancelled"]',
          (nodes) => nodes.length,
        ) === 200,
        "200 个待处理页均应立即进入停止状态",
      );
      await page.evaluate(() =>
        __fixture.push({
          type: "pageResult",
          sessionId: "s1",
          generation: 1,
          page: { pageId: "p0", attemptId: 1, status: "complete", blocks: [], matchCount: 0 },
        })
      );
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      assert(
        await page.$eval("body", (node) => node.dataset.sessionState) === "stopped",
        "停止后迟到结果不能恢复扫描状态",
      );
      await page.evaluate(() => {
        __fixture.startMode = "delayed-cancel";
      });
      await page.click("#search-submit");
      await page.waitForFunction(() =>
        !document.querySelector("#search-stop").hidden &&
        !document.querySelector("#search-stop").disabled
      );
      const heldStartId = await page.evaluate(() => __fixture.heldStart.id);
      await page.click("#search-stop");
      await page.waitForFunction(() => document.body.dataset.sessionState === "stopped");
      assert(
        await page.evaluate(
          (id) =>
            __fixture.calls.some((item) => item.action === "cancelStart" && item.requestId === id),
          heldStartId,
        ),
        "启动尚未返回时应取消同一启动请求",
      );
      await page.evaluate(() => {
        __fixture.startMode = "race";
      });
      await page.click("#search-submit");
      await page.waitForFunction(() =>
        !document.querySelector("#search-stop").hidden &&
        !document.querySelector("#search-stop").disabled
      );
      const newStartId = await page.evaluate(() => __fixture.heldStart.id);
      assert(newStartId !== heldStartId, "后续启动必须使用新编号");
      const cancelledBefore = await page.evaluate(() =>
        __fixture.calls.filter((item) => item.action === "cancel").length
      );
      await page.click("#search-stop");
      await page.waitForFunction(
        (count) => __fixture.calls.filter((item) => item.action === "cancel").length > count,
        {},
        cancelledBefore,
      );
      await page.waitForFunction(() => document.body.dataset.sessionState === "stopped");
      await page.evaluate(() => {
        __fixture.push({ id: __fixture.lateCancelId, ok: true, value: {} });
        __fixture.push({ id: __fixture.oldStart.id, ok: true, value: __fixture.oldStart.value });
      });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      assert(
        await page.$eval("body", (node) => node.dataset.sessionState) === "stopped",
        "旧启动和旧取消迟到不得覆盖新会话",
      );
      await page.evaluate(() => document.querySelector("#replace-dialog").showModal());
      await page.evaluate(() =>
        __fixture.push({ type: "sessionEnded", sessionId: "s1", generation: 1, reason: "TIMEOUT" })
      );
      assert(!(await page.$eval("#replace-dialog", (node) => node.open)), "失效时应关闭待确认操作");
      assert(
        await page.$eval("#search-query", (node) => node.value) === "",
        "会话撤销必须清除查询",
      );
      assert(
        await page.$eval("#search-results", (node) => node.dataset.state) === "disconnected",
        "撤销应显示断连状态",
      );
      assert(
        await page.$eval("#search-message", (node) => node.textContent) === "tabFullTextExpired",
        "空闲超时应提示重开",
      );
    } finally {
      await browser.close();
      await Deno.remove(profile, { recursive: true });
    }
  },
});
