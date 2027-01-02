// SPDX-License-Identifier: GPL-3.0-or-later
// 用合成文档挂载真实工作台，复制只交给内存桩，不接触系统剪贴板。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../pages/tools/tool_runtime.js";
import "../../../pages/tools/json_tool.js";
import "../../../pages/tools/tool_loader.js";
import { mountJson } from "../../../pages/tools/json_workspace.js";

async function workspace(run) {
  const dom = new JSDOM(
    '<!DOCTYPE html><main class="tool-workbench"><div class="workbench-header-actions"></div>' +
      '<div id="toolbar"></div><section><footer></footer></section></main>',
    { pretendToBeVisual: true },
  );
  const win = dom.window;
  const saved = new Map();
  function replace(name, value) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const labels = {
    toolJsonCharacterCount: "{count} 字符",
    toolJsonTreeMatches: "节点 {current}/{count}",
    documentFormatterSearchNoMatch: "0/0",
    toolJsonTreeSearch: "搜索 JSON 树",
  };
  replace("document", win.document);
  replace("Event", win.Event);
  replace("BrowserToolboxI18n", { message: (key) => labels[key] ?? key });
  const one = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const messages = [], copies = [], scrolled = [];
  let status = {}, stats = [];
  const controller = new AbortController();
  win.HTMLElement.prototype.scrollTo = () => {};
  win.HTMLElement.prototype.scrollIntoView = function () {
    scrolled.push(this);
  };
  try {
    const ctx = {
      descriptor: globalThis.BrowserToolboxToolRegistry.get("json.format"),
      implementation: globalThis.BrowserToolboxToolLoader.load("json.format"),
      toolbar: one("#toolbar"),
      footer: one("footer"),
      signal: controller.signal,
      status(text, flags) {
        status = { text, ...flags };
      },
      stats(...parts) {
        stats = parts;
      },
      toast(text) {
        messages.push(text);
      },
      copy(text, options) {
        if (text || options?.allowEmpty) copies.push(text);
      },
    };
    const view = mountJson(ctx);
    const input = one("#json-tree-search");
    const count = () => one("#json-tree-count").textContent;
    const current = () => one('.json-row[aria-current="true"]');
    const enter = async (value) => {
      view.input.set(value);
      await view.refresh();
    };
    const query = (value, composing = false) => {
      input.value = value;
      input.dispatchEvent(new win.InputEvent("input", { bubbles: true, isComposing: composing }));
    };
    const change = (selector, value) => {
      const element = one(selector);
      element.value = value;
      element.dispatchEvent(new win.Event("change", { bubbles: true }));
    };
    const key = (value, options = {}, element = input) => {
      const event = new win.KeyboardEvent("keydown", {
        key: value,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await run({
      one,
      all,
      input,
      count,
      current,
      enter,
      query,
      change,
      key,
      view,
      copies,
      messages,
      status: () => status,
      stats: () => stats,
      replace,
      scrolled,
      controller,
    });
  } finally {
    controller.abort();
    win.close();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

Deno.test("修正输入后立即清除旧的 JSON 语法错误，解析完成前不允许复制", () =>
  workspace(async ({ enter, view, status, one }) => {
    await enter('{"unfinished":');
    assert.equal(status().error, true);
    view.input.set('{"ok":true}');
    assert.deepEqual(status(), { text: "" });
    assert.equal(one("#tool-copy").disabled, true);
    await view.refresh();
    assert.equal(status().ok, true);
    assert.equal(one("#tool-copy").disabled, false);
  }));

Deno.test("JSON 树查找自动展开，循环导航保留输入焦点，清空恢复原折叠", () =>
  workspace(async ({ one, all, input, count, current, enter, query, change, key, scrolled }) => {
    await enter('{z:{HiT:"hit hit"},a:[{child:"HIT"}],hit:{deep:1},other:{id:2}}');
    const original = one("#tool-output").textContent;
    one("#json-fold-all").click();
    assert.equal(all(".json-row").length, 1);
    input.focus();
    query("hit");
    assert.equal(count(), "节点 1/3");
    assert.equal(all("mark").length, 5);
    assert.equal(current().dataset.jsonKey, "HiT");
    assert.equal(all('.json-row[aria-current="true"] mark').length, 3);
    assert.equal(scrolled.at(-1), current().querySelector("mark"));
    assert.ok(one('[data-json-key="deep"]'));
    assert.equal(one('[data-json-key="id"]'), null);
    const first = current();
    assert.equal(key("Enter"), true);
    assert.equal(current().dataset.jsonKey, "child");
    assert.equal(count(), "节点 2/3");
    assert.equal(document.activeElement, input);
    assert.equal(key("Enter", { shiftKey: true }), true);
    assert.equal(current(), first);
    one("#json-tree-prev").click();
    assert.equal(current().dataset.jsonKey, "hit");
    assert.equal(count(), "节点 3/3");
    one("#json-tree-next").click();
    assert.equal(current(), first);
    assert.equal(all('.json-row[aria-current="true"]').length, 1);
    change("#json-tree-scope", "keys");
    assert.equal(count(), "节点 1/2");
    assert.equal(all(".token-key mark").length, 2);
    assert.equal(all(".token-string mark").length, 0);
    change("#json-tree-scope", "values");
    assert.equal(count(), "节点 1/2");
    assert.equal(all(".token-key mark").length, 0);
    assert.equal(all(".token-string mark").length, 3);
    query("无此项");
    assert.equal(count(), "0/0");
    assert.ok(one("#json-tree-next").disabled && one("#json-tree-prev").disabled);
    assert.equal(current(), null);
    query("hit");
    assert.equal(key("Escape"), true);
    assert.equal(input.value, "");
    assert.equal(count(), "");
    assert.equal(all(".json-row").length, 1);
    assert.equal(all("mark").length, 0);
    assert.equal(one("#tool-output").textContent, original);
  }));

Deno.test("JSON 树复制以所点节点为准，支持转义、空键、重复键和退出操作组", () =>
  workspace(async ({ one, all, current, enter, query, key, copies, messages }) => {
    await enter('{rows:[{"a.b":{"":"x\\ny"}}],v:9007199254740993,v:-0,empty:"",bad:{"\\udfff":0}}');
    query('""');
    const row = current();
    const more = row.querySelector(".json-copy-options");
    assert.equal(row.dataset.jsonKey, "");
    assert.equal(row.querySelector("mark").textContent, '""');
    more.click();
    assert.equal(more.getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement, one(".json-copy-path"));
    assert.equal(key("Escape", {}, document.activeElement), true);
    assert.equal(document.activeElement, more);
    assert.equal(one(".json-copy-actions"), null);
    function copy(target, what) {
      target.querySelector(".json-copy-options").click();
      assert.equal(all(".json-copy-actions").length, 1);
      target.querySelector(".json-copy-" + what).click();
      assert.equal(one(".json-copy-actions"), null);
    }
    copy(row, "path");
    copy(row, "jsonpath");
    copy(row, "value");
    row.querySelector(".json-copy-node").click();
    const repeated = all('[data-json-key="v"]');
    copy(repeated[0], "value");
    copy(repeated[1], "value");
    copy(one('[data-json-key="empty"]'), "value");
    copy(one(".json-row"), "path");
    copy(one(".json-row"), "jsonpath");
    copy(all(".json-row").at(-1), "jsonpath");
    assert.deepEqual(copies, [
      'rows[0]["a.b"][""]',
      '$.rows[0]["a.b"][""]',
      "x\ny",
      '"x\\ny"',
      "9007199254740993",
      "-0",
      "",
      "$",
      "$",
    ]);
    assert.deepEqual(messages, ["toolJsonTreeInvalidPath"]);
  }));

Deno.test("JSON 树刷新后重算排序和转义命中，隐藏、非法、清空或撤销后不能沿用旧节点", () =>
  workspace(
    async ({ one, all, current, count, query, view, enter, change, copies, controller }) => {
      const source = '{z:"<img src=x>hit",a:"Hit",payload:\'{"Hit":42}\'}';
      await enter(source);
      query("hit");
      assert.equal(count(), "节点 1/3");
      assert.equal(current().dataset.jsonKey, "z");
      assert.equal(one("img"), null);
      change("#json-sort", "ascending");
      await view.refresh();
      assert.equal(current().dataset.jsonKey, "a");
      change("#json-tree-scope", "keys");
      assert.equal(count(), "0/0");
      one("#json-expand-escaped").click();
      await view.refresh();
      assert.equal(current().dataset.jsonKey, "Hit");
      one('[data-json-key="payload"] .json-copy-node').click();
      assert.deepEqual(JSON.parse(copies[0]), { Hit: 42 });
      assert.equal(view.input.input.value, source);
      one('[data-segment="json-view"] [data-value="source"]').click();
      assert.equal(one(".json-tree-controls").hidden, true);
      assert.equal(one("#json-result-tree").hidden, true);
      one(".json-copy-node").click();
      assert.equal(copies.length, 1);
      await enter('{hit:"new"}');
      one('[data-segment="json-view"] [data-value="tree"]').click();
      assert.equal(current().dataset.jsonKey, "hit");
      assert.equal(count(), "节点 1/1");
      current().querySelector(".json-copy-options").click();
      const stale = one(".json-copy-value");
      view.input.set("{broken:");
      assert.equal(one("#tool-copy").disabled, true);
      assert.equal(one("#tool-output").textContent, "");
      assert.equal(all(".json-row").length, 0);
      assert.equal(count(), "");
      stale.click();
      await view.refresh();
      assert.equal(one("#json-tree-next").disabled, true);
      assert.equal(one("#json-fold-all").disabled, true);
      assert.equal(current(), null);
      await enter("{hit:42}");
      assert.equal(count(), "节点 1/1");
      await enter("");
      assert.equal(one("#json-result-tree").textContent, "");
      assert.equal(one("#json-tree-search").value, "");
      assert.equal(count(), "");
      await enter('{"y":"z"}');
      const copy = one(".json-copy-node");
      controller.abort();
      copy.click();
      assert.equal(copies.length, 1);
      assert.equal(all(".json-row").length, 0);
    },
  ));

Deno.test("JSON 树输入法组字期间不抢按键，文字和标记始终以纯文本展示", () =>
  workspace(async ({ one, all, input, current, count, enter, query, key }) => {
    await enter('{"\\u4e2d文":"<svg onload=alert(1)>","x":"中文"}');
    input.focus();
    query("中", true);
    assert.equal(key("Enter", { isComposing: true }), false);
    assert.equal(key("Escape", { isComposing: true }), false);
    assert.equal(input.value, "中");
    assert.equal(current(), null);
    input.dispatchEvent(new Event("compositionend"));
    assert.equal(count(), "节点 1/2");
    assert.equal(current().querySelector("mark").textContent, "\\u4e2d");
    assert.equal(key("Enter", { ctrlKey: true }), false);
    query("<svg");
    assert.equal(count(), "节点 1/1");
    assert.equal(one("mark").textContent, "<svg");
    assert.equal(all(".json-row-text svg").length, 0);
    assert.equal(one("[onload]"), null);
    assert.equal(all(".json-row-text mark").length, 1);
  }));

Deno.test("JSON 树跨过预览页定位，源码模式不渲染隐藏节点，快速换词与撤销可取消待处理搜索", () =>
  workspace(async ({ one, all, query, enter, key, count, current, copies, controller }) => {
    await enter('"hit"');
    query("hit");
    one('[data-segment="json-view"] [data-value="source"]').click();
    await enter(
      JSON.stringify(["hit-1", "hit-2", ...Array(3100).fill(0), { late: [{ hit: "last" }] }]),
    );
    assert.equal(all(".json-row").length, 0);
    one('[data-segment="json-view"] [data-value="tree"]').click();
    assert.equal(count(), "节点 1/3");
    assert.ok(all(".json-row").length <= 501);
    const first = current();
    one("#json-tree-next").click();
    assert.equal(count(), "节点 2/3");
    assert.ok(first.isConnected);
    one("#json-tree-next").click();
    assert.equal(count(), "节点 3/3");
    assert.ok(!first.isConnected);
    assert.equal(current().dataset.jsonKey, "hit");
    current().querySelector(".json-copy-options").click();
    one(".json-copy-jsonpath").click();
    assert.deepEqual(copies, ["$[3102].late[0].hit"]);
    one("#json-fold-all").click();
    assert.equal(all(".json-row").length, 1);
    one("#json-tree-prev").click();
    assert.equal(current().dataset.jsonKey, "hit");
    assert.ok(current().querySelector("mark"));
    query("missing");
    query("last");
    key("Enter");
    assert.equal(count(), "节点 1/1");
    assert.equal(current().querySelector("mark").textContent, "last");
    query("0");
    controller.abort();
    assert.equal(one("#json-tree-search").value, "");
    assert.equal(count(), "");
    assert.equal(one("#json-tree-next").disabled, true);
    assert.equal(one("#json-result-tree").textContent, "");
  }));

Deno.test("JSON 树搜索跳到窗口末行的对象时，展开其子节点且仍遵守显示上限", () =>
  workspace(async ({ one, all, current, count, enter, input, query, key, copies }) => {
    // 根节点和前 499 个键占据前 500 行，第二处命中恰好落在搜索窗口末行。
    const fields = Object.fromEntries(Array.from({ length: 498 }, (_, i) => ["k" + i, 0]));
    await enter(JSON.stringify({ hitA: 0, ...fields, hitB: { only: 1 } }));
    input.focus();
    query("hit");
    key("Enter");
    assert.equal(current().dataset.jsonKey, "hitA");
    assert.equal(one('[data-json-key="only"]'), null);
    key("Enter");
    assert.equal(current().dataset.jsonKey, "hitB");
    assert.equal(count(), "节点 2/2");
    assert.equal(current().querySelector(".json-toggle").getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement, input);
    assert.ok(all(".json-row").length <= 501);
    const child = current().parentElement.querySelector('[data-json-key="only"]');
    assert.ok(child);
    child.querySelector(".json-copy-options").click();
    one(".json-copy-jsonpath").click();
    assert.deepEqual(copies, ["$.hitB.only"]);
    one("#json-tree-prev").click();
    assert.equal(current().dataset.jsonKey, "hitA");
  }));

Deno.test("JSON 树折叠状态按原序号区分重名节点，换输入后清除", () =>
  workspace(async ({ one, all, enter, query, change, view }) => {
    await enter("{z:0,same:{first:1},same:{second:2}}");
    const duplicates = all('[data-json-key="same"]');
    duplicates[0].querySelector(".json-toggle").click();
    assert.equal(one('[data-json-key="first"]'), null);
    assert.ok(one('[data-json-key="second"]'));
    query("first");
    assert.ok(one('[data-json-key="first"]'));
    query("");
    change("#json-sort", "ascending");
    await view.refresh();
    assert.equal(one('[data-json-key="first"]'), null);
    assert.ok(one('[data-json-key="second"]'));
    await enter("{z:0,other:{fresh:1}}");
    assert.ok(one('[data-json-key="fresh"]'));
  }));

Deno.test("JSON 大文本输入合并统计，外部赋值、清空和卸载不会留下旧计数", () =>
  workspace(async ({ view, stats, controller, replace, enter }) => {
    const pending = new Set();
    const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout;
    replace("setTimeout", (fn, delay, ...args) => {
      if (delay !== 150) return schedule(fn, delay, ...args);
      pending.add(fn);
      return fn;
    });
    replace("clearTimeout", (id) => {
      if (typeof id === "function") pending.delete(id);
      else cancel(id);
    });
    const runtime = globalThis.BrowserToolboxToolRuntime;
    let encodes = 0;
    replace("BrowserToolboxToolRuntime", {
      ...runtime,
      byteLength(value) {
        encodes++;
        return runtime.byteLength(value);
      },
    });
    let inputs = 0;
    view.input.input.addEventListener("input", () => inputs++);
    const large = "汉😀".repeat(50000);
    view.input.set(large);
    view.input.set(large + "汉");
    view.input.input.dispatchEvent(new Event("selectionchange"));
    assert.equal(inputs, 2);
    assert.equal(encodes, 0);
    assert.deepEqual(stats(), []);
    assert.equal(pending.size, 1);
    const [start] = pending;
    pending.delete(start);
    await start();
    assert.equal(encodes, 1);
    assert.deepEqual(stats().slice(1, 3), ["100001 字符", "350003 B"]);
    await enter('"汉😀"');
    assert.equal(encodes, 2);
    assert.deepEqual(stats().slice(1, 3), ["4 字符", "9 B"]);
    await enter(" \n\t");
    assert.equal(encodes, 3);
    assert.deepEqual(stats().slice(1, 3), ["3 字符", "3 B"]);
    // 同样的 UTF-16 长度，直接赋值没有 input 事件，刷新须按新值校验。
    view.input.input.value = "汉😀";
    await view.refresh();
    assert.equal(inputs, 4);
    assert.equal(encodes, 4);
    assert.deepEqual(stats().slice(1, 3), ["2 字符", "7 B"]);
    view.input.set(large);
    view.input.set("");
    assert.deepEqual(stats().slice(1, 3), ["0 字符", "0 B"]);
    await view.refresh();
    assert.equal(encodes, 4);
    assert.equal(pending.size, 0);
    view.input.set(large);
    const before = stats();
    controller.abort();
    assert.equal(pending.size, 0);
    await view.refresh();
    view.input.input.dispatchEvent(new Event("selectionchange"));
    assert.equal(stats(), before);
    assert.equal(inputs, 7);
    assert.equal(encodes, 4);
  }));

Deno.test("JSON 连续超限输入只编码最终值一次，限额内的外部赋值能恢复", () =>
  workspace(async ({ view, stats, status, replace }) => {
    // 在编码器处计数，覆盖共享模块在挂载前捕获的运行时引用。
    let encodes = 0, inputs = 0;
    replace("TextEncoder", class extends TextEncoder {
      encode(value) {
        encodes++;
        return super.encode(value);
      }
    });
    const runtime = globalThis.BrowserToolboxToolRuntime;
    replace("BrowserToolboxToolRuntime", { ...runtime, MAX_RENDER_BYTES: 5 });
    view.input.input.addEventListener("input", () => inputs++);
    view.input.set('"😀"');
    view.input.set('"汉汉"');
    view.input.set('"😀汉"');
    assert.equal(inputs, 3);
    assert.equal(encodes, 0);
    await view.refresh();
    assert.equal(encodes, 1);
    assert.deepEqual(status(), { text: "toolWorkbenchInputLimit", error: true });
    assert.deepEqual(stats().slice(1, 3), ["4 字符", "9 B"]);
    view.input.input.dispatchEvent(new Event("selectionchange"));
    assert.equal(encodes, 1);
    view.input.input.value = '"汉"';
    await view.refresh();
    assert.equal(inputs, 3);
    assert.equal(status().ok, true);
    assert.deepEqual(stats().slice(1, 3), ["3 字符", "5 B"]);
  }));
