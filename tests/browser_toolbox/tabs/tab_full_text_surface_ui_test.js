// SPDX-License-Identifier: GPL-3.0-or-later
// 在独立无头浏览器中用本地合成端口验证结果页，不访问用户标签或网络。
import puppeteer from "npm:puppeteer";

const root = new URL("../../../", import.meta.url);
const files = new Map();
for (
  const path of [
    "pages/tab_full_text_search.html",
    "pages/tab_full_text_search/tab_full_text_search.css",
    "pages/theme_tokens.css",
    "pages/tab_full_text_search/tab_full_text_search.js",
    "pages/tab_full_text_search/state.js",
    "lib/browser_toolbox/tools/smart_selection.js",
    "lib/browser_toolbox/shared/value_utils.js",
    "lib/browser_toolbox/settings/settings_storage.js",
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
              `globalThis.BrowserToolboxI18n={message:k=>k==="tabFullTextClipsCountdown"?"{time}":k,applyStoredLocale:async()=>{globalThis.__locale=await BrowserToolboxSettingsStorageInstance.getStoredLocale()}};`,
          });
        }
        if (path === "/lib/browser_toolbox/shared/theme.js") {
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
        // 仅摘录场景控制时钟。原场景继续使用真实时间和不带期限的旧回包。
        const clipsMode = location.search === "?clips" || location.search === "?clips&manage";
        if (clipsMode) {
          fake.now = Date.now();
          Date.now = () => fake.now;
          fake.deadline = fake.now + 600000;
          fake.seq = 0;
          fake.version = 0;
          fake.snapshot = (groups) => {
            fake.groups = groups;
            return { version: ++fake.version, groups: structuredClone(groups) };
          };
          fake.add = (ids, age = 0, transit = 0) => {
            fake.deadline = fake.now + 600000 - age;
            const groups = ids.map((group) => group.map((id) => ({
              id,
              title: id,
              url: "https://fixture.invalid/",
              text: id === "long" ? "长段落内容\n".repeat(200) : "摘录正文",
            })));
            const value = fake.snapshot(groups);
            fake.now += transit;
            fake.push({ type: "clipsAdded", idleDeadline: fake.deadline, value });
          };
          fake.resume = (elapsed) => {
            fake.now += elapsed;
            document.dispatchEvent(new Event("visibilitychange"));
          };
          HTMLAnchorElement.prototype.click = function () {
            fake.download = this.download;
          };
        }
        fake.probes = [];
        fake.activity = 0;
        for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "input", "change"]) {
          document.addEventListener(type, (event) => {
            if (event.isTrusted) fake.activity++;
          }, { capture: true, passive: true });
        }
        const originalInterval = globalThis.setInterval.bind(globalThis);
        globalThis.setInterval = (callback, delay, ...args) => {
          if (delay === 20000) {
            // 并发续期场景单独触发原回调，避免把主动续期算进周期探针。
            if (clipsMode) fake.periodicBeat = callback;
            // 只给测试主动触发的两次周期回调记账。所有自动心跳仍由真实时钟调度并保留在 calls。
            fake.heartbeat = async () => {
              const index = fake.calls.length;
              await callback();
              const sent = fake.calls.slice(index).filter((item) => item.action === "heartbeat");
              if (sent.length !== 1) throw new Error("每次周期回调必须且只能发一条心跳");
              fake.probes.push(sent[0]);
            };
          }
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
          onDisconnect: { addListener: (listener) => fake.disconnect = listener },
          disconnect() {
            fake.closed = true;
          },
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
            if (message.action === "editClips") {
              const groups = fake.groups.filter(([piece]) => piece.id !== message.clipId);
              if (
                message.command !== "delete" || message.version !== fake.version ||
                groups.length !== fake.groups.length - 1
              ) {
                queueMicrotask(() => fake.push({ id: message.id, ok: false, code: "SOURCE_CHANGED" }));
                return;
              }
              value = fake.snapshot(groups);
            }
            if (["previewClips", "confirmClips"].includes(message.action)) {
              value = { previewId: "collection", markdown: "> 摘录正文\n" };
            }
            const reply = { id: message.id, ok: true, value };
            if (clipsMode && ["init", "heartbeat"].includes(message.action)) {
              if (message.action === "heartbeat" && message.activitySeq > fake.seq) {
                fake.seq = message.activitySeq;
                fake.deadline = fake.now + 600000;
              }
              reply.idleDeadline = fake.deadline;
              if (message.action === "heartbeat" && fake.holdNextBeat) {
                fake.holdNextBeat = false;
                fake.oldReply = reply;
                return;
              }
            }
            if (location.search === "?clips&manage" && message.action === "init") {
              // 同一任务连送 init 与管理定位，模拟页面尚未消费初始化回执。
              queueMicrotask(() => {
                fake.push(reply);
                fake.push({ type: "showClips" });
                fake.beforeReadyHidden = document.querySelector("#empty-clips").hidden;
              });
            } else queueMicrotask(() => fake.push(reply));
          },
        };
        globalThis.chrome = {
          runtime: {
            connect: () => port,
            sendMessage: (message) => {
              (fake.restarts ||= []).push(message);
              return Promise.resolve({ ok: true, reused: false });
            },
          },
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
      const beforeTyping = await page.evaluate(() => __fixture.activity);
      await page.type("#search-query", "test");
      // 范围点击和逐键输入可能跨过一秒的活动上报间隔。核实最后一次输入已自动上报，
      // 再独立检查周期心跳，防止把较早的点击当作输入，也不因两次上报相邻而错过等待条件。
      await page.waitForFunction((before) =>
        __fixture.activity > before && __fixture.calls.some((item) =>
          item.action === "heartbeat" && item.activitySeq === __fixture.activity
        ), {}, beforeTyping);
      await page.evaluate(() => __fixture.heartbeat());
      assert(
        await page.evaluate((before) => {
          const { activity, probes, calls } = __fixture;
          const beats = calls.filter((item) => item.action === "heartbeat");
          return probes.length === 2 && probes[0].activitySeq === 0 &&
            probes[1].activitySeq > before &&
            probes[1].activitySeq === activity && beats.at(-1) === probes[1] &&
            beats.every(({ activitySeq }, index) =>
              Number.isSafeInteger(activitySeq) && (index === 0 ? activitySeq === 0
                : activitySeq > 0 && activitySeq >= beats[index - 1].activitySeq)
            );
        }, beforeTyping),
        "真实输入应更新活动序号，自动和周期心跳均应携带最新序号且不能倒退",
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
          "mouse_options.html?toolsTab=tools#toolsOverview",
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
        __fixture.push({
          type: "sessionEnded", sessionId: "s1", generation: 1, reason: "TIMEOUT", restartAllowed: true,
        })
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
      assert(await page.evaluate(() => {
        document.querySelector("#restart-search").click();
        return __fixture.closed && !__fixture.restarts &&
          !document.querySelector("#restart-search").hidden &&
          !document.querySelector("#edit-draft") &&
          document.querySelector("#preview-excerpts").disabled;
      }), "仅保留统一预览按钮，过期和脚本点击均不得自动重开");
      await page.click("#restart-search");
      assert(await page.evaluate(() => {
        __fixture.push({ type: "selectionOffered", count: 2 });
        return JSON.stringify(__fixture.restarts) ===
            JSON.stringify([{ handler: "browserToolbox.restartTextSearch" }]) &&
          document.querySelector("#restart-search").disabled &&
          document.querySelector("#selection-offer").hidden &&
          document.querySelector("#search-query").readOnly &&
          document.body.dataset.sessionState === "disconnected";
      }), "只请求一次空白搜索，旧页不得重新接收消息");
      await checkClips(page);
    } finally {
      await browser.close();
      await Deno.remove(profile, { recursive: true });
    }
  },
});

async function checkClips(page) {
  const cdp = await page.createCDPSession();
  const guard = async (expected, stage) => {
    // 查询真实监听器，避免只检验弹窗结果而漏掉空列表仍常驻监听器的情况。
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: "getEventListeners(window).beforeunload?.length ?? 0",
      includeCommandLineAPI: true,
      returnByValue: true,
    });
    assert(result.value === Number(expected), `${stage}：离开监听器数量异常 ${result.value}`);
  };
  const ready = async () => {
    await page.waitForFunction(() =>
      __fixture.heartbeat && !document.querySelector("#search-scope option[value=all]").disabled
    );
    await guard(false, "空列表");
  };
  const empty = async (stage) => {
    assert(
      await page.evaluate(() =>
        !document.querySelector("#clips-list").childElementCount &&
        document.querySelector("#selection-clips").hidden &&
        document.querySelector("#clips-expiry").hidden &&
        !document.querySelector("#extract-content").value
      ),
      `${stage}后必须清除正文、预览和提醒`,
    );
    await guard(false, stage);
  };
  const url = "https://fixture.invalid/pages/tab_full_text_search.html?clips";
  await page.goto(url + "&manage");
  await ready();
  assert(await page.evaluate(() => {
    if (!__fixture.beforeReadyHidden || document.activeElement?.id !== "empty-clips") return false;
    const calls = __fixture.calls.length;
    __fixture.push({ type: "showClips" });
    return document.activeElement?.id === "empty-clips" &&
      document.querySelector("#selection-clips").hidden && __fixture.calls.length === calls;
  }), "空摘录集只定位说明，不能发起搜索或新建内容");
  await guard(false, "空摘录集");
  assert(await page.evaluate(() => {
    __fixture.add([["first"]]);
    const panel = document.querySelector("#selection-clips");
    panel.open = false;
    const note = panel.querySelector(".clip-note");
    note.value = "已有备注";
    const calls = __fixture.calls.length;
    __fixture.push({ type: "showClips" });
    return document.querySelector("#empty-clips").hidden && panel.open &&
      document.activeElement?.id === "clips-summary" && note.isConnected &&
      note.value === "已有备注" && __fixture.calls.length === calls;
  }), "复用已有摘录集应展开和聚焦，保留原备注且不自动执行操作");
  assert(await page.evaluate(() => {
    const note = document.querySelector(".clip-note");
    note.focus();
    note.setSelectionRange(1, 3);
    __fixture.push({ type: "showClips" });
    return document.activeElement === note && note.selectionStart === 1 && note.selectionEnd === 3;
  }), "再次定位不能打断正在编辑的备注");
  await page.evaluate(() => __fixture.push({ type: "clipsRevoked", value: __fixture.snapshot([]) }));
  await empty("管理入口复用后撤销摘录");
  assert(await page.evaluate(() => {
    __fixture.now = __fixture.deadline + 1;
    __fixture.push({ type: "showClips" });
    return __fixture.closed && document.querySelector("#empty-clips").hidden;
  }), "闲置到期后迟到的定位不能恢复摘录或空态");
  await empty("闲置后拒绝定位");
  await page.goto(url);
  await ready();
  await page.evaluate(() => __fixture.push({
    type: "sessionEnded", sessionId: null, generation: 0, reason: "TIMEOUT", restartAllowed: false,
  }));
  assert(await page.evaluate(() => __fixture.closed && document.querySelector("#restart-search").hidden &&
    document.querySelector("#search-message").textContent === "tabFullTextDisconnected"),
    "打开流程超时不应提供重新授权入口");
  await page.goto(url);
  await ready();
  // 消息在加入后 30 秒送达，不能从收到消息的时刻重新计算十分钟。
  await page.evaluate(() => {
    __fixture.add([["one"]], 30000);
    document.querySelector("#selection-clips").open = false;
    __fixture.resume(449000);
  });
  await guard(true, "加入摘录");
  assert(await page.$eval("#clips-expiry", (node) => node.hidden), "八分钟前不应预警");
  await page.evaluate(() => __fixture.resume(1000));
  const warning = async (time = "2:00") => {
    await page.waitForSelector("#clips-expiry", { visible: true });
    assert(
      await page.evaluate((expected) =>
        !document.querySelector("#clips-expiry").closest("details") &&
        document.querySelector("#clips-countdown").textContent.trim() === expected, time
      ),
      "收起列表后仍应在外部显示倒计时",
    );
  };
  await warning();
  await page.evaluate(async () => {
    await __fixture.heartbeat();
    __fixture.resume(1000);
  });
  await warning("1:59");
  assert(await page.evaluate(() => __fixture.seq === 0), "恢复可见和周期心跳不能制造活动");
  await page.click("#keep-clips");
  await page.waitForFunction(() => __fixture.seq > 0 && document.querySelector("#clips-expiry").hidden);
  await page.evaluate(() => __fixture.resume(480000));
  await warning();
  await page.click("#save-clips");
  await page.waitForFunction(() => document.querySelector("#extract-content").value === "> 摘录正文\n");
  assert(
    await page.evaluate(() => {
      const dialog = document.querySelector("#extract-dialog");
      const title = dialog.querySelector("#extract-title");
      const close = dialog.querySelector('[data-action="close-extract"]').getBoundingClientRect();
      return dialog.open && title.textContent.trim() &&
        dialog.querySelector("#extract-content").getAttribute("aria-labelledby") === title.id &&
        !dialog.querySelector('label[for="extract-content"]') &&
        close.left >= title.getBoundingClientRect().right &&
        close.top < title.getBoundingClientRect().bottom;
    }),
    "预览应共用一个标题作为编辑区名称，关闭按钮位于标题右侧",
  );
  for (const [action, status] of [
    ["download-extract", "DownloadStarted"],
    ["copy-extract", "Copied"],
    ["open-draft", "DraftOpened"],
  ]) {
    await page.click(`[data-action="${action}"]`);
    await page.waitForFunction((key) =>
      document.querySelector("#extract-status").textContent === "tabFullText" + key, {}, status);
    await guard(true, action);
  }
  assert(
    await page.evaluate(() =>
      __fixture.download && __fixture.writes[0] === "> 摘录正文\n" &&
      __fixture.calls.some((call) => call.action === "openClipsDraft") &&
      __fixture.calls.filter((call) => call.action === "confirmClips").length === 3
    ),
    "下载、复制和手工稿都应实际经过摘录核验",
  );
  await page.click('[data-action="close-extract"]');
  await page.evaluate(() => {
    __fixture.push({ type: "clipsRevoked", value: __fixture.snapshot([]) });
  });
  await empty("撤权清空");

  await page.evaluate(() => __fixture.add([["long", "second"], ["note"], ["plain"]]));
  const toggle = "#clips-list blockquote + button.clip-toggle";
  await page.waitForSelector("blockquote.is-collapsed + button.clip-toggle");
  await page.click(toggle);
  assert(
    await page.evaluate(() => {
      const quote = document.querySelector("#clips-list blockquote");
      const list = document.querySelector("#clips-list");
      return !quote.classList.contains("is-collapsed") &&
        quote.scrollHeight <= quote.clientHeight + 1 &&
        list.scrollHeight > list.clientHeight && ["auto", "scroll"].includes(getComputedStyle(list).overflowY);
    }),
    "长文展开后只能由列表滚动",
  );
  await page.click(toggle);
  assert(await page.$("blockquote.is-collapsed + button.clip-toggle"), "长文可再次收起");
  await page.focus(toggle);
  await page.keyboard.press("Enter");
  assert(
    await page.$eval(toggle, (button) =>
      button.getAttribute("aria-expanded") === "true" &&
      document.activeElement === button.previousElementSibling &&
      !button.previousElementSibling.classList.contains("is-collapsed")
    ),
    "键盘展开长文应聚焦正文",
  );
  await page.keyboard.press("Tab");
  assert(await page.$eval(toggle, (button) => button === document.activeElement), "正文后可回到收起按钮");
  await page.keyboard.press("Space");
  assert(
    await page.$eval(toggle, (button) =>
      button.getAttribute("aria-expanded") === "false" && document.activeElement === button &&
      button.previousElementSibling.classList.contains("is-collapsed")
    ),
    "键盘收起长文应保留按钮焦点",
  );
  await page.type('[data-piece-id="note"]', "memo");
  const remove = (id) => page.click(`[data-clip-id="${id}"] [data-action="delete"]`);
  const edits = () => page.evaluate(() =>
    __fixture.calls.filter((call) => call.action === "editClips").map((call) => call.clipId)
  );
  for (const id of ["long", "note"]) {
    const before = await edits();
    await remove(id);
    assert(await page.$eval("#clip-delete-dialog", (node) => node.open), "合并组或备注须确认");
    assert(await page.evaluate(() => {
      const focused = document.activeElement;
      __fixture.push({ type: "showClips" });
      return document.querySelector("#clip-delete-dialog").open && document.activeElement === focused &&
        document.querySelector("#empty-clips").hidden;
    }), "管理入口不能打断删除确认");
    await page.click("#cancel-clip-delete");
    assert(
      (await edits()).length === before.length &&
        await page.$eval('[data-piece-id="note"]', (node) => node.value === "memo"),
      "取消删除不能提交操作或丢失备注",
    );
    await remove(id);
    await page.click("#confirm-clip-delete");
    await page.waitForSelector(`[data-clip-id="${id}"]`, { hidden: true });
    const after = await edits();
    assert(after.length === before.length + 1 && after.at(-1) === id, "确认仅删除目标组一次");
    await guard(true, "仍有摘录");
  }
  await remove("plain");
  assert((await edits()).join() === "long,note,plain", "无备注单条直接删除");
  await empty("删除最后一条");

  await page.evaluate(() => __fixture.add([["refresh"]]));
  await page.type(".clip-note", "retain");
  await page.evaluate(() => {
    globalThis.addEventListener("pagehide", () => {
      sessionStorage.cleaned = String(
        __fixture.closed && !document.querySelector("#clips-list").childElementCount,
      );
    });
  });
  // 使用真实浏览器离开对话框，先取消，再确认并核实旧文档执行了销毁。
  // 取消刷新不会产生新文档的 load 事件，单独等待对话框处理完毕。
  const cancelled = new Promise((resolve, reject) => {
    const unexpected = () => reject(new Error("刷新前没有离开确认"));
    page.once("load", unexpected);
    page.once("dialog", (dialog) => {
      page.off("load", unexpected);
      dialog.dismiss().then(() => resolve(dialog.type()), reject);
    });
  });
  const [, kind] = await Promise.all([cdp.send("Page.reload"), cancelled]);
  assert(kind === "beforeunload", "刷新有摘录的页面应触发离开确认");
  assert(
    await page.$eval(".clip-note", (node) => node.value === "retain" && !__fixture.closed),
    "取消刷新保留备注与端口",
  );
  await guard(true, "取消刷新");
  let confirmed = false;
  page.once("dialog", (dialog) => {
    confirmed = dialog.type() === "beforeunload";
    return dialog.accept();
  });
  await page.reload();
  assert(confirmed, "再次刷新仍须确认");
  await ready();
  assert(await page.evaluate(() => sessionStorage.cleaned === "true"), "确认刷新须销毁原会话");
  await empty("确认刷新");
  await page.evaluate(() => {
    __fixture.add([["disconnect"]]);
    __fixture.disconnect();
  });
  await empty("断连");
  assert(await page.$eval("#restart-search", (node) => node.hidden), "普通断连不能重开");
  await page.goto(url);
  await ready();
  await page.evaluate(() => __fixture.resume(480000));
  await empty("空会话进入最后两分钟");
  await page.evaluate(() => {
    __fixture.add([["expiry"]]);
    __fixture.resume(599000);
  });
  await warning("0:01");
  await guard(true, "过期前");
  await page.evaluate(() => __fixture.resume(1000));
  await empty("十分钟到期");
  assert(await page.evaluate(() => __fixture.closed && __fixture.seq === 0), "到期断连且未自动续期");

  const fresh = async () => {
    await page.goto(url);
    await ready();
  };
  await fresh();
  await page.evaluate(() => {
    __fixture.add([["keyboard"]]);
    __fixture.resume(480000);
  });
  await warning();
  for (const selector of ["#keep-clips", "#save-clips"]) {
    await page.$eval(selector, (button) => button.click());
    assert(
      await page.evaluate(() =>
        !document.querySelector("#clips-expiry").hidden &&
        !document.querySelector("#extract-dialog").open &&
        !__fixture.calls.some((call) => call.action === "previewClips") &&
        __fixture.seq === 0 && __fixture.deadline === __fixture.now + 120000
      ),
      `脚本点击 ${selector} 不能续期或打开预览`,
    );
  }
  await page.focus(".page-breadcrumb a");
  const tabTo = async (id, reverse = false) => {
    if (reverse) await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    if (reverse) await page.keyboard.up("Shift");
    assert(await page.evaluate(() => document.activeElement.id) === id, `应能通过键盘进入 ${id}`);
    await warning();
  };
  await tabTo("save-clips", true);
  await tabTo("keep-clips", true);
  await tabTo("save-clips");
  await tabTo("keep-clips", true);
  await page.evaluate(() => __fixture.heartbeat());
  assert(
    await page.evaluate(() => __fixture.seq === 0 && __fixture.deadline === __fixture.now + 120000),
    "Tab 和 Shift+Tab 导航不能制造活动",
  );

  // 后台已处理旧心跳，只延迟这一条响应。新心跳必须在旧响应释放前送达。
  await page.evaluate(() => {
    __fixture.holdNextBeat = true;
    __fixture.pendingBeat = __fixture.periodicBeat();
  });
  assert(
    await page.evaluate(() => __fixture.oldReply?.idleDeadline === __fixture.now + 120000),
    "应截住携带旧期限的心跳回包",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(() =>
    __fixture.seq > 0 && __fixture.deadline === __fixture.now + 600000 &&
    document.querySelector("#clips-expiry").hidden
  );
  await page.evaluate(async () => {
    __fixture.push(__fixture.oldReply);
    await __fixture.pendingBeat;
    __fixture.resume(480000);
  });
  await warning();
  await guard(true, "迟到的旧心跳不能缩短续期");
  await page.evaluate(() => __fixture.resume(120000));
  await empty("续期满十分钟");

  await fresh();
  await page.evaluate(() => {
    const fake = __fixture;
    fake.add([["first"]]);
    // 追加发生在旧期限前一秒，端口晚两秒投递。中途没有切回页面或定时器回调。
    fake.now = fake.deadline - 1000;
    fake.add([["first"], ["late"]], 0, 2000);
  });
  assert(
    await page.evaluate(() =>
      !__fixture.closed &&
      Array.from(document.querySelectorAll(".clip-group"), (row) => row.dataset.clipId).join() ===
        "first,late"
    ),
    "旧期限前成功的追加跨期限送达时仍应接收一次",
  );
  await page.evaluate(() => __fixture.resume(478000));
  await warning();
  assert(
    await page.evaluate(() => {
      const row = document.querySelector('[data-clip-id="late"]');
      const { version, groups, deadline } = __fixture;
      __fixture.push({ type: "clipsAdded", idleDeadline: deadline, value: { version, groups } });
      return row && row.isConnected && document.querySelectorAll('[data-clip-id="late"]').length === 1;
    }),
    "相同版本的追加重复送达不能再次渲染",
  );
  await page.evaluate(() => __fixture.resume(120000));
  await empty("按追加成功时刻到期");

  // 用同一无头浏览器的新空白标签遮住结果页，复核真实 visibilitychange 路径。
  await fresh();
  await page.evaluate(() => __fixture.add([["hidden"]]));
  const cover = await page.browser().newPage();
  try {
    await cover.bringToFront();
    assert(await page.evaluate(() => document.hidden), "遮挡后结果页应进入后台");
    await page.evaluate(() => __fixture.now += 483000);
    await page.bringToFront();
    await warning("1:57");
    await cover.bringToFront();
    assert(await page.evaluate(() => document.hidden), "结果页应再次进入后台");
    await page.evaluate(() => __fixture.now += 117000);
    await page.bringToFront();
    await page.waitForFunction(() => __fixture.closed);
    assert(await page.evaluate(() => __fixture.seq === 0), "切回标签不能自动续期");
    await empty("后台跨越原期限");
  } finally {
    await cover.close();
  }

  // 备注的 change 在失焦时才派发，不能吞掉到期提醒上的首次点击。
  await fresh();
  await page.evaluate(() => __fixture.add([["typing"]]));
  await page.type(".clip-note", "memo");
  await page.waitForFunction(() => __fixture.seq > 0 && __fixture.seq === __fixture.activity);
  await page.evaluate(() => __fixture.resume(480000));
  await warning();
  await page.click("#save-clips");
  assert(
    await page.evaluate(() => {
      const previews = __fixture.calls.filter((call) => call.action === "previewClips");
      return previews.length === 1 && previews[0].notes.join() === "memo" &&
        document.querySelector("#extract-dialog").open;
    }),
    "备注失焦后首次点击应带上原备注打开预览",
  );
  assert(await page.evaluate(() => {
    const focused = document.activeElement;
    const calls = __fixture.calls.length;
    __fixture.push({ type: "showClips" });
    return document.querySelector("#extract-dialog").open && document.activeElement === focused &&
      __fixture.calls.length === calls && !__fixture.download;
  }), "管理入口不能打断已有预览或引发下载");
  await page.evaluate(() => __fixture.resume(480000));
  await warning();
  await page.click("#extract-dialog #save-clips");
  assert(
    await page.evaluate(() =>
      !__fixture.download && document.activeElement?.dataset.action === "download-extract" &&
      __fixture.calls.filter((call) => call.action === "previewClips").length === 1
    ),
    "已有摘录预览只聚焦保存按钮，不再次请求或自动下载",
  );
  await page.evaluate(() => __fixture.disconnect());
  await empty("已有预览断连");

  const invalidate = (reason) => page.evaluate((reason) => {
    const fake = __fixture;
    if (reason === "撤权") fake.push({ type: "clipsRevoked", value: fake.snapshot([]) });
    else if (reason === "断连") fake.disconnect();
    else if (reason === "过期") fake.resume(600000);
    else fake.add([["target", "replacement"]]);
  }, reason);
  for (const reason of ["撤权", "断连"]) {
    await fresh();
    await page.evaluate(() => {
      __fixture.warningNode = document.querySelector("#clips-expiry");
      __fixture.add([["preview"]]);
    });
    await page.click("#preview-clips");
    await page.waitForFunction(() =>
      document.querySelector("#extract-dialog").open &&
      document.querySelector("#extract-content").value === "> 摘录正文\n" && __fixture.seq > 0
    );
    if (reason === "撤权") {
      const previous = await page.evaluate(() => {
        __fixture.resume(480000);
        return __fixture.seq;
      });
      await warning();
      assert(
        await page.evaluate(() =>
          document.querySelectorAll("#clips-expiry").length === 1 &&
          document.querySelector("#extract-dialog #clips-expiry") === __fixture.warningNode
        ),
        "预览闲置八分钟后应将同一提醒移入对话框",
      );
      await page.click("#extract-dialog #keep-clips");
      await page.waitForFunction((seq) =>
        __fixture.seq > seq && __fixture.deadline === __fixture.now + 600000 &&
        __fixture.warningNode.hidden, {}, previous);
      assert(
        await page.evaluate(() =>
          document.querySelector("#extract-dialog").open &&
          document.querySelector("#extract-content").value === "> 摘录正文\n"
        ),
        "主动续期应保持预览打开且正文完整",
      );
    }
    await invalidate(reason);
    await empty(`预览中${reason}`);
    assert(
      await page.evaluate(() => {
        const dialog = document.querySelector("#extract-dialog");
        for (const action of ["copy-extract", "download-extract", "open-draft"]) {
          const button = dialog.querySelector(`[data-action="${action}"]`);
          if (dialog.open && !button.disabled) return false;
          button.click();
        }
        return !__fixture.writes.length && !__fixture.download &&
          !__fixture.calls.some((call) => ["confirmClips", "openClipsDraft"].includes(call.action));
      }),
      `预览中${reason}后不能复制、下载或创建手工稿`,
    );
  }

  for (const reason of ["撤权", "断连", "过期", "新快照"]) {
    await fresh();
    await page.evaluate(() => __fixture.add([["target", "original"]]));
    await remove("target");
    assert(
      await page.evaluate(() => {
        __fixture.oldConfirm = document.querySelector("#confirm-clip-delete");
        return document.querySelector("#clip-delete-dialog").open && !__fixture.oldConfirm.disabled;
      }),
      `${reason}前应已打开删除确认`,
    );
    await invalidate(reason);
    assert(
      await page.$eval("#clip-delete-dialog", (dialog) => !dialog.open),
      `${reason}必须立即关闭旧确认`,
    );
    await page.evaluate(() => __fixture.oldConfirm.click());
    assert(!(await edits()).length, `${reason}后点击旧按钮不能发出删除请求`);
    if (reason === "新快照") {
      assert(
        await page.$('[data-clip-id="target"] [data-piece-id="replacement"]'),
        "同一组标识下的新内容不能被旧确认删除",
      );
      await guard(true, reason);
      await invalidate("撤权");
    }
    await empty(`删除确认中${reason}${reason === "新快照" ? "再撤权" : ""}`);
  }
  await cdp.detach();
}
