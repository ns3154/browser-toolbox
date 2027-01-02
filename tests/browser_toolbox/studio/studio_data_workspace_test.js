// SPDX-License-Identifier: GPL-3.0-or-later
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

Deno.test("旧 JSON 实际工作台只发合法原稿或完整子树，宽松预览不泄漏相邻字段", async () => {
  const dom = new JSDOM(
    '<main class="tool-workbench"><div class="workbench-header-actions"></div><div id="toolbar"></div><section><footer></footer></section></main>',
    { pretendToBeVisual: true },
  );
  const win = dom.window;
  const saved = new Map();
  const controller = new AbortController();
  const sent = [];
  let message = "";
  try {
    for (
      const [key, value] of Object.entries({
        document: win.document,
        Event: win.Event,
        BrowserToolboxI18n: { message: (key) => key },
      })
    ) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    win.HTMLElement.prototype.scrollTo = () => {};
    win.HTMLElement.prototype.scrollIntoView = () => {};
    const one = (selector) => document.querySelector(selector);
    const view = mountJson({
      descriptor: globalThis.BrowserToolboxToolRegistry.get("json.format"),
      implementation: globalThis.BrowserToolboxToolLoader.load("json.format"),
      toolbar: one("#toolbar"),
      footer: one("footer"),
      signal: controller.signal,
      status(text) {
        message = text;
      },
      stats() {},
      toast() {},
      copy() {},
      handoff(...args) {
        sent.push(args);
        return { ok: true };
      },
    });
    const editor = view.input.input;
    const send = async (text, part, target = "0") => {
      view.input.set(text);
      await view.refresh();
      const start = part ? text.indexOf(part) : 0;
      assert.ok(start >= 0);
      editor.setSelectionRange(start, start + (part?.length ?? 0));
      one("#json-send-target").value = target;
      one("#json-send").click();
      await Promise.resolve();
    };
    const source = '{"id":900719925474099312345,"name":"x456y","k": [ 0, false, null ] }';
    for (const part of ["19925", "9007", "345", "456", '"id"', '"name"', "0, false", " "]) {
      await send(source, part);
      assert.equal(message, "studioDInvalid", part);
      assert.equal(sent.length, 0);
    }
    await send('{"a":123,"b":}', "123");
    assert.equal(message, "studioDRootInvalid");
    await send('{"a":123,"a":0}', "123");
    assert.equal(message, "studioDDuplicate");
    await send("{a:1, /*123*/ true: 2}", "123");
    assert.equal(message, "studioDInvalid");
    await send("{a:1, /*123*/ true: 2}", "true");
    assert.equal(message, "studioDInvalid");
    assert.equal(sent.length, 0);
    const part = " [ 0, false, null ] ";
    await send(source, part, "1");
    const from = source.indexOf(part);
    assert.deepEqual(sent.pop(), ["json.diff", {
      kind: "json",
      text: part,
      range: [from, from + part.length],
    }, { slot: "B" }]);
    await send(source, null);
    assert.deepEqual(sent.pop(), ["json.diff", { kind: "json", text: source }, { slot: "A" }]);
    await send(source, "900719925474099312345", "2");
    assert.deepEqual(sent.pop(), ["json.extract", {
      kind: "json",
      text: "900719925474099312345",
      range: [6, 27],
    }, { slot: "input" }]);
    const value = "x".repeat(5000);
    const child = "{ id: 900719925474099312345, note: '" + value + "', }";
    const loose = "{private: 'unrelated', data: " + child + "}";
    const expected = '{"id":900719925474099312345,"note":"' + value + '"}';
    await send(loose, child, "3");
    assert.equal(one("dialog pre").textContent, expected);
    assert.equal(one("dialog").textContent.includes("unrelated"), false);
    one("dialog button").click();
    await Promise.resolve();
    assert.equal(one("dialog"), null);
    assert.equal(sent.length, 0);
    await send(loose, child, "3");
    editor.setSelectionRange(0, 0);
    one('[data-choice="send"]').click();
    await Promise.resolve();
    assert.equal(message, "studioDChanged");
    assert.equal(sent.length, 0);
    await send(loose, child, "3");
    one('[data-choice="send"]').click();
    await Promise.resolve();
    const start = loose.indexOf(child);
    assert.deepEqual(sent.pop(), ["json.entity", {
      kind: "json",
      text: expected,
      range: [start, start + child.length],
    }, { slot: "sample" }]);
    assert.equal(editor.value, loose);
    await send(" {a:1,}  ", null);
    assert.equal(one("dialog pre").textContent, ' {"a":1}  ');
    one("dialog button").click();
    await Promise.resolve();
    await send("{a:1,}", null);
    assert.equal(one("dialog pre").textContent, '{"a":1}');
    controller.abort();
    await Promise.resolve();
    assert.equal(one("dialog"), null);
    assert.equal(sent.length, 0);
  } finally {
    controller.abort();
    win.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
