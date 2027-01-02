// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import { workspace } from "../../../pages/tools/studio/link_extract/index.js";
import { createFrame, t } from "../../../pages/tools/studio/shared/ui.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { parseTable } from "../../../pages/tools/studio/shared/data/index.js";
import { external, markdownText, origin } from "../../e2e/studio/15/fixture.js";
const tick = () => new Promise((r) => setTimeout(r, 0));
const fail = (code) => {
  throw Object.assign(Error(code), { code });
};
const pair = [["变更记录 v2", "./changelog#v2"], ["鉴权说明", "/guides/auth"]];
function sample(entries) {
  return {
    title: "订单接口接入指南",
    url: origin,
    baseURI: origin,
    scanned: entries.length,
    complete: true,
    excluded: 0,
    links: entries.map(([text, href], i) => ({
      text,
      href,
      id: String(i + 1),
      position: i + 1,
      url: new URL(href, origin).href,
    })),
  };
}
const whole = sample([
  ...pair,
  ["错误", "/error"],
  ["开始", "/start"],
  ["十", "?limit=10"],
  ["二十", "?limit=20"],
  ["错误副本", "/error"],
  ["开始副本", "/start"],
  ...external,
  ["副本", external[0][1]],
]);

// 使用工作台真实 DOM、生命周期及数据逻辑。来源、系统剪贴板、标签、下载和交接端口均为记录桩。
async function fixture(test, active = true) {
  const errors = [], virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(e));
  const w = new JSDOM('<html lang="zh-CN"><body></body></html>', { virtualConsole }).window;
  const keys = ["document", "BrowserToolboxI18n", "chrome"];
  const previous = keys.map((k) => Object.getOwnPropertyDescriptor(globalThis, k));
  const calls = [], readings = [], opened = [], chosen = [];
  const ctrl = new AbortController();
  const page = {
    pick: () => ({ sourceId: "candidate-" + (chosen.push(1)) }),
    request: ({ scope }) => {
      readings.push(scope);
      return scope === "page" ? whole : sample(pair);
    },
    reselect: ({ sourceId }) => calls.push(["focus", sourceId]),
    message: (e) => e.code,
    cancel() {},
    dispose() {},
  };
  globalThis.chrome = { tabs: { create: (opts) => opened.push(opts) } };
  globalThis.document = w.document;
  globalThis.BrowserToolboxI18n = { message: (key) => key + " {count} {selected} {hidden} {url}" };
  const ctx = {
    ...createFrame({ id: "link.extract", titleKey: "title" }),
    ...createLifecycle("15", ctrl.signal, () => true),
    isCurrent: () => true,
    signal: ctrl.signal,
    t,
    canHandoff: () => active,
    copy: (text) => {
      calls.push(["copy", text]);
      return true;
    },
    download: (...args) => {
      calls.push(["download", ...args]);
      return true;
    },
    handoff: (...args) => {
      calls.push(["handoff", ...args]);
      return { ok: true };
    },
    guard: (opts) => {
      calls.push(["guard", opts]);
      return false;
    },
  };
  w.document.body.append(ctx.root);
  const view = workspace(ctx, page);
  const q = (selector) => ctx.root.querySelector(selector);
  const click = async (selector) => {
    q(selector).click();
    await tick();
  };
  const change = async (selector, value) => {
    const el = q(selector);
    el.value = value;
    el.dispatchEvent(new w.Event(el.tagName === "INPUT" ? "input" : "change", { bubbles: true }));
    await tick();
  };
  try {
    await test({ ctx, page, q, click, change, calls, opened, readings, chosen, view, w });
    await tick();
    assert.deepEqual(errors, []);
  } finally {
    view.dispose();
    ctrl.abort();
    w.close();
    keys.forEach((k, i) =>
      previous[i] ? Object.defineProperty(globalThis, k, previous[i]) : delete globalThis[k]
    );
  }
}
const ext = '.s15-site [data-value="external"]', selection = '.s15-scope [data-value="selection"]';
Deno.test("15 五操作共享范围，隐藏项显式加入、域名精确和切换去重保留 ID", () =>
  fixture(async ({ q, click, change, calls, opened, ctx }) => {
    await click(".s15-read");
    assert.equal(q("tbody").rows.length, 9);
    await click(".s15-item");
    await click(ext);
    await click(".s15-all");
    assert.equal(q(".s15-preview pre").textContent, markdownText);
    assert.equal(q("tbody .tag").textContent.includes("2"), true);
    await click(".s15-urls");
    assert.deepEqual(calls.pop(), ["copy", external.map((r) => r[1]).join("\n")]);
    await click(".s15-md");
    assert.deepEqual(calls.pop(), ["copy", markdownText]);
    await click(".s15-csv");
    const [, text, name, mime] = calls.pop();
    assert.deepEqual([name, mime], ["links.csv", "text/csv;charset=utf-8"]);
    assert.deepEqual(parseTable(text).rows, external);
    await click(".s15-send");
    assert.deepEqual(calls.pop(), ["handoff", "markdown.edit", {
      kind: "markdown",
      text: markdownText,
      count: 3,
      unit: "items",
    }]);
    await click(".s15-open");
    assert.equal(opened.length, 0);
    assert.equal(calls.pop()[1].preview.includes("/guides/auth"), false);
    ctx.guard = () => true;
    await click(".s15-open");
    assert.deepEqual(opened, external.map(([, url]) => ({ url, active: false })));
    await click(".s15-include");
    await click(".s15-csv");
    assert.deepEqual(parseTable(calls.pop()[1]).rows, [[
      "变更记录 v2",
      "https://docs.example.test/api/changelog#v2",
    ], ...external]);
    await change(".s15-domain", "www.rfc-editor.org");
    assert.equal(q(".s15-include").checked, false);
    await click(".s15-dedupe");
    assert.equal(q("tbody").rows.length, 2);
    assert.equal(q("tbody tr:last-child input").checked, false);
    await click(".s15-all");
    await click(".s15-csv");
    assert.deepEqual(parseTable(calls.pop()[1]).rows, [external[0], ["副本", external[0][1]]]);
    await click(".s15-dedupe");
    await click(".s15-csv");
    assert.deepEqual(parseTable(calls.pop()[1]).rows, [external[0]]);
    await change(".s15-search", "无结果");
    assert(q(".s15-md").disabled);
  }));
Deno.test("15a 选区失效三选项、过期同次重选、不续抓、显式整页、撤销重做", () =>
  fixture(async ({ page, q, click, readings, calls, chosen }) => {
    await click(selection);
    assert.deepEqual(readings, []);
    await click(".s15-read");
    assert.equal(q(".s15-href").textContent, "./changelog#v2");
    assert.equal(q(".s15-url").textContent, "https://docs.example.test/api/changelog#v2");
    await click(".s15-all");
    const previous = q(".s15-preview pre").textContent;
    const read = page.request;
    page.request = ({ scope }) => {
      readings.push(scope);
      fail("SELECTION_LOST");
    };
    await click(".s15-read");
    assert.equal(q(".s15-warning").hidden, false);
    assert(!q(".s15-warning").textContent.includes("12"));
    assert(q(".s15-urls").disabled);
    await click(".s15-keep");
    assert.equal(q(".s15-preview pre").textContent, previous);
    assert(q(".s15-notice").hidden);
    await click(".s15-read");
    page.reselect = ({ sourceId }) => {
      calls.push(sourceId);
      if (calls.length === 1) fail("TRANSFER_EXPIRED");
    };
    await click(".s15-reselect");
    assert.deepEqual(calls, ["candidate-3", "candidate-4"]);
    assert.equal(chosen.length, 4);
    assert.deepEqual(readings, ["selection", "selection", "selection"]);
    await click(".s15-read");
    assert.equal(q(".s15-warning").hidden, false);
    page.request = read;
    await click(".s15-whole");
    assert.equal(q("tbody").rows.length, 9);
    assert.deepEqual(readings, ["selection", "selection", "selection", "selection", "page"]);
    await click(".s15-undo");
    assert.equal(q("tbody").rows.length, 2);
    assert.equal(q(".s15-preview pre").textContent, previous);
    await click(".s15-undo");
    assert.equal(q("tbody").rows.length, 9);
  }));
Deno.test("15 空选区、原页换文档、无目标、拒绝、停止与迟到结果", () =>
  fixture(async ({ q, click, page, calls }) => {
    assert.equal(q(".s15-send"), null);
    await click(selection);
    page.request = () => fail("SOURCE_CHANGED");
    await click(".s15-read");
    assert(q(".s15-warning").textContent.includes("NoSelection"));
    await click(".s15-reselect");
    assert.deepEqual(calls, [["focus", "candidate-2"]]);
    let resolve;
    page.request = () => new Promise((r) => resolve = r);
    await click(".s15-read");
    await click(".s15-stop");
    resolve(whole);
    await tick();
    assert.equal(q("tbody").rows.length, 0);
    page.request = () => fail("RESTRICTED_PAGE");
    await click(".s15-read");
    assert.equal(q(".s15-notice").textContent, "RESTRICTED_PAGE");
  }, false));
Deno.test("15 输出锁、旧版本停止导航、部分范围、CSV 原值二次确认", () =>
  fixture(async ({ q, click, page, ctx, calls, opened }) => {
    page.request = () => ({
      ...sample([["=1", "/x"], ["<img>", "/y"]]),
      complete: false,
      excluded: 1,
      scanned: 3,
    });
    await click(".s15-read");
    assert(q(".s15-main").textContent.includes("studio15Partial"));
    assert.equal(q("tbody img"), null);
    await click(".s15-all");
    await click(".s15-csv");
    assert.equal(parseTable(calls.pop()[1]).rows[0][0], "'=1");
    await click(".s15-raw");
    await click(".s15-csv");
    assert.equal(calls.pop()[0], "guard");
    ctx.guard = () => true;
    await click(".s15-csv");
    assert.equal(parseTable(calls.pop()[1]).rows[0][0], "=1");
    let finish;
    ctx.copy = () => new Promise((r) => finish = r);
    await click(".s15-md");
    assert(q(".s15-item").disabled && q(".s15-domain").disabled);
    await click(".s15-item");
    assert(q(".s15-item").checked);
    finish(false);
    await tick();
    assert(q(".s15-notice").textContent.includes("CopyFailed"));
    ctx.guard = () => {
      ctx.changed("selection");
      return true;
    };
    await click(".s15-open");
    assert.equal(opened.length, 0);
    ctx.guard = () => true;
    globalThis.chrome.tabs.create = (opts) => {
      opened.push(opts);
      ctx.changed("options");
    };
    await click(".s15-open");
    assert.equal(opened.length, 1);
  }));
Deno.test("15 分页全选覆盖所有筛选结果，键盘切站，精确域名排除同名恶意后缀", () =>
  fixture(async ({ q, click, change, page, w, calls }) => {
    const entries = Array.from(
      { length: 103 },
      (_, i) => ["标题" + i, "https://one.docs.example.test/" + i],
    );
    page.request = () =>
      sample([...entries, ["one.docs.example.test", "https://one.docs.example.test.evil.test/"], [
        "相似",
        "https://one.docs.example.net/",
      ], ["相邻", "https://two.docs.example.test/"]]);
    await click(".s15-read");
    const site = q(".s15-site button");
    site.focus();
    site.dispatchEvent(new w.KeyboardEvent("keydown", { key: "End", bubbles: true }));
    assert.equal(q(ext).getAttribute("aria-pressed"), "true");
    await change(".s15-domain", "one.docs.example.test");
    assert.equal(q("tbody").rows.length, 100);
    await click(".s15-all");
    await click(".s15-next");
    assert.equal(q("tbody").rows.length, 3);
    assert(q(".s15-item").checked);
    await click(".s15-csv");
    assert.deepEqual(parseTable(calls.pop()[1]).rows, entries);
    await change(".s15-domain", "one.docs.example.test.evil.test");
    assert.equal(q("tbody").rows.length, 1);
    assert(q(".s15-md").disabled);
    await click(".s15-all");
    await click(".s15-urls");
    assert.deepEqual(calls.pop(), ["copy", "https://one.docs.example.test.evil.test/"]);
  }));
Deno.test("15a 有旧稿但无有效候选时一次重选，失败后重试不复用旧编号", () =>
  fixture(async ({ q, click, page, chosen, readings, calls }) => {
    await click(selection);
    await click(".s15-read");
    await click(".s15-all");
    page.request = () => fail("SOURCE_CHANGED");
    await click(".s15-read");
    assert(q(".s15-reselect").textContent.includes("PickAgain"));
    assert(q(".s15-warning").textContent.includes("Retained 2"));
    assert.equal(q(".s15-notice").textContent, "SOURCE_CHANGED");
    page.reselect = ({ sourceId }) => {
      calls.push(sourceId);
      fail("RESTRICTED_PAGE");
    };
    await click(".s15-reselect");
    assert.equal(chosen.length, 3);
    assert.equal(q(".s15-notice").textContent, "RESTRICTED_PAGE");
    assert(!q(".s15-warning").hidden);
    page.reselect = ({ sourceId }) => calls.push(sourceId);
    await click(".s15-reselect");
    assert.deepEqual(calls, ["candidate-3", "candidate-4"]);
    assert.deepEqual(readings, ["selection"]);
    assert(q(".s15-warning").hidden);
    assert.equal(q("tbody").rows.length, 2);
    await click(".s15-urls");
    assert.deepEqual(calls.pop(), [
      "copy",
      pair.map(([, href]) => new URL(href, origin).href).join("\n"),
    ]);
  }));
Deno.test("15 真正等待打开时禁止改域名及勾选，停止后不打开余项", () =>
  fixture(async ({ q, click, ctx, opened }) => {
    await click(".s15-read");
    await click(ext);
    await click(".s15-all");
    ctx.guard = () => true;
    let release;
    globalThis.chrome.tabs.create = (opts) =>
      new Promise((resolve) => {
        opened.push(opts);
        release = resolve;
      });
    await click(".s15-open");
    assert(q(".s15-domain").disabled && q(".s15-all").disabled && q(".s15-item").disabled);
    await click(".s15-all");
    assert(q(".s15-all").checked);
    await click(".s15-stop");
    await click(".s15-all");
    assert(!q(".s15-all").checked);
    release();
    await tick();
    assert.deepEqual(opened, [{ url: external[0][1], active: false }]);
    assert(q(".s15-open").disabled);
  }));
