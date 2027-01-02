// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";
import * as ui from "../../../pages/tools/studio/shared/ui.js";
import { mount } from "../../../pages/tools/studio/curl_convert/index.js";
import { mount as mount02 } from "../../../pages/tools/studio/code_format/index.js";
const tick = () => new Promise((r) => setTimeout(r, 10));
const fixture = (n = 2) =>
  "curl 'https://name:Z9m5Q6@example.test/orders?limit=" + n +
  "&api-key=Z9m5Q6#Z9m5Q6' -b 'session_id=Z9m5Q6; access_token=Z9m5Q6; session_id=Z9m5Q6' -H 'Authorization: Bearer Z9m5Q6' -H 'Content-Type: application/json' -d '{\"status\":\"PAID\",\"token\":\"Z9m5Q6\"}'";
const registry = globalThis.BrowserToolboxToolRegistry;
async function setup(fn) {
  const errors = [], log = new VirtualConsole();
  log.on("jsdomError", (e) => errors.push(e));
  const dom = new JSDOM("<!doctype html>", { pretendToBeVisual: true, virtualConsole: log });
  const win = dom.window;
  const originals = new Map();
  for (
    const [k, v] of Object.entries({
      document: win.document,
      requestAnimationFrame: win.requestAnimationFrame.bind(win),
      cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
      BrowserToolboxI18n: { message: (key) => key },
    })
  ) {
    originals.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
  }
  const abort = new AbortController(), copies = [], downloads = [], sent = [];
  function context(id) {
    const frame = ui.createFrame({ id, titleKey: id });
    document.body.append(frame.root);
    return {
      ...ui,
      ...frame,
      signal: abort.signal,
      isCurrent: () => true,
      canHandoff: (id) => registry.isActive(id),
      changed() {},
      setDirty() {},
      guard: () => false,
      copy: (text) => {
        copies.push(text);
        return true;
      },
      download: (text) => {
        downloads.push(text);
        return true;
      },
      handoff: (id, slice) => {
        sent.push({ id, slice });
        return { ok: true };
      },
    };
  }
  const ctx = context("curl.convert"),
    view = mount(ctx),
    get = (s) => document.querySelector(s),
    source = get("#s11-source");
  const input = (v, el = source) => {
    el.value = v;
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
  };
  const limit = () => get('[data-field="params:0"]');
  const clean = () => {
    assert(!document.body.outerHTML.includes("Z9m5Q6"));
    for (const el of document.querySelectorAll("input,textarea,button")) {
      assert(!el.value.includes("Z9m5Q6"));
    }
    assert(!JSON.stringify([copies, downloads, sent, view.inspectInput()]).includes("Z9m5Q6"));
  };
  try {
    await fn({
      get,
      win,
      ctx,
      context,
      view,
      input,
      source,
      limit,
      clean,
      copies,
      sent,
      downloads,
    });
    await tick();
    assert.deepEqual(errors, []);
  } finally {
    abort.abort();
    ctx.clearToast();
    win.close();
    for (const [k, v] of originals) {
      if (v) Object.defineProperty(globalThis, k, v);
      else delete globalThis[k];
    }
  }
}
Deno.test("11 DOM 原命令、临时查看与导出隔离，失焦和切换恢复遮盖", () =>
  setup(({ input, source, get, win, clean, view }) => {
    input(fixture());
    clean();
    const before = get("#s11-output").textContent;
    get("#s11-reveal").click();
    assert(source.value.includes("Z9m5Q6"));
    for (const event of ["copy", "cut", "dragstart"]) {
      source.select();
      assert.equal(source.dispatchEvent(new win.Event(event, { cancelable: true })), false);
    }
    assert.equal(get("#s11-output").textContent, before);
    source.blur();
    clean();
    get("#s11-reveal").click();
    view.suspend();
    clean();
    get("#s11-reveal").click();
    win.dispatchEvent(new win.Event("blur"));
    clean();
    input("curl 'bad Z9m5Q6");
    clean();
    assert(get("#s11-copy").disabled);
    get("#s11-undo").click();
    clean();
    assert(source.value.includes("limit=2"));
  }));
Deno.test("11 DOM 修改、取消、保留、采用、恢复、撤销和过期锁", () =>
  setup(({ input, get, limit, clean, source }) => {
    input(fixture());
    input("20", limit());
    assert(
      get("#s11-copy").disabled && get("#s11-send").disabled && get("#s11-copy-pane").disabled,
    );
    get("#s11-generate").click();
    for (const lang of ["python", "java", "javascript"]) {
      get('[data-value="' + lang + '"]').click();
      assert.equal(limit().value, "20");
    }
    input(fixture(5));
    clean();
    get("#s11-cancel").click();
    assert.equal(limit().value, "20");
    assert(source.value.includes("limit=2"));
    input(fixture(5));
    get("#s11-keep").click();
    assert.equal(limit().value, "20");
    get("#s11-restore").click();
    assert.equal(limit().value, "5");
    get("#s11-undo").click();
    assert.equal(limit().value, "20");
    get("#s11-redo").click();
    assert.equal(limit().value, "5");
    input("20", limit());
    input(fixture(9));
    get("#s11-new").click();
    assert.equal(limit().value, "9");
    clean();
  }));
Deno.test("11 DOM 真实选区输入身份、覆盖、选区和版本、重放及超限不覆盖", () =>
  setup(async ({ get, ctx, view, source, clean }) => {
    const slice = { kind: "text", sourceTool: "selection", text: fixture() };
    assert.equal(view.acceptInput({ ...slice, sourceTool: "fake" }).ok, false);
    assert.equal(view.acceptInput(slice), true);
    const options = () => ({
      mode: "replace",
      transferId: crypto.randomUUID(),
      targetRevision: view.revision,
      selectionRevision: view.selectionRevision,
    });
    assert.equal(view.acceptInput(slice).code, "TARGET_DIRTY");
    const stale = options();
    source.focus();
    source.select();
    await tick();
    assert.equal(view.acceptInput(slice, stale).code, "TARGET_CHANGED");
    const fresh = options();
    assert.equal(view.acceptInput({ ...slice, text: fixture(5) }, fresh), true);
    assert.equal(view.acceptInput(slice, fresh).code, "TARGET_CHANGED");
    assert.equal(
      view.acceptInput(slice, { ...options(), transferId: fresh.transferId }).code,
      "STALE_RESULT",
    );
    assert.equal(
      view.acceptInput({ ...slice, text: "x".repeat(1048577) }, options()).code,
      "LIMIT_EXCEEDED",
    );
    assert(source.value.includes("limit=5"));
    get("#s11-undo").click();
    assert(source.value.includes("limit=2"));
    get("#s11-clear").click();
    await tick();
    assert(source.value);
    ctx.guard = () => true;
    get("#s11-clear").click();
    await tick();
    assert.equal(source.value, "");
    get("#s11-undo").click();
    assert(source.value.includes("limit=2"));
    clean();
  }));
if (registry.isActive("curl.convert") && registry.isActive("code.format")) {
  Deno.test("11 DOM 已激活的正式出口与真实 02 视图和 Worker，复制下载由夹具收集", () =>
    setup(async ({ get, context, input, limit, copies, downloads, sent, view, clean }) => {
      const target = context("code.format"), receiver = mount02(target);
      input(fixture());
      input("20", limit());
      get("#s11-generate").click();
      for (const lang of ["javascript", "python", "java"]) {
        get('[data-value="' + lang + '"]').click();
        const expected = get("#s11-output").textContent;
        assert(expected.includes("20"));
        get("#s11-copy").click();
        get("#s11-copy-pane").click();
        get("#s11-send").click();
        assert(view.download());
        await tick();
        assert.deepEqual(copies.slice(-2), [expected, expected]);
        assert.equal(downloads.at(-1), expected);
        const { id, slice } = sent.at(-1);
        assert.equal(id, "code.format");
        assert.equal(slice.text, expected);
        const options = {
          transferId: crypto.randomUUID(),
          mode: "replace",
          targetRevision: receiver.revision,
          selectionRevision: receiver.selectionRevision,
        };
        assert.equal(
          receiver.acceptInput({
            ...slice,
            sourceRevision: view.revision,
            selectionRevision: view.selectionRevision,
            sourceTool: "curl.convert",
          }, options),
          true,
        );
        get("#s02-format").click();
        for (let i = 0; i < 300 && !get("#s02-stop").hidden; i++) await tick();
        assert(get(".s02-result").textContent.includes("PAID"));
        clean();
      }
      target.clearToast();
    }));
} else {
  Deno.test("11 DOM 未激活时正式出口全部关闭", () =>
    setup(({ get, input, view, downloads, sent, copies }) => {
      input(fixture());
      get("#s11-generate").click();
      for (const id of ["copy", "copy-pane", "send"]) {
        assert(get("#s11-" + id).disabled);
        get("#s11-" + id).click();
      }
      assert.equal(view.download(), false);
      assert.deepEqual([downloads, sent, copies], [[], [], []]);
    }));
}
Deno.test("11 DOM 两项分别裁决、删除行保留后可恢复真实新解析，超限不替换", () =>
  setup(({ input, source, get, limit, clean }) => {
    input("curl 'https://example.test/?limit=2&limit=3'");
    input("20", limit());
    input("30", get('[data-field="params:1"]'));
    input("curl 'https://example.test/?limit=5&limit=6'");
    get("#s11-new").click();
    get("#s11-keep").click();
    assert.equal(limit().value, "5");
    assert.equal(get('[data-field="params:1"]').value, "30");
    input("curl 'https://example.test/?limit=5'");
    get("#s11-keep").click();
    assert.equal(get('[data-field="params:1"]').value, "30");
    get("#s11-restore").click();
    assert.equal(get('[data-field="params:1"]'), null);
    const old = source.value;
    input("x".repeat(2097153));
    assert.equal(source.value, old);
    clean();
  }));

// 只模拟事件次序和剪贴板数据接口，真实快捷键与浏览器输入由 Q2 单独复核。
function editor({ source, win, get }) {
  const event = (name, inputType = "insertText") =>
    source.dispatchEvent(new win.InputEvent(name, { bubbles: true, cancelable: true, inputType }));
  function type(text, start = source.selectionStart, end = source.selectionEnd) {
    source.setSelectionRange(start, end);
    event("beforeinput");
    source.setRangeText(text, start, end, "end");
    event("input");
  }
  function paste(text) {
    const e = new win.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { getData: () => text } });
    assert(!source.dispatchEvent(e));
  }
  function check(original) {
    const cursor = source.selectionStart;
    get("#s11-reveal").click();
    assert(source.readOnly && source.value === original);
    source.blur();
    assert(!source.readOnly && source.selectionStart === cursor);
  }
  return { type, event, paste, check };
}
const multiline = (value) =>
  [
    "curl 'https://example.test/orders?limit=2'",
    "  -H 'Accept: application/json'",
    "  -H 'Authorization: Bearer " + value + "'",
    "  --compressed",
  ].join(" \\\n");
Deno.test("11V 单次多行输入重复通知、续行、前后插入、改参数、撤销与恢复", () =>
  setup((ctx) => {
    const { type, event, check, paste } = editor(ctx);
    const { source, get, view, input, limit } = ctx;
    const secret = crypto.randomUUID().slice(0, 6);
    let raw = multiline(secret);
    type(raw);
    const revision = view.revision;
    for (let i = 0; i < 8; i++) event("input");
    assert.equal(view.revision, revision);
    assert.equal(source.selectionStart, source.value.length);
    check(raw);
    assert(!source.value.includes(secret));
    assert.equal(get(".s11-table tbody").rows.length, 4);
    assert.equal(get('[data-field="method"]').value, "GET");
    assert(get(".s11-notes strong"));
    const edge = source.value.indexOf("<REDACTED>");
    type("A", edge, edge);
    raw = raw.replace(secret, "A" + secret);
    check(raw);
    const tail = source.value.indexOf("<REDACTED>") + 10;
    source.setSelectionRange(tail, tail);
    paste("yz");
    raw = raw.replace(secret, secret + "yz");
    check(raw);
    const position = source.value.indexOf("limit=") + 7;
    type("0", position, position);
    check(raw.replace("limit=2", "limit=20"));
    get("#s11-undo").click();
    check(raw);
    get("#s11-redo").click();
    raw = raw.replace("limit=2", "limit=20");
    check(raw);
    input("42", limit());
    input("POST", get('[data-field="method"]'));
    get("#s11-generate").click();
    assert(get("#s11-output").textContent.includes("POST"));
    assert.equal(limit().value, "42");
    check(raw);
    const append = " \\\n  -H 'Accept-Language: en'";
    type(append, source.value.length, source.value.length);
    check(raw + append);
    assert.equal(limit().value, "42");
    assert(!get("#s11-output").textContent.includes(secret));
  }));
Deno.test("11V 粘贴 CRLF、逐字符输入、组合输入、改名保护和挂起", () =>
  setup((ctx) => {
    const { type, paste, check, event } = editor(ctx);
    const { source, get, win, view } = ctx;
    const secret = crypto.randomUUID().slice(0, 6);
    const raw = multiline(secret);
    paste(raw.replaceAll("\n", "\r\n"));
    check(raw);
    source.select();
    for (const c of raw) type(c);
    check(raw);
    const start = source.value.indexOf("limit=");
    source.setSelectionRange(start, start);
    source.dispatchEvent(new win.CompositionEvent("compositionstart"));
    source.setRangeText("页", start, start, "end");
    event("input", "insertCompositionText");
    assert(get("#s11-copy").disabled);
    source.setRangeText("页码", start, start + 1, "end");
    event("input", "insertCompositionText");
    source.dispatchEvent(new win.CompositionEvent("compositionend"));
    check(raw.replace("limit", "页码limit"));
    source.select();
    paste(raw);
    const key = source.value.indexOf("Authorization");
    type("Accept: ", key, key + "Authorization: Bearer ".length);
    assert(!source.value.includes(secret));
    assert(get("#s11-copy").disabled && get("#s11-send").disabled);
    get("#s11-reveal").click();
    view.suspend();
    assert(!source.readOnly && !source.value.includes(secret));
  }));

Deno.test("11V 无 beforeinput 的局部改写保留原值，跨多次撤销和重做，整篇粘贴另起原稿", () =>
  setup((ctx) => {
    const { source, get, input } = ctx, { check, paste } = editor(ctx);
    const original = multiline(crypto.randomUUID().slice(0, 17));
    paste(original);
    const version = (n) => original.replace("limit=2", "limit=" + n);
    for (let n = 3; n <= 5; n++) {
      input(source.value.replace("limit=" + (n - 1), "limit=" + n));
      check(version(n));
    }
    for (let n = 4; n >= 2; n--) {
      get("#s11-undo").click();
      check(version(n));
    }
    for (let n = 3; n <= 5; n++) {
      get("#s11-redo").click();
      check(version(n));
    }
    const fresh = multiline(crypto.randomUUID().slice(0, 8));
    source.select();
    paste(fresh);
    check(fresh);
    get("#s11-undo").click();
    assert(get("#s11-reveal").disabled);
    input(source.value.replace("limit=5", "limit=6"));
    assert(get("#s11-reveal").disabled);
    source.select();
    paste(original);
    check(original);
  }));

Deno.test("11V 默认组合期间禁止复制，错误和挂起不泄露，改掉多个敏感键中的一个也闭锁", () =>
  setup((ctx) => {
    const { source, get, win, view } = ctx;
    const { type, paste, event, check } = editor(ctx);
    const secret = crypto.randomUUID().slice(0, 8);
    const raw = "curl 'https://example.test/?token=" + secret + "&limit=2'";
    paste(raw);
    const pos = source.value.indexOf("limit=2") + 7;
    source.setSelectionRange(pos, pos);
    source.dispatchEvent(new win.CompositionEvent("compositionstart"));
    source.setRangeText("页", pos, pos, "end");
    event("input", "insertCompositionText");
    assert(source.classList.contains("s11-composing"));
    assert(!source.dispatchEvent(new win.Event("copy", { cancelable: true })));
    assert(!source.value.includes(secret));
    view.suspend();
    assert(!source.classList.contains("s11-composing"));
    assert(!source.value.includes(secret));
    check(raw.replace("limit=2", "limit=2页"));
    source.select();
    paste(raw);
    type("color", source.value.indexOf("token"), source.value.indexOf("token") + 5);
    assert(!source.value.includes(secret) && get("#s11-copy").disabled);
    source.select();
    paste(
      "curl https://example.test/ -d '" +
        JSON.stringify({ token: "first", password: secret, api_key: "last" }) + "'",
    );
    const start = source.value.indexOf("password");
    type("color", start, start + 8);
    assert(!source.value.includes(secret) && get("#s11-copy").disabled);
  }));

Deno.test("11V 真实十秒收回，拒绝超限粘贴后原稿、选区和结果仍一致", () =>
  setup(async (ctx) => {
    const { source, get } = ctx, { paste, check } = editor(ctx);
    const secret = crypto.randomUUID().slice(0, 8), raw = multiline(secret);
    paste(raw);
    const result = get("#s11-output").textContent;
    source.setSelectionRange(3, 5);
    paste("x".repeat(2097153));
    assert.equal(get("#tool-status").dataset.state, "error");
    assert(get("#tool-status").textContent === ctx.ctx.t("studio11Limit"));
    assert(source.selectionStart === 3 && source.selectionEnd === 5);
    check(raw);
    get("#s11-reveal").click();
    assert(source.readOnly && source.value === raw);
    await new Promise((resolve) => setTimeout(resolve, 10100));
    assert(!source.readOnly && !source.value.includes(secret));
    assert(get("#s11-output").textContent === result);
  }));

for (
  const [name, insert, count, ime] of [
    ["组字", "页码", 0, true],
    ["直接", "页码", 0, false],
    ["英文", "page", 0, true],
    ["整键", "页码", 5, false],
  ]
) {
  Deno.test("11W 多行逐字、改参数、撤销及重做 " + name, () =>
    setup((ctx) => {
      const { source, get, win } = ctx, { type, check, event } = editor(ctx);
      const secret = crypto.randomUUID().slice(0, 8);
      const raw = multiline(secret);
      for (const c of raw) type(c);
      const at = source.value.indexOf("limit=");
      type("limit=20", at, at + 7);
      const edited = raw.replace("limit=2", "limit=20");
      check(edited);
      source.setSelectionRange(at, at + count);
      if (ime) {
        source.dispatchEvent(new win.CompositionEvent("compositionstart"));
        source.setRangeText("ye", at, at + count, "end");
        event("input", "insertCompositionText");
        for (const id of ["copy", "copy-pane", "send", "reveal"]) {
          assert(get("#s11-" + id).disabled);
        }
        source.setRangeText(insert, at, at + 2, "end");
        event("input", "insertCompositionText");
        source.dispatchEvent(new win.CompositionEvent("compositionend"));
      } else type(insert);
      const changed = edited.slice(0, at) + insert + edited.slice(at + count);
      check(changed);
      if (insert === "页码" && !count) {
        assert(!source.value.includes("=20"));
        assert(!get("#s11-output").textContent.includes("=20"));
      }
      get("#s11-undo").click();
      assert(!source.value.includes(secret) && source.value.includes("limit=20"));
      check(edited);
      assert.deepEqual([source.selectionStart, source.selectionEnd], [at, at + count]);
      get("#s11-undo").click();
      check(raw);
      get("#s11-redo").click();
      check(edited);
      get("#s11-redo").click();
      check(changed);
      assert(!source.value.includes(secret));
    }));
}

Deno.test("11W 编码查询、转义 JSON、重复键、增删续行和多次撤销", () =>
  setup((ctx) => {
    const { source, get } = ctx, { paste, type, check } = editor(ctx);
    const secret = crypto.randomUUID().slice(0, 9);
    const raw = "curl 'https://example.test/?%74oken=" + secret +
      "&limit=1&limit=2&name=a%20b' -d '" +
      '{"status":"OK","to\\u006ben":"' + secret + '","name":"a\\u0062"}' + "'";
    paste(raw);
    check(raw);
    const second = source.value.lastIndexOf("limit");
    type("页码", second, second);
    const mixed = raw.replace("limit=2", "页码limit=2");
    check(mixed);
    assert(source.value.includes("limit=1") && !source.value.includes(secret));
    const line = " \\\n  ";
    const pos = source.value.indexOf(" -d");
    type(line, pos, pos + 1);
    check(mixed.replace(" -d", line + "-d"));
    type(" ", pos, pos + line.length);
    check(mixed);
    for (const expected of [mixed.replace(" -d", line + "-d"), mixed, raw]) {
      get("#s11-undo").click();
      check(expected);
      assert(!source.value.includes(secret));
    }
    get("#s11-redo").click();
    check(mixed);
    assert(!get("#s11-output").textContent.includes(secret));
  }));

Deno.test("11W JSON 键组字与未知键保护，改凭据后连续撤销不重开查看", () =>
  setup((ctx) => {
    const { source, get } = ctx, { paste, type, check } = editor(ctx);
    const secret = crypto.randomUUID().slice(0, 9);
    const raw = "curl https://example.test/ -d '" +
      JSON.stringify({ limit: 20, token: secret, password: secret }) + "'";
    paste(raw);
    const key = source.value.indexOf("limit");
    type("页码", key, key);
    check(raw.replace("limit", "页码limit"));
    assert(!source.value.includes("20") && !source.value.includes(secret));
    get("#s11-undo").click();
    check(raw);
    get("#s11-redo").click();
    const at = source.value.lastIndexOf("<REDACTED>");
    type(crypto.randomUUID().slice(0, 8), at, at + 10);
    for (const id of ["undo", "undo", "redo", "redo"]) {
      get("#s11-" + id).click();
      assert(get("#s11-reveal").disabled && !source.value.includes(secret));
    }
  }));

Deno.test("11W 同一凭据全选跨稿、原样重贴和旧回执不复用查看权", () =>
  setup((ctx) => {
    const { source, get, view } = ctx, { paste, check } = editor(ctx);
    const secret = crypto.randomUUID().slice(0, 8);
    const raw = multiline(secret);
    const slice = { kind: "text", sourceTool: "selection", text: raw };
    const options = () => ({
      mode: "replace",
      transferId: crypto.randomUUID(),
      targetRevision: view.revision,
      selectionRevision: view.selectionRevision,
    });
    const receipt = options();
    assert(view.acceptInput(slice, receipt) === true);
    source.select();
    paste(raw.replace("orders", "other"));
    get("#s11-undo").click();
    assert(get("#s11-reveal").disabled && !source.value.includes(secret));
    assert.equal(
      view.acceptInput(slice, { ...options(), transferId: receipt.transferId }).code,
      "STALE_RESULT",
    );
    source.select();
    paste(raw);
    check(raw);
    source.select();
    paste(raw);
    get("#s11-undo").click();
    assert(get("#s11-reveal").disabled && !source.value.includes(secret));
  }));

Deno.test("11W 普通重新编码不能冒充凭据遮盖", () =>
  setup((ctx) => {
    const { source, get } = ctx, { paste, type } = editor(ctx);
    for (
      const raw of [
        "curl 'https://example.test/?token=%41%42%43&password=x'",
        "curl https://example.test/ -d '" + '{"token":"\\u0041\\u0042\\u0043","password":"x"}' +
        "'",
      ]
    ) {
      source.select();
      paste(raw);
      const key = source.value.indexOf("token");
      assert(key >= 0 && !source.value.includes("ABC"));
      type("color", key, key + 5);
      assert(!source.value.includes("ABC") && !document.body.outerHTML.includes("ABC"));
      assert(get("#s11-copy").disabled && get("#s11-send").disabled);
    }
  }));

Deno.test("11W 凭据边界、内部、等号和占位符字符都不能伪装成改键", () =>
  setup((ctx) => {
    const { source, get } = ctx, { paste, type, check } = editor(ctx);
    for (const value of ["abc=", "REDACTED=", "a=b=c=", "<REDACTED>="]) {
      for (
        const [offset, insert] of [[0, "R"], [1, "E"], [5, "D"], [10, "A"], [0, "<"], [10, ">"]]
      ) {
        const raw = "curl 'https://example.test/?token=" + value + "&limit=2'";
        source.select();
        paste(raw);
        check(raw);
        const at = source.value.indexOf("<REDACTED>") + offset;
        type(insert, at, at);
        assert(!source.readOnly && source.value.includes("token=<REDACTED>"));
        get("#s11-undo").click();
        assert(get("#s11-reveal").disabled);
        get("#s11-redo").click();
        assert(get("#s11-reveal").disabled);
      }
    }
  }));

Deno.test("11W 头部、Cookie、网址片段及 JSON 字符串里的伪查询一律不可逆", () =>
  setup((ctx) => {
    const { source, get } = ctx, { paste, type } = editor(ctx);
    for (
      const raw of [
        "curl https://example.test/ -H 'Authorization: Bearer ?limit=abc='",
        "curl https://example.test/ -b 'session_id=abc='",
        "curl 'https://example.test/?token=abc=#?limit=2'",
        "curl https://example.test/ -d '" + JSON.stringify({ token: "?limit=2" }) + "'",
      ]
    ) {
      source.select();
      paste(raw);
      const at = source.value.indexOf("<REDACTED>");
      assert(at > 0);
      type("R", at, at);
      get("#s11-undo").click();
      assert(get("#s11-reveal").disabled);
    }
  }));
