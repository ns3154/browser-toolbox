// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { mount } from "../../../pages/tools/studio/code_format/index.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
async function setup(test) {
  const dom = new JSDOM("<!doctype html>", { pretendToBeVisual: true });
  const win = dom.window;
  const globals = {
    document: win.document,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    BrowserToolboxI18n: {
      message: (key) =>
        ({
          studio02Alternatives: "{snippet} {first} {second}",
          studio02AddedParameter: "新增参数 {name}",
          studio02LargeDetail: "{lines} · {indent}",
          studio02Spaces: "{n} 空格",
        })[key] ?? key,
    },
  };
  const restore = new Map();
  for (const [key, value] of Object.entries(globals)) {
    restore.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const controller = new AbortController();
  const frame = ui.createFrame({ id: "code.format", titleKey: "code" });
  document.body.append(frame.root);
  const ctx = {
    ...ui,
    ...frame,
    signal: controller.signal,
    isCurrent: () => true,
    setDirty() {},
    changed() {},
    guard: () => false,
    download: () => false,
    copy: () => false,
  };
  const view = mount(ctx);
  const get = (selector) => document.querySelector(selector);
  const input = get(".s02-source");
  function edit(text) {
    input.value = text;
    input.dispatchEvent(new win.Event("input"));
  }
  try {
    const complete = async (start = true) => {
      if (start) get("#s02-format").click();
      for (let i = 0; i < 300 && !get("#s02-stop").hidden; i++) await tick();
      assert.equal(get("#s02-stop").hidden, true);
    };
    await test({ ctx, view, get, input, edit, win, complete });
  } finally {
    controller.abort();
    frame.clearToast();
    win.close();
    for (const [k, v] of restore) {
      if (v) Object.defineProperty(globalThis, k, v);
      else delete globalThis[k];
    }
  }
}
Deno.test("02 DOM 真模块 Worker、手动过期、XML 修复、停止与清空保护", () =>
  setup(async ({ get, input, edit, ctx, view, win, complete }) => {
    const slice = {
      kind: "text",
      sourceTool: "selection",
      text: "int sum(int a,int b){return a+b;}",
    };
    assert.equal(view.acceptInput(slice), true);
    assert.equal(view.acceptInput(slice).code, "TARGET_DIRTY");
    await complete();
    assert.equal(get(".s02-result").textContent, "int sum(int a, int b) {\n    return a + b;\n}");
    assert.equal(get("#s02-copy").disabled, false);
    get("#s02-auto").click();
    edit("int sum(int a,int b,int c){return a+b+c;}");
    assert.equal(get("#s02-copy").disabled, true);
    assert.equal(get("#s02-download").disabled, true);
    await complete();
    assert.match(get(".s02-result").textContent, /a \+ b \+ c/);
    edit("<order>\n<s/>\n<amount>12</order>");
    await complete();
    assert.equal(get(".s02-result").textContent, "");
    get("#s02-locate").click();
    assert.equal(input.selectionStart, input.value.indexOf("</order>"));
    edit("<order><amount>12</amount></order>");
    await complete();
    assert.match(get(".s02-result").textContent, /<amount>12/);
    get("#s02-format").click();
    get("#s02-stop").click();
    await tick();
    assert.equal(get("#s02-copy").disabled, true);
    get("#s02-clear").click();
    await tick();
    assert.ok(input.value);
    ctx.guard = () => true;
    get("#s02-clear").click();
    await tick();
    assert.equal(input.value, "");
    input.dispatchEvent(
      new win.KeyboardEvent("keydown", { ctrlKey: true, key: "z", bubbles: true }),
    );
    assert.equal(input.value, "<order><amount>12</amount></order>");
    assert.equal(view.download(), false);
    assert.equal(get(".studio-toast").textContent, "studio02DownloadFailed");
  }));
Deno.test("02 DOM 读取或确认期间修改选区，剪贴板内容不能写到别处", () =>
  setup(async ({ get, input, edit, ctx }) => {
    const prior = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const clipboard = { readText: () => Promise.resolve("X") };
    Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
    try {
      get("#s02-auto").click();
      edit("abcd");
      input.setSelectionRange(1, 1);
      const pending = Promise.withResolvers();
      clipboard.readText = () => pending.promise;
      get("#s02-paste").click();
      input.setSelectionRange(2, 2);
      pending.resolve("X");
      await tick();
      assert.equal(input.value, "abcd");
      const approval = Promise.withResolvers();
      ctx.guard = () => approval.promise;
      input.setSelectionRange(0, 1);
      get("#s02-paste").click();
      await tick();
      input.setSelectionRange(1, 3);
      approval.resolve(true);
      await tick();
      assert.equal(input.value, "abcd");
      get("#s02-paste").click();
      await tick();
      assert.equal(input.value, "aXd");
      get("#s02-undo").click();
      assert.equal(input.value, "abcd");
      assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 3]);
    } finally {
      if (prior) Object.defineProperty(navigator, "clipboard", prior);
      else delete navigator.clipboard;
    }
  }));
Deno.test("02 DOM 原稿注释、组合输入和短原稿展开超六千行", () =>
  setup(async ({ input, get, edit, win, complete }) => {
    get("#s02-auto").click();
    edit("// 注释\nint f(){return 1;}");
    await complete();
    assert.equal(get(".s02-overlay .s02-comment").textContent, "// 注释");
    assert.equal(get(".s02-overlay").textContent, input.value);
    input.dispatchEvent(new win.Event("compositionstart"));
    assert.equal(get(".s02-overlay").hidden, true);
    assert.equal(get("#s02-copy").disabled, true);
    input.dispatchEvent(new win.Event("compositionend"));
    get('#s02-language [data-value="javascript"]').click();
    edit("a();".repeat(6001));
    await complete();
    assert.ok(get(".s02-result").textContent.split("\n").length > 6000);
    assert.equal(get("#s02-wrap").disabled, true);
    assert.equal(input.wrap, "off");
    assert.ok(get(".result .s02-nowrap"));
  }));

Deno.test("02a 识别候选、保留手选、第三入口与后续输入", () =>
  setup(async ({ get, edit, complete, win }) => {
    get("#s02-auto").click();
    for (const kind of ["java", "javascript", "sql"]) {
      get('#s02-language [data-value="auto"]').click();
      edit('map.put("a", 1)');
      await complete();
      assert.equal(get(".s02-uncertain").firstChild.textContent, 'map.put("a", 1) Java JavaScript');
      assert.equal(get(".s02-lock").textContent, "studio02ManualChoice");
      const picker = get("#s02-other");
      assert.deepEqual(Array.from(picker.options, (o) => o.value), ["", "css", "xml", "sql"]);
      if (kind === "sql") {
        picker.value = kind;
        picker.dispatchEvent(new win.Event("change"));
      } else {get(
          kind === "java" ? ".s02-choices button:nth-child(2)" : ".s02-choices .btn-primary",
        ).click();}
      await complete(false);
      assert.equal(document.activeElement.dataset.value, kind);
      edit(kind === "sql" ? "select 1;" : "x.y(2)");
      await complete();
      assert.equal(get('#s02-language [aria-pressed="true"]').dataset.value, kind);
      assert.equal(get(".s02-uncertain"), null);
      assert.equal(get("#s02-copy").disabled, false);
    }
  }));

Deno.test("02a 菜单键盘与选中同步、过期和重算、浮条清理", () =>
  setup(async ({ ctx, get, edit, win, complete }) => {
    get("#s02-auto").click();
    edit("// 合计\nint sum(int a,int b){return a+b;}");
    await complete();
    const before = get(".s02-result").textContent;
    ctx.toast("前次复制");
    edit("int sum(int a,int b,int delta){return a+b+delta;}");
    assert.equal(get(".studio-toast").textContent, "");
    assert.equal(get(".s02-added").textContent, "新增参数 delta");
    assert.equal(get(".s02-stale").textContent, before);
    assert.equal(get(".result .tag-warn").textContent, "studio02Stale");
    assert.ok(get("#s02-copy").disabled && get("#s02-download").disabled);
    await complete();
    assert.equal(get(".s02-updated").hidden, false);
    assert.equal(get(".s02-added").hidden, true);
    assert.match(get(".s02-result").textContent, /a \+ b \+ delta/);
    const trigger = get("#s02-indent-button");
    const key = (key) =>
      document.activeElement.dispatchEvent(
        new win.KeyboardEvent("keydown", { key, bubbles: true }),
      );
    trigger.click();
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement.dataset.value, "4");
    key("End");
    assert.equal(document.activeElement.dataset.value, "tab");
    key("Escape");
    assert.equal(document.activeElement, trigger);
    assert.equal(get("#s02-indent").value, "4");
    trigger.click();
    key("ArrowUp");
    document.activeElement.click();
    assert.equal(get("#s02-indent").value, "2");
    assert.equal(get('#s02-indent-menu [aria-selected="true"]').dataset.value, "2");
    assert.equal(get(".s02-updated").hidden, true);
    const select = get("#s02-indent");
    select.value = "8";
    select.dispatchEvent(new win.Event("change"));
    assert.match(trigger.textContent, /^8 /);
    edit("select id from orders");
    await complete();
    assert.equal(get(".s02-sql").hidden, false);
    assert.ok(!get(".s02-origin").textContent.includes("studio02Hint"));
  }));

Deno.test("02a 真实 4820 行 Worker、虚拟着色与 A5 原文复制参数", () =>
  setup(async ({ ctx, get, edit, input, complete, win }) => {
    const method = "public Response handle(Request req){return Response.ok(req);}";
    const text = Array.from({ length: 4820 }, (_, i) => i === 1023 ? method : "// " + i).join("\n");
    get('#s02-language [data-value="java"]').click();
    get("#s02-indent-button").click();
    get('#s02-indent-menu [data-value="tab"]').click();
    edit(text);
    assert.ok(get("#s02-auto").disabled && !get("#s02-auto").checked);
    assert.match(get(".s02-size").textContent, /4,?820 · Tab/);
    assert.equal(input.wrap, "off");
    await complete();
    const output = get(".s02-result"), overlay = get(".s02-overlay");
    assert.equal(
      output.textContent,
      text.replace(method, "public Response handle(Request req) {\n\treturn Response.ok(req);\n}"),
    );
    for (const area of [input, output]) {
      area.scrollTop = 1023 * 26;
      area.dispatchEvent(new win.Event("scroll"));
      const numbers = area.parentElement.querySelector(".s02-numbers").textContent;
      assert.ok(numbers.startsWith("1024\n") && !numbers.includes("4820"));
    }
    assert.equal(overlay.textContent, text);
    assert.equal(overlay.scrollTop, input.scrollTop);
    assert.deepEqual(Array.from(output.querySelectorAll(".s02-class"), (e) => e.textContent), [
      "Response",
      "Request",
      "Response",
    ]);
    for (const area of [overlay, output]) {
      assert.ok(area.querySelectorAll(".s02-comment").length < 300);
    }
    get('#s02-language [data-value="javascript"]').click();
    const long = "// 例\n".repeat(1023) +
      'load({status:"PAID",limit:100,expand:["buyer","invoice","items"],sort:"created_at",direction:"desc",includeRefunds:false});';
    edit(long);
    await complete();
    const wrap = get("#s02-wrap"), scroll = get("#s02-scroll");
    assert.equal(scroll.hidden, false);
    assert.equal(scroll.getAttribute("aria-pressed"), "true");
    input.focus();
    input.setSelectionRange(12, 18);
    wrap.click();
    assert.equal(wrap.getAttribute("aria-pressed"), "true");
    assert.equal(scroll.getAttribute("aria-pressed"), "false");
    assert.equal(input.wrap, "soft");
    scroll.click();
    assert.equal(input.wrap, "off");
    assert.deepEqual([input.selectionStart, input.selectionEnd], [12, 18]);
    let copied;
    ctx.copy = (text) => {
      copied = text;
      return true;
    };
    get("#s02-copy-all").click();
    await tick();
    assert.equal(copied, long);
    get("#s02-copy").click();
    await tick();
    assert.equal(copied, output.textContent);
    assert.notEqual(copied, long);
    assert.equal(input.value, long);
  }));

Deno.test("02a 跨块注释滚动保真、连续启动和取消不回填旧稿", () =>
  setup(async ({ get, edit, input, win, complete }) => {
    get("#s02-auto").click();
    get('#s02-language [data-value="java"]').click();
    const text = "/*\n" + "测试行\n".repeat(640) + "*/\nint run(){return 1;}";
    edit(text);
    await complete();
    const result = get(".s02-result"), original = result.textContent;
    assert.ok(original.includes("测试行\n".repeat(640)));
    for (const line of [64, 128, 512, 0]) {
      for (const area of [input, result]) {
        area.scrollTop = line * 26;
        area.dispatchEvent(new win.Event("scroll"));
      }
      assert.equal(result.textContent, original);
      assert.equal(get(".s02-overlay").textContent, text);
      assert.ok(get(".s02-overlay .s02-comment").textContent.includes("测试行"));
    }
    get("#s02-format").click();
    edit("int next(){return 2;}");
    assert.equal(get("#s02-stop").hidden, true);
    await complete();
    await tick();
    assert.match(result.textContent, /int next\(\)/);
    assert.ok(!result.textContent.includes("测试行"));
  }));
