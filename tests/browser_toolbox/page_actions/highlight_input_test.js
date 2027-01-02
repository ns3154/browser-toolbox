// SPDX-License-Identifier: GPL-3.0-or-later
// 实载封闭面板、编辑器及消息协议。只模拟浏览器回执、跨文档端口和启动计时器。
import assert from "node:assert/strict";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";

const scripts = await Promise.all([
  "lib/browser_toolbox/shared/value_utils.js",
  "lib/browser_toolbox/protocol/command_invocation.js",
  "lib/browser_toolbox/protocol/message_protocol.js",
  "lib/browser_toolbox/runtime/ui_authorization.js",
  "lib/browser_toolbox/shared/theme.js",
  "content_scripts/browser_toolbox/page_actions/page_actions.js",
  "content_scripts/browser_toolbox/page_actions/highlight_input.js",
  "content_scripts/browser_toolbox/page_actions/page_highlight.js",
].map(async (file) =>
  new Script(await Deno.readTextFile(new URL("../../../" + file, import.meta.url)), {
    filename: file,
  })
));

const session = {
  documentId: "source",
  runtimeEpoch: 3,
  incognito: false,
  frameId: 0,
  role: "content",
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// 取消、超时的断言必须在放行被阻塞的后台请求之前完成。即使代码回退也不能卡住测试。
async function bounded(result) {
  let timer;
  try {
    return await Promise.race([
      result,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("面板没有及时结束启动")), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function fixture({ firefox = false, register, hold } = {}) {
  const dom = new JSDOM("<!doctype html><body><button>原焦点</button><input>", {
    url: "https://example.test/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window: w } = dom, doc = w.document;
  const original = doc.querySelector("button"), other = doc.querySelector("input");
  original.focus();
  const calls = [], events = [], timers = new Map(), grants = new Set();
  const gate = Promise.withResolvers();
  const scheme = firefox ? "moz-extension:" : "chrome-extension:";
  let channel, panel, timerCount = 0;
  w.matchMedia = () => new w.EventTarget();
  w.setTimeout = (fn, ms) => {
    timers.set(++timerCount, { fn, ms });
    return timerCount;
  };
  w.clearTimeout = (id) => timers.delete(id);
  w.MessageChannel = class {
    constructor() {
      channel = this;
      this.port1 = {
        postMessage: (data) => events.push(data.name),
        close: () => this.closed = true,
      };
      this.port2 = { close() {} };
    }
  };
  const runtime = w.BrowserToolboxRuntimeHostInstance = {
    context: { documentId: session.documentId, incognito: false },
    runtimeEpoch: session.runtimeEpoch,
  };
  w.chrome = {
    runtime: {
      getURL: (path) => scheme + "//test/" + path,
      async sendMessage(message) {
        const { action, payload } = message;
        calls.push(structuredClone(message));
        if (action === hold) await gate.promise;
        if (action === "register") return register ? register() : { ok: true, session };
        if (action === "authorize") {
          grants.add(payload.componentId);
          return {
            ok: true,
            grant: { ...payload, grantId: "grant", ownerOrigin: w.location.origin },
          };
        }
        if (action === "release") grants.delete(payload.componentId);
        return { ok: action === "attest" || action === "release" };
      },
    },
  };
  for (const script of scripts) script.runInContext(dom.getInternalVMContext());
  const tool = w.BrowserToolboxPageHighlight;
  w.BrowserToolboxPageHighlight = {
    open(options) {
      panel = options;
      return tool.open(options);
    },
  };
  const receive = (name, data) => channel.port1.onmessage?.({ data: { name, ...data } });
  const open = () =>
    w.BrowserToolboxPageActions.open("highlight", "slate", {
      pageActionHighlight: "高亮",
      close: "关闭",
      pageHighlightKeywords: "关键词",
    });
  async function prepare() {
    const result = open();
    await tick();
    const shadow = panel.root.getRootNode();
    const node = panel.root.querySelector("iframe[src]");
    assert(node, "授权后应加载扩展文档");
    let grant;
    Object.defineProperty(node, "contentWindow", {
      value: { postMessage: (data) => grant = data },
    });
    node.dispatchEvent(new w.Event("load"));
    assert.equal(grant.component, "highlightInput");
    await receive("uiAuthorizationProof", { proof: { ...grant, proofId: "proof" } });
    await receive("uiComponentIsReady");
    assert(events.includes("mount"));
    return { result, shadow, node };
  }
  function hide(hidden = true) {
    Object.defineProperty(doc, "hidden", { configurable: true, value: hidden });
    doc.dispatchEvent(new w.Event("visibilitychange"));
  }
  function expire() {
    assert.equal(timers.size, 1);
    const [timer] = timers.values();
    assert.equal(timer.ms, 6000);
    timer.fn();
  }
  function checkClosed() {
    assert.equal(panel.signal.aborted, true);
    assert.equal(panel.host.isConnected, false);
    assert.equal(channel.closed, true);
    assert.equal(channel.port1.onmessage, null);
    assert.equal(timers.size, 0);
    assert.equal(grants.size, 0);
  }
  async function dispose() {
    panel?.close();
    gate.resolve();
    await tick();
    w.close();
  }
  return {
    open,
    prepare,
    receive,
    calls,
    events,
    original,
    other,
    doc,
    runtime,
    gate,
    close: () => panel.close(),
    hide,
    expire,
    timers,
    checkClosed,
    dispose,
  };
}

Deno.test("挂载期间改选网页控件或面板内按钮，输入框与外壳都不抢焦点", async () => {
  for (const inPanel of [false, true]) {
    const f = fixture();
    try {
      const { result, shadow } = await f.prepare();
      const selected = inPanel ? shadow.querySelector(".bt-heading button") : f.other;
      selected.focus();
      await f.receive("mounted");
      assert.equal(await bounded(result), true);
      assert.equal((inPanel ? shadow : f.doc).activeElement, selected);
      assert(!f.events.includes("focus"));
      f.close();
      assert.equal(f.doc.activeElement, inPanel ? f.original : f.other);
      f.checkClosed();
    } finally {
      await f.dispose();
    }
  }
});

Deno.test("工具栏持有窗口焦点不拦截启动，打开后暂时切走保留面板", async () => {
  const f = fixture();
  try {
    f.doc.hasFocus = () => false;
    const { result, node, shadow } = await f.prepare();
    await f.receive("mounted");
    assert.equal(await bounded(result), true);
    assert.equal(shadow.activeElement, node);
    assert.equal(f.events.at(-1), "focus");
    assert.equal(f.timers.size, 0);
    assert.deepEqual(f.calls.map((item) => item.action), ["authorize", "attest"]);
    f.hide();
    f.hide(false);
    assert(node.isConnected);
    await f.receive("dismiss");
    assert.equal(f.doc.activeElement, f.original);
    f.checkClosed();
  } finally {
    await f.dispose();
  }
});

Deno.test("隔离输入页传回多行文本只更新草稿，端口提交和合成点击不能扫描", async () => {
  const f = fixture();
  try {
    const { result, shadow } = await f.prepare();
    await f.receive("mounted");
    assert.equal(await bounded(result), true);
    const apply = shadow.querySelector("#bt-highlight-apply");
    const status = shadow.querySelector("#bt-highlight-status");
    assert.equal(apply.disabled, true);
    await f.receive("changed", { value: "甲\n乙", revision: 0, submit: true });
    assert.equal(apply.disabled, false);
    for (const name of ["submit", "apply", "refresh"]) await f.receive(name);
    apply.click();
    await tick();
    assert.equal(status.dataset.state, "idle");
    assert.equal(f.timers.size, 0);
    assert.deepEqual(f.calls.map((item) => item.action), ["authorize", "attest"]);
    f.close();
    f.checkClosed();
  } finally {
    await f.dispose();
  }
});

Deno.test("挂载期间切走即撤销，切回后迟到回执不可聚焦或复活面板", async () => {
  const f = fixture();
  try {
    const { result } = await f.prepare();
    f.hide();
    f.hide(false);
    assert.equal(await bounded(result), false);
    await f.receive("mounted");
    assert(!f.events.includes("focus"));
    f.checkClosed();
  } finally {
    await f.dispose();
  }
});

Deno.test("登记和初次授权均受启动期限与取消约束，迟到授权在创建后回收", async () => {
  for (const hold of ["register", "authorize"]) {
    for (const timeout of [false, true]) {
      const f = fixture({ firefox: hold === "register", hold });
      try {
        const result = f.open();
        await tick();
        assert.equal(f.calls.at(-1).action, hold);
        if (timeout) f.expire();
        else f.close();
        assert.equal(await bounded(result), false);
        f.checkClosed();
        f.gate.resolve();
        await tick();
        assert.deepEqual(
          f.calls.map((item) => item.action),
          hold === "register" ? ["register"] : ["authorize", "release", "release"],
        );
        assert(!f.events.includes("focus"));
        f.checkClosed();
      } finally {
        await f.dispose();
      }
    }
  }
});

Deno.test("Firefox 只登记当前代次，核对顶层文档后沿用组件授权与首个计时器", async () => {
  const f = fixture({ firefox: true });
  try {
    const { result } = await f.prepare();
    assert.deepEqual(f.calls.map((item) => [item.kind, item.action]), [
      ["lifecycle", "register"],
      ["ui", "authorize"],
      ["ui", "attest"],
    ]);
    assert.deepEqual(f.calls[0].payload, { runtimeEpoch: session.runtimeEpoch });
    assert.equal(f.calls[0].identity, null);
    assert.deepEqual(f.calls[1].identity, {
      documentId: session.documentId,
      runtimeEpoch: session.runtimeEpoch,
      incognito: false,
    });
    assert.deepEqual([...f.timers.keys()], [1]);
    await f.receive("mounted");
    assert.equal(await bounded(result), true);
    f.close();
    f.checkClosed();
  } finally {
    await f.dispose();
  }
});

Deno.test("Firefox 拒绝不完整、身份不符或失败的登记，不创建输入页", async () => {
  for (
    const register of [
      () => null,
      () => ({ ok: false, session }),
      () => ({ ok: 1, session }),
      () => ({ ok: true }),
      () => Promise.reject(new Error("后台不可用")),
      ...[
        { documentId: "previous" },
        { runtimeEpoch: 4 },
        { incognito: true },
        { incognito: undefined },
        { frameId: 1 },
        { frameId: "0" },
        { role: "component" },
      ]
        .map((patch) => () => ({ ok: true, session: { ...session, ...patch } })),
    ]
  ) {
    const f = fixture({ firefox: true, register });
    try {
      assert.equal(await bounded(f.open()), false);
      assert.deepEqual(f.calls.map((item) => item.action), ["register"]);
      f.checkClosed();
    } finally {
      await f.dispose();
    }
  }
});

Deno.test("Firefox 缺少有效运行代次时不发起登记，也不启动网页输入", async () => {
  for (const epoch of [undefined, 0, "3"]) {
    const f = fixture({ firefox: true });
    try {
      f.runtime.runtimeEpoch = epoch;
      assert.equal(await bounded(f.open()), false);
      assert.deepEqual(f.calls, []);
      f.checkClosed();
    } finally {
      await f.dispose();
    }
  }
});

Deno.test("Firefox 登记后文档或代次已改变时，拒绝迟到的成功回执", async () => {
  for (
    const change of [
      (runtime) => runtime.context.documentId = "new",
      (runtime) => runtime.runtimeEpoch++,
      (runtime) => runtime.suspended = true,
      (runtime) => runtime.disposed = true,
    ]
  ) {
    const f = fixture({ firefox: true, hold: "register" });
    try {
      const result = f.open();
      await tick();
      change(f.runtime);
      f.gate.resolve();
      assert.equal(await bounded(result), false);
      assert.deepEqual(f.calls.map((item) => item.action), ["register"]);
      f.checkClosed();
    } finally {
      await f.dispose();
    }
  }
});
