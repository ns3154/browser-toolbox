// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../lib/browser_toolbox/tools/tool_icons.js";
import "../../../lib/browser_toolbox/tools/tool_catalog.js";
import "../../../pages/tools/tool_runtime.js";
import "../../../pages/tools/json_tool.js";
import "../../../pages/tools/tool_loader.js";
import * as api from "../../../pages/tools/studio/shared/handoff/index.js";
import { createHost } from "../../../pages/tools/studio/shared/host.js";
import { createLifecycle } from "../../../pages/tools/studio/shared/lifecycle.js";
import { guard, transferLabel } from "../../../pages/tools/studio/shared/dialogs.js";
import { readText, safeFilename } from "../../../pages/tools/studio/shared/files.js";
import { indexText, insert } from "../../../pages/tools/studio/01/edit.js";
import { createHistory } from "../../../pages/tools/studio/shared/history.js";

const url = "https://fixture.invalid/pages/tools/index.html";
const html = await Deno.readTextFile(new URL("../../../pages/tools/index.html", import.meta.url));
const source = "image.ocr", target = "markdown.edit";
const text = "订单编号 ORD-1042\n订单金额 ¥ 120.00";
const rows = Array.from({ length: 28 }, (_, i) => "段落 " + (i + 1));
rows[9] = "- [x] 核对导出列";
rows[10] = "- [ ] 与财务系统核对金额汇总";
rows[27] += "末".repeat(372 - rows.join("\n").length);
const draft = rows.join("\n");
const position = rows.slice(0, 10).join("\n").length;

function fixture(test, autoStyle = true) {
  return async () => {
    const saved = new Map();
    const dom = new JSDOM(html, { url });
    function set(key, value) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const registry = globalThis.BrowserToolboxToolRegistry;
    const loader = globalThis.BrowserToolboxToolLoader;
    const fixtureIds = [source, target, "data.mask", "image.compress"];
    const calls = [];
    const messages = [];
    let host;
    try {
      set("window", dom.window);
      set("Event", globalThis.window.Event);
      set("addEventListener", dom.window.addEventListener.bind(dom.window));
      set("removeEventListener", dom.window.removeEventListener.bind(dom.window));
      globalThis.window.HTMLElement.prototype.scrollTo = function (x, y) {
        this.scrollLeft = x;
        this.scrollTop = y;
      };
      set("document", globalThis.window.document);
      // jsdom 默认不加载 CSS。仅补资源完成事件，真实首帧由浏览器队列验证。
      if (autoStyle) {
        new dom.window.MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node.dataset?.studioStyle) node.dispatchEvent(new Event("load"));
            }
          }
        }).observe(document.head, { childList: true });
      }
      set("AbortController", globalThis.window.AbortController);
      set("AbortSignal", globalThis.window.AbortSignal);
      set("location", globalThis.window.location);
      set("chrome", {
        runtime: {
          getURL: () => url,
          sendMessage(request) {
            messages.push(request);
            return Promise.resolve({ ok: true });
          },
        },
        i18n: { getMessage: (key) => key },
      });
      set("BrowserToolboxTheme", { applyStoredTheme() {}, watchTheme() {} });
      set("BrowserToolboxI18n", {
        applyStoredLocale() {},
        apply() {},
        message: (key) =>
          ({
            studioSharedAppendPosition: "从第 {line} 行追加，补 {count} 个换行符",
            studioSharedRange: "行 {range}",
            studioSharedOffsets: "范围 {range}",
            studioSharedBelowRange: "{line} → {first}–{last}",
            studioSharedAtColumn: "{line} / {column}",
          })[key] ?? key,
      });
      // 专用视图夹具仅记录真实宿主和交接协议交付的片段，不代替识别或编辑器专项。
      set("BrowserToolboxToolRegistry", {
        ...registry,
        isActive: (id) => fixtureIds.includes(id) || registry.isActive(id),
      });
      set("BrowserToolboxToolLoader", {
        load: (id) =>
          fixtureIds.includes(id)
            ? {
              studio: true,
              mount(ctx) {
                const field = ctx.node("textarea");
                ctx.board.append(field);
                const history = createHistory({ text: "" });
                field.addEventListener("input", () => {
                  ctx.changed();
                  ctx.setDirty(true);
                });
                return {
                  field,
                  history,
                  inspectInput() {
                    const index = indexText(field.value);
                    return {
                      occupied: !!field.value,
                      endsInNewline: field.value.endsWith("\n"),
                      ...index.locate(field.selectionStart),
                      lines: index.lines,
                      chars: index.chars,
                      title: "文稿",
                      modes: ["below", "cursor", "append"],
                    };
                  },
                  acceptInput(slice, options) {
                    calls.push({ slice, options, id: ctx.instanceId });
                    const next = insert(field.value, field.selectionStart, slice, options.mode);
                    history.push(next);
                    field.value = next.text;
                    ctx.changed();
                    ctx.setDirty(true);
                    return true;
                  },
                };
              },
            }
            : loader.load(id),
      });
      host = createHost(api);
      await test({ host, calls, messages, dom, loader });
    } finally {
      host?.dispose();
      dom.window.close();
      for (const [key, old] of saved) {
        if (old) Object.defineProperty(globalThis, key, old);
        else delete globalThis[key];
      }
    }
  };
}

async function wait(selector) {
  for (let i = 0; i < 25; i++) {
    const found = document.querySelector(selector);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail("找不到 " + selector);
}
const confirm = "dialog .studio-dialog-buttons .btn-primary";
async function offer(host, content = draft) {
  const original = await host.open(target);
  original.view.field.value = content;
  original.view.field.setSelectionRange(position, position);
  original.view.history.reset({ text: content, start: position, end: position });
  original.ctx.setDirty(true);
  const sender = await host.open(source);
  sender.view.field.value = text;
  sender.view.field.focus();
  sender.view.field.setSelectionRange(2, 4);
  const pending = sender.ctx.handoff(target, { kind: "text", text, range: [0, text.length] });
  const existing = await wait("dialog .studio-dialog-buttons button:last-child");
  existing.click();
  await wait(".studio-card");
  return { original, sender, pending };
}

Deno.test(
  "00b 四落点仅确认后写一次，非日志区间和日志原行分开显示",
  fixture(async ({ host, calls }) => {
    const { original, pending } = await offer(host);
    assert.equal(document.querySelectorAll(".studio-card").length, 4);
    assert.match(document.querySelector(".studio-dialog-status").textContent, /10 → 11–12/);
    assert.match(document.querySelector("dialog").textContent, /范围 0–27/);
    assert.match(
      transferLabel({
        sourceTool: source,
        targetTool: target,
        kind: "logLines",
        range: [[12, 12], [18, 22]],
      }),
      /行 12, 18–22/,
    );
    document.querySelector('[data-choice="cursor"]').click();
    assert.equal(document.querySelector(".studio-dialog-status").textContent, "10 / 12");
    assert.equal(calls.length, 0);
    const submit = document.querySelector(confirm);
    submit.click();
    submit.click();
    assert.equal((await pending).ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.mode, "cursor");
    assert.equal(host.active, original);
    assert.equal(globalThis.window.localStorage.length, 0);
    assert.equal(globalThis.window.sessionStorage.length, 0);
  }),
);

Deno.test(
  "00b 新建启用新实例，原稿不变，返回时保留选区",
  fixture(async ({ host, calls }) => {
    const { original, sender, pending } = await offer(host);
    document.querySelector('[data-choice="new"]').click();
    assert.equal(calls.length, 0);
    document.querySelector(confirm).click();
    assert.equal((await pending).ok, true);
    assert.equal(host.sessions.length, 3);
    assert.notEqual(host.active, original);
    assert.equal(original.view.field.value, draft);
    assert.equal(calls[0].options.mode, "replace");
    assert.equal(calls[0].id, host.active.ctx.instanceId);
    const back = host.active.ctx.back();
    document.querySelector(confirm).click();
    assert.equal(await back, true);
    assert.equal(host.active, sender);
    assert.equal(document.activeElement, sender.view.field);
    assert.equal(sender.view.field.selectionStart, 2);
    assert.equal(sender.view.field.selectionEnd, 4);
  }),
);

for (
  const [name, code] of [["取消", "CANCELLED"], ["来源变化", "SELECTION_LOST"], [
    "目标变化",
    "TARGET_CHANGED",
  ]]
) {
  Deno.test(
    "00b " + name + "时不重投、不改原稿",
    fixture(async ({ host, calls }) => {
      const { original, sender, pending } = await offer(host);
      if (code === "CANCELLED") {
        document.querySelector("dialog").dispatchEvent(
          new globalThis.window.KeyboardEvent("keydown", { key: "Escape" }),
        );
      } else {
        (code === "SELECTION_LOST" ? sender : original).ctx.changed("selection");
        document.querySelector(confirm).click();
      }
      assert.equal((await pending).code, code);
      assert.equal(host.active, sender);
      assert.equal(original.view.field.value, draft);
      assert.equal(host.sessions.length, 2);
      assert.equal(calls.length, 0);
    }),
  );
}

Deno.test(
  "四个来源达到上限，取消不丢稿，显式关闭后才可继续",
  fixture(async ({ host }) => {
    for (let i = 0; i < 5; i++) (await host.open(target)).ctx.setDirty(true);
    const before = host.sessions.map((s) => s.ctx.instanceId);
    const pending = host.open(target);
    document.querySelector("dialog .studio-dialog-buttons button").click();
    await assert.rejects(pending, { code: "CANCELLED" });
    assert.deepEqual(host.sessions.map((s) => s.ctx.instanceId), before);
    const again = host.open(target);
    document.querySelector(".studio-cards .btn-danger-outline").click();
    (await wait(".studio-dialog-buttons .btn-danger")).click();
    await again;
    assert.equal(host.sessions.length, 5);
    assert.equal(host.sessions.some((s) => s.ctx.instanceId === before[0]), false);
    const event = new globalThis.window.Event("beforeunload", { cancelable: true });
    globalThis.window.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  }),
);

Deno.test(
  "领取过程中编辑不覆盖，不确认过期输入",
  fixture(async ({ host, calls }) => {
    const gate = Promise.withResolvers();
    let ack = 0;
    const pending = host.open(target, false, {
      token: true,
      consume: () => gate.promise,
      acknowledge: () => ack++,
    });
    const field = await wait(".studio-board textarea");
    field.value = "新输入";
    field.dispatchEvent(new globalThis.window.Event("input"));
    gate.resolve({ toolId: target, input: text });
    await pending;
    assert.equal(field.value, "新输入");
    assert.equal(ack, 0);
    assert.equal(calls.length, 0);
  }),
);

Deno.test(
  "下载后仍需明确确认，取消恢复焦点",
  fixture(async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    let downloads = 0;
    const pending = guard({ title: "测试", confirm: "确认", download: () => ++downloads });
    document.querySelector("dialog .btn-soft").click();
    await Promise.resolve();
    assert.equal(downloads, 1);
    assert.ok(document.querySelector("dialog"));
    document.querySelector("dialog .studio-dialog-buttons button").click();
    assert.equal(await pending, false);
    assert.equal(document.activeElement, trigger);
  }),
);

Deno.test("文件严格解码、限额、换行及重名保护", async () => {
  const file = new Blob(["\uFEFF甲\r\n乙\r\n"]);
  assert.deepEqual(await readText(file), { text: "甲\n乙\n", eol: "\r\n", bom: true });
  await assert.rejects(readText(file, { maxBytes: file.size - 1 }), { code: "LIMIT_EXCEEDED" });
  await assert.rejects(readText(new Blob([new Uint8Array([255])])), { code: "READ_FAILED" });
  assert.equal(safeFilename("CON", "text/plain", new Set(["_con.txt"])), "_CON (2).txt");
});

Deno.test("选区、选项、重跑及卸载使过期任务失效", () => {
  const controller = new AbortController();
  const ctx = createLifecycle("id", controller.signal, () => true);
  const a = ctx.startJob(), b = ctx.startJob();
  assert.equal(a.signal.aborted, true);
  ctx.changed("selection");
  assert.equal(b.current(), false);
  const current = ctx.revision();
  ctx.changed("options");
  assert.equal(ctx.current(current), false);
  const last = ctx.startJob();
  controller.abort();
  assert.equal(last.signal.aborted, true);
});

Deno.test(
  "真实旧 JSON 工作台接收与确认，保留旧输入和返回入口",
  fixture(async ({ host }) => {
    let ack = 0;
    const json = await host.open("json.format", false, {
      params: new URLSearchParams({
        tool: "json.format",
        source: "selection",
        inputToken: "example",
      }),
      consume: () => ({ toolId: "json.format", input: '{"a":2}' }),
      acknowledge: () => ack++,
    });
    const field = document.getElementById("tool-input");
    assert.equal(ack, 1);
    assert.equal(field.value, '{"a":2}');
    const before = json.ctx.revision();
    const next = await host.open(target);
    await next.ctx.back();
    assert.equal(json.ctx.current(before), false);
    assert.equal(host.active, json);
    assert.equal(field, document.getElementById("tool-input"));
    assert.equal(field.value, '{"a":2}');
  }),
);

Deno.test(
  "顶层未知工具销毁错配票据并清参，禁止回退默认 JSON",
  fixture(async ({ messages }) => {
    globalThis.window.history.replaceState(
      null,
      "",
      url + "?tool=wrong&inputToken=example&source=selection",
    );
    let start;
    const listen = document.addEventListener.bind(document);
    document.addEventListener = (type, fn, options) => {
      if (type === "DOMContentLoaded") start = fn;
      else listen(type, fn, options);
    };
    await import("../../../pages/tools/index.js");
    await start();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].handler, "browserToolbox.consumeToolInput");
    assert.equal(messages[0].toolId, "wrong");
    assert.equal(location.search, "?tool=wrong&source=selection");
    assert.equal(document.body.dataset.toolId, undefined);
    assert.equal(document.getElementById("tool-status").textContent, "toolTokenInvalid");
    assert.equal(api.validateLaunch(new URLSearchParams()).toolId, "json.format");
    globalThis.window.history.replaceState(
      null,
      "",
      url + "?tool=markdown.edit&source=selection&inputToken=second",
    );
    const receipt = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    chrome.runtime.sendMessage = (request) => {
      if (request.handler === "browserToolbox.toolStatus") return Promise.resolve({ ok: true });
      if (request.handler === "browserToolbox.consumeToolInput") {
        return Promise.resolve({ toolId: target, input: text });
      }
      assert.equal(request.handler, "browserToolbox.ackToolInput");
      assert.equal(request.token, "second");
      waiting.resolve();
      return receipt.promise;
    };
    const launched = start();
    await Promise.race([
      waiting.promise,
      launched.then(() => assert.fail("尚未确认")),
    ]);
    assert.equal(document.querySelector(".studio-board textarea").value, text);
    receipt.resolve(true);
    await launched;
    assert.equal(location.search, "?tool=markdown.edit&source=selection");
    globalThis.window.dispatchEvent(new globalThis.window.Event("pagehide"));
    assert.equal(
      api.validateLaunch(new URLSearchParams("tool=page.markdown&source=fullTextDraft")).ok,
      true,
    );
    assert.equal(
      api.validateLaunch(
        new URLSearchParams("tool=page.markdown&source=fullTextDraft&inputToken=x"),
      ).ok,
      false,
    );
  }),
);

Deno.test("31 项静态声明严格对齐，21 个按需工厂只允许本地固定路径，停用项不能直开和交接", async () => {
  const { factories, styles } = await import("../../../pages/tools/studio/shared/modules.js");
  const { activeTool } = await import("../../../pages/tools/studio/shared/directory.js");
  const registry = globalThis.BrowserToolboxToolRegistry;
  assert.equal(registry.TOOL_IDS.length, 31);
  assert.deepEqual(
    Object.keys(globalThis.BrowserToolboxToolLoader.LOADERS).sort(),
    [...registry.TOOL_IDS].sort(),
  );
  assert.equal(Object.keys(factories).length, 21);
  assert.deepEqual(Object.keys(styles), Object.keys(factories));
  for (const [index, id] of Object.keys(factories).entries()) {
    const nn = String(index + 1).padStart(2, "0");
    assert.equal(styles[id], "studio/" + nn + "/style.css");
    assert.ok(String(factories[id]).includes("../" + nn + "/index.js"));
    assert.equal(activeTool(id), registry.isActive(id));
    assert.equal(registry.list().some((item) => item.id === id), registry.isActive(id));
  }
  assert.equal(activeTool("not.registered"), false);
});

Deno.test(
  "未激活工具的直开和交接在载入工厂或联系后台前拒绝",
  fixture(async ({ host, messages }) => {
    const registry = globalThis.BrowserToolboxToolRegistry;
    const item = await host.open(source);
    registry.isActive = (id) => id === source;
    const previous = messages.length;
    await assert.rejects(host.open(target), { code: "UNSUPPORTED_TYPE" });
    assert.equal((await item.ctx.handoff(target, { kind: "text", text })).code, "UNSUPPORTED_TYPE");
    assert.equal(messages.length, previous);
    assert.equal(host.active, item);
  }),
);

Deno.test(
  "00b 默认落点交给 01 真实插入算法，28 行变 30 行，相邻原文与光标可一步恢复",
  fixture(async ({ host }) => {
    const { original, pending } = await offer(host);
    assert.equal(
      document.querySelector('.studio-card[aria-pressed="true"]').dataset.choice,
      "below",
    );
    document.querySelector(confirm).click();
    assert.equal((await pending).ok, true);
    const { field, history } = original.view;
    assert.equal(field.value.length, 400);
    assert.equal(field.value.split("\n").length, 30);
    assert.deepEqual(field.value.split("\n").slice(9, 13), [
      rows[9],
      ...text.split("\n"),
      rows[10],
    ]);
    assert.deepEqual(history.undo(), { text: draft, start: position, end: position });
    assert.equal(history.redo().text, field.value);
  }),
);

Deno.test(
  "共享目录关闭后销毁组件，拒绝未登记的回调目标",
  fixture(async ({ host }) => {
    const { directory } = await import("../../../pages/tools/studio/shared/directory.js");
    const item = await host.open(target);
    let config;
    const previous = globalThis.BrowserToolboxToolCatalog;
    try {
      globalThis.BrowserToolboxToolCatalog = {
        mount(root, options) {
          config = options;
          root.append(document.createElement("input"));
        },
      };
      const result = directory(item.ctx);
      assert.equal(config.mode, "workbench");
      assert.equal(config.localize("allTools"), "allTools");
      config.onOpen("json.format");
      assert.equal(await result, "json.format");
      assert.equal(config.signal.aborted, true);
      assert.equal(document.querySelector("dialog"), null);
      const wrong = directory(item.ctx);
      config.onOpen("page:unknown");
      await assert.rejects(wrong, { code: "UNSUPPORTED_TYPE" });
      assert.equal(config.signal.aborted, true);
    } finally {
      if (previous) globalThis.BrowserToolboxToolCatalog = previous;
      else delete globalThis.BrowserToolboxToolCatalog;
    }
  }),
);

Deno.test(
  "R 实际目录只展示启用项，搜索不读取私稿，P 选页请求发生在关窗后",
  fixture(async ({ host }) => {
    const { directory } = await import("../../../pages/tools/studio/shared/directory.js");
    const item = await host.open(target);
    item.view.field.value = "私稿禁止搜索";
    const pending = directory(item.ctx);
    const form = document.querySelector(".bt-catalog");
    const field = form.querySelector('input[type="search"]');
    assert.equal(field, document.activeElement);
    assert.equal(
      form.querySelectorAll("[data-catalog-id]").length,
      globalThis.BrowserToolboxToolRegistry.list({ surface: "catalog" }).length + 3,
    );
    field.value = item.view.field.value;
    field.dispatchEvent(new Event("input"));
    assert.equal(form.querySelectorAll("[data-catalog-id]").length, 0);
    field.value = "json";
    field.dispatchEvent(new Event("input"));
    form.querySelector('[data-catalog-id="json.format"] .bt-catalog-open').click();
    assert.equal(await pending, "json.format");
    assert.equal(form.parentElement, null);
    const attempts = [];
    chrome.runtime.connect = ({ name }) => {
      attempts.push([name, !!document.querySelector("dialog")]);
      throw new Error("测试中没有可用网页");
    };
    for (const id of ["page:tables", "page:images", "page:highlight"]) {
      const action = directory(item.ctx);
      document.querySelector('[data-catalog-id="' + id + '"] .bt-catalog-open').click();
      assert.equal(await action, null);
    }
    assert.deepEqual(
      attempts,
      Array.from({ length: 3 }, () => ["BrowserToolbox.toolPageSource.v1", false]),
    );
    assert.equal(item.view.field.value, "私稿禁止搜索");
  }),
);

for (const extra of [0, 1]) {
  Deno.test(
    "01 追加预览与插入一致，补 " + extra + " 个换行符",
    fixture(async ({ host, calls }) => {
      const content = draft + (extra ? "" : "\n");
      const { original, pending } = await offer(host, content);
      const card = document.querySelector('[data-choice="append"]');
      card.click();
      const hint = "从第 29 行追加，补 " + extra + " 个换行符";
      assert.equal(card.querySelector("span").textContent, hint);
      assert.equal(document.querySelector(".studio-dialog-status").textContent, hint);
      assert.equal(calls.length, 0);
      document.querySelector(confirm).click();
      assert.equal((await pending).ok, true);
      assert.equal(original.view.field.value, draft + "\n" + text);
      assert.equal(original.view.history.undo().text, content);
    }),
  );
}

Deno.test(
  "先下载完成也不替换，直到单独确认",
  fixture(async () => {
    let value = draft;
    const download = Promise.withResolvers();
    const result = guard({ title: "导入", confirm: "替换", download: () => download.promise }).then(
      (confirmed) => {
        if (confirmed) value = text;
      },
    );
    document.querySelector("dialog .btn-soft").click();
    download.resolve(true);
    await Promise.resolve();
    assert.equal(
      document.querySelector(".studio-dialog-status").textContent,
      "studioSharedDownloadStarted",
    );
    assert.equal(value, draft);
    document.querySelector("dialog .btn-danger").click();
    await result;
    assert.equal(value, text);
  }),
);

Deno.test(
  "满员时另开文稿只能选择关闭无关实例，取消同时保护旧稿和来源",
  fixture(async ({ host }) => {
    for (let i = 0; i < 3; i++) await host.open(source);
    const { original, sender, pending } = await offer(host);
    document.querySelector('[data-choice="new"]').click();
    document.querySelector(confirm).click();
    await wait(".studio-cards .btn-danger-outline");
    assert.equal(document.querySelectorAll(".studio-cards .btn-danger-outline").length, 3);
    document.querySelector(".studio-dialog-buttons button").click();
    assert.equal((await pending).code, "CANCELLED");
    assert.equal(host.active, sender);
    assert.equal(host.sessions.length, 5);
    assert.equal(original.view.field.value, draft);
  }),
);

for (const cancel of [true, false]) {
  Deno.test(
    cancel ? "跨页等待可取消，禁止并发和重放" : "回执未知只查询一次，不重投",
    fixture(async ({ host }) => {
      const sender = await host.open(source);
      let attempts = 0, queries = 0;
      const transferId = crypto.randomUUID();
      const original = sender.port;
      sender.port = {
        ...original,
        list: () => Promise.resolve([{ title: "目标" }]),
        async send(_id, _slice, { signal }) {
          attempts++;
          if (cancel) {
            await new Promise((resolve) =>
              signal.addEventListener("abort", resolve, { once: true })
            );
          }
          return { ok: false, code: cancel ? "CANCELLED" : "RECEIPT_UNKNOWN", transferId };
        },
        query(id) {
          assert.equal(id, transferId);
          queries++;
          return Promise.resolve({ ok: false, code: "RECEIPT_UNKNOWN" });
        },
      };
      const begin = () => sender.ctx.handoff(target, { kind: "text", text });
      const pending = begin();
      (await wait('[data-destination="remote"]')).click();
      if (cancel) {
        const stop = await wait("[data-cancel-transfer]");
        assert.equal((await begin()).code, "CANCELLED");
        stop.click();
      }
      const result = await pending;
      assert.equal(result.code, cancel ? "CANCELLED" : "RECEIPT_UNKNOWN");
      assert.equal(result.transferId, transferId);
      assert.equal(attempts, 1);
      assert.equal(queries, cancel ? 0 : 1);
      assert.equal(host.active, sender);
      assert.equal(document.querySelector("[data-cancel-transfer]"), null);
    }),
  );
}

for (const id of ["data.mask", "image.compress"]) {
  Deno.test(
    id + " 窄屏品牌可聚焦，键盘激活目录后取消或切换均保留原稿",
    fixture(async ({ host, dom }) => {
      dom.window.innerWidth = 720;
      dom.window.innerHeight = 830;
      const session = await host.open(id);
      const field = session.view.field;
      field.value = draft;
      field.setSelectionRange(3, 8);
      session.ctx.setDirty(true);
      const brand = document.querySelector("a.studio-brand");
      assert.equal(brand.tabIndex, 0);
      assert.equal(brand.getAttribute("aria-haspopup"), "dialog");
      assert.match(brand.getAttribute("aria-label"), /allTools/);
      assert.equal(brand.target, "_blank");
      // jsdom 没有原生回车激活行为。派发键盘激活产生的零点击计数事件，核对默认导航已阻止。
      function enter() {
        brand.focus();
        assert.equal(document.activeElement, brand);
        const event = new dom.window.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 0,
        });
        brand.dispatchEvent(event);
        assert.ok(event.defaultPrevented);
      }
      enter();
      const search = await wait(".bt-catalog-search");
      assert.equal(document.activeElement, search);
      search.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(document.activeElement, brand);
      assert.equal(host.active, session);
      assert.equal(field.value, draft);
      enter();
      (await wait('[data-catalog-id="json.format"] .bt-catalog-open')).click();
      await wait(".studio-legacy-nav button");
      assert.equal(host.active.id, "json.format");
      assert.equal(await host.active.ctx.back(), true);
      assert.equal(host.active, session);
      assert.equal(document.activeElement, brand);
      assert.equal(field.value, draft);
      assert.deepEqual([field.selectionStart, field.selectionEnd], [3, 8]);
      assert.equal(host.dirty(session), true);
      assert.equal(location.href, url);
    }),
  );
}

Deno.test(
  "同页仅列出仍可接收的实例，取消回原发送控件",
  fixture(async ({ host, calls }) => {
    const only = await host.open(target);
    const ready = await host.open(target);
    const busy = await host.open(target);
    const sender = await host.open(source);
    delete only.view.acceptInput;
    busy.stop = () => {};
    sender.view.field.focus();
    const result = sender.ctx.handoff(target, { kind: "text", text });
    await wait('[data-destination="local"]');
    const choices = document.querySelectorAll('[data-destination="local"]');
    document.querySelector(".studio-dialog-buttons button").click();
    assert.equal((await result).code, "CANCELLED");
    assert.equal(choices.length, 1);
    assert.equal(host.active, sender);
    assert.equal(document.activeElement, sender.view.field);
    assert.equal(calls.length, 0);
    assert.equal(ready.view.field.value, "");
  }),
);

Deno.test(
  "首帧等 CSS，失败保留上页，重试、并发取消和销毁不挂起",
  fixture(async ({ host }) => {
    const { loadStyle } = await import("../../../pages/tools/studio/shared/modules.js");
    const initial = host.open(target);
    const link = await wait("link[data-studio-style]");
    assert.equal(host.active, null);
    assert.equal(document.querySelector(".studio-board"), null);
    const controller = new AbortController();
    const another = loadStyle(target, controller.signal);
    controller.abort();
    await assert.rejects(another, { code: "CANCELLED" });
    assert(link.isConnected);
    link.dispatchEvent(new Event("load"));
    const original = await initial;
    original.view.field.value = draft;
    const next = host.open(source);
    const other = await wait('link[data-studio-style="image.ocr"]');
    assert.equal(host.active, original);
    other.dispatchEvent(new Event("error"));
    await assert.rejects(next, { code: "UNSUPPORTED_TYPE" });
    assert.equal(other.isConnected, false);
    assert.equal(original.view.field.value, draft);
    const retry = host.open(source);
    const replacement = await wait('link[data-studio-style="image.ocr"]');
    assert.notEqual(replacement, other);
    host.dispose();
    await assert.rejects(retry, { code: "CANCELLED" });
    assert(!replacement.isConnected);
  }, false),
);

Deno.test("共享等宽字栈保持 02 输入、预览、测量同一字号与焦点", async () => {
  const read = (path) =>
    Deno.readTextFile(new URL("../../../pages/tools/studio/" + path, import.meta.url));
  const css = await read("shared/studio.css");
  assert(
    css.includes(
      '--mono: "SF Mono", ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", "PingFang SC", monospace;',
    ),
  );
  assert.match(css, /:focus-visible\s*\{\s*outline: 2px solid var\(--accent\)/);
  assert.match(
    await read("02/style.css"),
    /\.s02-board :is\(\.s02-source,\.s02-result,\.s02-overlay,\.s02-mirror,\.s02-gutter\)\s*\{\s*font: 13.5px\/26px var\(--mono\)/,
  );
});

Deno.test(
  "01b 下载失败不放行，成功进入保留稿件阶段，明确确认才可继续",
  fixture(async () => {
    const gate = Promise.withResolvers();
    let attempt = 0;
    const pending = guard({
      title: "确认导入",
      message: "原稿将被替换",
      confirm: "确认替换",
      filename: "<原稿>.md",
      stats: "28 行 · 372 字符",
      browserNote: "浏览器说明",
      preview: "<img>预览",
      continueText: "继续导入",
      download: () => ++attempt === 1 ? gate.promise : true,
    });
    const dialog = document.querySelector(".studio-guard");
    const save = dialog.querySelector(".btn-soft");
    const proceed = dialog.querySelector(".btn-danger");
    const back = dialog.querySelector(".studio-dialog-buttons button");
    assert.equal(document.activeElement, back);
    assert.equal(dialog.querySelector("bdi").textContent, "<原稿>.md");
    assert.equal(dialog.querySelector(".studio-preview").textContent, "<img>预览");
    assert(!dialog.querySelector("img"));
    assert.equal(dialog.querySelector(".studio-guard-note").textContent, "浏览器说明");
    save.click();
    assert(proceed.disabled);
    proceed.click();
    gate.reject(new Error("失败"));
    await Promise.resolve();
    assert(dialog.open && proceed.disabled && !save.disabled);
    assert.equal(
      dialog.querySelector(".studio-dialog-status").textContent,
      "studioSharedDownloadFailed",
    );
    save.click();
    await Promise.resolve();
    assert.equal(dialog.querySelectorAll("button").length, 2);
    assert.equal(document.activeElement, back);
    assert.equal(back.textContent, "studioSharedContinueEditing");
    assert.equal(proceed.textContent, "继续导入");
    assert.equal(
      dialog.querySelector(".studio-guard-kept").textContent,
      "studioSharedNoAutoDiscard",
    );
    proceed.click();
    assert.equal(await pending, true);
  }),
);

Deno.test(
  "反馈跟随新操作、输入、任务和挂起清理，失败不被旧定时器抹去",
  fixture(async ({ host }) => {
    const a = await host.open(target);
    const notice = a.ctx.root.querySelector(".studio-toast");
    a.ctx.toast("旧反馈");
    a.ctx.status("新结果");
    assert.equal(notice.textContent, "");
    a.ctx.toast("下载失败", true);
    assert.equal(notice.getAttribute("aria-live"), "assertive");
    assert(notice.classList.contains("is-error"));
    a.view.field.dispatchEvent(new Event("input"));
    assert.equal(notice.textContent, "");
    a.ctx.toast("复制");
    a.ctx.toast("下载");
    assert.equal(notice.textContent, "下载");
    assert(!notice.classList.contains("is-error"));
    await host.open(source);
    assert.equal(notice.textContent, "");
  }),
);

for (const direction of ["none", "forward"]) {
  Deno.test(
    "G4 真实设置空稿只发不收，01 新稿原文与空选区方向 " + direction,
    fixture(async ({ host, loader, dom, messages }) => {
      // 只改变初始方向以覆盖平台差异，真实挂载、检查、授权调用及编辑器提交逻辑保持不变。
      const prototype = dom.window.HTMLTextAreaElement.prototype;
      const native = Object.getOwnPropertyDescriptor(prototype, "selectionDirection");
      Object.defineProperty(prototype, "selectionDirection", {
        ...native,
        get() {
          if (
            this.classList.contains("s01-source") && !this.value &&
            this.selectionStart === this.selectionEnd
          ) return direction;
          return native.get.call(this);
        },
      });
      const trace = [];
      globalThis.BrowserToolboxToolLoader = {
        load(id) {
          const impl = loader.load(id);
          if (id !== target) return impl;
          return {
            ...impl,
            async mount(...args) {
              const view = await impl.mount(...args);
              const apply = view.acceptInput;
              const read = () => {
                const { revision, selectionRevision, position } = view.inspectInput();
                return { revision, selectionRevision, position };
              };
              view.acceptInput = function (slice, options) {
                const before = read();
                const result = apply.call(view, slice, options);
                trace.push({
                  before,
                  result,
                  after: read(),
                  slot: options.slot,
                  mode: options.mode,
                });
                return result;
              };
              return view;
            },
          };
        },
      };
      const errors = [];
      dom.window.addEventListener("error", (e) => errors.push(e.error));
      const old = await host.open("page.markdown", false, {
        params: new URLSearchParams("tool=page.markdown&source=settings"),
      });
      assert.equal(old.port.canReceive(), false);
      const area = document.querySelector("#markdown-source");
      const value = "## 分页查询\n\n- [ ] 核对下一页";
      area.focus();
      area.value = value;
      area.dispatchEvent(new Event("input", { bubbles: true }));
      area.dispatchEvent(new Event("selectionchange"));
      const send = document.querySelector("#s01-send");
      assert(!send.disabled);
      send.focus();
      send.click();
      (await wait('[data-destination="new"]')).click();
      for (let i = 0; i < 100 && host.busy; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3));
      }
      assert.deepEqual(errors, []);
      assert.equal(host.busy, false);
      console.log({
        direction,
        trace,
        auth: messages.map((m) => m.toolId),
        active: host.active.id,
      });
      assert.equal(host.active.id, target, document.querySelector("#tool-status").textContent);
      assert.equal(document.querySelector(".s01-source").value, value);
      assert.equal(trace.length, 1);
      assert.equal(trace[0].slot, "input");
      assert.equal(trace[0].mode, "replace");
      assert.equal(trace[0].after.position, value.length);
      assert(messages.some((m) => m.toolId === "page.markdown"));
      assert(messages.some((m) => m.toolId === target));
      assert.equal(host.sessions.length, 2);
      assert.equal(area.value, value);
      const restricted = await host.open("page.markdown", true);
      assert.equal(restricted.port.canReceive(), true);
      assert.equal(old.port.canReceive(), false);
    }),
  );
}

Deno.test(
  "CSS 十秒无事件释放占位链接，可重新加载",
  fixture(async ({ host }) => {
    const native = globalThis.setTimeout;
    try {
      globalThis.setTimeout = (fn, ms, ...args) => native(fn, ms === 10000 ? 0 : ms, ...args);
      await assert.rejects(host.open(target), { code: "TIMEOUT" });
      assert.equal(host.active, null);
      assert.equal(document.querySelector("link[data-studio-style]"), null);
    } finally {
      globalThis.setTimeout = native;
    }
    const retry = host.open(target);
    (await wait("link[data-studio-style]")).dispatchEvent(new Event("load"));
    assert.equal((await retry).id, target);
  }, false),
);

Deno.test(
  "G4 真实旧稿选择已有 01，取消、光标移动与非折叠方向切换均保留原稿并返回发送控件",
  fixture(async ({ host, loader, dom }) => {
    globalThis.BrowserToolboxToolLoader = loader;
    const editor = await host.open(target);
    const field = document.querySelector(".s01-source");
    field.value = "原稿保留";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.setSelectionRange(1, 3, "forward");
    field.dispatchEvent(new Event("selectionchange"));
    const old = await host.open("page.markdown", false, {
      params: new URLSearchParams("tool=page.markdown&source=settings"),
    });
    const area = document.querySelector("#markdown-source");
    area.value = "旧稿保留";
    area.dispatchEvent(new Event("input", { bubbles: true }));
    const send = document.querySelector("#s01-send");
    for (const reason of ["cancel", "direction", "move"]) {
      send.focus();
      const pending = old.ctx.handoff(target, { kind: "markdown", text: area.value });
      (await wait('[data-destination="local"]')).click();
      await wait(".studio-card");
      assert.equal(host.active, editor);
      if (reason === "cancel") {
        document.querySelector("dialog").dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key: "Escape" }),
        );
      } else {
        if (reason === "direction") field.setSelectionRange(1, 3, "backward");
        else field.setSelectionRange(2, 2);
        field.dispatchEvent(new Event("selectionchange"));
        document.querySelector(confirm).click();
      }
      assert.equal((await pending).code, reason === "cancel" ? "CANCELLED" : "TARGET_CHANGED");
      assert.equal(host.active, old);
      assert.equal(document.activeElement, send);
      assert.equal(field.value, "原稿保留");
      assert.equal(area.value, "旧稿保留");
      assert.equal(host.sessions.length, 2);
    }
  }),
);
