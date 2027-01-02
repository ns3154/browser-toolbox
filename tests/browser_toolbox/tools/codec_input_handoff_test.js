// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../pages/tools/tool_runtime.js";
import "../../../pages/tools/codec_tool.js";
import "../../../pages/tools/tool_loader.js";

const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
const url = "chrome-extension://fixture/pages/tools/index.html";
const toolId = "codec.transform";

Deno.test("编码转换在领取前监听编辑和文件，确认后保留新输入和实际结果", async () => {
  const saved = new Map();
  function replace(key, value) {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  let dom, start;
  try {
    replace("BrowserToolboxI18n", { message: (key) => key, applyStoredLocale() {} });
    replace("BrowserToolboxTheme", { applyStoredTheme() {}, watchTheme() {} });
    // 仅捕获一次真实入口的挂载回调，每组使用新文档及独立消息。
    const initialWindow = {};
    initialWindow.top = initialWindow;
    replace("window", initialWindow);
    replace("document", {
      addEventListener(type, handler) {
        if (type === "DOMContentLoaded") start = handler;
      },
    });
    replace("location", new URL(url + "?tool=" + toolId + "&source=selection&inputToken=example"));
    replace("chrome", { runtime: { getURL: () => url }, i18n: { getMessage: (id) => id } });
    await import("../../../pages/tools/index.js");
    assert.equal(typeof start, "function");
    for (
      const operation of [
        "正常",
        "手动编辑",
        "清空",
        "文件在读",
        "确认中编辑",
        "确认中清空",
        "领取异常",
        "切换格式",
        "恢复文本",
        "文件在读时切换格式",
        "文件在读时手动编辑",
        "文件在读时清空",
        "文件读取失败",
        "文件超限",
        "确认时文件超限",
      ]
    ) {
      dom = new JSDOM(html, { url: location.href });
      const win = dom.window;
      replace("window", win);
      replace("document", win.document);
      replace("Event", win.Event);
      const $ = (id) => document.getElementById(id);
      const claimed = Promise.withResolvers(), selection = Promise.withResolvers();
      const applied = Promise.withResolvers(), receipt = Promise.withResolvers();
      const file = Promise.withResolvers();
      let claims = 0, acks = 0, reading = false;
      chrome.runtime.sendMessage = (request) => {
        if (request.handler === "browserToolbox.consumeToolInput") {
          claims++;
          claimed.resolve();
          return selection.promise;
        }
        assert.equal(request.handler, "browserToolbox.ackToolInput");
        acks++;
        applied.resolve();
        return receipt.promise;
      };
      assert.ok($("tool-input").closest("[inert]"));
      const ready = start();
      const wait = (event) =>
        Promise.race([event.promise, ready.then(() => assert.fail("提前结束交接"))]);
      await wait(claimed);
      const input = $("tool-input");
      assert.equal(input.closest("[inert]"), null);
      const edit = () => {
        input.value = "fresh";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const accepted = [
        "正常",
        "切换格式",
        "确认中编辑",
        "确认中清空",
        "文件读取失败",
        "文件超限",
        "确认时文件超限",
      ].includes(operation);
      const choose = () => {
        Object.defineProperty($("tool-file"), "files", {
          value: [{
            name: "sample.txt",
            type: "text/plain",
            size: operation.endsWith("文件超限") ? 100 * 1024 * 1024 : 5,
            arrayBuffer() {
              reading = true;
              return file.promise;
            },
          }],
        });
        $("tool-file").dispatchEvent(new Event("change"));
        assert.equal(reading, !operation.endsWith("文件超限"));
      };
      if (operation.startsWith("文件")) {
        choose();
        if (operation.endsWith("切换格式")) {
          document.querySelector('[data-codec-type="url"]').click();
        }
      } else if (operation === "恢复文本") {
        input.value = "fresh";
      } else if (operation === "切换格式") {
        document.querySelector('[data-codec-type="url"]').click();
      } else if (!accepted) {
        edit();
        if (operation === "清空") $("codec-clear").click();
      }
      if (operation === "领取异常") selection.reject(new Error("交接中断"));
      else selection.resolve({ toolId, input: "old" });
      if (reading) {
        await selection.promise;
        await Promise.resolve();
        assert.equal(input.value, "", operation);
        assert.equal(acks, 0);
        if (operation === "文件读取失败") file.reject(new Error("测试文件读取失败"));
        else {
          if (operation.endsWith("手动编辑")) edit();
          if (operation.endsWith("清空")) $("codec-clear").click();
          if (operation.endsWith("手动编辑") || operation.endsWith("清空")) {
            // 用户已接管时不能等待读取。文件随后成功也不能改动内容或发出确认。
            await ready;
          }
          file.resolve(new TextEncoder().encode("file text").buffer);
          await file.promise;
        }
      }
      if (accepted) {
        await wait(applied);
        assert.equal(input.value, "old");
        if (operation === "确认中编辑") edit();
        if (operation === "确认中清空") $("codec-clear").click();
        if (operation === "确认时文件超限") {
          choose();
          await new Promise((resolve) => setTimeout(resolve, 0));
          assert.equal($("codec-encode-result").querySelector("pre").textContent, btoa("old"));
        }
      }
      receipt.resolve(false);
      await ready;
      assert.equal(document.body.dataset.toolReady, "true");
      assert.equal(claims, 1);
      assert.equal(acks, Number(accepted), operation);
      if (operation.endsWith("文件超限")) {
        assert.equal($("tool-status").textContent, "toolFileTooLarge");
      }
      if (operation === "文件读取失败") {
        assert.equal($("tool-status").textContent, "toolWorkbenchFileError");
      }
      const imported = ["文件在读", "文件在读时切换格式"].includes(operation);
      const expected = operation.endsWith("清空")
        ? ""
        : imported
        ? "file text"
        : accepted && operation !== "确认中编辑"
        ? "old"
        : "fresh";
      assert.equal(input.value, expected, operation);
      // 手动执行会清理编辑防抖。等当前计算实际结束，核对界面和底层转换均使用新值。
      const run = $("tool-run");
      if (!run.disabled) run.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(run.disabled, false);
      const encoded = operation.endsWith("切换格式")
        ? encodeURIComponent(expected)
        : btoa(expected);
      assert.equal($("codec-encode-result").querySelector("pre").textContent, encoded);
      assert.equal($("tool-file-name").textContent, imported ? "sample.txt" : "toolFileNone");
      dom.window.close();
    }

    // 用受控的读取、计算和确认逐个放行旧操作，避免依赖真实文件、剪贴板或机器速度。
    const codec = globalThis.BrowserToolboxCodecTool;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    for (const scenario of ["读取中换超限文件", "读取失败", "超限"]) {
      for (const copyBeforeReceipt of [false, true]) {
        const label = scenario + (copyBeforeReceipt ? "先复制" : "先确认");
        const selection = Promise.withResolvers(), receipt = Promise.withResolvers();
        const file = Promise.withResolvers(), calculation = Promise.withResolvers();
        const messages = [], copies = [], reads = [], inputs = [];
        replace(
          "location",
          new URL(
            url + "?tool=" + toolId + "&source=selection&inputToken=example&notice=empty-selection",
          ),
        );
        dom = new JSDOM(html, { url: location.href });
        replace("window", dom.window);
        replace("document", dom.window.document);
        replace("Event", dom.window.Event);
        replace("navigator", {
          clipboard: {
            writeText(text) {
              copies.push(text);
              return Promise.resolve();
            },
          },
        });
        replace("BrowserToolboxCodecTool", {
          ...codec,
          async run(input, options) {
            inputs.push(input);
            await calculation.promise;
            return codec.run(input, options);
          },
        });
        chrome.runtime.sendMessage = (request) => {
          messages.push(request.handler);
          return request.handler === "browserToolbox.consumeToolInput"
            ? selection.promise
            : receipt.promise;
        };
        const $ = (id) => document.getElementById(id);
        const chooseFile = (name, size) => {
          Object.defineProperty($("tool-file"), "files", {
            configurable: true,
            value: [{
              name,
              size,
              type: "text/plain",
              arrayBuffer() {
                reads.push(name);
                return file.promise;
              },
            }],
          });
          $("tool-file").dispatchEvent(new Event("change"));
        };
        const checkStatus = (key) => {
          assert.equal($("tool-status").textContent, key, label);
          assert.equal(
            $("tool-status").classList.contains("is-error"),
            key !== "toolCopied",
            label,
          );
        };
        const checkInput = () => {
          assert.equal($("tool-input").value, "old", label);
          assert.equal($("tool-file-name").textContent, "toolFileNone", label);
          assert.deepEqual(messages, [
            "browserToolbox.consumeToolInput",
            "browserToolbox.ackToolInput",
          ], label);
        };
        const ready = start();
        await settle();
        assert.deepEqual(messages, ["browserToolbox.consumeToolInput"], label);
        const replacing = scenario === "读取中换超限文件";
        const failed = scenario === "读取失败";
        const error = failed ? "toolWorkbenchFileError" : "toolFileTooLarge";
        if (replacing) chooseFile("A.txt", 5);
        selection.resolve({ toolId, input: "old" });
        await settle();
        if (replacing) {
          assert.equal($("tool-input").value, "", label);
          assert.equal(messages.length, 1, label);
        } else {
          checkInput();
          assert.equal($("tool-run").disabled, true, label);
        }
        if (failed) {
          chooseFile("A.txt", 5);
          file.reject(new Error("合成读取失败"));
        } else {
          chooseFile("B.txt", 100 * 1024 * 1024);
        }
        await settle();
        assert.deepEqual(reads, scenario === "超限" ? [] : ["A.txt"], label);
        // 超限替换须立即解除等待，即使 A 尚未返回，合法交接也应完成预填。
        checkInput();
        checkStatus(error);
        assert.equal($("tool-run").disabled, true, label);
        calculation.resolve();
        await settle();
        assert.equal($("tool-run").disabled, false, label);
        assert.equal($("codec-encode-result").querySelector("pre").textContent, btoa("old"), label);
        checkStatus(error);
        const copy = async () => {
          $("codec-encode-copy").click();
          await settle();
          assert.deepEqual(copies, [btoa("old")], label);
          checkStatus("toolCopied");
        };
        if (copyBeforeReceipt) await copy();
        if (replacing) {
          file.resolve(new TextEncoder().encode("stale").buffer);
          await settle();
          checkInput();
          checkStatus(copyBeforeReceipt ? "toolCopied" : error);
        }
        receipt.resolve(false);
        await ready;
        checkStatus(copyBeforeReceipt ? "toolCopied" : error);
        if (!copyBeforeReceipt) await copy();
        checkInput();
        assert.deepEqual(inputs, ["old", "old"], label);
        assert.equal($("codec-encode-result").querySelector("pre").textContent, btoa("old"), label);
        assert.equal(document.body.dataset.toolReady, "true", label);
        dom.window.close();
      }
    }
    replace("BrowserToolboxCodecTool", codec);

    // 占位表单不可交互时，初始化失败的提示和重试按钮必须仍在辅助技术可访问的区域。
    dom = new JSDOM(html, { url: location.href });
    replace("window", dom.window);
    replace("document", dom.window.document);
    let reloaded = false;
    replace("location", { reload: () => reloaded = true });
    replace("console", { ...console, error() {} });
    BrowserToolboxI18n.applyStoredLocale = () => {
      throw new Error("语言读取失败");
    };
    await start();
    const alert = document.querySelector('[role="alert"]');
    assert.equal(alert.textContent, "语言读取失败");
    assert.equal(alert.closest("[hidden], [inert]"), null);
    const retry = document.querySelector('button[aria-describedby="tool-status"]');
    assert.equal(retry.textContent, "command_reload");
    assert.equal(retry.closest("[hidden], [inert]"), null);
    retry.focus();
    assert.equal(document.activeElement, retry);
    assert.equal(reloaded, false);
    retry.click();
    assert.equal(reloaded, true);
  } finally {
    dom?.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
