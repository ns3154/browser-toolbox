// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../pages/tools/tool_runtime.js";
import "../../../pages/tools/json_tool.js";
import "../../../pages/tools/table_tool.js";
import "../../../pages/tools/time_tool.js";
import "../../../pages/tools/tool_loader.js";
import { run as convertConfig } from "../../../pages/tools/properties_yaml_tool.js";
import { mountWorkbench } from "../../../pages/tools/workbench.js";

const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
const pair = { kind: "selectionDiff", left: "左", right: "右" };

async function handoff(toolId, run) {
  const { window } = new JSDOM(html, { pretendToBeVisual: true });
  const saved = new Map();
  const session = new AbortController();
  const timers = new Set();
  const started = Promise.withResolvers(), selection = Promise.withResolvers();
  const acknowledging = Promise.withResolvers(), receipt = Promise.withResolvers();
  let receipts = 0, conversions = 0;
  const $ = (selector) => window.document.querySelector(selector);
  function replace(key, value) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    window.HTMLElement.prototype.scrollTo = () => {};
    replace("window", window);
    replace("document", window.document);
    if (toolId === "time.convert") {
      replace(
        "matchMedia",
        () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      );
      replace("requestAnimationFrame", window.requestAnimationFrame.bind(window));
      replace("cancelAnimationFrame", window.cancelAnimationFrame.bind(window));
    }
    replace("Event", window.Event);
    replace("BrowserToolboxI18n", { message: (key) => key, apply() {} });
    // 手动推进编辑防抖，不依赖机器速度，也不让定时器跨用例运行。
    replace("setTimeout", (callback) => {
      timers.add(callback);
      return callback;
    });
    replace("clearTimeout", (callback) => timers.delete(callback));
    const flush = async () => {
      for (const callback of [...timers]) {
        timers.delete(callback);
        await callback();
      }
    };
    const implementation = toolId === "config.convert"
      ? { run: ({ input, options }) => convertConfig(input, options) }
      : globalThis.BrowserToolboxToolLoader.load(toolId);
    const ready = mountWorkbench(
      globalThis.BrowserToolboxToolRegistry.get(toolId),
      {
        run(request) {
          conversions++;
          return implementation.run(request);
        },
      },
      new URLSearchParams({ source: "selection", inputToken: "a".repeat(32) }),
      () => {
        started.resolve();
        return selection.promise;
      },
      () => {
        receipts++;
        acknowledging.resolve();
        return receipt.promise;
      },
      { signal: session.signal },
    );
    await Promise.race([started.promise, ready.then(() => assert.fail("未领取选区"))]);
    const input = $(toolId === "time.convert" ? "#time-input" : "#tool-input");
    const edit = (value) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const state = () => ({
      value: input.value,
      message: $("#tool-status").textContent,
      status: $("#tool-status").dataset.state,
      output: $("#tool-output").textContent,
      copyDisabled: $("#tool-copy").disabled,
      conversions,
    });
    const deliver = (value) => selection.resolve({ toolId, input: value });
    const finish = async (expected) => {
      receipt.resolve(true);
      await ready;
      await flush();
      assert.equal(receipts, expected);
    };
    const waitForAck = () =>
      Promise.race([acknowledging.promise, ready.then(() => assert.fail("未等待确认"))]);
    await run({
      $,
      input,
      edit,
      state,
      flush,
      deliver,
      finish,
      waitForAck,
      selection,
      ready,
      session,
    });
  } finally {
    session.abort();
    receipt.resolve(true);
    window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

for (
  const [id, old, fresh, name] of [
    ["json.format", '{"v":"old"}', '{"v":"fresh"}', "data.json"],
    ["config.convert", "v=old", "v=fresh", "data.properties"],
    ["table.convert", "k,v\na,old", "k,v\na,fresh", "data.csv"],
  ]
) {
  Deno.test(`${id} 编辑、清空后静默丢弃迟到选区，不确认`, async () => {
    for (const clear of [false, true]) {
      await handoff(id, async ({ $, edit, state, flush, deliver, finish }) => {
        edit(fresh);
        if (clear) $("#tool-input-clear").click();
        await flush();
        const before = state();
        assert.equal(before.value, clear ? "" : fresh);
        if (clear) assert.equal(before.output, "");
        else assert.match(before.output, /fresh/);
        deliver(old);
        await finish(0);
        assert.deepEqual(state(), before);
      });
    }
  });

  Deno.test(`${id} 文件读取期间拒绝旧选区，保留本次文件结果`, () =>
    handoff(id, async ({ $, state, deliver, finish, selection }) => {
      const file = $("#tool-file"), read = Promise.withResolvers();
      const bytes = new TextEncoder().encode(fresh);
      let reading = false;
      const begin = () => {
        reading = true;
        return read.promise;
      };
      Object.defineProperty(file, "files", {
        value: [{ name, size: bytes.length, text: begin, arrayBuffer: begin }],
      });
      file.dispatchEvent(new Event("change", { bubbles: true }));
      assert.ok(reading);
      const before = state();
      deliver(old);
      await selection.promise;
      await Promise.resolve();
      assert.deepEqual(state(), before);
      read.resolve(id === "config.convert" ? bytes.buffer : fresh);
      await finish(0);
      assert.equal(state().value, fresh);
      assert.match(state().output, /fresh/);
      assert.equal($("#tool-file-trigger").title, name);
    }));

  Deno.test(`${id} 超限或读取失败且未编辑时仍能收到有效选区`, async () => {
    for (const oversized of [true, false]) {
      await handoff(id, async ({ $, state, deliver, finish, selection }) => {
        const file = $("#tool-file"), read = Promise.withResolvers();
        let started = 0;
        const begin = () => {
          started++;
          return read.promise;
        };
        Object.defineProperty(file, "files", {
          value: [{
            name,
            size: oversized ? 100 * 1024 * 1024 : 3,
            text: begin,
            arrayBuffer: begin,
          }],
        });
        file.dispatchEvent(new Event("change", { bubbles: true }));
        assert.equal(started, Number(!oversized));
        deliver(old);
        await selection.promise;
        if (!oversized) {
          assert.equal(state().value, "");
          read.reject(new Error("模拟读取中断"));
        }
        await finish(1);
        assert.equal(state().value, old);
        assert.match(state().output, /old/);
        assert.equal($("#tool-file-trigger").title, "");
      });
    }
  });

  Deno.test(`${id} 正常预填只确认一次，确认在途时保留后续编辑`, async () => {
    for (const change of [false, true]) {
      await handoff(id, async ({ input, edit, state, flush, deliver, waitForAck, finish }) => {
        deliver(old);
        await waitForAck();
        assert.equal(input.value, old);
        if (change) edit(fresh);
        await flush();
        const before = state();
        assert.match(before.output, change ? /fresh/ : /old/);
        if (!change) assert.equal(before.conversions, 1);
        await finish(1);
        assert.deepEqual(state(), before);
      });
    }
  });
}

Deno.test("JSON 已接管时，迟到的双侧输入或失效令牌均不能覆盖新错误提示", async () => {
  for (const payload of [{ toolId: "json.format", input: pair }, null]) {
    await handoff("json.format", async ({ edit, state, flush, selection, finish }) => {
      edit('{"fresh":');
      await flush();
      const before = state();
      assert.equal(before.status, "error");
      selection.resolve(payload);
      await finish(0);
      assert.deepEqual(state(), before);
    });
  }
});

Deno.test("JSON 未编辑时失效令牌提示错误且不确认", () =>
  handoff("json.format", async ({ selection, finish, state }) => {
    selection.resolve(null);
    await finish(0);
    assert.equal(state().status, "error");
    assert.equal(state().message, "toolTokenInvalid");
    assert.equal(state().value, "");
  }));

Deno.test("JSON 未编辑时原样预填空白字符串并确认一次", () =>
  handoff("json.format", async ({ input, deliver, waitForAck, finish, state }) => {
    const whitespace = " \t\n ";
    deliver(whitespace);
    await waitForAck();
    assert.equal(input.value, whitespace);
    await finish(1);
    assert.equal(state().value, whitespace);
    assert.equal(state().message, "");
    assert.equal(state().status, "");
    assert.equal(state().output, "");
    assert.equal(state().copyDisabled, true);
  }));

Deno.test("领取异常不能清掉手动结果，已撤销的工作台不写入也不确认", async () => {
  await handoff("json.format", async ({ edit, state, flush, selection, finish }) => {
    edit('{"fresh":1}');
    await flush();
    const before = state();
    assert.match(before.output, /fresh/);
    selection.reject(new Error("交接中断"));
    await finish(0);
    assert.deepEqual(state(), before);
  });
  await handoff("json.format", async ({ input, deliver, ready, session }) => {
    session.abort();
    deliver('{"old":1}');
    await assert.rejects(ready, /CANCELLED/);
    assert.equal(input.value, "");
  });
});

Deno.test("时间工作台编辑、主动清空、填现在和拨时均保护用户操作", async () => {
  for (const action of ["输入", "清空", "现在", "拨时"]) {
    await handoff("time.convert", async ({ $, input, edit, deliver, finish }) => {
      if (action === "清空") $("#time-clear").click();
      else if (action === "现在") $("#time-fill-now").click();
      else {
        edit("1767225600");
        if (action === "拨时") $('.tc-hour[data-col="13"]').click();
      }
      const value = input.value;
      if (action === "清空") assert.equal(value, "");
      else if (action === "现在") assert.match(value, /^\d{13}$/);
      else assert.equal(value, action === "拨时" ? "1767229200" : "1767225600");
      const result = () => $('[data-time-result="milliseconds"] code').textContent;
      const before = result();
      assert.equal(
        before,
        value ? String(value.length === 10 ? Number(value) * 1000 : value) : "—",
      );
      deliver("1700000000");
      await finish(0);
      assert.equal(input.value, value);
      assert.equal(result(), before);
    });
  }
});

Deno.test("时间工作台正常预填确认一次，确认返回时保留用户清空和最新结果", async () => {
  for (const clear of [false, true]) {
    await handoff("time.convert", async ({ $, input, deliver, waitForAck, finish }) => {
      deliver("1767225600");
      await waitForAck();
      assert.equal(input.value, "1767225600");
      assert.equal($('[data-time-result="seconds"] code').textContent, "1767225600");
      assert($(".tc-hour[data-col='13']"));
      if (clear) $("#time-clear").click();
      await finish(1);
      assert.equal(input.value, clear ? "" : "1767225600");
      assert.equal($('[data-time-result="seconds"] code').textContent, clear ? "—" : "1767225600");
    });
  }
});

Deno.test("JSON 在确认前已定位到第二个结果，迟到的确认不能重新计算或改变位置", () =>
  handoff("json.format", async ({ $, state, deliver, waitForAck, finish, flush }) => {
    deliver('{"first":"match","second":"match"}');
    await waitForAck();
    await flush();
    assert.equal(state().conversions, 1);
    const search = $("#json-tree-search");
    search.value = "match";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    $("#json-tree-next").click();
    const current = () => $('.json-row[aria-current="true"]')?.dataset.jsonKey;
    assert.equal(current(), "second");
    await finish(1);
    assert.equal(state().conversions, 1);
    assert.equal(current(), "second");
  }));
