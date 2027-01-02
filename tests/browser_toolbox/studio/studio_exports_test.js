// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/i18n.js";
import "../../../pages/tools/table_tool.js";
import "../../../content_scripts/browser_toolbox/page_actions/page_tables.js";
import "../../../content_scripts/browser_toolbox/page_actions/page_images.js";
import {
  openConfirmedPageAction,
  openPageAction,
} from "../../../background_scripts/browser_toolbox/page_actions/page_actions.js";
import { table } from "../../../pages/tools/studio/shared/page/wire.js";

function services() {
  const ref = { tabId: 5, windowId: 2, documentId: "doc", url: "https://example.test/" };
  const tab = { id: 5, windowId: 2, url: ref.url, active: true, incognito: false };
  const frame = { url: tab.url, documentId: "doc" };
  const calls = [], grants = [];
  const settings = {
    tools: { enabled: true },
    effectiveModules: { enabled: true },
    general: { language: "zh_CN", theme: "light" },
  };
  const state = {
    ref,
    tab,
    frame,
    settings,
    calls,
    grants,
    checks: 0,
    verify() {
      state.checks++;
      if (state.stopped) return false;
      return true;
    },
    repository: { getEffectiveSettings: () => settings },
    capture: {
      current: () => ({ tab, frame }),
      execute(target, input) {
        calls.push({ target, ...input });
        if (input.files) state.after?.();
        return true;
      },
    },
    grantExport(action, source) {
      grants.push({ action, source });
      return "ticket";
    },
  };
  return state;
}

Deno.test("目录三动作只接受已确认文档，授权绑定四字段，高亮不加载传输", async () => {
  for (const action of ["highlight", "images", "tables"]) {
    const f = services();
    assert.deepEqual(await openConfirmedPageAction(action, f), { ok: true });
    assert.equal(f.checks, 2);
    const [load, call] = f.calls;
    assert.equal(
      load.files.at(-1),
      "content_scripts/browser_toolbox/page_actions/page_" + action + ".js",
    );
    assert.equal(
      load.files.some((p) => p.endsWith("tool_page_source_export.js")),
      action !== "highlight",
    );
    assert.deepEqual(f.grants, action === "highlight" ? [] : [{ action, source: f.ref }]);
    assert.equal(call.args[5], action === "highlight" ? null : "ticket");
  }
});
Deno.test("跨窗、重载、换页、撤权、停止均在显示和颁发授权前拒绝", async () => {
  for (
    const change of [
      (f) => f.tab.windowId++,
      (f) => f.frame.documentId = "other",
      (f) => f.tab.url += "#edit",
      (f) => f.tab.active = false,
      (f) => f.tab.incognito = true,
      (f) => f.settings.tools.enabled = false,
      (f) =>
        f.capture.current = () => {
          throw Object.assign(new Error(), { code: "RESTRICTED_PAGE" });
        },
      (f) => f.stopped = true,
    ]
  ) {
    const f = services();
    f.after = () => change(f);
    assert.equal((await openConfirmedPageAction("tables", f)).ok, false);
    assert.equal(f.calls.length, 1);
    assert.equal(f.grants.length, 0);
  }
  for (const action of ["__proto__", "unknown", ["images"]]) {
    const f = services();
    assert.equal((await openConfirmedPageAction(action, f)).ok, false);
    assert.equal(f.calls.length, 0);
  }
});
Deno.test("旧弹窗保持单次绑定，未激活返回空授权不阻断原动作", async () => {
  const f = services(), context = { documentId: "popup", incognito: false };
  const entry = { source: f.tab, expires: Date.now() + 5000 };
  f.origin = {
    popupContext: () => context,
    popups: new Map([["popup", entry]]),
    popupFocused: () => true,
  };
  const key = "BrowserToolboxToolPageSourceInstance", previous = globalThis[key];
  globalThis[key] = {
    grantExport(a, r) {
      f.grantExport(a, r);
      return null;
    },
  };
  try {
    const run = () => openPageAction({ action: "images", documentId: "doc" }, {}, f);
    assert.equal((await run()).ok, true);
    assert.deepEqual(f.grants, [{ action: "images", source: f.ref }]);
    assert.equal(f.calls[1].args[5], null);
    assert.equal((await run()).ok, false);
  } finally {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  }
});

const source =
  '<table><caption>订单<span hidden>私密</span></caption><colgroup><col><col hidden><col span="2"></colgroup><thead><tr><th>编号</th><th>隐藏</th><th colspan="2">价格</th></tr></thead><tbody><tr><td rowspan="3">甲</td><td>隐藏</td><td></td><td>20</td></tr><tr hidden><td>隐藏</td></tr><tr><td>隐藏</td><td>30</td></tr></tbody></table><table><tr><td>第二张</td></tr></table>';
// 只替换浏览器可信事件入口与跨进程端口。调用实际面板、表格读取和线协议校验。
async function panel(html, run, images = false) {
  const { window: w } = new JSDOM("<!doctype html><body>" + html, {
    url: "https://example.test/",
    pretendToBeVisual: true,
  });
  const doc = w.document,
    host = doc.createElement("div"),
    root = host.attachShadow({ mode: "closed" });
  doc.documentElement.append(host);
  const controller = new w.AbortController(), signal = controller.signal;
  const listeners = new Map(),
    proto = w.HTMLButtonElement.prototype,
    listen = proto.addEventListener;
  proto.addEventListener = function (type, fn, options) {
    if (type === "click") listeners.set(this, fn);
    listen.call(this, type, fn, options);
  };
  const state = {
    doc,
    w,
    root,
    signal,
    close: () => controller.abort(),
    calls: [],
    get: (id) => root.querySelector("#" + (images ? "page-images-" : "bt-tables-") + id),
  };
  const transfer = {
    register(action, { button }) {
      state.button = button;
      state.action = action;
      return true;
    },
    async send(action, value, options) {
      state.calls.push({ action, value, options });
      return await state.respond?.(options) ?? { ok: true };
    },
  };
  state.click = () => listeners.get(state.button)({ currentTarget: state.button, isTrusted: true });
  if (images) {
    // 模拟已解码图片与画布边界。只证明重绘参数、字节转发及失败逻辑。
    const img = doc.querySelector("img");
    Object.defineProperties(img, {
      complete: { value: true },
      naturalWidth: { value: 320 },
      naturalHeight: { value: 180 },
    });
    w.HTMLCanvasElement.prototype.getContext = () => ({
      drawImage() {},
      getImageData() {
        if (state.tainted) throw new w.DOMException("", "SecurityError");
      },
    });
    w.HTMLCanvasElement.prototype.toBlob = function (done, type) {
      state.encoded = [this.width, this.height, type];
      state.during?.();
      done(new Blob([Uint8Array.of(1, 2, 3)], { type }));
    };
  }
  try {
    const tool = images ? globalThis.BrowserToolboxPageImages : globalThis.BrowserToolboxPageTables;
    tool.open({ ...state, host, message: (k) => k, transfer });
    await run(state);
  } finally {
    controller.abort();
    w.close();
  }
}

Deno.test("合并格占位、隐藏行列、真实空值和末列缺失精确回溯，发起后保留连接", () =>
  panel(source, async (f) => {
    f.button.click();
    assert.equal(f.calls.length, 0);
    f.respond = ({ valid }) => {
      assert.equal(valid(), true);
      Object.defineProperty(f.doc, "hidden", { value: true });
      return { ok: true };
    };
    await f.click();
    assert.equal(f.calls.length, 1);
    assert.deepEqual(table(f.calls[0].value), {
      title: "订单",
      headers: 1,
      rowNumbers: [1, 2, 4],
      columnNumbers: [1, 3, 4],
      values: [["编号", "价格", ""], ["甲", "", "20"], ["", "30", ""]],
      missing: [[false, false, false], [false, false, false], [false, false, true]],
    });
    assert.equal(f.get("status").textContent, "pageActionStarted");
    assert.equal(f.signal.aborted, false);
  }));
Deno.test("表格被改或换表、关闭时拒绝旧选择，失效不能提示成功", async () => {
  for (
    const change of [
      (f) => f.doc.querySelector("caption").remove(),
      (f) => f.doc.querySelector("td").textContent = "改",
      (f) => f.get("source").selectedIndex = 1,
      (f) => f.close(),
    ]
  ) {
    await panel(source, async (f) => {
      let accepted;
      f.respond = ({ valid }) => {
        change(f);
        accepted = valid();
        return { ok: false };
      };
      await f.click();
      assert.equal(accepted, false);
      assert.notEqual(f.get("status")?.textContent, "pageActionStarted");
    });
  }
  await panel(source, async (f) => {
    f.doc.querySelector("td").textContent = "改";
    await f.click();
    assert.equal(f.calls.length, 0);
  });
});
Deno.test("隐藏单元格不挤占原列，撤销表头时不重排值", () =>
  panel(
    '<table aria-label="样表"><tr><th>甲</th><th hidden>乙</th><th>丙</th></tr><tr><td>一</td><td hidden>二</td><td>三</td></tr></table>',
    async (f) => {
      f.get("header").click();
      await f.click();
      const data = table(f.calls[0].value);
      assert.deepEqual(data.columnNumbers, [1, 3]);
      assert.equal(data.headers, 0);
      assert.equal(data.title, "样表");
      assert.deepEqual(data.values[1], ["一", "三"]);
    },
  ));
Deno.test("图片仅显式单选发送重绘字节，污染、换源、关闭均阻断（画布夹具）", async () => {
  for (const mode of ["ok", "taint", "change", "close", "expired"]) {
    await panel('<img src="/sample.png">', async (f) => {
      assert.equal(f.button.disabled, true);
      f.get("grid").querySelector("input").click();
      assert.equal(f.button.disabled, false);
      f.button.click();
      assert.equal(f.calls.length, 0);
      if (mode === "taint") f.tainted = true;
      if (mode === "change") f.during = () => f.doc.querySelector("img").src = "/other.png";
      if (mode === "close") f.during = f.close;
      if (mode === "expired") {
        f.respond = () => {
          throw new Error("TRANSFER_EXPIRED");
        };
      }
      await f.click();
      if (mode === "ok") {
        assert.deepEqual(f.encoded, [320, 180, "image/png"]);
        assert.deepEqual(f.calls[0].value, Uint8Array.of(1, 2, 3));
        assert.equal(f.get("status").textContent, "pageActionStarted");
      } else if (mode === "expired") {
        assert.equal(f.get("status").textContent, "pageActionSendFailed");
      } else assert.equal(f.calls.length, 0);
    }, true);
  }
});

// 使用真正的 P 内容端绑定、分片与挑战。仅替代消息端口和浏览器可信点击边界。
Deno.test("P 端口空授权拒绝，挑战前复核，发起后不断线，撤销与重启不能空成功", async () => {
  for (
    const mode of [
      "done",
      "different",
      "repeat",
      "restart",
      "changed",
      "cancel",
      "revoke",
      "sendAbort",
      "postFailed",
    ]
  ) {
    const sent = [];
    let onMessage, onDisconnect, click, closed = 0;
    const port = {
      postMessage: (m) => sent.push(m),
      disconnect: () => closed++,
      onMessage: { addListener: (f) => onMessage = f },
      onDisconnect: { addListener: (f) => onDisconnect = f },
    };

    const script = await Deno.readTextFile(
      "content_scripts/browser_toolbox/page_actions/tool_page_source_export.js",
    );
    const { Script } = await import("node:vm");
    const dom = new JSDOM("<button>发送</button>", {
      runScripts: "outside-only",
      pretendToBeVisual: true,
    });
    try {
      const win = dom.window;
      win.chrome = { runtime: { connect: () => port } };
      win.TextEncoder = TextEncoder;
      win.Uint8Array = Uint8Array;
      new Script(script).runInContext(dom.getInternalVMContext());
      const bridge = win.BrowserToolboxPageSourceExport;
      const controller = new win.AbortController(),
        signal = controller.signal,
        button = win.document.querySelector("button");
      const listen = button.addEventListener.bind(button);
      button.addEventListener = (type, fn, opts) => {
        click = fn;
        listen(type, fn, opts);
      };
      assert.equal(bridge.bind("tables", null), false);
      assert.equal(bridge.register("tables", { signal, button }), false);
      assert.equal(bridge.bind("tables", "grant"), true);
      assert.equal(bridge.register("tables", { signal, button }), true);
      assert.equal(sent[0].op, "register");
      onMessage({ type: "ready" });
      const sending = new win.AbortController();
      const options = {
        signal: ["different", "revoke", "sendAbort"].includes(mode) ? sending.signal : signal,
        valid: () => true,
        version: 7,
      };
      await assert.rejects(bridge.send("tables", {}, options), /TRANSFER_EXPIRED/);
      click({ isTrusted: true });
      const data = {
        title: "来源",
        values: [["甲"]],
        headers: 0,
        rowNumbers: [2],
        columnNumbers: [3],
        missing: [[false]],
      };
      let valid = true;
      if (mode === "postFailed") {
        port.postMessage = () => {
          throw new Error("OFFLINE");
        };
      }
      const work = bridge.send("tables", data, { ...options, valid: () => valid });
      if (mode === "postFailed") {
        await assert.rejects(work, /OFFLINE/);
        assert.equal(closed, 1);
        await assert.rejects(bridge.send("tables", data, options), /TRANSFER_EXPIRED/);
        continue;
      }
      click({ isTrusted: true });
      await assert.rejects(bridge.send("tables", data, options), /TRANSFER_EXPIRED/);
      assert.equal(sent.at(-1).type, "start");
      onMessage({ type: "next", seq: 0 });
      assert.deepEqual(
        table(JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(sent.at(-1).data)))),
        data,
      );
      if (mode === "restart") onDisconnect();
      else if (mode === "cancel" || mode === "revoke") controller.abort();
      else if (mode === "sendAbort") sending.abort();
      else {
        valid = mode !== "changed";
        onMessage({ type: "challenge", version: 7, nonce: "nonce" });
      }
      if (["done", "different", "repeat"].includes(mode)) {
        assert.equal(sent.at(-1).type, "verified");
        onMessage({ type: "done" });
        assert.equal((await work).ok, true);
        assert.equal(closed, 0);
        if (mode === "different") {
          sending.abort();
          assert.equal(closed, 0);
        }
        await assert.rejects(bridge.send("tables", data, options), /TRANSFER_EXPIRED/);
        if (mode === "repeat") {
          click({ isTrusted: true });
          const repeat = bridge.send("tables", data, { ...options, version: 8 });
          onMessage({ type: "next", seq: 0 });
          onMessage({ type: "challenge", version: 8, nonce: "new" });
          assert.equal(sent.at(-1).version, 8);
          onMessage({ type: "done" });
          assert.equal((await repeat).ok, true);
          assert.equal(closed, 0);
        }
        controller.abort();
        assert.equal(closed, 1);
        await assert.rejects(bridge.send("tables", data, options), /TRANSFER_EXPIRED/);
      } else {
        await assert.rejects(work, /TRANSFER_EXPIRED|SOURCE_CHANGED/);
        assert.equal(closed, 1);
        assert.equal(sent.at(-1).type, "part");
      }
    } finally {
      dom.window.close();
    }
  }
});
