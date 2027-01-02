#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 仅使用独立无头 CFT 和本机合成正文；输出计数与时间，不输出查询、正文、网址或凭据。
import * as path from "@std/path";
import {
  assert,
  bounded,
  focusSource,
  startIsolatedBrowser,
  waitFor,
} from "../helpers/tab_full_text_test_helpers.js";

import { waitForPreparedSourceFocus } from "../helpers/tab_full_text_search_entry.js";

const reportPath = Deno.env.get("BROWSER_TOOLBOX_TAB_FULL_TEXT_PERFORMANCE_REPORT");
if (reportPath && (!path.isAbsolute(reportPath) || !reportPath.endsWith(".json"))) {
  throw new Error("性能报告必须使用调用方指定的绝对 JSON 路径。");
}
if (Deno.args.length) throw new Error("性能专项不接受跳过场景的参数。");
const marker = "合成正文定位词";
const denseMarker = "🦊";
let stage = "初始化";
let failureDetails = null;
let failureMemory = null;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = "本机合成文字供性能验证，页面内容完全虚构。";
const normalBody = `<h1>合成页</h1>${
  Array.from({ length: 32 }, (_v, index) => `<p>${plain.repeat(4)}${index === 5 ? marker : ""}</p>`)
    .join("")
}`;
const cancelBody = `<h1>合成页</h1>${
  Array.from(
    { length: 100 },
    (_v, index) => `<p>${plain.repeat(20)}${index === 6 ? marker : ""}</p>`,
  ).join("")
}`;
const hitsBody = `<p>${Array.from({ length: 101 }, () => `${marker}。`).join("")}</p>`;
const bytesBody = `<p>${marker}${"a".repeat(2 * 1024 * 1024 + 64)}</p>`;
const mixedPart = "中文 Mixed 例子 😀 Привет Ελληνικά \n";
const mixedRepeats = Math.ceil(
  (2 * 1024 * 1024 + 128) / new TextEncoder().encode(mixedPart).length,
);
const mixedBody = `<p>${marker}${mixedPart.repeat(mixedRepeats)}</p>`;
const nodesBody = `<p>${marker}</p><div id="many"></div><script>
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < 50100; i++) fragment.appendChild(document.createTextNode('x'));
  document.getElementById('many').appendChild(fragment);
</script>`;
const blocksBody = Array.from({ length: 100 }, () => `<p>${marker}</p>`).join("");
const budgetBody = `<p>${`${denseMarker}😀`.repeat(100)}${"😀".repeat(40)}</p>`;
const bodies = {
  normal: normalBody,
  cancel: cancelBody,
  hits: hitsBody,
  bytes: bytesBody,
  mixed: mixedBody,
  nodes: nodesBody,
  blocks: blocksBody,
  budget: budgetBody,
};

const serverAbort = new AbortController();
const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, signal: serverAbort.signal, onListen() {} },
  (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
    const match = /^\/(normal|cancel|hits|bytes|mixed|nodes|blocks|budget)$/.exec(url.pathname);
    if (!match) return new Response("", { status: 404 });
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>合成页</title></head><body>${
        bodies[match[1]]
      }</body></html>`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "connection": "close",
        },
      },
    );
  },
);
const origin = `http://127.0.0.1:${server.addr.port}`;

// RSS 是浏览器进程及其当前全部子进程的采样和；它不是系统总内存，也不是未采到的瞬时峰值。
async function browserRssKiB(pid) {
  const command = new Deno.Command("ps", {
    args: ["-axo", "pid=,ppid=,rss="],
    stdout: "piped",
    stderr: "null",
  });
  const output = await command.output();
  if (!output.success) throw new Error("无法采样浏览器进程树 RSS。");
  const entries = new TextDecoder().decode(output.stdout).trim().split("\n").map((line) => {
    const [id, parent, rss] = line.trim().split(/\s+/).map(Number);
    return { id, parent, rss };
  }).filter((entry) =>
    Number.isInteger(entry.id) && Number.isInteger(entry.parent) && Number.isFinite(entry.rss)
  );
  const descendants = new Set([pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of entries) {
      if (descendants.has(item.parent) && !descendants.has(item.id)) {
        descendants.add(item.id);
        changed = true;
      }
    }
  }
  return entries.reduce((sum, item) => sum + (descendants.has(item.id) ? item.rss : 0), 0);
}

async function beginMemorySamples(pid) {
  const state = { stop: false, samples: 0, peakKiB: 0, error: null };
  const sample = async () => {
    try {
      const rss = await browserRssKiB(pid);
      state.samples++;
      state.peakKiB = Math.max(state.peakKiB, rss);
      return rss;
    } catch (error) {
      state.error = error;
      return 0;
    }
  };
  const baselineKiB = await sample();
  const task = (async () => {
    while (!state.stop) {
      await pause(100);
      if (!state.stop) await sample();
    }
  })();
  return {
    async finish() {
      state.stop = true;
      await task;
      if (state.error) throw state.error;
      return {
        baselineKiB,
        peakKiB: state.peakKiB,
        peakDeltaKiB: Math.max(0, state.peakKiB - baselineKiB),
        samples: state.samples,
        intervalMs: 100,
      };
    },
  };
}

async function prepareWorker(browser) {
  stage = "等待后台进程";
  const target = await browser.waitForTarget((item) =>
    item.type() === "service_worker" &&
    item.url().endsWith("/background_scripts/main.js"), { timeout: 20000 });
  const worker = await target.worker();
  assert(worker, "扩展后台未就绪。");
  stage = "设置后台网络守卫";
  const network = await target.createCDPSession();
  await network.send("Network.enable");
  await network.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] });
  let networkRequests = 0;
  network.on("Network.requestWillBeSent", ({ request }) => {
    if (/^https?:/.test(request.url)) networkRequests++;
  });
  stage = "等待协调器及设置器";
  await waitFor(
    async () =>
      await worker.evaluate(() =>
        Boolean(
          globalThis.BrowserToolboxTabFullTextSearchInstance &&
            globalThis.BrowserToolboxConfigurationWriterInstance?.read &&
            globalThis.BrowserToolboxConfigurationWriterInstance?.commit,
        )
      ),
    "全文搜索后台未就绪",
    30000,
  );
  stage = "配置隔离环境及探针";
  await worker.evaluate(async () => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const current = await writer.read();
    const settings = structuredClone(current.toolboxSource.value);
    settings.tools.enabled = true;
    settings.tools.tabFullTextSearch ||= {};
    settings.tools.tabFullTextSearch.enabled = true;
    await writer.commit({ toolbox: settings, baseline: { toolbox: current.toolboxSource.value } });
    const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
    const observed = globalThis.__browserToolboxScannerPerformance = {
      dispatched: 0,
      afterStop: 0,
      peakRunning: 0,
      stopped: false,
      terminals: [],
      peakBytes: 0,
      cancelledInFlight: 0,
      byteBudgetBlocked: 0,
      byteChunkRejected: 0,
      maxRejectedCandidateBytes: 0,
      maxRejectedBaselineBytes: 0,
      startRequestId: null,
      startAck: 0,
      startAckOk: false,
      cancelRequestId: null,
      cancelAck: 0,
      cancelAckOk: false,
      cancelAckPending: null,
      cancelAckRunning: null,
      cancelAckCancelled: null,
    };
    const originalRun = coordinator.runPage;
    coordinator.runPage = function (...args) {
      const session = args[0];
      observed.dispatched++;
      if (observed.stopped) observed.afterStop++;
      observed.peakRunning = Math.max(observed.peakRunning, session.running);
      return originalRun.apply(this, args);
    };
    const originalPump = coordinator.pump;
    coordinator.pump = function (...args) {
      const session = args[0];
      const value = originalPump.apply(this, args);
      observed.peakRunning = Math.max(observed.peakRunning, session.running);
      observed.peakBytes = Math.max(observed.peakBytes, session.bytes + session.reserved);
      return value;
    };
    const originalAccept = coordinator.acceptChunk;
    coordinator.acceptChunk = function (...args) {
      const [session, row, message] = args;
      const baseline = session.bytes + session.reserved;
      const weight = new TextEncoder().encode(JSON.stringify(message)).byteLength;
      const blocksBefore = session.blockCount;
      observed.peakBytes = Math.max(observed.peakBytes, baseline);
      const value = originalAccept.apply(this, args);
      observed.peakBytes = Math.max(observed.peakBytes, session.bytes + session.reserved);
      if (
        baseline + weight > 2 * 1024 * 1024 && row.reason === "LIMIT" &&
        row.status === "partial" && session.blockCount === blocksBefore
      ) {
        observed.byteChunkRejected++;
        observed.maxRejectedCandidateBytes = Math.max(
          observed.maxRejectedCandidateBytes,
          baseline + weight,
        );
        observed.maxRejectedBaselineBytes = Math.max(observed.maxRejectedBaselineBytes, baseline);
      }
      return value;
    };
    const originalEmit = coordinator.emitPage;
    coordinator.emitPage = function (...args) {
      const [session, row] = args;
      const bytes = session.bytes + session.reserved;
      observed.peakBytes = Math.max(observed.peakBytes, bytes);
      if (row.reason === "LIMIT" && row.matchCount === 0 && bytes + 65536 > 2 * 1024 * 1024) {
        observed.byteBudgetBlocked++;
      }
      return originalEmit.apply(this, args);
    };
    const originalStop = coordinator.stop;
    coordinator.stop = function (...args) {
      const session = args[0];
      observed.stopped = true;
      observed.cancelledInFlight += session.pages.filter((row) =>
        row.live && row.status === "pending"
      ).length;
      return originalStop.apply(this, args);
    };
    const originalHandle = coordinator.handle;
    coordinator.handle = function (...args) {
      if (args[1]?.action === "start") observed.startRequestId = args[1].id;
      if (args[1]?.action === "cancel") observed.cancelRequestId = args[1].id;
      return originalHandle.apply(this, args);
    };
    const originalPost = coordinator.post;
    coordinator.post = function (...args) {
      const [page, message] = args;
      if (observed.startRequestId && message?.id === observed.startRequestId) {
        observed.startAck++;
        observed.startAckOk = message.ok === true;
      }
      if (observed.cancelRequestId && message?.id === observed.cancelRequestId) {
        observed.cancelAck++;
        observed.cancelAckOk = message.ok === true;
        const session = page.session;
        observed.cancelAckPending =
          session?.pages.filter((row) => row.status === "pending").length ?? null;
        observed.cancelAckRunning = session?.running ?? null;
        observed.cancelAckCancelled = session?.pages.filter((row) =>
          row.status === "cancelled"
        ).length ?? null;
      }
      return originalPost.apply(this, args);
    };
    const originalConnect = coordinator.connectScanner;
    coordinator.connectScanner = function (...args) {
      const port = args[0];
      port.onMessage.addListener((message) => {
        if (message?.action !== "pageResult") return;
        const item = message.metrics;
        if (
          item && [item.nodes, item.bytes, item.elapsedMs, item.maxSliceMs].every(Number.isFinite)
        ) {
          observed.terminals.push({
            status: message.status,
            reason: message.reason || null,
            nodes: item.nodes,
            bytes: item.bytes,
            elapsedMs: item.elapsedMs,
            maxSliceMs: item.maxSliceMs,
          });
        }
      });
      return originalConnect.apply(this, args);
    };
  });
  return { worker, network, getNetworkRequests: () => networkRequests };
}

async function createPages(worker, count, kind) {
  stage = "创建合成标签";
  const ids = [];
  for (let index = 0; index < count; index += 8) {
    const batch = Array.from(
      { length: Math.min(8, count - index) },
      (_value, offset) => index + offset,
    );
    const added = await worker.evaluate(
      async ({ origin, kind, batch }) =>
        await Promise.all(batch.map(async (index) => {
          const tab = await chrome.tabs.create({
            url: `${origin}/${kind}?i=${index}`,
            active: false,
          });
          return tab.id;
        })),
      { origin, kind, batch },
    );
    ids.push(...added);
  }
  stage = "等待合成标签加载";
  await waitFor(
    async () =>
      await worker.evaluate(async (ids) => {
        const tabs = await Promise.all(ids.map((id) => chrome.tabs.get(id).catch(() => null)));
        return tabs.every((tab) => tab && tab.status === "complete" && !tab.discarded);
      }, ids),
    "合成标签未全部加载",
    120000,
  );
  return ids;
}

async function openSearch(browser, worker, sourceId, kind) {
  const expectedUrl = `${origin}/${kind}?i=0`;
  stage = "核对后台来源拒绝";
  const inactiveCheck = await worker.evaluate(async ({ id, expectedUrl }) => {
    const tab = await chrome.tabs.get(id);
    if (tab.active) return { attempted: false };
    const resultUrl = chrome.runtime.getURL("pages/tab_full_text_search.html");
    const counts = (tabs) => ({
      tabs: tabs.length,
      results: tabs.filter((item) => (item.pendingUrl || item.url)?.split(/[?#]/)[0] === resultUrl)
        .length,
    });
    const before = counts(await chrome.tabs.query({}));
    const result = await globalThis.BrowserToolboxTabFullTextSearchInstance.openCommand({ tab });
    const after = counts(await chrome.tabs.query({}));
    return {
      attempted: true,
      sourceMatches: tab.url === expectedUrl,
      rejected: result?.ok === false && result.code === "SOURCE_CHANGED",
      tabsUnchanged: before.tabs === after.tabs,
      resultsUnchanged: before.results === after.results,
    };
  }, { id: sourceId, expectedUrl });
  failureDetails = { ...(failureDetails || {}), entryChecks: { inactive: inactiveCheck } };
  if (inactiveCheck.attempted) {
    assert(
      inactiveCheck.sourceMatches && inactiveCheck.rejected && inactiveCheck.tabsUnchanged &&
        inactiveCheck.resultsUnchanged,
      "后台来源未被拒绝或产生了新标签。",
    );
  }

  stage = "激活并核对合成来源";
  const sourceTarget = await browser.waitForTarget(
    (item) => item.type() === "page" && item.url() === expectedUrl,
    { timeout: 20000 },
  );
  const sourcePage = await sourceTarget.page();
  assert(sourcePage, "合成来源页面不可用。");
  // CDP 切换页面不保证无头 Linux 中原生窗口也被聚焦，先激活对应窗口和标签。
  const activated = await worker.evaluate(async ({ id, expectedUrl }) => {
    const tab = await chrome.tabs.get(id);
    if (tab.url !== expectedUrl || tab.incognito !== false) return false;
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    return true;
  }, { id: sourceId, expectedUrl });
  assert(activated, "合成来源无法安全激活。");
  await focusSource(sourcePage);
  await sourcePage.waitForFunction(
    () =>
      document.hasFocus() && document.visibilityState === "visible" &&
      document.readyState === "complete" && document.contentType === "text/html",
    { timeout: 15000, polling: 50 },
  );
  // 这里只轮询来源状态，不重复触发打开操作；等待文档身份和原生焦点同时可核验。
  await waitFor(
    async () => {
      const [documentState, sourceState] = await Promise.all([
        sourcePage.evaluate(() => ({
          pageFocused: document.hasFocus(),
          pageVisible: document.visibilityState === "visible",
          pageReady: document.readyState === "complete" && document.contentType === "text/html",
        })),
        worker.evaluate(async ({ id, expectedUrl }) => {
          const tab = await chrome.tabs.get(id);
          const [window, active, last, frame] = await Promise.all([
            chrome.windows.get(tab.windowId),
            chrome.tabs.query({ active: true, windowId: tab.windowId }),
            chrome.windows.getLastFocused({ windowTypes: ["normal"] }),
            chrome.webNavigation.getFrame({ tabId: id, frameId: 0 }),
          ]);
          return {
            active: tab.active === true && active.length === 1 && active[0].id === tab.id,
            focused: window.focused === true && window.incognito === false &&
              window.type === "normal" && last?.id === tab.windowId && last.focused === true,
            loaded: tab.status === "complete" && !tab.discarded &&
              (!tab.pendingUrl || tab.pendingUrl === tab.url),
            sourceMatches: tab.url === expectedUrl,
            documentMatches: typeof frame?.documentId === "string" && frame.url === expectedUrl &&
              (!frame.documentLifecycle || frame.documentLifecycle === "active"),
          };
        }, { id: sourceId, expectedUrl }),
      ]);
      const readiness = { ...documentState, ...sourceState };
      failureDetails = { ...failureDetails, entryChecks: { inactive: inactiveCheck, readiness } };
      return Object.values(readiness).every(Boolean);
    },
    "合成来源的焦点、活动标签或文档身份未就绪",
    15000,
  );

  // 与真实命令入口一样，在激活事件送达后连续核对同一份文档，不能以同址新文档代替。
  const identity = await worker.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id);
    const frame = await chrome.webNavigation.getFrame({ tabId: id, frameId: 0 });
    return { tabId: id, windowId: tab.windowId, documentId: frame?.documentId };
  }, sourceId);
  assert(identity.documentId, "合成来源缺少文档身份。");
  await waitForPreparedSourceFocus(worker, sourcePage, identity);
  stage = "打开搜索入口";
  let entry;
  try {
    entry = await worker.evaluate(async ({ id, expectedUrl, identity }) => {
      const probe = globalThis.__browserToolboxPerformanceEntryProbe = { phase: "读取来源" };
      const tab = await chrome.tabs.get(id);
      probe.phase = "核对窗口与文档";
      const [window, active, frame] = await Promise.all([
        chrome.windows.get(tab.windowId),
        chrome.tabs.query({ active: true, windowId: tab.windowId }),
        chrome.webNavigation.getFrame({ tabId: id, frameId: 0 }),
      ]);
      const verified = {
        active: tab.windowId === identity.windowId && tab.active === true && active.length === 1 && active[0].id === tab.id,
        focused: window.focused === true && window.incognito === false && window.type === "normal",
        loaded: tab.status === "complete" && !tab.discarded,
        sourceMatches: tab.url === expectedUrl,
        documentMatches: frame?.documentId === identity.documentId && frame.url === expectedUrl &&
          (!frame.documentLifecycle || frame.documentLifecycle === "active"),
      };
      probe.source = verified;
      if (!Object.values(verified).every(Boolean)) return { verified, opened: null };
      probe.phase = "调用协调器";
      const opened = await globalThis.BrowserToolboxTabFullTextSearchInstance.openCommand({
        tab: { ...tab, documentId: frame.documentId },
      });
      const response = {
        ok: opened?.ok === true,
        code: typeof opened?.code === "string" && /^[A-Z_]+$/.test(opened.code)
          ? opened.code
          : null,
        reused: typeof opened?.reused === "boolean" ? opened.reused : null,
      };
      probe.phase = "协调器已回复";
      probe.opened = response;
      return { verified, opened: response };
    }, { id: sourceId, expectedUrl, identity });
  } catch (error) {
    // 仅读取阶段和布尔状态，不记录正文、网址或文档标识；保留原始异常继续失败。
    const probe = await bounded(
      worker.evaluate(() => globalThis.__browserToolboxPerformanceEntryProbe || null),
      3000,
      "读取入口诊断超时",
    ).catch(() => null);
    failureDetails.entryChecks = { ...failureDetails.entryChecks, probe };
    throw error;
  }
  failureDetails = {
    ...failureDetails,
    entryChecks: { ...failureDetails.entryChecks, source: entry.verified, opened: entry.opened },
  };
  stage = "核对入口前提";
  assert(Object.values(entry.verified).every(Boolean), "合成来源不是已加载且聚焦的活动文档。");
  stage = "核对入口响应";
  assert(entry.opened?.ok, "无法通过协调器打开搜索页。");
  stage = "等待搜索页";
  const target = await browser.waitForTarget((item) =>
    item.type() === "page" &&
    item.url().endsWith("/pages/tab_full_text_search.html"), { timeout: 20000 });
  const page = await target.page();
  assert(page, "搜索页未打开。");
  stage = "等待搜索界面";
  await page.waitForSelector("#search-query", { timeout: 20000 });
  stage = "等待搜索页连接";
  await waitFor(
    async () => await page.$eval("#search-submit", (item) => item.disabled === false),
    "搜索页尚未连接后台",
    20000,
  );
  return { page, entryChecks: failureDetails.entryChecks };
}

async function submit(page, query = marker) {
  stage = "提交搜索";
  await page.select("#search-scope", "current");
  await page.$eval("#search-query", (element, query) => {
    element.value = query;
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }, query);
  const start = performance.now();
  await page.click("#search-submit");
  return start;
}

async function readCounters(worker, ids) {
  return await worker.evaluate((ids) => {
    const coordinator = globalThis.BrowserToolboxTabFullTextSearchInstance;
    const perf = globalThis.__browserToolboxScannerPerformance;
    const sessions = [...coordinator.pages.values()].map((page) => page.session).filter(Boolean);
    const session = sessions.at(-1);
    const wanted = new Set(ids);
    const rows = session?.pages.filter((row) => wanted.has(row.tabId)).map((row) => ({
      status: row.status,
      reason: row.reason || null,
      matches: row.matchCount,
    })) || [];
    return {
      dispatched: perf.dispatched,
      afterStop: perf.afterStop,
      peakRunning: perf.peakRunning,
      peakBytes: perf.peakBytes,
      stopped: perf.stopped,
      terminals: perf.terminals,
      cancelledInFlight: perf.cancelledInFlight,
      byteBudgetBlocked: perf.byteBudgetBlocked,
      byteChunkRejected: perf.byteChunkRejected,
      maxRejectedCandidateBytes: perf.maxRejectedCandidateBytes,
      maxRejectedBaselineBytes: perf.maxRejectedBaselineBytes,
      startAck: perf.startAck,
      startAckOk: perf.startAckOk,
      cancelAck: perf.cancelAck,
      cancelAckOk: perf.cancelAckOk,
      cancelAckPending: perf.cancelAckPending,
      cancelAckRunning: perf.cancelAckRunning,
      cancelAckCancelled: perf.cancelAckCancelled,
      sessionPresent: Boolean(session),
      pending: session?.pending.length || 0,
      running: session?.running || 0,
      rows,
      blockCount: session?.blockCount || 0,
      resultBytes: session?.bytes || 0,
      reservedBytes: session?.reserved || 0,
      liveBytes: session ? session.bytes + session.reserved : 0,
    };
  }, ids);
}

async function resetCounters(worker) {
  await worker.evaluate(() => {
    const stats = globalThis.__browserToolboxScannerPerformance;
    Object.assign(stats, {
      dispatched: 0,
      afterStop: 0,
      peakRunning: 0,
      stopped: false,
      terminals: [],
      peakBytes: 0,
      cancelledInFlight: 0,
      byteBudgetBlocked: 0,
      byteChunkRejected: 0,
      maxRejectedCandidateBytes: 0,
      maxRejectedBaselineBytes: 0,
      startRequestId: null,
      startAck: 0,
      startAckOk: false,
      cancelRequestId: null,
      cancelAck: 0,
      cancelAckOk: false,
      cancelAckPending: null,
      cancelAckRunning: null,
      cancelAckCancelled: null,
    });
  });
}

function summarizeCounters(stats) {
  const statuses = {};
  const matches = {};
  for (const row of stats.rows) {
    const key = `${row.status}:${row.reason || "none"}`;
    statuses[key] = (statuses[key] || 0) + 1;
    const matchKey = `${row.status}:${row.matches}`;
    matches[matchKey] = (matches[matchKey] || 0) + 1;
  }
  const { rows: _rows, terminals, ...numbers } = stats;
  return {
    ...numbers,
    rows: stats.rows.length,
    statuses,
    matches,
    terminalCount: terminals.length,
  };
}

async function installStopProbe(page) {
  await page.evaluate(() => {
    const button = document.querySelector("#search-stop");
    globalThis.__browserToolboxStopProbe = {
      pointerDown: 0,
      trustedPointerDown: 0,
      click: 0,
      trustedClick: 0,
    };
    button.addEventListener("pointerdown", (event) => {
      globalThis.__browserToolboxStopProbe.pointerDown++;
      if (event.isTrusted) globalThis.__browserToolboxStopProbe.trustedPointerDown++;
    });
    button.addEventListener("click", (event) => {
      globalThis.__browserToolboxStopProbe.click++;
      if (event.isTrusted) globalThis.__browserToolboxStopProbe.trustedClick++;
    });
  });
}

async function readStopUi(page) {
  return await page.evaluate(() => {
    const button = document.querySelector("#search-stop");
    if (!button) return { buttonPresent: false };
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      buttonPresent: true,
      hidden: button.hidden,
      disabled: button.disabled,
      visible: Boolean(rect.width && rect.height),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      centerHitsButton: Boolean(hit && (hit === button || button.contains(hit))),
      bodyState: document.body.dataset.sessionState || null,
      displayedBlocks: document.querySelectorAll("#matched-pages .result-block").length,
      pointer: globalThis.__browserToolboxStopProbe || null,
    };
  });
}

async function exercise(count, kind, { stopEarly = false } = {}) {
  stage = "启动无头环境";
  const started = await startIsolatedBrowser(server.addr.port);
  let memory, environment, measurement, page, worker, ids, beforeClick, beforeInFlight, entryChecks;
  let clickAttempts = 0;
  try {
    memory = await beginMemorySamples(started.process.pid);
    const browserVersion = await started.browser.version();
    environment = await prepareWorker(started.browser);
    worker = environment.worker;
    ids = await createPages(worker, count, kind);
    ({ page, entryChecks } = await openSearch(started.browser, worker, ids[0], kind));
    if (stopEarly) await installStopProbe(page);
    await resetCounters(worker);
    const begin = await submit(page, kind === "budget" ? denseMarker : marker);
    if (stopEarly) {
      stage = "等待开始回复和真实在途";
      beforeInFlight = await waitFor(
        async () => {
          const stats = await readCounters(worker, ids);
          const ui = await readStopUi(page);
          return stats.sessionPresent && stats.startAck === 1 && stats.startAckOk &&
              stats.running > 0 && stats.pending > 0 && ui.bodyState === "searching"
            ? {
              running: stats.running,
              pending: stats.pending,
              dispatched: stats.dispatched,
              startAck: stats.startAck,
            }
            : false;
        },
        "开始后没有同时观察到在途和待派发页面",
        15000,
      );
      stage = "等待停止按钮";
      await waitFor(
        async () => await page.$eval("#search-stop", (node) => !node.hidden && !node.disabled),
        "停止按钮未出现",
        15000,
      );
      beforeClick = await readStopUi(page);
      assert(
        beforeClick.visible && beforeClick.centerHitsButton && !beforeClick.disabled,
        "停止按钮中心未被真实命中，已停止点击。",
      );
      stage = "真实点击停止按钮";
      clickAttempts++;
      await page.click("#search-stop");
      stage = "等待停止终态";
      await waitFor(
        async () => await page.$eval("body", (node) => node.dataset.sessionState === "stopped"),
        "停止状态未确认",
        20000,
      );
      await pause(1500);
      stage = "采集停止后计数";
      const stats = await readCounters(worker, ids);
      const stopUi = await readStopUi(page);
      failureDetails = {
        backend: summarizeCounters(stats),
        stopUi,
        beforeClick,
        beforeInFlight,
        clickAttempts,
      };
      assert(
        clickAttempts === 1 && stopUi.pointer?.trustedPointerDown === 1 &&
          stopUi.pointer?.trustedClick === 1,
        "停止按钮未收到一次可信点击。",
      );
      assert(
        stats.cancelAck === 1 && stats.cancelAckOk && stats.cancelAckPending === 0 &&
          stats.cancelAckRunning === 0,
        "停止回复或回复时计数不正确。",
      );
      assert(stats.stopped, "后台未执行停止。");
      assert(stats.afterStop === 0, "停止后仍派发了扫描任务。");
      assert(
        stats.cancelledInFlight > 0 && stats.rows.some((row) => row.status === "cancelled"),
        "没有真实取消在途页面。",
      );
      assert(stats.pending === 0, "停止后待派发队列未清空。");
      assert(stats.rows.every((row) => row.status !== "pending"), "停止后仍有待处理页面。");
      assert(stats.peakRunning <= 4, "扫描并发超过 4 页。");
      assert(stats.peakBytes <= 2 * 1024 * 1024, "停止时字节预算超限。");
      measurement = {
        scenario: "cancel",
        tabs: count,
        elapsedMs: performance.now() - begin,
        beforeClick,
        beforeInFlight,
        stopUi,
        clickAttempts,
        ...stats,
      };
    } else {
      stage = "等待结果及终态";
      let firstResultMs = null;
      const final = await waitFor(
        async () => {
          const view = await page.evaluate(() => ({
            state: document.body.dataset.sessionState,
            matched: Boolean(document.querySelector("#matched-pages .result-block")),
          }));
          const elapsedMs = performance.now() - begin;
          if (view.matched && firstResultMs === null) firstResultMs = elapsedMs;
          return ["complete", "partial"].includes(view.state) && firstResultMs !== null
            ? { state: view.state, elapsedMs }
            : false;
        },
        "首条匹配或搜索终态未出现",
        45000,
      );
      stage = "核对结果与预算";
      // 界面进入终态只代表结果页已收到通知，后台可能仍在处理最后几页的 pageResult。
      // 断言前等待后台真正空闲、所有行进入终态，且连续两次快照一致，
      // 避免读信号好落在 finish() 写入 status 的收尾窗口。
      const assertionSnapshot = (stats) => JSON.stringify({
        rows: stats.rows,
        blockCount: stats.blockCount,
        byteChunkRejected: stats.byteChunkRejected,
      });
      const stats = await waitFor(
        async () => {
          const current = await readCounters(worker, ids);
          const ready = current.sessionPresent && current.pending === 0 && current.running === 0 &&
              current.rows.length === count &&
              current.rows.every((row) =>
                ["complete", "partial", "skipped", "failed", "cancelled"].includes(row.status)
              );
          if (!ready) return false;
          const confirmed = await readCounters(worker, ids);
          return assertionSnapshot(confirmed) === assertionSnapshot(current)
            ? confirmed
            : false;
        },
        "后台在界面终态后未进入稳定终态",
        15000,
      );
      failureDetails = summarizeCounters(stats);
      stage = "核对候选标签数";
      assert(stats.rows.length === count, "候选标签数量不符。");
      stage = "核对并发上限";
      assert(stats.peakRunning <= 4, "扫描并发超过 4 页。");
      stage = "核对结果字节上限";
      assert(
        stats.peakBytes <= 2 * 1024 * 1024 && stats.liveBytes <= 2 * 1024 * 1024,
        "结果与在途字节超过总预算。",
      );
      if (kind === "normal") {
        stage = "核对普通页面结果";
        const timedOutCancel = count >= 200 && stats.stopped &&
          stats.rows.some((row) => row.status === "cancelled" && row.reason === "TIMEOUT");
        const completeRows = stats.rows.filter((row) => row.status === "complete");
        const timeoutRows = stats.rows.filter((row) =>
          row.status === "cancelled" && row.reason === "TIMEOUT"
        );
        assert(
          completeRows.length > 0 && completeRows.every((row) => row.matches === 1) &&
            (completeRows.length === count ||
              timedOutCancel && completeRows.length + timeoutRows.length === count),
          "普通合成页结果不完整。",
        );
        assert(
          stats.terminals.length === (timedOutCancel ? completeRows.length : count),
          "普通合成页的扫描测量丢失。",
        );
      } else if (["hits", "bytes", "mixed", "nodes"].includes(kind)) {
        stage = "核对单页边界";
        assert(
          stats.rows[0].status === "partial" && stats.rows[0].reason === "LIMIT",
          "达到页面预算应标记部分与超限。",
        );
      } else if (kind === "blocks") {
        stage = "核对全局段数边界";
        assert(
          stats.blockCount === 1000 && stats.rows.some((row) => row.reason === "LIMIT"),
          "未真实触达全局 1000 段预算。",
        );
      } else if (kind === "budget") {
        stage = "核对全局字节拒绝";
        assert(
          stats.byteChunkRejected > 0 && stats.maxRejectedCandidateBytes > 2 * 1024 * 1024 &&
            stats.maxRejectedBaselineBytes <= 2 * 1024 * 1024 &&
            stats.peakBytes > 2 * 1024 * 1024 - 65536 && stats.blockCount < 1000,
          "未真实验证含在途预留的 2 MiB 分片拒绝。",
        );
      }
      const maxSliceMs = Math.max(0, ...stats.terminals.map((row) => row.maxSliceMs));
      measurement = { scenario: kind, tabs: count, firstResultMs, ...final, maxSliceMs, ...stats };
    }
    assert(environment.getNetworkRequests() === 0, "扩展后台尝试访问外部网络。");
    measurement.networkRequests = environment.getNetworkRequests();
    measurement.browserVersion = browserVersion;
    measurement.entryChecks = entryChecks;
  } catch (error) {
    const details = { clickAttempts, beforeClick, beforeInFlight };
    if (page) {
      details.stopUi = await bounded(readStopUi(page), 3000, "读取停止诊断超时").catch(() => null);
    }
    if (worker && ids) {
      const stats = await bounded(readCounters(worker, ids), 3000, "读取后台诊断超时").catch(() =>
        null
      );
      if (stats) details.backend = summarizeCounters(stats);
    }
    failureDetails = { ...(failureDetails || {}), ...details };
    throw error;
  } finally {
    try {
      const rss = await memory?.finish();
      if (measurement) measurement.memory = rss;
      else failureMemory = rss;
      await environment?.network.detach().catch(() => {});
    } finally {
      await started.close();
    }
  }
  return measurement;
}

const report = {
  version: 1,
  mode: "full",
  status: "running",
  startedAt: new Date().toISOString(),
  browser: "独立无头 Google Chrome for Testing",
  measurement: {
    firstResult: "提交点击到结果页首个匹配组，界面轮询间隔约 50 ms",
    elapsed: "提交点击到界面终态，界面轮询间隔约 50 ms",
    maxSlice: "扫描器约每 4ms 检查让出；最大墙钟区段含系统调度及 GC，排除主动等待定时器和分片 ACK",
    memory: "浏览器进程树 RSS 之和，每约 100 ms 采样峰值；含扩展和页面，不含其他系统进程",
    concurrent: "后台 pump/runPage 中记录的同时在途页面数量",
    postStop: "后台 stop 调用后新进入 runPage 的次数",
  },
  scenarios: [],
};
let failure = null;
try {
  const specifications = [
    { count: 10, kind: "normal" },
    { count: 50, kind: "normal" },
    { count: 200, kind: "normal" },
    { count: 1, kind: "bytes" },
    { count: 1, kind: "mixed" },
    { count: 1, kind: "nodes" },
    { count: 1, kind: "hits" },
    { count: 12, kind: "blocks" },
    { count: 200, kind: "budget" },
    { count: 200, kind: "cancel", stopEarly: true },
  ];
  for (const specification of specifications) {
    failureDetails = null;
    failureMemory = null;
    console.log(`开始 ${specification.kind}，合成标签 ${specification.count}`);
    const scenarioStarted = performance.now();
    const item = await bounded(
      exercise(specification.count, specification.kind, specification),
      240000,
      "性能场景超时",
    );
    item.scenarioWallMs = performance.now() - scenarioStarted;
    report.scenarios.push(item);
    console.log(`完成 ${specification.kind}，合成标签 ${specification.count}`);
    // 200 标签场景的浏览器树和内存峰值很高；关闭后给系统一点回收时间，
    // 避免下一场景的隔离浏览器在资源尚未释放时启动失败。
    if (specification.count >= 200) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.failure = {
    name: error?.name || "Error",
    stage,
    scenarioIndex: report.scenarios.length,
    details: failureDetails,
    memory: failureMemory,
  };
  failure = error;
} finally {
  report.finishedAt = new Date().toISOString();
  let shutdownTimer;
  try {
    await Promise.race([
      server.shutdown().catch(() => {}),
      new Promise((resolve) => {
        shutdownTimer = setTimeout(() => {
          try {
            serverAbort.abort();
          } catch (_) { /* 服务已关闭。 */ }
          resolve();
        }, 5000);
      }),
    ]);
  } finally {
    clearTimeout(shutdownTimer);
  }
  if (reportPath) {
    await Deno.writeTextFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
      createNew: true,
    });
  }
  console.log(JSON.stringify(report));
}
if (failure) throw new Error("性能专项失败；请查看本次结构化报告及场景序号。");
