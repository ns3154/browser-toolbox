// SPDX-License-Identifier: GPL-3.0-or-later
// 统一队列按组启动独立无头浏览器。每组测试只接收本轮的临时资源。
import { deepStrictEqual, ok } from "node:assert/strict";
import { join, resolve } from "node:path";
import { bounded, startIsolatedBrowser } from "./tab_full_text_test_helpers.js";
import {
  checkResult,
  figures,
  groups,
  options,
  suitePath,
  toolId,
} from "./studio_tests/shared/plan.js";
import { checkJourney } from "./studio_tests/flows/coverage.js";
import { docsDiagnostic, docsRoutes, orders } from "./studio_tests/shared/docs.js";
import { clipboard, download, filename } from "./studio_tests/shared/io.js";

import {
  failure,
  incident,
  metrics as readMetrics,
  prepareDocsMetrics,
} from "./studio_tests/shared/observe.js";
function save(path, value) {
  Deno.writeTextFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

export async function execute(group, dir, diagnostic) {
  await Deno.mkdir(dir);
  const report = {
    group,
    started: new Date(),
    status: "运行中",
    assertions: [],
    shots: [],
    timings: [],
    downloads: [],
    external: [],
    sources: [],
    errors: [],
    incidents: [],
  };
  if (group === "G1") {
    report.manual = ["原生右键选区送入代码美化及票据一次消费。无头仅验证设置和选区复制粘贴。"];
  }
  const originTime = performance.now();
  let previous = originTime;
  const flush = () => save(join(dir, "result.json"), report);
  flush();
  const controller = new AbortController();
  const cleanup = [];
  const fail = (error) => {
    const detail = failure(error);
    report.errors.push(JSON.stringify(detail));
    console.error(group, detail);
  };
  let page, lastShotPage;
  try {
    const suite = diagnostic ?? await import("./studio_tests/" + suitePath(group));
    ok(typeof suite.run === "function", "缺少 run(ctx)");
    const temp = await Deno.makeTempDir({ prefix: "studio-" });
    cleanup.push(() => Deno.remove(temp, { recursive: true }));
    const fixtures = new Map();
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
      const html = fixtures.get(new URL(request.url).pathname);
      return html === undefined ? new Response(null, { status: 404 }) : new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    });
    cleanup.push(() => server.shutdown());
    const origin = "http://127.0.0.1:" + server.addr.port;
    const session = await startIsolatedBrowser(server.addr.port, ["--lang=zh-CN"]);
    cleanup.push(() => session.close());
    const { browser } = session;
    report.browser = await browser.version();
    // 只有受管的下载动作能开启临时落盘，避免未预期下载进入宿主目录。
    const client = await browser.target().createCDPSession();
    try {
      await client.send("Browser.setDownloadBehavior", { behavior: "deny" });
    } finally {
      await client.detach();
    }
    const service = browser.targets().find((t) =>
      t.type() === "service_worker" && t.url().endsWith("/background_scripts/main.js")
    );
    const extensionId = new URL(service.url()).host;
    const base = "chrome-extension://" + extensionId + "/";
    const url = (path) => {
      const full = new URL(path, base).href;
      ok(full.startsWith(base), "仅可访问当前扩展");
      return full;
    };
    let injection = null;
    const record = (kind, source, location) => {
      const item = incident(kind, source, location, injection);
      report.incidents.push(item);
      report.errors.push(JSON.stringify(item));
      flush();
    };
    const watched = new WeakSet();
    const sources = new WeakMap();
    // 页面外的后台请求也不能借用合成页的单次授权。
    const workerSessions = new Map();
    let pauseWorkerWatch = false;
    const watchWorker = async (target) => {
      if (
        pauseWorkerWatch || !["service_worker", "shared_worker"].includes(target.type()) ||
        workerSessions.has(target)
      ) {
        return;
      }
      // 先占位防重入，避免并发 targetcreated/attachWorkers 重复附着。
      workerSessions.set(target, null);
      let cdp;
      try {
        cdp = await target.createCDPSession();
        if (pauseWorkerWatch) {
          await cdp.detach().catch(() => {});
          workerSessions.delete(target);
          return;
        }
        workerSessions.set(target, cdp);
        cdp.on("Network.requestWillBeSent", (event) => {
          if (/^https?:/.test(event.request.url)) report.external.push("worker:" + event.type);
        });
        cdp.on(
          "Runtime.exceptionThrown",
          ({ exceptionDetails: d }) =>
            record("未处理异常", target.type(), d.stackTrace?.callFrames[0] ?? d),
        );
        cdp.on("Runtime.consoleAPICalled", (e) => {
          if (["error", "assert"].includes(e.type)) {
            record("控制台错误", target.type(), e.stackTrace?.callFrames[0]);
          }
        });
        await cdp.send("Runtime.enable");
        await cdp.send("Network.enable");
        if (pauseWorkerWatch && workerSessions.get(target) === cdp) {
          workerSessions.delete(target);
          await cdp.detach().catch(() => {});
        }
      } catch (err) {
        workerSessions.delete(target);
        await cdp?.detach().catch(() => {});
        throw err;
      }
    };
    browser.on("targetdestroyed", (target) => workerSessions.delete(target));
    browser.on("targetcreated", (target) => watchWorker(target).catch(fail));
    for (const target of browser.targets()) await watchWorker(target);
    const watch = (p) => {
      if (!p || watched.has(p)) return;
      watched.add(p);
      const source = () => p.url().startsWith(base) ? "扩展页面" : "其他页面";
      p.on("pageerror", (error) => {
        const match = error.stack?.match(/(chrome-extension:\/\/[^\s)]+?\.js):(\d+):/);
        record(
          "页面未处理异常",
          source(),
          match ? { url: match[1], lineNumber: Number(match[2]) - 1 } : undefined,
        );
      });
      p.on("error", () => record("页面崩溃", source()));
      p.on("console", (msg) => {
        if (["error", "assert"].includes(msg.type())) {
          record("控制台错误", source(), msg.location());
        }
      });
      p.on("request", (request) => {
        const target = new URL(request.url());
        const routes = sources.get(p);
        if (routes) {
          if (!["http:", "https:"].includes(target.protocol)) {
            request.continue().catch(fail);
            return;
          }
          const response = routes.take(
            request.url(),
            request.method(),
            request.resourceType(),
            request.frame() === p.mainFrame(),
          );
          if (response) request.respond(response).catch(fail);
          else {
            const kind = target.pathname === "/favicon.ico"
              ? "默认图标"
              : target.origin === "https://docs.example.test"
              ? "同源其他"
              : "异源";
            report.external.push("来源页:" + request.resourceType() + ":" + kind);
            request.abort("blockedbyclient").catch(fail);
            const detail = docsDiagnostic(target, request);
            if (detail) {
              (report.docsBlocked ??= []).push({
                ...detail,
                navigation: request.isNavigationRequest(),
                mainFrame: request.frame() === p.mainFrame(),
                prefetch: ["purpose", "sec-purpose"].some((key) =>
                  request.headers()[key]?.includes("prefetch")
                ),
                source: report.sources.indexOf(routes.served) + 1,
                phase: routes.finished ? "加载后" : "加载中",
                served: routes.served.length,
                shots: report.shots.length,
                assertions: report.assertions.length,
                elapsedMs: Math.round(performance.now() - originTime),
              });
              flush();
            }
          }
          return;
        }
        if (["http:", "https:"].includes(target.protocol) && target.origin !== origin) {
          report.external.push(request.resourceType());
        }
      });
    };
    for (const p of await browser.pages()) watch(p);
    browser.on("targetcreated", (target) => {
      if (target.type() === "page") target.page().then(watch).catch(fail);
    });
    const newPage = async () => {
      const p = await browser.newPage();
      watch(p);
      await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
      return p;
    };
    page = await newPage();
    const assertion = (message, check) => {
      ok(typeof message === "string" && message.trim(), "缺少断言说明");
      const item = { message, passed: false };
      report.assertions.push(item);
      try {
        check();
        item.passed = true;
      } finally {
        flush();
      }
    };
    const ctx = {
      group,
      browser,
      page,
      base,
      extensionId,
      url,
      newPage,
      signal: controller.signal,
      async detachWorkers() {
        // 停止后台前暂停监控并释放全部活跃会话，避免 CFT 重启挂起。
        pauseWorkerWatch = true;
        const sessions = [...workerSessions.values()].filter(Boolean);
        workerSessions.clear();
        for (const cdp of sessions) {
          await bounded(cdp.detach().catch(() => {}), 3000, "后台监控会话未释放").catch(() => {});
        }
      },
      async attachWorkers() {
        pauseWorkerWatch = false;
        for (const target of browser.targets()) {
          await watchWorker(target).catch(() => {});
        }
      },
      async measure(stage, action) {
        const start = performance.now();
        try {
          return await action();
        } finally {
          report.timings.push({
            stage,
            startMs: start - originTime,
            elapsedMs: performance.now() - start,
          });
        }
      },
      async inject(label, fn) {
        ok(!injection && /^[a-zA-Z0-9_-]{1,48}$/.test(label));
        injection = label;
        try {
          return await fn();
        } finally {
          injection = null;
        }
      },
      cleanup(fn) {
        ok(typeof fn === "function");
        cleanup.push(fn);
      },
      assert(value, message) {
        assertion(message, () => ok(value, message));
      },
      equal(actual, expected, message) {
        assertion(message, () => deepStrictEqual(actual, expected, message));
      },
      async open(key) {
        const id = toolId(key);
        await page.goto(url("pages/tools/index.html?tool=" + id + "&source=action"));
        await page.waitForSelector('body[data-tool-ready="true"][data-tool-id="' + id + '"]');
        return page;
      },
      async docsFixture(html, { cursorPng, pagination = false } = {}) {
        ok(
          ["15", "G4"].includes(group) || (diagnostic && group === "docsProbe"),
          "文档来源仅供 15 和 G4",
        );
        const routes = docsRoutes(html, cursorPng, pagination);
        const source = await newPage();
        await source.setCacheEnabled(false);
        await source.setBypassServiceWorker(true);
        await source.setRequestInterception(true);
        sources.set(source, routes);
        report.sources.push(routes.served);
        const target = orders + (pagination ? "#pagination" : "");
        if (group === "G4" && cursorPng) {
          await prepareDocsMetrics(source);
        }
        await source.goto(target, { waitUntil: "load" });
        routes.finish();
        deepStrictEqual(source.url(), target);
        flush();
        return source;
      },
      fixture(html) {
        ok(typeof html === "string");
        const path = "/" + crypto.randomUUID();
        fixtures.set(path, html);
        return origin + path;
      },
      async file(name, data) {
        const path = join(temp, filename(name));
        await Deno.writeFile(
          path,
          typeof data === "string" ? new TextEncoder().encode(data) : data,
          { createNew: true },
        );
        return path;
      },
      clipboard(action, opts = {}) {
        return clipboard(opts.page ?? page, action);
      },
      clipboardImage(action, opts = {}) {
        return clipboard(opts.page ?? page, action, true);
      },
      download(action, opts = {}) {
        return download(opts.page ?? page, action, temp, (item) => {
          report.downloads.push(item);
          flush();
        });
      },
      async shot(id, state, meta) {
        id = id.replace(/^[ag]/, (s) => s.toUpperCase());
        ok(
          (figures(group).length ? figures(group) : groups.flatMap(figures)).includes(id),
          "图号不属于本组",
        );
        ok(typeof state === "string" && /^[A-Za-z0-9_-]+$/.test(state), "状态名无效");
        for (const key of ["fixture", "entry", "action", "expected"]) {
          ok(typeof meta[key] === "string" && meta[key].trim(), "缺少截图描述 " + key);
        }
        const { page: p = page, ...description } = meta;
        lastShotPage = p;
        const file = id + "-" + state + ".png";
        const start = performance.now();
        const actionMs = start - previous;
        const metrics = await readMetrics(p);
        const capture = performance.now();
        await Deno.writeFile(join(dir, file), await p.screenshot({ type: "png" }), {
          createNew: true,
        });
        const saved = performance.now();
        report.shots.push({
          actionMs,
          captureAndWriteMs: saved - capture,
          elapsedMs: saved - originTime,
          frame: report.shots.filter((s) => s.id === id).length + 1,
          difference: "待人工复核",
          zoom: "未声明",
          ...description,
          id,
          state,
          file,
          metrics,
          assertions: report.assertions.length,
        });
        flush();
        previous = performance.now();
      },
    };
    await bounded(
      Promise.resolve().then(async () => {
        const result = await suite.run(ctx);
        ok(result !== false && !result?.skipped && !result?.skip, "小组未完成或跳过");
        await Promise.all(
          (await browser.pages()).map((p) =>
            p.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)))
          ),
        );
      }),
      180000,
      "小组执行超时",
    );
    checkResult(group, report);
    if (!diagnostic) checkJourney(group, report.shots);
    ok(!report.incidents.length, "发现未处理异常或控制台错误");
  } catch (error) {
    fail(error);
    const failedPage = lastShotPage && !lastShotPage.isClosed() ? lastShotPage : page;
    if (failedPage && !failedPage.isClosed()) {
      try {
        await bounded(
          failedPage.screenshot({ path: join(dir, "failure.png") }),
          5000,
          "失败截图超时",
        );
      } catch (e) {
        fail(e);
      }
    }
  } finally {
    controller.abort();
    for (const release of cleanup.reverse()) {
      try {
        await bounded(Promise.resolve().then(release), 15000, "清理超时");
      } catch (error) {
        fail(error);
      }
    }
    if (report.incidents.length && !report.errors.length) fail(new Error("清理中发现异常"));
    if (report.external.length && !report.errors.length) fail(new Error("清理中发现外部请求"));
    report.status = report.errors.length ? "失败" : diagnostic ? "专项完成" : "通过";
    report.finished = new Date();
    flush();
  }
  ok(!report.errors.length, group + " 失败，证据 " + dir);
  return report.shots;
}

async function main() {
  const { selected, output } = options(Deno.args);
  const root = resolve(output ?? ("local-development/tracking/studio/" + crypto.randomUUID()));
  if (!output) await Deno.mkdir(resolve(root, ".."), { recursive: true });
  await Deno.mkdir(root);
  console.log("工作台证据目录", root);
  const index = { selected, completed: [], figures: [], status: "运行中", started: new Date() };
  const saveIndex = () => save(join(root, "index.json"), index);
  saveIndex();
  try {
    const failed = [];
    for (const group of selected) {
      let shots;
      try {
        shots = await execute(group, join(root, group));
      } catch (error) {
        failed.push(group);
        index.failed = failed;
        saveIndex();
        console.error(error);
        continue;
      }
      index.completed.push(group);
      for (const id of figures(group)) {
        index.figures.push({
          group,
          id,
          files: shots.filter((s) => s.id === id).map((s) => group + "/" + s.file),
        });
      }
      saveIndex();
    }
    ok(!failed.length, "失败组 " + failed.join(","));
    index.status = "通过";
  } catch (error) {
    index.status = "失败";
    index.error = String(error);
    throw error;
  } finally {
    index.finished = new Date();
    saveIndex();
  }
}
if (import.meta.main) await main();
